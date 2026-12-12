import type { Rooms } from "./http";

/** How long a deleted document can still be restored. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Erase documents deleted more than 30 days ago: the room's storage, the
 * application screenshot, then everything D1 holds. D1 goes last, so a purge
 * that fails partway is picked up again the next day. Run daily by the Cron
 * Trigger in wrangler.jsonc.
 */
export const purgeDeletedDocuments = async (
  env: { db: D1Database; files: R2Bucket; rooms: Rooms },
  now = Date.now(),
): Promise<number> => {
  const { results } = await env.db
    .prepare("SELECT id, application_image_key FROM documents WHERE deleted_at IS NOT NULL AND deleted_at <= ?")
    .bind(now - RETENTION_MS)
    .all<{ id: string; application_image_key: string | null }>();
  for (const doc of results) {
    await env.rooms.getByName(doc.id).erase();
    if (doc.application_image_key) await env.files.delete(doc.application_image_key);
    await env.db.batch([
      ...["document_shares", "visits", "block_text"].map((t) =>
        env.db.prepare(`DELETE FROM ${t} WHERE document_id = ?`).bind(doc.id),
      ),
      env.db.prepare("DELETE FROM documents WHERE id = ?").bind(doc.id),
    ]);
  }
  return results.length;
};
