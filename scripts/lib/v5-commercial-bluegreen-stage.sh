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
  --stage=prewarm                L0 预热:构建 + 空闲槽启动 + /healthz + 固定矩阵与最小功能核
                                 (全程直打候选槽端口,不改生产 Caddy/allowlist/egress,对在线槽零中断),
                                 通过后停在 phase=canary,step=10(READY),cohort_percent=0 并输出 CANDIDATE_READY
  --stage=cutover                L1 切流:旧槽 cutover-fence(含 ownerId+TTL) → cutover-readiness 优雅排空 →
                                 Caddy 原子切流(同步 preview-host 端口) → desired CAS + refresh-desired + 四门槛 → 热备/stable
  --keep-old-standby-sec=<N>     L1 切流后旧槽热备秒数(cutover 默认 900 即 15 分钟;传 0 立即停旧槽;legacy --finalize 默认 0)

常规与队列/灰度选项:
  --with-dist                    同时构建/复用前端 dist
  --egress                       同步构建并切换 openclaude-v5-egress(禁止与 --stage=prewarm 同用)
  --canary[=<rel>]               启动双 master canary(可路由灰度入口)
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

# ── 孤儿 .gate-waivers/* 生命周期管理 (B8) ────────────────────────────────────

# 切流/放量/保留在线生效时置位，保留本次声明的 waiver marker(供下次普通发布还债)。
mark_gate_waivers_committed() {
  WAIVER_COMMITTED=1
  if [[ -n "${WAIVER_COMMITTED_FILE:-}" ]]; then
    : > "$WAIVER_COMMITTED_FILE" 2>/dev/null || true
  fi
}

# 远端写入前先登记候选 key(消除 rename 后 SSH 断连留孤儿窗);仅含本 MUTATION_DEPLOY_ID 的新写才会被清理。
track_candidate_gate_waiver() { # <key>
  local key="$1" existing_k found_k=0
  [[ -n "${MUTATION_DEPLOY_ID:-}" && "$MUTATION_DEPLOY_ID" != "<none>" ]] || return 0
  for existing_k in "${DECLARED_WAIVER_KEYS[@]}"; do
    [[ "$existing_k" == "$key" ]] && { found_k=1; break; }
  done
  [[ "$found_k" == 1 ]] || DECLARED_WAIVER_KEYS+=("$key")
  if [[ -n "${WAIVER_TRACK_FILE:-}" ]]; then
    printf '%s\n' "$key" >> "$WAIVER_TRACK_FILE" 2>/dev/null || true
  fi
}

# 若远端确认已存在历史旧债(PREEXISTING)，从本次清理集合移除(绝不删除/覆盖历史旧债)。
untrack_preexisting_gate_waiver() { # <key>
  local key="$1" k
  local -a kept=()
  for k in "${DECLARED_WAIVER_KEYS[@]}"; do
    [[ "$k" == "$key" ]] || kept+=("$k")
  done
  DECLARED_WAIVER_KEYS=("${kept[@]}")
  if [[ -n "${WAIVER_TRACK_FILE:-}" && -f "$WAIVER_TRACK_FILE" ]]; then
    local tmp_f="${WAIVER_TRACK_FILE}.tmp.$$"
    grep -vxF "$key" "$WAIVER_TRACK_FILE" >"$tmp_f" 2>/dev/null || : >"$tmp_f"
    mv -f "$tmp_f" "$WAIVER_TRACK_FILE" 2>/dev/null || true
  fi
}

# 兼容接口:按写入回执更新跟踪集合。
track_newly_written_gate_waiver() { # <key> <write_status>
  local key="$1" write_status="$2"
  if [[ "$write_status" == "PREEXISTING" ]]; then
    untrack_preexisting_gate_waiver "$key"
  elif [[ "$write_status" == "NEW" ]]; then
    track_candidate_gate_waiver "$key"
  fi
}

# 孤儿 .gate-waivers/* 精准清理:
# - 若已提交(WAIVER_COMMITTED=1)、保留候选(rc=78/79)、失锁/不确定终态(rc=86 或 rc>=128) → 保留债!
# - 仅当明确未生效/已确认回退时，按 exact deploy_id==$MUTATION_DEPLOY_ID 删除本次新写 marker，绝不误删历史旧债。
cleanup_uncommitted_gate_waivers() { # [exit_rc]
  local exit_rc="${1:-0}"
  [[ "$DRY" == 1 ]] && return 0
  if [[ "${WAIVER_COMMITTED:-0}" == 1 ]]; then
    return 0
  fi
  if [[ -n "${WAIVER_COMMITTED_FILE:-}" && -f "$WAIVER_COMMITTED_FILE" ]]; then
    WAIVER_COMMITTED=1
    return 0
  fi
  if [[ "${WAIVER_PRESERVE_ON_UNCERTAIN:-0}" == 1 ]]; then
    echo "  · 终态不确定(WAIVER_PRESERVE_ON_UNCERTAIN=1)→ 保守保留本次门禁豁免 marker 供 --recover 对账" >&2
    return 0
  fi
  if [[ "$exit_rc" == 78 || "$exit_rc" == 79 || "$exit_rc" == 86 || "$exit_rc" -ge 128 ]]; then
    echo "  · 退出码 rc=$exit_rc(候选保留/失锁/中断)→ 保守保留门禁豁免 marker，禁止当作孤儿清理" >&2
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
    res="$(timeout --signal=KILL 10s ssh "$KL_HOST" bash -s -- "$GATE_WAIVER_DIR" "$k" "$deploy_id" <<'REMOTE' 2>/dev/null || true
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

# ── 外部 429/配额耗尽脆弱渠道解耦 (B9 / B11) ──────────────────────────────────

_v5_read_release_source_commit() { # <release_dir>
  local reldir="$1" raw=""
  [[ -n "$reldir" ]] || return 1
  if [[ -f "$reldir/.complete" ]]; then
    raw="$(jq -r '.sourceCommit // ""' "$reldir/.complete" 2>/dev/null || true)"
  elif [[ "$DRY" != 1 && -n "${KL_HOST:-}" ]]; then
    local abs="$reldir"
    [[ "$abs" == /* ]] || abs="${RELEASES_ROOT:-/opt/openclaude/releases}/$abs"
    raw="$(timeout --signal=KILL 5s ssh "$KL_HOST" "jq -r '.sourceCommit // \"\"' '$abs/.complete' 2>/dev/null || true" 2>/dev/null || true)"
  fi
  [[ "$raw" =~ ^[0-9a-f]{40}$ ]] || return 1
  printf '%s\n' "$raw"
}

# 返回 0 = 本批 diff 触碰了该渠道/共享路由源码，或两端不可变 SHA 证据不足(fail-closed 视为触碰，禁止降级)；
# 返回 1 = 权威不可变 SHA 区间 git diff 明确证明本批未触碰该渠道及共享模型/路由面(允许软告警降级 DeepSeek)。
v5_channel_source_touched_in_diff() { # <channel> [candidate_release]
  local channel="$1" candidate_release="${2:-}" repo="${REPO_ROOT:-.}"
  local base="${OC_V5_DIFF_BASE_COMMIT:-}" target="${OC_V5_DIFF_TARGET_COMMIT:-}"
  local pattern="" changed="" worktree_changed="" cached_changed="" all_changed="" head_sha=""
  case "$channel" in
    grok)
      # 保守影响分析：除 grok 路径外，任何共享模型目录/路由/bridge/egress/engine/错误分类/protocol 变更一律视为受影响。
      pattern='grok|(^|/)packages/commercial/src/ws/bridge/|(^|/)packages/commercial/src/egress/|(^|/)packages/gateway/src/(engine|routes|providers|adapters)/|(^|/)packages/gateway/src/errorClassify|(^|/)packages/protocol/src/|(^|/)[^[:space:]]*(authorityCatalog|modelCatalog|modelRegistry|modelAuthority)'
      ;;
    *)
      return 0
      ;;
  esac

  # 绝不允许 HEAD~1 猜测基线：必须从权威 active release 与待测制品解析两端不可变 40-hex SHA。
  if [[ -z "$base" ]]; then
    if [[ -n "${ACTIVE_RELEASE_SOURCE_COMMIT:-}" ]]; then
      base="$ACTIVE_RELEASE_SOURCE_COMMIT"
    elif [[ -n "${DS_active_release:-}" ]]; then
      base="$(_v5_read_release_source_commit "$DS_active_release" || true)"
    fi
  fi
  if [[ -z "$target" ]]; then
    if [[ -n "${BUILT_RELEASE_SOURCE_COMMIT:-}" ]]; then
      target="$BUILT_RELEASE_SOURCE_COMMIT"
    elif [[ -n "$candidate_release" ]]; then
      target="$(_v5_read_release_source_commit "$candidate_release" || true)"
    fi
  fi

  [[ "$base" =~ ^[0-9a-f]{40}$ && "$target" =~ ^[0-9a-f]{40}$ ]] || return 0
  git -C "$repo" cat-file -e "${base}^{commit}" >/dev/null 2>&1 || return 0
  git -C "$repo" cat-file -e "${target}^{commit}" >/dev/null 2>&1 || return 0

  # --no-renames 确保重命名文件的旧路径与新路径同时出现在 diff 列表，防止移出/移入绕过。
  changed="$(git -C "$repo" diff --name-only --no-renames "${base}..${target}" 2>/dev/null)" || return 0
  head_sha="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
  if [[ -n "$head_sha" && "$target" == "$head_sha" ]]; then
    worktree_changed="$(git -C "$repo" diff --name-only --no-renames "$target" 2>/dev/null)" || return 0
    cached_changed="$(git -C "$repo" diff --cached --name-only --no-renames 2>/dev/null)" || return 0
  fi
  all_changed="$(printf '%s\n%s\n%s\n' "$changed" "$worktree_changed" "$cached_changed" | sed '/^$/d')"
  [[ -n "$all_changed" ]] || return 1

  # 使用 herestring 而非 pipeline，彻底消除 pipefail 下 grep -q 早退触发写端 SIGPIPE 导致的假阴性。
  local grep_rc=0
  grep -Eiq "$pattern" <<<"$all_changed" || grep_rc=$?
  if [[ "$grep_rc" == 0 ]]; then
    return 0
  elif [[ "$grep_rc" == 1 ]]; then
    return 1
  fi
  # grep_rc >= 2 表示正则/运行错误 → fail-closed
  return 0
}

v5_handle_smoke_turn_quota_fallback() { # <model> <lane> <release> <port>
  local model="$1" lane="$2" release="$3" port="$4"
  if [[ "${V5_SMOKE_E2E:-1}" != 1 ]]; then
    echo "✗ 真 turn 矩阵阻断(model=$model port=$port rc=4):E2E 旅程门被豁免(V5_SMOKE_E2E!=1)，无法取得 DeepSeek 完整 J1-J5 降级收据 → 严格 fail-closed 阻断。" >&2
    return 1
  fi
  if [[ "$model" == grok-build && "$VALIDATION_PROFILE" == normal ]] \
    && ! v5_channel_source_touched_in_diff grok "$release"; then
    SMOKE_TURN_QUOTA_FALLBACK_MODEL="deepseek-v4-flash"
    SMOKE_TURN_QUOTA_FALLBACK_REASON="upstream_quota_exhausted"
    if [[ -n "${QUOTA_FALLBACK_STATE_FILE:-}" ]]; then
      printf '%s|%s\n' "$SMOKE_TURN_QUOTA_FALLBACK_MODEL" "$SMOKE_TURN_QUOTA_FALLBACK_REASON" > "$QUOTA_FALLBACK_STATE_FILE"
    fi
    echo "  ⚠ [QUOTA_FALLBACK] 外部渠道 model=grok-build 上游 429/配额耗尽(rc=4)，且权威不可变 SHA diff 未触碰 grok/共享路由源码 → 软告警降级至 deepseek-v4-flash(不写入阻断性 .gate-waivers/grok-live-validation)" >&2
    echo "  QUOTA_FALLBACK_AUDIT channel=grok from_model=grok-build fallback_model=deepseek-v4-flash reason=upstream_quota_exhausted lane=$lane release=$release"
    return 0
  fi
  echo "✗ 真 turn 矩阵阻断(model=$model port=$port rc=4):上游 429/配额耗尽，但本批 diff 触碰了 grok/共享路由源码(或两端不可变 SHA 证据不足)→ 严格 fail-closed 阻断。" >&2
  return 1
}

# ── P3 双 master 私有控制口 / 优雅排空 / 热备 / 槽位助手 (B1-B6, W1-W2) ───────

# 私有诊断控制口 healthz(RFC D3;$1=slot)。dry:合成健康体。
slot_priv_healthz() {
  local slot="$1" request_timeout="${2:-5}" priv; priv="$(slot_priv "$slot")"
  if [[ "$DRY" == 1 ]]; then echo '{"ok":true,"channel":"v5","slot":"'"$slot"'","leadership":{"state":"standby","slot":"'"$slot"'"},"vip":"released"}'; return 0; fi
  # 远端 curl 的 max-time 不覆盖 SSH 建连/握手；本地 timeout(KILL)钉死整个 transport 墙钟。
  timeout --signal=KILL "${request_timeout}s" \
    ssh "$KL_HOST" "curl -fsS --max-time '$request_timeout' http://127.0.0.1:${priv}/healthz" 2>/dev/null || true
}

# 统一私有控制口调用(W1+W2):
# - 单次 SSH + 本地 timeout(KILL) 钉死端到端墙钟预算(覆盖取密 + 握手 + 请求);
# - OC_EGRESS_SECRET 仅在远端受限子壳内读取并通过 curl `--config -`(stdin) 传递，绝不进入本地/远端 argv!
slot_priv_control_call() { # <slot> <method> <path> [json_body] [timeout_sec]
  local slot="$1" method="$2" path="$3" body="${4:-}" req_timeout="${5:-5}" priv
  priv="$(slot_priv "$slot")" || return 2
  [[ "$req_timeout" =~ ^[1-9][0-9]*$ ]] || req_timeout=5
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] private control $method slot=$slot(127.0.0.1:${priv}) $path ${body:+body=$body }[x-oc-egress-secret via stdin]" >&2
    case "$path" in
      /internal/v5/cutover-fence)
        local f="false" oid=""
        [[ "$body" == *'"enabled":true'* ]] && f="true"
        oid="$(jq -r '.ownerId // empty' <<<"$body" 2>/dev/null || true)"
        if [[ "$f" == true && -n "$oid" ]]; then
          printf '{"ok":true,"slot":"%s","fencing":true,"fenceOwnerId":"%s","fenceExpiresAtMs":9999999999999}\n' "$slot" "$oid"
        else
          printf '{"ok":true,"slot":"%s","fencing":%s}\n' "$slot" "$f"
        fi
        ;;
      /internal/v5/cutover-readiness)
        if [[ -n "${CUTOVER_FENCED_SLOT:-}" && "${CUTOVER_FENCED_SLOT:-}" == "$slot" ]]; then
          printf '{"ok":true,"slot":"%s","fencing":true,"fenceOwnerId":"%s","fenceExpiresAtMs":9999999999999,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$slot" "${CUTOVER_FENCE_OWNER_ID:-dry-owner}"
        else
          printf '{"ok":true,"slot":"%s","fencing":false,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$slot"
        fi
        ;;
      /internal/v5/drain-ws)
        printf '{"ok":true,"slot":"%s","closedCount":0}\n' "$slot"
        ;;
      /internal/v5/deploy/refresh-desired)
        printf '{"ok":true,"slot":"%s"}\n' "$slot"
        ;;
      /internal/v5/control-probe)
        printf '{"ok":true,"slot":"%s"}\n' "$slot"
        ;;
      *)
        printf '{"ok":true,"slot":"%s"}\n' "$slot"
        ;;
    esac
    return 0
  fi
  timeout --signal=KILL "$((req_timeout + 3))s" \
    ssh "$KL_HOST" bash -s -- "$V5_ENV" "$req_timeout" "$method" "$priv" "$path" "$body" <<'REMOTE'
set -Eeuo pipefail
env_file="$1"; req_timeout="$2"; method="$3"; priv="$4"; path="$5"; body="$6"
[[ -r "$env_file" ]] || { echo "missing readable env file: $env_file" >&2; exit 1; }
secret="$(grep -E '^OC_EGRESS_SECRET=' "$env_file" | tail -n1 | cut -d= -f2- || true)"
if [[ -z "$secret" || "$secret" =~ [[:cntrl:]] ]]; then
  echo "invalid or missing OC_EGRESS_SECRET" >&2
  exit 1
fi
secret_esc="${secret//\\/\\\\}"
secret_esc="${secret_esc//\"/\\\"}"
if [[ -n "$body" ]]; then
  printf 'header = "x-oc-egress-secret: %s"\nheader = "Content-Type: application/json"\n' "$secret_esc" \
    | curl -fsS --max-time "$req_timeout" --config - -X "$method" --data-binary "$body" "http://127.0.0.1:${priv}${path}"
else
  printf 'header = "x-oc-egress-secret: %s"\n' "$secret_esc" \
    | curl -fsS --max-time "$req_timeout" --config - -X "$method" "http://127.0.0.1:${priv}${path}"
fi
REMOTE
}

_cutover_fence_remote_state_path() {
  printf '%s\n' "${CUTOVER_FENCE_REMOTE_STATE:-${RELEASES_ROOT:-/opt/openclaude/releases}/.cutover-fence.state}"
}

cutover_fence_owner_id() {
  local raw="${OP:-${MUTATION_DEPLOY_ID:-op-$$}}:gen-${DS_generation:-0}"
  raw="$(printf '%s' "$raw" | tr -cd 'A-Za-z0-9._:@/-')"
  raw="${raw:0:128}"
  [[ -n "$raw" ]] || raw="op-$$:gen-0"
  printf '%s\n' "$raw"
}

_record_cutover_fenced_slot() { # <slot-or-empty> [owner-or-empty]
  CUTOVER_FENCED_SLOT="$1"
  CUTOVER_FENCE_OWNER_ID="${2:-}"
  if [[ -n "${CUTOVER_FENCE_STATE_FILE:-}" ]]; then
    if [[ -n "$1" ]]; then
      printf '%s|%s\n' "$1" "${2:-}" > "$CUTOVER_FENCE_STATE_FILE" 2>/dev/null || true
    else
      rm -f -- "$CUTOVER_FENCE_STATE_FILE" 2>/dev/null || true
    fi
  fi
}

_write_remote_cutover_fence_state() { # <slot> <owner_id> <ttl_ms>
  local slot="$1" owner_id="$2" ttl_ms="$3"
  local remote_path payload encoded
  remote_path="$(_cutover_fence_remote_state_path)"
  if [[ "$DRY" == 1 ]]; then
    _record_cutover_fenced_slot "$slot" "$owner_id"
    return 0
  fi
  payload="$(jq -cn \
    --arg slot "$slot" \
    --arg ownerId "$owner_id" \
    --argjson ttlMs "$ttl_ms" \
    --arg generation "${DS_generation:-0}" \
    --arg operationId "${OP:-${MUTATION_DEPLOY_ID:-}}" \
    --arg recordedAt "$(date -Is)" \
    '{slot:$slot,ownerId:$ownerId,ttlMs:$ttlMs,generation:$generation,operationId:$operationId,recordedAt:$recordedAt}')" || return 1
  encoded="$(printf '%s' "$payload" | base64 -w0)"
  timeout --signal=KILL 10s ssh "$KL_HOST" bash -s -- "$remote_path" "$encoded" <<'REMOTE' || return 1
set -Eeuo pipefail
path="$1"; encoded="$2"; tmp="${path}.tmp.$$"
umask 077
mkdir -p "$(dirname "$path")"
printf '%s' "$encoded" | base64 -d >"$tmp"
chmod 600 "$tmp"
sync -f "$tmp" || sync
mv -f "$tmp" "$path"
sync -f "$(dirname "$path")" || sync
REMOTE
  _record_cutover_fenced_slot "$slot" "$owner_id"
}

_read_remote_cutover_fence_state() {
  [[ "$DRY" == 1 ]] && return 0
  local remote_path; remote_path="$(_cutover_fence_remote_state_path)"
  timeout --signal=KILL 8s ssh "$KL_HOST" "if [[ -f '$remote_path' ]]; then cat '$remote_path'; fi" 2>/dev/null || true
}

_clear_remote_cutover_fence_state() { # [expected_owner]
  local expected_owner="${1:-}"
  _record_cutover_fenced_slot "" ""
  [[ "$DRY" == 1 ]] && return 0
  local remote_path; remote_path="$(_cutover_fence_remote_state_path)"
  timeout --signal=KILL 8s ssh "$KL_HOST" bash -s -- "$remote_path" "$expected_owner" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
path="$1"; expected_owner="$2"
[[ -f "$path" ]] || exit 0
if [[ -n "$expected_owner" ]] && command -v jq >/dev/null 2>&1; then
  cur_owner="$(jq -r '.ownerId // ""' "$path" 2>/dev/null || true)"
  if [[ -n "$cur_owner" && "$cur_owner" != "$expected_owner" ]]; then
    exit 0
  fi
fi
rm -f "$path"
REMOTE
}

# 开启/关闭旧槽准入围栏 POST /internal/v5/cutover-fence(含 ownerId + ttlMs; B3)。
slot_set_cutover_fence() { # <slot> <true|false> [owner_id] [force]
  local slot="$1" enabled="$2" owner_id="${3:-}" force="${4:-0}" resp="" payload=""
  local ttl_ms="${OC_V5_CUTOVER_FENCE_TTL_MS:-900000}"
  [[ "$ttl_ms" =~ ^[1-9][0-9]*$ ]] || ttl_ms=900000
  [[ "$enabled" == true || "$enabled" == false ]] || {
    echo "✗ slot_set_cutover_fence: enabled 必须为 true|false(实得:$enabled)" >&2
    return 2
  }
  if [[ "$enabled" == true ]]; then
    [[ -n "$owner_id" ]] || owner_id="$(cutover_fence_owner_id)"
    if ! _write_remote_cutover_fence_state "$slot" "$owner_id" "$ttl_ms"; then
      echo "✗ 持久化远端 cutover-fence 状态失败($( _cutover_fence_remote_state_path ));拒绝开启围栏" >&2
      return 1
    fi
    payload="$(jq -cn --arg ownerId "$owner_id" --argjson ttlMs "$ttl_ms" '{enabled:true,ownerId:$ownerId,ttlMs:$ttlMs}')"
  else
    if [[ "$force" == 1 ]]; then
      payload='{"enabled":false,"force":true}'
    elif [[ -n "$owner_id" ]]; then
      payload="$(jq -cn --arg ownerId "$owner_id" '{enabled:false,ownerId:$ownerId}')"
    else
      payload='{"enabled":false}'
    fi
  fi
  if ! resp="$(slot_priv_control_call "$slot" POST /internal/v5/cutover-fence "$payload" 5)"; then
    echo "✗ slot=$slot cutover-fence(enabled=$enabled) 调用失败" >&2
    if [[ "$enabled" == true ]]; then
      unfence_cutover_slot_if_needed "$slot" "$owner_id" 0 || true
    fi
    return 1
  fi
  if [[ "$enabled" == true ]]; then
    if [[ -z "$resp" ]] || ! jq -e --arg slot "$slot" --arg owner "$owner_id" \
      '.ok == true and .slot == $slot and .fencing == true and (.fenceOwnerId // "") == $owner' >/dev/null 2>&1 <<<"$resp"; then
      echo "✗ slot=$slot cutover-fence(enabled=true) 响应/owner 校验未过:$resp" >&2
      unfence_cutover_slot_if_needed "$slot" "$owner_id" 0 || true
      return 1
    fi
  else
    if [[ -z "$resp" ]] || ! jq -e --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false' >/dev/null 2>&1 <<<"$resp"; then
      echo "✗ slot=$slot cutover-fence(enabled=false) 响应异常:$resp" >&2
      return 1
    fi
    _clear_remote_cutover_fence_state "$owner_id"
  fi
  echo "  ✓ slot=$slot cutover-fence enabled=$enabled($resp)"
  return 0
}

# 解除旧槽 cutover-fence 并正向核验 GET /internal/v5/cutover-readiness 确认同槽 fencing==false(B3)。
# 仅在正向核验 fencing==false 后才清理远端 .cutover-fence.state；核验失败必保留证据并返回非零！
unfence_cutover_slot_if_needed() { # [explicit_slot] [explicit_owner] [allow_force]
  local explicit_slot="${1:-}" explicit_owner="${2:-}" allow_force="${3:-0}"
  local slot="$explicit_slot" owner_id="$explicit_owner"
  local remote_json="" remote_slot="" remote_owner=""

  remote_json="$(_read_remote_cutover_fence_state)"
  if [[ -n "$remote_json" ]]; then
    remote_slot="$(jq -r '.slot // ""' <<<"$remote_json" 2>/dev/null || true)"
    remote_owner="$(jq -r '.ownerId // ""' <<<"$remote_json" 2>/dev/null || true)"
  fi

  if [[ -z "$slot" ]]; then
    if [[ -n "$remote_slot" ]]; then
      slot="$remote_slot"
    elif [[ -n "${CUTOVER_FENCED_SLOT:-}" ]]; then
      slot="$CUTOVER_FENCED_SLOT"
    elif [[ -n "${CUTOVER_FENCE_STATE_FILE:-}" && -f "$CUTOVER_FENCE_STATE_FILE" ]]; then
      local local_line; local_line="$(cat "$CUTOVER_FENCE_STATE_FILE" 2>/dev/null || true)"
      slot="${local_line%%|*}"
      [[ -n "$owner_id" || "$local_line" != *"|"* ]] || owner_id="${local_line#*|}"
    fi
  fi
  [[ -n "$slot" ]] || return 0

  # 防止过期进程误解新 operation 的围栏(非 authoritative force 路径)。
  if [[ "$allow_force" != 1 && -n "$explicit_owner" && -n "$remote_owner" && "$remote_owner" != "$explicit_owner" ]]; then
    echo "⚠ 检测到远端 cutover-fence 属于新 owner($remote_owner != $explicit_owner)，跳过过期进程解围" >&2
    return 1
  fi
  [[ -n "$owner_id" ]] || owner_id="${remote_owner:-${CUTOVER_FENCE_OWNER_ID:-}}"

  # 先查实时 readiness：若已确认 fencing==false 且槽匹配，清理匹配状态直接成功。
  local rd=""
  if rd="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5 2>/dev/null)" \
    && [[ -n "$rd" ]] \
    && jq -e --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false' >/dev/null 2>&1 <<<"$rd"; then
    _clear_remote_cutover_fence_state "$([[ "$allow_force" == 1 ]] && echo "" || echo "$owner_id")"
    return 0
  fi

  echo "── 解除旧槽($slot) cutover-fence(enabled=false, owner=${owner_id:-<force>}, force=$allow_force)──" >&2
  local attempt resp="" payload=""
  if [[ "$allow_force" == 1 && -z "$owner_id" ]]; then
    payload='{"enabled":false,"force":true}'
  elif [[ -n "$owner_id" ]]; then
    payload="$(jq -cn --arg ownerId "$owner_id" '{enabled:false,ownerId:$ownerId}')"
  else
    payload='{"enabled":false}'
  fi

  for attempt in 1 2 3; do
    resp="$(slot_priv_control_call "$slot" POST /internal/v5/cutover-fence "$payload" 5 2>/dev/null || true)"
    # 若带 ownerId 失败且是权威 abort/recover(allow_force=1)，第 2 次起退化为 force=true 强制解围。
    if [[ "$allow_force" == 1 ]] \
      && { [[ -z "$resp" ]] || ! jq -e --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false' >/dev/null 2>&1 <<<"$resp"; }; then
      resp="$(slot_priv_control_call "$slot" POST /internal/v5/cutover-fence '{"enabled":false,"force":true}' 5 2>/dev/null || true)"
    fi
    if [[ -n "$resp" ]] && jq -e --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false' >/dev/null 2>&1 <<<"$resp"; then
      if [[ "$DRY" == 1 ]]; then
        _clear_remote_cutover_fence_state ""
        echo "  ✓ [dry-run] 旧槽($slot) cutover-fence 已解除并核验(fencing=false)" >&2
        return 0
      fi
      # 必须正向二次核验 GET /internal/v5/cutover-readiness 证明同槽 fencing==false！
      rd="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5 2>/dev/null || true)"
      if [[ -n "$rd" ]] && jq -e --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false' >/dev/null 2>&1 <<<"$rd"; then
        _clear_remote_cutover_fence_state "$([[ "$allow_force" == 1 ]] && echo "" || echo "$owner_id")"
        echo "  ✓ 旧槽($slot) cutover-fence 已解除并经 cutover-readiness 正向核验(fencing=false)" >&2
        return 0
      fi
    fi
    [[ "$DRY" == 1 ]] && break
    sleep 1
  done
  echo "✗ 旧槽($slot) cutover-fence 未能正向核验 fencing=false(保留 $(_cutover_fence_remote_state_path) 证据)！" >&2
  return 1
}

# 轮询旧槽私有口 GET /internal/v5/cutover-readiness 至 nonSurvivableInFlight == 0(B4 + W1)。
# 必须正向核验 ok=true ∧ slot=$slot ∧ fencing=true (∧ fenceOwnerId=$expected_owner)，防旧进程重启丢围栏假绿！
# 退出码: 0=已排空(0s 放行); 1=端点/鉴权/围栏丢失/owner不匹配(fail-closed); 2=等待窗口超时。
wait_for_cutover_readiness_drain() { # <slot> [timeout_sec] [expected_owner_id]
  local slot="$1" timeout_sec="${2:-$OC_V5_CUTOVER_DRAIN_WAIT_SEC}" expected_owner="${3:-${CUTOVER_FENCE_OWNER_ID:-}}"
  local poll_sec="${OC_V5_CUTOVER_DRAIN_POLL_SEC:-2}"
  local start_sec="$SECONDS" deadline=$((SECONDS + timeout_sec))
  local resp="" inflight="" active_ws="" remaining=0 req_t=5
  echo "── 轮询旧槽($slot) cutover-readiness 优雅排空(fencing=true ∧ nonSurvivableInFlight==0,上限 ${timeout_sec}s)──"
  while :; do
    remaining=$((deadline - SECONDS))
    req_t=5
    if (( timeout_sec > 0 && remaining > 0 && remaining < req_t )); then
      req_t="$remaining"
    fi
    (( req_t < 1 )) && req_t=1
    if ! resp="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" "$req_t")"; then
      echo "✗ 旧槽($slot) GET /internal/v5/cutover-readiness 调用失败(端点不可达/超时/鉴权失败)" >&2
      return 1
    fi
    if [[ -z "$resp" ]] || ! jq -e --arg slot "$slot" --arg owner "$expected_owner" '
      .ok == true
      and .slot == $slot
      and .fencing == true
      and ($owner == "" or (.fenceOwnerId // "") == $owner)
    ' >/dev/null 2>&1 <<<"$resp"; then
      echo "✗ 旧槽($slot) cutover-readiness 围栏/槽位/owner 校验失败(fencing 丢失或进程已重启!):$resp" >&2
      return 1
    fi
    inflight="$(jq -er '.nonSurvivableInFlight | select(type == "number" and . >= 0 and floor == .)' <<<"$resp" 2>/dev/null || true)"
    if [[ ! "$inflight" =~ ^[0-9]+$ ]]; then
      echo "✗ 旧槽($slot) cutover-readiness 响应缺少合法 nonSurvivableInFlight:$resp" >&2
      return 1
    fi
    active_ws="$(jq -r '.activeBrowserWs // 0' <<<"$resp" 2>/dev/null || echo 0)"
    if [[ "$inflight" == 0 ]]; then
      echo "  ✓ 旧槽($slot) cutover-readiness 已排空(fencing=true, nonSurvivableInFlight=0, activeBrowserWs=$active_ws, 等待 $((SECONDS - start_sec))s)"
      return 0
    fi
    if (( SECONDS >= deadline )); then
      echo "  ✗ 旧槽($slot) cutover-readiness 优雅排空超时(${timeout_sec}s;仍余 nonSurvivableInFlight=$inflight, activeBrowserWs=$active_ws)" >&2
      return 2
    fi
    echo "  · 旧槽($slot) 排空中:nonSurvivableInFlight=$inflight activeBrowserWs=$active_ws(已等 $((SECONDS - start_sec))s/${timeout_sec}s)..."
    remaining=$((deadline - SECONDS))
    local step_sleep="$poll_sec"
    (( step_sleep > remaining )) && step_sleep="$remaining"
    (( step_sleep > 0 )) && sleep "$step_sleep"
  done
}

# 旧槽浏览器 WS 安全排空(带 x-oc-egress-secret，仅用于 browser WS，不替代 nonSurvivableInFlight 排空)。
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

# 取消针对指定 slot 的延时停机热备 timer(B5: 严格 fail-closed，绝不静默吞错!).
cancel_slot_standby_stop_timer() { # <slot>
  local slot="$1"
  local timer_unit="openclaude-v5-standby-stop-${slot}"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 清理残留热备定时停机 timer(${timer_unit}.timer)"
    return 0
  fi
  timeout --signal=KILL 15s ssh "$KL_HOST" bash -s -- "$timer_unit" <<'REMOTE'
set -Eeuo pipefail
u="$1"
for suffix in timer service; do
  unit="${u}.${suffix}"
  load_state="$(systemctl show -p LoadState --value "$unit" 2>/dev/null || true)"
  if [[ -n "$load_state" && "$load_state" != "not-found" ]]; then
    systemctl stop "$unit"
    systemctl reset-failed "$unit" 2>/dev/null || true
  fi
done
REMOTE
}

# 生成受 mutation lock + PG deploy_state + MainPID cwd + 正向 /healthz + 正向 cutover-readiness 保护的停机脚本(B5)。
build_standby_stop_guard_script() { # <old_slot> <old_unit> <old_priv> <expected_gen> <expected_old_release> <lock_file> <env_file>
  local old="$1" old_unit="$2" old_priv="$3" expected_gen="$4" expected_old_release="$5" lock_file="$6" env_file="$7"
  cat <<GUARD
set -Eeuo pipefail
OLD_SLOT=$(printf '%q' "$old")
OLD_UNIT=$(printf '%q' "$old_unit")
OLD_PRIV=$(printf '%q' "$old_priv")
EXPECTED_GEN=$(printf '%q' "$expected_gen")
EXPECTED_REL=$(printf '%q' "$expected_old_release")
LOCK_FILE=$(printf '%q' "$lock_file")
ENV_FILE=$(printf '%q' "$env_file")

# 1. 非阻塞获取生产 mutation 锁：有任何发布/恢复/切换在跑时直接放弃停机
mkdir -p "\$(dirname "\$LOCK_FILE")"
exec 9>"\$LOCK_FILE"
if ! flock -n 9; then
  echo "skip standby stop: production mutation lock busy (\$LOCK_FILE)" >&2
  exit 0
fi

# 2. 重读权威 PG deploy_state，正向核对 generation/phase/slot/desired 全部一致
[[ -r "\$ENV_FILE" ]] || { echo "skip standby stop: env file unreadable" >&2; exit 0; }
db_url="\$(grep -E '^DATABASE_URL=' "\$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
[[ -n "\$db_url" ]] || { echo "skip standby stop: DATABASE_URL missing" >&2; exit 0; }
row="\$(psql "\$db_url" -At -F '|' -c "SELECT generation || '|' || phase || '|' || active_slot || '|' || coalesce(candidate_slot,'') || '|' || desired_leader_slot || '|' || desired_control_slot FROM deploy_state WHERE singleton = true;" 2>/dev/null || true)"
if [[ -z "\$row" ]]; then
  echo "skip standby stop: deploy_state query failed/empty" >&2
  exit 0
fi
IFS='|' read -r cur_gen cur_phase cur_active cur_cand cur_dl cur_dc <<<"\$row"
if [[ "\$cur_gen" != "\$EXPECTED_GEN" || "\$cur_phase" != "stable" || "\$cur_active" == "\$OLD_SLOT" || "\$cur_cand" == "\$OLD_SLOT" || "\$cur_dl" == "\$OLD_SLOT" || "\$cur_dc" == "\$OLD_SLOT" ]]; then
  echo "skip standby stop: deploy_state changed (gen=\$cur_gen/\$EXPECTED_GEN phase=\$cur_phase active=\$cur_active cand=\$cur_cand dl=\$cur_dl dc=\$cur_dc)" >&2
  exit 0
fi

# 3. 核对运行中 MainPID 的真实 release 目录与预期旧 release 精确一致
pid="\$(systemctl show -p MainPID --value "\$OLD_UNIT" 2>/dev/null || echo 0)"
if [[ ! "\$pid" =~ ^[1-9][0-9]*\$ ]]; then
  echo "standby unit \$OLD_UNIT already stopped (MainPID=\$pid)" >&2
  exit 0
fi
live_cwd="\$(readlink -f "/proc/\$pid/cwd" 2>/dev/null || true)"
want_rel="\$(readlink -f "\$EXPECTED_REL" 2>/dev/null || printf '%s' "\$EXPECTED_REL")"
if [[ -z "\$live_cwd" || "\$live_cwd" != "\$want_rel" ]]; then
  echo "skip standby stop: MainPID=\$pid cwd=\$live_cwd != expected=\$want_rel" >&2
  exit 0
fi

# 4. 正向核验私有 /healthz(禁止空响应或负向 grep 误停; jq 1.6 对空输入返回 0 故必先验 -n!)
hz="\$(curl -fsS --max-time 5 "http://127.0.0.1:\${OLD_PRIV}/healthz" 2>/dev/null || true)"
if [[ -z "\$hz" ]] || ! jq -e --arg slot "\$OLD_SLOT" '.ok == true and .channel == "v5" and (.slot // \$slot) == \$slot and .leadership.state == "standby" and .vip == "released"' >/dev/null 2>&1 <<<"\$hz"; then
  echo "skip standby stop: private /healthz did not positively confirm standby+vip released: \$hz" >&2
  exit 0
fi

# 5. 正向核验 cutover-readiness nonSurvivableInFlight == 0(secret 经 stdin 传给 curl)
secret="\$(grep -E '^OC_EGRESS_SECRET=' "\$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
if [[ -z "\$secret" || "\$secret" =~ [[:cntrl:]] ]]; then
  echo "skip standby stop: invalid OC_EGRESS_SECRET" >&2
  exit 0
fi
secret_esc="\${secret//\\\\/\\\\\\\\}"
secret_esc="\${secret_esc//\\"/\\\\\\"}"
rd="\$(printf 'header = "x-oc-egress-secret: %s"\n' "\$secret_esc" | curl -fsS --max-time 5 --config - "http://127.0.0.1:\${OLD_PRIV}/internal/v5/cutover-readiness" 2>/dev/null || true)"
if [[ -z "\$rd" ]] || ! jq -e --arg slot "\$OLD_SLOT" '.ok == true and .slot == \$slot and (.nonSurvivableInFlight | type == "number" and . == 0)' >/dev/null 2>&1 <<<"\$rd"; then
  echo "skip standby stop: cutover-readiness did not confirm nonSurvivableInFlight==0: \$rd" >&2
  exit 0
fi

echo "standby stop verified (slot=\$OLD_SLOT gen=\$EXPECTED_GEN pid=\$pid rel=\$want_rel) -> stopping \$OLD_UNIT"
systemctl stop "\$OLD_UNIT"
GUARD
}

# L1 切流后非阻塞热备收口(B5):到期后持 mutation 锁正向核验 PG/PID/healthz/readiness 全部一致才停旧槽。
schedule_old_slot_standby_stop() { # <old_slot> <standby_sec> [expected_gen] [expected_old_release]
  local old="$1" sec="$2" expected_gen="${3:-${DS_generation:-0}}" expected_old_rel="${4:-${DS_active_release:-}}"
  local old_unit old_priv timer_unit guard_script guard_b64 guard_remote_path
  old_unit="$(slot_unit "$old")"
  old_priv="$(slot_priv "$old")"
  timer_unit="openclaude-v5-standby-stop-${old}"
  guard_remote_path="${RELEASES_ROOT:-/opt/openclaude/releases}/.standby-stop-${old}.sh"
  [[ -z "$expected_old_rel" || "$expected_old_rel" == /* ]] || expected_old_rel="${RELEASES_ROOT:-/opt/openclaude/releases}/$expected_old_rel"
  echo "── 旧槽($old/$old_unit)进入热备模式(${sec}s 后非阻塞受保护自动停机;gen=$expected_gen rel=$expected_old_rel)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] systemd-run --unit=${timer_unit} --on-active=${sec}s (持 mutation 锁正向核验 gen=$expected_gen rel=$expected_old_rel standby+VIP released+inFlight==0 后 systemctl stop $old_unit)"
    return 0
  fi
  cancel_slot_standby_stop_timer "$old" || {
    echo "✗ 清理旧热备停机 timer(${timer_unit})失败" >&2
    return 1
  }
  guard_script="$(build_standby_stop_guard_script "$old" "$old_unit" "$old_priv" "$expected_gen" "$expected_old_rel" "$PRODUCTION_MUTATION_LOCK" "$V5_ENV")"
  guard_b64="$(printf '%s\n' "$guard_script" | base64 -w0)"
  timeout --signal=KILL 20s ssh "$KL_HOST" bash -s -- "$guard_remote_path" "$guard_b64" "$timer_unit" "$sec" <<'REMOTE'
set -Eeuo pipefail
script_path="$1"; b64="$2"; timer_unit="$3"; sec="$4"
tmp="${script_path}.tmp.$$"
umask 077
mkdir -p "$(dirname "$script_path")"
printf '%s' "$b64" | base64 -d >"$tmp"
chmod 700 "$tmp"
mv -f "$tmp" "$script_path"
systemd-run --quiet --unit="$timer_unit" --on-active="${sec}s" --timer-property=AccuracySec=5s /bin/bash "$script_path"
REMOTE
  echo "  ✓ 已登记受保护非阻塞热备停机 timer=${timer_unit}.timer(delay=${sec}s; 立即取消: systemctl stop ${timer_unit}.timer)"
}

# B6: 复用空闲槽前，若槽上仍在跑上一轮热备旧进程，确认其为 standby+无不可迁移在飞后停掉，
# 绝不允许 `systemctl enable --now` 静默复用旧进程验证新 release!
prepare_idle_candidate_slot_for_release() { # <slot> <target_reldir>
  local slot="$1" target_reldir="$2" cunit cpriv
  cunit="$(slot_unit "$slot")"
  cpriv="$(slot_priv "$slot")"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 检查空闲槽 $slot($cunit) 是否有残留热备旧进程，若运行中且 release!=$target_reldir 则排空停止"
    return 0
  fi
  local info="" active_state="" main_pid="" live_cwd="" want_rel=""
  info="$(timeout --signal=KILL 10s ssh "$KL_HOST" bash -s -- "$cunit" "$target_reldir" <<'REMOTE'
set -Eeuo pipefail
u="$1"; target="$2"
state="$(systemctl is-active "$u" 2>/dev/null || true)"
pid="$(systemctl show -p MainPID --value "$u" 2>/dev/null || echo 0)"
cwd=""
if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then
  cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
fi
want="$(readlink -f "$target" 2>/dev/null || printf '%s' "$target")"
printf '%s|%s|%s|%s\n' "$state" "$pid" "$cwd" "$want"
REMOTE
  )" || { echo "✗ 探测空闲槽 $slot($cunit) 进程身份失败" >&2; return 1; }
  IFS='|' read -r active_state main_pid live_cwd want_rel <<<"$info"
  if [[ ! "$main_pid" =~ ^[1-9][0-9]*$ ]]; then
    return 0
  fi
  echo "  · 检测到候选槽 $slot($cunit) 已有运行进程(state=$active_state MainPID=$main_pid cwd=$live_cwd target=$want_rel)"
  # 安全守卫：先正向确认它确实是 standby + VIP released（绝不误停在线 leader!）
  local hz=""
  hz="$(slot_priv_healthz "$slot" 5)"
  if [[ -z "$hz" ]] || ! jq -e --arg slot "$slot" '.ok == true and .channel == "v5" and (.slot // $slot) == $slot and .leadership.state == "standby" and .vip == "released"' >/dev/null 2>&1 <<<"$hz"; then
    echo "✗ 候选槽 $slot($cunit) 运行进程未确认 standby+VIP released，拒绝停机复用:$hz" >&2
    return 1
  fi
  # 确认无不可迁移在飞任务后再停旧热备进程
  local rd=""
  if ! rd="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5)" \
    || [[ -z "$rd" ]] \
    || ! jq -e --arg slot "$slot" '.ok == true and .slot == $slot and (.nonSurvivableInFlight | type == "number" and . == 0)' >/dev/null 2>&1 <<<"$rd"; then
    echo "✗ 候选槽 $slot($cunit) 仍有不可迁移在飞任务或 readiness 异常，拒绝强制重启旧热备:$rd" >&2
    return 1
  fi
  echo "  · 候选槽 $slot($cunit) 已确认 standby+inFlight==0 → 停止旧热备进程以干净启动新 release($want_rel)"
  sshk "systemctl stop '$cunit'" || { echo "✗ 停止候选槽旧热备进程 $cunit 失败" >&2; return 1; }
  return 0
}

# B6: 启动候选/切流前，强制校验运行进程 MainPID 的 /proc/$pid/cwd 与目标不可变 release 完全一致！
verify_slot_running_release() { # <slot> <expected_reldir>
  local slot="$1" expected_reldir="$2" cunit
  cunit="$(slot_unit "$slot")"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 核验 slot=$slot($cunit) MainPID /proc/pid/cwd == $expected_reldir"
    return 0
  fi
  local check_out=""
  if ! check_out="$(timeout --signal=KILL 10s ssh "$KL_HOST" bash -s -- "$cunit" "$expected_reldir" <<'REMOTE'
set -Eeuo pipefail
u="$1"; target="$2"
pid="$(systemctl show -p MainPID --value "$u" 2>/dev/null || echo 0)"
if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]]; then
  echo "MISMATCH|MainPID=$pid|cwd=<none>|want=$target"
  exit 1
fi
cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
want="$(readlink -f "$target" 2>/dev/null || printf '%s' "$target")"
if [[ -z "$cwd" || "$cwd" != "$want" ]]; then
  echo "MISMATCH|MainPID=$pid|cwd=${cwd:-<empty>}|want=$want"
  exit 1
fi
echo "MATCH|MainPID=$pid|cwd=$cwd"
REMOTE
  )"; then
    echo "✗ slot=$slot($cunit) 运行进程与目标 release 绑定校验失败($check_out) — 拒绝以旧进程冒充新 release!" >&2
    return 1
  fi
  echo "  ✓ slot=$slot($cunit) 进程 release 绑定通过($check_out)"
  return 0
}

# 候选空闲槽独立 /healthz smoke(B1: 读取 .runtime.agentRuntime + 核对 .slot 槽身份，对在线槽零中断)。
smoke_candidate_healthz() { # <port> <slot>
  local sport="$1" slot="$2" hz=""
  echo "── 候选槽独立 smoke(/healthz 深度健康 + standby 隔离;slot=$slot port=$sport)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] GET http://127.0.0.1:${sport}/healthz (断言 ok=true ∧ slot=$slot ∧ sessionsDb=ok ∧ channel=v5 ∧ runtime.leadership.state=standby ∧ runtime.agentRuntime=disabled)"
    return 0
  fi
  hz="$(timeout --signal=KILL 8s ssh "$KL_HOST" "curl -fsS --max-time 5 http://127.0.0.1:${sport}/healthz" 2>/dev/null || true)"
  echo "  candidate /healthz: $hz"
  [[ -n "$hz" ]] || { echo "✗ 候选槽($slot:$sport) /healthz 无响应" >&2; return 1; }
  jq -e --arg slot "$slot" '
    .ok == true
    and .channel == "v5"
    and .slot == $slot
    and .deps.sessionsDb == "ok"
    and .runtime.leadership.state == "standby"
    and ((.runtime.leadership.slot // $slot) == $slot)
    and .runtime.agentRuntime == "disabled"
  ' >/dev/null 2>&1 <<<"$hz" || {
    echo "✗ 候选槽($slot:$sport) /healthz 深度健康/standby/agentRuntime 断言未过:$hz" >&2
    return 1
  }
  echo "  ✓ 候选槽($slot:$sport) /healthz 深度健康 + standby 隔离通过"
}

# B2: 独立 L0 预热 lane(--stage=prewarm):
# - 全程直打候选空闲槽端口，绝不改生产 Caddy、绝不写 cohort_allowlist、绝不切换共享 egress；
# - 完成全部候选验证(含固定 live 矩阵 evidence + 最小功能核)后才发布 phase=canary, step=READY(10), cohort_percent=0；
# - 任何失败走持锁补偿 recover_canary_prep 回 stable，失锁则写可重入恢复标记并 exit 86。
prewarm_candidate_slot() {
  echo "══ v5 --stage=prewarm(L0 真蓝绿空闲槽独立预热;零生产路由变更)══"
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
  prepare_live_baseline_safety || { echo "✗ live baseline 安全迁移失败,拒绝 prewarm" >&2; exit 1; }
  ds_snapshot
  ds_assert_phase stable
  if [[ "$DRY" != 1 ]]; then
    [[ -n "$DS_active_release" ]] || {
      echo "✗ deploy_state.active_release 为空(NULL);首个 --stage=prewarm 前须先校准 active_release。" >&2
      exit 1
    }
    local _ar="$DS_active_release"; [[ "$_ar" == /* ]] || _ar="$RELEASES_ROOT/$_ar"
    ssh "$KL_HOST" "test -d '$_ar'" || {
      echo "✗ active_release 目录不存在:$_ar" >&2
      exit 1
    }
  fi
  local cand; cand="$(slot_other "$DS_active_slot")"
  echo "  · active=$DS_active_slot → prewarm candidate=$cand(零 Caddy/allowlist/egress 改动)"
  new_operation_id prewarm
  ds_cas_or_die "phase='canary', candidate_slot='$cand', transition_step=0, operation_id='$OP'" 0 "prewarm-begin candidate=$cand"

  _prewarm_fail_recover() {
    local msg="$1"
    echo "✗ L0 prewarm 失败: $msg → 持锁回正至 stable(在线槽零受影响)" >&2
    if ! mutation_lease_live; then
      WAIVER_PRESERVE_ON_UNCERTAIN=1
      if declare -F mark_deploy_recovery_required >/dev/null 2>&1; then
        mark_deploy_recovery_required "L0 prewarm 失锁中断($msg);运行 --recover 回正" || true
      fi
      exit 86
    fi
    if [[ "${CANDIDATE_PREP_RECOVERED:-0}" != 1 ]]; then
      recover_canary_prep "$cand" || {
        WAIVER_PRESERVE_ON_UNCERTAIN=1
        exit 1
      }
    fi
    exit 1
  }

  local reldir=""
  if [[ -n "$CANARY_RELEASE" ]]; then
    reldir="$requested_release"
    echo "── 复用指定 release:$reldir ──"
  else
    WITH_DIST=1
    build_release || _prewarm_fail_recover "build_release 失败"
    reldir="$BUILT_RELEASE"
  fi
  [[ "$DRY" == 1 ]] && reldir="$RELEASES_ROOT/rel-cand-dry"
  assert_release_marker "$reldir" || _prewarm_fail_recover "candidate release 完整 marker 无效"
  assert_release_baseline_security "$reldir" || _prewarm_fail_recover "candidate release baseline 不安全"
  knowledge_planet_plugin_assert_release_compatible "$reldir" "$reldir" \
    || echo "⚠ prewarm candidate Knowledge Planet 插件制品与 DB 不一致(active 不受影响)" >&2
  weibo_plugin_assert_release_compatible "$reldir" "$reldir" \
    || echo "⚠ prewarm candidate Weibo 插件制品与 DB 不一致(active 不受影响)" >&2
  ds_cas_or_die "candidate_release='$(ds_lit "$reldir")', transition_step=1" 1 "prewarm built candidate_release=$reldir"
  bind_emergency_candidate_release "$reldir" || _prewarm_fail_recover "bind_emergency_candidate_release 失败"

  assert_release_capability_for_sessions_pg "$reldir" || _prewarm_fail_recover "sessions-pg capability 门未过"
  assert_lossless_turn_tape_floor "$reldir" || _prewarm_fail_recover "lossless turn tape 地板未过"
  assert_model_authority_floor "$reldir" || _prewarm_fail_recover "model authority 地板未过"
  assert_direct_turn_timeline_pair "$DS_active_release" "$reldir" "prewarm pre-start" || _prewarm_fail_recover "direct timeline 代际不兼容"
  assert_web_storage_rollback_transition "$DS_active_release" "${DS_previous_active_release:-}" "$reldir" "prewarm pre-start" || _prewarm_fail_recover "browser storage rollback 地板不兼容"
  sync_assets_to_pool "$reldir" || _prewarm_fail_recover "sync_assets_to_pool 失败"

  # step2: 严格取消旧热备停机 timer + 清理旧热备进程 + 初始化 candidate slot
  cancel_slot_standby_stop_timer "$cand" || _prewarm_fail_recover "cancel_slot_standby_stop_timer 失败"
  prepare_idle_candidate_slot_for_release "$cand" "$reldir" || _prewarm_fail_recover "prepare_idle_candidate_slot_for_release 失败"
  init_candidate_slot "$cand" "$reldir" || _prewarm_fail_recover "init_candidate_slot 失败"
  ds_cas_or_die "transition_step=2" 2 "prewarm candidate slot $cand initialized"

  # step3: 起 candidate unit + PID/cwd 绑定校验 + 公口深度健康 smoke
  CANDIDATE_PREP_RECOVERED=0
  start_candidate_unit_and_wait "$cand" || _prewarm_fail_recover "candidate unit 启动或私有口自检失败"
  verify_slot_running_release "$cand" "$reldir" || _prewarm_fail_recover "candidate 进程 release 绑定校验失败"
  smoke_candidate_healthz "$(slot_port "$cand")" "$cand" || _prewarm_fail_recover "candidate 公口 /healthz 深度健康未过"
  ds_cas_or_die "transition_step=3" 3 "prewarm candidate unit started + verified"

  # step4: capability matrix preflight
  capability_matrix_preflight "$DS_active_release" "$reldir" || _prewarm_fail_recover "capability matrix preflight 失败"
  ds_cas_or_die "transition_step=4" 4 "prewarm capability matrix preflight ok"

  # 全部候选直连验证在发布 READY 之前完成(此时 step=4 < READY，Caddy 永不路由，在线槽零中断！)
  local target_gen=$((DS_generation + 1))
  if [[ -n "$EMERGENCY_INCIDENT" ]]; then
    echo "  ⚠ dx-declared emergency containment:跳过 candidate regression matrix 与最小功能核"
  else
    if ! run_candidate_release_verification "$cand" "$reldir" "$target_gen"; then
      close_release_verification_run failed || true
      _prewarm_fail_recover "candidate regression gate 失败"
    fi
    if ! minimum_functional_core "canary-ready" "$reldir" "$(slot_port "$cand")"; then
      _prewarm_fail_recover "candidate 最小功能核失败(真 turn / J1-J5)"
    fi
  fi

  # 再次断言 lease 与运行进程绑定，全部验证通过后才发布 READY(空 allowlist、不碰 Caddy!)
  assert_mutation_lease_alive "prewarm-ready" || {
    WAIVER_PRESERVE_ON_UNCERTAIN=1
    if declare -F mark_deploy_recovery_required >/dev/null 2>&1; then
      mark_deploy_recovery_required "L0 prewarm 发布 READY 前失锁;运行 --recover 裁决" || true
    fi
    exit 86
  }
  verify_slot_running_release "$cand" "$reldir" || _prewarm_fail_recover "发布 READY 前进程 release 漂移"

  local salt
  salt="$(openssl rand -hex 16 2>/dev/null || echo "salt-$OP")"
  ds_cas_or_die "generation=$target_gen, cohort_salt='$salt', cohort_percent=0, cohort_allowlist='{}'::bigint[], transition_step=$DS_STEP_CANARY_READY" "$DS_STEP_CANARY_READY" "prewarm READY gen=$target_gen percent=0 allowlist=empty (zero caddy mutation)"
  mark_gate_waivers_committed

  local cand_port cand_priv
  cand_port="$(slot_port "$cand")"
  cand_priv="$(slot_priv "$cand")"
  echo "CANDIDATE_READY slot=$cand port=$cand_port priv_port=$cand_priv release=$reldir sourceCommit=$p3_target_source generation=$((DS_generation)) phase=canary step=$DS_STEP_CANARY_READY cohort_percent=0"
  echo "  下一步 L1 一键切流命令: bash scripts/deploy-v5.sh --stage=cutover --keep-old-standby-sec=900"
  echo "✓ --stage=prewarm 完成(gen=$((DS_generation)) candidate=$cand percent=0 allowlist=空,生产 Caddy/egress 未改动)。"
}

# finalize step2 前置:开启旧槽 cutover-fence(含 ownerId+TTL)并优雅排空；失败或超时默认 fail-closed unfence 后转 aborting(B3+B4)。
finalize_cutover_fence_and_drain_old_slot() { # <old_slot> <cand_slot>
  local old="$1" cand="$2" drain_rc=0 owner_id=""
  owner_id="$(cutover_fence_owner_id)"
  echo "── ②a 旧槽($old)开启 cutover-fence(owner=$owner_id, x-oc-egress-secret)并轮询 cutover-readiness 优雅排空 ──"
  if ! slot_set_cutover_fence "$old" true "$owner_id"; then
    echo "✗ 旧槽($old) cutover-fence 开启失败 → 正向 unfence 并转 aborting 补偿(§8)" >&2
    unfence_cutover_slot_if_needed "$old" "$owner_id" 1 || {
      echo "✗ FATAL: 旧槽($old) unfence 未确认，保留现场供人工/recover 处置" >&2
      WAIVER_PRESERVE_ON_UNCERTAIN=1
      exit 1
    }
    require_mutation_lease_for_compensation "finalize-fence-compensation" || exit 86
    ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize cutover-fence FAILED → aborting"
    abort_continue "$old" "$cand"
    exit 1
  fi
  wait_for_cutover_readiness_drain "$old" "$OC_V5_CUTOVER_DRAIN_WAIT_SEC" "$owner_id" || drain_rc=$?
  if [[ "$drain_rc" == 2 ]]; then
    # B4: 仍有 nonSurvivableInFlight > 0 达到等待上限时，默认严格 fail-closed 回退并解围，绝不以 drain-ws 冒充非 WS 作业排空或强停旧槽！
    echo "✗ 旧槽($old) cutover-readiness 优雅排空超时(nonSurvivableInFlight>0)→ 正向 unfence 并回退，不强停在飞作业(§8)" >&2
    unfence_cutover_slot_if_needed "$old" "$owner_id" 1 || {
      echo "✗ FATAL: 旧槽($old) 排空超时后 unfence 未确认，保留现场" >&2
      WAIVER_PRESERVE_ON_UNCERTAIN=1
      exit 1
    }
    require_mutation_lease_for_compensation "finalize-drain-timeout-compensation" || exit 86
    ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize cutover-readiness timeout → aborting"
    abort_continue "$old" "$cand"
    exit 1
  elif [[ "$drain_rc" != 0 ]]; then
    echo "✗ 旧槽($old) cutover-readiness 探活/围栏核验失败(rc=$drain_rc)→ 正向 unfence 并转 aborting 补偿(§8)" >&2
    unfence_cutover_slot_if_needed "$old" "$owner_id" 1 || {
      echo "✗ FATAL: 旧槽($old) readiness 失败后 unfence 未确认，保留现场" >&2
      WAIVER_PRESERVE_ON_UNCERTAIN=1
      exit 1
    }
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
  [[ -n "${1:-}" ]] && jq -e '.ok == true and .channel == "v5" and .leadership.state == "standby" and .vip == "released"' \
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
  timeout --signal=KILL 8s ssh "$KL_HOST" "curl -fsS --max-time 5 http://172.31.0.1:18892/internal/v5/egress-health" 2>/dev/null || true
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
  local probe=""
  if ! probe="$(slot_priv_control_call "$slot" GET /internal/v5/control-probe "" 5 2>/dev/null)" || [[ -z "$probe" ]]; then
    echo "✗ /internal/v5/control-probe 无响应(端点未就绪 / secret 不匹配)。拒绝。" >&2
    return 1
  fi
  echo "  control-probe: $probe"
  echo "$probe" | grep -q '"ok":true' || { echo "✗ control-probe 非 ok(dispatcher 路由表/PG/持有 VIP 自检未过)" >&2; return 1; }
  echo "  ✓ control-probe 通过"
}
