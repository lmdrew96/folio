import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { yXmlFragmentToBlocks } from "@blocknote/core/yjs";
import { attachRoomSync, type RoomCallbacks } from "../../../src/lib/roomSync";
import { importContent, isAdmin } from "./api/admin";
import { createReviewSheet, getAttribution, getDiff, listMessages, markVisited, sendMessage, weekRecap } from "./api/live";
import { deleteDocument, revokeShare } from "./api/documents";
import { createApiKey, revokeApiKey } from "./api/apiKeys";
import { HttpError, type Ctx } from "./http";
import { purgeDeletedDocuments } from "./purge";
import { FRAGMENT } from "./room/protocol";
import { blankDocument, COMPACT_AT, RoomStore } from "./room/store";
import { fakeD1, fakeR2 } from "./testing/fakes";
import { fakeRooms, FakeStorage, type FakeRoom } from "./testing/fakeRooms";

const DAY = 24 * 60 * 60 * 1000;
const ana = { userId: "ana", displayName: "Ana" };
const stefan = { userId: "stefan", displayName: "Ștefan" };

const text = (t: string, bold = false): string =>
  JSON.stringify({ type: "paragraph", content: [{ type: "text", text: t, ...(bold ? { marks: [{ type: "bold" }] } : {}) }] });
const para = (blockId: string, t: string, bold?: boolean) => ({ blockId, type: "paragraph", content: text(t, bold) });

const newStore = (): RoomStore => new RoomStore(new FakeStorage() as unknown as DurableObjectStorage);
const docFrom = (updates: Uint8Array[]): Y.Doc => {
  const doc = new Y.Doc();
  for (const u of updates) Y.applyUpdate(doc, u);
  return doc;
};
const emptyVector = Y.encodeStateVector(new Y.Doc());

describe("RoomStore: the Y.Doc", () => {
  it("starts a document as one empty paragraph BlockNote can read, the same for every opener", () => {
    const store = newStore();
    const first = docFrom([store.syncFor(emptyVector)]);
    const second = docFrom([store.syncFor(emptyVector)]);
    const blocks = yXmlFragmentToBlocks(BlockNoteEditor.create(), first.getXmlFragment(FRAGMENT));
    expect(blocks).toMatchObject([{ type: "paragraph", content: [] }]);
    expect(blocks[0].id).toBeTruthy();
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    expect(first.getXmlFragment(FRAGMENT).length).toBe(1);
  });

  it("won't open rows that have no Y.Doc as a blank page", () => {
    const store = newStore();
    store.reconcile([para("a", "hello")], ana);
    expect(() => store.syncFor(emptyVector)).toThrow("NO_YDOC");
  });

  it("sends only what's missing, and compacts without losing anything", () => {
    const store = newStore();
    const doc = new Y.Doc();
    doc.on("update", (u: Uint8Array) => store.push(u));
    for (let i = 0; i < COMPACT_AT + 5; i++) doc.getText("t").insert(i, "x");
    expect(store.updates().length).toBe(6);
    expect(docFrom(store.updates()).getText("t").toString()).toBe("x".repeat(COMPACT_AT + 5));

    const behind = docFrom([store.syncFor(emptyVector)]);
    doc.getText("t").insert(0, "new ");
    const missing = store.syncFor(Y.encodeStateVector(behind));
    expect(missing.byteLength).toBeLessThan(60);
    Y.applyUpdate(behind, missing);
    expect(behind.getText("t").toString()).toBe(doc.getText("t").toString());
  });

  it("stores an update larger than a SQLite row, and refuses one that isn't Yjs", () => {
    const store = newStore();
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "ș".repeat(2_000_000));
    store.push(Y.encodeStateAsUpdate(doc));
    expect(store.updates().length).toBe(1);
    expect(docFrom(store.updates()).getText("t").length).toBe(2_000_000);
    expect(() => store.push(new Uint8Array([255, 255, 255]))).toThrow("BAD_UPDATE");
  });
});

describe("RoomStore: block rows", () => {
  const byId = (store: RoomStore) => Object.fromEntries(store.rows().map((r) => [r.block_id, r]));

  it("credits whoever changed the words, not whoever restyled or moved them", () => {
    const store = newStore();
    store.reconcile([para("a", "one"), para("b", "two")], ana, 100);
    store.reconcile([para("b", "two"), para("a", "one", true)], stefan, 200);
    expect(byId(store).a).toMatchObject({ author: "ana", last_edited_at: 100, previous_content: null });
    expect(byId(store).a.content).toContain("bold");
    expect(byId(store).b.position).toBeLessThan(byId(store).a.position);

    store.reconcile([para("b", "two!"), para("a", "one", true)], stefan, 300);
    expect(byId(store).b).toMatchObject({
      author: "stefan", author_name: "Ștefan", created_at: 100, last_edited_at: 300, previous_content: text("two"),
    });
    expect(store.reconcile([para("b", "two!"), para("a", "one", true)], ana, 400)).toBe(false);
  });

  it("tombstones a removed block and revives it when undo brings it back", () => {
    const store = newStore();
    store.reconcile([para("a", "one"), para("b", "two")], ana, 100);
    store.reconcile([para("a", "one")], stefan, 200);
    expect(byId(store).b.deleted_at).toBe(200);
    store.reconcile([para("a", "one"), para("b", "two")], ana, 300);
    expect(byId(store).b).toMatchObject({ deleted_at: null, created_at: 100 });
  });

  it("forgets deleted blocks only past retention and once every watcher has caught up", () => {
    const store = newStore();
    store.reconcile([para("a", "one"), para("b", "two")], ana, 100);
    store.reconcile([para("a", "one")], ana, 200);
    store.purgeTombstones(null, 200 + 89 * DAY);
    store.purgeTombstones(150, 200 + 91 * DAY);
    expect(store.hasTombstones()).toBe(true);
    store.purgeTombstones(250, 200 + 91 * DAY);
    expect(store.hasTombstones()).toBe(false);
    expect(store.rows()).toHaveLength(1);
  });

  it("refuses an oversized block without saving the rest", () => {
    const store = newStore();
    expect(() => store.reconcile([para("a", "ok"), para("b", "x".repeat(2_000_000))], ana)).toThrow("BLOCK_TOO_LARGE");
    expect(store.rows()).toEqual([]);
  });

  it("keeps the newest 200 messages, oldest first", () => {
    const store = newStore();
    for (let i = 0; i < 205; i++) {
      store.addMessage({ author: "ana", author_name: "Ana", kind: "chat", content: `${i}`, summary: null });
    }
    const kept = store.messages();
    expect([kept.length, kept[0].content, kept[199].content]).toEqual([200, "5", "204"]);
    expect(store.messages(2).map((m) => m.content)).toEqual(["203", "204"]);
  });
});

// --- everything below runs the routes, rooms and browser client together ---

let db: D1Database;
let raw: DatabaseSync;
let files: R2Bucket;
let objects: Map<string, unknown>;
let rooms: ReturnType<typeof fakeRooms>;

beforeEach(() => {
  ({ db, raw } = fakeD1());
  ({ files, objects } = fakeR2());
  rooms = fakeRooms(db);
});
afterEach(() => {
  vi.useRealTimers();
});

const as = (userId: string): Ctx => ({ db, files, rooms: rooms.rooms, userId });
const post = (data: unknown): Request =>
  new Request("https://api.test/x", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
const read = async <T>(r: Promise<Response>): Promise<T> => (await (await r).json()) as T;
const insertDoc = (id: string, ownerId: string, updatedAt = 1, deletedAt: number | null = null): void => {
  raw
    .prepare("INSERT INTO documents (id, owner_id, title, created_at, updated_at, editor, deleted_at) VALUES (?, ?, ?, 1, ?, 'blocknote', ?)")
    .run(id, ownerId, id, updatedAt, deletedAt);
};
const shareWith = (id: string, userId: string): void => {
  raw
    .prepare("INSERT INTO document_shares (id, document_id, invited_email, user_id, invited_at, accepted_at) VALUES (?, ?, ?, ?, 1, 2)")
    .run(`share-${userId}`, id, `${userId}@example.test`, userId);
};

const openTab = (documentId: string, who: typeof ana) => {
  const ydoc = new Y.Doc();
  const seen = {
    synced: 0, degraded: 0, failed: [] as Record<string, unknown>[], unpushed: false,
    changed: [] as string[], people: [] as string[],
  };
  const callbacks: RoomCallbacks = {
    onSynced: () => void seen.synced++,
    onDegraded: () => void seen.degraded++,
    onFailed: (d) => void seen.failed.push(d),
    onSaveStatus: (s) => void (seen.unpushed = s.unpushed),
    onChanged: (what) => void seen.changed.push(what),
    onPresence: (people) => void (seen.people = people.map((p) => p.displayName).sort()),
  };
  const sockets: Awaited<ReturnType<FakeRoom["connect"]>>[] = [];
  const handle = attachRoomSync({
    ydoc,
    callbacks,
    openSocket: async () => {
      const connection = await rooms.at(documentId).connect(documentId, { ...who, role: "owner" });
      sockets.push(connection);
      return connection.client;
    },
  });
  return { ydoc, text: ydoc.getText("t"), seen, sockets, handle };
};
const stored = (documentId: string): string =>
  docFrom(new RoomStore(rooms.at(documentId).storage as unknown as DurableObjectStorage).updates()).getText("t").toString();

describe("the browser and the room", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5); // reconnect waits: 1s, 2s, 4s…
  });

  it("stores an edit before calling it saved, and passes it on", async () => {
    const a = openTab("d1", ana);
    const b = openTab("d1", stefan);
    await vi.advanceTimersByTimeAsync(10);
    expect([a.seen.synced, b.seen.synced]).toEqual([1, 1]);
    expect(a.seen.people).toEqual(["Ana", "Ștefan"]);

    a.text.insert(0, "hello");
    expect(a.seen.unpushed).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(a.seen.unpushed).toBe(false);
    expect(stored("d1")).toBe("hello");
    expect(b.text.toString()).toBe("hello");
    expect(b.seen.unpushed).toBe(false); // it isn't b's edit to send

    void b.handle.destroy();
    await vi.advanceTimersByTimeAsync(10);
    expect(a.seen.people).toEqual(["Ana"]);
  });

  it("holds edits while offline and merges both sides on return", async () => {
    const a = openTab("d1", ana);
    const b = openTab("d1", stefan);
    await vi.advanceTimersByTimeAsync(10);
    a.sockets[0].end(1006);
    await vi.advanceTimersByTimeAsync(10);
    expect(a.seen.degraded).toBe(1);
    await expect(a.handle.saveBlocks([])).rejects.toThrow("Not connected");

    a.text.insert(0, "A");
    b.text.insert(0, "B");
    await vi.advanceTimersByTimeAsync(500);
    expect([a.seen.unpushed, stored("d1")]).toEqual([true, "B"]);
    await vi.advanceTimersByTimeAsync(1500);
    expect([a.seen.synced, a.seen.unpushed]).toEqual([2, false]);
    expect(a.text.toString()).toHaveLength(2);
    expect(a.text.toString()).toBe(b.text.toString());
    expect(stored("d1")).toBe(a.text.toString());
    expect(a.seen.changed).toEqual(["blocks", "messages"]); // refetch what was missed
  });

  it("resends an edit whose acknowledgement never came", async () => {
    const a = openTab("d1", ana);
    const b = openTab("d1", stefan);
    await vi.advanceTimersByTimeAsync(10);
    a.text.insert(0, "kept");
    vi.advanceTimersByTime(250); // sent, then the line drops before the reply
    a.sockets[0].end(1006);
    await vi.advanceTimersByTimeAsync(10);
    expect(a.seen.unpushed).toBe(true);
    expect(b.text.toString()).toBe("kept"); // it was stored, so others have it
    await vi.advanceTimersByTimeAsync(3000);
    expect([a.seen.unpushed, stored("d1"), a.text.toString()]).toEqual([false, "kept", "kept"]);
  });

  it("notices a dead connection that never closed", async () => {
    const a = openTab("d1", ana);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.seen.degraded).toBe(0); // pings answered: nothing to do
    a.sockets[0].answersPings = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([a.seen.degraded > 0, a.sockets.length > 1]).toEqual([true, true]);
  });

  it("gives up on a connection that never opens, and tries again", async () => {
    const silent = { binaryType: "", send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null };
    const openSocket = vi.fn(async () => silent);
    const noop = (): void => {};
    attachRoomSync({
      ydoc: new Y.Doc(),
      openSocket,
      callbacks: { onSynced: noop, onDegraded: noop, onFailed: noop, onSaveStatus: noop, onChanged: noop, onPresence: noop },
    });
    await vi.advanceTimersByTimeAsync(11_500);
    expect([silent.close.mock.calls.length, openSocket.mock.calls.length]).toEqual([1, 2]);
  });

  it("sends the last edit and rows when leaving straight away", async () => {
    insertDoc("d1", "ana");
    const a = openTab("d1", ana);
    await vi.advanceTimersByTimeAsync(10);
    a.text.insert(0, "last words");
    const left = a.handle.destroy();
    const rows = a.handle.saveBlocks([para("p", "last words")]); // the editor's unmount
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([left, rows]);
    expect(stored("d1")).toBe("last words");
    // The last one out updates the desk without waiting for the alarm.
    expect(raw.prepare("SELECT word_count, last_edited_by FROM documents").get()).toEqual({ word_count: 2, last_edited_by: "ana" });
    expect(rooms.at("d1").connections).toHaveLength(0);
  });

  it("reaches the desk 10 seconds after an edit, sending only what changed", async () => {
    insertDoc("d1", "ana");
    const a = openTab("d1", ana);
    await vi.advanceTimersByTimeAsync(10);
    const room = rooms.at("d1");
    const save = async (blocks: ReturnType<typeof para>[]): Promise<void> => {
      const saved = a.handle.saveBlocks(blocks);
      await vi.advanceTimersByTimeAsync(10);
      await saved;
    };
    await save([para("a", "psycholinguistics"), para("b", "gone soon")]);
    const due = room.storage.alarm;
    await save([para("a", "psycholinguistics"), para("b", "gone soon ok")]);
    expect(room.storage.alarm).toBe(due); // typing on doesn't push it back
    room.hibernate();
    await room.runAlarm();
    const found = () => raw.prepare("SELECT block_id FROM block_text WHERE block_text MATCH ?").all('"linguist"');
    expect(found()).toEqual([{ block_id: "a" }]);

    await save([para("a", "psycholinguistics")]);
    await room.runAlarm();
    expect(raw.prepare("SELECT block_id FROM block_text").all()).toEqual([{ block_id: "a" }]);
    expect(raw.prepare("SELECT word_count FROM documents").get()).toEqual({ word_count: 1 });
    expect(room.storage.alarm).toBeGreaterThan(Date.now() + 6 * DAY); // upkeep, for the tombstone
  });

  it("cuts off someone whose access is removed, and everyone when it's deleted", async () => {
    insertDoc("d1", "ana");
    shareWith("d1", "stefan");
    const a = openTab("d1", ana);
    const b = openTab("d1", stefan);
    await vi.advanceTimersByTimeAsync(10);
    await revokeShare(as("ana"), "d1", "share-stefan");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([b.seen.failed.length, b.sockets.length]).toEqual([1, 1]); // and doesn't reconnect
    expect(a.seen.failed).toEqual([]);
    await deleteDocument(as("ana"), "d1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([a.seen.failed.length, a.sockets.length]).toEqual([1, 1]);
  });
});

describe("live routes", () => {
  const save = (id: string, who: typeof ana, blocks: ReturnType<typeof para>[], at: number): void => {
    new RoomStore(rooms.at(id).storage as unknown as DurableObjectStorage).reconcile(blocks, who, at);
  };

  it("shows what changed since you last looked", async () => {
    insertDoc("d1", "ana");
    save("d1", ana, [para("a", "one"), para("b", "two")], 100);
    type D = { added: unknown[]; edited: { blockId: string }[]; deleted: { blockId: string }[]; hasWatermark: boolean };
    expect(await read<D>(getDiff(as("ana"), "d1"))).toMatchObject({ added: [], hasWatermark: false });
    await markVisited(as("ana"), "d1");
    raw.exec("UPDATE visits SET last_visited_at = 150");
    save("d1", stefan, [para("a", "one more")], 200);
    const diff = await read<D>(getDiff(as("ana"), "d1"));
    expect(diff.added).toEqual([]);
    expect(diff.edited).toMatchObject([{ blockId: "a", authorName: "Ștefan" }]);
    expect(diff.deleted).toMatchObject([{ blockId: "b" }]);
    expect(await read(getAttribution(as("ana"), "d1"))).toEqual([
      { blockId: "a", author: "stefan", authorName: "Ștefan", lastEditedAt: 200 },
    ]);
  });

  it("keeps strangers out of everything", async () => {
    insertDoc("d1", "ana");
    const calls = [
      getDiff(as("x"), "d1"), markVisited(as("x"), "d1"), getAttribution(as("x"), "d1"),
      listMessages(as("x"), new Request("https://api.test/x"), "d1"), sendMessage(as("x"), post({ content: "hi" }), "d1"),
    ];
    for (const result of await Promise.allSettled(calls)) {
      expect(result.status === "rejected" && result.reason instanceof HttpError && result.reason.status).toBe(404);
    }
  });

  it("recaps the week from documents touched since, without review sheets", async () => {
    insertDoc("new", "ana", 500);
    insertDoc("old", "ana", 50);
    insertDoc("theirs", "stefan", 500);
    save("new", ana, [para("a", "three little words")], 400);
    const update = btoa(String.fromCharCode(...blankDocument()));
    const sheet = await read<{ id: string }>(
      createReviewSheet(as("ana"), post({ title: "Sheet", blocks: [para("s", "four words of review")], update })),
    );
    expect(raw.prepare("SELECT word_count, kind FROM documents WHERE id = ?").get(sheet.id)).toEqual({ word_count: 4, kind: "reviewSheet" });
    const recap = await read<unknown[]>(weekRecap(as("ana"), new Request("https://api.test/recap?since=100")));
    expect(recap).toMatchObject([{ id: "new", wordsAdded: 3 }]);
  });

  it("drops a revoked key's watermarks", async () => {
    await createApiKey(as("ana"), post({ label: "Coru" }));
    const { id } = raw.prepare("SELECT id FROM api_keys").get() as { id: string };
    raw.prepare("INSERT INTO visits VALUES ('d1', ?, 1), ('d1', 'ana', 1)").run(`mcp:${id}`);
    await revokeApiKey(as("ana"), id);
    expect(raw.prepare("SELECT user_id FROM visits").all()).toEqual([{ user_id: "ana" }]);
  });

  it("purges a document 30 days after it was deleted, and nothing else", async () => {
    insertDoc("gone", "ana", 1, 1000);
    insertDoc("recent", "ana", 1, 2 * DAY);
    raw.exec("UPDATE documents SET application_image_key = 'shot' WHERE id = 'gone'");
    objects.set("shot", {});
    save("gone", ana, [para("a", "bye")], 1);
    save("recent", ana, [para("a", "hi")], 1);
    expect(await purgeDeletedDocuments({ db, files, rooms: rooms.rooms }, 1000 + 30 * DAY)).toBe(1);
    expect(raw.prepare("SELECT id FROM documents").all()).toEqual([{ id: "recent" }]);
    expect(objects.size).toBe(0);
    const tables = (id: string) => rooms.at(id).storage.raw.prepare("SELECT name FROM sqlite_master").all().length;
    expect([tables("gone"), tables("recent") > 0]).toEqual([0, true]);
  });

  it("imports a document once, and never over something already written", async () => {
    insertDoc("d1", "ana", 77);
    const ydoc = new Y.Doc();
    ydoc.getText("t").insert(0, "from Convex");
    const at = { created_at: 5, last_edited_at: 6, author: "ana", author_name: "Ana", previous_content: null };
    const content = {
      blocks: [
        { block_id: "a", position: 1.5, type: "paragraph", content: text("two words"), deleted_at: null, ...at },
        { block_id: "b", position: 2, type: "paragraph", content: text("gone"), deleted_at: 9, ...at },
      ],
      messages: [{ id: "m1", author: "claude", author_name: null, kind: "chat", content: "hi", summary: null, created_at: 7 }],
      update: btoa(String.fromCharCode(...Y.encodeStateAsUpdate(ydoc))),
    };
    const env = { db, rooms: rooms.rooms };
    expect(await read(importContent(env, post(content), "d1"))).toMatchObject({ blocks: 1, deleted: 1, messages: 1, words: 2 });
    expect(stored("d1")).toBe("from Convex");
    // The desk gets the words and search text; "last edited" doesn't move.
    expect(raw.prepare("SELECT updated_at, word_count FROM documents").get()).toEqual({ updated_at: 77, word_count: 2 });
    await expect(importContent(env, post(content), "d1")).rejects.toThrow(/already has content/);
    expect((await importContent(env, post({ ...content, replace: true }), "d1")).status).toBe(200);
    await expect(importContent(env, post(content), "nope")).rejects.toThrow("Not found");
  });

  it("keeps the import shut without the exact token", async () => {
    const offering = (token?: string) => new Request("https://api.test/x", token ? { headers: { Authorization: `Bearer ${token}` } } : {});
    expect(await isAdmin(offering("s3cret"), "s3cret")).toBe(true);
    for (const [offered, secret] of [["s3cret", undefined], ["", ""], ["wrong", "s3cret"], [undefined, "s3cret"]] as const) {
      expect(await isAdmin(offering(offered), secret)).toBe(false);
    }
  });
});
