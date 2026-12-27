"use client";

import { useCallback } from "react";
import useSWR, { mutate as revalidate } from "swr";
import type { Diff } from "../../workers/folio-api/src/blocks/diff";
import {
  SCHEMA_VERSION,
  type Attribution,
  type Message,
  type Person,
} from "../../workers/folio-api/src/room/protocol";
import type { Folder } from "./folders";
import type { Id } from "./ids";
import type { RoomSocket } from "./roomSync";

/**
 * The browser's side of folio-api (workers/folio-api). Components call
 * useFolioQuery / useFolioMutation with a name from the two tables below,
 * which hold each one's route, arguments and answer. Requests go through the
 * same-origin /api/folio proxy and are cached with SWR: refetched on focus and
 * after any of your own changes, never polled.
 *
 * A document's live half (text, presence) comes over its DocRoom's socket
 * (roomSync.ts, opened by BlockNoteEditor). The room also says when block rows
 * or messages changed, and whatever shows them refetches (refetchLive).
 */
const BASE = "/api/folio";

/** folio-api itself, for what doesn't go through the proxy (document sockets,
 *  the MCP address). Worker routes put it on this hostname; in `pnpm dev` it's
 *  the local one that `pnpm api:dev` runs. */
export const folioApiOrigin = (): string =>
  process.env.NODE_ENV === "development" ? "http://localhost:8787" : window.location.origin;

class FolioApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type ClerkGlobal = { session?: { getToken: () => Promise<string | null> } | null };

const freshToken = async (): Promise<string | null> =>
  (await (window as { Clerk?: ClerkGlobal }).Clerk?.session?.getToken()) ?? null;

/** fetch from folio-api. The session cookie lasts about a minute and can be
 *  stale when a sleeping laptop wakes, so a 401 is tried again with a new token. */
const send = async (path: string, init: RequestInit): Promise<Response> => {
  const res = await fetch(BASE + path, init);
  if (res.status !== 401) return res;
  const token = await freshToken();
  if (!token) return res;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(BASE + path, { ...init, headers });
};

const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
  const res = await send(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new FolioApiError(res.status, data?.error ?? `Folio couldn't do that (${res.status})`);
  return data;
};

type DocId = Id<"documents">;
type FolderId = Id<"folders">;
type Role = "owner" | "editor";
type NoArgs = Record<string, never>;
type OnDocument = { documentId: DocId };

type DocumentSummary = {
  _id: DocId;
  title: string;
  createdAt: number;
  updatedAt: number;
  role: Role;
  folderId?: FolderId;
};
type FullDocument = DocumentSummary & {
  fontFamily?: string;
  wordGoal?: number;
  editor?: string;
  kind?: string;
};
type Application = { prompt: string; wordLimit: number | null; imageUrl: string | null };
type Collaborator = { _id: Id<"shares">; invitedEmail: string; displayName?: string; accepted: boolean };
type Friend = { _id: Id<"friends">; email: string; displayName?: string };
type ApiKey = { _id: Id<"apiKeys">; label: string; last4: string; createdAt: number; lastUsedAt?: number };
type Settings = { cleoAbout: string };
type RecapDocument = {
  id: DocId;
  title: string;
  created: boolean;
  updatedAt: number;
  wordsAdded: number;
  folderId?: FolderId;
};

const doc = (a: OnDocument): string => `/documents/${encodeURIComponent(a.documentId)}`;
const folder = (a: { folderId: FolderId }): string => `/folders/${encodeURIComponent(a.folderId)}`;

/** A query: its route, and what a 404 reads as. */
type Query<A, R> = { path: (args: A) => string; empty: R; map?: (data: R) => R };
const query = <A, R>(path: (args: A) => string, empty: R, map?: (data: R) => R): Query<A, R> => ({ path, empty, map });

const QUERIES = {
  "documents:list": query<NoArgs, DocumentSummary[]>(() => "/documents", []),
  "documents:get": query<OnDocument, FullDocument | null>(doc, null),
  "documents:listCollaborators": query<OnDocument, Collaborator[]>((a) => `${doc(a)}/shares`, []),
  "documents:application": query<OnDocument, Application | null>(
    (a) => `${doc(a)}/application`,
    null,
    // folio-api answers with its own path; the browser reaches it via the proxy.
    (app) => app && { ...app, imageUrl: app.imageUrl ? BASE + app.imageUrl : null },
  ),
  "documents:weekRecap": query<{ since: number }, RecapDocument[]>((a) => `/recap?since=${a.since}`, []),
  "folders:list": query<NoArgs, Folder[]>(() => "/folders", []),
  "friends:list": query<NoArgs, Friend[]>(() => "/friends", []),
  "apiKeys:list": query<NoArgs, ApiKey[]>(() => "/api-keys", []),
  "settings:get": query<NoArgs, Settings>(() => "/settings", { cleoAbout: "" }),
  "diff:diffSince": query<OnDocument, Diff>((a) => `${doc(a)}/diff`, {
    added: [],
    edited: [],
    deleted: [],
    hasWatermark: false,
  }),
  // Only who wrote each block and when: all the editor reads from the rows.
  "blocks:list": query<OnDocument, Attribution[]>((a) => `${doc(a)}/attribution`, []),
  "messages:history": query<OnDocument, Message[]>((a) => `${doc(a)}/messages`, []),
};
type Queries = typeof QUERIES;
type QueryName = keyof Queries;
type QueryArgs<N extends QueryName> = Parameters<Queries[N]["path"]>[0];
type QueryResult<N extends QueryName> = Queries[N]["empty"];

/** Each mutation, as the request it becomes. */
const MUTATIONS = {
  "users:upsertUser": (a: { email: string; displayName: string }) => request("POST", "/users/me", a),

  "settings:save": (a: Settings) => request("PUT", "/settings", a),

  "documents:create": async (a: { folderId?: FolderId }) =>
    ((await request("POST", "/documents", a)) as { id: DocId }).id,
  "documents:rename": (a: OnDocument & { title: string }) => request("PATCH", doc(a), { title: a.title }),
  "documents:moveToFolder": (a: OnDocument & { folderId: FolderId | null }) =>
    request("PATCH", doc(a), { folderId: a.folderId }),
  "documents:setWordGoal": (a: OnDocument & { wordGoal: number | null }) =>
    request("PATCH", doc(a), { wordGoal: a.wordGoal }),
  "documents:setFontFamily": (a: OnDocument & { fontFamily: string }) =>
    request("PATCH", doc(a), { fontFamily: a.fontFamily }),
  "documents:remove": (a: OnDocument) => request("DELETE", doc(a)),
  "documents:restore": (a: OnDocument) => request("POST", `${doc(a)}/restore`),
  "documents:invite": (a: OnDocument & { email: string }) => request("POST", `${doc(a)}/shares`, { email: a.email }),
  "documents:revokeShare": (a: OnDocument & { shareId: Id<"shares"> }) =>
    request("DELETE", `${doc(a)}/shares/${encodeURIComponent(a.shareId)}`),
  // imageKey comes from uploadApplicationImage; left out it keeps the
  // screenshot, null removes it.
  "documents:setApplication": (
    a: OnDocument & { prompt: string; wordLimit: number | null; imageKey?: string | null },
  ) => request("PUT", `${doc(a)}/application`, { prompt: a.prompt, wordLimit: a.wordLimit, imageKey: a.imageKey }),
  "documents:clearApplication": (a: OnDocument) => request("DELETE", `${doc(a)}/application`),
  // `update` is the same content as a Yjs update, which a room stores as is.
  "documents:createReviewSheet": async (a: {
    folderId?: FolderId;
    title: string;
    blocks: { blockId: string; type: string; content: string }[];
    update: string;
  }) => ((await request("POST", "/review-sheets", a)) as { id: DocId }).id,

  "folders:create": async (a: { name: string; parentId?: FolderId; color?: string }) =>
    ((await request("POST", "/folders", a)) as { id: FolderId }).id,
  "folders:rename": (a: { folderId: FolderId; name: string }) => request("PATCH", folder(a), { name: a.name }),
  "folders:setColor": (a: { folderId: FolderId; color: string | null }) =>
    request("PATCH", folder(a), { color: a.color }),
  "folders:move": (a: { folderId: FolderId; parentId: FolderId | null }) =>
    request("PATCH", folder(a), { parentId: a.parentId }),
  "folders:remove": (a: { folderId: FolderId }) => request("DELETE", folder(a)),

  "diff:markVisited": (a: OnDocument) => request("POST", `${doc(a)}/visits`),
  "diff:ensureVisited": (a: OnDocument) => request("POST", `${doc(a)}/visits/first`),
  "messages:send": (a: OnDocument & { content: string }) =>
    request("POST", `${doc(a)}/messages`, { content: a.content }),

  "apiKeys:create": (a: { label: string }) =>
    request("POST", "/api-keys", a) as Promise<{ key: string; keyId: Id<"apiKeys"> }>,
  "apiKeys:revoke": (a: { keyId: Id<"apiKeys"> }) => request("DELETE", `/api-keys/${encodeURIComponent(a.keyId)}`),
};
type Mutations = typeof MUTATIONS;
type MutationName = keyof Mutations;

/** SWR's key for a query: its name and its arguments as JSON. */
type QueryKey = [QueryName, string];

const runQuery = async ([name, json]: QueryKey): Promise<unknown> => {
  const spec = QUERIES[name] as Query<unknown, unknown>;
  try {
    const data = await request("GET", spec.path(JSON.parse(json)));
    return spec.map ? spec.map(data) : data;
  } catch (e) {
    if (e instanceof FolioApiError && e.status === 404) return spec.empty;
    throw e;
  }
};

/** The queries that show each thing a document's room can say has changed. */
const LIVE_QUERIES = {
  blocks: ["blocks:list", "diff:diffSince"],
  messages: ["messages:history"],
} as const;

/** Refetch what's on screen for a document after its room reports a change. */
export const refetchLive = (documentId: string, what: keyof typeof LIVE_QUERIES): void => {
  const names: readonly string[] = LIVE_QUERIES[what];
  revalidate(
    (key) =>
      Array.isArray(key) && names.includes(key[0]) && (JSON.parse(key[1]) as OnDocument).documentId === documentId,
  ).catch((e: unknown) => console.error(`Folio: refreshing ${what} failed`, e));
};

const presenceKey = (documentId: string): string => `presence:${documentId}`;

/** Who has a document open, as its room last said. Set by the editor, which
 *  holds the socket; read by usePresence. */
export const setPresence = (documentId: string, people: Person[]): void => {
  void revalidate(presenceKey(documentId), people, { revalidate: false });
};
export const usePresence = (documentId: string): Person[] =>
  useSWR<Person[]>(presenceKey(documentId), null).data ?? [];

/** Opens a document's WebSocket, straight to folio-api. The token rides in the
 *  subprotocol because a browser can't set headers on a socket and URLs end up
 *  in logs. */
export const openRoomSocket = (documentId: string, token: string): RoomSocket =>
  new WebSocket(`${folioApiOrigin().replace(/^http/, "ws")}/rooms/${encodeURIComponent(documentId)}?schema=${SCHEMA_VERSION}`, [
    "folio",
    token,
  ]) as unknown as RoomSocket;

/** What a query answers: undefined while it loads, or when skipped. */
export function useFolioQuery<N extends QueryName>(
  name: N,
  args: QueryArgs<N> | "skip" = {} as QueryArgs<N>,
): QueryResult<N> | undefined {
  const key: QueryKey | null = args === "skip" ? null : [name, JSON.stringify(args)];
  const { data } = useSWR(key, runQuery, {
    onError: (e: unknown) => console.error(`Folio: loading ${name} failed`, e),
  });
  return data as QueryResult<N> | undefined;
}

export function useFolioMutation<N extends MutationName>(name: N): Mutations[N] {
  return useCallback(
    async (args: never) => {
      const result = await (MUTATIONS[name] as (args: never) => Promise<unknown>)(args);
      // Refetch everything on screen: these lists are small and this is the only
      // time they change underneath you (apart from focus, which SWR handles).
      await revalidate(() => true);
      return result;
    },
    [name],
  ) as Mutations[N];
}

/** Send an image into a document's text; `onProgress` gets 0 to 1. Returns the
 *  address the text keeps. XMLHttpRequest, because fetch can't report progress. */
export const uploadImage = async (
  documentId: DocId,
  image: File,
  onProgress: (sent: number) => void,
  signal: AbortSignal,
): Promise<string> => {
  const put = (token?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", `${BASE}${doc({ documentId })}/images`);
      xhr.setRequestHeader("Content-Type", image.type);
      if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
      xhr.onerror = () => reject(new Error("Couldn't upload. Check your connection"));
      xhr.onabort = () => reject(new DOMException("Upload stopped", "AbortError"));
      signal.addEventListener("abort", () => xhr.abort(), { once: true });
      xhr.send(image);
    });
  let res = await put();
  if (res.status === 401) {
    const token = await freshToken();
    if (token) res = await put(token);
  }
  let data: { url?: string; error?: string } = {};
  try {
    data = JSON.parse(res.body) as typeof data;
  } catch {
    // An error page rather than an answer; the status says enough.
  }
  if (!data.url) throw new Error(data.error ?? `Upload failed (${res.status})`);
  return BASE + data.url;
};

/** Whether an image in the text is one of Folio's own, not embedded by address. */
export const isUploadedImage = (url: string): boolean => /^\/api\/folio\/documents\/[^/]+\/images\/[\w-]+$/.test(url);

/** An uploaded image's bytes. */
export const fetchImage = async (url: string): Promise<Blob> => {
  const res = await send(url.slice(BASE.length), {});
  if (!res.ok) throw new Error(`Image not available (${res.status})`);
  return res.blob();
};

/** Uploads an application screenshot and returns the key setApplication takes. */
export const uploadApplicationImage = async (documentId: DocId, image: File): Promise<string> => {
  const res = await send(`${doc({ documentId })}/application/image`, {
    method: "PUT",
    headers: { "Content-Type": image.type },
    body: image,
  });
  const data = (await res.json().catch(() => null)) as { imageKey?: string; error?: string } | null;
  if (!res.ok || !data?.imageKey) throw new Error(data?.error ?? `Upload failed (${res.status})`);
  return data.imageKey;
};
