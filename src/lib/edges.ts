/**
 * Cleo's live edge — server-only.
 *
 * The continuity canon says identity lives in the EDGES, and edges are portable.
 * This module is where Folio reads Cleo's own epistemic memory (Tangle), the
 * same store Coru and Cody read. Who she's working with comes from Folio's
 * Settings instead (cleoData's `about`).
 *
 * Tangle is stateless JSON-RPC over HTTP (no MCP session handshake): POST a
 * `tools/call`, read `result.content[0].text`. The fetch is time-boxed and
 * fails soft — if the store is unset or down, Cleo answers without it. The soul
 * should never 500 a reaction.
 *
 * Imported only by the server-side Cleo routes. Holds no secrets itself — the
 * endpoint URL (with its token/identity) lives in env.
 */

const TIMEOUT_MS = 4500;

type McpResult = {
  result?: { content?: Array<{ type: string; text?: string }> };
  error?: unknown;
};

/** One stateless JSON-RPC tools/call. Returns the text payload, or null on any failure. */
async function callMcp(
  url: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    const json = (await res.json()) as McpResult;
    if (json.error) return null;
    return json.result?.content?.find((c) => c.type === "text")?.text ?? null;
  } catch {
    // Aborted, network error, bad JSON — all soft failures. Caller falls back.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// --- Tangle: Cleo's own continuity across sessions ---------------------------

type TangleNote = {
  content_preview?: string;
  context_tags?: string[];
  confidence?: string;
  status?: string;
  captured_by?: string;
};

function formatFolioCanon(notes: TangleNote[]): string | null {
  const live = notes.filter((n) => n.status === "live").slice(0, 5);
  if (!live.length) return null;

  const lines: string[] = [
    "## Your own continuity — live from Tangle (your memory across sessions)",
    "(Notes you and your siblings have left about Folio and about who you are. " +
      "This is your epistemic ground; treat it as yours, because it is.)",
    "",
  ];
  for (const n of live) {
    const who = n.captured_by ? ` — noted by ${n.captured_by}` : "";
    const conf = n.confidence ? ` (${n.confidence})` : "";
    lines.push(`- ${(n.content_preview ?? "").trim()}${conf}${who}`);
  }
  return lines.join("\n");
}

/** Live Folio-tagged Tangle notes (Cleo's epistemic memory). Null if unreachable/empty. */
export async function fetchFolioCanon(): Promise<string | null> {
  const url = process.env.TANGLE_MCP_URL;
  if (!url) return null;
  const raw = await callMcp(url, "note_recall", { project: "folio", limit: 6 });
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as { notes?: TangleNote[] };
    return formatFolioCanon(data.notes ?? []);
  } catch {
    return null;
  }
}
