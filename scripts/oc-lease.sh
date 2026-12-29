#!/usr/bin/env bash
# oc-lease.sh — agent 侧共享资源租约入口(selfhost Lease Center)。
#
# 用途:会话要用共享独占资源(当前只支持 deploy:selfhost)时,一次 register 后立即收口本回合;
# 等待、发车、结算全部由 v5-lease-worker.sh 在宿主侧完成,终态以面板评论(P1)/注入原会话(P2)送回。
# **不提供 wait 子命令**:阻塞等待是守护进程的事,不是会话的事。
#
# 用法:
#   oc-lease register --resource deploy:selfhost --mode ride (--sha <40hex> | --pr <number> [--auto-merge] [--merge-method squash|merge|rebase] [--lock-head <40hex>]) [--lane auto|fast|full] [--ticket OCV5-xx] [--callback auto|none] [--on-success notice|verify] [--callback-session <session_key>] [--release-policy user-impact-only] [--allow-inflight] [--owner TAG]
#   oc-lease status   [--resource R] [--id ID] [--json]
#   oc-lease coverage --id ID  (OC_USER_ID; failed SHA ride, read-only, not acceptance)
#   oc-lease diagnose [--json] (宿主运维只读摘要，不触发登记、回调或验收)
#   oc-lease cancel   --id ID [--owner TAG]
#   oc-lease train    list | resolve --id TR --as committed|failed --reason "..."
# 退出码: 0 成功/已上线无需登记;2 参数或前置不满足;3 拒绝(sha 未 push / 不在分支上 / 归属不符)。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/v5-lease-lib.sh
source "$SCRIPT_DIR/v5-lease-lib.sh"

# Agent containers intentionally do not mount the host Lease SQLite DB. When
# the authenticated host bridge is configured, forward only register/status to
# it; cancel/train remain host-only mutation paths.
if [[ ! -e "${LEASE_DB:-/var/lib/openclaude-v5-selfhost/lease.db}" &&
      -n "${OPENCLAUDE_V3_MASTER_BASE_URL:-${OC_V5_RELEASE_BRIDGE_URL:-}}" &&
      ("${1:-}" == register || "${1:-}" == status) ]]; then
  exec node "$SCRIPT_DIR/oc-lease-remote.mjs" "$@"
fi

usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# 会话键:支持 OC_V5_LEASE_CALLBACK_SESSION / OC_SESSION_KEY / CCB OPENCLAUDE_SESSION_KEY；只支持 webchat dm。
detect_session_key() {
  local sk="${OC_V5_LEASE_CALLBACK_SESSION:-${OC_SESSION_KEY:-${OPENCLAUDE_SESSION_KEY:-}}}"
  [[ -n "$sk" ]] || return 1
  lease_valid_session_key "$sk" || return 1
  printf '%s\n' "$sk"
}

cmd_register() {
  local on_success="" version=0 project=""
  local resource="" mode="ride" sha="" pr_num="" ticket="" callback="auto" callback_session="" owner="" uid="${OC_USER_ID:-}" lane="auto"
  local release_policy="" requested_mode=legacy result_meta="" allow_inflight=0 requested_cutover=wait
  local pr_auto_merge_req=0 pr_merge_method="squash" pr_merge_method_set=0 pr_lock_head=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --allow-inflight) allow_inflight=1; requested_cutover=allow; shift ;;
      --auto-merge) pr_auto_merge_req=1; shift ;;
      --auto-merge=true|--auto-merge=1) pr_auto_merge_req=1; shift ;;
      --auto-merge=false|--auto-merge=0) pr_auto_merge_req=0; shift ;;
      --merge-method)
        [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || lease_die '--merge-method 缺值'
        lease_valid_merge_method "$2" || lease_die "--merge-method 必须是 squash|merge|rebase(当前:$2)"
        pr_merge_method="$2"; pr_merge_method_set=1; shift 2 ;;
      --merge-method=*)
        local _mm_v="${1#--merge-method=}"
        lease_valid_merge_method "$_mm_v" || lease_die "--merge-method 必须是 squash|merge|rebase(当前:$_mm_v)"
        pr_merge_method="$_mm_v"; pr_merge_method_set=1; shift ;;
      --lock-head)
        [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || lease_die '--lock-head 缺值'
        lease_valid_sha "$2" || lease_die "--lock-head 必须是 40 位小写 sha(当前:$2)"
        pr_lock_head="$2"; shift 2 ;;
      --lock-head=*)
        local _lh_v="${1#--lock-head=}"
        lease_valid_sha "$_lh_v" || lease_die "--lock-head 必须是 40 位小写 sha(当前:$_lh_v)"
        pr_lock_head="$_lh_v"; shift ;;
      --lane)
        [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || lease_die '--lane 缺值'
        lease_valid_lane "$2" || lease_die "--lane 必须是 auto|fast|full(当前:$2)"
        lane="$2"; shift 2 ;;
      --lane=*)
        local _lane_v="${1#--lane=}"
        lease_valid_lane "$_lane_v" || lease_die "--lane 必须是 auto|fast|full(当前:$_lane_v)"
        lane="$_lane_v"; shift ;;
      --callback-session)
        [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || lease_die '--callback-session 缺值'
        callback_session="$2"; shift 2 ;;
      --callback-session=*)
        callback_session="${1#--callback-session=}"
        [[ -n "$callback_session" ]] || lease_die '--callback-session 缺值'
        shift ;;
      --release-policy)
        [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || lease_die '--release-policy 缺值'
        [[ -z "$release_policy" ]] || lease_die '--release-policy 不能重复'
        [[ "$2" == user-impact-only ]] || lease_die '非法 --release-policy'
        release_policy="$2"; requested_mode=user-impact-only; shift 2 ;;
      --pr)
        [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || lease_die '--pr 缺值'
        pr_num="${2#\#}"; shift 2 ;;
      --pr=*)
        pr_num="${1#--pr=}"
        pr_num="${pr_num#\#}"
        [[ -n "$pr_num" ]] || lease_die '--pr 缺值'
        shift ;;
      --resource) resource="${2:-}"; shift 2 ;;
      --mode) mode="${2:-}"; shift 2 ;;
      --sha) sha="${2:-}"; shift 2 ;;
      --ticket) ticket="${2:-}"; shift 2 ;;
      --on-success) on_success="${2:?--on-success 需要 notice 或 verify}"; shift 2 ;;
      --callback) callback="${2:-}"; shift 2 ;;
      --owner) owner="${2:-}"; shift 2 ;;
      --uid) uid="${2:-}"; shift 2 ;;
      *) lease_die "register 未知参数:$1" ;;
    esac
  done
  lease_valid_resource "$resource" || lease_die "非法 --resource:$resource(例:deploy:selfhost)"
  [[ "$resource" == "deploy:selfhost" ]] || lease_die "P1 仅支持 deploy:selfhost;其它资源待 P4"
  [[ "$mode" == ride ]] || lease_die "P1 仅支持 --mode ride;drive 待 P3"
  if [[ -n "$sha" && -n "$pr_num" ]]; then
    lease_die "--sha 与 --pr 不能同时指定"
  fi
  if [[ -z "$sha" && -z "$pr_num" ]]; then
    lease_die "必须提供 --sha <40hex> 或 --pr <number>"
  fi
  if [[ -n "$sha" ]]; then
    lease_valid_sha "$sha" || lease_die "--sha 必须是 40 位小写 sha"
    if (( pr_auto_merge_req == 1 || pr_merge_method_set == 1 )) || [[ -n "$pr_lock_head" ]]; then
      lease_die "--auto-merge / --merge-method / --lock-head 只能与 --pr 配合使用"
    fi
  else
    lease_valid_pr "$pr_num" || lease_die "--pr 必须是正整数 PR 号(当前:$pr_num)"
    if (( pr_auto_merge_req == 0 )) && ( (( pr_merge_method_set == 1 )) || [[ -n "$pr_lock_head" ]] ); then
      lease_die "--merge-method / --lock-head 需要同时指定 --auto-merge"
    fi
  fi
  [[ "$uid" =~ ^[1-9][0-9]{0,18}$ ]] || lease_die "缺少/非法 uid(OC_USER_ID 未注入,或用 --uid)"
  [[ "$callback" == auto || "$callback" == none ]] || lease_die "--callback 必须是 auto|none"
  case "$on_success" in
    "") ;;
    verify|notice) [[ "$callback" == auto && "$mode" == ride ]] || lease_die "--on-success 仅适用原会话搭车" ;;
    *) lease_die "--on-success 需要 notice 或 verify" ;;
  esac
  if [[ -n "$callback_session" ]]; then
    lease_valid_session_key "$callback_session" || lease_die "非法 --callback-session:$callback_session(格式应为 agent:<id>:webchat:dm:<sid>)"
  fi
  [[ -z "$ticket" || "$ticket" =~ ^[A-Z0-9]+-[0-9]+$ ]] || lease_die "--ticket 格式应为 OCV5-123"
  local explicit_owner="$owner"
  local sk_hint="${callback_session:-${OC_V5_LEASE_CALLBACK_SESSION:-${OC_SESSION_KEY:-${OPENCLAUDE_SESSION_KEY:-}}}}"
  local sk_tail="${sk_hint##*:}"
  owner="${owner:-$sk_tail}"; owner="${owner:-uid$uid}"
  lease_valid_label "$owner" || lease_die "非法 owner:$owner"

  # 0) OCV5-1191: 若指定 --pr，先查询 PR 权威状态：
  #    - MERGED → 解析 mergeCommitSha，无缝并入标准 --sha 路径；
  #    - OPEN   → 写入独立表 pr_lease（对旧 worker 与回滚完全不可见，绝不误发车）；
  #    - CLOSED / base 分支不符 → 拒绝(exit 3)。
  local pr_pending=0 pr_state="" pr_base="" pr_head_ref="" pr_head_sha="" pr_merged_at="" pr_auto_merge="false" pr_draft="false" pr_url=""
  if [[ -n "$pr_num" ]]; then
    local pr_json=""
    if ! pr_json="$(lease_query_pr_status "$pr_num" 2>&1)"; then
      echo "✗ 拒绝登记: 无法查询 PR #${pr_num} 状态: ${pr_json:0:240}" >&2
      exit 3
    fi
    pr_state="$(jq -r '.state' <<<"$pr_json")"
    pr_base="$(jq -r '.baseRef' <<<"$pr_json")"
    pr_head_ref="$(jq -r '.headRef' <<<"$pr_json")"
    pr_head_sha="$(jq -r '.headSha' <<<"$pr_json")"
    pr_merged_at="$(jq -r '.mergedAt' <<<"$pr_json")"
    pr_auto_merge="$(jq -r '.autoMerge | tostring' <<<"$pr_json")"
    pr_draft="$(jq -r '.draft | tostring' <<<"$pr_json")"
    pr_url="$(jq -r '.url' <<<"$pr_json")"
    if [[ "$pr_base" != "$LEASE_BRANCH" ]]; then
      echo "✗ 拒绝登记: PR #${pr_num} 目标分支为 ${pr_base}，不是发版分支 ${LEASE_BRANCH}。" >&2
      exit 3
    fi
    case "$pr_state" in
      CLOSED)
        echo "✗ 拒绝登记: PR #${pr_num} 已关闭且未合入 ${LEASE_BRANCH}。" >&2
        exit 3 ;;
      MERGED)
        sha="$(jq -r '.mergeCommitSha' <<<"$pr_json")"
        lease_valid_sha "$sha" || { echo "✗ 拒绝登记: PR #${pr_num} 已合并但缺少合法 40 位 mergeCommitSha。" >&2; exit 3; } ;;
      OPEN)
        if [[ -n "$release_policy" || "$allow_inflight" == 1 ]]; then
          lease_die "PR #${pr_num} 尚未合入 ${LEASE_BRANCH}，不能预绑定 --release-policy 或 --allow-inflight（需合并后按精确 SHA 登记）"
        fi
        if (( pr_auto_merge_req == 1 )); then
          if [[ "$pr_draft" == "true" ]]; then
            echo "✗ 拒绝登记: PR #${pr_num} 当前为草稿(draft)，不能开启 --auto-merge。请先 Mark ready for review。" >&2
            exit 3
          fi
          if ! lease_valid_sha "$pr_head_sha"; then
            echo "✗ 拒绝登记: PR #${pr_num} 缺少合法 40 位 headSha(${pr_head_sha:-empty})，无法锁定 --auto-merge。" >&2
            exit 3
          fi
          if [[ -n "$pr_lock_head" && "$pr_lock_head" != "$pr_head_sha" ]]; then
            echo "✗ 拒绝登记: PR #${pr_num} 当前 headSha(${pr_head_sha:0:12}) 与 --lock-head(${pr_lock_head:0:12}) 不一致。" >&2
            exit 3
          fi
          if [[ "$pr_merge_method" != merge ]] && ! lease_pr_can_rewrite_history "$pr_json"; then
            if (( pr_merge_method_set == 1 )); then
              echo "✗ PR #$pr_num 涉及事故标题、账本或无法确认差异；请用 --merge-method merge 保留原 SHA。" >&2
              exit 3
            fi
            pr_merge_method=merge
          fi
        fi
        pr_pending=1 ;;
      *)
        echo "✗ 拒绝登记: PR #${pr_num} 状态异常(${pr_state:-?})。" >&2
        exit 3 ;;
    esac
  fi

  local tip="" live_sha=""
  if [[ "$pr_pending" == 0 ]]; then
    # 1) sha 必须已在远端分支上(未 push 的 commit 列车带不上)。
    git -C "$LEASE_REPO_ROOT" fetch -q origin "$LEASE_BRANCH" 2>/dev/null || lease_warn "fetch origin/$LEASE_BRANCH 失败,按本地 remote-tracking 判断"
    tip="$(lease_remote_tip)" || lease_die "读不到 origin/$LEASE_BRANCH"
    if ! lease_sha_contained "$sha" "$tip"; then
      if [[ -n "$pr_num" ]]; then
        echo "✗ 拒绝登记: PR #${pr_num} 合并提交 ${sha:0:12} 尚未出现在 origin/$LEASE_BRANCH(tip ${tip:0:12})上。请稍后重试。" >&2
      else
        echo "✗ 拒绝登记:${sha:0:12} 不在 origin/$LEASE_BRANCH(tip ${tip:0:12})上。先 push/ff-merge 再来。" >&2
      fi
      exit 3
    fi

    if [[ -n "$release_policy" ]]; then
      [[ "$sha" == "$tip" ]] || lease_die 'release-policy 必须绑定当前完整 publisher tip SHA'
      result_meta="$(jq -cn --arg sha "$sha" '{request:{releasePolicy:{schema:1,mode:"user-impact-only",sourceSha:$sha}}}')" || lease_die 'policy request 创建失败'
    fi

    if [[ "$allow_inflight" == 1 ]]; then
      [[ "$sha" == "$tip" ]] || lease_die '--allow-inflight 必须绑定当前完整 publisher tip SHA'
      local base_meta="$result_meta"; [[ -n "$base_meta" ]] || base_meta='{}'
      result_meta="$(jq -cn --arg sha "$sha" --argjson base "$base_meta" '$base | .request.cutover={schema:1,sourceSha:$sha,allowInflight:true}')" || lease_die 'cutover request 创建失败'
    fi

    if [[ -n "$pr_num" ]]; then
      local base_meta="$result_meta"; [[ -n "$base_meta" ]] || base_meta='{}'
      result_meta="$(jq -cn \
        --argjson base "$base_meta" \
        --argjson prNum "$pr_num" \
        --arg baseRef "$pr_base" \
        --arg headRef "$pr_head_ref" \
        --arg headSha "$pr_head_sha" \
        --arg msha "$sha" \
        --arg mergedAt "$pr_merged_at" \
        --arg url "$pr_url" \
        --arg resolvedAt "$(lease_now)" \
        '$base | .pr={schema:1,number:$prNum,baseRef:$baseRef,headRef:$headRef,headSha:$headSha,url:$url} | .prResolution={schema:1,prNumber:$prNum,mergeCommitSha:$msha,mergedAt:$mergedAt,resolvedAt:$resolvedAt}')" || lease_die 'pr metadata 创建失败'
    fi

    # 2) live 已含 → 不建 lease,直接告知。
    if live_sha="$(lease_live_committed_sha)" && lease_sha_contained "$sha" "$live_sha"; then
      echo "✓ 已上线:live $(lease_live_rel_path) sourceCommit ${live_sha:0:12} 已包含 ${sha:0:7}${pr_num:+ (PR #$pr_num)}。"
      echo "▶ 无需登记。"
      lease_success_next_steps
      return 0
    fi
  fi

  # 3) 回调落点。
  local sk="" sk_source="" cb_note
  if [[ "$callback" == auto ]]; then
    if [[ -n "$callback_session" ]]; then
      sk="$callback_session"
      sk_source="flag"
    elif sk="$(detect_session_key)"; then
      sk_source="env"
    elif [[ -n "$ticket" ]] && sk="$(lease_lookup_ticket_origin_session "$uid" "$ticket")"; then
      sk_source="ticket"
      if [[ -z "$explicit_owner" ]]; then
        local resolved_tail="${sk##*:}"
        if lease_valid_label "$resolved_tail"; then
          owner="$resolved_tail"
        fi
      fi
    fi

    if [[ -n "$sk" ]]; then
      local agent sid response code kind payload
      agent="${sk#agent:}"; agent="${agent%%:*}"; sid="${sk##*:}"
      payload="$(jq -cn --arg uid "$uid" --arg sid "$sid" --arg agent "$agent" '{uid:$uid,sessionId:$sid,agentId:$agent}')"
      response="$(lease_callback_post /validate "$payload" 2>&1)" || {
        echo "✗ 原会话回调未就绪，未登记: ${response:0:200}" >&2; exit 3;
      }
      code="${response##*$'\n'}"; response="${response%$'\n'*}"
      kind="$(printf '%s' "$response" | jq -r '.kind // empty' 2>/dev/null || true)"
      [[ "$code:$kind" == 200:validated ]] || {
        echo "✗ 原会话归属/回调校验失败(http=$code kind=${kind:-?})，未登记。" >&2; exit 3;
      }
      if [[ "$sk_source" == "ticket" ]]; then
        cb_note="回调:已从工单 $ticket 反查并校验归属，结果将唤醒原会话 $sk；不可投递时明确降级到面板 $ticket"
      else
        cb_note="回调:已校验归属，结果将唤醒原会话 $sk；不可投递时明确降级到面板 ${ticket:-无单}"
      fi
    else
      sk=""
      if [[ -n "$ticket" ]]; then
        cb_note="回调:当前引擎未注入 OC_SESSION_KEY 且工单 $ticket 未查到有效原会话,降级为面板评论 $ticket"
      else
        lease_die "无会话键且无 --ticket：请传真实会话上下文（--callback-session / OC_SESSION_KEY），或显式 --callback none 仅记日志"
      fi
    fi
  else
    cb_note="回调:none(不唤醒会话；${ticket:+面板评论 $ticket}${ticket:-仅 worker 日志/status})"
  fi

  if [[ -n "$sk" && "$mode" == ride ]] && jq -e '.deliveryVersion == 1 and (.projectId|type=="string")' <<<"$response" >/dev/null; then
    project="$(jq -r .projectId <<<"$response")"
    version=1
    # A ticket historically promises verification. Standalone rides are status-only.
    if [[ -z "$on_success" ]]; then
      if [[ -n "$ticket" ]]; then on_success=verify; else on_success=notice; fi
    fi
    cb_note="交付卡已启用；普通进度不唤醒会话。成功策略: $on_success；责任故障仍回原会话。"
  elif [[ -n "$on_success" ]]; then
    lease_die "原会话尚未支持交付卡，未登记"
  fi

  # 3b) OCV5-1191: OPEN PR 提前预登记写入独立表 pr_lease（对旧 worker/回滚完全不可见），
  #     由新版 worker 每 tick 跟踪 PR 合并后再原子升格为标准 lease 行。
  #     等价去重键严格按 (owner, owner_uid, callback_session_key, ticket_ref)：
  #       - 同 owner 但不同 uid → 拒绝（防冒领）；
  #       - 同 uid 不同回调落点（不同 session / ticket）→ 独立保留，互不吞并；
  #       - 完全等价订阅重复登记 → 幂等复用 ID，且若本次要求 full 而旧行为非 full，原子升级为 full。
  if [[ "$pr_pending" == 1 ]]; then
    local id now receipt selected_id inserted upgraded_full upgraded_am relocked_am pr_am_json="" pr_am_sql_json="{}" pr_draft_json="false"
    [[ "$pr_draft" == "true" ]] && pr_draft_json="true"
    id="$(lease_new_id ls)"; now="$(lease_now)"
    # Fresh nonce for each enable/relock, including A→B→A within one second.
    # A same-head registration can upgrade to merge (e.g. title changed).
    # Repeating the same intent stays idempotent; never downgrade to squash.
    if (( pr_auto_merge_req == 1 )); then
      pr_am_json="$(jq -cn \
        --arg intentId "$id" \
        --arg lockedSha "$pr_head_sha" \
        --arg method "$pr_merge_method" \
        --arg requestedAt "$now" \
        '{schema:1,enabled:true,intentId:$intentId,lockedHeadSha:$lockedSha,mergeMethod:$method,deleteBranch:true,requestedAt:$requestedAt}')" || lease_die 'prAutoMerge metadata 创建失败'
      pr_am_sql_json="$pr_am_json"
      result_meta="$(jq -cn \
        --argjson prNum "$pr_num" \
        --arg baseRef "$pr_base" \
        --arg headRef "$pr_head_ref" \
        --arg headSha "$pr_head_sha" \
        --arg url "$pr_url" \
        --argjson autoMerge "$pr_auto_merge" \
        --argjson draft "$pr_draft" \
        --arg registeredAt "$now" \
        --argjson prAutoMerge "$pr_am_json" \
        '{pr:{schema:1,number:$prNum,baseRef:$baseRef,headRef:$headRef,headSha:$headSha,url:$url,autoMerge:$autoMerge,draft:$draft,registeredAt:$registeredAt},prAutoMerge:$prAutoMerge}')" || lease_die 'pr metadata 创建失败'
    else
      result_meta="$(jq -cn \
        --argjson prNum "$pr_num" \
        --arg baseRef "$pr_base" \
        --arg headRef "$pr_head_ref" \
        --arg headSha "$pr_head_sha" \
        --arg url "$pr_url" \
        --argjson autoMerge "$pr_auto_merge" \
        --argjson draft "$pr_draft" \
        --arg registeredAt "$now" \
        '{pr:{schema:1,number:$prNum,baseRef:$baseRef,headRef:$headRef,headSha:$headSha,url:$url,autoMerge:$autoMerge,draft:$draft,registeredAt:$registeredAt}}')" || lease_die 'pr metadata 创建失败'
    fi
    receipt="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
CREATE TEMP TABLE _pr_guard(ok INTEGER NOT NULL CHECK(ok=1));
-- 同 owner 跨 uid 冲突一律拒绝
INSERT INTO _pr_guard SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM pr_lease
   WHERE resource='$(lease_q "$resource")' AND mode='ride' AND want_pr=$pr_num
     AND owner='$(lease_q "$owner")' AND owner_uid<>'$(lease_q "$uid")'
     AND (status='waiting' OR (status='promoted' AND EXISTS(SELECT 1 FROM lease l WHERE l.id=pr_lease.promoted_lease_id AND l.status='registered')))
) THEN 1 ELSE 0 END;
CREATE TEMP TABLE _pr_existing AS
 SELECT id,status,owner_uid,COALESCE(lane,'auto') AS lane,promoted_lease_id,
        COALESCE(CASE WHEN json_valid(result_json) AND json_extract(result_json,'$.prAutoMerge.enabled')=1 THEN 1 ELSE 0 END, 0) AS am_enabled,
        COALESCE(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.prAutoMerge.mergeMethod') END, 'squash') AS am_method,
        COALESCE(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.prAutoMerge.lockedHeadSha') END, '') AS am_locked_sha
   FROM pr_lease
  WHERE resource='$(lease_q "$resource")'
    AND mode='ride'
    AND want_pr=$pr_num
    AND owner='$(lease_q "$owner")'
    AND owner_uid='$(lease_q "$uid")'
    AND COALESCE(callback_session_key,'')='$(lease_q "$sk")'
    AND COALESCE(ticket_ref,'')='$(lease_q "$ticket")'
    AND (
      status='waiting'
      OR (status='promoted' AND EXISTS(SELECT 1 FROM lease l WHERE l.id=pr_lease.promoted_lease_id AND l.status='registered'))
    )
  ORDER BY seq ASC LIMIT 1;
CREATE TEMP TABLE _pr_registration AS SELECT
 COALESCE((SELECT id FROM _pr_existing),'$id') AS id,
 NOT EXISTS(SELECT 1 FROM _pr_existing) AS inserted,
 CASE WHEN EXISTS(SELECT 1 FROM _pr_existing) AND '$lane'='full' AND (SELECT lane FROM _pr_existing)<>'full' THEN 1 ELSE 0 END AS upgraded_full,
 CASE WHEN EXISTS(SELECT 1 FROM _pr_existing) AND (SELECT status FROM _pr_existing)='waiting' AND $pr_auto_merge_req=1 AND (SELECT am_enabled FROM _pr_existing)=0 THEN 1 ELSE 0 END AS upgraded_am,
 CASE WHEN $pr_auto_merge_req=1 AND EXISTS(
   SELECT 1 FROM _pr_existing WHERE status='waiting' AND am_enabled=1
     AND (am_locked_sha<>'$(lease_q "$pr_head_sha")' OR ('$pr_merge_method'='merge' AND am_method<>'merge'))
 ) THEN 1 ELSE 0 END AS relocked_am;
-- 等价订阅升级为更严车道 full（waiting 改 pr_lease；已 promoted 同时升级 lease）
UPDATE pr_lease
   SET lane='full', updated_at='$now'
 WHERE (SELECT upgraded_full FROM _pr_registration)=1
   AND id=(SELECT id FROM _pr_existing)
   AND status IN ('waiting','promoted');
UPDATE lease
   SET lane='full', updated_at='$now'
 WHERE (SELECT upgraded_full FROM _pr_registration)=1
   AND id=(SELECT promoted_lease_id FROM _pr_existing)
   AND status='registered'
   AND COALESCE(lane,'auto')<>'full';
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT (SELECT id FROM _pr_existing),'lane-upgraded','$(lease_q "$owner")',
        'pr=#$pr_num lane upgraded to full','$now'
  WHERE (SELECT upgraded_full FROM _pr_registration)=1;
-- 等价 waiting 订阅升级开启 --auto-merge 或刷新锁定 headSha（如作者修 CI 推送新 commit 后重登）
UPDATE pr_lease
   SET result_json=json_set(
         CASE WHEN json_valid(result_json) AND json_type(result_json)='object' THEN result_json ELSE '{}' END,
         '$.prAutoMerge', json('$(lease_q "$pr_am_sql_json")'),
         '$.pr.headSha', '$(lease_q "$pr_head_sha")',
         '$.pr.draft', json('$pr_draft_json')
       ),
       next_poll_at='$now',
       poll_attempts=0,
       last_error=NULL,
       updated_at='$now'
 WHERE ((SELECT upgraded_am FROM _pr_registration)=1 OR (SELECT relocked_am FROM _pr_registration)=1)
   AND id=(SELECT id FROM _pr_existing)
   AND status='waiting';
UPDATE outbox
   SET status='expired',
       last_error='superseded:pr-automerge-relocked'
 WHERE (SELECT relocked_am FROM _pr_registration)=1
   AND lease_id=(SELECT id FROM _pr_existing)
   AND status='pending'
   AND kind='alert';
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT (SELECT id FROM _pr_existing),
        CASE WHEN (SELECT upgraded_am FROM _pr_registration)=1 THEN 'pr-automerge-enabled' ELSE 'pr-automerge-relocked' END,
        '$(lease_q "$owner")',
        'pr=#$pr_num locked_head=$(lease_q "$pr_head_sha") method=$(lease_q "$pr_merge_method")',
        '$now'
  WHERE ((SELECT upgraded_am FROM _pr_registration)=1 OR (SELECT relocked_am FROM _pr_registration)=1);
INSERT INTO pr_lease(id,resource,mode,status,owner,owner_uid,callback_session_key,want_pr,
 ticket_ref,lane,notify_deadline,next_poll_at,result_json,created_at,updated_at)
SELECT '$id','$(lease_q "$resource")','$mode','waiting','$(lease_q "$owner")',
 '$(lease_q "$uid")',
 $( [[ -n "$sk" ]] && printf "'%s'" "$(lease_q "$sk")" || printf NULL ),
 $pr_num,$( [[ -n "$ticket" ]] && printf "'%s'" "$(lease_q "$ticket")" || printf NULL ),
 '$lane',
 strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds'),
 '$now',
 '$(lease_q "$result_meta")',
 '$now','$now' WHERE (SELECT inserted FROM _pr_registration)=1;
INSERT INTO release_subscription_v1(lease_id,uid,session_key,project,on_success)
 SELECT '$id','$(lease_q "$uid")','$(lease_q "$sk")','$(lease_q "$project")','$(lease_q "$on_success")'
 WHERE $version=1 AND (SELECT inserted FROM _pr_registration)=1;
-- The worker may have failed the old lock before this registration won
-- BEGIN IMMEDIATE. Retire only its still-pending session action, including
-- busy retries, in the same commit that installs the matching new lock.
UPDATE outbox
   SET status='expired', last_error='superseded:pr-head-relocked'
 WHERE $pr_auto_merge_req=1 AND status='pending' AND kind='failed' AND target_kind='session'
   AND target='$(lease_q "$sk")'
   AND EXISTS (
     SELECT 1 FROM pr_lease prev
     JOIN pr_lease cur ON cur.id=(SELECT id FROM _pr_registration)
     LEFT JOIN release_subscription_v1 a ON a.lease_id=prev.id
     LEFT JOIN release_subscription_v1 b ON b.lease_id=cur.id
     WHERE prev.id=outbox.lease_id AND prev.status='failed'
       AND cur.status='waiting' AND cur.seq>prev.seq
       AND prev.resource=cur.resource AND prev.mode=cur.mode AND prev.want_pr=cur.want_pr
       AND prev.owner_uid=cur.owner_uid AND prev.owner=cur.owner
       AND prev.callback_session_key=cur.callback_session_key AND cur.callback_session_key=outbox.target
       AND prev.ticket_ref IS cur.ticket_ref AND a.project IS b.project
       AND json_extract(cur.result_json,'$.prAutoMerge.enabled')=1
       AND json_extract(cur.result_json,'$.prAutoMerge.lockedHeadSha')=
           CASE WHEN json_valid(prev.result_json) THEN json_extract(prev.result_json,'$.prHeadDrift.actualSha') END
   );
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$id','pr-registered','$(lease_q "$owner")',
 'resource=$(lease_q "$resource") pr=#$pr_num base=$(lease_q "$pr_base") lane=$lane auto_merge=$pr_auto_merge_req$( (( pr_auto_merge_req == 1 )) && printf ' locked_head=%s method=%s' "$pr_head_sha" "$pr_merge_method" ) ticket=$(lease_q "$ticket")',
 '$now' WHERE (SELECT inserted FROM _pr_registration)=1;
COMMIT;
SELECT json_object('id',id,'inserted',inserted,'upgraded_full',upgraded_full,'upgraded_am',upgraded_am,'relocked_am',relocked_am) FROM _pr_registration;
SQL
)" || lease_die "PR #${pr_num} 预登记拒绝: 归属冲突或事务失败"
    selected_id="$(jq -er '.id' <<<"$receipt")" || lease_die '非法登记 receipt'
    inserted="$(jq -er '.inserted|tostring' <<<"$receipt")" || lease_die '非法登记 receipt'
    upgraded_full="$(jq -er '.upgraded_full|tostring' <<<"$receipt")" || lease_die '非法登记 receipt'
    upgraded_am="$(jq -er '.upgraded_am|tostring' <<<"$receipt")" || lease_die '非法登记 receipt'
    relocked_am="$(jq -er '.relocked_am|tostring' <<<"$receipt")" || lease_die '非法登记 receipt'
    if [[ "$inserted" == 0 ]]; then
      local up_notes=()
      [[ "$upgraded_full" == 1 ]] && up_notes+=("已升级为 lane=full")
      [[ "$upgraded_am" == 1 ]] && up_notes+=("已开启锁 SHA 自动代合(head=${pr_head_sha:0:12}, method=$pr_merge_method)")
      [[ "$relocked_am" == 1 ]] && up_notes+=("已刷新自动代合锁定 SHA→${pr_head_sha:0:12}, method=$pr_merge_method")
      if (( ${#up_notes[@]} > 0 )); then
        local joined; joined="$(IFS='；'; echo "${up_notes[*]}")"
        echo "= 已存在 PR #${pr_num} 预登记 $selected_id(同 pr/同订阅)，${joined}。"
      else
        echo "= 已存在 PR #${pr_num} 预登记 $selected_id(同 pr/同订阅),不重复建。"
      fi
      echo '▶ 结果沿原回调送达，不改回调归属。'
      return 0
    fi
    id="$selected_id"
    echo "✓ lease $id 已预登记:$resource/$mode pr=#$pr_num (等待合入 $LEASE_BRANCH) owner=$owner lane=$lane"
    if (( pr_auto_merge_req == 1 )); then
      echo "  PR: ${pr_url:-#$pr_num} (head=${pr_head_sha:0:12}, worker_auto_merge=locked:$pr_merge_method, draft=$pr_draft)"
      echo "  $cb_note"
      echo "▶ 请立即收口本回合。worker 每 30s 跟踪 PR #${pr_num}：锁定 SHA ${pr_head_sha:0:12} 的 CI 全绿可合入后，将由宿主机 /usr/local/bin/gh (--match-head-commit) 自动过 DDL 审计并合入、升格排队发车；冲突或被 guard 拒绝立即回调。head 漂移立即停合，给原会话 60 秒重锁新 SHA，已接替则不再唤醒。禁止再建定时任务。"
    else
      echo "  PR: ${pr_url:-#$pr_num} (head=${pr_head_sha:0:12}, auto_merge=$pr_auto_merge, draft=$pr_draft)"
      echo "  $cb_note"
      echo "▶ 请立即收口本回合。worker 每 30s 跟踪 PR #${pr_num}：合入后自动绑定主干 SHA 并排队发车，若 PR 关闭未合入或目标分支偏移将自动终止并回调通知。"
    fi
    return 0
  fi

  # 4) OCV5-1159: 事务外仅做 git 祖先筛选，生成候选可取代旧 ride ID 列表；
  #    具体状态、policy 约束与最新 lane 全部在下方 BEGIN IMMEDIATE 事务内重读，消除与 worker resolver 并发升级 full 的竞态。
  local cand_sup_in=""
  if [[ -n "$sk" && "$requested_mode" == "legacy" ]]; then
    local old_id="" old_sha=""
    while IFS='|' read -r old_id old_sha; do
      [[ -n "$old_id" && -n "$old_sha" && "$old_sha" != "$sha" ]] || continue
      if lease_sha_contained "$old_sha" "$sha"; then
        cand_sup_in+="${cand_sup_in:+,}'$(lease_q "$old_id")'"
      fi
    done < <(lease_sql "SELECT id||'|'||COALESCE(want_sha,'')
                          FROM lease
                         WHERE resource='$(lease_q "$resource")'
                           AND mode='ride'
                           AND status='registered'
                           AND callback_session_key='$(lease_q "$sk")'
                           AND json_extract(COALESCE(result_json,'{}'),'$.request.releasePolicy') IS NULL
                           AND json_extract(COALESCE(result_json,'{}'),'$.releasePolicyBinding') IS NULL
                         ORDER BY seq ASC;" 2>/dev/null || true)
  fi
  local cand_sup_where="1=0"
  [[ -n "$cand_sup_in" ]] && cand_sup_where="id IN ($cand_sup_in)"

  # Registration and exact policy idempotency share one SQLite transaction.
local id now receipt selected_id inserted eff_lane upgraded_full superseded_csv lp_views
id="$(lease_new_id ls)"; now="$(lease_now)"
lp_views="$(lease_policy_views_sql "$resource")" || lease_die 'policy SQL准备失败'
receipt="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
$lp_views
$(lease_inflight_views_sql)
INSERT INTO _lp_guard SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM _li_open WHERE inflight_mode<>'$requested_cutover') THEN 1 ELSE 0 END;
-- Reject malformed/same-SHA mixed mode before either insertion or idempotent return.
INSERT INTO _lp_guard SELECT CASE WHEN NOT EXISTS (
 SELECT 1 FROM _lp_open WHERE want_sha='$sha' AND policy_mode<>'$requested_mode'
) THEN 1 ELSE 0 END;
-- 同 owner 跨 uid 冲突仍严格拒绝
INSERT INTO _lp_guard SELECT CASE WHEN NOT EXISTS (
 SELECT 1 FROM _lp_open WHERE want_sha='$sha' AND owner='$(lease_q "$owner")' AND owner_uid<>'$(lease_q "$uid")'
) THEN 1 ELSE 0 END;
-- 显式 policy 保持既有 (want_sha, owner) 严格幂等不变式（不改回调/元数据/事件）；
-- legacy 模式与 OPEN PR 统一按完整订阅身份 (owner, owner_uid, callback_session_key, ticket_ref) 判等价；非等价订阅各自保留
CREATE TEMP TABLE _lp_existing AS
 SELECT l.id, l.owner_uid, COALESCE(l.lane,'auto') AS lane
   FROM lease l
   JOIN _lp_open o ON o.id=l.id
  WHERE o.want_sha='$sha'
    AND o.owner='$(lease_q "$owner")'
    AND o.owner_uid='$(lease_q "$uid")'
    AND (
      '$requested_mode'<>'legacy'
      OR (COALESCE(l.callback_session_key,'')='$(lease_q "$sk")' AND COALESCE(l.ticket_ref,'')='$(lease_q "$ticket")')
    )
  ORDER BY l.seq ASC LIMIT 1;
-- New explicit request cannot retrofit a running train. Identical existing request
-- remains a pure idempotent return and does not change callbacks or binding.
INSERT INTO _lp_guard SELECT CASE WHEN ('$requested_mode'='legacy' AND '$requested_cutover'='wait')
 OR EXISTS(SELECT 1 FROM _lp_existing)
 OR NOT EXISTS(SELECT 1 FROM train WHERE resource='$(lease_q "$resource")'
               AND status NOT IN ('committed','failed')) THEN 1 ELSE 0 END;
-- 在写事务内重读仍符合取代条件的候选旧 ride 及其最新车道，绝不丢弃并发升级来的 full 车道
CREATE TEMP TABLE _cli_sup AS
 SELECT id, COALESCE(lane,'auto') AS lane
   FROM lease
  WHERE resource='$(lease_q "$resource")'
    AND mode='ride'
    AND status='registered'
    AND ($cand_sup_where)
    AND json_extract(COALESCE(result_json,'{}'),'$.request.releasePolicy') IS NULL
    AND json_extract(COALESCE(result_json,'{}'),'$.releasePolicyBinding') IS NULL;
CREATE TEMP TABLE _lp_registration AS SELECT
 COALESCE((SELECT id FROM _lp_existing),'$id') AS id,
 NOT EXISTS(SELECT 1 FROM _lp_existing) AS inserted,
 CASE WHEN '$lane'='full' OR EXISTS(SELECT 1 FROM _cli_sup WHERE lane='full') THEN 'full' ELSE '$lane' END AS eff_lane,
 CASE WHEN '$requested_mode'='legacy' AND EXISTS(SELECT 1 FROM _lp_existing) AND '$lane'='full' AND (SELECT lane FROM _lp_existing)<>'full' THEN 1 ELSE 0 END AS upgraded_full;
UPDATE lease
   SET lane='full', updated_at='$now'
 WHERE (SELECT upgraded_full FROM _lp_registration)=1
   AND id=(SELECT id FROM _lp_existing)
   AND status='registered'
   AND COALESCE(lane,'auto')<>'full';
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT (SELECT id FROM _lp_existing),'lane-upgraded','$(lease_q "$owner")',
        'sha=$sha lane upgraded to full','$now'
  WHERE (SELECT upgraded_full FROM _lp_registration)=1;
INSERT INTO lease(id,resource,mode,status,owner,owner_uid,callback_session_key,want_sha,
 ticket_ref,notify_deadline,result_json,lane,created_at,updated_at)
SELECT '$id','$(lease_q "$resource")','$mode','registered','$(lease_q "$owner")',
 '$(lease_q "$uid")',
 $( [[ -n "$sk" ]] && printf "'%s'" "$(lease_q "$sk")" || printf NULL ),
 '$sha',$( [[ -n "$ticket" ]] && printf "'%s'" "$(lease_q "$ticket")" || printf NULL ),
 strftime('%Y-%m-%dT%H:%M:%SZ','now','+${LEASE_NOTIFY_DEADLINE_SECONDS} seconds'),
 $( [[ -n "$result_meta" ]] && printf "'%s'" "$(lease_q "$result_meta")" || printf NULL ),
 (SELECT eff_lane FROM _lp_registration),
 '$now','$now' WHERE (SELECT inserted FROM _lp_registration)=1;
INSERT INTO release_subscription_v1(lease_id,uid,session_key,project,on_success)
 SELECT '$id','$(lease_q "$uid")','$(lease_q "$sk")','$(lease_q "$project")','$(lease_q "$on_success")'
 WHERE $version=1 AND (SELECT inserted FROM _lp_registration)=1;
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT '$id','registered','$(lease_q "$owner")',
 'resource=$(lease_q "$resource") sha=$sha${pr_num:+ pr=#$pr_num} lane='||(SELECT eff_lane FROM _lp_registration)||' policy=$requested_mode allow_inflight=$allow_inflight ticket=$(lease_q "$ticket")',
 '$now' WHERE (SELECT inserted FROM _lp_registration)=1;
UPDATE lease
   SET status='cancelled',
       result_json=json_set(COALESCE(result_json,'{}'),'$.supersededBy','$id'),
       updated_at='$now'
 WHERE (SELECT inserted FROM _lp_registration)=1
   AND id IN (SELECT id FROM _cli_sup)
   AND status='registered';
INSERT INTO event(subject_id,event,actor,detail,created_at)
 SELECT s.id,'cancelled','$(lease_q "$owner")',
        'superseded by $id (sha=$sha)','$now'
   FROM _cli_sup s
  WHERE (SELECT inserted FROM _lp_registration)=1
    AND EXISTS (SELECT 1 FROM lease WHERE id=s.id AND status='cancelled' AND json_extract(COALESCE(result_json,'{}'),'$.supersededBy')='$id');
UPDATE outbox
   SET status='expired',
       last_error='superseded:by-newer-ride'
 WHERE (SELECT inserted FROM _lp_registration)=1
   AND lease_id IN (SELECT id FROM _cli_sup)
   AND status='pending'
   AND kind='alert';
COMMIT;
SELECT json_object(
  'id',id,
  'inserted',inserted,
  'lane',eff_lane,
  'upgraded_full',upgraded_full,
  'superseded',COALESCE((SELECT group_concat(id,' ') FROM _cli_sup),'')
) FROM _lp_registration;
SQL
)" || lease_die '登记拒绝: request 不一致、混合 policy、迟到绑定或元数据/事务失败'
selected_id="$(jq -er '.id' <<<"$receipt")" || lease_die '非法登记 receipt'
inserted="$(jq -er '.inserted|tostring' <<<"$receipt")" || lease_die '非法登记 receipt'
eff_lane="$(jq -er '.lane' <<<"$receipt")" || lease_die '非法登记 receipt'
upgraded_full="$(jq -er '.upgraded_full|tostring' <<<"$receipt")" || lease_die '非法登记 receipt'
superseded_csv="$(jq -r '.superseded // ""' <<<"$receipt")"
if [[ "$inserted" == 0 ]]; then
 if [[ "$upgraded_full" == 1 ]]; then
   echo "= 已存在登记 $selected_id(同 sha/同订阅/同 policy)，已升级为 lane=full。"
 else
   echo "= 已存在登记 $selected_id(同 sha/同 owner/同 policy),不重复建。"
 fi
 echo '▶ 结果沿原回调送达，不改回调归属。'
 return 0
fi
id="$selected_id"
lane="$eff_lane"
  echo "✓ lease $id 已登记:$resource/$mode want=${sha:0:12}${pr_num:+ pr=#$pr_num} owner=$owner lane=$lane allow_inflight=$allow_inflight"
  if [[ -n "$superseded_csv" ]]; then
    echo "  已自动取代同会话旧 ride: $superseded_csv"
  fi
  echo "  $cb_note"
  echo "  当前: origin tip ${tip:0:12};live ${live_sha:-未知/未committed}"
  echo "▶ 请立即收口本回合。worker 每 30s 调度:锁空即发一班列车带上所有已登记 sha;结果将按上方实际回调落点送达；面板评论不等于原会话已唤醒。"
}

cmd_status() {
  local resource="" id="" uid="" json=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --resource) resource="${2:-}"; shift 2 ;;
      --id) id="${2:-}"; shift 2 ;;
      --uid) uid="${2:-}"; shift 2 ;;
      --json) json=1; shift ;;
      *) lease_die "status 未知参数:$1" ;;
    esac
  done
  local where="1=1"
  [[ -n "$resource" ]] && where="$where AND resource='$(lease_q "$resource")'"
  [[ -n "$id" ]] && where="$where AND id='$(lease_q "$id")'"
  if [[ -n "$uid" ]]; then
    [[ "$uid" =~ ^[1-9][0-9]{0,18}$ ]] || lease_die "status uid 非法"
    where="$where AND owner_uid=$(lease_q "$uid")"
  fi
  if [[ "$json" == 1 ]]; then
    local j_leases j_pr_leases j_trains j_outbox
    j_leases="$(lease_sql_json "SELECT id,resource,mode,COALESCE(lane,'auto') lane,status,owner,substr(want_sha,1,12) want,ticket_ref,callback_session_key IS NOT NULL has_session_cb,created_at,updated_at,result_json FROM lease WHERE $where ORDER BY seq DESC LIMIT 50;")" || lease_die "读取 lease 失败"
    j_pr_leases="$(lease_sql_json "SELECT id,resource,mode,COALESCE(lane,'auto') lane,status,owner,want_pr,substr(COALESCE(promoted_sha,''),1,12) promoted_sha,promoted_lease_id,ticket_ref,callback_session_key IS NOT NULL has_session_cb,poll_attempts,last_error,created_at,updated_at,result_json FROM pr_lease WHERE $where ORDER BY seq DESC LIMIT 50;")" || lease_die "读取 pr_lease 失败"
    # A uid-scoped bridge query must not expose the global train queue. Outbox
    # rows are scoped to the requested lease (and owner) instead.
    if [[ -n "$uid" ]]; then
      j_trains='[]'
      if [[ -n "$id" ]]; then
        j_outbox="$(lease_sql_json "SELECT id,kind,target_kind,target,attempts,next_attempt_at,last_error FROM outbox WHERE status='pending' AND lease_id IN (SELECT id FROM lease WHERE id='$(lease_q "$id")' AND owner_uid=$(lease_q "$uid") UNION SELECT id FROM pr_lease WHERE id='$(lease_q "$id")' AND owner_uid=$(lease_q "$uid")) ORDER BY created_at LIMIT 20;")" || lease_die "读取 outbox 失败"
      else
        j_outbox='[]'
      fi
    else
      j_trains="$(lease_sql_json "SELECT id,status,COALESCE(lane,'auto') lane,substr(target_sha,1,12) target,owner,executor_pid,rel_path,reason,created_at,finished_at FROM train ORDER BY seq DESC LIMIT 10;")" || lease_die "读取 train 失败"
      j_outbox="$(lease_sql_json "SELECT id,kind,target_kind,target,attempts,next_attempt_at,last_error FROM outbox WHERE status='pending' ORDER BY created_at LIMIT 20;")" || lease_die "读取 outbox 失败"
    fi
    [[ -n "$j_leases" ]] || j_leases='[]'
    [[ -n "$j_pr_leases" ]] || j_pr_leases='[]'
    [[ -n "$j_trains" ]] || j_trains='[]'
    [[ -n "$j_outbox" ]] || j_outbox='[]'
    printf '{"leases":%s,"pr_leases":%s,"trains":%s,"outbox_pending":%s}\n' "$j_leases" "$j_pr_leases" "$j_trains" "$j_outbox"
    return 0
  fi
  echo "── leases ──"
  lease_sql -header -column "SELECT id,mode,COALESCE(lane,'auto') lane,status,owner,substr(want_sha,1,10) want,ticket_ref tk,CASE WHEN callback_session_key IS NULL THEN '-' ELSE 'sess' END cb,updated_at FROM lease WHERE $where ORDER BY seq DESC LIMIT 30;"
  local pr_cnt
  pr_cnt="$(lease_sql "SELECT COUNT(*) FROM pr_lease WHERE $where;" 2>/dev/null || echo 0)"
  if [[ "$pr_cnt" =~ ^[1-9][0-9]*$ ]]; then
    echo "── pr_leases(预登记)──"
    lease_sql -header -column "SELECT id,'#'||want_pr pr,COALESCE(lane,'auto') lane,status,owner,CASE WHEN promoted_sha IS NOT NULL AND promoted_sha<>'' THEN substr(promoted_sha,1,10) WHEN json_valid(result_json) AND json_extract(result_json,'$.prAutoMerge.enabled')=1 THEN 'am:'||substr(COALESCE(json_extract(result_json,'$.prAutoMerge.lockedHeadSha'),''),1,7) ELSE 'wait' END sha,ticket_ref tk,CASE WHEN callback_session_key IS NULL THEN '-' ELSE 'sess' END cb,updated_at FROM pr_lease WHERE $where ORDER BY seq DESC LIMIT 20;"
  fi
  echo "── trains(最近 5)──"
  lease_sql -header -column "SELECT id,status,COALESCE(lane,'auto') lane,substr(target_sha,1,10) target,owner,executor_pid pid,reason,updated_at FROM train ORDER BY seq DESC LIMIT 5;"
  echo "── outbox pending ──"
  lease_sql -header -column "SELECT id,kind,target_kind,target,attempts,next_attempt_at,last_error FROM outbox WHERE status='pending' ORDER BY created_at LIMIT 10;"
  echo "── 权威事实 ──"
  echo "  origin tip : $(lease_remote_tip || echo ?)"
  echo "  live       : $(lease_live_rel_path) committed_sha=$(lease_live_committed_sha || echo '(未 committed / 不可结算)')"
  echo "  deploy proc: $(lease_deploy_process_running && echo running || echo none)"
}

cmd_cancel() {
  local id="" owner="${OC_SESSION_KEY:-}"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) id="${2:-}"; shift 2 ;;
      --owner) owner="${2:-}"; shift 2 ;;
      *) lease_die "cancel 未知参数:$1" ;;
    esac
  done
  lease_valid_id "$id" || lease_die "非法 id:$id"
  local st pr_st
  st="$(lease_field "$id" status)"
  if [[ -n "$st" ]]; then
    [[ "$st" == registered ]] || lease_die "只有 registered 可 cancel:$id status=$st(granted 请 release)"
    lease_tx <<SQL || lease_die "取消 $id 失败(可能状态已变更)"
.bail on
CREATE TEMP TABLE IF NOT EXISTS _cancel_guard(ok INTEGER NOT NULL CHECK(ok = 1));
DELETE FROM _cancel_guard;
BEGIN IMMEDIATE;
UPDATE lease SET status='cancelled', updated_at='$(lease_now)' WHERE id='$id' AND status='registered';
INSERT INTO _cancel_guard(ok) VALUES(changes());
$(lease_event_sql "$id" cancelled "${owner:-cli}" "")
COMMIT;
SQL
    echo "✓ $id 已取消"
    return 0
  fi
  pr_st="$(pr_lease_field "$id" status)"
  [[ -n "$pr_st" ]] || lease_die "lease 不存在:$id"
  [[ "$pr_st" == waiting ]] || lease_die "只有 waiting 预登记可 cancel:$id status=$pr_st"
  lease_tx <<SQL || lease_die "取消预登记 $id 失败(可能状态已变更)"
.bail on
CREATE TEMP TABLE IF NOT EXISTS _cancel_guard(ok INTEGER NOT NULL CHECK(ok = 1));
DELETE FROM _cancel_guard;
BEGIN IMMEDIATE;
UPDATE pr_lease SET status='cancelled', updated_at='$(lease_now)' WHERE id='$id' AND status='waiting';
INSERT INTO _cancel_guard(ok) VALUES(changes());
$(lease_event_sql "$id" cancelled "${owner:-cli}" "pr-preregister cancelled")
COMMIT;
SQL
  echo "✓ $id (PR 预登记) 已取消"
}

cmd_train() {
  local sub="${1:-}"; shift || true
  case "$sub" in
    list)
      lease_sql -header -column "SELECT id,status,substr(target_sha,1,12) target,owner,executor_pid pid,rel_path,reason,created_at,finished_at FROM train ORDER BY seq DESC LIMIT 20;" ;;
    resolve)
      local id="" as="" reason="" actor="${OC_SESSION_KEY:-}"
      while [[ $# -gt 0 ]]; do
        case "$1" in
          --id) id="${2:-}"; shift 2 ;;
          --as) as="${2:-}"; shift 2 ;;
          --reason) reason="${2:-}"; shift 2 ;;
          --actor) actor="${2:-}"; shift 2 ;;
          *) lease_die "train resolve 未知参数:$1" ;;
        esac
      done
      lease_valid_train_id "$id" || lease_die "非法 train id:$id"
      [[ "$as" == committed || "$as" == failed ]] || lease_die "--as 必须是 committed|failed"
      [[ -n "$reason" ]] || lease_die "--reason 必填(人工恢复必须留痕)"
      local st; st="$(train_field "$id" status)"; [[ -n "$st" ]] || lease_die "train 不存在:$id"
      [[ "$st" == recovery_required || "$st" == planned || "$st" == building || "$st" == cutover ]] \
        || lease_die "train 已终态:$id status=$st"
      lease_tx <<SQL
BEGIN IMMEDIATE;
UPDATE train SET status='$as', reason='$(lease_q "manual-resolve: $reason")', finished_at='$(lease_now)', updated_at='$(lease_now)' WHERE id='$id';
$(lease_event_sql "$id" "resolved-$as" "${actor:-cli}" "$reason")
COMMIT;
SQL
      echo "✓ train $id → $as(worker 下个 tick 据 live 权威事实结算 ride;committed 不等于自动 satisfied)" ;;
    *) usage ;;
  esac
}
main() {
  lease_need_tool sqlite3; lease_need_tool git; lease_need_tool jq; lease_need_tool openssl
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    register) lease_with_lock cmd_register "$@" ;;
    status) lease_init_db; cmd_status "$@" ;;
    diagnose) OC_V5_LEASE_DB="$LEASE_DB" python3 -I -B "$SCRIPT_DIR/lib/v5_lease_diagnose.py" "$@" ;;
    coverage) lease_evidence coverage "$@" ;;
    cancel) lease_with_lock cmd_cancel "$@" ;;
    train) lease_with_lock cmd_train "$@" ;;
    -h|--help|help|'') usage ;;
    *) lease_die "未知子命令:$cmd(register|status|coverage|diagnose|cancel|train)" ;;
  esac
}
main "$@"
