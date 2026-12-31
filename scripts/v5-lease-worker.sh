#!/usr/bin/env bash
# v5-lease-worker.sh — selfhost Lease Center 守护 tick(由 systemd timer 每 30s 拉起一次)。
#
# 每 tick 严格顺序(design-v2 §3.2):
#   1 单例 flock(双 worker 防线)
#   2 train 对账:非终态 train 无活 executor → 按 survivor 证据结算 / recovery_required
#   2b autorecover(OCV5-420):recovery_required / manual-recovery / 看护停用 → 自动恢复,不等人
#   2c 优先结算已上线 ride、消费当班失败并优先投递至多 4 条终态回调；告警仍等 PR 查账/过时清理。
#   3 过期:granted 超 ack/heartbeat 且执行器确认退出 → revoked;ride 超 6h → 面板告警(不过期)
#   4 结算:live committed sha ⊇ want_sha → satisfied(同事务写 outbox)
#   5 发车:仅剩余 ride、无 open train、锁可取 → 固定 target_sha 起一班 deploy(锁 fd 继承给执行器)
#   6 投递 outbox(P1:ticket/log;P2:session)
#
# 任何 sqlite 写失败 → 本 tick 放弃该步骤,绝不授权/发车。网络与子进程都在事务外。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/v5-lease-lib.sh
source "$SCRIPT_DIR/v5-lease-lib.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-prewarm.sh"
# OCV5-420:recovery_required / manual-recovery / 看护停用不再等人,由 autorecover 接管。
# shellcheck source=scripts/v5-selfhost-autorecover.sh
source "$SCRIPT_DIR/v5-selfhost-autorecover.sh"
# OCV5-904: 45s 列车合流防抖 + planned 自动快进最新 CI 绿灯 SHA + 宿主 Governor 模式总闸。
# shellcheck source=scripts/lib/v5-lease-train-debounce.sh
source "$SCRIPT_DIR/lib/v5-lease-train-debounce.sh"
# OCV5-957: Fast / Full 双车道唯一权威判定库。
# shellcheck source=scripts/lib/v5-selfhost-lane-policy.sh
source "$SCRIPT_DIR/lib/v5-selfhost-lane-policy.sh"
# 前置 DDL / 爆破半径独立审计门复用库（v5_selfhost_check_blast_radius 等）。
# shellcheck source=scripts/lib/v5-selfhost-train-guards.sh
source "$SCRIPT_DIR/lib/v5-selfhost-train-guards.sh"

WORKER_LOCK="${OC_V5_LEASE_WORKER_LOCK:-/run/openclaude-v5-selfhost/lease-worker.lock}"
WORKER_LOG_DIR="${OC_V5_LEASE_LOG_DIR:-/opt/openclaude/tmp/lease-trains}"
DEPLOY_BIN="${OC_V5_LEASE_DEPLOY_BIN:-$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh}"
TASK_CLI="${OC_V5_LEASE_TASK_CLI:-}"            # 面板 CLI;空 → 自动探测 oc-task,再退到 docker exec 用户容器
TASK_CONTAINER_FMT="${OC_V5_LEASE_TASK_CONTAINER_FMT:-oc-v5-u%s}"   # printf 格式,%s = owner_uid
DRY="${OC_V5_LEASE_DRY:-0}"
RESOURCE="deploy:selfhost"
ACTOR="worker:$$"

wlog() { echo "$(lease_now) [lease-worker] $*"; }

# ---------- 1 单例 ----------
acquire_singleton() {
  mkdir -p "$(dirname "$WORKER_LOCK")" 2>/dev/null || true
  exec 212>"$WORKER_LOCK"
  flock -n 212 || { wlog "另一 worker 在跑,本 tick 退出"; exit 0; }
}

# ---------- 2 train 对账 ----------
train_evidence_json() { # <train_id>
  local live phase committed=0
  live="$(lease_live_rel_path)"
  phase=""
  if [[ -f "$LEASE_SURVIVOR_STATE" && ! -L "$LEASE_SURVIVOR_STATE" ]]; then
    phase="$(jq -er '.phase // empty' "$LEASE_SURVIVOR_STATE" 2>/dev/null || sed -n 's/^phase=//p' "$LEASE_SURVIVOR_STATE" 2>/dev/null | head -1)"
  fi
  [[ -f "$LEASE_SURVIVOR_COMMITTED" ]] && committed=1
  jq -cn --arg live "$live" --arg phase "${phase:-}" --argjson committed "$committed" \
    --arg log "$(train_field "$1" log_path)" \
    '{live:$live,survivor_phase:$phase,committed_marker:$committed,log:$log}'
}

# Linux starttime alone is not unique across boots. The command name in /proc
# can contain spaces or ')' so split only after the final closing parenthesis.
worker_executor_identity() {
  local pid="$1" boot raw
  local -a fields
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  read -r boot </proc/sys/kernel/random/boot_id || return 1
  raw="$(<"/proc/$pid/stat")" || return 1
  read -ra fields <<<"${raw##*) }"
  [[ "$boot" =~ ^[a-f0-9-]{36}$ && "${fields[19]:-}" =~ ^[0-9]+$ ]] || return 1
  [[ "${fields[0]}" != Z && "${fields[0]}" != X ]] || return 2
  printf '%s:%s:%s' "$pid" "$boot" "${fields[19]}"
}

# A mismatched generation only permits a second, fenced check. Never signal
# a process on this evidence. Legacy/missing metadata cannot disown a live PID.
worker_executor_may_own() {
  local pid="$1" stamp="$2" actual
  [[ -n "$pid" && "$pid" != 0 ]] || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  actual="$(worker_executor_identity "$pid" 2>/dev/null)" || {
    [[ $? != 2 ]] || return 1  # zombie
    # A transient read failure / inaccessible procfs is not proof of absence.
    [[ -d "/proc/$pid" ]] || kill -0 "$pid" 2>/dev/null
    return
  }
  [[ "$stamp" =~ ^$pid:[a-f0-9-]{36}:[0-9]+$ ]] || return 0
  [[ "$stamp" == "$actual" ]]
}

# A quiet build is not a failed build. Notify once per train, to the watch
# channel and the original rides' progress cards, never take over a live job.
worker_train_quiet_notice() {
  local id="$1" st="$2" now="$3" log="$WORKER_LOG_DIR/$1.log" mtime added key body
  lease_valid_train_id "$id" || return 0
  if [[ -f "$log" && ! -L "$log" ]]; then
    mtime="$(stat -c %Y -- "$log" 2>/dev/null)" || return 0
    (( now - mtime >= 900 )) || return 0
  fi
  key="train:$id:no-progress"
  body="发布 $id（$st）至少 15 分钟未观察到阶段或日志进展。请核对构建、排空及执行器状态；仍保留在途任务和发布锁，不强退或重复发车。"
  added="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
INSERT OR IGNORE INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,attempts,next_attempt_at,deadline,created_at)
 SELECT '$key','$(lease_transport_id "$key")',t.id,'train_alert',
 CASE WHEN l.ticket_ref IS NULL THEN 'log' ELSE 'ticket' END,coalesce(l.ticket_ref,'-'),
 '$(lease_q "$body")','pending',0,
 strftime('%Y-%m-%dT%H:%M:%SZ','now'),strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds'),
 strftime('%Y-%m-%dT%H:%M:%SZ','now')
 FROM train t LEFT JOIN lease l ON l.id IN (
   SELECT value FROM json_each(CASE WHEN json_valid(t.evidence_json) THEN t.evidence_json END,'$.failureRidesV1'))
   AND l.status='registered' AND l.ticket_ref IS NOT NULL
 WHERE t.id='$id' AND t.status='$st' AND unixepoch('now')-unixepoch(t.updated_at)>=900 ORDER BY l.seq LIMIT 1;
SELECT changes();
INSERT INTO release_notice_v1(lease_id,phase)
 SELECT s.lease_id,'blocked' FROM release_subscription_v1 s JOIN lease l ON l.id=s.lease_id
 WHERE changes()=1 AND l.status='registered' AND l.id IN (
   SELECT value FROM train t,json_each(CASE WHEN json_valid(t.evidence_json) THEN t.evidence_json END,
     '$.failureRidesV1') WHERE t.id='$id');
COMMIT;
SQL
)" || return 1
  [[ "$added" == 1 ]] || return 0
  wlog "$body"
  if ar_enabled; then ar_alert warning train_no_progress "$body"; fi
}

# systemd-run launches an independent unit. A missing PID is not proof that
# the unit is gone (startup gap, main exited but cgroup still draining).
worker_train_unit_vacant() {
  local id="$1" data
  if [[ -z "${INVOCATION_ID:-}" && "$LEASE_DB" != /var/lib/openclaude-v5-selfhost/lease.db ]]; then return 0; fi
  lease_valid_train_id "$id" || return 1
  data="$(timeout 2 "$AR_SYSTEMCTL" show "oc-v5-lease-train-${id#tr-}.service" \
    -p LoadState -p ActiveState -p MainPID -p Job 2>/dev/null)" || return 1
  grep -Eq '^LoadState=(loaded|not-found)$' <<<"$data" &&
    grep -Eq '^ActiveState=(inactive|failed)$' <<<"$data" &&
    grep -qx 'MainPID=0' <<<"$data" && ! grep -q '^Job=.' <<<"$data"
}

worker_reconcile_orphan() (
  local id="$1" st="$2" pid="$3" target="$4" stamp="$5" ev live_sha
  local prepare="${OC_V5_SELFHOST_PREPARE_LOCK:-/run/openclaude-v5-selfhost/prepare.lock}"
  worker_train_unit_vacant "$id" || return 1
  lease_deploy_process_running && return 1
  # Only probe existing locks. Never wait on any deploy or artifact writer.
  if [[ -e "$LEASE_DEPLOY_LOCK" || -L "$LEASE_DEPLOY_LOCK" ]]; then
    [[ -f "$LEASE_DEPLOY_LOCK" && ! -L "$LEASE_DEPLOY_LOCK" ]] || return 1
    exec 7<"$LEASE_DEPLOY_LOCK" && flock -n 7 || return 1
  fi
  if [[ -e "$prepare" || -L "$prepare" ]]; then
    [[ -f "$prepare" && ! -L "$prepare" ]] || return 1
    exec 6<"$prepare" && flock -n 6 || return 1
  fi
  worker_executor_may_own "$pid" "$stamp" && return 1
  ev="$(train_evidence_json "$id")" || return 1
  if [[ "$st" == planned && -z "$pid" ]]; then
    finish_train "$id" failed "planned 超 ${LEASE_TRAIN_PLANNED_STALE_SECONDS}s 无执行器(spawn 前崩溃)" "$ev" "$st" "$pid" "$target"
    return
  fi
  # Typed hold is authoritative even when the old survivor looks green.
  if lease_release_policy_held; then
    finish_train "$id" failed "unresolved release-policy operation; candidate retained; no automatic rerun" "$ev" "$st" "$pid" "$target"
    return
  fi
  local policy_kind policy_doc
  policy_doc="$(train_field "$id" evidence_json)" || return 1
  [[ -n "$policy_doc" ]] || policy_doc='{}'
  policy_kind="$(jq -er '
    if type!="object" then "invalid"
    elif has("releasePolicy") or has("releasePolicyAcceptance") or has("releasePolicyOwner")
    then "policy" else "legacy" end' <<<"$policy_doc")" || policy_kind=invalid
  if [[ "$policy_kind" != legacy ]]; then
    wlog "policy train $id lacks owner terminal acceptance; no live-SHA inference"
    return 1
  fi
  # 执行器已死,看权威证据
  if live_sha="$(lease_live_committed_sha)" && lease_sha_contained "$target" "$live_sha" && [[ "$live_sha" == "$target" ]]; then
    finish_train "$id" committed "执行器退出;live committed sourceCommit=$live_sha 等于 target(对账结算)" "$ev" "$st" "$pid" "$target" || return 1
  elif live_sha="$(lease_live_committed_sha)"; then
    finish_train "$id" failed "执行器退出;live committed 但 sourceCommit=${live_sha:0:12} ≠ target ${target:0:12}(本班未上线)" "$ev" "$st" "$pid" "$target" || return 1
  else
    # survivor 处于未提交 mutation,或 live 不可读 → recovery_required,由 autorecover 接管
    finish_train "$id" recovery_required "执行器退出且 survivor 非 committed(uncommitted mutation / 宿主重启丢证据)。暂停发车,autorecover 确认现场稳定绿后自动结束并重跑。" "$ev" "$st" "$pid" "$target" || return 1
    enqueue_train_alert "$id" recovery_required "执行器 pid=${pid:-?} 已退;survivor 证据 $ev"
  fi
)

reconcile_trains() {
  local rows id st pid target now stale quiet stamp
  rows="$(lease_sql "SELECT id||'|'||status||'|'||COALESCE(executor_pid,'')||'|'||target_sha||'|'||unixepoch('now')
      ||'|'||(created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_TRAIN_PLANNED_STALE_SECONDS} seconds'))
      ||'|'||coalesce(unixepoch('now')-unixepoch(updated_at)>=900
        AND NOT EXISTS(SELECT 1 FROM outbox o WHERE o.id='train:'||t.id||':no-progress'),0)
      ||'|'||coalesce(CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json,'$.executorV1') END,'')
    FROM train t WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed','recovery_required');")"
  [[ -n "$rows" ]] || return 0
  while IFS='|' read -r id st pid target now stale quiet stamp; do
    [[ -n "$id" ]] || continue
    if [[ "$st" == planned && -z "$pid" && "$stale" != 1 ]]; then continue; fi
    if ! worker_executor_may_own "$pid" "$stamp" &&
        worker_reconcile_orphan "$id" "$st" "$pid" "$target" "$stamp"; then
      continue
    fi
    if [[ "$quiet" == 1 ]]; then
      worker_train_quiet_notice "$id" "$st" "$now" || wlog "train $id 进度告警稍后重试"
    fi
  done <<<"$rows"
}

finish_train() { # <id> <status> <reason> <evidence_json> [snapshot status, pid, target]
  local now evidence_merge guard="AND status='planned' AND executor_pid IS NULL" changed; now="$(lease_now)"
  if (( $# == 7 )); then
    guard="AND status='$(lease_q "$5")' AND coalesce(CAST(executor_pid AS TEXT),'')='$(lease_q "$6")' AND target_sha='$(lease_q "$7")'"
  fi
  evidence_merge="$(lease_json_object_merge_sql evidence_json "$4")" || return 1
  changed="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
UPDATE train SET status='$2', reason='$(lease_q "$3")', evidence_json=$evidence_merge,
       rel_path=$( [[ "$2" == committed ]] && printf "'%s'" "$(lease_q "$(lease_live_rel_path)")" || printf 'rel_path' ),
       finished_at='$now', updated_at='$now'
 WHERE id='$1' AND status NOT IN ('committed','failed') $guard;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$1','train-$2','$ACTOR','$(lease_q "$3")','$now' WHERE changes()=1;
SELECT changes();
COMMIT;
SQL
)" || { wlog "finish_train $1 写失败,放弃"; return 1; }
  [[ "$changed" == 1 ]] || return 1
  wlog "train $1 → $2: $3"
}

enqueue_train_alert() { # <train_id> <status> <reason>
  local body key="train:$1:$2"
  body="$(lease_body_train_alert "$1" "$2" "$3")"
  # train 告警没有 lease 归属,投到最近一条 open ride 的 ticket(有则),否则 log。
  local tk
  tk="$(lease_sql "SELECT ticket_ref FROM lease WHERE resource='$RESOURCE' AND status='registered' AND ticket_ref IS NOT NULL ORDER BY seq DESC LIMIT 1;")"
  lease_tx <<SQL || true
BEGIN IMMEDIATE;
$(lease_outbox_sql "$key" "$1" train_alert "$( [[ -n "$tk" ]] && echo ticket || echo log )" "${tk:--}" "$body")
COMMIT;
SQL
}

# ---------- 2c PR 预登记解析 (OCV5-1191) ----------
# 扫描独立表 pr_lease 中到期轮询的 waiting 行（对旧 worker / 回滚完全不可见）：
# - 受单 tick 数量与时长预算保护（OC_V5_LEASE_PR_MAX_PER_TICK / OC_V5_LEASE_PR_TICK_BUDGET_SEC），
#   按 last_poll_at 公平轮转，错误按指数退避，绝不饿死 ready SHA 发车与 outbox 投递；
# - 仍 OPEN 且 base 匹配 → 更新轮询时间戳等待下 tick；
# - CLOSED / base 偏移 → CAS(changes()==1) 置 failed 并同事务写 outbox（并发 cancel 时无副作用）；
# - MERGED 且 mergeCommitSha 已在 origin/$LEASE_BRANCH：
#     * 若 live 已含 → CAS 直接 satisfied 并写 outbox；
#     * 否则在单 BEGIN IMMEDIATE 事务中复用 _lp_open/_li_open 准入检查：
#       - 若与现存显式 release-policy / allow-inflight 冲突 → 留在 pr_lease 延后重试（绝不卡死队列）；
#       - 若存在 (owner, owner_uid, callback_session_key, ticket_ref) 完全等价且非 policy 的 ready ride →
#         保留更严车道（full 优先，必要时原子升级目标行 lane=full，若 open 非 full train 在飞则延后）并取消本行；
#       - 否则原子升格进 lease 表（复用同一 id，保留 pr_lease.created_at 作意图时间，
#         result_json.prResolution.resolvedAt 记就绪时间供防抖/CI 宽限使用，同事务 supersede 旧 ride 且 full 优先）。
# P2 #5/#7: CAS 终态迁移（区分“正常 CAS 未命中”与“真 SQLite 错误”，绝不中止整个 tick）；
# 并在同一事务内写入一条终态墓碑归属记录到 lease 表（status 为 failed/satisfied，绝非 ready），
# 确保即便回滚到旧版 worker 消费共享 outbox，也能准确反查 owner_uid / ticket_ref 完成会话降级投递。
transition_pr_lease_with_outbox() { # <id> <waiting snapshot predicate> <to> <detail> <body> [extra_set_sql] [terminal_sha] [drift_head]
  local id="$1" from=waiting pr_match="${2:?missing PR snapshot}" to="$3" detail="$4" body="$5" extra_set="${6:-}" tsha="${7:-}" tk tt
  IFS=$'\t' read -r tk tt < <(pr_lease_callback_target "$id")
  local result_patch result_merge now changed="" drift_head="${8:-}" delay=0
  now="$(lease_now)"
  # Stop the old merge immediately. Only its session notification gets a
  # re-lock window; never infer the replacement from the abbreviated message.
  if [[ "$tk" == session && "$to" == failed ]] && lease_valid_sha "$drift_head"; then
    result_patch="$(jq -cn --arg d "$detail" --arg h "$drift_head" '{detail:$d,prHeadDrift:{actualSha:$h}}')" || return 1
    if (( LEASE_NOTIFY_DEADLINE_SECONDS > 60 )); then delay=60; fi
  else
    result_patch="$(jq -cn --arg d "$detail" '{detail:$d}')" || return 1
  fi
  result_merge="$(lease_json_object_merge_sql result_json "$result_patch")" || return 1
  if ! changed="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
CREATE TEMP TABLE _pr_cas(changed INTEGER);
UPDATE pr_lease
   SET status='$to', result_json=$result_merge, updated_at='$now' $extra_set
 WHERE $pr_match;
INSERT INTO _pr_cas VALUES(changes());
INSERT OR IGNORE INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,callback_agent_id,
                            want_sha,ticket_ref,notify_deadline,result_json,lane,created_at,updated_at)
 SELECT p.id,p.resource,p.mode,'$to',p.owner,p.owner_uid,p.callback_session_key,p.callback_agent_id,
        $( [[ -n "$tsha" ]] && printf "'%s'" "$(lease_q "$tsha")" || printf NULL ),
        p.ticket_ref,p.notify_deadline,p.result_json,p.lane,p.created_at,'$now'
   FROM pr_lease p
  WHERE p.id='$(lease_q "$id")' AND (SELECT changed FROM _pr_cas)=1;
INSERT OR IGNORE INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,attempts,next_attempt_at,deadline,created_at)
 SELECT '$(lease_q "lease:$id:$to")','$(lease_transport_id "lease:$id:$to")','$(lease_q "$id")','$to','$(lease_q "$tk")','$(lease_q "$tt")','$(lease_q "$body")',
        'pending',0,strftime('%Y-%m-%dT%H:%M:%SZ','now','+$delay seconds'),
        strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds'),'$now'
  WHERE (SELECT changed FROM _pr_cas)=1;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$(lease_q "$id")','$to','$ACTOR','$(lease_q "$detail")','$now'
  WHERE (SELECT changed FROM _pr_cas)=1;
COMMIT;
SELECT changed FROM _pr_cas;
SQL
)"; then
    wlog "pr_lease $id $from→$to 写失败"
    return 1
  fi
  if [[ "$changed" == 1 ]]; then
    wlog "pr_lease $id $from→$to: $detail"
  else
    wlog "· [pr-resolve] pr_lease $id $from→$to CAS 未命中(已取消或换锁)，无副作用跳过"
  fi
  return 0
}

_pr_poll_backoff_sec() { # <attempts> -> seconds (30*2^min(n,4), cap 300)
  local n="${1:-0}" s
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  (( n > 4 )) && n=4
  s=$(( 30 * (1 << n) ))
  (( s > 300 )) && s=300
  printf '%s\n' "$s"
}

resolve_pr_leases() {
  local due_hint="${1:-}"
  [[ "$due_hint" != 0 ]] || return 0
  local rows max_prs max_rows max_merges budget_sec start_epoch
  max_prs="${OC_V5_LEASE_PR_MAX_PER_TICK:-$LEASE_PR_MAX_PER_TICK}"
  max_rows="${OC_V5_LEASE_PR_MAX_ROWS_PER_TICK:-$LEASE_PR_MAX_ROWS_PER_TICK}"
  max_merges="${OC_V5_LEASE_PR_MAX_MERGES_PER_TICK:-$LEASE_PR_MAX_MERGES_PER_TICK}"
  budget_sec="${OC_V5_LEASE_PR_TICK_BUDGET_SEC:-$LEASE_PR_TICK_BUDGET_SEC}"
  [[ "$max_prs" =~ ^[1-9][0-9]*$ ]] || max_prs=5
  [[ "$max_rows" =~ ^[1-9][0-9]*$ ]] || max_rows=15
  [[ "$max_merges" =~ ^[1-9][0-9]*$ ]] || max_merges=2
  [[ "$budget_sec" =~ ^[1-9][0-9]*$ ]] || budget_sec=35
  start_epoch="$(date -u +%s)"

  # OCV5-1222: a relock retains both id and waiting, even within the same second.
  # Snapshot the whole merge intent (including legacy rows without intentId).
  # Hex keeps the pipe-delimited row unambiguous. Lane upgrades are independent.
  local intent_sql="hex(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.prAutoMerge') END)"
  local intent_hex pr_match
  rows="$(lease_sql "SELECT id||'|'||want_pr||'|'||owner||'|'||owner_uid||'|'||COALESCE(callback_session_key,'')||'|'||COALESCE(ticket_ref,'')||'|'||COALESCE(lane,'auto')||'|'||poll_attempts
                          ||'|'||COALESCE(CASE WHEN json_valid(result_json) AND json_extract(result_json,'$.prAutoMerge.enabled')=1 THEN 1 ELSE 0 END, 0)
                          ||'|'||COALESCE(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.prAutoMerge.lockedHeadSha') END, '')
                          ||'|'||COALESCE(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.prAutoMerge.mergeMethod') END, 'squash')
                          ||'|'||COALESCE(CASE WHEN json_valid(result_json) AND json_extract(result_json,'$.prAutoMerge.deleteBranch')=0 THEN 0 ELSE 1 END, 1)
                          ||'|'||$intent_sql
                       FROM pr_lease
                      WHERE resource='$RESOURCE'
                        AND status='waiting'
                        AND mode='ride'
                        AND (next_poll_at IS NULL OR next_poll_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now'))
                      ORDER BY COALESCE(last_poll_at,'') ASC, seq ASC
                      LIMIT $max_rows;")" || return 0
  [[ -n "$rows" ]] || return 0

  local -A pr_cache_state=()
  local -A pr_cache_json=()
  local -A pr_cache_err=()
  local -A pr_ci_cache=()
  local -A pr_req_checks_cache=()
  local queried_prs=0 processed_rows=0 merged_prs=0 fetched=0 tip=""
  local id pr_num owner uid sk tk lane poll_attempts am_enabled am_locked_sha am_method am_del_branch
  local pr_json pr_state pr_base pr_head_sha pr_draft pr_mergeable pr_mergeable_state pr_merge_sha pr_merged_at pr_url now backoff rem q_timeout eff_timeout

  while IFS='|' read -r id pr_num owner uid sk tk lane poll_attempts am_enabled am_locked_sha am_method am_del_branch intent_hex; do
    [[ -n "$id" && -n "$pr_num" ]] || continue
    [[ "$intent_hex" =~ ^[0-9A-F]*$ ]] || continue
    pr_match="id='$(lease_q "$id")' AND status='waiting' AND $intent_sql='$intent_hex'"
    # P1 #3: 每行（含缓存命中）均检查总时长与行数硬预算，确保绝不挤占发车、结算与 outbox 投递。
    rem=$(( budget_sec - ($(date -u +%s) - start_epoch) ))
    if (( processed_rows >= max_rows || rem <= 0 )); then
      wlog "⏱ [pr-resolve] 达本 tick 预算(rows=${processed_rows}/${max_rows}, queried=${queried_prs}/${max_prs}, budget=${budget_sec}s)，剩余等待 PR 留待下 tick 轮转"
      break
    fi
    processed_rows=$((processed_rows + 1))

    if ! lease_valid_pr "$pr_num"; then
      wlog "⚠ [pr-resolve] pr_lease $id 含非法 want_pr=$pr_num，跳过"
      continue
    fi

    if [[ -z "${pr_cache_state[$pr_num]:-}" ]]; then
      if (( queried_prs >= max_prs )); then
        wlog "⏱ [pr-resolve] 达本 tick PR 查询上限(queried=${queried_prs}/${max_prs})，剩余等待 PR 留待下 tick 轮转"
        break
      fi
      queried_prs=$((queried_prs + 1))
      q_timeout="${OC_V5_LEASE_PR_QUERY_TIMEOUT_SEC:-$LEASE_PR_QUERY_TIMEOUT_SEC}"
      [[ "$q_timeout" =~ ^[1-9][0-9]*$ ]] || q_timeout=8
      eff_timeout="$q_timeout"
      (( rem < eff_timeout )) && eff_timeout="$rem"
      if pr_json="$(OC_V5_LEASE_PR_QUERY_TIMEOUT_SEC="$eff_timeout" lease_query_pr_status "$pr_num" 2>&1)"; then
        pr_cache_state[$pr_num]="ok"
        pr_cache_json[$pr_num]="$pr_json"
      else
        pr_cache_state[$pr_num]="err"
        pr_cache_err[$pr_num]="${pr_json:0:200}"
        wlog "⚠ [pr-resolve] 查询 PR #$pr_num 失败(退避重试): ${pr_json:0:200}"
      fi
    fi

    now="$(lease_now)"
    if [[ "${pr_cache_state[$pr_num]}" != "ok" ]]; then
      backoff="$(_pr_poll_backoff_sec "$poll_attempts")"
      lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now',
       next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+${backoff} seconds'),
       poll_attempts=poll_attempts+1,
       last_error='$(lease_q "${pr_cache_err[$pr_num]:-query failed}")',
       updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
      continue
    fi

    pr_json="${pr_cache_json[$pr_num]}"
    pr_state="$(jq -r '.state' <<<"$pr_json")"
    pr_base="$(jq -r '.baseRef' <<<"$pr_json")"
    pr_head_sha="$(jq -r '.headSha // ""' <<<"$pr_json")"
    pr_draft="$(jq -r '(.draft // false) | tostring' <<<"$pr_json")"
    pr_mergeable="$(jq -r 'if .mergeable == true then "true" elif .mergeable == false then "false" else "null" end' <<<"$pr_json")"
    pr_mergeable_state="$(jq -r '.mergeableState // ""' <<<"$pr_json")"
    pr_merge_sha="$(jq -r '.mergeCommitSha' <<<"$pr_json")"
    pr_merged_at="$(jq -r '.mergedAt' <<<"$pr_json")"
    pr_url="$(jq -r '.url' <<<"$pr_json")"

    if [[ "$pr_base" != "$LEASE_BRANCH" ]]; then
      transition_pr_lease_with_outbox "$id" "$pr_match" failed "PR #$pr_num 目标分支偏移($pr_base ≠ $LEASE_BRANCH)" \
        "$(lease_body_pr_base_mismatch "$id" "$pr_num" "$pr_base" "$LEASE_BRANCH" "$pr_url")" || true
      continue
    fi

    # OCV5-1203: OPEN PR 若开启了锁 SHA 自动代合（--auto-merge），校验精确 headSha + 可合入状态，
    # 绿灯后直接走宿主机 /usr/local/bin/gh pr merge --match-head-commit（完整经过 gh-pr-merge-guard 机械 DDL 审计）；
    # 合并成功后即时重查 PR 状态并无缝落入下方 MERGED 分支，在同一 tick 完成原子升格。
    if [[ "$pr_state" == "OPEN" ]]; then
      if [[ "$am_enabled" != "1" ]]; then
        lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now', next_poll_at='$now', poll_attempts=0, last_error=NULL, updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
        wlog "⏳ [pr-wait] pr_lease $id 等待 PR #$pr_num 合入 $LEASE_BRANCH"
        continue
      fi

      if ! lease_valid_sha "$am_locked_sha"; then
        transition_pr_lease_with_outbox "$id" "$pr_match" failed "PR #$pr_num 自动代合元数据缺失合法 lockedHeadSha" \
          "$(lease_body_pr_merge_blocked "$id" "$pr_num" "${am_locked_sha:-missing}" "prAutoMerge.lockedHeadSha 非法或缺失" "$pr_url")" || true
        continue
      fi
      if [[ "$pr_head_sha" != "$am_locked_sha" ]]; then
        transition_pr_lease_with_outbox "$id" "$pr_match" failed "PR #$pr_num head SHA 漂移(locked=${am_locked_sha:0:12} actual=${pr_head_sha:0:12})" \
          "$(lease_body_pr_head_drifted "$id" "$pr_num" "$am_locked_sha" "${pr_head_sha:-empty}" "$pr_url")" "" "" "$pr_head_sha" || true
        continue
      fi
      if [[ "$pr_draft" == "true" ]]; then
        lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now', next_poll_at='$now', poll_attempts=0, last_error='waiting-pr-draft', updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
        wlog "⏳ [pr-automerge] pr_lease $id: PR #$pr_num 当前为 draft，暂不自动代合"
        continue
      fi
      if [[ "$pr_mergeable" == "false" || "$pr_mergeable_state" == "dirty" ]]; then
        transition_pr_lease_with_outbox "$id" "$pr_match" failed "PR #$pr_num 存在合并冲突(mergeable=$pr_mergeable state=$pr_mergeable_state)" \
          "$(lease_body_pr_merge_conflict "$id" "$pr_num" "$am_locked_sha" "$pr_url")" || true
        continue
      fi
      local pr_merge_ready=0 pr_merge_ready_note="" req_chk_st="" req_chk_detail=""
      if [[ "$pr_mergeable" == "true" && ( "$pr_mergeable_state" == "clean" || "$pr_mergeable_state" == "has_hooks" ) ]]; then
        pr_merge_ready=1
        pr_merge_ready_note="state=$pr_mergeable_state"
      elif [[ "$pr_mergeable" == "true" && "$pr_mergeable_state" == "unstable" ]]; then
        rem=$(( budget_sec - ($(date -u +%s) - start_epoch) ))
        if (( rem < 5 )); then
          wlog "⏱ [pr-automerge] 达本 tick 预算(rem=${rem}s)，PR #$pr_num (unstable) required checks 校验留待下 tick"
          continue
        fi
        local req_cache_key="${pr_base}:${am_locked_sha}" req_chk_out=""
        if [[ -n "${pr_req_checks_cache[$req_cache_key]:-}" ]]; then
          req_chk_out="${pr_req_checks_cache[$req_cache_key]}"
        else
          q_timeout="${OC_V5_LEASE_PR_QUERY_TIMEOUT_SEC:-$LEASE_PR_QUERY_TIMEOUT_SEC}"
          [[ "$q_timeout" =~ ^[1-9][0-9]*$ ]] || q_timeout=8
          eff_timeout="$q_timeout"
          (( rem < eff_timeout )) && eff_timeout="$rem"
          req_chk_out="$(OC_V5_LEASE_PR_QUERY_TIMEOUT_SEC="$eff_timeout" lease_verify_pr_required_checks_green "$pr_base" "$am_locked_sha" 2>/dev/null || printf 'pending\tverify-error\n')"
          pr_req_checks_cache[$req_cache_key]="$req_chk_out"
        fi
        IFS=$'\t' read -r req_chk_st req_chk_detail <<<"$req_chk_out"
        if [[ "$req_chk_st" == "green" ]]; then
          pr_merge_ready=1
          pr_merge_ready_note="state=unstable, required_checks=green(${req_chk_detail:0:120})"
        fi
      fi
      if (( pr_merge_ready == 1 )); then
        rem=$(( budget_sec - ($(date -u +%s) - start_epoch) ))
        if (( merged_prs >= max_merges || rem < 5 )); then
          wlog "⏱ [pr-automerge] 达本 tick 代合预算(merged=${merged_prs}/${max_merges}, rem=${rem}s)，PR #$pr_num 留待下 tick 锁 SHA 代合"
          continue
        fi
        # Never hold SQLite open across GitHub. Recheck local consent after
        # remote checks; --match-head-commit still fences changes at GitHub.
        if [[ "$(lease_sql "SELECT 1 FROM pr_lease WHERE $pr_match;")" != 1 ]]; then
          wlog "· [pr-automerge] pr_lease $id 已取消、换锁或不可读，跳过本轮代合"
          continue
        fi
        merged_prs=$((merged_prs + 1))
        local merge_out="" merge_rc=0 merge_cls=""
        wlog "🔀 [pr-automerge] pr_lease $id: PR #$pr_num (head=${am_locked_sha:0:12}, ${pr_merge_ready_note}) 绿灯就绪，执行锁 SHA 代合(${am_method})..."
        if merge_out="$(lease_merge_pr_locked "$pr_num" "$am_locked_sha" "$am_method" "$am_del_branch" 2>&1)"; then
          lease_tx <<SQL || true
BEGIN IMMEDIATE;
$(lease_event_sql "$id" "pr-auto-merged" "$ACTOR" "pr=#$pr_num locked_head=$am_locked_sha method=$am_method state=$pr_mergeable_state")
COMMIT;
SQL
          wlog "✓ [pr-automerge] PR #$pr_num 锁 SHA 代合成功，立即重查状态升格"
          fetched=0
        else
          merge_rc=$?
          merge_cls="$(lease_classify_pr_merge_error "$merge_rc" "$merge_out")"
          case "$merge_cls" in
            already_merged)
              wlog "· [pr-automerge] PR #$pr_num 已被并发合并，立即重查状态升格"
              fetched=0
              ;;
            permanent)
              wlog "✗ [pr-automerge] PR #$pr_num 锁 SHA 代合被拒绝(rc=$merge_rc): ${merge_out:0:240}"
              transition_pr_lease_with_outbox "$id" "$pr_match" failed "PR #$pr_num 锁 SHA 代合被拒绝(rc=$merge_rc): ${merge_out:0:200}" \
                "$(lease_body_pr_merge_blocked "$id" "$pr_num" "$am_locked_sha" "${merge_out:0:360}" "$pr_url")" || true
              continue
              ;;
            *)
              backoff="$(_pr_poll_backoff_sec "$poll_attempts")"
              wlog "⚠ [pr-automerge] PR #$pr_num 锁 SHA 代合瞬时失败(rc=$merge_rc, ${backoff}s 后重试): ${merge_out:0:200}"
              lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now',
       next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+${backoff} seconds'),
       poll_attempts=poll_attempts+1,
       last_error='$(lease_q "automerge-transient(rc=$merge_rc): ${merge_out:0:180}")',
       updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
              continue
              ;;
          esac
        fi

        # 合并成功或 already_merged：刷新本 tick PR 缓存，直接落入 MERGED 升格分支。
        local refreshed_json=""
        if refreshed_json="$(lease_query_pr_status "$pr_num" 2>&1)"; then
          pr_cache_json[$pr_num]="$refreshed_json"
          pr_json="$refreshed_json"
          pr_state="$(jq -r '.state' <<<"$pr_json")"
          pr_base="$(jq -r '.baseRef' <<<"$pr_json")"
          pr_merge_sha="$(jq -r '.mergeCommitSha' <<<"$pr_json")"
          pr_merged_at="$(jq -r '.mergedAt' <<<"$pr_json")"
          pr_url="$(jq -r '.url' <<<"$pr_json")"
          if [[ "$pr_state" != "MERGED" ]]; then
            lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now', next_poll_at='$now', poll_attempts=0, last_error='waiting-merge-visibility', updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
            wlog "⏳ [pr-automerge] PR #$pr_num 代合已提交但状态尚未同步为 MERGED(当前:$pr_state)，下 tick 重查升格"
            continue
          fi
        else
          lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now', next_poll_at='$now', poll_attempts=0, last_error='waiting-post-merge-query', updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
          wlog "⏳ [pr-automerge] PR #$pr_num 代合后重查暂失败(${refreshed_json:0:160})，下 tick 重查升格"
          continue
        fi
      else
        # CI 仍在跑或尚未就绪：保持 waiting；如 CI 明确终态失败则按 (session, sha) 去重发一次告警（不取消 pr_lease）
        local ci_note="waiting-ci:${pr_mergeable_state:-unknown}" ci_alert="" ci_outbox=""
        if [[ "$pr_mergeable_state" == "unstable" && "$req_chk_st" == "failed" ]]; then
          ci_note="ci-failed:required-checks:${req_chk_detail:0:120}"
          if [[ "${OC_V5_LEASE_PR_CI_ALERT:-1}" != "0" ]]; then
            ci_alert="required checks failed: ${req_chk_detail:-failed}"
          fi
        elif [[ "$pr_mergeable_state" == "unstable" && "$req_chk_st" == "pending" ]]; then
          ci_note="waiting-required-checks:${req_chk_detail:0:120}"
        else
          [[ "$pr_mergeable_state" == "unstable" && "$req_chk_st" == "unconfigured" ]] \
            && ci_note="waiting-ci:unstable(required-checks-unconfigured)"
          if [[ "${OC_V5_LEASE_PR_CI_ALERT:-1}" != "0" ]] \
             && [[ "$pr_mergeable_state" == "blocked" || "$pr_mergeable_state" == "unstable" ]] \
             && declare -F worker_ci_precheck_applicable >/dev/null 2>&1 \
             && worker_ci_precheck_applicable; then
            rem=$(( budget_sec - ($(date -u +%s) - start_epoch) ))
            if (( rem >= 5 )); then
              local ci_out="" ci_st="" ci_detail=""
              if [[ -n "${pr_ci_cache[$am_locked_sha]:-}" ]]; then
                ci_out="${pr_ci_cache[$am_locked_sha]}"
              else
                ci_out="$(worker_sha_ci_status "$am_locked_sha" 2>/dev/null || true)"
                pr_ci_cache[$am_locked_sha]="$ci_out"
              fi
              IFS=$'\t' read -r ci_st ci_detail <<<"$ci_out"
              if [[ "$ci_st" == "failed" ]]; then
                ci_note="ci-failed:${ci_detail:0:140}"
                ci_alert="${ci_detail:-failed}"
              fi
            fi
          fi
        fi
        if [[ -n "$ci_alert" ]]; then
          local pr_tk="" pr_tt="" alert_key="lease:${id}:pr-ci-failed:${am_locked_sha}"
          IFS=$'\t' read -r pr_tk pr_tt < <(pr_lease_callback_target "$id")
          ci_outbox="$(lease_outbox_deduped_sql "$alert_key" "$id" alert "$pr_tk" "$pr_tt" \
            "$(lease_body_pr_ci_failed "$id" "$pr_num" "$am_locked_sha" "$ci_alert" "$pr_url")" \
            "lease:%:pr-ci-failed:${am_locked_sha}" after-update)" || continue
        fi
        # changes() gates the outbox on the immediately preceding snapshot CAS.
        lease_tx <<SQL || true
.bail on
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now', next_poll_at='$now', poll_attempts=0, last_error='$(lease_q "$ci_note")', updated_at='$now'
 WHERE $pr_match;
$ci_outbox
COMMIT;
SQL
        wlog "· [pr-automerge] pr_lease $id PR #$pr_num (head=${am_locked_sha:0:12}) 检查结果: $ci_note"
        continue
      fi
    fi

    case "$pr_state" in
      CLOSED)
        transition_pr_lease_with_outbox "$id" "$pr_match" failed "PR #$pr_num 已关闭且未合入 $LEASE_BRANCH" \
          "$(lease_body_pr_closed "$id" "$pr_num" "$LEASE_BRANCH" "$pr_url")" || true
        continue
        ;;
      MERGED)
        if ! lease_valid_sha "$pr_merge_sha"; then
          wlog "⚠ [pr-resolve] PR #$pr_num 已合并但 mergeCommitSha 非法(${pr_merge_sha:-empty})，下 tick 重试"
          continue
        fi
        if (( fetched == 0 )); then
          rem=$(( budget_sec - ($(date -u +%s) - start_epoch) ))
          if (( rem <= 0 )); then
            wlog "⏱ [pr-resolve] 达本 tick 预算，暂缓 git fetch 留待下 tick"
            break
          fi
          if command -v timeout >/dev/null 2>&1; then
            timeout "$rem" git -c safe.directory='*' -C "$LEASE_REPO_ROOT" fetch -q origin "$LEASE_BRANCH" 2>/dev/null || true
          else
            git -c safe.directory='*' -C "$LEASE_REPO_ROOT" fetch -q origin "$LEASE_BRANCH" 2>/dev/null || true
          fi
          tip="$(lease_remote_tip 2>/dev/null || true)"
          fetched=1
        fi
        if [[ -z "$tip" ]] || ! lease_sha_contained "$pr_merge_sha" "$tip"; then
          lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE pr_lease
   SET last_poll_at='$now', next_poll_at='$now', last_error='waiting-origin-ref', updated_at='$now'
 WHERE $pr_match;
COMMIT;
SQL
          wlog "⏳ [pr-resolve] PR #$pr_num 已合并(${pr_merge_sha:0:12})，但 origin/$LEASE_BRANCH(tip ${tip:+${tip:0:12}}${tip:-?}) 尚未可见，下 tick 重试"
          continue
        fi

        # 若 live 已包含该合并提交（例如被先发出的显式 policy/inflight 列车顺带上线），直接结算 satisfied。
        local live_sha="" rel=""
        if live_sha="$(lease_live_committed_sha 2>/dev/null)" && lease_sha_contained "$pr_merge_sha" "$live_sha"; then
          rel="$(lease_live_rel_path)"
          transition_pr_lease_with_outbox "$id" "$pr_match" satisfied \
            "live=$rel sourceCommit=$live_sha ⊇ $pr_merge_sha (PR #$pr_num)" \
            "$(lease_body_satisfied "$id" "$pr_merge_sha" "$rel" "$live_sha")" \
            ", promoted_sha='$(lease_q "$pr_merge_sha")', last_poll_at='$now', last_error=NULL" \
            "$pr_merge_sha" || true
          continue
        fi

        # 事务外只读筛选同会话候选祖先 ride（git ancestry 检查必须在事务外；状态/lane/policy 将在事务内重新校验）。
        local cand_sup_in="" old_id="" old_sha=""
        if [[ -n "$sk" ]]; then
          while IFS='|' read -r old_id old_sha; do
            [[ -n "$old_id" && -n "$old_sha" && "$old_id" != "$id" && "$old_sha" != "$pr_merge_sha" ]] || continue
            if lease_sha_contained "$old_sha" "$pr_merge_sha"; then
              cand_sup_in+="${cand_sup_in:+,}'$(lease_q "$old_id")'"
            fi
          done < <(lease_sql "SELECT id||'|'||COALESCE(want_sha,'')
                                FROM lease
                               WHERE resource='$RESOURCE'
                                 AND mode='ride'
                                 AND status='registered'
                                 AND callback_session_key='$(lease_q "$sk")'
                                 AND json_extract(COALESCE(result_json,'{}'),'$.request.releasePolicy') IS NULL
                                 AND json_extract(COALESCE(result_json,'{}'),'$.releasePolicyBinding') IS NULL
                               ORDER BY seq ASC;" 2>/dev/null || true)
        fi
        local cand_sup_where="1=0"
        [[ -n "$cand_sup_in" ]] && cand_sup_where="id IN ($cand_sup_in)"

        local res_patch lp_views li_views outcome=""
        res_patch="$(jq -cn \
          --argjson prNum "$pr_num" \
          --arg msha "$pr_merge_sha" \
          --arg mergedAt "$pr_merged_at" \
          --arg resolvedAt "$now" \
          '{prResolution:{schema:1,prNumber:$prNum,mergeCommitSha:$msha,mergedAt:$mergedAt,resolvedAt:$resolvedAt}}')" || continue
        lp_views="$(lease_policy_views_sql "$RESOURCE")" || continue
        li_views="$(lease_inflight_views_sql)" || continue

        outcome="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
$lp_views
$li_views
CREATE TEMP TABLE _pr_cur AS
 SELECT id,resource,mode,owner,owner_uid,callback_session_key,callback_agent_id,ticket_ref,
        COALESCE(lane,'auto') AS lane,notify_deadline,COALESCE(result_json,'{}') AS result_json,created_at
   FROM pr_lease
  WHERE $pr_match;

CREATE TEMP TABLE _pr_dup AS
 SELECT id, COALESCE(lane,'auto') AS lane
   FROM lease
  WHERE resource='$RESOURCE'
    AND mode='ride'
    AND status='registered'
    AND want_sha='$(lease_q "$pr_merge_sha")'
    AND owner=(SELECT owner FROM _pr_cur)
    AND owner_uid=(SELECT owner_uid FROM _pr_cur)
    AND COALESCE(callback_session_key,'')=COALESCE((SELECT callback_session_key FROM _pr_cur),'')
    AND COALESCE(ticket_ref,'')=COALESCE((SELECT ticket_ref FROM _pr_cur),'')
    AND json_extract(COALESCE(result_json,'{}'),'$.request.releasePolicy') IS NULL
    AND json_extract(COALESCE(result_json,'{}'),'$.releasePolicyBinding') IS NULL
  ORDER BY seq ASC LIMIT 1;

CREATE TEMP TABLE _pr_sup AS
 SELECT id, COALESCE(lane,'auto') AS lane
   FROM lease
  WHERE resource='$RESOURCE'
    AND mode='ride'
    AND status='registered'
    AND ($cand_sup_where)
    AND json_extract(COALESCE(result_json,'{}'),'$.request.releasePolicy') IS NULL
    AND json_extract(COALESCE(result_json,'{}'),'$.releasePolicyBinding') IS NULL;

CREATE TEMP TABLE _pr_plan AS
 SELECT
   CASE
     WHEN NOT EXISTS(SELECT 1 FROM _pr_cur) THEN 'gone'
     WHEN EXISTS(SELECT 1 FROM _li_open WHERE inflight_mode<>'wait')
       OR EXISTS(SELECT 1 FROM _lp_open WHERE want_sha='$(lease_q "$pr_merge_sha")' AND policy_mode<>'legacy')
       THEN 'deferred_conflict'
     WHEN EXISTS(SELECT 1 FROM _pr_dup) THEN
       CASE
         WHEN (SELECT lane FROM _pr_cur)='full'
          AND (SELECT lane FROM _pr_dup)<>'full'
          AND EXISTS(SELECT 1 FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed') AND COALESCE(lane,'auto')<>'full')
           THEN 'deferred_open_train'
         ELSE 'dedup'
       END
     ELSE 'promote'
   END AS action,
   CASE
     WHEN (SELECT lane FROM _pr_cur)='full' OR EXISTS(SELECT 1 FROM _pr_sup WHERE lane='full') THEN 'full'
     ELSE COALESCE((SELECT lane FROM _pr_cur),'auto')
   END AS eff_lane,
   (SELECT id FROM _pr_dup) AS dup_id;

-- 1) 冲突或正在跑非 full open train：留在 pr_lease 延后重试，绝不污染或卡死 ready 队列。
UPDATE pr_lease
   SET last_poll_at='$now',
       next_poll_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+30 seconds'),
       last_error=CASE (SELECT action FROM _pr_plan)
         WHEN 'deferred_conflict' THEN 'deferred:policy-or-inflight-conflict'
         ELSE 'deferred:open-nonfull-train' END,
       updated_at='$now'
 WHERE id='$(lease_q "$id")' AND status='waiting'
   AND (SELECT action FROM _pr_plan) IN ('deferred_conflict','deferred_open_train');

-- 2) 完全等价去重：保留更严车道（full 优先）后取消本预登记行。
UPDATE lease
   SET lane='full', updated_at='$now'
 WHERE (SELECT action FROM _pr_plan)='dedup'
   AND id=(SELECT dup_id FROM _pr_plan)
   AND status='registered'
   AND (SELECT lane FROM _pr_cur)='full'
   AND COALESCE(lane,'auto')<>'full';

UPDATE pr_lease
   SET status='cancelled',
       promoted_sha='$(lease_q "$pr_merge_sha")',
       promoted_lease_id=(SELECT dup_id FROM _pr_plan),
       last_poll_at='$now',
       last_error=NULL,
       result_json=json_set(COALESCE(result_json,'{}'),'$.supersededBy',(SELECT dup_id FROM _pr_plan)),
       updated_at='$now'
 WHERE id='$(lease_q "$id")' AND status='waiting'
   AND (SELECT action FROM _pr_plan)='dedup';

INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$(lease_q "$id")','cancelled','$ACTOR',
        'pr=#$pr_num resolved to $pr_merge_sha deduped into '||(SELECT dup_id FROM _pr_plan)||
        CASE WHEN (SELECT lane FROM _pr_cur)='full' THEN ' (full-lane-preserved)' ELSE '' END,
        '$now'
  WHERE (SELECT action FROM _pr_plan)='dedup';

-- 3) 正常升格：原 ID 写入 lease（保留 created_at 意图时间，$.prResolution.resolvedAt 记就绪时间），
--    同事务标记 pr_lease=promoted 并 supersede 旧 ride（full 优先）。
INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,callback_agent_id,
                  want_sha,ticket_ref,notify_deadline,result_json,lane,created_at,updated_at)
 SELECT c.id,c.resource,c.mode,'registered',c.owner,c.owner_uid,c.callback_session_key,c.callback_agent_id,
        '$(lease_q "$pr_merge_sha")',c.ticket_ref,c.notify_deadline,
        json_patch(CASE WHEN json_valid(c.result_json) AND json_type(c.result_json)='object' THEN c.result_json ELSE '{}' END,
                   json('$(lease_q "$res_patch")')),
        (SELECT eff_lane FROM _pr_plan),
        c.created_at,'$now'
   FROM _pr_cur c
  WHERE (SELECT action FROM _pr_plan)='promote';

UPDATE pr_lease
   SET status='promoted',
       promoted_sha='$(lease_q "$pr_merge_sha")',
       promoted_lease_id='$(lease_q "$id")',
       last_poll_at='$now',
       last_error=NULL,
       updated_at='$now'
 WHERE id='$(lease_q "$id")' AND status='waiting'
   AND (SELECT action FROM _pr_plan)='promote';

INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$(lease_q "$id")','pr-promoted','$ACTOR',
        'pr=#$pr_num sha=$pr_merge_sha lane='||(SELECT eff_lane FROM _pr_plan),
        strftime('%Y-%m-%dT%H:%M:%SZ','now')
  WHERE (SELECT action FROM _pr_plan)='promote';

UPDATE lease
   SET status='cancelled',
       result_json=json_set(COALESCE(result_json,'{}'),'$.supersededBy','$(lease_q "$id")'),
       updated_at='$now'
 WHERE (SELECT action FROM _pr_plan)='promote'
   AND id IN (SELECT id FROM _pr_sup)
   AND status='registered';

INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT s.id,'cancelled','$ACTOR',
        'superseded by $(lease_q "$id") (pr=#$pr_num sha=$pr_merge_sha)','$now'
   FROM _pr_sup s
  WHERE (SELECT action FROM _pr_plan)='promote'
    AND EXISTS(SELECT 1 FROM lease l WHERE l.id=s.id AND l.status='cancelled' AND json_extract(COALESCE(l.result_json,'{}'),'$.supersededBy')='$(lease_q "$id")');

UPDATE outbox
   SET status='expired',
       last_error='superseded:by-newer-ride'
 WHERE (SELECT action FROM _pr_plan)='promote'
   AND lease_id IN (SELECT id FROM _pr_sup)
   AND status='pending'
   AND kind='alert';

UPDATE outbox
   SET status='expired',
       last_error='superseded:pr-promoted'
 WHERE (SELECT action FROM _pr_plan)='promote'
   AND lease_id='$(lease_q "$id")'
   AND status='pending'
   AND kind='alert';

COMMIT;
SELECT action||'|'||COALESCE(eff_lane,'')||'|'||COALESCE(dup_id,'') FROM _pr_plan;
SQL
)" || { wlog "⚠ [pr-resolve] pr_lease $id 升格事务失败，下 tick 重试"; continue; }

        local act="" elane="" did=""
        IFS='|' read -r act elane did <<<"$outcome"
        case "$act" in
          promote)
            wlog "✓ [pr-promoted] lease $id: PR #$pr_num 已合入 $LEASE_BRANCH → want_sha=${pr_merge_sha:0:12} (lane=$elane)" ;;
          dedup)
            wlog "· [pr-resolve] pr_lease $id (PR #$pr_num → ${pr_merge_sha:0:12}) 已去重并入等价登记 $did" ;;
          deferred_conflict)
            wlog "⏳ [pr-resolve] pr_lease $id (PR #$pr_num → ${pr_merge_sha:0:12}) 与当前显式 policy/inflight 队列冲突，暂留 pr_lease 等本班完成后再升格" ;;
          deferred_open_train)
            wlog "⏳ [pr-resolve] pr_lease $id (PR #$pr_num, lane=full) 暂缓并入非 full 在飞列车，等本班完成后再处理" ;;
          gone)
            wlog "· [pr-resolve] pr_lease $id 已退出 waiting 或已换锁，跳过" ;;
        esac
        ;;
      *)
        wlog "⚠ [pr-resolve] PR #$pr_num 状态未知(${pr_state:-?})，下 tick 重试"
        ;;
    esac
  done <<<"$rows"
}

# ---------- 3 过期 / 告警 ----------
expire_and_alert() {
  # granted(P3 才会有)超时:仅在执行器确认退出且 deploy.lock 可取时 revoke。
  local rows id pid
  rows="$(lease_sql "SELECT id||'|'||COALESCE(json_extract(result_json,'$.executor_pid'),'') FROM lease
                     WHERE resource='$RESOURCE' AND status='granted'
                       AND ( (heartbeat_at IS NULL AND grant_ack_until < strftime('%Y-%m-%dT%H:%M:%SZ','now'))
                          OR (heartbeat_at IS NOT NULL AND heartbeat_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_HEARTBEAT_STALE_SECONDS} seconds')) );")"
  while IFS='|' read -r id pid; do
    [[ -n "$id" ]] || continue
    if lease_pid_alive "$pid" || lease_deploy_process_running; then
      wlog "granted $id 超时但执行器仍在,保持 granted 并告警"
      enqueue_lease_outbox "$id" alert "$(lease_body_alert "$id" '?' 'granted 超时但执行器未退出,人工确认')"
      continue
    fi
    if ! ( exec 8>"$LEASE_DEPLOY_LOCK"; flock -n 8 ); then
      wlog "granted $id 超时但 deploy.lock 仍被持有,不 revoke"
      continue
    fi
    transition_with_outbox "$id" granted revoked "grant-ack/heartbeat 超时且执行器已退出" \
      "$(lease_body_failed "$id" "grant 超时被收回" "执行器无 pid、deploy.lock 空闲")"
  done <<<"$rows"

  # ride 6h 未结算 → 告警一次/6h(不过期)
  rows="$(lease_sql "SELECT id||'|'||created_at FROM lease
                     WHERE resource='$RESOURCE' AND status='registered' AND mode='ride'
                       AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_RIDE_ALERT_SECONDS} seconds')
                       AND (last_alert_at IS NULL OR last_alert_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_RIDE_ALERT_SECONDS} seconds'));")"
  local created age_h blocker
  while IFS='|' read -r id created; do
    [[ -n "$id" ]] || continue
    age_h="$(lease_sql "SELECT CAST((julianday('now')-julianday('$created'))*24 AS INTEGER);")"
    blocker="$(describe_blocker)"
    local key hour; hour="$(lease_sql "SELECT strftime('%Y%m%d%H','now');")"; key="lease:$id:alert:$hour"
    lease_tx <<SQL || continue
BEGIN IMMEDIATE;
UPDATE lease SET last_alert_at='$(lease_now)', updated_at='$(lease_now)' WHERE id='$id';
$(lease_outbox_sql "$key" "$id" alert "$(lease_callback_target "$id" | cut -f1)" "$(lease_callback_target "$id" | cut -f2)" "$(lease_body_alert "$id" "$age_h" "$blocker")")
COMMIT;
SQL
    wlog "ride $id 等待 ${age_h}h,已告警"
  done <<<"$rows"

  # pr_lease 6h 未合并 → 告警一次/6h(不过期)
  local pr_rows pr_num_col pr_tk pr_tt
  pr_rows="$(lease_sql "SELECT id||'|'||created_at||'|'||want_pr FROM pr_lease
                        WHERE resource='$RESOURCE' AND status='waiting' AND mode='ride'
                          AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_RIDE_ALERT_SECONDS} seconds')
                          AND (last_alert_at IS NULL OR last_alert_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_RIDE_ALERT_SECONDS} seconds'));")"
  while IFS='|' read -r id created pr_num_col; do
    [[ -n "$id" ]] || continue
    age_h="$(lease_sql "SELECT CAST((julianday('now')-julianday('$created'))*24 AS INTEGER);")"
    blocker="等待 PR #${pr_num_col} 合入 ${LEASE_BRANCH}（尚未合并）"
    IFS=$'\t' read -r pr_tk pr_tt < <(pr_lease_callback_target "$id")
    local key hour; hour="$(lease_sql "SELECT strftime('%Y%m%d%H','now');")"; key="lease:$id:alert:$hour"
    lease_tx <<SQL || continue
.bail on
CREATE TEMP TABLE IF NOT EXISTS _pr_alert_guard(ok INTEGER NOT NULL CHECK(ok = 1));
DELETE FROM _pr_alert_guard;
BEGIN IMMEDIATE;
UPDATE pr_lease SET last_alert_at='$(lease_now)', updated_at='$(lease_now)' WHERE id='$id' AND status='waiting';
INSERT INTO _pr_alert_guard(ok) VALUES(changes());
$(lease_outbox_sql "$key" "$id" alert "$pr_tk" "$pr_tt" "$(lease_body_alert "$id" "$age_h" "$blocker")")
COMMIT;
SQL
    wlog "pr_lease $id (PR #$pr_num_col) 等待 ${age_h}h,已告警"
  done <<<"$pr_rows"
}

describe_blocker() {
  if declare -F worker_governor_blocks_dispatch >/dev/null 2>&1 && worker_governor_blocks_dispatch >/dev/null 2>&1; then
    echo "宿主 Governor 模式总闸(emergency_stop / mode.json 不可信)"
    return
  fi
  local open
  open="$(lease_sql "SELECT id||'('||status||')' FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed') LIMIT 1;")"
  if [[ -n "$open" ]]; then echo "open train $open"; return; fi
  if lease_deploy_process_running; then echo "外部 deploy-v5-selfhost.sh 进程在跑(非列车)"; return; fi
  if ! ( exec 8>"$LEASE_DEPLOY_LOCK"; flock -n 8 ) 2>/dev/null; then echo "deploy.lock 被外部持有"; return; fi
  if lease_in_cutover_grace; then echo "cutover grace 窗口"; return; fi
  echo "未知(worker 应已发车,请查 worker 日志)"
}

# 通用:CAS 状态迁移 + 同事务 outbox（区分“正常 CAS 未命中”与“真 SQLite 错误”：
# CAS 命中 0 行说明已被并发 cancel/状态变更，0 event / 0 outbox 优雅 no-op 返回 0，绝不中止整个 tick）。
transition_with_outbox() { # <id> <from> <to> <detail> <body> [train receipt SQL, guarded by _lease_cas]
  local id="$1" from="$2" to="$3" detail="$4" body="$5" tk tt
  IFS=$'\t' read -r tk tt < <(lease_callback_target "$id")
  local result_patch result_merge now changed=""
  now="$(lease_now)"
  result_patch="$(jq -cn --arg d "$detail" '{detail:$d}')" || return 1
  result_merge="$(lease_json_object_merge_sql result_json "$result_patch")" || return 1
  if ! changed="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
CREATE TEMP TABLE _lease_cas(changed INTEGER);
UPDATE lease SET status='$to', result_json=$result_merge, updated_at='$now'
 WHERE id='$(lease_q "$id")' AND status='$from';
INSERT INTO _lease_cas VALUES(changes());
INSERT OR IGNORE INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,attempts,next_attempt_at,deadline,created_at)
 SELECT '$(lease_q "lease:$id:$to")','$(lease_transport_id "lease:$id:$to")','$(lease_q "$id")','$to','$(lease_q "$tk")','$(lease_q "$tt")','$(lease_q "$body")',
        'pending',0,strftime('%Y-%m-%dT%H:%M:%SZ','now'),
        strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds'),'$now'
  WHERE (SELECT changed FROM _lease_cas)=1;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$(lease_q "$id")','$to','$ACTOR','$(lease_q "$detail")','$now'
  WHERE (SELECT changed FROM _lease_cas)=1;
${6:-}
COMMIT;
SELECT changed FROM _lease_cas;
SQL
)"; then
    wlog "transition $id $from→$to 写失败"
    return 1
  fi
  if [[ "$changed" == 1 ]]; then
    wlog "lease $id $from→$to: $detail"
  else
    wlog "· transition $id $from→$to CAS 未命中(可能已被 cancel)，无副作用跳过"
  fi
  return 0
}

enqueue_lease_outbox() { # <id> <kind> <body> [db_key] [session_dedupe_like]  (不改状态)
  local tk tt key="${4:-}" dedupe_like="${5:-}"
  [[ -n "$key" ]] || key="lease:$1:$2:$(lease_sql "SELECT strftime('%Y%m%d%H','now');")"
  IFS=$'\t' read -r tk tt < <(lease_callback_target "$1")
  lease_tx <<SQL || { wlog "enqueue_lease_outbox $1 $2 写失败"; return 0; }
.bail on
BEGIN IMMEDIATE;
$(lease_outbox_deduped_sql "$key" "$1" "$2" "$tk" "$tt" "$3" "$dedupe_like")
COMMIT;
SQL
}

# ---------- 4 结算 ----------
settle_rides() {
  local live_sha rel rows id want policy_mode bound views
  live_sha="$(lease_live_committed_sha)" || { wlog "live 非 committed,本 tick 不结算"; return 0; }
  rel="$(lease_live_rel_path)"
  views="$(lease_policy_views_sql "$RESOURCE")" || return 0
  rows="$(lease_tx <<SQL
.bail on
BEGIN;
$views
SELECT id||'|'||want_sha||'|'||policy_mode FROM _lp_open WHERE status='registered' ORDER BY seq;
ROLLBACK;
SQL
)" || return 0
  [[ -n "$rows" ]] || return 0
  while IFS='|' read -r id want policy_mode; do
    [[ -n "$id" ]] || continue
    case "$policy_mode" in
      legacy) : ;;
      user-impact-only)
        # Explicit but UNBOUND requests never settle from old same-SHA live.
        bound="$(lease_sql "SELECT json_extract(result_json,'$.releasePolicyBinding.trainId') FROM lease WHERE id='$(lease_q "$id")';")" || continue
        lease_valid_train_id "$bound" || { wlog "explicit ride $id awaits exact train binding"; continue; }
        lease_policy_archive_accepted "$bound" "$want" historical "$rel" "$id" || continue
        ;;
      *) wlog "ride $id invalid policy metadata; no settlement"; continue ;;
    esac
    if lease_sha_contained "$want" "$live_sha"; then
      transition_with_outbox "$id" registered satisfied "live=$rel sourceCommit=$live_sha ⊇ $want" \
        "$(lease_body_satisfied "$id" "$want" "$rel" "$live_sha")"
    fi
  done <<<"$rows"
  lease_expire_stale_pending_alerts "" 0
}


# ---------- 5 发车 ----------
# OCV5-439:发版主工作树落后 origin tip 时只做 fast-forward。检出的不是发版分支 / 有未提交改动 /
# HEAD 不是 tip 的祖先(分叉)/ ff 本身失败 → 不动工作树、不发车,定向向当事 ride 告警(每小时一次,按会话去重)。
canonical_fast_forward() { # <head> <tip>
  local head="$1" tip="$2" branch why="" state
  branch="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" symbolic-ref -q --short HEAD || true)"
  if v5_selfhost_cursor_managed "$LEASE_REPO_ROOT"; then
    v5_selfhost_cursor_check "$LEASE_REPO_ROOT" "$LEASE_BRANCH" "$head" || why="个人发布游标缺失、重复检出或已漂移"
  elif [[ "$branch" != "$LEASE_BRANCH" ]]; then
    why="检出的是 ${branch:-detached HEAD},不是 $LEASE_BRANCH"
  fi
  if [[ -n "$why" ]]; then
    : # fall through to the same scoped, deduplicated refusal
  elif ! state="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" status --porcelain --untracked-files=no)" || [[ -n "$state" ]]; then
    why="工作树有未提交改动或无法核实"
  elif [[ "$head" == "$tip" ]]; then
    return 0
  elif ! git -c safe.directory='*' -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$head" "$tip"; then
    why="HEAD ${head:0:12} 不是 origin tip ${tip:0:12} 的祖先(已分叉)"
  elif ! git -c safe.directory='*' -C "$LEASE_REPO_ROOT" merge -q --ff-only --no-overwrite-ignore "$tip" >/dev/null 2>&1; then
    # --no-overwrite-ignore:被忽略的本地文件(如 .env)也不许被 tip 里的同名跟踪文件覆盖。
    why="git merge --ff-only 失败(本地未跟踪/被忽略文件会被覆盖等)"
  fi
  if [[ -z "$why" ]]; then
    wlog "工作树 ${head:0:12} 已快进到 origin tip ${tip:0:12}"
    return 0
  fi
  wlog "工作树 HEAD ${head:0:12} 无法快进到 origin tip ${tip:0:12}: $why;不覆盖、不发车"
  local id hour tk tt body targets
  hour="$(lease_sql "SELECT strftime('%Y%m%d%H','now');")"
  body="$(lease_body_ff_blocked "$LEASE_REPO_ROOT" "$head" "$tip" "$why")"
  targets="$(lease_select_failure_target_ids "$RESOURCE" "$tip" 2>/dev/null || true)"
  while read -r id; do
    [[ -n "$id" ]] || continue
    IFS=$'\t' read -r tk tt < <(lease_callback_target "$id")
    lease_tx <<SQL || true
BEGIN IMMEDIATE;
$(lease_outbox_deduped_sql "lease:$id:ff-blocked:$hour" "$id" alert "$tk" "$tt" "$body" "lease:%:ff-blocked:$hour")
COMMIT;
SQL
  done <<<"$targets"
  return 1
}

# OCV5-957: 结合 live..tip 真实 diff 与 pending leases 决定本班列车车道（设置 TRAIN_LANE、TRAIN_LANE_REASON 与 TRAIN_BASE_SHA）。
# 规则：任一 pending ride 指定 full，或 live..tip diff 命中高危路径（migrations/protocol/lock/pin/deploy），
# 或无法可靠获取 diff → full；否则 → fast。支持 OC_V5_SELFHOST_LANE=fast|full 显式覆盖。
worker_resolve_train_lane() { # <40-hex-tip>
  local tip="$1" env_lane="" full_cnt="0" base_sha="" live_root="" diff_lane=""
  TRAIN_LANE="full"
  TRAIN_LANE_REASON="fail-closed"
  TRAIN_BASE_SHA=""

  base_sha="$(lease_live_committed_sha 2>/dev/null || true)"
  if [[ -z "$base_sha" && -L "$LEASE_LIVE_LINK" ]]; then
    live_root="$(readlink -f -- "$LEASE_LIVE_LINK" 2>/dev/null || true)"
    if [[ -n "$live_root" && -f "$live_root/.complete" ]]; then
      base_sha="$(jq -er '.sourceCommit | select(test("^[0-9a-f]{40}$"))' "$live_root/.complete" 2>/dev/null || true)"
    fi
  fi
  if [[ -z "$base_sha" ]]; then
    base_sha="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" rev-parse --verify HEAD 2>/dev/null || true)"
  fi
  TRAIN_BASE_SHA="$base_sha"

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    if env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE" 2>/dev/null)"; then
      if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
        TRAIN_LANE="$env_lane"
        TRAIN_LANE_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
        return 0
      fi
    else
      TRAIN_LANE="full"
      TRAIN_LANE_REASON="fail-closed:invalid-env-lane"
      return 0
    fi
  fi

  full_cnt="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' AND COALESCE(lane,'auto')='full';" 2>/dev/null || echo 1)"
  if [[ ! "$full_cnt" =~ ^[0-9]+$ ]]; then
    TRAIN_LANE="full"
    TRAIN_LANE_REASON="fail-closed:lease-lane-query"
    return 0
  fi
  if (( full_cnt > 0 )); then
    TRAIN_LANE="full"
    TRAIN_LANE_REASON="pending-lease:full(count=${full_cnt})"
    return 0
  fi

  diff_lane="$(OC_V5_SELFHOST_LANE="" selfhost_classify_lane_range "$LEASE_REPO_ROOT" "$base_sha" "$tip" 2>/dev/null || echo full)"
  if [[ "$diff_lane" == "fast" ]]; then
    TRAIN_LANE="fast"
    TRAIN_LANE_REASON="diff-fast(${base_sha:0:9}..${tip:0:9})"
  else
    TRAIN_LANE="full"
    TRAIN_LANE_REASON="diff-full(${base_sha:0:9}..${tip:0:9})"
  fi
}

# 前置 DDL / 爆破半径审计门（在防抖之后、等 GitHub CI 之前执行）：
# - 通过：签发的绑定 voucher 已落盘，后续 tick 与 deploy-v5-selfhost.sh 自动毫秒级复用，零重复审计，返回 0 继续流程。
# - 拒绝：绝不杀死 worker 进程，立即把当前所有 pending rides 转为 failed（附原因与审计详情）并写入 outbox，返回 1 让 dispatch_train 退出并由同 tick deliver_outbox 立即通知，下个 tick pending=0 不死循环。
# - DRY=1 或宿主 oc-governor 不可执行（且未显式设 OC_V5_WORKER_PRE_CI_GOVERNOR=1）：记录日志跳过返回 0，兼容离线沙箱单测。
worker_pre_ci_blast_radius_gate() { # <40-hex-tip> [base-sha]
  local tip="$1" base_sha="${2:-}"
  local force_gate="${OC_V5_WORKER_PRE_CI_GOVERNOR:-0}"
  local gov_root="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
  local gov_bin="${OC_V5_GOVERNOR_BIN:-${gov_root}/bin/oc-governor}"

  if [[ "$DRY" == 1 && "$force_gate" != 1 ]]; then
    wlog "· [pre-ci-governor] DRY=1 且未设 OC_V5_WORKER_PRE_CI_GOVERNOR=1，跳过前置 DDL/爆破半径审计 (tip=${tip:0:12})"
    return 0
  fi
  if [[ ! -x "$gov_bin" && "$force_gate" != 1 ]]; then
    wlog "· [pre-ci-governor] 未检测到可执行宿主裁判 $gov_bin（且未设 OC_V5_WORKER_PRE_CI_GOVERNOR=1），跳过前置 DDL/爆破半径审计 (tip=${tip:0:12})"
    return 0
  fi
  if ! declare -F v5_selfhost_check_blast_radius >/dev/null 2>&1; then
    wlog "· [pre-ci-governor] v5_selfhost_check_blast_radius 未加载，跳过前置审计 (tip=${tip:0:12})"
    return 0
  fi

  # 安全核验并回退 base_sha：仅接受合法 40-hex、不等于 tip 且为 tip 祖先的提交；
  # 否则依次回退至 live/.complete 合法祖先 -> tip^ -> 空串（由 v5_selfhost_check_blast_radius 走 diff-tree --root，绝不拼出 git diff ..tip）。
  if [[ -n "$base_sha" ]]; then
    if [[ ! "$base_sha" =~ ^[0-9a-f]{40}$ || "$base_sha" == "$tip" ]] \
      || ! git -c safe.directory='*' -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$base_sha" "$tip" 2>/dev/null; then
      base_sha=""
    fi
  fi
  if [[ -z "$base_sha" && -L "$LEASE_LIVE_LINK" ]]; then
    local live_root="" live_sha=""
    live_root="$(readlink -f -- "$LEASE_LIVE_LINK" 2>/dev/null || true)"
    if [[ -n "$live_root" && -f "$live_root/.complete" ]]; then
      live_sha="$(jq -er '.sourceCommit | select(test("^[0-9a-f]{40}$"))' "$live_root/.complete" 2>/dev/null || true)"
      if [[ -n "$live_sha" && "$live_sha" != "$tip" ]] \
        && git -c safe.directory='*' -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$live_sha" "$tip" 2>/dev/null; then
        base_sha="$live_sha"
      fi
    fi
  fi
  if [[ -z "$base_sha" ]]; then
    base_sha="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" rev-parse --verify --quiet "${tip}^^{commit}" 2>/dev/null || true)"
  fi

  # OCV5-1159: 同 tip 已拒绝且无新登记的当事 ride 时直接阻断，保护保留 registered 的非当事乘客免于 30s 死循环重跑审计。
  local prev_rej="" fresh_culprit=""
  prev_rej="$(lease_sql "SELECT MAX(created_at) FROM event WHERE subject_id='$(lease_q "$tip")' AND event='pre-ci-blast-radius-rejected';" 2>/dev/null || true)"
  if [[ -n "$prev_rej" ]]; then
    fresh_culprit="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' AND want_sha='$(lease_q "$tip")' AND created_at > '$(lease_q "$prev_rej")';" 2>/dev/null || echo 0)"
    if [[ "$fresh_culprit" == "0" ]]; then
      wlog "✗ [pre-ci-governor] tip ${tip:0:12} 已被前置审计拒绝，同车非当事 rides 保持排队等待新 tip"
      return 1
    fi
  fi

  local first_ticket="" blast_out="" blast_rc=0
  first_ticket="$(lease_sql "SELECT ticket_ref FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' AND want_sha='$(lease_q "$tip")' AND ticket_ref IS NOT NULL AND ticket_ref <> '' ORDER BY seq DESC LIMIT 1;" 2>/dev/null || true)"
  [[ -n "$first_ticket" ]] || first_ticket="$(lease_sql "SELECT ticket_ref FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' AND ticket_ref IS NOT NULL AND ticket_ref <> '' ORDER BY seq ASC LIMIT 1;" 2>/dev/null || true)"

  blast_out="$(
    export REPO_ROOT="$LEASE_REPO_ROOT"
    export MASTER_LIVE_LINK="$LEASE_LIVE_LINK"
    export OC_V5_TARGET_BRANCH="$LEASE_BRANCH"
    if [[ -n "$first_ticket" ]]; then
      export OC_V5_TICKET_ID="$first_ticket"
    fi
    v5_selfhost_check_blast_radius "$tip" "$base_sha" "$LEASE_BRANCH" 2>&1
  )" || blast_rc=$?

  if (( blast_rc == 0 )); then
    local blast_summary=""
    blast_summary="$(printf '%s\n' "$blast_out" | awk 'NF{line=$0} END{print line}' | tr '\r\t' '  ' | cut -c1-300)"
    wlog "✓ [pre-ci-governor] tip ${tip:0:12} 前置 DDL/爆破半径审计通过 (base=${base_sha:+${base_sha:0:12}}${base_sha:-<root>})${blast_summary:+: $blast_summary}"
    return 0
  fi

  local evidence="" max_chars=1500
  evidence="$(printf '%s' "$blast_out" | tr -d '\r')"
  if [[ -z "$evidence" ]]; then
    evidence="v5_selfhost_check_blast_radius exit=${blast_rc} (无详细输出)"
  elif (( ${#evidence} > max_chars )); then
    evidence="${evidence:0:$max_chars}...(truncated, total=${#evidence} chars)"
  fi

  wlog "✗ [pre-ci-governor] tip ${tip:0:12} 前置 DDL/爆破半径审计拒绝 (rc=${blast_rc}, base=${base_sha:+${base_sha:0:12}}${base_sha:-<root>})，定向将当事 rides 转为 failed 并写入 outbox（同车非当事 rides 保持排队）"
  local rid="" targets=""
  targets="$(lease_select_failure_target_ids "$RESOURCE" "$tip" 2>/dev/null || true)"
  while read -r rid; do
    [[ -n "$rid" ]] || continue
    transition_with_outbox "$rid" registered failed "pre-ci-blast-radius-rejected(${tip:0:12})" \
      "$(lease_body_failed "$rid" "前置 DDL/爆破半径审计拒绝 (tip ${tip:0:12})" "$evidence")" || true
  done <<<"$targets"
  lease_tx <<SQL || true
BEGIN IMMEDIATE;
$(lease_event_sql "$tip" "pre-ci-blast-radius-rejected" "$ACTOR" "rc=$blast_rc")
COMMIT;
SQL
  lease_expire_stale_pending_alerts "$tip" 0
  return 1
}

# Persist only transitions, not one event per 30s tick. No outbox/model wake.
worker_capacity_hold() {
  local now detail notice dual_lock="${V5_DUAL_SLOT_RECOVERY_LOCK:-${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-/var/lib/openclaude-v5-selfhost/dual-slot-recovery-required.json}}"
  now="$(lease_now)" || return 1
  case "$1" in
    75) detail=draining ;; 76) detail=test-batch ;; 77) detail=test-mutex ;; 78) detail=build-disk ;;
    79) detail=unverified; [[ -e "$dual_lock" || -L "$dual_lock" ]] && detail=recovery-lock ;;
    80) detail=host-budget ;; 81) detail=strict-journal ;; 82) detail=strict-binding ;; 83) detail=master-inflight ;; *) detail=unverified ;;
  esac
  notice="$detail"
  [[ "$detail" != master-inflight ]] || notice=draining  # existing UI: 等待在途请求完成
  lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
CREATE TEMP TABLE _held AS
 SELECT l.id FROM lease l WHERE resource='deploy:selfhost' AND status='registered' AND mode='ride'
 AND (COALESCE((SELECT e.detail FROM event e WHERE e.subject_id=l.id AND e.event='capacity-held'
               ORDER BY e.seq DESC LIMIT 1),'')<>'$detail'
      OR (SELECT phase FROM release_notice_v1 WHERE lease_id=l.id ORDER BY revision DESC LIMIT 1)
         IN ('train-started','train-deferred'));
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT id,'capacity-held','worker:$$','$detail','$now' FROM _held;
INSERT INTO release_notice_v1(lease_id,phase)
 SELECT id,'blocked:$notice' FROM _held JOIN release_subscription_v1 ON lease_id=id;
COMMIT;
SQL
}

# Only the official systemd worker may overlap a *proved* drain or strict hold
# with P4. This is not a train: no checkout, live mutation, ride consumption,
# lock inheritance or cutover permission. Keep one named unit per deploy lock.
worker_drain_unit() {
  printf 'oc-v5-drain-prepare-%s.service' "$(printf '%s' "$LEASE_DEPLOY_LOCK" | sha256sum | cut -c1-16)"
}

worker_prepare_during_drain() { # <tip> <lane> [hold rc]; caller already released fd 8
  local tip="$1" lane="$2" unit claimed receipts peer="" consume=0
  local hold="${3-75}" reason probe observation
  case "$hold" in
    75) reason=draining;       probe=slots ;;
    81) reason=strict-journal; probe=check-journal ;;
    82) reason=strict-binding; probe=check-journal ;;
    *) return 0 ;;
  esac
  [[ "$DRY" == 0 && -n "${INVOCATION_ID:-}" && "$tip" =~ ^[a-f0-9]{40}$ &&
     "$LEASE_BRANCH" == feat/v5-aurora-rewrite && "$DEPLOY_BIN" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" &&
     ( "$lane" == fast || "$lane" == full ) ]] || return 0
  receipts="${OC_V5_SELFHOST_PREPARED_ROOT:-/var/lib/openclaude-v5-selfhost/prepared}"
  unit="$(worker_drain_unit)" || return 1
  systemctl is-active --quiet "$unit" && return 0
  # A budget hold prevents us from probing; it is not proof that the
  # blocker cleared. Keep the 30s observation on the SAME registered ride
  # across those blind ticks only. Any other hold resets the window. Require
  # the latest observation and the independent, locked probe below to agree.
  observation="$(lease_sql "SELECT MAX(e.seq) FROM event e JOIN lease l ON l.id=e.subject_id
    WHERE e.event='capacity-held' AND l.status='registered'
    AND l.resource='deploy:selfhost' AND l.mode='ride'
    AND NOT EXISTS(SELECT 1 FROM event WHERE event='drain-prepare' AND subject_id='$tip')
    GROUP BY e.subject_id
    HAVING MAX(e.seq)=MAX(CASE WHEN e.detail='$reason' THEN e.seq END)
       AND MAX(CASE WHEN e.detail='$reason' AND unixepoch(e.created_at)<=unixepoch('now')-30
                    THEN e.seq END) >
           MAX(CASE WHEN e.detail IN ('$reason','host-budget') THEN 0 ELSE e.seq END)
    ORDER BY MAX(e.seq) DESC LIMIT 1;")" || return 0
  [[ "$observation" =~ ^[1-9][0-9]*$ ]] || return 0
  if ! (
    source "$SCRIPT_DIR/lib/v5-selfhost-prepare.sh" || exit 1
    REPO_ROOT="$LEASE_REPO_ROOT" selfhost_prepare_controller_matches "$tip"
  ); then
    wlog "drain: controller changed or unverifiable for ${tip:0:12}; normal train only"
    return 0
  fi
  # Preserve the first seal. Only a proven failed ancestor can coexist
  # with one new tip, and prepare must prove it again under artifact.lock.
  [[ ! -L "$receipts" ]] || return 0
  if compgen -G "$receipts/*.json" >/dev/null; then
    peer="$(python3 "$SCRIPT_DIR/lib/v5-selfhost-prepared.py" drain-peer "$receipts" "$tip" \
      "$LEASE_REPO_ROOT" "$LEASE_DB" "${MASTER_RELEASES_ROOT:-/opt/openclaude/openclaude-v5-selfhost-releases}" \
      "${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5-selfhost/runtime-releases}" \
      "${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5-selfhost/platform}/bundles" 2>/dev/null)" || return 0
    [[ "$peer" =~ ^[0-9a-f]{64}$ ]] || return 0
  fi
  # Same L0 disk floor, under the same short lock as the normal worker filter.
  # Probe again after reacquisition. A changed blocker, a cleared hold
  # or an unreadable PG result cannot authorize speculative preparation.
  (
    exec 8>"$LEASE_DEPLOY_LOCK" || exit 1
    source "$SCRIPT_DIR/lib/v5-selfhost-batch-admission.sh" || exit 1
    selfhost_try_planning_lock || exit 1
    source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh" || exit 1
    source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh" || exit 1
    MASTER_LIVE_LINK="$LEASE_LIVE_LINK"
    local rc=0
    selfhost_flip_capacity "$probe" || rc=$?
    [[ "$rc" == "$hold" ]] || exit 1
    selfhost_build_space "$tip" || exit 1
  ) || return 0
  # Planning can fit beside one medium holder; a speculative build cannot.
  # Probe outside deploy.lock, before spending the one-shot claim. The child
  # repeats the check under prepare.lock to catch races after dispatch.
  prewarm_host_idle || { wlog "drain: host not idle; keep prepare opportunity for ${tip:0:12}"; return 0; }
  # Reserve once before launch, even if systemd is unavailable or we crash.
  claimed="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$tip','drain-prepare','worker:$$','$lane','$(lease_now)'
 WHERE NOT EXISTS(SELECT 1 FROM event WHERE event='drain-prepare' AND subject_id='$tip')
 AND NOT EXISTS(SELECT 1 FROM train WHERE resource='deploy:selfhost' AND status NOT IN ('committed','failed'))
 AND NOT EXISTS(SELECT 1 FROM lease WHERE resource='deploy:selfhost' AND status='granted')
 AND EXISTS(SELECT 1 FROM event e JOIN lease l ON l.id=e.subject_id
    WHERE e.seq=$observation AND e.event='capacity-held' AND e.detail='$reason'
    AND l.resource='deploy:selfhost' AND l.status='registered' AND l.mode='ride'
    AND NOT EXISTS(SELECT 1 FROM event newer WHERE newer.subject_id=l.id
                   AND newer.event='capacity-held' AND newer.seq>e.seq));
SELECT changes();
COMMIT;
SQL
)" || return 1
  [[ "$claimed" == 1 ]] || return 0
  [[ "$lane" != full ]] || consume=1
  systemd-run --quiet --collect --unit="$unit" --property=Nice=10 --property=CPUWeight=20 \
    --property=IOWeight=20 --property=KillMode=mixed --property=TimeoutStopSec=35min \
    --property=RuntimeMaxSec=35min --setenv=HOME=/root \
    --setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    --setenv=OC_V5_SELFHOST_DRAIN_PREPARE=1 --setenv=OC_V5_SELFHOST_DRAIN_PEER="$peer" \
    --setenv=OC_V5_LEASE_DB="$LEASE_DB" \
    --setenv=OC_V5_SELFHOST_LANE="$lane" --setenv=V5_SELFHOST_GATE_RECEIPT_CONSUME="$consume" \
    "$DEPLOY_BIN" --prepare --target-sha="$tip" --lane="$lane" </dev/null || return 1
  wlog "$reason: preparing ${tip:0:12} without checkout or flip; rides stay registered"
}

# Only an independently mapped, single import at the immutable train SHA can
# override the target. No paths, commands or session IDs are read from logs.
worker_import_commit() {
  local sha="$1" loc="$2" path line blame
  [[ "$loc" =~ ^packages/([a-zA-Z0-9_-]+/)+[a-zA-Z0-9_.-]+\.[cm]?[jt]sx?:[1-9][0-9]{0,7}$ ]] || return 1
  path="${loc%:*}"; line="${loc##*:}"
  blame="$(timeout 3 git -c safe.directory='*' -C "$LEASE_REPO_ROOT" blame --porcelain -L "$line,$line" "$sha" -- "$path" 2>/dev/null)" || return 1
  [[ "${blame##*$'\n'}" =~ import[[:space:]]*\( ]] || return 1
  lease_valid_sha "${blame%% *}" || return 1
  printf '%s' "${blame%% *}"
}

notify_train_failures() {
  local rows train sha loc
  # The latest legacy train covers an in-progress upgrade. Never replay the
  # historic backlog, worker reconciliations, rc75 deferrals or recovery holds.
  rows="$(lease_sql "SELECT t.id,t.target_sha,CASE WHEN json_valid(t.evidence_json)
         THEN json_extract(t.evidence_json,'$.hostImportV1') END
    FROM train t WHERE t.resource='$RESOURCE' AND t.status='failed' AND t.finished_at IS NOT NULL
    AND t.seq > COALESCE((SELECT MAX(seq) FROM train WHERE resource='$RESOURCE' AND status='committed'),0)
    AND (t.seq=(SELECT MAX(seq) FROM train WHERE resource='$RESOURCE')
      OR CASE WHEN json_valid(t.evidence_json) THEN json_type(t.evidence_json,'$.failureRidesV1')='array' END)
    AND EXISTS (SELECT 1 FROM event WHERE subject_id=t.id AND event='train-failed' AND actor LIKE 'deploy:%')
    AND NOT EXISTS (SELECT 1 FROM event WHERE subject_id=t.id AND event='train-failed-notified')
    ORDER BY t.seq;")" || return 1
  while IFS='|' read -r train sha loc; do
    [[ -n "$train" ]] || continue
    lease_valid_train_id "$train" && lease_valid_sha "$sha" || continue
    notify_train_failure "$train" "$sha" "$loc" || return 1
  done <<<"$rows"
}

notify_train_failure() {
  local train="$1" sha="$2" loc="$3" blame="" scope rows id want rid="" note key prior="" receipt
  blame="$(worker_import_commit "$sha" "$loc" || true)"
  # Freeze eligibility at planning. Pre-registered PRs keep their original
  # created_at, so a time filter alone would incorrectly include future tips.
  scope="FROM lease l JOIN train t ON t.id='$train'
    WHERE l.resource=t.resource AND l.mode='ride' AND l.status='registered'
    AND l.created_at<=t.finished_at AND CASE WHEN json_type(t.evidence_json,'$.failureRidesV1')='array'
      THEN l.id IN (SELECT value FROM json_each(t.evidence_json,'$.failureRidesV1'))
      ELSE l.created_at<=t.created_at END"
  rows="$(lease_sql "SELECT l.id,l.want_sha $scope
    ORDER BY (l.want_sha='$blame') DESC, (l.want_sha='$sha') DESC,
      (COALESCE(l.callback_session_key,'')<>'') DESC, l.seq DESC;")" || return 1
  note="未定位引入提交，请作为本班排障代表接手（不代表你的改动有错）"
  key=""
  while IFS='|' read -r id want; do
    [[ -n "$id" ]] || continue
    lease_valid_sha "$want" || continue
    if [[ "$want" != "$sha" ]]; then
      local rc=0
      lease_sha_contained "$want" "$sha" || rc=$?
      # Missing objects / git failures are not a negative ancestry proof.
      if (( rc > 1 )); then wlog "train $train ancestry unavailable; retry"; return 1; fi
      if (( rc == 1 )); then continue; fi
    fi
    rid="$id"
    if [[ -n "$blame" ]]; then
      key="host-import:$blame:$loc"
      if [[ "$want" == "$blame" ]]; then
        note="宿主打包动态导入 $loc，行来源 ${blame:0:12}，请先核实根因"
      else
        # Do not wake a different passenger for the same mapped defect while
        # the original repair is pending/just accepted. A fresh retry wins.
        prior="$(lease_sql "SELECT o.lease_id FROM event e JOIN outbox o
          ON o.lease_id=json_extract(CASE WHEN json_valid(e.detail) THEN e.detail END,'$.owner')
          WHERE e.event='train-failed-notified'
          AND json_extract(CASE WHEN json_valid(e.detail) THEN e.detail END,'$.key')='$key'
          AND o.kind='failed' AND o.target_kind='session' AND (
            (o.status='pending' AND unixepoch(o.deadline)>unixepoch('now')) OR
            (o.status='delivered' AND unixepoch(o.delivered_at)>=unixepoch('now')-300)
          ) LIMIT 1;")" || return 1
      fi
    fi
    break
  done <<<"$rows"
  # CAS, outbox, passenger progress and receipt commit together. A cancelled
  # owner leaves no receipt so a later tick can elect a remaining passenger.
  receipt="INSERT INTO event(subject_id,event,actor,detail,created_at)
    SELECT '$train','train-failed-notified','$ACTOR',
      json_object('target','$sha','owner','$(lease_q "${prior:-$rid}")','key','$key'),'$(lease_now)'
    WHERE (SELECT changed FROM _lease_cas)=1;
    INSERT INTO release_notice_v1(lease_id,phase)
    SELECT l.id,'blocked' $scope AND (SELECT changed FROM _lease_cas)=1
      AND EXISTS (SELECT 1 FROM release_subscription_v1 s WHERE s.lease_id=l.id);"
  if [[ -n "$rid" && -z "$prior" ]]; then
    transition_with_outbox "$rid" registered failed "train $train(target ${sha:0:12}) failed" \
      "$(lease_body_train_failure "$rid" "$train" "$sha" "$note")" "$receipt"
  else
    lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
CREATE TEMP TABLE _lease_cas AS SELECT 1 AS changed;
$receipt
COMMIT;
SQL
  fi
}

dispatch_train() {
  local pending open tip miss id now logf TRAIN_LANE TRAIN_LANE_REASON TRAIN_BASE_SHA
  pending="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")"
  if [[ ! "$pending" -gt 0 ]]; then
    if [[ "${DRY:-1}" == 0 && "${DEPLOY_BIN:-}" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]]; then
      local _slots="${OC_HOST_GATE_SLOTS_DIR:-/run/oc-host-cmd/slots}"
      if [[ -e "$_slots/plan.turn" || -L "$_slots/plan.turn" ]]; then
        source "$SCRIPT_DIR/lib/v5-selfhost-batch-admission.sh" 2>/dev/null && selfhost_clear_plan_turn || true
      fi
    fi
    return 0
  fi
  lease_release_policy_held && { wlog "unresolved release policy blocks dispatch"; return 0; }
  if declare -F worker_governor_blocks_dispatch >/dev/null 2>&1 && worker_governor_blocks_dispatch; then
    return 0
  fi
  open="$(lease_sql "SELECT id FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed') LIMIT 1;")"
  if [[ -n "$open" ]]; then
    if [[ "${DRY:-1}" == 0 && "${DEPLOY_BIN:-}" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]]; then
      source "$SCRIPT_DIR/lib/v5-selfhost-batch-admission.sh" 2>/dev/null && selfhost_clear_plan_turn || true
    fi
    wlog "有 open train $open,不发车"; return 0
  fi
  if [[ -n "$(lease_sql "SELECT id FROM lease WHERE resource='$RESOURCE' AND status='granted' LIMIT 1;")" ]]; then
    if [[ "${DRY:-1}" == 0 && "${DEPLOY_BIN:-}" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]]; then
      source "$SCRIPT_DIR/lib/v5-selfhost-batch-admission.sh" 2>/dev/null && selfhost_clear_plan_turn || true
    fi
    wlog "有 granted drive,不发车"; return 0
  fi
  lease_deploy_process_running && { wlog "外部 deploy 进程在跑,不发车"; return 0; }
  lease_in_cutover_grace && { wlog "cutover grace 窗口,不发车"; return 0; }
  if [[ -n "${INVOCATION_ID:-}" && "$DRY" == 0 ]] && declare -F worker_drain_unit >/dev/null &&
     systemctl is-active --quiet "$(worker_drain_unit)"; then
    wlog "drain prepare active; defer checkout until sealed"
    return 0
  fi

  if ! git -c safe.directory='*' -C "$LEASE_REPO_ROOT" fetch -q origin "$LEASE_BRANCH" 2>/dev/null; then
    wlog "远端主干 fetch 失败，不使用旧跟踪引用发车"; return 0
  fi
  tip="$(lease_remote_tip)" || { wlog "读不到 origin tip"; return 0; }
  if [[ -n "${OC_V5_COORDINATOR_TARGET:-}" && "$tip" != "$OC_V5_COORDINATOR_TARGET" ]]; then
    wlog "coordinator target drift; no dispatch before fresh admission"
    return 0
  fi
  # OCV5-1159: 远端 tip 前进后第一时间作废旧 tip 仍 pending 的 CI 告警，防止 in_flight 积压连环重放。
  if declare -F lease_expire_stale_pending_alerts >/dev/null 2>&1; then
    lease_expire_stale_pending_alerts "$tip" 0
  fi
  # Pin an existing ride BEFORE eligibility. A stale, cancelled or never
  # eligible registration cannot by itself reserve a future planning turn.
  local turn_seq=""
  if [[ "${DRY:-1}" == 0 && "${DEPLOY_BIN:-}" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]]; then
    turn_seq="$(lease_sql "SELECT MIN(seq) FROM lease WHERE resource='deploy:selfhost' AND status='registered' AND mode='ride';")" || return 0
  fi
  # target 必须 ⊇ 所有 pending want_sha
  miss="$(lease_sql "SELECT want_sha FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';" \
          | while read -r w; do lease_sha_contained "$w" "$tip" || echo "$w"; done)"
  [[ -z "$miss" ]] || { wlog "tip ${tip:0:12} 不含 pending sha: $miss;不发车"; return 0; }

  TRAIN_LANE="full"; TRAIN_LANE_REASON="default-full"; TRAIN_BASE_SHA=""
  if declare -F worker_resolve_train_lane >/dev/null 2>&1; then
    worker_resolve_train_lane "$tip"
  fi
  if declare -F worker_train_debounce_waiting >/dev/null 2>&1 && worker_train_debounce_waiting "$TRAIN_LANE"; then
    return 0
  fi

  # 前置 DDL / 爆破半径审计门：在等 GitHub CI 之前执行；拒绝立即转 failed 并通知，通过签发 voucher 零重复复用。
  if declare -F worker_pre_ci_blast_radius_gate >/dev/null 2>&1; then
    worker_pre_ci_blast_radius_gate "$tip" "${TRAIN_BASE_SHA:-}" || return 0
  fi

  # OCV5-1194: dogfood 极速机械轨默认不阻塞等待 GitHub Actions CI（改为 Post-push 异步巡检）；
  # 仅当显式设置 OC_V5_SELFHOST_REQUIRE_CI_GREEN=1 或 OC_V5_WORKER_CI_REQUIRED=1 时才在 full lane 强制等 CI。
  if [[ "$TRAIN_LANE" == "fast" ]]; then
    wlog "⚡ [fast-lane] tip ${tip:0:12} (${TRAIN_LANE_REASON}) 跳过前置 CI 阻塞门（改为 Post-push 异步巡检）"
  elif [[ "${OC_V5_SELFHOST_REQUIRE_CI_GREEN:-0}" != 1 && "${OC_V5_WORKER_CI_REQUIRED:-0}" != 1 ]]; then
    wlog "⚡ [dogfood-fast-track] tip ${tip:0:12} (lane=${TRAIN_LANE}, ${TRAIN_LANE_REASON}) 跳过前置 GitHub Actions CI 阻塞等待（改为 Post-push 异步巡检；机械 DDL 黑名单与切流 /healthz 自动回滚仍生效）"
  else
    if declare -F worker_pre_dispatch_ci_gate >/dev/null 2>&1; then
      worker_pre_dispatch_ci_gate "$tip" || return 0
    fi
  fi
  # 同一 target 上一班由执行器自己上报 failed(门禁/构建拒绝 = 确定性失败)→ 不自动重发
  # (2026-09-05 实测:0274 迁移门拒绝后 worker 每 15min 烧一班)。worker 对账判的 failed(planned 超时、执行器被外力杀)不受此限。
  # Delivery is independent of dispatch. Keep the same-target retry fence here.
  local lastf ftid ffin rid targets new_rides
  lastf="$(lease_sql "SELECT t.id||'|'||t.finished_at FROM train t
             WHERE t.resource='$RESOURCE' AND t.target_sha='$tip' AND t.status='failed'
               AND EXISTS (SELECT 1 FROM event e WHERE e.subject_id=t.id AND e.event='train-failed' AND e.actor LIKE 'deploy:%')
             ORDER BY t.seq DESC LIMIT 1;")"
  if [[ -n "$lastf" ]]; then
    IFS='|' read -r ftid ffin <<<"$lastf"
    # A PR registered before the failure can promote after its receipt. It is
    # not a manual retry. Never reclassify a protected passenger as a late PR.
    targets="$(lease_sql "SELECT l.id FROM lease l JOIN train t ON t.id='$(lease_q "$ftid")'
      WHERE l.resource='$RESOURCE' AND l.mode='ride' AND l.status='registered'
        AND l.want_sha='$tip' AND l.created_at <= '$(lease_q "$ffin")'
        AND EXISTS (SELECT 1 FROM event WHERE subject_id=t.id AND event='train-failed-notified')
        AND l.id NOT IN (SELECT value FROM json_each(t.evidence_json,'$.failureRidesV1'));")"
    while read -r rid; do
      [[ -n "$rid" ]] || continue
      transition_with_outbox "$rid" registered failed "train $ftid: PR promoted after failure" \
        "$(lease_body_train_failure "$rid" "$ftid" "$tip" 'PR 延迟升格，原目标已失败')"
    done <<<"$targets"
    new_rides="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' AND created_at > '$(lease_q "$ffin")';")"
    if [[ ! "$new_rides" -gt 0 ]]; then
      if [[ -n "$turn_seq" ]]; then
        source "$SCRIPT_DIR/lib/v5-selfhost-batch-admission.sh" 2>/dev/null && selfhost_clear_plan_turn || true
      fi
      wlog "tip ${tip:0:12} 上一班 $ftid 已 failed 且无新 ride,不发车"; return 0
    fi
    pending="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")"
  fi
  # 取 deploy.lock(fd 8,与 deploy 脚本同一把;取到就持有并传给执行器继承)
  mkdir -p "$(dirname "$LEASE_DEPLOY_LOCK")" 2>/dev/null || true
  exec 8>"$LEASE_DEPLOY_LOCK"
  local planning_rc=0
  if [[ "${DEPLOY_BIN:-}" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]]; then
    source "$SCRIPT_DIR/lib/v5-selfhost-batch-admission.sh" || { exec 8>&-; wlog "batch admission unavailable"; return 0; }
    selfhost_try_planning_lock "$turn_seq" || planning_rc=$?
  else
    flock -n 8 || planning_rc=1
  fi
  if (( planning_rc > 1 )); then
    exec 8>&-
    worker_capacity_hold "$planning_rc" || wlog "capacity hold receipt unavailable"
    wlog "pre-plan capacity hold rc=$planning_rc tip=${tip:0:12}; keep registered rides, no train"
    return 0
  fi
  if (( planning_rc == 1 )); then
    # 个人版 PG 备份整次运行共享持锁(OCV5-600):写明是备份,列车留在队里,备份结束后下一 tick 发车。
    local bk=""
    [[ -f "$LEASE_DEPLOY_LOCK.backup" && ! -L "$LEASE_DEPLOY_LOCK.backup" ]] && bk="$(head -c 200 "$LEASE_DEPLOY_LOCK.backup" 2>/dev/null | head -n1)"
    if [[ -n "$bk" ]]; then wlog "deploy.lock 被个人版 PG 备份持有($bk),列车排队,备份结束后发车"
    else wlog "deploy.lock 被持有,不发车"; fi
    exec 8>&-; return 0
  fi

  # The selected coordinator cannot consume a cancelled or superseded plan.
  # Revalidate under the inherited singleton and real deploy lock, before writes.
  if [[ -n "${OC_V5_COORDINATOR_TARGET:-}" ]]; then
    if ! /usr/bin/python3 -I -B "$LEASE_LIVE_LINK/scripts/lib/v5-selfhost-coordinator.py" \
         --live "${OC_V5_COORDINATOR_LIVE:-}" --confirm-coordinator "${OC_V5_COORDINATOR_SHA:-}" "$tip"; then
      wlog "coordinator proof changed under planning lock; no dispatch"
      exec 8>&-; return 0
    fi
  fi
  # Check before quiescing prewarm, moving the canonical tree or consuming
  # any ride. Isolate deploy helpers from the worker's long-lived tick.
  if [[ "${DEPLOY_BIN:-}" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]]; then
    local capacity_rc=0
    (
      source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh" || exit 79
      source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh" || exit 79
      MASTER_LIVE_LINK="$LEASE_LIVE_LINK"
      # Reconcile a prior-boot identity only while holding the worker and deploy
      # flocks. Admission stays read-only and must independently pass afterwards.
      selfhost_flip_capacity check-journal "$tip" || {
        rc=$?
        [[ "$rc" == 79 ]] && selfhost_capacity_egress && remote_relay_reconcile_boot_identity || exit "$rc"
        selfhost_flip_capacity check-journal "$tip" || exit "$?"
      }
      # Receipt existence can only trigger an additional read-only hold.
      # A cold build may overlap requests; a sealed retry should not start
      # another executor while the master cannot yet change slots.
      if [[ -f "${OC_V5_SELFHOST_PREPARED_ROOT:-/var/lib/openclaude-v5-selfhost/prepared}/$tip.json" ]]; then
        selfhost_capacity_master_requests || exit "$?"
      fi
      selfhost_build_space "$tip"
    ) || capacity_rc=$?
    if (( capacity_rc != 0 )); then
      worker_capacity_hold "$capacity_rc" || wlog "capacity hold receipt unavailable"
      exec 8>&-
      wlog "capacity hold rc=$capacity_rc tip=${tip:0:12}; keep registered rides, no train"
      if [[ "$capacity_rc" =~ ^(75|81|82)$ ]] && declare -F worker_prepare_during_drain >/dev/null; then
        worker_prepare_during_drain "$tip" "$TRAIN_LANE" "$capacity_rc" || wlog "hold prepare unavailable; keep ordinary train path"
      fi
      return 0
    fi
  fi

  # 持官方锁阻止新预热准入;停净专用预热 cgroup 后才允许 planned 入库。
  prewarm_quiesce "$LEASE_DEPLOY_LOCK" || { wlog "预热未停净,下 tick 重试"; exec 8>&-; return 0; }

  # 宿主工作树 HEAD 必须等于 tip(deploy 脚本认工作树 HEAD;lease 列车只发已 push 的 tip)。
  # OCV5-439:落后时在 deploy.lock 内自动快进;不能快进就告警、不覆盖、不发车。
  local head; head="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" rev-parse HEAD)"
  if [[ "$head" != "$tip" ]] || v5_selfhost_cursor_managed "$LEASE_REPO_ROOT"; then
    canonical_fast_forward "$head" "$tip" || { exec 8>&-; return 0; }
    head="$(git -c safe.directory='*' -C "$LEASE_REPO_ROOT" rev-parse HEAD)"
  fi
  [[ "$head" == "$tip" ]] || { wlog "工作树 HEAD ${head:0:12} ≠ origin tip ${tip:0:12};不发车(等 ff-merge/push 对齐)"; exec 8>&-; return 0; }

  id="$(lease_new_id tr)"; now="$(lease_now)"
  mkdir -p "$WORKER_LOG_DIR"; logf="$WORKER_LOG_DIR/$id.log"
  # 先 insert(planned),再 spawn;唯一部分索引保证同 resource 只有一班 open。
local lp_views lp_bind
lp_views="$(lease_policy_views_sql "$RESOURCE")" || { exec 8>&-; return 0; }
lp_bind="$(lease_policy_bind_sql "$id" "$tip" "$ACTOR")" || { exec 8>&-; return 0; }
lease_tx <<SQL || { wlog 'insert/bind train 拒绝；不发车'; exec 8>&-; return 0; }
.bail on
BEGIN IMMEDIATE;
$lp_views
INSERT INTO train(id,resource,target_sha,status,owner,log_path,lane,created_at,updated_at,evidence_json)
VALUES('$id','$RESOURCE','$tip','planned','$ACTOR','$(lease_q "$logf")','$TRAIN_LANE','$now','$now',
 json_object('failureRidesV1',(SELECT json_group_array(id) FROM _lp_open WHERE status='registered')));
$lp_bind
$(lease_inflight_bind_sql "$id" "$tip" "$ACTOR")
$(lease_event_sql "$id" train-planned "$ACTOR" "target=$tip rides=$pending lane=$TRAIN_LANE reason=$TRAIN_LANE_REASON")
COMMIT;
SQL
  if [[ -n "$turn_seq" ]] && declare -F selfhost_clear_plan_turn >/dev/null 2>&1; then
    selfhost_clear_plan_turn || wlog "plan.turn 清理失败(列车 $id 已落库)"
  fi
  wlog "train $id planned lane=$TRAIN_LANE ($TRAIN_LANE_REASON) target=${tip:0:12} rides=$pending → spawn deploy"
  if declare -F worker_planned_fast_forward_green_tip >/dev/null 2>&1; then
    local ff_rc=0
    worker_planned_fast_forward_green_tip "$id" tip || ff_rc=$?
    if (( ff_rc == 10 )) || [[ "${PLANNED_FF_OUTCOME:-}" == "defer" ]]; then
      wlog "train $id planned 已原子延期(outcome=defer)，不派旧班 ${tip:0:12}，registered rides 保持待新 tip 绿后再排"
      exec 8>&-; return 0
    fi
    if (( ff_rc != 0 )); then exec 8>&-; return 0; fi
  fi
  if v5_selfhost_cursor_managed "$LEASE_REPO_ROOT" &&
     ! v5_selfhost_cursor_check "$LEASE_REPO_ROOT" "$LEASE_BRANCH" "$tip"; then
    _worker_defer_unspawned_planned_train "$id" "$tip" "$tip" "cursor-drift" || wlog "cursor drift; reconciliation required"
    exec 8>&-; return 0
  fi
  if [[ "$DRY" == 1 ]]; then
    wlog "[dry] 不 spawn"; exec 8>&-; return 0
  fi
  # 执行器必须活得比本 tick 长。worker 由 systemd oneshot 拉起(KillMode=control-group),
  # 直接 setsid 的子进程仍在同一 cgroup,tick 结束即被收割(2026-09-05 实测:首三班 30s 内全死)。
  # 所以在 systemd 下用 systemd-run 起独立 transient unit;不在 systemd 下(selftest)退回 setsid。
  # 锁:transient unit 无法继承 fd 8 → 这里先释放,让执行器自己走脚本原生 flock 路径;
  # P4: 两条 spawn 路径都不继承锁;prepare 在锁外,执行器仅在 flip 前加锁。
  # 双发防线仍是 train 唯一开放索引 + 本 tick 已确认锁空。
  local pid
  local deploy_args=(--deploy --lease-train="$id" --target-sha="$tip" --lane="$TRAIN_LANE" --allow-dirty --platform-from-head)
  local receipt_consume_env="0"
  [[ "$TRAIN_LANE" == "full" ]] && receipt_consume_env="1"
  if lease_inflight_train_allowed "$id" "$tip"; then
    deploy_args+=(--allow-inflight)
    wlog "train $id --allow-inflight: explicit exact-source authorization; user turns may be interrupted"
  fi
  if [[ -n "${INVOCATION_ID:-}" ]] && command -v systemd-run >/dev/null 2>&1; then
    exec 8>&-
    local unit="oc-v5-lease-train-${id#tr-}"
    # Keep the main deploy's existing signal/cleanup window. Once it exits,
    # systemd must reap this train's remaining subtree even if its Python
    # subreaper was SIGKILLed. Independent master/egress/survivor units are
    # outside this cgroup. This does not promise phase cleanup while main lives.
    local -a sd_extra_env=(--setenv=OC_V5_SELFHOST_LANE="$TRAIN_LANE")
    if [[ "$receipt_consume_env" == 1 ]]; then
      sd_extra_env+=(--setenv=V5_SELFHOST_GATE_RECEIPT_CONSUME=1)
    fi
    if ! systemd-run --quiet --collect --unit="$unit" --description="lease train $id [$TRAIN_LANE] → ${tip:0:12}" \
         --property=KillMode=mixed --property=TimeoutStopSec=35min \
         --property=ExitType=main --property=RemainAfterExit=no \
         --property=SendSIGKILL=yes --property=FinalKillSignal=SIGKILL \
         --setenv=OC_V5_LEASE_TRAIN_ID="$id" --setenv=OC_V5_LEASE_DB="$LEASE_DB" \
         "${sd_extra_env[@]}" \
         --setenv=HOME=/root --setenv=PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
         --property=StandardOutput="file:$logf" --property=StandardError="file:$logf" \
         "$DEPLOY_BIN" "${deploy_args[@]}"; then
      finish_train "$id" failed "systemd-run 启动失败" '{}'
      return 0
    fi
    # 拿 transient unit 主 pid(最多等 3s)
    local i; for i in 1 2 3 4 5 6; do
      pid="$(systemctl show -p MainPID --value "$unit.service" 2>/dev/null || true)"
      [[ -n "$pid" && "$pid" != 0 ]] && break; sleep 0.5
    done
    [[ -n "$pid" && "$pid" != 0 ]] || { wlog "拿不到 $unit MainPID(可能已秒退),交给对账"; pid=0; }
  else
    exec 8>&-  # P4: planning is over; executor prepares before acquiring its own flip lock
    if [[ "$receipt_consume_env" == 1 ]]; then
      OC_V5_LEASE_TRAIN_ID="$id" OC_V5_LEASE_DB="$LEASE_DB" \
        OC_V5_SELFHOST_LANE="$TRAIN_LANE" V5_SELFHOST_GATE_RECEIPT_CONSUME=1 \
        setsid nohup "$DEPLOY_BIN" "${deploy_args[@]}" \
          >"$logf" 2>&1 </dev/null 8>&- 211>&- 212>&- &
    else
      OC_V5_LEASE_TRAIN_ID="$id" OC_V5_LEASE_DB="$LEASE_DB" \
        OC_V5_SELFHOST_LANE="$TRAIN_LANE" \
        setsid nohup "$DEPLOY_BIN" "${deploy_args[@]}" \
          >"$logf" 2>&1 </dev/null 8>&- 211>&- 212>&- &
    fi
    pid=$!
    exec 8>&-   # executor owns its later flip lock
  fi
  local stamp=""
  if [[ "$pid" != 0 ]]; then stamp="$(worker_executor_identity "$pid" 2>/dev/null || true)"; fi
  lease_tx <<SQL || wlog "写 executor_pid 失败(对账将按 planned 超时处理)"
BEGIN IMMEDIATE;
UPDATE train SET executor_pid=$pid, status='building', started_at='$(lease_now)', updated_at='$(lease_now)' WHERE id='$id' AND status='planned';
-- The executor may have won the planned → building race. Never replace a
-- different claimant or refresh a terminal row's status, timestamps or proof.
UPDATE train SET evidence_json=json_set(coalesce(evidence_json,'{}'),'$.executorV1','$stamp')
 WHERE id='$id' AND status IN ('building','cutover') AND executor_pid=$pid AND '$stamp'<>''
   AND json_type(coalesce(evidence_json,'{}'),'$.executorV1') IS NULL;
$(lease_event_sql "$id" train-spawned "$ACTOR" "pid=$pid log=$logf")
COMMIT;
SQL
  wlog "train $id spawned pid=$pid log=$logf"
}

# ---------- 6 投递 ----------
detect_task_cli() {
  [[ -n "$TASK_CLI" ]] && { echo "$TASK_CLI"; return; }
  for c in /home/agent/.local/bin/oc-task /usr/local/bin/oc-task; do [[ -x "$c" ]] && { echo "$c"; return; }; done
  command -v oc-task 2>/dev/null || true
}

# 面板 CLI 只存在于用户容器(经容器自身 gateway 回环 /api/board);宿主上没有。
# 宿主运行时用 docker exec 进 lease 归属 uid 的容器调 oc-task(2026-09-05 真机:failed 回调 11 次 "oc-task CLI 不可用")。
# 用法: task_cli <uid> <oc-task args...>
task_cli() {
  local uid="$1"; shift
  local cli; cli="$(detect_task_cli)"
  if [[ -n "$cli" ]]; then HOME=/home/agent "$cli" "$@"; return; fi
  command -v docker >/dev/null 2>&1 || { echo "oc-task CLI 不可用(无本地 oc-task,无 docker)" >&2; return 127; }
  local ctr; ctr="$(printf "$TASK_CONTAINER_FMT" "$uid")"
  [[ "$(docker inspect -f '{{.State.Running}}' "$ctr" 2>/dev/null)" == true ]] \
    || { echo "oc-task CLI 不可用(容器 $ctr 未运行)" >&2; return 127; }
  docker exec -u agent -e HOME=/home/agent "$ctr" /home/agent/.local/bin/oc-task "$@"
}

# A slow session is not an accepted action. Surface a single ticket receipt
# after five minutes without replacing the retryable, scope-bound session row.
report_pending_failures() {
  local rows id ticket
  rows="$(lease_sql "SELECT l.id,l.ticket_ref FROM outbox o JOIN lease l ON l.id=o.lease_id
    WHERE l.resource='$RESOURCE' AND l.status='failed' AND l.ticket_ref IS NOT NULL
      AND o.kind='failed' AND o.target_kind='session' AND o.status='pending'
      AND unixepoch(o.created_at)<=unixepoch('now')-300 AND unixepoch(o.deadline)>unixepoch('now')
      AND NOT EXISTS (SELECT 1 FROM outbox WHERE id='lease:'||l.id||':repair-pending');")" || return 1
  while IFS='|' read -r id ticket; do
    [[ -n "$id" && -n "$ticket" ]] || continue
    lease_sql "$(lease_outbox_sql "lease:$id:repair-pending" "$id" train_alert ticket "$ticket" \
      "⚠ 发布失败（$id）：原会话 5 分钟内未确认接收，后台仍在重试。此提示不代表已接手，请勿重复发车。")" || return 1
  done <<<"$rows"
}

_outbox_now_ms() {
  local ms
  ms="$(date +%s%3N 2>/dev/null || true)"
  if [[ "$ms" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$ms"
  else
    printf '%s000\n' "$(date +%s)"
  fi
}

_outbox_sec_to_ms() {
  local raw="$1" int_part frac_part
  if [[ "$raw" == *.* ]]; then
    int_part="${raw%%.*}"
    frac_part="${raw#*.}000"
    frac_part="${frac_part:0:3}"
  else
    int_part="$raw"
    frac_part="000"
  fi
  printf '%d\n' $(( 10#$int_part * 1000 + 10#$frac_part ))
}

_outbox_pace_sleep() { # <wait_ms>
  local wait_ms="$1"
  (( wait_ms > 0 )) || return 0
  local wait_s
  wait_s="$(printf '%d.%03d' $(( wait_ms / 1000 )) $(( wait_ms % 1000 )))"
  sleep "$wait_s"
}

# A follow-up waiting *before* admission is not a failed delivery. Review
# only aged rows, by primary key. Keep the very same action, text and transport;
# the Master still checks live session/project, activation and PG before sending.
# A later wait can mask a previous queue ACK in last_error, so check the
# scoped receipt history too. Never reopen a terminal or ambiguous transport.
review_runtime_wait() { # <id> <tid> <session> -> renewed (0/1)
  local id="$1" tid="$2" target="$3" alert="$1:waiting"
  [[ "$tid" == "$(lease_transport_id "$id")" ]] || { echo 0; return; }
  lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
CREATE TEMP TABLE _waiting AS
 SELECT o.id,o.lease_id,o.created_at,o.last_error,NULLIF(l.ticket_ref,'') AS ticket
 FROM outbox o JOIN lease l ON l.id=o.lease_id
 JOIN release_subscription_v1 s ON s.lease_id=l.id AND s.uid=l.owner_uid
 JOIN outbox first ON first.id='lease:'||l.id||':satisfied' AND first.lease_id=l.id
 WHERE o.id='$(lease_q "$id")' AND o.id='lease:'||l.id||':runtime-verify'
   AND o.transport_id='$(lease_q "$tid")' AND o.target='$(lease_q "$target")'
   AND o.kind='satisfied' AND o.status='pending' AND o.target_kind='session'
   AND o.attempts=0 AND o.delivered_at IS NULL AND s.on_success='verify'
   AND s.session_key=o.target AND l.callback_session_key=o.target
   AND l.resource='deploy:selfhost' AND l.mode='ride' AND l.status='satisfied'
   AND first.kind='satisfied' AND first.status='delivered'
   AND first.target_kind='session' AND first.target=o.target AND first.delivered_at IS NOT NULL
   AND (o.last_error IN ('runtime_handoff','verify_capacity')
     -- A 200:no_transport is explicitly unclaimed, not delivery_unknown.
     -- Only bridge such a gap for a proven pre-admission wait on this action.
     OR (o.last_error='no_transport' AND EXISTS (SELECT 1 FROM release_notice_v1 n
       WHERE n.lease_id=o.lease_id AND unixepoch(n.recorded)>=unixepoch(o.created_at)
         AND n.phase IN ('busy:runtime_handoff','busy:verify_capacity','busy:verify_transition')))
     OR (o.last_error GLOB 'verify_transition:[1-9]*' AND length(o.last_error)<=37
       AND substr(o.last_error,19) NOT GLOB '*[^0-9]*'))
   AND NOT EXISTS (SELECT 1 FROM release_notice_v1 n
       WHERE n.lease_id=o.lease_id AND unixepoch(n.recorded)>=unixepoch(o.created_at)
         AND n.phase IN ('busy','busy:awaiting_start','retry-pending','expired','fallback'));
-- A single durable warning, never a second wakeup or a replacement receipt.
INSERT OR IGNORE INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,attempts,next_attempt_at,deadline,created_at)
 SELECT '$(lease_q "$alert")','$(lease_transport_id "$alert")',lease_id,'train_alert',
        CASE WHEN ticket IS NULL THEN 'log' ELSE 'ticket' END,coalesce(ticket,'-'),
        '⚠ 发布已上线，容器补验曾等待超过 1 小时（'||lease_id||'）。此提醒不代表已验收，以原会话进展为准，无需重复发车。',
        'pending',0,strftime('%Y-%m-%dT%H:%M:%SZ','now'),
        strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds'),
        strftime('%Y-%m-%dT%H:%M:%SZ','now')
 FROM _waiting WHERE unixepoch(created_at)<=unixepoch('now')-3600;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT lease_id,'runtime-verify-overdue','$(lease_q "$ACTOR")',last_error,strftime('%Y-%m-%dT%H:%M:%SZ','now')
 FROM _waiting WHERE changes()=1;
-- Leave room for the 20s RPC and pacing: a deadline crossed inside
-- dispatch otherwise turns a known denial into a generic in_flight response.
UPDATE outbox SET deadline=strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds')
 WHERE id=(SELECT id FROM _waiting) AND unixepoch(deadline)<=unixepoch('now')+30;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT lease_id,'runtime-verify-renewed','$(lease_q "$ACTOR")',last_error,strftime('%Y-%m-%dT%H:%M:%SZ','now')
 FROM _waiting WHERE changes()=1;
SELECT changes();
COMMIT;
SQL
}

_deliver_outbox_row() { # <id> <phase> <pace_ms> <max_sessions>
  local id="$1" phase="$2" pace_ms="$3" max_sessions="$4"
  local tid kind tkind target body attempts window renewed=0
  IFS=$'\t' read -r tid kind tkind target attempts < <(lease_sql -separator $'\t' "SELECT transport_id,kind,target_kind,target,attempts FROM outbox WHERE id='$(lease_q "$id")';")
  body="$(lease_sql "SELECT body FROM outbox WHERE id='$(lease_q "$id")';")"
  window="$(lease_sql "SELECT CASE WHEN deadline<=strftime('%Y-%m-%dT%H:%M:%SZ','now') THEN 'expired'
    WHEN id='lease:'||lease_id||':runtime-verify' AND attempts=0
      AND (last_error IN ('runtime_handoff','verify_capacity','no_transport') OR last_error GLOB 'verify_transition:[1-9]*')
      AND (unixepoch(deadline)<=unixepoch('now')+30 OR (unixepoch(created_at)<=unixepoch('now')-3600
        AND NOT EXISTS (SELECT 1 FROM outbox WHERE id='$(lease_q "$id"):waiting'))) THEN 'review'
    ELSE 'open' END FROM outbox WHERE id='$(lease_q "$id")' AND status='pending';")" || return 0
  [[ -n "$window" ]] || return 0
  if [[ "$window" != open && "$tkind" == session && "$kind" == satisfied && "$id" == lease:*:runtime-verify && "$attempts" == 0 ]]; then
    renewed="$(review_runtime_wait "$id" "$tid" "$target")" || { wlog "outbox $id 补验核对失败，保留待核"; return 0; }
    if [[ "$renewed" == 1 ]]; then wlog "outbox $id 补验尚未准入，保留原投递凭据"; fi
  fi
  # 会话投递截止：显式降级面板，给面板独立投递窗口；不能直接无声 expired。
  if [[ "$window" == expired && "$renewed" != 1 ]]; then
    if [[ "$phase" == ready-session ]]; then
      early_ids+=("$id")
    fi
    if [[ "$tkind" == session ]]; then
      fallback_session "$id" "session callback deadline → ticket" "$tid" expired; return 0
    fi
    lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status='expired', last_error='deadline' WHERE id='$(lease_q "$id")'; COMMIT;
SQL
    wlog "outbox $id 过 deadline → expired(target=$tkind:$target)"; return 0
  fi
  case "$tkind" in
    session)
      if (( _outbox_session_injected >= max_sessions )); then
        _outbox_session_deferred=$((_outbox_session_deferred + 1))
        return 0
      fi
      if (( _outbox_session_injected > 0 && pace_ms > 0 )); then
        local now_ms elapsed_ms wait_ms
        now_ms="$(_outbox_now_ms)"
        elapsed_ms=$(( now_ms - _outbox_last_session_injected_ms ))
        (( elapsed_ms < 0 )) && elapsed_ms=0
        wait_ms=$(( pace_ms - elapsed_ms ))
        (( wait_ms > pace_ms )) && wait_ms="$pace_ms"
        if (( wait_ms > 0 )); then
          _outbox_pace_sleep "$wait_ms"
        fi
      fi
      if [[ "$phase" == ready-session ]]; then
        early_ids+=("$id")
      fi
      _last_session_delivery_outcome=""
      deliver_session "$id" "$tid" "$target" "$body" "$attempts"
      if [[ "$_last_session_delivery_outcome" == injected || "$_last_session_delivery_outcome" == awaiting_start ]]; then
        _outbox_session_injected=$((_outbox_session_injected + 1))
        _outbox_last_session_injected_ms="$(_outbox_now_ms)"
      fi ;;
    ticket) deliver_ticket "$id" "$tid" "$target" "$body" "$attempts" ;;
    log) mark_delivered_log "$id" "$body" ;;
  esac
}

deliver_outbox() {
  local filter="" limit=20 phase="${1:-}"
  local pace_sec max_sessions pace_ms
  pace_sec="${OC_V5_LEASE_SESSION_CALLBACK_PACE_SECONDS:-$LEASE_SESSION_CALLBACK_PACE_SECONDS}"
  max_sessions="${OC_V5_LEASE_SESSION_CALLBACK_MAX_PER_TICK:-$LEASE_SESSION_CALLBACK_MAX_PER_TICK}"
  [[ "$pace_sec" =~ ^[0-9]+([.][0-9]+)?$ ]] || pace_sec=2
  [[ "$max_sessions" =~ ^[1-9][0-9]*$ ]] || max_sessions=4
  pace_ms="$(_outbox_sec_to_ms "$pace_sec")"
  if [[ "${_outbox_tick_scoped:-0}" != 1 ]]; then
    local _outbox_session_injected=0
    local _outbox_last_session_injected_ms=0
  fi
  local _outbox_session_deferred=0
  local id
  if [[ "$phase" == ready-session ]]; then
    # Only immutable completion actions. Do not replay PR alerts before rechecking CI.
    filter="AND kind IN ('failed','satisfied') AND target_kind='session'"
    limit=4
    local rows
    rows="$(lease_sql "SELECT id FROM outbox WHERE status='pending' $filter AND next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now') ORDER BY kind='failed' DESC, next_attempt_at, created_at LIMIT $limit;")"
    [[ -n "$rows" ]] || return 0
    while read -r id; do
      [[ -n "$id" ]] || continue
      _deliver_outbox_row "$id" "$phase" "$pace_ms" "$max_sessions"
    done <<<"$rows"
  else
    lease_expire_stale_pending_alerts "" 0
    if [[ "$phase" == remaining ]]; then
      shift
      limit=$((20 - $#))
      for id in "$@"; do filter+=" AND id<>'$(lease_q "$id")'"; done
    fi
    (( limit > 0 )) || return 0
    # Snapshot non-session and session rows upfront before any fallback_session mutation:
    # non-session channels (ticket/log) are never starved or delayed by session pacing/cap,
    # and session rows converted to ticket via fallback_session stay queued for the next pass.
    local other_rows session_rows
    other_rows="$(lease_sql "SELECT id FROM outbox WHERE status='pending' $filter AND target_kind<>'session' AND next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now') ORDER BY kind='failed' DESC, created_at LIMIT $limit;")"
    session_rows="$(lease_sql "SELECT id FROM outbox WHERE status='pending' $filter AND target_kind='session' AND next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now') ORDER BY kind='failed' DESC, next_attempt_at, created_at LIMIT $limit;")"
    if [[ -n "$other_rows" ]]; then
      while read -r id; do
        [[ -n "$id" ]] || continue
        _deliver_outbox_row "$id" "$phase" "$pace_ms" "$max_sessions"
      done <<<"$other_rows"
    fi
    if [[ -n "$session_rows" ]]; then
      while read -r id; do
        [[ -n "$id" ]] || continue
        _deliver_outbox_row "$id" "$phase" "$pace_ms" "$max_sessions"
      done <<<"$session_rows"
    fi
  fi
  if (( _outbox_session_deferred > 0 )); then
    wlog "outbox session 注入已达本 tick 上限(${max_sessions})，顺延 ${_outbox_session_deferred} 条待下 tick 投递"
  fi
}

mark_delivered_log() {
  wlog "outbox $1 (log) ↓"; printf '%s\n' "$2" | sed 's/^/    /'
  local marked
  marked="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
UPDATE outbox SET status='delivered', delivered_at='$(lease_now)'
 WHERE id='$(lease_q "$1")' AND target_kind='log' AND status='pending';
SELECT changes();
COMMIT;
SQL
)" || return 0
  if [[ "$marked" == 1 && "$1" == lease:*:runtime-verify:waiting ]] && ar_enabled; then
    ar_alert warning runtime_verify_wait "发布已上线，补验等待超过 1 小时；保留原投递凭据，未重复发车。"
  fi
}

backoff_sql() { # <attempts> → seconds(30·2^n,上限 600)
  local n="$1" s
  (( n > 5 )) && n=5
  s=$(( 30 * (1 << n) )); (( s > 600 )) && s=600
  echo "$s"
}

deliver_ticket() { # <id> <tid> <ticket> <body> <attempts>
  local id="$1" tid="$2" ticket="$3" body="$4" attempts="$5" marked out uid
  uid="$(lease_sql "SELECT COALESCE((SELECT owner_uid FROM lease WHERE id=o.lease_id),(SELECT owner_uid FROM pr_lease WHERE id=o.lease_id)) FROM outbox o WHERE o.id='$(lease_q "$id")';")"
  # train_alert 的 lease_id 是 train id,无 owner → 取最近一条持有该 ticket 的 lease/pr_lease 的 uid
  [[ -n "$uid" ]] || uid="$(lease_sql "SELECT owner_uid FROM lease WHERE ticket_ref='$(lease_q "$ticket")' ORDER BY seq DESC LIMIT 1;")"
  [[ -n "$uid" ]] || uid="$(lease_sql "SELECT owner_uid FROM pr_lease WHERE ticket_ref='$(lease_q "$ticket")' ORDER BY seq DESC LIMIT 1;")"
  [[ -n "$uid" ]] || { retry_later "$id" "$attempts" "无法确定 ticket $ticket 归属 uid"; return; }
  marked="$(printf '%s\n\n<!-- lease-outbox %s -->' "$body" "$tid")"
  # 幂等:先查该 ticket 是否已有同 transport_id 的评论(写成功但响应丢失的情况)
  local existing
  existing="$(task_cli "$uid" ticket get "$ticket" 2>/dev/null || true)"
  if [[ "$existing" == *"lease-outbox $tid"* ]]; then
    lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status=CASE WHEN EXISTS (SELECT 1 FROM lease l WHERE l.id=outbox.lease_id AND l.callback_session_key IS NOT NULL) OR EXISTS (SELECT 1 FROM pr_lease p WHERE p.id=outbox.lease_id AND p.callback_session_key IS NOT NULL) THEN 'fallback_ticket' ELSE 'delivered' END, delivered_at='$(lease_now)' WHERE id='$(lease_q "$id")'; COMMIT;
SQL
    wlog "outbox $id 面板已有同 transport_id 评论,标记 delivered"; return
  fi
  if out="$(task_cli "$uid" ticket comment "$ticket" --body "$marked" 2>&1)"; then
    lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status=CASE WHEN EXISTS (SELECT 1 FROM lease l WHERE l.id=outbox.lease_id AND l.callback_session_key IS NOT NULL) OR EXISTS (SELECT 1 FROM pr_lease p WHERE p.id=outbox.lease_id AND p.callback_session_key IS NOT NULL) THEN 'fallback_ticket' ELSE 'delivered' END, delivered_at='$(lease_now)', attempts=attempts+1 WHERE id='$(lease_q "$id")'; COMMIT;
SQL
    wlog "outbox $id → ticket $ticket delivered"
  else
    retry_later "$id" "$attempts" "${out:0:200}"
  fi
}

# Master has proved terminal/not_accepted, no execution and no charge. The
# rejected inbox key is irreversible. Keep the action, scope and deadline;
# only replace the transport, and only for a versioned, re-authorized delivery.
# Derive the bounded epoch from the durable ID, not attempts (network errors).
retry_unexecuted_session() { # <outbox id> <rejected transport> <target>
  local id="$1" tid="$2" sk="$3" current next delay epoch=0 changed
  current="$(lease_transport_id "$id")"
  for delay in 15 60 180; do
    epoch=$((epoch + 1))
    next="$(lease_transport_id "$id:unexecuted:$epoch")"
    if [[ "$tid" == "$current" ]]; then
      changed="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
UPDATE outbox SET transport_id='$next', attempts=attempts+1,
       next_attempt_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+$delay seconds'),
       last_error='previously_failed_unexecuted'
 WHERE id='$(lease_q "$id")' AND transport_id='$current' AND status='pending'
   AND target_kind='session' AND target='$(lease_q "$sk")'
   AND deadline>strftime('%Y-%m-%dT%H:%M:%SZ','now')
   AND EXISTS (SELECT 1 FROM release_subscription_v1 s
                WHERE s.lease_id=outbox.lease_id AND s.session_key=outbox.target);
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT lease_id,'callback-requeued','$(lease_q "$ACTOR")','$current->$next',strftime('%Y-%m-%dT%H:%M:%SZ','now')
 FROM outbox WHERE changes()=1 AND transport_id='$next';
INSERT INTO release_notice_v1(lease_id,phase)
 SELECT lease_id,'retry-pending' FROM outbox WHERE changes()=1 AND transport_id='$next';
SELECT changes();
COMMIT;
SQL
)" || return 1
      if [[ "$changed" == 1 ]]; then
        _last_session_delivery_outcome="retry"
        wlog "outbox $id confirmed unexecuted; scheduled transport $epoch (+${delay}s)"
      fi
      return 0
    fi
    current="$next"
  done
  fallback_session "$id" "session callback unexecuted; retry limit reached" "$tid"
}

deliver_session() { # <id> <tid> <session_key> <body> <attempts>   (P2)
  local id="$1" tid="$2" sk="$3" body="$4" attempts="$5" lid uid agent sid secret code resp
  _last_session_delivery_outcome="error"
  lid="$(lease_sql "SELECT lease_id FROM outbox WHERE id='$(lease_q "$id")';")"
  uid="$(lease_any_field "$lid" owner_uid)"; agent="${sk#agent:}"; agent="${agent%%:*}"; sid="${sk##*:}"
  local payload
  payload="$(jq -cn --arg uid "$uid" --arg sid "$sid" --arg agent "$agent" --arg cmid "$tid" --arg text "$body" '{uid:$uid,sessionId:$sid,agentId:$agent,clientMessageId:$cmid,text:$text}')"
  local scoped
  # A replacement may have retired this row after the tick took its snapshot
  # (including during session pacing). Recheck even for legacy transports.
  scoped="$(lease_sql "SELECT EXISTS(SELECT 1 FROM release_subscription_v1 WHERE lease_id=o.lease_id)
                       FROM outbox o WHERE o.id='$(lease_q "$id")' AND o.status='pending' AND o.transport_id='$(lease_q "$tid")'
                         AND o.target_kind='session' AND o.target='$(lease_q "$sk")';")" || return
  if [[ -z "$scoped" ]]; then _last_session_delivery_outcome="superseded"; return 0; fi
  if [[ "$scoped" == 1 ]]; then
    payload="$(jq -c '.deliveryVersion=1' <<<"$payload")"
  fi
  resp="$(lease_callback_post "" "$payload" 2>&1)" || { _last_session_delivery_outcome="retry"; retry_later "$id" "$attempts" "callback: ${resp:0:200}" "$tid"; return; }
  code="${resp##*$'\n'}"; resp="${resp%$'\n'*}"
  local kind reason
  kind="$(printf '%s' "$resp" | jq -r '.kind // empty' 2>/dev/null || true)"
  reason="$(printf '%s' "$resp" | jq -r '.reason // empty' 2>/dev/null || true)"
  case "$code:$kind" in
    200:superseded)
      _last_session_delivery_outcome="superseded"
      [[ "$scoped" == 1 ]] || return
      lease_sql "UPDATE outbox SET status='expired',last_error='superseded:action' WHERE id='$(lease_q "$id")' AND transport_id='$(lease_q "$tid")' AND status='pending' AND target_kind='session';" ;;
    200:injected)
      local followup="" want locked live
      if [[ "$scoped" == 1 && "$id" == "lease:$lid:satisfied" ]] && jq -e '.runtimePending == true' <<<"$resp" >/dev/null; then
        # Classify once outside the write lock, using the original PR head.
        IFS='|' read -r want locked < <(lease_sql "SELECT l.want_sha,json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')
          FROM lease l LEFT JOIN pr_lease p ON p.id=l.id AND p.owner_uid=l.owner_uid
            AND p.promoted_sha=l.want_sha AND p.status IN ('promoted','satisfied')
            AND json_type(p.result_json,'$.prAutoMerge.enabled')='true'
            AND json_extract(p.result_json,'$.prAutoMerge.mergeMethod') IN ('squash','merge')
            AND json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')=json_extract(l.result_json,'$.prAutoMerge.lockedHeadSha')
          WHERE l.id='$(lease_q "$lid")'") || return 0
        if [[ -z "$locked" ]] || ! live="$(lease_live_committed_sha)" ||
           ! python3 -I -B "$SCRIPT_DIR/lib/v5_lease_verify_scope.py" "$LEASE_REPO_ROOT" "$live" "$want" "$locked"; then
          followup="$(lease_outbox_deduped_sql "lease:$lid:runtime-verify" "$lid" satisfied session "$sk" \
            "$(lease_body_runtime_verify "$lid" "$want")" "" after-update)"
        fi
      fi
      lease_tx <<SQL || return 0
.bail on
BEGIN IMMEDIATE;
UPDATE outbox SET status='delivered', delivered_at='$(lease_now)', attempts=attempts+1
 WHERE id='$(lease_q "$id")' AND transport_id='$(lease_q "$tid")' AND status='pending' AND target_kind='session' AND target='$(lease_q "$sk")';
$followup
COMMIT;
SQL
      _last_session_delivery_outcome="injected"
      wlog "outbox $id → session $sid injected" ;;
    200:in_flight|200:no_transport)
      # Explicitly NOT admitted. Keep the original action/ID/deadline, use
      # the next normal tick. Unknown outcomes still take exponential backoff.
      local wait_kind=in_flight
      if [[ "$kind" == no_transport ]]; then
        wait_kind=no_transport
      elif [[ "$reason" == awaiting_start ]]; then
        wait_kind=awaiting_start
      elif [[ "$reason" == runtime_handoff ]]; then
        wait_kind=runtime_handoff
      elif [[ "$reason" == verify_capacity ]]; then
        wait_kind=verify_capacity
      elif [[ "$reason" =~ ^verify_transition:[1-9][0-9]{0,18}$ ]]; then
        # Only numeric local train sequences may enter this ledger value.
        wait_kind="$reason"
      fi
      _last_session_delivery_outcome="$wait_kind"
      # A display-only receipt; never expose transport errors or train IDs.
      # Reconcile an old generic busy receipt once, not on every worker tick.
      local wait_phase="busy:${wait_kind%%:*}"
      lease_tx <<SQL || true
BEGIN IMMEDIATE;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT lease_id,'callback-wait','$(lease_q "$ACTOR")','$wait_kind',strftime('%Y-%m-%dT%H:%M:%SZ','now')
 FROM outbox WHERE id='$(lease_q "$id")' AND transport_id='$(lease_q "$tid")' AND target_kind='session' AND status='pending'
   AND last_error IS NOT '$wait_kind';
-- Original in_flight notices belong to the existing v1 receipt trigger.
INSERT INTO release_notice_v1(lease_id,phase)
 SELECT o.lease_id,CASE WHEN o.kind='satisfied' AND s.on_success='verify'
   THEN '$wait_phase' ELSE 'busy' END FROM outbox o JOIN release_subscription_v1 s
 ON s.lease_id=o.lease_id AND s.session_key=o.target
 WHERE o.id='$(lease_q "$id")' AND o.transport_id='$(lease_q "$tid")' AND o.target_kind='session' AND o.status='pending'
   AND '$wait_kind'<>'in_flight'
   AND CASE WHEN o.kind='satisfied' AND s.on_success='verify' THEN
     (SELECT phase FROM release_notice_v1 WHERE lease_id=o.lease_id ORDER BY revision DESC LIMIT 1) IS NOT '$wait_phase'
   ELSE coalesce(o.last_error,'') NOT GLOB 'verify_transition:[0-9]*'
     AND coalesce(o.last_error,'') NOT IN ('in_flight','runtime_handoff','verify_capacity','no_transport','awaiting_start') END;
UPDATE outbox SET next_attempt_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+15 seconds'),
 last_error='$wait_kind' WHERE id='$(lease_q "$id")' AND transport_id='$(lease_q "$tid")' AND status='pending' AND target_kind='session';
COMMIT;
SQL
      ;;
    200:gone)
      _last_session_delivery_outcome="gone"
      fallback_session "$id" "session gone → ticket" "$tid" ;;
    200:failed)
      _last_session_delivery_outcome="failed"
      case "$reason" in
        previously_failed_unexecuted)
          if [[ "$scoped" == 1 ]] && jq -es 'length==1 and .[0]=={"kind":"failed","reason":"previously_failed_unexecuted"}' <<<"$resp" >/dev/null 2>&1; then
            retry_unexecuted_session "$id" "$tid" "$sk"
          else
            fallback_session "$id" "session callback unexecuted; no scoped retry proof" "$tid"
          fi ;;
        previously_failed|manual_hold|immutable_conflict|invalid_payload|MODEL_SWITCH_*)
          fallback_session "$id" "session callback terminal ($reason) → ticket" "$tid" ;;
        *) retry_later "$id" "$attempts" "http=$code kind=${kind:-?} ${resp:0:160}" "$tid" ;;
      esac ;;
    *)
      _last_session_delivery_outcome="retry"
      retry_later "$id" "$attempts" "http=$code kind=${kind:-?} ${resp:0:160}" "$tid" ;;
  esac
}


fallback_session() { # <outbox id> <reason> [expected transport] [expired] — retain transport id, never inject twice
  local id="$1" reason="$2" lid tk body previous guard=""
  if [[ -n "${3:-}" ]]; then guard="AND transport_id='$(lease_q "$3")'"; fi
  if [[ "${4:-}" == expired ]]; then guard+=" AND deadline<=strftime('%Y-%m-%dT%H:%M:%SZ','now')"; fi
  lid="$(lease_sql "SELECT lease_id FROM outbox WHERE id='$(lease_q "$id")';")"
  tk="$(lease_any_field "$lid" ticket_ref)"
  previous="$(lease_sql "SELECT last_error FROM outbox WHERE id='$(lease_q "$id")';")"
  body="$(lease_sql "SELECT body FROM outbox WHERE id='$(lease_q "$id")';")"
  body="$(printf '⚠ 原会话未确认唤醒：%s%s。此评论不代表会话已通知。\n\n%s' "$reason" "${previous:+ (此前: $previous)}" "$body")"
  if [[ -n "$tk" ]]; then
    lease_tx <<SQL || return
BEGIN IMMEDIATE;
UPDATE outbox SET target_kind='ticket',target='$(lease_q "$tk")',body='$(lease_q "$body")',
 last_error='$(lease_q "$reason${previous:+; $previous}")',attempts=0,
 next_attempt_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'),
 deadline=strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds')
 WHERE id='$(lease_q "$id")' AND status='pending' AND target_kind='session' $guard;
COMMIT;
SQL
    wlog "outbox $id 原会话未确认唤醒 → ticket $tk"
  else
    local expired
    expired="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
UPDATE outbox SET status='expired',last_error='$(lease_q "$reason; no ticket")' WHERE id='$(lease_q "$id")' AND status='pending' AND target_kind='session' $guard;
SELECT changes();
COMMIT;
SQL
)" || return
    [[ "$expired" == 1 ]] || return 0
    if [[ "$id" == lease:*:runtime-verify ]] && ar_enabled; then
      ar_alert warning runtime_verify_unconfirmed "发布已上线，原会话未确认补验且无关联工单。请核对回执，不要重复投递。"
    fi
    wlog "outbox $id 原会话未确认唤醒且无 ticket"; printf '%s\n' "$body"
  fi
}

retry_later() { # <id> <attempts> <err> [expected session transport]
  local s guard=""; s="$(backoff_sql "$2")"
  if [[ -n "${4:-}" ]]; then guard="AND transport_id='$(lease_q "$4")' AND target_kind='session'"; fi
  lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE outbox SET attempts=attempts+1, last_error='$(lease_q "$3")',
       next_attempt_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+$s seconds') WHERE id='$(lease_q "$1")' AND status='pending' $guard;
COMMIT;
SQL
  wlog "outbox $1 投递失败(attempt $(( $2 + 1 )),+${s}s): $3"
}

# OCV5-1382: bootstrap only the dispatch implementation, not a second tick.
# Recovery, PR authentication, leases and outbox remain with this singleton.
worker_dispatch_generation() {
  local live rc=0
  if [[ "$DRY" == 0 && "$EUID" == 0 && -n "${INVOCATION_ID:-}" &&
        "$LEASE_DB" == /var/lib/openclaude-v5-selfhost/lease.db &&
        "$LEASE_REPO_ROOT" == /opt/openclaude/openclaude-v5-selfhost &&
        "$LEASE_BRANCH" == feat/v5-aurora-rewrite &&
        "$LEASE_LIVE_LINK" == /opt/openclaude/openclaude-v5-selfhost-live &&
        "$SCRIPT_DIR" -ef "$LEASE_LIVE_LINK/scripts" &&
        "$WORKER_LOCK" == /run/openclaude-v5-selfhost/lease-worker.lock &&
        "$LEASE_DEPLOY_LOCK" == /run/openclaude-v5-selfhost/deploy.lock &&
        "$DEPLOY_BIN" == "$LEASE_REPO_ROOT/scripts/deploy-v5-selfhost.sh" ]] &&
     ! lease_deploy_process_running && ! lease_in_cutover_grace &&
     [[ "$(lease_sql "SELECT 1 FROM lease WHERE resource='deploy:selfhost' AND status='registered' AND mode='ride' LIMIT 1;")" == 1 ]] &&
     live="$(lease_live_committed_sha)"; then
    /usr/bin/python3 -I -B "$SCRIPT_DIR/lib/v5-selfhost-coordinator.py" --live "$live" || rc=$?
    # Only an explicit pre-dispatch decline permits fallback in the same tick.
    if [[ "$rc" != 3 ]]; then
      if [[ "$rc" != 0 ]]; then wlog "coordinator unavailable rc=$rc; defer dispatch"; fi
      return 0
    fi
  fi
  dispatch_train
}

# ---------- main ----------
# 宿主侧 oc-task 评论队列(scripts/v5-task-host.sh):容器被 idle sweep 回收期间排队的评论,
# 容器回来后按序送达。只在队列里有条目时启动,而且以 transient unit 启动:
#   · 独立 cgroup —— 不会在本 oneshot tick 结束时被一并杀掉;
#   · 不继承本进程的 fd(包括 acquire_singleton 的 worker 锁)—— 不会挡住下一个 tick;
#   · 输出进 journal(journalctl -u openclaude-v5-oc-task-spool-flush),不另起无界日志;
#   · 同名 unit 还在跑时 systemd-run 直接失败 = 同一时刻只有一个 flush;RuntimeMaxSec 兜底。
# 启动失败一律忽略,worker 本 tick 不等它、不受它影响。
TASK_SPOOL_DIR="${OC_V5_TASK_SPOOL_DIR:-/var/lib/openclaude-v5-selfhost/oc-task-spool}"
flush_task_spool() {
  local host_task
  host_task="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/v5-task-host.sh"
  [[ -x "$host_task" ]] || return 0
  find "$TASK_SPOOL_DIR/q" "$TASK_SPOOL_DIR/inflight" -maxdepth 1 -type f -name '*.json' -print -quit 2>/dev/null \
    | grep -q . || return 0
  command -v systemd-run >/dev/null 2>&1 || return 0
  # transient unit 不继承调用方环境:spool 目录与 PATH 显式传入。
  systemd-run --quiet --collect --unit=openclaude-v5-oc-task-spool-flush \
    --property=RuntimeMaxSec=300 \
    --setenv=OC_V5_TASK_SPOOL_DIR="$TASK_SPOOL_DIR" \
    --setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    "$host_task" flush --quiet </dev/null >/dev/null 2>&1 || true
  return 0
}

# OCV5-1729: 单次只读 SQLite 快照聚合本 tick 各阶段待办计数，空闲时短路重型子进程与 PG/Git/GitHub 查询。
# 注意：SQLite 在编译期解析全部表名，可选表 release_incident_v1 必须先独立探测存在性再拼接 SQL。
worker_tick_counts() {
  local inc_expr="0"
  if [[ "$(lease_sql "SELECT 1 FROM sqlite_master WHERE type='table' AND name='release_incident_v1' LIMIT 1;" 2>/dev/null || true)" == 1 ]]; then
    inc_expr="(SELECT COUNT(*) FROM release_incident_v1 WHERE closed IS NULL)"
  fi
  lease_sql "SELECT
    (SELECT COUNT(*) FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed'))
    ||'|'||(SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered')
    ||'|'||(SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='granted')
    ||'|'||(SELECT COUNT(*) FROM pr_lease WHERE resource='$RESOURCE' AND status='waiting' AND mode='ride'
              AND (next_poll_at IS NULL OR next_poll_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now')))
    ||'|'||(SELECT COUNT(*) FROM pr_lease WHERE resource='$RESOURCE' AND status='waiting' AND mode='ride'
              AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_RIDE_ALERT_SECONDS} seconds')
              AND (last_alert_at IS NULL OR last_alert_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_RIDE_ALERT_SECONDS} seconds')))
    ||'|'||(SELECT COUNT(*) FROM outbox WHERE status='pending'
              AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now')))
    ||'|'||(SELECT COUNT(*) FROM outbox WHERE status='pending' AND kind='alert')
    ||'|'||(SELECT COUNT(*) FROM outbox WHERE status='pending' AND kind='failed' AND target_kind='session')
    ||'|'||(SELECT COUNT(*) FROM train t WHERE t.resource='$RESOURCE' AND t.status='failed' AND t.finished_at IS NOT NULL
              AND t.seq > COALESCE((SELECT MAX(seq) FROM train WHERE resource='$RESOURCE' AND status='committed'),0)
              AND NOT EXISTS (SELECT 1 FROM event WHERE subject_id=t.id AND event='train-failed-notified'))
    ||'|'||$inc_expr;"
}

_WORKER_EVIDENCE_STAMP_KEY=""
worker_evidence_needs_refresh() { # <open_trains>
  local open_trains="${1:-0}" stamp="${WORKER_LOCK}.evidence-stamp" row tables_ready
  _WORKER_EVIDENCE_STAMP_KEY=""
  tables_ready="$(lease_sql "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('release_proof_v1','release_coverage_v1');" 2>/dev/null || echo 0)"
  [[ "$tables_ready" == 2 ]] || return 0
  # v5_lease_evidence.py read_proof() returns None immediately when any train is open or survivor != phase=committed.
  (( open_trains == 0 )) || return 1
  if [[ ! -L "$LEASE_LIVE_LINK" || -L "$LEASE_SURVIVOR_COMMITTED" || ! -f "$LEASE_SURVIVOR_COMMITTED" ||
        -L "$LEASE_SURVIVOR_STATE" || ! -f "$LEASE_SURVIVOR_STATE" ]]; then
    return 1
  fi
  grep -qx 'phase=committed' "$LEASE_SURVIVOR_STATE" 2>/dev/null || return 1
  row="$(lease_sql "SELECT COALESCE((
      SELECT p.version||'|'||p.train_id||'|'||p.sha||'|'||p.artifact||'|'||
        COALESCE((SELECT t.id||':'||t.target_sha||':'||COALESCE(t.rel_path,'')
                  FROM train t WHERE t.resource='$RESOURCE' AND t.status='committed' AND t.finished_at IS NOT NULL
                  ORDER BY t.seq DESC LIMIT 1),'')||'|'||
        (SELECT COUNT(*) FROM lease l WHERE l.resource='$RESOURCE' AND l.mode='ride' AND l.status='failed'
           AND length(l.want_sha)=40
           AND NOT EXISTS(SELECT 1 FROM release_coverage_v1 c WHERE c.lease_id=l.id))
      FROM release_proof_v1 p ORDER BY p.version DESC LIMIT 1
    ), 'empty');" 2>/dev/null || echo 'err')"
  [[ "$row" != empty && "$row" != err ]] || return 0
  ! lease_release_policy_held || return 1
  local live_rel p_ver p_tid p_sha p_art latest_tr untracked
  live_rel="$(readlink -f -- "$LEASE_LIVE_LINK" 2>/dev/null || true)"
  [[ -n "$live_rel" && -f "$live_rel/.complete" && ! -L "$live_rel/.complete" ]] || return 1
  IFS='|' read -r p_ver p_tid p_sha p_art latest_tr untracked <<<"$row"
  [[ "$untracked" == 0 && "$latest_tr" == "${p_tid}:${p_sha}:${live_rel}" ]] || return 0
  local complete_pair survivor_mtime now_ep s_key s_ep reverify_sec
  complete_pair="$(jq -r '"\(.sourceCommit // "")|\(.artifactSha256 // "")"' "$live_rel/.complete" 2>/dev/null || true)"
  [[ "$complete_pair" == "${p_sha}|${p_art}" ]] || return 0
  survivor_mtime="$(stat -c '%Y' -- "$LEASE_SURVIVOR_COMMITTED" 2>/dev/null || echo 0)"
  _WORKER_EVIDENCE_STAMP_KEY="${p_ver}:${p_tid}:${p_sha}:${p_art}:${survivor_mtime}"
  reverify_sec="${OC_V5_LEASE_EVIDENCE_REVERIFY_SEC:-300}"
  [[ "$reverify_sec" =~ ^[0-9]+$ ]] || reverify_sec=300
  if (( reverify_sec > 0 )) && [[ -f "$stamp" && ! -L "$stamp" ]]; then
    IFS='|' read -r s_key s_ep <"$stamp" 2>/dev/null || { s_key=""; s_ep=0; }
    now_ep="$(date -u +%s)"
    if [[ "$s_key" == "$_WORKER_EVIDENCE_STAMP_KEY" && "$s_ep" =~ ^[0-9]+$ ]] &&
       (( now_ep >= s_ep && now_ep - s_ep < reverify_sec )); then
      return 1
    fi
  fi
  return 0
}

worker_evidence_record_stamp() {
  [[ -n "${_WORKER_EVIDENCE_STAMP_KEY:-}" ]] || return 0
  local stamp="${WORKER_LOCK}.evidence-stamp"
  printf '%s|%s\n' "$_WORKER_EVIDENCE_STAMP_KEY" "$(date -u +%s)" >"${stamp}.tmp.$$" 2>/dev/null &&
    mv -f -- "${stamp}.tmp.$$" "$stamp" 2>/dev/null || rm -f -- "${stamp}.tmp.$$" 2>/dev/null || true
}

main() {
  lease_need_tool sqlite3; lease_need_tool git; lease_need_tool jq; lease_need_tool flock
  acquire_singleton
  lease_init_db

  local snap="" cnt_open_trains=1 cnt_reg=1 cnt_granted=1 cnt_due_pr=1 cnt_pr_alert=1 cnt_due_outbox=1 cnt_alerts=1 cnt_pend_fail=1 cnt_unnotified_tr=1 cnt_incidents=1
  refresh_tick_counts() {
    cnt_open_trains=1 cnt_reg=1 cnt_granted=1 cnt_due_pr=1 cnt_pr_alert=1 cnt_due_outbox=1 cnt_alerts=1 cnt_pend_fail=1 cnt_unnotified_tr=1 cnt_incidents=1
    if snap="$(worker_tick_counts 2>/dev/null)" && [[ "$snap" =~ ^[0-9]+(\|[0-9]+){9}$ ]]; then
      IFS='|' read -r cnt_open_trains cnt_reg cnt_granted cnt_due_pr cnt_pr_alert cnt_due_outbox cnt_alerts cnt_pend_fail cnt_unnotified_tr cnt_incidents <<<"$snap"
    else
      cnt_open_trains="$(lease_sql "SELECT COUNT(*) FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed');" 2>/dev/null || echo 0)"
      [[ "$cnt_open_trains" =~ ^[0-9]+$ ]] || cnt_open_trains=0
    fi
  }
  refresh_tick_counts

  local mutated_early=0
  if (( cnt_open_trains > 0 )); then
    reconcile_trains
    mutated_early=1
  fi
  # 未决恢复只挡同资源发车；结算、投递和 PR 查账照常。
  if (( cnt_open_trains > 0 || cnt_incidents > 0 )) ||
     [[ -e "$AR_MANUAL_RECOVERY" || -L "$AR_MANUAL_RECOVERY" || -e "$AR_DUAL_LOCK" || -L "$AR_DUAL_LOCK" ||
        -e "$AR_DISARM" || -L "$AR_DISARM" || -f "$AR_INCIDENT" ]]; then
    autorecover_tick || wlog "autorecover tick 异常(下 tick 重试)"
    mutated_early=1
  else
    AR_BLOCK_DISPATCH=0
  fi
  # The PR resolver can spend its full network budget on unrelated PRs.
  # Settle before it, with exactly the same survivor/policy checks and CAS.
  local -a early_ids=()
  local _outbox_tick_scoped=1
  local _outbox_session_injected=0
  local _outbox_last_session_injected_ms=0
  local settled_once=0
  if (( mutated_early )); then
    refresh_tick_counts
  fi
  if (( cnt_reg > 0 )); then
    settle_rides
    settled_once=1
  fi
  # Do not gate failure delivery on a network check, capacity, policy, or today's tip.
  if (( cnt_unnotified_tr > 0 )); then
    notify_train_failures
  fi
  if (( cnt_due_outbox > 0 || settled_once || cnt_unnotified_tr > 0 )); then
    deliver_outbox ready-session
  fi
  local pend_fail_ran=0
  if (( cnt_pend_fail > 0 || cnt_unnotified_tr > 0 )); then
    report_pending_failures || wlog "failed callback ticket notice deferred"
    pend_fail_ran=1
  fi
  local pr_ran=0
  if (( cnt_due_pr > 0 )); then
    pr_ran=1
  fi
  resolve_pr_leases "$cnt_due_pr" || wlog "resolve_pr_leases 异常(下 tick 重试)"
  if (( settled_once || cnt_unnotified_tr > 0 || pr_ran || pend_fail_ran )); then
    refresh_tick_counts
  fi
  if (( cnt_granted > 0 || cnt_reg > 0 || cnt_pr_alert > 0 )); then
    expire_and_alert
  fi
  if (( cnt_reg > 0 )); then
    if (( !settled_once || pr_ran )); then
      settle_rides
    fi
  elif (( cnt_alerts > 0 )); then
    lease_expire_stale_pending_alerts "" 0
  fi
  # Shadow projection only; no historic callback replay, no settlement writes.
  if [[ "$DRY" == 0 && "${OC_V5_LEASE_EVIDENCE:-on}" == on ]]; then
    if worker_evidence_needs_refresh "$cnt_open_trains"; then
      if lease_evidence refresh; then
        worker_evidence_record_stamp
      else
        wlog "release evidence refresh deferred; original release path unchanged"
      fi
    fi
  fi
  if [[ "$AR_BLOCK_DISPATCH" == 0 ]]; then
    if (( cnt_reg > 0 || pr_ran )); then
      worker_dispatch_generation
    else
      dispatch_train
    fi
  else
    wlog "recovery pending: hold dispatch until reconciliation"
  fi
  if (( cnt_due_outbox > 0 || cnt_alerts > 0 || cnt_pend_fail > 0 || pend_fail_ran || cnt_pr_alert > 0 || settled_once || cnt_unnotified_tr > 0 || pr_ran || cnt_granted > 0 || cnt_reg > 0 )); then
    deliver_outbox remaining "${early_ids[@]}"
  fi
  flush_task_spool
  prewarm_idle_tick || wlog "预热调度失败(不影响列车/投递)"
}
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
