# shellcheck shell=bash
# V5 selfhost unchanged-source cutover skip helpers for egress and remote-relay.
#
# Safety contract (fail-closed — returns 1 on ANY ambiguity, error, or unmet guard):
# A slot flip for egress or remote-relay may be skipped ONLY when ALL 4 hold:
#   1. Exactly one accepting slot. A retiring peer requires a separate admission
#      proof (closed listener or non-accepting relay) and the v2 launch receipt.
#      Legacy unit is not active, target release has slot templates,
#      AND real-time health probe of the running slot passes.
#   2. Running slot's release hash (`/proc/$active_pid/cwd/.{egress,remote-relay}-hash`)
#      and target release's hash both exist, are valid 64-char hex sha256, and match.
#   3. `/etc/openclaude/commercial-v5-selfhost.env` mtime is strictly older than the
#      running slot unit's `ActiveEnterTimestamp`, or launch proof below.
#      A service excluding the platform mount ALWAYS requires a v2 launch proof.
#   4. Force-restart env (`OC_V5_FORCE_RESTART_EGRESS=1` / `OC_V5_FORCE_RESTART_RELAY=1`)
#      is not set, and we are not inside a saga rollback (`HOTCFG_SAGA_ROLLING_BACK=1`).

[[ -n "${__OC_V5_SELFHOST_SKIP_UNCHANGED_LOADED:-}" ]] && return 0
__OC_V5_SELFHOST_SKIP_UNCHANGED_LOADED=1

v5_skip_log() {
  if declare -F cutover_clog >/dev/null 2>&1; then
    cutover_clog "$*"
  elif declare -F remote_relay_log >/dev/null 2>&1; then
    remote_relay_log "$*"
  else
    printf '%s\n' "$*" >&2
  fi
}

v5_skip_resolve_target_release() {
  local raw="" resolved=""
  if [[ -n "${CAND_REL:-}" && ( -d "$CAND_REL" || -L "$CAND_REL" ) ]]; then
    raw="$CAND_REL"
  else
    raw="${MASTER_LIVE_LINK:-/opt/openclaude/openclaude-v5-selfhost-live}"
  fi
  [[ -n "$raw" ]] || return 1
  resolved="$(readlink -f -- "$raw" 2>/dev/null || true)"
  [[ -n "$resolved" && -d "$resolved" ]] || return 1
  printf '%s' "$resolved"
}

v5_skip_read_unit_main_pid() { # <unit>
  local unit="$1" pid=""
  pid="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  printf '%s' "$pid"
}

v5_skip_read_pid_cwd() { # <pid>
  local pid="$1" proc_root="${V5_SKIP_PROC_ROOT:-/proc}" cwd=""
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  cwd="$(readlink -f -- "${proc_root}/${pid}/cwd" 2>/dev/null || true)"
  [[ -n "$cwd" && -d "$cwd" ]] || return 1
  printf '%s' "$cwd"
}

v5_skip_read_hash_file() { # <release_dir> <hash_filename>
  local dir="$1" name="$2" file val=""
  file="${dir}/${name}"
  [[ -f "$file" && -r "$file" ]] || return 1
  val="$(tr -d '[:space:]' < "$file" 2>/dev/null || true)"
  [[ "$val" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$val"
}

v5_skip_parse_timestamp_epoch() { # <raw_systemd_timestamp>
  local raw="$1" epoch=""
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  [[ -n "$raw" && "$raw" != "n/a" && "$raw" != "0" ]] || return 1
  if [[ "$raw" =~ ^@([1-9][0-9]*)$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return 0
  fi
  if [[ "$raw" =~ ^[1-9][0-9]*$ ]]; then
    if (( ${#raw} > 12 )); then
      printf '%s' "$(( raw / 1000000 ))"
    else
      printf '%s' "$raw"
    fi
    return 0
  fi
  epoch="$(LC_ALL=C date -d "$raw" +%s 2>/dev/null || true)"
  [[ "$epoch" =~ ^[1-9][0-9]*$ ]] || return 1
  printf '%s' "$epoch"
}

v5_skip_env_mtime_older_than_unit() { # <unit> [env_file]
  local unit="$1" env_file="${2:-${V5_ENV:-/etc/openclaude/commercial-v5-selfhost.env}}"
  local env_mtime="" raw_ts="" active_enter=""
  [[ -f "$env_file" && -r "$env_file" ]] || return 1
  env_mtime="$(stat -Lc '%Y' -- "$env_file" 2>/dev/null || true)"
  [[ "$env_mtime" =~ ^[1-9][0-9]*$ ]] || return 1
  raw_ts="$(systemctl show -p ActiveEnterTimestamp --value "$unit" 2>/dev/null || true)"
  active_enter="$(v5_skip_parse_timestamp_epoch "$raw_ts")" || return 1
  (( env_mtime < active_enter ))
}

# A joint saga atomically rewrites the environment on *every* release. The
# app-container runtime mount isn't a relay or egress input. The platform mount can
# also be omitted ONLY when explicitly removed by systemd (v2). Leave image,
# credentials and all other bytes intact; reject ambiguous physical lines.
# Never export or log env contents. The stat suffix detects edits during start.
v5_relay_env_stamp() {
  local unit="${1:-}" version=v1 unset_keys
  if [[ -n "$unit" ]]; then
    unset_keys="$(systemctl show -p UnsetEnvironment --value "$unit" 2>/dev/null)" || return 1
    case "$unset_keys" in
      OC_PLATFORM_BUNDLE) version=v2 ;;
      "") ;;
      *) return 1 ;;
    esac
  fi
  python3 -IB - "${V5_ENV:-/etc/openclaude/commercial-v5-selfhost.env}" "$version" <<'PY'
import hashlib, os, re, sys
version = sys.argv[2]
with open(sys.argv[1], "rb") as f:
    st = os.fstat(f.fileno())
    raw = f.read()
    if os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
        sys.exit(1)
rows = raw.split(b"\n")
seen = set()
found = False
for idx, row in enumerate(rows):
    if not row:
        continue
    if row.endswith(b"\\") or b"\r" in row or b"\x00" in row:
        sys.exit(1)
    if row.startswith((b"#", b";")):
        continue
    key, sep, val = row.partition(b"=")
    if (not sep or not re.fullmatch(rb"[A-Za-z_][A-Za-z0-9_]*", key)
            or key in seen or val.lstrip().startswith((b'"', b"'"))):
        sys.exit(1)
    seen.add(key)
    if key == b"OC_RUNTIME_RELEASE":
        if not re.fullmatch(rb"/var/lib/openclaude-v5-selfhost/runtime-releases/rel-[0-9a-f]{12}", val):
            sys.exit(1)
        rows[idx] = key + b"="
        found = True
    elif key == b"OC_PLATFORM_BUNDLE" and version == "v2":
        if not re.fullmatch(rb"/var/lib/openclaude-v5-selfhost/platform/bundles/[0-9a-f]{12}", val):
            sys.exit(1)
        rows[idx] = key + b"="
if not found or (version == "v2" and b"OC_PLATFORM_BUNDLE" not in seen):
    sys.exit(1)
print(hashlib.sha256(b"\n".join(rows)).hexdigest(), st.st_dev, st.st_ino, st.st_ctime_ns, version)
PY
}

# systemctl show describes current policy, not necessarily the process that
# was launched. Check the actual invocation, without passing env bytes to bash.
v5_relay_platform_excluded() {
  local unit="$1" id="$2" pid
  pid="$(v5_skip_read_unit_main_pid "$unit")" || return 1
  python3 -IB - "${V5_SKIP_PROC_ROOT:-/proc}/$pid/environ" "$id" 2>/dev/null <<'PY' || return 1
import sys
with open(sys.argv[1], "rb") as f:
    entries = f.read().split(b"\0")
ids = [e for e in entries if e.startswith(b"INVOCATION_ID=")]
if (entries[-1] or ids != [b"INVOCATION_ID=" + sys.argv[2].encode()]
        or any(e.startswith(b"OC_PLATFORM_BUNDLE=") for e in entries)):
    sys.exit(1)
PY
  [[ "$(v5_skip_read_unit_main_pid "$unit")" == "$pid" &&
     "$(systemctl show -p InvocationID --value "$unit" 2>/dev/null)" == "$id" ]]
}

# One private, disposable receipt next to the state file. Write only after a
# verified inactive -> healthy transition with identical before/after stamps.
# A service restart (even a recycled PID) invalidates the systemd invocation.
v5_relay_env_proof() {
  local mode="$1" unit="$2" before="${3:-}" id stamp proof file tmp version
  [[ -n "${V5_REMOTE_RELAY_STATE_FILE:-}" ]] || return 1
  file="$V5_REMOTE_RELAY_STATE_FILE.env-proof"
  if [[ "$unit" == openclaude-v5-selfhost-egress@[AB].service ]]; then
    # Never overwrite the relay's running-generation proof.
    file="$V5_REMOTE_RELAY_STATE_FILE.egress-env-proof"
  fi
  id="$(systemctl show -p InvocationID --value "$unit" 2>/dev/null)" || return 1
  [[ "$id" =~ ^[a-f0-9]{32}$ && "$id" != 00000000000000000000000000000000 ]] || return 1
  stamp="$(v5_relay_env_stamp "$unit" 2>/dev/null)" || return 1
  [[ "${stamp%% *}" =~ ^[0-9a-f]{64}$ ]] || return 1
  version="${stamp##* }"
  if [[ "$version" == v2 ]]; then
    v5_relay_platform_excluded "$unit" "$id" || return 1
  elif [[ "$version" != v1 ]]; then
    return 1
  fi
  proof="$version $unit $id ${stamp%% *}"
  if [[ "$mode" == verify ]]; then
    [[ "$version" == "${3:-v1}" ]] || return 1
    [[ -f "$file" && ! -L "$file" ]] && cmp -s -- "$file" - <<<"$proof"
    return $?
  fi
  [[ "$mode" == record && "$stamp" == "$before" ]] || return 1
  tmp="$(mktemp "$file.tmp.XXXXXX")" || return 1
  if ! printf '%s\n' "$proof" >"$tmp" || ! mv -Tf -- "$tmp" "$file"; then
    rm -f -- "$tmp"
    return 1
  fi
}

v5_skip_probe_egress_health() { # <active_slot:A|B>
  local slot="$1" slot_port bind port body
  if [[ -n "${OC_V5_SKIP_EGRESS_HEALTH_CMD:-}" ]]; then
    "$OC_V5_SKIP_EGRESS_HEALTH_CMD" "$slot"
    return $?
  fi
  if [[ "$slot" == "A" ]]; then
    slot_port="${V5_EGRESS_SLOT_A_PORT:-18898}"
  else
    slot_port="${V5_EGRESS_SLOT_B_PORT:-18899}"
  fi
  body="$(curl -fsS --max-time 3 "http://127.0.0.1:${slot_port}/internal/v5/egress-slot-health" 2>/dev/null || true)"
  printf '%s\n' "$body" | jq -e --arg s "$slot" \
    '.ok == true and .slot == $s and .listenMode == "sd_activation"' >/dev/null 2>&1 || return 1

  bind="${V5_EGRESS_BIND:-172.31.0.1}"
  port="${V5_EGRESS_PORT:-18892}"
  body="$(curl -fsS --max-time 3 "http://${bind}:${port}/internal/v5/egress-health" 2>/dev/null || true)"
  printf '%s\n' "$body" | jq -e --arg s "$slot" \
    '.ok == true and .role == "egress" and .slot==$s and .listenMode=="sd_activation"' >/dev/null 2>&1 || return 1
}

v5_selfhost_should_skip_egress_flip() {
  if [[ "${OC_V5_FORCE_RESTART_EGRESS:-0}" == "1" ]]; then
    return 1
  fi
  # A rollback can retain an egress only when this same saga never flipped
  # it. Re-prove against the restored live release and restored env, not the
  # forward candidate. Never wait for or restart a still-draining peer.
  if [[ "${HOTCFG_SAGA_ROLLING_BACK:-0}" == "1" && "${SELFHOST_SHARE_DRAIN_EGRESS:-0}" != 1 ]]; then
    return 1
  fi

  local target_rel svc_tpl sock_tpl legacy_unit legacy_st
  target_rel="$(v5_skip_resolve_target_release)" || return 1
  svc_tpl="${V5_EGRESS_SLOT_SERVICE_TPL:-openclaude-v5-selfhost-egress@.service}"
  sock_tpl="${V5_EGRESS_SLOT_SOCKET_TPL:-openclaude-v5-selfhost-egress@.socket}"
  [[ -f "${target_rel}/deploy/v5-selfhost/${svc_tpl}" && -f "${target_rel}/deploy/v5-selfhost/${sock_tpl}" ]] || return 1

  legacy_unit="${V5_EGRESS_UNIT:-openclaude-v5-selfhost-egress.service}"
  legacy_st="$(systemctl is-active "$legacy_unit" 2>/dev/null || true)"
  [[ "$legacy_st" == inactive || "$legacy_st" == failed ]] || return 1

  local unit_a unit_b st_a st_b active_slot="" active_unit="" active_sock="" peer=""
  unit_a="${svc_tpl/@./@A.}"
  unit_b="${svc_tpl/@./@B.}"
  st_a="$(systemctl is-active "$unit_a" 2>/dev/null || true)"
  st_b="$(systemctl is-active "$unit_b" 2>/dev/null || true)"

  if [[ "$st_a" == "active" && ( "$st_b" == "inactive" || "$st_b" == "failed" ) ]]; then
    active_slot="A"
    active_unit="$unit_a"
    active_sock="${sock_tpl/@./@A.}"
  elif [[ "$st_b" == "active" && ( "$st_a" == "inactive" || "$st_a" == "failed" ) ]]; then
    active_slot="B"
    active_unit="$unit_b"
    active_sock="${sock_tpl/@./@B.}"
  elif [[ "${SELFHOST_SHARE_DRAIN_EGRESS:-0}" == 1 && "$st_a:$st_b" == active:deactivating ]]; then
    active_slot=A; active_unit="$unit_a"; active_sock="${sock_tpl/@./@A.}"
    peer="${sock_tpl/@./@B.}"
  elif [[ "${SELFHOST_SHARE_DRAIN_EGRESS:-0}" == 1 && "$st_a:$st_b" == deactivating:active ]]; then
    active_slot=B; active_unit="$unit_b"; active_sock="${sock_tpl/@./@B.}"
    peer="${sock_tpl/@./@A.}"
  else
    return 1
  fi

  if [[ -n "$peer" ]]; then
    [[ "$(selfhost_capacity_state "$peer")" == inactive ]] || return 1
  fi
  [[ "$(systemctl is-active "$active_sock" 2>/dev/null || true)" == "active" ]] || return 1

  v5_skip_probe_egress_health "$active_slot" || return 1

  local active_pid running_rel running_hash target_hash
  active_pid="$(v5_skip_read_unit_main_pid "$active_unit")" || return 1
  running_rel="$(v5_skip_read_pid_cwd "$active_pid")" || return 1
  running_hash="$(v5_skip_read_hash_file "$running_rel" ".egress-hash")" || return 1
  target_hash="$(v5_skip_read_hash_file "$target_rel" ".egress-hash")" || return 1
  [[ "$running_hash" == "$target_hash" ]] || return 1

  local policy_rc=0
  grep -Fxq 'UnsetEnvironment=OC_PLATFORM_BUNDLE' "$target_rel/deploy/v5-selfhost/$svc_tpl" || policy_rc=$?
  if [[ "$policy_rc" == 0 ]]; then
    v5_relay_env_proof verify "$active_unit" v2 || return 1
  else
    [[ "$policy_rc" == 1 && -z "$peer" ]] || return 1
    v5_skip_env_mtime_older_than_unit "$active_unit" "${V5_ENV:-/etc/openclaude/commercial-v5-selfhost.env}" || return 1
  fi
  [[ "$(v5_skip_read_unit_main_pid "$active_unit")" == "$active_pid" ]] || return 1

  v5_skip_log "  · egress: skip-unchanged reason=hash_match active_slot=${active_slot} hash=${running_hash:0:12} running_rel=$(basename -- "$running_rel") target_rel=$(basename -- "$target_rel")"
  return 0
}

v5_selfhost_should_skip_remote_relay_flip() {
  if [[ "${OC_V5_FORCE_RESTART_RELAY:-0}" == "1" ]]; then
    return 1
  fi
  if [[ "${HOTCFG_SAGA_ROLLING_BACK:-0}" == "1" ]]; then
    return 1
  fi

  local target_rel svc_tpl
  target_rel="$(v5_skip_resolve_target_release)" || return 1
  svc_tpl="${V5_REMOTE_RELAY_SLOT_TPL:-openclaude-v5-selfhost-remote-relay@.service}"
  [[ -f "${target_rel}/deploy/v5-selfhost/${svc_tpl}" ]] || return 1

  local unit_a unit_b st_a st_b active_slot="" active_unit="" sharing=0
  unit_a="${svc_tpl/@./@A.}"
  unit_b="${svc_tpl/@./@B.}"
  st_a="$(systemctl is-active "$unit_a" 2>/dev/null || true)"
  st_b="$(systemctl is-active "$unit_b" 2>/dev/null || true)"

  if [[ "$st_a" == "active" && ( "$st_b" == "inactive" || "$st_b" == "failed" ) ]]; then
    active_slot="A"
    active_unit="$unit_a"
  elif [[ "$st_b" == "active" && ( "$st_a" == "inactive" || "$st_a" == "failed" ) ]]; then
    active_slot="B"
    active_unit="$unit_b"
  elif [[ "${SELFHOST_SHARE_DRAIN_RELAY:-0}" == 1 && "$st_a:$st_b" == active:active ]]; then
    # Both processes may be live; only the symlink owner can accept. Never
    # choose by age. Recheck state.json, both health sockets and instance IDs.
    local rc=0
    selfhost_capacity_relay || rc=$?
    [[ "$rc" == 75 ]] || return 1
    active_slot="$(remote_relay_active_symlink_slot)" || return 1
    active_unit="$(remote_relay_slot_unit "$active_slot")" || return 1
    sharing=1
  else
    return 1
  fi

  local sym_slot=""
  if declare -F remote_relay_active_symlink_slot >/dev/null 2>&1; then
    sym_slot="$(remote_relay_active_symlink_slot || true)"
    [[ "$sym_slot" == "$active_slot" ]] || return 1
  fi

  if [[ -n "${OC_V5_SKIP_RELAY_HEALTH_CMD:-}" ]]; then
    "$OC_V5_SKIP_RELAY_HEALTH_CMD" "$active_slot" || return 1
  else
    declare -F remote_relay_probe_health >/dev/null 2>&1 || return 1
    remote_relay_probe_health "${V5_REMOTE_RELAY_ACTIVE_SOCK:-/run/openclaude-v5-selfhost/remote-relay-active.sock}" "$active_slot" >/dev/null 2>&1 || return 1
  fi

  local active_pid running_rel running_hash target_hash
  active_pid="$(v5_skip_read_unit_main_pid "$active_unit")" || return 1
  running_rel="$(v5_skip_read_pid_cwd "$active_pid")" || return 1
  running_hash="$(v5_skip_read_hash_file "$running_rel" ".remote-relay-hash")" || return 1
  target_hash="$(v5_skip_read_hash_file "$target_rel" ".remote-relay-hash")" || return 1
  [[ "$running_hash" == "$target_hash" ]] || return 1

  local policy_rc=0
  grep -Fxq 'UnsetEnvironment=OC_PLATFORM_BUNDLE' "${target_rel}/deploy/v5-selfhost/${svc_tpl}" || policy_rc=$?
  if [[ "$policy_rc" == 0 ]]; then
    v5_relay_env_proof verify "$active_unit" v2 || return 1
  elif [[ "$policy_rc" != 1 || "$sharing" == 1 ]]; then
    return 1
  elif ! v5_skip_env_mtime_older_than_unit "$active_unit" "${V5_ENV:-/etc/openclaude/commercial-v5-selfhost.env}"; then
    v5_relay_env_proof verify "$active_unit" v1 || return 1
  fi
  [[ "$(v5_skip_read_unit_main_pid "$active_unit")" == "$active_pid" ]] || return 1

  v5_skip_log "  · remote-relay: skip-unchanged reason=hash_match active_slot=${active_slot} hash=${running_hash:0:12} running_rel=$(basename -- "$running_rel") target_rel=$(basename -- "$target_rel")"
  return 0
}
