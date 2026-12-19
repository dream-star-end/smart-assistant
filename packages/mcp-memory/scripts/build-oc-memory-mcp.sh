#!/usr/bin/env bash
# Build the openclaude-memory stdio MCP server into a single CJS file so engine
# adapters can launch `node dist/oc-memory-mcp.cjs` instead of interpreting
# src/index.ts through tsx (~7s cold start per spawn; grok/cursor pay it every
# turn, CCB/codex on every engine spawn).
#
# Same recipe as build-oc-memory-cli.sh: native addons (better-sqlite3,
# sqlite-vec) stay external and resolve from the release's node_modules. ESM
# output is rejected: yaml's `require("process")` breaks under esbuild's ESM
# shim.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$PKG_DIR/../.." && pwd)"
ENTRY="$PKG_DIR/src/index.ts"
OUT="$PKG_DIR/dist/oc-memory-mcp.cjs"
# OCV5-1153 (P1-5b): zero-dependency stdio⇄Unix-socket proxy engines launch instead of
# the full server; it attaches to the single container-wide oc-memory-daemon (which is
# this same server bundle started with --daemon). node builtins only — no MCP SDK.
PROXY_ENTRY="$PKG_DIR/src/stdioProxyEntry.ts"
PROXY_OUT="$PKG_DIR/dist/oc-memory-proxy.cjs"

[ -f "$ENTRY" ] || { echo "build-oc-memory-mcp: missing entry $ENTRY" >&2; exit 1; }
[ -f "$PROXY_ENTRY" ] || { echo "build-oc-memory-mcp: missing entry $PROXY_ENTRY" >&2; exit 1; }
mkdir -p "$PKG_DIR/dist"

ESBUILD="$REPO_ROOT/node_modules/esbuild/bin/esbuild"
if [ -x "$ESBUILD" ]; then
  "$ESBUILD" "$ENTRY" \
    --bundle \
    --platform=node \
    --format=cjs \
    --target=node22 \
    --outfile="$OUT" \
    --external:better-sqlite3 \
    --external:sqlite-vec \
    --external:@huggingface/transformers \
    --external:onnxruntime-node
  "$ESBUILD" "$PROXY_ENTRY" \
    --bundle \
    --platform=node \
    --format=cjs \
    --target=node22 \
    --outfile="$PROXY_OUT"
elif command -v bun >/dev/null 2>&1; then
  bun build "$ENTRY" \
    --target=node \
    --format=cjs \
    --outfile="$OUT" \
    --external better-sqlite3 \
    --external sqlite-vec \
    --external @huggingface/transformers \
    --external onnxruntime-node
  bun build "$PROXY_ENTRY" \
    --target=node \
    --format=cjs \
    --outfile="$PROXY_OUT"
else
  echo "build-oc-memory-mcp: need esbuild (repo node_modules) or bun" >&2
  exit 1
fi

[ -s "$OUT" ] || { echo "build-oc-memory-mcp: empty output $OUT" >&2; exit 1; }
[ -s "$PROXY_OUT" ] || { echo "build-oc-memory-mcp: empty output $PROXY_OUT" >&2; exit 1; }
# The proxy must stay dependency-free: fail the build if the SDK/storage leaked in.
if grep -q "modelcontextprotocol\|better-sqlite3" "$PROXY_OUT"; then
  echo "build-oc-memory-mcp: $PROXY_OUT pulled in MCP SDK/storage — proxy must be builtins-only" >&2
  exit 1
fi
echo "build-oc-memory-mcp: wrote $OUT ($(wc -c < "$OUT") bytes) + $PROXY_OUT ($(wc -c < "$PROXY_OUT") bytes)" >&2
