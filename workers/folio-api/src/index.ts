import { resolveAccess } from "./access";
import {
  bearerToken,
  parseParties,
  verifyClerkToken,
  websocketToken,
  type AuthConfig,
} from "./auth";
import { MEMBER_HEADER, type Member } from "./docRoom";

export { DocRoom } from "./docRoom";

/**
 * folio-api: Folio's backend on Cloudflare (replacing Convex, see
 * docs/folio-convex-to-cloudflare-spec.md). Phase 1 is the skeleton:
 *   GET /health          → { ok: true }
 *   GET /whoami          → the signed-in user (Clerk bearer token)
 *   GET /rooms/:docId    → WebSocket to that document's DocRoom (echo for now)
 */
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") return Response.json({ ok: true });
      if (url.pathname === "/whoami") return await whoami(request, env);
      const room = url.pathname.match(/^\/rooms\/([^/]+)$/);
      if (room) return await openRoom(request, env, decodeURIComponent(room[1]));
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error(`folio-api: ${request.method} ${url.pathname} failed`, e);
      return new Response("Server error", { status: 500 });
    }
  },

  // Cron Triggers land here in phases 2–3 (global cleanup jobs). No schedules
  // are configured yet, so this never runs.
  async scheduled(): Promise<void> {},
} satisfies ExportedHandler<Env>;

const authConfig = (env: Env): AuthConfig => ({
  issuer: env.CLERK_ISSUER,
  authorizedParties: parseParties(env.AUTHORIZED_PARTIES),
});

const unauthorized = (): Response => new Response("Unauthorized", { status: 401 });

/** The HTTP auth check every later route uses: the Clerk user id, or null. */
const requireUser = async (request: Request, env: Env): Promise<string | null> => {
  const token = bearerToken(request);
  return token ? verifyClerkToken(token, authConfig(env)) : null;
};

const whoami = async (request: Request, env: Env): Promise<Response> => {
  const userId = await requireUser(request, env);
  return userId ? Response.json({ userId }) : unauthorized();
};

const openRoom = async (request: Request, env: Env, documentId: string): Promise<Response> => {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }
  const token = websocketToken(request);
  if (!token) return unauthorized();
  const userId = await verifyClerkToken(token, authConfig(env));
  if (!userId) return unauthorized();

  const access = await resolveAccess(env.DB, documentId, userId);
  if (!access) return new Response("Not found", { status: 404 });

  const member: Member = { userId, role: access.role };
  const headers = new Headers(request.headers);
  headers.set(MEMBER_HEADER, JSON.stringify(member));
  // The room only needs to agree on "folio"; the token stays out of it.
  headers.set("Sec-WebSocket-Protocol", "folio");
  return env.DOC_ROOM.getByName(documentId).fetch(new Request(request, { headers }));
};
