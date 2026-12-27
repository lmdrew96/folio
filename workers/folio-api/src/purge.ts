import type { Rooms } from "./http";
import { imagesPrefix } from "./images";

/** How long a deleted document can still be restored. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Delete everything stored under `prefix`. R2 lists up to 1,000 at a time. */
const deleteAll = async (files: R2Bucket, prefix: string): Promise<void> => {
  let cursor: string | undefined;
  do {
    const page = await files.list({ prefix, cursor });
    if (page.objects.length) await files.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
};

/**
 * Erase documents deleted more than 30 days ago: the room's storage, the
 * application screenshot, the pictures in its text, then everything D1 holds. D1 goes last, so a purge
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
    await deleteAll(env.files, imagesPrefix(doc.id));
    await env.db.batch([
      ...["document_shares", "visits", "block_text"].map((t) =>
        env.db.prepare(`DELETE FROM ${t} WHERE document_id = ?`).bind(doc.id),
      ),
      env.db.prepare("DELETE FROM documents WHERE id = ?").bind(doc.id),
    ]);
  }
  return results.length;
};
