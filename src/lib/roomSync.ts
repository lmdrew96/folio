import * as Y from "yjs";
import {
  CLOSED_GONE,
  CLOSED_NO_ACCESS,
  frame,
  HELLO,
  PING,
  PONG,
  pushFrame,
  REMOTE,
  SYNC,
  type ClientMessage,
  type Person,
  type RoomMessage,
} from "../../workers/folio-api/src/room/protocol";

/**
 * Keeps one Y.Doc in sync with its DocRoom (workers/folio-api/src/docRoom.ts)
 * over a single WebSocket, which also carries who else is here and word that
 * something changed. Free of React and page globals, so tests can run it
 * against a real DocRoom in memory.
 *
 * Opening: send what this Y.Doc already has, get back whatever is missing.
 * The same exchange catches up after a reconnect.
 *
 * Saving: local edits are batched for PUSH_DEBOUNCE_MS and sent one batch at a
 * time. A batch stays ours until the room says it's stored; if the connection
 * drops first it's sent again, which is harmless (Yjs updates are idempotent).
 */

export const PUSH_DEBOUNCE_MS = 250;
/** A connection still not open by now never will be. */
const CONNECT_TIMEOUT_MS = 10_000;
const PING_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 15_000;
const CLOSE_FLUSH_TIMEOUT_MS = 5_000;

/** The slice of WebSocket this uses. */
export type RoomSocket = {
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
};

export type RoomCallbacks = {
  /** Up to date with the room. Called again after every reconnect. */
  onSynced(): void;
  /** Connection lost; local edits are held and sent once it's back. */
  onDegraded(): void;
  /** Something reconnecting can't fix (access removed, an edit refused). */
  onFailed(detail: Record<string, unknown>): void;
  /** Whether local edits are still waiting to be stored. */
  onSaveStatus(status: { unpushed: boolean }): void;
  /** Something other than the text changed; refetch what shows it. */
  onChanged(what: "blocks" | "messages"): void;
  onPresence(people: Person[]): void;
};

export type RoomHandle = {
  /** Store the editor's block rows. Rejects if they didn't get there. */
  saveBlocks(blocks: ClientMessage["blocks"]): Promise<void>;
  /** Send what's left, then disconnect. */
  destroy(): Promise<void>;
};

/** Origin tag for edits that came from the room, so they aren't sent back. */
const FROM_ROOM = Symbol("folio-room");

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const attachRoomSync = ({
  ydoc,
  openSocket,
  callbacks,
}: {
  ydoc: Y.Doc;
  /** Opens a fresh, authenticated socket; null when there's no session yet. */
  openSocket: () => Promise<RoomSocket | null>;
  callbacks: RoomCallbacks;
}): RoomHandle => {
  let socket: RoomSocket | null = null;
  let live = false; // connected and caught up
  let everSynced = false;
  let closing = false; // destroy() under way: send what's left, start nothing new
  let destroyed = false;
  let failed = false;
  let attempts = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let pongTimer: ReturnType<typeof setTimeout> | undefined;
  let pushTimer: ReturnType<typeof setTimeout> | undefined;

  // ---- saving edits ----
  let pending: Uint8Array[] = [];
  let inFlight: { seq: number; update: Uint8Array } | null = null;
  let refused = false; // an edit the room will never take
  let seq = 0;

  const reportSaveStatus = (): void =>
    callbacks.onSaveStatus({ unpushed: refused || inFlight !== null || pending.length > 0 });

  const flush = (): void => {
    clearTimeout(pushTimer);
    pushTimer = undefined;
    if (!live || !socket || inFlight || pending.length === 0) return;
    inFlight = { seq: ++seq, update: pending.length === 1 ? pending[0] : Y.mergeUpdates(pending) };
    pending = [];
    socket.send(pushFrame(inFlight.seq, inFlight.update));
  };

  const onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === FROM_ROOM) return;
    pending.push(update);
    reportSaveStatus();
    pushTimer ??= setTimeout(flush, PUSH_DEBOUNCE_MS);
  };
  ydoc.on("update", onLocalUpdate);

  // ---- saving block rows ----
  let blocksId = 0;
  const waiting = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();

  // ---- connection ----
  const fail = (detail: Record<string, unknown>): void => {
    failed = true;
    callbacks.onFailed(detail);
  };

  const onMessage = (data: unknown): void => {
    clearTimeout(pongTimer);
    pongTimer = undefined;
    if (typeof data !== "string") {
      const bytes = new Uint8Array(data as ArrayBuffer);
      Y.applyUpdate(ydoc, bytes.subarray(1), FROM_ROOM);
      if (bytes[0] === SYNC) onSync();
      else if (bytes[0] !== REMOTE) console.warn("Folio: unknown room frame", bytes[0]);
      return;
    }
    if (data === PONG) return;
    const message = JSON.parse(data) as RoomMessage;
    switch (message.t) {
      case "ack":
        if (inFlight?.seq === message.seq) inFlight = null;
        reportSaveStatus();
        flush();
        return;
      case "refused":
        if (inFlight?.seq === message.seq) inFlight = null;
        refused = true;
        reportSaveStatus();
        fail({ stage: "push", code: message.code });
        return;
      case "saved":
        waiting.get(message.id)?.resolve();
        waiting.delete(message.id);
        return;
      case "notSaved":
        waiting.get(message.id)?.reject(new Error(message.code));
        waiting.delete(message.id);
        return;
      case "changed":
        callbacks.onChanged(message.what);
        return;
      case "presence":
        callbacks.onPresence(message.people);
    }
  };

  const onSync = (): void => {
    live = true;
    attempts = 0;
    if (!failed) callbacks.onSynced();
    if (everSynced) {
      // Whatever changed while we were away.
      callbacks.onChanged("blocks");
      callbacks.onChanged("messages");
    }
    everSynced = true;
    flush();
  };

  /** Give up on this socket and line up another. */
  const dropped = (from: RoomSocket, code: number): void => {
    if (socket !== from) return;
    socket = null;
    live = false;
    clearTimeout(connectTimer);
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
    pongTimer = undefined;
    if (inFlight) pending.unshift(inFlight.update); // never acknowledged
    inFlight = null;
    for (const { reject } of waiting.values()) reject(new Error("Connection lost"));
    waiting.clear();
    if (destroyed) return;
    callbacks.onPresence([]);
    if (code === CLOSED_NO_ACCESS || code === CLOSED_GONE) {
      fail({ stage: "connection", code });
      return;
    }
    retry();
  };

  const retry = (): void => {
    if (!failed) callbacks.onDegraded();
    const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** attempts++) * (0.75 + Math.random() / 2);
    retryTimer = setTimeout(() => void connect(), wait);
  };

  const connect = async (): Promise<void> => {
    let next: RoomSocket | null = null;
    try {
      next = await openSocket();
    } catch (e) {
      console.error("Folio: couldn't reach the document's room", e);
    }
    if (destroyed) {
      next?.close();
      return;
    }
    if (!next) {
      retry();
      return;
    }
    const opened = next;
    socket = opened;
    opened.binaryType = "arraybuffer";
    connectTimer = setTimeout(() => {
      opened.close();
      dropped(opened, 1006);
    }, CONNECT_TIMEOUT_MS);
    opened.onopen = () => {
      clearTimeout(connectTimer);
      opened.send(frame(HELLO, Y.encodeStateVector(ydoc)));
      // A dead connection can look open for minutes; an unanswered ping
      // is how we find out.
      pingTimer = setInterval(() => {
        opened.send(PING);
        pongTimer ??= setTimeout(() => {
          opened.close();
          dropped(opened, 1006);
        }, PONG_TIMEOUT_MS);
      }, PING_MS);
    };
    opened.onmessage = (event) => {
      if (socket === opened) onMessage(event.data);
    };
    opened.onclose = (event) => dropped(opened, event.code);
  };

  void connect();

  return {
    saveBlocks: (blocks) => {
      if (!live || !socket) return Promise.reject(new Error("Not connected"));
      const id = ++blocksId;
      socket.send(JSON.stringify({ t: "blocks", id, blocks } satisfies ClientMessage));
      return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    },
    destroy: async () => {
      if (closing) return;
      closing = true;
      ydoc.off("update", onLocalUpdate);
      // Anything the editor saves as it closes happens in this same tick.
      await sleep(0);
      flush();
      const deadline = Date.now() + CLOSE_FLUSH_TIMEOUT_MS;
      while ((inFlight || pending.length > 0 || waiting.size > 0) && !failed && Date.now() < deadline) await sleep(25);
      destroyed = true;
      clearTimeout(retryTimer);
      clearTimeout(connectTimer);
      clearTimeout(pushTimer);
      clearInterval(pingTimer);
      clearTimeout(pongTimer);
      socket?.close(1000);
    },
  };
};
