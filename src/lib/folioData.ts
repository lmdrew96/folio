"use client";

import { useCallback } from "react";
import useSWR, { mutate as revalidate } from "swr";
import { useAction, useMutation, useQuery } from "convex/react";
import {
  getFunctionName,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
} from "convex/server";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import type { Person } from "../../workers/folio-api/src/room/protocol";
import { ON_CLOUDFLARE } from "./backend";
import type { RoomSocket } from "./roomSync";

/**
 * The switch between Folio's two backends during the Cloudflare migration
 * (docs/folio-convex-to-cloudflare-spec.md, CF 2b).
 *
 * Components call useFolioQuery / useFolioMutation / useFolioAction with the
 * same `api.*` references and arguments they gave Convex, and get the same
 * result types back. With NEXT_PUBLIC_FOLIO_BACKEND unset (production until
 * cutover) these are exactly Convex's hooks. With it set to "cloudflare" (the
 * preview deploy), the cross-document data comes from folio-api instead,
 * through the same-origin /api/folio proxy, cached with SWR: refetched on
 * focus and after any of your own changes, never polled.
 *
 * A document's live half (text, presence) comes over its DocRoom's socket
 * (roomSync.ts, opened by BlockNoteEditor). The room also says when block rows
 * or messages changed, and whatever shows them refetches (refetchLive).
 */
export { ON_CLOUDFLARE };

const BASE = "/api/folio";

class FolioApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
  const res = await fetch(BASE + path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new FolioApiError(res.status, data?.error ?? `Folio couldn't do that (${res.status})`);
  return data;
};

type Args = Record<string, unknown>;
const seg = (args: Args, key: string): string => encodeURIComponent(String(args[key]));

/**
 * Each ported query: its route, and what Convex returned when nobody was
 * signed in (or, for get, when the document wasn't there), so a 401 or 404
 * reads the same as it did.
 */
const QUERIES: Record<string, { path: (a: Args) => string; empty: unknown; map?: (data: unknown, a: Args) => unknown }> = {
  "documents:list": { path: () => "/documents", empty: [] },
  "documents:get": { path: (a) => `/documents/${seg(a, "documentId")}`, empty: null },
  "documents:listCollaborators": { path: (a) => `/documents/${seg(a, "documentId")}/shares`, empty: [] },
  "documents:application": {
    path: (a) => `/documents/${seg(a, "documentId")}/application`,
    empty: null,
    // folio-api answers with its own path; the browser reaches it via the proxy.
    map: (data) => {
      const app = data as { imageUrl: string | null } | null;
      return app && { ...app, imageUrl: app.imageUrl ? BASE + app.imageUrl : null };
    },
  },
  "folders:list": { path: () => "/folders", empty: [] },
  "friends:list": { path: () => "/friends", empty: [] },
  "apiKeys:list": { path: () => "/api-keys", empty: [] },
  "documents:weekRecap": { path: (a) => `/recap?since=${seg(a, "since")}`, empty: [] },
  // Both answer for whoever is signed in, so userId isn't sent.
  "diff:diffSince": {
    path: (a) => `/documents/${seg(a, "documentId")}/diff`,
    empty: { added: [], edited: [], deleted: [], hasWatermark: false },
  },
  // Only who wrote each block and when: all the editor reads from the rows.
  "blocks:list": { path: (a) => `/documents/${seg(a, "documentId")}/attribution`, empty: [] },
  "messages:history": { path: (a) => `/documents/${seg(a, "documentId")}/messages`, empty: [] },
};

/** Each ported mutation or action, as the request it becomes. */
const MUTATIONS: Record<string, (a: Args) => Promise<unknown>> = {
  "users:upsertUser": (a) => request("POST", "/users/me", { email: a.email, displayName: a.displayName }),

  "documents:create": async (a) =>
    ((await request("POST", "/documents", { folderId: a.folderId })) as { id: string }).id,
  "documents:rename": (a) => request("PATCH", `/documents/${seg(a, "documentId")}`, { title: a.title }),
  "documents:moveToFolder": (a) => request("PATCH", `/documents/${seg(a, "documentId")}`, { folderId: a.folderId }),
  "documents:setWordGoal": (a) => request("PATCH", `/documents/${seg(a, "documentId")}`, { wordGoal: a.wordGoal }),
  "documents:setFontFamily": (a) =>
    request("PATCH", `/documents/${seg(a, "documentId")}`, { fontFamily: a.fontFamily }),
  "documents:remove": (a) => request("DELETE", `/documents/${seg(a, "documentId")}`),
  "documents:restore": (a) => request("POST", `/documents/${seg(a, "documentId")}/restore`),
  "documents:invite": (a) => request("POST", `/documents/${seg(a, "documentId")}/shares`, { email: a.email }),
  "documents:revokeShare": (a) =>
    request("DELETE", `/documents/${seg(a, "documentId")}/shares/${seg(a, "shareId")}`),
  // imageId carries folio-api's image key here (see useUploadApplicationImage);
  // left out it keeps the screenshot, null removes it, as with Convex.
  "documents:setApplication": (a) =>
    request("PUT", `/documents/${seg(a, "documentId")}/application`, {
      prompt: a.prompt,
      wordLimit: a.wordLimit,
      imageKey: a.imageId,
    }),
  "documents:clearApplication": (a) => request("DELETE", `/documents/${seg(a, "documentId")}/application`),

  "folders:create": async (a) =>
    ((await request("POST", "/folders", { name: a.name, parentId: a.parentId, color: a.color })) as { id: string }).id,
  "folders:rename": (a) => request("PATCH", `/folders/${seg(a, "folderId")}`, { name: a.name }),
  "folders:setColor": (a) => request("PATCH", `/folders/${seg(a, "folderId")}`, { color: a.color }),
  "folders:move": (a) => request("PATCH", `/folders/${seg(a, "folderId")}`, { parentId: a.parentId }),
  "folders:remove": (a) => request("DELETE", `/folders/${seg(a, "folderId")}`),

  "diff:markVisited": (a) => request("POST", `/documents/${seg(a, "documentId")}/visits`),
  "diff:ensureVisited": (a) => request("POST", `/documents/${seg(a, "documentId")}/visits/first`),
  "messages:send": (a) => request("POST", `/documents/${seg(a, "documentId")}/messages`, { content: a.content }),

  // `update` is the same content as a Yjs update, which a room stores as is.
  "documents:createReviewSheet": async (a) =>
    ((await request("POST", "/review-sheets", {
      folderId: a.folderId,
      title: a.title,
      blocks: a.blocks,
      update: a.update,
    })) as { id: string }).id,

  "apiKeys:create": (a) => request("POST", "/api-keys", { label: a.label }),
  "apiKeys:revoke": (a) => request("DELETE", `/api-keys/${seg(a, "keyId")}`),
};

const runQuery = async ([name, json]: [string, string]): Promise<unknown> => {
  const spec = QUERIES[name];
  const args = JSON.parse(json) as Args;
  try {
    const data = await request("GET", spec.path(args));
    return spec.map ? spec.map(data, args) : data;
  } catch (e) {
    if (e instanceof FolioApiError && (e.status === 401 || e.status === 404)) return spec.empty;
    throw e;
  }
};

const runMutation = async (name: string, args: Args): Promise<unknown> => {
  const run = MUTATIONS[name];
  if (!run) throw new Error(`folio-api has no route for ${name} yet`);
  const result = await run(args);
  // Refetch everything on screen: these lists are small and this is the only
  // time they change underneath you (apart from focus, which SWR handles).
  await revalidate(() => true);
  return result;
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
      Array.isArray(key) && names.includes(key[0]) && (JSON.parse(key[1]) as Args).documentId === documentId,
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

/** Opens a document's WebSocket: straight to folio-api, which a Worker route
 *  puts on this same hostname. The token rides in the subprotocol because a
 *  browser can't set headers on a socket and URLs end up in logs. */
export const openRoomSocket = (documentId: string, token: string): RoomSocket => {
  const origin = process.env.NEXT_PUBLIC_FOLIO_SOCKET_ORIGIN ?? window.location.origin.replace(/^http/, "ws");
  return new WebSocket(`${origin}/rooms/${encodeURIComponent(documentId)}`, ["folio", token]) as unknown as RoomSocket;
};

/** Convex's useQuery, or the folio-api route for the same function. */
export function useFolioQuery<F extends FunctionReference<"query">>(
  fn: F,
  args: FunctionArgs<F> | "skip" = {} as FunctionArgs<F>,
): FunctionReturnType<F> | undefined {
  const name = getFunctionName(fn);
  if (ON_CLOUDFLARE && !QUERIES[name]) throw new Error(`folio-api has no route for ${name} yet`);
  // Both hooks run on every render (the rules of hooks); the flag is fixed at
  // build time, so one of them is always skipped.
  const fromConvex = useQuery(fn, (ON_CLOUDFLARE ? "skip" : args) as never);
  const key = ON_CLOUDFLARE && args !== "skip" ? ([name, JSON.stringify(args)] as [string, string]) : null;
  const { data } = useSWR(key, runQuery, {
    onError: (e: unknown) => console.error(`Folio: loading ${name} failed`, e),
  });
  return (ON_CLOUDFLARE ? data : fromConvex) as FunctionReturnType<F> | undefined;
}

/** Convex's useMutation, or the folio-api route for the same function. */
export function useFolioMutation<F extends FunctionReference<"mutation">>(
  fn: F,
): (args: FunctionArgs<F>) => Promise<FunctionReturnType<F>> {
  const convexMutation = useMutation(fn);
  const name = getFunctionName(fn);
  return useCallback(
    async (args: FunctionArgs<F>) =>
      (ON_CLOUDFLARE ? runMutation(name, args) : convexMutation(args)) as Promise<FunctionReturnType<F>>,
    [convexMutation, name],
  );
}

/** Convex's useAction, or the folio-api route for the same function. */
export function useFolioAction<F extends FunctionReference<"action">>(
  fn: F,
): (args: FunctionArgs<F>) => Promise<FunctionReturnType<F>> {
  const convexAction = useAction(fn);
  const name = getFunctionName(fn);
  return useCallback(
    async (args: FunctionArgs<F>) =>
      (ON_CLOUDFLARE ? runMutation(name, args) : convexAction(args)) as Promise<FunctionReturnType<F>>,
    [convexAction, name],
  );
}

/**
 * Uploads an application screenshot and returns the id setApplication takes:
 * a Convex storage id, or on Cloudflare folio-api's R2 key for this document.
 */
export function useUploadApplicationImage(
  documentId: Id<"documents">,
): (image: File) => Promise<Id<"_storage">> {
  const uploadUrl = useMutation(api.documents.applicationUploadUrl);
  return useCallback(
    async (image: File) => {
      if (ON_CLOUDFLARE) {
        const res = await fetch(`${BASE}/documents/${encodeURIComponent(documentId)}/application/image`, {
          method: "PUT",
          headers: { "Content-Type": image.type },
          body: image,
        });
        const data = (await res.json().catch(() => null)) as { imageKey?: string; error?: string } | null;
        if (!res.ok || !data?.imageKey) throw new Error(data?.error ?? `Upload failed (${res.status})`);
        return data.imageKey as Id<"_storage">;
      }
      const res = await fetch(await uploadUrl(), {
        method: "POST",
        headers: { "Content-Type": image.type },
        body: image,
      });
      if (!res.ok) throw new Error(`Upload failed (${res.status})`);
      return ((await res.json()) as { storageId: Id<"_storage"> }).storageId;
    },
    [documentId, uploadUrl],
  );
}
