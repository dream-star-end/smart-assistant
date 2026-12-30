#!/usr/bin/env bash
# v5-worktree-new.sh — 创建 V5 worktree 并复用第三方依赖 / tsc 增量缓存。
#
# 第三方依赖从 donor 共享(省 npm ci)。工作区包(@openclaude/*)必须自指回
# **本 worktree** 的 packages/,绝不能整棵软链 node_modules —— Node 会解析到
# donor 源码,门绿但验的是别人的树。
set -euo pipefail

if [[ -n "${OC_V5_CANONICAL:-}" ]]; then
  CANONICAL="$OC_V5_CANONICAL"
elif [[ ( -d /opt/openclaude/openclaude-v5-selfhost/.git || -f /opt/openclaude/openclaude-v5-selfhost/.git ) && -d /opt/openclaude/openclaude-v5-selfhost/node_modules ]]; then
  CANONICAL="/opt/openclaude/openclaude-v5-selfhost"
else
  CANONICAL="/opt/openclaude/openclaude-v5-aurora"
fi
BASE_DIR="${OC_V5_WORKTREE_BASE_DIR:-/opt/openclaude}"
DEFAULT_BASE="${OC_V5_WORKTREE_BASE_BRANCH:-feat/v5-aurora-rewrite}"
REGISTRY_FILE="${OC_V5_WORKTREE_REGISTRY:-}"
STAMP_NAME=".v5-worktree-cache.json"

usage() {
  cat <<'EOF'
Usage:
  scripts/v5-worktree-new.sh <name> [base-branch]
  scripts/v5-worktree-new.sh --fresh <name> [base-branch]
  scripts/v5-worktree-new.sh --heal <worktree-path>
  scripts/v5-worktree-new.sh --self-check <worktree-path>
  scripts/v5-worktree-new.sh --report
  scripts/v5-worktree-new.sh --gc-stale [--days 14] [--dry-run] [--apply]
  scripts/v5-worktree-new.sh --self-test-share

Options:
  --donor PATH          依赖/缓存来源(默认优先 /opt/openclaude/openclaude-v5-selfhost，否则 /opt/openclaude/openclaude-v5-aurora)
  --method symlink|hardlink   第三方依赖的共享方式;工作区包一律自指本树
  --base-dir PATH       worktree 父目录(默认 /opt/openclaude)
  --branch NAME         新分支名(默认 feat/v5-<name>)
  --path PATH           worktree 路径(默认 <base-dir>/openclaude-v5-<name>)
  --chown UID:GID       新建或 --heal 后将目标 worktree 递归归属给数字 UID:GID(不跟随软链)
  --fresh               不复用,在新 worktree 里 npm ci
  个人版主干以本次 origin 实取的分支为准，离线建树请显式指定已知提交 SHA。
  个人版建树需保留 8 GiB，软链另需 512 MiB，hardlink/--fresh 另需 2.5 GiB。
  默认仅复用已验证的同级工作树声明快照；未命中按需运行 tsc --build。
  可在独立工作树显式执行完整冷编译并发布快照（不会读写 donor 产物）：
    node --max-old-space-size=4608 scripts/lib/build-v5-worktree-tsc-seed.mjs publish
  独立的 web-react noEmit 项目可单独冷编译并发布，后续同输入建树自动恢复：
    node --max-old-space-size=4608 scripts/lib/build-v5-worktree-tsc-seed.mjs publish-web
  个人版 symlink 私有树首次 npm run typecheck/build（web-react）会再验快照，
  未命中时用必要的冷编译同时生成私有快照。OC_V5_WORKTREE_AUTO_WEB=0 可关闭。
  个人版新建 symlink 树的根 .bin/tsc -b 或 --build 也会再验并在首次冷编译时发布。
  OC_V5_WORKTREE_AUTO_ROOT=0 可关闭；CI、--clean、指定项目仍直接运行真实 CLI。
  建树后仍须运行原类型检查；快照不构成验证结果。
  --heal PATH           拆整棵 donor 软链、把 @openclaude/* 自指回本树
  --self-check PATH     只跑工作区自指断言(不改树)
  --report              列出重复 node_modules 磁盘占用;绝不删除
  --gc-stale            安全扫描并清理过期、干净且已推送的旧 worktree(默认 --dry-run)
  --days N              --gc-stale 过期天数阈值(默认 14)
  --dry-run             --gc-stale 仅列出候选项与预计回收字节数,不删除(默认)
  --apply               --gc-stale 实际删除候选项并同步清理 worktrees-registry.json
  --registry PATH       worktrees-registry.json 路径(默认 <base-dir>/worktrees-registry.json)
  --protected-branch B  --gc-stale 额外保护分支(可多次传入)
  --protected-name N    --gc-stale 额外保护目录名(可多次传入)
  --json                --gc-stale 输出机器可读 JSON
  --self-test-share     在临时目录实测第三方共享 + 工作区自指

环境:
  OC_V5_CANONICAL  OC_V5_WORKTREE_BASE_DIR
  OC_V5_WORKTREE_BASE_BRANCH  OC_V5_WORKTREE_REGISTRY
  OC_V5_GC_PROTECTED_BRANCHES  OC_V5_GC_PROTECTED_NAMES
EOF
}

die() { echo "✗ $*" >&2; exit 2; }

need_tool() {
  command -v "$1" >/dev/null 2>&1 || die "缺少必需命令:$1"
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

resolve_donor() {
  local donor="$1"
  [[ -d "$donor/.git" || -f "$donor/.git" ]] || die "donor 不是 git 工作树:$donor"
  [[ -d "$donor/node_modules" ]] || die "donor 没有 node_modules,无法复用:$donor(改用 --fresh 或先在 canonical 装依赖)"
  printf '%s\n' "$donor"
}

worktree_path_for_name() {
  local name="$1"
  printf '%s/openclaude-v5-%s\n' "$BASE_DIR" "$name"
}

valid_name() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && ${#1} -le 80 ]]
}

# OCV5-1280: never stream a failing manifest parser through process substitution.
workspace_links() {
  python3 -I -B "$(dirname "${BASH_SOURCE[0]}")/lib/v5-workspace-links.py" "$@"
}

link_third_party() {
  local src="$1" dst="$2" method="$3"
  if [[ "$method" == hardlink ]]; then
    cp -al "$src" "$dst"
  else
    ln -s "$src" "$dst"
  fi
}

share_third_party_entries() {
  local src="$1" dst="$2" method="$3" auto_wt="${4:-}" rebind_donor="${5:-0}"
  local entry name wrapper cur_target
  shopt -s dotglob nullglob
  for entry in "$src"/*; do
    name="${entry##*/}"
    case "$name" in @openclaude|.cache|.vite|.vite-temp) continue ;; esac
    # A symlinked .bin pointing to donor belongs to the donor: split it for
    # managed personal/AUTO_ROOT worktrees, while preserving any custom .bin.
    if [[ "$name" == .bin && -n "$auto_wt" && "$method" == symlink &&
          -d "$entry" && ! -L "$entry" && -x "$entry/tsc" &&
          "$entry/tsc" -ef "$src/typescript/bin/tsc" &&
          -f "$auto_wt/scripts/lib/build-v5-worktree-tsc-seed.mjs" &&
          -f "$auto_wt/scripts/lib/v5-worktree-tsc.cjs" ]]; then
      wrapper="$(dirname "${BASH_SOURCE[0]}")/lib/v5-worktree-tsc.cjs"
      if [[ -L "$dst/.bin" ]]; then
        cur_target="$(readlink "$dst/.bin" 2>/dev/null || true)"
        if [[ "$dst/.bin" -ef "$entry" ]] || [[ "$rebind_donor" == 1 && "$cur_target" == */node_modules/.bin ]]; then
          rm -f "$dst/.bin"
        fi
      fi
      if [[ ! -e "$dst/.bin" && ! -L "$dst/.bin" ]]; then
        mkdir "$dst/.bin"
        local bin
        for bin in "$entry"/*; do
          [[ "${bin##*/}" == tsc ]] || ln -s "$bin" "$dst/.bin/${bin##*/}"
        done
        install -m 0755 "$wrapper" "$dst/.bin/tsc"
        continue
      elif [[ -d "$dst/.bin" && ! -L "$dst/.bin" && -f "$dst/.bin/tsc" && ! -L "$dst/.bin/tsc" ]]; then
        if [[ "$rebind_donor" == 1 ]]; then
          local bin bname btarget
          for bin in "$entry"/*; do
            bname="${bin##*/}"
            [[ "$bname" == tsc ]] && continue
            if [[ -L "$dst/.bin/$bname" && ! "$dst/.bin/$bname" -ef "$bin" ]]; then
              btarget="$(readlink "$dst/.bin/$bname" 2>/dev/null || true)"
              [[ "$btarget" == */node_modules/.bin/* ]] && ln -sfn "$bin" "$dst/.bin/$bname"
            elif [[ ! -e "$dst/.bin/$bname" && ! -L "$dst/.bin/$bname" ]]; then
              ln -s "$bin" "$dst/.bin/$bname"
            fi
          done
        fi
        if [[ ! -x "$dst/.bin/tsc" ]] || ! cmp -s "$wrapper" "$dst/.bin/tsc"; then
          install -m 0755 "$wrapper" "$dst/.bin/tsc"
          echo "  · 已刷新 .bin/tsc 包装器"
        fi
        continue
      fi
    fi
    if [[ -e "$dst/$name" || -L "$dst/$name" ]]; then
      if [[ "$rebind_donor" == 1 && "$method" == symlink && -L "$dst/$name" && ! "$dst/$name" -ef "$entry" ]]; then
        cur_target="$(readlink "$dst/$name" 2>/dev/null || true)"
        if [[ "$cur_target" == */node_modules/* ]]; then
          ln -sfn "$entry" "$dst/$name"
        fi
      fi
      continue
    fi
    link_third_party "$entry" "$dst/$name" "$method"
  done
  shopt -u dotglob nullglob
}

# 拆开共享:第三方条目链到 donor, @openclaude/* 相对软链回本树 packages/。
share_root_node_modules() {
  local donor="$1" wt="$2" method="$3" mode="${4:-}" rebind_donor="${5:-0}"
  local src="$donor/node_modules" dst="$wt/node_modules"
  if [[ -L "$dst" ]]; then
    echo "  · 拆除整棵 node_modules 软链(会把 @openclaude 解析进 donor)"
    rm -f "$dst"
  fi
  mkdir -p "$dst"

  local auto=""
  if [[ "$method" == symlink && ( "$mode" == create || "$mode" == heal ) &&
        ( "$donor" == /opt/openclaude/openclaude-v5-selfhost || "${OC_V5_WORKTREE_AUTO_ROOT:-}" == 1 ) &&
        "${OC_V5_WORKTREE_AUTO_ROOT:-}" != 0 ]]; then auto="$wt"; fi
  share_third_party_entries "$src" "$dst" "$method" "$auto" "$rebind_donor"
  rebind_workspace_packages "$wt"
  echo "  · 根 node_modules:第三方→$method donor, @openclaude/* → 本树 packages/"
}

rebind_workspace_packages() {
  local wt="$1"
  [[ ! -L "$wt/node_modules" ]] || die "拒绝沿共享 node_modules 写入"
  if [[ -L "$wt/node_modules/@openclaude" ]]; then
    rm -- "$wt/node_modules/@openclaude"
  fi
  workspace_links bind "$wt" || die "工作区自指重绑失败"
}

share_package_node_modules() {
  local src="$1" dst="$2" method="$3" rebind_donor="${4:-0}"
  [[ -d "$src" && ! -L "$src" ]] || return 0
  if [[ -L "$dst" ]]; then
    if [[ "$dst" -ef "$src" ]]; then
      rm -f "$dst"
    elif [[ "$rebind_donor" == 1 ]]; then
      local cur_target
      cur_target="$(readlink "$dst" 2>/dev/null || true)"
      if [[ "$cur_target" == */node_modules ]]; then
        rm -f "$dst"
      else
        die "拒绝写入非 donor 包级 node_modules 软链:$dst"
      fi
    else
      die "拒绝写入非 donor 包级 node_modules 软链:$dst"
    fi
  elif [[ -e "$dst" && ! -d "$dst" ]]; then
    die "包级 node_modules 不是目录:$dst"
  fi
  # Whole directory links would import future donor installs and their caches.
  mkdir -p "$dst"
  share_third_party_entries "$src" "$dst" "$method" "" "$rebind_donor"
}

share_all_node_modules() {
  local donor="$1" wt="$2" method="$3" mode="${4:-}" rebind_donor="${5:-0}" src rel
  share_root_node_modules "$donor" "$wt" "$method" "$mode" "$rebind_donor"
  while IFS= read -r src; do
    rel="${src#"$donor"/}"
    [[ "$rel" != */node_modules/* ]] || continue
    [[ -d "$wt/${rel%/*}" ]] || continue
    [[ "$(realpath "$wt/${rel%/*}")" == "$(realpath "$wt")/${rel%/*}" ]] || die "包级依赖父目录越出本树:$rel"
    share_package_node_modules "$src" "$wt/$rel" "$method" "$rebind_donor"
  done < <(find "$donor/packages" -mindepth 2 -maxdepth 4 -type d -name node_modules 2>/dev/null || true)
  # A matching canonical lock says nothing about the installed layout.
  # Never write to the shared donor or leave links to a GC-able release.
  if [[ "$donor" == /opt/openclaude/openclaude-v5-selfhost && "$method" == symlink ]]; then
    python3 -I -B "$(dirname "${BASH_SOURCE[0]}")/lib/v5-worktree-web-scopes.py" "$wt" ||
      die "Web 依赖复用不完整；请在独立工作树使用 --fresh"
  fi
}

# Each workspace must resolve to its declared package, not merely somewhere in this tree.
assert_workspace_self_point() {
  local wt="$1" donor="${2:-}" real expected
  expected="$(workspace_links check "$wt" "$donor")" || return 2

  if [[ -n "$donor" && -d "$donor/node_modules" ]]; then
    local donor_real sample
    donor_real="$(realpath "$donor")"
    for sample in typescript tsx; do
      if [[ -e "$wt/node_modules/$sample" ]]; then
        real="$(realpath "$wt/node_modules/$sample")"
        if [[ "$real" != "$donor_real" && "$real" != "$donor_real"/* ]]; then
          echo "✗ 自检失败:第三方 $sample → $real 不在 donor $donor_real(共享被破坏)" >&2
          return 2
        fi
      fi
    done
    echo "  · 自检通过:工作区包 ${expected} 个全在本树内,第三方仍指向 donor"
  else
    echo "  · 自检通过:工作区包 ${expected} 个全在本树内"
  fi
  return 0
}

install_tsc_cache() {
  # Only restore into the worktree we just created. No donor outputs and no
  # per-HEAD writes. Never trigger a cold build during checkout.
  local wt="$1" seed
  seed="$(realpath "$(dirname "${BASH_SOURCE[0]}")/lib/build-v5-worktree-tsc-seed.mjs")"
  (cd "$wt" && node "$seed" restore) || die "tsc 私有缓存安装异常，拒绝交付不完整的树"
}

write_stamp() {
  local wt="$1" donor="$2" method="$3" head="$4" base="$5" fresh="$6"
  cat >"$wt/$STAMP_NAME" <<EOF
{
  "donor": "$(json_escape "$donor")",
  "method": "$(json_escape "$method")",
  "head": "$(json_escape "$head")",
  "base": "$(json_escape "$base")",
  "fresh": $fresh,
  "created_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "created_by": "$(json_escape "${USER:-unknown}")"
}
EOF
}

verify_bins() {
  local wt="$1"
  local tsc="$wt/node_modules/.bin/tsc"
  local tsx="$wt/node_modules/.bin/tsx"
  [[ -x "$tsc" ]] || die "共享后 $tsc 不可执行(.bin 软链损坏?用 --heal 或 --fresh)"
  [[ -x "$tsx" ]] || die "共享后 $tsx 不可执行"
  "$tsc" --version >/dev/null || die "tsc --version 失败"
  "$tsx" --version >/dev/null || die "tsx --version 失败"
  echo "  · .bin 可用: tsc=$("$tsc" --version) tsx=$("$tsx" --version)"
}

# Local heads are shared with other controllers. Refresh only the exact tracking
# ref, never tags, FETCH_HEAD or a destination from a configured fetch mapping.
personal_trunk_tip() {
  local donor="$1" ref="refs/heads/$2" tracking="refs/remotes/origin/$2" sha
  local -x GIT_TERMINAL_PROMPT=0
  if git -C "$donor" symbolic-ref -q "$tracking" >/dev/null; then
    die "远端主干跟踪引用不能是符号引用"
  fi
  git -C "$donor" fetch --quiet --no-tags --no-prune --no-recurse-submodules \
    --no-write-fetch-head --refmap= origin "$ref:$tracking" 2>/dev/null \
    || die "个人版主干 fetch 失败，拒绝回退至本地引用"
  sha="$(git -C "$donor" rev-parse --verify --end-of-options "$tracking^{commit}" 2>&1)" \
    || die "无法核验 origin 主干"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "origin 主干引用不唯一"
  printf '%s\n' "$sha"
}

create_worktree() {
  local name="$1" base_branch="$2" fresh="$3" method="$4" donor="$5"
  local branch path personal=0
  branch="${BRANCH_OVERRIDE:-feat/v5-$name}"
  path="${PATH_OVERRIDE:-$(worktree_path_for_name "$name")}"

  valid_name "$name" || die "非法 name:$name(用 [A-Za-z0-9._-],≤80)"
  [[ "$path" == "$BASE_DIR"/openclaude-v5-* || -n "${PATH_OVERRIDE:-}" ]] \
    || die "拒绝在约定前缀外建 worktree:$path"
  [[ ! -e "$path" ]] || die "目标路径已存在:$path(不会覆盖他人 worktree)"

  need_tool git
  donor="$(resolve_donor "$donor")"
  # Pin aliases (including a trailing slash) for all subsequent donor checks.
  if [[ "$donor" -ef /opt/openclaude/openclaude-v5-selfhost ]]; then
    donor=/opt/openclaude/openclaude-v5-selfhost
    personal=1
  fi

  echo "══ v5-worktree-new name=$name base=$base_branch method=$method fresh=$fresh ══"
  echo "  donor=$donor"
  echo "  path=$path"
  echo "  branch=$branch"

  local start trunk=feat/v5-aurora-rewrite
  if [[ "$personal" == 1 && ( "$base_branch" == "$trunk" || "$base_branch" == "refs/heads/$trunk" ||
        "$base_branch" == "origin/$trunk" || "$base_branch" == "remotes/origin/$trunk" ||
        "$base_branch" == "refs/remotes/origin/$trunk" ) ]]; then
    start="$(personal_trunk_tip "$donor" "$trunk")"
  elif [[ "$personal" == 1 && "$base_branch" =~ ^[0-9a-f]{40}$ ]] &&
       [[ "$(git -C "$donor" cat-file -t "$base_branch" 2>/dev/null)" == commit ]]; then
    start="$base_branch"
  else
    git -C "$donor" fetch origin --quiet 2>/dev/null || true
    start="$(git -C "$donor" rev-parse --verify "$base_branch^{commit}" 2>/dev/null \
      || git -C "$donor" rev-parse --verify "origin/$base_branch^{commit}" 2>/dev/null \
      || true)"
  fi
  [[ -n "$start" ]] || die "无法解析 base-branch:$base_branch"

  if [[ "$personal" == 1 ]]; then
    local budget=--shared
    if [[ "$fresh" == 1 ]]; then budget=--fresh
    elif [[ "$method" == hardlink ]]; then budget=--hardlink
    fi
    source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-worktree-admission.sh"
    v5_worktree_admit "$budget" materialize_worktree "$donor" "$branch" "$path" "$start" "$fresh" "$method" "$base_branch"
  else
    materialize_worktree "$donor" "$branch" "$path" "$start" "$fresh" "$method" "$base_branch"
  fi
}

worktree_tsc_outputs_absent() {
  local wt="$1" dir entry
  if [[ -e "$wt/packages/web-react/tsconfig.tsbuildinfo" || -L "$wt/packages/web-react/tsconfig.tsbuildinfo" ]]; then
    return 1
  fi
  for dir in "$wt/packages" "$wt/packages/channels"; do
    [[ -d "$dir" ]] || continue
    for entry in "$dir"/*; do
      [[ -d "$entry" || -L "$entry" ]] || continue
      if [[ -e "$entry/dist-types" || -L "$entry/dist-types" ]]; then
        return 1
      fi
    done
  done
  return 0
}

apply_chown() {
  local target="$1"
  [[ -n "${CHOWN_SPEC:-}" ]] || return 0
  [[ ! -L "$target" && -d "$target" ]] || die "拒绝 chown 软链或非目录:$target"
  need_tool chown
  chown -hRP "$CHOWN_SPEC" -- "$target" || die "chown $CHOWN_SPEC 失败:$target"
  echo "  · 已归属 worktree → $CHOWN_SPEC"
}

materialize_worktree() {
  local donor="$1" branch="$2" path="$3" start="$4" fresh="$5" method="$6" base_branch="$7"
  git -C "$donor" worktree add -b "$branch" "$path" "$start"
  local head
  head="$(git -C "$path" rev-parse HEAD)"
  echo "  HEAD=${head:0:12}"

  if [[ "$fresh" == 1 ]]; then
    need_tool npm
    echo "── --fresh: npm ci(不复用)──"
    (cd "$path" && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci)
    assert_workspace_self_point "$path" "" || die "工作区自指自检失败,拒绝交付这棵树"
  else
    echo "── 复用第三方依赖($method)并自指工作区包──"
    workspace_links manifest "$path" "$donor" || die "不能安全复用依赖"
    share_all_node_modules "$donor" "$path" "$method" create
    assert_workspace_self_point "$path" "$donor" || die "工作区自指自检失败,拒绝交付这棵树"
    verify_bins "$path"
    echo "── 安装 tsc 增量缓存──"
    install_tsc_cache "$path"
  fi
  write_stamp "$path" "$donor" "$method" "$head" "$base_branch" "$fresh"
  apply_chown "$path"
  if [[ "$donor" == /opt/openclaude/openclaude-v5-selfhost &&
        -f "$path/scripts/v5-build-pool.py" ]]; then
    echo "  · 个人版无产物预检：在容器的独立树根运行 python3 -I -B scripts/v5-build-pool.py <profile>（见 docs/V5_BUILD_POOL.md）；需要产物仍用原命令"
  fi
  echo "✓ worktree 就绪:$path"
  printf '%s\n' "$path"
}

infer_donor_from_tree() {
  local wt="$1" explicit="$2" explicit_set="${3:-0}"
  if [[ "$explicit_set" == 1 && -n "$explicit" && -d "$explicit/node_modules" ]]; then
    printf '%s\n' "$explicit"
    return 0
  fi
  if [[ -f "$wt/$STAMP_NAME" ]]; then
    local stamped
    stamped="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('donor',''))" "$wt/$STAMP_NAME" 2>/dev/null || true)"
    if [[ -n "$stamped" && -d "$stamped/node_modules" ]]; then
      printf '%s\n' "$stamped"
      return 0
    fi
  fi
  if [[ -L "$wt/node_modules" ]]; then
    local nm
    nm="$(realpath "$wt/node_modules" 2>/dev/null || true)"
    if [[ -n "$nm" && -d "$nm" ]]; then
      printf '%s\n' "$(dirname "$nm")"
      return 0
    fi
  fi
  if [[ -L "$wt/node_modules/typescript" ]]; then
    local tsp
    tsp="$(realpath "$wt/node_modules/typescript" 2>/dev/null || true)"
    if [[ -n "$tsp" && -d "$tsp" ]]; then
      printf '%s\n' "$(dirname "$(dirname "$tsp")")"
      return 0
    fi
  fi
  if [[ -n "$explicit" && -d "$explicit/node_modules" ]]; then
    printf '%s\n' "$explicit"
    return 0
  fi
  if [[ -d /opt/openclaude/openclaude-v5-selfhost/node_modules ]]; then
    printf '%s\n' /opt/openclaude/openclaude-v5-selfhost
    return 0
  fi
  return 1
}

heal_worktree() {
  local wt="$1"
  [[ -d "$wt" ]] || die "worktree 不存在:$wt"

  echo "══ heal $wt ══"
  local donor method=symlink
  donor="$(infer_donor_from_tree "$wt" "$DONOR" "${DONOR_EXPLICIT:-0}")" || {
    echo "✗ 无法推断 donor。请加 --donor /opt/openclaude/openclaude-v5-selfhost" >&2
    return 2
  }
  donor="$(resolve_donor "$donor")"
  if [[ "$donor" -ef /opt/openclaude/openclaude-v5-selfhost ]]; then
    donor=/opt/openclaude/openclaude-v5-selfhost
  fi
  if [[ -f "$wt/$STAMP_NAME" ]]; then
    method="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('method','symlink'))" "$wt/$STAMP_NAME" 2>/dev/null || echo symlink)"
  fi
  [[ "$method" == hardlink || "$method" == symlink ]] || method=symlink

  workspace_links manifest "$wt" "$donor" || die "不能安全修复依赖"
  # Only detach the top-level symlink from this worktree. Never recursively
  # remove an existing scope: unexpected dirs and files are not ours.
  if [[ -L "$wt/node_modules" ]]; then
    echo "  · 整棵 node_modules 是软链 — 拆开重绑"
  fi
  local rebind_donor=0
  if [[ "${DONOR_EXPLICIT:-0}" == 1 && "$method" == symlink ]]; then
    rebind_donor=1
  fi
  share_all_node_modules "$donor" "$wt" "$method" heal "$rebind_donor"
  assert_workspace_self_point "$wt" "$donor" || die "heal 后自检仍失败"

  local stamp_head current base_ref stamp_fresh=0
  current="$(git -C "$wt" rev-parse HEAD 2>/dev/null || true)"
  if [[ -f "$wt/$STAMP_NAME" ]]; then
    stamp_head="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('head',''))" "$wt/$STAMP_NAME" 2>/dev/null || true)"
    stamp_fresh="$(python3 -c "import json,sys; print(int(bool(json.load(open(sys.argv[1])).get('fresh',0))))" "$wt/$STAMP_NAME" 2>/dev/null || echo 0)"
    if [[ "$rebind_donor" == 1 && ! -L "$wt/$STAMP_NAME" ]]; then
      python3 -c "import json,sys; p=sys.argv[1]; d=json.load(open(p)); d['donor']=sys.argv[2]; open(p,'w').write(json.dumps(d,indent=2)+'\n')" "$wt/$STAMP_NAME" "$donor" 2>/dev/null || true
    fi
    if [[ -n "$stamp_head" && -n "$current" && "$stamp_head" != "$current" ]]; then
      echo "  · HEAD 已离开缓存桶($stamp_head → $current) — 丢弃本树 tsbuildinfo"
      find "$wt/packages" \( -name .tsbuildinfo -o -name tsconfig.tsbuildinfo \) \
        -not -path '*/node_modules/*' -delete 2>/dev/null || true
    fi
  elif [[ ! -e "$wt/$STAMP_NAME" && ! -L "$wt/$STAMP_NAME" && "$current" =~ ^[0-9a-f]{40}$ ]]; then
    base_ref="$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || printf '%s' "$DEFAULT_BASE")"
    write_stamp "$wt" "$donor" "$method" "$current" "$base_ref" 0
    echo "  · 补写 $STAMP_NAME (HEAD=${current:0:12})"
  fi

  verify_bins "$wt"
  if [[ "$stamp_fresh" == 0 ]] && worktree_tsc_outputs_absent "$wt"; then
    install_tsc_cache "$wt"
  fi
  apply_chown "$wt"
  echo "✓ heal 完成(workspace 自指已修复,第三方仍共享 donor=$donor)"
  return 0
}

report_duplicates() {
  echo "══ V5 worktree node_modules 回收报告(只列不删)══"
  echo "扫描 $BASE_DIR/openclaude-v5* …"
  local n_real=0 n_link=0 total=0
  local path kind size
  printf '%-10s %12s  %s\n' "KIND" "BYTES" "PATH"
  while IFS= read -r path; do
    if [[ -L "$path" ]]; then
      kind="symlink"
      size=0
      n_link=$((n_link + 1))
    else
      kind="dir"
      size="$(du -sb "$path" 2>/dev/null | awk '{print $1}')"
      size="${size:-0}"
      n_real=$((n_real + 1))
      total=$((total + size))
    fi
    printf '%-10s %12s  %s\n' "$kind" "$size" "$path"
  done < <(find "$BASE_DIR" -maxdepth 2 -name node_modules \( -type d -o -type l \) 2>/dev/null \
            | grep -E '/openclaude-v5[^/]*/node_modules$' \
            | sort)

  echo ""
  echo "realdir=$n_real symlink=$n_link real_bytes=$total real_gib=$(awk -v t="$total" 'BEGIN{printf "%.2f", t/1024/1024/1024}')"
  echo "估算:若每份真实树 ≈ donor 体积,复用后可回收 realdir-1 份。"
  echo "本报告绝不删除任何目录。回收请人工确认后逐个处理。"
}

self_test_share() {
  local donor="$1"
  donor="$(resolve_donor "$donor")"
  local tmp
  tmp="$(mktemp -d /tmp/v5-share-probe.XXXXXX)"
  echo "══ self-test-share donor=$donor tmp=$tmp ══"
  # 用 donor 自己当「假 worktree 根」会自指回 donor,只能测 .bin。
  # 完整自指测试见 __tests__/v5WorktreeNew.test.ts。
  local method dir
  for method in symlink hardlink; do
    dir="$tmp/$method"
    mkdir -p "$dir"
    # 最小:只链第三方 typescript
    mkdir -p "$dir/node_modules"
    link_third_party "$donor/node_modules/typescript" "$dir/node_modules/typescript" "$method"
    link_third_party "$donor/node_modules/.bin" "$dir/node_modules/.bin" symlink
    echo "  $method tsc=$("$dir/node_modules/.bin/tsc" --version 2>/dev/null || echo FAIL)"
  done
  rm -rf "$tmp"
  echo "✓ self-test-share 完成(临时目录已清)"
}

gc_stale_worktrees() {
  local base_dir="$1" donor="$2" days="$3" apply_mode="$4" registry="$5" json_out="$6"
  local extra_branches="$7" extra_names="$8"
  [[ -d "$base_dir" && ! -L "$base_dir" ]] || die "base-dir 不是真实目录:$base_dir"
  [[ "$days" =~ ^[0-9]+$ ]] || die "--days 必须是非负整数:$days"
  need_tool git
  need_tool python3
  if [[ -z "$registry" ]]; then
    registry="$base_dir/worktrees-registry.json"
  fi
  python3 - "$base_dir" "$donor" "$CANONICAL" "$DEFAULT_BASE" "$days" "$apply_mode" "$registry" "$json_out" "$extra_branches" "$extra_names" "$STAMP_NAME" <<'PY'
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time

(
    raw_base,
    raw_donor,
    raw_canonical,
    default_base,
    raw_days,
    raw_apply,
    raw_registry,
    raw_json,
    raw_extra_branches,
    raw_extra_names,
    stamp_name,
) = sys.argv[1:12]

days = int(raw_days)
apply_mode = raw_apply == "1"
json_out = raw_json == "1"
now_override = os.environ.get("OC_V5_GC_NOW_EPOCH", "").strip()
now_epoch = int(now_override) if now_override.isdigit() else int(time.time())
cutoff_epoch = now_epoch - days * 86400

base_dir = Path(raw_base).resolve()
cwd_real = Path(os.getcwd()).resolve()
registry_path = Path(raw_registry)

WHITELIST_NAMES = {
    "sessions",
    ".git",
    "tmp",
    ".cache",
    "v5-selfhost-watch",
    "v5-selfhost-breakglass",
}
WHITELIST_SUFFIXES = ("-live", "-releases")

protected_names = set(WHITELIST_NAMES)
for raw in (os.environ.get("OC_V5_GC_PROTECTED_NAMES", ""), raw_extra_names):
    for tok in raw.replace(",", " ").split():
        if tok:
            protected_names.add(tok)

protected_branches = {
    "main",
    "master",
    "dev",
    "develop",
    "feat/v5-selfhost",
    "feat/v5-aurora-rewrite",
}
if default_base:
    protected_branches.add(default_base)
for raw in (os.environ.get("OC_V5_GC_PROTECTED_BRANCHES", ""), raw_extra_branches):
    for tok in raw.replace(",", " ").split():
        if tok:
            protected_branches.add(tok)

protected_realpaths: set[Path] = set()


def run_git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )


def register_main_repo(raw_path: str) -> None:
    if not raw_path:
        return
    p = Path(raw_path)
    if not p.exists():
        return
    rp = p.resolve()
    protected_realpaths.add(rp)
    if (rp / ".git").exists():
        br = run_git(rp, "symbolic-ref", "--quiet", "--short", "HEAD")
        if br.returncode == 0 and br.stdout.strip():
            protected_branches.add(br.stdout.strip())
        wt_list = run_git(rp, "worktree", "list", "--porcelain")
        if wt_list.returncode == 0:
            for line in wt_list.stdout.splitlines():
                if line.startswith("worktree "):
                    first = Path(line.split(" ", 1)[1].strip())
                    if first.exists():
                        protected_realpaths.add(first.resolve())
                    break


register_main_repo(raw_donor)
register_main_repo(raw_canonical)


def parse_iso_epoch(raw: object) -> int | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except ValueError:
        return None


registry_doc: dict | None = None
registry_by_real: dict[Path, tuple[str, dict]] = {}
if registry_path.exists() and not registry_path.is_symlink() and registry_path.is_file():
    try:
        loaded = json.loads(registry_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict) and isinstance(loaded.get("worktrees"), dict):
            registry_doc = loaded
            for k, v in loaded["worktrees"].items():
                if isinstance(k, str) and isinstance(v, dict):
                    try:
                        registry_by_real[Path(k).resolve()] = (k, v)
                    except OSError:
                        pass
    except Exception:
        registry_doc = None


def dir_size_bytes(root: Path) -> int:
    total = 0
    seen_inodes: set[tuple[int, int]] = set()
    stack = [root]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat.S_ISLNK(st.st_mode):
                        continue
                    key = (st.st_dev, st.st_ino)
                    if stat.S_ISDIR(st.st_mode):
                        stack.append(Path(entry.path))
                    elif stat.S_ISREG(st.st_mode):
                        if key not in seen_inodes:
                            seen_inodes.add(key)
                            total += st.st_size
        except OSError:
            continue
    return total


def is_ancestor_or_same(candidate: Path, target: Path) -> bool:
    return candidate == target or candidate in target.parents


def inspect_entry(entry: Path) -> dict[str, object]:
    name = entry.name
    real = entry.resolve()
    reg_info = registry_by_real.get(real)
    reg_meta = reg_info[1] if reg_info else {}
    rec: dict[str, object] = {
        "path": str(entry),
        "realpath": str(real),
        "name": name,
        "branch": "",
        "ageDays": None,
        "bytes": 0,
        "eligible": False,
        "reason": "",
    }
    if entry.is_symlink() or not entry.is_dir():
        rec["reason"] = "not-a-directory"
        return rec
    if real.parent != base_dir:
        rec["reason"] = "outside-base-dir"
        return rec
    if name in protected_names or any(name.endswith(sfx) for sfx in WHITELIST_SUFFIXES):
        rec["reason"] = "whitelisted-name"
        return rec
    if real in protected_realpaths:
        rec["reason"] = "main-repository"
        return rec
    if is_ancestor_or_same(real, cwd_real):
        rec["reason"] = "current-working-directory"
        return rec

    dot_git = entry / ".git"
    if dot_git.is_dir() and not dot_git.is_symlink():
        rec["reason"] = "main-repository"
        return rec
    if not dot_git.is_file() or dot_git.is_symlink():
        rec["reason"] = "not-a-worktree"
        return rec

    inside = run_git(entry, "rev-parse", "--is-inside-work-tree")
    if inside.returncode != 0 or inside.stdout.strip() != "true":
        rec["reason"] = "invalid-git-worktree"
        return rec

    gitdir_proc = run_git(entry, "rev-parse", "--absolute-git-dir")
    common_proc = run_git(entry, "rev-parse", "--git-common-dir")
    if gitdir_proc.returncode != 0 or common_proc.returncode != 0:
        rec["reason"] = "invalid-git-metadata"
        return rec
    gitdir = Path(gitdir_proc.stdout.strip()).resolve()
    common_dir = Path(common_proc.stdout.strip())
    if not common_dir.is_absolute():
        common_dir = (entry / common_dir).resolve()
    else:
        common_dir = common_dir.resolve()
    if gitdir == common_dir:
        rec["reason"] = "main-repository"
        return rec
    if (gitdir / "locked").exists():
        rec["reason"] = "worktree-locked"
        return rec

    for op_marker in ("MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"):
        if (gitdir / op_marker).exists():
            rec["reason"] = f"git-op-in-progress:{op_marker}"
            return rec

    if reg_meta.get("protected") is True or reg_meta.get("pinned") is True:
        rec["reason"] = "registry-protected"
        return rec

    br_proc = run_git(entry, "symbolic-ref", "--quiet", "--short", "HEAD")
    branch = br_proc.stdout.strip() if br_proc.returncode == 0 else ""
    rec["branch"] = branch or "(detached)"
    if branch and branch in protected_branches:
        rec["reason"] = f"protected-branch:{branch}"
        return rec

    # Check if the owning main repo itself currently has this branch checked out.
    main_repo = common_dir.parent if common_dir.name == ".git" else common_dir
    if main_repo.exists() and branch:
        main_br = run_git(main_repo, "symbolic-ref", "--quiet", "--short", "HEAD")
        if main_br.returncode == 0 and main_br.stdout.strip() == branch:
            rec["reason"] = f"active-main-branch:{branch}"
            return rec

    # Activity age: conservative max of HEAD commit time, worktree dir/index mtime, and registry updated time.
    timestamps: list[int] = []
    commit_ts = run_git(entry, "log", "-1", "--format=%ct")
    if commit_ts.returncode == 0 and commit_ts.stdout.strip().isdigit():
        timestamps.append(int(commit_ts.stdout.strip()))
    try:
        timestamps.append(int(entry.lstat().st_mtime))
    except OSError:
        pass
    idx_file = gitdir / "index"
    if idx_file.exists():
        try:
            timestamps.append(int(idx_file.lstat().st_mtime))
        except OSError:
            pass
    reg_updated = parse_iso_epoch(reg_meta.get("updated"))
    if reg_updated is not None:
        timestamps.append(reg_updated)
        if reg_meta.get("status") == "active" and reg_updated > cutoff_epoch:
            rec["ageDays"] = max(0, (now_epoch - reg_updated) // 86400)
            rec["reason"] = "registry-active-recent"
            return rec

    if not timestamps:
        rec["reason"] = "unknown-age"
        return rec
    latest_ts = max(timestamps)
    age_sec = max(0, now_epoch - latest_ts)
    age_days = age_sec // 86400
    rec["ageDays"] = age_days
    if latest_ts > cutoff_epoch:
        rec["reason"] = f"recent:{age_days}d<{days}d"
        return rec

    # Mandatory cleanliness check (ignore only our own untracked cache stamp).
    st_proc = run_git(entry, "status", "--porcelain", "--untracked-files=normal")
    if st_proc.returncode != 0:
        rec["reason"] = "git-status-failed"
        return rec
    dirty_lines = [
        line for line in st_proc.stdout.splitlines()
        if line and line != f"?? {stamp_name}"
    ]
    if dirty_lines:
        rec["reason"] = f"dirty-working-tree:{len(dirty_lines)}"
        return rec

    # Mandatory no-unpushed-commits check (fail-closed).
    head_proc = run_git(entry, "rev-parse", "--verify", "HEAD^{commit}")
    if head_proc.returncode != 0:
        rec["reason"] = "no-head-commit"
        return rec
    head_sha = head_proc.stdout.strip()

    upstream_proc = run_git(entry, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
    if upstream_proc.returncode == 0 and upstream_proc.stdout.strip():
        upstream_ref = upstream_proc.stdout.strip()
        ahead_proc = run_git(entry, "rev-list", "--count", f"{upstream_ref}..HEAD")
        if ahead_proc.returncode != 0 or not ahead_proc.stdout.strip().isdigit():
            rec["reason"] = "unpushed-check-failed"
            return rec
        ahead = int(ahead_proc.stdout.strip())
        if ahead > 0:
            rec["reason"] = f"unpushed-commits:{ahead}"
            return rec
    else:
        # No configured upstream: HEAD must be reachable from at least one remote-tracking ref.
        remote_contains = run_git(entry, "for-each-ref", "--contains", head_sha, "refs/remotes/")
        if remote_contains.returncode != 0 or not remote_contains.stdout.strip():
            rec["reason"] = "unpushed-commits:no-remote-ref"
            return rec

    rec["bytes"] = dir_size_bytes(entry)
    rec["eligible"] = True
    rec["reason"] = "stale-clean-pushed"
    rec["_main_repo"] = str(main_repo)
    return rec


entries = sorted(
    (p for p in base_dir.iterdir() if not p.is_symlink() and p.is_dir()),
    key=lambda p: p.name,
)
scanned = [inspect_entry(p) for p in entries]
candidates = [r for r in scanned if r["eligible"]]
skipped = [r for r in scanned if not r["eligible"]]
estimated_bytes = sum(int(r["bytes"]) for r in candidates)

deleted_paths: list[str] = []
deleted_realpaths: set[Path] = set()
reclaimed_bytes = 0
errors: list[str] = []
pruned_repos: set[str] = set()

if apply_mode:
    for item in candidates:
        wt_path = Path(str(item["path"]))
        wt_real = Path(str(item["realpath"]))
        main_repo = Path(str(item.get("_main_repo", "")))
        try:
            # Remove only our own stamp file if present so git worktree remove stays clean.
            stamp_file = wt_path / stamp_name
            if stamp_file.is_file() and not stamp_file.is_symlink():
                stamp_file.unlink()
            rm_proc = run_git(main_repo, "worktree", "remove", str(wt_path))
            if rm_proc.returncode != 0:
                # Shared node_modules symlinks (gitignored) can block non-forced worktree remove;
                # cleanliness + unpushed guards already passed above, so --force is safe here.
                rm_proc = run_git(main_repo, "worktree", "remove", "--force", str(wt_path))
            if rm_proc.returncode != 0:
                errors.append(f"worktree remove failed for {wt_path}: {rm_proc.stderr.strip()}")
                continue
            if wt_path.exists():
                shutil.rmtree(wt_path)
            deleted_paths.append(str(wt_path))
            deleted_realpaths.add(wt_real)
            reclaimed_bytes += int(item["bytes"])
            pruned_repos.add(str(main_repo))
        except Exception as exc:
            errors.append(f"failed removing {wt_path}: {exc}")
    for repo_str in sorted(pruned_repos):
        run_git(Path(repo_str), "worktree", "prune")

registry_cleaned: list[str] = []
if apply_mode and registry_doc is not None:
    wt_map = registry_doc.get("worktrees", {})
    to_remove: list[str] = []
    for key in list(wt_map.keys()):
        kp = Path(key)
        try:
            kr = kp.resolve()
        except OSError:
            kr = kp
        in_base = kr.parent == base_dir or kp.parent == base_dir
        if kr in deleted_realpaths or key in deleted_paths or (in_base and not kp.exists()):
            to_remove.append(key)
    if to_remove:
        for key in to_remove:
            wt_map.pop(key, None)
            registry_cleaned.append(key)
        orig_mode = stat.S_IMODE(registry_path.lstat().st_mode)
        raw_out = (json.dumps(registry_doc, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode("utf-8")
        fd, tmp_name = tempfile.mkstemp(prefix=".worktrees-registry.tmp-", dir=str(registry_path.parent))
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as fh:
                fh.write(raw_out)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp_path, orig_mode)
            os.replace(tmp_path, registry_path)
        except BaseException:
            try:
                tmp_path.unlink()
            except OSError:
                pass
            raise

for r in scanned:
    r.pop("_main_repo", None)

summary = {
    "mode": "apply" if apply_mode else "dry-run",
    "baseDir": str(base_dir),
    "days": days,
    "registryPath": str(registry_path),
    "candidateCount": len(candidates),
    "skippedCount": len(skipped),
    "estimatedReclaimBytes": estimated_bytes,
    "deletedCount": len(deleted_paths),
    "reclaimedBytes": reclaimed_bytes,
    "deletedPaths": deleted_paths,
    "registryCleaned": registry_cleaned,
    "errors": errors,
    "candidates": candidates,
    "skipped": skipped,
}

if json_out:
    print(json.dumps(summary, ensure_ascii=False, indent=2))
else:
    mode_label = "APPLY(执行删除)" if apply_mode else "DRY-RUN(只列不删)"
    print(f"══ V5 worktree GC [{mode_label}] base={base_dir} days>={days} ══")
    print(f"{'STATUS':<10} {'AGE_D':>5} {'BYTES':>12}  {'BRANCH':<32} {'PATH'}  (REASON)")
    for r in candidates:
        tag = "DELETED" if str(r["path"]) in deleted_paths else "CANDIDATE"
        age_str = "-" if r["ageDays"] is None else str(r["ageDays"])
        print(f"{tag:<10} {age_str:>5} {int(r['bytes']):>12}  {str(r['branch']):<32} {r['path']}  ({r['reason']})")
    for r in skipped:
        age_str = "-" if r["ageDays"] is None else str(r["ageDays"])
        print(f"{'SKIP':<10} {age_str:>5} {int(r['bytes']):>12}  {str(r['branch']):<32} {r['path']}  ({r['reason']})")
    est_mib = estimated_bytes / (1024 * 1024)
    rec_mib = reclaimed_bytes / (1024 * 1024)
    print("")
    print(
        f"mode={summary['mode']} candidates={len(candidates)} skipped={len(skipped)} "
        f"reclaimable_bytes={estimated_bytes} ({est_mib:.2f} MiB) "
        f"deleted={len(deleted_paths)} reclaimed_bytes={reclaimed_bytes} ({rec_mib:.2f} MiB) "
        f"registry_cleaned={len(registry_cleaned)}"
    )
    if errors:
        for err in errors:
            sys.stderr.write(f"✗ {err}\n")

sys.exit(1 if errors else 0)
PY
}

FRESH=0
METHOD="${OC_V5_WORKTREE_METHOD:-symlink}"
DONOR="$CANONICAL"
DONOR_EXPLICIT=0
CHOWN_SPEC=""
HEAL_PATH=""
SELF_CHECK_PATH=""
DO_REPORT=0
DO_SELFTEST=0
DO_GC_STALE=0
GC_DAYS=14
GC_APPLY=0
GC_DRY_EXPLICIT=0
GC_JSON=0
GC_PROTECTED_BRANCHES=""
GC_PROTECTED_NAMES=""
BRANCH_OVERRIDE=""
PATH_OVERRIDE=""
NAME=""
BASE_BRANCH="$DEFAULT_BASE"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fresh) FRESH=1; shift ;;
    --heal) HEAL_PATH="${2:-}"; shift 2 ;;
    --self-check) SELF_CHECK_PATH="${2:-}"; shift 2 ;;
    --report) DO_REPORT=1; shift ;;
    --gc-stale) DO_GC_STALE=1; shift ;;
    --days) GC_DAYS="${2:-}"; shift 2 ;;
    --dry-run) GC_DRY_EXPLICIT=1; shift ;;
    --apply) GC_APPLY=1; shift ;;
    --registry) REGISTRY_FILE="${2:-}"; shift 2 ;;
    --protected-branch) GC_PROTECTED_BRANCHES="${GC_PROTECTED_BRANCHES} ${2:-}"; shift 2 ;;
    --protected-name) GC_PROTECTED_NAMES="${GC_PROTECTED_NAMES} ${2:-}"; shift 2 ;;
    --json) GC_JSON=1; shift ;;
    --self-test-share) DO_SELFTEST=1; shift ;;
    --donor) [[ $# -ge 2 && -n "${2:-}" ]] || die "--donor 需要路径参数"; DONOR="$2"; DONOR_EXPLICIT=1; shift 2 ;;
    --chown) [[ $# -ge 2 && -n "${2:-}" ]] || die "--chown 需要 <uid:gid> 参数"; CHOWN_SPEC="$2"; shift 2 ;;
    --method) METHOD="${2:-}"; shift 2 ;;
    --base-dir) BASE_DIR="${2:-}"; shift 2 ;;
    --branch) BRANCH_OVERRIDE="${2:-}"; shift 2 ;;
    --path) PATH_OVERRIDE="${2:-}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    --) shift; break ;;
    -*) die "未知参数:$1" ;;
    *)
      if [[ -z "$NAME" ]]; then
        NAME="$1"
      elif [[ "$BASE_BRANCH" == "$DEFAULT_BASE" ]]; then
        BASE_BRANCH="$1"
      else
        die "多余参数:$1"
      fi
      shift
      ;;
  esac
done

[[ "$METHOD" == symlink || "$METHOD" == hardlink ]] || die "--method 只接受 symlink|hardlink"
if [[ -n "$CHOWN_SPEC" ]]; then
  [[ "$CHOWN_SPEC" =~ ^[0-9]+:[0-9]+$ ]] || die "--chown 必须是 <uid:gid> 数字格式(如 1000:1000):$CHOWN_SPEC"
  if [[ "$DO_GC_STALE" == 1 || "$DO_REPORT" == 1 || "$DO_SELFTEST" == 1 || -n "$SELF_CHECK_PATH" ]]; then
    die "--chown 仅支持新建 worktree 或 --heal"
  fi
fi

if [[ "$DO_GC_STALE" == 1 ]]; then
  if [[ "$GC_DRY_EXPLICIT" == 1 && "$GC_APPLY" == 1 ]]; then
    die "--dry-run 与 --apply 不能同时指定"
  fi
  gc_stale_worktrees "$BASE_DIR" "$DONOR" "$GC_DAYS" "$GC_APPLY" "$REGISTRY_FILE" "$GC_JSON" \
    "$GC_PROTECTED_BRANCHES" "$GC_PROTECTED_NAMES"
  exit $?
fi
if [[ "$DO_REPORT" == 1 ]]; then
  report_duplicates
  exit 0
fi
if [[ "$DO_SELFTEST" == 1 ]]; then
  self_test_share "$DONOR"
  exit 0
fi
if [[ -n "$HEAL_PATH" ]]; then
  heal_worktree "$HEAL_PATH"
  exit $?
fi
if [[ -n "$SELF_CHECK_PATH" ]]; then
  [[ -d "$SELF_CHECK_PATH" ]] || die "worktree 不存在:$SELF_CHECK_PATH"
  donor="$(infer_donor_from_tree "$SELF_CHECK_PATH" "$DONOR" "$DONOR_EXPLICIT" || true)"
  assert_workspace_self_point "$SELF_CHECK_PATH" "$donor"
  exit $?
fi
[[ -n "$NAME" ]] || { usage >&2; exit 2; }
create_worktree "$NAME" "$BASE_BRANCH" "$FRESH" "$METHOD" "$DONOR"
