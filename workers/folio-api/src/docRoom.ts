import { DurableObject } from "cloudflare:workers";
import { WS_PROTOCOL } from "./auth";
import type { Role } from "./access";
import { diffSince, wordCount, wordsAdded, type ChangeKind, type Diff } from "./blocks/diff";
import { documentMarkdown, reactionPayload, type ReactionPayload } from "./blocks/cleo";
import { authorOf, liveRows } from "./blocks/rows";
import { changeCounts, mcpBlocks, mcpChanges, type McpBlock, type McpChanges } from "./mcp/reads";
import {
  CLOSED_GONE,
  CLOSED_NO_ACCESS,
  frame,
  HELLO,
  MAX_UPDATE_BYTES,
  PING,
  PONG,
  PUSH,
  readPush,
  REMOTE,
  SYNC,
  type ClientMessage,
  type Person,
  type RoomMessage,
} from "./room/protocol";
import { RefusedError, RoomStore, type Census, type Message, type MessageKind, type RoomContent } from "./room/store";
import { writeSummary } from "./room/summary";

/** Who a socket belongs to. The Worker sets this header only after verifying
 *  the token and the document access; a Durable Object isn't reachable from
 *  the internet, so the room can trust it. URI-encoded, because a header can't
 *  carry a name like "Ștefan" as it is. */
export const MEMBER_HEADER = "X-Folio-Member";
export const DOCUMENT_HEADER = "X-Folio-Document";
export type Member = { userId: string; displayName: string | null; role: Role };

/** How long after an edit the document's summary reaches D1. */
const SUMMARY_DELAY_MS = 10_000;
/** How often a room with deleted blocks checks whether it can forget them. */
const MAINTENANCE_MS = 7 * 24 * 60 * 60 * 1000;

/** Who wrote each block and when, for the editor's margin ticks. */
export type Attribution = { blockId: string; author?: string; authorName?: string; lastEditedAt: number };

/**
 * One live document: its Yjs log, block rows and conversation in its own
 * SQLite, and everyone who has it open on a WebSocket.
 *
 * Sockets use the Hibernation API, so an idle tab doesn't keep the room in
 * memory (or billed). Nothing that matters lives only in memory: the member is
 * attached to their socket and the rest is in storage.
 *
 * Access is checked by the Worker before it calls anything here. The RPC
 * methods are called by the routes in src/api; the socket protocol is in
 * room/protocol.ts.
 */
export class DocRoom extends DurableObject<Env> {
  private readonly store: RoomStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new RoomStore(ctx.storage);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  // --- sockets ---

  async fetch(request: Request): Promise<Response> {
    const raw = request.headers.get(MEMBER_HEADER);
    const documentId = request.headers.get(DOCUMENT_HEADER);
    if (!raw || !documentId) return new Response("Forbidden", { status: 403 });
    const member = JSON.parse(decodeURIComponent(raw)) as Member;
    this.store.setMeta("document_id", documentId);

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    // Survives hibernation, unlike anything held in memory.
    server.serializeAttachment(member);
    this.broadcastPresence();

    return new Response(null, {
      status: 101,
      webSocket: client,
      // The browser offered ["folio", <token>]; agreeing on "folio" completes
      // the handshake (a browser drops a socket whose protocol isn't echoed).
      headers: { "Sec-WebSocket-Protocol": WS_PROTOCOL },
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string") {
      if (message !== PING) await this.onBlocks(ws, JSON.parse(message) as ClientMessage);
      return;
    }
    const bytes = new Uint8Array(message);
    if (bytes[0] === HELLO) this.onHello(ws, bytes.subarray(1));
    else if (bytes[0] === PUSH && bytes.byteLength > 5) this.onPush(ws, bytes);
  }

  /** The client says what it has; it gets back whatever it's missing. */
  private onHello(ws: WebSocket, stateVector: Uint8Array): void {
    try {
      ws.send(frame(SYNC, this.store.syncFor(stateVector)));
    } catch (e) {
      if (!(e instanceof RefusedError)) throw e;
      console.error(`DocRoom ${this.store.getMeta("document_id")}: can't open (${e.code})`);
      ws.close(CLOSED_GONE, e.code);
    }
  }

  /** Store first, then acknowledge: an "ack" means the edit is on disk. */
  private onPush(ws: WebSocket, bytes: Uint8Array): void {
    const { seq, update } = readPush(bytes);
    try {
      if (update.byteLength > MAX_UPDATE_BYTES) throw new RefusedError("UPDATE_TOO_LARGE");
      this.store.push(update);
    } catch (e) {
      if (!(e instanceof RefusedError)) throw e;
      send(ws, { t: "refused", seq, code: e.code });
      return;
    }
    send(ws, { t: "ack", seq });
    const remote = frame(REMOTE, update);
    for (const other of this.ctx.getWebSockets()) if (other !== ws) trySend(other, remote);
  }

  private async onBlocks(ws: WebSocket, message: ClientMessage): Promise<void> {
    if (message.t !== "blocks") return;
    const member = ws.deserializeAttachment() as Member;
    try {
      const changed = this.store.reconcile(message.blocks, member);
      send(ws, { t: "saved", id: message.id });
      if (!changed) return;
    } catch (e) {
      if (!(e instanceof RefusedError)) throw e;
      send(ws, { t: "notSaved", id: message.id, code: e.code });
      return;
    }
    this.broadcast({ t: "changed", what: "blocks" });
    await this.summarizeSoon();
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Complete the closing handshake, keeping the peer's code when it's one we
    // may send back.
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
    await this.left(ws);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("DocRoom: socket error", error);
    await this.left(ws);
  }

  private async left(ws: WebSocket): Promise<void> {
    this.broadcastPresence(ws);
    const anyoneElse = this.ctx.getWebSockets().some((other) => other !== ws);
    if (!anyoneElse) await this.sendSummary();
  }

  private broadcast(message: RoomMessage, except?: WebSocket): void {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) trySend(ws, text);
  }

  /** Who's here: simply whoever holds a socket, one entry per person. */
  private broadcastPresence(leaving?: WebSocket): void {
    const people = new Map<string, Person>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === leaving) continue;
      const member = ws.deserializeAttachment() as Member | null;
      if (member) people.set(member.userId, { userId: member.userId, displayName: member.displayName ?? "Collaborator" });
    }
    this.broadcast({ t: "presence", people: [...people.values()] }, leaving);
  }

  // --- summary and upkeep ---

  private async summarizeSoon(): Promise<void> {
    if (!this.store.hasUnsentSummary()) return;
    const soon = Date.now() + SUMMARY_DELAY_MS;
    const alarm = await this.ctx.storage.getAlarm();
    // Not pushed back by later edits, so the desk keeps up while you type.
    if (alarm === null || alarm > soon) await this.ctx.storage.setAlarm(soon);
  }

  private async sendSummary(): Promise<void> {
    const documentId = this.store.getMeta("document_id");
    if (!documentId || !this.store.hasUnsentSummary()) return;
    const summary = this.store.summary();
    await writeSummary(this.env.DB, documentId, summary);
    this.store.summarySent(summary.rev);
  }

  /** The summary, then upkeep. A throw is retried by the runtime. */
  async alarm(): Promise<void> {
    await this.sendSummary();
    if (this.store.hasTombstones()) {
      const oldest = await this.env.DB.prepare("SELECT MIN(last_visited_at) AS at FROM visits WHERE document_id = ?")
        .bind(this.store.getMeta("document_id"))
        .first<{ at: number | null }>();
      this.store.purgeTombstones(oldest?.at ?? null);
    }
    // An edit made while this ran has already set a sooner alarm.
    if (this.store.hasUnsentSummary()) await this.summarizeSoon();
    else if (this.store.hasTombstones() && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + MAINTENANCE_MS);
    }
  }

  // --- RPC, for the routes in src/api ---

  diff(since: number | null): Diff {
    return diffSince(this.store.rows(), since);
  }

  attribution(): Attribution[] {
    return liveRows(this.store.rows()).map((r) => ({
      blockId: r.block_id,
      lastEditedAt: r.last_edited_at,
      ...(r.author !== null ? { author: r.author } : {}),
      ...(r.author !== null && r.author_name !== null ? { authorName: authorOf(r) } : {}),
    }));
  }

  reactionPayload(since: number | null): ReactionPayload {
    return reactionPayload(this.store.rows(), since);
  }

  /** The document as markdown, with its word count. */
  draft(): { markdown: string; words: number } {
    const rows = this.store.rows();
    return { markdown: documentMarkdown(rows), words: wordCount(rows) };
  }

  mcpBlocks(): McpBlock[] {
    return mcpBlocks(this.store.rows());
  }

  mcpChanges(since: number): McpChanges {
    return mcpChanges(this.store.rows(), since);
  }

  changeCounts(since: number): Record<ChangeKind, number> {
    return changeCounts(this.store.rows(), since);
  }

  wordsAdded(userId: string, since: number): number {
    return wordsAdded(this.store.rows(), userId, since);
  }

  messages(limit?: number): Message[] {
    return this.store.messages(limit);
  }

  addMessage(message: {
    author: string;
    authorName: string | null;
    kind: MessageKind;
    content: string;
    summary: string | null;
  }): string {
    const { authorName, ...rest } = message;
    const id = this.store.addMessage({ ...rest, author_name: authorName });
    this.broadcast({ t: "changed", what: "messages" });
    return id;
  }

  /** Fill the room from content made elsewhere. Replaces what's there, so
   *  anyone connected is dropped and reopens onto the new content. Returns the
   *  word count, for a document whose D1 row is written after its room. */
  async replaceContent(documentId: string, content: RoomContent): Promise<number> {
    this.store.setMeta("document_id", documentId);
    this.store.replaceContent(content);
    for (const ws of this.ctx.getWebSockets()) ws.close(1012, "content replaced");
    const words = this.store.summary().wordCount;
    await this.sendSummary();
    return words;
  }

  /** Whether anything has been written here yet. */
  isEmpty(): boolean {
    return this.store.isEmpty();
  }

  /** What the room holds, for the import to check against what it sent. */
  census(): Census {
    return this.store.census();
  }

  /** Close the sockets of someone who lost access, or everyone's (a deleted
   *  document) when no user is named. */
  disconnect(userId?: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      const member = ws.deserializeAttachment() as Member | null;
      if (userId === undefined) ws.close(CLOSED_GONE, "document deleted");
      else if (member?.userId === userId) ws.close(CLOSED_NO_ACCESS, "access removed");
    }
  }

  /** Erase the document for good (the 30-day purge). */
  async erase(): Promise<void> {
    this.disconnect();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

const send = (ws: WebSocket, message: RoomMessage): void => trySend(ws, JSON.stringify(message));

/** A socket that closed mid-message mustn't stop what follows: the edit still
 *  has to reach everyone else. */
const trySend = (ws: WebSocket, data: string | Uint8Array): void => {
  try {
    ws.send(data);
  } catch (e) {
    console.warn("DocRoom: skipped a closing socket", e);
  }
};
