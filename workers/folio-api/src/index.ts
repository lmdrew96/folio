import { resolveAccess } from "./access";
import {
  bearerToken,
  parseParties,
  verifyClerkToken,
  websocketToken,
  type AuthConfig,
} from "./auth";
import { importContent, isAdmin } from "./api/admin";
import { displayName } from "./api/live";
import { DOCUMENT_HEADER, MEMBER_HEADER, type Member } from "./docRoom";
import { HttpError, json, type Ctx } from "./http";
import { handleMcp } from "./mcp/server";
import { purgeDeletedDocuments } from "./purge";
import { matchRoute } from "./routes";

export { DocRoom } from "./docRoom";

declare global {
  interface Env {
    /** Secret, set only while importing from Convex (api/admin.ts). */
    ADMIN_TOKEN?: string;
  }
}

/**
 * folio-api: Folio's backend on Cloudflare (replacing Convex, see
 * docs/folio-convex-to-cloudflare-spec.md).
 *
 *   GET  /health, GET /whoami
 *   GET  /rooms/:docId                    WebSocket to the document's DocRoom
 *   POST /mcp, /mcp/<key>                 the MCP server, by API key (mcp/server.ts)
 *   and the signed-in JSON routes in routes.ts.
 *
 * The app calls it over a service binding; browsers reach /rooms/* and AI
 * clients /mcp directly, through Worker routes on the app's own hostname (wrangler.jsonc).
 */

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") return json({ ok: true });
      if (url.pathname === "/whoami") return await whoami(request, env);
      const room = url.pathname.match(/^\/rooms\/([^/]+)$/);
      if (room) return await openRoom(request, env, decodeURIComponent(room[1]));

      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
        return await handleMcp({ db: env.DB, rooms: env.DOC_ROOM }, request);
      }

      const imported = url.pathname.match(/^\/admin\/documents\/([^/]+)\/content$/);
      if (imported && request.method === "PUT") {
        // A 404, as if it weren't there, which is how it is outside an import.
        if (!(await isAdmin(request, env.ADMIN_TOKEN))) return json({ error: "Not found" }, 404);
        return await importContent({ db: env.DB, rooms: env.DOC_ROOM }, request, decodeURIComponent(imported[1]));
      }

      const matched = matchRoute(request.method, url.pathname);
      if (matched === null) return json({ error: "Not found" }, 404);
      if (matched === "wrong-method") return json({ error: "Method not allowed" }, 405);
      const userId = await requireUser(request, env);
      if (!userId) return json({ error: "Not authenticated" }, 401);
      const ctx: Ctx = { db: env.DB, files: env.FILES, rooms: env.DOC_ROOM, userId };
      return await matched.route.handler(ctx, request, matched.params);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      // Not the path: an MCP address can carry the key itself.
      console.error(`folio-api: ${request.method} /${url.pathname.split("/")[1]} failed`, e);
      return json({ error: "Server error" }, 500);
    }
  },

  /** The daily Cron Trigger. */
  async scheduled(_controller, env): Promise<void> {
    const purged = await purgeDeletedDocuments({ db: env.DB, files: env.FILES, rooms: env.DOC_ROOM });
    console.log(`folio-api: purged ${purged} deleted document(s)`);
  },
} satisfies ExportedHandler<Env>;

const authConfig = (env: Env): AuthConfig => ({
  issuer: env.CLERK_ISSUER,
  authorizedParties: parseParties(env.AUTHORIZED_PARTIES),
});

/** The HTTP auth check: the Clerk user id from the bearer token, or null. */
const requireUser = async (request: Request, env: Env): Promise<string | null> => {
  const token = bearerToken(request);
  return token ? verifyClerkToken(token, authConfig(env)) : null;
};

const whoami = async (request: Request, env: Env): Promise<Response> => {
  const userId = await requireUser(request, env);
  return userId ? json({ userId }) : json({ error: "Not authenticated" }, 401);
};

const openRoom = async (request: Request, env: Env, documentId: string): Promise<Response> => {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }
  const token = websocketToken(request);
  if (!token) return new Response("Unauthorized", { status: 401 });
  const userId = await verifyClerkToken(token, authConfig(env));
  if (!userId) return new Response("Unauthorized", { status: 401 });

  const access = await resolveAccess(env.DB, documentId, userId);
  if (!access) return new Response("Not found", { status: 404 });

  const member: Member = { userId, role: access.role, displayName: await displayName(env.DB, userId) };
  const headers = new Headers(request.headers);
  headers.set(MEMBER_HEADER, encodeURIComponent(JSON.stringify(member)));
  headers.set(DOCUMENT_HEADER, documentId);
  // The room only needs to agree on "folio"; the token stays out of it.
  headers.set("Sec-WebSocket-Protocol", "folio");
  return env.DOC_ROOM.getByName(documentId).fetch(new Request(request, { headers }));
};
