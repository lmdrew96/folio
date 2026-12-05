#!/usr/bin/env bash
# Builds the committed HEAD and deploys it as folio-preview
# (preview.folio.adhdesigns.dev), the Cloudflare-backend preview from CF 2b.
#
# It builds in a fresh git worktree rather than this folder on purpose: a
# local .env.local holds development values (dev Clerk keys, the dev Convex
# deployment), and Next compiles NEXT_PUBLIC_* values into the bundle at build
# time, so building here would ship the preview pointed at dev. The public
# values come from wrangler.jsonc's env.preview.vars instead, so there's one
# place to change them. Commit first: only HEAD is deployed.
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
WORKTREE=$(mktemp -d)/folio-preview
git -C "$ROOT" worktree add --detach "$WORKTREE" HEAD >/dev/null
trap 'git -C "$ROOT" worktree remove --force "$WORKTREE"' EXIT
echo "Building $(git -C "$ROOT" rev-parse --short HEAD) in $WORKTREE"

cd "$WORKTREE"
pnpm install --frozen-lockfile --silent

# env.preview.vars from wrangler.jsonc (TypeScript's parser handles the comments).
eval "$(node -e '
  const ts = require("typescript");
  const fs = require("fs");
  const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", fs.readFileSync("wrangler.jsonc", "utf8"));
  if (error) throw new Error("wrangler.jsonc does not parse");
  for (const [k, v] of Object.entries(config.env.preview.vars)) {
    if (k.startsWith("NEXT_PUBLIC_")) console.log(`export ${k}=${JSON.stringify(v)}`);
  }
')"
if [[ "${NEXT_PUBLIC_FOLIO_BACKEND:-}" != "cloudflare" ]]; then
  echo "env.preview.vars must set NEXT_PUBLIC_FOLIO_BACKEND=cloudflare" >&2
  exit 1
fi

pnpm cf:build
npx wrangler deploy --env preview
