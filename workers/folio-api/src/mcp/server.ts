import { KEY_PREFIX, resolveApiKey, watermarkId } from "../api/apiKeys";
import { TOOLS } from "./definitions";
import { callTool, ToolError, type McpEnv } from "./tools";

/**
 * Folio's read-only MCP server: any user's door for the AI of their choice
 * (the port of convex/http.ts). A personal API key, made under "Connect an AI"
 * on the desk, reaches exactly what its owner can open, and nothing it can
 * call changes a document.
 *
 * Two ways to present a key:
 *   https://folio.adhdesigns.dev/mcp/fo_…          (key in the path)
 *   https://folio.adhdesigns.dev/mcp  + Authorization: Bearer fo_…
 * The path form exists because claude.ai's connector UI can't send custom
 * headers; clients that can may use either.
 *
 * Hand-rolled JSON-RPC 2.0. Responses are plain JSON, which the Streamable
 * HTTP transport permits; there are no server-initiated messages, so GET (the
 * SSE stream) is a 405.
 */

const CORS = { "Access-Control-Allow-Origin": "*" };

const SERVER_INFO = { name: "folio", version: "2.0.0" };
/** Newest first. The client's requested version is echoed when we speak it. */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const ok = (id: unknown, result: unknown): Response =>
  Response.json({ jsonrpc: "2.0", id, result }, { headers: CORS });
const fail = (id: unknown, code: number, message: string, status = 200): Response =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status, headers: CORS });

/** Authorization: Bearer first, then the /mcp/<key> path. */
const presentedKey = (request: Request): string => {
  const auth = request.headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  return new URL(request.url).pathname.replace(/^\/mcp\/?/, "").replace(/\/+$/, "");
};

export const handleMcp = async (env: McpEnv, request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
      },
    });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
  }

  const presented = presentedKey(request);
  if (!presented.startsWith(KEY_PREFIX)) return fail(null, -32600, "Missing or malformed Folio API key.", 401);
  const key = await resolveApiKey(env.db, presented);
  if (!key) return fail(null, -32600, "Unknown or revoked Folio API key.", 401);

  let body: { method?: unknown; params?: unknown; id?: unknown } | null;
  try {
    body = await request.json();
  } catch {
    return fail(null, -32700, "Parse error: invalid JSON");
  }
  const { method, id } = body ?? {};
  const params = (body?.params ?? {}) as Record<string, unknown>;

  // Notifications get no JSON-RPC response.
  if (typeof method === "string" && method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS });
  }
  switch (method) {
    case "initialize": {
      const requested = String(params.protocolVersion);
      return ok(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: TOOLS });
    case "tools/call": {
      if (typeof params.name !== "string") return fail(id, -32602, "tools/call requires `name`");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(env, { userId: key.userId, watermark: watermarkId(key.keyId) }, params.name, args);
        return ok(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (e) {
        if (e instanceof ToolError) return fail(id, -32603, e.message);
        console.error(`folio-api: MCP ${params.name} failed`, e);
        return fail(id, -32603, "Internal error");
      }
    }
    default:
      return fail(id, -32601, `Unknown method: ${String(method)}`);
  }
};
