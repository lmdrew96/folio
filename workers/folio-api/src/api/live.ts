import { resolveAccess } from "../access";
import { MAX_BLOCK_CONTENT_BYTES } from "../blocks/rows";
import { badRequest, json, noContent, notFound, opt, optStr, readBody, str, type Ctx } from "../http";
import { lastVisit, visitStatement } from "./visits";
import { ownFolder } from "./folders";

/**
 * The routes that read or write a document's live content, served by its
 * DocRoom. Each checks access in D1 first; the room itself trusts the caller.
 */

const requireAccess = async (ctx: Ctx, documentId: string) => {
  const access = await resolveAccess(ctx.db, documentId, ctx.userId);
  if (!access) throw notFound();
  return access;
};

/** GET /documents/:id/diff: what changed since the caller last looked. */
export const getDiff = async (ctx: Ctx, documentId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  const since = await lastVisit(ctx.db, documentId, ctx.userId);
  return json(await ctx.rooms.getByName(documentId).diff(since));
};

/** POST /documents/:id/visits: "I've caught up". */
export const markVisited = async (ctx: Ctx, documentId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  await visitStatement(ctx.db, documentId, ctx.userId, Date.now()).run();
  return noContent();
};

/** POST /documents/:id/visits/first: a baseline the first time someone opens
 *  a document. Never moves one that's already there. */
export const ensureVisited = async (ctx: Ctx, documentId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  await ctx.db
    .prepare("INSERT OR IGNORE INTO visits (document_id, user_id, last_visited_at) VALUES (?, ?, ?)")
    .bind(documentId, ctx.userId, Date.now())
    .run();
  return noContent();
};

/** GET /documents/:id/attribution: who last wrote each block, and when. */
export const getAttribution = async (ctx: Ctx, documentId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  return json(await ctx.rooms.getByName(documentId).attribution());
};

/** GET /documents/:id/messages: the conversation with Cleo, oldest first. */
export const listMessages = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  const limit = Number(new URL(request.url).searchParams.get("limit") ?? NaN);
  return json(await ctx.rooms.getByName(documentId).messages(Number.isInteger(limit) && limit > 0 ? limit : undefined));
};

/** POST /documents/:id/messages { content }: a person's turn. */
export const sendMessage = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  const content = str(await readBody(request), "content").trim();
  if (!content) throw badRequest("Message is empty");
  await requireAccess(ctx, documentId);
  const id = await ctx.rooms.getByName(documentId).addMessage({
    author: ctx.userId,
    authorName: await displayName(ctx.db, ctx.userId),
    kind: "chat",
    content,
    summary: null,
  });
  return json({ id }, 201);
};

export const displayName = async (db: D1Database, userId: string): Promise<string | null> =>
  (await db.prepare("SELECT display_name FROM users WHERE user_id = ?").bind(userId).first<{ display_name: string }>())
    ?.display_name ?? null;

/**
 * GET /recap?since=<ms>: the desk's look-back. Every document edited or
 * created since then, with about how many words the caller added to each. Only
 * the documents D1 says were touched are asked, and review sheets are left out
 * (Cleo's writing, not yours).
 */
export const weekRecap = async (ctx: Ctx, request: Request): Promise<Response> => {
  const since = Number(new URL(request.url).searchParams.get("since") ?? NaN);
  if (!Number.isFinite(since)) throw badRequest('"since" must be a time in milliseconds');
  const { results } = await ctx.db
    .prepare(
      `SELECT id, title, owner_id, folder_id, created_at, updated_at FROM documents
        WHERE deleted_at IS NULL AND updated_at >= ? AND kind IS NOT 'reviewSheet'
          AND (owner_id = ? OR id IN (
            SELECT document_id FROM document_shares WHERE user_id = ? AND accepted_at IS NOT NULL))
        ORDER BY updated_at DESC`,
    )
    .bind(since, ctx.userId, ctx.userId)
    .all<{
      id: string;
      title: string;
      owner_id: string;
      folder_id: string | null;
      created_at: number;
      updated_at: number;
    }>();
  return json(
    await Promise.all(
      results.map(async (d) => ({
        id: d.id,
        title: d.title,
        created: d.created_at >= since,
        updatedAt: d.updated_at,
        wordsAdded: await ctx.rooms.getByName(d.id).wordsAdded(ctx.userId, since),
        folderId: d.owner_id === ctx.userId ? opt(d.folder_id) : undefined,
      })),
    ),
  );
};

/**
 * POST /review-sheets { folderId?, title, blocks, update }: a new document of
 * the caller's holding a review sheet Cleo wrote. `blocks` are its rows and
 * `update` the same content as a base64 Yjs update, both made by the browser
 * (BlockNote's markdown parser needs a DOM).
 */
export const createReviewSheet = async (ctx: Ctx, request: Request): Promise<Response> => {
  const body = await readBody(request);
  const folderId = optStr(body, "folderId");
  const title = str(body, "title").trim() || "Review sheet";
  const update = Uint8Array.from(atob(str(body, "update")), (c) => c.charCodeAt(0));
  const blocks = Array.isArray(body.blocks) ? (body.blocks as Record<string, unknown>[]) : [];
  if (blocks.length === 0) throw badRequest("The review sheet is empty");
  if (folderId) await ownFolder(ctx.db, folderId, ctx.userId);

  const now = Date.now();
  const rows = blocks.map((b) => {
    const content = str(b, "content");
    if (new TextEncoder().encode(content).length > MAX_BLOCK_CONTENT_BYTES) {
      throw badRequest("A section of the review sheet is too long to save");
    }
    return {
      block_id: str(b, "blockId"),
      type: str(b, "type"),
      content,
      author: "claude",
      author_name: null,
      created_at: now,
      last_edited_at: now,
      deleted_at: null,
      previous_content: null,
    };
  });

  // The room first: a document on the desk always has its text.
  const id = crypto.randomUUID();
  const room = ctx.rooms.getByName(id);
  const words = await room.replaceContent(id, { blocks: rows, updates: [update] });
  await ctx.db
    .prepare(
      `INSERT INTO documents (id, owner_id, title, created_at, updated_at, folder_id, editor, kind, last_edited_by, word_count)
       VALUES (?, ?, ?, ?, ?, ?, 'blocknote', 'reviewSheet', 'claude', ?)`,
    )
    .bind(id, ctx.userId, title, now, now, folderId ?? null, words)
    .run();
  return json({ id }, 201);
};
