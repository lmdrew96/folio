import { diffWords } from "diff";
import { blockMarkdown } from "./markdown";
import { liveRows, parse, textOf, wordsIn, type BlockRow } from "./rows";

/**
 * What changed in a document since someone last looked: the port of
 * convex/diff.ts, as plain functions over a document's block rows. `since` is
 * the watcher's watermark (D1 `visits`), or null if they've never looked.
 */

export type ChangeKind = "added" | "edited" | "deleted";

/** How a block changed after `since`, if it did: the diff's one rule. */
export const changeOf = (r: BlockRow, since: number): { kind: ChangeKind; at: number } | null => {
  // Adding or removing a block with no text (the empty line an editor keeps at
  // the end, say) isn't news. Emptying one still counts, as an edit.
  const blank = () => textOf(r.content) === "";
  if (r.deleted_at !== null) return r.deleted_at > since && !blank() ? { kind: "deleted", at: r.deleted_at } : null;
  if (r.created_at > since) return blank() ? null : { kind: "added", at: r.created_at };
  if (r.last_edited_at > since) return { kind: "edited", at: r.last_edited_at };
  return null;
};

const PREVIEW_CHARS = 100;
const preview = (content: string): string => {
  const text = textOf(content);
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
};

/** Strip the indent every line shares. A nested list item is one block whose
 *  depth arrives as leading spaces; on its own, 4+ would read as code. */
const dedent = (md: string): string => {
  const lines = md.split("\n");
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  return Number.isFinite(indent) && indent > 0 ? lines.map((l) => l.slice(indent)).join("\n") : md;
};

export type DiffPart = { value: string; added?: boolean; removed?: boolean };

/** Characters of unchanged text kept on each side of a change. */
const DIFF_CONTEXT = 60;

const editDiff = (before: string, after: string): DiffPart[] => {
  const parts = diffWords(textOf(before), textOf(after));
  return parts.map((part, i): DiffPart => {
    if (part.added || part.removed) {
      return { value: part.value, ...(part.added ? { added: true } : { removed: true }) };
    }
    if (part.value.length <= DIFF_CONTEXT * 2) return { value: part.value };
    const head = part.value.slice(0, DIFF_CONTEXT);
    const tail = part.value.slice(-DIFF_CONTEXT);
    if (i === 0) return { value: `…${tail}` };
    return { value: i === parts.length - 1 ? `${head}…` : `${head}…${tail}` };
  });
};

export type DiffItem = {
  blockId: string;
  type: string;
  preview: string;
  diff?: DiffPart[]; // edited blocks with a previous version
  markdown?: string; // added and deleted blocks, whole
  author?: string;
  authorName?: string;
  at: number;
};
export type Diff = { added: DiffItem[]; edited: DiffItem[]; deleted: DiffItem[]; hasWatermark: boolean };

/** The changes panel's view. Never looked → empty, so a whole document doesn't
 *  read as new. */
export const diffSince = (rows: BlockRow[], since: number | null): Diff => {
  const out: Diff = { added: [], edited: [], deleted: [], hasWatermark: since !== null };
  if (since === null) return out;
  for (const r of rows) {
    const change = changeOf(r, since);
    if (!change) continue;
    const item: DiffItem = {
      blockId: r.block_id,
      type: r.type,
      preview: preview(r.content),
      at: change.at,
      ...(r.author !== null ? { author: r.author } : {}),
      ...(r.author_name !== null ? { authorName: r.author_name } : {}),
    };
    if (change.kind !== "edited") {
      item.markdown = dedent(blockMarkdown(parse(r.content), { underline: false }));
    } else if (r.previous_content !== null) {
      item.diff = editDiff(r.previous_content, r.content);
    }
    out[change.kind].push(item);
  }
  for (const list of [out.added, out.edited, out.deleted]) list.sort((a, b) => b.at - a.at);
  return out;
};

/** Roughly how many words `userId` added since `since`: new blocks they wrote,
 *  plus growth in blocks they edited (a block keeps one previous version, so
 *  several edits count as the last one). */
export const wordsAdded = (rows: BlockRow[], userId: string, since: number): number => {
  let total = 0;
  for (const r of rows) {
    if (r.author !== userId || r.deleted_at !== null || r.last_edited_at < since) continue;
    const now = wordsIn(textOf(r.content));
    if (r.created_at >= since) total += now;
    else if (r.previous_content !== null) total += Math.max(0, now - wordsIn(textOf(r.previous_content)));
  }
  return total;
};

/** Total words in the document, counted as one run of text. */
export const wordCount = (rows: BlockRow[]): number =>
  wordsIn(liveRows(rows).map((r) => textOf(r.content)).join(" ").trim().replace(/\s+/g, " "));
