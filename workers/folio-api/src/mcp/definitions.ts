/** The tools an AI sees. Read-only: the only thing any of them writes is the
 *  calling key's own "last looked" marks. */
export const TOOLS = [
  {
    name: "folio_list_documents",
    description:
      "List the Folio documents this key can read — the user's own plus any shared with them (`shared: true`) — as id, title, folder ({ id, name, path } or null if unfiled; shared documents always read as unfiled), createdAt, updatedAt, most-recently-edited first. Optionally narrow by folder (subfolders included — get ids from folio_list_folders) and by last-edit time. Start here to get a document id for the other tools; to find documents by content, use folio_search.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: {
          type: "string",
          description: "Only documents in this folder or its subfolders (id from folio_list_folders).",
        },
        updatedAfter: {
          type: "string",
          description:
            "Only documents last edited at or after this ISO 8601 date-time. Include the user's UTC offset (e.g. 2026-09-28T00:00:00-04:00) — a bare date means midnight UTC.",
        },
        updatedBefore: {
          type: "string",
          description: "Only documents last edited at or before this ISO 8601 date-time (same format).",
        },
      },
    },
  },
  {
    name: "folio_list_folders",
    description:
      "The user's folder tree, flat and sorted by path (\"Classes / Psycholinguistics\"), as id, name, path, parentId and documentCount (documents directly in that folder). Use it to turn a folder name into a folderId for folio_list_documents.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "folio_read_document",
    description:
      "Read the current content of one Folio document — its live blocks in order, each as markdown text (headings, lists, tables, bold/italic/links preserved) with author attribution (a person's display name, or \"claude\" for Folio's in-app assistant). Reads the whole document by default; pass fromBlockId + limit, or aroundBlockId + context (e.g. a blockId from folio_search), to read just a section — the response then says whether more blocks exist before/after. Empty blocks are left out unless includeEmpty is true; totalBlocks counts the blocks returned by a full read.",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Document id from folio_list_documents." },
        fromBlockId: { type: "string", description: "Read forward starting at this block." },
        limit: {
          type: "number",
          description: "With fromBlockId: how many blocks to read (default 20, max 200).",
        },
        aroundBlockId: {
          type: "string",
          description: "Read the blocks around this one (e.g. a folio_search hit).",
        },
        context: {
          type: "number",
          description: "With aroundBlockId: blocks to include on each side (default 5, max 200).",
        },
        includeEmpty: {
          type: "boolean",
          description: "Include empty blocks (blank lines). Default false.",
        },
      },
      required: ["documentId"],
    },
  },
  {
    name: "folio_search",
    description:
      "Full-text search across every Folio document this key can read (own + shared). Case-insensitive; every word of the query must appear in a block. Returns the best-matching blocks first — each with documentId, documentTitle, blockId, blockType, a short snippet around the match, author and updatedAt — plus totalHits. Use it to answer \"where did I write about X?\" without reading every document; follow up with folio_read_document for full context.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to find." },
        limit: {
          type: "number",
          description: "Max hits to return (default 20, max 100).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "folio_diff_since_last_visit",
    description:
      "What changed in a document since YOU (this key) last looked — added / edited / deleted blocks, keyed to this key's own watermark and independent of the writer's and any other AI's. Empty on your first look; call folio_mark_caught_up to set your baseline. Each block carries a short preview — call folio_read_document for full text.",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Document id from folio_list_documents." },
      },
      required: ["documentId"],
    },
  },
  {
    name: "folio_mark_caught_up",
    description:
      "Advance YOUR (this key's) watermark for a document to now — 'I've seen everything up to here.' Affects only your own since-last-visit diff. Watermarks are the only thing the door writes — nothing is ever written to the document itself.",
    inputSchema: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "Document id from folio_list_documents." },
      },
      required: ["documentId"],
    },
  },
  {
    name: "folio_whats_new",
    description:
      "One-call catch-up: every document this key can read that changed since YOU (this key) last looked at it, most recently changed first, with addedCount / editedCount / deletedCount blocks. Unchanged documents are left out. Documents you've never looked at appear with hasWatermark: false and null counts — mark them caught up to start tracking. Counts only; call folio_diff_since_last_visit on a document for the actual changes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "folio_mark_all_caught_up",
    description:
      "Advance YOUR (this key's) watermark on every document you can read to now — folio_mark_caught_up for all of them at once. Affects only your own since-last-visit tracking; writes nothing to any document.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;
