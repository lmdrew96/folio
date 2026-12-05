/**
 * Owner or accepted-share access to a document, on D1: the port of
 * convex/access.ts `resolveAccessForUser`. Returns null for "not found" and
 * "found but no access" alike, so a caller never learns whether a document it
 * can't open exists.
 */
export type Role = "owner" | "editor";
export type Access = { documentId: string; ownerId: string; role: Role };

export const resolveAccess = async (
  db: D1Database,
  documentId: string,
  userId: string,
): Promise<Access | null> => {
  const doc = await db
    .prepare("SELECT owner_id FROM documents WHERE id = ? AND deleted_at IS NULL")
    .bind(documentId)
    .first<{ owner_id: string }>();
  if (!doc) return null;
  if (doc.owner_id === userId) return { documentId, ownerId: doc.owner_id, role: "owner" };

  // Any accepted row, not a unique one: the same person can hold two share
  // rows if they were invited at two emails before signing up.
  const share = await db
    .prepare(
      "SELECT 1 AS ok FROM document_shares WHERE document_id = ? AND user_id = ? AND accepted_at IS NOT NULL LIMIT 1",
    )
    .bind(documentId, userId)
    .first<{ ok: number }>();
  return share ? { documentId, ownerId: doc.owner_id, role: "editor" } : null;
};
