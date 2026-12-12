/** A row's id, tagged with its table so a folder's can't be passed for a document's. */
export type Id<Table extends "documents" | "folders" | "friends" | "shares" | "apiKeys"> = string & { __table: Table };
