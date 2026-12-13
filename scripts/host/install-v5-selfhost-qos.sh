#!/usr/bin/env bash
# OCV5-931 Layer 1: Idempotent installer and verifier for host systemd control-plane QoS
# and cgroup v2 memory_recursiveprot ancestor-chain protection.
#
# Architectural boundaries & safety guarantees:
#   - Single-writer principle: ONLY manages `oc-host-cmd.slice` and dedicated
#     `*.d/10-v5-selfhost-qos.conf` drop-ins. NEVER writes or overwrites full
#     `/etc/systemd/system/*.service` unit files (those remain exclusively owned
#     by the release/deploy pipeline holding the deploy lock for a pinned SHA).
#   - Default mode is --dry-run (zero filesystem writes, zero systemctl calls).
#   - --apply installs persistent drop-ins atomically (mktemp + chmod 0644 + mv -Tf)
#     BEFORE cleaning runtime properties under /run/systemd/system.control.
#   - Verified-replacement cleanup: ONLY removes a `50-<Prop>.conf` runtime file
#     when `<Prop>` is in the managed QoS set AND the unit's installed persistent
#     `10-v5-selfhost-qos.conf` explicitly declares `<Prop>=`. Pre-existing runtime
#     properties without a persistent replacement (e.g. postgresql MemoryMax or
#     TasksMax) are preserved untouched.
#   - NEVER runs `systemctl revert` and NEVER restarts/stops/enables any service.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DEPLOY_DIR="${REPO_ROOT}/deploy/v5-selfhost"
QOS_SRC_DIR="${DEPLOY_DIR}/qos"
DROPIN_NAME="10-v5-selfhost-qos.conf"

MODE_DRY_RUN=0
MODE_APPLY=0
MODE_VERIFY=0
SYSTEMD_DIR="/etc/systemd/system"
RUNTIME_CONTROL_DIR="/run/systemd/system.control"
CGROUP_ROOT="/sys/fs/cgroup"
TSC_QUEUE_SCRIPT="/run/v5-tsc-queue.py"
SKIP_RELOAD=0

# Exact byte thresholds for cgroup v2 verification (1 MiB = 1048576, 1 GiB = 1073741824)
BYTES_64M=67108864
BYTES_128M=134217728
BYTES_256M=268435456
BYTES_512M=536870912
BYTES_768M=805306368
BYTES_1024M=1073741824
BYTES_1536M=1610612736
BYTES_2304M=2415919104
BYTES_5632M=5905580032
BYTES_7G=7516192768
BYTES_9G=9663676416

# Repo filename (git-safe, no backslashes) -> systemd unit name (with \x2d escapes).
# Single quotes keep \x2d strictly literal.
DROPIN_MAPPINGS=(
  'system.slice.conf|system.slice'
  'system-openclaude-v5-selfhost.slice.conf|system-openclaude\x2dv5\x2dselfhost.slice'
  'system-openclaude-v5-selfhost-egress.slice.conf|system-openclaude\x2dv5\x2dselfhost\x2degress.slice'
  'system-openclaude-v5-selfhost-remote-relay.slice.conf|system-openclaude\x2dv5\x2dselfhost\x2dremote\x2drelay.slice'
  'system-postgresql.slice.conf|system-postgresql.slice'
  'user.slice.conf|user.slice'
  'user-0.slice.conf|user-0.slice'
  'postgresql@16-main.service.conf|postgresql@16-main.service'
  'redis-server.service.conf|redis-server.service'
  'openclaude.service.conf|openclaude.service'
  'cloudflared-oc.service.conf|cloudflared-oc.service'
  'ssh.service.conf|ssh.service'
  'openclaude-v5-selfhost-frontdoor.service.conf|openclaude-v5-selfhost-frontdoor.service'
  'openclaude-v5-selfhost@.service.conf|openclaude-v5-selfhost@.service'
  'openclaude-v5-selfhost.service.conf|openclaude-v5-selfhost.service'
  'cloudflared-v5-selfhost.service.conf|cloudflared-v5-selfhost.service'
  'openclaude-v5-selfhost-egress@.service.conf|openclaude-v5-selfhost-egress@.service'
  'openclaude-v5-selfhost-remote-relay@.service.conf|openclaude-v5-selfhost-remote-relay@.service'
)

# Registered 2026-11-28 temporary --runtime migration ledger:
#   runtime_dir | persistent_unit | repo_dropin_file | prop_name | expected_legacy_value
# ONLY runtime drop-in files whose (dir, prop, value) EXACTLY match this ledger AND
# whose persistent 10-v5-selfhost-qos.conf declares `<prop>=` may be auto-removed.
# Any custom or stricter runtime cap (e.g. user-0.slice MemoryMax=4G or postgresql MemoryMax=4G)
# is preserved untouched with a warning so --apply can NEVER relax an existing tighter limit.
RUNTIME_MIGRATION_LEDGER=(
  'cloudflared-oc.service.d|cloudflared-oc.service|cloudflared-oc.service.conf|CPUWeight|500'
  'cloudflared-oc.service.d|cloudflared-oc.service|cloudflared-oc.service.conf|IOWeight|500'
  'cloudflared-v5-selfhost.service.d|cloudflared-v5-selfhost.service|cloudflared-v5-selfhost.service.conf|CPUWeight|1000'
  'cloudflared-v5-selfhost.service.d|cloudflared-v5-selfhost.service|cloudflared-v5-selfhost.service.conf|IOWeight|1000'
  'cloudflared-v5-selfhost.service.d|cloudflared-v5-selfhost.service|cloudflared-v5-selfhost.service.conf|MemoryLow|134217728'
  'openclaude-v5-selfhost-egress@A.service.d|openclaude-v5-selfhost-egress@.service|openclaude-v5-selfhost-egress@.service.conf|CPUWeight|500'
  'openclaude-v5-selfhost-egress@A.service.d|openclaude-v5-selfhost-egress@.service|openclaude-v5-selfhost-egress@.service.conf|IOWeight|500'
  'openclaude-v5-selfhost-egress@B.service.d|openclaude-v5-selfhost-egress@.service|openclaude-v5-selfhost-egress@.service.conf|CPUWeight|500'
  'openclaude-v5-selfhost-egress@B.service.d|openclaude-v5-selfhost-egress@.service|openclaude-v5-selfhost-egress@.service.conf|IOWeight|500'
  'openclaude-v5-selfhost-frontdoor.service.d|openclaude-v5-selfhost-frontdoor.service|openclaude-v5-selfhost-frontdoor.service.conf|CPUWeight|1000'
  'openclaude-v5-selfhost-frontdoor.service.d|openclaude-v5-selfhost-frontdoor.service|openclaude-v5-selfhost-frontdoor.service.conf|IOWeight|1000'
  'openclaude-v5-selfhost-frontdoor.service.d|openclaude-v5-selfhost-frontdoor.service|openclaude-v5-selfhost-frontdoor.service.conf|MemoryLow|134217728'
  'openclaude-v5-selfhost@A.service.d|openclaude-v5-selfhost@.service|openclaude-v5-selfhost@.service.conf|CPUWeight|1000'
  'openclaude-v5-selfhost@A.service.d|openclaude-v5-selfhost@.service|openclaude-v5-selfhost@.service.conf|IOWeight|1000'
  'openclaude-v5-selfhost@A.service.d|openclaude-v5-selfhost@.service|openclaude-v5-selfhost@.service.conf|MemoryLow|805306368'
  'openclaude-v5-selfhost@B.service.d|openclaude-v5-selfhost@.service|openclaude-v5-selfhost@.service.conf|CPUWeight|1000'
  'openclaude-v5-selfhost@B.service.d|openclaude-v5-selfhost@.service|openclaude-v5-selfhost@.service.conf|IOWeight|1000'
  'openclaude-v5-selfhost@B.service.d|openclaude-v5-selfhost@.service|openclaude-v5-selfhost@.service.conf|MemoryLow|805306368'
  'openclaude.service.d|openclaude.service|openclaude.service.conf|CPUWeight|500'
  'openclaude.service.d|openclaude.service|openclaude.service.conf|IOWeight|500'
  'openclaude.service.d|openclaude.service|openclaude.service.conf|MemoryLow|268435456'
  'postgresql@16-main.service.d|postgresql@16-main.service|postgresql@16-main.service.conf|CPUWeight|800'
  'postgresql@16-main.service.d|postgresql@16-main.service|postgresql@16-main.service.conf|IOWeight|800'
  'postgresql@16-main.service.d|postgresql@16-main.service|postgresql@16-main.service.conf|MemoryLow|1073741824'
  'redis-server.service.d|redis-server.service|redis-server.service.conf|CPUWeight|500'
  'redis-server.service.d|redis-server.service|redis-server.service.conf|IOWeight|500'
  'redis-server.service.d|redis-server.service|redis-server.service.conf|MemoryLow|134217728'
  'user-0.slice.d|user-0.slice|user-0.slice.conf|CPUWeight|10'
  'user-0.slice.d|user-0.slice|user-0.slice.conf|IOWeight|10'
)

MANAGED_RUNTIME_DIRS=(
  'cloudflared-oc.service.d'
  'cloudflared-v5-selfhost.service.d'
  'openclaude-v5-selfhost-egress@A.service.d'
  'openclaude-v5-selfhost-egress@B.service.d'
  'openclaude-v5-selfhost-frontdoor.service.d'
  'openclaude-v5-selfhost@A.service.d'
  'openclaude-v5-selfhost@B.service.d'
  'openclaude.service.d'
  'postgresql@16-main.service.d'
  'redis-server.service.d'
  'user-0.slice.d'
)

usage() {
  cat <<'EOF'
Usage: install-v5-selfhost-qos.sh [OPTIONS]

Modes (default: --dry-run):
  --dry-run                    Print planned changes without writing files or reloading systemd
  --apply                      Atomically install persistent QoS slice & drop-ins (never modifies .service units)
  --verify                     Verify persistent drop-ins, verified runtime cleanup, and cgroup v2 hierarchy

Options:
  --systemd-dir <dir>          Systemd persistent unit dir (default: /etc/systemd/system)
  --runtime-control-dir <dir>  Systemd runtime control dir (default: /run/systemd/system.control)
  --cgroup-root <dir>          cgroup v2 mount root (default: /sys/fs/cgroup)
  --tsc-queue-script <path>    Legacy tsc queue script path (default: /run/v5-tsc-queue.py)
  --skip-reload                Skip `systemctl daemon-reload` and live systemd inspection
  -h, --help                   Show this help
EOF
}

log() { printf '%s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 2; }

require_arg_value() {
  local flag="$1" val="${2:-}"
  [[ -n "$val" ]] || die "missing value for ${flag}"
}

parse_args() {
  while (( $# > 0 )); do
    case "$1" in
      --dry-run) MODE_DRY_RUN=1; shift ;;
      --apply) MODE_APPLY=1; shift ;;
      --verify) MODE_VERIFY=1; shift ;;
      --systemd-dir) require_arg_value "$1" "${2:-}"; SYSTEMD_DIR="$2"; shift 2 ;;
      --systemd-dir=*) SYSTEMD_DIR="${1#*=}"; require_arg_value "--systemd-dir" "$SYSTEMD_DIR"; shift ;;
      --runtime-control-dir) require_arg_value "$1" "${2:-}"; RUNTIME_CONTROL_DIR="$2"; shift 2 ;;
      --runtime-control-dir=*) RUNTIME_CONTROL_DIR="${1#*=}"; require_arg_value "--runtime-control-dir" "$RUNTIME_CONTROL_DIR"; shift ;;
      --cgroup-root) require_arg_value "$1" "${2:-}"; CGROUP_ROOT="$2"; shift 2 ;;
      --cgroup-root=*) CGROUP_ROOT="${1#*=}"; require_arg_value "--cgroup-root" "$CGROUP_ROOT"; shift ;;
      --tsc-queue-script) require_arg_value "$1" "${2:-}"; TSC_QUEUE_SCRIPT="$2"; shift 2 ;;
      --tsc-queue-script=*) TSC_QUEUE_SCRIPT="${1#*=}"; require_arg_value "--tsc-queue-script" "$TSC_QUEUE_SCRIPT"; shift ;;
      --skip-reload) SKIP_RELOAD=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1 (use --help)" ;;
    esac
  done

  if (( MODE_DRY_RUN == 1 && MODE_APPLY == 1 )); then
    die "--dry-run and --apply are mutually exclusive"
  fi
  if (( MODE_DRY_RUN == 0 && MODE_APPLY == 0 && MODE_VERIFY == 0 )); then
    MODE_DRY_RUN=1
  fi
}

file_mode_octal() {
  stat -c '%a' -- "$1" 2>/dev/null || true
}

atomic_install_file() { # <src> <dst>
  local src="$1" dst="$2" dst_dir base tmp
  [[ -f "$src" ]] || die "missing source file: ${src}"

  if [[ -f "$dst" ]] && cmp -s -- "$src" "$dst" && [[ "$(file_mode_octal "$dst")" == "644" ]]; then
    log "unchanged: ${dst}"
    return 0
  fi

  if (( MODE_APPLY == 0 )); then
    log "[dry-run] would install ${dst} (from ${src})"
    return 0
  fi

  dst_dir="$(dirname -- "$dst")"
  base="$(basename -- "$dst")"
  mkdir -p -- "$dst_dir" || die "failed to mkdir ${dst_dir}"
  tmp="$(mktemp "${dst_dir}/.${base}.tmp.XXXXXX")" || die "failed to mktemp in ${dst_dir}"
  if ! cp -- "$src" "$tmp" || ! chmod 0644 "$tmp" || ! mv -Tf -- "$tmp" "$dst"; then
    rm -f -- "$tmp"
    die "failed atomic install: ${dst}"
  fi
  log "installed: ${dst}"
}

install_persistent_qos_files() {
  atomic_install_file "${DEPLOY_DIR}/oc-host-cmd.slice" "${SYSTEMD_DIR}/oc-host-cmd.slice"

  local entry src_name unit_name
  for entry in "${DROPIN_MAPPINGS[@]}"; do
    src_name="${entry%%|*}"
    unit_name="${entry#*|}"
    atomic_install_file "${QOS_SRC_DIR}/${src_name}" "${SYSTEMD_DIR}/${unit_name}.d/${DROPIN_NAME}"
  done
}

# Check whether a managed runtime property `50-<Prop>.conf` has a verified persistent replacement.
# In --apply/--verify, checks the ACTUAL installed persistent drop-in on disk;
# in --dry-run, checks the installed drop-in or planned repo source drop-in.
prop_has_verified_replacement() { # <unit_name> <src_name> <prop> <allow_planned_src:0|1>
  local unit_name="$1" src_name="$2" prop="$3" allow_planned="${4:-0}"
  local installed="${SYSTEMD_DIR}/${unit_name}.d/${DROPIN_NAME}"
  local check_file=""

  if [[ -f "$installed" ]]; then
    check_file="$installed"
  elif (( allow_planned == 1 )) && [[ -f "${QOS_SRC_DIR}/${src_name}" ]]; then
    check_file="${QOS_SRC_DIR}/${src_name}"
  else
    return 1
  fi

  grep -Eq "^[[:space:]]*${prop}=" "$check_file"
}

# Extract single `<prop>=<val>` assignment from a runtime drop-in file.
# Returns 0 and prints value only when the file contains exactly ONE non-comment
# key=value assignment and its key equals `<prop>`.
read_single_runtime_prop_value() { # <file> <prop>
  local file="$1" prop="$2" line key val found=0
  [[ -r "$file" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line//$'\r'/}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# || "$line" =~ ^[[:space:]]*\[.*\][[:space:]]*$ ]] && continue
    if [[ "$line" =~ ^[[:space:]]*([A-Za-z0-9_]+)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      if [[ "$key" != "$prop" ]] || (( found == 1 )); then
        return 1
      fi
      found=1
    else
      return 1
    fi
  done <"$file"
  (( found == 1 )) || return 1
  printf '%s' "$val"
}

runtime_file_matches_ledger() { # <rt_dir> <fname> <allow_planned:0|1>
  local want_dir="$1" fname="$2" allow_planned="$3"
  local entry rt_dir unit_name src_name prop expected_val target got_val
  for entry in "${RUNTIME_MIGRATION_LEDGER[@]}"; do
    IFS='|' read -r rt_dir unit_name src_name prop expected_val <<<"$entry"
    [[ "$rt_dir" == "$want_dir" && "$fname" == "50-${prop}.conf" ]] || continue
    target="${RUNTIME_CONTROL_DIR}/${rt_dir}/${fname}"
    [[ -f "$target" ]] || return 1
    got_val="$(read_single_runtime_prop_value "$target" "$prop" || true)"
    [[ "$got_val" == "$expected_val" ]] || return 1
    prop_has_verified_replacement "$unit_name" "$src_name" "$prop" "$allow_planned"
    return $?
  done
  return 1
}

cleanup_runtime_dropins() {
  [[ -n "$RUNTIME_CONTROL_DIR" && "$RUNTIME_CONTROL_DIR" != "/" ]] \
    || die "refusing unsafe --runtime-control-dir: '${RUNTIME_CONTROL_DIR}'"

  local allow_planned=0
  (( MODE_APPLY == 0 )) && allow_planned=1

  local rt_dir dir f_entry base removed_any
  for rt_dir in "${MANAGED_RUNTIME_DIRS[@]}"; do
    dir="${RUNTIME_CONTROL_DIR}/${rt_dir}"
    [[ -d "$dir" ]] || continue

    removed_any=0
    local entry l_dir unit_name src_name prop expected_val target got_val
    for entry in "${RUNTIME_MIGRATION_LEDGER[@]}"; do
      IFS='|' read -r l_dir unit_name src_name prop expected_val <<<"$entry"
      [[ "$l_dir" == "$rt_dir" ]] || continue
      target="${dir}/50-${prop}.conf"
      [[ -e "$target" || -L "$target" ]] || continue

      got_val="$(read_single_runtime_prop_value "$target" "$prop" || true)"
      if [[ "$got_val" != "$expected_val" ]]; then
        warn "preserving custom/unmatched runtime override ${target} (got '${got_val:-<complex>}', ledger expects '${expected_val}')"
        continue
      fi

      if ! prop_has_verified_replacement "$unit_name" "$src_name" "$prop" "$allow_planned"; then
        warn "preserving runtime drop-in without verified persistent ${prop}= replacement: ${target}"
        continue
      fi

      removed_any=1
      if (( MODE_APPLY == 0 )); then
        log "[dry-run] would remove registered legacy runtime drop-in (${prop}=${expected_val} -> ${unit_name}.d/${DROPIN_NAME}): ${target}"
      else
        rm -f -- "$target" || die "failed to remove runtime QoS drop-in: ${target}"
        log "removed registered legacy runtime drop-in (${prop}=${expected_val} -> ${unit_name}.d/${DROPIN_NAME}): ${target}"
      fi
    done

    # Report any remaining custom/non-ledger runtime drop-ins in this managed directory
    shopt -s nullglob dotglob
    local has_remaining=0
    for f_entry in "${dir}"/*; do
      base="$(basename -- "$f_entry")"
      if (( MODE_APPLY == 0 )); then
        if ! runtime_file_matches_ledger "$rt_dir" "$base" 1; then
          has_remaining=1
          log "[dry-run] preserving non-ledger/custom runtime file: ${f_entry}"
        fi
      else
        has_remaining=1
        log "preserved non-ledger/custom runtime file: ${f_entry}"
      fi
    done
    shopt -u nullglob dotglob

    if (( MODE_APPLY == 0 )); then
      if (( removed_any == 1 && has_remaining == 0 )); then
        log "[dry-run] would rmdir empty runtime drop-in dir: ${dir}"
      fi
    else
      if rmdir -- "$dir" 2>/dev/null; then
        log "removed empty runtime drop-in dir: ${dir}"
      fi
    fi
  done
}

tsc_queue_service_state() {
  if ! command -v systemctl >/dev/null 2>&1; then
    printf 'unavailable'
    return 0
  fi
  local state
  state="$(systemctl is-active v5-selfhost-tsc-queue.service 2>/dev/null || true)"
  state="${state//$'\r'/}"
  state="${state//$'\n'/}"
  state="${state//[[:space:]]/}"
  if [[ -z "$state" ]]; then
    printf 'unknown'
    return 0
  fi
  printf '%s' "$state"
}

tsc_queue_service_confirmed_stopped() {
  [[ "$1" == "inactive" || "$1" == "failed" ]]
}

cleanup_tsc_queue_script() {
  [[ -e "$TSC_QUEUE_SCRIPT" || -L "$TSC_QUEUE_SCRIPT" ]] || return 0

  local state
  state="$(tsc_queue_service_state)"
  if ! tsc_queue_service_confirmed_stopped "$state"; then
    warn "v5-selfhost-tsc-queue.service state is '${state}' (not confirmed inactive/failed); leaving ${TSC_QUEUE_SCRIPT} untouched"
    return 0
  fi

  if (( MODE_APPLY == 0 )); then
    log "[dry-run] would remove legacy tsc queue script: ${TSC_QUEUE_SCRIPT}"
    return 0
  fi

  rm -f -- "$TSC_QUEUE_SCRIPT" || die "failed to remove ${TSC_QUEUE_SCRIPT}"
  log "removed legacy tsc queue script: ${TSC_QUEUE_SCRIPT}"
}

reload_systemd() {
  if (( SKIP_RELOAD == 1 )); then
    log "skip daemon-reload (--skip-reload)"
    return 0
  fi

  if (( MODE_APPLY == 0 )); then
    log "[dry-run] would run: systemctl daemon-reload"
    return 0
  fi

  command -v systemctl >/dev/null 2>&1 || die "systemctl not found (pass --skip-reload for offline runs)"
  systemctl daemon-reload || die "systemctl daemon-reload failed"
  log "reloaded systemd manager configuration (daemon-reload; no services restarted)"

  local u props
  for u in \
    'system.slice' \
    'system-openclaude\x2dv5\x2dselfhost.slice' \
    'system-postgresql.slice' \
    'user.slice' \
    'user-0.slice'; do
    props="$(systemctl show "$u" \
      -p CPUWeight -p IOWeight -p MemoryMin -p MemoryLow -p MemoryHigh -p MemoryMax \
      2>/dev/null | tr '\n' ' ' || true)"
    [[ -n "$props" ]] && log "systemd show ${u}: ${props}"
  done
}

# ── Verification helpers (decomposed by responsibility) ──────────────────

VERIFY_PASS=0
VERIFY_FAIL=0

v_ok() {
  VERIFY_PASS=$((VERIFY_PASS + 1))
  printf 'OK   - %s\n' "$*"
}

v_fail() {
  VERIFY_FAIL=$((VERIFY_FAIL + 1))
  printf 'FAIL - %s\n' "$*" >&2
}

read_cgroup_raw() {
  local p="$1" val
  [[ -r "$p" ]] || return 1
  IFS= read -r val <"$p" || return 1
  printf '%s' "$val"
}

is_uint() { [[ "${1:-}" =~ ^[0-9]+$ ]]; }
is_positive_uint() { [[ "${1:-}" =~ ^[0-9]+$ ]] && (( $1 > 0 )); }

verify_persistent_files() {
  local slice_src="${DEPLOY_DIR}/oc-host-cmd.slice"
  local slice_dst="${SYSTEMD_DIR}/oc-host-cmd.slice"
  if [[ -f "$slice_dst" ]] && cmp -s -- "$slice_src" "$slice_dst"; then
    v_ok "persistent slice matches repo: ${slice_dst}"
  else
    v_fail "persistent slice missing or drifted: ${slice_dst}"
  fi

  local entry src_name unit_name src_path dst_path
  for entry in "${DROPIN_MAPPINGS[@]}"; do
    src_name="${entry%%|*}"
    unit_name="${entry#*|}"
    src_path="${QOS_SRC_DIR}/${src_name}"
    dst_path="${SYSTEMD_DIR}/${unit_name}.d/${DROPIN_NAME}"
    if [[ -f "$dst_path" ]] && cmp -s -- "$src_path" "$dst_path"; then
      v_ok "persistent drop-in matches repo: ${unit_name}.d/${DROPIN_NAME}"
    else
      v_fail "persistent drop-in missing or drifted: ${dst_path}"
    fi
  done
}

verify_runtime_clean() {
  local entry rt_dir unit_name src_name prop expected_val rt_target got_val leftover=0
  for entry in "${RUNTIME_MIGRATION_LEDGER[@]}"; do
    IFS='|' read -r rt_dir unit_name src_name prop expected_val <<<"$entry"
    rt_target="${RUNTIME_CONTROL_DIR}/${rt_dir}/50-${prop}.conf"
    [[ -e "$rt_target" || -L "$rt_target" ]] || continue
    got_val="$(read_single_runtime_prop_value "$rt_target" "$prop" || true)"
    if [[ "$got_val" == "$expected_val" ]] && prop_has_verified_replacement "$unit_name" "$src_name" "$prop" 0; then
      v_fail "leftover registered legacy runtime QoS drop-in: ${rt_target} (${prop}=${expected_val})"
      leftover=1
    fi
  done
  if (( leftover == 0 )); then
    v_ok "no registered legacy runtime QoS drop-in files remaining under ${RUNTIME_CONTROL_DIR}"
  fi
}

verify_tsc_queue() {
  if [[ -e "$TSC_QUEUE_SCRIPT" || -L "$TSC_QUEUE_SCRIPT" ]]; then
    local tsc_state
    tsc_state="$(tsc_queue_service_state)"
    if tsc_queue_service_confirmed_stopped "$tsc_state"; then
      v_fail "legacy script still present while v5-selfhost-tsc-queue.service is ${tsc_state}: ${TSC_QUEUE_SCRIPT}"
    else
      warn "legacy ${TSC_QUEUE_SCRIPT} preserved (v5-selfhost-tsc-queue.service state='${tsc_state}')"
      v_ok "legacy tsc queue script preserved safely while service state='${tsc_state}'"
    fi
  else
    v_ok "legacy tsc queue script absent: ${TSC_QUEUE_SCRIPT}"
  fi
}

LEAF_LAST_MIN=0
LEAF_LAST_LOW=0
verify_active_leaf() { # <cg_dir> <label> <min_mem_min> <min_mem_low> <min_cpu>
  local cg_dir="$1" label="$2" want_min="$3" want_low="$4" want_cpu="$5"
  LEAF_LAST_MIN=0
  LEAF_LAST_LOW=0
  [[ -d "$cg_dir" ]] || return 0

  local got_min="" got_low="" got_cpu="" ok=1
  got_min="$(read_cgroup_raw "${cg_dir}/memory.min" || true)"
  got_low="$(read_cgroup_raw "${cg_dir}/memory.low" || true)"
  got_cpu="$(read_cgroup_raw "${cg_dir}/cpu.weight" || true)"

  is_uint "$got_min" && LEAF_LAST_MIN="$got_min"
  is_uint "$got_low" && LEAF_LAST_LOW="$got_low"

  if (( want_min > 0 )) && { ! is_positive_uint "$got_min" || (( got_min < want_min )); }; then ok=0; fi
  if (( want_low > 0 )) && { ! is_positive_uint "$got_low" || (( got_low < want_low )); }; then ok=0; fi
  if (( want_cpu > 0 )) && { ! is_positive_uint "$got_cpu" || (( got_cpu < want_cpu )); }; then ok=0; fi

  if (( ok == 1 )); then
    v_ok "active leaf ${label} meets thresholds (memory.min=${got_min:-0} memory.low=${got_low:-0} cpu.weight=${got_cpu:-0})"
  else
    v_fail "active leaf ${label} below threshold (got min='${got_min:-<missing>}' low='${got_low:-<missing>}' cpu='${got_cpu:-<missing>}', want min>=${want_min} low>=${want_low} cpu>=${want_cpu})"
  fi
}

# Populated by verify_cgroup_slices for verify_cgroup_leaves parent-sum assertions
CG_SYS_MIN="" CG_SYS_LOW="" CG_SYS_CPU=""
CG_MASTER_MIN="" CG_MASTER_LOW=""
CG_PG_MIN="" CG_PG_LOW=""
CG_EGRESS_LOW="" CG_RELAY_LOW=""

verify_cgroup_slices() {
  local sys_cg="${CGROUP_ROOT}/system.slice"
  local master_cg="${CGROUP_ROOT}/system.slice/system-openclaude\x2dv5\x2dselfhost.slice"
  local pg_cg="${CGROUP_ROOT}/system.slice/system-postgresql.slice"
  local egress_cg="${CGROUP_ROOT}/system.slice/system-openclaude\x2dv5\x2dselfhost\x2degress.slice"
  local relay_cg="${CGROUP_ROOT}/system.slice/system-openclaude\x2dv5\x2dselfhost\x2dremote\x2drelay.slice"
  local user_cg="${CGROUP_ROOT}/user.slice"
  local user0_cg="${CGROUP_ROOT}/user.slice/user-0.slice"

  CG_SYS_MIN="$(read_cgroup_raw "${sys_cg}/memory.min" || true)"
  CG_SYS_LOW="$(read_cgroup_raw "${sys_cg}/memory.low" || true)"
  CG_SYS_CPU="$(read_cgroup_raw "${sys_cg}/cpu.weight" || true)"

  if is_positive_uint "$CG_SYS_MIN" && (( CG_SYS_MIN >= BYTES_2304M )) \
     && is_positive_uint "$CG_SYS_LOW" && (( CG_SYS_LOW >= BYTES_5632M )) \
     && is_positive_uint "$CG_SYS_CPU" && (( CG_SYS_CPU >= 800 )); then
    v_ok "cgroup system.slice meets thresholds (memory.min=${CG_SYS_MIN} memory.low=${CG_SYS_LOW} cpu.weight=${CG_SYS_CPU})"
  else
    v_fail "cgroup system.slice below thresholds (got min='${CG_SYS_MIN:-<missing>}' low='${CG_SYS_LOW:-<missing>}' cpu='${CG_SYS_CPU:-<missing>}', want min>=${BYTES_2304M} low>=${BYTES_5632M} cpu>=800)"
  fi

  local master_cpu pg_cpu egress_cpu relay_cpu user_cpu user0_high user0_max user0_cpu
  CG_MASTER_MIN="$(read_cgroup_raw "${master_cg}/memory.min" || true)"
  CG_MASTER_LOW="$(read_cgroup_raw "${master_cg}/memory.low" || true)"
  master_cpu="$(read_cgroup_raw "${master_cg}/cpu.weight" || true)"
  if is_positive_uint "$CG_MASTER_MIN" && (( CG_MASTER_MIN >= BYTES_1024M )) \
     && is_positive_uint "$CG_MASTER_LOW" && (( CG_MASTER_LOW >= BYTES_1536M )) \
     && is_positive_uint "$master_cpu" && (( master_cpu >= 1000 )); then
    if is_positive_uint "$CG_SYS_MIN" && (( CG_SYS_MIN >= CG_MASTER_MIN )) \
       && is_positive_uint "$CG_SYS_LOW" && (( CG_SYS_LOW >= CG_MASTER_LOW )); then
      v_ok "cgroup system-openclaude\\x2dv5\\x2dselfhost.slice meets thresholds & ancestor chain"
    else
      v_fail "cgroup system-openclaude\\x2dv5\\x2dselfhost.slice truncated by system.slice ancestor (memory_recursiveprot)"
    fi
  else
    v_fail "cgroup system-openclaude\\x2dv5\\x2dselfhost.slice below thresholds (got min='${CG_MASTER_MIN:-<missing>}' low='${CG_MASTER_LOW:-<missing>}' cpu='${master_cpu:-<missing>}')"
  fi

  CG_PG_MIN="$(read_cgroup_raw "${pg_cg}/memory.min" || true)"
  CG_PG_LOW="$(read_cgroup_raw "${pg_cg}/memory.low" || true)"
  pg_cpu="$(read_cgroup_raw "${pg_cg}/cpu.weight" || true)"
  if is_positive_uint "$CG_PG_MIN" && (( CG_PG_MIN >= BYTES_1024M )) \
     && is_positive_uint "$CG_PG_LOW" && (( CG_PG_LOW >= BYTES_1536M )) \
     && is_positive_uint "$pg_cpu" && (( pg_cpu >= 800 )); then
    if is_positive_uint "$CG_SYS_MIN" && (( CG_SYS_MIN >= CG_PG_MIN )) \
       && is_positive_uint "$CG_SYS_LOW" && (( CG_SYS_LOW >= CG_PG_LOW )); then
      v_ok "cgroup system-postgresql.slice meets thresholds & ancestor chain"
    else
      v_fail "cgroup system-postgresql.slice truncated by system.slice ancestor (memory_recursiveprot)"
    fi
  else
    v_fail "cgroup system-postgresql.slice below thresholds (got min='${CG_PG_MIN:-<missing>}' low='${CG_PG_LOW:-<missing>}' cpu='${pg_cpu:-<missing>}')"
  fi

  user_cpu="$(read_cgroup_raw "${user_cg}/cpu.weight" || true)"
  if is_positive_uint "$user_cpu" && (( user_cpu <= 50 )); then
    v_ok "cgroup user.slice cpu.weight=${user_cpu} (<= 50)"
  else
    v_fail "cgroup user.slice cpu.weight invalid or > 50 ('${user_cpu:-<missing>}')"
  fi
  if is_positive_uint "$CG_SYS_CPU" && is_positive_uint "$user_cpu" && (( CG_SYS_CPU >= 8 * user_cpu )); then
    v_ok "cgroup CPU priority invariant: system.slice(${CG_SYS_CPU}) >= 8 * user.slice(${user_cpu})"
  else
    v_fail "cgroup CPU priority violated: system.slice('${CG_SYS_CPU:-<missing>}') < 8 * user.slice('${user_cpu:-<missing>}')"
  fi

  user0_high="$(read_cgroup_raw "${user0_cg}/memory.high" || true)"
  user0_max="$(read_cgroup_raw "${user0_cg}/memory.max" || true)"
  user0_cpu="$(read_cgroup_raw "${user0_cg}/cpu.weight" || true)"
  if is_positive_uint "$user0_high" && (( user0_high <= BYTES_7G )) \
     && is_positive_uint "$user0_max" && (( user0_max <= BYTES_9G )) \
     && is_positive_uint "$user0_cpu" && (( user0_cpu <= 20 )); then
    v_ok "cgroup user-0.slice bounded (memory.high=${user0_high} memory.max=${user0_max} cpu.weight=${user0_cpu})"
  else
    v_fail "cgroup user-0.slice unbounded or above caps (got high='${user0_high:-<missing>}' max='${user0_max:-<missing>}' cpu='${user0_cpu:-<missing>}')"
  fi

  CG_EGRESS_LOW=""
  if [[ -d "$egress_cg" ]]; then
    CG_EGRESS_LOW="$(read_cgroup_raw "${egress_cg}/memory.low" || true)"
    egress_cpu="$(read_cgroup_raw "${egress_cg}/cpu.weight" || true)"
    if is_positive_uint "$CG_EGRESS_LOW" && (( CG_EGRESS_LOW >= BYTES_512M )) && is_positive_uint "$egress_cpu" && (( egress_cpu >= 600 )); then
      v_ok "cgroup egress slice meets thresholds (memory.low=${CG_EGRESS_LOW} cpu.weight=${egress_cpu})"
    else
      v_fail "cgroup egress slice below thresholds (got low='${CG_EGRESS_LOW:-<missing>}' cpu='${egress_cpu:-<missing>}')"
    fi
  fi

  CG_RELAY_LOW=""
  if [[ -d "$relay_cg" ]]; then
    CG_RELAY_LOW="$(read_cgroup_raw "${relay_cg}/memory.low" || true)"
    relay_cpu="$(read_cgroup_raw "${relay_cg}/cpu.weight" || true)"
    if is_positive_uint "$CG_RELAY_LOW" && (( CG_RELAY_LOW >= BYTES_128M )) && is_positive_uint "$relay_cpu" && (( relay_cpu >= 500 )); then
      v_ok "cgroup remote-relay slice meets thresholds (memory.low=${CG_RELAY_LOW} cpu.weight=${relay_cpu})"
    else
      v_fail "cgroup remote-relay slice below thresholds (got low='${CG_RELAY_LOW:-<missing>}' cpu='${relay_cpu:-<missing>}')"
    fi
  fi
}

verify_cgroup_leaves() {
  local sys_cg="${CGROUP_ROOT}/system.slice"
  local master_cg="${sys_cg}/system-openclaude\x2dv5\x2dselfhost.slice"
  local pg_cg="${sys_cg}/system-postgresql.slice"
  local egress_cg="${sys_cg}/system-openclaude\x2dv5\x2dselfhost\x2degress.slice"
  local relay_cg="${sys_cg}/system-openclaude\x2dv5\x2dselfhost\x2dremote\x2drelay.slice"

  local sum_master_min=0 sum_master_low=0 slot
  for slot in A B; do
    if [[ -d "${master_cg}/openclaude-v5-selfhost@${slot}.service" ]]; then
      verify_active_leaf "${master_cg}/openclaude-v5-selfhost@${slot}.service" \
        "openclaude-v5-selfhost@${slot}.service" "$BYTES_512M" "$BYTES_768M" 1000
      sum_master_min=$((sum_master_min + LEAF_LAST_MIN))
      sum_master_low=$((sum_master_low + LEAF_LAST_LOW))
    fi
  done
  if (( sum_master_min > 0 || sum_master_low > 0 )); then
    if is_uint "$CG_MASTER_MIN" && is_uint "$CG_MASTER_LOW" \
       && (( CG_MASTER_MIN >= sum_master_min && CG_MASTER_LOW >= sum_master_low )); then
      v_ok "parent master slice covers sum of active master slots (min: ${CG_MASTER_MIN}>=${sum_master_min}, low: ${CG_MASTER_LOW}>=${sum_master_low})"
    else
      v_fail "parent master slice budget < sum of active master slots (parent min=${CG_MASTER_MIN:-0} low=${CG_MASTER_LOW:-0}, sum min=${sum_master_min} low=${sum_master_low})"
    fi
  fi

  if [[ -d "${pg_cg}/postgresql@16-main.service" ]]; then
    verify_active_leaf "${pg_cg}/postgresql@16-main.service" \
      "postgresql@16-main.service" "$BYTES_1024M" "$BYTES_1536M" 800
    if is_uint "$CG_PG_MIN" && is_uint "$CG_PG_LOW" \
       && (( CG_PG_MIN >= LEAF_LAST_MIN && CG_PG_LOW >= LEAF_LAST_LOW )); then
      v_ok "parent postgresql slice covers active postgresql@16-main.service"
    else
      v_fail "parent postgresql slice budget < active postgresql@16-main.service"
    fi
  fi

  local sum_egress_low=0
  for slot in A B; do
    if [[ -d "${egress_cg}/openclaude-v5-selfhost-egress@${slot}.service" ]]; then
      verify_active_leaf "${egress_cg}/openclaude-v5-selfhost-egress@${slot}.service" \
        "openclaude-v5-selfhost-egress@${slot}.service" 0 "$BYTES_256M" 600
      sum_egress_low=$((sum_egress_low + LEAF_LAST_LOW))
    fi
  done
  if (( sum_egress_low > 0 )); then
    if is_uint "$CG_EGRESS_LOW" && (( CG_EGRESS_LOW >= sum_egress_low )); then
      v_ok "parent egress slice covers sum of active egress slots"
    else
      v_fail "parent egress slice budget < sum of active egress slots"
    fi
  fi

  local sum_relay_low=0
  for slot in A B; do
    if [[ -d "${relay_cg}/openclaude-v5-selfhost-remote-relay@${slot}.service" ]]; then
      verify_active_leaf "${relay_cg}/openclaude-v5-selfhost-remote-relay@${slot}.service" \
        "openclaude-v5-selfhost-remote-relay@${slot}.service" 0 "$BYTES_64M" 500
      sum_relay_low=$((sum_relay_low + LEAF_LAST_LOW))
    fi
  done
  if (( sum_relay_low > 0 )); then
    if is_uint "$CG_RELAY_LOW" && (( CG_RELAY_LOW >= sum_relay_low )); then
      v_ok "parent remote-relay slice covers sum of active relay slots"
    else
      v_fail "parent remote-relay slice budget < sum of active relay slots"
    fi
  fi

  local sum_sys_leaf_min=0 sum_sys_leaf_low=0 leaf_spec leaf_unit leaf_wmin leaf_wlow leaf_wcpu
  for leaf_spec in \
    "openclaude-v5-selfhost.service|${BYTES_512M}|${BYTES_768M}|1000" \
    "openclaude-v5-selfhost-frontdoor.service|${BYTES_64M}|${BYTES_128M}|1000" \
    "cloudflared-v5-selfhost.service|${BYTES_64M}|${BYTES_128M}|1000" \
    "redis-server.service|0|${BYTES_128M}|500" \
    "openclaude.service|0|${BYTES_256M}|500" \
    "cloudflared-oc.service|0|${BYTES_64M}|500" \
    "ssh.service|0|${BYTES_64M}|800"; do
    IFS='|' read -r leaf_unit leaf_wmin leaf_wlow leaf_wcpu <<<"$leaf_spec"
    if [[ -d "${sys_cg}/${leaf_unit}" ]]; then
      verify_active_leaf "${sys_cg}/${leaf_unit}" "$leaf_unit" "$leaf_wmin" "$leaf_wlow" "$leaf_wcpu"
      sum_sys_leaf_min=$((sum_sys_leaf_min + LEAF_LAST_MIN))
      sum_sys_leaf_low=$((sum_sys_leaf_low + LEAF_LAST_LOW))
    fi
  done

  local sum_sys_children_min="$sum_sys_leaf_min" sum_sys_children_low="$sum_sys_leaf_low"
  # Reserve the local admin chat allowance even during a container roll when
  # the transient docker-<id>.scope is absent. Do not count unrelated Docker apps.
  sum_sys_children_low=$((sum_sys_children_low + BYTES_1024M))
  is_uint "$CG_MASTER_MIN" && sum_sys_children_min=$((sum_sys_children_min + CG_MASTER_MIN))
  is_uint "$CG_MASTER_LOW" && sum_sys_children_low=$((sum_sys_children_low + CG_MASTER_LOW))
  is_uint "$CG_PG_MIN" && sum_sys_children_min=$((sum_sys_children_min + CG_PG_MIN))
  is_uint "$CG_PG_LOW" && sum_sys_children_low=$((sum_sys_children_low + CG_PG_LOW))
  is_uint "$CG_EGRESS_LOW" && sum_sys_children_low=$((sum_sys_children_low + CG_EGRESS_LOW))
  is_uint "$CG_RELAY_LOW" && sum_sys_children_low=$((sum_sys_children_low + CG_RELAY_LOW))

  if is_uint "$CG_SYS_MIN" && is_uint "$CG_SYS_LOW" \
     && (( CG_SYS_MIN >= sum_sys_children_min && CG_SYS_LOW >= sum_sys_children_low )); then
    v_ok "system.slice budget covers sum of active children (min: ${CG_SYS_MIN}>=${sum_sys_children_min}, low: ${CG_SYS_LOW}>=${sum_sys_children_low})"
  else
    v_fail "system.slice budget < sum of active children (parent min=${CG_SYS_MIN:-0} low=${CG_SYS_LOW:-0}, children min=${sum_sys_children_min} low=${sum_sys_children_low})"
  fi
}

run_verify() {
  VERIFY_PASS=0
  VERIFY_FAIL=0
  verify_persistent_files
  verify_runtime_clean
  verify_tsc_queue
  verify_cgroup_slices
  verify_cgroup_leaves
  log "verify summary: passed=${VERIFY_PASS} failed=${VERIFY_FAIL}"
  (( VERIFY_FAIL == 0 ))
}

main() {
  parse_args "$@"

  if (( MODE_DRY_RUN == 1 || MODE_APPLY == 1 )); then
    install_persistent_qos_files
    cleanup_runtime_dropins
    cleanup_tsc_queue_script
    reload_systemd
  fi

  if (( MODE_VERIFY == 1 )); then
    run_verify
  fi
}

main "$@"
