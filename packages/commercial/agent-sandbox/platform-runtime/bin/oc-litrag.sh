#!/bin/sh
# oc-litrag — in-container research CLI. Thin wrapper → gateway tsx entry (talks to master
# /v3/research/* with the container token). See the `oc-litrag` baseline skill for usage.
set -e
# 单次调用版本自钉(设计 §1.2 R2-M5):readlink -f 穿透 current symlink → rev-pinned bundle 根。
# 本薄壳无 sibling 引用,SELF_ROOT 仅立"工具单文件独立、禁相对 sibling 裸调用"不变量(测试固化)。
SELF_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
# help-fast-path: stdout usage + exit 0; do not start tsx/node/network.
if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] || [ "${1:-}" = "help" ]; then
  cat <<'EOF'
usage: oc-litrag query "<问题>" [--docs <docId,...>] [--project <id>] [--top-k N] [--mode auto|hybrid|tree]
       oc-litrag tree <docId> [--rebuild]
EOF
  exit 0
fi

NODE_BIN="/usr/local/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="node"
LOCAL_BUNDLE="$SELF_ROOT/../../../../packages/gateway/dist/oc-litrag.cjs"
if [ -f "$LOCAL_BUNDLE" ]; then
  exec "$NODE_BIN" "$LOCAL_BUNDLE" "$@"
fi
cd /opt/openclaude
BUNDLE="/opt/openclaude/packages/gateway/dist/oc-litrag.cjs"
if [ -f "$BUNDLE" ]; then
  exec /usr/local/bin/node "$BUNDLE" "$@"
fi
exec npx --no-install tsx packages/gateway/src/ocLitragCli.ts "$@"
