#!/bin/sh
# oc-lit — in-container CLI for multi-source literature metadata search.
# Thin wrapper → gateway tsx entry (talks to master /v3/research/lit/* with the
# container token; platform holds source API keys). See the `oc-lit` baseline skill.
set -e
# 单次调用版本自钉(设计 §1.2 R2-M5):readlink -f 穿透 current symlink → rev-pinned bundle 根。
# 本薄壳无 sibling 引用,SELF_ROOT 仅立"工具单文件独立、禁相对 sibling 裸调用"不变量(测试固化)。
SELF_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
# help-fast-path: stdout usage + exit 0; do not start tsx/node/network.
if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] || [ "${1:-}" = "help" ]; then
  cat <<'EOF'
usage: oc-lit <search <query> [--sources ...] [--size N] [--year-min Y] [--lang zh|en] | snowball <id> [--direction ...] | fetch <id|records.json> [--project P] [--no-ingest] | fetch-batch <records.json> --request-id <rid> [--project P] | job-status <requestId>>
EOF
  exit 0
fi

NODE_BIN="/usr/local/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="node"
LOCAL_BUNDLE="$SELF_ROOT/../../../../packages/gateway/dist/oc-lit.cjs"
if [ -f "$LOCAL_BUNDLE" ]; then
  exec "$NODE_BIN" "$LOCAL_BUNDLE" "$@"
fi
cd /opt/openclaude
BUNDLE="/opt/openclaude/packages/gateway/dist/oc-lit.cjs"
if [ -f "$BUNDLE" ]; then
  exec /usr/local/bin/node "$BUNDLE" "$@"
fi
exec npx --no-install tsx packages/gateway/src/ocLitCli.ts "$@"
