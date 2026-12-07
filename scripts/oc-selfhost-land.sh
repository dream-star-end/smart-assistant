#!/usr/bin/env bash
# oc-selfhost-land.sh — OCV5-957 个人版受控直通收口脚本。
#
# 用途：在本地完成安全保命快检后，以 strictly fast-forward 方式推送到 origin/feat/v5-selfhost，
# 并自动联动 oc-lease.sh register 发车（彻底消灭“推完忘发车”）。
#
# 用法:
#   scripts/oc-selfhost-land.sh [--lane auto|fast|full] [--ticket OCV5-xxx] [--dry-run] [--no-ride]
#                               [--repo DIR] [--remote NAME] [--branch NAME]
#                               [--callback auto|none] [--owner TAG] [--uid UID]
#
# 安全红线（绝不可绕过）:
#   - 严禁在商业版分支 feat/v5-aurora-rewrite 上运行或推送到商业版分支；
#   - 必须工作区干净（无未提交或未跟踪脏改动）；
#   - 必须可严格快进到 origin/feat/v5-selfhost（绝不使用 --force）；
#   - 推送前必跑本地保命快门 run-governance-fast.ts（含密钥 SAST + 破坏性 DDL 硬阻断）+ 触碰面快检。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/v5-selfhost-lane-policy.sh
source "$SCRIPT_DIR/lib/v5-selfhost-lane-policy.sh"

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

land_die() { echo "✗ [oc-selfhost-land] $*" >&2; exit 2; }
land_refuse() { echo "✗ [oc-selfhost-land] $*" >&2; exit 3; }
land_log() { echo "[oc-selfhost-land] $*"; }

LANE_ARG="auto"
TICKET=""
DRY_RUN=0
NO_RIDE=0
REPO_DIR=""
REMOTE="origin"
TARGET_BRANCH="${OC_V5_LEASE_BRANCH:-feat/v5-selfhost}"
CALLBACK=""
OWNER=""
UID_ARG="${OC_USER_ID:-}"
LEASE_BIN="${OC_SELFHOST_LAND_LEASE_BIN:-$SCRIPT_DIR/oc-lease.sh}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lane)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--lane 缺值'
      LANE_ARG="$2"; shift 2 ;;
    --lane=*)
      LANE_ARG="${1#--lane=}"; shift ;;
    --ticket)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--ticket 缺值'
      TICKET="$2"; shift 2 ;;
    --ticket=*)
      TICKET="${1#--ticket=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-ride) NO_RIDE=1; shift ;;
    --repo)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--repo 缺值'
      REPO_DIR="$2"; shift 2 ;;
    --repo=*)
      REPO_DIR="${1#--repo=}"; shift ;;
    --remote)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--remote 缺值'
      REMOTE="$2"; shift 2 ;;
    --branch)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--branch 缺值'
      TARGET_BRANCH="$2"; shift 2 ;;
    --callback)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--callback 缺值'
      CALLBACK="$2"; shift 2 ;;
    --owner)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--owner 缺值'
      OWNER="$2"; shift 2 ;;
    --uid)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || land_die '--uid 缺值'
      UID_ARG="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) land_die "未知参数: $1" ;;
  esac
done

LANE_ARG="$(selfhost_lane_normalize "$LANE_ARG")" || exit 2
if [[ -n "$TICKET" && ! "$TICKET" =~ ^[A-Z0-9]+-[0-9]+$ ]]; then
  land_die "--ticket 格式应为 OCV5-123 (got: $TICKET)"
fi
if [[ -n "$CALLBACK" && "$CALLBACK" != auto && "$CALLBACK" != none ]]; then
  land_die "--callback 必须是 auto|none (got: $CALLBACK)"
fi

# 商业版分支硬锁（参数级提前拦截）
if selfhost_is_commercial_branch "$TARGET_BRANCH"; then
  land_refuse "商业版分支硬锁：严禁向 ${TARGET_BRANCH} 执行受控直通收口！"
fi

if [[ -z "$REPO_DIR" ]]; then
  REPO_DIR="$(git rev-parse --show-toplevel 2>/dev/null || true)"
fi
[[ -n "$REPO_DIR" && -d "$REPO_DIR" ]] || land_die "当前目录不在 git 仓库内（可用 --repo 指定）"
REPO_ROOT="$(git -C "$REPO_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
[[ -n "$REPO_ROOT" ]] || land_die "无法解析 git 仓库根目录: $REPO_DIR"

g() { git -c safe.directory='*' -C "$REPO_ROOT" "$@"; }

# 1. 校验当前分支非商业分支且非 detached HEAD
CUR_BRANCH="$(g symbolic-ref -q --short HEAD || true)"
if [[ -z "$CUR_BRANCH" ]]; then
  land_refuse "当前处于 detached HEAD，拒绝收口；请切回具体开发分支或 feat/v5-selfhost。"
fi
if selfhost_is_commercial_branch "$CUR_BRANCH"; then
  land_refuse "商业版分支硬锁：当前位于商业分支 ${CUR_BRANCH}，严禁执行个人版直通收口！"
fi

# 2. 校验工作区干净
DIRTY="$(g status --porcelain)"
if [[ -n "$DIRTY" ]]; then
  echo "✗ [oc-selfhost-land] 工作区不干净，请先 commit 或 stash 全部改动后再收口：" >&2
  printf '%s\n' "$DIRTY" >&2
  exit 3
fi

HEAD_SHA="$(g rev-parse --verify HEAD)"
[[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || land_die "无效 HEAD SHA: $HEAD_SHA"

# 3. fetch 远端目标分支并校验严格快进关系
land_log "fetch ${REMOTE} ${TARGET_BRANCH} ..."
if ! g fetch -q "$REMOTE" "$TARGET_BRANCH"; then
  land_refuse "git fetch ${REMOTE} ${TARGET_BRANCH} 失败，无法核验快进血缘。"
fi
REMOTE_REF="refs/remotes/${REMOTE}/${TARGET_BRANCH}"
BASE_REF="${REMOTE}/${TARGET_BRANCH}"
REMOTE_SHA="$(g rev-parse --verify --quiet "${REMOTE_REF}^{commit}" || true)"
[[ "$REMOTE_SHA" =~ ^[0-9a-f]{40}$ ]] || land_refuse "无法解析 ${REMOTE_REF}"

if ! g merge-base --is-ancestor "$REMOTE_SHA" "$HEAD_SHA"; then
  land_refuse "当前 HEAD(${HEAD_SHA:0:12}) 无法快进 ${BASE_REF}(${REMOTE_SHA:0:12})：远端有新提交或已分叉。请先 git fetch ${REMOTE} && git rebase ${BASE_REF} 后重试。"
fi

# 4. 判定 Fast / Full 车道
if [[ "$LANE_ARG" == auto ]]; then
  EFFECTIVE_LANE="$(selfhost_classify_lane_range "$REPO_ROOT" "$REMOTE_SHA" "$HEAD_SHA")" || exit 2
else
  # CLI 显式指定 --lane fast|full 时优先于 auto；但仍按高危路径告警提示
  EFFECTIVE_LANE="$LANE_ARG"
fi
AUTO_LANE="$(OC_V5_SELFHOST_LANE="" selfhost_classify_lane_range "$REPO_ROOT" "$REMOTE_SHA" "$HEAD_SHA")" || AUTO_LANE="full"
CHANGED_FILES="$(g diff --no-renames --name-only "$REMOTE_SHA" "$HEAD_SHA")"
CHANGED_COUNT="$(printf '%s\n' "$CHANGED_FILES" | awk 'NF {n++} END {print n+0}')"

land_log "branch=${CUR_BRANCH} head=${HEAD_SHA:0:12} base=${BASE_REF}(${REMOTE_SHA:0:12}) changed=${CHANGED_COUNT} lane=${EFFECTIVE_LANE} (auto=${AUTO_LANE})"
if [[ "$EFFECTIVE_LANE" == fast && "$AUTO_LANE" == full ]]; then
  land_log "⚠ 注意：diff 命中 Full Lane 高危路径，但你显式指定了 --lane fast（破坏性 DDL / SAST / 商业分支硬锁仍保持阻断，列车侧若命中高危 diff 仍会自动升级为 full）"
fi

# 构造 oc-lease.sh register 参数
LEASE_ARGS=(register --resource deploy:selfhost --mode ride --sha "$HEAD_SHA" --lane "$EFFECTIVE_LANE")
[[ -n "$TICKET" ]] && LEASE_ARGS+=(--ticket "$TICKET")
[[ -n "$CALLBACK" ]] && LEASE_ARGS+=(--callback "$CALLBACK")
[[ -n "$OWNER" ]] && LEASE_ARGS+=(--owner "$OWNER")
[[ -n "$UID_ARG" ]] && LEASE_ARGS+=(--uid "$UID_ARG")

if [[ "$DRY_RUN" == 1 ]]; then
  land_log "[dry-run] 1) 本地保命快门: npx tsx scripts/run-governance-fast.ts --base ${BASE_REF}"
  land_log "[dry-run] 2) 触碰面快检: bash -n (changed .sh) + jq (changed .json) + check-biome-changed.sh (changed ts/js)"
  if [[ "$HEAD_SHA" == "$REMOTE_SHA" ]]; then
    land_log "[dry-run] 3) HEAD 已等于 ${BASE_REF} (${HEAD_SHA:0:12})，无需 git push"
  else
    land_log "[dry-run] 3) 快进推送: git push ${REMOTE} ${HEAD_SHA}:refs/heads/${TARGET_BRANCH} (strict fast-forward, no --force)"
  fi
  if [[ "$NO_RIDE" == 1 ]]; then
    land_log "[dry-run] 4) --no-ride: 跳过 oc-lease.sh register"
  else
    land_log "[dry-run] 4) 自动发车登记: ${LEASE_BIN} ${LEASE_ARGS[*]}"
  fi
  exit 0
fi

# 5. 本地保命快门：run-governance-fast.ts --base origin/feat/v5-selfhost
GOV_SCRIPT="$REPO_ROOT/scripts/run-governance-fast.ts"
[[ -f "$GOV_SCRIPT" ]] || land_die "缺少本地保命快门脚本: $GOV_SCRIPT"
land_log "运行本地保命快门: npx tsx scripts/run-governance-fast.ts --base ${BASE_REF}"
if [[ -f "$REPO_ROOT/node_modules/tsx/dist/cli.mjs" ]]; then
  ( cd "$REPO_ROOT" && node "$REPO_ROOT/node_modules/tsx/dist/cli.mjs" scripts/run-governance-fast.ts --base "$BASE_REF" ) \
    || land_refuse "本地保命快门 run-governance-fast.ts 未通过，已中止推送！"
else
  ( cd "$REPO_ROOT" && npx tsx scripts/run-governance-fast.ts --base "$BASE_REF" ) \
    || land_refuse "本地保命快门 run-governance-fast.ts 未通过，已中止推送！"
fi

# 6. 触碰面快检（仅检查本次 diff 触碰且仍存在的文件）
if [[ -n "$CHANGED_FILES" ]]; then
  HAS_CODE_CHANGED=0
  while IFS= read -r f; do
    [[ -n "$f" && -f "$REPO_ROOT/$f" ]] || continue
    case "$f" in
      *.sh)
        land_log "触碰面快检 bash -n: $f"
        bash -n "$REPO_ROOT/$f" || land_refuse "bash -n 失败: $f"
        ;;
      *.json)
        if command -v jq >/dev/null 2>&1; then
          jq empty "$REPO_ROOT/$f" >/dev/null || land_refuse "JSON 语法校验失败: $f"
        fi
        ;;
      *.ts|*.tsx|*.js|*.mjs|*.cjs)
        HAS_CODE_CHANGED=1
        ;;
    esac
  done <<<"$CHANGED_FILES"

  if [[ "$HAS_CODE_CHANGED" == 1 && -f "$REPO_ROOT/scripts/check-biome-changed.sh" ]]; then
    land_log "触碰面快检 Biome: scripts/check-biome-changed.sh --base ${BASE_REF}"
    ( cd "$REPO_ROOT" && bash scripts/check-biome-changed.sh --base "$BASE_REF" ) \
      || land_refuse "Biome 增量检查未通过，已中止推送！"
  fi
fi

# 7. 严格快进推送到 origin/feat/v5-selfhost（绝不使用 --force）
if [[ "$HEAD_SHA" == "$REMOTE_SHA" ]]; then
  land_log "HEAD(${HEAD_SHA:0:12}) 已与 ${BASE_REF} 同步，跳过 push"
else
  land_log "快进推送 ${HEAD_SHA:0:12} → ${REMOTE}/${TARGET_BRANCH} ..."
  g push "$REMOTE" "${HEAD_SHA}:refs/heads/${TARGET_BRANCH}" \
    || land_refuse "git push 快进失败（远端可能刚刚前进，请先 fetch + rebase 后重试）。"
  land_log "✓ 已快进推送 ${HEAD_SHA:0:12} → ${REMOTE}/${TARGET_BRANCH}"
fi

# 8. 自动联动 oc-lease.sh register（消灭忘发车）
if [[ "$NO_RIDE" == 1 ]]; then
  land_log "✓ 收口完成（--no-ride，未登记发车租约）"
  exit 0
fi

[[ -f "$LEASE_BIN" ]] || land_die "找不到租约脚本: $LEASE_BIN"
land_log "自动登记发车租约: ${LEASE_BIN} ${LEASE_ARGS[*]}"
bash "$LEASE_BIN" "${LEASE_ARGS[@]}"
land_log "✓ 收口 + 发车登记完成 (sha=${HEAD_SHA:0:12} lane=${EFFECTIVE_LANE})"
