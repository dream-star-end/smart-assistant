# shellcheck shell=bash
# Sourced by scripts/deploy-v5-selfhost.sh (03-cutover-and-recovery.sh); do not execute directly.

cutover_clog() {
  local msg
  msg="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  echo "$msg"
  if [[ -n "${CUTOVER_LOG:-}" ]]; then
    echo "$msg" >>"$CUTOVER_LOG"
  fi
}

# 预期由调用方处理失败:只 return,绝不 exit/die。
cutover_fail() {
  CUTOVER_LAST_FAIL="$*"
  cutover_clog "✗ $*"
  return 1
}

cutover_smoke_against_release() { # <rel> [internal recovery context]
  local rel="$1" context="${2:-forward}" hz i ok=0 html spa_ok=0 expected_build got_build
  local policy_rc=0
  host_log_policy_check_release "$rel" || policy_rc=$?
  if (( policy_rc != 0 )); then
    cutover_fail "cutover smoke: host log policy check failed" || :
    return "$policy_rc"
  fi
  expected_build="$(dist_oc_build "$rel")"
  [[ -n "$expected_build" ]] || { cutover_fail "smoke: release dist 缺 oc-build"; return 1; }
  for i in $(seq 1 90); do
    hz="$(curl -fsS --max-time 5 "http://127.0.0.1:${V5_PORT}/healthz" 2>/dev/null || true)"
    if echo "$hz" | jq -e '.ok==true and .runtime.controlPlaneEnabled==true and .runtime.leadership.state=="leader"' >/dev/null 2>&1; then
      ok=1
      break
    fi
    cutover_clog "  /healthz 未收敛,重试 $i/90"
    sleep 2
  done
  [[ "$ok" == 1 ]] || { cutover_fail "cutover smoke 失败: healthz 未收敛 ok+controlPlaneEnabled+leadership=leader"; return 1; }
  cutover_clog "  ✓ healthz ok + controlPlaneEnabled + leadership=leader"
  for i in $(seq 1 15); do
    html="$(curl -fsS --max-time 5 "http://127.0.0.1:${V5_PORT}/" 2>/dev/null || true)"
    if echo "$html" | grep -q 'name="oc-build"'; then
      spa_ok=1
      break
    fi
    sleep 2
  done
  [[ "$spa_ok" == 1 ]] || { cutover_fail "cutover smoke: GET / 缺 oc-build"; return 1; }
  got_build="$(echo "$html" | grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' | grep -o '[0-9a-f]\{8,32\}' | head -1 || true)"
  [[ "$got_build" == "$expected_build" ]] \
    || { cutover_fail "cutover smoke: GET / oc-build=$got_build 不等于 release dist $expected_build"; return 1; }
  cutover_clog "  ✓ GET / oc-build=$got_build 匹配 release dist"
  # egress-health:5 次 × 2s 有界重试。单次 curl 丢一条连接就否掉整班 20 分钟的列车
  # 不成比例;真缺陷(孤儿 listener 黑洞)由 egress_slot_flip 末尾的
  # egress_assert_no_orphan_listener 与下面的双槽拓扑断言兜住,这里的重试不会把它盖掉。
  local eg eg_ok=0
  for i in $(seq 1 5); do
    eg="$(curl -fsS --max-time 5 "http://${V5_EGRESS_BIND}:${V5_EGRESS_PORT}/internal/v5/egress-health" 2>/dev/null || true)"
    if echo "$eg" | jq -e '.ok==true' >/dev/null 2>&1; then eg_ok=1; break; fi
    cutover_clog "  egress-health 未通,重试 $i/5"
    sleep 2
  done
  [[ "$eg_ok" == 1 ]] || { cutover_fail "cutover smoke: egress-health 失败"; return 1; }
  cutover_clog "  ✓ egress-health ok (slot=$(echo "$eg" | jq -r '.slot // "legacy"') mode=$(echo "$eg" | jq -r '.listenMode // "self_bind"') serving=$(egress_describe_topology))"
  # 双槽下额外要求:恰有一个槽 active(翻转后旧槽 deactivating 不算 active)且共享口
  # 应答就来自它 —— 防「新槽私有口绿、共享口仍全由旧槽应答」的假绿。
  if egress_live_release_has_slots; then
    local a b want got
    egress_slot_is_active A && a=1 || a=0
    egress_slot_is_active B && b=1 || b=0
    (( a + b == 1 )) || { cutover_fail "cutover smoke: 双槽 egress 应恰一槽 active,实际 A=$a B=$b"; return 1; }
    want="$([[ $a == 1 ]] && echo A || echo B)"
    got="$(echo "$eg" | jq -r '.slot // empty')"
    [[ "$got" == "$want" ]] || { cutover_fail "cutover smoke: 共享口应答槽=$got,active 槽=$want 不一致"; return 1; }
    cutover_clog "  ✓ egress 双槽拓扑一致:active=$want"
  fi
  # Must pass before either branch persists phase=smoked (survivor invariant).
  # OCV5-1194: dogfood 默认一律走确定性机械验收（/healthz + oc-build + 15s 进程存活 0 5xx，失败 0.1s 自动秒退旧槽）；
  # 外部真 LLM 对话金丝雀 user_contract_gate 仅在显式 OC_V5_FORCE_EXTERNAL_CANARY=1 时运行。
  if [[ "${OC_V5_FORCE_EXTERNAL_CANARY:-0}" != 1 ]]; then
    fast_lane_deterministic_smoke_gate "$rel" || { cutover_fail "cutover smoke: 本地确定性验收失败(${CUTOVER_LAST_FAIL:-unknown})"; return 1; }
  else
    tsum_note smokeMode "full-canary" 2>/dev/null || :
    user_contract_gate "$rel" "$context" || { cutover_fail "cutover smoke: 用户契约门禁(C1–C3 + G1 Go 缓存)失败"; return 1; }
  fi
}

cutover_smoke_healthz_only() {
  local hz i ok=0 eg
  for i in $(seq 1 90); do
    hz="$(curl -fsS --max-time 5 "http://127.0.0.1:${V5_PORT}/healthz" 2>/dev/null || true)"
    if echo "$hz" | jq -e '.ok==true and .runtime.controlPlaneEnabled==true and .runtime.leadership.state=="leader"' >/dev/null 2>&1; then
      ok=1
      break
    fi
    sleep 2
  done
  [[ "$ok" == 1 ]] || return 1
  eg="$(curl -fsS --max-time 5 "http://${V5_EGRESS_BIND}:${V5_EGRESS_PORT}/internal/v5/egress-health" 2>/dev/null || true)"
  echo "$eg" | jq -e '.ok==true' >/dev/null 2>&1
}

cutover_survivor_script() {
  printf '%s\n' "${CUTOVER_SURVIVOR_SCRIPT:-/opt/openclaude/v5-selfhost-breakglass/cutover-survivor.sh}"
}

# phase 必须在覆盖第一个 unit 之前落盘;写失败不得 || true 吞掉。
cutover_persist_phase() {
  local phase="$1" state script
  release_policy_guard_owner || return 86
  CUTOVER_PHASE="$phase"
  state="${SURVIVOR_STATE:-/run/openclaude-v5-selfhost/cutover-survivor.state}"
  if [[ ! -f "$state" || -L "$state" ]]; then
    if release_policy_enabled && [[ "$phase" != pre-install ]]; then return 79; fi
    return 0
  fi
  script="$(cutover_survivor_script)"
  [[ -x "$script" ]] || { cutover_clog "缺 survivor 脚本 $script,无法持久化 phase=$phase"; return 1; }
  SURVIVOR_STATE="$state" bash "$script" --set-phase "$phase"
}

cutover_persist_phase_or_compensate() { # <phase> <reason>
  local phase="$1" reason="$2"
  if ! cutover_persist_phase "$phase"; then
    cutover_compensate "persist-phase-${reason}"
    return $?
  fi
}

cutover_arm_survivor() { # <backup-dir>
  local backup="$1" script src
  release_policy_guard_owner || return 86
  src="$SCRIPT_DIR/v5-selfhost-cutover-survivor.sh"
  [[ -f "$src" ]] || { cutover_clog "缺仓库 survivor 脚本 $src"; return 1; }
  mkdir -p -- "$BREAKGLASS_ROOT"
  install -m 0755 "$src" "$BREAKGLASS_ROOT/cutover-survivor.sh" || return 1
  install -m 0755 "$SCRIPT_DIR/lib/v5-selfhost-cc5-activation.py" "$BREAKGLASS_ROOT/cc5-activation.py" || return 1
  # Preserve the existing installed live-backup recovery implementation.
  # Its two official callers (this controller and the installed survivor) guard
  # pending activation before invoking it; never replace it with worktree-only code.
  script="$(cutover_survivor_script)"
  [[ -x "$script" ]] || { cutover_clog "缺 survivor 脚本 $script"; return 1; }
  if [[ "$backup" == *"/pre-cutover-20260818-144626" ]]; then
    cutover_clog "拒绝武装:backup 是陈旧 Aug18 工作树路径 $backup"
    return 1
  fi
  CUTOVER_SURVIVOR_ARMED=1
  bash "$script" --arm "$$" "$backup" || return 1
}

cutover_disarm_survivor() {
  local script
  script="$(cutover_survivor_script)"
  release_policy_guard_owner || return 86
  if [[ "${CUTOVER_SURVIVOR_ARMED:-0}" == 1 && -x "$script" ]]; then
    bash "$script" --disarm || return 1
  fi
  CUTOVER_SURVIVOR_ARMED=0
}

cutover_disarm_for_rollback() {
  local script
  script="$(cutover_survivor_script)"
  release_policy_guard_owner || return 86
  if [[ "${CUTOVER_SURVIVOR_ARMED:-0}" == 1 && -x "$script" ]]; then
    bash "$script" --disarm-for-rollback || return 1
  fi
  CUTOVER_SURVIVOR_ARMED=0
}

cutover_disarm_compensate_failed() {
  local script
  script="$(cutover_survivor_script)"
  release_policy_guard_owner || return 86
  if [[ "${CUTOVER_SURVIVOR_ARMED:-0}" == 1 && -x "$script" ]]; then
    bash "$script" --disarm-compensate-failed || return 1
  fi
  CUTOVER_SURVIVOR_ARMED=0
}

cutover_backup_units_are_live_wd() { # <backup-dir>
  local backup="$1" wd_m wd_e
  [[ -d "$backup" && -f "$backup/$V5_UNIT" && -f "$backup/$V5_EGRESS_UNIT" ]] || return 1
  wd_m="$(unit_template_working_directory "$backup/$V5_UNIT")"
  wd_e="$(unit_template_working_directory "$backup/$V5_EGRESS_UNIT")"
  [[ "$wd_m" == "$MASTER_LIVE_LINK" && "$wd_e" == "$MASTER_LIVE_LINK" ]]
}

cutover_tier2_restore() { # <backup-dir>
  local backup="$1" restore
  cc5_activation_restore_guard || return "$?"
  restore="/opt/openclaude/v5-selfhost-breakglass/restore-worktree-units.sh"
  [[ -d "$backup" ]] || { cutover_clog "二级失败:备份目录不存在 $backup"; return 1; }
  if ! cutover_backup_units_are_live_wd "$backup"; then
    cutover_clog "二级拒绝:备份 $backup 不是本次 live WD forensics(禁止装工作树 unit)"
    printf 'reason=cutover-tier2-refused-worktree-backup\nbackup=%s\nwritten=%s\n' \
      "$backup" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      >"$MASTER_RELEASES_ROOT/.manual-recovery-required"
    return 1
  fi
  [[ -x "$restore" ]] || { cutover_clog "二级失败:缺 $restore"; return 1; }
  bash "$restore" --backup-dir "$backup"
  if ! cutover_smoke_healthz_only; then
    cutover_clog "二级恢复后 healthz 未绿 backup=$backup"
    return 1
  fi
}

cutover_rollback_inplace() { # <failed-rel> <backup-dir>
  local backup="$2" raw prev rb_restart_rc=0 t2_rc=0
  local CC5_ACTIVATION_COMPENSATING=1
  local CUTOVER_COMPENSATING=1
  if [[ -n "${V5_DUAL_SLOT_RECOVERY_LOCK:-}" && ( -f "$V5_DUAL_SLOT_RECOVERY_LOCK" || -L "$V5_DUAL_SLOT_RECOVERY_LOCK" ) ]]; then
    cutover_clog "  ✗ 检测到双槽恢复锁 ${V5_DUAL_SLOT_RECOVERY_LOCK}，禁止自动补偿翻槽/覆写，透传 79"
    return 79
  fi
  if [[ -n "${MASTER_RELEASES_ROOT:-}" && ( -f "$MASTER_RELEASES_ROOT/.manual-recovery-required" || -L "$MASTER_RELEASES_ROOT/.manual-recovery-required" ) ]]; then
    cutover_clog "  ✗ 检测到人工恢复标记 ${MASTER_RELEASES_ROOT}/.manual-recovery-required，禁止自动补偿翻槽/覆写，透传 79"
    return 79
  fi
  # A post-saga cutover failure also reaches this path. Restore the two keys
  # before switching/restarting the predecessor; UNKNOWN stops every fallback.
  cc5_activation_revert || return "$?"
  cutover_clog "── 统一补偿出口 phase=${CUTOVER_PHASE:-?} ──"
  write_cutover_grace || true
  raw="$(tr -d '[:space:]' <"$MASTER_RELEASES_ROOT/.prev-release" 2>/dev/null || true)"
  prev=""
  if prev="$(canonicalize_prev_release "$raw")"; then
    cutover_clog "  一级: canonicalize+digest 通过 → $prev"
    if atomic_flip_live_symlink "$prev"; then
      write_cutover_grace || true
      rb_restart_rc=0
      eval "$(egress_then_master_restart_cmd)" || rb_restart_rc=$?
      if [[ "$rb_restart_rc" == 79 ]]; then
        cutover_clog "  ✗ 一级 restart 返回 recovery_required(rc=79)，禁止降二级覆写，透传 79"
        return 79
      fi
      if [[ "$rb_restart_rc" == 0 ]]; then
        if cutover_smoke_healthz_only; then
          cutover_clog "  一级回滚后复合健康通过"
          return 0
        fi
        cutover_clog "  一级 smoke 失败,立刻降二级"
      else
        cutover_clog "  一级 restart 失败,立刻降二级"
      fi
    else
      cutover_clog "  一级 symlink 失败,立刻降二级"
    fi
  else
    cutover_clog "  一级无合法 prev(首次 none 或 digest/路径失败),降二级"
  fi
  cutover_clog "  二级: 从本次 forensics $backup 恢复 live unit"
  t2_rc=0
  cutover_tier2_restore "$backup" || t2_rc=$?
  if [[ "$t2_rc" == 0 ]]; then
    cutover_clog "  二级恢复且健康确认"
    return 0
  fi
  if [[ "$t2_rc" == 79 ]]; then
    cutover_clog "  ✗ 二级恢复被守卫拦截(rc=79)，原样透传 79"
    return 79
  fi
  printf 'reason=cutover-rollback-smoke-failed\nwritten=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    >"$MASTER_RELEASES_ROOT/.manual-recovery-required"
  cutover_clog "两级补偿后仍失败。已写 $MASTER_RELEASES_ROOT/.manual-recovery-required"
  cutover_clog "应急: 从 pre-cutover-<本次> 装 live unit,并 cutover-survivor.sh --disarm"
  return 1
}

cutover_compensate() { # <reason>
  local reason="$1" policy_rc=0
  tsum_mark X.compensate 2>/dev/null || :
  if release_policy_enabled; then
    release_policy_failure "$reason" || policy_rc=$?
    case "$policy_rc" in
      0) : ;;
      78|79|86) release_policy_keep_failed "${CUTOVER_REL:-}" "$reason" "$policy_rc"; return $? ;;
      *) return 79 ;;
    esac
  fi
  cutover_clog "补偿: reason=$reason mutated=${CUTOVER_MUTATED:-0} phase=${CUTOVER_PHASE:-?}"
  if [[ "${CUTOVER_MUTATED:-0}" != 1 ]]; then
    cutover_clog "尚未覆盖 installed unit,无需回滚"
    return 1
  fi
  if [[ "${CUTOVER_INNER_MANUAL_RECOVERY:-0}" == 1 || "${HOTCFG_SAGA_ROLLBACK_STATE:-}" == "manual_recovery" ]] \
     || [[ -n "${V5_DUAL_SLOT_RECOVERY_LOCK:-}" && ( -f "$V5_DUAL_SLOT_RECOVERY_LOCK" || -L "$V5_DUAL_SLOT_RECOVERY_LOCK" ) ]] \
     || [[ -n "${MASTER_RELEASES_ROOT:-}" && ( -f "$MASTER_RELEASES_ROOT/.manual-recovery-required" || -L "$MASTER_RELEASES_ROOT/.manual-recovery-required" ) ]]; then
    cutover_clog "  ✗ 检测到恢复锁或内层人工恢复态，禁止外层补偿覆写与 disarm-committed，透传 79"
    CUTOVER_RECOVERY_REQUIRED=1
    return 79
  fi
  if [[ "$reason" == "joint-activate" ]] \
     && { [[ "${CUTOVER_INNER_COMPENSATED:-0}" == 1 || "${HOTCFG_SAGA_ROLLBACK_STATE:-}" == "recovered" ]] \
          || { [[ "${HOTCFG_SAGA_RESTART_ATTEMPTED:-}" == 0 && "${CUTOVER_LIVE_FLIPPED:-}" == 0 && -z "${HOTCFG_SAGA_ROLLBACK_STATE:-}" ]] \
               && declare -F cutover_smoke_healthz_only >/dev/null 2>&1 && cutover_smoke_healthz_only; }; }; then
    local raw="" prev="" live_now="" align_ok=1
    raw="$(tr -d '[:space:]' <"$MASTER_RELEASES_ROOT/.prev-release" 2>/dev/null || true)"
    if [[ -n "$raw" && "$raw" != "none" && "$raw" != "NONE" ]] && prev="$(canonicalize_prev_release "$raw")"; then
      live_now="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
      if [[ "$live_now" != "$prev" ]]; then
        cutover_clog "  内层 saga 已收敛，对齐 live symlink → $prev"
        if ! atomic_flip_live_symlink "$prev"; then
          cutover_clog "  ✗ 内层已收敛但 live symlink 对齐失败，转入完整补偿"
          align_ok=0
        fi
      fi
    fi
    if [[ "$align_ok" == 1 ]]; then
      cutover_clog "  ✓ 内层 saga 已完成补偿收敛 (restart_attempted=${HOTCFG_SAGA_RESTART_ATTEMPTED:-0})，跳过外层重复翻槽并解除 survivor 布防"
      cutover_disarm_survivor || cutover_clog "补偿后 disarm 失败(不掩盖补偿结果)"
      if release_policy_enabled; then
        release_policy_finish_compensation
        return $?
      fi
      return 1
    fi
  fi
  local rb_rc=0
  cutover_rollback_inplace "${CUTOVER_REL:-}" "${CUTOVER_BACKUP:-missing}" || rb_rc=$?
  if [[ "$rb_rc" == 79 ]]; then
    cutover_clog "  ✗ cutover_rollback_inplace 返回 recovery_required(rc=79)，禁止覆写与 disarm-committed，透传 79"
    CUTOVER_RECOVERY_REQUIRED=1
    return 79
  fi
  # 无论补偿成败都必须解除幸存者布防,否则 timeout 会在健康 live 上再装陈旧备份。
  if [[ "$rb_rc" == 0 ]]; then
    cutover_disarm_survivor || cutover_clog "补偿后 disarm 失败(不掩盖补偿结果 rc=$rb_rc)"
  else
    # 禁止先写 committed marker: 先落盘 .manual-recovery-required 与 phase=compensate-failed,
    # 再调用 --disarm-compensate-failed 停 watch/timeout(绝不写 SURVIVOR_COMMITTED)。
    if [[ ! -f "$MASTER_RELEASES_ROOT/.manual-recovery-required" ]]; then
      mkdir -p -- "$MASTER_RELEASES_ROOT" 2>/dev/null || true
      printf 'reason=cutover-compensate-failed\nwritten=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        >"$MASTER_RELEASES_ROOT/.manual-recovery-required" \
        || cutover_clog "  ⚠ 无法落盘 $MASTER_RELEASES_ROOT/.manual-recovery-required"
    fi
    CUTOVER_RECOVERY_REQUIRED=1
    cutover_persist_phase compensate-failed \
      || cutover_clog "  ⚠ 无法落盘 phase=compensate-failed(列车仍记 recovery_required)"
    cutover_disarm_compensate_failed \
      || cutover_clog "补偿失败后 disarm-compensate-failed 失败(不掩盖补偿结果 rc=$rb_rc)"
  fi
  if release_policy_enabled; then
    [[ "$rb_rc" == 0 ]] || return 79
    release_policy_finish_compensation
    return $?
  fi
  return 1
}

# ── OCV5-418 门禁失败留在新版(stay)────────────────────────────────────────
# 只覆盖「新 release 已切换、restart 成功」之后的正向门禁:healthz 收敛、GET / oc-build、
# egress、C1–C3。安装 / 迁移 / 翻转 / restart 失败时新版可能根本没起来,照旧补偿。

selfhost_policy_get() { # <key> → 值(可为空)。告警走 stderr,stdout 只给值。
  local k="$1" v f="$SELFHOST_POLICY_FILE" mode
  v="${!k:-}"
  if [[ -z "$v" && -f "$f" && ! -L "$f" ]]; then
    mode="$(stat -c '%a' -- "$f" 2>/dev/null || echo 777)"
    if [[ "$(stat -c '%u' -- "$f" 2>/dev/null)" == "$(id -u)" ]] && (( (8#$mode & 8#022) == 0 )); then
      v="$(sed -n "s/^${k}=//p" "$f" | tail -n1 | tr -d "\"'[:space:]")"
    else
      cutover_clog "  ⚠ 策略文件 $f 不是本用户所有或组/他人可写,忽略" >&2
    fi
  fi
  printf '%s' "$v"
}

# OCV5-496: explicit user approval for one personal release with an unfunded Go key.
# Bind only G1 to the candidate source SHA; another release defaults to the full gate.
go_cache_user_waiver_matches() { # <rel>
  local want sha
  want="$(selfhost_policy_get OC_V5_SELFHOST_SKIP_GO_CACHE_SHA)"
  [[ "$want" =~ ^[0-9a-f]{40}$ ]] || return 1
  sha="$(jq -er '.sourceCommit' "$1/.complete" 2>/dev/null || true)"
  [[ "$sha" == "$want" ]]
}

gate_fail_policy() { # → rollback|stay;非法值按 rollback(保持旧行为)
  local p
  p="$(selfhost_policy_get OC_V5_SELFHOST_ON_GATE_FAIL)"
  case "$p" in
    stay) printf 'stay' ;;
    rollback | '') printf 'rollback' ;;
    *)
      cutover_clog "  ⚠ OC_V5_SELFHOST_ON_GATE_FAIL=$(printf '%s' "$p" | tr -cd 'a-z_-' | cut -c1-20) 非法,按 rollback" >&2
      printf 'rollback'
      ;;
  esac
}

stay_window_sec() { # 维护窗口秒数,默认 2h(用户 2026-10-14 03:15 确认)
  local w
  w="$(selfhost_policy_get OC_V5_SELFHOST_STAY_WINDOW_SEC)"
  [[ "$w" =~ ^[1-9][0-9]{1,5}$ ]] || w=7200
  printf '%s' "$w"
}

# 演练:策略文件写明精确 40 位 sourceCommit 时,真实门禁跑完且通过后仍判失败一次。
# 绑定精确 SHA,下一班(不同 SHA)自动失效;不能用来跳过任何门禁。
gate_fail_drill_armed() { # <rel>
  local want sha
  want="$(selfhost_policy_get OC_V5_SELFHOST_GATE_FAIL_DRILL_SHA)"
  [[ "$want" =~ ^[0-9a-f]{40}$ ]] || return 1
  sha="$(jq -er '.sourceCommit' "$1/.complete" 2>/dev/null || true)"
  [[ "$sha" == "$want" ]]
}

cutover_gate_against_release() { # <rel>
  local rel="$1" rc=0
  CUTOVER_GATE_FAILED=""
  CUTOVER_LAST_FAIL=""
  cutover_smoke_against_release "$rel" || rc=$?
  if [[ "$rc" == 0 ]] && gate_fail_drill_armed "$rel"; then
    cutover_fail "门禁失败演练:策略文件指定本 sourceCommit,真实门禁已通过,按演练判失败" || true
    rc=99
  fi
  if [[ "$rc" == 0 ]]; then
    release_policy_enabled && RELEASE_POLICY_GATES_PASSED=1
    return 0
  fi
  if release_policy_enabled; then
    CUTOVER_GATE_FAILED=smoke
    return "$rc"
  fi
  if [[ "$(gate_fail_policy)" == stay ]]; then
    if [[ "$rc" == 99 ]]; then CUTOVER_GATE_FAILED="drill"; else CUTOVER_GATE_FAILED="smoke"; fi
    cutover_clog "  ⚠ 门禁失败 policy=stay:不回滚运行面,保留 $rel 现场(${CUTOVER_GATE_FAILED}: ${CUTOVER_LAST_FAIL:-?})"
    return 0
  fi
  return "$rc"
}

write_stay_maintenance() { # <rel> <until-epoch>;已有更晚的窗口则保留
  local rel="$1" until_ts="$2" cur tmp
  if [[ -f "$V5_WATCH_MAINT" && ! -L "$V5_WATCH_MAINT" ]]; then
    cur="$(sed -n 's/^until=\([0-9][0-9]*\)$/\1/p' "$V5_WATCH_MAINT" | head -n1)"
    if [[ "$cur" =~ ^[0-9]+$ ]] && (( cur >= until_ts )); then
      cutover_clog "  · 已有更晚的维护窗口 until=$cur,保留"
      return 0
    fi
  fi
  [[ -L "$V5_WATCH_MAINT" ]] && { cutover_clog "  ✗ 维护标记是符号链接,拒绝写 $V5_WATCH_MAINT"; return 1; }
  mkdir -p -- "$(dirname -- "$V5_WATCH_MAINT")" || return 1
  tmp="$V5_WATCH_MAINT.tmp.$$"
  printf 'until=%s\nsource=deploy-gate-fail-stay\nrel=%s\nwritten=%s\n' \
    "$until_ts" "$rel" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$tmp" \
    && mv -f -- "$tmp" "$V5_WATCH_MAINT" || { rm -f -- "$tmp"; return 1; }
}

# 下一班 committed 时撤掉本机制写的维护窗口(人工写的不动)。
clear_stay_maintenance() {
  [[ -f "$V5_WATCH_MAINT" && ! -L "$V5_WATCH_MAINT" ]] || return 0
  grep -qx 'source=deploy-gate-fail-stay' "$V5_WATCH_MAINT" || return 0
  rm -f -- "$V5_WATCH_MAINT" && cutover_clog "  ✓ 已撤销上一班 stay 留下的维护窗口"
}

deploy_alert() { # <event> <rel> <message>;critical,只入队+补投,失败不影响结果
  local bin="$V5_WATCH_DIR/alert.sh"
  if [[ ! -x "$bin" ]]; then
    cutover_clog "  ⚠ 缺 $bin,未发 $1 告警"
    return 0
  fi
  timeout 10 "$bin" --event "$1" --severity critical --live "$2" --message "$3" >/dev/null 2>&1 \
    || cutover_clog "  ⚠ 告警入队失败 event=$1"
  timeout 30 "$bin" --flush >/dev/null 2>&1 || cutover_clog "  ⚠ 告警补投失败(下一拍看护会重投)"
  return 0
}

# stay 收尾:不补偿、不写不可逆 model authority marker、不 GC、不同步看护/开机脚本;
# survivor 落 kept-failed 后解除;写维护窗口挡看护回切;列车记 failed;发 critical 告警。
# kept-failed 落盘失败则退回原补偿(survivor 仍按旧 phase 判定,不能留半截状态)。
cutover_keep_failed() { # <rel>
  local rel="$1" win until_ts reason
  CUTOVER_KEPT_FAILED_REL="$rel"
  cutover_clog "══ 门禁失败,按 OC_V5_SELFHOST_ON_GATE_FAIL=stay 留在新版 $rel ══"
  if ! cutover_persist_phase kept-failed; then
    CUTOVER_KEPT_FAILED_REL=""
    cutover_clog "  ✗ 无法落盘 phase=kept-failed,退回原补偿路径"
    cutover_compensate "persist-phase-kept-failed"
    return $?
  fi
  if [[ "${CUTOVER_SURVIVOR_ARMED:-0}" == 1 ]]; then
    if bash "$(cutover_survivor_script)" --disarm-kept; then
      CUTOVER_SURVIVOR_ARMED=0
    else
      cutover_clog "  ⚠ survivor --disarm-kept 失败;phase=kept-failed 时 survivor 也不会恢复"
    fi
  fi
  win="$(stay_window_sec)"
  until_ts=$(( $(date +%s) + win ))
  if write_stay_maintenance "$rel" "$until_ts"; then
    cutover_clog "  ✓ 看护维护窗口 ${win}s(until=$until_ts):窗口内看护不回切,过期后恢复保护"
  else
    cutover_clog "  ⚠ 维护窗口写入失败:看护 grace 过后若复合健康红会按阈值回切"
  fi
  reason="gate-failed-kept-live=$rel gate=${CUTOVER_GATE_FAILED:-?} detail=${CUTOVER_LAST_FAIL:-?}"
  lease_train_finish failed "$reason"
  deploy_alert deploy_gate_failed_kept "$rel" "个人版门禁失败,按 stay 策略留在新版 ${rel##*/}。失败项:${CUTOVER_LAST_FAIL:-?}。维护窗口 ${win}s 内看护不回切。现场:${CUTOVER_LOG:-?}。下一步:修好后发新列车前滚;要回上一版按 runbook 人工回滚(.prev-release 未改)。"
  cutover_clog "  现场保留:cutover 日志 ${CUTOVER_LOG:-?};未跑 release GC;.prev-release 仍指向上一版"
  cutover_clog "✗ --cutover 门禁失败(已留在新版 $rel):$reason"
  return 1
}

# Selfhost has no commercial canary/observation lane. Once a deterministic
# joint cutover has activated one exact source/runtime tuple and the live
# master+egress smoke proves all model-authority capabilities, persist the
# irreversible step-5 marker here. Never run this from ensure_model_authority:
# that function executes before migrations/build/cutover and would bind the
# evidence to the previous live tuple.
persist_selfhost_model_authority_cutover() { # <exact live master release>
  local rel="$1" live source_sha image image_id runtime_release bundle
  local runtime_sha runtime_caps master_caps egress_caps insert_result
  local db_exists role_check stored_ok db_recheck env_recheck

  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] smoke 后以 NOLOGIN role ${MODEL_AUTHORITY_DEPLOY_ROLE} 写 DB cutover marker,再写 OC_MODEL_AUTHORITY_CUTOVER=1"
    return 0
  fi

  [[ "$(oc_hotcfg_env_get "$V5_ENV" OC_MODEL_AUTHORITY)" == 1 ]] \
    || die "model authority marker 拒写:OC_MODEL_AUTHORITY≠1"
  [[ "$(oc_hotcfg_env_get "$V5_ENV" OC_MODEL_AUTHORITY_PROVISION_REQUIRED)" == 1 ]] \
    || die "model authority marker 拒写:OC_MODEL_AUTHORITY_PROVISION_REQUIRED≠1"

  # Existing DB evidence is irreversible. Do not rewrite its historical tuple;
  # only repair the secondary env source if an earlier write stopped halfway.
  db_exists="$(psql_as_postgres -d "$PG_DB" -qAt -c \
    "SELECT EXISTS(SELECT 1 FROM model_authority_deploy_state WHERE key='cutover')::text" | tr -d '[:space:]')" \
    || die "model authority marker 探测失败"
  if [[ "$db_exists" == true ]]; then
    ensure_env_kv "$V5_ENV" OC_MODEL_AUTHORITY_CUTOVER 1
    env_recheck="$(oc_hotcfg_env_get "$V5_ENV" OC_MODEL_AUTHORITY_CUTOVER)"
    [[ "$env_recheck" == 1 ]] || die "DB marker 已存在,但 env marker 修复失败"
    cutover_clog "  ✓ model authority cutover marker 已存在;env 双源已补齐"
    return 0
  fi
  if [[ "${CUTOVER_JOINT:-0}" != 1 ]]; then
    cutover_clog "  · model authority DB marker 尚无;non-joint cutover 只切 master,不得创建 tuple cutover 证据"
    return 0
  fi

  live="$(readlink -f "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  [[ -n "$live" && "$live" == "$rel" ]] \
    || die "model authority marker 拒写:live=$live 不等于本次 smoke release=$rel"
  case "$live" in
    "$MASTER_RELEASES_ROOT"/rel-*) ;;
    *) die "model authority marker 拒写:live 不在 releases 根:$live" ;;
  esac
  source_sha="$(jq -er '.sourceCommit | select(test("^[0-9a-f]{40}$"))' "$live/.complete")" \
    || die "model authority marker 拒写:live .complete 缺精确 sourceCommit"

  # Re-derive the active tuple after joint activation. Do not trust the build
  # globals: env is what the restarted supervisor actually consumes.
  image="$(oc_hotcfg_env_get "$V5_ENV" OC_RUNTIME_IMAGE)"
  image_id="$(oc_hotcfg_env_get "$V5_ENV" OC_RUNTIME_IMAGE_ID)"
  runtime_release="$(oc_hotcfg_env_get "$V5_ENV" OC_RUNTIME_RELEASE)"
  bundle="$(oc_hotcfg_env_get "$V5_ENV" OC_PLATFORM_BUNDLE)"
  [[ -n "$image" && -n "$image_id" && -n "$runtime_release" && -n "$bundle" ]] \
    || die "model authority marker 拒写:active runtime tuple 不完整"
  [[ "$(docker image inspect --format '{{.Id}}' "$image" 2>/dev/null || true)" == "$image_id" ]] \
    || die "model authority marker 拒写:runtime image tag↔ID 漂移"
  case "$runtime_release" in
    "$OC_HOTCFG_RELEASES_ROOT"/rel-*) ;;
    *) die "model authority marker 拒写:runtime release 路径非法:$runtime_release" ;;
  esac
  case "$bundle" in
    "$OC_HOTCFG_PLATFORM_ROOT"/bundles/*) ;;
    *) die "model authority marker 拒写:platform bundle 路径非法:$bundle" ;;
  esac
  [[ -f "$runtime_release/MANIFEST.json" && -f "$bundle/MANIFEST.json" ]] \
    || die "model authority marker 拒写:active runtime/bundle manifest 缺失"
  runtime_sha="$(jq -er '.sourceCommit' "$runtime_release/MANIFEST.json")" \
    || die "model authority marker 拒写:runtime release 缺 sourceCommit"
  [[ "$runtime_sha" == "$source_sha" ]] \
    || die "model authority marker 拒写:master/runtime source 不同($source_sha != $runtime_sha)"
  runtime_caps="$(jq -er '(.capabilities // []) | join(" ")' "$runtime_release/MANIFEST.json")" \
    || die "model authority marker 拒写:runtime capabilities 不可读"
  case " $runtime_caps " in *" model_authority_v1 "*) ;; *) die "model authority marker 拒写:runtime 未声明 model_authority_v1" ;; esac

  master_caps="$(curl -fsS --max-time 5 "http://127.0.0.1:${V5_PORT}/healthz" \
    | jq -er '(.runtime.capabilities // []) | join(" ")')" \
    || die "model authority marker 拒写:master 活体 capability 不可读"
  case " $master_caps " in *" model_authority_v1 "*) ;; *) die "model authority marker 拒写:master 活体缺 model_authority_v1" ;; esac
  egress_caps="$(curl -fsS --max-time 5 \
    "http://${V5_EGRESS_BIND}:${V5_EGRESS_PORT}/internal/v5/egress-health" \
    | jq -er '(.capabilities // []) | join(" ")')" \
    || die "model authority marker 拒写:egress 活体 capability 不可读"
  case " $egress_caps " in *" model_authority_v1-egress "*) ;; *) die "model authority marker 拒写:egress 活体缺 model_authority_v1-egress" ;; esac

  # postgres assumes the NOLOGIN deploy role only for the evidence transaction;
  # migration 0144 remains the sole grant authority.
  psql_as_postgres -d "$PG_DB" -q <<SQL
DO \$role\$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${MODEL_AUTHORITY_DEPLOY_ROLE}') THEN
    ALTER ROLE ${MODEL_AUTHORITY_DEPLOY_ROLE} NOLOGIN;
  ELSE
    CREATE ROLE ${MODEL_AUTHORITY_DEPLOY_ROLE} NOLOGIN;
  END IF;
END
\$role\$;
GRANT CONNECT ON DATABASE ${PG_DB} TO ${MODEL_AUTHORITY_DEPLOY_ROLE};
SELECT fn_model_authority_grant_deploy_role('${MODEL_AUTHORITY_DEPLOY_ROLE}');
SQL
  role_check="$(psql_as_postgres -d "$PG_DB" -qAt <<SQL
BEGIN;
SET LOCAL ROLE ${MODEL_AUTHORITY_DEPLOY_ROLE};
SELECT current_user || ':' ||
  has_table_privilege(current_user,'model_authority_deploy_state','SELECT,INSERT,UPDATE')::text || ':' ||
  has_table_privilege(current_user,'model_catalog','UPDATE')::text;
ROLLBACK;
SQL
)"
  role_check="$(printf '%s' "$role_check" | tr -d '[:space:]')"
  [[ "$role_check" == "${MODEL_AUTHORITY_DEPLOY_ROLE}:true:false" ]] \
    || die "model authority deploy role 权限边界错误:$role_check"
  [[ "$(psql_as_postgres -d "$PG_DB" -qAt -c \
    "SELECT (NOT rolcanlogin)::text FROM pg_roles WHERE rolname='${MODEL_AUTHORITY_DEPLOY_ROLE}'" | tr -d '[:space:]')" == true ]] \
    || die "model authority deploy role 必须 NOLOGIN"

  # Lock the singleton epoch in the same transaction that inserts the evidence.
  # ON CONFLICT never rewrites irreversible history: a concurrent winner turns
  # this attempt into the same env-repair path as the precheck above.
  insert_result="$(psql_as_postgres -d "$PG_DB" -qAt \
    -v release_sha="$source_sha" -v master_release="$live" \
    -v image="$image" -v image_id="$image_id" \
    -v runtime_release="$runtime_release" -v bundle="$bundle" <<SQL
BEGIN;
SET LOCAL ROLE ${MODEL_AUTHORITY_DEPLOY_ROLE};
WITH locked_epoch AS MATERIALIZED (
  SELECT epoch FROM model_security_epoch WHERE id FOR UPDATE
), inserted AS (
  INSERT INTO model_authority_deploy_state(key,value,description)
  SELECT 'cutover',jsonb_build_object(
    'at',NOW()::text,
    'by','deploy-v5-selfhost.sh',
    'kind','selfhost_deterministic_cutover',
    'release_sha',:'release_sha',
    'master_release',:'master_release',
    'runtime_tuple',jsonb_build_object(
      'image',:'image','image_id',:'image_id','release',:'runtime_release','bundle',:'bundle'
    ),
    'security_epoch',locked_epoch.epoch::text
  ),'selfhost deterministic model-authority cutover after exact joint tuple smoke; baked rollback forbidden'
  FROM locked_epoch
  ON CONFLICT (key) DO NOTHING
  RETURNING 1
)
SELECT CASE WHEN EXISTS(SELECT 1 FROM inserted) THEN 'inserted' ELSE 'existing' END;
COMMIT;
SQL
)" || die "model authority DB marker 事务失败"
  insert_result="$(printf '%s' "$insert_result" | tr -d '[:space:]')"
  [[ "$insert_result" == inserted || "$insert_result" == existing ]] \
    || die "model authority DB marker 事务返回非法:$insert_result"

  if [[ "$insert_result" == inserted ]]; then
    stored_ok="$(psql_as_postgres -d "$PG_DB" -qAt \
      -v release_sha="$source_sha" -v master_release="$live" \
      -v image="$image" -v image_id="$image_id" \
      -v runtime_release="$runtime_release" -v bundle="$bundle" <<SQL
SELECT (
  value->>'kind'='selfhost_deterministic_cutover'
  AND value->>'release_sha'=:'release_sha'
  AND value->>'master_release'=:'master_release'
  AND value->'runtime_tuple'->>'image'=:'image'
  AND value->'runtime_tuple'->>'image_id'=:'image_id'
  AND value->'runtime_tuple'->>'release'=:'runtime_release'
  AND value->'runtime_tuple'->>'bundle'=:'bundle'
  AND value->>'security_epoch' ~ '^[0-9]+$'
)::text FROM model_authority_deploy_state WHERE key='cutover';
SQL
)" || die "model authority DB marker exact tuple 回读失败"
    stored_ok="$(printf '%s' "$stored_ok" | tr -d '[:space:]')"
    [[ "$stored_ok" == true ]] || die "model authority DB marker 回读与 exact tuple 不一致"
  else
    cutover_clog "  · 并发 deploy 已先写不可逆 marker;保留既有 DB 证据,只补 env"
  fi

  # DB is durable authority. Only after insert/existing confirmation may the env floor be set.
  ensure_env_kv "$V5_ENV" OC_MODEL_AUTHORITY_CUTOVER 1

  db_recheck="$(psql_as_postgres -d "$PG_DB" -qAt -c \
    "SELECT EXISTS(SELECT 1 FROM model_authority_deploy_state WHERE key='cutover')::text" | tr -d '[:space:]')"
  env_recheck="$(oc_hotcfg_env_get "$V5_ENV" OC_MODEL_AUTHORITY_CUTOVER)"
  [[ "$db_recheck" == true && "$env_recheck" == 1 ]] \
    || die "model authority 双源 marker 复核失败(DB=$db_recheck env=$env_recheck)"
  cutover_clog "  ✓ model authority cutover marker 已按 DB→env 顺序绑定 exact live tuple"
}
