# shellcheck shell=bash
# v5-commercial-bluegreen-stage.sh — P2-A commercial true blue-green staged cutover,
# lossless SSH private control envelope, owner+TTL cutover-fence, readiness drain,
# guarded hot standby timer, 3-state durable gate-waiver lifecycle, and strict
# allowlist upstream 429/quota fallback helpers (OCV5-963).
#
# Sourced by scripts/deploy-v5.sh (not executed directly).

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/v5-commercial-bluegreen-egress.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/v5-commercial-strict-egress.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/v5-commercial-bluegreen-bundle.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/v5-commercial-bluegreen-runtime.sh"
_reset_commercial_runtime_dual_slot_state

print_deploy_usage() {
  cat <<'USAGE'
用法: scripts/deploy-v5.sh [选项]

L0/L1 真蓝绿分级切流:
  --stage=prewarm                L0 预热:构建 + 空闲槽启动 + /healthz + 固定矩阵与最小功能核
                                 (全程直打候选槽端口,不改生产 Caddy/allowlist/egress,对在线槽零中断),
                                 通过后停在 phase=canary,step=10(READY),cohort_percent=0 并输出 CANDIDATE_READY
  --stage=cutover                L1 切流:旧槽能力协商 + cutover-fence(ownerId+TTL) → 立即 Caddy 原子切流(新连接落新槽) →
                                 desired CAS + refresh-desired + 四门槛 → 旧槽优雅排空(有在飞不踢 4509,归零后静默迁移空闲 WS) → 热备/stable
  --keep-old-standby-sec=<N>     切流后旧槽热备秒数(cutover/双槽 deploy 默认 900 即 15 分钟;传 0 立即停旧槽;legacy --finalize 默认 0)
  --single-slot-idle             普通 deploy 显式禁用双槽优雅排空，回退原单槽原地重启 + 强空窗(commercial_wait_for_cutover_idle)
  --require-dual-slot            普通 --with-dist 严格双槽；允许同镜像的隔离 runtime 换版，拒绝单槽降级
  --drain-ws-on-timeout          已弃用(fail-closed:有在飞 nonSurvivableInFlight>0 时严禁强踢 4509,仅在归零且无活跃回合时迁移空闲 WS)

常规与队列/灰度选项:
  --with-dist                    同时构建/复用前端 dist
  --egress                       同步构建并切换 openclaude-v5-egress(禁止与 --stage=prewarm 同用)
  --canary[=<rel>]               启动双 master canary(可路由灰度入口)
  --promote=<0..100>             调整 canary cohort 灰度比例(禁止用于 --stage=prewarm 零路由预热态)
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

# ── 严格单 JSON 对象断言(B1/B3/B5: 防 jq-1.6 对空串/纯空白体返回 0 假绿!) ──────

_jq_object_match() { # <json_text> [jq_extra_args...] <object_predicate_expr>
  local json_text="$1"
  shift
  [[ -n "${json_text//[[:space:]]/}" ]] || return 1
  local argc=$#
  (( argc >= 1 )) || return 2
  local expr="${!argc}"
  local -a args=()
  local i=1
  while (( i < argc )); do
    args+=("${!i}")
    i=$((i + 1))
  done
  jq -e -s "${args[@]}" "length == 1 and (.[0] | type == \"object\" and (${expr}))" >/dev/null 2>&1 <<<"$json_text"
}

# ── 孤儿 .gate-waivers/* 三态持久生命周期管理 (B8: 默认未知=保留!) ──────────────

# 切流/放量/保留在线生效时置位，保留本次声明的 waiver marker(供下次普通发布还债)。
mark_gate_waivers_committed() {
  WAIVER_COMMITTED=1
  WAIVER_REVOKED=0
  if [[ -n "${WAIVER_COMMITTED_FILE:-}" ]]; then
    : > "$WAIVER_COMMITTED_FILE" 2>/dev/null || true
  fi
  if [[ -n "${WAIVER_REVOKED_FILE:-}" ]]; then
    rm -f -- "$WAIVER_REVOKED_FILE" 2>/dev/null || true
  fi
}

# 仅在已明确证明“未放量/已回退”时调用（pre-exposure 失败、recover_canary_prep、abort_continue、补偿完成）。
mark_gate_waivers_revoked() {
  [[ "${WAIVER_COMMITTED:-0}" == 1 ]] && return 0
  if [[ -n "${WAIVER_COMMITTED_FILE:-}" && -f "$WAIVER_COMMITTED_FILE" ]]; then
    return 0
  fi
  WAIVER_REVOKED=1
  if [[ -n "${WAIVER_REVOKED_FILE:-}" ]]; then
    : > "$WAIVER_REVOKED_FILE" 2>/dev/null || true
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

# 孤儿 .gate-waivers/* 精准清理(B8 三态：committed / revoked / unknown-default-preserve):
# - 若已提交、保留候选(rc=78/79)、失锁/信号(rc=86/>=128) → 保留债!
# - 默认未知态（未显式落盘 WAIVER_REVOKED_FILE）→ 保守保留债！杜绝 CAS 已提交但回执丢/子进程普通 rc=1 误销债。
# - 仅当持有明确 revoked 证据时，按 exact deploy_id==$MUTATION_DEPLOY_ID 删除本次新写 marker。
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
    echo "  · 终态不确定(WAIVER_PRESERVE_ON_UNCERTAIN=1)→ 保守保留门禁豁免 marker 供 --recover 对账" >&2
    return 0
  fi
  if [[ "$exit_rc" == 78 || "$exit_rc" == 79 || "$exit_rc" == 86 || "$exit_rc" -ge 128 ]]; then
    echo "  · 退出码 rc=$exit_rc(候选保留/失锁/中断)→ 保守保留门禁豁免 marker，禁止当作孤儿清理" >&2
    return 0
  fi
  local is_revoked=0
  if [[ "${WAIVER_REVOKED:-0}" == 1 ]]; then
    is_revoked=1
  elif [[ -n "${WAIVER_REVOKED_FILE:-}" && -f "$WAIVER_REVOKED_FILE" ]]; then
    is_revoked=1
  fi
  if [[ "$is_revoked" != 1 ]]; then
    echo "  · 终态未取得明确撤销/未放量证据(revoked!=1)→ 默认保守保留门禁豁免 marker" >&2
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
    local b64 res=""
    b64="$(jq -cn --arg dir "$GATE_WAIVER_DIR" --arg key "$k" --arg expected "$deploy_id" '{dir:$dir,key:$key,expected:$expected}' | base64 -w0)"
    res="$(timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
dir="$(jq -r '.dir' <<<"$req")"
key="$(jq -r '.key' <<<"$req")"
expected_id="$(jq -r '.expected' <<<"$req")"
marker="$dir/$key"
if [[ ! -f "$marker" ]]; then
  echo ABSENT
  exit 0
fi
matched=0
if grep -qxF "deploy_id=${expected_id}" "$marker" 2>/dev/null; then
  matched=1
elif command -v jq >/dev/null 2>&1 && jq -e -s --arg id "$expected_id" 'length == 1 and (.[0] | type == "object" and .deploy_id == $id)' "$marker" >/dev/null 2>&1; then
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
        echo "  ✓ 已清理本次已撤销的孤儿门禁豁免 marker:key=$k(deploy_id=$deploy_id)" >&2
        ;;
      PRESERVED)
        echo "  · 保留非本次 deploy_id 的历史门禁豁免 marker:key=$k(expected=$deploy_id)" >&2
        ;;
    esac
  done
  DECLARED_WAIVER_KEYS=()
  return 0
}

# ── 外部 429/配额耗尽脆弱渠道解耦 (B9: 无环境变量旁路 + 严格安全路径白名单; B11) ─

_v5_read_release_source_commit() { # <release_dir>
  local reldir="$1" raw=""
  [[ -n "$reldir" ]] || return 1
  if [[ -f "$reldir/.complete" ]]; then
    raw="$(jq -r '.sourceCommit // ""' "$reldir/.complete" 2>/dev/null || true)"
  elif [[ "$DRY" != 1 && -n "${KL_HOST:-}" ]]; then
    local abs="$reldir"
    [[ "$abs" == /* ]] || abs="${RELEASES_ROOT:-/opt/openclaude/releases}/$abs"
    local b64; b64="$(printf '%s' "$abs/.complete" | base64 -w0)"
    raw="$(timeout --signal=KILL 5s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
p="$(printf '%s' "$1" | base64 -d)"
jq -r '.sourceCommit // ""' "$p" 2>/dev/null || true
REMOTE
    )"
  fi
  [[ "$raw" =~ ^[0-9a-f]{40}$ ]] || return 1
  printf '%s\n' "$raw"
}

# 返回 0 = 本批 diff 触碰了非白名单/共享/grok 路径，或两端制品 SHA 证据不足(fail-closed 禁降级)；
# 返回 1 = 权威 active 制品与候选制品不可变 SHA 区间内**所有**变更文件均位于严格不影响 Grok 的安全白名单内。
v5_channel_source_touched_in_diff() { # <channel> [candidate_release] [active_release]
  local channel="$1" candidate_release="${2:-}" active_release="${3:-}" repo="${REPO_ROOT:-.}"
  local base="" target="" changed="" worktree_changed="" cached_changed="" all_changed="" head_sha=""
  local safe_allowlist_re=""
  case "$channel" in
    grok)
      # B9 严格安全路径白名单：仅明确纯前端/文档/E2E/CI/独立外围通道/systemd 单元文件可视为不影响 Grok；
      # 任何共享后端/gateway(sessionManager/sessionTurnRunner)/commercial(bridge/egress/fallbackTransport)/protocol/未知路径一律默认受影响!
      safe_allowlist_re='^(packages/web-react/|docs/|e2e/|\.github/|packages/channels/|packages/mcp-memory/|deploy/v5/[^/]+\.service$)'
      ;;
    *)
      return 0
      ;;
  esac

  # B9: 严禁环境变量覆盖两端 SHA! 必须严格从权威 active 制品与候选制品 .complete 解析不可变 40-hex SHA。
  local active_ref="${active_release:-${DS_active_release:-}}"
  if [[ -z "$active_ref" && -n "${ACTIVE_SRC:-}" && -L "$ACTIVE_SRC" ]]; then
    active_ref="$(readlink -f "$ACTIVE_SRC" 2>/dev/null || true)"
  fi
  if [[ -n "$active_ref" ]]; then
    base="$(_v5_read_release_source_commit "$active_ref" || true)"
  elif [[ -n "${ACTIVE_RELEASE_SOURCE_COMMIT:-}" && "${ACTIVE_RELEASE_SOURCE_COMMIT}" =~ ^[0-9a-f]{40}$ ]]; then
    base="$ACTIVE_RELEASE_SOURCE_COMMIT"
  fi

  if [[ -n "$candidate_release" ]]; then
    target="$(_v5_read_release_source_commit "$candidate_release" || true)"
  fi
  if [[ -z "$target" && -n "${BUILT_RELEASE_SOURCE_COMMIT:-}" && "${BUILT_RELEASE_SOURCE_COMMIT}" =~ ^[0-9a-f]{40}$ ]]; then
    target="$BUILT_RELEASE_SOURCE_COMMIT"
  fi
  # 若同时存在 BUILT_RELEASE_SOURCE_COMMIT 与制品 .complete，必须严格相等防错配!
  if [[ -n "$candidate_release" && -f "$candidate_release/.complete" && -n "${BUILT_RELEASE_SOURCE_COMMIT:-}" ]]; then
    local file_sha; file_sha="$(_v5_read_release_source_commit "$candidate_release" || true)"
    [[ -n "$file_sha" && "$file_sha" == "$BUILT_RELEASE_SOURCE_COMMIT" ]] || return 0
  fi

  [[ "$base" =~ ^[0-9a-f]{40}$ && "$target" =~ ^[0-9a-f]{40}$ ]] || return 0
  git -C "$repo" cat-file -e "${base}^{commit}" >/dev/null 2>&1 || return 0
  git -C "$repo" cat-file -e "${target}^{commit}" >/dev/null 2>&1 || return 0

  changed="$(git -C "$repo" diff --name-only --no-renames "${base}..${target}" 2>/dev/null)" || return 0
  head_sha="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
  if [[ -n "$head_sha" && "$target" == "$head_sha" ]]; then
    worktree_changed="$(git -C "$repo" diff --name-only --no-renames "$target" 2>/dev/null)" || return 0
    cached_changed="$(git -C "$repo" diff --cached --name-only --no-renames 2>/dev/null)" || return 0
  fi
  all_changed="$(printf '%s\n%s\n%s\n' "$changed" "$worktree_changed" "$cached_changed" | sed '/^$/d')"
  [[ -n "$all_changed" ]] || return 1

  # herestring 逐行白名单校验（零 pipeline / 零 SIGPIPE）；任何一行命中白名单之外或含 grok 即视为受影响(return 0)！
  local line
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    if [[ "$line" =~ [Gg][Rr][Oo][Kk] ]] || [[ ! "$line" =~ $safe_allowlist_re ]]; then
      return 0
    fi
  done <<<"$all_changed"
  return 1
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
      if ! printf '%s|%s\n' "$SMOKE_TURN_QUOTA_FALLBACK_MODEL" "$SMOKE_TURN_QUOTA_FALLBACK_REASON" > "$QUOTA_FALLBACK_STATE_FILE"; then
        echo "✗ 写入并行降级通知文件失败($QUOTA_FALLBACK_STATE_FILE)→ fail-closed 阻断。" >&2
        return 1
      fi
    fi
    echo "  ⚠ [QUOTA_FALLBACK] 外部渠道 model=grok-build 上游 429/配额耗尽(rc=4)，且权威制品不可变 SHA diff 全在安全白名单内 → 软告警降级至 deepseek-v4-flash(不写入阻断性 .gate-waivers/grok-live-validation)" >&2
    echo "  QUOTA_FALLBACK_AUDIT channel=grok from_model=grok-build fallback_model=deepseek-v4-flash reason=upstream_quota_exhausted lane=$lane release=$release"
    return 0
  fi
  echo "✗ 真 turn 矩阵阻断(model=$model port=$port rc=4):上游 429/配额耗尽，但本批 diff 触碰了非白名单/共享/grok 源码(或两端制品 SHA 证据不足)→ 严格 fail-closed 阻断。" >&2
  return 1
}

# ── P3 双 master 私有控制口无损信封 / owner+TTL 围栏 / 排空 / 热备 / 槽位助手 ───

# 私有诊断控制口 healthz(RFC D3;$1=slot)。dry:合成健康体。
slot_priv_healthz() {
  local slot="$1" request_timeout="${2:-5}" priv; priv="$(slot_priv "$slot")"
  if [[ "$DRY" == 1 ]]; then echo '{"ok":true,"channel":"v5","slot":"'"$slot"'","leadership":{"state":"standby","slot":"'"$slot"'"},"vip":"released"}'; return 0; fi
  timeout --signal=KILL "${request_timeout}s" \
    ssh "$KL_HOST" "curl -fsS --max-time '$request_timeout' http://127.0.0.1:${priv}/healthz" 2>/dev/null || true
}

# 统一私有控制口调用(B3a + W1 + W2):
# - 将全部参数打包为单个 base64 JSON 信封通过 `bash -s -- <b64>` 传输，100% 无损跨越 OpenSSH `sh -c` 拼接边界
#   (彻底消灭空 body 丢失与 POST JSON 引号拆分);
# - 单次 SSH + 本地 timeout(KILL) 钉死端到端墙钟预算;
# - OC_EGRESS_SECRET 仅在远端读取并经 curl `--config -`(stdin) 传递，绝不进入本地/远端 argv!
slot_priv_control_call() { # <slot> <method> <path> [json_body] [timeout_sec]
  local slot="$1" method="$2" path="$3" body="${4:-}" req_timeout="${5:-5}" priv req_b64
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
          printf '{"ok":true,"slot":"%s","fencing":true,"ownerId":"%s","fenceOwnerId":"%s","expiresAtMs":9999999999999,"fenceExpiresAtMs":9999999999999}\n' "$slot" "$oid" "$oid"
        else
          printf '{"ok":true,"slot":"%s","fencing":%s}\n' "$slot" "$f"
        fi
        ;;
      /internal/v5/cutover-readiness*)
        if [[ "$path" == *"capabilities=1"* ]]; then
          printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"inFlightTrackerV2":true,"platformBundleRefreshSupported":true,"capabilities":{"inFlightTrackerV2":true,"platformBundleRefreshSupported":true},"activeFlow":0,"activeTurnDispatches":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$slot"
        elif [[ -n "${CUTOVER_FENCED_SLOT:-}" && "${CUTOVER_FENCED_SLOT:-}" == "$slot" ]]; then
          printf '{"ok":true,"slot":"%s","fencing":true,"fenceOwnerId":"%s","fenceExpiresAtMs":9999999999999,"inFlightTrackerV2":true,"activeFlow":0,"activeTurnDispatches":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$slot" "${CUTOVER_FENCE_OWNER_ID:-dry-owner}"
        else
          printf '{"ok":true,"slot":"%s","fencing":false,"inFlightTrackerV2":true,"activeFlow":0,"activeTurnDispatches":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$slot"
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
  req_b64="$(jq -cn \
    --arg envFile "$V5_ENV" \
    --argjson timeoutSec "$req_timeout" \
    --arg method "$method" \
    --argjson privPort "$priv" \
    --arg path "$path" \
    --arg body "$body" \
    '{envFile:$envFile,timeoutSec:$timeoutSec,method:$method,privPort:$privPort,path:$path,body:$body}' | base64 -w0)" || return 1
  timeout --signal=KILL "$((req_timeout + 3))s" \
    ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req_json="$(printf '%s' "$1" | base64 -d)"
env_file="$(jq -r '.envFile' <<<"$req_json")"
req_timeout="$(jq -r '.timeoutSec' <<<"$req_json")"
method="$(jq -r '.method' <<<"$req_json")"
priv="$(jq -r '.privPort' <<<"$req_json")"
path="$(jq -r '.path' <<<"$req_json")"
body="$(jq -r '.body' <<<"$req_json")"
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

_prewarm_only_state_path() {
  printf '%s\n' "${PREWARM_ONLY_STATE_FILE:-${RELEASES_ROOT:-/opt/openclaude/releases}/.prewarm-only.state}"
}

_candidate_prevlink_path() { # <slot>
  printf '%s\n' "${CANDIDATE_PREVLINK_ROOT:-${RELEASES_ROOT:-/opt/openclaude/releases}}/.candidate-prevlink-$1"
}

CANDIDATE_SYMLINK_FLIPPED="${CANDIDATE_SYMLINK_FLIPPED:-0}"

_write_prewarm_only_state() { # <generation> <candidate_slot> <candidate_release>
  local gen="$1" cand="$2" rel="$3"
  [[ "$DRY" == 1 ]] && return 0
  local remote_path payload b64
  remote_path="$(_prewarm_only_state_path)"
  payload="$(jq -cn --arg gen "$gen" --arg cand "$cand" --arg rel "$rel" --arg op "${OP:-}" \
    '{generation:$gen,candidateSlot:$cand,candidateRelease:$rel,operationId:$op}')" || return 1
  b64="$(jq -cn --arg path "$remote_path" --arg data "$payload" '{path:$path,data:$data}' | base64 -w0)"
  timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
path="$(jq -r '.path' <<<"$req")"
data="$(jq -r '.data' <<<"$req")"
tmp="${path}.tmp.$$"
umask 077
mkdir -p "$(dirname "$path")"
printf '%s\n' "$data" >"$tmp"
chmod 600 "$tmp"
sync -f "$tmp" || sync
mv -f "$tmp" "$path"
REMOTE
}

_clear_prewarm_only_state() {
  [[ "$DRY" == 1 ]] && return 0
  local remote_path prev_a prev_b b64
  remote_path="$(_prewarm_only_state_path)"
  prev_a="$(_candidate_prevlink_path A)"
  prev_b="$(_candidate_prevlink_path B)"
  b64="$(jq -cn --arg path "$remote_path" --arg a "$prev_a" --arg b "$prev_b" '{path:$path,a:$a,b:$b}' | base64 -w0)"
  timeout --signal=KILL 8s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
path="$(jq -r '.path' <<<"$req")"
prev_a="$(jq -r '.a' <<<"$req")"
prev_b="$(jq -r '.b' <<<"$req")"
rm -f "$path" "$prev_a" "$prev_b"
REMOTE
}

# B2: 禁止对 --stage=prewarm 产出的零路由 READY 候选直接 --promote(无 Caddy matcher 会导致库里放量但流量仍打旧槽)。
assert_not_prewarm_only_for_promote() {
  [[ "$DRY" == 1 ]] && return 0
  local remote_path b64 raw=""
  remote_path="$(_prewarm_only_state_path)"
  b64="$(printf '%s' "$remote_path" | base64 -w0)"
  raw="$(timeout --signal=KILL 8s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
path="$(printf '%s' "$1" | base64 -d)"
[[ -f "$path" ]] && cat "$path"
REMOTE
  )"
  [[ -n "${raw//[[:space:]]/}" ]] || return 0
  if _jq_object_match "$raw" --arg gen "${DS_generation:-}" --arg cand "${DS_candidate_slot:-}" \
    '.generation == $gen and .candidateSlot == $cand'; then
    echo "✗ 当前 candidate($DS_candidate_slot, gen=$DS_generation) 处于 --stage=prewarm 零路由预热态(未安装 Caddy matcher)，禁止直接 --promote 放量！" >&2
    echo "  请执行 L1 一键切流: bash scripts/deploy-v5.sh --stage=cutover --keep-old-standby-sec=900" >&2
    return 1
  fi
  return 0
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
  local remote_path payload b64
  remote_path="$(_cutover_fence_remote_state_path)"
  if [[ "$DRY" == 1 ]]; then
    _record_cutover_fenced_slot "$slot" "$owner_id"
    return 0
  fi
  payload="$(jq -cn \
    --arg slot "$slot" \
    --arg ownerId "$owner_id" \
    --arg deployId "${MUTATION_DEPLOY_ID:-}" \
    --argjson ttlMs "$ttl_ms" \
    --arg generation "${DS_generation:-0}" \
    --arg operationId "${OP:-${MUTATION_DEPLOY_ID:-}}" \
    --arg recordedAt "$(date -Is)" \
    '{slot:$slot,ownerId:$ownerId,deployId:$deployId,ttlMs:$ttlMs,generation:$generation,operationId:$operationId,recordedAt:$recordedAt}')" || return 1
  b64="$(jq -cn --arg path "$remote_path" --arg data "$payload" '{path:$path,data:$data}' | base64 -w0)"
  timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' || return 1
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
path="$(jq -r '.path' <<<"$req")"
data="$(jq -r '.data' <<<"$req")"
tmp="${path}.tmp.$$"
umask 077
mkdir -p "$(dirname "$path")"
printf '%s\n' "$data" >"$tmp"
chmod 600 "$tmp"
sync -f "$tmp" || sync
mv -f "$tmp" "$path"
sync -f "$(dirname "$path")" || sync
REMOTE
  _record_cutover_fenced_slot "$slot" "$owner_id"
}

_read_remote_cutover_fence_state() {
  [[ "$DRY" == 1 ]] && return 0
  local remote_path b64
  remote_path="$(_cutover_fence_remote_state_path)"
  b64="$(printf '%s' "$remote_path" | base64 -w0)"
  timeout --signal=KILL 8s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
path="$(printf '%s' "$1" | base64 -d)"
if [[ -f "$path" ]]; then cat "$path"; fi
REMOTE
}

_clear_remote_cutover_fence_state() { # [expected_owner]
  local expected_owner="${1:-}"
  _record_cutover_fenced_slot "" ""
  [[ "$DRY" == 1 ]] && return 0
  local remote_path b64
  remote_path="$(_cutover_fence_remote_state_path)"
  b64="$(jq -cn --arg path "$remote_path" --arg owner "$expected_owner" '{path:$path,owner:$owner}' | base64 -w0)"
  timeout --signal=KILL 8s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE' 2>/dev/null || true
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
path="$(jq -r '.path' <<<"$req")"
expected_owner="$(jq -r '.owner' <<<"$req")"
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

# B3b+C4: 首次启用 L1 cutover-fence 前只读协商旧槽 owner+TTL 能力(可选强制要求 inFlightTrackerV2=true)；不支持则 fail-closed！
assert_slot_owned_fence_capability() { # <slot> [require_tracker_v2=0]
  local slot="$1" require_v2="${2:-0}" resp=""
  LAST_CUTOVER_CAPABILITIES_JSON=""
  echo "── 协商旧槽($slot) cutover-fence owner+TTL 能力(只读 GET ?capabilities=1)──"
  if ! resp="$(slot_priv_control_call "$slot" GET "/internal/v5/cutover-readiness?capabilities=1" "" 5)"; then
    echo "✗ 旧槽($slot) cutover-readiness 能力协商失败(端点不可达/鉴权失败) — 保持原状拒绝开围栏" >&2
    return 1
  fi
  if ! _jq_object_match "$resp" --arg slot "$slot" \
    '.ok == true and .slot == $slot and .fenceOwnerSupported == true and .fenceTtlSupported == true'; then
    echo "✗ 旧槽($slot) 版本过旧，不支持 ownerId+TTL cutover-fence(缺 fenceOwnerSupported/fenceTtlSupported) — fail-closed 保持原状:$resp" >&2
    return 1
  fi
  if [[ "$require_v2" == 1 ]] && ! _jq_object_match "$resp" \
    '(.inFlightTrackerV2 == true) or ((.capabilities | type) == "object" and .capabilities.inFlightTrackerV2 == true)'; then
    echo "✗ 旧槽($slot) 未宣告 inFlightTrackerV2=true(旧版 tracker 存在 MiniMax/媒体漏计风险) — fail-closed 回退单槽强空窗:$resp" >&2
    return 1
  fi
  LAST_CUTOVER_CAPABILITIES_JSON="$resp"
  local pre_inflight pre_ws
  pre_inflight="$(jq -r '.nonSurvivableInFlight // 0' <<<"$resp" 2>/dev/null || echo 0)"
  pre_ws="$(jq -r '.activeBrowserWs // 0' <<<"$resp" 2>/dev/null || echo 0)"
  echo "  ✓ 旧槽($slot) 已确认支持 ownerId+TTL cutover-fence$([[ "$require_v2" == 1 ]] && echo '+inFlightTrackerV2')(当前 nonSurvivableInFlight=$pre_inflight activeBrowserWs=$pre_ws)"
  return 0
}

# 开启/关闭旧槽准入围栏 POST /internal/v5/cutover-fence(含 ownerId + ttlMs; B3a+B3b)。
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
      echo "✗ 持久化远端 cutover-fence 状态失败($(_cutover_fence_remote_state_path));拒绝开启围栏" >&2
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
    # B3a: 与真实服务端 cutoverReadiness.ts 对齐(POST 返回 ownerId 及兼容 fenceOwnerId)
    if ! _jq_object_match "$resp" --arg slot "$slot" --arg owner "$owner_id" \
      '.ok == true and .slot == $slot and .fencing == true and ((.ownerId // .fenceOwnerId // "") == $owner)'; then
      echo "✗ slot=$slot cutover-fence(enabled=true) 响应/owner 校验未过:$resp" >&2
      unfence_cutover_slot_if_needed "$slot" "$owner_id" 0 || true
      return 1
    fi
  else
    if ! _jq_object_match "$resp" --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false'; then
      echo "✗ slot=$slot cutover-fence(enabled=false) 响应异常:$resp" >&2
      return 1
    fi
    _clear_remote_cutover_fence_state "$owner_id"
  fi
  echo "  ✓ slot=$slot cutover-fence enabled=$enabled($resp)"
  return 0
}

# 解除旧槽 cutover-fence 并正向核验 GET /internal/v5/cutover-readiness 确认同槽单 JSON 对象 fencing==false(B3a+B3b)。
# - allow_force=1 必须先证明仍持有 mutation lease，禁止失锁旧控制器强制解新操作的围栏!
# - 父 EXIT 无参调用时直接从远端持久 .cutover-fence.state 接管（仅匹配本 MUTATION_DEPLOY_ID）。
unfence_cutover_slot_if_needed() { # [explicit_slot] [explicit_owner] [allow_force]
  local explicit_slot="${1:-}" explicit_owner="${2:-}" allow_force="${3:-0}"
  local slot="$explicit_slot" owner_id="$explicit_owner"
  local remote_json="" remote_slot="" remote_owner="" remote_deploy_id=""

  if [[ "$allow_force" == 1 && "$DRY" != 1 ]]; then
    if declare -F mutation_lease_live >/dev/null 2>&1 && ! mutation_lease_live; then
      echo "✗ unfence_cutover_slot_if_needed: 未持有有效 mutation lease，拒绝 force 解围！" >&2
      return 1
    fi
  fi

  remote_json="$(_read_remote_cutover_fence_state)"
  if [[ -n "${remote_json//[[:space:]]/}" ]] && _jq_object_match "$remote_json" 'true'; then
    remote_slot="$(jq -r '.slot // ""' <<<"$remote_json" 2>/dev/null || true)"
    remote_owner="$(jq -r '.ownerId // ""' <<<"$remote_json" 2>/dev/null || true)"
    remote_deploy_id="$(jq -r '.deployId // ""' <<<"$remote_json" 2>/dev/null || true)"
  fi

  # 父 EXIT 接管路径（无显式 slot 且非 force）：仅接管属于本 MUTATION_DEPLOY_ID 的持久围栏记录
  if [[ -z "$slot" ]]; then
    if [[ -n "$remote_slot" ]]; then
      if [[ "$allow_force" != 1 && -n "${MUTATION_DEPLOY_ID:-}" && "$MUTATION_DEPLOY_ID" != "<none>" \
        && -n "$remote_deploy_id" && "$remote_deploy_id" != "$MUTATION_DEPLOY_ID" ]]; then
        return 0
      fi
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

  if [[ "$allow_force" != 1 && -n "$explicit_owner" && -n "$remote_owner" && "$remote_owner" != "$explicit_owner" ]]; then
    echo "⚠ 检测到远端 cutover-fence 属于新 owner($remote_owner != $explicit_owner)，跳过过期进程解围" >&2
    return 1
  fi
  [[ -n "$owner_id" ]] || owner_id="${remote_owner:-${CUTOVER_FENCE_OWNER_ID:-}}"

  local rd=""
  if rd="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5 2>/dev/null)" \
    && _jq_object_match "$rd" --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false'; then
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
    if [[ "$allow_force" == 1 ]] \
      && ! _jq_object_match "$resp" --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false'; then
      resp="$(slot_priv_control_call "$slot" POST /internal/v5/cutover-fence '{"enabled":false,"force":true}' 5 2>/dev/null || true)"
    fi
    if _jq_object_match "$resp" --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false'; then
      if [[ "$DRY" == 1 ]]; then
        _clear_remote_cutover_fence_state ""
        echo "  ✓ [dry-run] 旧槽($slot) cutover-fence 已解除并核验(fencing=false)" >&2
        return 0
      fi
      rd="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5 2>/dev/null || true)"
      if _jq_object_match "$rd" --arg slot "$slot" '.ok == true and .slot == $slot and .fencing == false'; then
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
    if ! _jq_object_match "$resp" --arg slot "$slot" --arg owner "$expected_owner" '
      .ok == true
      and .slot == $slot
      and .fencing == true
      and ($owner == "" or (.fenceOwnerId // "") == $owner)
    '; then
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

# B4: 最终停旧槽(standby=0 或 resume)前续约/重新施加同 owner 围栏并再次证明 nonSurvivableInFlight == 0！
renew_cutover_fence_and_verify_zero_inflight() { # <slot> [owner_id]
  local slot="$1" owner_id="${2:-$(cutover_fence_owner_id)}"
  echo "── 最终停机前续约旧槽($slot) cutover-fence(owner=$owner_id)并复核 nonSurvivableInFlight==0 ──"
  if ! slot_set_cutover_fence "$slot" true "$owner_id"; then
    echo "✗ 旧槽($slot) 停机前 fence 续约/施加失败 → 保留旧槽不停机" >&2
    return 1
  fi
  if ! wait_for_cutover_readiness_drain "$slot" 30 "$owner_id"; then
    echo "✗ 旧槽($slot) 停机前复核仍有不可迁移在飞任务或围栏失守 → 保留旧槽不停机" >&2
    return 1
  fi
  return 0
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

# 取消针对指定 slot 的延时停机热备 timer(B5: 仅接受明确 not-found；systemctl show 失败立返非零!).
cancel_slot_standby_stop_timer() { # <slot>
  local slot="$1"
  local timer_unit="openclaude-v5-standby-stop-${slot}"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 清理残留热备定时停机 timer(${timer_unit}.timer)"
    return 0
  fi
  local b64; b64="$(printf '%s' "$timer_unit" | base64 -w0)"
  timeout --signal=KILL 15s ssh "$KL_HOST" "bash -s -- $b64" <<'REMOTE'
set -Eeuo pipefail
u="$(printf '%s' "$1" | base64 -d)"
for suffix in timer service; do
  unit="${u}.${suffix}"
  load_state="$(systemctl show -p LoadState --value "$unit")"
  if [[ -z "$load_state" ]]; then
    echo "systemctl show returned empty LoadState for $unit" >&2
    exit 1
  fi
  if [[ "$load_state" != "not-found" ]]; then
    systemctl stop "$unit"
    systemctl reset-failed "$unit" 2>/dev/null || true
  fi
done
REMOTE
}

# 生成受 mutation lock + PG deploy_state(PGPASSFILE 零凭据入 argv) + MainPID cwd + 严格单对象 /healthz +
# 停机前施加 owned cutover-fence 与二次 nonSurvivableInFlight==0 核验保护的停机脚本(B4 + B5)。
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
TIMER_OWNER="standby-timer:gen-\${EXPECTED_GEN}"
PGPASS_TMP=""
cleanup_guard() {
  [[ -n "\$PGPASS_TMP" ]] && rm -f -- "\$PGPASS_TMP"
}
trap cleanup_guard EXIT

# 1. 非阻塞获取生产 mutation 锁：有任何发布/恢复/切换在跑时直接放弃停机
mkdir -p "\$(dirname "\$LOCK_FILE")"
exec 9>"\$LOCK_FILE"
if ! flock -n 9; then
  echo "skip standby stop: production mutation lock busy (\$LOCK_FILE)" >&2
  exit 0
fi

# 2. 重读权威 PG deploy_state（使用 PGPASSFILE/环境变量，绝不把含密码的 DSN 拼入 psql argv!）
[[ -r "\$ENV_FILE" ]] || { echo "skip standby stop: env file unreadable" >&2; exit 0; }
db_url="\$(grep -E '^DATABASE_URL=' "\$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
[[ -n "\$db_url" ]] || { echo "skip standby stop: DATABASE_URL missing" >&2; exit 0; }
PGPASS_TMP="\$(mktemp /tmp/oc-standby-pgpass.XXXXXX)"
chmod 600 "\$PGPASS_TMP"
pg_env="\$(DB_URL="\$db_url" PGPASS_OUT="\$PGPASS_TMP" python3 - <<'PY' 2>/dev/null || true
import os, urllib.parse, shlex
u = urllib.parse.urlparse(os.environ["DB_URL"])
host = u.hostname or "127.0.0.1"
port = str(u.port or 5432)
user = urllib.parse.unquote(u.username or "")
pw = urllib.parse.unquote(u.password or "")
db = (u.path or "/").lstrip("/") or "postgres"
if pw:
    esc = lambda s: s.replace("\\\\", "\\\\\\\\").replace(":", "\\\\:")
    with open(os.environ["PGPASS_OUT"], "w") as f:
        f.write(f"{esc(host)}:{esc(port)}:{esc(db)}:{esc(user)}:{esc(pw)}\\n")
print(f"PGHOST={shlex.quote(host)} PGPORT={shlex.quote(port)} PGUSER={shlex.quote(user)} PGDATABASE={shlex.quote(db)}")
PY
)"
if [[ -z "\$pg_env" ]]; then
  echo "skip standby stop: failed to parse DATABASE_URL safely" >&2
  exit 0
fi
eval "export \$pg_env PGPASSFILE=\$PGPASS_TMP"
row="\$(psql -At -F '|' -c "SELECT generation || '|' || phase || '|' || active_slot || '|' || coalesce(candidate_slot,'') || '|' || desired_leader_slot || '|' || desired_control_slot FROM deploy_state WHERE singleton = true;" 2>/dev/null || true)"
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

# 4. 正向核验私有 /healthz（严格单 JSON 对象，拒绝空串/纯空白体!）
hz="\$(curl -fsS --max-time 5 "http://127.0.0.1:\${OLD_PRIV}/healthz" 2>/dev/null || true)"
if [[ -z "\${hz//[[:space:]]/}" ]] || ! jq -e -s --arg slot "\$OLD_SLOT" 'length == 1 and (.[0] | type == "object" and .ok == true and .channel == "v5" and (.slot // \$slot) == \$slot and .leadership.state == "standby" and .vip == "released")' >/dev/null 2>&1 <<<"\$hz"; then
  echo "skip standby stop: private /healthz did not positively confirm standby+vip released: \$hz" >&2
  exit 0
fi

# 5. B4: 停机前施加短期 owned cutover-fence 封住新准入，再正向核验 nonSurvivableInFlight == 0!
secret="\$(grep -E '^OC_EGRESS_SECRET=' "\$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
if [[ -z "\$secret" || "\$secret" =~ [[:cntrl:]] ]]; then
  echo "skip standby stop: invalid OC_EGRESS_SECRET" >&2
  exit 0
fi
secret_esc="\${secret//\\\\/\\\\\\\\}"
secret_esc="\${secret_esc//\\"/\\\\\\"}"
fence_body="\$(jq -cn --arg ownerId "\$TIMER_OWNER" '{enabled:true,ownerId:\$ownerId,ttlMs:60000}')"
fresp="\$(printf 'header = "x-oc-egress-secret: %s"\nheader = "Content-Type: application/json"\n' "\$secret_esc" | curl -fsS --max-time 5 --config - -X POST --data-binary "\$fence_body" "http://127.0.0.1:\${OLD_PRIV}/internal/v5/cutover-fence" 2>/dev/null || true)"
if [[ -z "\${fresp//[[:space:]]/}" ]] || ! jq -e -s --arg slot "\$OLD_SLOT" --arg owner "\$TIMER_OWNER" 'length == 1 and (.[0] | type == "object" and .ok == true and .slot == \$slot and .fencing == true and ((.ownerId // .fenceOwnerId // "") == \$owner))' >/dev/null 2>&1 <<<"\$fresp"; then
  echo "skip standby stop: could not acquire owned fence before stop: \$fresp" >&2
  exit 0
fi

rd="\$(printf 'header = "x-oc-egress-secret: %s"\n' "\$secret_esc" | curl -fsS --max-time 5 --config - "http://127.0.0.1:\${OLD_PRIV}/internal/v5/cutover-readiness" 2>/dev/null || true)"
if [[ -z "\${rd//[[:space:]]/}" ]] || ! jq -e -s --arg slot "\$OLD_SLOT" --arg owner "\$TIMER_OWNER" 'length == 1 and (.[0] | type == "object" and .ok == true and .slot == \$slot and .fencing == true and (.fenceOwnerId // "") == \$owner and (.nonSurvivableInFlight | type == "number" and . == 0))' >/dev/null 2>&1 <<<"\$rd"; then
  # 仍有不可迁移在飞工作：立即解除我们自己的围栏并保留旧槽不停机！
  unfence_body="\$(jq -cn --arg ownerId "\$TIMER_OWNER" '{enabled:false,ownerId:\$ownerId}')"
  printf 'header = "x-oc-egress-secret: %s"\nheader = "Content-Type: application/json"\n' "\$secret_esc" | curl -fsS --max-time 5 --config - -X POST --data-binary "\$unfence_body" "http://127.0.0.1:\${OLD_PRIV}/internal/v5/cutover-fence" >/dev/null 2>&1 || true
  echo "skip standby stop: cutover-readiness did not confirm fenced nonSurvivableInFlight==0 (unfenced & kept alive): \$rd" >&2
  exit 0
fi

echo "standby stop verified (slot=\$OLD_SLOT gen=\$EXPECTED_GEN pid=\$pid rel=\$want_rel fenced+zero-inflight) -> stopping \$OLD_UNIT"
systemctl stop "\$OLD_UNIT"
GUARD
}

# L1 切流后非阻塞热备收口(B5: 登记失败显式返回非零，绝不 echo 伪装成功!).
schedule_old_slot_standby_stop() { # <old_slot> <standby_sec> [expected_gen] [expected_old_release]
  local old="$1" sec="$2" expected_gen="${3:-${DS_generation:-0}}" expected_old_rel="${4:-${DS_active_release:-}}"
  local old_unit old_priv timer_unit guard_script req_b64 guard_remote_path
  old_unit="$(slot_unit "$old")"
  old_priv="$(slot_priv "$old")"
  timer_unit="openclaude-v5-standby-stop-${old}"
  guard_remote_path="${RELEASES_ROOT:-/opt/openclaude/releases}/.standby-stop-${old}.sh"
  [[ -z "$expected_old_rel" || "$expected_old_rel" == /* ]] || expected_old_rel="${RELEASES_ROOT:-/opt/openclaude/releases}/$expected_old_rel"
  echo "── 旧槽($old/$old_unit)进入热备模式(${sec}s 后非阻塞受保护自动停机;gen=$expected_gen rel=$expected_old_rel)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] systemd-run --unit=${timer_unit} --on-active=${sec}s (持 mutation 锁正向核验 gen=$expected_gen rel=$expected_old_rel standby+VIP released+fenced+inFlight==0 后 systemctl stop $old_unit)"
    return 0
  fi
  cancel_slot_standby_stop_timer "$old" || {
    echo "✗ 清理旧热备停机 timer(${timer_unit})失败" >&2
    return 1
  }
  guard_script="$(build_standby_stop_guard_script "$old" "$old_unit" "$old_priv" "$expected_gen" "$expected_old_rel" "$PRODUCTION_MUTATION_LOCK" "$V5_ENV")" || return 1
  req_b64="$(jq -cn \
    --arg scriptPath "$guard_remote_path" \
    --arg scriptBody "$guard_script" \
    --arg timerUnit "$timer_unit" \
    --arg sec "$sec" \
    '{scriptPath:$scriptPath,scriptBody:$scriptBody,timerUnit:$timerUnit,sec:$sec}' | base64 -w0)" || return 1
  if ! timeout --signal=KILL 20s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
script_path="$(jq -r '.scriptPath' <<<"$req")"
script_body="$(jq -r '.scriptBody' <<<"$req")"
timer_unit="$(jq -r '.timerUnit' <<<"$req")"
sec="$(jq -r '.sec' <<<"$req")"
tmp="${script_path}.tmp.$$"
umask 077
mkdir -p "$(dirname "$script_path")"
printf '%s\n' "$script_body" >"$tmp"
chmod 700 "$tmp"
mv -f "$tmp" "$script_path"
systemd-run --quiet --unit="$timer_unit" --on-active="${sec}s" --timer-property=AccuracySec=5s /bin/bash "$script_path"
REMOTE
  then
    echo "✗ 登记非阻塞热备停机 timer=${timer_unit}.timer 失败！" >&2
    return 1
  fi
  echo "  ✓ 已登记受保护非阻塞热备停机 timer=${timer_unit}.timer(delay=${sec}s; 立即取消: systemctl stop ${timer_unit}.timer)"
  return 0
}

# B5+B6: 复用空闲槽前，若槽上仍在跑上一轮热备旧进程，确认其为 standby+无不可迁移在飞后停掉；
# 若拒停，调用方保持 PREWARM_SKIP_UNIT_STOP=1，补偿绝不得越权停掉该 unit！
prepare_idle_candidate_slot_for_release() { # <slot> <target_reldir>
  local slot="$1" target_reldir="$2" cunit cpriv req_b64
  cunit="$(slot_unit "$slot")"
  cpriv="$(slot_priv "$slot")"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 检查空闲槽 $slot($cunit) 是否有残留热备旧进程，若运行中且 release!=$target_reldir 则排空停止"
    return 0
  fi
  local info="" active_state="" main_pid="" live_cwd="" want_rel=""
  req_b64="$(jq -cn --arg u "$cunit" --arg target "$target_reldir" '{u:$u,target:$target}' | base64 -w0)"
  info="$(timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
u="$(jq -r '.u' <<<"$req")"
target="$(jq -r '.target' <<<"$req")"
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
  local hz=""
  hz="$(slot_priv_healthz "$slot" 5)"
  if ! _jq_object_match "$hz" --arg slot "$slot" \
    '.ok == true and .channel == "v5" and (.slot // $slot) == $slot and .leadership.state == "standby" and .vip == "released"'; then
    echo "✗ 候选槽 $slot($cunit) 运行进程未确认 standby+VIP released，拒绝停机复用:$hz" >&2
    return 1
  fi
  local rd=""
  if ! rd="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5)" \
    || ! _jq_object_match "$rd" --arg slot "$slot" '.ok == true and .slot == $slot and (.nonSurvivableInFlight | type == "number" and . == 0)'; then
    echo "✗ 候选槽 $slot($cunit) 仍有不可迁移在飞任务或 readiness 异常，拒绝强制重启旧热备:$rd" >&2
    return 1
  fi
  echo "  · 候选槽 $slot($cunit) 已确认 standby+inFlight==0 → 停止旧热备进程以干净启动新 release($want_rel)"
  sshk "systemctl stop '$cunit'" || { echo "✗ 停止候选槽旧热备进程 $cunit 失败" >&2; return 1; }
  return 0
}

# B6: 启动候选/切流前，强制校验运行进程 MainPID 的 /proc/$pid/cwd 与目标不可变 release 完全一致！
verify_slot_running_release() { # <slot> <expected_reldir>
  local slot="$1" expected_reldir="$2" cunit req_b64
  cunit="$(slot_unit "$slot")"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 核验 slot=$slot($cunit) MainPID /proc/pid/cwd == $expected_reldir"
    return 0
  fi
  local check_out=""
  req_b64="$(jq -cn --arg u "$cunit" --arg target "$expected_reldir" '{u:$u,target:$target}' | base64 -w0)"
  if ! check_out="$(timeout --signal=KILL 10s ssh "$KL_HOST" "bash -s -- $req_b64" <<'REMOTE'
set -Eeuo pipefail
req="$(printf '%s' "$1" | base64 -d)"
u="$(jq -r '.u' <<<"$req")"
target="$(jq -r '.target' <<<"$req")"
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

# 候选空闲槽独立 /healthz smoke(B1: 严格单对象 + 拒空白体 + .runtime.agentRuntime + .slot 身份)。
smoke_candidate_healthz() { # <port> <slot>
  local sport="$1" slot="$2" hz=""
  echo "── 候选槽独立 smoke(/healthz 深度健康 + standby 隔离;slot=$slot port=$sport)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] GET http://127.0.0.1:${sport}/healthz (断言 ok=true ∧ slot=$slot ∧ sessionsDb=ok ∧ channel=v5 ∧ runtime.leadership.state=standby ∧ runtime.agentRuntime=disabled)"
    return 0
  fi
  hz="$(timeout --signal=KILL 8s ssh "$KL_HOST" "curl -fsS --max-time 5 http://127.0.0.1:${sport}/healthz" 2>/dev/null || true)"
  echo "  candidate /healthz: $hz"
  _jq_object_match "$hz" --arg slot "$slot" '
    .ok == true
    and .channel == "v5"
    and .slot == $slot
    and .deps.sessionsDb == "ok"
    and .runtime.leadership.state == "standby"
    and ((.runtime.leadership.slot // $slot) == $slot)
    and .runtime.agentRuntime == "disabled"
  ' || {
    echo "✗ 候选槽($slot:$sport) /healthz 深度健康/standby/agentRuntime 断言未过:$hz" >&2
    return 1
  }
  echo "  ✓ 候选槽($slot:$sport) /healthz 深度健康 + standby 隔离通过"
}

# B2+B5: 独立 L0 预热 lane(--stage=prewarm):
# - 入口先核验 egress 面未改动（若改动则 fail-closed 提示走成对发布）；
# - 在 step=4(不可路由态) 持锁预留 generation=g+1 匹配 verificationSponsorship.ts SQL；
# - 全程零生产 Caddy 改动、空 cohort_allowlist、零共享 egress 触碰；
# - 未创建本轮新进程前(PREWARM_SKIP_UNIT_STOP=1) 失败补偿绝不 stop/disable 已有热备 unit！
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
  # 本轮尚未创建新进程前，补偿绝不得触碰该槽可能仍在运行的旧热备 unit!
  PREWARM_SKIP_UNIT_STOP=1
  CANDIDATE_SYMLINK_FLIPPED=0
  ds_cas_or_die "phase='canary', candidate_slot='$cand', transition_step=0, operation_id='$OP'" 0 "prewarm-begin candidate=$cand"

  _prewarm_fail_recover() {
    local msg="$1"
    echo "✗ L0 prewarm 失败: $msg → 持锁回正至 stable(在线槽零受影响,skip_unit_stop=${PREWARM_SKIP_UNIT_STOP:-0})" >&2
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

  # step2: 严格取消旧热备停机 timer + 清理旧热备进程（此处若拒停，PREWARM_SKIP_UNIT_STOP=1 确保补偿 0 次停该 unit!）
  cancel_slot_standby_stop_timer "$cand" || _prewarm_fail_recover "cancel_slot_standby_stop_timer 失败"
  prepare_idle_candidate_slot_for_release "$cand" "$reldir" || _prewarm_fail_recover "prepare_idle_candidate_slot_for_release 拒绝复用繁忙槽"
  init_candidate_slot "$cand" "$reldir" || _prewarm_fail_recover "init_candidate_slot 失败"
  ds_cas_or_die "transition_step=2" 2 "prewarm candidate slot $cand initialized"

  # 此刻已获准启动本轮新实例
  PREWARM_SKIP_UNIT_STOP=0
  CANDIDATE_PREP_RECOVERED=0
  start_candidate_unit_and_wait "$cand" || _prewarm_fail_recover "candidate unit 启动或私有口自检失败"
  verify_slot_running_release "$cand" "$reldir" || _prewarm_fail_recover "candidate 进程 release 绑定校验失败"
  smoke_candidate_healthz "$(slot_port "$cand")" "$cand" || _prewarm_fail_recover "candidate 公口 /healthz 深度健康未过"
  ds_cas_or_die "transition_step=3" 3 "prewarm candidate unit started + verified"

  # step4: capability matrix preflight + 持锁预留 generation=g+1(仍 step=4 < READY 完全不可路由，
  #        但使 verificationSponsorship.ts 精确命中 ds.generation == vr.expected_generation 正常走赞助计费!)
  capability_matrix_preflight "$DS_active_release" "$reldir" || _prewarm_fail_recover "capability matrix preflight 失败"
  local salt target_gen
  salt="$(openssl rand -hex 16 2>/dev/null || echo "salt-$OP")"
  target_gen=$((DS_generation + 1))
  ds_cas_or_die "generation=$target_gen, cohort_salt='$salt', cohort_percent=0, cohort_allowlist='{}'::bigint[], transition_step=4" 4 "prewarm reserved gen=$target_gen unroutable(step=4) for sponsored verification"
  [[ "$DRY" != 1 ]] || DS_generation="$target_gen"

  if [[ -n "$EMERGENCY_INCIDENT" ]]; then
    echo "  ⚠ dx-declared emergency containment:跳过 candidate regression matrix 与最小功能核"
  else
    if ! run_candidate_release_verification "$cand" "$reldir" "$DS_generation"; then
      close_release_verification_run failed || true
      _prewarm_fail_recover "candidate regression gate 失败"
    fi
    if ! minimum_functional_core "canary-ready" "$reldir" "$(slot_port "$cand")"; then
      _prewarm_fail_recover "candidate 最小功能核失败(真 turn / J1-J5)"
    fi
  fi

  assert_mutation_lease_alive "prewarm-ready" || {
    WAIVER_PRESERVE_ON_UNCERTAIN=1
    if declare -F mark_deploy_recovery_required >/dev/null 2>&1; then
      mark_deploy_recovery_required "L0 prewarm 发布 READY 前失锁;运行 --recover 裁决" || true
    fi
    exit 86
  }
  verify_slot_running_release "$cand" "$reldir" || _prewarm_fail_recover "发布 READY 前进程 release 漂移"

  # 写入 prewarm-only 状态标记，防止操作者误对未装 Caddy matcher 的预热候选直接 --promote
  _write_prewarm_only_state "$DS_generation" "$cand" "$reldir" || _prewarm_fail_recover "写入 .prewarm-only.state 失败"
  ds_cas_or_die "cohort_percent=0, cohort_allowlist='{}'::bigint[], transition_step=$DS_STEP_CANARY_READY" "$DS_STEP_CANARY_READY" "prewarm READY gen=$DS_generation percent=0 allowlist=empty (zero caddy mutation)"
  mark_gate_waivers_committed

  local cand_port cand_priv
  cand_port="$(slot_port "$cand")"
  cand_priv="$(slot_priv "$cand")"
  echo "CANDIDATE_READY slot=$cand port=$cand_port priv_port=$cand_priv release=$reldir sourceCommit=$p3_target_source generation=$((DS_generation)) phase=canary step=$DS_STEP_CANARY_READY cohort_percent=0"
  echo "  下一步 L1 一键切流命令: bash scripts/deploy-v5.sh --stage=cutover --keep-old-standby-sec=900"
  echo "✓ --stage=prewarm 完成(gen=$((DS_generation)) candidate=$cand percent=0 allowlist=空,生产 Caddy/egress 未改动)。"
}

# Step 2 Caddy 切流前置:只读协商旧槽 owner+TTL 能力并挂上最小准入围栏(仅阻断旧 WS 新发 turn),
# 不等待 nonSurvivableInFlight==0,使调用方紧接着执行 Caddy 原子切流(消除切流前 503 空窗)。
# 任何失败必先校验 mutation lease 再正向 unfence 并转 aborting(B3a+B3b)。
engage_old_slot_cutover_fence() { # <old_slot> <cand_slot>
  local old="$1" cand="$2" owner_id=""
  owner_id="$(cutover_fence_owner_id)"
  if ! assert_slot_owned_fence_capability "$old"; then
    echo "✗ 旧槽($old) 不具备 owner+TTL cutover-fence 能力 → 保持原状不开启围栏，中止切流" >&2
    require_mutation_lease_for_compensation "finalize-fence-capability-compensation" || exit 86
    ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize old slot lacks owner+TTL fence capability → aborting"
    abort_continue "$old" "$cand" 0
    exit 1
  fi
  echo "── ②a 旧槽($old)开启最小准入围栏 cutover-fence(owner=$owner_id;不阻塞切流,随后立即切 Caddy)──"
  if ! slot_set_cutover_fence "$old" true "$owner_id"; then
    echo "✗ 旧槽($old) cutover-fence 开启失败 → 核验 lease 后正向 unfence 并转 aborting 补偿(§8)" >&2
    require_mutation_lease_for_compensation "finalize-fence-compensation" || exit 86
    unfence_cutover_slot_if_needed "$old" "$owner_id" 1 || {
      echo "✗ FATAL: 旧槽($old) unfence 未确认，保留现场供人工/recover 处置" >&2
      WAIVER_PRESERVE_ON_UNCERTAIN=1
      exit 1
    }
    ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize cutover-fence FAILED → aborting"
    abort_continue "$old" "$cand" 0
    exit 1
  fi
  return 0
}

# C3: 仅当共享库无活跃 turn_dispatches(admitted/accepted/rejecting==0)且 readiness 未报 activeTurnDispatches>0 时才发 4509 迁空闲 WS。
_can_safely_drain_idle_ws() { # <readiness_json>
  local resp="$1" rd_turns="" pg_turns=""
  rd_turns="$(jq -er 'if (.activeTurnDispatches | type) == "number" and .activeTurnDispatches >= 0 and (.activeTurnDispatches | floor) == .activeTurnDispatches then .activeTurnDispatches else empty end' <<<"$resp" 2>/dev/null || true)"
  [[ "$rd_turns" =~ ^[0-9]+$ ]] && (( rd_turns > 0 )) && return 1
  [[ "$DRY" == 1 ]] && return 0
  pg_turns="$(ds_exec <<<"SELECT count(*)::int FROM turn_dispatches WHERE status IN ('admitted','accepted','rejecting');" 2>/dev/null)" || return 1
  [[ "$pg_turns" =~ ^[0-9]+$ ]] && (( pg_turns == 0 ))
}

# C5: Step 2 后 abort_continue 回滚前先给候选槽挂围栏(不阻塞 Caddy 回切)并在停机前有界排空候选槽在飞流。
abort_fence_candidate_before_revert() { # <cand_slot>
  local cand="$1" raw="abort-${OP:-${MUTATION_DEPLOY_ID:-op-$$}}:cand-${cand}:gen-${DS_generation:-0}"
  raw="$(printf '%s' "$raw" | tr -cd 'A-Za-z0-9._:@/-')"
  ABORT_CAND_FENCE_OWNER="${raw:0:128}"; ABORT_CAND_FENCED=0
  echo "── 回滚前置(C5):为已接客候选槽($cand)挂上 cutover-fence(owner=$ABORT_CAND_FENCE_OWNER)再回切 Caddy ──"
  if slot_set_cutover_fence "$cand" true "$ABORT_CAND_FENCE_OWNER"; then
    ABORT_CAND_FENCED=1
  else
    echo "  ⚠ 候选槽($cand) cutover-fence 开启失败或不可达，继续优先回切 Caddy 到旧槽" >&2
  fi
  return 0
}

abort_drain_candidate_before_stop() { # <cand_slot> [owner_id]
  local cand="$1" owner_id="${2:-${ABORT_CAND_FENCE_OWNER:-}}"
  local timeout_sec="${OC_V5_ABORT_CAND_DRAIN_WAIT_SEC:-120}" poll_sec="${OC_V5_CUTOVER_DRAIN_POLL_SEC:-2}" renew_interval="${OC_V5_CUTOVER_FENCE_RENEW_SEC:-60}"
  [[ "$timeout_sec" =~ ^[0-9]+$ ]] || timeout_sec=120
  [[ "$poll_sec" =~ ^[1-9][0-9]*$ ]] || poll_sec=2
  [[ "$renew_interval" =~ ^[1-9][0-9]*$ ]] || renew_interval=60
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 回滚停机前轮询候选槽($cand) cutover-readiness 等待 nonSurvivableInFlight==0(上限 ${timeout_sec}s)"
    return 0
  fi
  echo "── 回滚排空(C5):等待候选槽($cand)在飞请求自然归零(上限 ${timeout_sec}s;绝不截断已接客长流)──"
  local start_sec="$SECONDS" deadline=$((SECONDS + timeout_sec)) last_renew="$SECONDS" resp="" inflight="" remaining=0 req_t=5 step_sleep=0
  while :; do
    if [[ "${ABORT_CAND_FENCED:-0}" == 1 && -n "$owner_id" ]] && (( SECONDS - last_renew >= renew_interval )); then
      slot_set_cutover_fence "$cand" true "$owner_id" || true; last_renew="$SECONDS"
    fi
    remaining=$((deadline - SECONDS)); req_t=5
    (( timeout_sec > 0 && remaining > 0 && remaining < req_t )) && req_t="$remaining"; (( req_t < 1 )) && req_t=1
    if ! resp="$(slot_priv_control_call "$cand" GET /internal/v5/cutover-readiness "" "$req_t" 2>/dev/null)"; then
      local ustate; ustate="$(ssh "$KL_HOST" "systemctl is-active $(slot_unit "$cand") 2>/dev/null || true" 2>/dev/null || true)"
      if [[ "${ABORT_CAND_FENCED:-0}" != 1 || "$ustate" != "active" ]]; then
        echo "  ⚠ 候选槽($cand) 私有控制口不可达(unit=${ustate:-unknown})，视为已不可接客，继续停机清理" >&2
        return 0
      fi
      echo "✗ 候选槽($cand) unit=active 但 cutover-readiness 不可达，fail-closed 拒绝强停；保持 aborting(step=2)" >&2
      return 1
    fi
    if [[ "${ABORT_CAND_FENCED:-0}" != 1 && -n "$owner_id" ]]; then
      slot_set_cutover_fence "$cand" true "$owner_id" && ABORT_CAND_FENCED=1 || true
    fi
    inflight="$(jq -er '.nonSurvivableInFlight | select(type == "number" and . >= 0 and floor == .)' <<<"$resp" 2>/dev/null || true)"
    [[ "$inflight" =~ ^[0-9]+$ ]] || { echo "✗ 候选槽($cand) cutover-readiness 缺少合法 nonSurvivableInFlight:$resp" >&2; return 1; }
    if [[ "$inflight" == 0 ]]; then
      echo "  ✓ 候选槽($cand) 已排空(nonSurvivableInFlight=0, 等待 $((SECONDS - start_sec))s)→ 允许安全停机"
      return 0
    fi
    if (( SECONDS >= deadline )); then
      echo "✗ 候选槽($cand) 回滚排空超时(${timeout_sec}s;仍余 nonSurvivableInFlight=$inflight)，拒绝强停截断在飞流！旧槽已恢复为主，保持 phase=aborting(step=2) 供稍后 --abort/--recover 收尾" >&2
      return 1
    fi
    echo "  · 候选槽($cand) 回滚排空中:nonSurvivableInFlight=$inflight(已等 $((SECONDS - start_sec))s/${timeout_sec}s)..."
    remaining=$((deadline - SECONDS)); step_sleep="$poll_sec"; (( step_sleep > remaining )) && step_sleep="$remaining"; (( step_sleep > 0 )) && sleep "$step_sleep"
  done
}

# Step 5 Leader/VIP 交接与四门槛通过后、Step 6 停机/热备前:
# 边续约 owner+TTL fence 边轮询旧槽 GET /internal/v5/cutover-readiness:
# - nonSurvivableInFlight > 0 时静默等待自然完成(绝不踢 4509),上限 OC_V5_CUTOVER_DRAIN_WAIT_SEC(默认 600s);
# - 归零后仅在确认无活跃 turn_dispatches 时才调用 POST /internal/v5/drain-ws 迁移纯空闲浏览器 WS;
# - 超时仍有 nonSurvivableInFlight > 0 时严格 fail-closed(绝不强踢 4509),返回 2 交补偿处理。
graceful_drain_old_slot() { # <old_slot> <cand_slot> [timeout_sec]
  local old="$1" cand="$2" timeout_sec="${3:-$OC_V5_CUTOVER_DRAIN_WAIT_SEC}"
  local poll_sec="${OC_V5_CUTOVER_DRAIN_POLL_SEC:-2}"
  local renew_interval="${OC_V5_CUTOVER_FENCE_RENEW_SEC:-60}"
  local owner_id="${CUTOVER_FENCE_OWNER_ID:-$(cutover_fence_owner_id)}"
  [[ "$timeout_sec" =~ ^[0-9]+$ ]] || timeout_sec=600
  [[ "$poll_sec" =~ ^[1-9][0-9]*$ ]] || poll_sec=2
  [[ "$renew_interval" =~ ^[1-9][0-9]*$ ]] || renew_interval=60
  CUTOVER_DRAIN_TIMED_OUT=0
  CUTOVER_DRAIN_OUTCOME=""
  CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS=0

  echo "── ⑤b 旧槽($old)优雅排空(新连接已切至 $cand;有在飞不踢 4509,归零且无活跃回合后迁移空闲 WS,上限 ${timeout_sec}s)──"
  if ! slot_set_cutover_fence "$old" true "$owner_id"; then
    echo "✗ 旧槽($old) 优雅排空入口续约 cutover-fence(owner=$owner_id)失败" >&2
    CUTOVER_DRAIN_OUTCOME="fence_renew_failed"
    return 1
  fi

  local start_sec="$SECONDS" deadline=$((SECONDS + timeout_sec)) last_renew="$SECONDS" polls=0
  local resp="" inflight="" active_ws="" kind_summary="" remaining=0 req_t=5 step_sleep=0
  while :; do
    polls=$((polls + 1))
    if (( SECONDS - last_renew >= renew_interval )); then
      if ! slot_set_cutover_fence "$old" true "$owner_id"; then
        echo "✗ 旧槽($old) 优雅排空期间续约 cutover-fence(owner=$owner_id)失败" >&2
        CUTOVER_DRAIN_OUTCOME="fence_renew_failed"
        return 1
      fi
      last_renew="$SECONDS"
    fi
    remaining=$((deadline - SECONDS)); req_t=5
    (( timeout_sec > 0 && remaining > 0 && remaining < req_t )) && req_t="$remaining"
    (( req_t < 1 )) && req_t=1
    if ! resp="$(slot_priv_control_call "$old" GET /internal/v5/cutover-readiness "" "$req_t")"; then
      echo "✗ 旧槽($old) GET /internal/v5/cutover-readiness 调用失败(端点不可达/超时/鉴权失败)" >&2
      CUTOVER_DRAIN_OUTCOME="readiness_error"
      return 1
    fi
    if ! _jq_object_match "$resp" --arg slot "$old" --arg owner "$owner_id" '
      .ok == true
      and .slot == $slot
      and .fencing == true
      and ($owner == "" or (.fenceOwnerId // "") == $owner)
    '; then
      echo "✗ 旧槽($old) cutover-readiness 围栏/槽位/owner 校验失败(fencing 丢失或进程已重启!):$resp" >&2
      CUTOVER_DRAIN_OUTCOME="fence_lost"
      return 1
    fi
    inflight="$(jq -er '.nonSurvivableInFlight | select(type == "number" and . >= 0 and floor == .)' <<<"$resp" 2>/dev/null || true)"
    if [[ ! "$inflight" =~ ^[0-9]+$ ]]; then
      echo "✗ 旧槽($old) cutover-readiness 响应缺少合法 nonSurvivableInFlight:$resp" >&2
      CUTOVER_DRAIN_OUTCOME="invalid_readiness"
      return 1
    fi
    active_ws="$(jq -r 'if (.activeBrowserWs | type) == "number" and .activeBrowserWs >= 0 then (.activeBrowserWs | floor) else 0 end' <<<"$resp" 2>/dev/null || echo 0)"
    [[ "$active_ws" =~ ^[0-9]+$ ]] || active_ws=0
    kind_summary="$(jq -r 'if (.inFlightByKind | type) == "object" then ([.inFlightByKind | to_entries[] | select((.value | type) == "number" and .value > 0) | "\(.key)=\(.value)"] | join(",")) else "" end' <<<"$resp" 2>/dev/null || true)"

    if [[ "$inflight" == 0 ]]; then
      local outcome="natural_zero"
      (( polls == 1 )) && outcome="immediate_zero"
      if (( active_ws > 0 )) || [[ "${DRAIN_WS:-0}" == 1 ]]; then
        if _can_safely_drain_idle_ws "$resp"; then
          echo "  ✓ 旧槽($old) nonSurvivableInFlight=0 且无活跃 turn_dispatches(${outcome}, 等待 $((SECONDS - start_sec))s)→ 静默迁移 ${active_ws} 条空闲浏览器 WS 到 $cand"
          slot_drain_ws "$old" || true
        else
          CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS=1
          echo "  ✓ 旧槽($old) nonSurvivableInFlight=0(${outcome}, 等待 $((SECONDS - start_sec))s)，但存在活跃 turn_dispatches(或无法证明为 0)→ 跳过 4509 drain-ws，保留旧槽走延时热备"
        fi
      else
        echo "  ✓ 旧槽($old) nonSurvivableInFlight=0 且 activeBrowserWs=0(${outcome}, 等待 $((SECONDS - start_sec))s, 0 次 4509 强踢)"
      fi
      CUTOVER_DRAIN_TIMED_OUT=0
      CUTOVER_DRAIN_OUTCOME="$outcome"
      return 0
    fi

    if (( SECONDS >= deadline )); then
      CUTOVER_DRAIN_TIMED_OUT=1
      CUTOVER_DRAIN_OUTCOME="timeout"
      echo "  ✗ 旧槽($old) 优雅排空超时(${timeout_sec}s;仍余 nonSurvivableInFlight=$inflight activeBrowserWs=$active_ws${kind_summary:+ kinds=$kind_summary})→ fail-closed 严禁强踢 4509，转安全补偿" >&2
      return 2
    fi

    echo "  · 旧槽($old) 优雅排空中(不踢 4509):nonSurvivableInFlight=$inflight activeBrowserWs=$active_ws${kind_summary:+ kinds=$kind_summary}(已等 $((SECONDS - start_sec))s/${timeout_sec}s)..."
    remaining=$((deadline - SECONDS)); step_sleep="$poll_sec"
    (( step_sleep > remaining )) && step_sleep="$remaining"
    (( step_sleep > 0 )) && sleep "$step_sleep"
  done
}

# Step 6 停机/热备前封装:调用 graceful_drain_old_slot,失败时持 lease 正向 unfence 并回退 aborting(§8)。
finalize_graceful_drain_or_abort() { # <old_slot> <cand_slot>
  local old="$1" cand="$2" drain_rc=0
  graceful_drain_old_slot "$old" "$cand" "$OC_V5_CUTOVER_DRAIN_WAIT_SEC" || drain_rc=$?
  if [[ "$drain_rc" == 0 ]]; then
    return 0
  fi
  echo "✗ 旧槽($old) 优雅排空失败(rc=$drain_rc outcome=${CUTOVER_DRAIN_OUTCOME:-unknown})→ 核验 lease 后正向 unfence 并转 aborting 补偿(§8)" >&2
  require_mutation_lease_for_compensation "finalize-graceful-drain-compensation" || exit 86
  unfence_cutover_slot_if_needed "$old" "${CUTOVER_FENCE_OWNER_ID:-}" 1 || {
    echo "✗ FATAL: 旧槽($old) 排空失败后 unfence 未确认，保留现场供人工/recover 处置" >&2
    WAIVER_PRESERVE_ON_UNCERTAIN=1
    exit 1
  }
  ds_cas_or_die "phase='aborting', transition_step=0" 0 "finalize graceful_drain_old_slot FAILED(rc=$drain_rc) → aborting"
  rollback_dual_slot_bundle_transition_if_present "${DS_generation:-0}" || { WAIVER_PRESERVE_ON_UNCERTAIN=1; exit 1; }
  sshk "systemctl start $(slot_unit "$old") 2>/dev/null || true"
  abort_continue "$old" "$cand" 1
  exit 1
}

# C2: 启动候选槽前检查旧槽 readiness 与 PG flow_media_jobs 是否存在活跃 Flow 作业(fail-closed)。
commercial_assert_no_active_flow_jobs() { # <slot> [readiness_json]
  local slot="$1" rd_json="${2:-${LAST_CUTOVER_CAPABILITIES_JSON:-}}" active_flow="" pg_reg="" pg_cnt=""
  [[ -n "${rd_json//[[:space:]]/}" ]] || rd_json="$(slot_priv_control_call "$slot" GET /internal/v5/cutover-readiness "" 5 2>/dev/null || true)"
  active_flow="$(jq -er 'if (.activeFlow|type)=="number" and .activeFlow>=0 and (.activeFlow|floor)==.activeFlow then ([.activeFlow,(if (.inFlightByKind.flow?|type)=="number" and .inFlightByKind.flow>=0 then .inFlightByKind.flow else 0 end)]|max) elif (.inFlightByKind.flow?|type)=="number" and .inFlightByKind.flow>=0 and (.inFlightByKind.flow|floor)==.inFlightByKind.flow then .inFlightByKind.flow else empty end' <<<"$rd_json" 2>/dev/null || true)"
  [[ "$active_flow" =~ ^[0-9]+$ ]] || { echo "  · 旧槽($slot) cutover-readiness 缺合法 activeFlow 计数 → fail-closed 回退单槽强空窗"; return 1; }
  (( active_flow == 0 )) || { echo "  · 旧槽($slot) 存在活跃 Flow 作业(activeFlow=$active_flow > 0)→ fail-closed 回退单槽强空窗(杜绝候选清孤误杀与 bridge 错槽)"; return 1; }
  [[ "$DRY" == 1 ]] && return 0
  pg_reg="$(ds_exec <<<"SELECT coalesce(to_regclass('public.flow_media_jobs')::text, '');" 2>/dev/null)" || { echo "  · 查询 PG flow_media_jobs 表存在性失败 → fail-closed 回退单槽强空窗"; return 1; }
  if [[ -n "${pg_reg//[[:space:]]/}" ]]; then
    pg_cnt="$(ds_exec <<<"SELECT count(*)::int FROM flow_media_jobs WHERE status IN ('queued','dispatched','running');" 2>/dev/null)" || { echo "  · 查询 PG flow_media_jobs 活跃作业数失败 → fail-closed 回退单槽强空窗"; return 1; }
    [[ "$pg_cnt" =~ ^[0-9]+$ ]] && (( pg_cnt == 0 )) || { echo "  · PG flow_media_jobs 存在活跃 Flow 作业(count=${pg_cnt:-<invalid>})→ fail-closed 回退单槽强空窗"; return 1; }
  fi
  return 0
}

# ── 普通 deploy 接入双槽优雅排空切流(Fail-Closed 门禁与自动回退强空窗) ──────────
commercial_graceful_drain_cutover_enabled() {
  [[ "${SINGLE_SLOT_IDLE:-0}" == 1 ]] && return 1
  case "${OC_V5_COMMERCIAL_GRACEFUL_DRAIN_CUTOVER:-1}" in 0|false|FALSE|no|NO|off|OFF) return 1 ;; *) return 0 ;; esac
}

commercial_can_use_dual_slot_graceful_cutover() { # <prev_release> <target_release> <hc_any> <hc_bundle> <hc_release>
  local prev_rel="$1" target_rel="$2" hc_any="${3:-0}" hc_bundle="${4:-0}" hc_release="${5:-0}"
  _reset_commercial_bundle_dual_slot_state
  _reset_commercial_runtime_dual_slot_state
  commercial_graceful_drain_cutover_enabled || { echo "  · 普通 deploy 已显式指定单槽强空窗(--single-slot-idle 或 OC_V5_COMMERCIAL_GRACEFUL_DRAIN_CUTOVER=0)→ 回退 commercial_wait_for_cutover_idle"; return 1; }
  if [[ "${RESTART_EGRESS:-0}" == 1 ]]; then
    commercial_assert_egress_dual_slot_ready "$target_rel" "${CAPTURED_EGRESS_PREDECESSOR:-}" || return 1
  fi
  [[ -z "${EMERGENCY_INCIDENT:-}" && "${HOT_CONFIG:-0}" != 1 && "${DEFER_KNOWLEDGE_PLANET_UPGRADE:-0}" != 1 && -z "${RESUME_BUILT_RELEASE:-}" ]] || { echo "  · 特殊发布 lane(emergency/hot-config/setup-first/resume-built-release)→ 保持单槽强空窗路径"; return 1; }
  if declare -F commercial_policy_enabled >/dev/null 2>&1 && commercial_policy_enabled; then
    echo "  · commercial failure-policy 需要 runtime saga → 保持单槽强空窗路径"; return 1
  fi
  [[ "${KP_PLUGIN_PROMOTE:-0}" != 1 && "${WB_PLUGIN_PROMOTE:-0}" != 1 ]] || { echo "  · 本次 deploy 含已审批插件版本升级(KP=${KP_PLUGIN_PROMOTE:-0} WB=${WB_PLUGIN_PROMOTE:-0})→ 保持单槽括号强空窗路径"; return 1; }
  [[ "${ENABLE_BUNDLE_FLAG:-0}" != 1 && "${ENABLE_RELEASE_FLAG:-0}" != 1 && "${DISABLE_BUNDLE_FLAG:-0}" != 1 && "${DISABLE_RELEASE_FLAG:-0}" != 1 && -z "${TARGET_RUNTIME_IMAGE:-}" && -z "${TARGET_RUNTIME_IMAGE_ID:-}" ]] || { echo "  · 本次 deploy 含 runtime tuple 轴变更 → 回退单槽 joint hotcfg saga + 强空窗"; return 1; }
  if [[ "$hc_any" == 1 && "$DRY" != 1 ]]; then
    if [[ "$hc_bundle" == 1 ]]; then
      local cur_bundle want_bundle="${OC_HOTCFG_PLATFORM_ROOT}/bundles/${BUILT_BUNDLE_REV:-}"
      cur_bundle="$(remote_env_get OC_PLATFORM_BUNDLE 2>/dev/null || true)"
      if [[ -z "${BUILT_BUNDLE_REV:-}" || "$cur_bundle" != "$want_bundle" ]]; then
        commercial_assert_bundle_dual_slot_ready "$target_rel" "$cur_bundle" "$want_bundle" || return 1
      else
        _reset_commercial_bundle_dual_slot_state
      fi
    fi
    if [[ "$hc_release" == 1 ]]; then
      local cur_rel cur_img; cur_rel="$(remote_env_get OC_RUNTIME_RELEASE 2>/dev/null || true)"; cur_img="$(remote_env_get OC_RUNTIME_IMAGE_ID 2>/dev/null || true)"
      if [[ -z "${BUILT_RUNTIME_RELEASE:-}" || "$cur_rel" != "$BUILT_RUNTIME_RELEASE" ||
            ( -n "${RUNTIME_IMAGE_ID:-}" && "$cur_img" != "$RUNTIME_IMAGE_ID" ) ]]; then
        # A runtime-only transition uses the same durable handoff with identical bundle revs.
        if ! commercial_dual_slot_required || [[ "$hc_bundle" != 1 ]] ||
           ! commercial_assert_bundle_dual_slot_ready "$target_rel" "$cur_bundle" "$want_bundle" ||
           ! commercial_assert_runtime_dual_slot_ready "$prev_rel" "$target_rel" "$cur_rel" "$cur_img"; then
          _reset_commercial_bundle_dual_slot_state
          echo "  · OC_RUNTIME_RELEASE/IMAGE 变更不符合隔离双槽交接条件"
          return 1
        fi
      fi
    fi
  fi
  local cur_slot="${ACTIVE_SLOT:-}" cand="" cand_unit=""
  [[ "$cur_slot" == A || "$cur_slot" == B ]] || { echo "  · 未解析出有效双槽 active_slot(${cur_slot:-<empty>})→ fail-closed 回退单槽强空窗"; return 1; }
  cand="$(slot_other "$cur_slot" 2>/dev/null || true)"
  [[ "$cand" == A || "$cand" == B ]] || { echo "  · 无法推导双槽候选槽位 → fail-closed 回退单槽强空窗"; return 1; }
  cand_unit="$(slot_unit "$cand" 2>/dev/null || true)"
  [[ -n "$cand_unit" && -f "$REPO_ROOT/deploy/v5/$cand_unit" ]] || { echo "  · 缺少候选槽 systemd unit 模板($REPO_ROOT/deploy/v5/${cand_unit:-<none>})→ fail-closed 回退单槽强空窗"; return 1; }
  if [[ "$DRY" != 1 ]]; then
    ds_load >/dev/null 2>&1 || { echo "  · 无法读取 PG deploy_state(单槽/未初始化环境)→ fail-closed 回退单槽强空窗"; return 1; }
    [[ "${DS_phase:-}" == stable && "${DS_active_slot:-}" == "$cur_slot" && -n "${DS_active_release:-}" ]] || { echo "  · deploy_state 未满足双槽稳态前提(phase=${DS_phase:-<none>} active=${DS_active_slot:-<none>}/$cur_slot active_release=${DS_active_release:-<empty>})→ fail-closed 回退单槽强空窗"; return 1; }
    local _ar="$DS_active_release"; [[ "$_ar" == /* ]] || _ar="$RELEASES_ROOT/$_ar"
    ssh "$KL_HOST" "test -d '$_ar'" >/dev/null 2>&1 || { echo "  · deploy_state.active_release 目录不存在($_ar)→ fail-closed 回退单槽强空窗"; return 1; }
  fi
  assert_direct_turn_timeline_pair "$prev_rel" "$target_rel" "dual-slot deploy preflight" >/dev/null 2>&1 || { echo "  · 检测到 direct turn timeline 代次升级(禁止双槽共存)→ fail-closed 回退单槽强空窗"; return 1; }
  assert_web_storage_rollback_transition "$prev_rel" "${DS_previous_active_release:-${ACTIVE_STATE_PREVIOUS_RELEASE:-}}" "$target_rel" "dual-slot deploy preflight" >/dev/null 2>&1 || { echo "  · 检测到不可回退 web storage 代次跨越 → fail-closed 回退单槽强空窗"; return 1; }
  capability_matrix_preflight "$prev_rel" "$target_rel" >/dev/null 2>&1 || { echo "  · 双槽 capability matrix preflight 未通过 → fail-closed 回退单槽强空窗"; return 1; }
  assert_slot_owned_fence_capability "$cur_slot" 1 || { echo "  · 旧槽($cur_slot) 缺失 owner+TTL cutover-fence 或 inFlightTrackerV2=true 能力 → fail-closed 回退单槽强空窗 commercial_wait_for_cutover_idle"; return 1; }
  commercial_assert_no_active_flow_jobs "$cur_slot" "${LAST_CUTOVER_CAPABILITIES_JSON:-}" || return 1
  local _ds_extra=""
  [[ "${COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE:-0}" == 1 ]] && _ds_extra+=";bundle=${COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV:-?}=>${COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV:-?}"
  [[ "${RESTART_EGRESS:-0}" == 1 ]] && _ds_extra+=";egress=${COMMERCIAL_EGRESS_DUAL_SLOT_CUR:-?}=>${COMMERCIAL_EGRESS_DUAL_SLOT_IDLE:-?}"
  echo "  ✓ 普通 deploy 已满足双槽优雅排空切流前提(active=$cur_slot → candidate=$cand${_ds_extra};trackerV2=true,activeFlow=0;跳过全站 0 活跃强空窗)"
  return 0
}

# 普通商业版 deploy 的双槽优雅排空切流执行器(C1/C6/W10; 支持 --egress 双槽联合切流):
deploy_dual_slot_graceful_cutover() { # <target_release> <prev_release> <egress_prev_release> <hc_any>
  local reldir="$1" prev="$2" egress_prev="$3" hc_any="${4:-0}"
  if [[ "${RESTART_EGRESS:-0}" == 1 ]]; then
    commercial_assert_egress_dual_slot_ready "$reldir" "$egress_prev" || {
      echo "✗ deploy_dual_slot_graceful_cutover 拒绝在未满足双槽 egress 前提时执行 --egress" >&2
      return 1
    }
  fi
  local old="$ACTIVE_SLOT" cand=""
  cand="$(slot_other "$old")" || return 1
  if [[ "$DRY" == 1 && -z "$reldir" ]]; then
    reldir="$RELEASES_ROOT/rel-deploy-dry"
  fi
  if [[ "${KEEP_OLD_STANDBY_SEC_EXPLICIT:-0}" != 1 ]]; then
    local default_standby="${OC_V5_DEPLOY_KEEP_OLD_STANDBY_SEC:-900}"
    [[ "$default_standby" =~ ^[0-9]+$ ]] && (( default_standby <= 86400 )) || default_standby=900
    KEEP_OLD_STANDBY_SEC="$default_standby"
  fi

  echo "══ 普通 deploy 双槽优雅排空切流(active=$old → candidate=$cand, release=$reldir, standby=${KEEP_OLD_STANDBY_SEC}s)══"
  if [[ "$DRY" != 1 ]]; then
    assert_commercial_flavor_on_target "$reldir" || return 1
    assert_release_marker "$reldir" || return 1
    assert_release_required_migrations "$reldir" || return 1
    assert_release_baseline_security "$reldir" || return 1
    assert_release_capability_for_sessions_pg "$reldir" || return 1
    assert_lossless_turn_tape_floor "$reldir" || return 1
    assert_model_authority_floor "$reldir" || return 1
    assert_direct_turn_timeline_pair "$prev" "$reldir" "dual-slot deploy" || return 1
    assert_web_storage_rollback_transition "$prev" "${DS_previous_active_release:-${ACTIVE_STATE_PREVIOUS_RELEASE:-}}" "$reldir" "dual-slot deploy" || return 1
  fi
  sync_assets_to_pool "$reldir" || return 1

  ds_snapshot
  ds_assert_phase stable
  if commercial_dual_slot_required && [[ "${RESTART_EGRESS:-0}" == 1 && "$DRY" != 1 ]]; then
    (( KEEP_OLD_STANDBY_SEC > 0 )) || { echo "✗ 严格联发要求旧主保持热备" >&2; return 1; }
    if [[ "${STUDIO_FLOW_ROLLOUT:-0}" == 1 ]]; then
      studio_flow_before_prewarm "$reldir" "$prev" || return $?
      if [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
        new_operation_id deploy-bg-rt-joint-flow
      else
        new_operation_id deploy-bg-joint-flow
      fi
    elif [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
      new_operation_id deploy-bg-rt-joint
    else
      new_operation_id deploy-bg-joint
    fi
  elif [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
    new_operation_id deploy-bg-rt
  else
    new_operation_id deploy-bg
  fi
  PREWARM_SKIP_UNIT_STOP=1
  CANDIDATE_SYMLINK_FLIPPED=0
  ds_cas_or_die "phase='canary', candidate_slot='$cand', candidate_release='$(ds_lit "$reldir")', transition_step=1, operation_id='$OP'" 1 "ordinary dual-slot deploy begin candidate=$cand release=$reldir"

  _deploy_bg_prep_recover() {
    local msg="$1"
    echo "✗ 普通 deploy 双槽预热失败: $msg → 持锁回正至 stable(在线槽 $old 零受影响)" >&2
    if ! mutation_lease_live; then
      WAIVER_PRESERVE_ON_UNCERTAIN=1
      if declare -F mark_deploy_recovery_required >/dev/null 2>&1; then
        mark_deploy_recovery_required "普通 deploy 双槽预热失锁中断($msg);运行 --recover 回正" || true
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

  cancel_slot_standby_stop_timer "$cand" || _deploy_bg_prep_recover "cancel_slot_standby_stop_timer 失败"
  prepare_idle_candidate_slot_for_release "$cand" "$reldir" || _deploy_bg_prep_recover "prepare_idle_candidate_slot_for_release 拒绝复用繁忙槽"
  init_candidate_slot "$cand" "$reldir" || _deploy_bg_prep_recover "init_candidate_slot 失败"
  if [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
    # The new process must see one durable generation at boot, through verification and recovery.
    ds_cas_or_die "generation=generation+1, transition_step=2" 2 "isolated runtime candidate initialized"
    assert_mutation_lease_alive "register-candidate-runtime" || exit 86
    register_dual_slot_pending_bundle_transition "$reldir" "$prev" "$DS_generation" "$cand" "$old" 1 \
      || _deploy_bg_prep_recover "candidate runtime registration failed"
  else
    ds_cas_or_die "transition_step=2" 2 "ordinary dual-slot candidate slot $cand initialized"
  fi

  PREWARM_SKIP_UNIT_STOP=0
  CANDIDATE_PREP_RECOVERED=0
  start_candidate_unit_and_wait "$cand" || _deploy_bg_prep_recover "candidate unit 启动或私有口自检失败"
  verify_slot_running_release "$cand" "$reldir" || _deploy_bg_prep_recover "candidate 进程 release 绑定校验失败"
  smoke_candidate_healthz "$(slot_port "$cand")" "$cand" || _deploy_bg_prep_recover "candidate 公口 /healthz 深度健康未过"
  verify_candidate_bundle_refresh_ready "$cand" || _deploy_bg_prep_recover "candidate platform bundle 热刷新能力或新 bundle canary_boot 校验未过"
  verify_pending_runtime_candidate "$cand" "$DS_generation" "$reldir" || _deploy_bg_prep_recover "candidate runtime mismatch"
  ds_cas_or_die "transition_step=3" 3 "ordinary dual-slot candidate unit started + verified"

  capability_matrix_preflight "$prev" "$reldir" || _deploy_bg_prep_recover "capability matrix preflight 失败"
  local salt target_gen
  salt="$(openssl rand -hex 16 2>/dev/null || echo "salt-$OP")"
  target_gen=$((DS_generation + 1))
  if [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then target_gen="$DS_generation"; fi
  ds_cas_or_die "generation=$target_gen, cohort_salt='$salt', cohort_percent=0, cohort_allowlist='{}'::bigint[], transition_step=4" 4 "ordinary dual-slot reserved gen=$target_gen"
  [[ "$DRY" != 1 ]] || DS_generation="$target_gen"

  if ! run_candidate_release_verification "$cand" "$reldir" "$DS_generation"; then
    close_release_verification_run failed || true
    _deploy_bg_prep_recover "candidate regression gate 失败"
  fi
  if [[ "$DRY" != 1 ]]; then
    DS_candidate_release="$reldir"
    if ! assert_release_verification_evidence; then
      _deploy_bg_prep_recover "candidate 缺 exact release/generation fixed-matrix evidence"
    fi
  fi

  assert_mutation_lease_alive "deploy-dual-slot-ready" || {
    WAIVER_PRESERVE_ON_UNCERTAIN=1
    exit 86
  }
  verify_slot_running_release "$cand" "$reldir" || _deploy_bg_prep_recover "发布 READY 前进程 release 漂移"
  if [[ "${COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE:-0}" == 1 ]]; then
    verify_pending_runtime_candidate "$cand" "$DS_generation" "$reldir" || _deploy_bg_prep_recover "runtime changed during verification"
  else
    register_dual_slot_pending_bundle_transition "$reldir" "$prev" "$DS_generation" "$cand" "$old" \
      || _deploy_bg_prep_recover "登记 durable dual-slot bundle transition(pending) 失败"
  fi
  _write_prewarm_only_state "$DS_generation" "$cand" "$reldir" || _deploy_bg_prep_recover "写入 .prewarm-only.state 失败"
  ds_cas_or_die "cohort_percent=0, cohort_allowlist='{}'::bigint[], transition_step=$DS_STEP_CANARY_READY" "$DS_STEP_CANARY_READY" "ordinary dual-slot candidate READY"
  local prepared_at switching_at switched_at
  prepared_at="$(commercial_stage_time)"

  egress_gate_prelude || _deploy_bg_prep_recover "egress 前置门槛未过"
  if declare -F weibo_plugin_pre_activation_bracket >/dev/null 2>&1; then
    weibo_plugin_pre_activation_bracket "$reldir" "$prev" || _deploy_bg_prep_recover "Weibo 零接触预检失败"
  fi
  begin_planned_maintenance deploy "${RESTART_EGRESS:-0}"
  if ! assert_mutation_lease_alive "deploy-master-flip"; then
    echo "✗ production-mutation lease 失活;跳过 maintenance cleanup，crash-stop(live 未改)" >&2
    exit 86
  fi
  if [[ "${RESTART_EGRESS:-0}" == 1 ]]; then
    if ! register_dual_slot_ready_egress_transition "$reldir" "$DS_generation" "$egress_prev"; then
      end_planned_maintenance || true
      _deploy_bg_prep_recover "登记 durable release_egress_transitions(ready) 失败"
    fi
  fi

  switching_at="$(commercial_stage_time)"
  ds_cas_or_die "phase='finalizing', transition_step=0, operation_id='$OP'" 0 "ordinary dual-slot finalize-begin candidate=$cand $(egress_baseline_journal_fragment)"
  if [[ "$DRY" == 1 ]]; then
    DS_phase="finalizing"
    DS_candidate_slot="$cand"
    DS_candidate_release="$reldir"
    DS_transition_step=0
  fi
  finalize_run_steps "$cand" "$old"

  ACTIVE_STATE_LOADED=0
  [[ "$DRY" != 1 ]] || DRY_DS_ACTIVE="$cand"
  resolve_active_lane || { end_planned_maintenance || true; echo "✗ commit stable 后刷新 active lane 失败" >&2; exit 1; }
  if [[ "$ACTIVE_SLOT" != "$cand" || "$ACTIVE_PORT" != "$(slot_port "$cand")" ]]; then
    end_planned_maintenance || true
    echo "✗ commit stable 后 active lane 未指向新槽(got=${ACTIVE_SLOT:-<none>}:${ACTIVE_PORT:-<none>} want=$cand:$(slot_port "$cand"))" >&2
    exit 1
  fi
  if [[ "${RESTART_EGRESS:-0}" == 1 && "$DRY" != 1 ]] && commercial_dual_slot_required; then
    strict_egress_commit "$reldir" "$DS_generation" || {
      mark_deploy_recovery_required "strict joint activation receipt not confirmed; preserve both slots"
      exit 1
    }
  elif [[ "${RESTART_EGRESS:-0}" == 1 ]]; then
    deploy_dual_slot_activate_egress_or_rollback "$reldir" "$egress_prev" "$DS_generation"
  elif [[ "$DRY" != 1 ]] && ! verify_public_surface deploy; then
    end_planned_maintenance || true
    echo "✗ 双槽切流后公网面/资产面校验失败" >&2
    exit 1
  fi
  end_planned_maintenance
  switched_at="$(commercial_stage_time)"
  smoke_sourcemap_sealed || exit 1
  mark_gate_waivers_committed
  commercial_emit_stage_times "$prepared_at" "$switching_at" "$switched_at" "$(commercial_stage_time)"
  gc_releases
  [[ "$hc_any" == 1 ]] && gc_runtime_artifacts
  echo "✓ deploy 完成(双槽优雅排空切流, release=$reldir, active_slot=$cand, old_slot=$old, standby=${KEEP_OLD_STANDBY_SEC}s$([[ "${COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE:-0}" == 1 ]] && echo ', bundle=dual-slot')$([[ "${RESTART_EGRESS:-0}" == 1 ]] && echo ', egress=dual-slot'))。"
  return 0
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
  _jq_object_match "${1:-}" '.ok == true and .channel == "v5" and .leadership.state == "standby" and .vip == "released"'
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
  local slot="$1" reldir="$2" cport chome cunit csrc prevlink prevlink_dir
  cport="$(slot_port "$slot")"; chome="$(slot_home "$slot")"; cunit="$(slot_unit "$slot")"; csrc="$(slot_src "$slot")"
  prevlink="$(_candidate_prevlink_path "$slot")"
  prevlink_dir="$(dirname "$prevlink")"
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
    mkdir -p '$prevlink_dir'
    if [ ! -L '$prevlink' ]; then
      if [ -L '$csrc' ]; then
        prev_rel=\$(readlink -f '$csrc' 2>/dev/null || true)
        if [ -n \"\$prev_rel\" ] && [ -d \"\$prev_rel\" ] && [ -f \"\$prev_rel/.complete\" ]; then
          ln -sfnT \"\$prev_rel\" '$prevlink'
        else
          rm -f '$prevlink'
        fi
      else
        rm -f '$prevlink'
      fi
    fi
    rm -f '$csrc.newlink.$$'
    ln -s '$reldir' '$csrc.newlink.$$'
    mv -T '$csrc.newlink.$$' '$csrc'"
  CANDIDATE_SYMLINK_FLIPPED=1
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
  if ! probe="$(slot_priv_control_call "$slot" GET /internal/v5/control-probe "" 5 2>/dev/null)" \
    || ! _jq_object_match "$probe" '.ok == true'; then
    echo "✗ /internal/v5/control-probe 无响应或非 ok(端点未就绪 / secret 不匹配 / dispatcher 自检未过):$probe。拒绝。" >&2
    return 1
  fi
  echo "  control-probe: $probe"
  echo "  ✓ control-probe 通过"
}
