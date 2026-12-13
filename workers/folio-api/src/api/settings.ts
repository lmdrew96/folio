import { badRequest, json, noContent, readBody, str, type Ctx } from "../http";

/** Long enough for a page about yourself; it rides along on every Cleo reply. */
const CLEO_ABOUT_MAX = 4000;

/** GET /settings: the caller's own settings. Nothing saved reads as empty. */
export const getSettings = async (ctx: Ctx): Promise<Response> => {
  const row = await ctx.db
    .prepare("SELECT cleo_about FROM user_settings WHERE user_id = ?")
    .bind(ctx.userId)
    .first<{ cleo_about: string }>();
  return json({ cleoAbout: row?.cleo_about ?? "" });
};

/** PUT /settings { cleoAbout }: an empty string clears it. */
export const saveSettings = async (ctx: Ctx, request: Request): Promise<Response> => {
  const cleoAbout = str(await readBody(request), "cleoAbout").trim();
  if (cleoAbout.length > CLEO_ABOUT_MAX) {
    throw badRequest(`Keep it under ${CLEO_ABOUT_MAX} characters`);
  }
  await ctx.db
    .prepare(
      `INSERT INTO user_settings (user_id, cleo_about) VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET cleo_about = excluded.cleo_about`,
    )
    .bind(ctx.userId, cleoAbout)
    .run();
  return noContent();
};
