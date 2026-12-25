# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (10-deploy-and-rollback.sh); do not execute directly.

# ───────────────────────── deploy:增量 ─────────────────────────
deploy() {
  echo "══ v5 deploy on $KL_HOST(蓝绿:release 目录 + 原子 symlink)══"
  if [[ "$HOT_CONFIG" == 1 ]]; then
    echo "── hot-config lane:不重建 dist,健康门按 deploy_state.active_slot 推导 ──"
    assert_hot_config_changeset || exit 2
  fi
  echo "── 守卫:overrides 不得含 REMOVE_KEYS ──"
  assert_overrides_no_remove_keys
  # MAJOR 3:cohort rollout 进行中(phase≠stable)拒绝传统 deploy(状态机外入口封死)。
  assert_no_rollout_in_progress
  # BLOCKER 4:解析 active slot(A/B;蓝绿 finalize 后可能是 B)→ 后续 build/activate/smoke 全 slot-aware。
  resolve_active_lane
  assert_bluegreen_layout "$ACTIVE_SRC"
  # 必须早于 build_release 后的 baseline 安全迁移、插件门和任何 live mutation。
  assert_target_runtime_image_ready || exit 1
  local egress_prev_release="" kp_previous_release=""
  local kp_previous_plugin_version_id="" kp_setup_plugin_version_id="" kp_had_previous_plugin=0
  kp_previous_release="$(bg_current_release "$ACTIVE_SRC")"
  [[ "$DRY" == 1 || -n "$kp_previous_release" ]] || {
    echo "✗ 无法钉住 Knowledge Planet Plugin source 回退点" >&2; exit 1;
  }
  if [[ "$RESTART_EGRESS" == 1 && "$DRY" != 1 ]]; then
    # 必须在 master symlink 翻转前钉住旧 egress 真正 cwd；active=A 时翻转后再读会丢回退点。
    egress_prev_release="$CAPTURED_EGRESS_PREDECESSOR"
    local current_egress_cwd
    current_egress_cwd="$(egress_running_cwd)"
    [[ -n "$egress_prev_release" && "$current_egress_cwd" == "$egress_prev_release" ]] \
      && assert_release_marker "$egress_prev_release" egress || {
      echo "✗ --egress 起手无法钉住完整旧 egress cwd:$egress_prev_release；拒绝先改 master" >&2; exit 1;
    }
    echo "  · egress 回退点:$egress_prev_release"
  fi
  echo "── 部署顺序守卫:校验 runtime_channel 列(0088)已应用 ──"
  assert_runtime_channel_column
  # build_release:从锁定 sha 的 git archive 建不可变 release(--with-dist 时 vite build 进
  # reldir,代码+前端同一 release 共享一次翻转+重启;无 --with-dist 则硬链继承当前 dist)。
  # 背景(2026-07-10 事故):deploy 后紧跟 --dist 的成对重启会把刚续写的 turn 二次掐死 →
  # 蓝绿下天然一次翻转一次重启,不会再成对重启。
  if [[ -n "${RESUME_BUILT_RELEASE:-}" ]]; then
    prebuilt_resume_load || { local resume_rc=$?; echo '✗ prebuilt resume rejected; no build fallback, live untouched' >&2; exit "$resume_rc"; }
  else
    build_release || { echo "✗ build_release 失败,未激活任何 release(live 未改)" >&2; exit 1; }
  fi
  if [[ "${STUDIO_FLOW_ROLLOUT:-0}" == 1 ]]; then
    studio_flow_prepare "$BUILT_RELEASE" "$kp_previous_release" || {
      local studio_rc=$?
      echo '✗ Studio preparation refused; no slot activation' >&2
      exit "$studio_rc"
    }
  fi
  # 历史部署曾把 release 解成 775/664，并在共享 env 留 dev-only OPTIONAL=1。
  # 目标 release 已由 build_release 收紧后，先无重启地修 current+unit+env；即使后续
  # tuple/激活失败，未来意外重启也不会再无 baseline 裸奔。
  prepare_live_baseline_safety || { echo "✗ live baseline 安全迁移失败,未激活新 release" >&2; exit 1; }
  if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
    echo "── Knowledge Planet Plugin:setup-first 前置守卫(旧 v1.0 exact pin + 零账号)──"
    knowledge_planet_plugin_assert_setup_first_safe "$BUILT_RELEASE" pre \
      || { echo "✗ Knowledge Planet setup-first 前置守卫失败,未激活新 release" >&2; exit 1; }
    kp_setup_plugin_version_id="$KNOWLEDGE_PLANET_SETUP_VERSION_ID"
  else
    echo "── Knowledge Planet Plugin:advisory status(非阻断;DB 零写入)──"
    knowledge_planet_plugin_advisory_gate "$BUILT_RELEASE" \
      || { echo "✗ Knowledge Planet advisory status 基础设施故障(读不到状态,fail-closed),未激活新 release" >&2; exit 1; }
  fi
  echo "── Weibo Plugin:advisory status(非阻断;DB 零写入)──"
  weibo_plugin_advisory_gate "$BUILT_RELEASE" \
    || { echo "✗ Weibo advisory status 基础设施故障(读不到状态,fail-closed),未激活新 release" >&2; exit 1; }
  # runtime hotcfg 机制门控(§5):两机制**各自独立开关,默认关**;未启用 → 完全退化为原
  # "activate_release(翻转+restart)"路径,合并后未部署期间生产行为**零变化**。
  # 启用时:build bundle/release(仅启用者)→ activate saga 取代直接 restart(master 源码翻转
  # 作为 saga 的 extra_apply,与 tuple env/current 同一原子回滚单元,单次重启)。
  # R2-B1:--disable-* 时该轴不 build,但**必须走 saga**(把空值写进 env + restart + smoke + history 留痕)。
  local hc_bundle=0 hc_release=0 hc_any=0
  if hotcfg_bundle_axis_on; then hc_bundle=1; hc_any=1; fi
  if hotcfg_release_axis_on; then hc_release=1; hc_any=1; fi
  [[ "$DISABLE_BUNDLE_FLAG" == 1 || "$DISABLE_RELEASE_FLAG" == 1 ]] && hc_any=1
  if commercial_dual_slot_required && [[ "$DRY" != 1 && ( "$hc_bundle" != 1 || "$hc_release" != 1 ) ]]; then
    echo '✗ Strict dual-slot deployment requires both live runtime and platform axes' >&2
    return 1
  fi
  if [[ "$hc_any" == 1 ]] && ! assert_direct_turn_timeline_pair "$kp_previous_release" "$BUILT_RELEASE" "runtime hotcfg activation"; then
    if commercial_dual_slot_required; then return 1; fi
    if [[ "$DISABLE_BUNDLE_FLAG" == 1 || "$DISABLE_RELEASE_FLAG" == 1 ]]; then
      echo "✗ 首次 direct timeline capability 升级不能与 hotcfg disable 轴变更合并；先完成普通单-master deploy。" >&2
      exit 1
    fi
    # The hotcfg saga may automatically restore the old master after the new
    # process has served. Across this irreversible floor, first adoption uses
    # the ordinary single-master restart and leaves the runtime tuple unchanged.
    echo "  · 首次 direct timeline capability 升级改走普通单-master restart；runtime tuple 保持不变。"
    hc_bundle=0; hc_release=0; hc_any=0
  fi
  if [[ -n "${RESUME_BUILT_RELEASE:-}" && ( "$hc_bundle" != 1 || "$hc_release" != 1 ) ]]; then
    echo '✗ prebuilt resume requires both existing runtime/platform axes; tuple not changed' >&2; exit 1
  fi
  if [[ "$hc_any" == 1 ]]; then
    echo "── runtime hotcfg 已启用(bundle=$hc_bundle release=$hc_release disable_bundle=$DISABLE_BUNDLE_FLAG disable_release=$DISABLE_RELEASE_FLAG)──"
    if [[ -n "${RESUME_BUILT_RELEASE:-}" ]]; then
      prebuilt_resume_select_runtime || { local resume_rc=$?; echo '✗ prebuilt runtime selection rejected' >&2; exit "$resume_rc"; }
    else
    if [[ "$hc_bundle" == 1 ]]; then build_platform_bundle || { echo "✗ platform bundle 构建失败(live 未改)" >&2; exit 1; }; fi
    if [[ "$hc_release" == 1 ]]; then build_runtime_release || { echo "✗ runtime release 构建失败(live 未改)" >&2; exit 1; }; fi
    fi
    sync_assets_to_pool "$BUILT_RELEASE" || { echo "✗ assets 预同步失败(live 未改)" >&2; exit 1; }
  fi
  if commercial_can_use_dual_slot_graceful_cutover "$kp_previous_release" "$BUILT_RELEASE" "$hc_any" "$hc_bundle" "$hc_release"; then
    deploy_dual_slot_graceful_cutover "$BUILT_RELEASE" "$kp_previous_release" "$egress_prev_release" "$hc_any"
    return $?
  fi
  if commercial_dual_slot_required; then
    echo "✗ This release requires dual-slot prewarm and cutover; refusing single-slot fallback" >&2
    return 1
  fi
  commercial_wait_for_cutover_idle "$kp_previous_release" || {
    local idle_rc=$?
    echo "✗ 未证明商业空窗,live 未切换" >&2
    prebuilt_resume_record_idle_failure "$idle_rc" || true
    exit "$idle_rc"
  }
  if [[ -n "${RESUME_BUILT_RELEASE:-}" ]]; then prebuilt_resume_recheck || exit $?; fi
  begin_planned_maintenance deploy "$RESTART_EGRESS"
  # RFC §1.2:进入不可逆翻转段(KP 门关闭 / release 激活 / egress)前活体断言远端 lease 仍持有。
  # 此刻 live master 仍未改,失活即 end maintenance 后干净退出(无 KP 门需回滚)。
  if ! assert_mutation_lease_alive "deploy-master-flip"; then
    echo "✗ production-mutation lease 失活;跳过 maintenance cleanup，crash-stop(live 未改)" >&2
    exit 86
  fi
  if commercial_policy_enabled && [[ "$DRY" != 1 && "$hc_any" != 1 ]]; then
    echo '✗ user-impact-only requires runtime saga; direct activation not attempted' >&2; exit 2
  fi
  echo "── Knowledge Planet Plugin:关闭跨版本执行门──"
  local kp_deploy_bracket=1
  if ! knowledge_planet_plugin_close_gate "$BUILT_RELEASE"; then
    require_mutation_lease_for_compensation "knowledge-planet-close-gate-recovery" || exit 86
    if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
      # setup-first 是显式插件升级 lane,门关不上=前提不成立,保持阻断语义。
      knowledge_planet_plugin_open_setup_first_gate_to_version \
        "$BUILT_RELEASE" "$kp_setup_plugin_version_id" \
        || mark_deploy_recovery_required "Knowledge Planet setup-first gate close commit unknown and exact restore failed"
      end_planned_maintenance || true
      echo "✗ Knowledge Planet setup-first 执行门关闭失败(live 未改)" >&2
      exit 1
    fi
    # 2026-07-17 架构纠偏:普通 deploy 的插件括号 best-effort——门关不上则插件
    # 零接触(不迁移不 seed,handoff 保留待下次),平台部署继续。
    echo "⚠ Knowledge Planet 执行门关闭失败:插件零接触继续部署(版本 pin 不动,promotion 顺延)" >&2
    # C6:关门失败后重开 current-version 门若**也**失败,则门处于无法裁决态,须标记人工恢复
    # (与 4649/4994/5026 的兄弟路径对称,不再 `|| true` 静默吞掉门恢复失败)。
    knowledge_planet_plugin_open_gate_current "$BUILT_RELEASE" \
      || mark_deploy_recovery_required "Knowledge Planet gate close failed and current-version gate restore also failed"
    kp_deploy_bracket=0
    KP_PLUGIN_PROMOTE=0
  fi
  kp_previous_plugin_version_id="$KNOWLEDGE_PLANET_GATE_VERSION_ID"
  if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
    if [[ "$DRY" != 1 && "$kp_previous_plugin_version_id" != "$kp_setup_plugin_version_id" ]]; then
      require_mutation_lease_for_compensation "knowledge-planet-setup-first-version-recovery" || exit 86
      knowledge_planet_plugin_open_setup_first_gate_to_version \
        "$BUILT_RELEASE" "$kp_setup_plugin_version_id" \
        || mark_deploy_recovery_required "Knowledge Planet setup-first close changed the exact predecessor and restore failed"
      end_planned_maintenance || true
      echo "✗ Knowledge Planet setup-first 关闭门前后 current version 不一致(pre=${kp_setup_plugin_version_id:-<none>} close=${kp_previous_plugin_version_id:-<none>})" >&2
      exit 1
    fi
    # pre guard has already proven the exact compatible predecessor. setup-first
    # never transitions its DB pin; compensation reopens this captured ID.
    kp_had_previous_plugin=1
  elif [[ "$kp_deploy_bracket" == 0 ]]; then
    # 零接触:门未关,不做 classify,补偿路径也不得碰插件。
    kp_had_previous_plugin=0
  else
    if ! knowledge_planet_plugin_classify_previous_release \
      "$BUILT_RELEASE" "$kp_previous_release" "$kp_previous_plugin_version_id"; then
      # 2026-07-17 纠偏:classify 只服务于"插件迁移的补偿目标可用性"判定;
      # 失败=降级为零接触(重开门后继续部署),不再阻断平台部署。
      echo "⚠ Knowledge Planet previous-release classify 失败:插件零接触继续部署" >&2
      require_mutation_lease_for_compensation "knowledge-planet-classify-recovery" || exit 86
      knowledge_planet_plugin_open_gate_to_release "$BUILT_RELEASE" "$kp_previous_release" \
        || knowledge_planet_plugin_open_gate_current "$BUILT_RELEASE" \
        || mark_deploy_recovery_required "Knowledge Planet previous-release classification failed and gate restore was not confirmed"
      kp_deploy_bracket=0
      KP_PLUGIN_PROMOTE=0
      kp_had_previous_plugin=0
    else
      kp_had_previous_plugin="$KNOWLEDGE_PLANET_PREVIOUS_RELEASE_AVAILABLE"
    fi
  fi
  echo "  · Knowledge Planet closed current=${kp_previous_plugin_version_id:-<none>} previous-exact-available=$kp_had_previous_plugin"
  if ! weibo_plugin_pre_activation_bracket "$BUILT_RELEASE" "$kp_previous_release"; then
    require_mutation_lease_for_compensation "weibo-pre-activation-abort" || exit 86
    if [[ "$kp_deploy_bracket" == 1 ]]; then
      if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
        knowledge_planet_plugin_open_setup_first_gate_to_version \
          "$BUILT_RELEASE" "$kp_setup_plugin_version_id" \
          || mark_deploy_recovery_required "Weibo 预检失败后 Knowledge Planet setup-first exact gate 未恢复"
      else
        knowledge_planet_plugin_open_gate_to_release "$BUILT_RELEASE" "$kp_previous_release" \
          || knowledge_planet_plugin_open_gate_current "$BUILT_RELEASE" \
          || mark_deploy_recovery_required "Weibo 预检失败后 Knowledge Planet 执行门未恢复"
      fi
    fi
    end_planned_maintenance || true
    echo "✗ Weibo 预检失败,未激活新 release" >&2
    exit 1
  fi
  local wb_deploy_bracket="$WEIBO_DEPLOY_BRACKET" wb_had_previous_plugin="$WEIBO_HAD_PREVIOUS_PLUGIN"
  if [[ "$hc_any" == 1 ]]; then
    commercial_verify_and_renew_cutover_fence_if_active || { end_planned_maintenance || true; echo "✗ 切流前准入围栏所有权或有效期复核未过,live 未切换" >&2; exit 1; }
  fi
  if [[ "$hc_any" == 1 ]]; then
    if activate_runtime_tuple; then
      ! declare -F commercial_release_owned_cutover_fence_if_active >/dev/null 2>&1 || commercial_release_owned_cutover_fence_if_active
    else
      local activation_rc=$?
      ! declare -F commercial_release_owned_cutover_fence_if_active >/dev/null 2>&1 || commercial_release_owned_cutover_fence_if_active
      case "$activation_rc" in 78|79) commercial_policy_keep_failed "$activation_rc"; exit $? ;; 86) exit 86 ;; esac
      require_mutation_lease_for_compensation "runtime-tuple-activation-recovery" || exit 86
      if [[ "$kp_had_previous_plugin" == 1 ]]; then
        if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
          knowledge_planet_plugin_open_setup_first_gate_to_version \
            "$BUILT_RELEASE" "$kp_setup_plugin_version_id" \
            || mark_deploy_recovery_required "tuple 激活回滚后 Knowledge Planet setup-first exact gate 未恢复"
        else
          knowledge_planet_plugin_open_gate_to_release "$BUILT_RELEASE" "$kp_previous_release" \
            || mark_deploy_recovery_required "tuple 激活回滚后 Knowledge Planet 执行门未恢复"
        fi
      fi
      if [[ "$wb_had_previous_plugin" == 1 ]]; then
        weibo_plugin_open_gate_to_release "$BUILT_RELEASE" "$kp_previous_release" \
          || weibo_plugin_open_gate_current "$BUILT_RELEASE" \
          || mark_deploy_recovery_required "tuple 激活回滚后 Weibo 执行门未恢复"
      fi
      end_planned_maintenance || true
      echo "✗ tuple 激活失败(saga 已自动回滚)" >&2
      exit 1
    fi
  else
    if ! activate_release "$BUILT_RELEASE" --wait-user-idle; then
      commercial_release_owned_cutover_fence_if_active
      require_mutation_lease_for_compensation "release-activation-gate-recovery" || exit 86
      if [[ "$kp_had_previous_plugin" == 1 ]]; then
        if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
          knowledge_planet_plugin_open_setup_first_gate_to_version \
            "$BUILT_RELEASE" "$kp_setup_plugin_version_id" \
            || mark_deploy_recovery_required "release 激活回滚后 Knowledge Planet setup-first exact gate 未恢复"
        else
          knowledge_planet_plugin_open_gate_to_release "$BUILT_RELEASE" "$kp_previous_release" \
            || mark_deploy_recovery_required "release 激活回滚后 Knowledge Planet 执行门未恢复"
        fi
      fi
      if [[ "$wb_had_previous_plugin" == 1 ]]; then
        weibo_plugin_open_gate_to_release "$BUILT_RELEASE" "$kp_previous_release" \
          || weibo_plugin_open_gate_current "$BUILT_RELEASE" \
          || mark_deploy_recovery_required "release 激活回滚后 Weibo 执行门未恢复"
      fi
      end_planned_maintenance || true
      exit 1
    fi
  fi
  local egress_switched=0 validation_failure=""
  if [[ "$RESTART_EGRESS" == 1 ]]; then
    # egress 翻转前再断言一次 lease(master 已翻转,失活 → 走 validation_failure 对称补偿)。
    if ! assert_mutation_lease_alive "deploy-egress-flip"; then
      echo "✗ production-mutation lease 失活(egress 激活前)；禁止进入 validation compensation" >&2
      exit 86
    else
      echo "── 激活 openclaude-v5-egress 独立 release(显式 --egress;SIGTERM drain 在飞流)──"
      if activate_egress_release "$BUILT_RELEASE" "$egress_prev_release"; then
        egress_switched=1
      else
        local egress_activation_rc=$?; case "$egress_activation_rc" in 78|79|86) exit "$egress_activation_rc" ;; esac
        validation_failure="egress activation failed"
      fi
    fi
  fi
  if [[ -z "$validation_failure" && "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
    echo "── Knowledge Planet Plugin:setup-first drain 后守卫(门保持关闭、账号仍为零)──"
    if ! knowledge_planet_plugin_assert_setup_first_safe "$BUILT_RELEASE" post; then
      validation_failure="Knowledge Planet setup-first post-drain guard failed"
    elif [[ "$DRY" != 1 && "$KNOWLEDGE_PLANET_SETUP_VERSION_ID" != "$kp_setup_plugin_version_id" ]]; then
      validation_failure="Knowledge Planet setup-first predecessor changed during drain"
    fi
  fi
  if [[ -z "$validation_failure" && "$DRY" != 1 ]] && ! smoke "$ACTIVE_PORT"; then
    validation_failure="full master smoke failed"
  fi
  # 2026-07-26:真 turn 升级为双引擎矩阵,且 E2E 旅程门从「end_planned_maintenance 之后
  # 裸 exit 1」上移进本 validation 链 —— 失败走与 full smoke 同一条对称补偿(回旧 source/
  # 账号版本),不再把坏版本留在线上只打印红字。
  if [[ -z "$validation_failure" && "$DRY" != 1 ]] \
    && ! minimum_functional_core deploy "$BUILT_RELEASE" "$ACTIVE_PORT"; then
    validation_failure="minimum functional core failed(双引擎真 turn / J1-J5 用户旅程)"
  fi
  if [[ -z "$validation_failure" && ( "$WITH_DIST" == 1 || "$HOT_CONFIG" == 1 ) ]] \
    && ! dist_handshake_smoke "$ACTIVE_PORT"; then
    validation_failure="frontend build handshake failed"
  fi
  # 公网面 + 资产面(审计 8):smoke/journey 都直连 master 端口,Caddy 落错 slot 与
  # 哈希 chunk/admin.html 不可达此前均无门。同样进对称补偿链。
  if [[ -z "$validation_failure" && "$DRY" != 1 ]] && ! verify_public_surface deploy; then
    validation_failure="public/asset surface verification failed(Caddy 入口 slot 或 /assets|/admin.html 不可达)"
  fi
  if [[ -z "$validation_failure" && "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
    echo "── Knowledge Planet Plugin:扫码 UI 已就绪，恢复旧 v1.0 listing gate──"
    if ! knowledge_planet_plugin_open_setup_first_gate_to_version \
      "$BUILT_RELEASE" "$kp_setup_plugin_version_id"; then
      validation_failure="Knowledge Planet setup-first exact old gate reopen failed"
    fi
  fi
  if [[ -n "$validation_failure" ]]; then
    commercial_policy_failure validation || { local cp_rc=$?; [[ "$cp_rc" == 78 || "$cp_rc" == 79 ]] && declare -F mark_gate_waivers_committed >/dev/null && mark_gate_waivers_committed; exit "$cp_rc"; }
    echo "✗ $validation_failure；Plugin 门仍关闭，开始 source/DB 对称补偿" >&2
    # F7:补偿(恢复旧稳态)前 复核 lease,缩小与自愈 host-action 并发窗;失活则 crash-stop，禁止无 lease 补偿。
    require_mutation_lease_for_compensation "deploy-validation-compensation" || exit 86
    if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
      weibo_compensate_deploy \
        "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
        "$egress_switched" "$egress_prev_release" "$wb_had_previous_plugin" \
        || { mark_deploy_recovery_required "setup-first validation failed and Weibo compensation failed: $validation_failure"; exit 1; }
      knowledge_planet_compensate_setup_first \
        "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
        "$egress_switched" "$egress_prev_release" "$kp_setup_plugin_version_id" \
        || { mark_deploy_recovery_required "setup-first validation failed and exact source/gate compensation failed: $validation_failure"; exit 1; }
    else
      weibo_compensate_deploy \
        "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
        "$egress_switched" "$egress_prev_release" "$wb_had_previous_plugin" \
        || { mark_deploy_recovery_required "pre-seed validation failed and Weibo compensation failed: $validation_failure"; exit 1; }
      knowledge_planet_compensate_deploy \
        "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
        "$egress_switched" "$egress_prev_release" "$kp_had_previous_plugin" \
        || { mark_deploy_recovery_required "pre-seed validation failed and Plugin/source compensation failed: $validation_failure"; exit 1; }
    fi
    end_planned_maintenance || true
    mark_gate_waivers_revoked; cleanup_uncommitted_gate_waivers || true
    echo "✗ 部署强校验失败；已确认回到旧 source/账号版本，部署未生效" >&2
    exit 1
  fi
  if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 ]]; then
    echo "  ✓ setup-first 完成：扫码实时感知已上线；Plugin/安装仍钉旧 v1.0，等待用户在界面绑定"
    weibo_plugin_finish_or_seed "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
      "$egress_switched" "$egress_prev_release" "$wb_deploy_bracket" \
      "$wb_had_previous_plugin" "$kp_had_previous_plugin" "$kp_setup_plugin_version_id" \
      || exit $?
    end_planned_maintenance
    smoke_sourcemap_sealed || exit 1
    mark_gate_waivers_committed
    commercial_policy_finish || exit $?
    gc_releases
    [[ "$hc_any" == 1 ]] && gc_runtime_artifacts
    echo "✓ deploy 完成(release=$BUILT_RELEASE,slot=$ACTIVE_SLOT,knowledge-planet=setup-first)。"
    return 0
  fi
  if [[ "$kp_deploy_bracket" == 0 ]]; then
    echo "  · Knowledge Planet:零接触部署(门未关/classify 降级),跳过 seed;promotion 顺延至下次部署或显式 verify lane"
    weibo_plugin_finish_or_seed "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
      "$egress_switched" "$egress_prev_release" "$wb_deploy_bracket" \
      "$wb_had_previous_plugin" "$kp_had_previous_plugin" \
      || exit $?
    end_planned_maintenance
    smoke_sourcemap_sealed || exit 1
    mark_gate_waivers_committed
    commercial_policy_finish || exit $?
    gc_releases
    [[ "$hc_any" == 1 ]] && gc_runtime_artifacts
    echo "✓ deploy 完成(release=$BUILT_RELEASE,slot=$ACTIVE_SLOT,knowledge-planet=zero-touch)。"
    return 0
  fi
  echo "── Knowledge Planet Plugin:消费加密交接 + 绑定账号 + 官方发布/install 升级 + 旧 Skill 加法迁移──"
  if ! knowledge_planet_plugin_seed "$BUILT_RELEASE"; then
    local cp_rc=0; commercial_policy_failure knowledge-planet-seed || cp_rc=$?
    if [[ "$cp_rc" != 0 ]]; then [[ "$cp_rc" == 78 || "$cp_rc" == 79 ]] && mark_gate_waivers_committed; exit "$cp_rc"; fi
    echo "✗ Knowledge Planet Plugin 发布/迁移失败；执行门保持关闭，开始 source+DB 对称补偿" >&2
    # F7:同上,补偿前 复核 lease(helper 幂等,与上方 validation 补偿可安全连调)。
    require_mutation_lease_for_compensation "deploy-validation-compensation" || exit 86
    weibo_compensate_deploy \
      "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
      "$egress_switched" "$egress_prev_release" "$wb_had_previous_plugin" \
      || { mark_deploy_recovery_required "Plugin seed failed and Weibo compensation failed"; exit 1; }
    knowledge_planet_compensate_deploy \
      "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
      "$egress_switched" "$egress_prev_release" "$kp_had_previous_plugin" \
      || { mark_deploy_recovery_required "Plugin seed failed and source/DB/egress compensation failed"; exit 1; }
    end_planned_maintenance || true
    mark_gate_waivers_revoked; cleanup_uncommitted_gate_waivers || true
    echo "✗ Knowledge Planet Plugin seed 失败；已确认回到旧 source/账号版本，部署未生效" >&2
    exit 1
  fi
  weibo_plugin_finish_or_seed "$BUILT_RELEASE" "$kp_previous_release" "$hc_any" \
    "$egress_switched" "$egress_prev_release" "$wb_deploy_bracket" \
    "$wb_had_previous_plugin" "$kp_had_previous_plugin" \
    || exit $?
  end_planned_maintenance
  smoke_sourcemap_sealed || exit 1
  mark_gate_waivers_committed
  commercial_policy_finish || exit $?
  gc_releases
  [[ "$hc_any" == 1 ]] && gc_runtime_artifacts   # best-effort(§1.4:失败只告警不回滚)
  echo "✓ deploy 完成(release=$BUILT_RELEASE,slot=$ACTIVE_SLOT)。"
}

# ───────────────────────── offline recycle:原子切换前停机清场 ───────────────
offline_recycle_inner() {
  echo "══ v5 offline recycle on $KL_HOST ══"
  assert_v5_master_inactive
  assert_v3_inactive_for_gpt_cutover
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] Docker v5 label 清理 + 5s quiet barrier（禁止 DB mutation）"
    return 0
  fi
  ssh "$KL_HOST" bash -s <<'REMOTE'
set -euo pipefail
label='com.openclaude.runtime_channel=v5'
quiet_since=''
deadline=$(( $(date +%s) + 60 ))

while :; do
  ids="$(docker ps -aq --filter "label=$label")"
  if [[ -n "$ids" ]]; then
    docker rm -f $ids >/dev/null
    quiet_since=''
  fi

  remain="$(docker ps -aq --filter "label=$label")"
  now="$(date +%s)"

  if [[ -z "$remain" ]]; then
    [[ -n "$quiet_since" ]] || quiet_since="$now"
    if (( now - quiet_since >= 5 )); then break; fi
  else
    quiet_since=''
  fi

  (( now < deadline )) || {
    echo 'FATAL: v5 Docker/DB failed to reach 5s quiet window within 60s' >&2
    exit 1
  }
  sleep 1
done

[[ -z "$(docker ps -aq --filter "label=$label")" ]] || {
  echo 'FATAL: v5 container appeared after quiet barrier' >&2
  exit 1
}
echo '  ✓ v5 offline recycle: Docker empty + quiet>=5s（数据库零写入）'
REMOTE
}

offline_recycle() {
  local rc had_errexit=0
  begin_cutover_step prepared recycling || return 1
  [[ $- == *e* ]] && had_errexit=1
  set +e
  ( set -Eeuo pipefail; offline_recycle_inner )
  rc=$?
  if [[ "$had_errexit" == 1 ]]; then set -e; fi
  if [[ "$rc" == 0 ]]; then
    cutover_transition recycling recycled || { recover_cutover "cannot commit recycled state"; return 1; }
    return 0
  fi
  [[ "$rc" == 86 ]] && { echo "FATAL:offline recycle lease loss；跳过 recovery，保留 cutover 状态" >&2; return 86; }
  recover_cutover "offline recycle failed"
  return "$rc"
}

# ───────────────────────── stage/activate:停机原子迁移 lane ─────────────────
stage_inner() {
  echo "══ v5 stage(source + dist, no start)on $KL_HOST ══"
  assert_overrides_no_remove_keys
  assert_clean_source_tree
  assert_v5_master_inactive
  assert_v3_inactive_for_gpt_cutover
  snapshot_and_sync_source
  assert_runtime_channel_column
  build_and_sync_dist
  assert_v5_master_inactive
  echo "✓ stage 完成:$V5_UNIT 保持停机,等待 migration/runtime env 后 activate。"
}

stage() {
  local rc had_errexit=0
  begin_cutover_step recycled staging || return 1
  [[ $- == *e* ]] && had_errexit=1
  set +e
  ( set -Eeuo pipefail; stage_inner )
  rc=$?
  if [[ "$had_errexit" == 1 ]]; then set -e; fi
  if [[ "$rc" == 0 ]]; then
    cutover_transition staging staged || { recover_cutover "cannot commit staged state"; return 1; }
    return 0
  fi
  [[ "$rc" == 86 ]] && { echo "FATAL:stage lease loss；跳过 recovery，保留 cutover 状态" >&2; return 86; }
  recover_cutover "stage failed"
  return "$rc"
}

activate_staged_inner() {
  echo "══ v5 activate staged on $KL_HOST ══"
  assert_overrides_no_remove_keys
  assert_clean_source_tree
  assert_v5_master_inactive
  assert_v3_inactive_for_gpt_cutover
  assert_runtime_channel_column
  assert_gpt56_migration_ready
  knowledge_planet_plugin_assert_release_compatible "$REMOTE_SRC" "$REMOTE_SRC" \
    || echo "⚠ staged source 的 Knowledge Planet 插件制品与 DB 已审批版本不一致:插件将 RUNTIME_UNAVAILABLE 直至验证晋升(运行时按内容 pin fail-closed);staged cutover 不因此阻断(2026-07-17 纠偏)" >&2
  weibo_plugin_assert_release_compatible "$REMOTE_SRC" "$REMOTE_SRC" \
    || echo "⚠ staged source 的 Weibo 插件制品与 DB 已审批版本不一致:插件将 RUNTIME_UNAVAILABLE 直至验证晋升(运行时按内容 pin fail-closed);staged cutover 不因此阻断" >&2
  install_cutover_target_image_env
  local expected_commit expected_full_commit expected_build remote_commit remote_build runtime_image
  local image_commit image_codex_version image_include_grok actual_codex_version actual_grok_version
  expected_commit="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
  expected_full_commit="$(git -C "$REPO_ROOT" rev-parse HEAD)"
  expected_build=""
  if [[ "$DRY" != 1 ]]; then
    expected_build="$(grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' "$REPO_ROOT/packages/web-react/dist/index.html" | grep -o '[0-9a-f]\{8,32\}' | head -1 || true)"
    [[ -n "$expected_build" ]] || { echo "✗ 本地 dist 缺 oc-build meta" >&2; exit 1; }
    remote_commit="$(ssh "$KL_HOST" "jq -r .commit '$REMOTE_SRC/VERSION.json'")"
    remote_build="$(ssh "$KL_HOST" "grep -o 'name=\"oc-build\" content=\"[0-9a-f]\\{8,32\\}\"' '$REMOTE_SRC/packages/web-react/dist/index.html' | grep -o '[0-9a-f]\\{8,32\\}' | head -1")"
    [[ "$remote_commit" == "$expected_commit" ]] || {
      echo "✗ staged commit=$remote_commit,expected=$expected_commit" >&2; exit 1;
    }
    [[ -n "$expected_build" && "$remote_build" == "$expected_build" ]] || {
      echo "✗ staged oc-build=$remote_build,expected=$expected_build" >&2; exit 1;
    }
    runtime_image="$(ssh "$KL_HOST" "grep '^OC_RUNTIME_IMAGE=' '$V5_ENV' | tail -n 1 | cut -d= -f2-")"
    [[ -n "$runtime_image" ]] || { echo "✗ OC_RUNTIME_IMAGE missing" >&2; exit 1; }
    runtime_image_id="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}' '$runtime_image'")" || exit 1
    [[ -n "$runtime_image_id" ]] || { echo "✗ runtime image ID missing for $runtime_image" >&2; exit 1; }
    image_commit="$(ssh "$KL_HOST" "docker image inspect --format '{{ index .Config.Labels \"oc.runtime.source_commit\" }}' '$runtime_image_id'")"
    image_codex_version="$(ssh "$KL_HOST" "docker image inspect --format '{{ index .Config.Labels \"oc.runtime.codex_version\" }}' '$runtime_image_id'")"
    image_include_grok="$(ssh "$KL_HOST" "docker image inspect --format '{{ index .Config.Labels \"oc.runtime.include_grok\" }}' '$runtime_image_id'")"
    [[ "$image_commit" =~ ^[0-9a-f]{7,40}$ && "$expected_full_commit" == "$image_commit"* ]] || {
      echo "✗ runtime image source_commit=$image_commit is not target commit $expected_full_commit 的前缀" >&2; exit 1;
    }
    [[ "$image_codex_version" == "0.180.0" ]] || {
      echo "✗ runtime image codex label=$image_codex_version,expected=0.180.0" >&2; exit 1;
    }
    [[ "$image_include_grok" == 1 ]] || {
      echo "✗ runtime image 缺 official Grok binary label(oc.runtime.include_grok=1)" >&2; exit 1;
    }
    actual_codex_version="$(ssh "$KL_HOST" "docker run --rm --entrypoint codex '$runtime_image_id' --version")" || {
      echo "✗ runtime image codex --version failed" >&2; exit 1;
    }
    [[ "$actual_codex_version" == "codex-cli 0.180.0" ]] || {
      echo "✗ runtime image codex binary=$actual_codex_version,expected='codex-cli 0.180.0'" >&2; exit 1;
    }
    actual_grok_version="$(ssh "$KL_HOST" "docker run --rm --entrypoint grok-native '$runtime_image_id' --version")" || {
      echo "✗ runtime image grok-native --version failed" >&2; exit 1;
    }
    [[ "$actual_grok_version" == grok\ 1.0.106\ * ]] || {
      echo "✗ runtime image Grok binary=$actual_grok_version,expected='grok 1.0.106 (...)'" >&2; exit 1;
    }
    echo "  ✓ runtime image source=$image_commit,codex=$actual_codex_version,grok=$actual_grok_version"
  fi
  # RFC §1.2:此处 sshk start 是 staged lane 的真正激活翻转点(unit 从停机→起旧同构状态)。翻转前
  # 活体断言远端 lease;此刻 unit 仍停(live 未改),失活即 rc=86，wrapper 明确跳过 recover_cutover。
  assert_direct_turn_timeline_offline_target "$REMOTE_SRC" "$CUTOVER_ROOT/$CUTOVER_NONCE/source" || return 1
  assert_mutation_lease_alive "activate-staged-flip" || { echo "✗ production-mutation lease 失活;crash-stop staged(unit 仍停,live 未改)" >&2; exit 86; }
  mark_cutover_candidate_start_attempted || return 1
  echo "── start openclaude-v5(同构状态一次性激活)──"
  sshk "systemctl start $V5_UNIT"
  run "sleep 4"
  if [[ "$DRY" != 1 ]]; then
    if ! smoke; then
      echo "✗ staged activate smoke 失败；交由统一恢复器恢复旧版本（不会再次停掉恢复中的服务）" >&2
      return 1
    fi
    local live_build
    live_build="$(ssh "$KL_HOST" "curl -fsS http://127.0.0.1:${V5_PORT}/" | grep -o 'name=\"oc-build\" content=\"[0-9a-f]\{8,32\}\"' | grep -o '[0-9a-f]\{8,32\}' | head -1 || true)"
    [[ "$live_build" == "$expected_build" ]] || {
      echo "✗ live oc-build=$live_build,expected=$expected_build；交由统一恢复器" >&2
      return 1
    }
  fi
  echo "✓ staged v5 已激活。"
}

activate_staged() {
  local rc had_errexit=0
  begin_cutover_step staged activating || return 1
  [[ $- == *e* ]] && had_errexit=1
  set +e
  ( set -Eeuo pipefail; activate_staged_inner )
  rc=$?
  if [[ "$had_errexit" == 1 ]]; then set -e; fi
  if [[ "$rc" == 0 ]]; then
    cutover_transition activating activated || { recover_cutover "cannot commit activated state"; return 1; }
    clear_cutover_maintenance || echo "⚠ 激活成功但 maintenance marker 清理失败；最迟在 deadline 自动失效" >&2
    return 0
  fi
  [[ "$rc" == 86 ]] && { echo "FATAL:activate-staged lease loss；跳过 recovery/maintenance cleanup，保留 cutover 状态" >&2; return 86; }
  recover_cutover "activate failed"
  return "$rc"
}

# ───────────────────────── dist:前端生效面(web-react)─────────────────────────
# dist 被默认 deploy 的 RSYNC_EXCLUDES 排除——前端是独立生效面。本模式收口旧的
# "手敲 vite build + rsync --delete" 流程(playbook §生效面矩阵同步改),三点语义:
#   1. 竞态安全:资产**加法**同步(无 --delete)且先资产后根文件 → 新 index.html 永远
#      只引用已就位的哈希资产,部署窗口内也无 404;旧资产保留给长驻旧 index.html 的
#      标签页(2026-07-07 07:31 实测 --delete 造成过 404 白屏)。
#   2. GC:assets 下 mtime +14 天(=14 天未被任何构建重新 ship,rsync -a 保留构建时
#      间戳)删除,防无限膨胀。
#   3. restart + 版本握手 smoke:SPA 缓存与 sys.frontend_build 握手都要求 dist 变更后
#      重启 master(全量 WS 重连 → 客户端拿到新 build id → 安全点软刷新);线上 / 的
#      oc-build meta 必须等于本地构建值,fail-closed。
# 回滚:index.html 回滚 = checkout 旧源码重跑 --dist;旧资产 14 天窗口内一直在线。
deploy_dist() {
  echo "══ v5 dist deploy(前端生效面,蓝绿)on $KL_HOST ══"
  # MAJOR 3 + BLOCKER 4:rollout 进行中拒绝;解析 active slot(蓝绿 finalize 后可能 B)。
  assert_no_rollout_in_progress
  resolve_active_lane
  assert_bluegreen_layout "$ACTIVE_SRC"
  WITH_DIST=1   # 蓝绿:前端变更=建含新 dist 的完整 release + 原子翻转(同 deploy,一次重启)
  # 2026-07-26 审计 3:--dist 此前零补偿(smoke/handshake 失败 = set -e 裸退出,坏前端保持 live)。
  # 对称补偿的前提是**翻转前**钉死回退点,故 previous release 提前到任何 build/flip 之前捕获。
  local dist_previous_release=""
  dist_previous_release="$(bg_current_release "$ACTIVE_SRC")"
  [[ "$DRY" == 1 || -n "$dist_previous_release" ]] \
    || { echo "✗ --dist 无法解析当前 live release(无回退点),拒绝翻转" >&2; exit 1; }
  build_release || { echo "✗ build_release 失败,未激活(live 未改)" >&2; exit 1; }
  knowledge_planet_plugin_assert_release_compatible "$BUILT_RELEASE" "$BUILT_RELEASE" \
    || echo "⚠ --dist 目标的 Knowledge Planet 插件制品与 DB 已审批版本不一致:插件将 RUNTIME_UNAVAILABLE 直至验证晋升;--dist 不因此阻断(2026-07-17 纠偏)" >&2
  weibo_plugin_assert_release_compatible "$BUILT_RELEASE" "$BUILT_RELEASE" \
    || echo "⚠ --dist 目标的 Weibo 插件制品与 DB 已审批版本不一致:插件将 RUNTIME_UNAVAILABLE 直至验证晋升;--dist 不因此阻断" >&2
  prepare_live_baseline_safety || { echo "✗ live baseline 安全迁移失败,未激活新 release" >&2; exit 1; }
  # hotcfg 启用时同样走 tuple saga(master 源码翻转=extra_apply,单次重启)。纯前端变更下
  # bundle/release digest 不变 → 幂等复用零 churn;tuple env 不变 → 只是随本次重启一并生效。
  # R2-B1:--disable-* 同 deploy(),该轴不 build 但强制走 saga 写空值。
  local hc_bundle=0 hc_release=0 hc_any=0
  if hotcfg_bundle_axis_on; then hc_bundle=1; hc_any=1; fi
  if hotcfg_release_axis_on; then hc_release=1; hc_any=1; fi
  [[ "$DISABLE_BUNDLE_FLAG" == 1 || "$DISABLE_RELEASE_FLAG" == 1 ]] && hc_any=1
  if [[ "$hc_any" == 1 ]]; then
    if ! assert_direct_turn_timeline_pair "$dist_previous_release" "$BUILT_RELEASE" "runtime hotcfg dist activation"; then
      if [[ "$DISABLE_BUNDLE_FLAG" == 1 || "$DISABLE_RELEASE_FLAG" == 1 ]]; then
        echo "✗ 首次 direct timeline capability 升级不能与 hotcfg disable 轴变更合并；先完成普通单-master deploy。" >&2
        exit 1
      fi
      echo "  · 首次 direct timeline capability 升级改走普通单-master restart；runtime tuple 保持不变。"
      hc_bundle=0; hc_release=0; hc_any=0
    fi
  fi
  if [[ "$hc_any" == 1 ]]; then
    if [[ "$hc_bundle" == 1 ]]; then build_platform_bundle || { echo "✗ platform bundle 构建失败(live 未改)" >&2; exit 1; }; fi
    if [[ "$hc_release" == 1 ]]; then build_runtime_release || { echo "✗ runtime release 构建失败(live 未改)" >&2; exit 1; }; fi
    sync_assets_to_pool "$BUILT_RELEASE" || { echo "✗ assets 预同步失败(live 未改)" >&2; exit 1; }
  fi
  begin_planned_maintenance dist 0
  # RFC §1.2:dist 翻转前活体断言远端 lease(此刻 live 未改,失活即干净退出)。
  if ! assert_mutation_lease_alive "dist-flip"; then
    echo "✗ production-mutation lease 失活;跳过 maintenance cleanup，crash-stop(live 未改)" >&2
    exit 86
  fi
  if [[ "$hc_any" == 1 ]]; then
    activate_runtime_tuple || { echo "✗ tuple 激活失败(saga 已自动回滚)" >&2; exit 1; }
  else
    activate_release "$BUILT_RELEASE" || {
      end_planned_maintenance || true
      echo "✗ --dist release 激活失败(activate_release 已自恢复旧运行面)" >&2
      exit 1
    }
  fi
  # ── validation 链(与 deploy() 对称;审计 3)──────────────────────────────
  # --dist 走 build_release 构建的是整棵源码树 = 完整后端部署,不只前端;此前它既没有
  # 真 turn 硬门,失败也零补偿。现补齐:full smoke → 最小功能核(双引擎真 turn + J1-J5)
  # → dist 版本握手 → 公网/资产面,任一失败走 compensate_dist_activation 回旧 release。
  local dist_validation_failure=""
  if [[ "$DRY" != 1 ]] && ! smoke "$ACTIVE_PORT"; then
    dist_validation_failure="full master smoke failed"
  fi
  if [[ -z "$dist_validation_failure" && "$DRY" != 1 ]] \
    && ! minimum_functional_core dist "$BUILT_RELEASE" "$ACTIVE_PORT"; then
    dist_validation_failure="minimum functional core failed(双引擎真 turn / J1-J5 用户旅程)"
  fi
  if [[ -z "$dist_validation_failure" ]] && ! dist_handshake_smoke "$ACTIVE_PORT"; then
    dist_validation_failure="frontend build handshake failed"
  fi
  if [[ -z "$dist_validation_failure" && "$DRY" != 1 ]] && ! verify_public_surface dist; then
    dist_validation_failure="public/asset surface verification failed(Caddy 入口 slot 或 /assets|/admin.html 不可达)"
  fi
  if [[ -n "$dist_validation_failure" ]]; then
    echo "✗ --dist 强校验失败:$dist_validation_failure;开始对称补偿(回 $dist_previous_release)" >&2
    compensate_dist_activation "$BUILT_RELEASE" "$dist_previous_release" "$hc_any" \
      || { mark_deploy_recovery_required "--dist validation failed and activation compensation failed: $dist_validation_failure"; exit 1; }
    end_planned_maintenance || true
    mark_gate_waivers_revoked; cleanup_uncommitted_gate_waivers || true
    echo "✗ --dist 强校验失败；已确认回到旧 release,前端变更未生效" >&2
    exit 1
  fi
  end_planned_maintenance
  # dist(纯前端)是 UI 回归的最高发面(2026-07-18 附件事故即 --dist 上线),E2E 旅程门必跑。
  smoke_sourcemap_sealed || exit 1
  mark_gate_waivers_committed
  commercial_policy_finish || exit $?
  gc_releases
  [[ "$hc_any" == 1 ]] && gc_runtime_artifacts
  echo "✓ dist deploy 完成(release=$BUILT_RELEASE,slot=$ACTIVE_SLOT)。"
}

# --dist 的对称补偿(审计 3)。**复用**既有机制,不造第二套:hotcfg 面走 rollback_runtime_tuple
# 反向一步(与 knowledge_planet_compensate_setup_first 同形参),非 hotcfg 面走 activate_release
# 回旧 release(与 knowledge_planet_compensate_deploy 同一路径)。--dist 从不关插件执行门,
# 故 defer_plugin_open=1 + plugin_previous_exists=0,绝不在补偿里去碰插件 pin。
compensate_dist_activation() { # <candidate release> <previous release> <hotcfg:0|1>
  local candidate="$1" previous="$2" hotcfg="$3" failed=0
  require_mutation_lease_for_compensation "dist-activation-compensation" || exit 86
  [[ "$hotcfg" =~ ^[01]$ ]] || { echo "✗ dist compensation hotcfg 标志非法:$hotcfg" >&2; return 2; }
  [[ -n "$previous" ]] || { echo "✗ dist compensation 缺 previous release 回退点" >&2; return 2; }
  echo "── --dist 对称补偿:回到 $previous(hotcfg=$hotcfg)──"
  if [[ "$hotcfg" == 1 ]]; then
    if ! rollback_runtime_tuple 1 1 "$candidate" 0; then
      failed=1
    elif ! smoke "$ACTIVE_PORT"; then
      failed=1
    fi
  else
    if ! activate_release "$previous"; then
      failed=1
    elif ! smoke "$ACTIVE_PORT"; then
      failed=1
    fi
  fi
  [[ "$failed" == 0 ]] && echo "  ✓ --dist 补偿完成:旧 release 已回到 live 并通过 smoke"
  return "$failed"
}

# ───────────────────────── rollback ─────────────────────────
rollback() {
  echo "══ v5 rollback(蓝绿:symlink 回切,秒级)══"
  # MAJOR 3:rollout 进行中(canary/finalizing/aborting)拒绝 rollback——用 --abort/--finalize 收敛到 stable 再回滚。
  assert_no_rollout_in_progress
  # BLOCKER 4:解析 active slot(蓝绿 A→B finalize 后 active 可能是 B)→ 回滚操作 active slot 的 symlink/unit。
  resolve_active_lane
  cancel_slot_standby_stop_timer "$ACTIVE_SLOT" || true
  assert_bluegreen_layout "$ACTIVE_SRC"
  prepare_live_baseline_safety || { echo "✗ live baseline 安全迁移失败,拒绝 rollback" >&2; exit 1; }
  # hotcfg 启用 → tuple 感知回滚:master 源码 symlink 与 runtime tuple(env 四键+current)是同一
  # deploy 的一对孪生产物,必须从**同一条** history 记录一起翻回(M7:master 与 tuple 不再各取一源)。
  # R2-B1:两轴刚被 --disable(env 已空)时 enabled 判定全 0,但 history 有账 → 仍须走 tuple 感知
  # 路径才能"退回启用态";故入口判定并上 hotcfg_history_present。
  if hotcfg_bundle_enabled || hotcfg_release_enabled || hotcfg_history_present; then
    if [[ "$DRY" == 1 ]]; then
      echo "  [dry-run] hotcfg rollback(slot=$ACTIVE_SLOT):N=1 以 state.previous 为 master 权威(P3 master-only 则保留当前 tuple)→slot-aware saga+三态 state commit/reconcile"
      return 0
    fi
    local kp_rollback_helper kp_rollback_target storage_rollback_target storage_history_row
    kp_rollback_helper="$(bg_current_release "$ACTIVE_SRC")"
    if [[ "$ROLLBACK_N" == 1 ]]; then
      storage_rollback_target="${ACTIVE_STATE_PREVIOUS_RELEASE:-$ACTIVE_STATE_RELEASE}"
    else
      storage_history_row="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" "$((ROLLBACK_N + 1))")"
      storage_rollback_target="$(jq -r '.masterRelease // ""' <<<"$storage_history_row")"
    fi
    [[ -n "$storage_rollback_target" ]] || {
      echo "✗ tuple rollback 无法预解析 browser storage 目标，拒绝写 maintenance marker。" >&2
      exit 1
    }
    assert_web_storage_rollback_transition \
      "$ACTIVE_STATE_RELEASE" "${ACTIVE_STATE_PREVIOUS_RELEASE:-}" "$storage_rollback_target" \
      "tuple rollback preflight" || exit 1
    begin_planned_maintenance rollback 0
    if ! assert_mutation_lease_alive "rollback-tuple-flip"; then
      echo "✗ production-mutation lease 失活;跳过 maintenance cleanup，crash-stop(live 未改)" >&2
      exit 86
    fi
    rollback_runtime_tuple "$ROLLBACK_N" 1 "$kp_rollback_helper" \
      || { echo "✗ tuple 回滚失败(saga 已自动恢复现场)" >&2; exit 1; }
    kp_rollback_target="$(bg_current_release "$ACTIVE_SRC")"
    if [[ -z "$kp_rollback_target" ]] || ! ROLLBACK_LEGACY_BASELINE_OK=1 smoke "$ACTIVE_PORT"; then
      # F7:反向补偿(恢复回滚前 tuple)前 复核 lease;失活则 crash-stop。
      require_mutation_lease_for_compensation "rollback-compensation" || exit 86
      if rollback_runtime_tuple 1 1 "$kp_rollback_helper" && smoke "$ACTIVE_PORT"; then
        # 2026-07-17 纠偏:插件门恢复 best-effort(release 身份 → current 兜底),
        # 门恢复失败不推翻已成功的 source 反向补偿。
        knowledge_planet_plugin_open_gate_to_release "$kp_rollback_helper" "$kp_rollback_helper" \
          || knowledge_planet_plugin_open_gate_current "$kp_rollback_helper" \
          || mark_deploy_recovery_required "tuple rollback reverse compensation succeeded but Plugin gate restore failed"
        weibo_plugin_open_gate_to_release "$kp_rollback_helper" "$kp_rollback_helper" \
          || weibo_plugin_open_gate_current "$kp_rollback_helper" \
          || mark_deploy_recovery_required "tuple rollback reverse compensation succeeded but Weibo gate restore failed"
      else
        mark_deploy_recovery_required "tuple rollback full smoke failed and reverse compensation failed"
        exit 1
      fi
      end_planned_maintenance || true
      echo "✗ tuple rollback target full smoke 失败；已恢复原 source/账号版本" >&2
      exit 1
    fi
    if ! knowledge_planet_plugin_open_gate_to_release "$kp_rollback_helper" "$kp_rollback_target"; then
      # 2026-07-17 纠偏:回滚本体已成功,插件门开启失败不再反向推翻整个回滚
      # (昨日实测该反向补偿链条二次失败直接打进 manual-recovery)。兜底重开
      # 当前已审批版本;兜底也失败才标记人工恢复,回滚仍算成功。
      echo "⚠ Knowledge Planet release 身份门开启失败(目标可能早于插件审批),走 current-version 兜底,不推翻回滚" >&2
      require_mutation_lease_for_compensation "tuple-rollback-gate-recovery" || exit 86
      knowledge_planet_plugin_open_gate_current "$kp_rollback_helper" \
        || mark_deploy_recovery_required "tuple rollback succeeded but Plugin gate could not be reopened (current-version fallback also failed)"
    fi
    if ! weibo_plugin_open_gate_to_release "$kp_rollback_helper" "$kp_rollback_target"; then
      echo "⚠ Weibo release 身份门开启失败(目标可能早于插件审批),走 current-version 兜底,不推翻回滚" >&2
      require_mutation_lease_for_compensation "tuple-rollback-weibo-gate-recovery" || exit 86
      weibo_plugin_open_gate_current "$kp_rollback_helper" \
        || mark_deploy_recovery_required "tuple rollback succeeded but Weibo gate could not be reopened (current-version fallback also failed)"
    fi
    end_planned_maintenance
    echo "✓ rollback(tuple 感知,master+tuple 同条 history)完成。"
    smoke_turn_canary_advisory "$kp_rollback_target"   # C5:非阻断,失败不翻回
    return 0
  fi
  # 非 hotcfg:N=1 → deploy_state.previous_active_release(state 权威;蓝绿 slot-aware);
  #            .prev-release 文件仅作 A-slot 传统 lane 兼容兜底(state 未 seed 时)。N>1 → 按 mtime 第 N 个更老 release。
  local target live_master image_id runtime_release
  if [[ "$ROLLBACK_N" == 1 ]]; then
    if [[ "$DRY" == 1 ]]; then
      target="${DRY_DS_PREV_RELEASE:-$RELEASES_ROOT/rel-prev-dry}"
      echo "  · 回滚目标(dry;权威=deploy_state.previous_active_release)= $target"
    else
      target="$ACTIVE_STATE_PREVIOUS_RELEASE"
      if [[ -n "$target" ]]; then
        echo "  · 回滚目标(权威=deploy_state.previous_active_release,slot=$ACTIVE_SLOT)= $target"
      else
        # state 未 seed / previous 为空 → A-slot .prev-release 兼容兜底(B slot 无兜底:必须靠 state 权威)。
        if [[ "$ACTIVE_SLOT" == A ]]; then
          target="$(ssh "$KL_HOST" "cat '$RELEASES_ROOT/.prev-release' 2>/dev/null || true")"
          echo "  · deploy_state.previous_active_release 空 → A-slot .prev-release 兜底= ${target:-<无>}"
        else
          echo "✗ active slot=B 但 deploy_state.previous_active_release 为空,无回滚权威目标(B slot 无 .prev-release 兜底)。" >&2
          echo "  核查 deploy_state 或用 --rollback=N(N>1)按 mtime 选更老 release。" >&2
          exit 1
        fi
      fi
    fi
  else
    target="$(ssh "$KL_HOST" "ls -1dt '$RELEASES_ROOT'/rel-* 2>/dev/null | sed -n '$((ROLLBACK_N+1))p'")"
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] rollback(slot=$ACTIVE_SLOT)→ ${target:-<第$ROLLBACK_N个更老release>}"
    begin_planned_maintenance rollback 0
    activate_release "${target:-<dry>}"
    end_planned_maintenance
    return 0
  fi
  [[ -n "$target" ]] || { echo "✗ 找不到回滚目标(N=$ROLLBACK_N;previous_active_release/.prev-release 或第 N 个更老 release 不存在)" >&2; exit 1; }
  ssh "$KL_HOST" "test -d '$target'" || { echo "✗ 回滚目标目录不存在: $target" >&2; exit 1; }
  # This guard is deliberately independent of the finalized-tape DB query in
  # activate_release. If the live v2 master can still finish a concurrent turn,
  # a query returning false is stale before the later symlink switch.
  live_master="$(bg_current_release "$ACTIVE_SRC")"
  [[ -n "$live_master" ]] || { echo "✗ 显式回滚前无法解析当前 live master" >&2; exit 1; }
  assert_release_marker "$live_master" || exit 1
  assert_release_marker "$target" || exit 1
  image_id="$(remote_env_get OC_RUNTIME_IMAGE_ID)"
  runtime_release="$(remote_env_get OC_RUNTIME_RELEASE)"
  assert_lossless_explicit_rollback_target \
    "$live_master" "$target" "$image_id" "$runtime_release" || exit 1
  assert_web_storage_rollback_transition \
    "$live_master" "${ACTIVE_STATE_PREVIOUS_RELEASE:-}" "$target" "explicit rollback" || exit 1
  begin_planned_maintenance rollback 0
  if ! assert_mutation_lease_alive "rollback-flip"; then
    echo "✗ production-mutation lease 失活;跳过 maintenance cleanup，crash-stop(live 未改)" >&2
    exit 86
  fi
  # 2026-07-17 架构纠偏:插件括号 best-effort——回滚是紧急通道,插件侧失败只降级
  # (零接触/兜底重开当前已审批版本),永不阻断回滚本体。
  echo "── Knowledge Planet Plugin:回滚前关闭执行门并反向迁移账号/install(best-effort)──"
  local kp_rb_bracket=1 wb_rb_bracket=1
  if ! knowledge_planet_plugin_close_gate "$live_master"; then
    echo "⚠ Knowledge Planet 执行门关闭失败:插件零接触继续回滚(门保持现状,版本 pin 不迁移)" >&2
    kp_rb_bracket=0
  fi
  if [[ "$kp_rb_bracket" == 1 ]] && ! knowledge_planet_plugin_transition_to_release "$live_master" "$target"; then
    echo "⚠ Knowledge Planet 版本反向迁移失败(目标 release 可能早于插件审批):跳过迁移,兜底重开当前已审批版本后继续回滚" >&2
    require_mutation_lease_for_compensation "rollback-plugin-transition-recovery" || exit 86
    knowledge_planet_plugin_open_gate_current "$live_master" \
      || mark_deploy_recovery_required "rollback Plugin transition failed and current-version gate restore also failed"
    kp_rb_bracket=0
  fi
  echo "── Weibo Plugin:回滚前关闭执行门并反向迁移账号/install(best-effort)──"
  if ! weibo_plugin_close_gate "$live_master"; then
    echo "⚠ Weibo 执行门关闭失败:插件零接触继续回滚(门保持现状,版本 pin 不迁移)" >&2
    wb_rb_bracket=0
  fi
  if [[ "$wb_rb_bracket" == 1 ]] && ! weibo_plugin_transition_to_release "$live_master" "$target"; then
    echo "⚠ Weibo 版本反向迁移失败(目标 release 可能早于插件审批):跳过迁移,兜底重开当前已审批版本后继续回滚" >&2
    require_mutation_lease_for_compensation "rollback-weibo-transition-recovery" || exit 86
    weibo_plugin_open_gate_current "$live_master" \
      || mark_deploy_recovery_required "rollback Weibo transition failed and current-version gate restore also failed"
    wb_rb_bracket=0
  fi
  # activate_release 内 ds_commit_active_release 会把 previous_active_release←旧 active(=回滚前的 release)、
  # active_release←target 原子对调(BLOCKER 4:rollback 成功后 CAS 更新 active_release+previous 对调)。
  if ! activate_release "$target"; then
    # activate_release 已把 source 补偿回 live_master。插件补偿 best-effort:
    # 迁移过才迁回;兜底 current;只有兜底也失败才标记人工恢复。
    # F7:补偿前 复核 lease(非 hotcfg rollback 补偿入口,与其它补偿同类)。
    require_mutation_lease_for_compensation "rollback-compensation" || exit 86
    if [[ "$kp_rb_bracket" == 1 ]]; then
      knowledge_planet_plugin_transition_to_release "$live_master" "$live_master" \
        && knowledge_planet_plugin_open_gate_to_release "$live_master" "$live_master" \
        || knowledge_planet_plugin_open_gate_current "$live_master" \
        || mark_deploy_recovery_required "rollback source compensation succeeded but Knowledge Planet DB compensation failed"
    fi
    if [[ "$wb_rb_bracket" == 1 ]]; then
      weibo_plugin_transition_to_release "$live_master" "$live_master" \
        && weibo_plugin_open_gate_to_release "$live_master" "$live_master" \
        || weibo_plugin_open_gate_current "$live_master" \
        || mark_deploy_recovery_required "rollback source compensation succeeded but Weibo DB compensation failed"
    fi
    end_planned_maintenance || true
    exit 1
  fi
  if ! smoke "$ACTIVE_PORT"; then
    weibo_compensate_deploy "$live_master" "$live_master" 0 0 "" "$wb_rb_bracket" \
      || { mark_deploy_recovery_required "rollback target smoke failed and Weibo compensation failed"; exit 1; }
    knowledge_planet_compensate_deploy "$live_master" "$live_master" 0 0 "" "$kp_rb_bracket" \
      || { mark_deploy_recovery_required "rollback target smoke failed and source/Plugin compensation failed"; exit 1; }
    end_planned_maintenance || true
    echo "✗ rollback target full smoke 失败；已恢复原 source/账号版本" >&2
    exit 1
  fi
  if [[ "$kp_rb_bracket" == 1 ]] && ! knowledge_planet_plugin_open_gate_to_release "$live_master" "$target"; then
    # 2026-07-17 纠偏:回滚本体已成功,门开启失败不再反向推翻;兜底 current,
    # 兜底也失败才标记人工恢复,回滚仍算成功。
    echo "⚠ Knowledge Planet release 身份门开启失败(目标可能早于插件审批),走 current-version 兜底,不推翻回滚" >&2
    require_mutation_lease_for_compensation "rollback-gate-recovery" || exit 86
    knowledge_planet_plugin_open_gate_current "$live_master" \
      || mark_deploy_recovery_required "rollback succeeded but Plugin gate could not be reopened (current-version fallback also failed)"
  fi
  if [[ "$wb_rb_bracket" == 1 ]] && ! weibo_plugin_open_gate_to_release "$live_master" "$target"; then
    echo "⚠ Weibo release 身份门开启失败(目标可能早于插件审批),走 current-version 兜底,不推翻回滚" >&2
    require_mutation_lease_for_compensation "rollback-weibo-gate-recovery" || exit 86
    weibo_plugin_open_gate_current "$live_master" \
      || mark_deploy_recovery_required "rollback succeeded but Weibo gate could not be reopened (current-version fallback also failed)"
  fi
  end_planned_maintenance
  echo "✓ rollback 完成 → $target(slot=$ACTIVE_SLOT)。"
  smoke_turn_canary_advisory "$target"   # C5:非阻断,失败不翻回
}

# tuple 感知回滚：history v3 用 transitionKind+previousMasterRelease 区分 joint/master-only/
# tuple-only。tuple-only 只恢复上一 tuple，master/state 不动；master-only 用 state.previous+
# current tuple 对称反向；joint 恢复上一条同源 master+tuple。P3 finalize 未写 history 时由
# history.last.master!=active 识别为未记账 master-only。N>1 仅允许纯 joint 起点。
rollback_runtime_tuple() {
  local n="$1" defer_plugin_open="${2:-0}" helper_override="${3:-}"
  local plugin_previous_exists="${4:-1}"
  [[ "$plugin_previous_exists" =~ ^[01]$ ]] || {
    echo "✗ tuple rollback previous-plugin flag 非法:$plugin_previous_exists" >&2
    return 2
  }
  local nth prev last last_master last_kind last_previous last_schema image image_id release bundle master source_desc transition_kind state_commit=1
  nth=$((n+1))
  local flip_rev prev_src plugin_helper old_prev="" restart_cmd smoke_cmd extra_apply extra_revert prev_apply="" prev_revert=""
  prev_src="$(bg_current_release "$ACTIVE_SRC")"   # 当前 active slot master 源码
  plugin_helper="${helper_override:-$prev_src}"
  [[ -n "$prev_src" ]] || { echo "✗ tuple 回滚前无法解析 slot=$ACTIVE_SLOT 当前 release" >&2; return 1; }
  assert_release_marker "$prev_src" || {
    echo "✗ tuple 回滚前当前 master marker 无效:$prev_src" >&2; return 1;
  }
  [[ "$prev_src" == "$ACTIVE_STATE_RELEASE" ]] || {
    echo "✗ deploy_state.active_release=$ACTIVE_STATE_RELEASE 与 slot=$ACTIVE_SLOT symlink=$prev_src 不一致，拒绝回滚。" >&2
    return 1
  }
  last="$(hotcfg_rmt oc_hotcfg_history_last_committed "$OC_HOTCFG_HISTORY")"
  [[ -n "$last" ]] || { echo "✗ hotcfg history 无 committed tuple，无法安全回滚" >&2; return 1; }
  last_master="$(jq -r '.masterRelease // ""' <<<"$last")"
  last_kind="$(jq -r '.transitionKind // "joint"' <<<"$last")"
  last_previous="$(jq -r '.previousMasterRelease // ""' <<<"$last")"
  last_schema="$(jq -r '.schemaVer // 0' <<<"$last")"
  if [[ "$n" == 1 ]]; then
    if [[ "$last_master" != "$ACTIVE_STATE_RELEASE" ]]; then
      # P3 finalize 不写 tuple history：history 落后于 live master 即为未记账的 master-only 转换。
      master="$ACTIVE_STATE_PREVIOUS_RELEASE"
      [[ -n "$master" ]] || { echo "✗ P3 master-only 回滚缺 state.previous 权威目标" >&2; return 1; }
      prev="$(hotcfg_rmt oc_hotcfg_env_tuple_json "$V5_ENV" "$master")"
      [[ -n "$prev" ]] || { echo "✗ 无法读取当前 live tuple，拒绝 P3 master-only 回滚" >&2; return 1; }
      transition_kind="master-only"
      source_desc="unrecorded P3 master-only(state.previous + current tuple)"
    elif [[ "$last_kind" == tuple-only ]]; then
      # emergency 等只改 tuple 的事件：回到上一条 tuple，但 master/state 血缘完全不动。
      prev="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" 2)"
      [[ -n "$prev" ]] || { echo "✗ tuple-only history 缺上一条 tuple 可恢复" >&2; return 1; }
      master="$ACTIVE_STATE_RELEASE"
      state_commit=0
      transition_kind="tuple-only"
      source_desc="tuple-only history previous(master/state 不动)"
    elif [[ "$last_kind" == master-only ]]; then
      master="$ACTIVE_STATE_PREVIOUS_RELEASE"
      [[ -n "$master" && "$last_previous" == "$master" ]] || {
        echo "✗ master-only history 父 master 与 state.previous 不一致(history=$last_previous state=${master:-<empty>})" >&2
        return 1
      }
      prev="$(hotcfg_rmt oc_hotcfg_env_tuple_json "$V5_ENV" "$master")"
      [[ -n "$prev" ]] || { echo "✗ 无法读取当前 live tuple，拒绝 master-only 反向" >&2; return 1; }
      transition_kind="master-only"
      source_desc="recorded master-only(parent=$master,current tuple)"
    elif [[ "$last_kind" == joint ]]; then
      master="$ACTIVE_STATE_PREVIOUS_RELEASE"
      [[ -n "$master" ]] || { echo "✗ joint 回滚缺 state.previous 权威目标" >&2; return 1; }
      prev="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" 2)"
      [[ -n "$prev" ]] || { echo "✗ joint history 缺上一条 committed tuple" >&2; return 1; }
      if [[ "$last_schema" -ge 3 ]]; then
        # v3 的 parent 是当前 joint 事件真正的前一 master。中间若有未记账 P3 finalize，
        # 倒数第二条仍携带正确旧 tuple、但其 master 会更老；此时以 parent/state.previous
        # 作为 master 目标并保留该 tuple，而不是因 history 中没有 P3 节点而拒绝。
        [[ -n "$last_previous" && "$last_previous" == "$master" ]] || {
          echo "✗ joint history 父 master 与 state.previous 不一致(history=${last_previous:-<empty>} state=$master)" >&2
          return 1
        }
        transition_kind="joint"
        if [[ "$(jq -r '.masterRelease // ""' <<<"$prev")" == "$master" ]]; then
          source_desc="joint history previous(同条 master+tuple)"
        else
          source_desc="joint previous tuple + parent master(跨未记账 P3 master-only)"
        fi
      elif [[ "$(jq -r '.masterRelease // ""' <<<"$prev")" != "$master" ]]; then
        # v2 没有 transitionKind/parent；同 master 的旧 emergency 条目按 tuple-only 兼容恢复。
        if [[ "$(jq -r '.masterRelease // ""' <<<"$prev")" == "$ACTIVE_STATE_RELEASE" ]]; then
          master="$ACTIVE_STATE_RELEASE"; state_commit=0; transition_kind="tuple-only"
          source_desc="legacy-v2 inferred tuple-only"
        else
          echo "✗ joint history 上一 master 与 state.previous 不一致(history=$(jq -r '.masterRelease // ""' <<<"$prev") state=$master)" >&2
          return 1
        fi
      else
        transition_kind="joint"
        source_desc="joint history previous(同条 master+tuple)"
      fi
    else
      echo "✗ last transitionKind=$last_kind 不可作为 rollback 起点" >&2
      return 1
    fi
  else
    [[ "$last_schema" -ge 3 && "$last_master" == "$ACTIVE_STATE_RELEASE" && "$last_kind" == joint ]] || {
      echo "✗ N=$n 相对 history 回滚仅接受 v3 连续 joint 血缘：last(schema=$last_schema kind=$last_kind master=$last_master) active=$ACTIVE_STATE_RELEASE。请逐次 --rollback=1。" >&2
      return 1
    }
    # 逐边验证 result.previousMasterRelease == 下一条 result.masterRelease；任一 P3
    # 未记账 gap / tuple-only / master-only 都不能安全跨越，要求操作者逐次 N=1 收敛。
    local edge=1 edge_cur edge_next edge_parent edge_next_master
    while [[ "$edge" -le "$n" ]]; do
      edge_cur="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" "$edge")"
      edge_next="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" "$((edge+1))")"
      [[ -n "$edge_cur" && -n "$edge_next" ]] || {
        echo "✗ history 无倒数第 $((edge+1)) 条 committed tuple 可回滚(N=$n)" >&2; return 1; }
      [[ "$(jq -r '.schemaVer // 0' <<<"$edge_cur")" -ge 3 && "$(jq -r '.transitionKind // ""' <<<"$edge_cur")" == joint ]] || {
        echo "✗ N=$n 第 $edge 条边不是 v3 joint，拒绝跨轴/旧格式多步回滚" >&2; return 1; }
      edge_parent="$(jq -r '.previousMasterRelease // ""' <<<"$edge_cur")"
      edge_next_master="$(jq -r '.masterRelease // ""' <<<"$edge_next")"
      [[ -n "$edge_parent" && "$edge_parent" == "$edge_next_master" ]] || {
        echo "✗ N=$n 第 $edge 条 history 父链断裂(parent=${edge_parent:-<empty>} next=$edge_next_master)，请逐次 --rollback=1" >&2
        return 1
      }
      if [[ "$edge" == 1 && "$edge_parent" != "$ACTIVE_STATE_PREVIOUS_RELEASE" ]]; then
        echo "✗ N=$n 首边 parent=$edge_parent 与 state.previous=$ACTIVE_STATE_PREVIOUS_RELEASE 不一致" >&2
        return 1
      fi
      edge=$((edge+1))
    done
    prev="$edge_next"
    master="$(jq -r '.masterRelease // ""' <<<"$prev")"
    transition_kind="joint"
    source_desc="history nth=$nth"
  fi
  image="$(jq -r '.image' <<<"$prev")"; image_id="$(jq -r '.image_id' <<<"$prev")"
  release="$(jq -r '.release' <<<"$prev")"; bundle="$(jq -r '.bundle' <<<"$prev")"
  [[ -n "$master" ]] || master="$(jq -r '.masterRelease // ""' <<<"$prev")"
  [[ -n "$master" ]] || { echo "✗ 目标 history 记录缺 masterRelease 字段,无法对齐回滚 master 源码(旧格式 history?)" >&2; return 1; }
  ssh "$KL_HOST" "test -d '$master'" || { echo "✗ 目标 master release 目录不存在(可能已被 GC): $master" >&2; return 1; }
  assert_release_marker "$master" || return 1
  assert_release_required_migrations "$master" || return 1
  # History predecessors: two-question verify (own manifest, or legacy
  # fallback under --allow-legacy-manifest-missing / cutoff / one-cycle flag).
  verify_release_baseline_security "$master" || return 1
  assert_web_storage_rollback_transition \
    "$prev_src" "${ACTIVE_STATE_PREVIOUS_RELEASE:-}" "$master" \
    "tuple rollback exact target" || return 1
  # Current-capable/unknown → target reader+actual writer are proved without a
  # DB observation, before any history/state/env/symlink mutation. This closes
  # "floor query=false → concurrent first finalize → rollback".
  assert_lossless_explicit_rollback_target \
    "$prev_src" "$master" "$image_id" "$release" || return 1
  # 回滚同样过两个 capability 门(地板的核心场景就是"拒绝把旧版本翻回来")。
  # 容器 tuple(image/release)面在 saga 内由 lib 的 assert_tuple_viable ③ 覆盖。
  assert_release_capability_for_sessions_pg "$master"
  assert_lossless_turn_tape_floor "$master"
  assert_lossless_runtime_tuple_floor "$image_id" "$release"
  assert_model_authority_floor "$master"
  # R2-B1:是否翻 current 由**目标记录的 bundle 值**决定(逐字面恢复:目标空=当时该轴禁用 → 不翻;
  # 目标非空=当时启用 → 必翻回,即使当前 env 已被 --disable 清空)。不再看当前 enabled 态。
  flip_rev=""
  if [[ -n "$bundle" && "$bundle" == "$OC_HOTCFG_PLATFORM_ROOT"/bundles/* ]]; then
    flip_rev="${bundle##*/}"
  fi
  # M7c:只有 master 变更才维护 .prev-release；tuple-only 不碰 master 血缘。
  if [[ "$state_commit" == 1 && "$ACTIVE_SLOT" == A ]]; then
    old_prev="$(ssh "$KL_HOST" "cat '$RELEASES_ROOT/.prev-release' 2>/dev/null || true")"
    prev_apply="printf '%s\\n' '$prev_src' > '$RELEASES_ROOT/.prev-release.tmp' && mv -f '$RELEASES_ROOT/.prev-release.tmp' '$RELEASES_ROOT/.prev-release';"
    if [[ -n "$old_prev" ]]; then
      prev_revert="printf '%s\\n' '$old_prev' > '$RELEASES_ROOT/.prev-release.tmp' && mv -f '$RELEASES_ROOT/.prev-release.tmp' '$RELEASES_ROOT/.prev-release';"
    else
      prev_revert="rm -f '$RELEASES_ROOT/.prev-release';"
    fi
  fi
  restart_cmd="systemctl restart '$ACTIVE_UNIT'"
  smoke_cmd="$(hotcfg_core_smoke_cmd)"
  if [[ "$state_commit" == 1 ]]; then
    extra_apply="$prev_apply rm -f '$ACTIVE_SRC.hotlink'; ln -s '$master' '$ACTIVE_SRC.hotlink'; mv -T '$ACTIVE_SRC.hotlink' '$ACTIVE_SRC'"
    extra_revert="$prev_revert rm -f '$ACTIVE_SRC.hotlink'; ln -s '$prev_src' '$ACTIVE_SRC.hotlink'; mv -T '$ACTIVE_SRC.hotlink' '$ACTIVE_SRC'"
  else
    extra_apply=""; extra_revert=""
  fi
  sync_assets_to_pool "$master" || return 1
  HOTCFG_STATE_COMMIT_CMD=""; HOTCFG_STATE_REVERT_CMD=""
  [[ "$state_commit" == 1 ]] && build_hotcfg_state_hooks "$master"
  echo "  回滚计划($source_desc): image_id=$image_id release=${release:-<none>} bundle=${flip_rev:-<none>} master源码=$master"
  # 2026-07-17 架构纠偏:插件括号 best-effort 化——回滚是平台紧急通道,任何
  # 插件侧失败都不得阻断(运行时按内容 pin fail-closed,插件门状态不影响平台
  # 完整性;最坏情形=插件休眠,用 open_gate_current 兜底恢复已审批版本)。
  echo "── Knowledge Planet Plugin:tuple 回滚前关闭执行门并反向迁移账号/install(best-effort)──"
  local kp_plugin_bracket=1 wb_plugin_bracket=1
  if ! knowledge_planet_plugin_close_gate "$plugin_helper"; then
    echo "⚠ Knowledge Planet 执行门关闭失败:插件零接触继续回滚(门保持现状,版本 pin 不迁移)" >&2
    kp_plugin_bracket=0
  fi
  if [[ "$kp_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
    if ! knowledge_planet_plugin_transition_to_release "$plugin_helper" "$master"; then
      echo "⚠ Knowledge Planet 版本反向迁移失败(目标 release 可能早于插件审批):跳过迁移,兜底重开当前已审批版本后继续回滚" >&2
      require_mutation_lease_for_compensation "tuple-rollback-plugin-transition-recovery" || exit 86
      knowledge_planet_plugin_open_gate_current "$plugin_helper" \
        || mark_deploy_recovery_required "tuple rollback Plugin transition failed and current-version gate restore also failed"
      kp_plugin_bracket=0
    fi
  fi
  echo "── Weibo Plugin:tuple 回滚前关闭执行门并反向迁移账号/install(best-effort)──"
  if ! weibo_plugin_close_gate "$plugin_helper"; then
    echo "⚠ Weibo 执行门关闭失败:插件零接触继续回滚(门保持现状,版本 pin 不迁移)" >&2
    wb_plugin_bracket=0
  fi
  if [[ "$wb_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
    if ! weibo_plugin_transition_to_release "$plugin_helper" "$master"; then
      echo "⚠ Weibo 版本反向迁移失败(目标 release 可能早于插件审批):跳过迁移,兜底重开当前已审批版本后继续回滚" >&2
      require_mutation_lease_for_compensation "tuple-rollback-weibo-transition-recovery" || exit 86
      weibo_plugin_open_gate_current "$plugin_helper" \
        || mark_deploy_recovery_required "tuple rollback Weibo transition failed and current-version gate restore also failed"
      wb_plugin_bracket=0
    fi
  fi
  if ! prepare_direct_turn_timeline_activation "$master" "$prev_src"; then
    if [[ "$kp_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
      require_mutation_lease_for_compensation "tuple-rollback-timeline-compensation" || exit 86
      knowledge_planet_plugin_transition_to_release "$plugin_helper" "$prev_src" \
        && knowledge_planet_plugin_open_gate_to_release "$plugin_helper" "$prev_src" \
        || knowledge_planet_plugin_open_gate_current "$plugin_helper" \
        || mark_deploy_recovery_required "master capability floor rejected tuple rollback and Plugin DB compensation failed"
    fi
    if [[ "$wb_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
      require_mutation_lease_for_compensation "tuple-rollback-weibo-timeline-compensation" || exit 86
      weibo_plugin_transition_to_release "$plugin_helper" "$prev_src" \
        && weibo_plugin_open_gate_to_release "$plugin_helper" "$prev_src" \
        || weibo_plugin_open_gate_current "$plugin_helper" \
        || mark_deploy_recovery_required "master capability floor rejected tuple rollback and Weibo DB compensation failed"
    fi
    return 1
  fi
  # 新 committed 条目 masterRelease=$master(=回滚到的 master),last committed 恒=live。
  # 末参 prev_master(R2-B2)仅供首启 pre-state;回滚时 history 必已有 committed 条目,不会触发。
  if ! hotcfg_rmt oc_hotcfg_activate_saga \
    "$V5_ENV" "$OC_HOTCFG_PLATFORM_ROOT" "$flip_rev" "$OC_HOTCFG_HISTORY" \
    "$image" "$image_id" "$release" "$bundle" \
    "$restart_cmd" "$smoke_cmd" "$extra_apply" "$extra_revert" "$master" "$prev_src" \
      "$HOTCFG_STATE_COMMIT_CMD" "$HOTCFG_STATE_REVERT_CMD" "$DEPLOY_RECOVERY_MARKER" "$transition_kind"; then
    require_mutation_lease_for_compensation "tuple-rollback-saga-compensation" || exit 86
    if [[ "$kp_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
      knowledge_planet_plugin_transition_to_release "$plugin_helper" "$prev_src" \
        && knowledge_planet_plugin_open_gate_to_release "$plugin_helper" "$prev_src" \
        || {
          # 2026-07-17 实测:release 身份的 open 在此处失败曾直接打 manual-recovery。
          # 兜底恢复当前已审批版本;兜底也失败才升级为人工恢复态。
          echo "⚠ Knowledge Planet release 身份门恢复失败,走 current-version 兜底" >&2
          knowledge_planet_plugin_open_gate_current "$plugin_helper" \
            || mark_deploy_recovery_required "tuple rollback saga compensated source but Plugin DB compensation failed"
        }
    elif [[ "$kp_plugin_bracket" == 1 ]]; then
      knowledge_planet_plugin_close_gate "$plugin_helper" \
        || mark_deploy_recovery_required "tuple rollback saga failed and first-publication Plugin gate state is unknown"
    fi
    if [[ "$wb_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
      weibo_plugin_transition_to_release "$plugin_helper" "$prev_src" \
        && weibo_plugin_open_gate_to_release "$plugin_helper" "$prev_src" \
        || {
          echo "⚠ Weibo release 身份门恢复失败,走 current-version 兜底" >&2
          weibo_plugin_open_gate_current "$plugin_helper" \
            || mark_deploy_recovery_required "tuple rollback saga compensated source but Weibo DB compensation failed"
        }
    elif [[ "$wb_plugin_bracket" == 1 ]]; then
      weibo_plugin_close_gate "$plugin_helper" \
        || mark_deploy_recovery_required "tuple rollback saga failed and first-publication Weibo gate state is unknown"
    fi
    return 1
  fi
  if [[ "$defer_plugin_open" != 1 && "$kp_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
    knowledge_planet_plugin_open_gate_to_release "$plugin_helper" "$master" \
      || {
        echo "⚠ Knowledge Planet release 身份门开启失败(目标可能早于插件审批),走 current-version 兜底,不阻断回滚" >&2
        require_mutation_lease_for_compensation "tuple-rollback-target-gate-recovery" || exit 86
        knowledge_planet_plugin_open_gate_current "$plugin_helper" \
          || mark_deploy_recovery_required "tuple rollback target active but Plugin gate failed to open (current-version fallback also failed)"
      }
  fi
  if [[ "$defer_plugin_open" != 1 && "$wb_plugin_bracket" == 1 && "$plugin_previous_exists" == 1 ]]; then
    weibo_plugin_open_gate_to_release "$plugin_helper" "$master" \
      || {
        echo "⚠ Weibo release 身份门开启失败(目标可能早于插件审批),走 current-version 兜底,不阻断回滚" >&2
        require_mutation_lease_for_compensation "tuple-rollback-weibo-target-gate-recovery" || exit 86
        weibo_plugin_open_gate_current "$plugin_helper" \
          || mark_deploy_recovery_required "tuple rollback target active but Weibo gate failed to open (current-version fallback also failed)"
      }
  fi
  if [[ "$state_commit" == 1 ]]; then
    ACTIVE_STATE_PREVIOUS_RELEASE="$ACTIVE_STATE_RELEASE"
    ACTIVE_STATE_RELEASE="$master"
    ACTIVE_STATE_LOCK_VERSION=$((ACTIVE_STATE_LOCK_VERSION + 1))
  fi
}

