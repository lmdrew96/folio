/** Whether this build talks to folio-api on Cloudflare instead of Convex.
 *  Fixed at build time, like every NEXT_PUBLIC_ value. Server and client. */
export const ON_CLOUDFLARE = process.env.NEXT_PUBLIC_FOLIO_BACKEND === "cloudflare";
