-- Phase 1 stub: just enough of documents and documentShares for resolveAccess
-- (src/access.ts). CF migration 2/5 adds the rest of the cross-document schema
-- (users, folders, the other document metadata, friends, apiKeys) as 0002+.
-- Ids are the Convex ids carried over by the import, so they stay TEXT.
-- Times are Unix milliseconds, as in Convex.

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,           -- Clerk user id
  title TEXT NOT NULL DEFAULT 'Untitled',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER                -- soft-delete tombstone
);
CREATE INDEX documents_by_owner ON documents (owner_id);

CREATE TABLE document_shares (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents (id),
  invited_email TEXT NOT NULL,      -- lowercased at write time
  user_id TEXT,                     -- filled once the invite resolves
  display_name TEXT,
  invited_at INTEGER NOT NULL,
  accepted_at INTEGER
);
CREATE INDEX document_shares_by_document ON document_shares (document_id);
CREATE INDEX document_shares_by_document_and_user ON document_shares (document_id, user_id);
CREATE INDEX document_shares_by_email ON document_shares (invited_email);
CREATE INDEX document_shares_by_user ON document_shares (user_id);
