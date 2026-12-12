import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createApiKey } from "./api/apiKeys";
import { getApplicationCheck, getCleoContext, getReviewSources, recordReply } from "./api/cleo";
import { HttpError, type Ctx } from "./http";
import { handleMcp } from "./mcp/server";
import { RoomStore } from "./room/store";
import { writeSummary } from "./room/summary";
import { fakeD1, fakeR2 } from "./testing/fakes";
import { fakeRooms } from "./testing/fakeRooms";

const NAMES: Record<string, string> = { alice: "Alice", bob: "Bob" };
let db: D1Database;
let raw: DatabaseSync;
let rooms: ReturnType<typeof fakeRooms>;
let key: string;

const as = (userId: string): Ctx => ({ db, files: fakeR2().files, rooms: rooms.rooms, userId });
const post = (data: unknown): Request =>
  new Request("https://api.test/x", { method: "POST", body: JSON.stringify(data) });
const mint = async (userId: string): Promise<string> =>
  ((await (await createApiKey(as(userId), post({ label: "AI" }))).json()) as { key: string }).key;

beforeEach(async () => {
  ({ db, raw } = fakeD1());
  rooms = fakeRooms(db);
  key = await mint("alice");
});

const rpc = (method: string, params?: unknown, at = `/mcp/${key}`, headers: Record<string, string> = {}): Promise<Response> =>
  handleMcp(
    { db, rooms: rooms.rooms },
    new Request(`https://folio.test${at}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
type Rpc = { result?: { content: { text: string }[]; tools?: unknown[]; protocolVersion?: string }; error?: { message: string } };
/** Call a tool and read its answer, or throw its error. */
const call = async <T>(name: string, args: Record<string, unknown> = {}, withKey = key): Promise<T> => {
  const { result, error } = (await (await rpc("tools/call", { name, arguments: args }, `/mcp/${withKey}`)).json()) as Rpc;
  if (!result) throw new Error(error?.message);
  return JSON.parse(result.content[0].text) as T;
};

const p = (blockId: string, text: string) => ({
  blockId,
  type: "paragraph",
  content: JSON.stringify({ type: "paragraph", content: text ? [{ type: "text", text }] : [] }),
});
const h = (blockId: string, text: string) => ({
  blockId,
  type: "heading",
  content: JSON.stringify({ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text }] }),
});
const storeOf = (id: string): RoomStore => new RoomStore(rooms.at(id).storage as unknown as DurableObjectStorage);

/** Save a document's blocks as `owner` at a given time, summary included. */
const save = async (id: string, owner: string, blocks: ReturnType<typeof p>[], at = 10): Promise<void> => {
  const store = storeOf(id);
  store.reconcile(blocks, { userId: owner, displayName: NAMES[owner] }, at);
  const summary = store.summary();
  await writeSummary(db, id, summary);
  store.summarySent(summary.rev);
};
const doc = async (id: string, owner: string, blocks: ReturnType<typeof p>[], extra: Record<string, string | number> = {}, at = 10): Promise<void> => {
  const columns = { id, owner_id: owner, title: id, created_at: 1, updated_at: 1, editor: "blocknote", ...extra };
  const names = Object.keys(columns);
  raw.prepare(`INSERT INTO documents (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(columns));
  await save(id, owner, blocks, at);
};
const share = (id: string, userId: string): void => {
  raw
    .prepare("INSERT INTO document_shares (id, document_id, invited_email, user_id, invited_at, accepted_at) VALUES (?, ?, 'x', ?, 1, 1)")
    .run(`${id}-${userId}`, id, userId);
};
const lookedAt = (id: string, at: number): void => {
  const { id: keyId } = raw.prepare("SELECT id FROM api_keys WHERE user_id = 'alice'").get() as { id: string };
  raw.prepare("INSERT OR REPLACE INTO visits VALUES (?, ?, ?)").run(id, `mcp:${keyId}`, at);
};

describe("MCP protocol", () => {
  it("lists the eight tools, for a key in the path or the header", async () => {
    const byPath = (await (await rpc("tools/list")).json()) as Rpc;
    const byHeader = (await (await rpc("tools/list", undefined, "/mcp", { Authorization: `Bearer ${key}` })).json()) as Rpc;
    expect(byPath.result?.tools).toHaveLength(8);
    expect(byHeader).toEqual(byPath);
  });

  it("refuses a missing, malformed or unknown key", async () => {
    for (const path of ["/mcp", "/mcp/", "/mcp/nope", `/mcp/fo_${"0".repeat(64)}`]) {
      expect((await rpc("tools/list", undefined, path)).status).toBe(401);
    }
  });

  it("answers the handshake, notifications, unknown methods, GET and preflight", async () => {
    const speak = async (protocolVersion?: string) =>
      ((await (await rpc("initialize", { protocolVersion })).json()) as Rpc).result?.protocolVersion;
    expect([await speak("2025-03-26"), await speak("1999-01-01"), await speak()]).toEqual(["2025-03-26", "2025-06-18", "2025-06-18"]);
    expect((await rpc("notifications/initialized")).status).toBe(202);
    expect(await (await rpc("nope")).json()).toMatchObject({ error: { code: -32601 } });
    const plain = (method: string) => handleMcp({ db, rooms: rooms.rooms }, new Request(`https://folio.test/mcp/${key}`, { method }));
    expect([(await plain("GET")).status, (await plain("OPTIONS")).status]).toEqual([405, 204]);
  });
});

type Hits = { totalHits: number; hits: { blockId: string; snippet: string }[] };

describe("folio_search", () => {
  it("finds blocks with every word, in your own and shared documents only", async () => {
    await doc("SLA notes", "alice", [p("a1", "Krashen's input hypothesis, again"), p("a2", "Nothing to see"), p("a3", "")]);
    await doc("Bob's draft", "bob", [p("b1", "The input matters more than the hypothesis")]);
    await doc("Bob's private", "bob", [p("b2", "input hypothesis")]);
    share("Bob's draft", "alice");
    const found = await call<Hits>("folio_search", { query: "Input  HYPOTHESIS" });
    expect(found.totalHits).toBe(2);
    expect(found.hits.map((x) => x.blockId)).toEqual(["a1", "b1"]); // the phrase outranks the words apart
    expect(found.hits[0]).toEqual({
      documentId: "SLA notes", documentTitle: "SLA notes", blockId: "a1", blockType: "paragraph",
      snippet: "Krashen's input hypothesis, again", author: "Alice", updatedAt: 10,
    });
  });

  it("matches inside words, short words, accents and search punctuation", async () => {
    await doc("D", "alice", [p("a", "Psycholinguistics is ok"), p("b", 'He said "no way" — AND left (C++)'), p("c", "limbă română")]);
    const ids = async (query: string) => (await call<Hits>("folio_search", { query })).hits.map((x) => x.blockId);
    expect(await ids("linguist")).toEqual(["a"]);
    expect(await ids("is")).toEqual(["a"]);
    expect(await ids("linguist ok")).toEqual(["a"]);
    expect(await ids('"no way"')).toEqual(["b"]);
    expect(await ids("(c++)")).toEqual(["b"]);
    expect(await ids("ROMÂNĂ")).toEqual(["c"]);
    await expect(ids("   ")).rejects.toThrow(/non-empty/);
  });

  it("breaks ties by recency, puts headings first, limits, trims, and skips the trash", async () => {
    await doc("One", "alice", [p("long", `${"x ".repeat(200)}needle${" y".repeat(200)}`)], {}, 5);
    await doc("Two", "alice", [p("old", "needle")], {}, 10);
    await doc("Three", "alice", [p("new", "needle"), h("head", "needle")], {}, 20);
    await doc("Trash", "alice", [p("t", "needle")], { deleted_at: 5 });
    const top = await call<Hits>("folio_search", { query: "needle", limit: 2 });
    expect([top.totalHits, top.hits.map((x) => x.blockId)]).toEqual([4, ["head", "new"]]);
    const all = await call<Hits>("folio_search", { query: "needle" });
    expect(all.hits.find((x) => x.blockId === "long")?.snippet).toMatch(/^….{1,160}…$/);
  });
});

describe("documents and folders", () => {
  beforeEach(async () => {
    raw.exec(`INSERT INTO folders (id, owner_id, name, parent_id, created_at) VALUES
      ('classes', 'alice', 'Classes', NULL, 1), ('psych', 'alice', 'Psycholinguistics', 'classes', 1), ('misc', 'alice', 'Misc', NULL, 1)`);
    await doc("Week 1", "alice", [p("a", "a")], { folder_id: "psych" }, 100);
    await doc("Syllabus", "alice", [p("b", "b")], { folder_id: "classes" }, 200);
    await doc("Loose", "alice", [p("c", "c")], {}, 300);
    await doc("Bob's", "bob", [p("d", "d")], { folder_id: "bobs-folder" }, 400);
    share("Bob's", "alice");
  });
  type Docs = { documents: { title: string; shared: boolean; folder: { path: string } | null }[] };
  const titles = async (args: Record<string, unknown>) =>
    (await call<Docs>("folio_list_documents", args)).documents.map((d) => d.title);

  it("lists newest first with folder paths; shared ones read as unfiled", async () => {
    const { documents } = await call<Docs>("folio_list_documents");
    expect(documents.map((d) => [d.title, d.shared, d.folder?.path ?? null])).toEqual([
      ["Bob's", true, null], ["Loose", false, null], ["Syllabus", false, "Classes"], ["Week 1", false, "Classes / Psycholinguistics"],
    ]);
  });

  it("filters by folder with its subfolders, and by date", async () => {
    expect(await titles({ folderId: "classes" })).toEqual(["Syllabus", "Week 1"]);
    expect(await titles({ updatedAfter: new Date(200).toISOString(), updatedBefore: new Date(300).toISOString() })).toEqual(["Loose", "Syllabus"]);
    await expect(titles({ updatedAfter: "last week" })).rejects.toThrow(/ISO 8601/);
    await expect(call("folio_list_documents", { folderId: "classes" }, await mint("bob"))).rejects.toThrow(/not found/);
  });

  it("lists the folder tree with direct counts", async () => {
    const { folders } = await call<{ folders: { path: string; documentCount: number }[] }>("folio_list_folders");
    expect(folders.map((f) => [f.path, f.documentCount])).toEqual([["Classes", 1], ["Classes / Psycholinguistics", 1], ["Misc", 0]]);
  });
});

describe("folio_read_document", () => {
  type Read = { totalBlocks: number; emptyBlocksOmitted?: number; hasMoreBefore?: boolean; hasMoreAfter?: boolean; blocks: { blockId: string }[] };
  const read = (args: Record<string, unknown> = {}) => call<Read>("folio_read_document", { documentId: "Long", ...args });
  const ids = (r: Read) => r.blocks.map((b) => b.blockId);
  beforeEach(async () => {
    const lines = Array.from({ length: 10 }, (_, i) => p(`b${i}`, `line ${i}`));
    await doc("Long", "alice", [...lines.slice(0, 5), p("blank", ""), ...lines.slice(5)]);
  });

  it("reads everything but blank lines unless asked", async () => {
    const all = await read();
    expect(all).toMatchObject({ totalBlocks: 10, emptyBlocksOmitted: 1 });
    expect(all).not.toHaveProperty("hasMoreAfter");
    expect(all.blocks[0]).toEqual({ blockId: "b0", type: "paragraph", author: "Alice", text: "line 0" });
    expect(ids(await read({ includeEmpty: true }))).toContain("blank");
  });

  it("reads forward from a block, or around one", async () => {
    const part = await read({ fromBlockId: "b3", limit: 3 });
    expect([ids(part), part.hasMoreBefore, part.hasMoreAfter]).toEqual([["b3", "b4", "b5"], true, true]);
    const tail = await read({ fromBlockId: "b8", limit: 50 });
    expect([ids(tail), tail.hasMoreAfter]).toEqual([["b8", "b9"], false]);
    expect(ids(await read({ aroundBlockId: "b5", context: 1 }))).toEqual(["b4", "b5", "b6"]);
    expect(ids(await read({ aroundBlockId: "b0", context: 2 }))).toEqual(["b0", "b1", "b2"]);
  });

  it("explains a bad anchor, and hides documents that aren't yours", async () => {
    await expect(read({ fromBlockId: "nope" })).rejects.toThrow(/not found/);
    await expect(read({ fromBlockId: "b1", aroundBlockId: "b2" })).rejects.toThrow(/not both/);
    await doc("Bob's", "bob", [p("x", "secret")]);
    for (const tool of ["folio_read_document", "folio_diff_since_last_visit", "folio_mark_caught_up"]) {
      await expect(call(tool, { documentId: "Bob's" })).rejects.toThrow("Document Bob's not found");
    }
  });
});

describe("since this key last looked", () => {
  type New = { documents: Record<string, unknown>[] };

  it("counts changes per document, flags never-looked, omits unchanged", async () => {
    await doc("Changed", "alice", [p("old", "old"), p("gone", "gone"), p("gone-blank", ""), p("emptied", "x")]);
    await doc("Quiet", "alice", [p("q", "q")]);
    await doc("Never", "alice", [p("n", "n")]);
    lookedAt("Changed", 50);
    lookedAt("Quiet", 50);
    await save("Changed", "alice", [p("old", "old!"), p("emptied", ""), p("new", "new"), p("new-blank", "")], 80);

    expect((await call<New>("folio_whats_new")).documents).toEqual([
      { documentId: "Changed", title: "Changed", updatedAt: 80, hasWatermark: true, addedCount: 1, editedCount: 2, deletedCount: 1 },
      { documentId: "Never", title: "Never", updatedAt: 10, hasWatermark: false, addedCount: null, editedCount: null, deletedCount: null },
    ]);
    const diff = await call<Record<"added" | "edited" | "deleted", { blockId: string; preview: string }[]>>(
      "folio_diff_since_last_visit", { documentId: "Changed" },
    );
    expect(diff).toMatchObject({ hasWatermark: true, added: [{ blockId: "new", preview: "new" }], deleted: [{ blockId: "gone" }] });
    expect(await call("folio_diff_since_last_visit", { documentId: "Never" })).toMatchObject({ added: [], hasWatermark: false });
  });

  it("marks one or all caught up, for this key only", async () => {
    await doc("A", "alice", [p("a", "a")]);
    await doc("B", "alice", [p("b", "b")]);
    await doc("Not mine", "bob", [p("c", "c")]);
    await call("folio_mark_caught_up", { documentId: "A" });
    expect((await call<New>("folio_whats_new")).documents).toHaveLength(1);
    expect(await call("folio_mark_all_caught_up")).toMatchObject({ ok: true, documents: 2 });
    expect((await call<New>("folio_whats_new")).documents).toEqual([]);
    expect((await call<New>("folio_whats_new", {}, await mint("alice"))).documents).toHaveLength(2);
  });
});

describe("what Cleo reads and writes", () => {
  type Context = { asOf: number; payload: { firstLook: boolean; hasChanges: boolean; added: Record<string, unknown>[]; edited: unknown[] }; history: unknown[] };
  const context = async (): Promise<Context> => (await (await getCleoContext(as("alice"), "D")).json()) as Context;

  it("gives her the whole document first, then only what's changed since", async () => {
    await doc("D", "alice", [p("a", "one"), p("blank", ""), p("b", "two")]);
    const first = await context();
    expect(first.payload).toMatchObject({ firstLook: true, hasChanges: true });
    expect(first.payload.added).toMatchObject([{ text: "one", author: "Alice", prevText: null, nextText: "" }, { text: "two", prevText: "" }]);

    await recordReply(as("alice"), post({ content: "Nice.", kind: "reaction", summary: "2 added", seenAt: 50 }), "D");
    expect((await context()).payload.hasChanges).toBe(false);
    await save("D", "alice", [p("a", "one more"), p("blank", ""), p("b", "two")], 60);
    const next = await context();
    expect(next.payload).toMatchObject({ firstLook: false, added: [], edited: [{ text: "one more" }] });
    expect(next.history).toMatchObject([{ author: "claude", kind: "reaction", content: "Nice.", summary: "2 added" }]);
  });

  it("doesn't keep an empty reply, or move her mark for a chat", async () => {
    await doc("D", "alice", [p("a", "one")]);
    await recordReply(as("alice"), post({ content: "  ", kind: "chat" }), "D");
    expect(await context()).toMatchObject({ history: [], payload: { firstLook: true } });
  });

  it("reads the draft for a check and the notes for a review sheet", async () => {
    await doc("D", "alice", [h("t", "Essay"), p("a", "four words in total")], { application_prompt: "Why?", application_word_limit: 500 });
    await doc("Bob's", "bob", [p("x", "secret")]);
    expect(await (await getApplicationCheck(as("alice"), "D")).json()).toEqual({
      title: "D", prompt: "Why?", wordLimit: 500, hasImage: false, draft: "## Essay\n\nfour words in total", wordCount: 5,
    });
    const sources = await (await getReviewSources(as("alice"), post({ documentIds: ["Bob's", "D"] }))).json();
    expect(sources).toMatchObject([{ id: "D", markdown: "## Essay\n\nfour words in total" }]);
    await expect(getCleoContext(as("alice"), "Bob's")).rejects.toBeInstanceOf(HttpError);
    await expect(getApplicationCheck(as("alice"), "Bob's")).rejects.toBeInstanceOf(HttpError);
  });
});
