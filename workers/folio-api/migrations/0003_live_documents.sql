-- CF migration 3/5: what the live documents (DocRoom) need from D1.

-- "Last looked at" watermarks, one per (document, watcher). A watcher is a
-- Clerk user id, "claude" (Cleo), or "mcp:<keyId>" (a connected AI). They live
-- here rather than in each DocRoom because "what's new" compares them across
-- every document at once, and revoking a key is then a single DELETE.
CREATE TABLE visits (
  document_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  last_visited_at INTEGER NOT NULL,
  PRIMARY KEY (document_id, user_id)
);
CREATE INDEX visits_by_user ON visits (user_id);

-- Nothing has written to block_text yet, so it's simply replaced:
--   * the trigram tokenizer matches inside words ("linguist" finds
--     "Psycholinguistics"), as Folio's search always has;
--   * the extra columns let a search answer without asking any DocRoom.
DROP TABLE block_text;
CREATE VIRTUAL TABLE block_text USING fts5(
  document_id UNINDEXED,
  block_id UNINDEXED,
  type UNINDEXED,
  author UNINDEXED,      -- "claude", or the writer's display name
  updated_at UNINDEXED,
  text,
  tokenize = 'trigram'
);
