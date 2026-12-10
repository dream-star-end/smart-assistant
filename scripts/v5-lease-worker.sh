#!/usr/bin/env bash
# v5-lease-worker.sh — selfhost Lease Center 守护 tick(由 systemd timer 每 30s 拉起一次)。
#
# 每 tick 严格顺序(design-v2 §3.2):
#   1 单例 flock(双 worker 防线)
#   2 train 对账:非终态 train 无活 executor → 按 survivor 证据结算 / recovery_required
#   2b autorecover(OCV5-420):recovery_required / manual-recovery / 看护停用 → 自动恢复,不等人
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

reconcile_trains() {
  local rows id st pid created target
  rows="$(lease_sql "SELECT id||'|'||status||'|'||COALESCE(executor_pid,'')||'|'||created_at||'|'||target_sha
                       FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed','recovery_required');")"
  [[ -n "$rows" ]] || return 0
  while IFS='|' read -r id st pid created target; do
    [[ -n "$id" ]] || continue
    if lease_pid_alive "$pid"; then
      continue   # 执行器活着,不动
    fi
    local live_sha ev
    ev="$(train_evidence_json "$id")"
    if [[ "$st" == planned && -z "$pid" ]]; then
      # spawn 前崩溃:planned 超时 → failed(不重发,下 tick 重新规划新 train)
      local stale
      stale="$(lease_sql "SELECT CASE WHEN '$created' < strftime('%Y-%m-%dT%H:%M:%SZ','now','-${LEASE_TRAIN_PLANNED_STALE_SECONDS} seconds') THEN 1 ELSE 0 END;")"
      [[ "$stale" == 1 ]] || continue
      finish_train "$id" failed "planned 超 ${LEASE_TRAIN_PLANNED_STALE_SECONDS}s 无执行器(spawn 前崩溃)" "$ev"
      continue
    fi
    # Typed hold is authoritative even when the old survivor looks green.
    if lease_release_policy_held; then
      finish_train "$id" failed "unresolved release-policy operation; candidate retained; no automatic rerun" "$ev"
      continue
    fi
    local policy_kind policy_doc
    policy_doc="$(train_field "$id" evidence_json)" || continue
    [[ -n "$policy_doc" ]] || policy_doc='{}'
    policy_kind="$(jq -er '
      if type!="object" then "invalid"
      elif has("releasePolicy") or has("releasePolicyAcceptance") or has("releasePolicyOwner")
      then "policy" else "legacy" end' <<<"$policy_doc")" || policy_kind=invalid
    if [[ "$policy_kind" != legacy ]]; then
      wlog "policy train $id lacks owner terminal acceptance; no live-SHA inference"
      continue
    fi
    # 执行器已死,看权威证据
    if live_sha="$(lease_live_committed_sha)" && lease_sha_contained "$target" "$live_sha" && [[ "$live_sha" == "$target" ]]; then
      finish_train "$id" committed "执行器退出;live committed sourceCommit=$live_sha 等于 target(对账结算)" "$ev"
    elif live_sha="$(lease_live_committed_sha)"; then
      finish_train "$id" failed "执行器退出;live committed 但 sourceCommit=${live_sha:0:12} ≠ target ${target:0:12}(本班未上线)" "$ev"
    else
      # survivor 处于未提交 mutation,或 live 不可读 → recovery_required,由 autorecover 接管
      finish_train "$id" recovery_required "执行器退出且 survivor 非 committed(uncommitted mutation / 宿主重启丢证据)。暂停发车,autorecover 确认现场稳定绿后自动结束并重跑。" "$ev"
      enqueue_train_alert "$id" recovery_required "执行器 pid=${pid:-?} 已退;survivor 证据 $ev"
    fi
  done <<<"$rows"
}

finish_train() { # <id> <status> <reason> <evidence_json>
  local now evidence_merge; now="$(lease_now)"
  evidence_merge="$(lease_json_object_merge_sql evidence_json "$4")" || return 1
  lease_tx <<SQL || { wlog "finish_train $1 写失败,放弃"; return 1; }
.bail on
BEGIN IMMEDIATE;
UPDATE train SET status='$2', reason='$(lease_q "$3")', evidence_json=$evidence_merge,
       rel_path=$( [[ "$2" == committed ]] && printf "'%s'" "$(lease_q "$(lease_live_rel_path)")" || printf 'rel_path' ),
       finished_at='$now', updated_at='$now'
 WHERE id='$1' AND status NOT IN ('committed','failed');
$(lease_event_sql "$1" "train-$2" "$ACTOR" "$3")
COMMIT;
SQL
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

# 通用:CAS 状态迁移 + 同事务 outbox。
transition_with_outbox() { # <id> <from> <to> <detail> <body>
  local id="$1" from="$2" to="$3" detail="$4" body="$5" tk tt
  IFS=$'\t' read -r tk tt < <(lease_callback_target "$id")
  local result_patch result_merge
  result_patch="$(jq -cn --arg d "$detail" '{detail:$d}')" || return 1
  result_merge="$(lease_json_object_merge_sql result_json "$result_patch")" || return 1
  lease_tx <<SQL || { wlog "transition $id $from→$to 写失败"; return 1; }
.bail on
BEGIN IMMEDIATE;
UPDATE lease SET status='$to', result_json=$result_merge, updated_at='$(lease_now)'
 WHERE id='$id' AND status='$from';
$(lease_outbox_sql "lease:$id:$to" "$id" "$to" "$tk" "$tt" "$body")
$(lease_event_sql "$id" "$to" "$ACTOR" "$detail")
COMMIT;
SQL
  wlog "lease $id $from→$to: $detail"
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
  local live_sha rel rows id want same policy_mode bound views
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
  same="$(lease_sql "SELECT group_concat(substr(want_sha,1,7),' ') FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")" || return 0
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
        "$(lease_body_satisfied "$id" "$want" "$rel" "$live_sha" "$same")"
    fi
  done <<<"$rows"
  lease_expire_stale_pending_alerts "" 0
}


# ---------- 5 发车 ----------
# OCV5-439:发版主工作树落后 origin tip 时只做 fast-forward。检出的不是发版分支 / 有未提交改动 /
# HEAD 不是 tip 的祖先(分叉)/ ff 本身失败 → 不动工作树、不发车,定向向当事 ride 告警(每小时一次,按会话去重)。
canonical_fast_forward() { # <head> <tip>
  local head="$1" tip="$2" branch why=""
  branch="$(git -C "$LEASE_REPO_ROOT" symbolic-ref -q --short HEAD || true)"
  if [[ "$branch" != "$LEASE_BRANCH" ]]; then
    why="检出的是 ${branch:-detached HEAD},不是 $LEASE_BRANCH"
  elif [[ -n "$(git -C "$LEASE_REPO_ROOT" status --porcelain --untracked-files=no)" ]]; then
    why="工作树有未提交改动"
  elif ! git -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$head" "$tip"; then
    why="HEAD ${head:0:12} 不是 origin tip ${tip:0:12} 的祖先(已分叉)"
  elif ! git -C "$LEASE_REPO_ROOT" merge -q --ff-only --no-overwrite-ignore "$tip" >/dev/null 2>&1; then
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
    base_sha="$(git -C "$LEASE_REPO_ROOT" rev-parse --verify HEAD 2>/dev/null || true)"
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
      || ! git -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$base_sha" "$tip" 2>/dev/null; then
      base_sha=""
    fi
  fi
  if [[ -z "$base_sha" && -L "$LEASE_LIVE_LINK" ]]; then
    local live_root="" live_sha=""
    live_root="$(readlink -f -- "$LEASE_LIVE_LINK" 2>/dev/null || true)"
    if [[ -n "$live_root" && -f "$live_root/.complete" ]]; then
      live_sha="$(jq -er '.sourceCommit | select(test("^[0-9a-f]{40}$"))' "$live_root/.complete" 2>/dev/null || true)"
      if [[ -n "$live_sha" && "$live_sha" != "$tip" ]] \
        && git -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$live_sha" "$tip" 2>/dev/null; then
        base_sha="$live_sha"
      fi
    fi
  fi
  if [[ -z "$base_sha" ]]; then
    base_sha="$(git -C "$LEASE_REPO_ROOT" rev-parse --verify --quiet "${tip}^^{commit}" 2>/dev/null || true)"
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

dispatch_train() {
  lease_release_policy_held && { wlog "unresolved release policy blocks dispatch"; return 0; }
  if declare -F worker_governor_blocks_dispatch >/dev/null 2>&1 && worker_governor_blocks_dispatch; then
    return 0
  fi
  local pending open tip miss id now logf TRAIN_LANE TRAIN_LANE_REASON TRAIN_BASE_SHA
  pending="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")"
  [[ "$pending" -gt 0 ]] || return 0
  open="$(lease_sql "SELECT id FROM train WHERE resource='$RESOURCE' AND status NOT IN ('committed','failed') LIMIT 1;")"
  [[ -z "$open" ]] || { wlog "有 open train $open,不发车"; return 0; }
  [[ -n "$(lease_sql "SELECT id FROM lease WHERE resource='$RESOURCE' AND status='granted' LIMIT 1;")" ]] && { wlog "有 granted drive,不发车"; return 0; }
  lease_deploy_process_running && { wlog "外部 deploy 进程在跑,不发车"; return 0; }
  lease_in_cutover_grace && { wlog "cutover grace 窗口,不发车"; return 0; }

  git -C "$LEASE_REPO_ROOT" fetch -q origin "$LEASE_BRANCH" 2>/dev/null || true
  tip="$(lease_remote_tip)" || { wlog "读不到 origin tip"; return 0; }
  # OCV5-1159: 远端 tip 前进后第一时间作废旧 tip 仍 pending 的 CI 告警，防止 in_flight 积压连环重放。
  if declare -F lease_expire_stale_pending_alerts >/dev/null 2>&1; then
    lease_expire_stale_pending_alerts "$tip" 0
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
  # OCV5-1159: 仅把当事 ride(want_sha=tip；无匹配时取最新代表)置 failed 并回调，不连坐同车非当事 rides；
  # 只有在该班结束之后新登记(created_at > ffin)的 ride 才允许同 target 再发一班。
  local lastf ftid ffin freason flog
  lastf="$(lease_sql -separator $'\t' "SELECT t.id,t.finished_at,COALESCE(t.reason,''),COALESCE(t.log_path,'') FROM train t
             WHERE t.resource='$RESOURCE' AND t.target_sha='$tip' AND t.status='failed'
               AND EXISTS (SELECT 1 FROM event e WHERE e.subject_id=t.id AND e.event='train-failed' AND e.actor LIKE 'deploy:%')
             ORDER BY t.seq DESC LIMIT 1;")"
  if [[ -n "$lastf" ]]; then
    IFS=$'\t' read -r ftid ffin freason flog <<<"$lastf"
    local already_notified="" rid targets new_rides
    already_notified="$(lease_sql "SELECT 1 FROM event WHERE subject_id='$(lease_q "$ftid")' AND event='train-failed-notified' LIMIT 1;" 2>/dev/null || true)"
    if [[ -z "$already_notified" ]]; then
      targets="$(lease_select_failure_target_ids "$RESOURCE" "$tip" "created_at <= '$(lease_q "$ffin")'" 2>/dev/null || true)"
      while read -r rid; do
        [[ -n "$rid" ]] || continue
        transition_with_outbox "$rid" registered failed "train $ftid(target ${tip:0:12})failed,同 target 不自动重发" \
          "$(lease_body_failed "$rid" "列车 $ftid 失败: $freason" "${flog:-无日志}(target ${tip:0:12} 仍是分支 tip;修复后 push 新 tip 或人工放行后再 register)")"
      done <<<"$targets"
      lease_tx <<SQL || true
BEGIN IMMEDIATE;
$(lease_event_sql "$ftid" "train-failed-notified" "$ACTOR" "target=$tip")
COMMIT;
SQL
    fi
    new_rides="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' AND created_at > '$(lease_q "$ffin")';")"
    [[ "$new_rides" -gt 0 ]] || { wlog "tip ${tip:0:12} 上一班 $ftid 已 failed 且无新 ride,不发车"; return 0; }
    pending="$(lease_sql "SELECT COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")"
  fi
  # 取 deploy.lock(fd 8,与 deploy 脚本同一把;取到就持有并传给执行器继承)
  mkdir -p "$(dirname "$LEASE_DEPLOY_LOCK")" 2>/dev/null || true
  exec 8>"$LEASE_DEPLOY_LOCK"
  if ! flock -n 8; then
    # 个人版 PG 备份整次运行共享持锁(OCV5-600):写明是备份,列车留在队里,备份结束后下一 tick 发车。
    local bk=""
    [[ -f "$LEASE_DEPLOY_LOCK.backup" && ! -L "$LEASE_DEPLOY_LOCK.backup" ]] && bk="$(head -c 200 "$LEASE_DEPLOY_LOCK.backup" 2>/dev/null | head -n1)"
    if [[ -n "$bk" ]]; then wlog "deploy.lock 被个人版 PG 备份持有($bk),列车排队,备份结束后发车"
    else wlog "deploy.lock 被持有,不发车"; fi
    exec 8>&-; return 0
  fi

  # 持官方锁阻止新预热准入;停净专用预热 cgroup 后才允许 planned 入库。
  prewarm_quiesce "$LEASE_DEPLOY_LOCK" || { wlog "预热未停净,下 tick 重试"; exec 8>&-; return 0; }

  # 宿主工作树 HEAD 必须等于 tip(deploy 脚本认工作树 HEAD;lease 列车只发已 push 的 tip)。
  # OCV5-439:落后时在 deploy.lock 内自动快进;不能快进就告警、不覆盖、不发车。
  local head; head="$(git -C "$LEASE_REPO_ROOT" rev-parse HEAD)"
  if [[ "$head" != "$tip" ]]; then
    canonical_fast_forward "$head" "$tip" || { exec 8>&-; return 0; }
    head="$(git -C "$LEASE_REPO_ROOT" rev-parse HEAD)"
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
INSERT INTO train(id,resource,target_sha,status,owner,log_path,lane,created_at,updated_at)
VALUES('$id','$RESOURCE','$tip','planned','$ACTOR','$(lease_q "$logf")','$TRAIN_LANE','$now','$now');
$lp_bind
$(lease_inflight_bind_sql "$id" "$tip" "$ACTOR")
$(lease_event_sql "$id" train-planned "$ACTOR" "target=$tip rides=$pending lane=$TRAIN_LANE reason=$TRAIN_LANE_REASON")
COMMIT;
SQL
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
  lease_tx <<SQL || wlog "写 executor_pid 失败(对账将按 planned 超时处理)"
BEGIN IMMEDIATE;
UPDATE train SET executor_pid=$pid, status='building', started_at='$(lease_now)', updated_at='$(lease_now)' WHERE id='$id' AND status='planned';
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

deliver_outbox() {
  lease_expire_stale_pending_alerts "" 0
  local rows id tid kind tkind target body attempts
  rows="$(lease_sql "SELECT id FROM outbox WHERE status='pending' AND next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%SZ','now') ORDER BY created_at LIMIT 20;")"
  [[ -n "$rows" ]] || return 0
  while read -r id; do
    [[ -n "$id" ]] || continue
    IFS=$'\t' read -r tid kind tkind target attempts < <(lease_sql -separator $'\t' "SELECT transport_id,kind,target_kind,target,attempts FROM outbox WHERE id='$(lease_q "$id")';")
    body="$(lease_sql "SELECT body FROM outbox WHERE id='$(lease_q "$id")';")"
    # 会话投递截止：显式降级面板，给面板独立投递窗口；不能直接无声 expired。
    if [[ "$(lease_sql "SELECT CASE WHEN deadline < strftime('%Y-%m-%dT%H:%M:%SZ','now') THEN 1 ELSE 0 END FROM outbox WHERE id='$(lease_q "$id")';")" == 1 ]]; then
      if [[ "$tkind" == session ]]; then
        fallback_session "$id" "session callback deadline → ticket"; continue
      fi
      lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status='expired', last_error='deadline' WHERE id='$(lease_q "$id")'; COMMIT;
SQL
      wlog "outbox $id 过 deadline → expired(target=$tkind:$target)"; continue
    fi
    case "$tkind" in
      session)
        deliver_session "$id" "$tid" "$target" "$body" "$attempts" ;;
      ticket) deliver_ticket "$id" "$tid" "$target" "$body" "$attempts" ;;
      log) mark_delivered_log "$id" "$body" ;;
    esac
  done <<<"$rows"
}

mark_delivered_log() {
  wlog "outbox $1 (log) ↓"; printf '%s\n' "$2" | sed 's/^/    /'
  lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status='delivered', delivered_at='$(lease_now)' WHERE id='$(lease_q "$1")'; COMMIT;
SQL
}

backoff_sql() { # <attempts> → seconds(30·2^n,上限 600)
  local n="$1" s
  (( n > 5 )) && n=5
  s=$(( 30 * (1 << n) )); (( s > 600 )) && s=600
  echo "$s"
}

deliver_ticket() { # <id> <tid> <ticket> <body> <attempts>
  local id="$1" tid="$2" ticket="$3" body="$4" attempts="$5" marked out uid
  uid="$(lease_sql "SELECT l.owner_uid FROM outbox o JOIN lease l ON l.id=o.lease_id WHERE o.id='$(lease_q "$id")';")"
  # train_alert 的 lease_id 是 train id,无 owner → 取最近一条持有该 ticket 的 lease 的 uid
  [[ -n "$uid" ]] || uid="$(lease_sql "SELECT owner_uid FROM lease WHERE ticket_ref='$(lease_q "$ticket")' ORDER BY seq DESC LIMIT 1;")"
  [[ -n "$uid" ]] || { retry_later "$id" "$attempts" "无法确定 ticket $ticket 归属 uid"; return; }
  marked="$(printf '%s\n\n<!-- lease-outbox %s -->' "$body" "$tid")"
  # 幂等:先查该 ticket 是否已有同 transport_id 的评论(写成功但响应丢失的情况)
  local existing
  existing="$(task_cli "$uid" ticket get "$ticket" 2>/dev/null || true)"
  if [[ "$existing" == *"lease-outbox $tid"* ]]; then
    lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status=CASE WHEN EXISTS (SELECT 1 FROM lease l WHERE l.id=outbox.lease_id AND l.callback_session_key IS NOT NULL) THEN 'fallback_ticket' ELSE 'delivered' END, delivered_at='$(lease_now)' WHERE id='$(lease_q "$id")'; COMMIT;
SQL
    wlog "outbox $id 面板已有同 transport_id 评论,标记 delivered"; return
  fi
  if out="$(task_cli "$uid" ticket comment "$ticket" --body "$marked" 2>&1)"; then
    lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status=CASE WHEN EXISTS (SELECT 1 FROM lease l WHERE l.id=outbox.lease_id AND l.callback_session_key IS NOT NULL) THEN 'fallback_ticket' ELSE 'delivered' END, delivered_at='$(lease_now)', attempts=attempts+1 WHERE id='$(lease_q "$id")'; COMMIT;
SQL
    wlog "outbox $id → ticket $ticket delivered"
  else
    retry_later "$id" "$attempts" "${out:0:200}"
  fi
}

deliver_session() { # <id> <tid> <session_key> <body> <attempts>   (P2)
  local id="$1" tid="$2" sk="$3" body="$4" attempts="$5" lid uid agent sid secret code resp
  lid="$(lease_sql "SELECT lease_id FROM outbox WHERE id='$(lease_q "$id")';")"
  uid="$(lease_field "$lid" owner_uid)"; agent="${sk#agent:}"; agent="${agent%%:*}"; sid="${sk##*:}"
  local payload
  payload="$(jq -cn --arg uid "$uid" --arg sid "$sid" --arg agent "$agent" --arg cmid "$tid" --arg text "$body" '{uid:$uid,sessionId:$sid,agentId:$agent,clientMessageId:$cmid,text:$text}')"
  resp="$(lease_callback_post "" "$payload" 2>&1)" || { retry_later "$id" "$attempts" "callback: ${resp:0:200}"; return; }
  code="${resp##*$'\n'}"; resp="${resp%$'\n'*}"
  local kind reason
  kind="$(printf '%s' "$resp" | jq -r '.kind // empty' 2>/dev/null || true)"
  reason="$(printf '%s' "$resp" | jq -r '.reason // empty' 2>/dev/null || true)"
  case "$code:$kind" in
    200:injected)
      lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET status='delivered', delivered_at='$(lease_now)', attempts=attempts+1 WHERE id='$(lease_q "$id")'; COMMIT;
SQL
      wlog "outbox $id → session $sid injected" ;;
    200:in_flight)
      # 会话在飞:不计 attempts,60s 后再试,直到 deadline
      lease_tx <<SQL || true
BEGIN IMMEDIATE; UPDATE outbox SET next_attempt_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+60 seconds'), last_error='in_flight' WHERE id='$(lease_q "$id")'; COMMIT;
SQL
      ;;
    200:gone)
      fallback_session "$id" "session gone → ticket" ;;
    200:failed)
      case "$reason" in
        previously_failed|manual_hold|immutable_conflict|invalid_payload|MODEL_SWITCH_*)
          fallback_session "$id" "session callback terminal ($reason) → ticket" ;;
        *) retry_later "$id" "$attempts" "http=$code kind=${kind:-?} ${resp:0:160}" ;;
      esac ;;
    *) retry_later "$id" "$attempts" "http=$code kind=${kind:-?} ${resp:0:160}" ;;
  esac
}


fallback_session() { # <outbox id> <reason> — retain transport id, never inject twice
  local id="$1" reason="$2" lid tk body previous
  lid="$(lease_sql "SELECT lease_id FROM outbox WHERE id='$(lease_q "$id")';")"
  tk="$(lease_field "$lid" ticket_ref)"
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
 WHERE id='$(lease_q "$id")' AND status='pending';
COMMIT;
SQL
    wlog "outbox $id 原会话未确认唤醒 → ticket $tk"
  else
    lease_tx <<SQL || return
BEGIN IMMEDIATE;
UPDATE outbox SET status='expired',last_error='$(lease_q "$reason; no ticket")' WHERE id='$(lease_q "$id")';
COMMIT;
SQL
    wlog "outbox $id 原会话未确认唤醒且无 ticket"; printf '%s\n' "$body"
  fi
}

retry_later() { # <id> <attempts> <err>
  local s; s="$(backoff_sql "$2")"
  lease_tx <<SQL || true
BEGIN IMMEDIATE;
UPDATE outbox SET attempts=attempts+1, last_error='$(lease_q "$3")',
       next_attempt_at=strftime('%Y-%m-%dT%H:%M:%SZ','now','+$s seconds') WHERE id='$(lease_q "$1")';
COMMIT;
SQL
  wlog "outbox $1 投递失败(attempt $(( $2 + 1 )),+${s}s): $3"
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

main() {
  lease_need_tool sqlite3; lease_need_tool git; lease_need_tool jq; lease_need_tool flock
  acquire_singleton
  lease_init_db
  reconcile_trains
  # 失败只记日志:自动恢复出错不能挡住结算、发车与投递。
  autorecover_tick || wlog "autorecover tick 异常(下 tick 重试)"
  expire_and_alert
  settle_rides
  dispatch_train
  deliver_outbox
  flush_task_spool
  prewarm_idle_tick || wlog "预热调度失败(不影响列车/投递)"
}
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
