/**
 * Owner or accepted-share access to a document, on D1: the port of
 * convex/access.ts `resolveAccessForUser`. Returns null for "not found" and
 * "found but no access" alike, so a caller never learns whether a document it
 * can't open exists. Soft-deleted documents count as not found.
 */
export type Role = "owner" | "editor";

/** A `documents` row as D1 returns it. */
export type DocumentRow = {
  id: string;
  owner_id: string;
  title: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  folder_id: string | null;
  font_family: string | null;
  word_goal: number | null;
  editor: string | null;
  kind: string | null;
  application_prompt: string | null;
  application_word_limit: number | null;
  application_image_key: string | null;
  word_count: number;
  last_edited_by: string | null;
};

export type Access = { doc: DocumentRow; role: Role };

/** Any document row by id, deleted or not. Ownership checks are the caller's. */
export const getDocument = (db: D1Database, documentId: string): Promise<DocumentRow | null> =>
  db.prepare("SELECT * FROM documents WHERE id = ?").bind(documentId).first<DocumentRow>();

export type ReadableDocument = Pick<DocumentRow, "id" | "title" | "created_at" | "updated_at" | "folder_id"> & { role: Role };

/** Every document someone can open, most recently edited first: resolveAccess's
 *  rule applied to the whole set at once. A shared one has no folder, because
 *  filing is the owner's own. */
export const readableDocuments = async (db: D1Database, userId: string): Promise<ReadableDocument[]> => {
  const { results } = await db
    .prepare(
      `SELECT id, title, created_at, updated_at, folder_id, 'owner' AS role
         FROM documents WHERE owner_id = ? AND deleted_at IS NULL
       UNION ALL
       SELECT id, title, created_at, updated_at, NULL, 'editor'
         FROM documents
        WHERE deleted_at IS NULL AND owner_id != ? AND id IN (
          SELECT document_id FROM document_shares WHERE user_id = ? AND accepted_at IS NOT NULL)
       ORDER BY updated_at DESC`,
    )
    .bind(userId, userId, userId)
    .all<ReadableDocument>();
  return results;
};

export const resolveAccess = async (
  db: D1Database,
  documentId: string,
  userId: string,
): Promise<Access | null> => {
  const doc = await getDocument(db, documentId);
  if (!doc || doc.deleted_at !== null) return null;
  if (doc.owner_id === userId) return { doc, role: "owner" };

  // Any accepted row, not a unique one: the same person can hold two share
  // rows if they were invited at two emails before signing up.
  const share = await db
    .prepare(
      "SELECT 1 AS ok FROM document_shares WHERE document_id = ? AND user_id = ? AND accepted_at IS NOT NULL LIMIT 1",
    )
    .bind(documentId, userId)
    .first<{ ok: number }>();
  return share ? { doc, role: "editor" } : null;
};
