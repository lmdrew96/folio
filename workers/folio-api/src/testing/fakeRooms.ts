import { DatabaseSync } from "node:sqlite";
import type { RoomSocket } from "../../../../src/lib/roomSync";
import { DocRoom, DOCUMENT_HEADER, MEMBER_HEADER, type Member } from "../docRoom";
import type { Rooms } from "../http";
import { PING, PONG } from "../room/protocol";

/**
 * DocRoom outside the Workers runtime: the real class on an in-memory SQLite
 * database, with sockets that deliver like real ones (asynchronously, in
 * order, bytes as ArrayBuffer). Covers only what DocRoom uses.
 */

type Binding = string | number | null | ArrayBuffer;

export class FakeStorage {
  raw = new DatabaseSync(":memory:");
  alarm: number | null = null;

  readonly sql = {
    exec: (query: string, ...params: Binding[]) => {
      let rows: Record<string, unknown>[] = [];
      // A schema script; prepare() would run only its first statement.
      if (params.length === 0 && query.includes("CREATE TABLE")) this.raw.exec(query);
      else {
        rows = this.raw
          .prepare(query)
          .all(...params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p)))
          .map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v]),
            ),
          );
      }
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0];
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };

  transactionSync<T>(run: () => T): T {
    this.raw.exec("BEGIN");
    try {
      const result = run();
      this.raw.exec("COMMIT");
      return result;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }

  getAlarm = async (): Promise<number | null> => this.alarm;
  setAlarm = async (at: number): Promise<void> => void (this.alarm = at);
  deleteAlarm = async (): Promise<void> => void (this.alarm = null);
  deleteAll = async (): Promise<void> => void (this.raw = new DatabaseSync(":memory:"));
}

const onTheWire = (data: string | Uint8Array): string | ArrayBuffer =>
  typeof data === "string" ? data : (data.slice().buffer as ArrayBuffer);

/** One connection: `server` is what DocRoom holds, `client` the browser's end. */
class Connection {
  open = true;
  answersPings = true;
  private attachment: unknown = null;
  /** What the room sends before the handshake completes arrives after it. */
  private early: (string | ArrayBuffer)[] | null = [];

  constructor(
    private readonly room: () => DocRoom,
    private readonly forget: (c: Connection) => void,
  ) {
    // Once the caller has attached its handlers.
    setTimeout(() => {
      this.client.onopen?.();
      for (const data of this.early ?? []) this.client.onmessage?.({ data });
      this.early = null;
    }, 1);
  }

  readonly client: RoomSocket = {
    binaryType: "blob",
    onopen: null,
    onmessage: null,
    onclose: null,
    send: (data) => {
      if (!this.open) return;
      const sent = onTheWire(data);
      queueMicrotask(() => {
        if (sent === PING) {
          if (this.answersPings) this.client.onmessage?.({ data: PONG });
          return;
        }
        void this.room().webSocketMessage(this.server as unknown as WebSocket, sent);
      });
    },
    close: (code = 1005) => this.end(code),
  };

  readonly server = {
    send: (data: string | Uint8Array) => {
      if (!this.open) throw new Error("socket is closed");
      const sent = onTheWire(data);
      if (this.early) this.early.push(sent);
      else queueMicrotask(() => this.client.onmessage?.({ data: sent }));
    },
    close: (code = 1005) => this.end(code),
    serializeAttachment: (value: unknown) => void (this.attachment = structuredClone(value)),
    deserializeAttachment: () => structuredClone(this.attachment),
  };

  /** Either side closing, or the network dropping (1006): both ends hear. */
  end(code: number): void {
    if (!this.open) return;
    this.open = false;
    queueMicrotask(() => {
      this.forget(this);
      void this.room().webSocketClose(this.server as unknown as WebSocket, code, "");
      this.client.onclose?.({ code });
    });
  }
}

/** One document's Durable Object. */
export class FakeRoom {
  readonly storage = new FakeStorage();
  connections: Connection[] = [];
  room: DocRoom;

  constructor(private readonly db: D1Database) {
    this.room = this.start();
  }

  private start(): DocRoom {
    const ctx = {
      storage: this.storage,
      acceptWebSocket: () => {},
      getWebSockets: () => this.connections.map((c) => c.server),
      setWebSocketAutoResponse: () => {},
    };
    return new DocRoom(ctx as unknown as DurableObjectState, { DB: this.db } as unknown as Env);
  }

  /** Hibernation: memory is lost; storage and sockets stay. */
  hibernate(): void {
    this.room = this.start();
  }

  /** Go through DocRoom.fetch, as the Worker does for an allowed member. */
  async connect(documentId: string, member: Member): Promise<Connection> {
    const connection = new Connection(
      () => this.room,
      (c) => (this.connections = this.connections.filter((x) => x !== c)),
    );
    this.connections.push(connection);
    pair = [connection.client, connection.server];
    const response = await this.room.fetch(
      new Request(`https://api.test/rooms/${documentId}`, {
        headers: { [MEMBER_HEADER]: encodeURIComponent(JSON.stringify(member)), [DOCUMENT_HEADER]: documentId },
      }),
    );
    if (response.status !== 101) throw new Error(`room refused the socket: ${response.status}`);
    return connection;
  }

  /** Fire the alarm if one is set, as the runtime would once it's due. */
  async runAlarm(): Promise<void> {
    if (this.storage.alarm === null) return;
    this.storage.alarm = null;
    await this.room.alarm();
  }
}

/** A DOC_ROOM binding. Calls are asynchronous and copy what they carry. */
export const fakeRooms = (db: D1Database): { rooms: Rooms; at: (documentId: string) => FakeRoom } => {
  const all = new Map<string, FakeRoom>();
  const at = (documentId: string): FakeRoom => {
    let room = all.get(documentId);
    if (!room) all.set(documentId, (room = new FakeRoom(db)));
    return room;
  };
  const rooms = {
    getByName: (name: string) =>
      new Proxy(
        {},
        {
          get: (_, method) => async (...args: unknown[]) => {
            const room = at(name).room as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
            return structuredClone(await room[method](...structuredClone(args)));
          },
        },
      ),
  };
  return { rooms: rooms as unknown as Rooms, at };
};

// --- globals the Workers runtime has and Node doesn't ---

let pair: unknown[] = [];

/** Node refuses to build a 101, the one status a WebSocket handshake needs. */
class UpgradeResponse extends Response {
  constructor(body?: BodyInit | null, init?: ResponseInit) {
    super(body, init?.status === 101 ? { ...init, status: 200 } : init);
    if (init?.status === 101) Object.defineProperty(this, "status", { value: 101 });
  }
}

Object.assign(globalThis, {
  Response: UpgradeResponse,
  WebSocketRequestResponsePair: class {},
  WebSocketPair: class {
    constructor() {
      Object.assign(this, { 0: pair[0], 1: pair[1] });
    }
  },
});
