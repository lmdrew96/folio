/**
 * What travels over a document's WebSocket. Shared by DocRoom and the browser
 * (src/lib/roomSync.ts), so it stays free of both Workers and DOM types.
 *
 * Binary frames carry Yjs, first byte the kind:
 *   HELLO   client → room   [0, ...state vector]     "here's what I have"
 *   SYNC    room → client   [0, ...update]           everything you're missing
 *   PUSH    client → room   [1, seq (u32 BE), ...update]
 *   REMOTE  room → client   [1, ...update]           someone else's edit
 * Text frames are JSON (ClientMessage / RoomMessage), plus a bare "ping" that
 * the runtime answers with "pong" without waking the room.
 */
export const HELLO = 0;
export const SYNC = 0;
export const PUSH = 1;
export const REMOTE = 1;

export const PING = "ping";
export const PONG = "pong";

/** Close codes that mean "don't reconnect": access removed, document deleted. */
export const CLOSED_NO_ACCESS = 4403;
export const CLOSED_GONE = 4404;

/**
 * Which styles and blocks a client's editor knows (src/blocknote/schema.tsx).
 * The browser sends it when it opens a room, and the room refuses anything
 * older: y-prosemirror deletes text carrying a style it doesn't know, and that
 * deletion would sync to everyone. Raise it whenever the schema gains one, and
 * deploy folio-api before the app.
 *   1  before versions were sent
 *   2  fontSize
 */
export const SCHEMA_VERSION = 2;

/** Where BlockNote keeps the document inside its Y.Doc. */
export const FRAGMENT = "blocknote";

/** Largest single Yjs update a room accepts. */
export const MAX_UPDATE_BYTES = 16 * 1024 * 1024;

export type Person = { userId: string; displayName: string };

/** Who last wrote a block, and when. */
export type Attribution = { blockId: string; author?: string; authorName?: string; lastEditedAt: number };

/** A turn in the conversation with Cleo. */
export type MessageKind = "chat" | "reaction" | "check";
export type Message = {
  id: string;
  author: string;
  authorName?: string;
  kind: MessageKind;
  content: string;
  summary?: string;
  createdAt: number;
};

/** The editor's block rows after an edit settles. */
export type ClientMessage = {
  t: "blocks";
  id: number;
  blocks: { blockId: string; type: string; content: string }[];
};

export type RoomMessage =
  | { t: "ack"; seq: number } // a push is stored
  | { t: "refused"; seq: number; code: string } // and never will be
  | { t: "saved"; id: number } // block rows are stored
  | { t: "notSaved"; id: number; code: string }
  | { t: "changed"; what: "blocks" | "messages" } // refetch what reads these
  | { t: "presence"; people: Person[] };

export const pushFrame = (seq: number, update: Uint8Array): Uint8Array => {
  const out = new Uint8Array(5 + update.byteLength);
  out[0] = PUSH;
  new DataView(out.buffer).setUint32(1, seq);
  out.set(update, 5);
  return out;
};

export const readPush = (frame: Uint8Array): { seq: number; update: Uint8Array } => ({
  seq: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1),
  update: frame.subarray(5),
});

export const frame = (kind: number, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(1 + body.byteLength);
  out[0] = kind;
  out.set(body, 1);
  return out;
};
