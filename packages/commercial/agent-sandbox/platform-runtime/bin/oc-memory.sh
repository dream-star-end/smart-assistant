#!/bin/sh
# oc-memory — 容器内长期记忆 CLI(Recall + Archival)。薄 wrapper → 预编译 CJS
# (复用 memoryTools 核心,与旧 MCP handler 同源)。取代常驻 openclaude_memory MCP 里的
# session_search / archival_* 工具 —— 常驻 stdio 传输脆弱(被 console 污染 / 崩溃即死 →
# codex 死等 turn 被掐),一次性进程无传输可死。memdir 范式后 Core 记忆改为直接 Write/Edit
# 写 MEMORY.md 索引 + memory/*.md 文件,`memory` 子命令已退役(调用只打印迁移提示)。
# cron / skill 仍留 MCP。Cursor 同步委派走本 CLI 的 delegate / request-review / delegate-wait。
#
# 快路径:release/image 构建期把 ocMemoryCli.ts 打成 packages/mcp-memory/dist/oc-memory.cjs,
# 本壳 exec /usr/local/bin/node(镜像自带,约几十 ms)。产物不能放进 platform bundle:
# bundle 扩展名白名单无 .js/.cjs,且 native addon 必须从 /opt/openclaude/node_modules 解析。
# dist 缺失(旧 release / 本地未 build)回落历史 npx+tsx,行为不变、冷启动仍贵。
set -e
# 单次调用版本自钉(设计 §1.2 R2-M5):readlink -f 穿透 current symlink → rev-pinned bundle 根。
# 本薄壳无 sibling 引用,SELF_ROOT 仅立"工具单文件独立、禁相对 sibling 裸调用"不变量(测试固化)。
SELF_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
# help-fast-path: stdout usage + exit 0; do not start tsx/node/network.
if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] || [ "${1:-}" = "help" ]; then
  cat <<'EOF'
usage:
  oc-memory core-search "<query>" [--limit N] [--offset N]
  oc-memory project-search "<query>" [--project UUID] [--limit N] [--offset N]
  oc-memory world-set <key> <value-or-json> [--project UUID] [--namespace NS] [--expected-version N] [--updated-by ACTOR]
  oc-memory world-get <key> [--project UUID] [--namespace NS]
  oc-memory world-list [--prefix PREFIX] [--project UUID] [--namespace NS] [--limit N]
  oc-memory fact-assert --entity <key> --predicate <name> --value <json-or-text> [--project UUID] [--namespace NS] [--source-ref REF] [--valid-from MS|ISO] [--confidence 0..1] [--supersede true|false]
  oc-memory fact-query [--entity KEY] [--predicate NAME] [--as-of MS|ISO] [--recorded-at MS|ISO] [--include-retracted] [--project UUID] [--namespace NS] [--limit N]
  oc-memory fact-history --entity <key> [--predicate NAME] [--project UUID] [--namespace NS] [--limit N]
  oc-memory media-index <path> [--mime TYPE]
  oc-memory media-search "<query>" [--top-k N | --limit N] [--mime-prefix PREFIX]
  oc-memory skill-list [--source platform|user]
  oc-memory skill-search "<query>" [--limit N]
  oc-memory skill-view <name> [--subfile <path>]
  oc-memory session-search "<query>" [--limit N] [--agent-id ID] [--summarize]
  oc-memory archival-add "<text>" [--tags a,b,c]
  oc-memory archival-search "<query>" [--limit N]
  oc-memory archival-delete <id>
  oc-memory delegate-wait <jobId> [<jobId>...]
  oc-memory delegate --goal "<text>" [--agent-id ID] [--model SLUG] [--context "..."] [--effort low|medium|high] [--toolsets a,b] [--resume-session-key KEY]
  oc-memory request-review --draft "<text>" [--revision-note "..."] [--resume-session-key KEY]
  oc-memory mcp-batch [--list-servers | --list-tools <id> | --script <code_or_@file>] [--mcp-config <path>] [--servers a,b]
EOF
  exit 0
fi

# Resolve one committed read-only snapshot for the whole command, including
# old CJS binaries. The release can move while list/alias/subfile reads run.
# No configurable snapshot root; never change write targets or custom mounts.
manual_snapshot() {
  root=/run/oc/platform/skill-manuals
  [ -L "$root/current" ] && [ "$(stat -c '%u:%g:%s' "$root/current")" = '0:0:64' ] || return 1
  rev="$(readlink "$root/current" 2>/dev/null)" || return 1
  case "$rev" in *[!0-9a-f]*|'') return 1 ;; esac
  [ "${#rev}" -eq 64 ] || return 1
  dir="$root/$rev"
  [ -d "$dir" ] && [ "$(readlink -f "$dir")" = "$dir" ] &&
    [ "$(stat -c '%u:%g:%a' "$root")" = '0:0:755' ] &&
    [ "$(stat -c '%u:%g:%a' "$dir")" = '0:0:555' ] &&
    [ -f "$dir/.complete" ] && [ ! -L "$dir/.complete" ] &&
    [ "$(stat -c '%u:%g:%a:%s:%h' "$dir/.complete")" = '0:0:444:65:1' ] &&
    IFS= read -r digest < "$dir/.complete" && [ "$digest" = "$rev" ] || return 1
  printf '%s' "$dir"
}

case "${1:-}" in
  skill-list|skill-search|skill-view)
    mounted=/run/oc/claude-config/skills
    if [ "${OPENCLAUDE_BASELINE_SKILLS_DIR-$mounted}" = "$mounted" ] && [ -d "$mounted" ] &&
       [ "$(readlink -f "$mounted" 2>/dev/null || :)" = "$mounted" ]; then
      resolved="$(manual_snapshot 2>/dev/null)" || resolved="$mounted"
      export OPENCLAUDE_BASELINE_SKILLS_DIR="$resolved"
    fi ;;
esac

# Older selfhost deployments published AppKit alone. Bind only one
# read of the reserved platform skill. All writes and other names stay intact.
if [ "${1:-}" = skill-view ] && [ "${2:-}" = coding-suite ] &&
   { [ "$#" -eq 2 ] || { [ "$#" -eq 4 ] && [ "$3" = --subfile ]; }; } &&
   [ "${OPENCLAUDE_BASELINE_SKILLS_DIR-/run/oc/claude-config/skills}" = /run/oc/claude-config/skills ]; then
  base=/run/oc/platform/appkit-skills
  rev="$(readlink "$base/current" 2>/dev/null || :)"
  case "$rev" in
    *[!0-9a-f]*|'') ;;
    *) if [ "${#rev}" -eq 64 ] && [ -f "$base/$rev/coding-suite/SKILL.md" ] &&
          [ "$(readlink -f "$base/$rev/coding-suite")" = "$base/$rev/coding-suite" ]; then
         export OPENCLAUDE_BASELINE_SKILLS_DIR="$base/$rev"
       fi ;;
  esac
fi

cd /opt/openclaude
BUNDLE="/opt/openclaude/packages/mcp-memory/dist/oc-memory.cjs"
if [ -f "$BUNDLE" ]; then
  exec /usr/local/bin/node "$BUNDLE" "$@"
fi
exec npx --no-install tsx packages/mcp-memory/src/ocMemoryCli.ts "$@"
