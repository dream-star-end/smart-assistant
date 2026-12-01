#!/usr/bin/env bash
# v5-selfhost-lane-policy.sh — OCV5-957 个人版 Fast / Full 双车道唯一权威判定库。
#
# 被 scripts/oc-selfhost-land.sh、scripts/oc-lease.sh、scripts/v5-lease-worker.sh、
# scripts/deploy-v5-selfhost.sh 共用。
#
# 规则（fail-closed）：
#   - 命中以下任一高危路径模式 → full：
#       * migrations/**（含 packages/*/migrations/**、packages/commercial/src/db/migrations/** 等）
#       * packages/protocol/**
#       * package-lock.json、bun.lock（含子目录 lockfile）、claude-code-best/package.json
#       * runtime-image-pin.json（含 deploy/v5/runtime-image-pin.json）、deploy/**
#   - 其余日常功能 / UI / Bug / 脚本改动 → fast。
#   - 支持 OC_V5_SELFHOST_LANE=fast|full|auto 显式覆盖；非法值 fail-closed 报错返回 2。
#   - 商业分支锁（feat/v5-aurora-rewrite）、破坏性 DDL 硬拦截、密钥 SAST、日成本上限
#     由各调用方与底线门禁无条件强制，绝不因 fast lane 或 OC_V5_SELFHOST_LANE 绕过。

[[ -n "${__OC_V5_SELFHOST_LANE_POLICY_LOADED:-}" ]] && return 0
__OC_V5_SELFHOST_LANE_POLICY_LOADED=1

SELFHOST_LANE_LAST_REASON=""
SELFHOST_LANE_LAST_MATCHES=""

selfhost_lane_normalize() { # <raw> -> auto|fast|full (rc=2 on invalid)
  local raw="${1:-}"
  raw="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  case "$raw" in
    ''|auto) printf 'auto\n'; return 0 ;;
    fast|full) printf '%s\n' "$raw"; return 0 ;;
    *)
      echo "✗ 非法 selfhost 车道值: '${1:-}' (仅支持 auto|fast|full)" >&2
      return 2
      ;;
  esac
}

selfhost_is_commercial_branch() { # <branch-or-ref> -> rc=0 if commercial branch (forbidden)
  local br="${1:-}"
  case "$br" in
    feat/v5-aurora-rewrite|refs/heads/feat/v5-aurora-rewrite|origin/feat/v5-aurora-rewrite|refs/remotes/origin/feat/v5-aurora-rewrite)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

# 给定仓库相对路径，判定是否必须走 Full Lane（返回 0 = 命中高危路径需 full；返回 1 = fast 允许）。
selfhost_path_requires_full_lane() { # <repo-relative-path>
  local p="${1:-}"
  p="${p#./}"
  [[ -n "$p" ]] || return 1
  case "$p" in
    migrations/*|*/migrations/*)
      return 0 ;;
    packages/protocol|packages/protocol/*)
      return 0 ;;
    package-lock.json|*/package-lock.json)
      return 0 ;;
    bun.lock|*/bun.lock)
      return 0 ;;
    claude-code-best/package.json)
      return 0 ;;
    runtime-image-pin.json|*/runtime-image-pin.json)
      return 0 ;;
    deploy/*)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

# 判定一组文件路径（位置参数，或无参 / "-" 时从 stdin 逐行读取）应走 fast 还是 full。
# stdout: fast | full
# 附带更新 SELFHOST_LANE_LAST_REASON 与 SELFHOST_LANE_LAST_MATCHES（调用方若在子 shell 调则只看 stdout）。
selfhost_classify_lane_files() { # [path1 path2 ...] or stdin when no args / "-"
  local env_lane=""
  SELFHOST_LANE_LAST_REASON=""
  SELFHOST_LANE_LAST_MATCHES=""

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || return 2
    if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
      SELFHOST_LANE_LAST_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
      printf '%s\n' "$env_lane"
      return 0
    fi
  fi

  local -a paths=()
  if [[ $# -eq 0 || ( $# -eq 1 && "$1" == "-" ) ]]; then
    local line=""
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      [[ -n "$line" ]] && paths+=("$line")
    done
  else
    local arg=""
    for arg in "$@"; do
      [[ -n "$arg" ]] && paths+=("$arg")
    done
  fi

  local p="" first_match="" matches=""
  for p in "${paths[@]}"; do
    if selfhost_path_requires_full_lane "$p"; then
      [[ -n "$first_match" ]] || first_match="$p"
      matches="${matches:+${matches}$'\n'}${p}"
    fi
  done

  if [[ -n "$first_match" ]]; then
    SELFHOST_LANE_LAST_REASON="high-risk-path:${first_match}"
    SELFHOST_LANE_LAST_MATCHES="$matches"
    printf 'full\n'
    return 0
  fi

  SELFHOST_LANE_LAST_REASON="default-fast"
  printf 'fast\n'
  return 0
}

# 判定 git 仓库内 <base>..<head> diff 应走 fast 还是 full。
# 无法可靠获取 diff 时 fail-closed 返回 full。
selfhost_classify_lane_range() { # <repo> <base> <head>
  local repo="${1:-}" base="${2:-}" head="${3:-}" env_lane=""
  SELFHOST_LANE_LAST_REASON=""
  SELFHOST_LANE_LAST_MATCHES=""

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || return 2
    if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
      SELFHOST_LANE_LAST_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
      printf '%s\n' "$env_lane"
      return 0
    fi
  fi

  if [[ -z "$repo" || ! -d "$repo" || -z "$base" || -z "$head" ]]; then
    SELFHOST_LANE_LAST_REASON="fail-closed:missing-range-args"
    printf 'full\n'
    return 0
  fi

  local -a g=(env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory 'GIT_CONFIG_VALUE_0=*' git -C "$repo")
  if ! "${g[@]}" rev-parse --verify --quiet "${base}^{commit}" >/dev/null 2>&1 \
     || ! "${g[@]}" rev-parse --verify --quiet "${head}^{commit}" >/dev/null 2>&1; then
    SELFHOST_LANE_LAST_REASON="fail-closed:unresolvable-commits"
    printf 'full\n'
    return 0
  fi

  local diff_out=""
  if ! diff_out="$("${g[@]}" diff --no-renames --name-only "$base" "$head" 2>/dev/null)"; then
    SELFHOST_LANE_LAST_REASON="fail-closed:git-diff-error"
    printf 'full\n'
    return 0
  fi

  if [[ -z "$diff_out" ]]; then
    SELFHOST_LANE_LAST_REASON="empty-diff-fast"
    printf 'fast\n'
    return 0
  fi

  local lane=""
  lane="$(OC_V5_SELFHOST_LANE="" selfhost_classify_lane_files - <<<"$diff_out")" || return $?
  if [[ "$lane" == full ]]; then
    local first_hit=""
    while IFS= read -r line; do
      if selfhost_path_requires_full_lane "$line"; then
        first_hit="$line"
        break
      fi
    done <<<"$diff_out"
    SELFHOST_LANE_LAST_REASON="high-risk-path:${first_hit:-diff}"
  else
    SELFHOST_LANE_LAST_REASON="default-fast"
  fi
  printf '%s\n' "$lane"
  return 0
}

# 统一解析有效车道：
#   1. 若环境 OC_V5_SELFHOST_LANE 显式为 fast|full，直接生效（非法值返回 2）；
#   2. 否则若 requested_lane 显式为 fast|full，采用之；
#   3. 否则（auto）按 <repo> <base> <head> 真实 diff 分类。
selfhost_resolve_effective_lane() { # <requested_lane> <repo> <base> <head>
  local req_raw="${1:-auto}" repo="${2:-}" base="${3:-}" head="${4:-}"
  local env_lane="" req_lane=""

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || return 2
    if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
      SELFHOST_LANE_LAST_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
      printf '%s\n' "$env_lane"
      return 0
    fi
  fi

  req_lane="$(selfhost_lane_normalize "$req_raw")" || return 2
  if [[ "$req_lane" == fast || "$req_lane" == full ]]; then
    SELFHOST_LANE_LAST_REASON="explicit:${req_lane}"
    printf '%s\n' "$req_lane"
    return 0
  fi

  selfhost_classify_lane_range "$repo" "$base" "$head"
}
