import * as Y from "yjs";
import {
  computePositions,
  deepEqual,
  liveRows,
  MAX_BLOCK_CONTENT_BYTES,
  parse,
  stripStyle,
  textOf,
  authorOf,
  type BlockRow,
  type IncomingBlock,
} from "../blocks/rows";
import { wordCount } from "../blocks/diff";
import { FRAGMENT } from "./protocol";

/**
 * One document's own SQLite tables, inside its Durable Object. Everything here
 * is synchronous, and a Durable Object runs one thing at a time, so each method
 * is atomic without any locking.
 */

/** Yjs updates since the last compaction before they're merged again. */
export const COMPACT_AT = 100;
/** A stored update is split into rows of at most this (SQLite caps a row's size). */
const CHUNK_BYTES = 1_500_000;
/** How many messages a conversation keeps. */
export const MESSAGES_KEEP = 200;
/** A deleted block's row is kept at least this long. */
const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS blocks (
    block_id TEXT PRIMARY KEY,
    position REAL NOT NULL,
    type TEXT NOT NULL,
    content TEXT NOT NULL,
    author TEXT,
    author_name TEXT,
    created_at INTEGER NOT NULL,
    last_edited_at INTEGER NOT NULL,
    deleted_at INTEGER,
    previous_content TEXT,
    rev INTEGER NOT NULL             -- the save that last wrote this row
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    author TEXT NOT NULL,            -- Clerk user id, or "claude"
    author_name TEXT,
    kind TEXT NOT NULL,              -- chat | reaction | check
    content TEXT NOT NULL,
    summary TEXT,                    -- reactions only
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ydoc_updates (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    bytes BLOB NOT NULL,
    more INTEGER NOT NULL DEFAULT 0  -- 1 = this update continues in the next row
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export class RefusedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type MessageKind = "chat" | "reaction" | "check";
type MessageRow = {
  id: string;
  author: string;
  author_name: string | null;
  kind: MessageKind;
  content: string;
  summary: string | null;
  created_at: number;
};
export type Message = {
  id: string;
  author: string;
  authorName?: string;
  kind: MessageKind;
  content: string;
  summary?: string;
  createdAt: number;
};

/** What a room writes to D1 after edits, for views that span documents. */
export type Summary = {
  rev: number;
  updatedAt: number;
  lastEditedBy: string | null;
  wordCount: number;
  /** Every block changed since the last summary; text is "" for a deleted one. */
  changed: { blockId: string; type: string; author: string; updatedAt: number; text: string }[];
};

/** A whole document's content, written in one go (a review sheet, the import). */
export type RoomContent = {
  blocks: (Omit<BlockRow, "position"> & { position?: number })[];
  messages?: MessageRow[];
  updates: Uint8Array[];
};

/** How much a room holds. */
export type Census = { blocks: number; deleted: number; messages: number; ydocBytes: number; words: number };

const BLOCK_COLUMNS =
  "block_id, position, type, content, author, author_name, created_at, last_edited_at, deleted_at, previous_content";

export class RoomStore {
  private readonly sql: SqlStorage;
  /** Updates stored since the last compaction; counted once per wake-up. */
  private pending: number | null = null;

  constructor(private readonly storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
    this.sql = storage.sql;
    this.sql.exec(SCHEMA);
  }

  // --- meta ---

  getMeta(key: string): string | null {
    const [row] = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray();
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private num(key: string): number {
    return Number(this.getMeta(key) ?? 0);
  }

  // --- the Y.Doc ---

  /** Everything the client with this state vector is missing. The document's
   *  first opener finds a blank page already written here: BlockNote allows one
   *  root node, so two tabs each starting the page would collide. */
  syncFor(stateVector: Uint8Array): Uint8Array {
    let updates = this.updates();
    if (updates.length === 0) {
      // Rows without a Y.Doc means an import went wrong; a blank page here
      // would wipe them on the first save.
      if (this.rows().some((r) => r.deleted_at === null)) throw new RefusedError("NO_YDOC");
      const blank = blankDocument();
      this.appendUpdate(blank);
      updates = [blank];
    }
    const merged = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
    return Y.diffUpdate(merged, stateVector);
  }

  /** Store one update from an editor, compacting once enough pile up. */
  push(update: Uint8Array): void {
    try {
      Y.decodeUpdate(update);
    } catch {
      // Stored, it would break every later read of the document.
      throw new RefusedError("BAD_UPDATE");
    }
    this.appendUpdate(update);
    if (this.pendingCount() >= COMPACT_AT) this.compact();
  }

  /** Every stored update, oldest first. Read when someone opens the document,
   *  and to compact, never to find out whether something changed. */
  updates(): Uint8Array[] {
    const out: Uint8Array[] = [];
    let parts: Uint8Array[] = [];
    for (const row of this.sql.exec<{ bytes: ArrayBuffer; more: number }>(
      "SELECT bytes, more FROM ydoc_updates ORDER BY seq",
    )) {
      parts.push(new Uint8Array(row.bytes));
      if (row.more) continue;
      out.push(parts.length === 1 ? parts[0] : concat(parts));
      parts = [];
    }
    return out;
  }

  private pendingCount(): number {
    this.pending ??= this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ydoc_updates WHERE more = 0")
      .one().n;
    return this.pending;
  }

  private appendUpdate(update: Uint8Array): void {
    const count = this.pendingCount();
    for (let at = 0; at === 0 || at < update.byteLength; at += CHUNK_BYTES) {
      const end = Math.min(at + CHUNK_BYTES, update.byteLength);
      this.sql.exec(
        "INSERT INTO ydoc_updates (bytes, more) VALUES (?, ?)",
        // A copy: the view may be part of a larger socket frame.
        update.slice(at, end).buffer,
        end < update.byteLength ? 1 : 0,
      );
    }
    this.pending = count + 1;
  }

  /** Merge the log into one update. Y.mergeUpdates keeps everything (nothing
   *  is garbage-collected), so undo in an open editor still works. */
  private compact(): void {
    const merged = Y.mergeUpdates(this.updates());
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM ydoc_updates");
      this.pending = 0;
      this.appendUpdate(merged);
    });
  }

  // --- block rows ---

  rows(): BlockRow[] {
    return this.sql.exec<BlockRow>(`SELECT ${BLOCK_COLUMNS} FROM blocks`).toArray();
  }

  /**
   * Bring the rows in line with the document the editor sent (the port of
   * convex/blocks.ts reconcile). Returns whether anything changed.
   *   new id → insert · changed → update, crediting `actor` if the words or
   *   structure changed, not just the styling · moved → position only ·
   *   gone → tombstone · back again (undo) → revived
   */
  reconcile(blocks: IncomingBlock[], actor: { userId: string; displayName: string | null }, now = Date.now()): boolean {
    for (const b of blocks) {
      if (new TextEncoder().encode(b.content).length > MAX_BLOCK_CONTENT_BYTES) throw new RefusedError("BLOCK_TOO_LARGE");
    }
    const existing = new Map(this.rows().map((r) => [r.block_id, r]));
    const positions = computePositions(blocks, existing);
    const rev = this.num("rev") + 1;
    let changed = false;
    let edited = false;

    this.storage.transactionSync(() => {
      const seen = new Set<string>();
      blocks.forEach((b, i) => {
        if (seen.has(b.blockId)) return; // ids are unique in a document
        seen.add(b.blockId);
        const row = existing.get(b.blockId);
        const position = positions[i];

        if (!row || row.deleted_at !== null) {
          this.sql.exec(
            `INSERT INTO blocks (block_id, position, type, content, author, author_name, created_at, last_edited_at, rev)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (block_id) DO UPDATE SET position = excluded.position, type = excluded.type,
               content = excluded.content, author = excluded.author, author_name = excluded.author_name,
               last_edited_at = excluded.last_edited_at, deleted_at = NULL, rev = excluded.rev`,
            b.blockId, position, b.type, b.content, actor.userId, actor.displayName, now, now, rev,
          );
          changed = edited = true;
          return;
        }

        const before = row.content === b.content ? null : parse(row.content);
        const after = before === null ? null : parse(b.content);
        const contentChanged = row.type !== b.type || (before !== null && !deepEqual(before, after));
        if (contentChanged) {
          const meaningful = row.type !== b.type || !deepEqual(stripStyle(before), stripStyle(after));
          if (meaningful) {
            this.sql.exec(
              `UPDATE blocks SET position = ?, type = ?, content = ?, previous_content = ?, author = ?, author_name = ?,
                 last_edited_at = ?, rev = ? WHERE block_id = ?`,
              position, b.type, b.content, row.content, actor.userId, actor.displayName, now, rev, b.blockId,
            );
            edited = true;
          } else {
            // Styling: stored so it renders, but nobody's "edit".
            this.sql.exec("UPDATE blocks SET position = ?, content = ? WHERE block_id = ?", position, b.content, b.blockId);
          }
          changed = true;
        } else if (row.position !== position) {
          this.sql.exec("UPDATE blocks SET position = ? WHERE block_id = ?", position, b.blockId);
          changed = true;
        }
      });

      for (const row of existing.values()) {
        if (row.deleted_at !== null || seen.has(row.block_id)) continue;
        this.sql.exec("UPDATE blocks SET deleted_at = ?, rev = ? WHERE block_id = ?", now, rev, row.block_id);
        changed = edited = true;
      }

      if (changed) {
        this.setMeta("rev", String(rev));
        this.setMeta("changed_at", String(now));
        if (edited) this.setMeta("last_edited_by", actor.userId);
      }
    });
    return changed;
  }

  // --- summary for D1 ---

  hasUnsentSummary(): boolean {
    return this.num("rev") > this.num("summarized_rev");
  }

  summary(): Summary {
    const rows = this.rows();
    const changed = this.sql
      .exec<BlockRow>(`SELECT ${BLOCK_COLUMNS} FROM blocks WHERE rev > ?`, this.num("summarized_rev"))
      .toArray();
    return {
      rev: this.num("rev"),
      updatedAt: this.num("changed_at"),
      lastEditedBy: this.getMeta("last_edited_by"),
      wordCount: wordCount(rows),
      changed: changed.map((r) => ({
        blockId: r.block_id,
        type: r.type,
        author: authorOf(r),
        updatedAt: r.last_edited_at,
        text: r.deleted_at === null ? textOf(r.content) : "",
      })),
    };
  }

  /** D1 has everything up to `rev`; edits made meanwhile stay unsent. */
  summarySent(rev: number): void {
    this.setMeta("summarized_rev", String(rev));
  }

  // --- tombstones ---

  hasTombstones(): boolean {
    return this.sql.exec("SELECT 1 FROM blocks WHERE deleted_at IS NOT NULL LIMIT 1").toArray().length > 0;
  }

  /** Forget deleted blocks that are past retention and that every watcher has
   *  already looked past, so no diff could still show them. */
  purgeTombstones(oldestWatermark: number | null, now = Date.now()): void {
    const cutoff = Math.min(now - TOMBSTONE_RETENTION_MS, oldestWatermark ?? Infinity);
    this.sql.exec("DELETE FROM blocks WHERE deleted_at IS NOT NULL AND deleted_at < ?", cutoff);
  }

  // --- conversation ---

  messages(limit = MESSAGES_KEEP): Message[] {
    return this.sql
      .exec<MessageRow>(
        "SELECT id, author, author_name, kind, content, summary, created_at FROM messages ORDER BY seq DESC LIMIT ?",
        limit,
      )
      .toArray()
      .reverse()
      .map((m) => ({
        id: m.id,
        author: m.author,
        kind: m.kind,
        content: m.content,
        createdAt: m.created_at,
        ...(m.author_name !== null ? { authorName: m.author_name } : {}),
        ...(m.summary !== null ? { summary: m.summary } : {}),
      }));
  }

  addMessage(m: Omit<MessageRow, "id" | "created_at">, now = Date.now()): string {
    const id = crypto.randomUUID();
    this.insertMessage({ ...m, id, created_at: now });
    this.sql.exec(
      "DELETE FROM messages WHERE seq <= (SELECT seq FROM messages ORDER BY seq DESC LIMIT 1 OFFSET ?)",
      MESSAGES_KEEP,
    );
    return id;
  }

  private insertMessage(m: MessageRow): void {
    this.sql.exec(
      "INSERT INTO messages (id, author, author_name, kind, content, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      m.id, m.author, m.author_name, m.kind, m.content, m.summary, m.created_at,
    );
  }

  // --- whole-document write ---

  isEmpty(): boolean {
    const { blocks, deleted, messages, ydocBytes } = this.census();
    return blocks + deleted + messages + ydocBytes === 0;
  }

  census(): Census {
    const rows = this.rows();
    const one = (query: string): number => this.sql.exec<{ n: number }>(query).one().n;
    return {
      blocks: rows.filter((r) => r.deleted_at === null).length,
      deleted: rows.filter((r) => r.deleted_at !== null).length,
      messages: one("SELECT COUNT(*) AS n FROM messages"),
      ydocBytes: one("SELECT COALESCE(SUM(LENGTH(bytes)), 0) AS n FROM ydoc_updates"),
      words: wordCount(rows),
    };
  }

  /** Replace everything in the room with `content`, all or nothing. */
  replaceContent(content: RoomContent): void {
    const updates = content.updates.length > 1 ? [Y.mergeUpdates(content.updates)] : content.updates;
    const rev = this.num("rev") + 1;
    this.storage.transactionSync(() => {
      for (const t of ["blocks", "messages", "ydoc_updates"]) this.sql.exec(`DELETE FROM ${t}`);
      this.pending = 0;
      for (const u of updates) this.appendUpdate(u);
      content.blocks.forEach((b, i) =>
        this.sql.exec(
          `INSERT INTO blocks (${BLOCK_COLUMNS}, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          b.block_id, b.position ?? i + 1, b.type, b.content, b.author, b.author_name, b.created_at,
          b.last_edited_at, b.deleted_at, b.previous_content, rev,
        ),
      );
      for (const m of content.messages ?? []) this.insertMessage(m);
      const latest = liveRows(this.rows()).reduce<BlockRow | null>(
        (best, r) => (best === null || r.last_edited_at > best.last_edited_at ? r : best),
        null,
      );
      this.setMeta("rev", String(rev));
      // 0 never moves the document's own updated_at (D1 keeps the later one).
      this.setMeta("changed_at", "0");
      if (latest?.author) this.setMeta("last_edited_by", latest.author);
    });
  }
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
};

/** A document with one empty paragraph, as BlockNote stores it in Yjs. */
export const blankDocument = (): Uint8Array => {
  const doc = new Y.Doc();
  const container = new Y.XmlElement("blockContainer");
  container.setAttribute("id", crypto.randomUUID());
  container.insert(0, [new Y.XmlElement("paragraph")]);
  const group = new Y.XmlElement("blockGroup");
  group.insert(0, [container]);
  doc.getXmlFragment(FRAGMENT).insert(0, [group]);
  return Y.encodeStateAsUpdate(doc);
};
