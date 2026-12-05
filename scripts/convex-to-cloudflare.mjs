#!/usr/bin/env node
// Convex export → Cloudflare (docs/folio-convex-to-cloudflare-spec.md).
//
// This is the D1 half (CF 2b): it reads a `npx convex export
// --include-file-storage` zip and writes
//   <out>/d1.sql        rows for users, folders, documents (metadata),
//                       document_shares, friends and api_keys, ids kept
//   <out>/images/...    each application screenshot, at its R2 key
//   <out>/images.json   [{ key, file, contentType }] for uploading to R2
// It never talks to Cloudflare itself; apply the output with wrangler:
//   wrangler d1 execute <db> --remote --file <out>/d1.sql -c workers/folio-api/wrangler.jsonc [--env preview]
//   wrangler r2 object put <bucket>/<key> --file <file> --content-type <type> --remote
// CF 5/5 adds the per-document half (blocks, messages, visits, BlockNote Yjs
// rows) through DocRoom. Not migrated at all, per the spec: SuperDoc Yjs rows,
// reactions, ydocRooms, presence, legacyBlocks, migrations bookkeeping.
//
// Usage: node scripts/convex-to-cloudflare.mjs --zip <export.zip> --out <dir> [--reset]
//   --reset  start d1.sql by emptying the six tables, so a preview can be
//            re-seeded. Never use it against a database people are writing to.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { zip: { type: "string" }, out: { type: "string" }, reset: { type: "boolean", default: false } },
});
if (!values.zip || !values.out) {
  console.error("Usage: node scripts/convex-to-cloudflare.mjs --zip <export.zip> --out <dir> [--reset]");
  process.exit(1);
}

const zipEntries = execFileSync("unzip", ["-Z1", values.zip], { encoding: "utf8", maxBuffer: 64 << 20 })
  .split("\n")
  .filter(Boolean);

const table = (name) => {
  const entry = `${name}/documents.jsonl`;
  if (!zipEntries.includes(entry)) return [];
  return execFileSync("unzip", ["-p", values.zip, entry], { encoding: "utf8", maxBuffer: 256 << 20 })
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

/** A SQL literal. Convex stores times as float milliseconds; D1 gets integers. */
const sql = (value) => {
  if (value === undefined || value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Not a finite number: ${value}`);
    return String(Number.isInteger(value) ? value : Math.round(value));
  }
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`Can't write ${typeof value} to SQL`);
};
const ms = (value) => (value === undefined || value === null ? null : Math.round(value));

const insert = (tableName, row) => {
  const columns = Object.keys(row);
  return `INSERT INTO ${tableName} (${columns.join(", ")}) VALUES (${columns.map((c) => sql(row[c])).join(", ")});`;
};

const statements = [];
const counts = {};
const add = (tableName, row) => {
  statements.push(insert(tableName, row));
  counts[tableName] = (counts[tableName] ?? 0) + 1;
};

if (values.reset) {
  for (const t of ["api_keys", "friends", "document_shares", "documents", "folders", "users"]) {
    statements.push(`DELETE FROM ${t};`);
  }
}

for (const u of table("users")) {
  add("users", { user_id: u.userId, email: u.email, display_name: u.displayName });
}

for (const f of table("folders")) {
  add("folders", {
    id: f._id,
    owner_id: f.ownerId,
    name: f.name,
    color: f.color,
    parent_id: f.parentId,
    created_at: ms(f.createdAt),
  });
}

// Application screenshots: Convex storage id → an R2 key under the document.
const storage = new Map(table("_storage").map((s) => [s._id, s]));
const images = [];

for (const d of table("documents")) {
  const app = d.application;
  let imageKey = null;
  if (app?.imageId) {
    const file = zipEntries.find((e) => e === `_storage/${app.imageId}` || e.startsWith(`_storage/${app.imageId}.`));
    if (!file) throw new Error(`Document ${d._id}: screenshot ${app.imageId} isn't in the export`);
    imageKey = `applications/${d._id}/${app.imageId}`;
    images.push({ key: imageKey, zipEntry: file, contentType: storage.get(app.imageId)?.contentType ?? "image/png" });
  }
  add("documents", {
    id: d._id,
    owner_id: d.ownerId,
    title: d.title,
    created_at: ms(d.createdAt),
    updated_at: ms(d.updatedAt),
    deleted_at: ms(d.deletedAt),
    folder_id: d.folderId,
    font_family: d.fontFamily,
    word_goal: d.wordGoal,
    editor: d.editor,
    kind: d.kind,
    application_prompt: app ? app.prompt : null,
    application_word_limit: app?.wordLimit,
    application_image_key: imageKey,
  });
}

for (const s of table("documentShares")) {
  add("document_shares", {
    id: s._id,
    document_id: s.documentId,
    invited_email: s.invitedEmail,
    user_id: s.userId,
    display_name: s.displayName,
    invited_at: ms(s.invitedAt),
    accepted_at: ms(s.acceptedAt),
  });
}

for (const f of table("friends")) {
  add("friends", {
    id: f._id,
    owner_id: f.ownerId,
    friend_email: f.friendEmail,
    friend_user_id: f.friendUserId,
    friend_display_name: f.friendDisplayName,
    added_at: ms(f.addedAt),
  });
}

// Hashes carry over as they are, so existing Connect-AI keys keep working.
for (const k of table("apiKeys")) {
  add("api_keys", {
    id: k._id,
    user_id: k.userId,
    key_hash: k.keyHash,
    label: k.label,
    last4: k.last4,
    created_at: ms(k.createdAt),
    last_used_at: ms(k.lastUsedAt),
  });
}

mkdirSync(values.out, { recursive: true });
writeFileSync(join(values.out, "d1.sql"), statements.join("\n") + "\n");

const manifest = images.map(({ key, zipEntry, contentType }) => {
  const file = join(values.out, "images", key);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, execFileSync("unzip", ["-p", values.zip, zipEntry], { maxBuffer: 64 << 20 }));
  return { key, file, contentType };
});
writeFileSync(join(values.out, "images.json"), JSON.stringify(manifest, null, 2) + "\n");

console.log("Rows written to d1.sql:");
for (const [t, n] of Object.entries(counts)) console.log(`  ${t}: ${n}`);
console.log(`Screenshots for R2: ${manifest.length}`);
