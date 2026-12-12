import type { Summary } from "./store";

/** Keep each JSON parameter well under D1's 2 MB value limit. */
const CHUNK_CHARS = 400_000;

/**
 * Write a document's summary to D1, so the desk, search and "what's new" never
 * have to ask a room: when it was last edited and by whom, its word count, and
 * the text of the blocks that changed. All or nothing, and safe to repeat.
 */
export const writeSummary = async (db: D1Database, documentId: string, s: Summary): Promise<void> => {
  const statements = [
    db
      .prepare(
        `UPDATE documents SET updated_at = MAX(updated_at, ?), word_count = ?,
           last_edited_by = COALESCE(?, last_edited_by) WHERE id = ?`,
      )
      .bind(s.updatedAt, s.wordCount, s.lastEditedBy, documentId),
    db
      .prepare("DELETE FROM block_text WHERE document_id = ? AND block_id IN (SELECT value FROM json_each(?))")
      .bind(documentId, JSON.stringify(s.changed.map((b) => b.blockId))),
  ];
  for (const chunk of chunks(s.changed.filter((b) => b.text !== ""))) {
    statements.push(
      db
        .prepare(
          `INSERT INTO block_text (document_id, block_id, type, author, updated_at, text)
           SELECT ?, value ->> 'blockId', value ->> 'type', value ->> 'author', value ->> 'updatedAt', value ->> 'text'
             FROM json_each(?)`,
        )
        .bind(documentId, JSON.stringify(chunk)),
    );
  }
  await db.batch(statements);
};

const chunks = (blocks: Summary["changed"]): Summary["changed"][] => {
  const out: Summary["changed"][] = [];
  let size = Infinity;
  for (const b of blocks) {
    if (size + b.text.length > CHUNK_CHARS) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1].push(b);
    size += b.text.length;
  }
  return out;
};
