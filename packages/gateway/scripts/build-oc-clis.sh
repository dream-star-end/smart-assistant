#!/usr/bin/env bash
# Build the 5 high-frequency research & task CLIs (oc-lit, oc-cite, oc-ingest,
# oc-litrag, oc-task) into single-file CJS bundles under packages/gateway/dist/
# so platform-runtime wrappers can `exec node` instead of paying `npx tsx` cold start.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$PKG_DIR/../.." && pwd)"
DIST_DIR="$PKG_DIR/dist"

mkdir -p "$DIST_DIR"

ESBUILD="$REPO_ROOT/node_modules/esbuild/bin/esbuild"
[ -x "$ESBUILD" ] || ESBUILD="/opt/openclaude/node_modules/esbuild/bin/esbuild"
if [ -x "$ESBUILD" ]; then
  RUNNER="esbuild"
elif command -v bun >/dev/null 2>&1; then
  RUNNER="bun"
else
  echo "build-oc-clis: need esbuild (repo node_modules) or bun" >&2
  exit 1
fi

build_one() {
  local src_rel="$1"
  local out_name="$2"
  local entry="$PKG_DIR/src/$src_rel"
  local out="$DIST_DIR/$out_name"
  [ -f "$entry" ] || { echo "build-oc-clis: missing entry $entry" >&2; exit 1; }
  if [ "$RUNNER" = "esbuild" ]; then
    "$ESBUILD" "$entry" \
      --bundle \
      --platform=node \
      --format=cjs \
      --target=node22 \
      --outfile="$out"
  else
    bun build "$entry" \
      --target=node \
      --format=cjs \
      --outfile="$out"
  fi
  [ -s "$out" ] || { echo "build-oc-clis: empty output $out" >&2; exit 1; }
  echo "build-oc-clis: wrote $out ($(wc -c < "$out") bytes)" >&2
}

build_one "ocLitCli.ts" "oc-lit.cjs"
build_one "ocCiteCli.ts" "oc-cite.cjs"
build_one "ocIngestCli.ts" "oc-ingest.cjs"
build_one "ocLitragCli.ts" "oc-litrag.cjs"
build_one "ocTaskCli.ts" "oc-task.cjs"
