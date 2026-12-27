# Folio: Convex → Cloudflare Migration Spec (for Cody)

*Drafted by Coru, Nov 22, 2026. Nae approved the direction and answered the open questions the same night (see Decisions).*

## Why
Folio was moved to **Convex's Free plan**. Its caps are 1M function calls/month and 1 GiB/month database bandwidth, and past them **new writes can fail**. For a writing app, that means saves fail.

Folio is expensive on Convex by design:
- the Yjs log is written while you type, and every open editor re-fetches what changed
- presence sends a heartbeat every ~15s per open document
- `useQuery` in 13 components re-runs on every change

The dashboard showed a **failed subscription payment** on Nov 22, which is likely what dropped the team to Free. Coru's guess is that bandwidth runs out first. **Confirm on the Convex usage page before starting** and paste the numbers here. They're the baseline the new setup has to beat.

The front end already runs on Cloudflare (OpenNext, `wrangler.jsonc`, `folio.adhdesigns.dev`). Only the **backend** moves.

## Target architecture
| Today (Convex) | Cloudflare |
|---|---|
| Per-document live data: blocks, messages, Yjs log, presence | **One Durable Object per document** (`DocRoom`), SQLite-backed, clients on WebSockets (Hibernation API) |
| Cross-document data: users, folders, documents (metadata), documentShares, friends, apiKeys, visits | **D1** (`folio-db`) |
| `ctx.storage` (application screenshots) | **R2** (`folio-files`) |
| `crons.ts` (5 jobs) | **Cron Triggers** for global jobs, **DO alarms** for per-document cleanup |
| `http.ts` `/mcp` (8 `folio_*` tools) | A Worker route |
| `ctx.scheduler` (Yjs compaction) | A DO alarm or `ctx.waitUntil` inside `DocRoom` |
| Search (`mcpData.ts`) | D1 FTS5 table over block text |
| Clerk JWT via `auth.config.ts` | Verify the Clerk JWT in the Worker (`@clerk/backend` or `jose` + JWKS) |

**Coru's recommendation: a separate Worker, `folio-api`**, holding the DO class, D1/R2 bindings, cron triggers and `/mcp`. The OpenNext app reaches it through a **service binding**. Putting DO classes and `scheduled()` inside the OpenNext worker is possible but fiddly. Cody can overrule this if the OpenNext docs show a clean path.

### What gets simpler
- **Presence needs no table, heartbeat or cron.** `DocRoom` knows who's connected because they hold its WebSockets. Join and leave become broadcasts.
- **Yjs sync goes direct.** Today the client watches the `head` marker, then fetches `since(after)`. Instead, `DocRoom` appends each update to its SQLite log and sends it straight to the other sockets. The claim-room dance (`claimRoom` create/join/wait) goes away, because the DO is the single authority for its document.
- Look at **`y-partyserver`** (Cloudflare's PartyKit successor) before hand-rolling the Yjs provider. Cody confirms it fits BlockNote's collaboration setup; if it doesn't, port `convexProvider.ts`'s logic onto a plain WebSocket.

### The one tricky seam
Some views read **across** documents: DocList, WeekRecap, `folio_whats_new`, `folio_diff_since_last_visit` across docs, search. Those can't fan out to every DO. So `DocRoom` **writes a summary back to D1** (`updatedAt`, word count, last-edited-by, block text for FTS) on a debounce, e.g. ~10s after the last edit and on last-socket-close. Cross-document views read D1 only.

## Phase 0: before any code
- [ ] **Patch `ee2e61f3` (remove TipTap + SuperDoc) is done and shipped.** Nothing SuperDoc-related gets ported.
- [x] **Workers plan:** Nae is on **Workers Paid**. No free-tier DO caps to design around.
- [x] **Hostname:** Nae renewed `adhdesigns.dev` (mid-Nov 2026). Folio stays on `folio.adhdesigns.dev`; Clerk config doesn't change.
- [ ] **Backup.** Run `npx convex export --prod` and keep the zip outside the repo.
- [ ] Record the Convex usage baseline (see Why).

## Phase 1: `folio-api` skeleton
- New Worker with `DocRoom` DO class (SQLite), D1 `folio-db`, R2 `folio-files`, empty cron handler, `/health`.
- Clerk JWT verification middleware for HTTP. For WebSockets: a short-lived token in the connect URL or first message, verified before the socket joins.
- Port `access.ts` (`resolveAccess`: owner, or accepted share) as a shared helper reading D1. The DO calls it on connect.
- Done when: an authenticated client opens a WebSocket to a DocRoom and gets an echo; an unauthenticated one is refused.

## Phase 2: cross-document data on D1
- D1 schema + migrations for users, folders, documents (metadata only), documentShares, friends, apiKeys. Keep Convex's indexes as SQL indexes (`by_owner`, `by_email`, `by_hash`, …).
- HTTP routes replacing the queries/mutations in users.ts, folders.ts, friends.ts, apiKeys.ts, and the metadata half of documents.ts (title, font, wordGoal, folder, application, soft-delete).
- Client: replace those `useQuery` calls with plain fetch plus a small cache (SWR or TanStack Query, Cody's pick). These lists don't need to be live. Refetch on focus and after your own mutation.
- Application screenshot: uploaded and read **through `folio-api`** (signed-in `PUT`/`GET /documents/:id/application/image`, stored in R2), replacing `generateUploadUrl`. Changed from presigned R2 URLs (Nae, Dec 5): presigning needs a separate R2 API token as a Worker secret, and screenshots are small enough to proxy.

## Phase 3: `DocRoom` (live document data)
- DO SQLite tables: `blocks` (same fields as today), `messages`, `ydoc_updates` (+ compaction). **No `reactions` table**: Nae chose to drop it.
- **`visits` live in D1, not the room** (changed while building): "what's new" compares watermarks across every document at once, and revoking a key is then one `DELETE`.
- **`y-partyserver` wasn't used.** It saves the whole document on a delay and never tells the client an edit is stored, so the "Not saved" pill couldn't be trusted. The room (`workers/folio-api/src/docRoom.ts`) and the browser (`src/lib/roomSync.ts`) speak a small protocol of their own (`room/protocol.ts`): an edit is stored first, then acknowledged.
- The room writes each new document's first empty paragraph itself, so two tabs can't both start the page.
- WebSocket protocol: Yjs sync + who's connected (no shared cursors, as today), plus server-pushed events for messages and block changes, so DiffPanel, ClaudeReaction and the chat stay live.
- Compaction: when pending updates pass the current threshold, merge into a snapshot in DO SQLite. A snapshot over the per-row limit is split across rows; R2 isn't needed.
- Summary write-back to D1 (see the tricky seam).
- Sockets reach `folio-api` directly through a Worker route on the app's own hostname (`/rooms/*`), which runs ahead of the app's Custom Domain.
- The room's alarm replaces the tombstone purge cron; the message cap is applied as each message is added. A daily Cron Trigger purges documents deleted 30 days ago. (The reaction-cap cron is deleted, not ported.)

## Phase 4: Cleo + MCP
- `src/app/api/cleo/*` and `/review`: swap the Convex server calls for `folio-api` calls over the service binding. Streaming Anthropic output is fine on Workers, since waiting doesn't count as CPU time.
- Port `http.ts` `/mcp` with all 8 tools to `folio-api`, served at `https://folio.adhdesigns.dev/mcp` by a Worker route. **The address does change:** today's connectors point at `utmost-jackal-339.convex.site/mcp`, a hostname Convex owns, so each connected AI needs its link updated once at cutover. Keys keep working (the hashes are imported): only the part before `/mcp` changes. API-key auth = SHA-256 lookup in D1; the MCP watermark stays `visits` userId `mcp:<keyId>`.
- `folio_search` reads D1 FTS5 (`block_text`, trigram tokenizer, so it still matches inside words).
- Cleo's routes read and write through `src/lib/cleoData.ts`, which has one implementation per backend. Her reply is saved with a token that outlives the stream; a plain Clerk session token lasts about a minute.

## Phase 5: data migration + cutover
1. Write `scripts/convex-to-cloudflare.mjs`: read the Convex export, write D1 rows, with visits, then POST each document's blocks, messages and BlockNote Yjs rows (`space: "blocknote"` only) to an admin-only DocRoom import endpoint. **Built (Dec 12).** The endpoint is off unless the `ADMIN_TOKEN` secret is set, and refuses a document that already has content unless told to replace it.
2. **Do not migrate:** SuperDoc Yjs rows (unset `space`), `reactions` (dropped by Nae), `ydocRooms`, `presence`, `legacyBlocks`, `migrations` bookkeeping. The Convex export zip still holds them if ever needed.
3. Dry run against a **preview** D1/DO namespace. Verify per-table row counts, then open 3 real documents and compare text with production.
   - *Local rehearsal, Dec 12, with the Dec 5 backup:* 36 documents (35 with content, 1 never written in), 894 blocks + 412 deleted, 60 messages, 42 visits, 16,095 words. Every count matched. Opening all 35 live documents through the real Worker gave identical text in 685 of 687 blocks. The other two are an image caption and a blank line Convex already had out of date; nothing was lost.
   - *Preview import, Dec 12, same backup:* loaded into `folio-db-preview`, `folio-files-preview` and the preview DocRooms. The counts matched the local rehearsal, with 857 searchable blocks in D1. `ADMIN_TOKEN` was deleted afterwards and the import endpoint returns 404 again. Still to do: compare 3 documents with production by eye, and add `ANTHROPIC_API_KEY` to `folio-preview` so Cleo can answer there.
4. Cutover, with Nae present:
   1. Close every Folio tab. Nae **pauses the Convex deployment** in its dashboard, so no stale tab can write (this replaces the planned maintenance flag).
   2. Nae runs `npx convex export --prod --include-file-storage --path <zip>`.
   3. Apply the migrations to `folio-db`, deploy `folio-api`, set its `ADMIN_TOKEN`.
   4. Run the import script: `--out` and apply `d1.sql`, upload the screenshots, then `--api`. Counts must match.
   5. Set `NEXT_PUBLIC_FOLIO_BACKEND=cloudflare` in the production build values and push. Smoke test against "Done when".
   6. Delete `ADMIN_TOKEN`. Update each connected AI's link to `https://folio.adhdesigns.dev/mcp/<key>`.
   - *Production import, Dec 12:* Convex paused, then a fresh export. 38 documents (36 with content), 901 blocks + 378 deleted, 60 messages, 44 visits, 16,276 words, 864 searchable blocks. Every count matched. v0.83.0 turns the setting on, for production builds only: `next dev` stays on the dev Convex deployment until the Convex code is removed.
   - *Checked on production, Dec 12.* v0.83.1 then removed the Convex code, the setting and the dependency, and `pnpm dev` now runs on a local `folio-api` (SETUP.md). v0.84.2 (Dec 27, after the rollback week) removed the import script and endpoint; both are in git history at v0.84.1.
   - *To go back, while the Convex deployment still exists:* unpause it and revert v0.84.2, v0.83.2, v0.83.1 and v0.83.0. Anything written on Cloudflare in between stays there and would have to be copied over by hand.
5. **Keep the Convex deployment untouched (read-only) as the rollback for 1 week** after cutover. Then ask Nae to okay deleting it; she confirms the delete herself.

## Done when
- Sign-in works on the production hostname.
- A document opens, edits, and syncs between two browsers; presence shows both; refreshing shows the edits.
- Cleo chat, reaction, and application check work.
- The claude.ai Folio connector lists its tools; `folio_whats_new` and `folio_read_document` return real data; `folio_mark_caught_up` writes.
- Upload and display of an application screenshot works.
- Crons/alarms ran at least once (check the logs).
- No `convex` imports left in `src/`; the `convex` dependency is removed.
- A week of usage is checked against Workers Paid's included limits and recorded here.

## Decisions (Nae, Nov 22)
1. **`reactions` table:** drop it. Not migrated, and its cron is deleted.
2. **Workers plan:** Workers Paid (already has it).
3. **Hostname:** `adhdesigns.dev` renewed; Folio keeps `folio.adhdesigns.dev`.
4. **Convex rollback window:** 1 week after cutover, then delete with Nae's okay.

## Watch-outs
- **Don't rebuild a polling loop.** The ChaosPatch auto-refresh incident is the cautionary tale. Lists refetch on focus or after mutations; live data comes over the socket.
- DO SQLite has a per-row size limit; big Yjs snapshots are chunked.
- Use WebSocket **Hibernation**, or idle open tabs keep the DO billed for duration.
- Soft-deleted document purge has to delete the D1 row **and** call `ctx.storage.deleteAll()` on that document's DO.
- Clerk production keys only work on the real domain, so test sign-in on a preview subdomain of the same zone, not `workers.dev`.
