import { auth } from "@clerk/nextjs/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type Anthropic from "@anthropic-ai/sdk";
import { ConvexHttpClient } from "convex/browser";
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import type { ReactionPayload } from "../../workers/folio-api/src/blocks/cleo";
import { ON_CLOUDFLARE } from "./backend";

/**
 * What Cleo's routes read and write, server-side, from whichever backend this
 * build uses (src/lib/backend.ts). Everything runs as the signed-in person, so
 * Cleo can only see what they can open.
 */
export type { ReactionPayload };
export type MessageRow = { author: string; authorName?: string; content: string };
export type ApplicationCheck = {
  title: string;
  prompt: string;
  wordLimit: number | null;
  image: Anthropic.ImageBlockParam["source"] | null;
  draft: string;
  wordCount: number;
};
export type ReviewSource = { id: string; title: string; createdAt: number; markdown: string };
export type Reply = {
  content: string;
  kind: "chat" | "reaction" | "check";
  summary?: string;
  /** Set for a reaction: moves Cleo's "last looked" mark to this time. */
  seenAt?: number;
};

export type CleoData = {
  /** What changed since Cleo last looked (as of `asOf`) and the recent chat. */
  context(documentId: string): Promise<{ asOf: number; payload: ReactionPayload; history: MessageRow[] }>;
  application(documentId: string): Promise<ApplicationCheck | null>;
  reviewSources(documentIds: string[]): Promise<ReviewSource[]>;
  saveReply(documentId: string, reply: Reply): Promise<void>;
};

/** Longest a reply can take to write and still be saved at the end. */
const TOKEN_SECONDS = 600;

/** The backend as the signed-in person, or null when there's no session. */
export const cleoData = async (): Promise<CleoData | null> => {
  const { getToken } = await auth();
  if (ON_CLOUDFLARE) {
    // Asked for with its own expiry: the plain session token lasts a minute,
    // and a reply is saved after it has finished streaming.
    const token = await getToken({ expiresInSeconds: TOKEN_SECONDS });
    return token ? onCloudflare(token) : null;
  }
  const token = await getToken({ template: "convex" });
  return token ? onConvex(token) : null;
};

const NOTHING: ReactionPayload = { hasChanges: false, firstLook: false, added: [], edited: [], deleted: [] };

const onCloudflare = async (token: string): Promise<CleoData> => {
  const { env } = await getCloudflareContext({ async: true });
  const folioApi = env.FOLIO_API;
  if (!folioApi) throw new Error("The FOLIO_API service binding is missing on this deploy");

  const call = (path: string, body?: unknown): Promise<Response> =>
    folioApi.fetch(new URL(path, "https://folio-api.internal"), {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  /** The JSON answer, or null for a document they can't open. */
  const read = async <T>(path: string, body?: unknown): Promise<T | null> => {
    const res = await call(path, body);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`folio-api answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  const doc = (id: string): string => `/documents/${encodeURIComponent(id)}`;

  return {
    context: async (id) =>
      (await read<Awaited<ReturnType<CleoData["context"]>>>(`${doc(id)}/cleo`)) ?? {
        asOf: Date.now(),
        payload: NOTHING,
        history: [],
      },
    application: async (id) => {
      const check = await read<Omit<ApplicationCheck, "image"> & { hasImage: boolean }>(`${doc(id)}/application/check`);
      if (!check) return null;
      const { hasImage, ...rest } = check;
      if (!hasImage) return { ...rest, image: null };
      // The screenshot is private to the document, so it's sent as bytes.
      const res = await call(`${doc(id)}/application/image`);
      if (!res.ok) throw new Error(`The application screenshot couldn't be read (${res.status})`);
      return {
        ...rest,
        image: {
          type: "base64",
          media_type: res.headers.get("Content-Type") as Anthropic.Base64ImageSource["media_type"],
          data: Buffer.from(await res.arrayBuffer()).toString("base64"),
        },
      };
    },
    reviewSources: async (documentIds) => (await read<ReviewSource[]>("/review-sources", { documentIds })) ?? [],
    saveReply: async (id, reply) => {
      const res = await call(`${doc(id)}/cleo/replies`, reply);
      if (!res.ok) throw new Error(`Saving Cleo's reply failed (${res.status}): ${await res.text()}`);
    },
  };
};

const onConvex = (token: string): CleoData => {
  const convex = new ConvexHttpClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
  convex.setAuth(token);
  const doc = (id: string) => ({ documentId: id as Id<"documents"> });

  return {
    context: async (id) => {
      const [payload, history] = await Promise.all([
        convex.query(api.diff.reactionPayload, doc(id)),
        convex.query(api.messages.history, { ...doc(id), limit: 40 }),
      ]);
      return { asOf: Date.now(), payload, history };
    },
    application: async (id) => {
      const check = await convex.query(api.documents.applicationCheck, doc(id));
      if (!check) return null;
      const { imageUrl, ...rest } = check;
      return { ...rest, image: imageUrl ? { type: "url", url: imageUrl } : null };
    },
    reviewSources: (documentIds) =>
      convex.query(api.documents.reviewSources, { documentIds: documentIds as Id<"documents">[] }),
    saveReply: async (id, { content, kind, summary, seenAt }) => {
      await convex.mutation(api.messages.recordReply, { ...doc(id), content, kind, summary });
      if (seenAt !== undefined) await convex.mutation(api.diff.markVisited, { ...doc(id), userId: "claude" });
    },
  };
};
