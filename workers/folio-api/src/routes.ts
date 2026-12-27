import type { Ctx } from "./http";
import { createApiKey, listApiKeys, revokeApiKey } from "./api/apiKeys";
import {
  clearApplication,
  createDocument,
  deleteDocument,
  getApplication,
  getApplicationImage,
  getDocumentRoute,
  inviteToDocument,
  listCollaborators,
  listDocuments,
  restoreDocument,
  revokeShare,
  setApplication,
  updateDocument,
  uploadApplicationImage,
} from "./api/documents";
import { createFolder, deleteFolder, listFolders, updateFolder } from "./api/folders";
import { getImage, uploadImage } from "./api/images";
import {
  createReviewSheet,
  ensureVisited,
  getAttribution,
  getDiff,
  listMessages,
  markVisited,
  sendMessage,
  weekRecap,
} from "./api/live";
import { getApplicationCheck, getCleoContext, getReviewSources, recordReply } from "./api/cleo";
import { listFriends } from "./api/friends";
import { getSettings, saveSettings } from "./api/settings";
import { upsertUser } from "./api/users";

/** Every signed-in JSON route. The router in index.ts verifies the
 *  Clerk token, builds the Ctx, and turns HttpErrors into `{ error }`. */
type Handler = (ctx: Ctx, request: Request, params: string[]) => Promise<Response>;
type Route = { method: string; pattern: RegExp; handler: Handler };

const ID = "([^/]+)";
const route = (method: string, path: string, handler: Handler): Route => ({
  method,
  pattern: new RegExp(`^${path.replaceAll(":id", ID)}$`),
  handler,
});

export const ROUTES: Route[] = [
  route("POST", "/users/me", (ctx, req) => upsertUser(ctx, req)),
  route("GET", "/settings", (ctx) => getSettings(ctx)),
  route("PUT", "/settings", (ctx, req) => saveSettings(ctx, req)),

  route("GET", "/folders", (ctx) => listFolders(ctx)),
  route("POST", "/folders", (ctx, req) => createFolder(ctx, req)),
  route("PATCH", "/folders/:id", (ctx, req, [id]) => updateFolder(ctx, req, id)),
  route("DELETE", "/folders/:id", (ctx, _req, [id]) => deleteFolder(ctx, id)),

  route("GET", "/friends", (ctx) => listFriends(ctx)),

  route("GET", "/api-keys", (ctx) => listApiKeys(ctx)),
  route("POST", "/api-keys", (ctx, req) => createApiKey(ctx, req)),
  route("DELETE", "/api-keys/:id", (ctx, _req, [id]) => revokeApiKey(ctx, id)),

  route("GET", "/documents", (ctx) => listDocuments(ctx)),
  route("POST", "/documents", (ctx, req) => createDocument(ctx, req)),
  route("GET", "/documents/:id", (ctx, _req, [id]) => getDocumentRoute(ctx, id)),
  route("PATCH", "/documents/:id", (ctx, req, [id]) => updateDocument(ctx, req, id)),
  route("DELETE", "/documents/:id", (ctx, _req, [id]) => deleteDocument(ctx, id)),
  route("POST", "/documents/:id/restore", (ctx, _req, [id]) => restoreDocument(ctx, id)),
  route("GET", "/documents/:id/application", (ctx, _req, [id]) => getApplication(ctx, id)),
  route("PUT", "/documents/:id/application", (ctx, req, [id]) => setApplication(ctx, req, id)),
  route("DELETE", "/documents/:id/application", (ctx, _req, [id]) => clearApplication(ctx, id)),
  route("GET", "/documents/:id/application/image", (ctx, _req, [id]) => getApplicationImage(ctx, id)),
  route("PUT", "/documents/:id/application/image", (ctx, req, [id]) => uploadApplicationImage(ctx, req, id)),
  route("PUT", "/documents/:id/images", (ctx, req, [id]) => uploadImage(ctx, req, id)),
  route("GET", "/documents/:id/images/:id", (ctx, _req, [id, imageId]) => getImage(ctx, id, imageId)),
  route("GET", "/documents/:id/shares", (ctx, _req, [id]) => listCollaborators(ctx, id)),
  route("POST", "/documents/:id/shares", (ctx, req, [id]) => inviteToDocument(ctx, req, id)),
  route("DELETE", "/documents/:id/shares/:id", (ctx, _req, [id, shareId]) => revokeShare(ctx, id, shareId)),

  route("GET", "/documents/:id/diff", (ctx, _req, [id]) => getDiff(ctx, id)),
  route("POST", "/documents/:id/visits", (ctx, _req, [id]) => markVisited(ctx, id)),
  route("POST", "/documents/:id/visits/first", (ctx, _req, [id]) => ensureVisited(ctx, id)),
  route("GET", "/documents/:id/attribution", (ctx, _req, [id]) => getAttribution(ctx, id)),
  route("GET", "/documents/:id/messages", (ctx, req, [id]) => listMessages(ctx, req, id)),
  route("POST", "/documents/:id/messages", (ctx, req, [id]) => sendMessage(ctx, req, id)),
  route("GET", "/recap", (ctx, req) => weekRecap(ctx, req)),

  route("GET", "/documents/:id/cleo", (ctx, _req, [id]) => getCleoContext(ctx, id)),
  route("POST", "/documents/:id/cleo/replies", (ctx, req, [id]) => recordReply(ctx, req, id)),
  route("GET", "/documents/:id/application/check", (ctx, _req, [id]) => getApplicationCheck(ctx, id)),
  route("POST", "/review-sources", (ctx, req) => getReviewSources(ctx, req)),
  route("POST", "/review-sheets", (ctx, req) => createReviewSheet(ctx, req)),
];

/** The route for this method and path, with its decoded path params. */
export const matchRoute = (
  method: string,
  pathname: string,
): { route: Route; params: string[] } | "wrong-method" | null => {
  let pathMatched = false;
  for (const r of ROUTES) {
    const match = pathname.match(r.pattern);
    if (!match) continue;
    pathMatched = true;
    if (r.method === method) return { route: r, params: match.slice(1).map(decodeURIComponent) };
  }
  return pathMatched ? "wrong-method" : null;
};
