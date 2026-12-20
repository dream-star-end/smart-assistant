# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (02-lease-and-maintenance.sh); do not execute directly.

# 普通 deploy/dist/rollback 的短维护窗。只把 restart 前“即时确认健康”的检查写进
# marker，部署前已坏/无法确认的项继续正常告警。schema=2 与 offline cutover 的
# schema=1 共用一把远端锁，但互不覆盖、互不清理。
PLANNED_MAINTENANCE_NONCE=""
PLANNED_MAINTENANCE_ACTIVE=0
DEPLOY_HOLDER_OWNED=0
# production-mutation lease 运行态(见 PRODUCTION_MUTATION_LOCK 注释)。
MUTATION_LEASE_PID=""       # 后台 ssh(远端持 flock)的本地 pid
MUTATION_LEASE_START=""     # /proc starttime，防 PID reuse / zombie 假活
MUTATION_LEASE_PGID=""      # 独立 PGID，outer 整组 STOP/KILL 不冻结 ssh client
MUTATION_LEASE_TTL_PID=""   # 早于远端 hard TTL 的本地 monotonic watchdog
MUTATION_LEASE_TTL_START=""
MUTATION_LEASE_TTL_PGID=""  # 独立 PGID，outer 整组 STOP/KILL 时 deadline 仍推进
MUTATION_LEASE_ACTIVE=0     # 1=已持有,cleanup 需释放
MUTATION_LEASE_BYPASSED=0   # 1=OC_V5_SKIP_MUTATION_LEASE 紧急旁路,活性断言直接放行
MUTATION_DEPLOY_ID=""       # 与 lease fencing meta 的 deploy_id 同值；不是 lane marker nonce
HOST_MAINT_DEPLOY_ID=""     # apt-daily 维护租约; cleanup / ExecStopPost 按此 id 恢复
MUTATION_HOLDER_IDENTITY=""
KNOWLEDGE_PLANET_VERIFY_HOLDER_OWNED=0
MUTATION_LANE_PID=""
MUTATION_LANE_START=""
MUTATION_LANE_PGID=""
MUTATION_LANE_ANCHOR_PID=""   # lane PGID 内独立 sentinel；leader 被 reap 后仍防 PGID reuse
MUTATION_LANE_ANCHOR_START=""
MUTATION_LANE_WATCH_PID=""
MUTATION_LANE_WATCH_START=""
MUTATION_LANE_WATCH_PGID=""
MUTATION_LANE_STATE_DIR=""
MUTATION_LANE_INFLIGHT_ACTIVE=0
MUTATION_LANE_INFLIGHT_NONCE=""

process_state_start() { # <pid> [state start] -> "state starttime"
  local raw="" rest output_state="${2:-}" output_start="${3:-}"
  # Only fixed internal caller locals are accepted, in a pair. Clear stale
  # outputs before any failed read; the single-argument stdout API is unchanged.
  if (( $# != 1 )); then
    [[ $# == 3 && "$output_state" == state && "$output_start" == start ]] || return 1
    printf -v "$output_state" '%s' ""
    printf -v "$output_start" '%s' ""
  fi
  # Kernel comm may contain spaces, parentheses or newlines. Read the whole
  # /proc/<pid>/stat record with pure Bash builtin (0 fork / 0 execve).
  if ! IFS= read -r -d '' raw 2>/dev/null <"/proc/$1/stat"; then
    [[ -n "$raw" ]] || return 1
  fi
  rest="${raw##*) }"
  set -- $rest
  [[ $# -ge 20 ]] || return 1
  if [[ -n "$output_state" ]]; then
    printf -v "$output_state" '%s' "$1"
    printf -v "$output_start" '%s' "${20}"
  else
    printf '%s %s\n' "$1" "${20}"
  fi
}

process_start_time() { # <pid>
  local state start
  process_state_start "$1" state start || return 1
  printf '%s\n' "$start"
}

same_live_process() { # <pid> <starttime>
  local state start
  process_state_start "$1" state start || return 1
  [[ "$state" != Z && "$state" != X && "$state" != x && "$start" == "$2" ]]
}

same_process_identity() { # <pid> <starttime>; zombies still anchor PID/PGID against reuse
  local state start
  process_state_start "$1" state start || return 1
  [[ "$start" == "$2" ]]
}

same_supervised_process() { # <pid> <starttime>; stopped supervisors are not healthy
  local state start
  process_state_start "$1" state start || return 1
  case "$state" in Z|X|x|T|t) return 1 ;; esac
  [[ "$start" == "$2" ]]
}

mutation_process_live() { # <role> <live|supervised> <pid> <starttime> [anchor-release-file]
  local role="$1" mode="$2" pid="$3" expected="$4" state="" start="" reason=""
  # Capture the SAME read which makes the fencing decision, before any cleanup
  # can kill a different supervisor and make it appear to be the original loss.
  if ! process_state_start "$pid" state start; then
    reason=proc-read-failed
  elif [[ "$start" != "$expected" ]]; then
    reason=start-mismatch
  else
    case "$state" in
      Z|X|x) reason=dead ;;
      T|t) [[ "$mode" == supervised ]] && reason=stopped ;;
    esac
  fi
  [[ -n "$reason" ]] || return 0
  # Preserve sentinel-first / release-file-second ordering at normal handoff.
  [[ "$role" == anchor && -n "${5:-}" && -e "$5" ]] && return 0
  # Only bounded, controlled identifiers; never argv, environment or credentials.
  printf 'MUTATION_PROCESS_LOST time=%s observer=%s role=%s mode=%s pid=%s expected_start=%s state=%s actual_start=%s reason=%s\n' \
    "$EPOCHREALTIME" "$BASHPID" "$role" "$mode" "$pid" "$expected" \
    "${state:-missing}" "${start:-missing}" "$reason" >&2
  return 1
}

terminate_exact_process() { # <pid> <starttime>; never signal a reused pid
  local pid="$1" start="$2" i
  [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 && -n "$start" ]] || return 0
  same_live_process "$pid" "$start" || return 0
  kill -TERM "$pid" 2>/dev/null || true
  for i in $(seq 1 20); do
    same_live_process "$pid" "$start" || return 0
    sleep 0.1
  done
  same_live_process "$pid" "$start" && kill -KILL "$pid" 2>/dev/null || true
}

process_group_has_live_members() { # <pgid>; zombies cannot execute mutations
  local pgid="$1" snapshot rc
  [[ "$pgid" =~ ^[0-9]+$ && "$pgid" -gt 1 ]] || return 1
  snapshot="$(ps -eo pgid=,stat= 2>/dev/null)" || {
    echo "FATAL:无法枚举 PGID=$pgid；保守裁决为仍有 live member" >&2
    return 0
  }
  if awk -v wanted="$pgid" '
    $1 == wanted && substr($2,1,1) != "Z" { found=1 }
    END { exit(found ? 0 : 1) }
  ' <<<"$snapshot"; then
    return 0
  else
    rc=$?
    [[ "$rc" == 1 ]] && return 1
    echo "FATAL:无法解析 PGID=$pgid 进程快照；保守裁决为仍有 live member" >&2
    return 0
  fi
}

process_group_has_live_members_except() { # <pgid> <allowed-pid>
  local pgid="$1" allowed="$2" snapshot rc
  [[ "$pgid" =~ ^[0-9]+$ && "$pgid" -gt 1 && "$allowed" =~ ^[0-9]+$ ]] || return 1
  snapshot="$(ps -eo pgid=,stat=,pid= 2>/dev/null)" || {
    echo "FATAL:无法枚举 PGID=$pgid descendants；保守裁决为仍有 live member" >&2
    return 0
  }
  if awk -v wanted="$pgid" -v allowed="$allowed" '
    $1 == wanted && $3 != allowed && substr($2,1,1) != "Z" { found=1 }
    END { exit(found ? 0 : 1) }
  ' <<<"$snapshot"; then
    return 0
  else
    rc=$?
    [[ "$rc" == 1 ]] && return 1
    echo "FATAL:无法解析 PGID=$pgid descendants 快照；保守裁决为仍有 live member" >&2
    return 0
  fi
}

process_group_has_live_members_except_two() { # <pgid> <allowed-pid-1> <allowed-pid-2>
  local pgid="$1" allowed1="$2" allowed2="$3" snapshot rc
  [[ "$pgid" =~ ^[0-9]+$ && "$pgid" -gt 1 \
    && "$allowed1" =~ ^[0-9]+$ && "$allowed2" =~ ^[0-9]+$ ]] || return 1
  snapshot="$(ps -eo pgid=,stat=,pid= 2>/dev/null)" || {
    echo "FATAL:无法枚举 PGID=$pgid descendants；保守裁决为仍有 live member" >&2
    return 0
  }
  if awk -v wanted="$pgid" -v allowed1="$allowed1" -v allowed2="$allowed2" '
    $1 == wanted && $3 != allowed1 && $3 != allowed2 && substr($2,1,1) != "Z" { found=1 }
    END { exit(found ? 0 : 1) }
  ' <<<"$snapshot"; then
    return 0
  else
    rc=$?
    [[ "$rc" == 1 ]] && return 1
    echo "FATAL:无法解析 PGID=$pgid descendants 快照；保守裁决为仍有 live member" >&2
    return 0
  fi
}

terminate_mutation_lane_group() { # <pgid>; safe only while lease is still live
  local pgid="$1" i
  [[ "$pgid" =~ ^[0-9]+$ && "$pgid" -gt 1 ]] || return 0
  kill -TERM -- "-$pgid" 2>/dev/null || true
  for i in $(seq 1 20); do
    process_group_has_live_members "$pgid" || return 0
    sleep 0.1
  done
  kill -KILL -- "-$pgid" 2>/dev/null || true
}

begin_planned_maintenance() { # <deploy|dist|rollback> <include-egress:0|1>
  local maintenance_mode="$1" include_egress="$2" target_commit nonce result healthy_checks
  target_commit="$(git -C "$REPO_ROOT" rev-parse HEAD)"
  nonce="$(openssl rand -hex 16)"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] begin planned-maintenance schema=2 mode=$maintenance_mode ttl<=180s checks=svc_v5,http_v5,public_route,turn_failures$([[ "$include_egress" == 1 ]] && printf ',svc_egress,http_egress')"
    PLANNED_MAINTENANCE_NONCE="$nonce"
    PLANNED_MAINTENANCE_ACTIVE=1
    return 0
  fi

  local bpm_rc=0
  result="$(ssh "$KL_HOST" bash -s -- \
      "$MAINTENANCE_MARKER" "$MAINTENANCE_LOCK" "$maintenance_mode" \
      "$target_commit" "$nonce" "$include_egress" "${ACTIVE_UNIT:-$V5_UNIT}" "${ACTIVE_PORT:-$V5_PORT}" "$CUTOVER_ROOT" "$CADDY_HTTP_PORT" \
      "$([[ "${OC_DEPLOY_ONTO_UNHEALTHY:-0}" == 1 ]] && echo 1 || echo 0)" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; lock="$2"; mode="$3"; target_commit="$4"; nonce="$5"; include_egress="$6"
v5_unit="$7"; v5_port="$8"; cutover_root="$9"; caddy_http_port="${10}"; onto_unhealthy="${11}"; ttl=180
[[ "$mode" =~ ^(deploy|dist|rollback)$ && "$target_commit" =~ ^[0-9a-f]{40}$ &&
   "$nonce" =~ ^[0-9a-f]{32}$ && "$include_egress" =~ ^[01]$ ]] || exit 2
[[ "$caddy_http_port" =~ ^[1-9][0-9]{0,4}$ ]] && (( caddy_http_port <= 65535 )) || exit 2
[[ "$onto_unhealthy" =~ ^[01]$ ]] || exit 2
mkdir -p -m 700 "$(dirname "$marker")"
touch "$lock"; chmod 600 "$lock"
exec 9>"$lock"; flock -x 9
now="$(date +%s)"
healthy=()
body=""
systemctl is-active --quiet "$v5_unit" 2>/dev/null && healthy+=(svc_v5)
body="$(curl -fsS --max-time 5 "http://127.0.0.1:${v5_port}/healthz" 2>/dev/null || true)"
jq -e '.ok == true and .channel == "v5"' <<<"$body" >/dev/null 2>&1 && healthy+=(http_v5)
body="$(curl -fsS --max-time 5 -H 'Host: claudeai.chat' "http://127.0.0.1:${caddy_http_port}/healthz" 2>/dev/null || true)"
jq -e '.ok == true and .channel == "v5"' <<<"$body" >/dev/null 2>&1 && healthy+=(public_route)
# turn_failures 是窗口聚合检查(v5-monitor.sh):部署窗内 turn 瞬断是预期行为,无条件静默。
healthy+=(turn_failures)
if [[ "$include_egress" == 1 ]]; then
  { systemctl is-active --quiet openclaude-v5-egress.service 2>/dev/null \
    || systemctl is-active --quiet openclaude-v5-egress@A.service 2>/dev/null \
    || systemctl is-active --quiet openclaude-v5-egress@B.service 2>/dev/null; } && healthy+=(svc_egress)
  body="$(curl -fsS --max-time 5 'http://172.31.0.1:18892/internal/v5/egress-health' 2>/dev/null || true)"
  jq -e '.ok == true and .role == "egress"' <<<"$body" >/dev/null 2>&1 && healthy+=(http_egress)
fi
is_healthy() {
  local wanted="$1" item
  for item in "${healthy[@]}"; do [[ "$item" == "$wanted" ]] && return 0; done
  return 1
}
if [[ -f "$marker" ]]; then
  schema="$(jq -r '.schema // empty' "$marker" 2>/dev/null || true)"
  if [[ "$schema" == 1 ]]; then
    old_nonce="$(jq -r '.nonce // empty' "$marker" 2>/dev/null || true)"
    manifest="$cutover_root/$old_nonce/manifest.json"
    trusted_schema1=0
    if [[ "$(stat -c '%U:%G' "$marker" 2>/dev/null || true)" == root:root &&
          "$(stat -c '%a' "$marker" 2>/dev/null || true)" == 600 &&
          "$old_nonce" =~ ^[0-9a-f]{32}$ && -f "$manifest" &&
          "$(stat -c '%U:%G' "$manifest" 2>/dev/null || true)" == root:root &&
          "$(stat -c '%a' "$manifest" 2>/dev/null || true)" == 600 ]] &&
       jq -e --arg host "$(hostname -f)" --arg nonce "$old_nonce" '
         .schema == 1 and .host == $host and .nonce == $nonce
       ' "$marker" >/dev/null 2>&1 &&
       jq -e --arg host "$(hostname -f)" --arg nonce "$old_nonce" '
         .schema == 1 and .host == $host and .nonce == $nonce
       ' "$manifest" >/dev/null 2>&1; then
      trusted_schema1=1
    fi
    if [[ "$trusted_schema1" == 1 ]] && jq -e --argjson now "$now" '
        (.deadline | type) == "number" and .deadline >= $now
      ' "$marker" >/dev/null 2>&1; then
      echo "CONFLICT:active trusted schema1 cutover marker exists" >&2
      exit 20
    fi
    if [[ "$trusted_schema1" == 1 ]] && jq -e --argjson now "$now" '
        (.deadline | type) == "number" and .deadline < $now
      ' "$marker" >/dev/null 2>&1 &&
       is_healthy svc_v5 && is_healthy http_v5 && is_healthy public_route; then
      rm -f "$marker"
      echo "STALE:safely cleared expired schema1 marker nonce=$old_nonce after full v5/public health" >&2
    else
      echo "SKIPPED:stale/untrusted schema1 marker preserved; deployment continues fail-open"
      exit 0
    fi
  elif [[ "$schema" == 2 ]]; then
    if jq -e --argjson now "$now" '
        .schema == 2 and (.deadline | type) == "number" and .deadline >= $now
      ' "$marker" >/dev/null 2>&1; then
      echo "CONFLICT:active schema2 deploy marker exists" >&2
      exit 20
    fi
  else
    echo "SKIPPED:unknown maintenance marker preserved; deployment continues fail-open"
    exit 0
  fi
fi
# 2026-07-26(审计 11)fail-closed 收紧。原语义:「没有任何健康检查通过 → SKIPPED,部署继续」。
# 注意 healthy 里 turn_failures 是**无条件**加入的,所以 `#healthy == 0` 其实永远不成立 ——
# 真正的洞是:svc_v5/http_v5 全挂时 healthy=(turn_failures),marker 照样 SET、部署照样往下叠。
# 「服务当前就是全挂的」是最不该盲目叠加新 release 的时刻:一旦叠上去,回退目标的健康性也
# 失去了基线,事后分不清是旧版本挂的还是新版本挂的。
# 判据:被替换的那一面(svc_v5 + http_v5)必须此刻健康,否则拒绝。
# 【绝不挡住恢复路径】① mode=rollback 永远放行 —— 在坏服务上回退正是救援本身;
#                    ② 冷启动/已知故障态可由操作者用 OC_DEPLOY_ONTO_UNHEALTHY=1 明示确认,
#                       该确认会写进 maintenance marker(onto_unhealthy=true)留痕。
missing_core=()
is_healthy svc_v5 || missing_core+=(svc_v5)
is_healthy http_v5 || missing_core+=(http_v5)
if (( ${#missing_core[@]} > 0 )) && [[ "$mode" != rollback && "$onto_unhealthy" != 1 ]]; then
  echo "UNHEALTHY:${missing_core[*]}" >&2
  exit 21
fi
if (( ${#healthy[@]} == 0 )); then
  echo "SKIPPED:no currently healthy checks"
  exit 0
fi

started_at="$(date +%s)"; deadline=$((started_at + ttl))
checks_json="$(printf '%s\n' "${healthy[@]}" | jq -R . | jq -s .)"
tmp="${marker}.tmp.$$"
jq -n --arg host "$(hostname -f)" --arg nonce "$nonce" --arg kind deploy \
  --arg mode "$mode" --arg target_commit "$target_commit" \
  --argjson started_at "$started_at" --argjson deadline "$deadline" \
  --argjson checks "$checks_json" \
  --argjson onto_unhealthy "$([[ ${#missing_core[@]} -gt 0 ]] && echo true || echo false)" \
  '{schema:2,host:$host,nonce:$nonce,kind:$kind,mode:$mode,target_commit:$target_commit,
    started_at:$started_at,deadline:$deadline,checks:$checks,onto_unhealthy:$onto_unhealthy}' >"$tmp"
chmod 600 "$tmp"; chown root:root "$tmp"; mv -f "$tmp" "$marker"
echo "SET:$nonce:${healthy[*]}"
REMOTE
  )" || bpm_rc=$?
  if [[ "$bpm_rc" == 21 ]]; then
    echo "✗ 拒绝在不健康的现网上叠加新 release(mode=$maintenance_mode):svc_v5/http_v5 此刻不健康。" >&2
    echo "  服务当前就是挂的 —— 叠上去以后连「回退目标是否健康」的基线都没有了,事后分不清是旧版本挂的还是新版本挂的。" >&2
    echo "  先查清现网为何不健康;若确认是预期冷启动/已知故障且就是要用部署来修:" >&2
    echo "    · 修的是刚上线的版本 → 用 scripts/deploy-v5.sh --rollback(rollback lane 永远放行)" >&2
    echo "    · 确实要在坏态上叠新版本 → OC_DEPLOY_ONTO_UNHEALTHY=1 明示确认(会写进 maintenance marker 留痕)" >&2
    return 1
  fi
  if [[ "$bpm_rc" != 0 ]]; then
    echo "✗ 无法开启 planned-maintenance；保留现有 marker，拒绝冒险覆盖" >&2
    return 1
  fi
  if [[ "$result" == SKIPPED:* ]]; then
    echo "  ⚠ planned-maintenance 未开启(${result#SKIPPED:});所有检查继续 fail-open 告警"
    return 0
  fi
  [[ "$result" == "SET:$nonce:"* ]] || { echo "✗ planned-maintenance 返回异常:$result" >&2; return 1; }
  PLANNED_MAINTENANCE_NONCE="$nonce"
  PLANNED_MAINTENANCE_ACTIVE=1
  healthy_checks="${result#SET:"$nonce":}"
  echo "  ✓ planned-maintenance 已开启(mode=$maintenance_mode,checks=$healthy_checks)"
}

end_planned_maintenance() {
  local nonce="$PLANNED_MAINTENANCE_NONCE" result
  [[ "$PLANNED_MAINTENANCE_ACTIVE" == 1 && -n "$nonce" ]] || return 0
  require_mutation_lease_for_compensation "planned-maintenance-cleanup" || exit 86
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] end planned-maintenance schema=2 nonce=$nonce(nonce-match)"
    PLANNED_MAINTENANCE_ACTIVE=0; PLANNED_MAINTENANCE_NONCE=""
    return 0
  fi
  if result="$(ssh "$KL_HOST" bash -s -- "$MAINTENANCE_MARKER" "$MAINTENANCE_LOCK" "$nonce" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; lock="$2"; nonce="$3"
mkdir -p -m 700 "$(dirname "$marker")"; touch "$lock"; chmod 600 "$lock"
exec 9>"$lock"; flock -x 9
if [[ -f "$marker" ]] && jq -e --arg nonce "$nonce" \
    '.schema == 2 and .nonce == $nonce' "$marker" >/dev/null 2>&1; then
  rm -f "$marker"; echo CLEARED
else
  echo PRESERVED
fi
REMOTE
  )"; then
    PLANNED_MAINTENANCE_ACTIVE=0; PLANNED_MAINTENANCE_NONCE=""
    [[ "$result" == CLEARED ]] && echo "  ✓ planned-maintenance 已清除" \
      || echo "  · planned-maintenance 已被替换/不存在，按 nonce 保留现场"
    return 0
  fi
  echo "⚠ planned-maintenance 清理失败；保留 active 供 EXIT 再试，marker 最迟按 TTL 失效" >&2
  return 1
}

cleanup_deploy_process() {
  local rc=$?
  trap - EXIT
  set +e
  if [[ -n "$MUTATION_LANE_PGID" ]] && {
      same_process_identity "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
        || same_process_identity "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START"
    }; then
    if mutation_lease_live; then
      terminate_mutation_lane_group "$MUTATION_LANE_PGID"
    else
      kill -KILL -- "-$MUTATION_LANE_PGID" 2>/dev/null || true
    fi
  fi
  if [[ -n "$MUTATION_LANE_PID" ]] \
      && ! same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START"; then
    wait "$MUTATION_LANE_PID" 2>/dev/null || true
  fi
  stop_mutation_lane_watchdog
  [[ -n "$MUTATION_LANE_STATE_DIR" ]] && rm -rf -- "$MUTATION_LANE_STATE_DIR"
  if declare -F unfence_cutover_slot_if_needed >/dev/null 2>&1 && mutation_lease_live; then
    unfence_cutover_slot_if_needed "" "" 0 >/dev/null 2>&1 || true
  fi
  if declare -F cleanup_uncommitted_gate_waivers >/dev/null 2>&1; then
    cleanup_uncommitted_gate_waivers "$rc" >/dev/null 2>&1 || true
  fi
  [[ -n "${CUTOVER_FENCE_STATE_FILE:-}" ]] && rm -f -- "$CUTOVER_FENCE_STATE_FILE"
  [[ -n "${WAIVER_COMMITTED_FILE:-}" ]] && rm -f -- "$WAIVER_COMMITTED_FILE"
  [[ -n "${WAIVER_REVOKED_FILE:-}" ]] && rm -f -- "$WAIVER_REVOKED_FILE"
  [[ -n "${WAIVER_TRACK_FILE:-}" ]] && rm -f -- "$WAIVER_TRACK_FILE"
  [[ "$PLANNED_MAINTENANCE_ACTIVE" == 1 ]] && end_planned_maintenance >/dev/null 2>&1
  # 释放远端 lease 先于本地 holder(锁序反向):kill 后台 ssh → 远端 flock 随通道关闭而释放。
  release_production_mutation_lease >/dev/null 2>&1
  cleanup_private_box_preparation
  [[ "$DEPLOY_HOLDER_OWNED" == 1 ]] && rm -f "${DEPLOY_LOCK}.holder"
  [[ "$KNOWLEDGE_PLANET_VERIFY_HOLDER_OWNED" == 1 ]] \
    && rm -f "${KNOWLEDGE_PLANET_VERIFY_LOCK}.holder"
  # Restore apt-daily timers even on abnormal EXIT (OCV5-117). Idempotent; no-op
  # without a matching maint-suspended.json. set +e is already on.
  host_maint_restore_owned "${HOST_MAINT_DEPLOY_ID:-}"
  deploy_ssh_mux_cleanup >/dev/null 2>&1 || true
  exit "$rc"
}

# Controller-only, process-private preparation. No cache supplied by a caller,
# donor node_modules, remote writes, inherited deployment locks or test credentials.
# This does NOT attest any tests. All real gates still run on every cache miss.
PRIVATE_BOX_WORK=""; PRIVATE_BOX_PID=""; PRIVATE_BOX_START=""; PRIVATE_BOX_BINDING=""

prepare_frozen_box_tree() {
  local full_sha="$1" box_cand="$2"
  [[ "$full_sha" =~ ^[a-f0-9]{40}$ && -d "$box_cand" && ! -L "$box_cand" ]] || return 1
  if ! git -c tar.umask=0022 -C "$REPO_ROOT" archive --format=tar "$full_sha" | ( umask 022 && tar --no-same-permissions --no-same-owner -x -C "$box_cand" ); then
    echo "✗ box success recovery: git archive $full_sha failed" >&2
    return 1
  fi
  if ! timeout 900 npm --prefix "$box_cand" ci --ignore-scripts --no-audit --no-fund; then
    echo "✗ box success recovery: npm ci inside the frozen archive failed; refusing the checkout and donor node_modules" >&2
    return 1
  fi
}

private_box_binding() {
  local dir="$1" sha="$2" node_version npm_version identity
  [[ "$sha" =~ ^[a-f0-9]{40}$ && "$dir" =~ ^/tmp/ocv5-box-private\.[a-zA-Z0-9]{10}$ &&
     -d "$dir" && ! -L "$dir" && -O "$dir" && "$(stat -c %a "$dir")" == 700 ]] || return 1
  identity="$(stat -c '%d:%i' "$dir")" || return 1
  node_version="$(node --version)" || return 1
  npm_version="$(npm --version)" || return 1
  printf '%s:%s:%s:%s\n' "$identity" "$sha" "$node_version" "$npm_version"
}

start_private_box_preparation() {
  [[ "${MODE:-}" == deploy && "${DRY:-1}" == 0 && "${REQUIRE_DUAL_SLOT:-0}" == 1 ]] || return 0
  local sha="${CI_GREEN_PASSED_SHA:-}" barrier
  [[ -z "$PRIVATE_BOX_WORK" && -n "${OC_V5_RELEASE_QUEUE_ID:-}" && "${ALLOW_UNVERIFIED_CI:-1}" == 0 ]] || return 1
  assert_ci_green_process_local "$sha" prebuild || return 1
  PRIVATE_BOX_WORK="$(mktemp -d /tmp/ocv5-box-private.XXXXXXXXXX)" || return 1
  PRIVATE_BOX_BINDING="$(private_box_binding "$PRIVATE_BOX_WORK" "$sha")" || return 1
  mkdir -m 700 "$PRIVATE_BOX_WORK/tree" || return 1
  exec {barrier}>"$PRIVATE_BOX_WORK/lock" || return 1
  flock -x "$barrier" || { exec {barrier}>&-; return 1; }
  (
    trap - EXIT
    set -euo pipefail
    close_mutation_lane_inherited_locks
    unset DATABASE_URL OC_V5_PROOF_TEST_DATABASE_URL TEST_DATABASE_URL OCV5_289_JOURNAL_TEST_DATABASE_URL
    prepare_frozen_box_tree "$sha" "$PRIVATE_BOX_WORK/tree" || exit 1
    printf '%s\n' "$PRIVATE_BOX_BINDING" > "$PRIVATE_BOX_WORK/ready"
  ) >"$PRIVATE_BOX_WORK/build.log" 2>&1 &
  PRIVATE_BOX_PID=$!
  exec {barrier}>&-
  PRIVATE_BOX_START="$(process_start_time "$PRIVATE_BOX_PID")" || [[ -f "$PRIVATE_BOX_WORK/ready" ]] || return 1
  echo "  ✓ controller: started isolated Box preparation for $sha before production lease" >&2
}

consume_private_box_preparation() {
  local sha="$1" dest="$2" work="$PRIVATE_BOX_WORK" binding
  binding="$(private_box_binding "$work" "$sha")" || return 1
  [[ "$binding" == "$PRIVATE_BOX_BINDING" && -d "$dest" && ! -L "$dest" ]] || return 1
  flock -w 940 "$work/lock" true || return 1
  [[ -f "$work/ready" && ! -L "$work/ready" && "$(<"$work/ready")" == "$binding" &&
     -d "$work/tree" && ! -L "$work/tree" ]] || {
    echo "✗ isolated Box preparation absent, failed or drifted; no proof reused" >&2
    return 1
  }
  mv -T -- "$work/tree" "$dest" || return 1
}

cleanup_private_box_preparation() {
  [[ -n "${PRIVATE_BOX_WORK:-}" ]] || return 0
  if [[ -n "$PRIVATE_BOX_PID" ]]; then
    if [[ -n "$PRIVATE_BOX_START" ]] && same_live_process "$PRIVATE_BOX_PID" "$PRIVATE_BOX_START"; then
      commercial_kill_pid_tree "$PRIVATE_BOX_PID"
    fi
    wait "$PRIVATE_BOX_PID" 2>/dev/null || true
  fi
  if [[ "$PRIVATE_BOX_WORK" =~ ^/tmp/ocv5-box-private\.[a-zA-Z0-9]{10}$ &&
        -d "$PRIVATE_BOX_WORK" && ! -L "$PRIVATE_BOX_WORK" && -O "$PRIVATE_BOX_WORK" ]]; then
    rm -rf -- "$PRIVATE_BOX_WORK"
  fi
  PRIVATE_BOX_WORK=""; PRIVATE_BOX_PID=""; PRIVATE_BOX_START=""; PRIVATE_BOX_BINDING=""
}

# ───────────────────────── production-mutation lease(RFC §1.2)────────────────
# 取得远端一把 flock 并由后台 ssh 的父进程感知 holder 长持,直到 release/cleanup 断开它。
# 与本地 deploy lock 固定锁序:先本地(fd 8)后远端(本函数),防死锁。
# 超时/失败一律 return 非零,调用方 exit 3。紧急旁路 OC_V5_SKIP_MUTATION_LEASE=1(大写 WARNING)。
acquire_production_mutation_lease() {  # [<wait_secs>=60]
  # 远端 flock 竞锁等待秒数(默认 60；仅首次 acquisition 可等待，失锁补偿禁止重取)。
  # LEASED 轮询上限 = wait + 30s 冗余。
  local lease_wait="${1:-60}"
  [[ "$lease_wait" =~ ^[0-9]+$ ]] || lease_wait=60
  local poll_ceiling=$(( lease_wait + 30 )) poll_attempts=$(( (lease_wait + 30) * 10 ))
  [[ "$MUTATION_LEASE_ACTIVE" == 1 ]] && return 0
  if [[ "${OC_V5_SKIP_MUTATION_LEASE:-0}" == 1 ]]; then
    MUTATION_LEASE_BYPASSED=1
    echo "⚠⚠⚠ WARNING: OC_V5_SKIP_MUTATION_LEASE=1 —— 跳过 kl-mirror PRODUCTION-MUTATION LEASE。" >&2
    echo "⚠⚠⚠ 本次写操作不与自愈 host-action / 其它生产变更互斥。仅限 runbook 明确记载的紧急旁路。" >&2
    return 0
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] acquire production-mutation lease @ $KL_HOST:$PRODUCTION_MUTATION_LOCK(后台 ssh flock -w ${lease_wait} fd 9,读 LEASED,超时 ${poll_ceiling}s)"
    MUTATION_LEASE_ACTIVE=1
    MUTATION_DEPLOY_ID="000000000000000000000000"
    MUTATION_HOLDER_IDENTITY="dry-run"
    return 0
  fi
  if [[ "${MODE:-}" == deploy ]]; then COMMERCIAL_PREPARE_STARTED_AT="$(commercial_stage_time)"; fi
  start_private_box_preparation || return 1
  local out got=0 waited=0 remote_script ttl_isolated=0 holder_isolated=0 i
  local lease_monitor_was_on=0
  local lease_ttl="$MUTATION_LEASE_TTL_SECONDS"
  local ttl_margin=2 local_ttl
  # deploy_id/holder_host = fencing 证据(reclaim 打印持有者身份;deploy_id 也用作 holder 自清 meta 的归属校验)。
  local deploy_id holder_host meta_path
  local admission_nonce admission_helper_b64
  admission_nonce="$(openssl rand -hex 16)"
  [[ "$admission_nonce" =~ ^[0-9a-f]{32}$ ]] || return 1
  admission_helper_b64="$(base64 -w0 "$REPO_ROOT/scripts/lib/v5-mutation-admission.sh")" || return 1
  deploy_id="$(openssl rand -hex 12)"
  holder_host="$(hostname -f 2>/dev/null || hostname 2>/dev/null || echo unknown)"
  meta_path="$PRODUCTION_MUTATION_LEASE_META"
  out="$(mktemp "${TMPDIR:-/tmp}/oc-v5-lease.XXXXXX")" || { echo "✗ 无法创建 lease 临时文件" >&2; return 1; }
  # 后台 ssh:远端取 flock,成功打印 LEASED 后由 shell 自身持锁。不能 exec sleep infinity:
  # OpenSSH 断链时 sleep 可能被 PID 1 收养并永久保留 fd9。holder 每秒从 /proc 读取内核
  # 实时 PPid(不能用 bash 缓存的 $PPID)；sshd session parent 消失/reparent 后立即退出释放锁。
  # 关键:后台 ssh 必须关掉继承的本地部署锁 fd(fd 8 / OC_V5_DEPLOY_LOCK_FD)。否则本进程
  # 被 SIGKILL 绕过 trap 时,残活的 holder ssh 会同时焊死本地部署锁与远端 lease,
  # 后续一切部署 900s 超时。fd 号已通过整数校验,eval 仅拼接受控数字,无注入面。
  # C1 硬 TTL + fencing:PPid 检测只覆盖"ssh 通道断"这一路;若本地部署进程被 SIGKILL、残活
  # 后台 ssh 被 init 收养仍维持通道,则远端 holder 的 sshd 父进程不变、PPid 检测不触发,flock
  # 会被永久焊死。holder 因此额外(a)到 TTL 自 exit 释放;(b)LEASED 时原子写 fencing meta,
  # 供 --reclaim-mutation-lease 裁决陈旧;(c)自身任一退出路径清掉自己的 meta(持锁期间 meta 必属己)。
  remote_script="mkdir -p -m 700 '$(dirname "$PRODUCTION_MUTATION_LOCK")' 2>/dev/null || true
exec 9>'$PRODUCTION_MUTATION_LOCK'
flock -w ${lease_wait} 9 || exit 75
lease_parent=\"\$PPID\"
lease_ttl=${lease_ttl}
lease_start=\"\$(date +%s)\"
meta='$meta_path'
drop_meta() { rm -f \"\$meta\" 2>/dev/null || true; }
write_meta() {
  printf '{\"schema\":1,\"remote_pid\":%s,\"started_at\":%s,\"ttl\":%s,\"deploy_id\":\"%s\",\"holder_host\":\"%s\",\"mode\":\"%s\"}\n' \\
    \"\$\$\" \"\$lease_start\" \"\$lease_ttl\" '$deploy_id' '$holder_host' '$MODE' > \"\${meta}.tmp.\$\$\" 2>/dev/null \\
    && mv -f \"\${meta}.tmp.\$\$\" \"\$meta\" 2>/dev/null || rm -f \"\${meta}.tmp.\$\$\" 2>/dev/null || true
}
trap 'drop_meta; exit 0' HUP INT TERM
current_parent=\"\$(awk '/^PPid:/{print \$2; exit}' \"/proc/\$\$/status\" 2>/dev/null)\" || exit 76
case \"\$current_parent\" in ''|*[!0-9]*) exit 76 ;; esac
[ \"\$current_parent\" = \"\$lease_parent\" ] || exit 76
write_meta
eval \"\$(printf '%s' '$admission_helper_b64' | base64 -d)\" || exit 79
v5_mutation_admission '$PRODUCTION_MUTATION_LOCK.admission-nonce' '$admission_nonce' '$V5_ENV' \"\$lease_start\" \"\$lease_ttl\" \"\$lease_parent\" || { drop_meta; exit 79; }
echo \"LEASED $admission_nonce\"
while :; do
  current_parent=\"\$(awk '/^PPid:/{print \$2; exit}' \"/proc/\$\$/status\" 2>/dev/null)\" || { drop_meta; exit 0; }
  case \"\$current_parent\" in ''|*[!0-9]*) drop_meta; exit 0 ;; esac
  [ \"\$current_parent\" = \"\$lease_parent\" ] || { drop_meta; exit 0; }
  kill -0 \"\$lease_parent\" 2>/dev/null || { drop_meta; exit 0; }
  now=\"\$(date +%s)\"
  if [ \"\$lease_ttl\" -gt 0 ] && [ \$(( now - lease_start )) -ge \"\$lease_ttl\" ]; then drop_meta; exit 0; fi
  sleep 1
done"
  # 本地 deadline 从 ssh spawn **之前**开始，且早于远端 hard TTL。若 LEASED
  # 因网络缓冲迟到至远端 flock 已释放，acquire loop 会先看到本地 watchdog 已死，
  # 永不接受 stale handshake。watchdog/ssh 均关闭本地 deploy/KP 锁 fd，避免 outer
  # 在 supervisor 尚未启动的 acquisition 窗被 SIGKILL 后焊死本地锁。
  (( lease_ttl > 10 )) && ttl_margin=5
  (( lease_ttl > ttl_margin )) || ttl_margin=1
  local_ttl=$(( lease_ttl - ttl_margin ))
  (( local_ttl >= 1 )) || local_ttl=1
  # 后台 child 必须先在非 job-control 模式继承 outer PGID，setsid 才能以同一
  # PID 成为新 session leader；若调用者原本开了 monitor mode，随后恢复。
  if [[ $- == *m* ]]; then lease_monitor_was_on=1; set +m; fi
  (
    trap - EXIT INT TERM HUP
    exec 8>&- 9>&-
    if [[ -n "${OC_V5_DEPLOY_LOCK_FD:-}" && "${OC_V5_DEPLOY_LOCK_FD}" =~ ^[0-9]+$ ]]; then
      eval "exec ${OC_V5_DEPLOY_LOCK_FD}>&-"
    fi
    # setsid 必须发生在 exec 链内，保持 $! / starttime 是最终 sleep 的 exact
    # identity；否则 outer 整个 PGID 被 STOP 时 deadline 也会冻结。
    exec setsid sleep "$local_ttl"
  ) &
  MUTATION_LEASE_TTL_PID=$!
  MUTATION_LEASE_TTL_START="$(process_start_time "$MUTATION_LEASE_TTL_PID")" || {
    kill -KILL "$MUTATION_LEASE_TTL_PID" 2>/dev/null || true
    # 无 exact starttime 时绝不做可能无界的 wait；该 child 尚未持任何生产资源。
    MUTATION_LEASE_TTL_PID=""; MUTATION_LEASE_TTL_PGID=""
    rm -f "$out"
    [[ "$lease_monitor_was_on" == 1 ]] && set -m
    echo "✗ 无法启动 production-mutation 本地 TTL watchdog" >&2
    return 1
  }
  MUTATION_LEASE_ACTIVE=1
  for i in $(seq 1 100); do
    same_live_process "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START" || break
    MUTATION_LEASE_TTL_PGID="$(ps -o pgid= -p "$MUTATION_LEASE_TTL_PID" 2>/dev/null | tr -d '[:space:]')"
    if [[ "$MUTATION_LEASE_TTL_PGID" == "$MUTATION_LEASE_TTL_PID" ]]; then
      ttl_isolated=1
      break
    fi
    sleep 0.01
  done
  if [[ "$ttl_isolated" != 1 ]]; then
    release_production_mutation_lease || true
    rm -f "$out"
    [[ "$lease_monitor_was_on" == 1 ]] && set -m
    echo "✗ production-mutation 本地 TTL watchdog 未隔离为独立 PGID" >&2
    return 1
  fi
  (
    trap - EXIT INT TERM HUP
    exec 8>&- 9>&-
    if [[ -n "${OC_V5_DEPLOY_LOCK_FD:-}" && "${OC_V5_DEPLOY_LOCK_FD}" =~ ^[0-9]+$ ]]; then
      eval "exec ${OC_V5_DEPLOY_LOCK_FD}>&-"
    fi
    exec setsid ssh -o ServerAliveInterval=2 -o ServerAliveCountMax=2 -o ControlMaster=no -o ControlPath=none "$KL_HOST" "$remote_script"
  ) >"$out" 2>/dev/null &
  MUTATION_LEASE_PID=$!
  [[ "$lease_monitor_was_on" == 1 ]] && set -m
  MUTATION_LEASE_START="$(process_start_time "$MUTATION_LEASE_PID")" || {
    kill -KILL "$MUTATION_LEASE_PID" 2>/dev/null || true
    # 未取得 starttime 时不能证明可安全 wait；远端 holder 自身仍受 hard TTL 限制。
    MUTATION_LEASE_PID=""; MUTATION_LEASE_PGID=""
    release_production_mutation_lease || true
    rm -f "$out"
    echo "✗ 无法记录 production-mutation ssh 进程身份" >&2
    return 1
  }
  for i in $(seq 1 100); do
    same_live_process "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START" || break
    MUTATION_LEASE_PGID="$(ps -o pgid= -p "$MUTATION_LEASE_PID" 2>/dev/null | tr -d '[:space:]')"
    if [[ "$MUTATION_LEASE_PGID" == "$MUTATION_LEASE_PID" ]]; then
      holder_isolated=1
      break
    fi
    sleep 0.01
  done
  if [[ "$holder_isolated" != 1 ]]; then
    release_production_mutation_lease
    rm -f "$out"
    echo "✗ production-mutation ssh holder 未隔离为独立 PGID" >&2
    return 1
  fi
  # 轮询 LEASED(截止 poll_ceiling=wait+30s);ssh 提前退出(flock 竞争失败/连接失败)→ kill -0 断链即止。
  while (( waited < poll_attempts )); do
    same_live_process "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START" || break
    same_live_process "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START" || break
    if grep -Fxq "LEASED $admission_nonce" "$out" 2>/dev/null; then got=1; break; fi
    sleep 0.1; waited=$((waited + 1))
  done
  rm -f "$out"
  if [[ "$got" != 1 ]] \
      || ! same_live_process "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START" \
      || ! same_live_process "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START"; then
    release_production_mutation_lease
    echo "✗ 未取得 kl-mirror production-mutation lease(远端 flock -w ${lease_wait} 竞争超时 / ssh 失败 / ${poll_ceiling}s 无 LEASED)。" >&2
    echo "  可能有另一生产变更(部署 / 自愈 host-action / 人工 runbook wrapper)正持锁;" >&2
    echo "  稍后重试或核查 $KL_HOST:$PRODUCTION_MUTATION_LOCK。紧急旁路(仅 runbook 记载):OC_V5_SKIP_MUTATION_LEASE=1。" >&2
    return 1
  fi
  MUTATION_DEPLOY_ID="$deploy_id"
  MUTATION_ADMISSION_NONCE="$admission_nonce"
  MUTATION_HOLDER_IDENTITY="$holder_host:$$:$MODE"
  echo "  ✓ 已取得 kl-mirror production-mutation lease(后台 ssh pid=$MUTATION_LEASE_PID,本地安全 TTL ${local_ttl}s,远端 holder 硬 TTL ${lease_ttl}s,deploy_id=$deploy_id)"
  return 0
}

# 陈旧 lease 回收(C1)。读远端 fencing meta → kill -0 校验 holder 死活 → 仅当陈旧
# (holder 进程不存在 或 超 TTL)才 kill 残留 holder 并清 meta(flock 随 holder 进程退出由内核释放);
# 否则拒绝并打印持有者身份。OC_V5_RECLAIM_FORCE=1 = 明知部署已死时的显式强制旁路(与
# OC_V5_SKIP_MUTATION_LEASE 同哲学:仅 runbook 记载、大写告警),仍要求 meta 存在、大声打印。
# 只读+条件清理,不抢本地 deploy lock、不取全局 lease(见 MODE 门跳过),避免被同一残留焊死时自我阻塞。
reclaim_production_mutation_lease() {
  echo "══ kl-mirror production-mutation lease 陈旧回收(reclaim)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 读 $KL_HOST:$PRODUCTION_MUTATION_LEASE_META → kill -0 校验 holder → 陈旧(不存在/超TTL)才清锁,否则拒绝(force=${OC_V5_RECLAIM_FORCE:-0})"
    return 0
  fi
  local result
  # 远端 heredoc:每条判定路径都 exit 0 + 结构化结论行;仅 ssh/脚本异常才非零 → 外层按"探测失败"fail-closed(不清)。
  if ! result="$(ssh "$KL_HOST" bash -s -- \
      "$PRODUCTION_MUTATION_LOCK" "$PRODUCTION_MUTATION_LEASE_META" "${OC_V5_RECLAIM_FORCE:-0}" <<'REMOTE'
set -Eeuo pipefail
lock="$1"; meta="$2"; force="$3"
[ "$force" = 1 ] || force=0
now="$(date +%s)"
# 独立 probe 若能取锁，必须**保持到 meta 清完**：这既证明旧 holder 已无 OFD flock，
# 也堵住“probe 解锁→新 holder 插入→误删新 meta”的 TOCTOU。此分支绝不读取/发送
# meta PID（旧 PID 可能已被无关进程复用）。
exec 8>"$lock" 2>/dev/null || { echo "ERROR:lock-open-failed"; exit 0; }
if flock -n 8 2>/dev/null; then
  rm -f "$meta" 2>/dev/null || true
  echo "CLEAN:no-meta-lock-free"
  flock -u 8 2>/dev/null || true
  exec 8>&- 2>/dev/null || true
  exit 0
fi
exec 8>&- 2>/dev/null || true
if [ ! -f "$meta" ]; then
  echo "REFUSE:lock-held-without-meta(有 OFD 持锁但无 fencing meta;拒绝盲清)"; exit 0
fi
command -v jq >/dev/null 2>&1 || { echo "ERROR:jq-missing"; exit 0; }
rpid="$(jq -r '.remote_pid // empty' "$meta" 2>/dev/null || true)"
started="$(jq -r '.started_at // empty' "$meta" 2>/dev/null || true)"
ttl="$(jq -r '.ttl // empty' "$meta" 2>/dev/null || true)"
did="$(jq -r '.deploy_id // empty' "$meta" 2>/dev/null || true)"
hhost="$(jq -r '.holder_host // empty' "$meta" 2>/dev/null || true)"
hmode="$(jq -r '.mode // empty' "$meta" 2>/dev/null || true)"
case "$rpid" in ''|*[!0-9]*) echo "REFUSE:meta-unparseable"; exit 0 ;; esac
case "$started" in ''|*[!0-9]*) started=0 ;; esac
case "$ttl" in ''|*[!0-9]*) ttl=0 ;; esac
lock_id="$(stat -L -c '%d:%i' "$lock" 2>/dev/null || true)"
case "$lock_id" in ''|*[!0-9:]*) echo "ERROR:lock-stat-failed"; exit 0 ;; esac
lock_inode="${lock_id##*:}"
pid_owns_lock() {
  pid="$1"
  kill -0 "$pid" 2>/dev/null || return 1
  [ -d "/proc/$pid/fd" ] || return 1
  for fd_path in "/proc/$pid"/fd/*; do
    [ -e "$fd_path" ] || continue
    [ "$(stat -L -c '%d:%i' "$fd_path" 2>/dev/null || true)" = "$lock_id" ] || continue
    fd="${fd_path##*/}"
    grep -Eq "^lock:.*[[:space:]]FLOCK[[:space:]]+ADVISORY[[:space:]]+WRITE[[:space:]]+.*:${lock_inode}[[:space:]]" \
      "/proc/$pid/fdinfo/$fd" 2>/dev/null && return 0
  done
  return 1
}

# kill -0 只证明 PID 存在，不能证明它仍是 meta 所指 holder。真正授权信号的证据是：
# 同一 PID 的某 fd 指向当前 lock dev:inode，且该 fdinfo 直证 FLOCK WRITE。
holder_alive=0; kill -0 "$rpid" 2>/dev/null && holder_alive=1
if [ "$holder_alive" != 1 ] || ! pid_owns_lock "$rpid"; then
  echo "REFUSE:holder-identity-mismatch pid=$rpid deploy_id=$did"
  exit 0
fi
age=$(( now - started ))
stale=0
[ "$ttl" -gt 0 ] && [ "$age" -ge "$ttl" ] && stale=1
if [ "$stale" = 0 ] && [ "$force" != 1 ]; then
  printf 'REFUSE:holder-live pid=%s host=%s mode=%s age=%ss ttl=%ss deploy_id=%s\n' "$rpid" "$hhost" "$hmode" "$age" "$ttl" "$did"
  exit 0
fi
reason=stale; [ "$stale" = 0 ] && reason=forced
# 发 TERM 前重验，禁止 fd close / PID reuse 窗把信号送给无关进程。
pid_owns_lock "$rpid" || { echo "REFUSE:holder-identity-changed pid=$rpid"; exit 0; }
kill -TERM "$rpid" 2>/dev/null || true

# 等 holder 正常 trap 退出；若仍持锁，KILL 前再次证明**同一个 PID 仍持同一 flock**。
i=0
while [ "$i" -lt 5 ]; do
  exec 8>"$lock" 2>/dev/null || { echo "ERROR:lock-open-failed"; exit 0; }
  if flock -n 8 2>/dev/null; then break; fi
  exec 8>&- 2>/dev/null || true
  sleep 1
  i=$((i+1))
done
if ! flock -n 8 2>/dev/null; then
  exec 8>&- 2>/dev/null || true
  pid_owns_lock "$rpid" || { echo "REFUSE:holder-identity-changed-before-kill pid=$rpid"; exit 0; }
  kill -KILL "$rpid" 2>/dev/null || true
  i=0
  while [ "$i" -lt 5 ]; do
    exec 8>"$lock" 2>/dev/null || { echo "ERROR:lock-open-failed"; exit 0; }
    if flock -n 8 2>/dev/null; then break; fi
    exec 8>&- 2>/dev/null || true
    sleep 1
    i=$((i+1))
  done
fi
# 只有 probe 现持 flock 才能删 meta / 宣告 CLEAN；否则未知 holder 仍在，fail-closed。
if ! flock -n 8 2>/dev/null; then
  exec 8>&- 2>/dev/null || true
  echo "REFUSE:termination-unconfirmed pid=$rpid"
  exit 0
fi
rm -f "$meta" 2>/dev/null || true
printf 'CLEAN:%s pid=%s host=%s mode=%s age=%ss ttl=%ss deploy_id=%s\n' "$reason" "$rpid" "$hhost" "$hmode" "$age" "$ttl" "$did"
flock -u 8 2>/dev/null || true
exec 8>&- 2>/dev/null || true
exit 0
REMOTE
  )"; then
    echo "✗ reclaim:远端探测失败(ssh 不通 / 脚本异常);未做任何清理(fail-closed)。" >&2
    return 1
  fi
  echo "  远端结论:$result"
  case "$result" in
    CLEAN:*)  echo "  ✓ 已回收陈旧 production-mutation lease(下一次部署可正常取锁)。"; return 0 ;;
    REFUSE:*) echo "  ⚠ 拒绝回收:lease 仍由活跃 holder 持有 / 无法确认归属。" >&2
              echo "    若确信该部署已死:等待远端 holder TTL(${MUTATION_LEASE_TTL_SECONDS}s)自动过期,或复核持有者后带 OC_V5_RECLAIM_FORCE=1 强制回收。" >&2
              return 4 ;;
    ERROR:*)  echo "  ✗ reclaim 远端错误:$result" >&2; return 1 ;;
    *)        echo "  ✗ reclaim 未知结论:$result" >&2; return 1 ;;
  esac
}

release_production_mutation_lease() {
  local incomplete=0
  [[ "$MUTATION_LEASE_ACTIVE" == 1 ]] || return 0
  if [[ "$DRY" == 1 ]]; then MUTATION_LEASE_ACTIVE=0; return 0; fi
  if [[ -n "$MUTATION_LEASE_PID" ]]; then
    terminate_exact_process "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START"
    if same_live_process "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START"; then
      incomplete=1
    else
      wait "$MUTATION_LEASE_PID" 2>/dev/null || true
      MUTATION_LEASE_PID=""; MUTATION_LEASE_START=""; MUTATION_LEASE_PGID=""
    fi
  fi
  if [[ -n "$MUTATION_LEASE_TTL_PID" ]]; then
    terminate_exact_process "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START"
    if same_live_process "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START"; then
      incomplete=1
    else
      wait "$MUTATION_LEASE_TTL_PID" 2>/dev/null || true
      MUTATION_LEASE_TTL_PID=""; MUTATION_LEASE_TTL_START=""; MUTATION_LEASE_TTL_PGID=""
    fi
  fi
  # Keep ACTIVE=1 until both exact identities are collected. A controlled
  # signal/EXIT trap in the middle can then re-enter this cleanup idempotently
  # instead of mistaking a still-live holder for an already released lease.
  if [[ "$incomplete" == 1 ]]; then
    echo "FATAL:production-mutation lease 有 KILL-pending 进程；不阻塞 wait，保留 exact identity 供重试" >&2
    return 1
  fi
  MUTATION_LEASE_ACTIVE=0
  return 0
}

mutation_lease_live() {
  [[ "$MUTATION_LEASE_BYPASSED" == 1 || "$DRY" == 1 ]] && return 0
  [[ "$MUTATION_LEASE_ACTIVE" == 1 ]] || return 1
  [[ -n "$MUTATION_LEASE_PID" && -n "$MUTATION_LEASE_START" \
    && -n "$MUTATION_LEASE_TTL_PID" && -n "$MUTATION_LEASE_TTL_START" ]] || return 1
  mutation_process_live lease-ssh live "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START" \
    && mutation_process_live lease-ttl live "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START"
}

# 翻转/激活类关键点前活体断言:后台 ssh 死 → 远端 flock 已随通道关闭释放,自愈 host-action
# 可能已插入 → 返回专用 86；调用方必须直接 crash-stop，禁止 cleanup/补偿。
assert_mutation_lease_alive() {
  local ctx="${1:-flip}"
  [[ "$MUTATION_LEASE_BYPASSED" == 1 || "$DRY" == 1 ]] && return 0
  if [[ "$MUTATION_LEASE_ACTIVE" != 1 ]]; then
    echo "✗ [$ctx] production-mutation lease 未持有(不应发生);中止本次翻转。" >&2
    return 86
  fi
  if ! mutation_lease_live; then
    echo "✗ [$ctx] production-mutation lease ssh/本地 TTL 已失活(远端 flock 可能已释放);crash-stop 本 lane。" >&2
    return 86
  fi
  return 0
}

# 补偿路径同样禁止越过 lease。失锁后 generic parent 不猜 child saga 阶段、不重取后
# 自动补偿（期间其它 holder 可能已经写过）；直接返回专用 86，由 supervisor crash-stop
# 整个 lane，保留 deploy_state / in-flight marker，待人工核对后显式恢复。
require_mutation_lease_for_compensation() {  # <ctx>
  local ctx="${1:-compensation}"
  [[ "$MUTATION_LEASE_BYPASSED" == 1 || "$DRY" == 1 ]] && return 0
  mutation_lease_live && return 0
  echo "FATAL [$ctx] production-mutation lease 已失活；禁止无 lease 补偿/回滚。保留持久状态，crash-stop 后人工核对并显式 recover。" >&2
  return 86
}

