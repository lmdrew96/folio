/** "Last looked at" watermarks (D1 `visits`). `watcher` is a Clerk user id,
 *  "claude" (Cleo) or "mcp:<keyId>". */

export const CLEO = "claude";

export const lastVisit = async (db: D1Database, documentId: string, watcher: string): Promise<number | null> =>
  (
    await db
      .prepare("SELECT last_visited_at AS at FROM visits WHERE document_id = ? AND user_id = ?")
      .bind(documentId, watcher)
      .first<{ at: number }>()
  )?.at ?? null;

export const visitStatement = (
  db: D1Database,
  documentId: string,
  watcher: string,
  at: number,
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO visits (document_id, user_id, last_visited_at) VALUES (?, ?, ?)
       ON CONFLICT (document_id, user_id) DO UPDATE SET last_visited_at = excluded.last_visited_at`,
    )
    .bind(documentId, watcher, at);
