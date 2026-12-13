-- Each person's own Folio settings. Kept apart from users, whose row is
-- rewritten from Clerk on every sign-in.
CREATE TABLE user_settings (
  user_id TEXT PRIMARY KEY,         -- Clerk user id
  cleo_about TEXT NOT NULL DEFAULT '' -- how Cleo should know and talk to them
);
