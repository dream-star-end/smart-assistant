# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (12-p3-cohort-lanes.sh); do not execute directly.

canary() {
  if [[ "$DEPLOY_STAGE" == "prewarm" ]]; then
    echo "══ v5 --stage=prewarm(L0 真蓝绿空闲槽预热;在线槽零中断)══"
  else
    echo "══ v5 --canary(蓝绿双 master 起手;RFC D5)══"
  fi
  resolve_active_lane
  assert_bluegreen_layout "$ACTIVE_SRC"
  [[ "$DRY" == 1 ]] || assert_release_marker "$(bg_current_release "$ACTIVE_SRC")"
  assert_runtime_channel_column
  local requested_release="" p3_target_source=""
  if [[ -n "$CANARY_RELEASE" ]]; then
    requested_release="$(resolve_specified_canary_release_dir)" || exit 1
    assert_release_marker "$requested_release"
    assert_release_required_migrations "$requested_release"
    p3_target_source="$(resolve_specified_canary_source_commit)" || exit 1
  else
    p3_target_source="$(resolve_release_source_commit)" || exit 1
  fi
  assert_p3_preserved_tuple_matches_candidate "$p3_target_source" || exit 1
  if [[ -n "$EMERGENCY_INCIDENT" ]]; then
    consume_emergency_authorization || exit 1
  fi
  prepare_live_baseline_safety || { echo "✗ live baseline 安全迁移失败,拒绝 canary" >&2; exit 1; }
  ds_snapshot
  ds_assert_phase stable
  local predecessor_release="$DS_active_release" predecessor_runtime_tuple
  if [[ "$DRY" == 1 ]]; then
    predecessor_runtime_tuple='{"dry_run":true}'
  else
    predecessor_runtime_tuple="$(model_authority_runtime_tuple)" || exit 1
  fi
  # BLOCKER 6:canary 起手断言 active_release 非 NULL 且目录存在(seed=NULL;基建版须先跑一次传统
  # deploy 校准 active_release)。否则 capability preflight 会拿假/空 active release 做兼容比较。
  if [[ "$DRY" != 1 ]]; then
    [[ -n "$DS_active_release" ]] || {
      echo "✗ deploy_state.active_release 为空(NULL)。基建版首个 --canary 前必须先跑一次传统 deploy" >&2
      echo "  (deploy-v5.sh 或 --dist)以把 active_release 校准成真实 release 目录。" >&2
      exit 1
    }
    local _ar="$DS_active_release"; [[ "$_ar" == /* ]] || _ar="$RELEASES_ROOT/$_ar"
    ssh "$KL_HOST" "test -d '$_ar'" || {
      echo "✗ active_release 目录不存在:$_ar(已被 GC?先跑一次传统 deploy 重新校准)。" >&2
      exit 1
    }
  fi
  local cand; cand="$(slot_other "$DS_active_slot")"
  echo "  · active=$DS_active_slot → candidate=$cand"
  CANDIDATE_SYMLINK_FLIPPED=0
  new_operation_id canary
  # step0(起手):CAS phase=canary,预留 candidate,transition_step=0,operation_id(准备期 matcher 不可见)
  ds_cas_or_die "phase='canary', candidate_slot='$cand', transition_step=0, operation_id='$OP'" 0 "canary-begin candidate=$cand"

  # step1:build release(--canary=<rel> 复用现有 release;否则从 HEAD build_release --with-dist)
  local reldir
  if [[ -n "$CANARY_RELEASE" ]]; then
    reldir="$requested_release"
    echo "── 复用指定 release:$reldir ──"
  else
    WITH_DIST=1
    build_release || {
      echo "✗ build_release 失败(回正 canary<READY 状态,live 未改)" >&2
      recover_canary_prep "$cand" || true
      mark_gate_waivers_revoked; cleanup_uncommitted_gate_waivers || true
      exit 1
    }
    reldir="$BUILT_RELEASE"
  fi
  [[ "$DRY" == 1 ]] && reldir="$RELEASES_ROOT/rel-cand-dry"
  assert_release_marker "$reldir" || {
    echo "✗ candidate release 完整 marker 无效;回 stable(§8 canary<READY)" >&2
    recover_canary_prep "$cand"
    exit 1
  }
  assert_release_baseline_security "$reldir" || {
    echo "✗ candidate release baseline 不安全;回 stable(§8 canary<READY)" >&2
    recover_canary_prep "$cand"
    exit 1
  }
  knowledge_planet_plugin_assert_release_compatible "$reldir" "$reldir" \
    || echo "⚠ canary candidate 的 Knowledge Planet 插件制品与 DB 已审批版本不一致:candidate lane 上该插件将 RUNTIME_UNAVAILABLE(active lane 不受影响,运行时按内容 pin);canary 不因此阻断(2026-07-17 纠偏)" >&2
  weibo_plugin_assert_release_compatible "$reldir" "$reldir" \
    || echo "⚠ canary candidate 的 Weibo 插件制品与 DB 已审批版本不一致:candidate lane 上该插件将 RUNTIME_UNAVAILABLE(active lane 不受影响,运行时按内容 pin);canary 不因此阻断" >&2
  ds_cas_or_die "candidate_release='$(ds_lit "$reldir")', transition_step=1" 1 "built candidate_release=$reldir"
  bind_emergency_candidate_release "$reldir" || exit 1

  # candidate release 的 capability 门(与 active 激活同一 sessions-pg 门,复用)
  assert_release_capability_for_sessions_pg "$reldir"
  assert_lossless_turn_tape_floor "$reldir"
  # cutover 后 P3 candidate 也是一条真实激活路径；不能绕过模型权威兼容地板。
  assert_model_authority_floor "$reldir"
  # Direct-timeline generations may not be started side-by-side. First adoption
  # must use the ordinary single-master restart lane.
  assert_direct_turn_timeline_pair "$DS_active_release" "$reldir" "canary pre-start" || {
    echo "✗ direct timeline 代际不兼容;candidate 尚未初始化/启动,回 stable" >&2
    recover_canary_prep "$cand"
    exit 1
  }
  assert_web_storage_rollback_transition \
    "$DS_active_release" "${DS_previous_active_release:-}" "$reldir" "canary pre-start" || {
    echo "✗ browser storage rollback 地板不兼容;candidate 尚未初始化/启动,回 stable" >&2
    recover_canary_prep "$cand"
    exit 1
  }
  # assets → union 池(candidate 与 active 前端 chunk 并集,跨 lane 可得)
  sync_assets_to_pool "$reldir"

  # step2:初始化 candidate slot(HOME/openclaude.json/unit/symlink);未获准停旧热备前绝不让补偿越权停该 unit!
  PREWARM_SKIP_UNIT_STOP=1
  cancel_slot_standby_stop_timer "$cand" || { recover_canary_prep "$cand" || true; exit 1; }
  prepare_idle_candidate_slot_for_release "$cand" "$reldir" || { recover_canary_prep "$cand" || true; exit 1; }
  init_candidate_slot "$cand" "$reldir"
  ds_cas_or_die "transition_step=2" 2 "candidate slot $cand initialized"

  # step3:起 candidate unit + PID/cwd release 绑定 + 自检(私有口 healthz/standby/VIP 未 bind + 候选公口深度 smoke)
  PREWARM_SKIP_UNIT_STOP=0; CANDIDATE_PREP_RECOVERED=0
  if ! start_candidate_unit_and_wait "$cand"; then
    [[ "$CANDIDATE_PREP_RECOVERED" == 1 ]] || recover_canary_prep "$cand" || true
    exit 1
  fi
  if ! verify_slot_running_release "$cand" "$reldir" || ! smoke_candidate_healthz "$(slot_port "$cand")" "$cand"; then
    echo "✗ candidate release 绑定或公口 /healthz smoke 失败;stop candidate + 回 stable(§8 canary<READY)" >&2
    recover_canary_prep "$cand" || true
    exit 1
  fi
  ds_cas_or_die "transition_step=3" 3 "candidate unit started + self-check ok"

  # step4:capability matrix preflight(sessions-pg + dual-master + sw.js 字节一致)
  capability_matrix_preflight "$DS_active_release" "$reldir" || { echo "✗ capability preflight 失败;回 stable(§8 canary<READY)" >&2; recover_canary_prep "$cand"; exit 1; }
  ds_cas_or_die "transition_step=4" 4 "capability matrix preflight ok"

  # step5(=READY):CAS generation+1 + salt 随机 + percent 0 + allowlist 内部账号 + step READY
  local salt allowlist
  salt="$(openssl rand -hex 16 2>/dev/null || echo "salt-$OP")"
  allowlist="$(_internal_allowlist_sql)"
  ds_cas_or_die "generation=generation+1, cohort_salt='$salt', cohort_percent=0, cohort_allowlist=$allowlist, transition_step=$DS_STEP_CANARY_READY" "$DS_STEP_CANARY_READY" "canary READY gen bumped salt rotated allowlist=internal"
  # RFC §1.2:candidate 变为可路由(Caddy 产 matcher)前活体断言 lease;失活 → 回 stable(§8 canary<READY)。
  assert_mutation_lease_alive "canary-ready" || {
    echo "✗ production-mutation lease 失活;candidate 已 READY 但不暴露；保留 deploy_state，crash-stop" >&2
    exit 86; }
  # 此刻起 Caddy 生成器才产 matcher(step≥READY);apply 与 verify 失败统一走同一 abort 补偿。
  echo "── 内部账号验证(Caddy apply + lane cookie 命中 candidate)──"
  if ! caddy_render_reload || ! KL_HOST="$KL_HOST" V5_ENV="$V5_ENV" ASSETS_POOL="$V5_ASSETS_POOL" CADDY_HTTP_PORT="$CADDY_HTTP_PORT" \
    bash "$SCRIPT_DIR/v5-caddy-apply.sh" --verify $([[ "$DRY" == 1 ]] && echo --dry-run); then
    echo "✗ canary READY Caddy apply/验证失败；第一动作=同一 mutation lease 内官方 abort" >&2
    abort
    verify_stable_predecessor_after_gate_failure "$predecessor_release" "$predecessor_runtime_tuple" "$CAPTURED_EGRESS_PREDECESSOR" \
      || { echo "FATAL:Caddy gate failure 后 stable predecessor 验收未通过" >&2; exit 1; }
    exit 1
  fi
  if [[ "$RESTART_EGRESS" == 1 ]] \
    && ! begin_candidate_egress_transition "$reldir" "$DS_generation"; then
    echo "✗ candidate egress preflight failed；第一动作=官方 abort" >&2
    abort
    verify_stable_predecessor_after_gate_failure "$predecessor_release" "$predecessor_runtime_tuple" "$CAPTURED_EGRESS_PREDECESSOR" \
      || { echo "FATAL:egress preflight failure 后 stable predecessor 验收未通过" >&2; exit 1; }
    exit 1
  fi
  if [[ -n "$EMERGENCY_INCIDENT" ]]; then
    echo "  ⚠ dx-declared emergency containment:跳过 full candidate regression matrix；止血稳定后 durable debt 将阻断后续普通发布"
  elif ! run_candidate_release_verification "$cand" "$reldir" "$DS_generation"; then
    echo "✗ candidate regression gate failed；第一动作=同一 mutation lease 内官方 abort" >&2
    abort
    close_release_verification_run failed || true
    verify_stable_predecessor_after_gate_failure "$predecessor_release" "$predecessor_runtime_tuple" "$CAPTURED_EGRESS_PREDECESSOR" \
      || { echo "FATAL:E2E failure 后 stable predecessor 验收未通过" >&2; exit 1; }
    exit 1
  fi
  if [[ "$RESTART_EGRESS" == 1 ]] \
    && ! complete_candidate_egress_transition "$reldir" "$DS_generation"; then
    echo "✗ candidate egress predecessor restore/evidence failed；第一动作=官方 abort" >&2
    abort
    verify_stable_predecessor_after_gate_failure "$predecessor_release" "$predecessor_runtime_tuple" "$CAPTURED_EGRESS_PREDECESSOR" \
      || { echo "FATAL:egress restore failure 后 stable predecessor 验收未通过" >&2; exit 1; }
    exit 1
  fi
  # ── canary READY 最小功能核(2026-07-26;审计 5)────────────────────────────
  # canary 的全部意义就是「放量前发现问题」,但此前它自己不跑一个真 turn:regression matrix
  # 跑的是 session-display 的 9 个 spec,不含 v5-smoke-turn-canary 的三信号真 turn(exactText
  # +isFinal+cost_charged),也不含 J1-J5 真浏览器旅程。percent=0 时 candidate 不承接任何真实
  # 用户流量,此处跑功能核的成本≈零,却是放量前最强的用户可见事实证据。
  # 失败语义与本 lane 其它门**完全一致**:同一 mutation lease 内官方 abort + stable predecessor
  # 验收(不新造「READY 但中毒」这种状态机外的第三态);放量侧另有 promote 的 candidate 探针兜底。
  if [[ -n "$EMERGENCY_INCIDENT" ]]; then
    echo "  ⚠ dx-declared emergency containment:跳过 canary READY 最小功能核;止血稳定后 durable debt 将阻断后续普通发布"
  elif ! minimum_functional_core "canary-ready" "$reldir" "$(slot_port "$cand")"; then
    echo "✗ canary READY 最小功能核失败(真 turn / J1-J5 旅程);第一动作=同一 mutation lease 内官方 abort" >&2
    abort
    verify_stable_predecessor_after_gate_failure "$predecessor_release" "$predecessor_runtime_tuple" "$CAPTURED_EGRESS_PREDECESSOR" \
      || { echo "FATAL:功能核 failure 后 stable predecessor 验收未通过" >&2; exit 1; }
    exit 1
  fi
  mark_gate_waivers_committed
  echo "✓ --canary 完成(gen=$((DS_generation)) candidate=$cand percent=0 allowlist=内部)。放量:deploy-v5.sh --promote=<pct>"
}

# 内部账号 allowlist SQL 数组(env OC_CANARY_INTERNAL_UIDS=csv;空=空数组,仅手工 cookie 可达 candidate,RFC D1 m2 允许)
_internal_allowlist_sql() {
  local csv="${OC_CANARY_INTERNAL_UIDS:-}"
  if [[ -z "$csv" ]]; then echo "'{}'::bigint[]"; return 0; fi
  [[ "$csv" =~ ^[0-9]+(,[0-9]+)*$ ]] || { echo "✗ OC_CANARY_INTERNAL_UIDS 非法(须逗号分隔的 uid):$csv" >&2; exit 2; }
  echo "'{$csv}'::bigint[]"
}

# canary 准备期(<READY)恢复:stop candidate unit + 只清本 operation 产物(symlink/未激活),回 stable。
# 【铁律】HOME 绝不递归删(RFC §8 R4:HOME 是持久 slot 状态含 uploads/诊断,可能是上一轮 active 的家)。
recover_canary_prep() {
  local cand="$1" csrc cunit prevlink active_src="" allow_symlink_rollback=1
  require_mutation_lease_for_compensation "canary-prep-recovery" || exit 86
  if [[ ! "$cand" =~ ^[AB]$ ]] || [[ -n "${DS_active_slot:-}" && "$cand" == "$DS_active_slot" ]]; then
    echo "✗ recover_canary_prep 拒绝操作非法或当前活跃槽(cand=${cand:-<empty>} active=${DS_active_slot:-<unknown>})" >&2
    return 1
  fi
  csrc="$(slot_src "$cand")"; cunit="$(slot_unit "$cand")"
  prevlink="$(_candidate_prevlink_path "$cand")"
  if [[ "${DS_active_slot:-}" =~ ^[AB]$ ]]; then
    active_src="$(slot_src "$DS_active_slot")"
  fi
  echo "── 恢复(canary<READY):stop candidate + 清本 operation 产物(不删 HOME)→ 回 stable ──"
  # step0-1 或 prepare_idle_candidate_slot_for_release 拒停旧热备时，本轮尚未创建新实例：绝不越权 stop/disable 该 unit!
  if [[ "${PREWARM_SKIP_UNIT_STOP:-0}" == 1 ]]; then
    echo "  · 本轮未启动新候选实例(PREWARM_SKIP_UNIT_STOP=1)，保留槽上既有进程不调用 stop/disable"
    [[ "${CANDIDATE_SYMLINK_FLIPPED:-0}" == 1 ]] || allow_symlink_rollback=0
  elif ! sshk "if [ -e '/etc/systemd/system/$cunit' ] || [ -e '/run/systemd/system/$cunit' ] || [ -e '/usr/lib/systemd/system/$cunit' ] || [ -e '/lib/systemd/system/$cunit' ]; then systemctl disable --now '$cunit'; else echo '  · candidate unit 未安装(step0-1)，无需 stop'; fi"; then
    echo "✗ candidate stop/disable 失败，保持 canary 准备态供 --recover 重试" >&2
    return 1
  fi
  if [[ "$allow_symlink_rollback" == 1 && -n "$csrc" && "$csrc" != "$active_src" ]]; then
    if ! sshk "rm -f '$csrc.newlink.'* '$csrc.restore.'* && if [ -L '$prevlink' ]; then prev_rel=\$(readlink -f '$prevlink' 2>/dev/null || true); if [ -n \"\$prev_rel\" ] && [ -d \"\$prev_rel\" ] && [ -f \"\$prev_rel/.complete\" ]; then ln -s \"\$prev_rel\" '$csrc.restore.'\$\$ && mv -T '$csrc.restore.'\$\$ '$csrc'; fi; rm -f '$prevlink'; fi"; then
      echo "✗ candidate symlink 回滚/临时软链清理失败，保持 canary 准备态" >&2
      return 1
    fi
  elif ! sshk "rm -f '$csrc.newlink.'*"; then   # 只清未激活临时 symlink;不动 HOME/release
    echo "✗ candidate 临时 symlink 清理失败，保持 canary 准备态" >&2
    return 1
  fi
  CANDIDATE_SYMLINK_FLIPPED=0
  _clear_prewarm_only_state; clear_pending_dual_slot_bundle_transition_if_present "${DS_generation:-0}"
  ds_cas_or_die "phase='stable', candidate_slot=NULL, candidate_release=NULL, transition_step=0, operation_id=NULL" 0 "recovered canary<READY → stable" || return 1
  CANDIDATE_PREP_RECOVERED=1; mark_gate_waivers_revoked; cleanup_uncommitted_gate_waivers || true
  echo "  ✓ 已回 stable(零流量影响)"
}

# ═════════ lane: --promote ═════════
promote() {
  echo "══ v5 --promote=$PROMOTE_PCT(cohort 放量;RFC D5)══"
  ds_snapshot
  ds_assert_phase canary
  local promote_candidate="$DS_candidate_release"
  if [[ "$DRY" != 1 ]]; then
    [[ "$promote_candidate" == /* ]] || promote_candidate="$RELEASES_ROOT/$promote_candidate"
    assert_release_marker "$promote_candidate" || exit 1
    assert_release_marker "$(bg_current_release "$(slot_src "$DS_active_slot")")" || exit 1
  fi
  [[ "$DRY" == 1 || "$DS_transition_step" -ge "$DS_STEP_CANARY_READY" ]] || { echo "✗ canary 未到 READY(step=$DS_transition_step),不能放量" >&2; exit 1; }
  assert_not_prewarm_only_for_promote || exit 1
  new_operation_id promote
  assert_mutation_lease_alive "promote" || { echo "✗ production-mutation lease 失活;放量 crash-stop(cohort_percent 未改)" >&2; exit 86; }
  # ── promote 前的 candidate 活体探针(2026-07-26;审计 6)────────────────────
  # 此前 promote() 整函数只有一条 cohort_percent CAS,之后 echo「观察面=人工」。可**真实用户
  # 暴露正是从 promote 才开始**:canary READY 到 promote 之间可能隔了几小时,candidate 完全
  # 可能已 OOM 重启/lease 抖动/引擎凭据过期。抬 percent 之前必须重新证明 candidate 还能出正文。
  # 【为什么不是 vip_control_gate】审计建议复用 vip_control_gate,但按实际代码它断言
  # `state=leader ∧ vip=owner` —— 那是 finalize step4 交接**之后**的不变量;canary 期
  # candidate 恒为 standby + VIP released,挂 vip_control_gate 会让每一次正常放量都失败。
  # 故此处用同一 lane 自己的就绪不变量 wait_for_candidate_ready(standby+VIP released)。
  # 【为什么不跑 journey】J1-J5 已在同一 candidate release 的 canary READY 跑过;promote
  # 新增的风险面是「candidate 自 READY 以来是否退化」,一条三信号真 turn 即可判定,且多档
  # 放量(5→25→50)不会被浏览器旅程拖成分钟级。
  if [[ "$DRY" != 1 ]]; then
    wait_for_candidate_ready "$DS_candidate_slot" 60 || {
      echo "✗ promote 前 candidate($DS_candidate_slot)未处于 standby+VIP released:拒绝放量(cohort_percent 未改)。" >&2
      echo "  candidate 已不健康 → 走官方 --abort 回退,不要在坏 candidate 上放量。" >&2
      exit 1
    }
    smoke_turn_matrix "$promote_candidate" "$(slot_port "$DS_candidate_slot")" "promote-candidate" || {
      echo "✗ promote 前 candidate 真 turn 矩阵失败:拒绝放量(cohort_percent 未改)。" >&2
      echo "  candidate 引擎已不能出正文/收尾/计费 → 走官方 --abort 回退。" >&2
      exit 1
    }
    if [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]]; then
      echo "── promote 检测到上游配额降级 → 强制取得 DeepSeek 完整 J1-J5 收据后才允许放量 ──"
      SMOKE_TURN_QUOTA_FALLBACK_MODEL="$SMOKE_TURN_QUOTA_FALLBACK_MODEL" SMOKE_TURN_QUOTA_FALLBACK_REASON="$SMOKE_TURN_QUOTA_FALLBACK_REASON" smoke_e2e_journey "$(slot_port "$DS_candidate_slot")" || { echo "✗ promote 降级 DeepSeek J1-J5 收据未通过:拒绝放量(cohort_percent 未改)。" >&2; exit 1; }
      echo "  JOURNEY_FALLBACK_RECEIPT release=$promote_candidate port=$(slot_port "$DS_candidate_slot") model=$SMOKE_TURN_QUOTA_FALLBACK_MODEL reason=$SMOKE_TURN_QUOTA_FALLBACK_REASON"
    fi
  fi
  ds_cas_or_die "cohort_percent=$PROMOTE_PCT, operation_id='$OP'" "$DS_STEP_CANARY_READY" "promote percent=$PROMOTE_PCT"
  mark_gate_waivers_committed
  echo "  · percent=$PROMOTE_PCT(在线用户下次 /api/me 重评;观察面=双 slot healthz + 错误日志 diff + 计费一致性抽查)"
  echo "✓ --promote 完成。continue:--promote=<更高> / --finalize / --abort"
}

# ── BLOCKER 3:finalize egress 基线持久化到 journal(step0)+ resume 从 journal 恢复(绝不重新 baseline=假绿)──
# step0 的 journal action 内嵌 egress 基线 JSON;resume 用**原基线**做守恒差分(startId 未变 ∧
# enqueuedΔ==sentΔ…),中途 egress 重启(startId 变、计数归零)才能被守恒门抓到。重新 baseline 会捕获
# 新 startId + 归零计数 → 差分恒 0 假绿,丢失的计费事件无人察觉。
egress_baseline_journal_fragment() {
  printf 'egress-baseline={"startId":"%s","enq":"%s","sent":"%s","exp":"%s","ovf":"%s"}' \
    "$EGR_START_STARTID" "$EGR_START_ENQ" "$EGR_START_SENT" "$EGR_START_EXP" "$EGR_START_OVF"
}
# egress_baseline_restore_from_journal 由 scripts/lib/v5-commercial-bluegreen-stage.sh 提供。

# ═════════ lane: --finalize(七步序;RFC D5 B2 + BLOCKER 4 可续作 resume)═════════
# 入口接受 phase ∈ {canary(全新), finalizing(断点续作)}。resume 时按 (phase, transition_step) 逐步
# 核验外部事实后从断点前滚(每步 `-lt N` 幂等守卫);step6(旧 unit 已停)= 直接前滚 step7。
# --recover 对 finalizing 直接调用本函数,而非仅打印提示。
finalize() {
  if [[ "$DEPLOY_STAGE" == "cutover" ]]; then
    echo "══ v5 --stage=cutover(L1 真蓝绿一键切流:fence + 优雅排空 + Caddy 原子切流 + 热备=${KEEP_OLD_STANDBY_SEC}s)══"
  else
    echo "══ v5 --finalize(cohort 收敛 + master 交接;RFC D5 七步;可 resume)══"
  fi
  ds_snapshot
  if [[ "$DS_phase" == canary || "$DS_phase" == finalizing ]]; then
    if [[ -n "$EMERGENCY_INCIDENT" ]]; then
      if ! assert_emergency_source_provenance || ! assert_emergency_finalize_authorized; then
        echo "✗ emergency authorization mismatch；第一动作=官方 abort" >&2
        abort
        exit 1
      fi
    elif ! assert_release_verification_evidence; then
      echo "✗ candidate 缺 exact release/generation fixed-matrix evidence；第一动作=官方 abort" >&2
      abort
      exit 1
    fi
    if ! reconcile_testing_egress_transition "$DS_generation"; then
      echo "✗ testing egress transition 无法收敛；第一动作=官方 abort" >&2
      abort
      exit 1
    fi
  fi
  local cand old kp_candidate_release
  kp_candidate_release="$DS_candidate_release"
  [[ "$DRY" == 1 || -n "$kp_candidate_release" ]] \
    || { echo "✗ finalize 缺 candidate_release，无法校验 Knowledge Planet contract" >&2; exit 1; }
  [[ -z "$kp_candidate_release" || "$kp_candidate_release" == /* ]] \
    || kp_candidate_release="$RELEASES_ROOT/$kp_candidate_release"
  [[ "$DRY" == 1 ]] || {
    assert_release_marker "$kp_candidate_release" || exit 1
    assert_release_marker "$(bg_current_release "$(slot_src "$DS_active_slot")")" || exit 1
  }
  knowledge_planet_plugin_assert_release_compatible \
    "$kp_candidate_release" "$kp_candidate_release" \
    || echo "⚠ candidate 的 Knowledge Planet 插件制品与 DB 已审批版本不一致:finalize 后该插件将 RUNTIME_UNAVAILABLE 直至验证晋升;finalize 不因此阻断(2026-07-17 纠偏)" >&2
  weibo_plugin_assert_release_compatible \
    "$kp_candidate_release" "$kp_candidate_release" \
    || echo "⚠ candidate 的 Weibo 插件制品与 DB 已审批版本不一致:finalize 后该插件将 RUNTIME_UNAVAILABLE 直至验证晋升;finalize 不因此阻断" >&2
  if [[ "$DRY" == 1 ]]; then
    ds_assert_phase canary
    cand="${DS_candidate_slot:-B}"; old="$DS_active_slot"
    new_operation_id finalize
    egress_gate_prelude || { echo "✗ egress 前置未过" >&2; exit 1; }
    finalize_run_steps "$cand" "$old"
    return 0
  fi
  case "$DS_phase" in
    canary)
      cand="$DS_candidate_slot"; old="$DS_active_slot"
      [[ -n "$cand" ]] || { echo "✗ 无 candidate,无法 finalize" >&2; exit 1; }
      if [[ "$DS_transition_step" -lt "$DS_STEP_CANARY_READY" ]]; then
        echo "✗ candidate 未到达 READY(step=$DS_transition_step < $DS_STEP_CANARY_READY),拒绝切流" >&2
        exit 1
      fi
      local cand_hz=""
      cand_hz="$(slot_priv_healthz "$cand")"
      if ! _jq_object_match "$cand_hz" '.ok == true'; then
        echo "✗ candidate($cand) 私有 /healthz 未绿灯,拒绝切流:$cand_hz" >&2
        exit 1
      fi
      verify_slot_running_release "$cand" "$kp_candidate_release" || exit 1
      if strict_egress_required; then
        # Keep the operation tag; no forward action without the ready row.
        verify_pending_runtime_candidate "$cand" "$DS_generation" "$kp_candidate_release" || exit 1
        local joint_record
        joint_record="$(_strict_egress_record "$kp_candidate_release" "$DS_generation")" || exit 1
        [[ "$joint_record" == *'|ready' ]] || exit 1
        OP="$DS_operation_id"
      elif _runtime_handoff_required; then
        # A resumed READY canary must not lose the durable v2 operation
        # discriminator when switching to the finalize journal.
        verify_pending_runtime_candidate "$cand" "$DS_generation" "$kp_candidate_release" || exit 1
        new_operation_id deploy-bg-rt-finalize
      else
        new_operation_id finalize
      fi
      # egress 前置(pending==0 + 基线快照);未过不进 finalizing
      egress_gate_prelude || { echo "✗ egress 前置未过,拒绝 finalize(不改状态)" >&2; exit 1; }
      # 起手 CAS phase=finalizing step0。BLOCKER 3①:step0 journal action 内嵌 egress 基线(resume 从此恢复原基线)。
      ds_cas_or_die "phase='finalizing', transition_step=0, operation_id='$OP'" 0 "finalize-begin candidate=$cand $(egress_baseline_journal_fragment)"
      ;;
    finalizing)
      # resume:cand/old 由 deploy_state 派生(step7 前 active_slot 恒=旧,candidate_slot=cand)。
      cand="$DS_candidate_slot"; old="$DS_active_slot"
      [[ -n "$cand" ]] || { echo "✗ finalizing 但无 candidate_slot,状态损坏,人工介入" >&2; exit 1; }
      # MINOR:resume 沿用状态行原 operation_id(不新造 OP;journal 归并同一操作)。
      OP="${DS_operation_id:-p3-finalize-resume-$(date -u +%Y%m%dT%H%M%SZ)-$$}"
      echo "  · finalize resume:phase=finalizing step=$DS_transition_step candidate=$cand active(old)=$old op=$OP"
      # BLOCKER 3①②:守恒门槛还会跑的 step(<6)必须用 step0 持久化的**原基线**(绝不重新 baseline=假绿)。
      # 取不到(journal 缺失/损坏)→ fail-closed 转 aborting(先起旧 unit 核验健康再切回);step>=6 已过门槛不需基线。
      if [[ "$DS_transition_step" -lt 6 ]]; then
        if ! egress_baseline_restore_from_journal; then
          if [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 ]]; then
            echo "  ⚠ 无法从 journal 恢复 egress 基线,但 OC_FINALIZE_SKIP_EGRESS_GATE=1 已放行(危险,登记债)"
          else
            echo "✗ finalize resume 无法恢复 step0 egress 原基线(journal 缺失/损坏)→ fail-closed 转 aborting(§8)" >&2
            require_mutation_lease_for_compensation "finalize-baseline-recovery" || exit 86
            local _res_exposed=0; (( DS_transition_step >= 2 )) && _res_exposed=1
            ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize resume: egress baseline unrecoverable → aborting"
            rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
            sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
            abort_continue "$old" "$cand" "$_res_exposed"
            exit 1
          fi
        fi
      fi
      ;;
    *)
      echo "✗ finalize 仅接受 phase ∈ {canary(全新), finalizing(resume)}(当前=$DS_phase)。aborting 请用 --abort/--recover。" >&2
      exit 1
      ;;
  esac
  finalize_run_steps "$cand" "$old"
  finalize_ready_egress_transition || exit 1
  echo "✓ --finalize 全部完成:master/egress 已收敛到 exact tested release。"
}

# finalize step1..7 主体(每步 `-lt N` 幂等守卫;fresh 全跑,resume 从断点前滚)。$1=cand $2=old。
finalize_run_steps() {
  local cand="$1" old="$2"
  # candidate_release 在 precommit 功能门也要用(见⑥⑦),故提到函数作用域顶层。
  local candidate_release="" old_release="${DS_active_release:-}"

  # 独立 --finalize 是新 shell，不能依赖 --canary 时的内存变量。始终从 deploy_state 钉死的
  # candidate_release 读取期望 dist build id，且在停旧 slot / commit stable 前做严格握手。
  if [[ "$DRY" != 1 ]]; then
    candidate_release="$DS_candidate_release"
    [[ -n "$candidate_release" ]] || {
      echo "✗ finalize 缺 candidate_release，无法建立 dist 版本权威" >&2
      exit 1
    }
    [[ "$candidate_release" == /* ]] || candidate_release="$RELEASES_ROOT/$candidate_release"
    DIST_BUILD_ID="$(ssh "$KL_HOST" "grep -o 'name=\"oc-build\" content=\"[0-9a-f]\\{8,32\\}\"' '$candidate_release/packages/web-react/dist/index.html' 2>/dev/null | grep -o '[0-9a-f]\\{8,32\\}' | head -1" 2>/dev/null || true)"
    [[ -n "$DIST_BUILD_ID" ]] || {
      echo "✗ candidate_release dist 缺 oc-build:$candidate_release" >&2
      exit 1
    }
    echo "  · candidate release oc-build 权威:$DIST_BUILD_ID"
    verify_pending_runtime_candidate "$cand" "$DS_generation" "$candidate_release" || {
      mark_deploy_recovery_required "finalize cannot verify isolated runtime; preserve both slots"
      exit 1
    }
  fi

  local eff_standby="$KEEP_OLD_STANDBY_SEC"
  if strict_egress_required && (( eff_standby <= 0 )); then eff_standby=900; fi

  # ① percent=100 观察窗(step1)
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 1 ]]; then
    ds_cas_or_die "cohort_percent=100, transition_step=1" 1 "percent=100 observe"
    echo "  · percent=100:活跃评估者全量迁 candidate(观察窗)"
  fi

  # ② 先给旧槽挂最小 cutover-fence(仅阻断旧 WS 新发 turn,不阻塞等待排空)→ 立即把 Caddy 默认 upstream 切到 candidate + 硬验证,
  #    消除切流前 503 空窗;**成功后才 CAS step=2**(MAJOR 2)。旧槽在飞请求在 Step 5 四门槛通过后由 graceful_drain_old_slot 优雅排空。
  #    任何失败路径必核验 lease 后正向 unfence 并转 aborting 补偿(§8)。
  CUTOVER_DRAIN_TIMED_OUT=0
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 2 ]]; then
    # RFC §1.2:默认流量 master 交接(step2)是 finalize 唯一用户可感翻转,交接前活体断言 lease。
    if ! assert_mutation_lease_alive "finalize-step2"; then
      echo "✗ production-mutation lease 失活;finalize step2 前 crash-stop，保留 deploy_state 供人工裁决" >&2
      exit 86
    fi
    if [[ "$DRY" != 1 ]]; then
      verify_slot_running_release "$cand" "$candidate_release" || exit 1
    fi
    engage_old_slot_cutover_fence "$old" "$cand"
    echo "── ② 渲染默认→candidate(step2 语义)+ reload(含 preview-host 端口同步)+ 硬验证新请求全落 candidate ──"
    export DS_RENDER_STEP_OVERRIDE=2
    local step2_ok=1
    caddy_render_reload || step2_ok=0
    if [[ "$step2_ok" == 1 ]]; then
      KL_HOST="$KL_HOST" V5_ENV="$V5_ENV" ASSETS_POOL="$V5_ASSETS_POOL" CADDY_HTTP_PORT="$CADDY_HTTP_PORT" \
        bash "$SCRIPT_DIR/v5-caddy-apply.sh" --verify $([[ "$DRY" == 1 ]] && echo --dry-run) || step2_ok=0
    fi
    unset DS_RENDER_STEP_OVERRIDE
    if [[ "$step2_ok" != 1 ]]; then
      echo "✗ finalize step2 Caddy apply/验证失败(默认未确认切到 candidate)→ 核验 lease 后正向 unfence 并转 aborting 补偿(§8)" >&2
      require_mutation_lease_for_compensation "finalize-step2-compensation" || exit 86
      unfence_cutover_slot_if_needed "$old" "" 1 || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
      ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize step2 verify FAILED → aborting"
      rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
      sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
      abort_continue "$old" "$cand" 1
      exit 1
    fi
    ds_cas_or_die "transition_step=2" 2 "default upstream → candidate (rendered+verified)"
  fi

  # ③ 保持既有 step3 状态推进:旧 WS 绝不在 nonSurvivableInFlight 归零前踢 4509,统一延后至 Step 5 后 graceful_drain_old_slot 静默迁移空闲 WS
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 3 ]]; then
    echo "  · 旧 slot($old)已有长连接自然存活至完成;空闲 WS 迁移延后至 graceful_drain_old_slot(nonSurvivableInFlight==0 后触发 4509)"
    ds_cas_or_die "transition_step=3" 3 "ws drain deferred to graceful_drain_old_slot (drain_ws=$DRAIN_WS)"
  fi

  # ④ CAS desired_*=candidate(step4)→ 旧 master fence + close VIP;candidate 竞 lease + bind VIP + 立即 refresh-desired
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 4 ]]; then
    ds_cas_or_die "desired_leader_slot='$cand', desired_control_slot='$cand', transition_step=4" 4 "desired_* → candidate (lease/VIP handover)"
    slot_refresh_desired "$old" || true
    slot_refresh_desired "$cand" || true
  fi

  # ⑤ D3 四门槛(step5;超时→转 aborting 按 §8)。BLOCKER 3③:resume 落到 step4/5(未 commit)都**重跑**门槛
  #    (idempotent 只读核验 + 用 step0 原基线守恒),绝不凭 stale step5 记录就停旧 unit / commit stable。
  #    故 guard=`-lt 6`(resume step5 也进);step5 CAS 仅在尚未记录时推进(resume step5 只重验不重复 CAS)。
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 6 ]]; then
    echo "── 四门槛(fresh 或 resume 重验:leader/VIP 交接 + VIP owner + control-probe + egress 守恒)──"
    # BLOCKER 5⑤:固定 sleep 改有界轮询(2s 间隔,60s 上限);权威裁决在下方四门槛。
    wait_for_slot_leadership "$cand" 1 60 || echo "  · 轮询超时,交由四门槛裁决"
    if ! ( vip_control_gate "$cand" && egress_gate_conservation ); then
      echo "✗ finalize 四门槛未过 → 核验 lease 后正向 unfence + 补偿:desired 收回旧 slot + 重启旧 unit + 转 aborting(§8)" >&2
      require_mutation_lease_for_compensation "finalize-gate-compensation" || exit 86
      unfence_cutover_slot_if_needed "$old" "" 1 || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
      ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize gate FAILED → compensate → aborting"
      rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
      sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
      abort_continue "$old" "$cand" 1
      exit 1
    fi
    if [[ "$DRY" == 1 || "$DS_transition_step" -lt 5 ]]; then
      ds_cas_or_die "transition_step=5" 5 "four gates passed (VIP+control-probe+egress conservation)"
    fi
  fi

  # ⑥⑦ 提交(step6 stop 旧 unit 或热备延时收口 → step7 commit stable)。BLOCKER 3④:resume 落到 step6(旧 unit 已停,未 commit)
  #    → 提交 stable 前**重新核验** candidate liveness+leadership=leader+VIP owner+control-probe;candidate 异常
  #    → 转 aborting(§8:先起旧 unit 核验健康再切回),绝不凭"旧 unit 已停"的既成事实盲目 commit。
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 7 ]]; then
    if [[ "$DRY" != 1 && "$DS_transition_step" -ge 6 ]]; then
      echo "── (resume step6)提交 stable 前重新核验 candidate($cand)liveness+leadership+VIP+control-probe ──"
      if ! ( wait_for_slot_leadership "$cand" 1 60 && vip_control_gate "$cand" ); then
        echo "✗ (resume step6)candidate 异常 → 核验 lease 后正向 unfence + 转 aborting(§8:先起旧 unit 核验健康再切回)" >&2
        require_mutation_lease_for_compensation "finalize-step6-compensation" || exit 86
        unfence_cutover_slot_if_needed "$old" "" 1 || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
        ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize resume step6 candidate UNHEALTHY → aborting"
        rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
        sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
        abort_continue "$old" "$cand" 1
        exit 1
      fi
    fi
    local _bundle_apply_rc=0
    apply_dual_slot_bundle_transition_if_pending "$cand" "$DS_generation" || _bundle_apply_rc=$?
    if [[ "$_bundle_apply_rc" != 0 ]]; then
      [[ "$_bundle_apply_rc" == 86 ]] && exit 86
      require_mutation_lease_for_compensation "finalize-bundle-compensation" || exit 86
      unfence_cutover_slot_if_needed "$old" "" 1 || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
      ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize bundle transition FAILED → aborting"
      rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
      sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
      abort_continue "$old" "$cand" 1
      exit 1
    fi
    # fresh step5 与 resume step6 都在 commit stable 前跑完整 leader smoke + release/dist 握手。
    # 任一失败都保留/拉起旧 slot 并进入 aborting，不制造“已切换但命令判失败”的终态。
    # 2026-07-26(审计 4):finalize 是 candidate 变成吃 100% 流量的 stable 的**不可逆点**,
    # 而此前提交前只有 smoke + dist_handshake_smoke —— 两者都是健康端点/版本字符串级证据。
    # 2026-07-17 goal 事故的教训正是「健康端点全绿 + codex 引擎 100% turn 必挂」。此处补最小
    # 功能核(双引擎三信号真 turn + J1-J5 真浏览器旅程)。失败仍走既有 aborting 补偿路径,
    # 旧 unit 拉起 + abort_continue,恢复路径一字未动。
    if [[ "$DRY" != 1 ]]; then
      echo "── 提交 stable 前完整 smoke + 最小功能核 + candidate release/dist 握手 ──"
      if ! smoke "$(slot_port "$cand")" \
        || ! minimum_functional_core finalize-precommit "$candidate_release" "$(slot_port "$cand")" \
        || ! dist_handshake_smoke "$(slot_port "$cand")"; then
        echo "✗ finalize 提交前 smoke/功能核/版本握手失败 → 核验 lease 后正向 unfence + 转 aborting，保留恢复路径" >&2
        require_mutation_lease_for_compensation "finalize-precommit-compensation" || exit 86
        unfence_cutover_slot_if_needed "$old" "" 1 || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
        ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize precommit functional gate FAILED → aborting"
        rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
        sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
        abort_continue "$old" "$cand" 1
        exit 1
      fi
    fi
    # step<6:先优雅排空旧槽(有在飞不踢 4509,归零且无活跃回合才迁空闲 WS),再热备延时收口或立即停旧 unit
    if [[ "$DRY" == 1 || "$DS_transition_step" -lt 6 ]]; then
      finalize_graceful_drain_or_abort "$old" "$cand"
      if [[ "${CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS:-0}" == 1 ]] && (( eff_standby <= 0 )); then
        eff_standby="${OC_V5_DEPLOY_KEEP_OLD_STANDBY_SEC:-900}"
        echo "  · 旧槽($old)仍有活跃 turn_dispatches(已跳过 4509)→ 自动转为热备 ${eff_standby}s 自然收口"
      fi
      if (( eff_standby > 0 )); then
        unfence_cutover_slot_if_needed "$old" "" 1 || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
        if ! strict_egress_required; then
          schedule_old_slot_standby_stop "$old" "$eff_standby" "$DS_generation" "$old_release" || exit 1
        fi
        ds_cas_or_die "transition_step=6" 6 "old unit $old kept in hot standby (${eff_standby}s)"
      else
        renew_cutover_fence_and_verify_zero_inflight "$old" || exit 1
        echo "── stop 旧 unit $(slot_unit "$old")──"
        sshk "systemctl stop $(slot_unit "$old")"
        _clear_remote_cutover_fence_state ""
        ds_cas_or_die "transition_step=6" 6 "old unit $old stopped"
      fi
    fi
    # Step 6 is the first checkpoint past the original egress conservation
    # gate and the last one where --abort can safely route back to the old unit.
    if strict_egress_required; then
      local joint_rc=0
      strict_egress_precommit "$cand" "$candidate_release" "$DS_generation" || joint_rc=$?
      # Keep the old master alive until the independent worker has proved the
      # new release. The operation tag, not a CLI flag, also covers --recover.
      if (( joint_rc == 0 )) && strict_egress_has_flow; then
        studio_flow_transition refresh "$cand" "$candidate_release" || joint_rc=$?
      fi
      if (( joint_rc != 0 )); then
        case "$joint_rc" in 78|79|86) exit "$joint_rc" ;; esac
        require_mutation_lease_for_compensation "strict-egress" || exit 86
        echo '✗ 出口或桥联合验证未通过，按原代次 abort，禁止原地重启现役主服务' >&2
        abort
        exit 1
      fi
      # Do not spend the old master's standby window on the joint validation.
      schedule_old_slot_standby_stop "$old" "$eff_standby" "$DS_generation" "$old_release" || exit 1
      assert_mutation_lease_alive strict-egress-stable || exit 86
    fi
    # ⑦ commit stable(step7)。BLOCKER 4:previous_active_release←旧 active_release(rollback 权威血缘;
    #    PG SET 表达式全引用 OLD 行 → previous←旧 active、active←旧 candidate,一次原子对调)。
    ds_cas_or_die "active_slot='$cand', previous_active_release=active_release, active_release=candidate_release, candidate_slot=NULL, candidate_release=NULL, phase='stable', transition_step=0, cohort_percent=0" 7 "finalize commit active_slot=$cand phase=stable (previous←old active)"
    _clear_prewarm_only_state; mark_gate_waivers_committed
    commit_dual_slot_bundle_transition_history "${candidate_release:-${DS_active_release:-}}" "${old_release:-${DS_previous_active_release:-}}" "$DS_generation" || exit 1
    # 收敛后 Caddy re-render(此刻 active=cand,无 candidate → 回 seed 形态,默认→新 active + preview-host 同步)
    caddy_render_reload
  fi
  if (( eff_standby > 0 )); then
    echo "  ✓ master finalize steps 完成:active_slot=$cand(原 candidate 已成新主+leader+VIP),旧 slot=$old 保持热备 ${eff_standby}s(到期非阻塞自动停机)。"
  else
    echo "  ✓ master finalize steps 完成:active_slot=$cand(原 candidate 已成新主+leader+VIP),旧 slot=$old 已停。"
  fi
}

# ═════════ lane: --abort ═════════
abort() {
  echo "══ v5 --abort(秒级回退到旧 active;RFC D5)══"
  ds_snapshot
  ds_assert_phase canary finalizing aborting
  require_mutation_lease_for_compensation "abort-entry" || exit 86
  local cand="${DS_candidate_slot:-B}" old="$DS_active_slot" cand_exposed=0
  if [[ "$DS_phase" == "aborting" || ( "$DS_phase" == "finalizing" && "$DS_transition_step" -ge 2 ) || ( "$DS_phase" == "canary" && ( "$DS_transition_step" -ge "$DS_STEP_CANARY_READY" || "${DS_cohort_percent:-0}" -gt 0 ) ) ]]; then
    cand_exposed=1
  fi
  if strict_egress_required && [[ "$DS_phase" == finalizing || "$DS_phase" == aborting ]]; then
    OP="$DS_operation_id"
  elif [[ "$DS_phase" == "aborting" && -n "${DS_operation_id:-}" ]]; then
    OP="$DS_operation_id"; echo "  · abort resume:沿用状态行原 operation_id=$OP"
  else
    new_operation_id abort
  fi
  [[ "$DS_phase" == "aborting" ]] || ds_cas_or_die "phase='aborting', transition_step=0, operation_id='$OP'" 0 "abort-begin candidate=$cand"
  echo "── 恢复前置:确保旧 slot($old)running + 健康 + 正向 unfenced(绝不在旧 slot 仍 fenced 或未健康时先切流)──"
  cancel_slot_standby_stop_timer "$old" || { echo "✗ 取消旧槽($old)热备停机 timer 失败，中止 abort" >&2; exit 1; }
  rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
  sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
  run "sleep 4"
  if [[ "$DRY" != 1 ]]; then
    local ohz; ohz="$(ssh "$KL_HOST" "curl -fsS --max-time 5 http://127.0.0.1:$(slot_priv "$old")/healthz" 2>/dev/null || true)"
    echo "  旧 slot 私有 healthz: $ohz"
    echo "$ohz" | grep -q '"ok":true' || { echo "✗ 旧 slot 未健康,中止 abort(人工介入;绝不切流到不健康旧 slot)" >&2; exit 1; }
  fi
  unfence_cutover_slot_if_needed "$old" "" 1 || { echo "✗ 旧槽($old) cutover-fence 未确认解除(fencing!=false)，禁止回流！" >&2; exit 1; }
  abort_continue "$old" "$cand" "$cand_exposed"
}

# abort ①→④ 按 step 幂等续作(finalize 补偿与 --abort/--recover 共用)。$1=old $2=candidate [$3=cand_exposed(默认1)]
abort_continue() {
  local old="$1" cand="$2" cand_exposed="${3:-1}" csrc; csrc="$(slot_src "$cand")"
  local old_src old_release image_id runtime_release
  old_src="$(slot_src "$old")"
  old_release="$(bg_current_release "$old_src")"
  [[ "$DRY" == 1 ]] || {
    [[ -n "$old_release" ]] || { echo "✗ abort 无法解析旧 slot release:$old_src" >&2; return 1; }
    assert_release_marker "$old_release" || return 1
    assert_release_required_migrations "$old_release" || return 1
  }
  image_id="$(remote_env_get OC_RUNTIME_IMAGE_ID)"
  runtime_release="$(remote_env_get OC_RUNTIME_RELEASE)"
  require_mutation_lease_for_compensation "abort-continue" || exit 86
  cancel_slot_standby_stop_timer "$old" || { echo "✗ 取消旧槽($old)热备停机 timer 失败，中止 abort" >&2; exit 1; }
  unfence_cutover_slot_if_needed "$old" "" 1 || { echo "✗ 旧槽($old) cutover-fence 未确认解除(fencing!=false)，禁止 Caddy 回切流量！" >&2; exit 1; }
  rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || return 1
  assert_web_storage_rollback_transition \
    "$old_release" "${DS_previous_active_release:-}" "$old_release" "canary abort" || return 1
  assert_lossless_turn_tape_floor "$old_src"
  assert_lossless_runtime_tuple_floor "$image_id" "$runtime_release"
  # C5: 若 candidate 曾接客，先挂 candidate cutover-fence → 回切 Caddy 到 old → 停 cand 前排空在飞流。
  if [[ "$cand_exposed" == 1 && ( "$DRY" == 1 || "$DS_transition_step" -lt 3 ) ]]; then
    abort_fence_candidate_before_revert "$cand"
  fi
  caddy_render_reload || {
    echo "✗ Caddy 摘 matcher/默认回旧 slot($old)失败(reload/verify 未过)。中止 abort:绝不在公共流量仍落 candidate 时收回 desired(会造成 candidate 无 leader/VIP 却仍收全部流量)。停在 phase=aborting,人工介入。" >&2
    exit 1
  }
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 2 ]]; then
    echo "── ② CAS desired_*=old($old)(旧 master 重竞 lease/VIP;Caddy 已先摘 matcher + 默认回 $old)──"
    ds_cas_or_die "desired_leader_slot='$old', desired_control_slot='$old', transition_step=2" 2 "desired_* → old slot $old (reclaim lease/VIP; caddy already reverted first)"
  fi
  if ! wait_for_slot_leadership "$old" 1 60; then
    echo "✗ 旧 slot($old)60s 内未重获 leadership=leader+VIP owner(lease/VIP 未回)。" >&2
    echo "  绝不在旧 leader 未确认时停 candidate/提交 stable(会全停)。停在 phase=aborting,人工介入:" >&2
    echo "  核查旧 slot lease 竞争 / desired 是否已=$old / 旧 unit 是否健康;修复后重跑 deploy-v5.sh --abort(或 --recover)。" >&2
    exit 1
  fi
  if [[ "$DRY" != 1 ]] && ! smoke "$(slot_port "$old")"; then
    echo "✗ 旧 slot($old)完整 smoke 未过；保持 phase=aborting 且 candidate 继续运行，人工修复后重跑 --abort/--recover" >&2
    exit 1
  fi
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 3 ]]; then
    if [[ "$cand_exposed" == 1 ]]; then
      abort_drain_candidate_before_stop "$cand" "${ABORT_CAND_FENCE_OWNER:-}" || exit 1
    fi
    echo "── ③ stop candidate unit $(slot_unit "$cand")──"
    sshk "systemctl stop $(slot_unit "$cand") 2>/dev/null || true"
    _clear_remote_cutover_fence_state "${ABORT_CAND_FENCE_OWNER:-}"
    sshk "rm -f '$csrc.newlink.'* 2>/dev/null || true"
    ds_cas_or_die "transition_step=3" 3 "candidate unit $cand stopped"
  fi
  local joint_abort=0
  if [[ "$DRY" != 1 ]] && strict_egress_required; then
    # Both slots running can make the launcher prefer the newer release. The old
    # bridge may only be restored after the candidate really has stopped.
    if strict_egress_has_flow; then
      studio_flow_transition rollback "$old" "$old_release" || {
        mark_deploy_recovery_required "Flow rollback not verified; retain aborting state"
        return 1
      }
    fi
    strict_egress_abort_receipt || { mark_deploy_recovery_required "joint abort receipt unconfirmed"; return 1; }
    joint_abort=1
  fi
  # ④ CAS phase=stable,candidate_*=NULL,percent=0(cookie 靠 generation 不匹配自动失效)——guard -lt 4
  if [[ "$DRY" == 1 || "$DS_transition_step" -lt 4 ]]; then
    ds_cas_or_die "phase='stable', candidate_slot=NULL, candidate_release=NULL, cohort_percent=0, transition_step=0, operation_id=NULL" 4 "abort commit → stable (old active=$old)"
  fi
  if [[ "$joint_abort" != 1 ]]; then
    rollback_egress_transition_for_generation "$DS_generation" || return 1
  fi
  _clear_prewarm_only_state; mark_gate_waivers_revoked; cleanup_uncommitted_gate_waivers || true
  echo "✓ --abort 完成:回退到旧 active_slot=$old;candidate=$cand 已停。cohort cookie 靠 generation 失配自动失效。"
}

# ═════════ --recover:崩溃重跑,按 (phase, transition_step) 走 §8 恢复矩阵 ═════════
recover() {
  echo "══ v5 --recover(按 §8 恢复矩阵从 (phase, transition_step) 续作)══"
  if commercial_policy_enabled; then
    resolve_active_lane
    commercial_policy_recover
    return $?
  fi
  ds_snapshot
  local p="$DS_phase" s="$DS_transition_step" cand="${DS_candidate_slot:-}" old="$DS_active_slot"
  OP="${DS_operation_id:-p3-recover-$$}"
  echo "  · 当前 (phase=$p, step=$s, candidate=${cand:-<none>}, active=$old)"
  if [[ "$p" != stable ]]; then
    require_mutation_lease_for_compensation "recover-entry" || exit 86
  fi
  case "$p" in
    stable)
      reconcile_dual_slot_bundle_transition_on_stable || return 1
      finalize_ready_egress_transition || return 1
      if [[ "$DRY" == 1 ]]; then
        echo "  [dry-run] full stable smoke then fsync-clear manual recovery marker"
      else
        resolve_active_lane
        smoke "$ACTIVE_PORT" || return 1
        clear_deploy_recovery_marker_after_stable_recover
      fi ;;
    canary)
      if [[ "$s" -lt "$DS_STEP_CANARY_READY" ]]; then
        echo "  · canary<READY(准备期,candidate 对流量不可见)→ §8:stop/清本 operation 产物 → 回 stable(零影响)"
        if [[ -n "$cand" ]]; then
          recover_canary_prep "$cand"
        else
          ds_cas_or_die "phase='stable', transition_step=0, operation_id=NULL" 0 "recover canary<READY (no candidate) → stable"
        fi
      else
        echo "  · canary≥READY:先收敛可能遗留的 testing egress transition，再由 operator 裁决"
        if ! reconcile_testing_egress_transition "$DS_generation"; then
          echo "✗ testing egress recovery failed；第一动作=官方 abort" >&2
          abort
          exit 1
        fi
        echo "  · §8=candidate 死则重启 unit 或 --abort;活则继续 --promote/--finalize(operator 裁决)"
        [[ -n "$cand" ]] && candidate_self_check "$cand" || true
        echo "  → 请据 candidate 健康决定:deploy-v5.sh --promote=<pct> / --finalize / --abort"
      fi ;;
    finalizing)
      # BLOCKER 4:--recover 对 finalizing **直接调用 finalize()**(它按 (phase,step) 逐步核验外部事实
      # 后从断点前滚),而非仅打印提示。前滚优先(§8);若 candidate 异常,step5 四门槛会失败并自动
      # 补偿转 aborting(先起旧 unit 核验健康再切回),故前滚是安全的自愈默认。
      if [[ "$s" -le 1 ]]; then
        echo "  · finalizing 0-1(默认流量仍在 active,安全)→ §8:前滚续作(或人工 --abort 零损回退)"
      elif [[ "$s" -le 3 ]]; then
        echo "  · finalizing 2-3(默认已在 candidate,desired 仍旧)→ §8:前滚续作(旧 slot 仍健康,失败可 --abort)"
      elif [[ "$s" -le 5 ]]; then
        echo "  · finalizing 4-5(desired 已=candidate,VIP/lease 可能已交接)→ §8:前滚重跑门槛;失败自动 aborting"
      else
        echo "  · finalizing 6(旧 unit 已停)→ §8:前滚优先,直达 step7 完成"
      fi
      echo "  → 自动前滚:finalize() resume from step=$s"
      finalize ;;
    aborting)
      echo "  · aborting(any step)→ §8:旧 slot 未确认健康则先恢复旧 unit;确认→按 abort ①→④ 幂等续作"
      abort ;;
    *)
      echo "✗ 未知 phase=$p,人工介入" >&2; exit 1 ;;
  esac
}

