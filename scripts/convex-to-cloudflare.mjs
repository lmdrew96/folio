#!/usr/bin/env node
// Convex export → Cloudflare (docs/folio-convex-to-cloudflare-spec.md).
//
// It reads a `npx convex export
// --include-file-storage` zip and writes
//   <out>/d1.sql        rows for users, folders, documents (metadata),
//                       document_shares, friends, api_keys and visits, ids kept
//   <out>/images/...    each application screenshot, at its R2 key
//   <out>/images.json   [{ key, file, contentType }] for uploading to R2
// to apply with wrangler:
//   wrangler d1 execute <db> --remote --file <out>/d1.sql -c workers/folio-api/wrangler.jsonc [--env preview]
//   wrangler r2 object put <bucket>/<key> --file <file> --content-type <type> --remote
// Then, with d1.sql applied, --api sends each document's blocks, messages and
// BlockNote Y.Doc to its DocRoom and checks what arrived against the export.
// It needs folio-api's ADMIN_TOKEN secret in the environment (api/admin.ts).
// Not migrated, per the spec: SuperDoc Yjs rows, reactions, ydocRooms,
// presence, legacyBlocks, migrations bookkeeping.
//
// Usage:
//   node scripts/convex-to-cloudflare.mjs --zip <export.zip> --out <dir> [--reset]
//   node scripts/convex-to-cloudflare.mjs --zip <export.zip> --api <folio-api url> [--replace]
//     --reset    start d1.sql by emptying the tables, so a preview can be
//                re-seeded. Never use it against a database people are writing to.
//     --replace  overwrite documents that already have content there. Same warning.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import * as Y from "yjs";

const { values } = parseArgs({
  options: {
    zip: { type: "string" },
    out: { type: "string" },
    reset: { type: "boolean", default: false },
    api: { type: "string" },
    replace: { type: "boolean", default: false },
  },
});
if (!values.zip || !values.out === !values.api) {
  console.error("Usage: node scripts/convex-to-cloudflare.mjs --zip <export.zip> (--out <dir> [--reset] | --api <url> [--replace])");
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

/** The rows of a table, grouped by document. */
const byDocument = (rows) => Map.groupBy(rows, (r) => r.documentId);

/** Send every document's content to its DocRoom, then compare counts. */
const importRooms = async () => {
  const token = process.env.ADMIN_TOKEN;
  if (!token) throw new Error("Set ADMIN_TOKEN to folio-api's secret");
  const blocks = byDocument(table("blocks"));
  const messages = byDocument(table("messages"));
  const updates = byDocument(table("ydocUpdates").filter((u) => u.space === "blocknote"));
  // Content is a ProseMirror node, stored as JSON text or (older) as an object.
  const content = (c) => (c === undefined || c === null ? null : typeof c === "string" ? c : JSON.stringify(c));

  const totals = { documents: 0, blocks: 0, deleted: 0, messages: 0, words: 0 };
  const problems = [];
  for (const d of table("documents")) {
    const rows = (blocks.get(d._id) ?? []).sort((a, b) => a.order - b.order);
    const talk = (messages.get(d._id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    const log = updates.get(d._id) ?? [];
    if (log.some((u) => !u.update)) throw new Error(`${d._id}: a BlockNote snapshot is in file storage, which this doesn't read`);
    if (log.length === 0) {
      if (rows.some((r) => r.deletedAt === undefined)) problems.push(`${d._id}: has blocks but no BlockNote document`);
      else if (rows.length + talk.length === 0) console.log(`  ${d._id}: never written in, skipped`);
      if (rows.length + talk.length === 0) continue;
    }
    const update = Y.mergeUpdates(log.map((u) => new Uint8Array(Buffer.from(u.update.$bytes, "base64"))));
    const res = await fetch(new URL(`/admin/documents/${d._id}/content`, values.api), {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        replace: values.replace,
        update: Buffer.from(update).toString("base64"),
        blocks: rows.map((b) => ({
          block_id: b.blockId,
          position: b.order,
          type: b.type,
          content: content(b.content),
          author: b.author ?? null,
          author_name: b.authorName ?? null,
          created_at: ms(b.createdAt),
          last_edited_at: ms(b.lastEditedAt),
          deleted_at: ms(b.deletedAt),
          previous_content: content(b.previousContent),
        })),
        messages: talk.map((m) => ({
          id: m._id,
          author: m.author,
          author_name: m.authorName ?? null,
          kind: m.kind,
          content: m.content,
          summary: m.summary ?? null,
          created_at: ms(m.createdAt),
        })),
      }),
    });
    if (!res.ok) {
      problems.push(`${d._id}: ${res.status} ${await res.text()}`);
      continue;
    }
    const got = await res.json();
    const deleted = rows.filter((r) => r.deletedAt !== undefined).length;
    const sent = { blocks: rows.length - deleted, deleted, messages: talk.length, ydocBytes: update.byteLength };
    for (const [k, n] of Object.entries(sent)) if (got[k] !== n) problems.push(`${d._id}: sent ${n} ${k}, it has ${got[k]}`);
    totals.documents++;
    for (const k of ["blocks", "deleted", "messages", "words"]) totals[k] += got[k];
  }
  console.log("In DocRooms now:");
  for (const [k, n] of Object.entries(totals)) console.log(`  ${k}: ${n}`);
  if (problems.length) {
    console.error(`${problems.length} problem(s):\n  ${problems.join("\n  ")}`);
    process.exit(1);
  }
  console.log("Every document's counts match the export.");
  process.exit(0);
};

if (values.api) await importRooms();

const statements = [];
const counts = {};
const add = (tableName, row) => {
  statements.push(insert(tableName, row));
  counts[tableName] = (counts[tableName] ?? 0) + 1;
};

if (values.reset) {
  for (const t of ["block_text", "visits", "api_keys", "friends", "document_shares", "documents", "folders", "users"]) {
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

// "Last looked at" marks, without those of keys that have been revoked.
const keys = new Set(table("apiKeys").map((k) => `mcp:${k._id}`));
for (const v of table("visits")) {
  if (v.userId.startsWith("mcp:") && !keys.has(v.userId)) continue;
  add("visits", { document_id: v.documentId, user_id: v.userId, last_visited_at: ms(v.lastVisitedAt) });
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
