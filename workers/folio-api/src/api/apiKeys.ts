import { badRequest, json, noContent, notFound, opt, readBody, str, type Ctx } from "../http";

/**
 * Per-user API keys for the MCP door: the port of convex/apiKeys.ts. A key
 * reaches exactly what its owner can see in the app, read-only. Keys are
 * `fo_` + 64 hex chars (256 random bits); only a SHA-256 is stored, and the
 * plaintext is returned once, at creation.
 */
export const KEY_PREFIX = "fo_";
const MAX_KEYS = 20;
const LABEL_MAX = 50;
/** last_used_at is only rewritten when it's this stale, so every MCP request
 *  doesn't cost a write. */
const TOUCH_INTERVAL_MS = 60_000;

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export const sha256Hex = async (input: string): Promise<string> =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))));

/** The watermark id a key reads and advances in a document's visits. */
export const watermarkId = (keyId: string): string => `mcp:${keyId}`;

type KeyRow = {
  id: string;
  user_id: string;
  label: string;
  last4: string;
  created_at: number;
  last_used_at: number | null;
};

/** POST /api-keys { label } → { key, keyId }. The only time the key is shown. */
export const createApiKey = async (ctx: Ctx, request: Request): Promise<Response> => {
  const label = str(await readBody(request), "label").trim().slice(0, LABEL_MAX);
  if (!label) throw badRequest("Give the key a name — the AI it's for.");

  const count = await ctx.db
    .prepare("SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?")
    .bind(ctx.userId)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_KEYS) {
    throw badRequest(`You can have up to ${MAX_KEYS} keys — revoke one first.`);
  }

  const key = KEY_PREFIX + hex(crypto.getRandomValues(new Uint8Array(32)));
  const keyId = crypto.randomUUID();
  await ctx.db
    .prepare(
      "INSERT INTO api_keys (id, user_id, key_hash, label, last4, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(keyId, ctx.userId, await sha256Hex(key), label, key.slice(-4), Date.now())
    .run();
  return json({ key, keyId }, 201);
};

/** GET /api-keys: the caller's keys, newest first. Never the hashes. */
export const listApiKeys = async (ctx: Ctx): Promise<Response> => {
  const { results } = await ctx.db
    .prepare(
      "SELECT id, user_id, label, last4, created_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
    )
    .bind(ctx.userId, MAX_KEYS)
    .all<KeyRow>();
  return json(
    results.map((k) => ({
      _id: k.id,
      label: k.label,
      last4: k.last4,
      createdAt: k.created_at,
      lastUsedAt: opt(k.last_used_at),
    })),
  );
};

/** DELETE /api-keys/:id: the key stops working on the very next request, and
 *  what it had last looked at is forgotten with it. */
export const revokeApiKey = async (ctx: Ctx, keyId: string): Promise<Response> => {
  const key = await ctx.db.prepare("SELECT user_id FROM api_keys WHERE id = ?").bind(keyId).first<{ user_id: string }>();
  if (!key || key.user_id !== ctx.userId) throw notFound();
  await ctx.db.batch([
    ctx.db.prepare("DELETE FROM api_keys WHERE id = ?").bind(keyId),
    ctx.db.prepare("DELETE FROM visits WHERE user_id = ?").bind(watermarkId(keyId)),
  ]);
  return noContent();
};

/**
 * A plaintext key → its owner, for the MCP door (CF 4/5); null for unknown or
 * revoked keys. Records the use when last_used_at is stale.
 */
export const resolveApiKey = async (
  db: D1Database,
  key: string,
): Promise<{ keyId: string; userId: string; label: string } | null> => {
  if (!key.startsWith(KEY_PREFIX)) return null;
  const row = await db
    .prepare("SELECT id, user_id, label, last_used_at FROM api_keys WHERE key_hash = ?")
    .bind(await sha256Hex(key))
    .first<{ id: string; user_id: string; label: string; last_used_at: number | null }>();
  if (!row) return null;
  const now = Date.now();
  if (row.last_used_at === null || now - row.last_used_at > TOUCH_INTERVAL_MS) {
    await db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(now, row.id).run();
  }
  return { keyId: row.id, userId: row.user_id, label: row.label };
};
