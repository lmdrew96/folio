# Folio — local setup

Folio is a writing space built on **block-as-row** persistence: every block in
the editor has its own row with a stable id, so the app can do per-block
attribution and diff-since-last-visit natively.

Two Workers make it up:
- **`folio`**, the Next.js app (this folder, built with OpenNext).
- **`folio-api`** (`workers/folio-api`), the backend: a Durable Object per
  document for its live text, D1 for everything that spans documents, R2 for
  application screenshots, plus the MCP server.

Why it's built this way: `docs/folio-convex-to-cloudflare-spec.md`.

---

## One-time setup

1. **Clerk.** Copy the development instance's two API keys into `.env.local`:
   `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_SECRET_KEY`. A different
   Clerk instance also needs its issuer changed in the `api:dev` script in
   `package.json`.
2. **Anthropic.** Add `ANTHROPIC_API_KEY` to `.env.local` (server-side only).
   Without it everything but Cleo works.

## Run it

```bash
pnpm api:dev   # folio-api on http://localhost:8787; leave it running
pnpm dev       # in a second terminal, the app on http://localhost:3000
```

Both are needed: without `pnpm api:dev` the desk can't load. Local documents
live in `.wrangler/` on this machine and never touch production.

## Deploy

- **The app** deploys when `main` is pushed (Workers Builds).
- **`folio-api`** is deployed by hand: `pnpm api:deploy`, after
  `pnpm exec wrangler d1 migrations apply folio-db --remote -c workers/folio-api/wrangler.jsonc`
  if there's a new migration.
- **The preview** (preview.folio.adhdesigns.dev): `bash scripts/deploy-preview.sh`
  for the app, `pnpm api:deploy --env preview` for its backend.
