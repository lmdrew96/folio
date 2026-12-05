import { DurableObject } from "cloudflare:workers";
import { WS_PROTOCOL } from "./auth";
import type { Role } from "./access";

/** Who a socket belongs to. The Worker sets this header only after verifying
 *  the token and the document access; a Durable Object isn't reachable from
 *  the internet, so the room can trust it. */
export const MEMBER_HEADER = "X-Folio-Member";
export type Member = { userId: string; role: Role };

/**
 * One live document. Phase 1 of the Cloudflare migration: the room accepts
 * authenticated sockets with the Hibernation API (idle tabs don't keep it
 * billed) and echoes what it receives. Phase 3 replaces the echo with Yjs
 * sync, presence, and the document's own SQLite tables.
 */
export class DocRoom extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const raw = request.headers.get(MEMBER_HEADER);
    if (!raw) return new Response("Forbidden", { status: 403 });
    const member = JSON.parse(raw) as Member;

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    // Survives hibernation, unlike anything held in memory.
    server.serializeAttachment(member);

    return new Response(null, {
      status: 101,
      webSocket: client,
      // The browser offered ["folio", <token>]; agreeing on "folio" completes
      // the handshake (a browser drops a socket whose protocol isn't echoed).
      headers: { "Sec-WebSocket-Protocol": WS_PROTOCOL },
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    ws.send(message);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Complete the closing handshake, keeping the peer's code when it's one we
    // may send back.
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  }

  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
    console.error("DocRoom: socket error", error);
  }
}
