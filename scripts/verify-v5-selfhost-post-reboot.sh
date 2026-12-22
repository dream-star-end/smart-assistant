#!/usr/bin/env bash
# OpenClaude v5 selfhost post-reboot verification & static regression guard (TEST-18).
# Strictly read-only and non-destructive: NEVER restarts services or mutates host state.
#
# Usage:
#   scripts/verify-v5-selfhost-post-reboot.sh [--static-only | --live-only] [--repo-root DIR] [--egress-base URL] [--run-dir DIR]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${VERIFY_REPO_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
EGRESS_BASE="${VERIFY_EGRESS_BASE:-http://172.31.0.1:18892}"
RUN_DIR="${VERIFY_RUN_DIR:-/run/openclaude-v5-selfhost}"
EXPECT_OWNER="${VERIFY_EXPECT_OWNER:-root}"
EXPECT_MODE="${VERIFY_EXPECT_MODE:-700}"
CURL_TIMEOUT_SEC="${VERIFY_CURL_TIMEOUT_SEC:-5}"

SYSTEMCTL_BIN="${VERIFY_SYSTEMCTL_BIN:-systemctl}"
SS_BIN="${VERIFY_SS_BIN:-ss}"
CURL_BIN="${VERIFY_CURL_BIN:-curl}"
JOURNALCTL_BIN="${VERIFY_JOURNALCTL_BIN:-journalctl}"

RUN_STATIC=1
RUN_LIVE=1

PASS_COUNT=0
FAIL_COUNT=0

usage() {
  cat <<'EOF'
Usage: verify-v5-selfhost-post-reboot.sh [options]
  --static-only       Run only static systemd/tmpfiles template regression checks
  --live-only         Run only live read-only host/egress/watch/journal checks
  --repo-root DIR     Override repository root (default: auto-detected)
  --egress-base URL   Override egress base URL (default: http://172.31.0.1:18892)
  --run-dir DIR       Override runtime dir (default: /run/openclaude-v5-selfhost)
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --static-only)
      RUN_STATIC=1
      RUN_LIVE=0
      shift
      ;;
    --live-only)
      RUN_STATIC=0
      RUN_LIVE=1
      shift
      ;;
    --repo-root)
      REPO_ROOT="$2"
      shift 2
      ;;
    --egress-base)
      EGRESS_BASE="$2"
      shift 2
      ;;
    --run-dir)
      RUN_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*" >&2
}

# Extract values for Key=... inside a specific [Section] of a systemd unit file.
unit_section_values() {
  local file="$1" section="$2" key="$3"
  awk -v sec="$section" -v k="$key" '
    {
      sub(/\r$/, "")
      line = $0
      sub(/^[ \t]+/, "", line)
      if (line ~ /^#/ || line ~ /^;/ || line == "") next
      if (line ~ /^\[.*\]$/) {
        cur = substr(line, 2, length(line) - 2)
        next
      }
      if (cur == sec && index(line, k "=") == 1) {
        val = substr(line, length(k) + 2)
        print val
      }
    }
  ' "$file"
}

section_has_token() {
  local file="$1" section="$2" key="$3" token="$4"
  local vals word
  vals="$(unit_section_values "$file" "$section" "$key")"
  for word in $vals; do
    if [[ "$word" == "$token" ]]; then
      return 0
    fi
  done
  return 1
}

check_static_templates() {
  local unit_dir="${REPO_ROOT}/deploy/v5-selfhost"
  local sock_file="${unit_dir}/openclaude-v5-selfhost-egress@.socket"
  local svc_file="${unit_dir}/openclaude-v5-selfhost-egress@.service"
  local watch_svc="${unit_dir}/openclaude-v5-selfhost-watch.service"
  local relay_svc="${unit_dir}/openclaude-v5-selfhost-remote-relay@.service"
  local tmpfiles_conf="${unit_dir}/tmpfiles.d/openclaude-v5-selfhost.conf"

  # 1. Egress socket template: no docker.service dependency (prevents ordering cycle)
  if [[ ! -f "$sock_file" ]]; then
    fail "static: missing ${sock_file}"
  else
    local dep_key docker_bad=0
    for dep_key in After Wants Requires BindsTo; do
      if section_has_token "$sock_file" Unit "$dep_key" "docker.service"; then
        fail "static: openclaude-v5-selfhost-egress@.socket must NOT reference docker.service in ${dep_key}= (ordering cycle risk)"
        docker_bad=1
      fi
    done
    if [[ "$docker_bad" -eq 0 ]]; then
      pass "static: openclaude-v5-selfhost-egress@.socket has no direct docker.service dependency"
    fi

    if section_has_token "$sock_file" Unit DefaultDependencies "no" \
      && ! section_has_token "$sock_file" Unit Before "sockets.target" \
      && section_has_token "$sock_file" Unit Conflicts "shutdown.target" \
      && section_has_token "$sock_file" Unit Before "shutdown.target"; then
      pass "static: openclaude-v5-selfhost-egress@.socket breaks sockets.target cycle safely (DefaultDependencies=no + shutdown ordering)"
    else
      fail "static: openclaude-v5-selfhost-egress@.socket missing DefaultDependencies=no / shutdown ordering or has Before=sockets.target"
    fi

    if section_has_token "$sock_file" Socket FreeBind "true" || section_has_token "$sock_file" Socket FreeBind "yes"; then
      pass "static: openclaude-v5-selfhost-egress@.socket enables FreeBind"
    else
      fail "static: openclaude-v5-selfhost-egress@.socket missing FreeBind=true under [Socket]"
    fi

    if section_has_token "$sock_file" Socket ListenStream "172.31.0.1:18892" \
      && (section_has_token "$sock_file" Socket ReusePort "yes" || section_has_token "$sock_file" Socket ReusePort "true"); then
      pass "static: openclaude-v5-selfhost-egress@.socket listens on 172.31.0.1:18892 with ReusePort"
    else
      fail "static: openclaude-v5-selfhost-egress@.socket missing ListenStream=172.31.0.1:18892 or ReusePort=yes"
    fi
  fi

  # 2. Egress service template pairs with its socket
  if [[ ! -f "$svc_file" ]]; then
    fail "static: missing ${svc_file}"
  else
    if section_has_token "$svc_file" Unit Requires "openclaude-v5-selfhost-egress@%i.socket" \
      && section_has_token "$svc_file" Unit After "openclaude-v5-selfhost-egress@%i.socket"; then
      pass "static: openclaude-v5-selfhost-egress@.service requires and orders after its .socket"
    else
      fail "static: openclaude-v5-selfhost-egress@.service missing Requires/After on openclaude-v5-selfhost-egress@%i.socket"
    fi
  fi

  # 3. tmpfiles.d declaration for /run/openclaude-v5-selfhost (mode 0700)
  if [[ ! -f "$tmpfiles_conf" ]]; then
    fail "static: missing ${tmpfiles_conf} (required for /run/openclaude-v5-selfhost 0700 after reboot)"
  else
    if awk '
      /^[ \t]*#/ || /^[ \t]*$/ { next }
      $1 == "d" && $2 == "/run/openclaude-v5-selfhost" && $3 == "0700" && $4 == "root" && $5 == "root" { found = 1 }
      END { exit(found ? 0 : 1) }
    ' "$tmpfiles_conf"; then
      pass "static: tmpfiles.d/openclaude-v5-selfhost.conf declares /run/openclaude-v5-selfhost 0700 root:root"
    else
      fail "static: tmpfiles.d/openclaude-v5-selfhost.conf must declare: d /run/openclaude-v5-selfhost 0700 root root -"
    fi
  fi

  # 4. RuntimeDirectory=0700 on watch & remote-relay services
  local svc_path svc_name
  for svc_path in "$watch_svc" "$relay_svc"; do
    svc_name="$(basename "$svc_path")"
    if [[ ! -f "$svc_path" ]]; then
      fail "static: missing ${svc_path}"
    elif section_has_token "$svc_path" Service RuntimeDirectory "openclaude-v5-selfhost" \
      && section_has_token "$svc_path" Service RuntimeDirectoryMode "0700" \
      && section_has_token "$svc_path" Service RuntimeDirectoryPreserve "yes"; then
      pass "static: ${svc_name} declares RuntimeDirectory=openclaude-v5-selfhost (0700, preserve=yes)"
    else
      fail "static: ${svc_name} missing RuntimeDirectory=openclaude-v5-selfhost / RuntimeDirectoryMode=0700 / RuntimeDirectoryPreserve=yes"
    fi
  done
}

check_live_egress_units_and_socket() {
  local active_slot="" slot sock_state svc_state
  for slot in A B; do
    sock_state="$("$SYSTEMCTL_BIN" is-active "openclaude-v5-selfhost-egress@${slot}.socket" 2>/dev/null || true)"
    svc_state="$("$SYSTEMCTL_BIN" is-active "openclaude-v5-selfhost-egress@${slot}.service" 2>/dev/null || true)"
    if [[ "$sock_state" == "active" && "$svc_state" == "active" ]]; then
      active_slot="$slot"
      break
    fi
  done

  if [[ -n "$active_slot" ]]; then
    pass "live: openclaude-v5-selfhost-egress@${active_slot}.socket and .service are active"
  else
    fail "live: no active openclaude-v5-selfhost-egress@{A,B}.{socket,service} pair found"
  fi

  local ss_out
  ss_out="$("$SS_BIN" -Hltnp 'sport = :18892' 2>/dev/null || true)"
  if printf '%s\n' "$ss_out" | awk '$1 == "LISTEN" && index($4, "172.31.0.1:18892") > 0 { found = 1 } END { exit(found ? 0 : 1) }'; then
    pass "live: 172.31.0.1:18892 is actively listening"
  else
    fail "live: 172.31.0.1:18892 is not listening (ss output: ${ss_out:-<empty>})"
  fi
}

check_live_run_dir() {
  if [[ ! -d "$RUN_DIR" || -L "$RUN_DIR" ]]; then
    fail "live: runtime directory ${RUN_DIR} missing or is a symlink"
    return
  fi

  local mode owner
  mode="$(stat -c '%a' "$RUN_DIR" 2>/dev/null || true)"
  owner="$(stat -c '%U' "$RUN_DIR" 2>/dev/null || true)"
  if [[ "$mode" == "$EXPECT_MODE" && "$owner" == "$EXPECT_OWNER" ]]; then
    pass "live: ${RUN_DIR} exists with mode ${mode} owner ${owner}"
  else
    fail "live: ${RUN_DIR} has mode=${mode:-?} owner=${owner:-?} (expected mode=${EXPECT_MODE} owner=${EXPECT_OWNER})"
  fi
}

probe_18892_endpoint() {
  local path="$1" label="$2"
  local tmp_body http_code curl_rc=0
  tmp_body="$(mktemp)"
  http_code="$("$CURL_BIN" -sS --max-time "$CURL_TIMEOUT_SEC" -o "$tmp_body" -w '%{http_code}' "${EGRESS_BASE}${path}" 2>/dev/null)" || curl_rc=$?

  if [[ "$curl_rc" -ne 0 || -z "$http_code" || "$http_code" == "000" ]]; then
    fail "live: ${label} (${EGRESS_BASE}${path}) unreachable (curl_rc=${curl_rc}, http=${http_code:-000})"
    rm -f "$tmp_body"
    return 1
  fi

  local body
  body="$(cat "$tmp_body")"
  rm -f "$tmp_body"

  if [[ "$http_code" == "200" ]]; then
    pass "live: ${label} (${path}) reachable via 18892 (HTTP 200)"
    return 0
  fi

  if [[ "$http_code" == "401" ]] && printf '%s' "$body" | grep -q 'container identity verification failed'; then
    pass "live: ${label} (${path}) reachable via 18892 and enforcing container identity authority (HTTP 401)"
    return 0
  fi

  fail "live: ${label} (${path}) returned unexpected HTTP ${http_code} (body: ${body:0:160})"
  return 1
}

check_live_egress_and_authority() {
  local tmp_body http_code curl_rc=0
  tmp_body="$(mktemp)"
  http_code="$("$CURL_BIN" -sS --max-time "$CURL_TIMEOUT_SEC" -o "$tmp_body" -w '%{http_code}' "${EGRESS_BASE}/internal/v5/egress-health" 2>/dev/null)" || curl_rc=$?

  if [[ "$curl_rc" -ne 0 || "$http_code" != "200" ]]; then
    fail "live: egress-health (${EGRESS_BASE}/internal/v5/egress-health) failed (curl_rc=${curl_rc}, http=${http_code:-000})"
    rm -f "$tmp_body"
  else
    if python3 - "$tmp_body" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
ok = (
    data.get("ok") is True
    and data.get("role") == "egress"
    and data.get("listenMode") == "sd_activation"
    and isinstance(data.get("modelAuthority"), dict)
    and data["modelAuthority"].get("enforced") is True
    and "model_authority_v1-egress" in (data.get("capabilities") or [])
)
sys.exit(0 if ok else 1)
PY
    then
      pass "live: egress-health reports ok=true, listenMode=sd_activation, modelAuthority.enforced=true"
    else
      fail "live: egress-health JSON missing expected sd_activation / modelAuthority contract ($(head -c 200 "$tmp_body"))"
    fi
    rm -f "$tmp_body"
  fi

  # Real routed identity-authority + model-catalog endpoints through 18892 (never substituted with /healthz 200)
  probe_18892_endpoint "/internal/v3/model-catalog" "model-catalog" || true
  probe_18892_endpoint "/internal/v3/model-catalog-epoch" "model-catalog-epoch" || true
}

check_live_watch_and_journal() {
  local timer_state watch_state boot_guard_state hostnet_state
  timer_state="$("$SYSTEMCTL_BIN" is-active openclaude-v5-selfhost-watch.timer 2>/dev/null || true)"
  watch_state="$("$SYSTEMCTL_BIN" is-active openclaude-v5-selfhost-watch.service 2>/dev/null || true)"
  boot_guard_state="$("$SYSTEMCTL_BIN" is-active openclaude-v5-selfhost-boot-guard.service 2>/dev/null || true)"
  hostnet_state="$("$SYSTEMCTL_BIN" is-active openclaude-v5-selfhost-hostnet.service 2>/dev/null || true)"

  if [[ "$timer_state" == "active" && "$watch_state" != "failed" ]]; then
    pass "live: openclaude-v5-selfhost-watch.timer is active and watch.service is healthy (${watch_state:-inactive})"
  else
    fail "live: watch health unhealthy (timer=${timer_state:-unknown}, service=${watch_state:-unknown})"
  fi

  if [[ -f "${RUN_DIR}/watch-status" ]]; then
    if grep -q '^health=green$' "${RUN_DIR}/watch-status"; then
      pass "live: ${RUN_DIR}/watch-status reports health=green"
    else
      fail "live: ${RUN_DIR}/watch-status is not green ($(tr '\n' ' ' < "${RUN_DIR}/watch-status"))"
    fi
  fi

  if [[ "$boot_guard_state" == "active" && "$hostnet_state" == "active" ]]; then
    pass "live: boot-guard and hostnet oneshot units are active"
  else
    fail "live: boot units unhealthy (boot-guard=${boot_guard_state:-unknown}, hostnet=${hostnet_state:-unknown})"
  fi

  local journal_out cycle_hits
  if ! journal_out="$("$JOURNALCTL_BIN" -b -t systemd -p warning --no-pager 2>&1)"; then
    fail "live: journalctl boot check failed (${journal_out:0:160})"
  else
    cycle_hits="$(printf '%s\n' "$journal_out" | grep -iE 'ordering cycle|Breaking ordering cycle|deleted job' || true)"
    if [[ -z "$cycle_hits" ]]; then
      pass "live: journalctl -b has zero systemd ordering cycle / deleted job warnings"
    else
      fail "live: journalctl -b reported systemd ordering cycle / deleted job warnings: $(printf '%s' "$cycle_hits" | head -n 3 | tr '\n' ';')"
    fi
  fi
}

main() {
  if [[ "$RUN_STATIC" -eq 1 ]]; then
    check_static_templates
  fi
  if [[ "$RUN_LIVE" -eq 1 ]]; then
    check_live_egress_units_and_socket
    check_live_run_dir
    check_live_egress_and_authority
    check_live_watch_and_journal
  fi

  printf 'SUMMARY: pass=%d fail=%d\n' "$PASS_COUNT" "$FAIL_COUNT"
  if [[ "$FAIL_COUNT" -gt 0 ]]; then
    exit 1
  fi
}

main
