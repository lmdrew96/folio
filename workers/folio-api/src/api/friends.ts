import { json, opt, type Ctx } from "../http";

/** GET /friends: the caller's saved contacts, most recently added first. */
export const listFriends = async (ctx: Ctx): Promise<Response> => {
  const { results } = await ctx.db
    .prepare(
      "SELECT id, friend_email, friend_display_name FROM friends WHERE owner_id = ? ORDER BY added_at DESC",
    )
    .bind(ctx.userId)
    .all<{ id: string; friend_email: string; friend_display_name: string | null }>();
  return json(
    results.map((f) => ({ _id: f.id, email: f.friend_email, displayName: opt(f.friend_display_name) })),
  );
};

/**
 * Remember someone as a contact; a no-op if they're already saved. Used by
 * the invite route (there's no standalone "add friend"; the list fills in as
 * you share). Returned as a statement so it joins the invite's batch.
 */
export const rememberFriend = (
  db: D1Database,
  ownerId: string,
  email: string,
  account: { userId: string; displayName: string } | null,
): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO friends (id, owner_id, friend_email, friend_user_id, friend_display_name, added_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (owner_id, friend_email) DO NOTHING`,
    )
    .bind(crypto.randomUUID(), ownerId, email, account?.userId ?? null, account?.displayName ?? null, Date.now());
