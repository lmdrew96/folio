// Bindings this app adds to OpenNext's CloudflareEnv (see wrangler.jsonc).
declare global {
  interface CloudflareEnv {
    /** folio-api, Folio's Cloudflare backend (workers/folio-api). */
    FOLIO_API?: Fetcher;
  }
}

export {};
