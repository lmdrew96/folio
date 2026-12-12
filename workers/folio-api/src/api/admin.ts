import { getDocument } from "../access";
import { HttpError, json, notFound, readBody, type Ctx } from "../http";
import type { RoomContent } from "../room/store";
import { sha256Hex } from "./apiKeys";

/**
 * The migration's way in (scripts/convex-to-cloudflare.mjs): writes a whole
 * document into its DocRoom. Off unless the ADMIN_TOKEN secret is set, which
 * it only is while importing.
 */
export const isAdmin = async (request: Request, token: string | undefined): Promise<boolean> => {
  if (!token) return false;
  const offered = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
  // Hashes are compared, so timing says nothing about the token itself.
  return (await sha256Hex(offered)) === (await sha256Hex(token));
};

/**
 * PUT /admin/documents/:id/content { blocks, messages, update, replace? }.
 * Refuses a room that already has content unless `replace` is true, so running
 * the import again can't overwrite what someone has written since.
 */
export const importContent = async (
  env: Pick<Ctx, "db" | "rooms">,
  request: Request,
  documentId: string,
): Promise<Response> => {
  if (!(await getDocument(env.db, documentId))) throw notFound();
  const body = (await readBody(request)) as unknown as Omit<RoomContent, "updates"> & {
    update: string;
    replace?: boolean;
  };
  const room = env.rooms.getByName(documentId);
  if (body.replace !== true && !(await room.isEmpty())) {
    throw new HttpError(409, "This document already has content here");
  }
  await room.replaceContent(documentId, {
    blocks: body.blocks,
    messages: body.messages,
    updates: [Uint8Array.from(atob(body.update), (c) => c.charCodeAt(0))],
  });
  return json(await room.census());
};
