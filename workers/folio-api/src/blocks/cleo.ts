import { changeOf } from "./diff";
import { blockMarkdown } from "./markdown";
import { liveRows, parse, textOf, type BlockRow } from "./rows";

/** What Cleo reads from a document's blocks: the port of reactionPayload
 *  (convex/diff.ts) and of the drafts in convex/documents.ts. */

export type ReactionItem = {
  blockId: string;
  type: string;
  author: string;
  text: string;
  prevText: string | null;
  nextText: string | null;
};
export type DeletedItem = Pick<ReactionItem, "blockId" | "type" | "author" | "text">;
export type ReactionPayload = {
  hasChanges: boolean;
  firstLook: boolean;
  added: ReactionItem[];
  edited: ReactionItem[];
  deleted: DeletedItem[];
};

/** What changed since Cleo last looked, with full text and the neighbouring
 *  blocks. On her first look (`since` null) the whole document is "added". */
export const reactionPayload = (rows: BlockRow[], since: number | null): ReactionPayload => {
  const live = liveRows(rows);
  const indexOf = new Map(live.map((r, i) => [r.block_id, i]));
  const item = (r: BlockRow): DeletedItem => ({
    blockId: r.block_id,
    type: r.type,
    author: r.author_name ?? r.author ?? "Nae",
    text: textOf(r.content),
  });
  const withContext = (r: BlockRow): ReactionItem => {
    const i = indexOf.get(r.block_id) ?? -1;
    return {
      ...item(r),
      prevText: i > 0 ? textOf(live[i - 1].content) : null,
      nextText: i !== -1 && i < live.length - 1 ? textOf(live[i + 1].content) : null,
    };
  };

  const out: ReactionPayload = { hasChanges: false, firstLook: since === null, added: [], edited: [], deleted: [] };
  if (since === null) out.added = live.map(withContext).filter((x) => x.text !== "");
  else {
    for (const r of rows) {
      const change = changeOf(r, since);
      if (change?.kind === "deleted") out.deleted.push(item(r));
      else if (change) out[change.kind].push(withContext(r));
    }
  }
  out.hasChanges = out.added.length + out.edited.length + out.deleted.length > 0;
  return out;
};

/** The whole document as markdown, blank lines left out. */
export const documentMarkdown = (rows: BlockRow[]): string =>
  liveRows(rows)
    .map((r) => blockMarkdown(parse(r.content), { underline: false }))
    .filter((t) => t.trim() !== "")
    .join("\n\n");
