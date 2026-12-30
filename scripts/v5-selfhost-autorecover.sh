#!/usr/bin/env bash
# v5-selfhost-autorecover.sh — selfhost 发布线自动恢复(OCV5-420)。由 v5-lease-worker.sh source,
# 每 tick 调一次 autorecover_tick(依赖 worker 已加载的 lease lib、wlog、transition_with_outbox、task_cli)。
#
# 纯 AI 项目没有人会来 train resolve / watch.sh --rearm / 跑应急恢复,所以以前停下来等人的三处
# 都由这里接管:
#   · train recovery_required(中途被打断,或补偿本身失败)
#   · .manual-recovery-required(cutover 两级补偿失败、看护 FAIL-LOUD / 两级兜底失败)
#   · watch-disarmed(看护停用)
# 做法:
#   1 不抢:发布进程在跑 / cutover survivor 还在 / 上一个恢复动作没结束 → 本 tick 不动。
#   2 用已安装看护的 watch.sh --auto-recover 做事(持发布锁):稳定绿 → 归档标记;红 → 两级兜底。
#      动作经 systemd-run 异步跑,不占 worker tick;结果下一 tick 读。
#   3 兜底按退避:立即、5 分钟、15 分钟,共 3 次;之后每 15 分钟只探测(--probe-only)。
#   4 绿了才把 recovery_required 列车结成 failed(actor autorecover),同 tip 的搭车随后自动重发
#      (= 重跑被打断的列车)。同一 target 24h 内自动重跑超过 2 次 → 搭车直接失败回调给登记它的会话。
#   5 兜底用完仍红,或事件超过 30 分钟未恢复 → 开一张 P1 工单并批准开工,PatrolEngine 派给 AI。
#      之后恢复了,在工单上留言「已自愈」。
# 告警只做记录(alert.sh info/warning/critical),不阻塞任何一步。

AR_STATE_DIR="${OC_V5_AUTORECOVER_DIR:-/var/lib/openclaude-v5-selfhost-watch/autorecover}"
AR_WATCH_BIN="${OC_V5_AUTORECOVER_WATCH_BIN:-/opt/openclaude/v5-selfhost-watch/watch.sh}"
AR_ALERT_BIN="${OC_V5_AUTORECOVER_ALERT_BIN:-/opt/openclaude/v5-selfhost-watch/alert.sh}"
AR_MANUAL_RECOVERY="${OC_V5_AUTORECOVER_MANUAL_RECOVERY:-/opt/openclaude/openclaude-v5-selfhost-releases/.manual-recovery-required}"
AR_DISARM="${OC_V5_AUTORECOVER_DISARM:-/opt/openclaude/v5-selfhost-watch/watch-disarmed}"
AR_DUAL_LOCK="${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-/var/lib/openclaude-v5-selfhost/dual-slot-recovery-required.json}"
AR_ACTION_UNIT="${OC_V5_AUTORECOVER_ACTION_UNIT:-openclaude-v5-selfhost-autorecover-action}"
AR_SURVIVOR_UNIT="${OC_V5_AUTORECOVER_SURVIVOR_UNIT:-openclaude-v5-selfhost-cutover-watch.service}"
AR_SYSTEMD_RUN="${OC_V5_AUTORECOVER_SYSTEMD_RUN:-systemd-run}"
AR_SYSTEMCTL="${OC_V5_AUTORECOVER_SYSTEMCTL:-systemctl}"
AR_RESTORE_MAX="${OC_V5_AUTORECOVER_RESTORE_MAX:-3}"
AR_BACKOFF_SEC="${OC_V5_AUTORECOVER_BACKOFF_SEC:-0 300 900}"
AR_PROBE_EVERY_SEC="${OC_V5_AUTORECOVER_PROBE_EVERY_SEC:-900}"
AR_ESCALATE_AFTER_SEC="${OC_V5_AUTORECOVER_ESCALATE_AFTER_SEC:-1800}"
AR_LOCK_SKIP_MAX_SEC="${AR_LOCK_SKIP_MAX_SEC:-${OC_V5_AUTORECOVER_LOCK_SKIP_MAX_SEC:-7200}}"
[[ "$AR_LOCK_SKIP_MAX_SEC" =~ ^[0-9]+$ ]] || AR_LOCK_SKIP_MAX_SEC=7200
AR_RERUN_MAX="${OC_V5_AUTORECOVER_RERUN_MAX:-2}"
AR_PROJECT_ID="${OC_V5_AUTORECOVER_PROJECT_ID:-852859fa-cf1d-481c-96fd-23f2966b8b5f}"
AR_TASK_UID="${OC_V5_AUTORECOVER_TASK_UID:-3}"
AR_ACTOR="autorecover"
AR_INCIDENT="$AR_STATE_DIR/incident.env"
AR_RESULT="$AR_STATE_DIR/action.result"
AR_SCRIPTS="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AR_LEDGER="$AR_SCRIPTS/lib/v5_lease_incident.py"
AR_BLOCK_DISPATCH=0
AR_GENERATION="" AR_RECEIPT="" AR_TRAIN="" AR_REVISION=""

ar_ledger() { python3 -B "$AR_LEDGER" "$LEASE_DB" "$@"; }

ar_now() { if [[ -n "${AR_NOW_OVERRIDE:-}" ]]; then printf '%s' "$AR_NOW_OVERRIDE"; else date -u +%s; fi; }  # 覆盖只给测试
ar_log() { wlog "[autorecover] $*"; }

ar_get() { # <key>
  [[ -f "$AR_INCIDENT" ]] || return 0
  sed -n "s/^$1=//p" "$AR_INCIDENT" | tail -n1
}

ar_set() { # <key> <value>   原子改写 incident.env
  local tmp="$AR_INCIDENT.tmp.$$"
  { [[ -f "$AR_INCIDENT" ]] && grep -v "^$1=" "$AR_INCIDENT" || true; printf '%s=%s\n' "$1" "$2"; } >"$tmp"
  mv -f -- "$tmp" "$AR_INCIDENT"
}

ar_alert() { # <severity> <event> <message>   只记录,失败不影响恢复
  [[ -x "$AR_ALERT_BIN" ]] || return 0
  timeout 10 "$AR_ALERT_BIN" --event "$2" --severity "$1" --message "$3" >/dev/null 2>&1 || true
}

ar_backoff_for() { # <attempt-index 0..>
  local -a b; read -r -a b <<<"$AR_BACKOFF_SEC"
  if (( $1 < ${#b[@]} )); then printf '%s' "${b[$1]}"; else printf '%s' "${b[${#b[@]}-1]}"; fi
}

ar_unit_active() { [[ "$("$AR_SYSTEMCTL" is-active "$1" 2>/dev/null || true)" == active ]]; }

ar_recovery_trains() {
  lease_sql "SELECT id FROM train WHERE resource='$RESOURCE' AND status='recovery_required' ORDER BY seq;"
}

ar_incident_active() { # 输出原因列表;无事件则空
  local why="" t
  t="$(ar_recovery_trains)" || return 1
  [[ -n "$t" ]] && why="$why train:$(tr '\n' ',' <<<"$t" | sed 's/,$//')"
  [[ -e "$AR_MANUAL_RECOVERY" || -L "$AR_MANUAL_RECOVERY" ]] && why="$why manual-recovery"
  [[ -e "$AR_DUAL_LOCK" || -L "$AR_DUAL_LOCK" ]] && why="$why dual-slot-recovery"
  [[ -e "$AR_DISARM" || -L "$AR_DISARM" ]] && why="$why watch-disarmed"
  printf '%s' "${why# }"
}

# 绿之后把 recovery_required 列车结成 failed。worker 的「同 target 不重发」只认执行器自报的 train-failed,
# 这里的事件是 autorecover-resolved,所以搭车会自动重发 = 重跑被打断的列车;24h 内超过 AR_RERUN_MAX 次
# 就不再重跑,把在途搭车失败回调给登记它的会话 / 工单,并标记需要升级。
ar_resolve_trains() {
  lease_release_policy_held && return 75
  local id target n rid detail changed
  while read -r id; do
    [[ -n "$id" ]] || continue
    # Never apply a late green result to another recovery generation.
    [[ -z "$AR_RECEIPT" || "$AR_TRAIN" == "$id" ]] || continue
    target="$(train_field "$id" target_sha)" || return 1
    n="$(lease_sql "SELECT COUNT(*) FROM event e JOIN train t ON t.id=e.subject_id
           WHERE t.resource='$RESOURCE' AND t.target_sha='$(lease_q "$target")' AND e.event='autorecover-resolved'
             AND e.created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now','-86400 seconds');")" || return 1
    detail="autorecover: 复合健康已稳定绿,结束 recovery_required(第 $((n + 1)) 次,target ${target:0:12})"
    changed="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
UPDATE train SET status='failed', reason='$(lease_q "$detail")', finished_at='$(lease_now)', updated_at='$(lease_now)'
 WHERE id='$(lease_q "$id")' AND status='recovery_required';
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$(lease_q "$id")','autorecover-resolved','$AR_ACTOR','$(lease_q "$detail")','$(lease_now)'
 WHERE changes()=1;
SELECT changes();
COMMIT;
SQL
)" || { ar_log "train $id 结算写失败,下 tick 重试"; return 1; }
    [[ "$changed" == 1 ]] || continue
    ar_log "train $id → failed($detail)"
    if (( n + 1 > AR_RERUN_MAX )); then
      # 只失败本 target 已包含的搭车(want == target 或是其祖先);之后登记的修复提交不受影响。
      while IFS='|' read -r rid want; do
        [[ -n "$rid" ]] || continue
        [[ "$want" == "$target" ]] || lease_sha_contained "$want" "$target" || continue
        transition_with_outbox "$rid" registered failed "target ${target:0:12} 自动重跑 $((n + 1)) 次仍未完成,停止重跑" \
          "🎫 lease $rid 暂停：列车 $id 同一版本重跑 $((n + 1)) 次仍未完成。公共故障 [dogfood-recovery-$AR_GENERATION] 已由发布服务接管升级。此消息仅同步状态，不要重复开单、发车或启动恢复动作。"
      done < <(lease_sql "SELECT id||'|'||COALESCE(want_sha,'') FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")
      ar_set need_escalate "rerun-budget target=${target:0:12}"
    fi
  done < <(ar_recovery_trains)
}

ar_launch_action() { # <restore|probe-only> <attempt> <launch-time>
  local mode="$1" grant
  if [[ ! -x "$AR_WATCH_BIN" ]]; then
    ar_log "缺已安装看护 $AR_WATCH_BIN,无法自动恢复"
    ar_set need_escalate "missing-watch"
    return 1
  fi
  grant="$(ar_ledger reserve "$AR_GENERATION" "$mode" "$2" "$3" "$AR_REVISION")" || return 1
  # The singleton unit is still the only executor. Check policy AND consume
  # the grant inside that unit. A failed submission may have reached systemd.
  "$AR_SYSTEMD_RUN" --unit="$AR_ACTION_UNIT" --collect --quiet \
    --property=Description='v5-selfhost autorecover action (OCV5-1239)' \
    /bin/bash -c 'source "$1" || exit 1; export OC_V5_RELEASE_POLICY_CONTEXT="$2"; shift 2; lease_release_policy_held && exit 75; exec python3 -B "$@"' \
    _ "$AR_SCRIPTS/v5-lease-lib.sh" "${OC_V5_RELEASE_POLICY_CONTEXT:-}" "$AR_LEDGER" "$LEASE_DB" \
    run "$AR_GENERATION" "$grant" "$AR_WATCH_BIN" "$AR_RESULT.log" "$AR_MANUAL_RECOVERY" "$AR_DISARM" \
    >/dev/null 2>&1 || { ar_log "恢复动作派发结果未知，先对账"; return 1; }
  ar_log "已启动恢复动作 mode=$mode"
  # A queued but never consumed systemd request costs no retry. An async
  # executor publishes the same absolute attempt count in its durable receipt.
  [[ "$grant" =~ ^[0-9a-f]{32}$ ]] &&
    [[ "$(lease_sql "SELECT count(*) FROM release_action_v1 WHERE token='$grant' AND state IN ('running','reported');")" == 1 ]]
}

# Called under the worker singleton. Materialize a receipt for the legacy
# backoff/lock accounting only after the matching executor has reported.
ar_sync() {
  local why="$1" signal="" json state existing attempt launch
  existing="$(ar_get generation)"
  case "$why" in
    *train:*) signal=train ;;
    *manual-recovery*|*dual-slot-recovery*) signal=manual-recovery ;;
    *watch-disarmed*) signal=watch-disarmed ;;
    '') [[ -n "$existing" ]] || signal=legacy ;;
  esac
  json="$(ar_ledger sync "$signal" "$existing")" || return 1
  AR_GENERATION="$(jq -er .generation <<<"$json")" || return 1
  if [[ "$(jq -r .closed <<<"$json")" == true ]]; then
    ar_archive || return 1
    ar_log "已补齐故障归档，下拍重新核对现场"
    return 1
  fi
  AR_REVISION="$(jq -er .revision <<<"$json")" || return 1
  [[ -n "$existing" ]] || ar_set generation "$AR_GENERATION" || return 1
  state="$(jq -r '.action.state // ""' <<<"$json")" || return 1
  case "$state" in
    reserved) ar_log "恢复动作已授权，等待执行凭据"; return 1 ;;
    running)
      # No lease theft: a dead executor may have performed the mutation.
      if ! ar_unit_active "$AR_ACTION_UNIT.service"; then
        # A receipt can commit between sync() and systemd's answer.
        if [[ "$(ar_get missing_term)" != "$AR_REVISION" ]]; then
          ar_set missing_term "$AR_REVISION"
          return 1
        fi
        [[ "$(lease_sql "SELECT state FROM release_action_v1 WHERE term=$AR_REVISION;")" == running ]] || return 1
        ar_set need_escalate "recovery-result-unknown" || return 1
        ar_escalate "恢复执行器结果不明，需要核对现场，禁止重复执行" || true
      fi
      return 1 ;;
    reported)
      AR_RECEIPT="$(jq -er .action.token <<<"$json")" || return 1
      AR_TRAIN="$(jq -r .action.train <<<"$json")" || return 1
      attempt="$(jq -er .action.attempt <<<"$json")" || return 1
      launch="$(jq -er .action.launch <<<"$json")" || return 1
      ar_set attempts "$attempt" && ar_set last "$launch" || return 1
      jq -er '"rc=\(.action.rc)\nout=\(.action.detail)"' <<<"$json" >"$AR_RESULT.tmp" &&
        mv -f -- "$AR_RESULT.tmp" "$AR_RESULT" || return 1 ;;
    '') ;;
    *) return 1 ;;
  esac
}

ar_consume() {
  rm -f -- "$AR_RESULT" || return 1
  [[ -z "$AR_RECEIPT" ]] || ar_ledger consume "$AR_GENERATION" "$AR_RECEIPT"
}

# 批准开工(backlog→ready,agent 可做);bug 首站是 AI 巡检站,PatrolEngine 会派给 AI。失败下 tick 重试。
ar_ticket_state() { # <ticket> → "status version"(读不到则空)
  task_cli "$AR_TASK_UID" ticket get "$1" 2>/dev/null \
    | jq -r '"\(.ticket.status // "") \(.ticket.version // "")"' 2>/dev/null || true
}

ar_approve() { # <ticket> [version]
  local tid="$1" ver="${2:-}" st=""
  if [[ -z "$ver" ]]; then
    read -r st ver <<<"$(ar_ticket_state "$tid")"
    # 已不在待立项(上次批准其实成功但响应丢了、已被 AI 认领、已关单)→ 视为已批准。
    if [[ -n "$st" && "$st" != backlog ]]; then
      ar_set approved 1; ar_log "$tid 已是 $st,视为已批准"; return 0
    fi
  fi
  [[ -n "$ver" ]] || { ar_log "批准 $tid:读不到版本,下 tick 重试"; return 1; }
  if task_cli "$AR_TASK_UID" ticket approve "$tid" --expected-version "$ver" --owner "agent:$AR_ACTOR" >/dev/null 2>&1; then
    ar_set approved 1
    ar_log "已批准开工 $tid"
    return 0
  fi
  read -r st _ <<<"$(ar_ticket_state "$tid")"
  if [[ -n "$st" && "$st" != backlog ]]; then
    ar_set approved 1; ar_log "$tid 批准返回失败但已是 $st,视为已批准"; return 0
  fi
  ar_log "批准 $tid 失败,下 tick 重试"
  return 1
}

# 升级是否已完成(开单且批准)。未完成的升级在触发条件消失后也不能丢。
ar_escalation_pending() {
  [[ -n "$(ar_get need_escalate)" || -n "$(ar_get ticket)" ]] || return 1
  [[ -z "$(ar_get ticket)" || "$(ar_get approved)" != 1 ]]
}

ar_escalate() { # <why>
  local why="$1" title body out tid ver decision tag rc
  if [[ -n "$(ar_get ticket)" ]]; then
    [[ "$(ar_get approved)" == 1 ]] || ar_approve "$(ar_get ticket)" || true
    return 0
  fi
  tag="[dogfood-recovery-$AR_GENERATION]"
  title="$tag selfhost 自动恢复未收敛:$(ar_get reasons | cut -c1-80)"
  body="autorecover 自动升级(OCV5-420,无人值守)。

- 事件:$(ar_get id),开始 $(date -u -d "@$(ar_get started)" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || ar_get started)
- 触发:$(ar_get reasons)
- 升级原因:$why
- 已做:恢复动作 $(ar_get attempts) 次,最后结果 rc=$(ar_get last_rc) $(ar_get last_out)
- live:$(lease_live_rel_path)
- 现场:看护日志 /var/log/openclaude-v5-selfhost-watch.log;列车日志 /opt/openclaude/tmp/lease-trains/;cutover 日志 /opt/openclaude/tmp/cutover-*.log

autorecover 仍每 ${AR_PROBE_EVERY_SEC}s 探测一次,恢复后会在本单留言并自动归档标记、结束列车。请复现、定位、修复并走个人版发布。"
  ar_set need_escalate "$why" || return 1
  decision="$(ar_ledger ticket "$AR_GENERATION")" || return 1
  case "$decision" in
    create)
      rc=0
      out="$(task_cli "$AR_TASK_UID" ticket create --project-id "$AR_PROJECT_ID" --type bug --priority P1 \
        --labels selfhost,release,autorecover --title "$title" --body "$body" 2>/dev/null)" || rc=$?
      if (( rc == 127 )); then
        # Only a confirmed missing CLI is safe to retry without a receipt.
        ar_ledger ticket "$AR_GENERATION" not-started >/dev/null || return 1
        return 1
      fi
      (( rc == 0 )) || { ar_log "升级结果不明，按 $tag 查账，不重复开单"; return 1; }
      tid="$(jq -er '.ticket.identifier' <<<"$out")" || return 1
      ver="$(jq -r '.ticket.version // empty' <<<"$out")" || return 1 ;;
    lookup)
      out="$(task_cli "$AR_TASK_UID" ticket list --project-id "$AR_PROJECT_ID" --label autorecover \
        --q "$tag" --limit 2 2>/dev/null)" || return 1
      tid="$(jq -er --arg tag "$tag " 'select(.total==1 and (.items|length)==1)
        | .items[0] | select(.title|startswith($tag)) | .identifier' <<<"$out")" ||
        { ar_log "升级 $tag 未查到唯一工单，保留现场不重放"; return 1; }
      ver="" ;;
    *) tid="$decision"; ver="" ;;
  esac
  [[ "$tid" =~ ^[A-Za-z0-9]+-[0-9]+$ ]] || return 1
  ar_ledger ticket "$AR_GENERATION" "$tid" >/dev/null || return 1
  ar_set ticket "$tid" || return 1
  ar_set approved 0
  ar_log "已升级 $tid"
  ar_approve "$tid" "$ver" || true
  ar_alert critical autorecover_escalated "自动恢复未收敛,已开 $tid 派给 AI:$why"
}

ar_close_incident() {
  local tid
  tid="$(ar_get ticket)"
  ar_ledger close "$AR_GENERATION" || return 1
  if [[ -n "$tid" ]]; then
    task_cli "$AR_TASK_UID" ticket comment "$tid" --body "autorecover:事件 $(ar_get id) 现场已恢复(标记已归档、列车已结算),$(date -u +%Y-%m-%dT%H:%M:%SZ)。$( [[ -n "$(ar_get need_escalate)" ]] && echo "注意:升级原因 $(ar_get need_escalate) 仍成立(如同 target 重跑超限,发布已停止),需修复后 push 新 tip 再 register。" )根因仍需按本单排查。" >/dev/null 2>&1 \
      || ar_log "自愈留言失败 $tid(不影响结束事件)"
  fi
  ar_alert info autorecover_closed "自动恢复事件 $(ar_get id) 已结束:$(ar_get reasons);动作 $(ar_get attempts) 次${tid:+;工单 $tid}"
  ar_archive
}

ar_archive() {
  mkdir -p -- "$AR_STATE_DIR/history" || return 1
  mv -f -- "$AR_INCIDENT" "$AR_STATE_DIR/history/$(ar_get id)-g$AR_GENERATION.env" || return 1
  rm -f -- "$AR_RESULT"
  ar_log "事件结束"
}

# 测试隔离:lease.db 被改到别处(测试夹具)却没同时把 autorecover 状态目录改走,就什么都不做,
# 免得测试里造的 recovery_required 列车在宿主上触发真恢复动作。OC_V5_AUTORECOVER=off 显式关闭。
ar_enabled() {
  [[ "${OC_V5_AUTORECOVER:-on}" != off ]] || return 1
  if [[ "${LEASE_DB:-}" != /var/lib/openclaude-v5-selfhost/lease.db && -z "${OC_V5_AUTORECOVER_DIR:-}" ]]; then
    return 1
  fi
}

ar_lock_skip_total() { # <now>
  local now="$1" acc since cur=0
  acc="$(ar_get lock_skip_sec)"; acc="${acc:-0}"
  since="$(ar_get lock_skip_since)"; since="${since:-0}"
  if (( since > 0 && now > since )); then
    cur=$((now - since))
  fi
  printf '%s' "$((acc + cur))"
}

ar_lock_skip_open_wait() { # <start_ts>
  local start_ts="$1" since closed eff
  closed="$(ar_get lock_skip_closed_until)"; closed="${closed:-0}"
  eff="$start_ts"
  (( closed > eff )) && eff="$closed"
  since="$(ar_get lock_skip_since)"; since="${since:-0}"
  if (( since == 0 )); then
    ar_set lock_skip_since "$eff"
  fi
  ar_set lock_skip_had_wait 1
}

ar_lock_skip_open_rc75() { # <start_ts>
  local start_ts="$1" since closed eff
  closed="$(ar_get lock_skip_closed_until)"; closed="${closed:-0}"
  eff="$start_ts"
  (( closed > eff )) && eff="$closed"
  since="$(ar_get lock_skip_since)"; since="${since:-0}"
  # 区间并集合并:若 wait 已开窗在后,向前扩到 eff 而不重复结算重叠段
  if (( since == 0 || eff < since )); then
    ar_set lock_skip_since "$eff"
  fi
  ar_set lock_skip_had_wait 0
}

ar_lock_skip_close() { # <end_ts>
  local end_ts="$1" acc since closed
  since="$(ar_get lock_skip_since)"; since="${since:-0}"
  if (( since > 0 )); then
    acc="$(ar_get lock_skip_sec)"; acc="${acc:-0}"
    if (( end_ts > since )); then
      ar_set lock_skip_sec "$((acc + end_ts - since))"
    fi
    closed="$(ar_get lock_skip_closed_until)"; closed="${closed:-0}"
    if (( end_ts > closed )); then
      ar_set lock_skip_closed_until "$end_ts"
    fi
    ar_set lock_skip_since 0
  fi
  ar_set lock_skip_had_wait 0
}

# 已结算的恢复动作次数:先查动作单元、再在其不活跃时复查结果文件。
# 动作退出前会原子发布 AR_RESULT,此顺序消除「先判无文件、随后写完退出、再判单元已停」的瞬时窗口竞态。
ar_settled_attempts() {
  local attempts
  attempts="$(ar_get attempts)"; attempts="${attempts:-0}"
  if ar_unit_active "$AR_ACTION_UNIT.service" || [[ -f "$AR_RESULT" ]]; then
    attempts=$(( attempts > 0 ? attempts - 1 : 0 ))
  fi
  printf '%s' "$attempts"
}

ar_check_escalation() { # <now> <attempts>   返回 10 表示本 tick 刚新建工单
  local now="$1" attempts="$2" started skip_total effective had_ticket=0
  [[ -n "$(ar_get ticket)" ]] && had_ticket=1
  started="$(ar_get started)"; started="${started:-$now}"
  skip_total="$(ar_lock_skip_total "$now")"
  effective=$((now - started - skip_total))
  (( effective < 0 )) && effective=0

  if [[ -n "$(ar_get need_escalate)" ]]; then
    ar_escalate "$(ar_get need_escalate)" || return 0
  elif (( attempts >= AR_RESTORE_MAX )) && [[ "$(ar_get last_rc)" != 0 ]]; then
    ar_escalate "两级兜底已自动重试 $attempts 次仍未恢复" || return 0
  elif (( skip_total >= AR_LOCK_SKIP_MAX_SEC )); then
    ar_escalate "恢复锁持续占用超过 ${AR_LOCK_SKIP_MAX_SEC}s 未能执行自动恢复" || return 0
  elif (( effective >= AR_ESCALATE_AFTER_SEC )); then
    if (( skip_total > 0 )); then
      ar_escalate "事件超过 ${AR_ESCALATE_AFTER_SEC}s 未恢复(已扣除锁跳过 ${skip_total}s)" || return 0
    else
      ar_escalate "事件超过 ${AR_ESCALATE_AFTER_SEC}s 未恢复" || return 0
    fi
  elif [[ -n "$(ar_get ticket)" && "$(ar_get approved)" != 1 ]]; then
    ar_approve "$(ar_get ticket)" || true
    return 0
  else
    return 0
  fi
  [[ "$had_ticket" == 0 && -n "$(ar_get ticket)" ]] && return 10
  return 0
}

autorecover_tick() {
  AR_BLOCK_DISPATCH=0 AR_GENERATION="" AR_RECEIPT="" AR_TRAIN="" AR_REVISION=""
  lease_release_policy_held && { ar_log "release-policy hold: no automatic recovery"; return 0; }
  local why now rc out attempts last mode delay skip_since esc_rc=0
  ar_enabled || return 0
  AR_BLOCK_DISPATCH=1
  why="$(ar_incident_active)" || return 1
  if [[ "$(lease_sql "SELECT count(*) FROM sqlite_master WHERE name='release_action_revision_v1';")" != 1 ]]; then
    ar_ledger init || return 1
  fi
  if [[ -z "$why" && ! -f "$AR_INCIDENT" ]]; then
    [[ "$(lease_sql "SELECT count(*) FROM release_incident_v1 WHERE closed IS NULL;")" == 0 ]] || return 1
    AR_BLOCK_DISPATCH=0
    return 0
  fi
  mkdir -p -- "$AR_STATE_DIR" || return 1
  now="$(ar_now)"
  if [[ ! -f "$AR_INCIDENT" ]]; then
    printf 'id=ar-%s\nstarted=%s\nattempts=0\nlast=0\nlock_skip_sec=0\nlock_skip_since=0\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$now" >"$AR_INCIDENT.tmp" &&
      mv -f -- "$AR_INCIDENT.tmp" "$AR_INCIDENT" || return 1
    rm -f -- "$AR_RESULT" || return 1
    ar_log "新事件:$why"
    ar_alert warning autorecover_started "自动恢复接管:$why"
  fi
  ar_sync "$why" || return 1
  if [[ -z "$why" ]]; then
    ar_unit_active "$AR_ACTION_UNIT.service" && return 0
    ar_consume || return 1
    if ar_escalation_pending; then
      ar_escalate "$(ar_get need_escalate)"
      ar_escalation_pending && { ar_log "现场已恢复,但升级未完成,事件保留到开单并批准为止"; return 0; }
    fi
    ar_close_incident || return 1
    AR_BLOCK_DISPATCH=0
    return 0
  fi
  ar_set reasons "$why"
  # 向后兼容旧版 incident.env(无 lock_skip_since 且已在 rc=75 等待中)
  if [[ -z "$(ar_get lock_skip_since)" && "$(ar_get last_rc)" == 75 ]]; then
    if [[ "$(ar_get attempts)" == 0 ]]; then
      ar_set lock_skip_since "$(ar_get started)"
    else
      ar_set lock_skip_since "$now"
    fi
  fi
  # 1 不抢(OCV5-818: 发布列车/cutover survivor 阻塞期间记入跳过窗口,不空耗 1800s 升级时钟,仍受 AR_LOCK_SKIP_MAX_SEC 上限约束;
  # 失败次数上限仅用已结算次数,避免待消费 AR_RESULT 与旧 last_rc 组合误升级)
  if lease_deploy_process_running; then
    ar_lock_skip_open_wait "$now"
    ar_log "发布在跑,等待"
    ar_check_escalation "$now" "$(ar_settled_attempts)" || true
    return 0
  fi
  if ar_unit_active "$AR_SURVIVOR_UNIT"; then
    ar_lock_skip_open_wait "$now"
    ar_log "cutover survivor 仍在,等待"
    ar_check_escalation "$now" "$(ar_settled_attempts)" || true
    return 0
  fi
  if ar_unit_active "$AR_ACTION_UNIT.service"; then ar_log "上一个恢复动作仍在跑"; return 0; fi
  # The watch proves availability, not the rollback tuple. Do not let a
  # green watch close this incident or run a second restore over both slots.
  # Only the verified rollback owner may archive this persistent lock.
  if [[ "$why" == *dual-slot-recovery* || -e "$AR_DUAL_LOCK" || -L "$AR_DUAL_LOCK" ]]; then
    if [[ -f "$AR_RESULT" ]]; then
      ar_consume || return 1
      ar_set last 0 || return 1
    fi
    ar_log "双槽回滚待核对，保留列车、在飞任务和两槽，禁止自动补偿"
    ar_escalate "双槽回滚未核实；检查 frontdoor、PG、leader/VIP、在飞与版本指针，不能仅据健康绿解锁" || return 1
    return 0
  fi
  # 2 读上一个动作结果(先判结果再决定合并或结算 wait 区间,避免 wait 与 rc=75 重复计费或陈旧 last 截断 wait)
  if [[ -f "$AR_RESULT" ]]; then
    rc="$(sed -n 's/^rc=//p' "$AR_RESULT" | head -n1)"
    out="$(sed -n 's/^out=//p' "$AR_RESULT" | head -n1)"
    ar_set last_rc "${rc:-?}"; ar_set last_out "$(printf '%s' "$out" | tr -cd '[:print:]' | cut -c1-120)"
    ar_log "恢复动作结果 rc=${rc:-?} $out"
    last="$(ar_get last)"; last="${last:-0}"
    if [[ "$rc" == 0 ]]; then
      if [[ "$(ar_get lock_skip_had_wait)" == 1 ]]; then
        ar_lock_skip_close "$now"
      else
        ar_lock_skip_close "$(( last > 0 ? last : now ))"
      fi
      ar_resolve_trains || return 1
      ar_consume || return 1
      [[ -n "$(ar_get need_escalate)" ]] && ar_escalate "$(ar_get need_escalate)"
      return 0   # 标记已由动作归档;下一 tick 若无事件即结束
    fi
    if [[ "$rc" == 75 ]]; then  # 现在不能动(锁/窗口),不计次数,按区间并集合并跳过窗口并下 tick 再来
      ar_lock_skip_open_rc75 "$(( last > 0 ? last : now ))"
      attempts="$(ar_get attempts)"
      attempts="$(( ${attempts:-1} > 0 ? ${attempts:-1} - 1 : 0 ))"
      ar_set attempts "$attempts"
      ar_set last 0
      ar_consume || return 1
      ar_check_escalation "$now" "$attempts" || true
      return 0
    fi
    if [[ "$(ar_get lock_skip_had_wait)" == 1 ]]; then
      ar_lock_skip_close "$now"
    else
      ar_lock_skip_close "$(( last > 0 ? last : now ))"
    fi
    ar_consume || return 1
  elif [[ "$(ar_get lock_skip_had_wait)" == 1 ]]; then
    ar_lock_skip_close "$now"
  fi
  # 3 升级判定
  attempts="$(ar_get attempts)"; attempts="${attempts:-0}"
  last="$(ar_get last)"; last="${last:-0}"
  ar_check_escalation "$now" "$attempts" || esc_rc=$?
  (( esc_rc == 10 )) && return 0
  # 4 退避后发下一次动作
  if (( attempts < AR_RESTORE_MAX )); then
    mode=restore; delay="$(ar_backoff_for "$attempts")"
  else
    mode=probe-only; delay="$AR_PROBE_EVERY_SEC"
  fi
  (( now - last >= delay )) || return 0
  # Charge a real attempt only once the executor has entered. The receipt
  # carries the absolute counter, so replay after a crash cannot increment it.
  if ar_launch_action "$mode" "$((attempts + 1))" "$now"; then
    ar_set attempts "$((attempts + 1))"
    ar_set last "$now"
  fi
}
