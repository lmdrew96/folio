import { auth } from "@clerk/nextjs/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

/**
 * The browser's door to folio-api (Folio's Cloudflare backend, CF 2b).
 * Same-origin, so there's no CORS and the browser never handles a token: the
 * signed-in user's Clerk session token comes from their cookie here and is
 * forwarded as a bearer token over the FOLIO_API service binding, where
 * folio-api verifies it. Only builds with NEXT_PUBLIC_FOLIO_BACKEND=cloudflare
 * (the preview) answer; production keeps using Convex until cutover.
 */
const forward = async (request: NextRequest, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> => {
  if (process.env.NEXT_PUBLIC_FOLIO_BACKEND !== "cloudflare") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  const { env } = await getCloudflareContext({ async: true });
  const folioApi = env.FOLIO_API;
  if (!folioApi) {
    console.error("Folio: the FOLIO_API service binding is missing on this deploy");
    return Response.json({ error: "Folio's backend isn't connected" }, { status: 502 });
  }

  const { getToken } = await auth();
  const token = await getToken();
  if (!token) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const { path } = await ctx.params;
  const target = new URL(`/${path.map(encodeURIComponent).join("/")}`, "https://folio-api.internal");
  target.search = request.nextUrl.search;

  const headers = new Headers({ Authorization: `Bearer ${token}` });
  const contentType = request.headers.get("Content-Type");
  if (contentType) headers.set("Content-Type", contentType);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";

  try {
    const upstream = await folioApi.fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : undefined,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") ?? "application/json",
        "Cache-Control": upstream.headers.get("Cache-Control") ?? "no-store",
      },
    });
  } catch (e) {
    console.error(`Folio: ${request.method} ${target.pathname} via folio-api failed`, e);
    return Response.json({ error: "Folio's backend didn't answer" }, { status: 502 });
  }
};

export const GET = forward;
export const POST = forward;
export const PUT = forward;
export const PATCH = forward;
export const DELETE = forward;
