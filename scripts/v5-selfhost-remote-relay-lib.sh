# shellcheck shell=bash
# OCV5-855: V5 selfhost independent blue-green remote-relay orchestration library.
#
# Locked contract:
#   - Unit template : openclaude-v5-selfhost-remote-relay@.service (slot %i = A|B)
#   - Slot sockets  : /run/openclaude-v5-selfhost/remote-relay-{A,B}.sock
#   - Active symlink: /run/openclaude-v5-selfhost/remote-relay-active.sock -> remote-relay-{A,B}.sock
#   - State file    : /var/lib/openclaude-v5-selfhost/remote-relay-state.json
#   - Auth          : x-oc-egress-secret passed strictly via stdin `curl -K -` (never argv)
#   - Endpoints     : GET /healthz, POST /drain-begin, POST /drain

[[ -n "${__OC_SELFHOST_REMOTE_RELAY_LIB_LOADED:-}" ]] && return 0
__OC_SELFHOST_REMOTE_RELAY_LIB_LOADED=1

_v5_rr_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${_v5_rr_lib_dir}/lib/v5-selfhost-skip-unchanged.sh" ]]; then
  # shellcheck source=scripts/lib/v5-selfhost-skip-unchanged.sh
  source "${_v5_rr_lib_dir}/lib/v5-selfhost-skip-unchanged.sh"
fi

V5_REMOTE_RELAY_SLOT_TPL="${V5_REMOTE_RELAY_SLOT_TPL:-openclaude-v5-selfhost-remote-relay@.service}"
V5_REMOTE_RELAY_SOCK_PREFIX="${V5_REMOTE_RELAY_SOCK_PREFIX:-${OC_REMOTE_RELAY_SLOT_SOCK_PREFIX:-/run/openclaude-v5-selfhost/remote-relay}}"
V5_REMOTE_RELAY_ACTIVE_SOCK="${V5_REMOTE_RELAY_ACTIVE_SOCK:-${OC_REMOTE_RELAY_SOCKET:-/run/openclaude-v5-selfhost/remote-relay-active.sock}}"
V5_REMOTE_RELAY_STATE_FILE="${V5_REMOTE_RELAY_STATE_FILE:-${OC_REMOTE_RELAY_STATE_FILE:-/var/lib/openclaude-v5-selfhost/remote-relay-state.json}}"
V5_REMOTE_RELAY_LOG="${V5_REMOTE_RELAY_LOG:-/var/log/openclaude-v5-selfhost-remote-relay.log}"

remote_relay_log() {
  if declare -F cutover_clog >/dev/null 2>&1; then
    cutover_clog "$*"
  else
    printf '%s\n' "$*" >&2
  fi
}

remote_relay_valid_slot() { [[ "${1:-}" == "A" || "${1:-}" == "B" ]]; }

remote_relay_other_slot() {
  case "${1:-}" in
    A) printf 'B' ;;
    B) printf 'A' ;;
    *) return 1 ;;
  esac
}

remote_relay_slot_unit() { # <A|B>
  remote_relay_valid_slot "${1:-}" || return 1
  printf '%s' "${V5_REMOTE_RELAY_SLOT_TPL/@./@$1.}"
}

remote_relay_slot_sock() { # <A|B>
  remote_relay_valid_slot "${1:-}" || return 1
  printf '%s-%s.sock' "$V5_REMOTE_RELAY_SOCK_PREFIX" "$1"
}

remote_relay_slot_is_active() { # <A|B>
  local unit
  unit="$(remote_relay_slot_unit "${1:-}")" || return 1
  [[ "$(systemctl is-active "$unit" 2>/dev/null || true)" == "active" ]]
}

remote_relay_any_slot_active() {
  remote_relay_slot_is_active A || remote_relay_slot_is_active B
}

remote_relay_live_release_has_unit() {
  local live
  live="$(readlink -f -- "${MASTER_LIVE_LINK:-/opt/openclaude/openclaude-v5-selfhost-live}" 2>/dev/null || true)"
  [[ -n "$live" && -f "$live/deploy/v5-selfhost/$V5_REMOTE_RELAY_SLOT_TPL" ]]
}

# Atomically install remote-relay@.service template from <dir> (returns 0 on install, 2 if absent).
install_remote_relay_slot_unit_from() { # <src-dir>
  local dir="$1" src dst_dir tmp
  src="${dir}/${V5_REMOTE_RELAY_SLOT_TPL}"
  [[ -f "$src" ]] || return 2
  if [[ "${DRY:-0}" == 1 ]]; then
    remote_relay_log "  [dry-run] install $src → ${V5_SYSTEMD_DIR:-/etc/systemd/system}/${V5_REMOTE_RELAY_SLOT_TPL}"
    return 0
  fi
  dst_dir="${V5_SYSTEMD_DIR:-/etc/systemd/system}"
  mkdir -p -- "$dst_dir" || return 1
  tmp="$(mktemp "${dst_dir}/.${V5_REMOTE_RELAY_SLOT_TPL}.XXXXXX")" || return 1
  if ! cp -- "$src" "$tmp" || ! chmod 0644 "$tmp" || ! mv -Tf -- "$tmp" "${dst_dir}/${V5_REMOTE_RELAY_SLOT_TPL}"; then
    rm -f -- "$tmp"
    return 1
  fi
  return 0
}

remote_relay_read_egress_secret() {
  if declare -F selfhost_read_egress_secret >/dev/null 2>&1; then
    selfhost_read_egress_secret
    return $?
  fi
  if [[ -n "${OC_EGRESS_SECRET:-}" ]]; then
    printf '%s' "$OC_EGRESS_SECRET"
    return 0
  fi
  local env_file="${V5_ENV:-/etc/openclaude/commercial-v5-selfhost.env}"
  [[ -r "$env_file" ]] || return 1
  local line val
  line="$(grep -E '^OC_EGRESS_SECRET=' "$env_file" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 1
  val="${line#OC_EGRESS_SECRET=}"
  val="${val%\"}"; val="${val#\"}"
  val="${val%\'}"; val="${val#\'}"
  [[ -n "$val" ]] || return 1
  printf '%s' "$val"
}

remote_relay_recovery_pending() {
  local lock="${V5_DUAL_SLOT_RECOVERY_LOCK:-${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-}}" emergency="$V5_REMOTE_RELAY_STATE_FILE.recovery_required"
  [[ -e "$lock" || -L "$lock" || -e "$emergency" || -L "$emergency" || ${_RR_LOCK_FAILED:-0} == 1 ]]
}

remote_relay_mark_recovery() { # <reason> [detail]
  local reason="$1" detail="${2:-}" emergency="$V5_REMOTE_RELAY_STATE_FILE.recovery_required"
  local lock="${V5_DUAL_SLOT_RECOVERY_LOCK:-${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-}}"
  if declare -F selfhost_mark_dual_slot_recovery_required >/dev/null 2>&1 \
     && selfhost_mark_dual_slot_recovery_required "$reason" "$detail" \
     && [[ -z "$lock" || ( -s "$lock" && ! -L "$lock" ) ]]; then
    return 0
  fi
  # The shared lock may be unwritable. Never let that error change rc=79.
  # Leave a second, create-only fence next to relay state for a fresh process.
  _RR_LOCK_FAILED=1
  remote_relay_log "  ✗ recovery_required 共享锁未证实 ($reason)，保留现场，尝试备用锁 $emergency"
  if ! (set -C; printf '%s\n' "$reason" >"$emergency") \
     || ! remote_relay_fsync_path "$emergency" || ! remote_relay_fsync_path "$(dirname -- "$emergency")"; then
    remote_relay_log "  ✗ recovery_required 备用锁也未证实，必须人工隔离并核实路由"
  fi
  return 79
}

# B10: fsync a file or directory (uses fsync_path if available, else python3 os.fsync).
remote_relay_fsync_path() { # <path>
  local p="$1"
  if declare -F fsync_path >/dev/null 2>&1; then
    fsync_path "$p"
    return $?
  fi
  python3 -B - "$p" <<'PY'
import os, sys
p = sys.argv[1]
flags = os.O_RDONLY | (getattr(os, "O_DIRECTORY", 0) if os.path.isdir(p) else 0)
fd = os.open(p, flags)
try:
    os.fsync(fd)
finally:
    os.close(fd)
PY
}

# A reboot recreates active.sock but systemd necessarily assigns a new invocation.
# Only the lease worker may repair that identity, never a capacity probe or cutover.
# The lock check is observational: an open fd alone is not evidence of ownership.
remote_relay_boot_lock() {
  local fd="$1" file="$2"
  [[ -f "$file" && ! -L "$file" && "$file" -ef "/proc/$BASHPID/fd/$fd" ]] &&
    grep -Eq '^lock:[[:space:]]+[0-9]+: FLOCK +ADVISORY +WRITE .* 0 EOF$' "/proc/$BASHPID/fdinfo/$fd"
}

remote_relay_boot_epoch() { awk '$1=="btime"{print $2}' /proc/stat; }

remote_relay_boot_unit() {
  local unit data
  unit="$(remote_relay_slot_unit "$1")" || return 1
  data="$(systemctl show "$unit" -p Id -p LoadState -p ActiveState -p SubState \
    -p UnitFileState -p Job -p MainPID -p InvocationID)" || return 1
  jq -Rner --arg unit "$unit" --arg mode "$2" '
    [inputs | capture("^(?<key>[^=]+)=(?<value>.*)$")] | select(length==8) | from_entries |
    select(.Id==$unit and .LoadState=="loaded" and .Job=="") |
    if $mode=="owner" then
      select(.ActiveState=="active" and .SubState=="running" and .UnitFileState=="enabled" and
        (.MainPID|test("^[1-9][0-9]*$")) and (.InvocationID|test("^[0-9a-f]{32}$"))) |
      [.InvocationID,.MainPID] | @tsv
    else
      select(.ActiveState=="inactive" and .SubState=="dead" and .UnitFileState=="disabled" and
        .MainPID=="0" and .InvocationID=="") | "stopped"
    end' <<<"$data"
}

# Pin service, deployed release, link, sockets and the previous state inode. The
# second sample is taken after fsync of the new file, immediately before rename.
remote_relay_boot_proof() {
  local lock="${V5_DUAL_SLOT_RECOVERY_LOCK:-${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-/var/lib/openclaude-v5-selfhost/dual-slot-recovery-required.json}}"
  local state="$V5_REMOTE_RELAY_STATE_FILE" slot other sock path boot boot_id prior owner inst pid raw stamp routes
  [[ "${DRY:-0}" == 0 && ! -e "$lock" && ! -L "$lock" && -f "$state" && ! -L "$state" ]] || return 1
  remote_relay_boot_lock 212 "${WORKER_LOCK:-}" && remote_relay_boot_lock 8 "${LEASE_DEPLOY_LOCK:-}" || return 1
  remote_relay_live_release_has_unit || return 1
  boot="$(remote_relay_boot_epoch)" || return 1
  read -r boot_id </proc/sys/kernel/random/boot_id || return 1
  [[ "$boot" =~ ^[1-9][0-9]+$ && "$boot_id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 1
  # Legacy v1 state lacks bootId: require *both* last-write and metadata change
  # before kernel boot, as well as a genuine prior switch. Never repair same-boot drift.
  stamp="$(stat -c '%d:%i:%y:%z' -- "$state")" || return 1
  stat -c '%u %Y %Z %h' -- "$state" | awk -v uid="$EUID" -v b="$boot" \
    'NR==1 && $1==uid && $2<b && $3<b && $4==1 {valid=1} END {exit !(NR==1 && valid)}' || return 1
  slot="$(remote_relay_active_symlink_slot)" || return 1
  other="$(remote_relay_other_slot "$slot")" || return 1
  sock="$(remote_relay_slot_sock "$slot")" || return 1
  [[ -S "$sock" && ! -L "$sock" && "$V5_REMOTE_RELAY_ACTIVE_SOCK" -ef "$sock" ]] || return 1
  routes="$(stat -c '%d:%i:%z' -- "$sock" "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$MASTER_LIVE_LINK")" || return 1
  prior="$(jq -ser --arg s "$slot" --argjson b "$boot" --arg id "$boot_id" '
    select(length==1) | .[0] | select(.version==1 and .migrated==true and .activeSlot==$s and
      ((has("bootId")|not) or ((.bootId|test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")) and .bootId!=$id)) and
      (.switchedAt|fromdateiso8601)<$b and (.instanceId|test("^[0-9a-f]{32}$"))) | .instanceId
    ' "$state")" || return 1
  owner="$(remote_relay_boot_unit "$slot" owner)" || return 1
  remote_relay_boot_unit "$other" peer >/dev/null || return 1
  IFS=$'\t' read -r inst pid <<<"$owner" || return 1
  [[ "$prior" != "$inst" && "/proc/$pid/cwd" -ef "$MASTER_LIVE_LINK" ]] || return 1
  [[ -z "${OC_SELFHOST_REMOTE_RELAY_HTTP_CMD:-}" && -n "$(remote_relay_read_egress_secret)" ]] || return 1
  for path in "$sock" "$V5_REMOTE_RELAY_ACTIVE_SOCK"; do
    raw="$(remote_relay_http "$path" GET /healthz)" || return 1
    [[ "$raw" == 200$'\n'* ]] || return 1
    jq -se --arg s "$slot" --arg i "$inst" --argjson pid "$pid" '
      length == 1 and (.[0] | .ok==true and .role=="remote-relay" and .slot==$s and
        .pid==$pid and .instanceId==$i and .remoteRuntimeReady==true and .runtimeState=="ready" and
        .accepting==true and .draining==false)' <<<"${raw#*$'\n'}" >/dev/null || return 1
  done
  [[ ! -e "$lock" && ! -L "$lock" && "$(stat -c '%d:%i:%y:%z' -- "$state")" == "$stamp" ]] || return 1
  printf '%s %s %s %s %s %s\n' "$slot" "$inst" "$prior" "$pid" "$boot_id" "$stamp"
  [[ "$(stat -c '%d:%i:%z' -- "$sock" "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$MASTER_LIVE_LINK")" == "$routes" ]] || return 1
  printf '%s\n' "$routes"
}

remote_relay_recheck_boot_proof() {
  local current
  current="$(remote_relay_boot_proof)" || return 1
  [[ "$1" == "$current" ]]
}

remote_relay_reconcile_boot_identity() {
  local proof slot inst prior pid rest
  proof="$(remote_relay_boot_proof)" || return 79
  read -r slot inst prior pid rest <<<"$proof" || return 79
  remote_relay_write_state_atomic "$slot" "$inst" "$proof" || return 79
  remote_relay_log "remote-relay: verified post-boot identity slot=$slot pid=$pid previous=$prior current=$inst; routing unchanged"
}

# B10: Persistent active slot state file helpers (fsync temp file BEFORE rename + fsync dir AFTER).
remote_relay_write_state_atomic() { # <A|B> <instanceId> [frozen boot proof]
  local slot="$1" inst="$2" dir tmp json boot_id
  remote_relay_valid_slot "$slot" || return 1
  [[ -n "$inst" ]] || return 1
  read -r boot_id </proc/sys/kernel/random/boot_id || return 1
  json="$(jq -cn --arg s "$slot" --arg id "$inst" --arg boot "$boot_id" --arg at "$(date -u +%FT%TZ)" \
    '{version:1,migrated:true,activeSlot:$s,instanceId:$id,switchedAt:$at,bootId:$boot}')" || return 1
  dir="$(dirname -- "$V5_REMOTE_RELAY_STATE_FILE")"
  mkdir -p -- "$dir" || return 1
  tmp="$(mktemp "${V5_REMOTE_RELAY_STATE_FILE}.tmp.XXXXXX")" || return 1
  if ! printf '%s\n' "$json" >"$tmp" \
     || ! chmod 0644 "$tmp" \
     || ! remote_relay_fsync_path "$tmp" \
     || { [[ -n "${3:-}" ]] && ! remote_relay_recheck_boot_proof "$3"; } \
     || ! mv -Tf -- "$tmp" "$V5_REMOTE_RELAY_STATE_FILE" \
     || ! remote_relay_fsync_path "$dir"; then
    rm -f -- "$tmp"
    return 1
  fi
  return 0
}

remote_relay_restore_state_atomic() { # <existed:0|1> <prev_content>
  local existed="$1" content="$2" dir tmp
  dir="$(dirname -- "$V5_REMOTE_RELAY_STATE_FILE")"
  if [[ "$existed" != "1" ]]; then
    rm -f -- "$V5_REMOTE_RELAY_STATE_FILE" || return 1
    if [[ -d "$dir" ]]; then remote_relay_fsync_path "$dir" || return 1; fi
    return 0
  fi
  mkdir -p -- "$dir" || return 1
  tmp="$(mktemp "${V5_REMOTE_RELAY_STATE_FILE}.rb.XXXXXX")" || return 1
  if ! printf '%s\n' "$content" >"$tmp" \
     || ! chmod 0644 "$tmp" \
     || ! remote_relay_fsync_path "$tmp" \
     || ! mv -Tf -- "$tmp" "$V5_REMOTE_RELAY_STATE_FILE" \
     || ! remote_relay_fsync_path "$dir"; then
    rm -f -- "$tmp"
    return 1
  fi
}

remote_relay_read_state_slot() {
  [[ -r "$V5_REMOTE_RELAY_STATE_FILE" && ! -L "$V5_REMOTE_RELAY_STATE_FILE" ]] || return 1
  local s
  s="$(jq -r '.activeSlot // empty' "$V5_REMOTE_RELAY_STATE_FILE" 2>/dev/null || true)"
  remote_relay_valid_slot "$s" || return 1
  printf '%s' "$s"
}

remote_relay_link_matches() { # <slot> <raw link target>
  local sock
  sock="$(remote_relay_slot_sock "$1")" || return 1
  [[ ! -L "$sock" && ( "$2" == "$sock" || "$(dirname -- "$V5_REMOTE_RELAY_ACTIVE_SOCK")/$2" == "$sock" ) ]]
}

remote_relay_active_symlink_slot() {
  local target slot
  target="$(readlink -- "$V5_REMOTE_RELAY_ACTIVE_SOCK")" || return 1
  for slot in A B; do
    if remote_relay_link_matches "$slot" "$target"; then printf '%s' "$slot"; return 0; fi
  done
  return 1
}

# Prints "<http_code>\n<body>" on stdout. Never exposes secret in process argv.
remote_relay_http() { # <sock> <method> <path> [json_body]
  local sock="$1" method="$2" path="$3" body="${4:-}" secret tmp code cfg
  if [[ -n "${OC_SELFHOST_REMOTE_RELAY_HTTP_CMD:-}" ]]; then
    "$OC_SELFHOST_REMOTE_RELAY_HTTP_CMD" "$sock" "$method" "$path" "$body"
    return $?
  fi
  [[ -S "$sock" ]] || return 75
  secret="$(remote_relay_read_egress_secret || true)"
  tmp="$(mktemp)" || return 1
  local -a extra=()
  cfg=""
  if [[ -n "$secret" ]]; then
    local esc="${secret//\\/\\\\}"
    esc="${esc//\"/\\\"}"
    cfg+="header = \"x-oc-egress-secret: ${esc}\""$'\n'
  fi
  if [[ -n "$body" ]]; then
    cfg+='header = "Content-Type: application/json"'$'\n'
    extra+=(--data-raw "$body")
  fi
  code="$(printf '%s' "$cfg" | curl -sS --max-time "${OC_REMOTE_RELAY_HTTP_TIMEOUT_SEC:-5}" \
    --unix-socket "$sock" -K - -o "$tmp" -w '%{http_code}' \
    -X "$method" "${extra[@]}" "http://localhost${path}" 2>/dev/null || printf '000')"
  printf '%s\n' "$code"
  cat "$tmp" 2>/dev/null || true
  rm -f -- "$tmp"
}

# B6: Probes GET /healthz on <sock>:
#   - 0  : 200 + ok + role=="remote-relay" + remoteRuntimeReady + accepting (+ runtimeState!="disabled"/"error") -> prints instanceId
#   - 76 : 200 + ok + role=="remote-relay" + runtimeState=="disabled" + remoteRuntimeReady==false (intentionally disabled)
#   - 1  : 503 / runtimeState=="error" / timeout / invalid JSON (fail-closed)
remote_relay_probe_health() { # <sock> [expected_slot]
  local sock="$1" expected_slot="${2:-}" raw code body inst_id
  raw="$(remote_relay_http "$sock" GET /healthz 2>/dev/null)" || return 1
  code="${raw%%$'\n'*}"
  if [[ "$raw" == *$'\n'* ]]; then
    body="${raw#*$'\n'}"
  else
    body=""
  fi
  [[ "$code" == "200" && -n "$body" ]] || return 1
  if printf '%s\n' "$body" | jq -e --arg s "$expected_slot" \
    '.ok == true and .role == "remote-relay" and .runtimeState == "disabled" and .remoteRuntimeReady == false and ($s == "" or .slot == $s)' \
    >/dev/null 2>&1; then
    return 76
  fi
  if inst_id="$(jq -ser --arg s "$expected_slot" '
      select(length==1) | .[0] | select(.ok==true and .role=="remote-relay" and
        .remoteRuntimeReady==true and .accepting==true and .draining!=true and
        (.runtimeState // "ready")=="ready" and ($s=="" or .slot==$s)) |
      .instanceId | select(type=="string" and length>0)' <<<"$body" 2>/dev/null)"; then
    [[ -n "$inst_id" ]] || return 1
    printf '%s' "$inst_id"
    return 0
  fi
  return 1
}

# Checks if slot's /healthz explicitly reports draining==true (legitimate online self-drain).
remote_relay_slot_is_draining() { # <A|B>
  local slot="$1" sock raw code body
  sock="$(remote_relay_slot_sock "$slot")" || return 1
  raw="$(remote_relay_http "$sock" GET /healthz 2>/dev/null)" || return 1
  code="${raw%%$'\n'*}"
  if [[ "$raw" == *$'\n'* ]]; then body="${raw#*$'\n'}"; else body=""; fi
  [[ "$code" == "200" && -n "$body" ]] \
    && printf '%s\n' "$body" | jq -e '.ok == true and .role == "remote-relay" and .draining == true' >/dev/null 2>&1
}

remote_relay_drain_begin() { # <A|B> [exit_when_drained:true|false]
  local slot="$1" exit_flag="${2:-false}" sock payload raw code body
  sock="$(remote_relay_slot_sock "$slot")" || return 1
  if [[ "$exit_flag" == "true" ]]; then
    payload='{"exitWhenDrained":true}'
  else
    payload='{}'
  fi
  raw="$(remote_relay_http "$sock" POST /drain-begin "$payload" 2>/dev/null)" || return 1
  code="${raw%%$'\n'*}"
  if [[ "$raw" == *$'\n'* ]]; then body="${raw#*$'\n'}"; else body=""; fi
  [[ "$code" == "200" && -n "$body" ]] && printf '%s\n' "$body" | jq -e '.ok == true' >/dev/null 2>&1
}

remote_relay_reopen() { # <sock>
  local sock="$1" raw code body
  raw="$(remote_relay_http "$sock" POST /reopen '{}' 2>/dev/null)" || return 1
  code="${raw%%$'\n'*}"
  if [[ "$raw" == *$'\n'* ]]; then body="${raw#*$'\n'}"; else body=""; fi
  [[ "$code" == "200" && -n "$body" ]] \
    && printf '%s\n' "$body" | jq -e '.ok == true and .draining == false' >/dev/null 2>&1
}

remote_relay_drain_blocking() { # <sock> [release_idle_lanes:0|1]
  local sock="$1" release_idle="${2:-0}" payload='{}' raw code body
  if [[ "$release_idle" == "1" ]]; then
    payload='{"releaseIdleLanes":true,"keepClosedForRestart":true}'
  fi
  raw="$(OC_REMOTE_RELAY_HTTP_TIMEOUT_SEC="${OC_REMOTE_RELAY_DRAIN_HTTP_TIMEOUT_SEC:-630}" \
    remote_relay_http "$sock" POST /drain "$payload" 2>/dev/null)" || return 1
  code="${raw%%$'\n'*}"
  if [[ "$raw" == *$'\n'* ]]; then body="${raw#*$'\n'}"; else body=""; fi
  [[ "$code" == "200" && -n "$body" ]] && printf '%s\n' "$body" | jq -e '.ok == true and .drained == true' >/dev/null 2>&1
}

remote_relay_atomic_switch_symlink() { # <A|B>
  local target_slot="$1" target_sock active_dir link_target tmp
  remote_relay_valid_slot "$target_slot" || return 1
  target_sock="$(remote_relay_slot_sock "$target_slot")" || return 1
  active_dir="$(dirname -- "$V5_REMOTE_RELAY_ACTIVE_SOCK")"
  mkdir -p -- "$active_dir" || return 1
  if [[ "$(dirname -- "$target_sock")" == "$active_dir" ]]; then
    link_target="$(basename -- "$target_sock")"
  else
    link_target="$target_sock"
  fi
  tmp="${active_dir}/.$(basename -- "$V5_REMOTE_RELAY_ACTIVE_SOCK").tmp.$$.$RANDOM"
  rm -f -- "$tmp"
  ln -sfn -- "$link_target" "$tmp" || return 1
  mv -Tf -- "$tmp" "$V5_REMOTE_RELAY_ACTIVE_SOCK" || { rm -f -- "$tmp"; return 1; }
}

remote_relay_restore_symlink() { # <prev_link> (restore the exact previous target)
  local dir tmp
  dir="$(dirname -- "$V5_REMOTE_RELAY_ACTIVE_SOCK")" || return 1
  tmp="$dir/.relay.rb.$$.$RANDOM"
  ln -s -- "$1" "$tmp" || return 1
  mv -Tf -- "$tmp" "$V5_REMOTE_RELAY_ACTIVE_SOCK" || { rm -f -- "$tmp"; return 1; }
  remote_relay_fsync_path "$dir"
}

# A basename or an active systemd unit alone cannot identify the serving process.
# Pin the exact link and state across the active-route probe, including on restart.
remote_relay_attest_route() { # <slot> [previous link] [previous state]
  local slot="$1" link state inst live
  link="$(readlink -- "$V5_REMOTE_RELAY_ACTIVE_SOCK")" || return 1
  [[ "$link" == "${2-$link}" ]] && remote_relay_link_matches "$slot" "$link" || return 1
  [[ -f "$V5_REMOTE_RELAY_STATE_FILE" && ! -L "$V5_REMOTE_RELAY_STATE_FILE" ]] || return 1
  state="$(cat -- "$V5_REMOTE_RELAY_STATE_FILE")" || return 1
  [[ "$state" == "${3-$state}" ]] || return 1
  inst="$(jq -ser --arg s "$slot" 'select(length==1) | .[0] |
    select(.version==1 and .migrated==true and .activeSlot==$s) |
    .instanceId | select(type=="string" and length>0)' <<<"$state")" || return 1
  remote_relay_slot_is_active "$slot" || return 1
  live="$(remote_relay_probe_health "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$slot")" || return 1
  [[ -n "$inst" && "$live" == "$inst" && ! -L "$V5_REMOTE_RELAY_STATE_FILE" &&
     "$(readlink -- "$V5_REMOTE_RELAY_ACTIVE_SOCK")" == "$link" &&
     "$(cat -- "$V5_REMOTE_RELAY_STATE_FILE")" == "$state" ]] || return 1
  printf '%s' "$inst"
}

remote_relay_abort_switch() { # <old slot> <link> <state> <candidate unit>
  local old="$1" link="$2" state="$3" unit="$4"
  # No old owner (first migration), missing snapshot, failed rename or uncertain
  # fsync: do not remove the only possible route or disable either unit.
  if remote_relay_link_matches "$old" "$link" && [[ -n "$state" ]] \
     && remote_relay_restore_symlink "$link" \
     && remote_relay_restore_state_atomic 1 "$state" \
     && remote_relay_attest_route "$old" "$link" "$state" >/dev/null; then
    if systemctl disable "$unit" >/dev/null 2>&1; then
      remote_relay_stop_unit_verified "$unit" remote_relay_candidate_stop_failed || return 79
      return 1
    fi
  fi
  remote_relay_mark_recovery remote_relay_restore_unverified "old=${old:-none} candidate=$unit"
  return 79
}

remote_relay_proven_empty() {
  local s st sock
  [[ ! -e "$V5_REMOTE_RELAY_ACTIVE_SOCK" && ! -L "$V5_REMOTE_RELAY_ACTIVE_SOCK" &&
     ! -e "$V5_REMOTE_RELAY_STATE_FILE" && ! -L "$V5_REMOTE_RELAY_STATE_FILE" ]] || return 1
  for s in A B; do
    sock="$(remote_relay_slot_sock "$s")" || return 1
    [[ ! -e "$sock" && ! -L "$sock" ]] || return 1
    st="$(systemctl is-active "$(remote_relay_slot_unit "$s")" 2>/dev/null || true)"
    [[ "$st" == inactive || "$st" == failed ]] || return 1
  done
}

# Returns 0 (+ prints instanceId), 76 (intentionally disabled, immediate), or 1 (timeout/error).
remote_relay_wait_slot_ready() { # <A|B> [timeout_s]
  local slot="$1" timeout_s="${2:-${OC_REMOTE_RELAY_READY_TIMEOUT_SEC:-90}}"
  local poll_s="${OC_REMOTE_RELAY_READY_POLL_SEC:-1}" sock inst probe_rc started deadline
  remote_relay_valid_slot "$slot" || return 1
  [[ "$timeout_s" =~ ^[1-9][0-9]*$ ]] || timeout_s=90
  sock="$(remote_relay_slot_sock "$slot")" || return 1
  started=$SECONDS
  deadline=$((started + timeout_s))
  while :; do
    probe_rc=0
    inst="$(remote_relay_probe_health "$sock" "$slot" 2>/dev/null)" || probe_rc=$?
    if (( probe_rc == 0 )) && [[ -n "$inst" ]]; then
      printf '%s' "$inst"
      return 0
    fi
    if (( probe_rc == 76 )); then
      return 76
    fi
    if (( SECONDS >= deadline )); then
      remote_relay_log "  ✗ remote-relay slot ${slot} (${sock}) 在 ${timeout_s}s 内未就绪"
      return 1
    fi
    sleep "$poll_s"
  done
}

# Stop a remote-relay unit and prove it reached inactive|failed; otherwise persist
# recovery_required lock and return 79 (never swallow candidate/rollback stop errors).
remote_relay_stop_unit_verified() { # <unit> [reason_code]
  local unit="$1" reason_code="${2:-remote_relay_stop_failed}" post_st=""
  if ! systemctl stop "$unit"; then
    remote_relay_log "  ✗ 停用 ${unit} 失败 (${reason_code})"
    remote_relay_mark_recovery "$reason_code" "unit=${unit}"
    return 79
  fi
  post_st="$(systemctl is-active "$unit" 2>/dev/null || true)"
  if [[ "$post_st" != "inactive" && "$post_st" != "failed" ]]; then
    remote_relay_log "  ✗ 停用 ${unit} 后状态未证实停止 (state=${post_st:-<empty>})"
    remote_relay_mark_recovery "${reason_code}_unverified" "unit=${unit} state=${post_st:-empty}"
    return 79
  fi
  return 0
}

# B2: Rollback to older release without remote-relay@.service template (or first-migrate abort).
# Fail closed (recovery_required + rc=79) if ANY slot cannot be proven inactive|failed,
# fails to disable while enabled, or if active.sock / state.json still exists after cleanup.
remote_relay_stop_all_for_legacy_rollback() {
  local reason="${1:-live release 无独立中继模板}" s unit st en
  remote_relay_log "  remote-relay: ${reason} → 停止 A/B 槽并清理 active symlink 与 state 文件"
  for s in A B; do
    unit="$(remote_relay_slot_unit "$s")"
    st="$(systemctl is-active "$unit" 2>/dev/null || true)"
    if [[ "$st" != "inactive" && "$st" != "failed" ]]; then
      if [[ "$st" == "active" ]]; then
        remote_relay_drain_begin "$s" >/dev/null 2>&1 || true
      fi
      remote_relay_stop_unit_verified "$unit" "remote_relay_rollback_stop_failed" || return 79
    fi
    en="$(systemctl is-enabled "$unit" 2>/dev/null || true)"
    if [[ "$en" == "enabled" ]]; then
      if ! systemctl disable "$unit" >/dev/null 2>&1; then
        remote_relay_log "  ✗ 回滚取消自启 remote-relay 槽 ${s} (${unit}) 失败"
        remote_relay_mark_recovery "remote_relay_rollback_disable_failed" "unit=${unit}"
        return 79
      fi
    else
      systemctl disable "$unit" >/dev/null 2>&1 || true
    fi
  done
  rm -f -- "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$V5_REMOTE_RELAY_STATE_FILE" 2>/dev/null || true
  if [[ -e "$V5_REMOTE_RELAY_ACTIVE_SOCK" || -L "$V5_REMOTE_RELAY_ACTIVE_SOCK" || -e "$V5_REMOTE_RELAY_STATE_FILE" || -L "$V5_REMOTE_RELAY_STATE_FILE" ]]; then
    remote_relay_log "  ✗ 清理 remote-relay active symlink 或 state 文件失败，保留恢复锁"
    remote_relay_mark_recovery "remote_relay_rollback_cleanup_failed" "sock=${V5_REMOTE_RELAY_ACTIVE_SOCK} state=${V5_REMOTE_RELAY_STATE_FILE}"
    return 79
  fi
  return 0
}

remote_relay_effective_wait_deadline() {
  local default_wait="${OC_REMOTE_RELAY_DEACTIVATING_WAIT_SEC:-1900}"
  [[ "$default_wait" =~ ^[0-9]+$ ]] || default_wait=1900
  if [[ "${CUTOVER_RELAY_WAIT_DEADLINE:-}" =~ ^[0-9]+$ ]]; then
    printf '%s' "$CUTOVER_RELAY_WAIT_DEADLINE"
  elif [[ "${HOTCFG_SAGA_ROLLING_BACK:-0}" == "1" || "${CUTOVER_COMPENSATING:-0}" == "1" ]]; then
    # Compensation without an outer cutover deadline never grants a fresh 1900s wait.
    printf '%s' "$SECONDS"
  else
    printf '%s' "$((SECONDS + default_wait))"
  fi
}

remote_relay_slot_flip() {
  local cur="" target new_svc old_svc st prev_link="" new_inst="" active_inst="" wait_rc=0
  local prev_state_content="" is_compensating=0
  if remote_relay_recovery_pending; then return 79; fi

  if [[ "${HOTCFG_SAGA_ROLLING_BACK:-0}" == "1" || "${CUTOVER_COMPENSATING:-0}" == "1" ]]; then
    is_compensating=1
  fi
  if (( is_compensating == 1 )); then
    local from="${CUTOVER_RELAY_FLIPPED_FROM:-}" to="${CUTOVER_RELAY_FLIPPED_TO:-}" auth="" from_st
    # The flags disappear across process restarts and are set only after commit.
    if [[ -z "$from$to" ]] && remote_relay_proven_empty; then return 0; fi
    if ! auth="$(remote_relay_active_symlink_slot)" || ! remote_relay_attest_route "$auth" >/dev/null; then
      remote_relay_mark_recovery remote_relay_compensation_unverified "symlink=${auth:-unknown}"
      return 79
    fi
    if [[ -z "$from$to" || "$auth" == "$from" ]]; then return 0; fi
    if [[ "$to" != "$auth" ]] || { [[ "$from" != none ]] && ! remote_relay_valid_slot "$from"; }; then
      remote_relay_mark_recovery remote_relay_compensation_conflict "from=$from to=$to symlink=$auth"
      return 79
    fi
    if [[ "$from" == none ]]; then return 0; fi
    from_st="$(systemctl is-active "$(remote_relay_slot_unit "$from")" 2>/dev/null || true)"
    if [[ "$from_st" == deactivating ]] || { [[ "$from_st" == active ]] && remote_relay_slot_is_draining "$from"; }; then
      remote_relay_log "  · remote-relay: 补偿态保留已证真新槽 $to，旧槽 $from 正在排空"
      return 0
    fi
  fi

  if ! remote_relay_live_release_has_unit; then
    remote_relay_stop_all_for_legacy_rollback
    return $?
  fi

  # B3 + B9: If both A and B are active (either a prior slot still online self-draining a long
  # turn, or an interrupted previous flip), NEVER pick by timestamp!
  # Attest the authoritative slot via active.sock target + /healthz + persistent state.json.
  if remote_relay_slot_is_active A && remote_relay_slot_is_active B; then
    local auth_slot="" auth_inst="" other_slot="" other_svc=""
    if ! auth_slot="$(remote_relay_active_symlink_slot)" || ! auth_inst="$(remote_relay_attest_route "$auth_slot")"; then
      remote_relay_mark_recovery remote_relay_both_slots_ambiguous "symlink=${auth_slot:-unknown}"
      return 79
    fi
    other_slot="$(remote_relay_other_slot "$auth_slot")" || return 79
    other_svc="$(remote_relay_slot_unit "$other_slot")"
    if remote_relay_slot_is_draining "$other_slot"; then
      # B3: Legitimate retiring slot still finishing a long turn in online self-drain.
      # NEVER force-stop it; wait bounded by the shared cutover deadline before reusing the slot.
      local wait_poll="${OC_REMOTE_RELAY_DEACTIVATING_POLL_SEC:-2}"
      local wait_deadline rem_wait
      wait_deadline="$(remote_relay_effective_wait_deadline)"
      rem_wait=$((wait_deadline - SECONDS))
      (( rem_wait < 0 )) && rem_wait=0
      remote_relay_log "  remote-relay: 权威槽 ${auth_slot} 运行中，旧槽 ${other_slot} 正在在线排空长回合，有界等待其自退 (剩余预算 ${rem_wait}s)…"
      while remote_relay_slot_is_active "$other_slot"; do
        if (( SECONDS >= wait_deadline )); then
          remote_relay_log "  ✗ remote-relay 旧槽 ${other_slot} 在线排空超限 (剩余预算耗尽)，保留两槽运行不强杀"
          return 1
        fi
        sleep "$wait_poll"
      done
    else
      remote_relay_log "  remote-relay: A/B 同时 active，已证真权威槽为 ${auth_slot} (instanceId=${auth_inst})，先排空并停未完成槽 ${other_slot}"
      remote_relay_drain_begin "$other_slot" true >/dev/null 2>&1 || true
      if ! systemctl stop "$other_svc"; then
        remote_relay_mark_recovery "remote_relay_stop_orphan_slot_failed" "auth=${auth_slot} other=${other_slot}"
        return 79
      fi
    fi
    cur="$auth_slot"
    target="$other_slot"
  elif remote_relay_slot_is_active A; then
    cur=A; target=B
  elif remote_relay_slot_is_active B; then
    cur=B; target=A
  else
    cur=""; target=A
  fi

  new_svc="$(remote_relay_slot_unit "$target")"
  st="$(systemctl is-active "$new_svc" 2>/dev/null || true)"
  if [[ "$st" == "deactivating" ]]; then
    local wait_poll="${OC_REMOTE_RELAY_DEACTIVATING_POLL_SEC:-2}"
    local wait_deadline rem_wait
    wait_deadline="$(remote_relay_effective_wait_deadline)"
    rem_wait=$((wait_deadline - SECONDS))
    (( rem_wait < 0 )) && rem_wait=0
    remote_relay_log "  remote-relay: 目标槽 ${target} 仍在 deactivating，有界等待其退出 (剩余预算 ${rem_wait}s)…"
    while [[ "$(systemctl is-active "$new_svc" 2>/dev/null || true)" == "deactivating" ]]; do
      if (( SECONDS >= wait_deadline )); then
        remote_relay_log "  ✗ remote-relay 目标槽 ${target} deactivating 超时 (剩余预算耗尽)"
        return 1
      fi
      sleep "$wait_poll"
    done
  fi

  remote_relay_log "  remote-relay: 启动新槽 ${target} (${new_svc})${cur:+, 当前槽 ${cur}}"
  local relay_env_before=""
  if [[ "$st" == inactive ]] && declare -F v5_relay_env_stamp >/dev/null; then
    relay_env_before="$(v5_relay_env_stamp "$new_svc" 2>/dev/null)" || relay_env_before=""
  fi
  if ! systemctl start "$new_svc"; then
    [[ -r "$V5_REMOTE_RELAY_LOG" ]] && tail -n 40 "$V5_REMOTE_RELAY_LOG" >&2 || true
    remote_relay_stop_unit_verified "$new_svc" "remote_relay_candidate_stop_failed" || return 79
    return 1
  fi

  wait_rc=0
  new_inst="$(remote_relay_wait_slot_ready "$target")" || wait_rc=$?
  # B6: Handle intentionally-disabled (rc=76) distinctly from broken/error (rc=1)
  if (( wait_rc == 76 )); then
    remote_relay_stop_unit_verified "$new_svc" "remote_relay_candidate_stop_failed" || return 79
    if [[ -z "$cur" && ! -e "$V5_REMOTE_RELAY_STATE_FILE" ]]; then
      remote_relay_log "  · remote-relay 功能未启用（disabled），跳过中继切槽"
      return 0
    fi
    if [[ -n "$cur" ]]; then
      remote_relay_log "  remote-relay: 功能被禁用（disabled），先阻塞排空旧活跃槽 ${cur} 再停槽"
      if ! remote_relay_drain_blocking "$(remote_relay_slot_sock "$cur")" 1; then
        remote_relay_log "  ✗ remote-relay 禁用切出前排空旧槽 ${cur} 失败，保留旧槽运行"
        return 1
      fi
      old_svc="$(remote_relay_slot_unit "$cur")"
      remote_relay_stop_unit_verified "$old_svc" "remote_relay_disable_stop_old_failed" || return 79
      systemctl disable "$old_svc" >/dev/null 2>&1 || true
    fi
    rm -f -- "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$V5_REMOTE_RELAY_STATE_FILE"
    remote_relay_log "  · remote-relay 已排空旧槽并安全停用（disabled）"
    return 0
  fi
  if (( wait_rc != 0 )); then
    [[ -r "$V5_REMOTE_RELAY_LOG" ]] && tail -n 40 "$V5_REMOTE_RELAY_LOG" >&2 || true
    remote_relay_stop_unit_verified "$new_svc" "remote_relay_candidate_stop_failed" || return 79
    return 1
  fi

  # B10: Verify new slot is boot-enabled BEFORE committing active.sock, persisted state, or
  # disabling old slot! Failure here leaves cur untouched and returns non-zero (never swallowed).
  local new_enabled=""
  if ! systemctl enable "$new_svc" >/dev/null 2>&1; then
    remote_relay_log "  ✗ systemctl enable ${new_svc} 失败，中止切槽（旧槽 ${cur:-none} 保持不变）"
    remote_relay_stop_unit_verified "$new_svc" "remote_relay_candidate_stop_failed" || return 79
    return 1
  fi
  new_enabled="$(systemctl is-enabled "$new_svc" 2>/dev/null || true)"
  if [[ "$new_enabled" != "enabled" ]]; then
    remote_relay_log "  ✗ systemctl is-enabled ${new_svc} 返回 '${new_enabled:-<empty>}'（期望 enabled），中止切槽"
    systemctl disable "$new_svc" >/dev/null 2>&1 || true
    remote_relay_stop_unit_verified "$new_svc" "remote_relay_candidate_stop_failed" || return 79
    return 1
  fi

  prev_link="$(readlink -- "$V5_REMOTE_RELAY_ACTIVE_SOCK" 2>/dev/null)" || prev_link=""
  if [[ -f "$V5_REMOTE_RELAY_STATE_FILE" && -r "$V5_REMOTE_RELAY_STATE_FILE" && ! -L "$V5_REMOTE_RELAY_STATE_FILE" ]]; then
    prev_state_content="$(cat -- "$V5_REMOTE_RELAY_STATE_FILE")" || prev_state_content=""
  fi

  if ! remote_relay_atomic_switch_symlink "$target"; then
    remote_relay_abort_switch "$cur" "$prev_link" "$prev_state_content" "$new_svc"
    return $?
  fi
  if ! active_inst="$(remote_relay_probe_health "$V5_REMOTE_RELAY_ACTIVE_SOCK" "$target" 2>/dev/null)" || [[ "$active_inst" != "$new_inst" ]]; then
    remote_relay_log "  ✗ remote-relay active symlink 切向 ${target} 后探活失败或 instanceId 不一致 (want=${new_inst} got=${active_inst:-<none>})，原子回滚"
    remote_relay_abort_switch "$cur" "$prev_link" "$prev_state_content" "$new_svc"
    return $?
  fi
  # B10: Persist authoritative migrated/activeSlot state atomically (fsync file + dir) after verified probe.
  if ! remote_relay_write_state_atomic "$target" "$active_inst"; then
    remote_relay_log "  ✗ 持久化 ${V5_REMOTE_RELAY_STATE_FILE} 失败，原子回滚 active symlink"
    remote_relay_abort_switch "$cur" "$prev_link" "$prev_state_content" "$new_svc"
    return $?
  fi

  if (( is_compensating == 0 )); then
    CUTOVER_RELAY_FLIPPED_FROM="${cur:-none}"
    CUTOVER_RELAY_FLIPPED_TO="$target"
    export CUTOVER_RELAY_FLIPPED_FROM CUTOVER_RELAY_FLIPPED_TO
  fi

  if [[ -n "$relay_env_before" ]]; then
    v5_relay_env_proof record "$new_svc" "$relay_env_before" ||
      remote_relay_log "  · remote-relay: launch stamp unavailable; no proof-based reuse"
  fi

  if [[ -n "$cur" ]]; then
    old_svc="$(remote_relay_slot_unit "$cur")"
    # B3 + N1: Retire old slot via online self-drain (`exitWhenDrained: true`) WITHOUT issuing
    # a systemd stop job — old slot keeps live SSH turns running indefinitely past 30m if needed
    # and exits 0 cleanly once all in-flight RPCs, relays & PG journals finish, and NEVER blocks
    # candidate Master startup via systemd job ordering.
    remote_relay_log "  remote-relay: 新槽 ${target} 已启用并接管 active symlink，向旧槽 ${cur} 发在线排空自退 (/drain-begin exitWhenDrained=true) 并取消旧槽自启"
    if ! remote_relay_drain_begin "$cur" true; then
      remote_relay_log "  · 警告：向旧槽 ${cur} 发 /drain-begin 失败（可能已退出）"
    fi
    systemctl disable "$old_svc" >/dev/null 2>&1 || true
  fi
  remote_relay_log "  ✓ remote-relay: 切槽完成 ${cur:-none} -> ${target} (instanceId=${active_inst})"
  return 0
}

# 3-state probe of live dual-slot Master's remote-relay ownership:
#   external   -> HTTP 200 valid JSON with ok==true and remoteRelayExternal==true
#   in-process -> HTTP 404 (pre-readiness legacy) OR HTTP 200 valid JSON with ok==true
#                 and remoteRelayExternal explicitly false or null/absent
#   unknown    -> timeout/unreachable/non-200/invalid JSON/ok!=true/non-dual-slot
remote_relay_probe_old_master_mode() {
  declare -F selfhost_master_dual_slot_active >/dev/null 2>&1 || { printf 'unknown'; return 0; }
  selfhost_master_dual_slot_active || { printf 'unknown'; return 0; }
  local slot raw code body
  slot="$(selfhost_master_current_slot)" || { printf 'unknown'; return 0; }
  raw="$(selfhost_priv_control_call "$slot" GET /internal/v5/cutover-readiness 2>/dev/null || printf '000\n')"
  code="${raw%%$'\n'*}"
  if [[ "$raw" == *$'\n'* ]]; then body="${raw#*$'\n'}"; else body=""; fi
  if [[ "$code" == "404" ]]; then
    printf 'in-process'
    return 0
  fi
  if [[ "$code" == "200" && -n "$body" ]]; then
    if printf '%s\n' "$body" | jq -e '.ok == true and .remoteRelayExternal == true' >/dev/null 2>&1; then
      printf 'external'
      return 0
    fi
    if printf '%s\n' "$body" | jq -e '.ok == true and (.remoteRelayExternal == false or .remoteRelayExternal == null)' >/dev/null 2>&1; then
      printf 'in-process'
      return 0
    fi
  fi
  printf 'unknown'
  return 0
}

remote_relay_old_master_reports_external() {
  [[ "$(remote_relay_probe_old_master_mode)" == "external" ]]
}

# B2: Unified egress -> remote-relay -> Master orchestration covering:
#   1) Reverse rollback (target lacks remote-relay unit): blocking drain + releaseIdleLanes FIRST,
#      flip Master back (reopen external relay & verify on failure!), THEN stop relay (rc=79 on stop fail).
#   2) First migration (no active relay & old Master not external): fence+drain old in-process Master FIRST, start relay, THEN flip Master.
#   3) Steady-state blue-green: egress_slot_flip -> remote_relay_slot_flip -> selfhost_master_restart_or_flip.
selfhost_flip_egress_relay_and_master() {
  # From this point on, attest the activated (or restored) symlink, never
  # the early scheduling hint. A stale env override cannot choose the target.
  local CAND_REL=""
  if remote_relay_recovery_pending; then return 79; fi
  if declare -F v5_selfhost_should_skip_egress_flip >/dev/null 2>&1 \
     && v5_selfhost_should_skip_egress_flip; then
    :
  elif [[ "${SELFHOST_SHARE_DRAIN_EGRESS:-0}" == 1 ]]; then
    remote_relay_log "egress reuse proof changed after admission; refusing to disturb either slot"
    return 79
  else
    egress_slot_flip || return $?
  fi

  # Case 1: Reverse rollback to legacy release without independent remote-relay
  if ! remote_relay_live_release_has_unit; then
    local s m_rc=0
    local -a drained_slots=()
    _rollback_reopen_external() {
      local ds reopen_fail=0
      for ds in "${drained_slots[@]}"; do
        if ! remote_relay_reopen "$(remote_relay_slot_sock "$ds")"; then
          remote_relay_log "  ✗ 反向回滚中止后无法确认外部 remote-relay 槽 ${ds} 已 reopen"
          reopen_fail=1
        fi
      done
      if (( reopen_fail == 1 )); then
        remote_relay_mark_recovery "remote_relay_rollback_reopen_failed" "slots=${drained_slots[*]}"
        return 79
      fi
      return 0
    }
    for s in A B; do
      if remote_relay_slot_is_active "$s"; then
        remote_relay_log "  remote-relay: [反向回滚] 切回老 Master 前先对外部中继槽 ${s} 执行阻塞 /drain (releaseIdleLanes=true)"
        if ! remote_relay_drain_blocking "$(remote_relay_slot_sock "$s")" 1; then
          remote_relay_log "  ✗ 外部 remote-relay 槽 ${s} 阻塞排空失败，中止反向回滚（reopen 已关闭槽，不触碰 active.sock）"
          _rollback_reopen_external || return 79
          return 1
        fi
        drained_slots+=("$s")
      fi
    done
    selfhost_master_restart_or_flip || m_rc=$?
    if (( m_rc != 0 )); then
      if (( m_rc != 79 && ${#drained_slots[@]} > 0 )); then
        _rollback_reopen_external || return 79
      fi
      return "$m_rc"
    fi
    remote_relay_stop_all_for_legacy_rollback || return $?
    return 0
  fi

  # Case 2: First-time migration from in-process Master to external remote-relay.
  # In dual-slot mode, distinguish external / in-process / unknown via 3-state probe:
  #   - in-process -> enter Case 2 (even if an orphaned relay survived a prior aborted deploy)
  #   - external   -> proceed to Case 3 (steady-state blue-green)
  #   - unknown    -> fail closed (return 1 without touching active relay or old Master)
  local need_first_migrate=0 old_mode=""
  if declare -F selfhost_master_dual_slot_active >/dev/null 2>&1 && selfhost_master_dual_slot_active; then
    old_mode="$(remote_relay_probe_old_master_mode)"
    case "$old_mode" in
      in-process) need_first_migrate=1 ;;
      external) need_first_migrate=0 ;;
      *)
        remote_relay_log "  ✗ 无法判定现役 Master 的 remote-relay 模式 (mode=${old_mode})，fail-closed 中止切流（不触碰现役中继与旧 Master）"
        return 1
        ;;
    esac
  elif ! remote_relay_any_slot_active; then
    need_first_migrate=1
  fi
  if (( need_first_migrate == 1 )); then
    local is_dual=0 old_slot="" drain_sock="" fenced=0 drained_old=0 fence_rc=0 flip_rc=0 m_rc=0
    if declare -F selfhost_master_dual_slot_active >/dev/null 2>&1 && selfhost_master_dual_slot_active; then
      is_dual=1
      old_slot="$(selfhost_master_current_slot)"
      drain_sock="$(selfhost_master_slot_drain_sock "$old_slot")"
    elif declare -F selfhost_master_active_drain_sock >/dev/null 2>&1; then
      drain_sock="$(selfhost_master_active_drain_sock)"
    fi

    _first_migrate_abort() {
      local reopen_sock="$drain_sock"
      if (( drained_old == 1 )) && declare -F remote_v4_cutover_reopen >/dev/null 2>&1; then
        if ! OC_REMOTE_V4_DRAIN_SOCKET="$reopen_sock" remote_v4_cutover_reopen; then
          remote_relay_mark_recovery "first_migrate_reopen_failed" "old=${old_slot} sock=${reopen_sock}"
          return 79
        fi
      fi
      if (( is_dual == 1 && fenced == 1 )); then
        if ! selfhost_slot_unfence_and_verify "$old_slot"; then
          remote_relay_mark_recovery "first_migrate_unfence_failed" "old=${old_slot}"
          return 79
        fi
      fi
      return 1
    }

    _RR_FM_TORN_DOWN=0
    _RR_FM_IS_DUAL="$is_dual"
    _RR_FM_OLD_SLOT="$old_slot"
    _remote_relay_first_migrate_teardown_external() {
      if (( _RR_FM_TORN_DOWN == 1 )); then
        return 0
      fi
      if (( _RR_FM_IS_DUAL == 1 )); then
        local post_mode
        post_mode="$(remote_relay_probe_old_master_mode)"
        if [[ "$post_mode" != "in-process" ]]; then
          remote_relay_log "  ✗ [首次迁移中止] 现役 Master 模式非明确 in-process (mode=${post_mode})，禁止停用外部中继"
          remote_relay_mark_recovery "first_migrate_abort_master_mode_${post_mode}" "old=${_RR_FM_OLD_SLOT}"
          return 79
        fi
      fi
      local s st
      for s in A B; do
        st="$(systemctl is-active "$(remote_relay_slot_unit "$s")" 2>/dev/null || true)"
        case "$st" in
          inactive|failed) ;;
          active)
            remote_relay_log "  remote-relay: [首次迁移中止] 排空并回收未接管的外部中继槽 ${s}"
            if ! remote_relay_drain_blocking "$(remote_relay_slot_sock "$s")" 1; then
              remote_relay_log "  ✗ [首次迁移中止] 外部中继槽 ${s} 阻塞排空失败，禁止在外部中继有活跃任务时重开旧 Master"
              remote_relay_mark_recovery "first_migrate_abort_relay_drain_failed" "slot=${s}"
              return 79
            fi
            ;;
          *)
            remote_relay_log "  ✗ [首次迁移中止] 外部中继槽 ${s} 状态未知或未稳态 (state=${st:-<empty>})，禁止重开旧 Master"
            remote_relay_mark_recovery "first_migrate_abort_relay_state_unknown" "slot=${s} state=${st:-empty}"
            return 79
            ;;
        esac
      done
      remote_relay_stop_all_for_legacy_rollback "首次迁移中止" || return $?
      _RR_FM_TORN_DOWN=1
      return 0
    }

    remote_relay_log "  remote-relay: [首次迁移] 启动独立中继前，先对旧进程内 Master 开启 fence 并排空 remote-v4"
    if (( is_dual == 1 )); then
      selfhost_slot_set_fence "$old_slot" true || fence_rc=$?
      if (( fence_rc == 0 )); then
        fenced=1
      elif (( fence_rc == 75 )); then
        remote_relay_log "  · 旧 Master 槽 ${old_slot} 无 cutover-fence(404)，直接执行 remote_v4_cutover_drain"
      else
        fenced=1
        _first_migrate_abort
        return $?
      fi
    fi
    if declare -F remote_v4_cutover_drain >/dev/null 2>&1; then
      drained_old=1
      if ! OC_REMOTE_V4_DRAIN_SOCKET="$drain_sock" remote_v4_cutover_drain; then
        _first_migrate_abort
        return $?
      fi
    fi

    remote_relay_slot_flip || flip_rc=$?
    if (( flip_rc != 0 )); then
      if (( flip_rc == 79 )); then return 79; fi
      local ab_rc=0; _first_migrate_abort || ab_rc=$?
      if (( ab_rc == 79 )); then return 79; fi
      return "$flip_rc"
    fi

    local prev_pre_reopen_hook="${SELFHOST_PRE_REOPEN_OLD_HOOK:-}"
    SELFHOST_PRE_REOPEN_OLD_HOOK="_remote_relay_first_migrate_teardown_external"
    selfhost_master_restart_or_flip || m_rc=$?
    SELFHOST_PRE_REOPEN_OLD_HOOK="$prev_pre_reopen_hook"
    if (( m_rc != 0 )); then
      if (( m_rc == 79 )); then
        return 79
      fi
      # If inner selfhost_master_dual_slot_flip already invoked _remote_relay_first_migrate_teardown_external
      # (e.g. [2/5..3/5] abort or [4/5] verified rollback), it ALREADY drained+stopped the external relay
      # BEFORE verified reopen + unfence of old_slot. Only when Master failed BEFORE that hook (e.g. [1/5]
      # standby warm-up failure or non-dual-slot restart failure) do we tear down & reopen+unfence here.
      if (( _RR_FM_TORN_DOWN == 0 )); then
        _remote_relay_first_migrate_teardown_external || return $?
        local ab_rc=0; _first_migrate_abort || ab_rc=$?
        if (( ab_rc == 79 )); then return 79; fi
      fi
      return "$m_rc"
    fi
    return 0
  fi

  # Case 3: Steady-state blue-green (external remote-relay already active)
  if declare -F v5_selfhost_should_skip_remote_relay_flip >/dev/null 2>&1 \
     && v5_selfhost_should_skip_remote_relay_flip; then
    if [[ "${CUTOVER_COMPENSATING:-0}" == 1 || "${HOTCFG_SAGA_ROLLING_BACK:-0}" == 1 ]]; then
      local owner
      if ! owner="$(remote_relay_active_symlink_slot)" || ! remote_relay_attest_route "$owner" >/dev/null; then
        remote_relay_mark_recovery remote_relay_compensation_unverified "skip owner=${owner:-unknown}"
        return 79
      fi
    fi
  elif [[ "${SELFHOST_SHARE_DRAIN_RELAY:-0}" == 1 && "${HOTCFG_SAGA_ROLLING_BACK:-0}" != 1 ]]; then
    remote_relay_log "relay reuse proof changed after admission; refusing to disturb either slot"
    return 79
  else
    remote_relay_slot_flip || return $?
  fi
  selfhost_master_restart_or_flip
}

remote_relay_describe_topology() {
  local out="" s
  for s in A B; do
    remote_relay_slot_is_active "$s" && out="${out:+$out,}slot$s"
  done
  printf '%s' "${out:-none}"
}
