#!/bin/sh
# oc-codebase-memory-mcp — bounded stdio MCP wrapper for pinned codebase-memory-mcp.
#
# Guarantees:
#   1. Pins CBM_CACHE_DIR=/tmp/oc-cbm-cache so SQLite graph caches never bloat the persistent volume.
#   2. Enforces the current session's cwd boundary and refuses broad parent roots or sibling
#      workspace/sessions/* paths so one session can never index another session's files.
#   3. Fails loudly with an actionable message when the runtime image lacks the pinned binary.
set -eu

SELF="$(readlink -f "$0")"
SELF_ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"

die() {
  echo "oc-codebase-memory-mcp: $*" >&2
  exit 2
}

print_usage() {
  cat <<'EOF'
usage: oc-codebase-memory-mcp [--help] [--check] [codebase-memory-mcp args...]

Bounded stdio MCP launcher for codebase-memory-mcp@v0.13.0.
  --help, -h   Show this help message and exit.
  --check      Verify cwd session boundary, cache dir, and binary availability.
EOF
}

# help-fast-path
if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  print_usage
  exit 0
fi

check_only=0
if [ "${1:-}" = "--check" ]; then
  check_only=1
  shift
fi

# Pin cache directory to ephemeral /tmp so graph indices never accumulate on persistent volumes.
export CBM_CACHE_DIR="/tmp/oc-cbm-cache"
export CBM_NO_UPDATE_CHECK="1"

# Reject caller flags that attempt to redirect the graph cache outside /tmp/oc-cbm-cache.
for arg in "$@"; do
  case "$arg" in
    --cache-dir|--cache-dir=*|--db|--db=*)
      die "cache/db directory overrides are managed by OpenClaude (CBM_CACHE_DIR=$CBM_CACHE_DIR)"
      ;;
  esac
done

oc_home_raw="${OPENCLAUDE_HOME:-/home/agent/.openclaude}"
oc_home="$(readlink -f "$oc_home_raw" 2>/dev/null || printf '%s' "$oc_home_raw")"
oc_home="${oc_home%/}"
workspace_root="$oc_home/workspace"
sessions_root="$workspace_root/sessions"
cwd_real="$(pwd -P)"
cwd_real="${cwd_real%/}"
[ -n "$cwd_real" ] || cwd_real="/"

# Refuse broad parent directories that span multiple user sessions.
case "$cwd_real" in
  "/"|"$oc_home"|"$workspace_root"|"$sessions_root")
    die "refusing to run in broad directory '$cwd_real' that spans multiple sessions"
    ;;
esac

# Determine the active session root if cwd lies inside workspace/sessions/<session-id>.
cur_session_dir=""
case "$cwd_real" in
  "$sessions_root"/*)
    rel_after_sessions="${cwd_real#"$sessions_root"/}"
    cur_session_id="${rel_after_sessions%%/*}"
    [ -n "$cur_session_id" ] || die "unable to determine session boundary for '$cwd_real'"
    cur_session_dir="$sessions_root/$cur_session_id"
    ;;
esac

# Optional explicit session directory pin (when provided by runtime/tests).
if [ -n "${OPENCLAUDE_SESSION_DIR:-}" ]; then
  pinned_session="$(readlink -f "$OPENCLAUDE_SESSION_DIR" 2>/dev/null || printf '%s' "$OPENCLAUDE_SESSION_DIR")"
  pinned_session="${pinned_session%/}"
  if [ -n "$cur_session_dir" ] && [ "$cur_session_dir" != "$pinned_session" ]; then
    die "cwd '$cwd_real' escapes pinned session directory '$pinned_session'"
  fi
  cur_session_dir="$pinned_session"
fi

check_path_arg() {
  _raw="$1"
  [ -n "$_raw" ] || return 0
  case "$_raw" in
    /*|*"workspace/sessions"*|./*|../*|".")
      ;;
    *)
      return 0
      ;;
  esac
  _resolved="$(readlink -m "$_raw" 2>/dev/null || printf '%s' "$_raw")"
  _resolved="${_resolved%/}"
  if [ "$_resolved" = "$sessions_root" ] || [ "$_resolved" = "$workspace_root" ] || [ "$_resolved" = "$oc_home" ]; then
    die "argument '$_raw' targets forbidden broad directory '$_resolved'"
  fi
  case "$_resolved" in
    "$sessions_root"/*)
      if [ -z "$cur_session_dir" ]; then
        die "argument '$_raw' crosses into isolated session directory '$_resolved'"
      fi
      case "$_resolved" in
        "$cur_session_dir"|"$cur_session_dir"/*)
          ;;
        *)
          die "argument '$_raw' crosses into sibling session directory '$_resolved'"
          ;;
      esac
      ;;
  esac
}

for arg in "$@"; do
  case "$arg" in
    *=*)
      check_path_arg "${arg#*=}"
      ;;
    -*)
      ;;
    *)
      check_path_arg "$arg"
      ;;
  esac
done

resolve_binary() {
  if [ -n "${OC_CODEBASE_MEMORY_BIN:-}" ]; then
    [ -x "$OC_CODEBASE_MEMORY_BIN" ] && { printf '%s\n' "$OC_CODEBASE_MEMORY_BIN"; return 0; }
    return 1
  fi
  for candidate in /usr/local/bin/codebase-memory-mcp "$SELF_ROOT/bin/codebase-memory-mcp"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  _found="$(command -v codebase-memory-mcp 2>/dev/null || true)"
  if [ -n "$_found" ] && [ -x "$_found" ] && [ "$(readlink -f "$_found" 2>/dev/null || printf '%s' "$_found")" != "$SELF" ]; then
    printf '%s\n' "$_found"
    return 0
  fi
  return 1
}

bin="$(resolve_binary || true)"
if [ -z "$bin" ]; then
  echo "oc-codebase-memory-mcp: binary 'codebase-memory-mcp' is not installed (rebuild runtime image with codebase-memory-mcp@v0.13.0)" >&2
  exit 127
fi

umask 077
mkdir -p "$CBM_CACHE_DIR"

if [ "$check_only" -eq 1 ]; then
  printf '{"ok":true,"binary":"%s","cacheDir":"%s","cwd":"%s"}\n' "$bin" "$CBM_CACHE_DIR" "$cwd_real"
  exit 0
fi

exec "$bin" "$@"
