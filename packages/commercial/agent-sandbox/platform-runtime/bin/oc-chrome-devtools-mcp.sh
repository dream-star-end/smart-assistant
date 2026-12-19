#!/bin/sh
# oc-chrome-devtools-mcp — per-Agent CDP MCP wrapper over the isolated oc-browser Chrome profile.
#
# Guarantees:
#   1. Reuses oc-browser's exact OPENCLAUDE_AGENT_ID -> agent_key -> (profileDir, stateDir) mapping
#      so chrome-devtools-mcp attaches to the existing Chrome via --wsEndpoint (zero SingletonLock clash).
#   2. Refuses to attach while <stateDir>/human-takeover.json is active (respects human takeover lease).
#   3. Auto-bootstraps Chrome via `oc-browser open about:blank` (stdout silenced for MCP stdio JSON-RPC)
#      when DevToolsActivePort is absent or stale, then verifies live CDP before exec.
set -eu

unset NODE_OPTIONS

SELF="$(readlink -f "$0")"
SELF_ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"

die() {
  echo "oc-chrome-devtools-mcp: $*" >&2
  exit 2
}

print_usage() {
  cat <<'EOF'
usage: oc-chrome-devtools-mcp [--help] [chrome-devtools-mcp args...]

Per-Agent stdio MCP wrapper for chrome-devtools-mcp@1.17.0 attached to the
isolated oc-browser Chromium profile via DevToolsActivePort.
  --help, -h   Show this help message and exit.
EOF
}

# help-fast-path
if [ "$#" -eq 1 ] && { [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; }; then
  print_usage
  exit 0
fi

# Reject caller overrides that could hijack another Chrome instance or spawn an unmanaged profile.
for arg in "$@"; do
  case "$arg" in
    -w|-w*|--wsEndpoint|--wsEndpoint=*|--ws-endpoint|--ws-endpoint=*|\
    -u|-u*|--browserUrl|--browserUrl=*|--browser-url|--browser-url=*|\
    -e|-e*|--executablePath|--executablePath=*|--executable-path|--executable-path=*|\
    --userDataDir|--userDataDir=*|--user-data-dir|--user-data-dir=*|\
    --channel|--channel=*|\
    --autoConnect|--autoConnect=*|--auto-connect|--auto-connect=*|\
    --isolated|--isolated=*)
      die "connection/profile overrides are managed by OpenClaude"
      ;;
  esac
done

raw_agent_id="${OPENCLAUDE_AGENT_ID:-${OC_AGENT_ID:-}}"
[ -n "$(printf '%s' "$raw_agent_id" | tr -d '[:space:]')" ] \
  || die "Agent identity is unavailable"
agent_prefix="$(printf '%s' "$raw_agent_id" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-32)"
[ -n "$agent_prefix" ] || agent_prefix=agent
agent_hash="$(printf '%s' "$raw_agent_id" | sha256sum | cut -c1-16)"
agent_key="${agent_prefix}-${agent_hash}"

browser_home="${OPENCLAUDE_HOME:-/home/agent/.openclaude}"
[ -d "$browser_home" ] || die "browser workspace is unavailable: $browser_home"
state_dir="/tmp/openclaude-playwright-cli/$agent_key"

profile_root_raw="${OPENCLAUDE_BROWSER_PROFILE_ROOT:-${browser_home}/browser-profiles}"
profile_dir="$(node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const homeReal = fs.realpathSync(process.argv[1]);
  const rawRoot = process.argv[2];
  const agentKey = process.argv[3];
  if (!rawRoot || rawRoot.includes("\0")) process.exit(1);
  if (rawRoot.split(/[\\/]/).includes("..")) process.exit(1);
  if (!agentKey || agentKey.includes("\0") || agentKey.includes("/") || agentKey.includes("\\") || agentKey === "." || agentKey === "..") process.exit(1);
  const resolvedRoot = path.resolve(homeReal, rawRoot);
  const resolvedFinal = path.join(resolvedRoot, agentKey);
  const isInside = (p) => p.startsWith(homeReal + path.sep);
  if (!isInside(resolvedFinal)) process.exit(1);
  const rel = path.relative(homeReal, resolvedFinal);
  let cur = homeReal;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === "." || seg === "..") process.exit(1);
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) process.exit(1);
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      process.exit(1);
    }
  }
  process.stdout.write(resolvedFinal);
' "$browser_home" "$profile_root_raw" "$agent_key" 2>/dev/null)" \
  || die "browser profile path must be a non-symlink directory within browser workspace: $browser_home"

# Returns 0 iff $1/human-takeover.json exists and has a future numeric expiresAt.
is_human_takeover_active() {
  _oc_takeover_file="$1/human-takeover.json"
  [ -r "$_oc_takeover_file" ] || return 1
  node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (data && typeof data.expiresAt === "number" && Number.isFinite(data.expiresAt) && data.expiresAt > Date.now()) {
        process.exit(0);
      }
    } catch {}
    process.exit(1);
  ' "$_oc_takeover_file"
}

check_human_takeover() {
  if [ "${OPENCLAUDE_LIVE_BROWSER_INTERNAL:-0}" = "1" ]; then
    return 0
  fi
  if is_human_takeover_active "$state_dir"; then
    echo "oc-chrome-devtools-mcp: browser is currently under human takeover; wait for user to hand back control" >&2
    exit 1
  fi
}

check_human_takeover

resolve_devtools_binary() {
  if [ -n "${OC_CHROME_DEVTOOLS_MCP_BIN:-}" ]; then
    [ -x "$OC_CHROME_DEVTOOLS_MCP_BIN" ] && { printf '%s\n' "$OC_CHROME_DEVTOOLS_MCP_BIN"; return 0; }
    return 1
  fi
  if [ -x /usr/local/bin/chrome-devtools-mcp ]; then
    printf '%s\n' /usr/local/bin/chrome-devtools-mcp
    return 0
  fi
  _found="$(command -v chrome-devtools-mcp 2>/dev/null || true)"
  if [ -n "$_found" ] && [ -x "$_found" ]; then
    printf '%s\n' "$_found"
    return 0
  fi
  return 1
}

devtools_bin="$(resolve_devtools_binary || true)"
if [ -z "$devtools_bin" ]; then
  echo "oc-chrome-devtools-mcp: binary 'chrome-devtools-mcp' is not installed (rebuild runtime image with chrome-devtools-mcp@1.17.0)" >&2
  exit 127
fi

resolve_oc_browser() {
  if [ -n "${OC_BROWSER_BIN:-}" ]; then
    [ -x "$OC_BROWSER_BIN" ] && { printf '%s\n' "$OC_BROWSER_BIN"; return 0; }
    return 1
  fi
  for candidate in "$SELF_ROOT/bin/oc-browser" "$SELF_ROOT/bin/oc-browser.sh" /usr/local/bin/oc-browser; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  _found="$(command -v oc-browser 2>/dev/null || true)"
  if [ -n "$_found" ] && [ -x "$_found" ]; then
    printf '%s\n' "$_found"
    return 0
  fi
  return 1
}

# Read <profile_dir>/DevToolsActivePort and verify live CDP endpoint on 127.0.0.1:<port>/json/version.
probe_devtools_ws() {
  _port_file="$1/DevToolsActivePort"
  [ -r "$_port_file" ] || return 1
  node -e '
    const fs = require("node:fs");
    const http = require("node:http");
    let raw = "";
    try {
      raw = fs.readFileSync(process.argv[1], "utf8");
    } catch {
      process.exit(1);
    }
    const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length < 2) process.exit(1);
    const port = Number(lines[0]);
    const wsPath = lines[1];
    if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(1);
    if (!wsPath.startsWith("/devtools/")) process.exit(1);
    const req = http.get(
      { host: "127.0.0.1", port, path: "/json/version", timeout: 1500 },
      (res) => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          process.stdout.write(`ws://127.0.0.1:${port}${wsPath}`);
          process.exit(0);
        }
        process.exit(1);
      },
    );
    req.on("timeout", () => { req.destroy(); process.exit(1); });
    req.on("error", () => process.exit(1));
  ' "$_port_file" 2>/dev/null
}

ws_endpoint="$(probe_devtools_ws "$profile_dir" || true)"
if [ -z "$ws_endpoint" ]; then
  check_human_takeover
  oc_browser_bin="$(resolve_oc_browser || true)"
  [ -n "$oc_browser_bin" ] || die "oc-browser launcher is unavailable to bootstrap Chrome"
  # Silence oc-browser stdout so MCP stdio JSON-RPC framing stays clean.
  "$oc_browser_bin" open about:blank >/dev/null || die "failed to bootstrap browser via oc-browser open about:blank"
  _attempt=0
  while [ "$_attempt" -lt 10 ]; do
    ws_endpoint="$(probe_devtools_ws "$profile_dir" || true)"
    [ -n "$ws_endpoint" ] && break
    _attempt=$((_attempt + 1))
    sleep 0.2
  done
fi

[ -n "$ws_endpoint" ] || die "live DevToolsActivePort is unavailable in $profile_dir"

check_human_takeover

exec "$devtools_bin" --wsEndpoint "$ws_endpoint" "$@"
