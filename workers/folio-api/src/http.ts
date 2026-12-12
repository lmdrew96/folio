import type { DocRoom } from "./docRoom";

/**
 * Small HTTP helpers shared by the routes. A route throws HttpError for any
 * expected failure; the router turns it into `{ error }` with that status.
 * Messages are written for the person using Folio, as Convex's were.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One error for "missing" and "not yours", so ids can't be probed. */
export const notFound = (): HttpError => new HttpError(404, "Not found");
export const badRequest = (message: string): HttpError => new HttpError(400, message);

/** What every route handler gets: the signed-in user and the bindings. */
export type Ctx = { db: D1Database; files: R2Bucket; rooms: Rooms; userId: string };

/** The documents' rooms, by document id. */
export type Rooms = Pick<DurableObjectNamespace<DocRoom>, "getByName">;

export const json = (body: unknown, status = 200): Response => Response.json(body, { status });
export const noContent = (): Response => new Response(null, { status: 204 });

/** The request body as a JSON object, or a 400. */
export const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw badRequest("Expected a JSON body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("Expected a JSON object");
  }
  return body as Record<string, unknown>;
};

export const str = (body: Record<string, unknown>, key: string): string => {
  const value = body[key];
  if (typeof value !== "string") throw badRequest(`"${key}" must be a string`);
  return value;
};

export const optStr = (body: Record<string, unknown>, key: string): string | undefined =>
  body[key] === undefined ? undefined : str(body, key);

/** A string, or null to clear. `undefined` means the key wasn't sent. */
export const strOrNull = (body: Record<string, unknown>, key: string): string | null | undefined => {
  const value = body[key];
  if (value === undefined || value === null) return value;
  return str(body, key);
};

export const numOrNull = (body: Record<string, unknown>, key: string): number | null | undefined => {
  const value = body[key];
  if (value === undefined || value === null) return value;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`"${key}" must be a number`);
  }
  return value;
};

/** SQLite NULL ↔ the `undefined` Convex returned for an unset field. */
export const opt = <T>(value: T | null): T | undefined => (value === null ? undefined : value);
