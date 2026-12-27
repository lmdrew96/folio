import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { fakeD1, fakeR2 } from "./testing/fakes";
import { fakeRooms } from "./testing/fakeRooms";
import { HttpError, type Ctx } from "./http";
import { matchRoute } from "./routes";
import { getSettings, saveSettings } from "./api/settings";
import { upsertUser } from "./api/users";
import { createFolder, deleteFolder, listFolders, updateFolder } from "./api/folders";
import { listFriends } from "./api/friends";
import { createApiKey, listApiKeys, resolveApiKey, revokeApiKey } from "./api/apiKeys";
import {
  clearApplication,
  createDocument,
  deleteDocument,
  getApplication,
  getApplicationImage,
  getDocumentRoute,
  inviteToDocument,
  listCollaborators,
  listDocuments,
  restoreDocument,
  revokeShare,
  setApplication,
  updateDocument,
  uploadApplicationImage,
} from "./api/documents";
import { getImage, uploadImage } from "./api/images";
import { MAX_IMAGE_BYTES } from "./images";

let db: D1Database;
let raw: DatabaseSync;
let files: R2Bucket;
let objects: Map<string, unknown>;

beforeEach(() => {
  ({ db, raw } = fakeD1());
  ({ files, objects } = fakeR2());
});

const as = (userId: string): Ctx => ({ db, files, rooms: fakeRooms(db).rooms, userId });

const body = (data: unknown, method = "POST"): Request =>
  new Request("https://api.test/x", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });

const read = async <T = unknown>(response: Response | Promise<Response>): Promise<T> =>
  (await (await response).json()) as T;

const statusOf = async (promise: Promise<unknown>): Promise<number> => {
  try {
    await promise;
    return 200;
  } catch (e) {
    if (e instanceof HttpError) return e.status;
    throw e;
  }
};

const insertDoc = (id: string, ownerId: string, extra: Record<string, string | number | null> = {}): void => {
  const columns = { id, owner_id: ownerId, title: id, created_at: 1, updated_at: 1, editor: "blocknote", ...extra };
  const names = Object.keys(columns);
  raw.prepare(`INSERT INTO documents (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .run(...Object.values(columns));
};

const share = (documentId: string, email: string, userId: string | null, accepted: boolean): void => {
  raw.prepare(
    "INSERT INTO document_shares (id, document_id, invited_email, user_id, invited_at, accepted_at) VALUES (?, ?, ?, ?, 1, ?)",
  ).run(`${documentId}:${email}`, documentId, email, userId, accepted ? 2 : null);
};

const row = (sql: string, ...params: (string | number)[]): Record<string, unknown> | undefined =>
  raw.prepare(sql).get(...params) as Record<string, unknown> | undefined;

describe("users", () => {
  it("upserts the profile and resolves pending invites and contacts for that email", async () => {
    insertDoc("d1", "owner");
    share("d1", "ed@example.test", null, false);
    raw.prepare("INSERT INTO friends (id, owner_id, friend_email, added_at) VALUES ('f1', 'owner', 'ed@example.test', 1)").run();

    await upsertUser(as("ed"), body({ email: "  Ed@Example.TEST ", displayName: "Ed" }));
    await upsertUser(as("ed"), body({ email: "ed@example.test", displayName: "Edward" }));

    expect(row("SELECT * FROM users WHERE user_id = 'ed'")).toMatchObject({ email: "ed@example.test", display_name: "Edward" });
    expect(row("SELECT user_id, display_name, accepted_at FROM document_shares")).toMatchObject({ user_id: "ed", display_name: "Ed" });
    expect(row("SELECT friend_user_id, friend_display_name FROM friends")).toMatchObject({ friend_user_id: "ed", friend_display_name: "Edward" });
    // An accepted share now opens the document.
    expect((await read<{ role: string }>(getDocumentRoute(as("ed"), "d1"))).role).toBe("editor");
  });
});

describe("folders", () => {
  it("lists only the caller's folders", async () => {
    const { id } = await read<{ id: string }>(createFolder(as("me"), body({ name: "  Essays  ", color: "poppy" })));
    await createFolder(as("other"), body({ name: "Theirs" }));
    expect(await read(listFolders(as("me")))).toEqual([
      { _id: id, name: "Essays", color: "poppy", createdAt: expect.any(Number) },
    ]);
  });

  it("names a blank folder and refuses unknown colors", async () => {
    const { id } = await read<{ id: string }>(createFolder(as("me"), body({ name: "   " })));
    expect(row("SELECT name FROM folders WHERE id = ?", id)).toEqual({ name: "New folder" });
    expect(await statusOf(createFolder(as("me"), body({ name: "x", color: "#ff0000" })))).toBe(400);
  });

  it("won't nest a folder under someone else's", async () => {
    const { id } = await read<{ id: string }>(createFolder(as("other"), body({ name: "Theirs" })));
    expect(await statusOf(createFolder(as("me"), body({ name: "x", parentId: id })))).toBe(404);
  });

  it("refuses to move a folder inside its own descendant", async () => {
    const a = (await read<{ id: string }>(createFolder(as("me"), body({ name: "A" })))).id;
    const b = (await read<{ id: string }>(createFolder(as("me"), body({ name: "B", parentId: a })))).id;
    expect(await statusOf(updateFolder(as("me"), body({ parentId: b }, "PATCH"), a))).toBe(400);
    expect(await statusOf(updateFolder(as("me"), body({ parentId: a }, "PATCH"), a))).toBe(400);
    await updateFolder(as("me"), body({ parentId: null, name: "B2", color: null }, "PATCH"), b);
    expect(row("SELECT name, color, parent_id FROM folders WHERE id = ?", b)).toEqual({ name: "B2", color: null, parent_id: null });
  });

  it("deleting a folder moves its documents and subfolders up, never deleting writing", async () => {
    const top = (await read<{ id: string }>(createFolder(as("me"), body({ name: "Top" })))).id;
    const mid = (await read<{ id: string }>(createFolder(as("me"), body({ name: "Mid", parentId: top })))).id;
    const low = (await read<{ id: string }>(createFolder(as("me"), body({ name: "Low", parentId: mid })))).id;
    insertDoc("live", "me", { folder_id: mid });
    insertDoc("binned", "me", { folder_id: mid, deleted_at: 5 });

    expect(await statusOf(deleteFolder(as("other"), mid))).toBe(404);
    await deleteFolder(as("me"), mid);
    expect(row("SELECT parent_id FROM folders WHERE id = ?", low)).toEqual({ parent_id: top });
    expect(row("SELECT folder_id FROM documents WHERE id = 'live'")).toEqual({ folder_id: top });
    expect(row("SELECT folder_id FROM documents WHERE id = 'binned'")).toEqual({ folder_id: top });
  });
});

describe("documents", () => {
  beforeEach(() => {
    insertDoc("mine", "me", { updated_at: 30, folder_id: "f" });
    insertDoc("shared", "owner", { updated_at: 20, folder_id: "their-folder" });
    insertDoc("pending", "owner", { updated_at: 10 });
    insertDoc("gone", "me", { deleted_at: 5 });
    share("shared", "me@example.test", "me", true);
    share("pending", "me@example.test", null, false);
  });

  it("lists owned and accepted-shared documents, newest first, hiding the owner's filing", async () => {
    expect(await read(listDocuments(as("me")))).toEqual([
      { _id: "mine", title: "mine", createdAt: 1, updatedAt: 30, role: "owner", folderId: "f" },
      { _id: "shared", title: "shared", createdAt: 1, updatedAt: 20, role: "editor" },
    ]);
  });

  it("gets a document with the caller's role, and 404s for strangers and deleted documents", async () => {
    expect(await read(getDocumentRoute(as("me"), "mine"))).toMatchObject({ _id: "mine", role: "owner", editor: "blocknote" });
    expect(await statusOf(getDocumentRoute(as("stranger"), "mine"))).toBe(404);
    expect(await statusOf(getDocumentRoute(as("me"), "gone"))).toBe(404);
    expect(await statusOf(getDocumentRoute(as("me"), "nope"))).toBe(404);
  });

  it("creates an untitled BlockNote document, in a folder only if it's the caller's", async () => {
    const folder = (await read<{ id: string }>(createFolder(as("me"), body({ name: "F" })))).id;
    const { id } = await read<{ id: string }>(createDocument(as("me"), body({ folderId: folder })));
    expect(await read(getDocumentRoute(as("me"), id))).toMatchObject({ title: "Untitled", folderId: folder, editor: "blocknote" });
    expect(await statusOf(createDocument(as("other"), body({ folderId: folder })))).toBe(404);
  });

  it("lets only the owner rename or file; editors can still set font and word goal", async () => {
    expect(await statusOf(updateDocument(as("me"), body({ title: "x" }, "PATCH"), "shared"))).toBe(404);
    expect(await statusOf(updateDocument(as("me"), body({ folderId: null }, "PATCH"), "shared"))).toBe(404);
    await updateDocument(as("me"), body({ fontFamily: "literata", wordGoal: 500 }, "PATCH"), "shared");
    expect(row("SELECT font_family, word_goal FROM documents WHERE id = 'shared'")).toEqual({ font_family: "literata", word_goal: 500 });
    expect(await statusOf(updateDocument(as("me"), body({ wordGoal: -1 }, "PATCH"), "shared"))).toBe(400);
    expect(await statusOf(updateDocument(as("stranger"), body({ fontFamily: "x" }, "PATCH"), "shared"))).toBe(404);
  });

  it("renaming bumps updated_at; filing doesn't", async () => {
    await updateDocument(as("me"), body({ folderId: null }, "PATCH"), "mine");
    expect(row("SELECT folder_id, updated_at FROM documents WHERE id = 'mine'")).toEqual({ folder_id: null, updated_at: 30 });
    await updateDocument(as("me"), body({ title: "   " }, "PATCH"), "mine");
    const after = row("SELECT title, updated_at FROM documents WHERE id = 'mine'");
    expect(after?.title).toBe("Untitled");
    expect(after?.updated_at).toBeGreaterThan(30);
  });

  it("soft-deletes and restores, owner only", async () => {
    expect(await statusOf(deleteDocument(as("me"), "shared"))).toBe(404);
    await deleteDocument(as("me"), "mine");
    expect(await statusOf(getDocumentRoute(as("me"), "mine"))).toBe(404);
    expect(await statusOf(restoreDocument(as("other"), "mine"))).toBe(404);
    await restoreDocument(as("me"), "mine");
    expect(await read(getDocumentRoute(as("me"), "mine"))).toMatchObject({ _id: "mine" });
  });
});

describe("application", () => {
  beforeEach(() => {
    insertDoc("essay", "me");
    insertDoc("other-doc", "me");
    share("essay", "ed@example.test", "ed", true);
  });

  const upload = (userId: string, documentId: string, type = "image/png"): Promise<Response> =>
    uploadApplicationImage(
      as(userId),
      new Request("https://api.test/x", { method: "PUT", headers: { "Content-Type": type }, body: new Uint8Array([1, 2, 3]) }),
      documentId,
    );

  it("stores the prompt with an uploaded screenshot, and serves the image back", async () => {
    const { imageKey } = await read<{ imageKey: string }>(upload("ed", "essay"));
    await setApplication(as("ed"), body({ prompt: " Why us? ", wordLimit: 650, imageKey }, "PUT"), "essay");
    expect(await read(getApplication(as("me"), "essay"))).toEqual({
      prompt: "Why us?",
      wordLimit: 650,
      imageUrl: "/documents/essay/application/image",
    });
    const image = await getApplicationImage(as("me"), "essay");
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("refuses non-images, strangers, and a key uploaded to another document", async () => {
    expect(await statusOf(upload("me", "essay", "text/plain"))).toBe(400);
    expect(await statusOf(upload("stranger", "essay"))).toBe(404);
    const { imageKey } = await read<{ imageKey: string }>(upload("me", "other-doc"));
    expect(await statusOf(setApplication(as("me"), body({ prompt: "x", wordLimit: null, imageKey }, "PUT"), "essay"))).toBe(400);
  });

  it("needs text or a screenshot, and a whole-number word limit", async () => {
    expect(await statusOf(setApplication(as("me"), body({ prompt: "  ", wordLimit: null }, "PUT"), "essay"))).toBe(400);
    expect(await statusOf(setApplication(as("me"), body({ prompt: "x", wordLimit: 1.5 }, "PUT"), "essay"))).toBe(400);
  });

  it("replacing or clearing the screenshot deletes the old file", async () => {
    const first = (await read<{ imageKey: string }>(upload("me", "essay"))).imageKey;
    await setApplication(as("me"), body({ prompt: "p", wordLimit: null, imageKey: first }, "PUT"), "essay");
    const second = (await read<{ imageKey: string }>(upload("me", "essay"))).imageKey;
    await setApplication(as("me"), body({ prompt: "p", wordLimit: null, imageKey: second }, "PUT"), "essay");
    expect(objects.has(first)).toBe(false);

    // Leaving imageKey out keeps the screenshot.
    await setApplication(as("me"), body({ prompt: "p2", wordLimit: null }, "PUT"), "essay");
    expect(row("SELECT application_image_key FROM documents WHERE id = 'essay'")).toEqual({ application_image_key: second });

    await clearApplication(as("me"), "essay");
    expect(objects.has(second)).toBe(false);
    expect(await read(getApplication(as("me"), "essay"))).toBeNull();
  });
});

describe("pictures in the text", () => {
  beforeEach(() => {
    insertDoc("essay", "me");
    insertDoc("other", "me");
    share("essay", "ed@example.test", "ed", true);
  });

  const upload = (userId: string, documentId: string, type = "image/png", size = 3): Promise<Response> =>
    uploadImage(
      as(userId),
      new Request("https://api.test/x", { method: "PUT", headers: { "Content-Type": type }, body: new Uint8Array(size) }),
      documentId,
    );

  it("serves an uploaded picture to everyone on the document and nobody else", async () => {
    const { url } = await read<{ url: string }>(upload("ed", "essay"));
    const imageId = /^\/documents\/essay\/images\/([\w-]+)$/.exec(url)![1];
    const image = await getImage(as("me"), "essay", imageId);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect((await image.arrayBuffer()).byteLength).toBe(3);
    expect(await statusOf(getImage(as("stranger"), "essay", imageId))).toBe(404);
    // Not through another document either.
    expect(await statusOf(getImage(as("me"), "other", imageId))).toBe(404);
  });

  it("refuses strangers, other kinds of file, empty files and oversized ones", async () => {
    expect(await statusOf(upload("stranger", "essay"))).toBe(404);
    expect(await statusOf(upload("me", "essay", "image/svg+xml"))).toBe(400);
    expect(await statusOf(upload("me", "essay", "image/png", 0))).toBe(400);
    expect(await statusOf(upload("me", "essay", "image/png", MAX_IMAGE_BYTES + 1))).toBe(400);
    expect(objects.size).toBe(0);
  });
});

describe("sharing", () => {
  beforeEach(() => {
    insertDoc("d", "me");
    raw.prepare("INSERT INTO users (user_id, email, display_name) VALUES ('ed', 'ed@example.test', 'Ed')").run();
  });

  it("invites an existing user straight in, remembers them, and doesn't duplicate", async () => {
    await inviteToDocument(as("me"), body({ email: " ED@example.test " }), "d");
    await inviteToDocument(as("me"), body({ email: "ed@example.test" }), "d");
    expect(await read(listCollaborators(as("ed"), "d"))).toEqual([
      { _id: expect.any(String), invitedEmail: "ed@example.test", displayName: "Ed", accepted: true },
    ]);
    expect(await read(listFriends(as("me")))).toEqual([{ _id: expect.any(String), email: "ed@example.test", displayName: "Ed" }]);
  });

  it("leaves an invite for someone without an account pending", async () => {
    await inviteToDocument(as("me"), body({ email: "new@example.test" }), "d");
    expect(await read(listCollaborators(as("me"), "d"))).toEqual([
      { _id: expect.any(String), invitedEmail: "new@example.test", accepted: false },
    ]);
  });

  it("only the owner invites or revokes; strangers see no collaborators", async () => {
    share("d", "ed@example.test", "ed", true);
    expect(await statusOf(inviteToDocument(as("ed"), body({ email: "x@example.test" }), "d"))).toBe(404);
    expect(await read(listCollaborators(as("stranger"), "d"))).toEqual([]);
    expect(await statusOf(revokeShare(as("ed"), "d", "d:ed@example.test"))).toBe(404);
    await revokeShare(as("me"), "d", "d:ed@example.test");
    expect(await statusOf(getDocumentRoute(as("ed"), "d"))).toBe(404);
  });
});

describe("api keys", () => {
  it("mints a key shown once, lists it without the hash, and resolves it", async () => {
    const { key, keyId } = await read<{ key: string; keyId: string }>(createApiKey(as("me"), body({ label: " Coru " })));
    expect(key).toMatch(/^fo_[0-9a-f]{64}$/);
    expect(await read(listApiKeys(as("me")))).toEqual([
      { _id: keyId, label: "Coru", last4: key.slice(-4), createdAt: expect.any(Number) },
    ]);
    expect(JSON.stringify(row("SELECT * FROM api_keys"))).not.toContain(key);
    expect(await resolveApiKey(db, key)).toEqual({ keyId, userId: "me", label: "Coru" });
    expect(row("SELECT last_used_at FROM api_keys")?.last_used_at).toEqual(expect.any(Number));
    expect(await resolveApiKey(db, "fo_wrong")).toBeNull();
  });

  it("revokes only your own keys", async () => {
    const { key, keyId } = await read<{ key: string; keyId: string }>(createApiKey(as("me"), body({ label: "x" })));
    expect(await statusOf(revokeApiKey(as("other"), keyId))).toBe(404);
    await revokeApiKey(as("me"), keyId);
    expect(await resolveApiKey(db, key)).toBeNull();
  });

  it("needs a label and caps each person at 20 keys", async () => {
    expect(await statusOf(createApiKey(as("me"), body({ label: "  " })))).toBe(400);
    for (let i = 0; i < 20; i++) await createApiKey(as("me"), body({ label: `k${i}` }));
    expect(await statusOf(createApiKey(as("me"), body({ label: "one too many" })))).toBe(400);
  });
});

describe("settings", () => {
  it("starts empty, then saves, replaces and clears each person's own text", async () => {
    expect(await read(getSettings(as("me")))).toEqual({ cleoAbout: "" });
    await saveSettings(as("me"), body({ cleoAbout: "  Be blunt.  " }, "PUT"));
    expect(await read(getSettings(as("me")))).toEqual({ cleoAbout: "Be blunt." });
    expect(await read(getSettings(as("other")))).toEqual({ cleoAbout: "" });
    await saveSettings(as("me"), body({ cleoAbout: "" }, "PUT"));
    expect(await read(getSettings(as("me")))).toEqual({ cleoAbout: "" });
  });

  it("refuses text that's too long or missing", async () => {
    expect(await statusOf(saveSettings(as("me"), body({ cleoAbout: "x".repeat(4001) }, "PUT")))).toBe(400);
    expect(await statusOf(saveSettings(as("me"), body({}, "PUT")))).toBe(400);
  });
});

describe("routing", () => {
  it("matches paths with params and tells a wrong method from a missing path", () => {
    const shareRoute = matchRoute("DELETE", "/documents/d%201/shares/s1");
    expect(shareRoute).not.toBeNull();
    expect(shareRoute !== null && shareRoute !== "wrong-method" && shareRoute.params).toEqual(["d 1", "s1"]);
    expect(matchRoute("PUT", "/folders")).toBe("wrong-method");
    expect(matchRoute("GET", "/nope")).toBeNull();
  });

  it("rejects a non-JSON body with a 400", async () => {
    const bad = new Request("https://api.test/x", { method: "POST", body: "not json" });
    expect(await statusOf(createFolder(as("me"), bad))).toBe(400);
  });
});
