import { blockText } from "./markdown";

/**
 * A document's block rows, as its DocRoom stores them: one row per BlockNote
 * block, keyed by the block's own id. They're a derived copy of the Y.Doc,
 * kept so the changes panel, attribution, Cleo, search and the MCP door can
 * read the document without Yjs.
 */
export type BlockRow = {
  block_id: string;
  position: number; // fractional, so an insert doesn't renumber the rest
  type: string;
  content: string; // ProseMirror node JSON
  author: string | null; // Clerk user id, or "claude"
  author_name: string | null; // display name when it was written
  created_at: number;
  last_edited_at: number;
  deleted_at: number | null; // tombstone, so a diff can still show it
  previous_content: string | null; // just before the latest edit, for the diff
};

/** What the editor sends: the whole document, in order. */
export type IncomingBlock = { blockId: string; type: string; content: string };

/** The most one block's JSON can be. */
export const MAX_BLOCK_CONTENT_BYTES = 450_000;

export const parse = (content: string): unknown => JSON.parse(content);
export const textOf = (content: string): string => blockText(parse(content));
export const wordsIn = (text: string): number => (text ? text.split(/\s+/).length : 0);

/** Live rows in document order. */
export const liveRows = (rows: BlockRow[]): BlockRow[] =>
  rows.filter((r) => r.deleted_at === null).sort((a, b) => a.position - b.position);

/** Cleo's blocks say "claude"; a person's carry their display name. */
export const authorOf = (r: Pick<BlockRow, "author" | "author_name">): string =>
  r.author === "claude" ? "claude" : (r.author_name ?? "unknown");

// Marks/attrs that only change how text looks, not what it says. A
// document-wide font or colour pass touches every block without touching a
// word, and shouldn't read as hundreds of edits.
const STYLE_MARK_TYPES = new Set(["bold", "italic", "underline", "strike", "textStyle", "highlight"]);
const STYLE_ATTR_KEYS = ["textAlign", "fontSize", "lineHeight", "indent"];

/** A node without its purely visual marks and attrs, recursively. */
export const stripStyle = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(stripStyle);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "marks" && Array.isArray(value)) {
      const kept = (value as { type?: string }[]).filter((m) => !STYLE_MARK_TYPES.has(m.type ?? ""));
      if (kept.length) out.marks = kept;
      continue;
    }
    if (key === "attrs" && value && typeof value === "object") {
      const attrs = { ...(value as Record<string, unknown>) };
      for (const k of STYLE_ATTR_KEYS) delete attrs[k];
      if (Object.keys(attrs).length) out.attrs = attrs;
      continue;
    }
    out[key] = key === "content" ? stripStyle(value) : value;
  }
  return out;
};

/** Deep equality that ignores key order (older rows, imported in
 *  Dec 2026, can have their keys in a different order than the editor writes them). */
export const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  if (keys.length !== Object.keys(bo).length) return false;
  return keys.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]));
};

/**
 * A position for each block, in document order, keeping a block's existing one
 * while it's still increasing. New and moved blocks get the midpoint between
 * their neighbours (±1 at the ends), so an insert only writes its own row.
 */
export const computePositions = (
  blocks: { blockId: string }[],
  existing: Map<string, { position: number }>,
): number[] => {
  const out: number[] = [];
  let prev: number | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const own = existing.get(blocks[i].blockId);
    if (own !== undefined && (prev === null || own.position > prev)) {
      out.push(own.position);
      prev = own.position;
      continue;
    }
    // The next block that can keep its position bounds the new one above.
    let upper: number | null = null;
    for (let j = i + 1; j < blocks.length; j++) {
      const later = existing.get(blocks[j].blockId);
      if (later !== undefined && (prev === null || later.position > prev)) {
        upper = later.position;
        break;
      }
    }
    const next: number =
      prev === null ? (upper === null ? 0 : upper - 1) : upper === null ? prev + 1 : (prev + upper) / 2;
    out.push(next);
    prev = next;
  }
  return out;
};
