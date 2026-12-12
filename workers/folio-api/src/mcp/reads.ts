import { changeOf, type ChangeKind } from "../blocks/diff";
import { blockMarkdown } from "../blocks/markdown";
import { authorOf, liveRows, parse, type BlockRow } from "../blocks/rows";

/** What the MCP tools read from one document's blocks. Run inside its DocRoom. */

export type McpBlock = { blockId: string; type: string; author: string; text: string };

/** Live blocks in order, as markdown. */
export const mcpBlocks = (rows: BlockRow[]): McpBlock[] =>
  liveRows(rows).map((r) => ({
    blockId: r.block_id,
    type: r.type,
    author: authorOf(r),
    text: blockMarkdown(parse(r.content)),
  }));

/** One line, built from the markdown so list items aren't squashed together. */
const preview = (content: string, max = 100): string => {
  const text = blockMarkdown(parse(content)).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export type McpChange = { blockId: string; type: string; preview: string; author: string; at: number };
export type McpChanges = Record<ChangeKind, McpChange[]>;

/** What changed since `since`, newest first. */
export const mcpChanges = (rows: BlockRow[], since: number): McpChanges => {
  const out: McpChanges = { added: [], edited: [], deleted: [] };
  for (const r of rows) {
    const change = changeOf(r, since);
    if (!change) continue;
    out[change.kind].push({
      blockId: r.block_id,
      type: r.type,
      preview: preview(r.content),
      author: authorOf(r),
      at: change.at,
    });
  }
  for (const list of Object.values(out)) list.sort((a, b) => b.at - a.at);
  return out;
};

export const changeCounts = (rows: BlockRow[], since: number): Record<ChangeKind, number> => {
  const counts: Record<ChangeKind, number> = { added: 0, edited: 0, deleted: 0 };
  for (const r of rows) {
    const change = changeOf(r, since);
    if (change) counts[change.kind]++;
  }
  return counts;
};
