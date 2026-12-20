# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (11-p3-cohort-helpers.sh); do not execute directly.

# ═══════════════════════ P3 双 master cohort lane(RFC-v5-dual-master-cohort §D5/§8)═══════════════════════
# 全部经 deploy_state CAS(UPDATE ... WHERE lock_version=$n RETURNING)+ journal;每个外部效果完成即
# CAS transition_step 推进;崩溃重跑按 (phase, transition_step) 走 §8 恢复矩阵(recover 函数)。
# 权威在 PG:CAS 与 Caddy 渲染/unit 起停分离,Caddy 由 v5-caddy-apply.sh 从 deploy_state 派生。

# 本 lane 的 operation_id(每次运行唯一;journal 记账 + 崩溃诊断)
OP=""
new_operation_id() { OP="p3-$1-$(date -u +%Y%m%dT%H%M%SZ)-$$"; echo "  operation_id=$OP"; }

# 读 deploy_state → DS_* 全局(dry-run:占位,phase/candidate 由调用方经 DRY_DS_* 预设)。
DRY_DS_PHASE="${DRY_DS_PHASE:-stable}"; DRY_DS_CANDIDATE="${DRY_DS_CANDIDATE:-}"
DRY_DS_STEP="${DRY_DS_STEP:-0}"; DRY_DS_PCT="${DRY_DS_PCT:-0}"
ds_snapshot() {
  if [[ "$DRY" == 1 ]]; then
    DS_generation=42; DS_phase="$DRY_DS_PHASE"; DS_active_slot=A; DS_candidate_slot="$DRY_DS_CANDIDATE"
    DS_active_release="$RELEASES_ROOT/rel-active-dry"; DS_candidate_release="$RELEASES_ROOT/rel-cand-dry"
    DS_desired_leader_slot=A; DS_desired_control_slot=A; DS_cohort_percent="$DRY_DS_PCT"
    DS_cohort_salt="drysalt"; DS_transition_step="$DRY_DS_STEP"; DS_operation_id="$OP"; DS_lock_version=7
    echo "  [dry-run] ds_snapshot: gen=$DS_generation phase=$DS_phase active=$DS_active_slot candidate=${DS_candidate_slot:-<none>} step=$DS_transition_step pct=$DS_cohort_percent lv=$DS_lock_version"
    return 0
  fi
  ds_load || { echo "✗ 读取 deploy_state 失败(未 seed / PG 不可达)。基建版须先 apply 0135 迁移建表并 seed。" >&2; exit 1; }
  echo "  · deploy_state: gen=$DS_generation phase=$DS_phase step=$DS_transition_step active=$DS_active_slot candidate=${DS_candidate_slot:-<none>} pct=$DS_cohort_percent desired(leader=$DS_desired_leader_slot control=$DS_desired_control_slot) lv=$DS_lock_version op=${DS_operation_id:-<none>}"
}

# CAS 一步 + journal(dry-aware)。$1=set_clause $2=step(journal;空=不记) $3=action
ds_cas_or_die() {
  local set_clause="$1" step="${2:-}" action="${3:-}"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] CAS(WHERE lock_version=$DS_lock_version): SET $set_clause"
    [[ -n "$step" ]] && echo "  [dry-run] journal: op=$OP step=$step action='$action'"
    DS_lock_version=$((DS_lock_version+1))
    return 0
  fi
  local newlv
  # MAJOR 1:CAS + journal 同一事务(ds_cas 给了 op/step/action 时走原子 CTE);无 step 则纯 CAS。
  if [[ -n "$step" ]]; then
    newlv="$(ds_cas "$DS_lock_version" "$set_clause" "$OP" "$step" "$action")" || { echo "✗ CAS 执行失败(psql 错误)" >&2; exit 1; }
  else
    newlv="$(ds_cas "$DS_lock_version" "$set_clause")" || { echo "✗ CAS 执行失败(psql 错误)" >&2; exit 1; }
  fi
  if [[ -z "$newlv" ]]; then
    echo "✗ CAS 落空:lock_version=$DS_lock_version 已被并发/崩溃重跑推进。" >&2
    echo "  勿盲目重跑本 lane;用 deploy-v5.sh --recover 从 (phase, transition_step) 按 §8 续作。" >&2
    exit 1
  fi
  DS_lock_version="$newlv"
  ds_load   # 重载最新行(拿到刚写入字段:operation_id/candidate_slot 等)
}

# 断言当前 phase ∈ 允许集(dry-run:仅提示)。$@=允许的 phase 列表
ds_assert_phase() {
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 断言 phase ∈ [$*](当前 dry 占位=$DS_phase)"; return 0; fi
  local p; for p in "$@"; do [[ "$DS_phase" == "$p" ]] && return 0; done
  echo "✗ 当前 phase=$DS_phase,本操作要求 phase ∈ [$*]。" >&2; exit 1
}

# slot_priv_healthz / wait_for_slot_leadership / candidate_health_ready / candidate_self_check /
# wait_for_candidate_ready / cutover-fence / cutover-readiness / drain-ws / refresh-desired / standby
# 均由 scripts/lib/v5-commercial-bluegreen-stage.sh 提供(文件顶部已 source)。

# canary step3 单一收口：候选起活超时必须执行 §8 pre-READY 恢复，而不是只返回错误留脏状态。
start_candidate_unit_and_wait() {
  local cand="$1"
  echo "── 起 candidate unit $(slot_unit "$cand") ──"
  if ! sshk "systemctl enable --now $(slot_unit "$cand")"; then
    echo "✗ candidate unit 启动失败:$(slot_unit "$cand")" >&2
    return 1
  fi
  if wait_for_candidate_ready "$cand" 90; then
    if assert_live_baseline_security_for_slot "$cand"; then return 0; fi
    echo "✗ candidate baseline 生效路径/结构不安全" >&2
  fi
  echo "✗ candidate 自检失败;stop candidate + 回 stable(§8 canary<READY)" >&2
  recover_canary_prep "$cand" || return 1
  return 1
}

# 版本兼容判定(MAJOR 7):candidate 与 active 的某版本字段必须**相等**,或命中显式兼容表
# OC_CAPMATRIX_COMPAT(逗号分隔 "<key>:<activeVer>~<candidateVer>",如 "bridgeFrameSchema:1~2")。
# $1=key $2=activeVer $3=candidateVer → 兼容 return 0。
_capmatrix_version_compat() {
  local key="$1" av="$2" cv="$3" entry
  [[ "$av" == "$cv" ]] && return 0
  local IFS=','
  for entry in ${OC_CAPMATRIX_COMPAT:-}; do
    [[ "$entry" == "$key:$av~$cv" ]] && return 0
  done
  return 1
}

# capability matrix preflight(RFC D5 canary step4 / R1 M7):
#  ① candidate release-metadata capabilities 含 sessions-store-pg-v1 + dual-master-v1
#  ② active release 也须含 dual-master-v1(双 master 同容器 bridge 帧兼容前提)
#  ③ 版本兼容(MAJOR 7):bridgeFrameSchema / runtimeApi 在 candidate 与 active 间相等或显式兼容
#     (新 master↔旧容器 bridge 帧 / 新 master↔旧前端 runtime API 的双 master 同容器共存前提)
#  ④ sw.js 门(MAJOR 6):两边都有且字节同,或两边都无;一有一无=拒绝(origin-global SW 不随 cohort 灰度)
capability_matrix_preflight() {
  local active_rel="$1" candidate_rel="$2"
  echo "── capability matrix preflight(capabilities + bridgeFrameSchema/runtimeApi 版本兼容 + sw.js 门)──"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] jq 校验 capabilities + 比较 bridgeFrameSchema/runtimeApi(相等或 OC_CAPMATRIX_COMPAT)+ sw.js 两边同有/同无"; return 0; fi
  local cma="$active_rel/deploy/v5/release-metadata.json" cmc="$candidate_rel/deploy/v5/release-metadata.json"
  local req="sessions-store-pg-v1 dual-master-v1" cap miss=""
  for cap in $req; do
    ssh "$KL_HOST" "jq -e --arg c '$cap' '(.capabilities // []) | index(\$c)' '$cmc'" >/dev/null 2>&1 \
      || miss="$miss $cap"
  done
  [[ -z "$miss" ]] || { echo "✗ candidate release 缺 capability:$miss" >&2; return 1; }
  ssh "$KL_HOST" "jq -e '(.capabilities // []) | index(\"dual-master-v1\")' '$cma'" >/dev/null 2>&1 \
    || { echo "✗ active release 未声明 dual-master-v1 —— 双 master 不兼容,拒绝 canary(active 须先经基建版升级)" >&2; return 1; }
  assert_lossless_canary_pair "$active_rel" "$candidate_rel" || return 1
  assert_direct_turn_timeline_pair "$active_rel" "$candidate_rel" "canary" || return 1
  # ③ 版本字段兼容(MAJOR 7):bridgeFrameSchema / runtimeApi
  local key av cv
  for key in bridgeFrameSchema runtimeApi; do
    av="$(ssh "$KL_HOST" "jq -r --arg k '$key' '.[\$k] // \"MISSING\"' '$cma'" 2>/dev/null || echo MISSING)"
    cv="$(ssh "$KL_HOST" "jq -r --arg k '$key' '.[\$k] // \"MISSING\"' '$cmc'" 2>/dev/null || echo MISSING)"
    [[ "$av" != "MISSING" && "$cv" != "MISSING" ]] || {
      echo "✗ release-metadata 缺 $key 版本字段(active=$av candidate=$cv)。双 master 版本兼容矩阵要求显式声明,拒绝。" >&2; return 1; }
    if _capmatrix_version_compat "$key" "$av" "$cv"; then
      echo "  ✓ $key 兼容(active=$av candidate=$cv$([[ "$av" != "$cv" ]] && echo ',经 OC_CAPMATRIX_COMPAT'))"
    else
      echo "✗ $key 不兼容(active=$av candidate=$cv;既不相等也不在 OC_CAPMATRIX_COMPAT 兼容表)。双 master 同容器 bridge 帧/runtime API 不兼容,拒绝 canary。" >&2; return 1
    fi
  done
  # ④ sw.js 门(MAJOR 6):两边同有(字节同)/ 两边同无 = 通过;一有一无 = 拒绝。
  local swa="$active_rel/packages/web-react/dist/sw.js" swb="$candidate_rel/packages/web-react/dist/sw.js"
  local swa_ex swb_ex
  ssh "$KL_HOST" "test -f '$swa'" && swa_ex=1 || swa_ex=0
  ssh "$KL_HOST" "test -f '$swb'" && swb_ex=1 || swb_ex=0
  if [[ "$swa_ex" == 1 && "$swb_ex" == 1 ]]; then
    ssh "$KL_HOST" "cmp -s '$swa' '$swb'" \
      || { echo "✗ active/candidate 的 sw.js 字节不一致 —— SW 是 origin-global release-neutral 资产(RFC §2 R3 M2),SW 变更须走协调全量发布,不随 cohort 灰度。拒绝 canary。" >&2; return 1; }
    echo "  ✓ sw.js 两边都有且字节一致"
  elif [[ "$swa_ex" == 0 && "$swb_ex" == 0 ]]; then
    echo "  ✓ sw.js 两边都无(无 Service Worker,合法)"
  else
    echo "✗ sw.js 一有一无(active 存在=$swa_ex / candidate 存在=$swb_ex)—— 新增/移除 SW = origin-global 行为变更,必须走协调全量发布而非 cohort 灰度。拒绝 canary。" >&2; return 1
  fi
  echo "  ✓ capability matrix 通过"
  # 只有在**没有**声明兼容表的情况下真跑通过(= 所有版本字段本来就相等)才销账。
  [[ -n "${OC_CAPMATRIX_COMPAT:-}" ]] || clear_gate_waiver capmatrix-compat
}

# 同步某 release 的 dist/assets → 共享 union 池(加法式)+ 14 天 GC(保护双在役+回滚代;RFC §2)。
# 现行 build_and_sync_dist 的加法+14d GC 语义在此对 union 池复用;per-slot 根文件(index/manifest/sw)
# 仍留在各 release 目录,由各 slot master 直服 → active/candidate 用户各拿本 lane 前端。
sync_assets_to_pool() {
  local reldir="$1"
  echo "── 同步 assets → union 池 $V5_ASSETS_POOL/assets(加法,无 --delete)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] mkdir -p $V5_ASSETS_POOL/assets; rsync -a --exclude='*.map'(加法) $reldir/packages/web-react/dist/assets/ → 池"
  else
    # MAJOR 2:去 || true —— assets 未就位 = 前端 chunk 404,rsync 失败即**中止 lane**(fail-loud),
    # 绝不"绿灯放行 chunk 缺失"。(reldir 无 assets 目录=旧 release,内部 if 跳过,非失败。)
    # --exclude='*.map':sourcemap 绝不进公网直服池(2026-07-26 安全整改第三层)。
    # 实测事故:/assets/main-*.js.map 公网 200、901KB、含 72 个源文件完整 sourcesContent。
    # .map 仍留在 release 目录(本机栈帧还原/排障要用),只是不 ship 到 Caddy 直服的池子。
    # 另两层:vite `sourcemap:'hidden'`(不写 sourceMappingURL 指针)、
    # v5-caddy-apply.sh 的 `@sourcemap → 404`(兜住池里的历史残留)。
    if ! ssh "$KL_HOST" "set -e
      mkdir -p '$V5_ASSETS_POOL/assets'
      if [ -d '$reldir/packages/web-react/dist/assets' ]; then
        rsync -a --exclude='*.map' '$reldir/packages/web-react/dist/assets/' '$V5_ASSETS_POOL/assets/'
      fi" 2>&1 | sed 's/^/  /'; then
      echo "✗ assets 同步到 union 池失败(远端 rsync/ssh 错误)—— 前端 chunk 未就位,中止 lane。" >&2
      return 1
    fi
  fi
  gc_assets_pool "$reldir"
}

# gc_assets_pool / caddy_render_reload / init_candidate_slot / _egress_health / _egress_num_or_die /
# egress_gate_prelude / vip_control_gate 由 scripts/lib/v5-commercial-bluegreen-stage.sh 提供。
EGR_START_STARTID=""; EGR_START_ENQ=""; EGR_START_SENT=""; EGR_START_EXP=""; EGR_START_OVF=""
# finalize 计数守恒终判(交接窗后)。
egress_gate_conservation() {
  echo "── egress 计数守恒终判:startId 未变 ∧ pendingEnd=0 ∧ enqueuedΔ==sentΔ ∧ expired/overflowΔ=0 ──"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 差分校验守恒"; return 0; fi
  [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 && -z "$EGR_START_STARTID" ]] && { echo "  ⚠ 已跳过 egress 门槛"; return 0; }
  local eh; eh="$(_egress_health)"; echo "  egress-health(end): $eh"
  [[ -n "$eh" ]] || { echo "✗ egress 无响应" >&2; return 1; }
  local sid pend enq sent exp ovf
  sid="$(jq -r '.processStartId // "NA"' <<<"$eh")"; pend="$(jq -r '.pendingCostEvents // "NA"' <<<"$eh")"
  enq="$(jq -r '.enqueuedTotal // "NA"' <<<"$eh")"; sent="$(jq -r '.sentTotal // "NA"' <<<"$eh")"
  exp="$(jq -r '.expiredDropsTotal // "NA"' <<<"$eh")"; ovf="$(jq -r '.overflowDropsTotal // "NA"' <<<"$eh")"
  # BLOCKER 5③:终判前严格数字校验(防 NA 落进 $((...)) 被当 0 算出假守恒)。
  _egress_num_or_die "$pend" pendingCostEvents || return 1
  _egress_num_or_die "$enq" enqueuedTotal || return 1
  _egress_num_or_die "$sent" sentTotal || return 1
  _egress_num_or_die "$exp" expiredDropsTotal || return 1
  _egress_num_or_die "$ovf" overflowDropsTotal || return 1
  [[ "$sid" == "$EGR_START_STARTID" ]] || { echo "✗ egress processStartId 变化($EGR_START_STARTID→$sid):中途重启计数归零假绿,进人工核对" >&2; return 1; }
  [[ "$pend" == "0" ]] || { echo "✗ egress pendingEnd=$pend≠0" >&2; return 1; }
  [[ $((enq-EGR_START_ENQ)) -eq $((sent-EGR_START_SENT)) ]] || { echo "✗ enqueuedΔ=$((enq-EGR_START_ENQ)) ≠ sentΔ=$((sent-EGR_START_SENT))(交接窗有事件未送达)" >&2; return 1; }
  [[ "$exp" == "$EGR_START_EXP" && "$ovf" == "$EGR_START_OVF" ]] || { echo "✗ expired/overflow 增长(exp $EGR_START_EXP→$exp / ovf $EGR_START_OVF→$ovf)" >&2; return 1; }
  echo "  ✓ egress 计数守恒"
  # 计费守恒门在**没有豁免**的情况下真跑通过 → 销账(带着 OC_FINALIZE_SKIP_EGRESS_GATE 跑出来的
  # 「通过」不算数:门里有多处 || 放行分支,那不是证据)。
  [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 ]] || clear_gate_waiver finalize-egress-gate
}

# ═════════ lane: --canary ═════════
assert_emergency_source_provenance() {
  [[ -n "$EMERGENCY_INCIDENT" ]] || return 0
  local head remote_refs
  head="$(git rev-parse HEAD)"
  [[ "$BR" == "feat/v5-aurora-rewrite" ]] \
    || { echo "✗ emergency lane 只允许 canonical feat/v5-aurora-rewrite" >&2; return 1; }
  [[ "$head" == "$EMERGENCY_COMMIT" ]] \
    || { echo "✗ emergency exact commit != canonical HEAD($EMERGENCY_COMMIT != $head)" >&2; return 1; }
  [[ -z "$(git status --porcelain)" ]] \
    || { echo "✗ emergency canonical 必须 clean" >&2; return 1; }
  remote_refs="$(env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
    git ls-remote --heads origin 2>/dev/null || true)"
  grep -Eq "^${EMERGENCY_COMMIT}[[:space:]]+refs/heads/" <<<"$remote_refs" \
    || { echo "✗ emergency commit 未证明已 push 到 origin 任一 task branch" >&2; return 1; }
  [[ "$MUTATION_LEASE_BYPASSED" != 1 && -n "$MUTATION_DEPLOY_ID" && -n "$MUTATION_HOLDER_IDENTITY" ]] \
    || { echo "✗ emergency lane 禁止 mutation lease 旁路，且必须取得 fencing identity" >&2; return 1; }
  echo "  ✓ emergency provenance:canonical clean/exact HEAD/remote branch/mutation holder"
}

record_emergency_authorization() {
  [[ -n "$EMERGENCY_INCIDENT" ]] || return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] independently record dx emergency approval bound to exact commit"; return 0; }
  assert_emergency_source_provenance || return 1
  local evidence_hash authorized evidence_uid evidence_mode
  evidence_uid="$(stat -c '%u' "$EMERGENCY_APPROVAL_EVIDENCE" 2>/dev/null || true)"
  evidence_mode="$(stat -c '%a' "$EMERGENCY_APPROVAL_EVIDENCE" 2>/dev/null || true)"
  [[ "$evidence_uid" == 0 && "$evidence_mode" =~ ^[46]00$ ]] \
    || { echo "✗ emergency approval evidence 必须 root-owned 且 group/other 无权限(0400/0600)" >&2; return 1; }
  node - "$EMERGENCY_APPROVAL_EVIDENCE" "$EMERGENCY_INCIDENT" "$EMERGENCY_COMMIT" "$EMERGENCY_APPROVAL" <<'NODE'
const fs=require('node:fs');
const [path,incident,commit,approvalRef]=process.argv.slice(2);
const j=JSON.parse(fs.readFileSync(path,'utf8'));
if (j.schema!==1 || j.approver!=='dx' || j.decision!=='APPROVE_P0_CONTAINMENT' ||
    j.ongoingRealUserFinancialOrSecurityHarm!==true || j.smallestContainmentFirst!==true ||
    j.incidentId!==incident || j.exactCommit!==commit || j.approvalRef!==approvalRef ||
    typeof j.approvedAt!=='string' || !Number.isFinite(Date.parse(j.approvedAt))) {
  throw new Error('approval evidence must bind dx + ongoing harm + smallest containment + incident/commit/ref');
}
NODE
  evidence_hash="$(sha256sum "$EMERGENCY_APPROVAL_EVIDENCE" | awk '{print $1}')" || return 1
  authorized="$(ds_exec <<SQL
WITH admin AS (
  SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1
), ins AS (
  INSERT INTO emergency_containment_authorizations(
    incident_id,approval_ref,exact_commit,approval_evidence_sha256,authorized_by
  )
  SELECT '$(ds_lit "$EMERGENCY_INCIDENT")','$(ds_lit "$EMERGENCY_APPROVAL")','$EMERGENCY_COMMIT',
         '$evidence_hash',admin.id FROM admin
  ON CONFLICT (incident_id) DO NOTHING
  RETURNING authorized_by
), audited AS (
  INSERT INTO admin_audit(admin_id,action,target,before,after)
  SELECT authorized_by,'emergency_containment.authorize','incident:$(ds_lit "$EMERGENCY_INCIDENT")',NULL,
         jsonb_build_object('incident_id','$(ds_lit "$EMERGENCY_INCIDENT")','exact_commit','$EMERGENCY_COMMIT',
                            'approval_ref','$(ds_lit "$EMERGENCY_APPROVAL")','evidence_sha256','$evidence_hash')
    FROM ins RETURNING 1
)
SELECT count(*) FROM (
  SELECT 1 FROM ins
  UNION ALL
  SELECT 1 FROM emergency_containment_authorizations
   WHERE incident_id='$(ds_lit "$EMERGENCY_INCIDENT")' AND status='authorized'
     AND approval_ref='$(ds_lit "$EMERGENCY_APPROVAL")' AND exact_commit='$EMERGENCY_COMMIT'
     AND approval_evidence_sha256='$evidence_hash'
) matched;
SQL
)" || return 1
  [[ "$authorized" == 1 ]] \
    || { echo "✗ emergency pre-authorization 与 incident/approval/commit/evidence 不一致" >&2; return 1; }
  echo "✓ emergency pre-authorization recorded:$EMERGENCY_INCIDENT evidence=$evidence_hash"
}

consume_emergency_authorization() {
  [[ -n "$EMERGENCY_INCIDENT" ]] || return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] consume pre-existing one-shot emergency authorization into durable debt"; return 0; }
  assert_emergency_source_provenance || return 1
  local nonce nonce_hash authorized
  nonce="$(openssl rand -hex 32)"; nonce_hash="$(printf '%s' "$nonce" | sha256sum | awk '{print $1}')"
  ds_exec <<SQL >/dev/null
WITH consumed AS (
  UPDATE emergency_containment_authorizations
     SET status='consumed',consumed_at=NOW(),consumed_deploy_id='$MUTATION_DEPLOY_ID',
         consumed_holder_identity='$(ds_lit "$MUTATION_HOLDER_IDENTITY")'
   WHERE incident_id='$(ds_lit "$EMERGENCY_INCIDENT")' AND status='authorized'
     AND approval_ref='$(ds_lit "$EMERGENCY_APPROVAL")' AND exact_commit='$EMERGENCY_COMMIT'
   RETURNING *
)
INSERT INTO emergency_containment_debts(
  incident_id,approval_ref,exact_commit,approval_evidence_sha256,
  deploy_id,holder_identity,authorization_nonce_hash
)
SELECT incident_id,approval_ref,exact_commit,approval_evidence_sha256,
       '$MUTATION_DEPLOY_ID','$(ds_lit "$MUTATION_HOLDER_IDENTITY")','$nonce_hash'
  FROM consumed
ON CONFLICT (incident_id) DO NOTHING;
SQL
  authorized="$(ds_exec <<SQL
SELECT count(*)
  FROM emergency_containment_authorizations a
  JOIN emergency_containment_debts d USING(incident_id)
 WHERE a.incident_id='$(ds_lit "$EMERGENCY_INCIDENT")' AND a.status='consumed' AND d.status='open'
   AND a.approval_ref='$(ds_lit "$EMERGENCY_APPROVAL")' AND a.exact_commit='$EMERGENCY_COMMIT'
   AND d.approval_ref=a.approval_ref AND d.exact_commit=a.exact_commit
   AND d.approval_evidence_sha256=a.approval_evidence_sha256;
SQL
)"
  [[ "$authorized" == 1 ]] \
    || { echo "✗ 缺少独立预授权，或 authorization/debt 与 incident/approval/commit 不一致" >&2; return 1; }
  echo "  ✓ pre-authorized emergency durably consumed/resumed:$EMERGENCY_INCIDENT deploy_id=$MUTATION_DEPLOY_ID"
}

bind_emergency_candidate_release() {
  local release="$1"
  [[ -n "$EMERGENCY_INCIDENT" ]] || return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] bind emergency debt → $release"; return 0; }
  ds_exec <<SQL >/dev/null
UPDATE emergency_containment_debts
   SET candidate_release='$(ds_lit "$release")'
 WHERE incident_id='$(ds_lit "$EMERGENCY_INCIDENT")' AND status='open'
   AND exact_commit='$EMERGENCY_COMMIT' AND approval_ref='$(ds_lit "$EMERGENCY_APPROVAL")'
   AND candidate_release IS NULL;
SQL
  local bound
  bound="$(ds_exec <<SQL
SELECT count(*) FROM emergency_containment_debts
 WHERE incident_id='$(ds_lit "$EMERGENCY_INCIDENT")' AND status='open'
   AND exact_commit='$EMERGENCY_COMMIT' AND approval_ref='$(ds_lit "$EMERGENCY_APPROVAL")'
   AND candidate_release='$(ds_lit "$release")';
SQL
)"
  [[ "$bound" == 1 ]] || { echo "✗ emergency debt 未绑定 exact candidate release" >&2; return 1; }
}

assert_emergency_debt_gate() {
  [[ "$DRY" == 1 ]] && return 0
  local open_id
  open_id="$(ds_exec <<'SQL'
SELECT coalesce((SELECT incident_id FROM emergency_containment_debts WHERE status='open'),'');
SQL
)"
  if [[ -z "$open_id" ]]; then
    [[ "$MODE" != finalize || -z "$EMERGENCY_INCIDENT" ]] \
      || { echo "✗ emergency finalize 缺 durable open debt" >&2; return 1; }
    return 0
  fi
  case "$MODE" in
    abort|rollback|recover|hide-luna) return 0 ;;
    close-emergency-debt)
      [[ "$open_id" == "$EMERGENCY_CLOSE_INCIDENT" ]] \
        || { echo "✗ open debt=$open_id，不允许关闭其它 incident" >&2; return 1; }
      return 0 ;;
    canary|finalize)
      [[ -n "$EMERGENCY_INCIDENT" && "$open_id" == "$EMERGENCY_INCIDENT" ]] \
        || { echo "✗ open emergency debt=$open_id；非同一 emergency lane 禁止发布" >&2; return 1; }
      return 0 ;;
    *) echo "✗ open emergency containment debt=$open_id；补测试/Codex/CI/protected merge 并关闭前，所有非恢复生产变更被阻断" >&2; return 1 ;;
  esac
}

assert_emergency_finalize_authorized() {
  [[ -n "$EMERGENCY_INCIDENT" ]] || return 1
  local ok
  ok="$(ds_exec <<SQL
SELECT count(*)
  FROM emergency_containment_debts d
  JOIN emergency_containment_authorizations a USING(incident_id)
 WHERE d.incident_id='$(ds_lit "$EMERGENCY_INCIDENT")' AND d.status='open' AND a.status='consumed'
   AND d.approval_ref='$(ds_lit "$EMERGENCY_APPROVAL")' AND d.exact_commit='$EMERGENCY_COMMIT'
   AND d.candidate_release='$(ds_lit "$DS_candidate_release")'
   AND d.approval_ref=a.approval_ref AND d.exact_commit=a.exact_commit
   AND d.approval_evidence_sha256=a.approval_evidence_sha256;
SQL
)"
  [[ "$ok" == 1 ]] || { echo "✗ emergency finalize authorization 与 durable debt/candidate 不一致" >&2; return 1; }
}

VERIFICATION_RUN_ID=""
VERIFICATION_SESSION_PREFIX=""
create_release_verification_run() {
  local release="$1" generation="$2" prefix row
  prefix="e2e-$(openssl rand -hex 12)-"
  row="$(ds_exec <<SQL
WITH eval_user AS (
  SELECT id FROM users WHERE email='v5-evals@claudeai.chat' AND credits > 0
), ready AS (
  SELECT (SELECT count(*) FROM eval_user)=1
     AND EXISTS (SELECT 1 FROM model_catalog WHERE model_id='gpt-5.6-luna' AND state='active'
                  AND engine='codex' AND provider_id='codex')
     AND EXISTS (SELECT 1 FROM model_pricing WHERE model_id='gpt-5.6-luna'
                  AND enabled IS TRUE AND visibility IN ('hidden','public'))
     AND (SELECT count(*) FROM model_pricing p,eval_user u
           WHERE p.model_id IN ('gpt-5.6-luna','deepseek-v4-flash') AND p.enabled IS TRUE
             AND (p.visibility='public' OR EXISTS (
               SELECT 1 FROM model_visibility_grants g
                WHERE g.user_id=u.id AND g.model_id=p.model_id
             )))=2 AS ok
), ins AS (
  INSERT INTO verification_runs(
    token_hash,user_id,session_prefix,allowed_models,expected_release,
    expected_generation,approval_ref,expires_at
  )
  SELECT encode(public.digest(convert_to('$prefix','UTF8'),'sha256'),'hex'),u.id,'$prefix',
         ARRAY['deepseek-v4-flash','gpt-5.6-luna']::text[],
         '$(ds_lit "$release")',$generation,'deploy:$(ds_lit "$OP")',NOW()+INTERVAL '90 minutes'
    FROM eval_user u,ready r WHERE r.ok
  RETURNING id::text,session_prefix
)
SELECT id || '|' || session_prefix FROM ins;
SQL
)" || return 1
  [[ -n "$row" ]] || {
    echo "✗ v5-evals/Luna activation/two accessible models/positive precheck balance 不完整" >&2
    return 1
  }
  IFS='|' read -r VERIFICATION_RUN_ID VERIFICATION_SESSION_PREFIX <<<"$row"
  [[ "$VERIFICATION_RUN_ID" =~ ^[0-9a-f-]{36}$ && "$VERIFICATION_SESSION_PREFIX" =~ ^e2e-[a-z0-9]+-$ ]] \
    || { echo "✗ verification run identity 非法:$row" >&2; return 1; }
  echo "  ✓ verification run=$VERIFICATION_RUN_ID prefix=$VERIFICATION_SESSION_PREFIX"
}

close_release_verification_run() {
  local status="$1"
  [[ -n "$VERIFICATION_RUN_ID" ]] || return 0
  ds_exec <<SQL >/dev/null
UPDATE verification_runs SET status='$status',closed_at=NOW()
 WHERE id='$VERIFICATION_RUN_ID' AND status='active';
SQL
}

current_egress_release() {
  egress_running_cwd
}

# ── egress surface gate(2026-09-04 INC:cursor 子 agent 409 VERIFICATION_SPONSORSHIP_CONFLICT)──
# egress 独立指针不随 A/B 翻转,只有 --egress 才切。8/26→9/4 三次 --with-dist 都没带 --egress,
# master 已含 authority_turn_dispatches 写入(0dea03d3b)而 egress 仍是 8/26 旧代码(缺 d70acbdff),
# 半套修复组合出 100% 409。本门在 lease 外只读比对「egress 当前运行 release 的 sourceCommit ..
# 本次发布源 commit」在 egress 面文件上的 diff:有差异而未带 --egress → fail-loud。
# 面的口径与 --egress 参数注释一致(anthropicProxy / http/proxy / 账号池 / 计费 / egress/*),
# 排除测试文件;故意不把 db/config/logging 这类全局依赖算进来,否则每次都要 --egress,解耦就没意义。
EGRESS_SURFACE_PATHSPECS=(
  'packages/commercial/src/egress'
  'packages/commercial/src/http/proxy'
  'packages/commercial/src/http/anthropicProxy.ts'
  'packages/commercial/src/http/internalCostEvent.ts'
  'packages/commercial/src/account-pool'
  'packages/commercial/src/billing'
  ':(exclude,glob)**/__tests__/**'
  ':(exclude,glob)**/*.test.ts'
  ':(exclude,glob)**/*.integ.test.ts'
)

egress_release_source_commit() { # <release-dir> → 40-hex(strong .complete)或 VERSION.json 短 sha 解析
  local reldir="$1" sha
  [[ -n "$reldir" ]] || return 1
  # </dev/null:ssh 会吞掉调用方 stdin(source-only harness / bash -s 场景下会截断后续脚本)。
  sha="$(ssh "$KL_HOST" "jq -er '.sourceCommit // empty' '$reldir/.complete' 2>/dev/null || jq -er '.commit // empty' '$reldir/VERSION.json' 2>/dev/null" </dev/null 2>/dev/null || true)"
  [[ -n "$sha" ]] || return 1
  git -C "$REPO_ROOT" rev-parse --verify --quiet "${sha}^{commit}" 2>/dev/null
}

assert_egress_surface_covered() { # MODE=deploy 或 --stage=prewarm 且未带 --egress 时必须检查
  [[ ( "$MODE" == "deploy" || "$DEPLOY_STAGE" == "prewarm" ) && "$RESTART_EGRESS" != 1 ]] || return 0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] egress surface gate:比对 egress 运行 release..发布源 commit 在 ${EGRESS_SURFACE_PATHSPECS[0]} 等面上的 diff"
    return 0
  fi
  local current egress_sha target_sha changed
  current="$(current_egress_release </dev/null)"
  [[ -n "$current" ]] || {
    echo "✗ egress surface gate:读不到 $V5_EGRESS_UNIT 运行中的 release cwd(unit 未起?)。egress 面无法判定,fail-closed" >&2
    return 1
  }
  egress_sha="$(egress_release_source_commit "$current")" || {
    echo "✗ egress surface gate:egress release $current 的 sourceCommit 缺失或本地不可达;无法判定是否需要 --egress" >&2
    return 1
  }
  target_sha="$(resolve_release_source_commit)" || return 1
  changed="$(git -C "$REPO_ROOT" diff --name-only "$egress_sha" "$target_sha" -- "${EGRESS_SURFACE_PATHSPECS[@]}" 2>/dev/null)" || {
    echo "✗ egress surface gate:git diff $egress_sha..$target_sha 失败" >&2
    return 1
  }
  if [[ -z "$changed" ]]; then
    echo "  ✓ egress surface gate:egress 运行 ${egress_sha:0:9}..发布源 ${target_sha:0:9} 在 egress 面无变更,可不带 --egress"
    return 0
  fi
  if [[ "${OC_V5_SKIP_EGRESS_SURFACE_GATE:-0}" == 1 ]]; then
    echo "  ⚠ egress surface gate:egress 面有变更但 OC_V5_SKIP_EGRESS_SURFACE_GATE=1 放行(egress 将继续跑 ${egress_sha:0:9}):" >&2
    printf '     · %s\n' $changed >&2
    return 0
  fi
  {
    echo "✗ egress surface gate:egress 仍运行 ${egress_sha:0:9}($current),本次发布 ${target_sha:0:9} 在 egress 面改了以下文件却未带 --egress:"
    printf '     · %s\n' $changed
    echo "   master 与 egress 版本错位会把只修了一半的 proxy/计费逻辑推上线(参见 2026-09-04 cursor 子 agent 409)。"
    echo "   改用:deploy-v5.sh --with-dist --egress(同 SHA,egress SIGTERM drain 重启)。"
    echo "   确认 egress 面变更本次不需要一起上时(极少),OC_V5_SKIP_EGRESS_SURFACE_GATE=1 显式放行。"
  } >&2
  return 1
}

begin_candidate_egress_transition() { # <candidate-release> <generation>
  local release="$1" generation="$2" predecessor current
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] test candidate egress then restore exact predecessor"; return 0; }
  predecessor="$CAPTURED_EGRESS_PREDECESSOR"
  current="$(current_egress_release)"
  [[ -n "$predecessor" && "$current" == "$predecessor" ]] \
    || { echo "✗ candidate egress predecessor drift(expected=$predecessor actual=${current:-<none>})" >&2; return 1; }
  assert_release_marker "$predecessor" egress || return 1
  ds_exec <<SQL >/dev/null
INSERT INTO release_egress_transitions(release_id,generation,predecessor_release,status)
VALUES ('$(ds_lit "$release")',$generation,'$(ds_lit "$predecessor")','testing');
SQL
  if ! activate_egress_release "$release" "$predecessor"; then
    ds_exec <<SQL >/dev/null
UPDATE release_egress_transitions SET status='rolled_back'
 WHERE release_id='$(ds_lit "$release")' AND generation=$generation AND status='testing';
SQL
    return 1
  fi
  echo "  ✓ candidate tests are now using egress=$release (predecessor durably pinned)"
}

complete_candidate_egress_transition() { # <candidate-release> <generation>
  local release="$1" generation="$2" predecessor count
  [[ "$DRY" == 1 ]] && return 0
  predecessor="$(ds_exec <<SQL
SELECT predecessor_release FROM release_egress_transitions
 WHERE release_id='$(ds_lit "$release")' AND generation=$generation AND status='testing';
SQL
)"
  [[ -n "$predecessor" ]] || { echo "✗ candidate egress testing row missing" >&2; return 1; }
  activate_egress_release "$predecessor" "$release" || return 1
  count="$(ds_exec <<SQL
WITH changed AS (
  UPDATE release_egress_transitions SET status='ready',ready_at=NOW()
   WHERE release_id='$(ds_lit "$release")' AND generation=$generation AND status='testing'
   RETURNING 1
) SELECT count(*) FROM changed;
SQL
)"
  [[ "$count" == 1 ]] || { echo "✗ candidate egress ready CAS failed" >&2; return 1; }
  echo "  ✓ egress restored to predecessor; exact candidate transition is ready for post-finalize activation"
}

reconcile_testing_egress_transition() { # <generation>
  local generation="$1" row release predecessor current count
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] reconcile testing egress → exact predecessor + ready"; return 0; }
  row="$(ds_exec <<SQL
SELECT release_id || '|' || predecessor_release FROM release_egress_transitions
 WHERE generation=$generation AND status='testing';
SQL
)" || return 1
  [[ -n "$row" ]] || return 0
  IFS='|' read -r release predecessor <<<"$row"
  current="$(current_egress_release)"
  if [[ "$current" == "$release" ]]; then
    activate_egress_release "$predecessor" "$release" || return 1
  elif [[ "$current" != "$predecessor" ]]; then
    echo "✗ testing egress cwd 无法裁决(expected candidate=$release or predecessor=$predecessor actual=${current:-<none>})" >&2
    return 1
  fi
  count="$(ds_exec <<SQL
WITH changed AS (
  UPDATE release_egress_transitions SET status='ready',ready_at=NOW()
   WHERE release_id='$(ds_lit "$release")' AND generation=$generation AND status='testing'
   RETURNING 1
) SELECT count(*) FROM changed;
SQL
)" || return 1
  [[ "$count" == 1 ]] || { echo "✗ testing egress → ready CAS failed" >&2; return 1; }
  echo "  ✓ crash-safe egress reconcile:predecessor restored, transition ready generation=$generation"
}

rollback_egress_transition_for_generation() { # <generation>
  local generation="$1" row release predecessor current count
  [[ "$DRY" == 1 ]] && return 0
  row="$(ds_exec <<SQL
SELECT release_id || '|' || predecessor_release FROM release_egress_transitions
 WHERE generation=$generation AND status IN ('testing','ready');
SQL
)"
  [[ -n "$row" ]] || return 0
  IFS='|' read -r release predecessor <<<"$row"
  current="$(current_egress_release)"
  if [[ "$current" == "$release" ]]; then
    activate_egress_release "$predecessor" "$release" || return 1
  elif [[ "$current" != "$predecessor" ]]; then
    echo "✗ abort 后 egress cwd 无法裁决(expected target=$release or predecessor=$predecessor actual=${current:-<none>})" >&2
    return 1
  fi
  count="$(ds_exec <<SQL
WITH changed AS (
  UPDATE release_egress_transitions SET status='rolled_back',activated_at=NULL
   WHERE generation=$generation AND status IN ('testing','ready') RETURNING 1
) SELECT count(*) FROM changed;
SQL
)"
  [[ "$count" == 1 ]] || { echo "✗ egress rollback transition CAS failed" >&2; return 1; }
  echo "  ✓ egress transition rolled back to exact predecessor=$predecessor"
}

finalize_ready_egress_transition() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] activate ready egress transition after stable master commit"; return 0; }
  ds_snapshot
  [[ "$DS_phase" == stable ]] || return 0
  # finalize step7 has already changed the active slot/release, but this shell
  # still carries the pre-finalize ACTIVE_STATE_* cache. Refresh it before any
  # post-commit failure can call rollback, and before smoke chooses a port.
  ACTIVE_STATE_LOADED=0
  if strict_egress_required; then
    # Step 7 is already committed. A recovery may seal evidence only; it
    # must not replay the flip or enter the in-place legacy rollback.
    resolve_active_lane || return 1
    assert_release_required_migrations "$DS_active_release" || return 1
    strict_egress_commit "$DS_active_release" "$DS_generation" || return 1
    verify_public_surface recover || return 1
    return 0
  fi
  if ! resolve_active_lane; then
    echo "✗ stable handoff active lane refresh failed；第一动作=官方 rollback" >&2
    rollback || return 1
    return 1
  fi
  if ! assert_release_required_migrations "$DS_active_release"; then
    echo "✗ stable active release migration contract failed；第一动作=官方 rollback" >&2
    rollback || return 1
    return 1
  fi
  local row release predecessor current count transition_generation="$DS_generation"
  row="$(ds_exec <<SQL
SELECT release_id || '|' || predecessor_release FROM release_egress_transitions
 WHERE release_id='$(ds_lit "$DS_active_release")' AND generation=$transition_generation AND status='ready';
SQL
)"
  [[ -n "$row" ]] || return 0
  IFS='|' read -r release predecessor <<<"$row"
  current="$(current_egress_release)"
  if [[ "$current" == "$predecessor" ]]; then
    if ! activate_egress_release "$release" "$predecessor"; then
      echo "✗ stable release egress activation failed；第一动作=官方 rollback" >&2
      rollback
      ds_exec <<SQL >/dev/null
UPDATE release_egress_transitions SET status='rolled_back',activated_at=NULL
 WHERE release_id='$(ds_lit "$release")' AND generation=$transition_generation AND status='ready';
SQL
      return 1
    fi
  elif [[ "$current" != "$release" ]]; then
    echo "✗ stable egress handoff cwd unknown；第一动作=官方 rollback" >&2
    rollback
    return 1
  fi
  count="$(ds_exec <<SQL
WITH changed AS (
  UPDATE release_egress_transitions SET status='active',activated_at=NOW()
   WHERE release_id='$(ds_lit "$release")' AND generation=$transition_generation AND status='ready'
   RETURNING 1
) SELECT count(*) FROM changed;
SQL
)"
  if [[ "$count" != 1 ]]; then
    echo "✗ egress activation evidence CAS failed；第一动作=官方 rollback，随后恢复 egress predecessor" >&2
    rollback || return 1
    activate_egress_release "$predecessor" "$release" || return 1
    ds_exec <<SQL >/dev/null
UPDATE release_egress_transitions SET status='rolled_back',activated_at=NULL
 WHERE release_id='$(ds_lit "$release")' AND generation=$transition_generation AND status='ready';
SQL
    return 1
  fi
  smoke "$ACTIVE_PORT" || {
    echo "✗ egress handoff 后 smoke failed；第一动作=官方 rollback，随后恢复 egress predecessor" >&2
    rollback || return 1
    activate_egress_release "$predecessor" "$release" || return 1
    ds_exec <<SQL >/dev/null
UPDATE release_egress_transitions SET status='rolled_back',activated_at=NULL
 WHERE release_id='$(ds_lit "$release")' AND generation=$transition_generation AND status='active';
SQL
    return 1
  }
  echo "  ✓ stable master + egress activated from exact tested release=$release"
}

assert_v3_inactive() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] assert openclaude-v3 inactive"; return 0; }
  local state
  state="$(ssh "$KL_HOST" "systemctl is-active openclaude-v3 2>/dev/null || true")"
  [[ "$state" == inactive || "$state" == failed || "$state" == unknown || -z "$state" ]] \
    || { echo "✗ V3 必须 inactive，当前=$state" >&2; return 1; }
  echo "  ✓ V3 inactive"
}

verify_stable_predecessor_after_gate_failure() {
  local predecessor="$1" predecessor_runtime_tuple="$2" predecessor_egress="${3:-}" current_runtime_tuple current_egress
  ds_snapshot
  [[ "$DS_phase" == stable && "$DS_active_release" == "$predecessor" ]] \
    || { echo "✗ E2E failure abort 后未恢复 exact stable predecessor" >&2; return 1; }
  current_runtime_tuple="$(model_authority_runtime_tuple)" || return 1
  [[ "$current_runtime_tuple" == "$predecessor_runtime_tuple" ]] \
    || { echo "✗ gate failure abort 后 runtime tuple 未恢复 exact predecessor" >&2; return 1; }
  if [[ -n "$predecessor_egress" ]]; then
    current_egress="$(current_egress_release)"
    [[ "$current_egress" == "$predecessor_egress" ]] \
      || { echo "✗ gate failure abort 后 egress 未恢复 exact predecessor" >&2; return 1; }
  fi
  resolve_active_lane
  smoke "$ACTIVE_PORT" || return 1
  assert_v3_inactive || return 1
  echo "  ✓ abort 验收:stable predecessor/runtime health/real turn/V3 inactive"
}

assert_release_verification_evidence() {
  [[ "$DRY" == 1 ]] && return 0
  local count
  count="$(ds_exec <<SQL
SELECT count(*) FROM release_verification_evidence e
JOIN verification_runs r ON r.id=e.run_id
 WHERE e.release_id='$(ds_lit "$DS_candidate_release")' AND e.generation=$DS_generation
   AND e.model_matrix=ARRAY['deepseek-v4-flash','gpt-5.6-luna']::text[]
   AND r.status='closed';
SQL
)" || return 1
  [[ "$count" == 1 ]]
}

close_emergency_debt() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] validate protected merge/Codex/tests/CI evidence and close debt"; return 0; }
  local evidence local_head origin_head
  [[ "$BR" == feat/v5-aurora-rewrite && -z "$(git status --porcelain)" ]] \
    || { echo "✗ emergency debt 只能从 clean canonical branch 关闭" >&2; return 1; }
  env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy \
    git fetch origin feat/v5-aurora-rewrite || return 1
  evidence="$(node - "$CI_EVIDENCE_FILE" "$PROTECTED_MERGE_SHA" <<'NODE'
const fs=require('node:fs'); const p=process.argv[2]; const j=JSON.parse(fs.readFileSync(p,'utf8'));
if (j.schema!==1 || j.codexReview!=='PASS' || j.regressionTests!=='PASS' || j.ci!=='PASS' ||
    j.protectedBranch!=='feat/v5-aurora-rewrite' || j.commit!==process.argv[3] ||
    typeof j.ciUrl!=='string' || !/^https:\/\//.test(j.ciUrl)) {
  throw new Error('evidence must prove Codex PASS + regression PASS + CI PASS + protected branch URL');
}
process.stdout.write(JSON.stringify(j));
NODE
)" || return 1
  local_head="$(git rev-parse HEAD 2>/dev/null || true)"
  [[ "$local_head" == "$PROTECTED_MERGE_SHA" ]] \
    || { echo "✗ canonical HEAD($local_head) != protected merge sha($PROTECTED_MERGE_SHA)" >&2; return 1; }
  origin_head="$(git rev-parse origin/feat/v5-aurora-rewrite 2>/dev/null || true)"
  [[ "$origin_head" == "$PROTECTED_MERGE_SHA" ]] \
    || { echo "✗ origin protected branch head($origin_head) != protected merge sha($PROTECTED_MERGE_SHA)" >&2; return 1; }
  ds_exec <<SQL >/dev/null
UPDATE emergency_containment_debts
   SET status='closed',closed_at=NOW(),protected_merge_sha='$PROTECTED_MERGE_SHA',
       ci_evidence='$(ds_lit "$evidence")'::jsonb
 WHERE incident_id='$(ds_lit "$EMERGENCY_CLOSE_INCIDENT")' AND status='open';
SQL
  local closed
  closed="$(ds_exec <<SQL
SELECT count(*) FROM emergency_containment_debts
 WHERE incident_id='$(ds_lit "$EMERGENCY_CLOSE_INCIDENT")' AND status='closed'
   AND protected_merge_sha='$PROTECTED_MERGE_SHA';
SQL
)"
  [[ "$closed" == 1 ]] || { echo "✗ emergency debt closure CAS 未命中" >&2; return 1; }
  echo "✓ emergency debt closed:$EMERGENCY_CLOSE_INCIDENT protected=$PROTECTED_MERGE_SHA"
}

set_luna_visibility() { # public|hidden
  local visibility="$1" evidence_count=0
  [[ "$visibility" == public || "$visibility" == hidden ]] || return 2
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] set Luna visibility=$visibility with pricing.patch audit"; return 0; }
  ds_snapshot
  if [[ "$visibility" == public ]]; then
    ds_assert_phase stable
    evidence_count="$(ds_exec <<SQL
SELECT count(*) FROM release_verification_evidence e
JOIN verification_runs r ON r.id=e.run_id
 WHERE e.release_id='$(ds_lit "$DS_active_release")' AND e.generation=$DS_generation
   AND r.status='closed';
SQL
)"
    [[ "$evidence_count" == 1 ]] \
      || { echo "✗ Luna public 只允许 stable active exact release/generation 已有双模型证据后执行" >&2; return 1; }
  fi
  local changed
  changed="$(ds_exec <<SQL
WITH admin AS (
  SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1
), before_row AS (
  SELECT jsonb_build_object('visibility',visibility,'enabled',enabled) AS value
    FROM model_pricing WHERE model_id='gpt-5.6-luna'
), updated AS (
  UPDATE model_pricing SET visibility='$visibility',enabled=TRUE,lock_version=lock_version+1,updated_at=NOW()
   WHERE model_id='gpt-5.6-luna'
     AND EXISTS (SELECT 1 FROM admin)
     AND EXISTS (SELECT 1 FROM before_row)
     AND EXISTS (SELECT 1 FROM model_catalog WHERE model_id='gpt-5.6-luna' AND state='active'
                  AND engine='codex' AND provider_id='codex')
   RETURNING jsonb_build_object('visibility',visibility,'enabled',enabled) AS value
), audited AS (
  INSERT INTO admin_audit(admin_id,action,target,before,after)
  SELECT admin.id,'pricing.patch','model:gpt-5.6-luna',before_row.value,updated.value
    FROM admin,before_row,updated RETURNING 1
)
SELECT count(*) FROM audited;
SQL
)" || return 1
  [[ "$changed" == 1 ]] || { echo "✗ Luna visibility/audit transaction 未命中" >&2; return 1; }
  echo "✓ Luna visibility=$visibility（pricing trigger 已通知 master/egress caches）"
}

