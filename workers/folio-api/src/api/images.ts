import { resolveAccess } from "../access";
import { badRequest, json, notFound, type Ctx } from "../http";
import { IMAGE_TYPES, imagesPrefix, MAX_IMAGE_BYTES, TOO_LARGE, WRONG_TYPE } from "../images";

/**
 * Pictures in a document's text. The text holds only their address, so who can
 * see one is decided here, each time, by who can open the document.
 *
 * Taking a picture out of the text doesn't delete its file: undo, or a
 * collaborator's copy, can bring it back. The files go when the document is
 * erased (../purge.ts).
 */
const requireAccess = async (ctx: Ctx, documentId: string): Promise<void> => {
  if (!(await resolveAccess(ctx.db, documentId, ctx.userId))) throw notFound();
};

/** PUT /documents/:id/images (body: the image) → { url }, its route here. */
export const uploadImage = async (ctx: Ctx, request: Request, documentId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!IMAGE_TYPES.includes(contentType)) throw badRequest(WRONG_TYPE);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) throw badRequest("The image is empty");
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw badRequest(TOO_LARGE);

  const imageId = crypto.randomUUID();
  await ctx.files.put(imagesPrefix(documentId) + imageId, bytes, { httpMetadata: { contentType } });
  return json({ url: `/documents/${documentId}/images/${imageId}` }, 201);
};

/** GET /documents/:id/images/:id: the image's bytes. */
export const getImage = async (ctx: Ctx, documentId: string, imageId: string): Promise<Response> => {
  await requireAccess(ctx, documentId);
  const object = await ctx.files.get(imagesPrefix(documentId) + imageId);
  if (!object) throw notFound();
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "Cache-Control": "private, max-age=3600",
    },
  });
};
