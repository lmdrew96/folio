-- CF migration 2a: the cross-document data that moves from Convex to D1.
-- Mirrors convex/schema.ts (users, folders, documents metadata, friends,
-- apiKeys); documentShares came in 0001. Ids are TEXT so imported Convex ids
-- keep working; new rows get UUIDs. Times are Unix milliseconds.

-- documents: the rest of the metadata, plus the summary DocRoom writes back.
ALTER TABLE documents ADD COLUMN folder_id TEXT;          -- owner's filing; NULL = unfiled
ALTER TABLE documents ADD COLUMN font_family TEXT;        -- key from src/lib/fonts.ts
ALTER TABLE documents ADD COLUMN word_goal REAL;          -- NULL = no goal
ALTER TABLE documents ADD COLUMN editor TEXT;             -- "blocknote" for every live document
ALTER TABLE documents ADD COLUMN kind TEXT;               -- "reviewSheet" or NULL
ALTER TABLE documents ADD COLUMN application_prompt TEXT; -- NULL = no application set
ALTER TABLE documents ADD COLUMN application_word_limit INTEGER;
ALTER TABLE documents ADD COLUMN application_image_key TEXT; -- R2 key in folio-files
-- Written back by DocRoom (CF 3/5) so cross-document views never ask a DO.
ALTER TABLE documents ADD COLUMN word_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN last_edited_by TEXT;     -- Clerk user id, or "claude"
CREATE INDEX documents_by_folder ON documents (folder_id);

CREATE TABLE users (
  user_id TEXT PRIMARY KEY,         -- Clerk user id
  email TEXT NOT NULL,              -- lowercased
  display_name TEXT NOT NULL
);
CREATE INDEX users_by_email ON users (email);

CREATE TABLE folders (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT,                       -- key from src/lib/folders.ts
  parent_id TEXT,                   -- NULL = top level
  created_at INTEGER NOT NULL
);
CREATE INDEX folders_by_owner ON folders (owner_id);
CREATE INDEX folders_by_parent ON folders (parent_id);

CREATE TABLE friends (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  friend_email TEXT NOT NULL,       -- lowercased
  friend_user_id TEXT,              -- set once they have an account
  friend_display_name TEXT,
  added_at INTEGER NOT NULL
);
CREATE INDEX friends_by_owner ON friends (owner_id);
CREATE UNIQUE INDEX friends_by_owner_and_email ON friends (owner_id, friend_email);
CREATE INDEX friends_by_friend_email ON friends (friend_email);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,           -- SHA-256 hex of the key; plaintext is never stored
  label TEXT NOT NULL,
  last4 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX api_keys_by_user ON api_keys (user_id);
CREATE UNIQUE INDEX api_keys_by_hash ON api_keys (key_hash);

-- Search over block text (folio_search, CF 4/5). DocRoom keeps it current
-- with the summary write-back (CF 3/5).
CREATE VIRTUAL TABLE block_text USING fts5(
  document_id UNINDEXED,
  block_id UNINDEXED,
  text
);
