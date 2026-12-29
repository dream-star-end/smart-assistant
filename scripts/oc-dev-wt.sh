#!/usr/bin/env bash
# oc-dev-wt.sh — 极速零权限错配开发工作树管理工具 (OCV5-957 P1 Slice 3)
#
# 核心特性:
#   1. 唯一持久化裸仓对象池 (.git-bare/smart-assistant.git)，容器与宿主机双视角自动识别；
#   2. 幂等配置 git safe.directory '*'；宿主机 root 执行时自动 chown -RP 1000:1000 (零权限报错)；
#   3. <3s 零拷贝创建隔离工作树 + 秒级 node_modules 软链挂接 + 可选已验真私有声明播种；
#   4. 商业专用分支防护 (严禁同步/检出/删除 feat/v5-aurora*、commercial/*、feat/commercial*、release/commercial* 等商业分支；仅精确放行单主干 feat/v5-aurora-rewrite) 与 live/donor 目录保护；
#   5. 合入即焚 (clean) 与安全僵尸清扫 (prune: 自动保护脏树、未合入提交与近期活跃目录)。
#
# 环境变量覆盖 (便于宿主机/容器切换及全隔离单测):
#   OC_DEV_WT_ROOT              工作树根目录
#   OC_DEV_WT_BARE_DIR          裸仓对象池路径
#   OC_DEV_WT_UPSTREAM          默认上游仓库路径或 URL
#   OC_DEV_WT_NODE_MODULES      默认挂接的 node_modules 路径 (传 none 禁用自动探测)
#   OC_DEV_WT_DONOR             默认 tsc 缓存 donor 目录
#   OC_DEV_WT_TARGET_UID_GID    宿主机 root 执行时修正的目标属主 (默认 1000:1000)
set -euo pipefail

readonly CONTAINER_WT_ROOT="/home/agent/.openclaude/workspace"
readonly HOST_WT_ROOT="/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace"
readonly PROTECTED_LIVE_DIR="/opt/openclaude/openclaude-v5-selfhost-live"
# 单主干默认分支（OCV5-1174：收敛至 feat/v5-aurora-rewrite；保留常量名兼容内部引用）
readonly DEFAULT_SELFHOST_BRANCH="feat/v5-aurora-rewrite"
readonly TARGET_UID_GID="${OC_DEV_WT_TARGET_UID_GID:-1000:1000}"

write_wt_lease() {
  local wt_path="$1" branch="$2"
  local lease_hours="${OC_DEV_WT_LEASE_HOURS:-24}"
  local owner="${OC_DEV_WT_LEASE_OWNER:-${USER:-agent}}"
  [[ "$lease_hours" =~ ^[0-9]+$ ]] || lease_hours=24
  local now_epoch expires_epoch created_at expires_at
  now_epoch="$(date +%s)"
  expires_epoch=$(( now_epoch + lease_hours * 3600 ))
  created_at="$(date -u -d "@${now_epoch}" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)"
  expires_at="$(date -u -d "@${expires_epoch}" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '{"schemaVersion":1,"owner":"%s","branch":"%s","createdAt":"%s","expiresAt":"%s","leaseHours":%s}\n' \
    "$(json_escape "$owner")" "$(json_escape "$branch")" "$created_at" "$expires_at" "$lease_hours" \
    >"$wt_path/.oc-wt-lease.json"
}

GIT_SAFE=(-c "safe.directory=*")

usage() {
  cat <<'EOF'
Usage:
  scripts/oc-dev-wt.sh init [--upstream <path-or-url>]
  scripts/oc-dev-wt.sh sync [--branch feat/v5-aurora-rewrite]
  scripts/oc-dev-wt.sh create <name> [--branch <br>] [--base <ref>] [--seed-tsc <donor>] [--link-node-modules <path>]
  scripts/oc-dev-wt.sh list [--json]
  scripts/oc-dev-wt.sh clean <name> [--force] [--delete-branch]
  scripts/oc-dev-wt.sh prune [--older-than-days N] [--dry-run]
  scripts/oc-dev-wt.sh seed-tsc <wt-path> [--donor <dir>]
    仅对依赖自指的工作树复用已验证快照；无证或整树软链则冷建，不拷 donor 缓存。

Environment Overrides:
  OC_DEV_WT_ROOT            Override worktree parent directory
  OC_DEV_WT_BARE_DIR        Override bare repository object pool path
  OC_DEV_WT_UPSTREAM        Override upstream git repository URL or path
  OC_DEV_WT_NODE_MODULES    Override default node_modules path (or 'none')
  OC_DEV_WT_DONOR           Override default donor directory for seed-tsc
EOF
}

die() {
  echo "✗ [oc-dev-wt] $*" >&2
  exit "${OC_DEV_WT_EXIT_CODE:-2}"
}

die_guard() {
  OC_DEV_WT_EXIT_CODE=3 die "$*"
}

strip_trailing_slash() {
  local p="$1"
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}

resolve_wt_root() {
  if [[ -n "${OC_DEV_WT_ROOT:-}" ]]; then
    strip_trailing_slash "$OC_DEV_WT_ROOT"
    return 0
  fi
  if [[ -d "$CONTAINER_WT_ROOT" ]]; then
    printf '%s\n' "$CONTAINER_WT_ROOT"
    return 0
  fi
  if [[ -d "$HOST_WT_ROOT" ]]; then
    printf '%s\n' "$HOST_WT_ROOT"
    return 0
  fi
  printf '%s\n' "$CONTAINER_WT_ROOT"
}

resolve_bare_dir() {
  if [[ -n "${OC_DEV_WT_BARE_DIR:-}" ]]; then
    strip_trailing_slash "$OC_DEV_WT_BARE_DIR"
    return 0
  fi
  if [[ -n "${OC_DEV_WT_ROOT:-}" ]]; then
    printf '%s/.git-bare/smart-assistant.git\n' "$(resolve_wt_root)"
    return 0
  fi
  if [[ -d "$CONTAINER_WT_ROOT/.git-bare/smart-assistant.git" ]]; then
    printf '%s/.git-bare/smart-assistant.git\n' "$CONTAINER_WT_ROOT"
    return 0
  fi
  if [[ -d "$HOST_WT_ROOT/.git-bare/smart-assistant.git" ]]; then
    printf '%s/.git-bare/smart-assistant.git\n' "$HOST_WT_ROOT"
    return 0
  fi
  printf '%s/.git-bare/smart-assistant.git\n' "$(resolve_wt_root)"
}

# 容器 (/home/agent/.openclaude/workspace) 与宿主机 (/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace) 双向路径映射
translate_wt_path() {
  local raw="$1" wt_root="${2:-$(resolve_wt_root)}" alt_root="${OC_DEV_WT_ALT_ROOT:-}"
  local src=""
  for src in "$CONTAINER_WT_ROOT" "$HOST_WT_ROOT" "$alt_root"; do
    [[ -n "$src" && "$src" != "$wt_root" ]] || continue
    src="$(strip_trailing_slash "$src")"
    if [[ "$raw" == "$src" ]]; then
      printf '%s\n' "$wt_root"
      return 0
    elif [[ "$raw" == "$src"/* ]]; then
      printf '%s%s\n' "$wt_root" "${raw#"$src"}"
      return 0
    fi
  done
  printf '%s\n' "$raw"
}

# 将新建工作树的 .git 文件转为相对路径 (gitdir: ../.git-bare/...)，实现宿主机与容器双视角同时零报错执行 git
relativize_wt_dotgit() {
  local wt_path="$1"
  [[ -f "$wt_path/.git" && ! -L "$wt_path/.git" ]] || return 0
  python3 - "$wt_path" <<'PY' || true
import os, sys
wt = os.path.abspath(sys.argv[1])
dot = os.path.join(wt, '.git')
raw = open(dot, encoding='utf-8').read().strip()
if not raw.startswith('gitdir:'):
    sys.exit(0)
gd = raw[7:].strip()
if not os.path.isabs(gd):
    sys.exit(0)
rel = os.path.relpath(gd, wt)
tmp = os.path.join(gd, 'dotgit.rel.tmp')
with open(tmp, 'w', encoding='utf-8') as f:
    f.write(f'gitdir: {rel}\n')
os.replace(tmp, dot)
PY
}

# 仅移除在双命名空间下目录均已真实消失的裸仓 worktrees/<entry> 孤立登记，绝不改写他侧活跃 worktree 的 gitdir 指针
prune_missing_bare_worktree_entries() {
  local bare_dir="$1" wt_root="$2"
  [[ -d "$bare_dir/worktrees" ]] || return 0
  local entry_dir gf raw mapped raw_wt mapped_wt
  shopt -s nullglob
  for entry_dir in "$bare_dir"/worktrees/*; do
    [[ -d "$entry_dir" && ! -L "$entry_dir" ]] || continue
    [[ ! -e "$entry_dir/locked" && ! -L "$entry_dir/locked" ]] || continue
    gf="$entry_dir/gitdir"
    [[ -f "$gf" && ! -L "$gf" ]] || continue
    IFS= read -r raw <"$gf" || continue
    raw="${raw%$'\r'}"
    [[ -n "$raw" ]] || continue
    if [[ "$raw" != /* ]]; then
      raw="$(realpath -m "$entry_dir/$raw" 2>/dev/null || printf '%s/%s' "$entry_dir" "$raw")"
    fi
    mapped="$(translate_wt_path "$raw" "$wt_root")"
    raw_wt="${raw%/.git}"
    mapped_wt="${mapped%/.git}"
    if [[ ! -e "$raw" && ! -L "$raw" && ! -d "$raw_wt" && ! -e "$mapped" && ! -L "$mapped" && ! -d "$mapped_wt" ]]; then
      rm -rf --one-file-system -- "$entry_dir"
    fi
  done
  shopt -u nullglob
}

# 校验 .oc-wt-lease.json 有效租期：不存在返回 1（无租约）；未过期或损坏/软链 fail-closed 返回 0（受保护）
wt_has_active_lease() {
  local wt_path="$1"
  local lease_file="$wt_path/.oc-wt-lease.json"
  if [[ ! -e "$lease_file" && ! -L "$lease_file" ]]; then
    return 1
  fi
  python3 - "$lease_file" <<'PY'
import datetime, json, os, stat, sys, time
p = sys.argv[1]
try:
    st = os.lstat(p)
    if not stat.S_ISREG(st.st_mode) or st.st_size >= 65536:
        sys.exit(0)
    raw = json.loads(open(p, 'rb').read())['expiresAt']
    if isinstance(raw, str):
        dt = datetime.datetime.fromisoformat(raw.replace('Z', '+00:00'))
        exp = (dt if dt.tzinfo else dt.replace(tzinfo=datetime.timezone.utc)).timestamp()
    elif type(raw) in (int, float):
        exp = float(raw)
    else:
        sys.exit(0)
    if not (exp > 0):
        sys.exit(0)
    sys.exit(0 if exp > time.time() else 1)
except Exception:
    sys.exit(0)
PY
}

# 支持跨命名空间 .git 文件只读探测 git 命令（经 --git-dir/--work-tree，绝不改写磁盘上的 .git 指针）
wt_git_cmd() {
  local wt_path="$1"; shift
  if [[ -f "$wt_path/.git" && ! -L "$wt_path/.git" ]]; then
    local line raw mapped wt_root
    IFS= read -r line <"$wt_path/.git" 2>/dev/null || line=""
    line="${line%$'\r'}"
    if [[ "$line" == "gitdir:"* ]]; then
      raw="${line#gitdir:}"
      raw="${raw#"${raw%%[![:space:]]*}"}"
      if [[ "$raw" == /* && ! -d "$raw" ]]; then
        wt_root="$(resolve_wt_root)"
        mapped="$(translate_wt_path "$raw" "$wt_root")"
        if [[ "$mapped" != "$raw" && -d "$mapped" ]]; then
          git "${GIT_SAFE[@]}" -C "$wt_path" --git-dir="$mapped" --work-tree="$wt_path" "$@"
          return $?
        fi
      fi
    fi
  fi
  git "${GIT_SAFE[@]}" -C "$wt_path" "$@"
}

# 幂等检查并追加全局 safe.directory '*'，绝不重复写入
ensure_safe_directory() {
  local existing line
  existing="$(git config --global --get-all safe.directory 2>/dev/null || true)"
  while IFS= read -r line; do
    case "$line" in
      '*') return 0 ;;
    esac
  done <<<"$existing"
  git config --global --add safe.directory '*' 2>/dev/null || true
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

# 商业专用分支防护：严禁同步、检出、基于或删除 feat/v5-aurora*、commercial/*、feat/commercial*、release/commercial* 等商业分支
# （仅精确放行唯一单主干 feat/v5-aurora-rewrite，允许正常 init/sync/create --base/prune）
is_commercial_ref() {
  local raw="$1"
  local norm="$raw"
  norm="${norm#refs/heads/}"
  norm="${norm#refs/remotes/origin/}"
  norm="${norm#refs/remotes/}"
  norm="${norm#origin/}"
  case "$norm" in
    feat/v5-aurora|feat/v5-aurora/*|commercial|commercial/*|feat/commercial*|release/commercial*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

assert_not_commercial_ref() {
  local ref="$1" ctx="${2:-operation}"
  if is_commercial_ref "$ref"; then
    die_guard "商业分支防护拦截: 严禁在 ${ctx} 中触碰商业版分支 '${ref}'"
  fi
}

# 严禁对 /opt/openclaude/openclaude-v5-selfhost-live 或 donor release 目录做任何破坏性操作
assert_not_protected_path() {
  local target="$1" donor_hint="${2:-}"
  [[ -n "$target" ]] || die "目标路径为空"
  local canon
  canon="$(realpath -m "$target")"
  case "$canon" in
    /|/opt|/opt/openclaude|"$PROTECTED_LIVE_DIR"|"$PROTECTED_LIVE_DIR"/*|/opt/openclaude/*)
      die_guard "安全边界拦截: 严禁对受保护宿主/容器发布目录执行写或删除操作: $canon"
      ;;
  esac
  if [[ -n "$donor_hint" && -e "$donor_hint" ]]; then
    local canon_donor
    canon_donor="$(realpath -m "$donor_hint")"
    if [[ "$canon" == "$canon_donor" || "$canon" == "$canon_donor"/* ]]; then
      die_guard "安全边界拦截: 严禁破坏性修改 donor 目录: $canon"
    fi
  fi
}

assert_safe_wt_deletion_target() {
  local wt_path="$1" wt_root="$2" bare_dir="$3"
  assert_not_protected_path "$wt_path"
  local canon_wt canon_root canon_bare
  canon_wt="$(realpath -m "$wt_path")"
  canon_root="$(realpath -m "$wt_root")"
  canon_bare="$(realpath -m "$bare_dir")"
  if [[ "$canon_wt" == "$canon_root" || "$canon_wt" != "$canon_root"/* ]]; then
    die_guard "安全边界拦截: 目标不在工作树根目录 ($canon_root) 下: $canon_wt"
  fi
  if [[ "$canon_wt" == "$canon_bare" || "$canon_wt" == "$canon_bare"/* ]]; then
    die_guard "安全边界拦截: 严禁把裸仓对象池当作工作树删除: $canon_wt"
  fi
  local base_name
  base_name="$(basename "$canon_wt")"
  case "$base_name" in
    .git-bare|sessions|self-evolve|ops|tools|work|web-context)
      die_guard "安全边界拦截: 严禁删除受保护工作区目录: $canon_wt"
      ;;
  esac
}

# 宿主机以 root 执行时自动 chown -RP 1000:1000 (-P 确保绝不穿透 node_modules 软链污染 donor)
fix_permissions() {
  local target="$1"
  [[ -e "$target" || -L "$target" ]] || return 0
  [[ "${OC_DEV_WT_SKIP_CHOWN:-0}" != "1" ]] || return 0
  if [[ "$(id -u)" == "0" || "${OC_DEV_WT_SIMULATE_ROOT:-0}" == "1" ]]; then
    assert_not_protected_path "$target"
    if [[ -n "${OC_DEV_WT_CHOWN_LOG:-}" ]]; then
      printf '%s\t%s\n' "$TARGET_UID_GID" "$target" >>"$OC_DEV_WT_CHOWN_LOG"
    fi
    if [[ "$(id -u)" == "0" ]]; then
      chown -RP "$TARGET_UID_GID" -- "$target"
    fi
  fi
}

validate_wt_name() {
  local name="$1"
  if [[ -z "$name" ]]; then
    die "工作树名称不能为空"
  fi
  if [[ "$name" == "." || "$name" == ".." || "$name" == *..* || "$name" == */* || "$name" == *\\* ]]; then
    die_guard "非法工作树名 '$name': 严禁包含路径穿越 ('..' 或 '/')"
  fi
  if [[ ! "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]]; then
    die "非法工作树名 '$name': 仅允许字母数字及 '._-'，且必须以字母或数字开头 (长度 ≤ 80)"
  fi
  local slug="${name#wt-}"
  if [[ -z "$slug" || ! "$slug" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]]; then
    die "非法工作树名 '$name': 缺少有效名称主体"
  fi
  case "$name" in
    .git-bare|sessions|self-evolve|ops|tools|work|web-context|openclaude-v5-selfhost-live)
      die_guard "非法工作树名 '$name': 命中保留目录名"
      ;;
  esac
}

ensure_bare_excludes() {
  local bare_dir="$1"
  local exclude_file="$bare_dir/info/exclude"
  mkdir -p "$bare_dir/info"
  touch "$exclude_file"
  local pattern
  for pattern in "node_modules" "node_modules/" "*.tsbuildinfo"; do
    if ! grep -qxF "$pattern" "$exclude_file" 2>/dev/null; then
      printf '%s\n' "$pattern" >>"$exclude_file"
    fi
  done
}

require_bare_repo() {
  local bare_dir="$1"
  if [[ ! -d "$bare_dir" ]]; then
    die "裸仓对象池不存在: $bare_dir (请先运行 'oc-dev-wt.sh init')"
  fi
  local is_bare
  is_bare="$(git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --is-bare-repository 2>/dev/null || true)"
  [[ "$is_bare" == "true" ]] || die "路径不是合法的 Git 裸仓: $bare_dir"
}

detect_default_upstream() {
  local bare_dir="$1"
  if [[ -n "${OC_DEV_WT_UPSTREAM:-}" ]]; then
    printf '%s\n' "$OC_DEV_WT_UPSTREAM"
    return 0
  fi
  if [[ -d "$bare_dir" ]]; then
    local existing_url
    existing_url="$(git "${GIT_SAFE[@]}" -C "$bare_dir" config --get remote.origin.url 2>/dev/null || true)"
    if [[ -n "$existing_url" ]]; then
      printf '%s\n' "$existing_url"
      return 0
    fi
  fi
  if [[ -z "${OC_DEV_WT_ROOT:-}" && -d "/opt/openclaude/openclaude-v5-selfhost" ]]; then
    printf '%s\n' "/opt/openclaude/openclaude-v5-selfhost"
    return 0
  fi
  return 1
}

is_branch_checked_out_anywhere() {
  local bare_dir="$1" target_branch="$2"
  local line
  while IFS= read -r line; do
    if [[ "$line" == "branch refs/heads/$target_branch" ]]; then
      return 0
    fi
  done < <(git "${GIT_SAFE[@]}" -C "$bare_dir" worktree list --porcelain 2>/dev/null || true)
  return 1
}

# 检查工作树未提交/未跟踪改动（自动忽略软链挂接的 node_modules 与播种的 *.tsbuildinfo）
wt_dirty_lines() {
  local wt_path="$1"
  [[ -d "$wt_path" ]] || return 0
  local raw line path_part
  raw="$(wt_git_cmd "$wt_path" status --porcelain --untracked-files=normal 2>/dev/null || echo "BROKEN_GIT_WORKTREE")"
  [[ -n "$raw" ]] || return 0
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    if [[ "$line" == "?? "* ]]; then
      path_part="${line#\?\? }"
      path_part="${path_part%/}"
      if [[ "$path_part" == "node_modules" && -L "$wt_path/node_modules" ]]; then
        continue
      fi
      if [[ "$path_part" == ".oc-wt-lease.json" ]]; then
        continue
      fi
      if [[ "$path_part" == *.tsbuildinfo || "$path_part" == */*.tsbuildinfo ]]; then
        continue
      fi
    fi
    printf '%s\n' "$line"
  done <<<"$raw"
}

wt_is_dirty() {
  local wt_path="$1"
  local lines
  lines="$(wt_dirty_lines "$wt_path")"
  [[ -n "$lines" ]]
}

# 计算工作树最后修改时间 (epoch 秒)，排除软链或目录型 node_modules 避免穿透到 donor
wt_last_mtime_epoch() {
  local wt_path="$1"
  if [[ ! -e "$wt_path" ]]; then
    printf '0\n'
    return 0
  fi
  local max_ts=""
  max_ts="$(
    find "$wt_path" -name node_modules -prune -o -printf '%T@\n' 2>/dev/null \
      | awk 'BEGIN { m = 0 } { v = int($1); if (v > m) m = v } END { print m }'
  )"
  if [[ -z "$max_ts" || "$max_ts" == "0" ]]; then
    max_ts="$(stat -c '%Y' "$wt_path" 2>/dev/null || echo 0)"
  fi
  printf '%s\n' "$max_ts"
}

epoch_to_iso_utc() {
  local epoch="${1:-0}"
  if [[ "$epoch" -le 0 ]]; then
    printf '%s\n' ""
    return 0
  fi
  date -u -d "@$epoch" '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || printf '%s\n' "$epoch"
}

resolve_nm_target() {
  local explicit_arg="$1"
  if [[ "$explicit_arg" == "none" || "$explicit_arg" == "off" || "$explicit_arg" == "false" ]]; then
    return 1
  fi
  if [[ -n "$explicit_arg" ]]; then
    if [[ "$(basename "$explicit_arg")" == "node_modules" && -d "$explicit_arg" ]]; then
      realpath -s "$explicit_arg"
      return 0
    elif [[ -d "$explicit_arg/node_modules" ]]; then
      realpath -s "$explicit_arg/node_modules"
      return 0
    elif [[ -d "$explicit_arg" ]]; then
      realpath -s "$explicit_arg"
      return 0
    fi
    die "--link-node-modules 目标目录不存在: $explicit_arg"
  fi

  if [[ -n "${OC_DEV_WT_NODE_MODULES:-}" ]]; then
    if [[ "$OC_DEV_WT_NODE_MODULES" == "none" || "$OC_DEV_WT_NODE_MODULES" == "off" ]]; then
      return 1
    fi
    if [[ -d "$OC_DEV_WT_NODE_MODULES" ]]; then
      realpath -s "$OC_DEV_WT_NODE_MODULES"
      return 0
    fi
    die "OC_DEV_WT_NODE_MODULES 目录不存在: $OC_DEV_WT_NODE_MODULES"
  fi

  # 若使用自定义隔离 OC_DEV_WT_ROOT 且未开启自动探测，避免单测意外耦合宿主全局目录；默认生产路径自动探测
  if [[ -n "${OC_DEV_WT_ROOT:-}" && "${OC_DEV_WT_AUTO_PROBE_NM:-0}" != "1" ]]; then
    return 1
  fi

  local candidate
  for candidate in \
    "/opt/openclaude/node_modules" \
    "/opt/openclaude/openclaude-v5-selfhost/node_modules" \
    "/opt/openclaude/openclaude-v5-selfhost-live/node_modules"
  do
    if [[ -d "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

link_wt_node_modules() {
  local wt_path="$1" explicit_arg="$2"
  local nm_target=""
  if nm_target="$(resolve_nm_target "$explicit_arg")"; then
    if [[ -e "$wt_path/node_modules" && ! -L "$wt_path/node_modules" ]]; then
      echo "  · 保留已有实体 node_modules 目录: $wt_path/node_modules"
      return 0
    fi
    ln -sfn -- "$nm_target" "$wt_path/node_modules"
    echo "  · 已挂接 node_modules -> $nm_target"
  fi
}

do_seed_tsc() {
  local wt_path="$1" donor="$2"
  assert_not_protected_path "$wt_path" "$donor"
  [[ -d "$wt_path" ]] || die "目标工作树目录不存在: $wt_path"
  [[ -e "$wt_path/.git" ]] || die "目标路径不是合法 Git 工作树: $wt_path"
  [[ -n "$donor" ]] || die "seed-tsc 需要指定 donor 目录 (--donor <dir> 或 OC_DEV_WT_DONOR)"
  [[ -d "$donor" ]] || die "donor 目录不存在: $donor"

  local canon_wt canon_donor
  canon_wt="$(realpath "$wt_path")"
  canon_donor="$(realpath "$donor")"
  [[ "$canon_wt" != "$canon_donor" ]] || die "seed-tsc 的目标工作树与 donor 不能为同一目录: $canon_wt"
  assert_not_protected_path "$canon_wt" "$canon_donor"

  # Keep the protected-path checks above, but never copy bare build info.
  # In particular a whole node_modules symlink can resolve another tree's
  # workspace packages. Such a checkout cannot consume a private snapshot.
  local lib
  lib="$(realpath "$(dirname "${BASH_SOURCE[0]}")/lib")"
  if [[ -L "$canon_wt/node_modules" || ! -d "$canon_wt/node_modules" ]] ||
     ! python3 -I -B "$lib/v5-workspace-links.py" check "$canon_wt" "$canon_donor" >/dev/null; then
    echo "  · seed-tsc: cold: 工作区依赖未自指，跳过缓存"
    return 0
  fi
  (cd "$canon_wt" && node "$lib/build-v5-worktree-tsc-seed.mjs" restore) || die "seed-tsc 恢复失败"
  fix_permissions "$canon_wt"
}

resolve_wt_path_by_name() {
  local name="$1" wt_root="$2" bare_dir="$3"
  validate_wt_name "$name"
  local slug="${name#wt-}"
  local primary="$wt_root/wt-$slug"
  if [[ -e "$primary" || -L "$primary" ]]; then
    printf '%s\n' "$primary"
    return 0
  fi
  local direct="$wt_root/$name"
  if [[ -e "$direct" || -L "$direct" ]]; then
    printf '%s\n' "$direct"
    return 0
  fi
  # 检查是否是目录已缺失但仍登记在 bare worktrees 中的僵尸项
  local line candidate="" mapped_cand=""
  while IFS= read -r line; do
    if [[ "$line" == "worktree "* ]]; then
      candidate="${line#worktree }"
      mapped_cand="$(translate_wt_path "$candidate" "$wt_root")"
      if [[ "$candidate" == "$primary" || "$candidate" == "$direct" || "$mapped_cand" == "$primary" || "$mapped_cand" == "$direct" ]]; then
        printf '%s\n' "$mapped_cand"
        return 0
      fi
    fi
  done < <(git "${GIT_SAFE[@]}" -C "$bare_dir" worktree list --porcelain 2>/dev/null || true)
  printf '%s\n' "$primary"
  return 1
}

cmd_init() {
  local upstream=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --upstream)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--upstream 需要提供路径或 URL"
        upstream="$2"
        shift 2
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        die "init 未知参数: $1"
        ;;
    esac
  done

  local wt_root bare_dir
  wt_root="$(resolve_wt_root)"
  bare_dir="$(resolve_bare_dir)"
  mkdir -p "$wt_root" "$(dirname "$bare_dir")"

  if [[ -d "$bare_dir" && -f "$bare_dir/HEAD" ]]; then
    local is_bare
    is_bare="$(git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --is-bare-repository 2>/dev/null || true)"
    [[ "$is_bare" == "true" ]] || die "路径已存在但不是 Git 裸仓: $bare_dir"
    echo "══ oc-dev-wt init (校验已有裸仓对象池) ══"
  else
    if [[ -e "$bare_dir" ]]; then
      # 允许空目录初始化，拒绝覆盖非空非裸仓目录
      if [[ -n "$(ls -A "$bare_dir" 2>/dev/null || true)" ]]; then
        die "目标裸仓路径已存在且非空非裸仓: $bare_dir"
      fi
    fi
    echo "══ oc-dev-wt init (新建持久化裸仓对象池) ══"
    git "${GIT_SAFE[@]}" init --bare "$bare_dir" >/dev/null
  fi

  ensure_bare_excludes "$bare_dir"

  # 若裸仓本地已存在受拦截的商业分支头引用，严禁静默删除，直接 fail-closed 报错停止
  local local_ref local_br local_heads_out=""
  local -a blocked_refs=()
  if ! local_heads_out="$(git "${GIT_SAFE[@]}" -C "$bare_dir" for-each-ref --format='%(refname)' refs/heads/ 2>&1)"; then
    die_guard "商业分支防护拦截: 无法枚举裸仓本地分支引用 (${local_heads_out})，已按 fail-closed 停止"
  fi
  while IFS= read -r local_ref; do
    [[ -n "$local_ref" ]] || continue
    local_br="${local_ref#refs/heads/}"
    if is_commercial_ref "$local_br"; then
      blocked_refs+=("$local_br")
    fi
  done <<<"$local_heads_out"
  if [[ "${#blocked_refs[@]}" -gt 0 ]]; then
    die_guard "商业分支防护拦截: 裸仓本地存在受保护商业分支引用 (${blocked_refs[*]})，拒绝静默删除，请人工确认后处理"
  fi

  if [[ -z "$upstream" ]]; then
    upstream="$(detect_default_upstream "$bare_dir" || true)"
  fi

  if [[ -n "$upstream" ]]; then
    if git "${GIT_SAFE[@]}" -C "$bare_dir" remote get-url origin >/dev/null 2>&1; then
      git "${GIT_SAFE[@]}" -C "$bare_dir" remote set-url origin "$upstream"
    else
      git "${GIT_SAFE[@]}" -C "$bare_dir" remote add origin "$upstream"
    fi
    git "${GIT_SAFE[@]}" -C "$bare_dir" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'

    # 拉取远端引用并同步单主干分支 (feat/v5-aurora-rewrite)
    git "${GIT_SAFE[@]}" -C "$bare_dir" fetch --prune origin --quiet

    if git "${GIT_SAFE[@]}" -C "$bare_dir" show-ref --verify --quiet "refs/remotes/origin/$DEFAULT_SELFHOST_BRANCH"; then
      if ! is_branch_checked_out_anywhere "$bare_dir" "$DEFAULT_SELFHOST_BRANCH"; then
        git "${GIT_SAFE[@]}" -C "$bare_dir" update-ref \
          "refs/heads/$DEFAULT_SELFHOST_BRANCH" \
          "refs/remotes/origin/$DEFAULT_SELFHOST_BRANCH"
      fi
      git "${GIT_SAFE[@]}" -C "$bare_dir" symbolic-ref HEAD "refs/heads/$DEFAULT_SELFHOST_BRANCH"
    else
      # 若测试上游使用其他非商业默认分支 (如 main)，同步首个非商业远端分支以便无参 create 可解析 HEAD
      local remote_ref short_br
      while IFS= read -r remote_ref; do
        short_br="${remote_ref#refs/remotes/origin/}"
        [[ "$short_br" != "HEAD" ]] || continue
        if ! is_commercial_ref "$short_br"; then
          if ! is_branch_checked_out_anywhere "$bare_dir" "$short_br"; then
            git "${GIT_SAFE[@]}" -C "$bare_dir" update-ref "refs/heads/$short_br" "$remote_ref"
          fi
          git "${GIT_SAFE[@]}" -C "$bare_dir" symbolic-ref HEAD "refs/heads/$short_br"
          break
        fi
      done < <(git "${GIT_SAFE[@]}" -C "$bare_dir" for-each-ref --format='%(refname)' refs/remotes/origin/ 2>/dev/null || true)
    fi
    echo "  · upstream=$upstream"
  fi

  fix_permissions "$(dirname "$bare_dir")"
  fix_permissions "$bare_dir"
  echo "✓ 裸仓对象池就绪: $bare_dir"
}

cmd_sync() {
  local branch="$DEFAULT_SELFHOST_BRANCH"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--branch 需要提供分支名"
        branch="$2"
        shift 2
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        die "sync 未知参数: $1"
        ;;
    esac
  done

  assert_not_commercial_ref "$branch" "sync"

  local bare_dir
  bare_dir="$(resolve_bare_dir)"
  require_bare_repo "$bare_dir"

  if [[ -n "${OC_DEV_WT_UPSTREAM:-}" ]]; then
    if git "${GIT_SAFE[@]}" -C "$bare_dir" remote get-url origin >/dev/null 2>&1; then
      git "${GIT_SAFE[@]}" -C "$bare_dir" remote set-url origin "$OC_DEV_WT_UPSTREAM"
    else
      git "${GIT_SAFE[@]}" -C "$bare_dir" remote add origin "$OC_DEV_WT_UPSTREAM"
    fi
  fi

  git "${GIT_SAFE[@]}" -C "$bare_dir" remote get-url origin >/dev/null 2>&1 \
    || die "裸仓未配置 origin 上游 (请先执行 init --upstream <url>)"

  local old_sha="" new_sha=""
  old_sha="$(git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "refs/remotes/origin/${branch}^{commit}" 2>/dev/null || true)"

  # 不带 '+' 前缀的 refspec 强制要求远端跟踪分支本身只能快进 (fast-forward only)
  if ! git "${GIT_SAFE[@]}" -C "$bare_dir" fetch origin "refs/heads/${branch}:refs/remotes/origin/${branch}" --quiet; then
    die "快进同步失败: 上游分支 '${branch}' 不存在或发生非快进历史重写 (non-fast-forward)"
  fi

  new_sha="$(git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify "refs/remotes/origin/${branch}^{commit}")"

  if ! is_branch_checked_out_anywhere "$bare_dir" "$branch"; then
    if git "${GIT_SAFE[@]}" -C "$bare_dir" show-ref --verify --quiet "refs/heads/$branch"; then
      if ! git "${GIT_SAFE[@]}" -C "$bare_dir" merge-base --is-ancestor "refs/heads/$branch" "$new_sha"; then
        die "本地裸仓分支 refs/heads/${branch} 含未合入分叉提交，拒绝非快进覆盖"
      fi
    fi
    git "${GIT_SAFE[@]}" -C "$bare_dir" update-ref "refs/heads/$branch" "$new_sha"
  fi

  fix_permissions "$bare_dir"
  echo "✓ sync ${branch}: ${old_sha:+${old_sha:0:12} -> }${new_sha:0:12}"
}

cmd_create() {
  local name="" branch="" base_ref="" seed_donor="" link_nm="" no_link_nm=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--branch 需要提供分支名"
        branch="$2"
        shift 2
        ;;
      --base)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--base 需要提供基准引用"
        base_ref="$2"
        shift 2
        ;;
      --seed-tsc)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--seed-tsc 需要提供 donor 目录路径"
        seed_donor="$2"
        shift 2
        ;;
      --link-node-modules)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--link-node-modules 需要提供目录路径"
        link_nm="$2"
        shift 2
        ;;
      --no-link-node-modules)
        no_link_nm=1
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      --*)
        die "create 未知参数: $1"
        ;;
      *)
        [[ -z "$name" ]] || die "create 多余位置参数: $1"
        name="$1"
        shift
        ;;
    esac
  done

  validate_wt_name "$name"
  local slug="${name#wt-}"
  if [[ -z "$branch" ]]; then
    branch="feat/${slug}"
  fi

  assert_not_commercial_ref "$branch" "create --branch"
  if [[ "$branch" == "$DEFAULT_SELFHOST_BRANCH" || "$branch" == "refs/heads/$DEFAULT_SELFHOST_BRANCH" ]]; then
    die_guard "禁止直接在隔离工作树检出主干分支 '$DEFAULT_SELFHOST_BRANCH'，请使用特性分支"
  fi
  if [[ -n "$base_ref" ]]; then
    assert_not_commercial_ref "$base_ref" "create --base"
  fi

  local wt_root bare_dir wt_path
  wt_root="$(resolve_wt_root)"
  bare_dir="$(resolve_bare_dir)"
  require_bare_repo "$bare_dir"
  ensure_bare_excludes "$bare_dir"

  mkdir -p "$wt_root"
  wt_path="$wt_root/wt-$slug"
  assert_not_protected_path "$wt_path" "$seed_donor"

  if [[ -e "$wt_path" || -L "$wt_path" || -e "$wt_root/$name" || -L "$wt_root/$name" ]]; then
    die "重名冲突: 工作树目录已存在 ($wt_path)"
  fi

  # The container and foreign bare repositories retain their own policy.
  if [[ "$wt_root" -ef "$HOST_WT_ROOT" && -d /opt/openclaude/openclaude-v5-selfhost ]]; then
    source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-worktree-admission.sh"
    v5_worktree_admit --shared create_checkout "$bare_dir" "$wt_path" "$branch" "$base_ref" "$no_link_nm" "$link_nm" "$seed_donor"
  else
    create_checkout "$bare_dir" "$wt_path" "$branch" "$base_ref" "$no_link_nm" "$link_nm" "$seed_donor"
  fi
}

create_checkout() {
  local bare_dir="$1" wt_path="$2" branch="$3" base_ref="$4" no_link_nm="$5" link_nm="$6" seed_donor="$7"
  # 仅清理双视角下目录均已真实不存在的断裂 worktree 登记（不调裸 git worktree prune 以免误删他侧活跃登记）
  prune_missing_bare_worktree_entries "$bare_dir" "$(dirname "$wt_path")"

  if is_branch_checked_out_anywhere "$bare_dir" "$branch"; then
    die "分支 '$branch' 已在其他活动工作树中检出"
  fi

  local start_sha=""
  if [[ -n "$base_ref" ]]; then
    start_sha="$(
      git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "${base_ref}^{commit}" 2>/dev/null \
        || git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "refs/remotes/origin/${base_ref}^{commit}" 2>/dev/null \
        || git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "refs/heads/${base_ref}^{commit}" 2>/dev/null \
        || true
    )"
    [[ -n "$start_sha" ]] || die "无法解析基准引用 --base '$base_ref'"
  else
    start_sha="$(
      git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "refs/remotes/origin/${DEFAULT_SELFHOST_BRANCH}^{commit}" 2>/dev/null \
        || git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "refs/heads/${DEFAULT_SELFHOST_BRANCH}^{commit}" 2>/dev/null \
        || git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse --verify --quiet "HEAD^{commit}" 2>/dev/null \
        || true
    )"
    [[ -n "$start_sha" ]] || die "裸仓中无可用基准提交 (请先执行 init / sync)"
  fi

  if git "${GIT_SAFE[@]}" -C "$bare_dir" show-ref --verify --quiet "refs/heads/$branch"; then
    if [[ -n "$base_ref" ]]; then
      local existing_br_sha
      existing_br_sha="$(git "${GIT_SAFE[@]}" -C "$bare_dir" rev-parse "refs/heads/$branch")"
      if [[ "$existing_br_sha" != "$start_sha" ]]; then
        die "重名分支 '$branch' 已存在且指向不同提交 (${existing_br_sha:0:12} != ${start_sha:0:12})"
      fi
    fi
    git "${GIT_SAFE[@]}" -C "$bare_dir" worktree add "$wt_path" "$branch" --quiet
  else
    git "${GIT_SAFE[@]}" -C "$bare_dir" worktree add -b "$branch" "$wt_path" "$start_sha" --quiet
  fi
  relativize_wt_dotgit "$wt_path"

  if [[ "$no_link_nm" == "0" ]]; then
    link_wt_node_modules "$wt_path" "$link_nm"
  fi

  if [[ -n "$seed_donor" ]]; then
    do_seed_tsc "$wt_path" "$seed_donor"
  fi

  write_wt_lease "$wt_path" "$branch"

  fix_permissions "$wt_path"
  fix_permissions "$bare_dir"

  echo "✓ 工作树已就绪: $wt_path (branch=$branch head=${start_sha:0:12})"
  printf '%s\n' "$wt_path"
}

cmd_list() {
  local json_mode=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --json)
        json_mode=1
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        die "list 未知参数: $1"
        ;;
    esac
  done

  local wt_root bare_dir
  wt_root="$(resolve_wt_root)"
  bare_dir="$(resolve_bare_dir)"
  require_bare_repo "$bare_dir"

  local -a paths=() heads=() branches=() bares=() prunables=() lockeds=()
  local cur_path="" cur_head="" cur_branch="" cur_bare=0 cur_prunable=0 cur_locked=0 line

  flush_entry() {
    if [[ -n "$cur_path" && "$cur_bare" == "0" ]]; then
      local mapped_p
      mapped_p="$(translate_wt_path "$cur_path" "$wt_root")"
      if [[ "$mapped_p" != "$cur_path" && -d "$mapped_p" ]]; then
        cur_prunable=0
      fi
      paths+=("$mapped_p")
      heads+=("$cur_head")
      branches+=("${cur_branch:-(detached)}")
      bares+=("$cur_bare")
      prunables+=("$cur_prunable")
      lockeds+=("$cur_locked")
    fi
    cur_path=""
    cur_head=""
    cur_branch=""
    cur_bare=0
    cur_prunable=0
    cur_locked=0
  }

  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ -z "$line" ]]; then
      flush_entry
      continue
    fi
    case "$line" in
      "worktree "*) cur_path="${line#worktree }" ;;
      "HEAD "*) cur_head="${line#HEAD }" ;;
      "branch "*)
        cur_branch="${line#branch }"
        cur_branch="${cur_branch#refs/heads/}"
        ;;
      "detached") cur_branch="(detached)" ;;
      "bare") cur_bare=1 ;;
      "prunable"*) cur_prunable=1 ;;
      "locked"*) cur_locked=1 ;;
    esac
  done < <(git "${GIT_SAFE[@]}" -C "$bare_dir" worktree list --porcelain)
  flush_entry

  if [[ "$json_mode" == "1" ]]; then
    printf '['
    local i total="${#paths[@]}"
    for ((i = 0; i < total; i++)); do
      local p="${paths[$i]}" h="${heads[$i]}" b="${branches[$i]}" pr="${prunables[$i]}" lk="${lockeds[$i]}"
      local nm slug dirty_bool="false" pr_bool="false" lk_bool="false" exists_bool="false" mtime=0 iso=""
      nm="$(basename "$p")"
      slug="${nm#wt-}"
      if [[ "$pr" == "1" ]]; then
        pr_bool="true"
      fi
      if [[ "$lk" == "1" ]]; then
        lk_bool="true"
      fi
      if [[ -d "$p" ]]; then
        exists_bool="true"
        if wt_is_dirty "$p"; then
          dirty_bool="true"
        fi
        mtime="$(wt_last_mtime_epoch "$p")"
        iso="$(epoch_to_iso_utc "$mtime")"
      else
        pr_bool="true"
      fi
      if ((i > 0)); then
        printf ','
      fi
      printf '\n  {"name":"%s","slug":"%s","path":"%s","branch":"%s","head":"%s","dirty":%s,"mtime":%s,"lastModified":"%s","exists":%s,"locked":%s,"prunable":%s}' \
        "$(json_escape "$nm")" \
        "$(json_escape "$slug")" \
        "$(json_escape "$p")" \
        "$(json_escape "$b")" \
        "$(json_escape "$h")" \
        "$dirty_bool" \
        "$mtime" \
        "$(json_escape "$iso")" \
        "$exists_bool" \
        "$lk_bool" \
        "$pr_bool"
    done
    if ((total > 0)); then
      printf '\n'
    fi
    printf ']\n'
    return 0
  fi

  if [[ "${#paths[@]}" -eq 0 ]]; then
    echo "(当前无活动工作树)"
    return 0
  fi

  printf '%-24s %-28s %-14s %-8s %-22s %s\n' "NAME" "BRANCH" "HEAD" "STATE" "LAST_MODIFIED" "PATH"
  local i
  for ((i = 0; i < ${#paths[@]}; i++)); do
    local p="${paths[$i]}" h="${heads[$i]}" b="${branches[$i]}"
    local nm state="clean" mtime=0 iso="-"
    nm="$(basename "$p")"
    if [[ ! -d "$p" ]]; then
      state="missing"
    elif wt_is_dirty "$p"; then
      state="dirty"
    fi
    if [[ -d "$p" ]]; then
      mtime="$(wt_last_mtime_epoch "$p")"
      iso="$(epoch_to_iso_utc "$mtime")"
    fi
    printf '%-24s %-28s %-14s %-8s %-22s %s\n' "$nm" "$b" "${h:0:12}" "$state" "$iso" "$p"
  done
}

remove_worktree_dir_safely() {
  local wt_path="$1" wt_root="$2" bare_dir="$3"
  assert_safe_wt_deletion_target "$wt_path" "$wt_root" "$bare_dir"
  if [[ -L "$wt_path/node_modules" ]]; then
    rm -f -- "$wt_path/node_modules"
  fi
  git "${GIT_SAFE[@]}" -C "$bare_dir" worktree remove --force "$wt_path" >/dev/null 2>&1 || true
  if [[ -e "$wt_path" || -L "$wt_path" ]]; then
    if [[ -L "$wt_path/node_modules" ]]; then
      rm -f -- "$wt_path/node_modules"
    fi
    rm -rf --one-file-system -- "$wt_path"
  fi
  prune_missing_bare_worktree_entries "$bare_dir" "$wt_root"
}

cmd_clean() {
  local name="" force=0 delete_branch=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --force|-f)
        force=1
        shift
        ;;
      --delete-branch)
        delete_branch=1
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      --*)
        die "clean 未知参数: $1"
        ;;
      *)
        [[ -z "$name" ]] || die "clean 多余位置参数: $1"
        name="$1"
        shift
        ;;
    esac
  done

  validate_wt_name "$name"

  local wt_root bare_dir wt_path
  wt_root="$(resolve_wt_root)"
  bare_dir="$(resolve_bare_dir)"
  require_bare_repo "$bare_dir"

  if ! wt_path="$(resolve_wt_path_by_name "$name" "$wt_root" "$bare_dir")"; then
    die "工作树不存在: $name ($wt_path)"
  fi
  assert_safe_wt_deletion_target "$wt_path" "$wt_root" "$bare_dir"

  local wt_branch=""
  if [[ -d "$wt_path" ]]; then
    wt_branch="$(wt_git_cmd "$wt_path" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
    if [[ "$force" != "1" ]]; then
      local dirty_out
      dirty_out="$(wt_dirty_lines "$wt_path")"
      if [[ -n "$dirty_out" ]]; then
        echo "✗ [oc-dev-wt] 拒绝删除脏工作树 '$wt_path' (检测到未提交或未跟踪改动，确认丢弃请加 --force):" >&2
        printf '%s\n' "$dirty_out" | head -n 20 >&2
        exit 3
      fi
    fi
  fi

  remove_worktree_dir_safely "$wt_path" "$wt_root" "$bare_dir"
  echo "✓ 已移除工作树: $wt_path"

  if [[ "$delete_branch" == "1" && -n "$wt_branch" ]]; then
    assert_not_commercial_ref "$wt_branch" "clean --delete-branch"
    case "$wt_branch" in
      "$DEFAULT_SELFHOST_BRANCH"|main|master)
        die_guard "安全拦截: 严禁删除主干分支 '$wt_branch'"
        ;;
    esac
    if git "${GIT_SAFE[@]}" -C "$bare_dir" show-ref --verify --quiet "refs/heads/$wt_branch"; then
      git "${GIT_SAFE[@]}" -C "$bare_dir" branch -D "$wt_branch" >/dev/null
      echo "  · 已同步删除分支: $wt_branch"
    fi
  fi

  fix_permissions "$bare_dir"
}

is_wt_merged_into_base() {
  local bare_dir="$1" wt_head="$2"
  [[ -n "$wt_head" ]] || return 1
  local candidate
  for candidate in \
    "refs/remotes/origin/$DEFAULT_SELFHOST_BRANCH" \
    "refs/heads/$DEFAULT_SELFHOST_BRANCH" \
    "HEAD"
  do
    if git "${GIT_SAFE[@]}" -C "$bare_dir" show-ref --verify --quiet "$candidate" 2>/dev/null \
      || [[ "$candidate" == "HEAD" ]]; then
      if git "${GIT_SAFE[@]}" -C "$bare_dir" merge-base --is-ancestor "$wt_head" "$candidate" 2>/dev/null; then
        return 0
      fi
    fi
  done
  return 1
}

cmd_prune() {
  local older_than_days=7 dry_run=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --older-than-days)
        [[ $# -ge 2 && "${2:-}" =~ ^[0-9]+$ ]] || die "--older-than-days 必须是非负整数"
        older_than_days="$2"
        shift 2
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        die "prune 未知参数: $1"
        ;;
    esac
  done

  local wt_root bare_dir now_epoch threshold_sec caller_pwd
  wt_root="$(resolve_wt_root)"
  bare_dir="$(resolve_bare_dir)"
  require_bare_repo "$bare_dir"
  now_epoch="$(date +%s)"
  threshold_sec=$((older_than_days * 86400))
  caller_pwd="$(realpath -m "${PWD:-/}" 2>/dev/null || echo "/")"

  local -A seen_paths=()
  local -a reg_paths=() reg_heads=() reg_lockeds=() reg_prunables=()
  local cur_path="" cur_head="" cur_bare=0 cur_locked=0 cur_prunable=0 line

  flush_prune_entry() {
    if [[ -n "$cur_path" && "$cur_bare" == "0" ]]; then
      local mapped_p
      mapped_p="$(translate_wt_path "$cur_path" "$wt_root")"
      if [[ "$mapped_p" != "$cur_path" && -d "$mapped_p" ]]; then
        cur_prunable=0
      fi
      reg_paths+=("$mapped_p")
      reg_heads+=("$cur_head")
      reg_lockeds+=("$cur_locked")
      reg_prunables+=("$cur_prunable")
    fi
    cur_path=""
    cur_head=""
    cur_bare=0
    cur_locked=0
    cur_prunable=0
  }

  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ -z "$line" ]]; then
      flush_prune_entry
      continue
    fi
    case "$line" in
      "worktree "*) cur_path="${line#worktree }" ;;
      "HEAD "*) cur_head="${line#HEAD }" ;;
      "bare") cur_bare=1 ;;
      "locked"*) cur_locked=1 ;;
      "prunable"*) cur_prunable=1 ;;
    esac
  done < <(git "${GIT_SAFE[@]}" -C "$bare_dir" worktree list --porcelain)
  flush_prune_entry

  local pruned_count=0 skipped_count=0 has_missing_meta=0 i
  for ((i = 0; i < ${#reg_paths[@]}; i++)); do
    local p="${reg_paths[$i]}" h="${reg_heads[$i]}" lk="${reg_lockeds[$i]}"
    local canon_p nm
    canon_p="$(realpath -m "$p")"
    seen_paths["$canon_p"]=1
    nm="$(basename "$p")"

    if [[ ! -d "$p" ]]; then
      has_missing_meta=1
      if [[ "$dry_run" == "1" ]]; then
        echo "[dry-run] prune stale metadata: $nm ($p missing on disk)"
      else
        echo "✓ prune stale metadata: $nm ($p missing on disk)"
      fi
      pruned_count=$((pruned_count + 1))
      continue
    fi

    if [[ "$lk" == "1" ]]; then
      echo "· skip $nm: worktree is locked ($p)"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    if [[ "$caller_pwd" == "$canon_p" || "$caller_pwd" == "$canon_p"/* ]]; then
      echo "· skip $nm: current working directory is inside worktree ($p)"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    local canon_root
    canon_root="$(realpath -m "$wt_root")"
    if [[ "$canon_p" == "$canon_root" || "$canon_p" != "$canon_root"/* ]]; then
      echo "· skip $nm: outside managed wt_root ($p)"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    if wt_is_dirty "$p"; then
      echo "· skip $nm: dirty worktree with uncommitted or untracked changes"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    local mtime age_sec age_days
    mtime="$(wt_last_mtime_epoch "$p")"
    age_sec=$((now_epoch - mtime))
    if ((age_sec < 0)); then
      age_sec=0
    fi
    age_days=$((age_sec / 86400))

    if ((age_sec < threshold_sec)); then
      echo "· skip $nm: active recently (age=${age_days}d < threshold=${older_than_days}d)"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    if wt_has_active_lease "$p"; then
      echo "· skip $nm: active worktree lease (.oc-wt-lease.json not expired)"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    if ! is_wt_merged_into_base "$bare_dir" "$h"; then
      echo "· skip $nm: contains unmerged commits (${h:0:12} not merged into base)"
      skipped_count=$((skipped_count + 1))
      continue
    fi

    if [[ "$dry_run" == "1" ]]; then
      echo "[dry-run] would prune expired clean worktree: $nm (age=${age_days}d, path=$p)"
    else
      remove_worktree_dir_safely "$p" "$wt_root" "$bare_dir"
      echo "✓ pruned expired clean worktree: $nm (age=${age_days}d, path=$p)"
    fi
    pruned_count=$((pruned_count + 1))
  done

  # 扫描 wt_root 下未登记但带断裂 .git 的孤儿 wt-* 目录
  if [[ -d "$wt_root" ]]; then
    local orphan canon_orphan nm_orphan
    shopt -s nullglob
    for orphan in "$wt_root"/wt-*; do
      [[ -d "$orphan" && ! -L "$orphan" ]] || continue
      canon_orphan="$(realpath -m "$orphan")"
      [[ -z "${seen_paths[$canon_orphan]:-}" ]] || continue
      nm_orphan="$(basename "$orphan")"
      if [[ "$caller_pwd" == "$canon_orphan" || "$caller_pwd" == "$canon_orphan"/* ]]; then
        echo "· skip $nm_orphan: current working directory is inside orphan dir"
        skipped_count=$((skipped_count + 1))
        continue
      fi
      # 仅处理含断裂 .git 指针的僵尸 worktree 目录，绝不触碰普通数据目录
      if [[ ! -f "$orphan/.git" ]]; then
        continue
      fi
      if wt_git_cmd "$orphan" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        echo "· skip $nm_orphan: standalone git worktree not owned by bare pool"
        skipped_count=$((skipped_count + 1))
        continue
      fi
      # 容器视角下宿主机 /opt/openclaude/... gitdir 未挂载，绝不可误判为断裂孤儿目录删除
      local orphan_dotline=""
      IFS= read -r orphan_dotline <"$orphan/.git" 2>/dev/null || orphan_dotline=""
      if [[ "$orphan_dotline" == "gitdir: /opt/openclaude/"* && ! -d "/opt/openclaude/openclaude/.git" ]]; then
        echo "· skip $nm_orphan: host-managed gitdir invisible inside container"
        skipped_count=$((skipped_count + 1))
        continue
      fi
      local omtime oage_sec oage_days
      omtime="$(wt_last_mtime_epoch "$orphan")"
      oage_sec=$((now_epoch - omtime))
      if ((oage_sec < 0)); then
        oage_sec=0
      fi
      oage_days=$((oage_sec / 86400))
      if ((oage_sec < threshold_sec)); then
        echo "· skip $nm_orphan: broken orphan worktree is active recently (age=${oage_days}d < threshold=${older_than_days}d)"
        skipped_count=$((skipped_count + 1))
        continue
      fi
      if wt_has_active_lease "$orphan"; then
        echo "· skip $nm_orphan: active worktree lease (.oc-wt-lease.json not expired)"
        skipped_count=$((skipped_count + 1))
        continue
      fi
      if [[ "$dry_run" == "1" ]]; then
        echo "[dry-run] would prune broken orphan worktree dir: $nm_orphan (age=${oage_days}d, path=$orphan)"
      else
        assert_safe_wt_deletion_target "$orphan" "$wt_root" "$bare_dir"
        if [[ -L "$orphan/node_modules" ]]; then
          rm -f -- "$orphan/node_modules"
        fi
        rm -rf --one-file-system -- "$orphan"
        echo "✓ pruned broken orphan worktree dir: $nm_orphan (age=${oage_days}d, path=$orphan)"
      fi
      pruned_count=$((pruned_count + 1))
    done
    shopt -u nullglob
  fi

  if [[ "$dry_run" != "1" ]]; then
    if [[ "$has_missing_meta" == "1" || "$pruned_count" -gt 0 ]]; then
      prune_missing_bare_worktree_entries "$bare_dir" "$wt_root"
    fi
    fix_permissions "$bare_dir"
  fi

  echo "══ prune summary: pruned=${pruned_count} skipped=${skipped_count} dry_run=${dry_run} ══"
}

cmd_seed_tsc() {
  local wt_arg="" donor="${OC_DEV_WT_DONOR:-}"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --donor)
        [[ $# -ge 2 && -n "${2:-}" ]] || die "--donor 需要提供目录路径"
        donor="$2"
        shift 2
        ;;
      -h|--help)
        usage
        return 0
        ;;
      --*)
        die "seed-tsc 未知参数: $1"
        ;;
      *)
        [[ -z "$wt_arg" ]] || die "seed-tsc 多余位置参数: $1"
        wt_arg="$1"
        shift
        ;;
    esac
  done

  [[ -n "$wt_arg" ]] || die "seed-tsc 需要提供 <wt-path>"
  if [[ "$wt_arg" == /* ]]; then
    assert_not_protected_path "$wt_arg" "$donor"
  fi

  local wt_path="$wt_arg"
  if [[ ! -d "$wt_path" ]]; then
    local wt_root bare_dir
    wt_root="$(resolve_wt_root)"
    bare_dir="$(resolve_bare_dir)"
    wt_path="$(resolve_wt_path_by_name "$wt_arg" "$wt_root" "$bare_dir" || true)"
  fi
  [[ -n "$wt_path" && -d "$wt_path" ]] || die "目标工作树路径不存在: $wt_arg"

  if [[ -z "$donor" && -z "${OC_DEV_WT_ROOT:-}" ]]; then
    local cand
    for cand in \
      "/opt/openclaude/openclaude-v5-selfhost" \
      "/opt/openclaude/openclaude-v5-selfhost-live" \
      "/opt/openclaude"
    do
      if [[ -d "$cand" ]]; then
        donor="$cand"
        break
      fi
    done
  fi

  do_seed_tsc "$wt_path" "$donor"
}

main() {
  local sub="${1:-}"
  case "$sub" in
    ""|-h|--help|help)
      usage
      if [[ -n "$sub" ]]; then
        return 0
      fi
      exit 2
      ;;
  esac
  shift

  ensure_safe_directory

  case "$sub" in
    init) cmd_init "$@" ;;
    sync) cmd_sync "$@" ;;
    create) cmd_create "$@" ;;
    list) cmd_list "$@" ;;
    clean) cmd_clean "$@" ;;
    prune) cmd_prune "$@" ;;
    seed-tsc) cmd_seed_tsc "$@" ;;
    *) die "未知子命令: '$sub' (支持: init|sync|create|list|clean|prune|seed-tsc)" ;;
  esac
}

main "$@"
