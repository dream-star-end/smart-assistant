# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (07-activation-and-runtime.sh); do not execute directly.

# 自动回切的 lossless 能力门。candidate 一旦可能服务过 v2 写入，必须在任何
# deploy_state/symlink/unit 补偿之前证明旧 master 和**当前实际** runtime tuple 都兼容。
# 调用方持有 deploy lock，release metadata 不可变；同一次补偿只检查一次，避免状态已
# 回退后第二次瞬态探测失败而留下 state=old/runtime=new 的分裂现场。
assert_release_activation_compensation_compatible() {  # $1=old_release $2=candidate_release
  local old_release="$1" candidate_release="$2" image_id runtime_release
  require_mutation_lease_for_compensation "release-activation-compensation" || exit 86
  assert_web_storage_rollback_transition \
    "$old_release" "${ACTIVE_STATE_PREVIOUS_RELEASE:-}" "$old_release" \
    "release activation compensation" || {
    mark_deploy_recovery_required "browser storage rollback 地板拒绝旧 master:$old_release"
    return 1
  }
  if ! assert_lossless_runtime_batch_floor "$old_release"; then
    mark_deploy_recovery_required "lossless writer 已可能对外服务,runtime-event batch 地板拒绝旧 master:$old_release"
    return 1
  fi
  # The candidate may have accepted traffic as soon as restart was attempted.
  # If it is a v2 writer OR its capability probe failed, require the
  # compensation target unconditionally. Unknown must be armed: treating a
  # transient ssh/jq failure as "not capable" would fail open. A DB
  # "no finalized tape" probe would also race a concurrent first finalize.
  if lossless_release_may_have_served "$candidate_release"; then
    if ! assert_lossless_master_release_capability "$old_release"; then
      mark_deploy_recovery_required "lossless writer 已可能对外服务,禁止自动回切旧 master:$old_release"
      return 1
    fi
    image_id="$(remote_env_get OC_RUNTIME_IMAGE_ID)"
    runtime_release="$(remote_env_get OC_RUNTIME_RELEASE)"
    if ! assert_lossless_runtime_tuple_capability "$image_id" "$runtime_release"; then
      mark_deploy_recovery_required "lossless writer 已可能对外服务,禁止自动恢复无能力 runtime tuple"
      return 1
    fi
    echo "  ✓ 自动补偿目标 master/runtime 均具备 $LOSSLESS_TURN_TAPE_CAP(无条件检查,无首写竞态)。" >&2
  fi
  if ! prepare_direct_turn_timeline_activation "$old_release" "$candidate_release"; then
    mark_deploy_recovery_required "direct turn timeline prevents automatic compensation to old master:$old_release"
    return 1
  fi
}

# 仅供紧邻的已通过能力门的补偿路径调用：恢复旧 symlink/.prev-release 并 restart 旧 unit。
# 此函数故意不重新探测，见 assert_release_activation_compensation_compatible 的一次性检查说明。
restore_release_runtime_after_compatibility_guard() {  # $1=old_release $2=old_prev_file $3=reason
  local old_release="$1" old_prev_file="$2" reason="$3"
  local tmplink="$ACTIVE_SRC.rollback.$$"
  require_mutation_lease_for_compensation "release-runtime-rollback" || exit 86
  echo "⚠ 激活未提交($reason)→ 补偿恢复 slot=$ACTIVE_SLOT old=$old_release" >&2
  if ! ssh "$KL_HOST" "set -Eeuo pipefail
      rm -f '$tmplink'
      ln -s '$old_release' '$tmplink'
      mv -T '$tmplink' '$ACTIVE_SRC'
      if [ '$ACTIVE_SLOT' = A ]; then
        if [ -n '$old_prev_file' ]; then
          printf '%s\n' '$old_prev_file' > '$RELEASES_ROOT/.prev-release.tmp'
          mv -f '$RELEASES_ROOT/.prev-release.tmp' '$RELEASES_ROOT/.prev-release'
        else
          rm -f '$RELEASES_ROOT/.prev-release'
        fi
      fi
      systemctl restart '$ACTIVE_UNIT'"; then
    echo "FATAL:补偿失败！slot=$ACTIVE_SLOT symlink/unit 可能处于混合现场，停止并人工核查。" >&2
    return 1
  fi
  if ! smoke "$ACTIVE_PORT"; then
    echo "FATAL:旧 release 已回切但 smoke 未过，停止并人工核查 slot=$ACTIVE_SLOT。" >&2
    return 1
  fi
  echo "  ✓ 补偿完成:slot=$ACTIVE_SLOT 已恢复 $old_release" >&2
}

# restart/smoke 失败发生在 deploy_state 提交前：先过能力门，再恢复运行面。
restore_release_activation() {  # $1=old_release $2=old_prev_file $3=reason $4=candidate_release
  local old_release="$1" old_prev_file="$2" reason="$3" candidate_release="$4"
  assert_release_activation_compensation_compatible "$old_release" "$candidate_release" || return 1
  restore_release_runtime_after_compatibility_guard "$old_release" "$old_prev_file" "$reason"
}

# 状态提交回执丢失时做三态裁决，并把 state 收敛回提交前值。只有确认 original/reverted
# 才允许继续回切 symlink/unit；PG 不可读、竞争或其它状态一律 unknown，落人工恢复标记并
# 保持当前运行面不动，避免 state=new/runtime=old 的盲补偿分裂。
restore_release_state_if_committed() {  # $1=target
  local target="$1" status="" i status_sql
  require_mutation_lease_for_compensation "release-state-reconcile" || exit 86
  status_sql="$(ds_stable_release_status_sql "$ACTIVE_STATE_LOCK_VERSION" "$ACTIVE_SLOT" \
    "$ACTIVE_STATE_RELEASE" "$ACTIVE_STATE_PREVIOUS_RELEASE" "$target")"
  for i in 1 2 3; do
    status="$(ds_exec <<<"$status_sql" 2>/dev/null || true)"
    status="$(printf '%s' "$status" | tr -d '[:space:]')"
    [[ "$status" =~ ^(applied|original|reverted|unknown)$ ]] && break
    sleep 1
  done
  case "$status" in
    original|reverted)
      echo "  ✓ deploy_state 已确认处于提交前血缘(status=$status)，允许运行面补偿。" >&2
      return 0 ;;
    applied)
      # 只允许精确的 expect+1/target 血缘执行补偿 CAS；回执仍可能丢失，随后再次三态回读。
      ds_stable_release_revert "$((ACTIVE_STATE_LOCK_VERSION + 1))" "$ACTIVE_SLOT" "$target" \
        "$ACTIVE_STATE_RELEASE" "$ACTIVE_STATE_PREVIOUS_RELEASE" >/dev/null 2>&1 || true
      for i in 1 2 3; do
        status="$(ds_exec <<<"$status_sql" 2>/dev/null || true)"
        status="$(printf '%s' "$status" | tr -d '[:space:]')"
        [[ "$status" == original || "$status" == reverted ]] && {
          echo "  ✓ deploy_state 补偿确认完成(status=$status active=${ACTIVE_STATE_RELEASE:-NULL} previous=${ACTIVE_STATE_PREVIOUS_RELEASE:-NULL})" >&2
          return 0
        }
        sleep 1
      done ;;
  esac
  mark_deploy_recovery_required "release CAS 回执无法裁决/补偿未确认(target=$target status=${status:-unreadable})"
  return 1
}

# 原子激活 release:assets 先就位；随后 symlink→restart→健康门→deploy_state CAS。
# 任一步失败都回切旧 symlink/unit；状态 CAS 落空/PG 错误绝不再被吞成成功。
assert_commercial_flavor_on_target() {
  local candidate="$1"
  [[ -n "$candidate" ]] || { echo "✗ commercial flavor assertion missing candidate" >&2; return 1; }
  ssh "$KL_HOST" bash -s -- "$candidate" "$V5_ENV" <<'REMOTE'
set -euo pipefail
cand="$1"
env_file="$2"
helper="$cand/scripts/lib/assert-flavor.sh"
if [[ ! -f "$cand/flavor.manifest.json" && ! -f "$helper" ]]; then
  echo "[flavor-identity] cutover skip: legacy candidate" >&2
  exit 0
fi
if [[ ! -f "$helper" ]]; then
  echo "[flavor-identity] guarded candidate missing helper" >&2
  exit 1
fi
V5_ENV="$env_file" bash "$helper" cutover-commercial --root "$cand"
REMOTE
}

activate_release() {
  local reldir="$1" prev tmplink old_prev_file=""
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 校验+assets 先就位→翻转 $ACTIVE_SRC(slot=$ACTIVE_SLOT)→restart/smoke $ACTIVE_UNIT:$ACTIVE_PORT→严格 state CAS；任一步失败回切旧 release"
    return 0
  fi
  assert_commercial_flavor_on_target "$reldir" || return 1
  assert_release_marker "$reldir" || return 1
  assert_release_required_migrations "$reldir" || return 1
  assert_release_baseline_security "$reldir" || return 1
  # 割接后 capability 门:deploy/dist/rollback 的激活都经本函数,一处即覆盖全部激活/回滚路径。
  assert_release_capability_for_sessions_pg "$reldir"
  assert_lossless_turn_tape_floor "$reldir"
  # 模型权威兼容地板(步骤 5 后):同上,激活/回滚同一处收口。
  assert_model_authority_floor "$reldir"
  prev="$(bg_current_release "$ACTIVE_SRC")"
  [[ -n "$prev" ]] || { echo "✗ 无法解析 active slot 当前 release，拒绝激活。" >&2; return 1; }
  assert_web_storage_rollback_transition \
    "$prev" "${ACTIVE_STATE_PREVIOUS_RELEASE:-}" "$reldir" "release activation" || return 1
  assert_release_marker "$prev" || {
    echo "✗ 激活前无法证明 exact predecessor 可安全补偿:$prev" >&2; return 1;
  }
  [[ "$ACTIVE_SLOT" == A ]] && old_prev_file="$(ssh "$KL_HOST" "cat '$RELEASES_ROOT/.prev-release' 2>/dev/null || true")"
  # 前端资产先于任何 live 翻转就位；失败仅留下加法式孤儿资产，无运行态变化。
  sync_assets_to_pool "$reldir" || return 1
  # Ordinary deploy's direct path synchronizes assets here; recheck after that work.
  if [[ "${2:-}" == --wait-user-idle ]]; then
    commercial_wait_for_cutover_idle "$prev" || return $?
  fi
  prepare_direct_turn_timeline_activation "$reldir" "$prev" || return 1
  commercial_verify_and_renew_cutover_fence_if_active || return 1
  tmplink="$ACTIVE_SRC.newlink.$$"
  # A slot:同时写 .prev-release 文件(传统 lane 兼容兜底);B slot:rollback 权威在 deploy_state.previous_active_release,不写文件(不污染 A 的兜底)。
  local prev_file_cmd=""
  [[ "$ACTIVE_SLOT" == A ]] && prev_file_cmd="printf '%s\n' '$prev' > '$RELEASES_ROOT/.prev-release.tmp' && mv -f '$RELEASES_ROOT/.prev-release.tmp' '$RELEASES_ROOT/.prev-release';"
  # 翻转前先落 prev(原子);再翻转(ln -sfn 非原子,故临时链+mv -T)
  ssh "$KL_HOST" "set -Eeuo pipefail
    $prev_file_cmd
    rm -f '$tmplink'
    ln -s '$reldir' '$tmplink'
    mv -T '$tmplink' '$ACTIVE_SRC'" || { echo "✗ symlink 翻转失败(live 未改)" >&2; exit 1; }
  echo "  ✓ 原子翻转:$ACTIVE_SRC(slot=$ACTIVE_SLOT)→ $reldir(旧=$prev)"
  echo "── restart $ACTIVE_UNIT(仅 v5 active slot=$ACTIVE_SLOT,绝不碰 v3)──"
  if ! ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'"; then
    restore_release_activation "$prev" "$old_prev_file" "restart new failed" "$reldir" \
      || mark_deploy_recovery_required "新 release restart 失败且旧运行面补偿未确认(slot=$ACTIVE_SLOT)"
    return 1
  fi
  run "sleep 4"
  # B2:完整 smoke() 与 validation 链第一项重复。activate 只等 healthz 就绪再 ds_commit;
  # 调度器白名单 / egress 活体 / v3 隔离仍由 deploy/dist/rollback 自己的 smoke() 覆盖。
  # hotcfg saga 已是「核心 healthz 提交 + 事后 full smoke」形态。egress 翻转在 activate 之后,
  # 其活体门走 activate_egress_release + validation smoke,不依赖此处。
  if ! wait_for_master_healthz_ready "$ACTIVE_PORT"; then
    restore_release_activation "$prev" "$old_prev_file" "new release healthz not ready" "$reldir" \
      || mark_deploy_recovery_required "新 release healthz 未就绪且旧运行面补偿未确认(slot=$ACTIVE_SLOT)"
    return 1
  fi
  if ! ds_commit_active_release "$reldir"; then
    # PG 可能已经提交但 ACK 丢失。candidate 已对外服务过时，必须先证明旧栈兼容，
    # 再触碰 deploy_state；否则会留下 state=old/runtime=new 的权威分裂。
    if ! assert_release_activation_compensation_compatible "$prev" "$reldir"; then
      echo "FATAL:旧栈兼容性未证明，保持 deploy_state 与新运行面不动；禁止盲目补偿。" >&2
    elif restore_release_state_if_committed "$reldir"; then
      restore_release_runtime_after_compatibility_guard "$prev" "$old_prev_file" "deploy_state commit failed" \
        || mark_deploy_recovery_required "state 已恢复但 slot=$ACTIVE_SLOT 运行面回切失败(target=$reldir)"
    else
      echo "FATAL:state 未确认恢复，保持新运行面不动；禁止盲目回切旧 symlink/unit。" >&2
    fi
    return 1
  fi
  commercial_release_owned_cutover_fence_if_active
}

# 传统 deploy/rollback 的严格状态提交：消费起手快照 lock/version/release，CAS 落空或 PG 错误即失败。
ds_commit_active_release() {
  local reldir="$1" out
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 严格提交 deploy_state(slot=$ACTIVE_SLOT lock=$ACTIVE_STATE_LOCK_VERSION expected=${ACTIVE_STATE_RELEASE:-NULL} → $reldir)"
    return 0
  fi
  if ! out="$(ds_stable_release_commit "$ACTIVE_STATE_LOCK_VERSION" "$ACTIVE_SLOT" "$ACTIVE_STATE_RELEASE" "$reldir")"; then
    echo "✗ deploy_state release CAS 查询失败(PG/认证/连接错误)。" >&2
    return 1
  fi
  [[ -n "$out" ]] || { echo "✗ deploy_state release CAS 落空(lock/phase/candidate/slot/release 已漂移)。" >&2; return 1; }
  ACTIVE_STATE_PREVIOUS_RELEASE="$ACTIVE_STATE_RELEASE"
  ACTIVE_STATE_RELEASE="$reldir"
  ACTIVE_STATE_LOCK_VERSION="$out"
  echo "  ✓ deploy_state 提交:active_release=$reldir(slot=$ACTIVE_SLOT,lock=$out),previous←旧 active"
}

# GC:保留最近 RELEASES_KEEP 个 release,删更老;**绝不删** current / .prev-release /
# deploy_state / master+egress cwd，以及任一 managed V5 容器三条 baseline bind 引用的 release。
# 删除前完整 Docker census；list/inspect/Source 解析任一异常都以 rc=75 整轮安全跳过、零删除。
# 只删带 .complete 的正式 rel-*;顺带清超 1 天的孤儿 .staging-*。
gc_releases() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] GC:保留最近 $RELEASES_KEEP 个,护 A/B/deploy_state/cwd + 全部 V5 容器 baseline release 引用"; return 0; }
  # 双 master 下 A/B 两 slot symlink 都可能在役；previous_active_release 还可能是唯一指向 B
  # 直接回滚代的引用。删除型 GC 对 PG 读取必须 fail-closed：查询失败/零行就整轮跳过。
  local dsrels ds_active ds_candidate ds_previous gc_out gc_rc=0 quoted
  if ! dsrels="$(ds_exec 2>/dev/null <<'SQL'
SELECT coalesce(active_release,'')||'|'||coalesce(candidate_release,'')||'|'||coalesce(previous_active_release,'') FROM deploy_state WHERE singleton = true;
SQL
)" || [[ -z "$dsrels" ]]; then
    echo "  ⚠ deploy_state 保护集读取失败/无行 → 本轮安全跳过 release 删除型 GC" >&2
    return 0
  fi
  IFS='|' read -r ds_active ds_candidate ds_previous <<<"${dsrels:-||}"
  local srcA srcB; srcA="$(slot_src A)"; srcB="$(slot_src B)"
  printf -v quoted '%q ' \
    "$RELEASES_ROOT" "$RELEASES_KEEP" "$srcA" "$srcB" "$V5_EGRESS_SRC" \
    "$RELEASES_ROOT/.prev-release" "$(slot_unit A)" "$(slot_unit B)" "$V5_EGRESS_UNIT" \
    "$ds_active" "$ds_candidate" "$ds_previous"
  gc_out="$(ssh "$KL_HOST" "bash -s -- $quoted" < "$RELEASE_GC_SCRIPT" 2>&1)" || gc_rc=$?
  [[ -z "$gc_out" ]] || printf '%s\n' "$gc_out" | sed 's/^/  /'
  case "$gc_rc" in
    0) return 0 ;;
    75)
      echo "  ⚠ release GC 引用 census/校验失败 → 已在首个 rm 前安全跳过整轮删除" >&2
      return 0
      ;;
    *)
      echo "✗ release GC 远端删除失败——中止 lane，不吞掉部分删除错误。" >&2
      return 1
      ;;
  esac
}

# ═══════════════════ runtime tuple / platform bundle 编排(§1.1/1.2/1.5/3.1)═══════════════════
# 编排层职责边界:只做「组装 staging(git archive / cp 钉死源)+ ship lib + 远端 invoke 纯函数」。
# 所有 digest/MANIFEST/自检/GC 保护集/激活 saga 的算法核心都在 v5-runtime-release-lib.sh(宿主本地
# 纯函数,同一份代码本地自测 + kl-mirror 部署两处跑,无第二权威源)。

# ship 纯函数库到 kl-mirror(幂等,一次部署一次)。
_hotcfg_lib_shipped=0
hotcfg_ship_lib() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] ship runtime-release-lib → $KL_HOST:$HOTCFG_REMOTE_LIB"; return 0; }
  [[ "$_hotcfg_lib_shipped" == 1 ]] && return 0
  ssh "$KL_HOST" "mkdir -p '$(dirname "$HOTCFG_REMOTE_LIB")' && cat > '$HOTCFG_REMOTE_LIB' && chmod 700 '$HOTCFG_REMOTE_LIB'" < "$RUNTIME_LIB" \
    || { echo "✗ ship runtime-release-lib 失败" >&2; return 1; }
  _hotcfg_lib_shipped=1
}

# 在 kl-mirror 上 source lib 后调用一个纯函数;根路径经 env 透传;args 经 printf %q 安全传递。
# stdout = 该函数 stdout(如 bundleRev / releaseDir),供 $(...) 捕获;lib 的日志走 stderr。
hotcfg_rmt() {
  local fn="$1"; shift
  if commercial_policy_enabled && [[ "$fn" == oc_hotcfg_activate_saga ]]; then
    commercial_policy_rmt "$fn" "$@"
    return $?
  fi
  hotcfg_ship_lib || return 1
  ssh "$KL_HOST" "bash -s -- $(printf '%q ' "$@")" <<RLIB
set -Eeuo pipefail
export OC_HOTCFG_PLATFORM_ROOT='$OC_HOTCFG_PLATFORM_ROOT'
export OC_HOTCFG_RELEASES_ROOT='$OC_HOTCFG_RELEASES_ROOT'
export OC_HOTCFG_ENV_FILE='$V5_ENV'
export OC_HOTCFG_HISTORY='$OC_HOTCFG_HISTORY'
export OC_HOTCFG_ONNXRUNTIME_INSTALL_CUDA=skip
. '$HOTCFG_REMOTE_LIB'
$fn "\$@"
RLIB
}

# 机制启用判定:显式 --enable-* flag,或**远端 env 对应 tuple 键存在且值非空**(开启后持续生效)。
# R2-B1 三态写语义:env_write_tuple 恒写四键,禁用轴写**空值** —— 故"键缺失/值空"= 未启用,
# "值非空绝对路径"= 已启用,enabled 判定的单一权威就是"值非空"。用与 oc_hotcfg_env_get 同法取末行值判空。
# 未启用 → 该机制零行为(保证合并后未部署期间生产零变化)。
hotcfg_bundle_enabled() {
  [[ "$ENABLE_BUNDLE_FLAG" == 1 ]] && return 0
  [[ "$DRY" == 1 ]] && return 1
  ssh "$KL_HOST" "test -r '$V5_ENV' && [ -n \"\$(grep -E '^[[:space:]]*OC_PLATFORM_BUNDLE=' '$V5_ENV' 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '[:space:]')\" ]" 2>/dev/null
}
hotcfg_release_enabled() {
  [[ "$ENABLE_RELEASE_FLAG" == 1 ]] && return 0
  [[ "$DRY" == 1 ]] && return 1
  ssh "$KL_HOST" "test -r '$V5_ENV' && [ -n \"\$(grep -E '^[[:space:]]*OC_RUNTIME_RELEASE=' '$V5_ENV' 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '[:space:]')\" ]" 2>/dev/null
}
hotcfg_any_enabled() { hotcfg_bundle_enabled || hotcfg_release_enabled; }

# 轴的**本次部署生效态**(R2-B1):--disable-* 恒 0(该轴本次写空值);否则同 enabled 判定。
# build 与 activate 都按此取轴,保证"禁用轴不 build、激活传空串"。
hotcfg_bundle_axis_on()  { [[ "$DISABLE_BUNDLE_FLAG" == 1 ]] && return 1; hotcfg_bundle_enabled; }
hotcfg_release_axis_on() { [[ "$DISABLE_RELEASE_FLAG" == 1 ]] && return 1; hotcfg_release_enabled; }

# tuple 账本是否已有记录(R2-B1):--disable 把两轴 env 都清空后,rollback 的入口判定若只看
# enabled 会漏掉"退回启用态"场景 —— history 非空即认为 tuple 账本在管辖,rollback 走 tuple 感知路径。
hotcfg_history_present() {
  [[ "$DRY" == 1 ]] && return 1
  ssh "$KL_HOST" "test -s '$OC_HOTCFG_HISTORY'" 2>/dev/null
}

# 在线 slim runtime image 切换前置门。目标镜像必须先完成不可变构建，且 durable
# override 已随 protected commit 合并；这里只读核验，不预写 V5_ENV。真正切换仍由
# activate_runtime_tuple → oc_hotcfg_activate_saga 原子提交完整 tuple。
assert_target_runtime_image_ready() {
  [[ -n "$TARGET_RUNTIME_IMAGE" ]] || return 0
  local -a pinned=()
  local inspect actual_id source_commit embed_source include_grok codex_version actual_codex actual_grok
  mapfile -t pinned < <(grep -E '^OC_RUNTIME_IMAGE=' "$REPO_ROOT/deploy/v5/commercial-v5.env.overrides" || true)
  [[ ${#pinned[@]} == 1 && "${pinned[0]#OC_RUNTIME_IMAGE=}" == "$TARGET_RUNTIME_IMAGE" ]] || {
    echo "✗ repo overrides 必须唯一且精确钉住 --runtime-image（先合并 durable config）" >&2
    return 1
  }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 核验 target runtime image ID/slim label/source ancestor/codex 0.180.0/grok 1.0.106，随后以该 ID 构建 release 并由 joint saga 原子激活"
    return 0
  fi
  hotcfg_release_axis_on || {
    echo "✗ --runtime-image 要求 runtime release hotcfg 轴已开启（或本次显式 --enable-runtime-release）" >&2
    return 1
  }
  inspect="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}|{{ index .Config.Labels \"oc.runtime.source_commit\" }}|{{ index .Config.Labels \"oc.runtime.embed_source\" }}|{{ index .Config.Labels \"oc.runtime.include_grok\" }}|{{ index .Config.Labels \"oc.runtime.codex_version\" }}' '$TARGET_RUNTIME_IMAGE'" 2>/dev/null)" || {
    echo "✗ 目标 runtime image 不存在或 inspect 失败:$TARGET_RUNTIME_IMAGE" >&2
    return 1
  }
  IFS='|' read -r actual_id source_commit embed_source include_grok codex_version <<<"$inspect"
  [[ "$actual_id" == "$TARGET_RUNTIME_IMAGE_ID" ]] || {
    echo "✗ 目标 runtime image immutable ID 漂移(expected=$TARGET_RUNTIME_IMAGE_ID actual=${actual_id:-<none>})" >&2
    return 1
  }
  [[ "$embed_source" == 0 ]] || {
    echo "✗ --runtime-image 在线切换只接受 slim image(oc.runtime.embed_source=0)" >&2
    return 1
  }
  [[ "$codex_version" == "0.180.0" ]] || {
    echo "✗ target runtime image codex label=${codex_version:-<none>},expected=0.180.0" >&2
    return 1
  }
  [[ "$include_grok" == 1 ]] || {
    echo "✗ target runtime image 缺 official Grok binary(oc.runtime.include_grok=1)" >&2
    return 1
  }
  actual_codex="$(ssh "$KL_HOST" "docker run --rm --entrypoint codex '$TARGET_RUNTIME_IMAGE_ID' --version")" || {
    echo "✗ target runtime image codex --version failed" >&2
    return 1
  }
  [[ "$actual_codex" == "codex-cli 0.180.0" ]] || {
    echo "✗ target runtime image codex binary=${actual_codex:-<none>},expected='codex-cli 0.180.0'" >&2
    return 1
  }
  actual_grok="$(ssh "$KL_HOST" "docker run --rm --entrypoint grok-native '$TARGET_RUNTIME_IMAGE_ID' --version")" || {
    echo "✗ target runtime image grok-native --version failed" >&2
    return 1
  }
  [[ "$actual_grok" == grok\ 1.0.106\ * ]] || {
    echo "✗ target runtime image Grok binary=$actual_grok,expected='grok 1.0.106 (...)'" >&2
    return 1
  }
  [[ "$source_commit" =~ ^[0-9a-f]{40}$ ]] \
    && git -C "$REPO_ROOT" cat-file -e "${source_commit}^{commit}" 2>/dev/null \
    && git -C "$REPO_ROOT" merge-base --is-ancestor "$source_commit" HEAD || {
    echo "✗ 目标 runtime image source_commit 不是 canonical HEAD 的可验证 ancestor:${source_commit:-<none>}" >&2
    return 1
  }
  echo "  ✓ target runtime image 已钉死(ref=$TARGET_RUNTIME_IMAGE id=$TARGET_RUNTIME_IMAGE_ID source=$source_commit slim=1 codex=$actual_codex grok=$actual_grok)"
}

# ── 1. build_platform_bundle:从**钉死的** BUILT_RELEASE 内 platform-runtime/ 组装 → 落 bundles/<rev> ──
# 源必须取本次 deploy 已建的不可变 master release(而非 live 树),与 VERSION/archive 同 sha 自洽。
BUILT_BUNDLE_REV=""
build_platform_bundle() {
  BUILT_BUNDLE_REV=""
  local src="$BUILT_RELEASE/packages/commercial/agent-sandbox/platform-runtime"
  local full_sha nonce staging
  # 与 build_release 同源:bundle 的 rev 必须标注它真正来自哪个 commit,
  # 否则 tuple 里 release 与 bundle 会指向两个不同的 commit(release 按 pinned、
  # bundle 按 HEAD),而 tuple 是原子回滚单元 —— 两半不同源就无法可靠回退。
  # 优先复用 build_release 已解析好的值,避免二次查询产生新的读竞态。
  full_sha="${BUILT_RELEASE_SOURCE_COMMIT:-$(resolve_release_source_commit)}"
  [[ -n "$full_sha" ]] || { echo "✗ 无法解析 bundle 源 commit(空值)" >&2; return 1; }
  echo "── build platform bundle(源=pinned $src)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] assert platform-runtime+prompts/ 存在;cp → bundles/.staging;seed 语义校验(validatePlatformSeedCli,缺 CLI 即 fail);finalize → bundles/<rev>"
    BUILT_BUNDLE_REV="dryrunbundle0"; return 0
  fi
  nonce="$(openssl rand -hex 8)"
  staging="$OC_HOTCFG_PLATFORM_ROOT/bundles/.staging-$nonce"
  hotcfg_ship_lib || return 1
  # 组装 staging(agent D 依赖:platform-runtime/ 与 prompts/ 缺失即 fail-loud)
  ssh "$KL_HOST" "set -Eeuo pipefail
    test -d '$src' || { echo 'FATAL: 缺 platform-runtime 源(agent D 未就位?): $src' >&2; exit 1; }
    test -d '$src/prompts' || { echo 'FATAL: platform-runtime 缺 prompts/ 子目录(agent D 未就位?)' >&2; exit 1; }
    mkdir -p '$OC_HOTCFG_PLATFORM_ROOT/bundles'
    rm -rf '$staging'; mkdir -p '$staging'
    cp -a '$src/.' '$staging/'" || { echo "✗ bundle staging 组装失败" >&2; return 1; }
  # R2-M2②:seed 语义校验(EG2 契约 CLI:参数=bundle 根;exit 0/非 0;stderr 给原因)。
  # finalize 前对 staging 跑(幂等复用路径的内容 ≡ staging,校验 staging 即覆盖);CLI 与 node_modules
  # 都取本次 pinned 的 BUILT_RELEASE(同 sha 自洽);npx --no-install 禁网络兜底;**CLI 文件不存在 →
  # fail-loud**(防 TS 侧文件挪位/漂移后校验被静默跳过)。
  local seed_cli="$BUILT_RELEASE/packages/commercial/agent-sandbox/platform-runtime/entrypoint/validatePlatformSeedCli.ts"
  ssh "$KL_HOST" "test -f '$seed_cli'" \
    || { echo "✗ 缺 seed 语义校验 CLI(agent EG2 契约文件,拒绝静默跳过): $seed_cli" >&2; return 1; }
  ssh "$KL_HOST" "cd '$BUILT_RELEASE' && npx --no-install tsx '$seed_cli' '$staging'" \
    || { echo "✗ seed 语义校验失败(validatePlatformSeedCli 非 0,原因见其 stderr)" >&2; return 1; }
  BUILT_BUNDLE_REV="$(hotcfg_rmt oc_hotcfg_finalize_bundle "$staging" 1 "$full_sha")" \
    || { echo "✗ bundle finalize 失败(结构自检/MANIFEST/校验)" >&2; return 1; }
  BUILT_BUNDLE_REV="$(printf '%s' "$BUILT_BUNDLE_REV" | tr -d '[:space:]')"
  [[ "$BUILT_BUNDLE_REV" =~ ^[0-9a-f]{12}$ ]] || { echo "✗ bundle rev 非法: '$BUILT_BUNDLE_REV'" >&2; return 1; }
  echo "  ✓ platform bundle rev=$BUILT_BUNDLE_REV"
}

# B5:runtime 输入 digest。对齐 oc_hotcfg_finalize_release 已有的 depsCacheKey/ccbDistKey
# 内容短路——那些仍要先 archive+staging。这里在 archive 前用输入面证据决定能否整段跳过。
# 取证失败(读不到 image id / 旧 digest 缺失 / 抽样校验失败)一律全量构建。
# 禁止手写包白名单:覆盖「经 runtime-src-excludes.txt 同一套 rsync 规则裁剪后会进 runtime 的全部 git 输入」。
# metadata 只哈希 runtime MANIFEST 实际消费的字段;host 面 requiredMigrations 等不得打爆 digest。
RUNTIME_SRC_EXCLUDES_PATH="packages/commercial/agent-sandbox/runtime-src-excludes.txt"
RUNTIME_INPUT_DIGEST_ALG="v3-rsync-excludes"
RUNTIME_RSYNC_EXCLUDE_PATTERNS=()

load_runtime_rsync_exclude_patterns() { # <full-sha>
  local sha="$1" raw line
  RUNTIME_RSYNC_EXCLUDE_PATTERNS=()
  raw="$(git -C "$REPO_ROOT" show "${sha}:${RUNTIME_SRC_EXCLUDES_PATH}")" || return 1
  while IFS= read -r line; do
    [[ -n "$line" && "$line" != \#* ]] || continue
    RUNTIME_RSYNC_EXCLUDE_PATTERNS+=("$line")
  done <<<"$raw"
  ((${#RUNTIME_RSYNC_EXCLUDE_PATTERNS[@]} > 0)) || return 1
}

# stdout:经 excludes 过滤后的 `git ls-tree -r` 行(mode type blob\\tpath)。
# 规则与 rsync --exclude-from 同一套;拿不准不排除(多进 digest = 复用更严)。
runtime_input_ls_tree() { # <full-sha>
  local sha="$1"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  load_runtime_rsync_exclude_patterns "$sha" || return 1
  python3 - "$REPO_ROOT" "$sha" "$RUNTIME_SRC_EXCLUDES_PATH" <<'PY'
import fnmatch
import subprocess
import sys

root, sha, excl = sys.argv[1], sys.argv[2], sys.argv[3]
raw = subprocess.check_output(["git", "-C", root, "show", f"{sha}:{excl}"], text=True)
rules = []
for line in raw.splitlines():
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    # rsync rule prefixes: "+ " include, "- " exclude, bare = exclude. First match wins.
    if line.startswith("+ "):
        rules.append((True, line[2:].strip()))
    elif line.startswith("- "):
        rules.append((False, line[2:].strip()))
    else:
        rules.append((False, line))
if not any(not include for include, _pat in rules):
    sys.exit(1)
listing = subprocess.check_output(["git", "-C", root, "ls-tree", "-r", "--full-tree", sha], text=True)
if not listing.strip():
    sys.exit(1)

def excluded(relpath: str) -> bool:
    for include, pat in rules:
        if include:
            # A directory include only lets rsync descend; the files below are
            # still decided by the later rules.
            if pat.endswith("/"):
                continue
            if matches(relpath, pat):
                return False
        elif matches(relpath, pat):
            return True
    return False

def matches(relpath: str, pat: str) -> bool:
    name = relpath.rsplit("/", 1)[-1]
    parts = relpath.split("/")
    anchored = pat.startswith("/")
    if anchored:
        pat = pat[1:]
    if pat.endswith("/"):
        pat = pat[:-1]
    if not pat:
        return False
    if anchored:
        return relpath == pat or relpath.startswith(pat + "/") or fnmatch.fnmatch(relpath, pat)
    if "/" in pat:
        return (
            relpath == pat
            or relpath.startswith(pat + "/")
            or relpath.endswith("/" + pat)
            or ("/" + pat + "/") in ("/" + relpath + "/")
            or fnmatch.fnmatch(relpath, pat)
        )
    return fnmatch.fnmatch(name, pat) or any(part == pat or fnmatch.fnmatch(part, pat) for part in parts)

rows = []
for line in listing.splitlines():
    if "\t" not in line:
        continue
    _meta, path = line.split("\t", 1)
    if not excluded(path):
        rows.append(line)
if not rows:
    sys.exit(1)
sys.stdout.write("\n".join(rows) + "\n")
PY
}

# runtime MANIFEST 实际消费的 metadata 字段。host 面 requiredMigrations/capabilities
# 变更不得打爆 runtime digest(2026-08-27:0246/0247 只加 migration 却 miss)。
runtime_release_metadata_hash() { # <full-sha>
  local sha="$1" raw digest
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  raw="$(git -C "$REPO_ROOT" show "${sha}:deploy/v5/release-metadata.json")" || return 1
  digest="$(printf '%s\n' "$raw" | jq -erS '
    if ((.runtimeCapabilities | type) != "array") then error("runtimeCapabilities must be an array")
    elif ((.runtimeCapabilities | length) == 0) then error("runtimeCapabilities must not be empty")
    elif any(.runtimeCapabilities[]; type != "string") then error("runtimeCapabilities must contain only strings")
    elif ((.runtimeApi | type) != "string") or (.runtimeApi == "") then error("runtimeApi must be a non-empty string")
    elif ((.bridgeFrameSchema | type) != "string") or (.bridgeFrameSchema == "") then error("bridgeFrameSchema must be a non-empty string")
    else {runtimeCapabilities, runtimeApi, bridgeFrameSchema}
    end
  ' | sha256sum | awk '{print $1}')" || return 1
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$digest"
}

compute_runtime_input_digest() { # <full-sha> <image-id>
  local sha="$1" image_id="$2" lib_hash excl_hash meta_hash tree_rows
  [[ "$sha" =~ ^[0-9a-f]{40}$ && -n "$image_id" ]] || return 1
  lib_hash="$(git -C "$REPO_ROOT" rev-parse "${sha}:scripts/v5-runtime-release-lib.sh")" || return 1
  excl_hash="$(git -C "$REPO_ROOT" rev-parse "${sha}:${RUNTIME_SRC_EXCLUDES_PATH}")" || return 1
  meta_hash="$(runtime_release_metadata_hash "$sha")" || return 1
  [[ "$lib_hash" =~ ^[0-9a-f]{40}$ && "$excl_hash" =~ ^[0-9a-f]{40}$ && "$meta_hash" =~ ^[0-9a-f]{64}$ ]] || return 1
  tree_rows="$(runtime_input_ls_tree "$sha")" || return 1
  [[ -n "$tree_rows" ]] || return 1
  printf 'alg:%s\nimage:%s\nlib:%s\nexcludes:%s\nmetadata:%s\n%s\n' \
    "$RUNTIME_INPUT_DIGEST_ALG" "$image_id" "$lib_hash" "$excl_hash" "$meta_hash" "$tree_rows" \
    | sha256sum | awk '{print $1}'
}

record_runtime_input_digest() { # <release-dir> <base-digest> <image-id> <source-sha> [bun-ver]
  commercial_record_runtime_input_digest "$@"
}

# OCV5-962 (B5/B6): upgrades prior oc_hotcfg_verify_manifest_sampled check to full manifest+MCP+CC5 & host Bun binding.
RUNTIME_REUSE_PREV_CORRUPT=0
try_reuse_runtime_release() { # <full-sha> <image-id> <prev-release>
  local sha="$1" image_id="$2" prev="$3" base_digest bun_ver digest prev_ok cand="" matched=""
  RUNTIME_REUSE_PREV_CORRUPT=0
  [[ "${OC_V5_RUNTIME_REUSE:-1}" == 1 ]] || { echo "  · OC_V5_RUNTIME_REUSE=0 → 跳过 runtime 复用,全量 docker npm ci + bun build" >&2; return 1; }
  [[ -n "$prev" && "$prev" == "$OC_HOTCFG_RELEASES_ROOT"/rel-* ]] || { echo "  · runtime 复用拒绝:当前 OC_RUNTIME_RELEASE 缺失/非法" >&2; return 1; }
  bun_ver="$(commercial_resolve_remote_host_bun_version)" || { echo "  · runtime 复用拒绝:无法解析远端宿主 Bun 版本 → 全量构建" >&2; return 1; }
  base_digest="$(compute_runtime_input_digest "$sha" "$image_id")" || { echo "  · runtime 复用拒绝:无法计算输入 digest(取证失败→全量构建)" >&2; return 1; }
  digest="$(commercial_runtime_digest_with_bun "$base_digest" "$bun_ver")" || return 1
  prev_ok="$(ssh "$KL_HOST" "jq -er --arg d '$digest' --arg b '$bun_ver' --arg alg '$RUNTIME_INPUT_DIGEST_V4_ALG' 'select(.inputDigestAlg==\$alg and .inputDigest==\$d and .bunVersion==\$b and .inputDigestProvenance.bunVersion==\$b) | \"ok\"' '$prev/MANIFEST.json'" 2>/dev/null || true)"
  if [[ "$prev_ok" == "ok" ]]; then
    if commercial_verify_runtime_donor_full "$prev"; then
      matched="$prev"
    else
      RUNTIME_REUSE_PREV_CORRUPT=1
      echo "  ⚠ runtime 复用:当前 release $prev 完整性校验失败(标记损坏,禁止后续 finalize 复用其依赖) → 扫描最近历史 release" >&2
    fi
  fi
  if [[ -z "$matched" ]]; then
    [[ "$RUNTIME_REUSE_PREV_CORRUPT" == 1 ]] || echo "  · runtime 复用:当前 release 未命中(bun=$bun_ver digest=$digest) → 扫描最近历史 release" >&2
    while IFS= read -r cand; do
      [[ -n "$cand" && "$cand" == "$OC_HOTCFG_RELEASES_ROOT"/rel-* ]] || continue
      commercial_verify_runtime_donor_full "$cand" || continue
      matched="$cand"; break
    done < <(commercial_list_runtime_fallback_donors "$OC_HOTCFG_RELEASES_ROOT" "$prev" "${RELEASES_KEEP:-6}" "$digest" "$bun_ver")
  fi
  [[ -n "$matched" ]] || { echo "  · runtime 复用拒绝:未找到匹配 inputDigest=$digest(bun=$bun_ver) 的完整历史 release → 全量构建" >&2; return 1; }
  BUILT_RUNTIME_RELEASE="$matched"
  echo "  · runtime release 复用自 $matched (inputDigest=$digest bun=$bun_ver image=$image_id source=$sha)" >&2
  return 0
}

# ── 2. build_runtime_release:git archive 钉死源 → exclude-from prune → docker npm ci + ccb bun build → rel-<digest> ──
BUILT_RUNTIME_RELEASE=""; RUNTIME_IMAGE_REF=""; RUNTIME_IMAGE_ID=""
build_runtime_release() {
  BUILT_RUNTIME_RELEASE=""; RUNTIME_IMAGE_REF=""; RUNTIME_IMAGE_ID=""
  local full_sha nonce raw staging runtime_caps
  local excl='packages/commercial/agent-sandbox/runtime-src-excludes.txt'
  # tuple 的第三半。runtime release / platform bundle / master release 是同一个原子
  # 回滚单元,三者必须来自**同一个** commit —— 否则回滚一条 tuple 会把三个不同 commit
  # 的产物混在一起。与 build_release 同源(优先复用已解析值,不二次读)。
  full_sha="${BUILT_RELEASE_SOURCE_COMMIT:-$(resolve_release_source_commit)}"
  [[ -n "$full_sha" ]] || { echo "✗ 无法解析 runtime release 源 commit(空值)" >&2; return 1; }
  # runtime capability 是随 pinned 源码 commit 交付的制品声明。必须读该 commit 自己的
  # metadata，而非可并发变化的 working tree；整列透传，避免新增 capability 时被旧接线抹掉。
  if ! runtime_caps="$(
    git -C "$REPO_ROOT" show "${full_sha}:deploy/v5/release-metadata.json" \
      | jq -er --arg required "$MODEL_AUTHORITY_CAP" '
          .runtimeCapabilities as $caps
          | if (($caps | type) != "array") then error("runtimeCapabilities must be an array")
            elif (($caps | length) == 0) then error("runtimeCapabilities must not be empty")
            elif any($caps[]; type != "string") then error("runtimeCapabilities must contain only strings")
            elif any($caps[]; test("^[A-Za-z0-9][A-Za-z0-9._-]*$") | not) then error("invalid runtime capability token")
            elif (($caps | unique | length) != ($caps | length)) then error("duplicate runtime capability token")
            elif (($caps | index($required)) == null) then error("required runtime capability is missing")
            else $caps | join(" ")
            end
        '
  )"; then
    echo "✗ pinned release metadata 的 runtimeCapabilities 非法或缺 '$MODEL_AUTHORITY_CAP':$full_sha" >&2
    return 1
  fi
  echo "── build runtime release(源钉死 git archive $full_sha)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] archive→prune(--exclude-from=$excl)→敏感扫描→docker npm ci(root 一套)→ccb host bun build 仅拷 dist(无 ccb node_modules)→manifest→rel-<digest>"
    BUILT_RUNTIME_RELEASE="$OC_HOTCFG_RELEASES_ROOT/rel-dryrunrelease"; RUNTIME_IMAGE_REF="dry"; RUNTIME_IMAGE_ID="sha256:dry"; return 0
  fi
  hotcfg_ship_lib || return 1
  if [[ -n "$TARGET_RUNTIME_IMAGE" ]]; then
    RUNTIME_IMAGE_REF="$TARGET_RUNTIME_IMAGE"
    RUNTIME_IMAGE_ID="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}' '$RUNTIME_IMAGE_REF'" 2>/dev/null)" \
      || { echo "✗ 目标 runtime 镜像不存在:$RUNTIME_IMAGE_REF" >&2; return 1; }
    [[ "$RUNTIME_IMAGE_ID" == "$TARGET_RUNTIME_IMAGE_ID" ]] || {
      echo "✗ runtime release 构建前目标 image ID 漂移(expected=$TARGET_RUNTIME_IMAGE_ID actual=${RUNTIME_IMAGE_ID:-<none>})" >&2
      return 1
    }
  else
    RUNTIME_IMAGE_REF="$(ssh "$KL_HOST" "grep '^OC_RUNTIME_IMAGE=' '$V5_ENV' | tail -n1 | cut -d= -f2-")"
    [[ -n "$RUNTIME_IMAGE_REF" ]] || { echo "✗ env 缺 OC_RUNTIME_IMAGE(release 依赖目标镜像装依赖)" >&2; return 1; }
    RUNTIME_IMAGE_ID="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}' '$RUNTIME_IMAGE_REF'" 2>/dev/null)" \
      || { echo "✗ 目标 runtime 镜像不存在(须先 build-image 并写入 env): $RUNTIME_IMAGE_REF" >&2; return 1; }
  fi
  local prev; prev="$(ssh "$KL_HOST" "grep '^OC_RUNTIME_RELEASE=' '$V5_ENV' | tail -n1 | cut -d= -f2-" 2>/dev/null || true)"
  if try_reuse_runtime_release "$full_sha" "$RUNTIME_IMAGE_ID" "${prev:-}"; then
    echo "  ✓ runtime release=$BUILT_RUNTIME_RELEASE image_id=$RUNTIME_IMAGE_ID (reused)"
    return 0
  fi
  [[ "${RUNTIME_REUSE_PREV_CORRUPT:-0}" == 1 ]] && prev=""
  nonce="$(openssl rand -hex 8)"
  raw="$OC_HOTCFG_RELEASES_ROOT/.raw-$nonce"; staging="$OC_HOTCFG_RELEASES_ROOT/.staging-$nonce"
  # 源钉死:git archive full_sha → raw → rsync --exclude-from(与 build-image.sh 同 excludes 权威)→ staging
  # Negotiate compression on a dedicated connection, as for the master archive.
  git -c tar.umask=0022 -C "$REPO_ROOT" archive --format=tar "$full_sha" | ssh -C -o ControlMaster=no -o ControlPath=none "$KL_HOST" "set -Eeuo pipefail
    mkdir -p '$OC_HOTCFG_RELEASES_ROOT'
    rm -rf '$raw' '$staging'; mkdir -p '$raw' '$staging'
    ( umask 022 && tar --no-same-permissions --no-same-owner -x -C '$raw' )
    test -f '$raw/$excl' || { echo 'FATAL: 缺 runtime-src-excludes.txt(agent B 未就位?): $excl' >&2; exit 1; }
    rsync -a --exclude-from='$raw/$excl' '$raw/' '$staging/'
    rm -rf '$raw'" || { echo "✗ release 源钉死/prune 失败" >&2; ssh "$KL_HOST" "rm -rf '$raw' '$staging'" 2>/dev/null; return 1; }
  flavor_tmpd="$(mktemp -d)"
  if ! _deploy_v5_write_flavor_manifest "$flavor_tmpd" commercial "$full_sha"; then
    rm -rf "$flavor_tmpd"
    echo "✗ write commercial runtime flavor.manifest.json failed" >&2
    ssh "$KL_HOST" "rm -rf '$raw' '$staging'" 2>/dev/null
    return 1
  fi
  if ! scp -q "$flavor_tmpd/flavor.manifest.json" "$KL_HOST:$staging/flavor.manifest.json"; then
    rm -rf "$flavor_tmpd"
    echo "✗ scp runtime flavor.manifest.json failed" >&2
    ssh "$KL_HOST" "rm -rf '$raw' '$staging'" 2>/dev/null
    return 1
  fi
  rm -rf "$flavor_tmpd"
  BUILT_RUNTIME_RELEASE="$(hotcfg_rmt oc_hotcfg_finalize_release "$staging" "$RUNTIME_IMAGE_ID" "$full_sha" "${prev:-}" "$runtime_caps")" \
    || { echo "✗ release finalize 失败(npm ci / ccb build / manifest)" >&2; ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null; return 1; }
  BUILT_RUNTIME_RELEASE="$(printf '%s' "$BUILT_RUNTIME_RELEASE" | tr -d '[:space:]')"
  [[ "$BUILT_RUNTIME_RELEASE" == "$OC_HOTCFG_RELEASES_ROOT"/rel-* ]] || { echo "✗ release 目录非法: '$BUILT_RUNTIME_RELEASE'" >&2; return 1; }
  local input_digest
  if input_digest="$(compute_runtime_input_digest "$full_sha" "$RUNTIME_IMAGE_ID")"; then
    record_runtime_input_digest "$BUILT_RUNTIME_RELEASE" "$input_digest" "$RUNTIME_IMAGE_ID" "$full_sha" \
      || echo "  ⚠ runtime inputDigest 写入失败(下次无法复用,不阻断本次构建)" >&2
  fi
  echo "  ✓ runtime release=$BUILT_RUNTIME_RELEASE image_id=$RUNTIME_IMAGE_ID"
}

# ── 3. activate_runtime_tuple:激活 saga(env tuple + master 源码翻转 + current 翻转 + restart + smoke + history)──
# 取代"直接 restart 段":master 源码 symlink 翻转作为 saga 的 extra_apply(与 tuple 同原子回滚)。
# 两轴独立 + R2-B1 三态写:启用轴产新值;禁用/未启用轴传**空串**(env_write_tuple 恒写四键,空值落盘
# = 该轴禁用可表达,--disable-* 即走此路)。saga 内含 R2-B2 pre-state(首次启用记激活前现场)与
# R2-M2③ canary boot 冒烟(restart 前,validate-only)。
# 激活提交的核心健康门(单一权威,R4-M2):正常激活与 emergency 激活**同强度**,
# 恒含 sessionsDb=ok(数据库失联时不许提交任何 tuple history)。
hotcfg_core_smoke_cmd() {
  local unit="${ACTIVE_UNIT:-}" log_path="${OC_V5_CORE_SMOKE_LOG:-}"
  if [[ -z "$log_path" ]]; then
    case "$unit" in
      openclaude-v5-b.service) log_path="/var/log/openclaude-v5-b.log" ;;
      openclaude-v5.service) log_path="/var/log/openclaude-v5.log" ;;
    esac
  fi
  printf '_oc_core_port=%q\n' "$ACTIVE_PORT"
  printf '_oc_core_unit=%q\n' "$unit"
  printf '_oc_core_log=%q\n' "$log_path"
  cat <<'CORE_SMOKE'
_oc_core_deadline=$(( $(date +%s) + 90 ))
_oc_core_ready=0; _oc_core_curl_rc=0; _oc_core_http=000; _oc_core_body=''
_oc_core_unit_loaded=0; _oc_core_base_restarts=''; _oc_core_crash_streak=0; _oc_core_crashed=0; _oc_core_crash_reason=''
if [ -n "$_oc_core_unit" ] && command -v systemctl >/dev/null 2>&1; then
  _oc_core_init_load=''; _oc_core_init_nr=''
  while IFS='=' read -r _k _v; do
    case "$_k" in
      LoadState) _oc_core_init_load="$_v" ;;
      NRestarts) _oc_core_init_nr="$_v" ;;
    esac
  done < <(systemctl show "$_oc_core_unit" -p LoadState -p NRestarts 2>/dev/null || true)
  if [ "$_oc_core_init_load" = "loaded" ] && [[ "$_oc_core_init_nr" =~ ^[0-9]+$ ]]; then
    _oc_core_unit_loaded=1
    _oc_core_base_restarts="$_oc_core_init_nr"
  fi
fi
while [ "$(date +%s)" -lt "$_oc_core_deadline" ]; do
  _oc_core_curl_rc=0
  _oc_core_reply="$(curl -fsS --connect-timeout 1 --max-time 2 --write-out $'\n%{http_code}' "http://127.0.0.1:$_oc_core_port/healthz" 2>/dev/null)" || _oc_core_curl_rc=$?
  _oc_core_http="${_oc_core_reply##*$'\n'}"
  _oc_core_body="${_oc_core_reply%$'\n'*}"
  if [ "$_oc_core_curl_rc" -eq 0 ] && printf '%s' "$_oc_core_body" | jq -e '.ok==true and .channel=="v5" and .deps.sessionsDb=="ok"' >/dev/null 2>&1; then
    _oc_core_ready=1; break
  fi
  if [ "$_oc_core_unit_loaded" -eq 1 ]; then
    _oc_core_act=''; _oc_core_sub=''; _oc_core_res=''; _oc_core_nr=''
    while IFS='=' read -r _k _v; do
      case "$_k" in
        ActiveState) _oc_core_act="$_v" ;;
        SubState) _oc_core_sub="$_v" ;;
        Result) _oc_core_res="$_v" ;;
        NRestarts) _oc_core_nr="$_v" ;;
      esac
    done < <(systemctl show "$_oc_core_unit" -p ActiveState -p SubState -p Result -p NRestarts 2>/dev/null || true)
    _oc_core_crash_now=0
    if [[ "$_oc_core_nr" =~ ^[0-9]+$ ]] && [ "$_oc_core_nr" -ge $(( _oc_core_base_restarts + 2 )) ]; then
      _oc_core_crashed=1
      _oc_core_crash_reason="NRestarts jumped ${_oc_core_base_restarts}->${_oc_core_nr} (ActiveState=${_oc_core_act} SubState=${_oc_core_sub} Result=${_oc_core_res})"
      break
    elif [ "$_oc_core_act" = "failed" ] && { [ "$_oc_core_res" = "exit-code" ] || [ "$_oc_core_res" = "signal" ] || [ "$_oc_core_res" = "core-dump" ]; }; then
      _oc_core_crash_now=1
      _oc_core_crash_reason="Result=${_oc_core_res} ActiveState=${_oc_core_act} SubState=${_oc_core_sub} NRestarts=${_oc_core_nr}"
    fi
    if [ "$_oc_core_crash_now" -eq 1 ]; then
      _oc_core_crash_streak=$(( _oc_core_crash_streak + 1 ))
      if [ "$_oc_core_crash_streak" -ge 2 ]; then
        _oc_core_crashed=1
        break
      fi
    else
      _oc_core_crash_streak=0
    fi
  fi
  sleep 2
done
if [ "$_oc_core_ready" -eq 1 ]; then
  printf 'core health readiness passed: port=%s\n' "$_oc_core_port" >&2
else
  if [ "$_oc_core_crashed" -eq 1 ]; then
    printf 'core health readiness fast-failed (systemd crash confirmed x2): unit=%s %s\n' "$_oc_core_unit" "$_oc_core_crash_reason" >&2
    _oc_core_redact() {
      sed -E \
        -e 's#(postgres(ql)?|redis|mysql|mongodb)://[^[:space:]"'\'']+#\1://[REDACTED]#g' \
        -e 's/(Bearer[[:space:]]+)[A-Za-z0-9._~+/-]+=*/\1[REDACTED]/gi' \
        -e 's/\bsk-[A-Za-z0-9_-]{8,}/sk-[REDACTED]/g' \
        -e 's/\b(ghp|gho|ghu|ghs)_[A-Za-z0-9_]{8,}/\1_[REDACTED]/g' \
        -e 's/("(password|passwd|secret|token|api[_-]?key|authorization|cookie|dsn|database_url)"[[:space:]]*:[[:space:]]*")[^"]*"/\1[REDACTED]"/gi' \
        -e 's/((password|passwd|secret|token|api[_-]?key)[[:space:]]*[=:][[:space:]]*)[^[:space:]&"'\'',;]+/\1[REDACTED]/gi'
    }
    if [ -n "$_oc_core_log" ] && [ -r "$_oc_core_log" ] && [ ! -L "$_oc_core_log" ]; then
      printf '── %s tail -n 15 ──\n' "$_oc_core_log" >&2
      tail -n 15 -- "$_oc_core_log" 2>/dev/null | _oc_core_redact >&2 || true
    elif command -v journalctl >/dev/null 2>&1 && [ -n "$_oc_core_unit" ]; then
      printf '── journalctl -u %s -n 15 ──\n' "$_oc_core_unit" >&2
      journalctl -u "$_oc_core_unit" -n 15 --no-pager 2>/dev/null | _oc_core_redact >&2 || true
    fi
  fi
  [[ "$_oc_core_http" =~ ^[0-9]{3}$ ]] || _oc_core_http=unknown
  _oc_core_safe="$(printf '%s' "$_oc_core_body" | jq -c '{ok:(.ok==true),channel:(if .channel=="v5" then "v5" else "unexpected" end),deps:{pg:(if .deps.pg=="ok" then "ok" else "not-ok" end),redis:(if .deps.redis=="ok" then "ok" else "not-ok" end),sessionsDb:(if .deps.sessionsDb=="ok" then "ok" else "not-ok" end)}}' 2>/dev/null)" || _oc_core_safe='{"json":"invalid-or-empty"}'
  printf 'core health readiness failed: port=%s curl_rc=%s http=%s last=%s\n' "$_oc_core_port" "$_oc_core_curl_rc" "$_oc_core_http" "$_oc_core_safe" >&2
  false
fi
CORE_SMOKE
}

# 把 deploy_state release CAS 作为 hotcfg saga 的 commit/revert 钩子。命令在 kl-mirror 的
# bash 内执行，严格复用 v5-deploy-state-lib.sh 生成的 SQL；commit 落空/PG 错误会触发 hotcfg
# 原有的 env/current/symlink/unit 全补偿，history 写失败则再用 revert SQL 恢复原 release 血缘。
HOTCFG_STATE_COMMIT_CMD=""; HOTCFG_STATE_REVERT_CMD=""
# build_hotcfg_state_hooks is defined in the mandatory commercial policy library.

# activate_runtime_tuple is defined in the mandatory commercial policy library.

# ── 4. gc_runtime_artifacts:best-effort GC(§1.4)。失败只告警不回滚。──
gc_runtime_artifacts() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] GC runtime-releases/platform-bundles(保护集=history N/emergency/env/docker label)"; return 0; }
  hotcfg_rmt oc_hotcfg_gc "$V5_ENV" "$OC_HOTCFG_HISTORY" 2>&1 | sed 's/^/  /' || echo "  ⚠ runtime GC 失败(仅告警,不回滚)" >&2
}

# ── 5. --emergency-tuple:写 OC_RUNTIME_EMERGENCY_TUPLE(部署 checklist 用,§1.1 / R2-M1)──
# 缺省候选=当前 env 四键;显式候选 --image=/--image-id=/--bundle=(瘦身稳态直接登记内嵌镜像逃生点,
# 不必先把现网翻到空 release)。硬验含 immutable ID 钉死(inspect .Id == image_id),见 lib 头注。
emergency_tuple() {
  echo "══ 写 emergency tuple(→ OC_RUNTIME_EMERGENCY_TUPLE)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 候选(显式 --image/--image-id/--bundle,缺省取 env 现值)→ 硬验(embed≠0 / inspect .Id==image_id / release 空 / bundle MANIFEST 全量)→ 写键 + env.bak 轮转"
    return 0
  fi
  hotcfg_rmt oc_hotcfg_write_emergency_tuple "$V5_ENV" "$EMERG_IMAGE" "$EMERG_IMAGE_ID" "$EMERG_BUNDLE" 2>&1 | sed 's/^/  /' \
    || { echo "✗ 写 emergency tuple 失败" >&2; exit 1; }
  echo "✓ emergency tuple 已写入 $V5_ENV(破坏兼容性变更后须刷新并实跑 smoke)。"
}

# ── 5b. --activate-emergency-tuple:把已登记的 emergency tuple 激活为现网 tuple(R3-B1)──
# 逃生场景(瘦身稳态下 release/bundle 产物不可用、须退回内嵌源码镜像)的一等路径:
# 读 OC_RUNTIME_EMERGENCY_TUPLE(登记时已过完整硬验:embed≠0/ID 钉死/bundle 完整门/canary)
# → 组目标 tuple{image,image_id,release="",bundle} 走**完整激活 saga**(canary+restart+smoke+
# history 记账,失败自动回滚)。master 源码不动(extra 空);再次核验 inspect .Id==登记 ID,
# 防登记后镜像被删/tag 漂移(恢复前复核,R2-M1)。
activate_emergency_tuple() {
  echo "══ 激活 emergency tuple(逃生:内嵌源码镜像 + 登记 bundle,release 置空)══"
  assert_no_rollout_in_progress
  resolve_active_lane
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] slot=$ACTIVE_SLOT 读 emergency tuple → saga{canary→env→flip current→restart $ACTIVE_UNIT→smoke $ACTIVE_PORT→history}"
    return 0
  fi
  local ej image image_id bundle rev live_id prev_src
  ej="$(ssh "$KL_HOST" "grep '^OC_RUNTIME_EMERGENCY_TUPLE=' '$V5_ENV' | tail -n1 | cut -d= -f2-")"
  [[ -n "$ej" ]] || { echo "✗ env 无 OC_RUNTIME_EMERGENCY_TUPLE(先 --emergency-tuple 登记)" >&2; exit 1; }
  image="$(jq -r '.image // empty' <<<"$ej")"; image_id="$(jq -r '.image_id // empty' <<<"$ej")"; bundle="$(jq -r '.bundle // empty' <<<"$ej")"
  [[ -n "$image" && -n "$image_id" && -n "$bundle" ]] || { echo "✗ emergency tuple JSON 字段缺失: $ej" >&2; exit 1; }
  # R4-B1:按 **tag** inspect —— 容器最终以 tag 起,必须证明 tag 此刻仍指向登记的 immutable ID
  # (按 ID inspect 只能证明旧镜像还在,发现不了 tag 已被重打)。
  live_id="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}' '$image'" 2>/dev/null || true)"
  [[ "$live_id" == "$image_id" ]] || { echo "✗ emergency 镜像 tag↔ID 复核失败(登记 $image_id,inspect($image)=${live_id:-<gone>})—— tag 漂移或镜像被删,须重建/重打后重新登记" >&2; exit 1; }
  # R4-M1(激活侧):登记值应恒为 canonical bundles/<12hex>;再验一次防手改 env。
  rev="$(basename "$bundle")"
  [[ "$rev" =~ ^[0-9a-f]{12}$ && "$bundle" == "$OC_HOTCFG_PLATFORM_ROOT/bundles/$rev" ]] \
    || { echo "✗ emergency bundle 路径非 canonical bundles/<12hex> 形态: $bundle(重新 --emergency-tuple 登记)" >&2; exit 1; }
  ssh "$KL_HOST" "[ -d '$bundle' ]" || { echo "✗ emergency bundle 已不存在: $bundle(GC 保护集应含它,须排查)" >&2; exit 1; }
  prev_src="$(bg_current_release "$ACTIVE_SRC")"
  assert_lossless_turn_tape_floor "$prev_src"
  assert_lossless_runtime_tuple_floor "$image_id" ""
  local restart_cmd smoke_cmd
  restart_cmd="systemctl restart '$ACTIVE_UNIT'"
  smoke_cmd="$(hotcfg_core_smoke_cmd)"  # R4-M2:与正常激活同强度(含 sessionsDb=ok)
  # masterRelease=prev_src(master 源码不动,history 记当前 live);extra_apply/revert 传空。
  # RFC §1.2:进入不可逆激活 saga(env 翻转 + current + restart)前活体断言远端 lease。此刻 live tuple
  # 未改,失活即以专用 rc=86 crash-stop(saga 未起,无需回滚/cleanup)。
  assert_mutation_lease_alive "emergency-tuple-flip" || { echo "✗ production-mutation lease 失活;crash-stop(live 未改)" >&2; exit 86; }
  hotcfg_rmt oc_hotcfg_activate_saga \
    "$V5_ENV" "$OC_HOTCFG_PLATFORM_ROOT" "$rev" "$OC_HOTCFG_HISTORY" \
    "$image" "$image_id" "" "$bundle" \
    "$restart_cmd" "$smoke_cmd" "" "" "$prev_src" "$prev_src" \
    "" "" "$DEPLOY_RECOVERY_MARKER" "tuple-only" \
    || { echo "✗ emergency 激活 saga 失败,已自动回滚" >&2; exit 1; }
  # 审计 10:逃生通道换掉的正是「执行 agent turn 的容器镜像」,而此前唯一证据是 hotcfg saga 里的
  # 三字段 healthz —— master 的 /healthz 根本不经过容器。挂**非阻断**真 turn:不给逃生通道加阻断门
  # (那会把救援自我否决),但「逃生成功」必须有活体证据,而不是只证明 master 进程还活着。
  smoke_turn_canary_advisory "$prev_src" "emergency-tuple 激活"
  echo "✓ emergency tuple 已激活(image=$image release=<empty> bundle=$rev);存量容器按 runtimeStale 滚动。"
}

# 一次性迁移:实目录 $REMOTE_SRC → symlink 布局(须在无并发部署的受控窗口跑)。
migrate_to_bluegreen() {
  echo "══ v5 迁移蓝绿 symlink 布局 on $KL_HOST ══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 已 symlink 则强 marker 校验后跳过;否则钉 full commit+metadata 原始字节→stop→mv→写 strong .complete→ln -s→start→smoke"
    return 0
  fi
  # R2#3:幂等跳过必须是**合法**蓝绿布局(指向 rel-* 且带 .complete),不能见 symlink 就当已迁移
  if ssh "$KL_HOST" "test -L '$REMOTE_SRC'"; then
    local migrated_current
    migrated_current="$(bg_current_release "$REMOTE_SRC")"
    if [[ -n "$migrated_current" && "$migrated_current" == "$CAPTURED_RELEASE_PREDECESSOR" ]] \
        && assert_release_marker "$migrated_current"; then
      echo "  ✓ 已是合法蓝绿布局,幂等跳过"; return 0
    fi
    echo "✗ $REMOTE_SRC 是 symlink 但 marker/血缘不可信,拒绝自动迁移,人工处置" >&2; return 1
  fi
  # 实目录首次迁移没有旧 marker 可用。首写前从 VERSION.short 唯一解析 trusted local
  # full commit，并逐字节比对该 commit 的 release metadata；unknown/漂移一律拒绝。
  local sha full_sha ts reldir
  sha="$(ssh "$KL_HOST" "jq -er '.commit | select(type == \"string\")' '$REMOTE_SRC/VERSION.json'")" || return 1
  [[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || { echo "✗ 实目录 VERSION.commit 非法:$sha" >&2; return 1; }
  full_sha="$(git -C "$REPO_ROOT" rev-parse --verify "${sha}^{commit}" 2>/dev/null || true)"
  [[ "$full_sha" =~ ^[0-9a-f]{40}$ && "$full_sha" == "$sha"* ]] || {
    echo "✗ 实目录 VERSION short SHA 无法唯一解析:$sha" >&2; return 1;
  }
  assert_release_metadata_matches_commit "$REMOTE_SRC" "$full_sha" || return 1
  # Legacy real-directory migration is another old-code restart path. Establish
  # the reservation before changing modes or stopping/starting that process.
  echo "── 蓝绿迁移前建立 CCB baseline 安全边界 ──"
  install_v5_slot_units || return 1
  harden_release_baseline "$REMOTE_SRC" || return 1
  strip_shared_baseline_env_keys || return 1
  assert_release_baseline_security "$REMOTE_SRC" || return 1
  write_release_baseline_manifest "$REMOTE_SRC" "$full_sha" || return 1
  ts="$(date -u +%Y%m%d-%H%M%S)"
  reldir="$RELEASES_ROOT/rel-$sha-$ts-migrated"
  echo "── 停机 → 实目录搬入 $reldir → 写 strong .complete → symlink → 启动(一次性,几秒停机;ERR 自动恢复贯穿 start)──"
  # ERR trap 覆盖到 start 成功之后才 `trap - ERR`(R2#3:start 失败也回滚);restore 处理已建 symlink 状态
  {
    declare -f release_artifact_digest write_strong_release_marker_local
    cat <<'REMOTE'
set -Eeuo pipefail
remote_src="$1"; releases_root="$2"; reldir="$3"; unit="$4"
full_sha="$5"; short_sha="$6"; built_at="$7"; schema="$8"
mkdir -p "$releases_root"
test ! -e "$reldir"
systemctl stop "$unit"
    moved=0; linked=0
    restore() {
      [ "$linked" = 1 ] && rm -f "$remote_src"
      if [ "$moved" = 1 ] && [ ! -e "$remote_src" ] && [ -d "$reldir" ]; then mv "$reldir" "$remote_src" || true; fi
      systemctl start "$unit" || true; echo 'FATAL: 迁移失败,已尽力恢复实目录并启动旧服务' >&2; }
    trap restore ERR
mv "$remote_src" "$reldir"; moved=1
write_strong_release_marker_local "$reldir" "$full_sha" "$short_sha" "$built_at" "$schema"
ln -s "$reldir" "$remote_src"; linked=1
systemctl start "$unit"
trap - ERR
REMOTE
  } | ssh "$KL_HOST" bash -s -- "$REMOTE_SRC" "$RELEASES_ROOT" "$reldir" "$V5_UNIT" \
    "$full_sha" "$sha" "$ts" "$RELEASE_COMPLETE_SCHEMA_VERSION" \
    || { echo "✗ 迁移执行失败(见上 FATAL 恢复日志)" >&2; return 1; }
  run "sleep 4"
  if ! smoke; then
    echo "✗ 迁移后 smoke 失败,自动回切实目录布局并重启旧服务" >&2
    ssh "$KL_HOST" "set -e; systemctl stop '$V5_UNIT' || true
      [ -L '$REMOTE_SRC' ] && rm -f '$REMOTE_SRC'
      if [ ! -e '$REMOTE_SRC' ] && [ -d '$reldir' ]; then mv '$reldir' '$REMOTE_SRC'; fi
      systemctl start '$V5_UNIT'" || echo "✗ 自动回切也失败,人工核查 $reldir 与 $REMOTE_SRC" >&2
    return 1
  fi
  echo "✓ 蓝绿布局迁移完成:$REMOTE_SRC → $reldir"
}

