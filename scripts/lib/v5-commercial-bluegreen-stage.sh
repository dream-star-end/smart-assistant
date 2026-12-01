# shellcheck shell=bash
# v5-commercial-bluegreen-stage.sh — P2-A commercial true blue-green staged cutover,
# private control-port fence/readiness/drain-ws/refresh-desired, hot standby timer,
# orphan gate-waiver lifecycle cleanup, and upstream 429/quota fallback helpers (OCV5-963).
#
# Sourced by scripts/deploy-v5.sh (not executed directly).

print_deploy_usage() {
  cat <<'USAGE'
用法: scripts/deploy-v5.sh [选项]

L0/L1 真蓝绿分级切流:
  --stage=prewarm                L0 预热:构建 + 空闲槽启动 + /healthz + 最小功能核(对在线槽零中断),
                                 通过后停在 phase=canary,step=10(READY),cohort_percent=0 并输出 CANDIDATE_READY
  --stage=cutover                L1 切流:旧槽 cutover-fence → cutover-readiness 优雅排空 →
                                 Caddy 原子切流(同步 preview-host 端口) → desired CAS + refresh-desired + 四门槛 → 热备/stable
  --keep-old-standby-sec=<N>     L1 切流后旧槽热备秒数(cutover 默认 900 即 15 分钟;传 0 立即停旧槽;legacy --finalize 默认 0)

常规与队列/灰度选项:
  --with-dist                    同时构建/复用前端 dist
  --egress                       同步构建并切换 openclaude-v5-egress
  --canary[=<rel>]               启动双 master canary(等价 L0 底座)
  --promote=<0..100>             调整 canary cohort 灰度比例
  --finalize                     收敛 canary 至 stable(兼容旧手工/单测语义,默认立即停旧槽)
  --drain-ws                     切流后调用旧槽 POST /internal/v5/drain-ws(带 x-oc-egress-secret)
  --abort                        回退 canary/finalizing 至旧 active 槽
  --recover                      按 (phase, transition_step) 恢复中断状态
  --rollback[=1..5]              回切历史 release
  --smoke                        仅执行只读健康与隔离 smoke
  --dry-run                      演练模式,不修改远端状态
  --help, -h                     显示本帮助信息
USAGE
}

# ── 孤儿 .gate-waivers/* 生命周期管理 ──────────────────────────────────────────

# 切流真正提交成功时置位，保留本次声明的 waiver marker(供下次普通发布还债)。
mark_gate_waivers_committed() {
  WAIVER_COMMITTED=1
  if [[ -n "${WAIVER_COMMITTED_FILE:-}" ]]; then
    : > "$WAIVER_COMMITTED_FILE" 2>/dev/null || true
  fi
}

# 记录本次新写入的 waiver key(供未提交失败/回滚/abort 精准清理)。
track_newly_written_gate_waiver() { # <key> <write_status>
  local key="$1" write_status="$2" existing_k found_k=0
  if [[ "$write_status" == "NEW" && -n "${MUTATION_DEPLOY_ID:-}" && "$MUTATION_DEPLOY_ID" != "<none>" ]]; then
    for existing_k in "${DECLARED_WAIVER_KEYS[@]}"; do
      [[ "$existing_k" == "$key" ]] && { found_k=1; break; }
    done
    [[ "$found_k" == 1 ]] || DECLARED_WAIVER_KEYS+=("$key")
    if [[ -n "${WAIVER_TRACK_FILE:-}" ]]; then
      printf '%s\n' "$key" >> "$WAIVER_TRACK_FILE" 2>/dev/null || true
    fi
  fi
}

# 孤儿 .gate-waivers/* 精准清理:仅当本次未提交(WAIVER_COMMITTED!=1)时，按 exact deploy_id==$MUTATION_DEPLOY_ID
# 删除本次新写入的 marker，绝不误删历史未还旧债或其它 deploy_id 的文件。
cleanup_uncommitted_gate_waivers() {
  [[ "$DRY" == 1 ]] && return 0
  if [[ "${WAIVER_COMMITTED:-0}" == 1 ]]; then
    return 0
  fi
  if [[ -n "${WAIVER_COMMITTED_FILE:-}" && -f "$WAIVER_COMMITTED_FILE" ]]; then
    WAIVER_COMMITTED=1
    return 0
  fi
  local deploy_id="${MUTATION_DEPLOY_ID:-}"
  [[ -n "$deploy_id" && "$deploy_id" != "<none>" ]] || return 0
  local -a keys=()
  local k
  for k in "${DECLARED_WAIVER_KEYS[@]}"; do
    [[ -n "$k" ]] && keys+=("$k")
  done
  if [[ -n "${WAIVER_TRACK_FILE:-}" && -f "$WAIVER_TRACK_FILE" ]]; then
    while IFS= read -r k; do
      [[ -n "$k" ]] || continue
      local seen=0 ek
      for ek in "${keys[@]}"; do [[ "$ek" == "$k" ]] && { seen=1; break; }; done
      [[ "$seen" == 1 ]] || keys+=("$k")
    done < "$WAIVER_TRACK_FILE"
  fi
  [[ "${#keys[@]}" -gt 0 ]] || return 0
  for k in "${keys[@]}"; do
    local res=""
    res="$(ssh "$KL_HOST" bash -s -- "$GATE_WAIVER_DIR" "$k" "$deploy_id" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
dir="$1"; key="$2"; expected_id="$3"; marker="$dir/$key"
if [[ ! -f "$marker" ]]; then
  echo ABSENT
  exit 0
fi
matched=0
if grep -qxF "deploy_id=${expected_id}" "$marker" 2>/dev/null; then
  matched=1
elif command -v jq >/dev/null 2>&1 && jq -e --arg id "$expected_id" 'type == "object" and .deploy_id == $id' "$marker" >/dev/null 2>&1; then
  matched=1
fi
if [[ "$matched" == 1 ]]; then
  rm -f "$marker"
  echo DELETED
else
  echo PRESERVED
fi
REMOTE
    )"
    case "$res" in
      DELETED)
        echo "  ✓ 已清理本次未提交的孤儿门禁豁免 marker:key=$k(deploy_id=$deploy_id)" >&2
        ;;
      PRESERVED)
        echo "  · 保留非本次 deploy_id 的历史门禁豁免 marker:key=$k(expected=$deploy_id)" >&2
        ;;
    esac
  done
  DECLARED_WAIVER_KEYS=()
  return 0
}

# ── 外部 429/配额耗尽脆弱渠道解耦 ─────────────────────────────────────────────

# 返回 0 = 本批 diff 触碰了该渠道源码，或 git 证据不足(fail-closed 视为触碰，禁止降级)；
# 返回 1 = git diff 明确证明本批未触碰该渠道源码(允许软告警降级健康主模型，不落阻断 waiver)。
v5_channel_source_touched_in_diff() { # <channel>
  local channel="$1" repo="${REPO_ROOT:-.}" base="${OC_V5_DIFF_BASE_COMMIT:-}" target="${OC_V5_DIFF_TARGET_COMMIT:-HEAD}"
  local pattern="" changed="" worktree_changed="" cached_changed="" all_changed=""
  case "$channel" in
    grok)
      pattern='(^|/)packages/[^[:space:]]*grok|(^|/)src/[^[:space:]]*grok|(^|/)(providers|adapters|engines)/[^[:space:]]*grok'
      ;;
    *)
      return 0
      ;;
  esac
  git -C "$repo" rev-parse --verify "$target" >/dev/null 2>&1 || return 0
  if [[ -z "$base" ]]; then
    if [[ -n "${ACTIVE_RELEASE_SOURCE_COMMIT:-}" ]] \
      && git -C "$repo" rev-parse --verify "${ACTIVE_RELEASE_SOURCE_COMMIT}^{commit}" >/dev/null 2>&1; then
      base="$ACTIVE_RELEASE_SOURCE_COMMIT"
    elif git -C "$repo" rev-parse --verify "${target}~1" >/dev/null 2>&1; then
      base="${target}~1"
    else
      return 0
    fi
  else
    git -C "$repo" rev-parse --verify "${base}^{commit}" >/dev/null 2>&1 || return 0
  fi
  changed="$(git -C "$repo" diff --name-only "${base}..${target}" 2>/dev/null)" || return 0
  worktree_changed="$(git -C "$repo" diff --name-only "$target" 2>/dev/null)" || return 0
  cached_changed="$(git -C "$repo" diff --cached --name-only 2>/dev/null)" || return 0
  all_changed="$(printf '%s\n%s\n%s\n' "$changed" "$worktree_changed" "$cached_changed" | sed '/^$/d')"
  [[ -n "$all_changed" ]] || return 1
  if printf '%s\n' "$all_changed" | grep -Eiq "$pattern"; then
    return 0
  fi
  return 1
}

v5_handle_smoke_turn_quota_fallback() { # <model> <lane> <release> <port>
  local model="$1" lane="$2" release="$3" port="$4"
  if [[ "$model" == grok-build && "$VALIDATION_PROFILE" == normal ]] \
    && ! v5_channel_source_touched_in_diff grok; then
    SMOKE_TURN_QUOTA_FALLBACK_MODEL="deepseek-v4-flash"
    SMOKE_TURN_QUOTA_FALLBACK_REASON="upstream_quota_exhausted"
    if [[ -n "${QUOTA_FALLBACK_STATE_FILE:-}" ]]; then
      printf '%s|%s\n' "$SMOKE_TURN_QUOTA_FALLBACK_MODEL" "$SMOKE_TURN_QUOTA_FALLBACK_REASON" > "$QUOTA_FALLBACK_STATE_FILE"
    fi
    echo "  ⚠ [QUOTA_FALLBACK] 外部渠道 model=grok-build 上游 429/配额耗尽(rc=4)，且 git diff 未触碰 grok 渠道源码 → 软告警降级至 deepseek-v4-flash(不写入阻断性 .gate-waivers/grok-live-validation)" >&2
    echo "  QUOTA_FALLBACK_AUDIT channel=grok from_model=grok-build fallback_model=deepseek-v4-flash reason=upstream_quota_exhausted lane=$lane release=$release"
    return 0
  fi
  echo "✗ 真 turn 矩阵阻断(model=$model port=$port rc=4):上游 429/配额耗尽，但本批 diff 触碰了 grok 渠道源码(或无法证明未触碰)→ 严格 fail-closed 阻断。" >&2
  return 1
}

# ── P3 双 master 私有控制口 / 优雅排空 / 热备 / 槽位助手 ─────────────────────────

# 私有诊断控制口 healthz(RFC D3;$1=slot)。dry:合成健康体。
slot_priv_healthz() {
  local slot="$1" request_timeout="${2:-5}" priv; priv="$(slot_priv "$slot")"
  if [[ "$DRY" == 1 ]]; then echo '{"ok":true,"channel":"v5","leadership":{"state":"standby","slot":"'"$slot"'"},"vip":"released"}'; return 0; fi
  # 远端 curl 的 max-time 不覆盖 SSH 建连/握手；本地 timeout(KILL)钉死整个 transport 墙钟。
  timeout --signal=KILL "${request_timeout}s" \
    ssh "$KL_HOST" "curl -fsS --max-time '$request_timeout' http://127.0.0.1:${priv}/healthz" 2>/dev/null || true
}

# 读取 kl-mirror 上的 OC_EGRESS_SECRET(供私有控制口鉴权头 x-oc-egress-secret)。
read_v5_egress_secret() {
  if [[ "$DRY" == 1 ]]; then
    printf '%s\n' "dry-run-egress-secret"
    return 0
  fi
  local secret
  secret="$(ssh "$KL_HOST" "grep -E '^OC_EGRESS_SECRET=' '$V5_ENV' | tail -n1 | cut -d= -f2-" 2>/dev/null || true)"
  [[ -n "$secret" ]] || {
    echo "✗ 无法读取 OC_EGRESS_SECRET($V5_ENV)，私有控制口鉴权失败" >&2
    return 1
  }
  printf '%s\n' "$secret"
}

# 统一私有控制口调用(强制带 x-oc-egress-secret 鉴权头;覆盖 cutover-fence / cutover-readiness / drain-ws / refresh-desired)。
slot_priv_control_call() { # <slot> <method> <path> [json_body] [timeout_sec]
  local slot="$1" method="$2" path="$3" body="${4:-}" req_timeout="${5:-5}" priv secret
  priv="$(slot_priv "$slot")" || return 2
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] private control $method slot=$slot(127.0.0.1:${priv}) $path ${body:+body=$body }[x-oc-egress-secret]" >&2
    case "$path" in
      /internal/v5/cutover-fence)
        local f="false"; [[ "$body" == *'"enabled":true'* ]] && f="true"
        printf '{"ok":true,"slot":"%s","fencing":%s}\n' "$slot" "$f"
        ;;
      /internal/v5/cutover-readiness)
        printf '{"ok":true,"slot":"%s","fencing":true,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$slot"
        ;;
      /internal/v5/drain-ws)
        printf '{"ok":true,"slot":"%s","closedCount":0}\n' "$slot"
        ;;
      /internal/v5/deploy/refresh-desired)
        printf '{"ok":true,"slot":"%s"}\n' "$slot"
        ;;
      *)
        printf '{"ok":true,"slot":"%s"}\n' "$slot"
        ;;
    esac
    return 0
  fi
  secret="$(read_v5_egress_secret)" || return 1
  if [[ -n "$body" ]]; then
    ssh "$KL_HOST" "curl -fsS --max-time '$req_timeout' -X '$method' -H 'x-oc-egress-secret: $secret' -H 'Content-Type: application/json' -d '$body' 'http://127.0.0.1:${priv}${path}'"
  else
    ssh "$KL_HOST" "curl -fsS --max-time '$req_timeout' -X '$method' -H 'x-oc-egress-secret: $secret' 'http://127.0.0.1:${priv}${path}'"
  fi
}

_record_cutover_fenced_slot() { # <slot-or-empty>
  CUTOVER_FENCED_SLOT="$1"
  if [[ -n "${CUTOVER_FENCE_STATE_FILE:-}" ]]; then
    if [[ -n "$1" ]]; then
      printf '%s\n' "$1" > "$CUTOVER_FENCE_STATE_FILE" 2>/dev/null || true
    else
      rm -f -- "$CUTOVER_FENCE_STATE_FILE" 2>/dev/null || true
    fi
  fi
}

# 开启/关闭旧槽准入围栏 POST /internal/v5/cutover-fence {"enabled":true|false}。
slot_set_cutover_fence() { # <slot> <true|false>
  local slot="$1" enabled="$2" resp=""
  [[ "$enabled" == true || "$enabled" == false ]] || {
    echo "✗ slot_set_cutover_fence: enabled 必须为 true|false(实得:$enabled)" >&2
    return 2
  }
  if [[ "$enabled" == true ]]; then
    _record_cutover_fenced_slot "$slot"
  fi
  if ! resp="$(slot_priv_control_call "$slot" POST /internal/v5/cutover-fence "{\"enabled\":${enabled}}" 5)"; then
    echo "✗ slot=$slot cutover-fence(enabled=$enabled) 调用失败" >&2
    if [[ "$enabled" == true ]]; then
      unfence_cutover_slot_if_needed || true
    fi
    return 1
  fi
  if ! jq -e --argjson want "$enabled" '.ok == true and .fencing == $want' >/dev/null 2>&1 <<<"$resp"; then
    echo "✗ slot=$slot cutover-fence(enabled=$enabled) 响应异常:$resp" >&2
    if [[ "$enabled" == true ]]; then
      unfence_cutover_slot_if_needed || true
    fi
    return 1
  fi
  if [[ "$enabled" == false ]]; then
    _record_cutover_fenced_slot ""
  fi
  echo "  ✓ slot=$slot cutover-fence enabled=$enabled($resp)"
  return 0
}

# 任何异常/中止/回滚/EXIT 路径调用：只要有旧槽处于 fenced，必主动发送 {"enabled":false} 解除围栏。
unfence_cutover_slot_if_needed() {
  local slot="${CUTOVER_FENCED_SLOT:-}"
  if [[ -z "$slot" && -n "${CUTOVER_FENCE_STATE_FILE:-}" && -f "$CUTOVER_FENCE_STATE_FILE" ]]; then
    slot="$(cat "$CUTOVER_FENCE_STATE_FILE" 2>/dev/null || true)"
  fi
  [[ -n "$slot" ]] || return 0
  echo "── 自动解除旧槽($slot) cutover-fence(enabled=false)──" >&2
  local attempt resp=""
  for attempt in 1 2 3; do
    if resp="$(slot_priv_control_call "$slot" POST /internal/v5/cutover-fence '{"enabled":false}' 5 2>/dev/null)" \
      && jq -e '.ok == true and .fencing == false' >/dev/null 2>&1 <<<"$resp"; then
      _record_cutover_fenced_slot ""
      echo "  ✓ 旧槽($slot) cutover-fence 已解除(enabled=false)" >&2
      return 0
    fi
    [[ "$DRY" == 1 ]] && break
    sleep 1
  done
  echo "⚠ 旧槽($slot) 自动解除 cutover-fence 失败(重试 3 次后);请人工核查 POST /internal/v5/cutover-fence {\"enabled\":false}" >&2
  return 1
}

# 轮询旧槽私有口 GET /internal/v5/cutover-readiness 至 nonSurvivableInFlight == 0。
# 约定退出码: 0=已排空(为 0 时 0s 立即放行); 1=端点/鉴权/响应格式错误(fail-closed); 2=等待窗口超时。
wait_for_cutover_readiness_drain() { # <slot> [timeout_sec]
  local slot="$1" timeout_sec="${2:-$OC_V5_CUTOVER_DRAIN_WAIT_SEC}"
  local poll_sec="${OC_V5_CUTOVER_DRAIN_POLL_SEC:-2}"
  local deadline=$((SECONDS + timeout_sec)) resp="" inflight="" active_ws="" waited=0
  echo "── 轮询旧槽($slot) cutover-readiness 优雅排空(nonSurvivableInFlight==0,上限 ${timeout_sec}s)──"
  while :; do
    if ! resp="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5)"; then
      echo "✗ 旧槽($slot) GET /internal/v5/cutover-readiness 调用失败(端点不可达或鉴权失败)" >&2
      return 1
    fi
    inflight="$(jq -er 'select(.ok == true) | .nonSurvivableInFlight | select(type == "number" and . >= 0 and floor == .)' <<<"$resp" 2>/dev/null || true)"
    if [[ ! "$inflight" =~ ^[0-9]+$ ]]; then
      echo "✗ 旧槽($slot) cutover-readiness 响应缺少合法 nonSurvivableInFlight:$resp" >&2
      return 1
    fi
    active_ws="$(jq -r '.activeBrowserWs // 0' <<<"$resp" 2>/dev/null || echo 0)"
    if [[ "$inflight" == 0 ]]; then
      echo "  ✓ 旧槽($slot) cutover-readiness 已排空(nonSurvivableInFlight=0, activeBrowserWs=$active_ws, 等待 ${waited}s)"
      return 0
    fi
    if (( SECONDS >= deadline )); then
      echo "  ⚠ 旧槽($slot) cutover-readiness 优雅排空超时(${timeout_sec}s;仍余 nonSurvivableInFlight=$inflight, activeBrowserWs=$active_ws)" >&2
      return 2
    fi
    echo "  · 旧槽($slot) 排空中:nonSurvivableInFlight=$inflight activeBrowserWs=$active_ws(已等 ${waited}s/${timeout_sec}s)..."
    local remaining=$((deadline - SECONDS))
    local step_sleep="$poll_sec"
    (( step_sleep > remaining )) && step_sleep="$remaining"
    (( step_sleep > 0 )) && sleep "$step_sleep"
    waited=$((waited + step_sleep))
  done
}

# 旧槽浏览器 WS 安全排空(带 x-oc-egress-secret)。
slot_drain_ws() { # <slot>
  local slot="$1" resp=""
  echo "── 调用旧槽($slot) POST /internal/v5/drain-ws(带 x-oc-egress-secret)──"
  if [[ "$DRY" == 1 ]]; then
    resp="$(slot_priv_control_call "$slot" POST /internal/v5/drain-ws "" 5)"
    echo "  ✓ drain-ws 响应: $resp"
    return 0
  fi
  if resp="$(slot_priv_control_call "$slot" POST /internal/v5/drain-ws "" 5 2>/dev/null)"; then
    echo "  ✓ drain-ws 响应: $resp"
    return 0
  fi
  echo "  ⚠ 旧槽($slot) drain-ws 调用失败(已带 x-oc-egress-secret；不阻断已切换主链路)" >&2
  return 1
}

# 立即触发双槽刷新 deploy_state.desired_*。
slot_refresh_desired() { # <slot>
  local slot="$1" resp=""
  if [[ "$DRY" == 1 ]]; then
    resp="$(slot_priv_control_call "$slot" POST /internal/v5/deploy/refresh-desired "" 5)"
    echo "  ✓ slot=$slot refresh-desired: $resp"
    return 0
  fi
  if resp="$(slot_priv_control_call "$slot" POST /internal/v5/deploy/refresh-desired "" 5 2>/dev/null)"; then
    echo "  ✓ slot=$slot refresh-desired: $resp"
    return 0
  fi
  echo "  · slot=$slot refresh-desired 未响应(回退 DesiredWatch 轮询收敛)"
  return 1
}

# 取消针对指定 slot 的延时停机热备 timer。
cancel_slot_standby_stop_timer() { # <slot>
  local slot="$1"
  local timer_unit="openclaude-v5-standby-stop-${slot}"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 清理残留热备定时停机 timer(${timer_unit}.timer)"
    return 0
  fi
  sshk "systemctl stop '${timer_unit}.timer' '${timer_unit}.service' 2>/dev/null || true; systemctl reset-failed '${timer_unit}.timer' '${timer_unit}.service' 2>/dev/null || true"
}

# L1 切流后非阻塞热备收口:到期后二次核验旧槽仍非 leader 且未持 VIP 再停机。
schedule_old_slot_standby_stop() { # <old_slot> <standby_sec>
  local old="$1" sec="$2" old_unit old_priv timer_unit
  old_unit="$(slot_unit "$old")"
  old_priv="$(slot_priv "$old")"
  timer_unit="openclaude-v5-standby-stop-${old}"
  echo "── 旧槽($old/$old_unit)进入热备模式(${sec}s 后非阻塞自动停机;期间支持秒级热回退)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] systemd-run --unit=${timer_unit} --on-active=${sec}s (到点复核 slot=$old 非 leader/无 VIP 后 systemctl stop $old_unit)"
    return 0
  fi
  cancel_slot_standby_stop_timer "$old"
  sshk "systemd-run --quiet --unit='${timer_unit}' --on-active='${sec}s' --timer-property=AccuracySec=5s /bin/bash -c 'hz=\$(curl -fsS --max-time 5 http://127.0.0.1:${old_priv}/healthz 2>/dev/null || true); if printf \"%s\" \"\$hz\" | grep -q \"\\\"state\\\":\\\"leader\\\"\" || printf \"%s\" \"\$hz\" | grep -q \"\\\"vip\\\":\\\"owner\\\"\"; then echo \"skip standby stop: slot ${old} is active leader/vip\"; exit 0; fi; systemctl stop ${old_unit}'"
  echo "  ✓ 已登记非阻塞热备停机 timer=${timer_unit}.timer(delay=${sec}s; 立即取消: systemctl stop ${timer_unit}.timer)"
}

# 候选空闲槽独立 /healthz smoke(直打候选槽公口，断言深度健康且保持 standby，对在线槽零中断)。
smoke_candidate_healthz() { # <port> <slot>
  local sport="$1" slot="$2" hz=""
  echo "── 候选槽独立 smoke(/healthz 深度健康 + standby 隔离;slot=$slot port=$sport)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] GET http://127.0.0.1:${sport}/healthz (断言 ok=true ∧ sessionsDb=ok ∧ channel=v5 ∧ standby ∧ agentRuntime=disabled)"
    return 0
  fi
  hz="$(ssh "$KL_HOST" "curl -fsS --max-time 5 http://127.0.0.1:${sport}/healthz" 2>/dev/null || true)"
  echo "  candidate /healthz: $hz"
  [[ -n "$hz" ]] || { echo "✗ 候选槽($slot:$sport) /healthz 无响应" >&2; return 1; }
  jq -e '.ok == true and .deps.sessionsDb == "ok" and .channel == "v5" and .runtime.leadership.state == "standby" and .agentRuntime == "disabled"' >/dev/null 2>&1 <<<"$hz" || {
    echo "✗ 候选槽($slot:$sport) /healthz 深度健康/standby 断言未过:$hz" >&2
    return 1
  }
  echo "  ✓ 候选槽($slot:$sport) /healthz 深度健康 + standby 隔离通过"
}

# finalize step2 前置:开启旧槽 cutover-fence 并优雅排空；失败必 unfence 后转 aborting。
finalize_cutover_fence_and_drain_old_slot() { # <old_slot> <cand_slot>
  local old="$1" cand="$2" drain_rc=0
  echo "── ②a 旧槽($old)开启 cutover-fence(x-oc-egress-secret)并轮询 cutover-readiness 优雅排空 ──"
  if ! slot_set_cutover_fence "$old" true; then
    echo "✗ 旧槽($old) cutover-fence 开启失败 → 自动 unfence 并转 aborting 补偿(§8)" >&2
    unfence_cutover_slot_if_needed || true
    require_mutation_lease_for_compensation "finalize-fence-compensation" || exit 86
    ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize cutover-fence FAILED → aborting"
    abort_continue "$old" "$cand"
    exit 1
  fi
  wait_for_cutover_readiness_drain "$old" "$OC_V5_CUTOVER_DRAIN_WAIT_SEC" || drain_rc=$?
  if [[ "$drain_rc" == 2 ]]; then
    if [[ "${OC_V5_CUTOVER_DRAIN_STRICT:-0}" == 1 ]]; then
      echo "✗ 旧槽($old) cutover-readiness 排空超时且启用严格模式 → 自动 unfence 并转 aborting 补偿(§8)" >&2
      unfence_cutover_slot_if_needed || true
      require_mutation_lease_for_compensation "finalize-drain-timeout-compensation" || exit 86
      ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize cutover-readiness timeout → aborting"
      abort_continue "$old" "$cand"
      exit 1
    fi
    CUTOVER_DRAIN_TIMED_OUT=1
    echo "  ⚠ 优雅排空达到等待上限，切流后将执行带鉴权 drain-ws 兜底(旧槽热备=${KEEP_OLD_STANDBY_SEC}s，不瞬间强踢在飞回合)" >&2
  elif [[ "$drain_rc" != 0 ]]; then
    echo "✗ 旧槽($old) cutover-readiness 探活失败(rc=$drain_rc) → 自动 unfence 并转 aborting 补偿(§8)" >&2
    unfence_cutover_slot_if_needed || true
    require_mutation_lease_for_compensation "finalize-readiness-compensation" || exit 86
    ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize cutover-readiness FAILED → aborting"
    abort_continue "$old" "$cand"
    exit 1
  fi
}

# ── 从 deploy-v5.sh 拆出的既有 P3 双槽纯助手(保持同语义,满足文件行数棘轮) ───────

wait_for_slot_leadership() {
  local slot="$1" want_vip="${2:-0}" timeout="${3:-60}" waited=0 hz
  echo "── 有界轮询等待 slot=$slot leadership=leader$([[ "$want_vip" == 1 ]] && echo '+vip=owner')(≤${timeout}s,2s 间隔)──"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 轮询等待(跳过)"; return 0; fi
  while [[ "$waited" -lt "$timeout" ]]; do
    hz="$(slot_priv_healthz "$slot")"
    if echo "$hz" | grep -q '"state":"leader"'; then
      if [[ "$want_vip" != 1 ]] || echo "$hz" | grep -q '"vip":"owner"'; then
        echo "  ✓ slot=$slot 已 leader$([[ "$want_vip" == 1 ]] && echo '+VIP owner')(等待 ${waited}s)"
        return 0
      fi
    fi
    sleep 2; waited=$((waited+2))
  done
  echo "  ⚠ 等待 ${timeout}s 仍未达成 leadership=leader$([[ "$want_vip" == 1 ]] && echo '+vip=owner')" >&2
  return 1
}

candidate_health_ready() {
  jq -e '.ok == true and .channel == "v5" and .leadership.state == "standby" and .vip == "released"' \
    >/dev/null 2>&1 <<<"$1"
}

candidate_self_check() {
  local slot="$1" hz
  hz="$(slot_priv_healthz "$slot")"
  echo "  private healthz: $hz"
  candidate_health_ready "$hz"
}

wait_for_candidate_ready() {
  local slot="$1" timeout="${2:-90}" deadline
  deadline=$((SECONDS + timeout))
  local hz="" remaining request_timeout sleep_for
  echo "── 有界轮询等待 candidate=$slot standby+VIP released(≤${timeout}s,2s 间隔)──"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 轮询等待(跳过)"; return 0; fi
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    request_timeout="$remaining"; (( request_timeout > 2 )) && request_timeout=2
    (( request_timeout < 1 )) && request_timeout=1
    hz="$(slot_priv_healthz "$slot" "$request_timeout")"
    if candidate_health_ready "$hz"; then
      echo "  ✓ candidate=$slot 已 standby+VIP released"
      echo "  private healthz: $hz"
      return 0
    fi
    (( SECONDS >= deadline )) && break
    remaining=$((deadline - SECONDS))
    sleep_for="$remaining"; (( sleep_for > 2 )) && sleep_for=2
    (( sleep_for > 0 )) && sleep "$sleep_for"
  done
  echo "✗ candidate=$slot 在 ${timeout}s 内未达 standby+VIP released" >&2
  echo "  last private healthz: ${hz:-<empty>}" >&2
  return 1
}

caddy_render_reload() {
  echo "── re-render Caddy(从 deploy_state)+ reload ──"
  if [[ "$DRY" == 1 ]]; then
    DS_DRY_GEN="$DS_generation" DS_DRY_PHASE="$DS_phase" DS_DRY_STEP="$DS_transition_step" \
    DS_DRY_ACTIVE="$DS_active_slot" DS_DRY_CAND="$DS_candidate_slot" \
    KL_HOST="$KL_HOST" V5_ENV="$V5_ENV" ASSETS_POOL="$V5_ASSETS_POOL" CADDY_HTTP_PORT="$CADDY_HTTP_PORT" \
      bash "$SCRIPT_DIR/v5-caddy-apply.sh" --apply --dry-run
    return 0
  fi
  KL_HOST="$KL_HOST" V5_ENV="$V5_ENV" ASSETS_POOL="$V5_ASSETS_POOL" CADDY_HTTP_PORT="$CADDY_HTTP_PORT" \
    bash "$SCRIPT_DIR/v5-caddy-apply.sh" --apply
}

init_candidate_slot() {
  local slot="$1" reldir="$2" cport chome cunit csrc
  cport="$(slot_port "$slot")"; chome="$(slot_home "$slot")"; cunit="$(slot_unit "$slot")"; csrc="$(slot_src "$slot")"
  echo "── 初始化 candidate slot $slot(port=$cport HOME=$chome unit=$cunit src=$csrc → $reldir)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] mkdir $chome; 派生 openclaude.json(port=$cport,已存在则保留);装 $cunit;symlink $csrc→$reldir"
    return 0
  fi
  assert_release_marker "$reldir" || return 1
  ssh "$KL_HOST" "set -e
    mkdir -p '$chome'
    if [ -f '$chome/openclaude.json' ]; then
      echo '  ⚠ $chome/openclaude.json 已存在 → 保留(权威=现网 slot 家)'
    else
      jq '.gateway.port=${cport} | .gateway.bind=\"127.0.0.1\"' '$V5_HOME/openclaude.json' > '$chome/openclaude.json'
    fi"
  ssh "$KL_HOST" "set -e
    rm -f '$csrc.newlink.$$'
    ln -s '$reldir' '$csrc.newlink.$$'
    mv -T '$csrc.newlink.$$' '$csrc'"
  run "rsync -az '$REPO_ROOT/deploy/v5/$cunit' '$KL_HOST:/etc/systemd/system/$cunit'"
  sshk "systemctl daemon-reload"
  echo "  ✓ candidate slot $slot 形态就绪"
}

egress_baseline_restore_from_journal() {
  local action json
  action="$(ds_exec 2>/dev/null <<SQL || true
SELECT action FROM deploy_state_journal
 WHERE operation_id = '$(ds_lit "$OP")' AND step = 0 AND action LIKE '%egress-baseline=%'
 ORDER BY id DESC LIMIT 1;
SQL
)"
  json="$(printf '%s' "$action" | sed -n 's/.*egress-baseline=\({[^}]*}\).*/\1/p')"
  [[ -n "$json" ]] || return 1
  EGR_START_STARTID="$(jq -r '.startId // ""' <<<"$json" 2>/dev/null || echo "")"
  EGR_START_ENQ="$(jq -r '.enq // ""' <<<"$json" 2>/dev/null || echo "")"
  EGR_START_SENT="$(jq -r '.sent // ""' <<<"$json" 2>/dev/null || echo "")"
  EGR_START_EXP="$(jq -r '.exp // ""' <<<"$json" 2>/dev/null || echo "")"
  EGR_START_OVF="$(jq -r '.ovf // ""' <<<"$json" 2>/dev/null || echo "")"
  echo "  · 从 journal(step0)恢复 egress 原基线(不重新 baseline):startId=$EGR_START_STARTID enq=$EGR_START_ENQ sent=$EGR_START_SENT"
  return 0
}

gc_assets_pool() {
  local reldir="$1"
  echo "── /assets 池 GC(显式保护集=active/candidate/.prev-release/本次 release 的 dist/assets 并集;只删非保护且 >14d)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 收集四 release 的 dist/assets 文件名并集为保护集;删池内不在保护集且 mtime>14d 的文件"
    return 0
  fi
  local rels active_rel candidate_rel previous_rel
  if ! rels="$(ds_exec <<'SQL'
SELECT coalesce(active_release,'') || '|' || coalesce(candidate_release,'') || '|' || coalesce(previous_active_release,'')
  FROM deploy_state WHERE singleton = true;
SQL
)" || [[ -z "$rels" ]]; then
    echo "  ⚠ deploy_state 保护集读取失败/无行 → 本轮安全跳过 /assets 删除型 GC" >&2
    return 0
  fi
  IFS='|' read -r active_rel candidate_rel previous_rel <<<"$rels"
  if ! ssh "$KL_HOST" "set -e
    POOL='$V5_ASSETS_POOL/assets'
    [ -d \"\$POOL\" ] || exit 0
    prev=\$(cat '$RELEASES_ROOT/.prev-release' 2>/dev/null || true)
    curA=\$(readlink -f '$(slot_src A)' 2>/dev/null || true)
    curB=\$(readlink -f '$(slot_src B)' 2>/dev/null || true)
    protect=\$(mktemp)
    for r in '$(ds_lit "$reldir")' '$(ds_lit "$active_rel")' '$(ds_lit "$candidate_rel")' '$(ds_lit "$previous_rel")' \"\$curA\" \"\$curB\" \"\$prev\"; do
      [ -n \"\$r\" ] || continue
      case \"\$r\" in /*) d=\"\$r\" ;; *) d=\"$RELEASES_ROOT/\$r\" ;; esac
      ad=\"\$d/packages/web-react/dist/assets\"
      if [ -d \"\$ad\" ]; then find \"\$ad\" -type f -printf '%P\n' >> \"\$protect\"; fi
    done
    sort -u \"\$protect\" -o \"\$protect\"
    prot_n=\$(wc -l < \"\$protect\" 2>/dev/null || echo 0)
    echo \"  保护集资产数=\$prot_n(来自 A/B symlink+active/candidate/previous/.prev/本次 release;相对路径)\"
    del=0
    while IFS= read -r rel; do
      [ -n \"\$rel\" ] || continue
      if grep -qxF \"\$rel\" \"\$protect\"; then continue; fi
      rm -f \"\$POOL/\$rel\" && del=\$((del+1))
    done < <(find \"\$POOL\" -type f -mtime +14 -printf '%P\n')
    echo \"  已删非保护且>14d 资产数=\$del\"
    rm -f \"\$protect\"" 2>&1 | sed 's/^/  /'; then
    echo "✗ /assets 池 GC 远端失败(ssh/find 错误)—— 中止 lane。" >&2
    return 1
  fi
}

_egress_health() {
  if [[ "$DRY" == 1 ]]; then echo '{"role":"egress","processStartId":"dry-1","pendingCostEvents":0,"enqueuedTotal":100,"sentTotal":100,"expiredDropsTotal":0,"overflowDropsTotal":0}'; return 0; fi
  ssh "$KL_HOST" "curl -fsS --max-time 5 http://172.31.0.1:18892/internal/v5/egress-health" 2>/dev/null || true
}

_egress_num_or_die() {
  local v="$1" name="$2"
  if [[ "$v" =~ ^[0-9]+$ ]]; then return 0; fi
  if [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 ]]; then
    echo "  ⚠ egress 计数 $name='$v' 非数字,OC_FINALIZE_SKIP_EGRESS_GATE=1 已放行(危险,登记债)" >&2
    return 0
  fi
  echo "✗ egress 计数 $name='$v' 非数字(NA/缺字段/脏值)。RFC D3 计数守恒门槛拒非数字;设 OC_FINALIZE_SKIP_EGRESS_GATE=1 显式豁免(危险)。" >&2
  return 1
}

egress_gate_prelude() {
  echo "── egress 前置门槛:pendingCostEvents==0 + 计数基线快照 ──"
  local eh; eh="$(_egress_health)"
  echo "  egress-health: $eh"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 断言 pending==0 并快照 startId/enqueued/sent/expired/overflow"; return 0; fi
  [[ -n "$eh" ]] || { echo "✗ egress 无响应,拒绝 finalize" >&2; return 1; }
  local pend; pend="$(jq -r '.pendingCostEvents // "NA"' <<<"$eh")"
  if [[ "$pend" == "NA" ]]; then
    [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 ]] || { echo "✗ egress-health 缺 pendingCostEvents 字段(egress 计数面未上线?)。RFC D3 要求计数守恒门槛;设 OC_FINALIZE_SKIP_EGRESS_GATE=1 显式跳过(危险,登记债)后重试。" >&2; return 1; }
    echo "  ⚠ egress 计数字段缺失,OC_FINALIZE_SKIP_EGRESS_GATE=1 已放行(TODO:egress 计数面上线后收紧)"
    return 0
  fi
  [[ "$pend" == "0" ]] || { echo "✗ egress pendingCostEvents=$pend≠0,先等排空再 finalize(防基线污染)" >&2; return 1; }
  EGR_START_STARTID="$(jq -r '.processStartId // "NA"' <<<"$eh")"
  EGR_START_ENQ="$(jq -r '.enqueuedTotal // "NA"' <<<"$eh")"
  EGR_START_SENT="$(jq -r '.sentTotal // "NA"' <<<"$eh")"
  EGR_START_EXP="$(jq -r '.expiredDropsTotal // "NA"' <<<"$eh")"
  EGR_START_OVF="$(jq -r '.overflowDropsTotal // "NA"' <<<"$eh")"
  [[ "$EGR_START_STARTID" != "NA" && -n "$EGR_START_STARTID" ]] || { [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 ]] || { echo "✗ egress processStartId 缺失,拒绝" >&2; return 1; }; }
  _egress_num_or_die "$EGR_START_ENQ" enqueuedTotal || return 1
  _egress_num_or_die "$EGR_START_SENT" sentTotal || return 1
  _egress_num_or_die "$EGR_START_EXP" expiredDropsTotal || return 1
  _egress_num_or_die "$EGR_START_OVF" overflowDropsTotal || return 1
  echo "  ✓ pending==0;基线 startId=$EGR_START_STARTID enq=$EGR_START_ENQ sent=$EGR_START_SENT"
}

vip_control_gate() {
  local slot="$1" cpriv hz; cpriv="$(slot_priv "$slot")"
  echo "── VIP owner + control-probe 门槛(candidate=$slot 私有口 $cpriv)──"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 私有口断言 leadership=leader ∧ vip=owner;GET /internal/v5/control-probe(缺则 healthz 代替+TODO)"; return 0; fi
  hz="$(slot_priv_healthz "$slot")"; echo "  private healthz: $hz"
  [[ -n "$hz" ]] || { echo "✗ candidate 私有口无响应" >&2; return 1; }
  echo "$hz" | grep -q '"state":"leader"' || { echo "✗ candidate leadership!=leader(lease 未接管)" >&2; return 1; }
  echo "$hz" | grep -q '"vip":"owner"' || {
    echo "✗ candidate 未持有 VIP 或 healthz 缺 vip 字段(egress 控制口未 bind 到 candidate / master 过旧)。拒绝。" >&2
    return 1
  }
  echo "  ✓ candidate 持有 VIP(18894)"
  local secret probe; secret="$(ssh "$KL_HOST" "grep -E '^OC_EGRESS_SECRET=' '$V5_ENV' | tail -n1 | cut -d= -f2-" 2>/dev/null || true)"
  [[ -n "$secret" ]] || { echo "✗ 无法读取 OC_EGRESS_SECRET(control-probe 无法校验),拒绝" >&2; return 1; }
  probe="$(ssh "$KL_HOST" "curl -fsS --max-time 5 -H 'X-OC-Egress-Secret: $secret' http://127.0.0.1:${cpriv}/internal/v5/control-probe" 2>/dev/null || true)"
  [[ -n "$probe" ]] || { echo "✗ /internal/v5/control-probe 无响应(端点未就绪 / secret 不匹配)。拒绝。" >&2; return 1; }
  echo "  control-probe: $probe"
  echo "$probe" | grep -q '"ok":true' || { echo "✗ control-probe 非 ok(dispatcher 路由表/PG/持有 VIP 自检未过)" >&2; return 1; }
  echo "  ✓ control-probe 通过"
}
