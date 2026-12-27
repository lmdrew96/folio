import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Test doubles for the route tests. Cloudflare's Workers test pool needs
 * vitest 4 and Folio is on 5, so the routes run in Node against:
 *   - a D1-shaped wrapper over node:sqlite (the same SQLite D1 runs), with
 *     the real migrations applied, so the SQL itself is under test;
 *   - an in-memory R2 bucket with the few methods the routes use.
 */

type Value = string | number | null;

class FakeStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly params: Value[] = [],
  ) {}

  bind(...params: Value[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }

  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ results: T[]; success: true }> {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[], success: true };
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    return this.runSync();
  }

  runSync(): { success: true; meta: { changes: number } } {
    const { changes } = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(changes) } };
  }
}

class FakeD1 {
  readonly raw = new DatabaseSync(":memory:");

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.raw, sql);
  }

  /** All or nothing, like D1's batch. */
  async batch(statements: FakeStatement[]): Promise<unknown[]> {
    this.raw.exec("BEGIN");
    try {
      const results = statements.map((s) => s.runSync());
      this.raw.exec("COMMIT");
      return results;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }
}

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));

/** A fresh in-memory database with every migration applied. */
export const fakeD1 = (): { db: D1Database; raw: DatabaseSync } => {
  const d1 = new FakeD1();
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    d1.raw.exec(readFileSync(MIGRATIONS + file, "utf8"));
  }
  return { db: d1 as unknown as D1Database, raw: d1.raw };
};

type StoredObject = { bytes: Uint8Array; contentType?: string };

/** An in-memory R2 bucket: put, head, get, list, delete. */
export const fakeR2 = (): { files: R2Bucket; objects: Map<string, StoredObject> } => {
  const objects = new Map<string, StoredObject>();
  const files = {
    async put(key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }) {
      objects.set(key, { bytes: new Uint8Array(value), contentType: options?.httpMetadata?.contentType });
      return { key };
    },
    async head(key: string) {
      return objects.has(key) ? { key } : null;
    },
    async get(key: string) {
      const object = objects.get(key);
      if (!object) return null;
      return { body: new Blob([object.bytes]).stream(), httpMetadata: { contentType: object.contentType } };
    },
    async list({ prefix }: { prefix: string }) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix));
      return { objects: keys.map((key) => ({ key })), truncated: false };
    },
    async delete(keys: string | string[]) {
      for (const key of [keys].flat()) objects.delete(key);
    },
  };
  return { files: files as unknown as R2Bucket, objects };
};
