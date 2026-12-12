import { resolveAccess } from "../access";
import { badRequest, json, noContent, notFound, optStr, readBody, str, type Ctx } from "../http";
import type { MessageKind } from "../room/protocol";
import { CLEO, lastVisit, visitStatement } from "./visits";

/** What the app's Cleo routes (src/app/api/cleo) read and write, on behalf of
 *  the signed-in person. The model call itself stays in the app. */

/** Messages of the conversation Cleo is given. */
const HISTORY = 40;
const REVIEW_MAX_SOURCES = 10;

/**
 * GET /documents/:id/cleo: what changed since Cleo last looked, and the recent
 * conversation. `asOf` goes back with her reaction, so an edit made while she
 * was writing still counts as new to her next time.
 */
export const getCleoContext = async (ctx: Ctx, documentId: string): Promise<Response> => {
  if (!(await resolveAccess(ctx.db, documentId, ctx.userId))) throw notFound();
  const asOf = Date.now();
  const room = ctx.rooms.getByName(documentId);
  const [payload, history] = await Promise.all([
    lastVisit(ctx.db, documentId, CLEO).then((since) => room.reactionPayload(since)),
    room.messages(HISTORY),
  ]);
  return json({ asOf, payload, history });
};

const KINDS: MessageKind[] = ["chat", "reaction", "check"];

/** POST /documents/:id/cleo/replies { content, kind, summary?, seenAt? }: keep
 *  a finished reply, and with `seenAt` move Cleo's "last looked" mark. */
export const recordReply = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  const body = await readBody(request);
  const content = str(body, "content");
  const kind = str(body, "kind") as MessageKind;
  if (!KINDS.includes(kind)) throw badRequest("Unknown kind of reply");
  const summary = optStr(body, "summary") ?? null;
  const seenAt = body.seenAt;
  if (!(await resolveAccess(ctx.db, documentId, ctx.userId))) throw notFound();

  // A stream that failed before producing text leaves nothing to keep.
  if (content.trim() !== "") {
    await ctx.rooms.getByName(documentId).addMessage({ author: CLEO, authorName: null, kind, content, summary });
  }
  if (typeof seenAt === "number") await visitStatement(ctx.db, documentId, CLEO, seenAt).run();
  return noContent();
};

/** GET /documents/:id/application/check: the prompt and the draft to check
 *  against it. The screenshot has its own route (application/image). */
export const getApplicationCheck = async (ctx: Ctx, documentId: string): Promise<Response> => {
  const access = await resolveAccess(ctx.db, documentId, ctx.userId);
  if (!access) throw notFound();
  const { doc } = access;
  if (doc.application_prompt === null) return json(null);
  const { markdown, words } = await ctx.rooms.getByName(documentId).draft();
  return json({
    title: doc.title,
    prompt: doc.application_prompt,
    wordLimit: doc.application_word_limit,
    hasImage: doc.application_image_key !== null,
    draft: markdown,
    wordCount: words,
  });
};

/** POST /review-sources { documentIds }: the notes a review sheet is built
 *  from, in the order given. Ones the caller can't open are left out. */
export const getReviewSources = async (ctx: Ctx, request: Request): Promise<Response> => {
  const { documentIds } = await readBody(request);
  if (!Array.isArray(documentIds) || !documentIds.every((id) => typeof id === "string")) {
    throw badRequest('"documentIds" must be a list of ids');
  }
  if (documentIds.length > REVIEW_MAX_SOURCES) {
    throw badRequest(`A review sheet can use up to ${REVIEW_MAX_SOURCES} documents`);
  }
  const sources = await Promise.all(
    documentIds.map(async (id: string) => {
      const access = await resolveAccess(ctx.db, id, ctx.userId);
      if (!access) return null;
      const { markdown } = await ctx.rooms.getByName(id).draft();
      return { id, title: access.doc.title, createdAt: access.doc.created_at, markdown };
    }),
  );
  return json(sources.filter((s) => s !== null));
};
