import { noContent, readBody, str, type Ctx } from "../http";

/**
 * POST /users/me: the port of users.upsertUser. The client calls it on every
 * sign-in with the email and name Clerk verified. The same write resolves any
 * pending invites for that email (there's no separate "accept" step) and
 * fills in saved contacts that point at this person.
 */
export const upsertUser = async (ctx: Ctx, request: Request): Promise<Response> => {
  const body = await readBody(request);
  const email = str(body, "email").trim().toLowerCase();
  const displayName = str(body, "displayName");
  const now = Date.now();

  await ctx.db.batch([
    ctx.db
      .prepare(
        `INSERT INTO users (user_id, email, display_name) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET email = excluded.email, display_name = excluded.display_name`,
      )
      .bind(ctx.userId, email, displayName),
    ctx.db
      .prepare(
        `UPDATE document_shares SET user_id = ?, accepted_at = ?, display_name = ?
         WHERE invited_email = ? AND user_id IS NULL`,
      )
      .bind(ctx.userId, now, displayName, email),
    ctx.db
      .prepare("UPDATE friends SET friend_user_id = ?, friend_display_name = ? WHERE friend_email = ?")
      .bind(ctx.userId, displayName, email),
  ]);
  return noContent();
};
