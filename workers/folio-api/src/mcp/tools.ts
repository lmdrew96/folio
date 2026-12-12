import { readableDocuments, resolveAccess, type Access } from "../access";
import { lastVisit, visitStatement } from "../api/visits";
import type { Ctx } from "../http";

/**
 * What each MCP tool does (the port of convex/mcpData.ts). Lists, search and
 * "what changed where" read D1; a document's own text comes from its DocRoom.
 * Every tool is limited to what the key's owner can open.
 */
export type McpEnv = Pick<Ctx, "db" | "rooms">;
/** Whose key is calling, and the id its "last looked" marks are kept under. */
export type Caller = { userId: string; watermark: string };
type Args = Record<string, unknown>;

/** A message meant for the AI that called. */
export class ToolError extends Error {}

/** An optional argument of the right type ("" counts as absent). */
const str = (args: Args, key: string): string | undefined =>
  typeof args[key] === "string" && args[key] !== "" ? args[key] : undefined;
const num = (args: Args, key: string): number | undefined => {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};
const clamp = (n: number | undefined, fallback: number, min: number, max: number): number =>
  Math.min(Math.max(min, Math.floor(n ?? fallback)), max);

const openDocument = async (env: McpEnv, caller: Caller, tool: string, args: Args): Promise<Access> => {
  const documentId = str(args, "documentId");
  if (!documentId) throw new ToolError(`${tool} requires documentId`);
  const access = await resolveAccess(env.db, documentId, caller.userId);
  if (!access) throw new ToolError(`Document ${documentId} not found`);
  return access;
};

export const callTool = async (env: McpEnv, caller: Caller, name: string, args: Args): Promise<unknown> => {
  switch (name) {
    case "folio_list_documents":
      return listDocuments(env, caller, args);
    case "folio_list_folders":
      return listFolders(env, caller);
    case "folio_read_document":
      return readDocument(env, await openDocument(env, caller, name, args), args);
    case "folio_search":
      return search(env, caller, args);
    case "folio_diff_since_last_visit":
      return diffSinceLastVisit(env, caller, await openDocument(env, caller, name, args));
    case "folio_mark_caught_up":
      return markCaughtUp(env, caller, await openDocument(env, caller, name, args));
    case "folio_whats_new":
      return whatsNew(env, caller);
    case "folio_mark_all_caught_up":
      return markAllCaughtUp(env, caller);
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
};

// --- documents and folders ---

type Folder = { id: string; name: string; path: string; parentId: string | null };

/** The user's folders by id, each with its full "A / B / C" path. */
const folderMap = async (db: D1Database, userId: string): Promise<Map<string, Folder>> => {
  const { results } = await db
    .prepare("SELECT id, name, parent_id FROM folders WHERE owner_id = ?")
    .bind(userId)
    .all<{ id: string; name: string; parent_id: string | null }>();
  const byId = new Map(results.map((f) => [f.id, f]));
  const pathOf = (id: string): string => {
    const names: string[] = [];
    // Bounded, so a folder that somehow contains itself can't hang this.
    for (let cur = byId.get(id), i = 0; cur && i < 64; i++) {
      names.unshift(cur.name);
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return names.join(" / ");
  };
  return new Map(results.map((f) => [f.id, { id: f.id, name: f.name, path: pathOf(f.id), parentId: f.parent_id }]));
};

/** An ISO 8601 date or date-time (a bare date is midnight UTC). */
const when = (args: Args, key: string): number | undefined => {
  const value = str(args, key);
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new ToolError(`${key} must be an ISO 8601 date or date-time`);
  return ms;
};

const listDocuments = async (env: McpEnv, { userId }: Caller, args: Args): Promise<unknown> => {
  const folderId = str(args, "folderId");
  const after = when(args, "updatedAfter") ?? -Infinity;
  const before = when(args, "updatedBefore") ?? Infinity;
  const folders = await folderMap(env.db, userId);

  let inFolder: Set<string> | null = null;
  if (folderId !== undefined) {
    if (!folders.has(folderId)) throw new ToolError(`Folder ${folderId} not found`);
    inFolder = new Set([folderId]);
    // Pull in subfolders until the set stops growing.
    for (let size = 0; size !== inFolder.size; ) {
      size = inFolder.size;
      for (const f of folders.values()) if (f.parentId && inFolder.has(f.parentId)) inFolder.add(f.id);
    }
  }

  const documents = (await readableDocuments(env.db, userId))
    .filter((d) => d.updated_at >= after && d.updated_at <= before)
    .filter((d) => !inFolder || (d.folder_id !== null && inFolder.has(d.folder_id)))
    .map((d) => {
      const folder = d.folder_id ? folders.get(d.folder_id) : undefined;
      return {
        id: d.id,
        title: d.title,
        shared: d.role === "editor",
        folder: folder ? { id: folder.id, name: folder.name, path: folder.path } : null,
        createdAt: d.created_at,
        updatedAt: d.updated_at,
      };
    });
  return { documents };
};

const listFolders = async (env: McpEnv, { userId }: Caller): Promise<unknown> => {
  const [folders, documents] = await Promise.all([folderMap(env.db, userId), readableDocuments(env.db, userId)]);
  return {
    folders: [...folders.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({ ...f, documentCount: documents.filter((d) => d.folder_id === f.id).length })),
  };
};

// --- reading one document ---

const RANGE_LIMIT_DEFAULT = 20;
const RANGE_CONTEXT_DEFAULT = 5;
const RANGE_MAX = 200;

const readDocument = async (env: McpEnv, { doc }: Access, args: Args): Promise<unknown> => {
  const from = str(args, "fromBlockId");
  const around = str(args, "aroundBlockId");
  if (from !== undefined && around !== undefined) throw new ToolError("Pass fromBlockId or aroundBlockId, not both");

  const includeEmpty = args.includeEmpty === true;
  const all = await env.rooms.getByName(doc.id).mcpBlocks();
  // Blank lines are layout, not content: dropped unless asked for.
  const blocks = includeEmpty ? all : all.filter((b) => b.text.trim() !== "");

  let start = 0;
  let end = blocks.length;
  const anchor = from ?? around;
  if (anchor !== undefined) {
    const at = blocks.findIndex((b) => b.blockId === anchor);
    if (at === -1) throw new ToolError(`Block ${anchor} not found in this document`);
    if (from !== undefined) {
      start = at;
      end = at + clamp(num(args, "limit"), RANGE_LIMIT_DEFAULT, 1, RANGE_MAX);
    } else {
      const context = clamp(num(args, "context"), RANGE_CONTEXT_DEFAULT, 0, RANGE_MAX);
      start = Math.max(0, at - context);
      end = at + context + 1;
    }
    end = Math.min(end, blocks.length);
  }
  return {
    id: doc.id,
    title: doc.title,
    updatedAt: doc.updated_at,
    totalBlocks: blocks.length,
    ...(anchor !== undefined
      ? { range: { start, end }, hasMoreBefore: start > 0, hasMoreAfter: end < blocks.length }
      : {}),
    ...(includeEmpty ? {} : { emptyBlocksOmitted: all.length - blocks.length }),
    blocks: blocks.slice(start, end),
  };
};

// --- search ---

const SEARCH_LIMIT_DEFAULT = 20;
const SEARCH_LIMIT_MAX = 100;
const SNIPPET_CHARS = 160;

/** About SNIPPET_CHARS of `text` centred on the match. */
const snippetAround = (text: string, at: number, length: number): string => {
  const pad = Math.max(0, Math.floor((SNIPPET_CHARS - length) / 2));
  const start = Math.max(0, at - pad);
  const end = Math.min(text.length, at + length + pad);
  return (start > 0 ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
};

type BlockText = { document_id: string; block_id: string; type: string; author: string; updated_at: number; text: string };

/**
 * Every word must appear in a block, anywhere and in any case. Ranked by the
 * whole phrase appearing, then how often the words do, with headings a little
 * above body text; ties go to the most recently edited.
 *
 * The index (block_text, three-letter pieces) narrows it down to the blocks
 * that can match. Words shorter than three letters aren't in it, so those are
 * only checked here; a query of nothing but short words reads every block.
 */
const search = async (env: McpEnv, { userId }: Caller, args: Args): Promise<unknown> => {
  if (typeof args.query !== "string") throw new ToolError("folio_search requires query");
  const phrase = args.query.toLowerCase().replace(/\s+/g, " ").trim();
  const words = [...new Set(phrase.split(" ").filter(Boolean))];
  if (words.length === 0) throw new ToolError("folio_search requires a non-empty query");
  const max = clamp(num(args, "limit"), SEARCH_LIMIT_DEFAULT, 1, SEARCH_LIMIT_MAX);

  const titles = new Map((await readableDocuments(env.db, userId)).map((d) => [d.id, d.title]));
  const match = words
    .filter((w) => [...w].length >= 3)
    .map((w) => `"${w.replaceAll('"', '""')}"`)
    .join(" AND ");
  const { results } = await env.db
    .prepare(
      `SELECT document_id, block_id, type, author, updated_at, text FROM block_text
        WHERE document_id IN (SELECT value FROM json_each(?)) ${match ? "AND block_text MATCH ?" : ""}`,
    )
    .bind(JSON.stringify([...titles.keys()]), ...(match ? [match] : []))
    .all<BlockText>();

  const hits = results.flatMap((b) => {
    const lower = b.text.toLowerCase();
    if (!words.every((w) => lower.includes(w))) return [];
    const phraseAt = words.length > 1 ? lower.indexOf(phrase) : -1;
    const [at, length] = phraseAt !== -1 ? [phraseAt, phrase.length] : [lower.indexOf(words[0]), words[0].length];
    const score =
      (phraseAt !== -1 ? 10 : 0) +
      words.reduce((sum, w) => sum + Math.min(lower.split(w).length - 1, 5), 0) +
      (b.type === "heading" ? 2 : 0);
    const hit = {
      documentId: b.document_id,
      documentTitle: titles.get(b.document_id),
      blockId: b.block_id,
      blockType: b.type,
      snippet: snippetAround(b.text, at, length),
      author: b.author,
      updatedAt: b.updated_at,
    };
    return [{ score, hit }];
  });
  hits.sort((a, b) => b.score - a.score || b.hit.updatedAt - a.hit.updatedAt);
  return { query: args.query, totalHits: hits.length, hits: hits.slice(0, max).map((h) => h.hit) };
};

// --- since you last looked ---

const diffSinceLastVisit = async (env: McpEnv, caller: Caller, { doc }: Access): Promise<unknown> => {
  const since = await lastVisit(env.db, doc.id, caller.watermark);
  // Never looked: empty, so a whole document doesn't read as new.
  if (since === null) return { added: [], edited: [], deleted: [], hasWatermark: false };
  return { ...(await env.rooms.getByName(doc.id).mcpChanges(since)), hasWatermark: true };
};

const markCaughtUp = async (env: McpEnv, caller: Caller, { doc }: Access): Promise<unknown> => {
  const now = Date.now();
  await visitStatement(env.db, doc.id, caller.watermark, now).run();
  return { ok: true, watermark: now };
};

/** Counts for every document changed since this key last looked at it. One it
 *  has never looked at is listed too, with nothing to count against. */
const whatsNew = async (env: McpEnv, caller: Caller): Promise<unknown> => {
  const [documents, visits] = await Promise.all([
    readableDocuments(env.db, caller.userId),
    env.db
      .prepare("SELECT document_id, last_visited_at FROM visits WHERE user_id = ?")
      .bind(caller.watermark)
      .all<{ document_id: string; last_visited_at: number }>(),
  ]);
  const lastLook = new Map(visits.results.map((v) => [v.document_id, v.last_visited_at]));
  const rows = await Promise.all(
    documents.map(async (d) => {
      const base = { documentId: d.id, title: d.title, updatedAt: d.updated_at };
      const since = lastLook.get(d.id);
      if (since === undefined) {
        return { ...base, hasWatermark: false, addedCount: null, editedCount: null, deletedCount: null };
      }
      // Any edit moves updated_at, so only documents that moved are asked.
      if (d.updated_at <= since) return null;
      const { added, edited, deleted } = await env.rooms.getByName(d.id).changeCounts(since);
      if (added + edited + deleted === 0) return null;
      return { ...base, hasWatermark: true, addedCount: added, editedCount: edited, deletedCount: deleted };
    }),
  );
  return { documents: rows.filter((r) => r !== null) };
};

const markAllCaughtUp = async (env: McpEnv, caller: Caller): Promise<unknown> => {
  const now = Date.now();
  const documents = await readableDocuments(env.db, caller.userId);
  if (documents.length > 0) {
    await env.db.batch(documents.map((d) => visitStatement(env.db, d.id, caller.watermark, now)));
  }
  return { ok: true, watermark: now, documents: documents.length };
};
