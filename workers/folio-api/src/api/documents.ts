import { getDocument, resolveAccess, type Access, type DocumentRow } from "../access";
import {
  badRequest,
  json,
  noContent,
  notFound,
  numOrNull,
  opt,
  optStr,
  readBody,
  str,
  strOrNull,
  type Ctx,
} from "../http";
import { ownFolder } from "./folders";
import { rememberFriend } from "./friends";

/**
 * Document metadata: the port of the metadata half of convex/documents.ts.
 * What reads a document's text is in live.ts; the 30-day purge of deleted
 * documents is in ../purge.ts.
 *
 * Response shapes match what the Convex functions returned (`_id`, unset
 * fields omitted), so the client swap in CF 2b is mostly a transport change.
 */

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const imagePrefix = (documentId: string): string => `applications/${documentId}/`;
const imageUrl = (documentId: string): string => `/documents/${documentId}/application/image`;

const requireAccess = async (ctx: Ctx, documentId: string): Promise<Access> => {
  const access = await resolveAccess(ctx.db, documentId, ctx.userId);
  if (!access) throw notFound();
  return access;
};

const requireOwner = async (ctx: Ctx, documentId: string): Promise<Access> => {
  const access = await requireAccess(ctx, documentId);
  if (access.role !== "owner") throw notFound();
  return access;
};

/** The full document as documents.get returned it, with the caller's role. */
const fullDocument = (doc: DocumentRow, role: Access["role"]) => ({
  _id: doc.id,
  _creationTime: doc.created_at,
  ownerId: doc.owner_id,
  title: doc.title,
  createdAt: doc.created_at,
  updatedAt: doc.updated_at,
  deletedAt: opt(doc.deleted_at),
  fontFamily: opt(doc.font_family),
  wordGoal: opt(doc.word_goal),
  folderId: opt(doc.folder_id),
  editor: opt(doc.editor),
  kind: opt(doc.kind),
  application:
    doc.application_prompt === null
      ? undefined
      : {
          prompt: doc.application_prompt,
          wordLimit: opt(doc.application_word_limit),
          imageKey: opt(doc.application_image_key),
        },
  role,
});

/** GET /documents: everything the caller owns or has an accepted share on,
 *  most recently edited first, each tagged with the caller's role. */
export const listDocuments = async (ctx: Ctx): Promise<Response> => {
  const { results } = await ctx.db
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
    .bind(ctx.userId, ctx.userId, ctx.userId)
    .all<{
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
      folder_id: string | null;
      role: "owner" | "editor";
    }>();
  return json(
    results.map((d) => ({
      _id: d.id,
      title: d.title,
      createdAt: d.created_at,
      updatedAt: d.updated_at,
      role: d.role,
      // The owner's private filing; never exposed on a shared row.
      folderId: opt(d.folder_id),
    })),
  );
};

/** GET /documents/:id */
export const getDocumentRoute = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const { doc, role } = await requireAccess(ctx, documentId);
  return json(fullDocument(doc, role));
};

/** POST /documents { folderId? } → { id }: a fresh, untitled BlockNote document. */
export const createDocument = async (ctx: Ctx, request: Request): Promise<Response> => {
  const folderId = optStr(await readBody(request), "folderId");
  if (folderId) await ownFolder(ctx.db, folderId, ctx.userId);
  const id = crypto.randomUUID();
  const now = Date.now();
  await ctx.db
    .prepare(
      `INSERT INTO documents (id, owner_id, title, created_at, updated_at, folder_id, editor)
       VALUES (?, ?, 'Untitled', ?, ?, ?, 'blocknote')`,
    )
    .bind(id, ctx.userId, now, now, folderId ?? null)
    .run();
  return json({ id }, 201);
};

/**
 * PATCH /documents/:id { title?, folderId?, fontFamily?, wordGoal? }.
 * Title and folder are the owner's; font and word goal are anyone's who can
 * edit. Filing deliberately leaves updated_at alone (it isn't an edit and
 * shouldn't jump the document up "last edited"); everything else bumps it.
 */
export const updateDocument = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  const body = await readBody(request);
  const title = optStr(body, "title");
  const folderId = strOrNull(body, "folderId");
  const fontFamily = optStr(body, "fontFamily");
  const wordGoal = numOrNull(body, "wordGoal");

  const access = await requireAccess(ctx, documentId);
  if ((title !== undefined || folderId !== undefined) && access.role !== "owner") throw notFound();
  if (folderId) await ownFolder(ctx.db, folderId, ctx.userId);
  if (wordGoal !== undefined && wordGoal !== null && wordGoal <= 0) {
    throw badRequest("Word goal must be a positive number");
  }

  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  if (title !== undefined) {
    sets.push("title = ?");
    values.push(title.trim() || "Untitled");
  }
  if (folderId !== undefined) {
    sets.push("folder_id = ?");
    values.push(folderId);
  }
  if (fontFamily !== undefined) {
    sets.push("font_family = ?");
    values.push(fontFamily);
  }
  if (wordGoal !== undefined) {
    sets.push("word_goal = ?");
    values.push(wordGoal);
  }
  if (sets.length === 0) throw badRequest("Nothing to change");
  if (title !== undefined || fontFamily !== undefined || wordGoal !== undefined) {
    sets.push("updated_at = ?");
    values.push(Date.now());
  }

  await ctx.db
    .prepare(`UPDATE documents SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...values, documentId)
    .run();
  return noContent();
};

/** DELETE /documents/:id: soft delete, so the client can offer Undo.
 *  Anyone who has it open is disconnected. */
export const deleteDocument = async (ctx: Ctx, documentId: string): Promise<Response> => {
  await requireOwner(ctx, documentId);
  await ctx.db.prepare("UPDATE documents SET deleted_at = ? WHERE id = ?").bind(Date.now(), documentId).run();
  await ctx.rooms.getByName(documentId).disconnect();
  return noContent();
};

/** POST /documents/:id/restore: undo a pending delete. A no-op if there's
 *  nothing pending. */
export const restoreDocument = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const doc = await getDocument(ctx.db, documentId);
  if (!doc || doc.owner_id !== ctx.userId) throw notFound();
  if (doc.deleted_at !== null) {
    await ctx.db
      .prepare("UPDATE documents SET deleted_at = NULL, updated_at = ? WHERE id = ?")
      .bind(Date.now(), documentId)
      .run();
  }
  return noContent();
};

/** GET /documents/:id/application → { prompt, wordLimit, imageUrl } or null. */
export const getApplication = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const access = await resolveAccess(ctx.db, documentId, ctx.userId);
  const doc = access?.doc;
  if (!doc || doc.application_prompt === null) return json(null);
  return json({
    prompt: doc.application_prompt,
    wordLimit: doc.application_word_limit,
    imageUrl: doc.application_image_key ? imageUrl(documentId) : null,
  });
};

/**
 * PUT /documents/:id/application { prompt, wordLimit, imageKey? }: what the
 * document is written for. Any collaborator can set it. `imageKey` is a key
 * from the image upload route; null removes the screenshot, and leaving it
 * out keeps the current one.
 */
export const setApplication = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  const body = await readBody(request);
  const prompt = str(body, "prompt").trim();
  const wordLimit = numOrNull(body, "wordLimit") ?? null;
  const imageKey = strOrNull(body, "imageKey");

  const { doc } = await requireAccess(ctx, documentId);
  if (wordLimit !== null && (!Number.isInteger(wordLimit) || wordLimit <= 0)) {
    throw badRequest("Word limit must be a whole number above 0");
  }
  const previous = doc.application_image_key;
  const next = imageKey === undefined ? previous : imageKey;
  if (next !== null && next !== previous) {
    if (!next.startsWith(imagePrefix(documentId)) || !(await ctx.files.head(next))) {
      throw badRequest("That screenshot wasn't uploaded to this document");
    }
  }
  if (!prompt && !next) throw badRequest("Add the prompt's text or a screenshot of it");

  await ctx.db
    .prepare(
      `UPDATE documents SET application_prompt = ?, application_word_limit = ?, application_image_key = ?
       WHERE id = ?`,
    )
    .bind(prompt, wordLimit, next, documentId)
    .run();
  if (previous && previous !== next) await ctx.files.delete(previous);
  return noContent();
};

/** DELETE /documents/:id/application: forget the prompt and its screenshot. */
export const clearApplication = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const { doc } = await requireAccess(ctx, documentId);
  await ctx.db
    .prepare(
      `UPDATE documents SET application_prompt = NULL, application_word_limit = NULL,
       application_image_key = NULL WHERE id = ?`,
    )
    .bind(documentId)
    .run();
  if (doc.application_image_key) await ctx.files.delete(doc.application_image_key);
  return noContent();
};

/**
 * PUT /documents/:id/application/image (body: the image) → { imageKey }.
 * Stores it in R2; it isn't attached until setApplication names the key.
 */
export const uploadApplicationImage = async (
  ctx: Ctx,
  request: Request,
  documentId: string,
): Promise<Response> => {
  await requireAccess(ctx, documentId);
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!contentType.startsWith("image/")) throw badRequest("Upload an image");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) throw badRequest("The image is empty");
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw badRequest("Images can be up to 10 MB");

  const imageKey = imagePrefix(documentId) + crypto.randomUUID();
  await ctx.files.put(imageKey, bytes, { httpMetadata: { contentType } });
  return json({ imageKey }, 201);
};

/** GET /documents/:id/application/image: the screenshot's bytes. */
export const getApplicationImage = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const { doc } = await requireAccess(ctx, documentId);
  if (!doc.application_image_key) throw notFound();
  const object = await ctx.files.get(doc.application_image_key);
  if (!object) throw notFound();
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "Cache-Control": "private, max-age=3600",
    },
  });
};

/**
 * POST /documents/:id/shares { email }: invite someone, owner-only. If they
 * already have an account the share resolves now; otherwise when they next
 * sign in (POST /users/me). A no-op if this email is already invited.
 */
export const inviteToDocument = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  const email = str(await readBody(request), "email").trim().toLowerCase();
  const doc = await getDocument(ctx.db, documentId);
  if (!doc || doc.owner_id !== ctx.userId) throw notFound();
  if (!email) throw badRequest("Email is required");

  const already = await ctx.db
    .prepare("SELECT 1 AS ok FROM document_shares WHERE document_id = ? AND invited_email = ? LIMIT 1")
    .bind(documentId, email)
    .first<{ ok: number }>();
  if (already) return noContent();

  const account = await ctx.db
    .prepare("SELECT user_id, display_name FROM users WHERE email = ? LIMIT 1")
    .bind(email)
    .first<{ user_id: string; display_name: string }>();
  const now = Date.now();
  await ctx.db.batch([
    ctx.db
      .prepare(
        `INSERT INTO document_shares (id, document_id, invited_email, user_id, display_name, invited_at, accepted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        documentId,
        email,
        account?.user_id ?? null,
        account?.display_name ?? null,
        now,
        account ? now : null,
      ),
    rememberFriend(
      ctx.db,
      ctx.userId,
      email,
      account ? { userId: account.user_id, displayName: account.display_name } : null,
    ),
  ]);
  return noContent();
};

/** GET /documents/:id/shares: collaborators, pending and accepted. Owner or editor. */
export const listCollaborators = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const access = await resolveAccess(ctx.db, documentId, ctx.userId);
  if (!access) return json([]);
  const { results } = await ctx.db
    .prepare("SELECT id, invited_email, display_name, accepted_at FROM document_shares WHERE document_id = ?")
    .bind(documentId)
    .all<{ id: string; invited_email: string; display_name: string | null; accepted_at: number | null }>();
  return json(
    results.map((s) => ({
      _id: s.id,
      invitedEmail: s.invited_email,
      displayName: opt(s.display_name),
      accepted: s.accepted_at !== null,
    })),
  );
};

/** DELETE /documents/:id/shares/:shareId: revoke access, owner-only. */
export const revokeShare = async (ctx: Ctx, documentId: string, shareId: string): Promise<Response> => {
  const doc = await getDocument(ctx.db, documentId);
  if (!doc || doc.owner_id !== ctx.userId) throw notFound();
  const removed = await ctx.db
    .prepare("DELETE FROM document_shares WHERE id = ? AND document_id = ? RETURNING user_id")
    .bind(shareId, documentId)
    .first<{ user_id: string | null }>();
  // Their open tab would otherwise stay connected. (Unless they were invited
  // at two addresses and still have the other share.)
  if (removed?.user_id && !(await resolveAccess(ctx.db, documentId, removed.user_id))) {
    await ctx.rooms.getByName(documentId).disconnect(removed.user_id);
  }
  return noContent();
};
