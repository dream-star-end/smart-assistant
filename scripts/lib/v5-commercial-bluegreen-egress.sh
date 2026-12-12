# shellcheck shell=bash
# v5-commercial-bluegreen-egress.sh — Commercial dual-slot graceful cutover with --egress.
#
# Reuses existing OCV5-391 egress blue-green slots (openclaude-v5-egress@{A,B}.socket/.service,
# SO_REUSEPORT on 172.31.0.1:18892) and durable PG `release_egress_transitions` handoff so
# ordinary commercial deploys carrying `--egress` can skip the site-wide zero-dispatch idle wait
# whenever both master and egress are in clean dual-slot state.
#
# Sourced by scripts/lib/v5-commercial-bluegreen-stage.sh (not executed directly).

COMMERCIAL_EGRESS_DUAL_SLOT_CUR=""
COMMERCIAL_EGRESS_DUAL_SLOT_IDLE=""

# Fail-closed gate for allowing `--egress` on ordinary dual-slot graceful cutover:
# 1) Exact egress predecessor pinned & marker-verified.
# 2) Remote egress is currently serving on openclaude-v5-egress@{A,B}.service (NEVER legacy single unit),
#    with cwd matching pinned predecessor.
# 3) Opposite egress slot is idle (inactive/failed/unknown, not active/activating/deactivating),
#    legacy unit is inactive/failed/unknown, tcp_migrate_req=1, and both target + predecessor
#    releases carry full slot templates so forward flip and rollback flip are both zero-downtime.
# 4) PG `release_egress_transitions` exists and has 0 unresolved testing/ready rows.
commercial_assert_egress_dual_slot_ready() { # <target_release> <egress_prev_release>
  local target_rel="$1" egress_prev="${2:-}"
  COMMERCIAL_EGRESS_DUAL_SLOT_CUR=""
  COMMERCIAL_EGRESS_DUAL_SLOT_IDLE=""
  if [[ "$DRY" == 1 ]]; then
    COMMERCIAL_EGRESS_DUAL_SLOT_CUR="A"
    COMMERCIAL_EGRESS_DUAL_SLOT_IDLE="B"
    return 0
  fi
  if [[ -z "$egress_prev" ]]; then
    echo "  · --egress 双槽准入失败:缺少已钉住的旧 egress predecessor → fail-closed 回退单槽强空窗"
    return 1
  fi
  if ! assert_release_marker "$egress_prev" egress >/dev/null 2>&1; then
    echo "  · --egress 双槽准入失败:旧 egress predecessor marker 不完整($egress_prev)→ fail-closed 回退单槽强空窗"
    return 1
  fi
  local active_line="" active_unit="" active_pid="" active_cwd="" cur_slot="" idle_slot=""
  active_line="$(egress_slots_remote active 2>/dev/null | head -n 1 || true)"
  read -r active_unit active_pid active_cwd <<<"$active_line"
  case "$active_unit" in
    openclaude-v5-egress@A.service) cur_slot="A"; idle_slot="B" ;;
    openclaude-v5-egress@B.service) cur_slot="B"; idle_slot="A" ;;
    *)
      echo "  · --egress 双槽准入失败:当前 egress 非 A/B 双槽运行态(unit=${active_unit:-<none>})→ fail-closed 回退单槽强空窗"
      return 1
      ;;
  esac
  if [[ ! "$active_pid" =~ ^[1-9][0-9]*$ || "$active_cwd" != "$egress_prev" ]]; then
    echo "  · --egress 双槽准入失败:当前 egress cwd 漂移或 PID 非法(expected=$egress_prev actual=${active_cwd:-<none>} pid=${active_pid:-<none>})→ fail-closed 回退单槽强空窗"
    return 1
  fi

  local probe_b64="" probe_out=""
  probe_b64="$(jq -cn \
    --arg target "$target_rel" \
    --arg prev "$egress_prev" \
    --arg idle "$idle_slot" \
    --arg legacy "$V5_EGRESS_UNIT" \
    --arg tpl "$V5_EGRESS_SLOT_SERVICE_TPL" \
    '{target:$target,prev:$prev,idle:$idle,legacy:$legacy,tpl:$tpl}' | base64 -w0)"
  if ! probe_out="$(timeout --signal=KILL 15s ssh "$KL_HOST" "bash -s -- $probe_b64" <<'REMOTE' 2>/dev/null
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
target="$(jq -r '.target' <<<"$req")"
prev="$(jq -r '.prev' <<<"$req")"
idle="$(jq -r '.idle' <<<"$req")"
legacy="$(jq -r '.legacy' <<<"$req")"
tpl="$(jq -r '.tpl' <<<"$req")"
sock_tpl="${tpl%.service}.socket"
idle_st="$(systemctl is-active "openclaude-v5-egress@${idle}.service" 2>/dev/null || true)"
legacy_st="$(systemctl is-active "$legacy" 2>/dev/null || true)"
[[ "$idle_st" =~ ^(inactive|failed|unknown)$ ]] || { echo "IDLE_BUSY:${idle_st:-empty}"; exit 0; }
[[ "$legacy_st" =~ ^(inactive|failed|unknown)$ ]] || { echo "LEGACY_BUSY:${legacy_st:-empty}"; exit 0; }
for f in "$legacy" "$tpl" "$sock_tpl" "99-openclaude-v5-egress.sysctl.conf"; do
  [[ -f "$target/deploy/v5/$f" ]] || { echo "TARGET_MISSING:$f"; exit 0; }
done
for f in "$legacy" "$tpl" "$sock_tpl" "99-openclaude-v5-egress.sysctl.conf"; do
  [[ -f "$prev/deploy/v5/$f" ]] || { echo "PREV_MISSING:$f"; exit 0; }
done
[[ "$(sysctl -n net.ipv4.tcp_migrate_req 2>/dev/null || echo 0)" == 1 ]] || { echo "NO_TCP_MIGRATE"; exit 0; }
echo "OK"
REMOTE
  )"; then
    echo "  · --egress 双槽准入失败:远端双槽状态探测 SSH 失败 → fail-closed 回退单槽强空窗"
    return 1
  fi
  if [[ "$probe_out" != "OK" ]]; then
    echo "  · --egress 双槽准入失败:远端前提不满足(${probe_out:-<empty>})→ fail-closed 回退单槽强空窗"
    return 1
  fi

  local tbl="" dirty_cnt=""
  tbl="$(ds_exec <<<"SELECT coalesce(to_regclass('public.release_egress_transitions')::text, '');" 2>/dev/null)" || {
    echo "  · --egress 双槽准入失败:查询 PG release_egress_transitions 表存在性失败 → fail-closed 回退单槽强空窗"
    return 1
  }
  if [[ -z "${tbl//[[:space:]]/}" ]]; then
    echo "  · --egress 双槽准入失败:PG 缺少 release_egress_transitions 表 → fail-closed 回退单槽强空窗"
    return 1
  fi
  dirty_cnt="$(ds_exec <<<"SELECT count(*)::int FROM release_egress_transitions WHERE status IN ('testing','ready');" 2>/dev/null)" || {
    echo "  · --egress 双槽准入失败:查询 PG release_egress_transitions 活跃过渡行失败 → fail-closed 回退单槽强空窗"
    return 1
  }
  if [[ ! "$dirty_cnt" =~ ^[0-9]+$ ]] || (( dirty_cnt > 0 )); then
    echo "  · --egress 双槽准入失败:PG release_egress_transitions 存在未收敛行(count=${dirty_cnt:-<invalid>})→ fail-closed 回退单槽强空窗"
    return 1
  fi

  COMMERCIAL_EGRESS_DUAL_SLOT_CUR="$cur_slot"
  COMMERCIAL_EGRESS_DUAL_SLOT_IDLE="$idle_slot"
  return 0
}

# Durable handoff intent written right before entering `phase='finalizing'`.
# - If finalize aborts, existing `abort_continue` marks this row `rolled_back`.
# - If deploy crashes mid-finalize or right after commit stable, existing `--recover` runs
#   `finalize_ready_egress_transition` to complete the egress flip automatically.
register_dual_slot_ready_egress_transition() { # <target_release> <generation> <egress_prev_release>
  local reldir="$1" generation="$2" egress_prev="$3" inserted=""
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 登记 durable release_egress_transitions(release=$reldir, gen=$generation, prev=$egress_prev, status=ready)"
    return 0
  fi
  [[ -n "$reldir" && -n "$egress_prev" && "$generation" =~ ^[1-9][0-9]*$ ]] || {
    echo "✗ register_dual_slot_ready_egress_transition 参数非法(reldir=${reldir:-<empty>} gen=${generation:-<empty>} prev=${egress_prev:-<empty>})" >&2
    return 1
  }
  inserted="$(ds_exec <<SQL
WITH ins AS (
  INSERT INTO release_egress_transitions(release_id, generation, predecessor_release, status, ready_at)
  VALUES ('$(ds_lit "$reldir")', $generation, '$(ds_lit "$egress_prev")', 'ready', NOW())
  RETURNING 1
)
SELECT count(*) FROM ins;
SQL
  )" || return 1
  [[ "$inserted" == 1 ]] || {
    echo "✗ 登记 release_egress_transitions(ready) 未命中(count=${inserted:-<empty>})" >&2
    return 1
  }
  echo "  ✓ 已登记 durable egress handoff(status=ready, gen=$generation, target=$reldir, prev=$egress_prev)"
}

# Post-stable single forward egress blue-green flip + joint validation + symmetric rollback.
# Runs after `finalize_run_steps` has committed `phase='stable'` and `resolve_active_lane` has
# refreshed `ACTIVE_SLOT`/`ACTIVE_PORT` to the new master slot.
deploy_dual_slot_activate_egress_or_rollback() { # <target_release> <egress_prev_release> <generation>
  local reldir="$1" egress_prev="$2" generation="$3"
  local egress_switched=0 validation_failure="" cas_cnt=""
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 双槽 master commit stable 后单次正向翻转 egress($egress_prev → $reldir)并执行联合 smoke/功能核/公网面校验"
    activate_egress_release "$reldir" "$egress_prev" || return $?
    return 0
  fi
  if ! assert_mutation_lease_alive "deploy-dual-slot-egress-flip"; then
    echo "✗ production-mutation lease 失活(双槽 egress 翻转前)；保留 ready 过渡行供 --recover 补切，crash-stop" >&2
    exit 86
  fi
  echo "── 双槽 master 已 stable：单次正向翻转 openclaude-v5-egress(${COMMERCIAL_EGRESS_DUAL_SLOT_CUR:-active} → ${COMMERCIAL_EGRESS_DUAL_SLOT_IDLE:-idle}, 零中断排空旧槽)──"
  if activate_egress_release "$reldir" "$egress_prev"; then
    egress_switched=1
  else
    local egress_rc=$?
    case "$egress_rc" in 78|79|86) exit "$egress_rc" ;; esac
    validation_failure="egress dual-slot activation failed"
  fi
  if [[ -z "$validation_failure" ]]; then
    cas_cnt="$(ds_exec <<SQL 2>/dev/null || true
WITH changed AS (
  UPDATE release_egress_transitions
     SET status='active', activated_at=NOW()
   WHERE release_id='$(ds_lit "$reldir")' AND generation=$generation AND status='ready'
   RETURNING 1
)
SELECT count(*) FROM changed;
SQL
    )"
    if [[ "$cas_cnt" != 1 ]]; then
      validation_failure="egress activation evidence CAS failed"
    fi
  fi
  if [[ -z "$validation_failure" ]] && ! smoke "$ACTIVE_PORT"; then
    validation_failure="post-egress master+egress full smoke failed"
  fi
  if [[ -z "$validation_failure" ]] && ! minimum_functional_core deploy "$reldir" "$ACTIVE_PORT"; then
    validation_failure="post-egress master+egress minimum functional core failed"
  fi
  if [[ -z "$validation_failure" ]] && ! verify_public_surface deploy; then
    validation_failure="post-egress public/asset surface verification failed"
  fi
  if [[ -z "$validation_failure" ]]; then
    echo "  ✓ 双槽 master + egress 联合激活与验证全部通过(release=$reldir, slot=$ACTIVE_SLOT)"
    return 0
  fi

  echo "✗ $validation_failure；开始双槽 master+egress 对称回滚(先恢复健康旧 egress，再公式 rollback master)" >&2
  require_mutation_lease_for_compensation "deploy-dual-slot-egress-compensation" || exit 86
  # 先释放本次 deploy 的 schema=2 maintenance marker，避免官方 rollback() 内的 begin_planned_maintenance 报 CONFLICT exit 20。
  end_planned_maintenance || true
  local egress_restored=1
  if [[ "$egress_switched" == 1 ]]; then
    if ! activate_egress_release "$egress_prev" "$reldir"; then
      egress_restored=0
      mark_deploy_recovery_required "dual-slot egress compensation failed to restore predecessor($egress_prev) after: $validation_failure"
    fi
  else
    local cur_egress_cwd=""
    cur_egress_cwd="$(egress_running_cwd 2>/dev/null || true)"
    if [[ "$cur_egress_cwd" != "$egress_prev" ]]; then
      egress_restored=0
      mark_deploy_recovery_required "dual-slot egress activation failed and predecessor($egress_prev) not confirmed(actual=${cur_egress_cwd:-<none>})"
    fi
  fi
  local master_rolled_back=1
  if ! ( ROLLBACK_N=1 rollback ); then
    master_rolled_back=0
    mark_deploy_recovery_required "dual-slot post-egress validation failed and master rollback failed: $validation_failure"
  fi
  if [[ "$egress_restored" == 1 && "$master_rolled_back" == 1 ]]; then
    ds_exec <<SQL >/dev/null || mark_deploy_recovery_required "dual-slot egress rollback status update failed(gen=$generation)"
UPDATE release_egress_transitions
   SET status='rolled_back', activated_at=NULL
 WHERE release_id='$(ds_lit "$reldir")' AND generation=$generation AND status IN ('ready','active');
SQL
  fi
  exit 1
}
