# shellcheck shell=bash
# Sourced by scripts/v5-selfhost-master-release-lib.sh (02-preflight-and-frontend.sh); do not execute directly.

selfhost_release_preflight() { # <target-sha> [prepared: immutable source may be ahead of HEAD]
  local target="$1" live from=""
  live="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  if [[ -n "$live" && -f "$live/.complete" ]]; then
    from="$(jq -r '.sourceCommit // empty' "$live/.complete" 2>/dev/null || true)"
  fi
  mlog "── L0 发车预检(只读:不建库、不加锁、不写标记;OCV5-581)target=${target:0:12} ──"
  rpf_reset
  if [[ "${2:-head}" == prepared ]]; then
    # selfhost_prepare_assert_tip already verified the exact remote tip/controller.
    # A prebuild is allowed ahead of canonical HEAD; archive/object identity is its pin.
    if [[ "$target" =~ ^[0-9a-f]{40}$ ]] && git -c safe.directory='*' -C "$REPO_ROOT" cat-file -e "$target^{commit}"; then
      rpf_add ok source-pin "prepared immutable source ${target:0:12}"
    else
      rpf_add fail source-pin "prepared source is not an available commit"
    fi
  else
    rpf_check_source_pin "$REPO_ROOT" "$target"
  fi
  rpf_check_workspace_links "$REPO_ROOT" 1
  rpf_check_migrations "$REPO_ROOT" "$from" "$target"
  rpf_check_proof_db "$REPO_ROOT" gate-db "$(master_gate_base_dsn)"
  rpf_check_disk "$RPF_MIN_FREE_KB" "$live" "$MASTER_RELEASES_ROOT" "${OC_HOTCFG_RELEASES_ROOT:-$MASTER_RELEASES_ROOT}" "${TMPDIR:-/tmp}"
  tsum_note preflight "$(rpf_summary)" 2>/dev/null || :
  if rpf_report >&2; then
    mlog "  ✓ L0 发车预检通过"
  elif [[ "${DRY:-0}" == 1 ]]; then
    mlog "  [dry-run] L0 发车预检未通过;正式发车会在这里拒绝"
  else
    die "L0 发车预检未通过:上面每条 ✗ 都要先处理(只读检查,未构建、live 未改)。"
  fi
}

assert_master_releases_disk() {
  local parent avail_kb
  parent="$(dirname -- "$MASTER_RELEASES_ROOT")"
  mkdir -p -- "$parent"
  avail_kb="$(df -Pk -- "$parent" | awk 'NR==2 {print $4}')"
  [[ "$avail_kb" =~ ^[0-9]+$ ]] || die "无法读取磁盘剩余空间"
  # 一份冷装表观 ~1.8G + staging 峰值,留 8G 余量(RPF_MIN_FREE_KB,与 L0 预检同一阈值)。
  if (( avail_kb < RPF_MIN_FREE_KB )); then
    die "根盘可用 ${avail_kb}KiB < 8GiB,拒绝构建 master release。补救:先腾空间。"
  fi
}

write_master_version_json() { # <staging> <short-sha>
  local staging="$1" short_sha="$2" built_iso tmp
  built_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tmp="$staging/VERSION.json.tmp.$$"
  jq -n \
    --arg tag "v5-$short_sha" \
    --arg commit "$short_sha" \
    --arg channel "v5" \
    --arg builtAt "$built_iso" \
    '{tag:$tag,commit:$commit,channel:$channel,builtAt:$builtAt}' >"$tmp" \
    || { rm -f -- "$tmp"; return 1; }
  chmod 0644 "$tmp"
  chown 0:0 "$tmp"
  mv -f -- "$tmp" "$staging/VERSION.json"
}

# 构建一份可运行的 master release。不装 unit、不切 symlink、不迁库、不重启。
# 成功后 BUILT_MASTER_RELEASE 指向 rel-* 绝对路径。
# ── web-react dist 复用(2026-10-08 devflow-opt)──
# 实测每次 selfhost --deploy 都重建前端 ~200s(其中 vite 14s,其余是 tsc -b),哪怕本次只改了后端。
# 构建是确定性的(oc-build = index.html 内容哈希),所以「全部构建输入逐字节相同」时,上一份 release
# 的 dist 就是本次会构建出的 dist,tsc -b 的结论也相同 —— 复用不削门。
#
# 输入口径(任何一项变 → key 变 → 照常构建):
#   packages/web-react 整棵 tree(源码、配置、自身 lock、public、vite.config)
#   packages/client-core 整棵 tree(Vite 别名直接解析到其 src，含浏览器聊天传输)
#   packages/protocol 整棵 tree(@openclaude/protocol 依赖)
#   packages/mcp-memory/src(web-react 唯一越包相对 import:mcp-memory/src/toolNames)
#   根 package-lock.json / package.json(依赖版本)
#   本文件、scripts/lib/master-release 子库与 selfhost prewarm 库(任一构建步骤改变即作废旧 key)
#   node --version
#   构建进程环境里会进产物的变量:VITE_*(Vite 编译期内联)、NODE_ENV、BROWSERSLIST*
# donor 必须是完整封存的 release:.complete 结构合法、根 0:0 且不可组/他写、release_artifact_digest
# 复算等于 .complete.artifactSha256(覆盖 dist 与复用记录本身);再对 dist 重算摘要比对记录。不信任裸存在。
# OC_V5_FORCE_WEB_BUILD=1 强制重建。
WEB_DIST_REUSE_RECORD=".web-dist-reuse.json"
WEB_DIST_REUSE_SCHEMA="web-dist-reuse-v1"
WEB_DIST_KEY_PATHS=(
  packages/web-react
  packages/client-core
  packages/protocol
  packages/mcp-memory/src
  package-lock.json
  package.json
  scripts/v5-selfhost-master-release-lib.sh
  scripts/lib/master-release
  scripts/lib/v5-selfhost-prewarm.sh
)

master_web_dist_key() { # <full-sha> → stdout 64-hex;任一输入取不到 → rc=1(调用方照常构建)
  local sha="$1" p oid parts node_ver
  parts="$WEB_DIST_REUSE_SCHEMA"
  for p in "${WEB_DIST_KEY_PATHS[@]}"; do
    oid="$(git -c safe.directory='*' -C "$REPO_ROOT" rev-parse --verify --quiet "${sha}:${p}" 2>/dev/null)" || return 1
    [[ "$oid" =~ ^[0-9a-f]{40}$ ]] || return 1
    parts+=$'\n'"$p $oid"
  done
  node_ver="$(node --version 2>/dev/null)" || return 1
  parts+=$'\n'"node $node_ver"
  # 只取名字合法的变量,按字节序排序;值原样进 key(不打印)。
  parts+=$'\n'"env"$'\n'"$(env | LC_ALL=C grep -E '^(VITE_[A-Za-z0-9_]*|NODE_ENV|BROWSERSLIST[A-Za-z0-9_]*)=' | LC_ALL=C sort || true)"
  printf '%s' "$parts" | sha256sum | cut -d' ' -f1
}

web_dist_digest() { # <dist-dir> → stdout 64-hex(相对路径 + 内容;拒绝符号链接)
  local dist="$1"
  [[ -d "$dist" && ! -L "$dist" ]] || return 1
  [[ -z "$(find "$dist" -type l -print -quit)" ]] || return 1
  ( cd "$dist" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum ) | sha256sum | cut -d' ' -f1
}

# stdout 只打印可复用 dist 的 release 绝对路径;找不到 rc=1。日志走 stderr。
# 候选:live 优先,其次最近的已封存 rel-*(最多 8 份);拒绝 .poisoned / 缺 .complete / 记录不符 / 摘要不符。
copy_verified_web_dist() { # <donor-root> <staging-root> [key]; 2=reject before copy, 1=hard failure
  local donor="$1" staging="$2" key="${3:-}" expected got
  [[ ! -e "$staging/packages/web-react/dist" && ! -L "$staging/packages/web-react/dist" ]] || return 1
  # Freeze key and digest together BEFORE checking the seal. The source
  # cannot redefine the expected bytes during the subsequent copy.
  expected="$(jq -er --arg k "$key" --arg s "$WEB_DIST_REUSE_SCHEMA" \
    'select(.schema == $s and ($k == "" or .key == $k)) | .distDigest' "$donor/$WEB_DIST_REUSE_RECORD")" || return 2
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || return 2
  web_dist_donor_sealed "$donor" || return 2
  cp -a -- "$donor/packages/web-react/dist" "$staging/packages/web-react/dist" || return 1
  got="$(web_dist_digest "$staging/packages/web-react/dist")" || return 1
  [[ "$got" == "$expected" ]]
}

web_dist_donor_sealed() { # <release-root> → rc 0 = 完整封存且未被改动
  local rel="$1" marker schema commit art root_uid root_gid root_mode got
  marker="$rel/.complete"
  [[ -f "$marker" && ! -L "$marker" ]] || return 1
  schema="$(jq -er '.schemaVersion' "$marker" 2>/dev/null)" || return 1
  commit="$(jq -er '.sourceCommit' "$marker" 2>/dev/null)" || return 1
  art="$(jq -er '.artifactSha256' "$marker" 2>/dev/null)" || return 1
  [[ "$schema" == "$MASTER_RELEASE_COMPLETE_SCHEMA_VERSION" && "$commit" =~ ^[0-9a-f]{40}$ && "$art" =~ ^[0-9a-f]{64}$ ]] || return 1
  read -r root_uid root_gid root_mode < <(stat -Lc '%u %g %a' -- "$rel") || return 1
  [[ "$root_uid" == 0 && "$root_gid" == 0 && $((8#$root_mode & 8#22)) -eq 0 ]] || return 1
  got="$(release_artifact_digest "$rel" 2>/dev/null)" || return 1
  [[ "$got" == "$art" ]]
}

find_web_dist_donor() { # <key> [staging]; 1=miss, 2=hard copy failure
  local key="$1" staging="${2:-}" cand rec rkey rdigest got live="" rc
  [[ "$key" =~ ^[0-9a-f]{64}$ ]] || return 1
  if declare -F prewarm_web_donor >/dev/null && cand="$(prewarm_web_donor "$key")"; then
    if [[ -n "$staging" ]]; then copy_verified_web_dist "$cand" "$staging" "$key" || return 2; fi
    printf '%s\n' "$cand"
    return 0
  fi
  if [[ -L "$MASTER_LIVE_LINK" ]]; then
    live="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  fi
  while IFS= read -r cand; do
    [[ -n "$cand" && -d "$cand" && ! -L "$cand" ]] || continue
    release_dir_is_poisoned "$cand" && continue
    [[ -f "$cand/.complete" && ! -L "$cand/.complete" ]] || continue
    rec="$cand/$WEB_DIST_REUSE_RECORD"
    [[ -f "$rec" && ! -L "$rec" ]] || continue
    rkey="$(jq -er --arg s "$WEB_DIST_REUSE_SCHEMA" 'select(.schema == $s) | .key' "$rec" 2>/dev/null)" || continue
    [[ "$rkey" == "$key" ]] || continue
    rdigest="$(jq -er '.distDigest' "$rec" 2>/dev/null)" || continue
    [[ "$rdigest" =~ ^[0-9a-f]{64}$ ]] || continue
    grep -q 'name="oc-build"' "$cand/packages/web-react/dist/index.html" 2>/dev/null || continue
    got="$(web_dist_digest "$cand/packages/web-react/dist")" || continue
    if [[ "$got" != "$rdigest" ]]; then
      mlog "  web dist donor 摘要不符,跳过 $cand(recorded=${rdigest:0:12} got=${got:0:12})"
      continue
    fi
    # Verify the full release once at the copy boundary. Read-only lookups
    # still require the same seal. Never rebuild over a partial copy.
    if [[ -n "$staging" ]]; then
      rc=0
      copy_verified_web_dist "$cand" "$staging" "$key" || rc=$?
      if [[ "$rc" == 2 ]]; then
        mlog "  web dist donor 封存复核失败,跳过 $cand"
        continue
      fi
      [[ "$rc" == 0 ]] || return 2
    elif ! web_dist_donor_sealed "$cand"; then
      mlog "  web dist donor 封存复核失败(.complete/属主/artifactSha256 不符),跳过 $cand"
      continue
    fi
    printf '%s\n' "$cand"
    return 0
  done < <(
    [[ -n "$live" ]] && printf '%s\n' "$live"
    if [[ -d "$MASTER_RELEASES_ROOT" ]]; then
      find "$MASTER_RELEASES_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'rel-*' ! -name '*.poisoned' \
        -printf '%T@\t%p\n' | sort -nr | cut -f2- | grep -vxF -- "${live:-/nonexistent}" | head -8
    fi
  )
  return 1
}

write_web_dist_reuse_record() { # <staging> <key-or-empty> <mode> <full-sha> [donor]
  local staging="$1" key="$2" mode="$3" sha="$4" donor="${5:-}" digest
  [[ "$key" =~ ^[0-9a-f]{64}$ ]] || return 0   # 取不到 key 的构建不登记,下次照常构建
  digest="$(web_dist_digest "$staging/packages/web-react/dist")" || return 1
  jq -n --arg schema "$WEB_DIST_REUSE_SCHEMA" --arg key "$key" --arg digest "$digest" \
    --arg mode "$mode" --arg sha "$sha" --arg donor "$donor" \
    '{schema: $schema, key: $key, distDigest: $digest, mode: $mode, sourceCommit: $sha, donor: $donor}' \
    > "$staging/$WEB_DIST_REUSE_RECORD"
}

master_seed_frontend_buildinfo() { # <donor-or-empty> <staging> [prefer-freshest:0|1]; never share a writable donor inode
  local donor="${1:-}" staging="$2" prefer_freshest="${3:-0}"
  [[ -d "$staging" && ! -L "$staging" && -d "$staging/packages" && ! -L "$staging/packages" \
    && -d "$staging/packages/web-react" && ! -L "$staging/packages/web-react" ]] || {
      echo 'web-diag phase=seed source=none reason=unsafe_destination' >&2 || :
      return 0
    }
  python3 - "$staging" "$donor" "$prefer_freshest" "${OC_V5_TSC_CACHE_DIR:-}" "${MASTER_RELEASES_ROOT:-}" "${MASTER_LIVE_LINK:-}" "${REPO_ROOT:-}" <<'PY'
import os
from pathlib import Path
import shutil
import stat
import sys

staging, donor, prefer_freshest, raw_cache, releases_root, live_link, repo_root = sys.argv[1:8]
# Report only classifications, never candidate paths or file contents. The
# source priority is the existing tie-breaker, not a new selection policy.
sources = ("release", "live", "donor", "cache")
rejected = {"unavailable": 0, "missing": 0, "unsafe": 0}
candidates: list[tuple[int, int, int, int, str]] = []

def report(source, reason, size=0):
    try:
        counts = " ".join(f"{k}={v}" for k, v in rejected.items())
        os.write(2, (f"web-diag phase=seed source={source} reason={reason} bytes={size} "
                     f"candidates={len(candidates)} {counts}\n").encode())
    except OSError:
        pass

euid = os.geteuid()
MAX_BYTES = 64 * 1024 * 1024
O_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
O_FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
PROD_PREFIXES = ("/var/lib/openclaude-v5-selfhost", "/opt/openclaude/openclaude-v5-selfhost-releases")

def dir_stat_trusted(st: os.stat_result, allow_root_sticky: bool) -> bool:
    if not stat.S_ISDIR(st.st_mode):
        return False
    if st.st_uid == euid and (st.st_mode & 0o022) == 0:
        return True
    if allow_root_sticky and st.st_uid == 0:
        return (st.st_mode & 0o022) == 0 or (st.st_mode & stat.S_ISVTX) != 0
    return False

def open_trusted_dir_fd(raw_path: str, is_cache_path: bool, tail_strict_depth: int = 1) -> int | None:
    if not raw_path:
        return None
    p = Path(raw_path)
    if not p.is_absolute() or ".." in p.parts or "." in p.parts:
        return None
    if is_cache_path and euid != 0 and any(str(p).startswith(px) for px in PROD_PREFIXES):
        return None
    parts = p.parts[1:]
    strict_from = max(0, len(parts) - tail_strict_depth)
    try:
        fd = os.open("/", O_DIR_FLAGS)
    except OSError:
        return None
    try:
        allow_root_sticky_root = not (is_cache_path and euid == 0) and len(parts) > tail_strict_depth
        if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_root_sticky_root):
            os.close(fd)
            return None
        for idx, comp in enumerate(parts):
            allow_sticky = (not (is_cache_path and euid == 0)) and (idx < strict_from)
            nxt = os.open(comp, O_DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
            if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_sticky):
                os.close(fd)
                return None
        return fd
    except OSError:
        os.close(fd)
        return None

def is_poisoned(d: Path) -> bool:
    return d.name.endswith(".poisoned") or (d / ".poisoned").exists() or Path(f"{d}.poisoned").exists()

def valid_file_stat(st: os.stat_result) -> bool:
    return (
        stat.S_ISREG(st.st_mode)
        and st.st_uid == euid
        and (st.st_mode & 0o022) == 0
        and 0 < st.st_size <= MAX_BYTES
    )

dest_fd = open_trusted_dir_fd(f"{staging}/packages/web-react", is_cache_path=False, tail_strict_depth=3)
if dest_fd is None:
    report("none", "unsafe_destination")
    raise SystemExit(0)

try:
    open_fds: list[int] = []

    def add_candidate_dir(dir_path: str, filename: str, tier: int, prio: int, is_cache: bool, strict_depth: int) -> None:
        dfd = open_trusted_dir_fd(dir_path, is_cache_path=is_cache, tail_strict_depth=strict_depth)
        if dfd is None:
            rejected["unavailable"] += 1
            return
        try:
            st = os.stat(filename, dir_fd=dfd, follow_symlinks=False)
        except OSError as exc:
            rejected["missing" if isinstance(exc, FileNotFoundError) else "unavailable"] += 1
            os.close(dfd)
            return
        if not valid_file_stat(st):
            rejected["unsafe"] += 1
            os.close(dfd)
            return
        open_fds.append(dfd)
        candidates.append((tier, st.st_mtime_ns, prio, dfd, filename))

    try:
        cache_raw = raw_cache or (f"{releases_root}/.tsc-cache" if releases_root else "")
        if cache_raw:
            add_candidate_dir(cache_raw, "web-react.tsbuildinfo", tier=0, prio=3, is_cache=True, strict_depth=1)

        def add_release_dir(raw_dir: str, require_complete: bool, tier: int, prio: int) -> None:
            if not raw_dir:
                return
            if repo_root and os.path.abspath(raw_dir) == os.path.abspath(repo_root):
                rejected["unsafe"] += 1
                return
            d = Path(raw_dir)
            if not d.is_absolute() or ".." in d.parts or is_poisoned(d):
                rejected["unsafe"] += 1
                return
            if require_complete:
                rfd_root = open_trusted_dir_fd(str(d), is_cache_path=False, tail_strict_depth=1)
                if rfd_root is None:
                    rejected["unavailable"] += 1
                    return
                try:
                    cst = os.stat(".complete", dir_fd=rfd_root, follow_symlinks=False)
                except OSError:
                    cst = None
                finally:
                    os.close(rfd_root)
                if cst is None or not stat.S_ISREG(cst.st_mode):
                    rejected["unsafe"] += 1
                    return
            add_candidate_dir(f"{raw_dir}/packages/web-react", "tsconfig.tsbuildinfo", tier=tier, prio=prio, is_cache=False, strict_depth=3)

        donor_tier = 0 if prefer_freshest == "1" else 1
        add_release_dir(donor, require_complete=False, tier=donor_tier, prio=2)

        if live_link:
            lp = Path(live_link)
            if lp.is_symlink():
                try:
                    add_release_dir(str(lp.resolve(strict=True)), require_complete=True, tier=0, prio=1)
                except OSError:
                    pass

        if releases_root:
            rr = Path(releases_root)
            if not rr.is_symlink() and rr.is_dir():
                rels: list[tuple[int, Path]] = []
                try:
                    for entry in rr.iterdir():
                        if entry.name.startswith("rel-") and not entry.name.endswith(".poisoned") and not entry.is_symlink() and entry.is_dir():
                            rels.append((entry.stat().st_mtime_ns, entry))
                except OSError:
                    rels = []
                rels.sort(key=lambda x: x[0], reverse=True)
                for _mt, rpath in rels[:8]:
                    add_release_dir(str(rpath), require_complete=True, tier=0, prio=0)

        for _tier, _mt, _prio, src_dfd, fname in sorted(candidates, key=lambda item: (item[0], item[1], item[2]), reverse=True):
            try:
                rfd = os.open(fname, O_FILE_FLAGS, dir_fd=src_dfd)
            except OSError:
                continue
            try:
                opened = os.fstat(rfd)
                if not valid_file_stat(opened):
                    continue
                tmp_name = f".tsbuildinfo.seed-{os.urandom(8).hex()}"
                wfd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=dest_fd)
                try:
                    with os.fdopen(rfd, "rb") as fin, os.fdopen(wfd, "wb") as fout:
                        rfd = -1
                        wfd = -1
                        shutil.copyfileobj(fin, fout, length=1024 * 1024)
                        fout.flush()
                        os.chmod(fout.fileno(), 0o644)
                        os.utime(fout.fileno(), (0, 0))
                    os.rename(tmp_name, "tsconfig.tsbuildinfo", src_dir_fd=dest_fd, dst_dir_fd=dest_fd)
                    report(sources[_prio], "copied", opened.st_size)
                    break
                except BaseException:
                    if wfd >= 0:
                        os.close(wfd)
                    try:
                        os.unlink(tmp_name, dir_fd=dest_fd)
                    except OSError:
                        pass
                    raise
            finally:
                if rfd >= 0:
                    os.close(rfd)
        else:
            report("none", "reopen_failed" if candidates else "no_candidate")
    finally:
        for dfd in open_fds:
            os.close(dfd)
finally:
    os.close(dest_fd)
PY
}

master_save_frontend_buildinfo() { # <staging>; best-effort atomic persist of fresh tsc -b buildinfo
  local staging="$1" cache_dir=""
  [[ "${DRY:-0}" != 1 && "${OC_V5_ALLOW_WORKTREE_DONOR:-0}" != 1 ]] || return 0
  cache_dir="${OC_V5_TSC_CACHE_DIR:-${MASTER_RELEASES_ROOT:+${MASTER_RELEASES_ROOT}/.tsc-cache}}"
  [[ -n "$cache_dir" ]] || return 0
  python3 - "$staging" "$cache_dir" <<'PY' || mlog "  ⚠ frontend tsbuildinfo cache save skipped"
import os
from pathlib import Path
import shutil
import stat
import sys

staging, cache_raw = sys.argv[1:3]

def report(reason):
    try:
        os.write(2, f"web-diag phase=cache_write reason={reason}\n".encode())
    except OSError:
        pass

euid = os.geteuid()
MAX_BYTES = 64 * 1024 * 1024
O_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
O_FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
PROD_PREFIXES = ("/var/lib/openclaude-v5-selfhost", "/opt/openclaude/openclaude-v5-selfhost-releases")

def dir_stat_trusted(st: os.stat_result, allow_root_sticky: bool) -> bool:
    if not stat.S_ISDIR(st.st_mode):
        return False
    if st.st_uid == euid and (st.st_mode & 0o022) == 0:
        return True
    if allow_root_sticky and st.st_uid == 0:
        return (st.st_mode & 0o022) == 0 or (st.st_mode & stat.S_ISVTX) != 0
    return False

def open_trusted_dir_fd(raw_path: str, create_missing_last_two: bool, is_cache_path: bool, tail_strict_depth: int = 1) -> int:
    p = Path(raw_path)
    if not p.is_absolute() or ".." in p.parts or "." in p.parts:
        raise ValueError("non-canonical path")
    if is_cache_path and euid != 0 and any(str(p).startswith(px) for px in PROD_PREFIXES):
        raise ValueError("unprivileged caller cannot write production tsc cache")
    parts = p.parts[1:]
    strict_from = max(0, len(parts) - tail_strict_depth)
    dir_mode = 0o755 if euid == 0 else 0o700
    fd = os.open("/", O_DIR_FLAGS)
    try:
        allow_root_sticky_root = not (is_cache_path and euid == 0) and len(parts) > tail_strict_depth
        if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_root_sticky_root):
            raise ValueError("untrusted root")
        for idx, comp in enumerate(parts):
            allow_sticky = (not (is_cache_path and euid == 0)) and (idx < strict_from)
            can_create = (
                create_missing_last_two
                and (euid == 0 or (idx >= max(0, len(parts) - 2) and os.fstat(fd).st_uid == euid))
            )
            if can_create:
                try:
                    os.mkdir(comp, dir_mode, dir_fd=fd)
                except FileExistsError:
                    pass
            nxt = os.open(comp, O_DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
            if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_sticky):
                raise ValueError(f"untrusted directory component: {comp}")
        return fd
    except BaseException:
        os.close(fd)
        raise

try:
    src_dir_fd = open_trusted_dir_fd(f"{staging}/packages/web-react", create_missing_last_two=False, is_cache_path=False, tail_strict_depth=3)
except (OSError, ValueError):
    report("unsafe_destination")
    raise SystemExit(0)

rfd = -1
try:
    try:
        rfd = os.open("tsconfig.tsbuildinfo", O_FILE_FLAGS, dir_fd=src_dir_fd)
    except OSError:
        report("source_unavailable")
        raise SystemExit(0)
    src_st = os.fstat(rfd)
    if not stat.S_ISREG(src_st.st_mode) or src_st.st_uid != euid or (src_st.st_mode & 0o022) != 0 or src_st.st_size <= 0 or src_st.st_size > MAX_BYTES:
        report("unsafe_source")
        raise SystemExit(0)

    cdir_fd = open_trusted_dir_fd(cache_raw, create_missing_last_two=True, is_cache_path=True, tail_strict_depth=1)
    try:
        file_mode = 0o644 if euid == 0 else 0o600
        tmp_name = f".web-react.tsbuildinfo.tmp-{os.urandom(8).hex()}"
        wfd = os.open(tmp_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600, dir_fd=cdir_fd)
        try:
            with os.fdopen(rfd, "rb") as fin, os.fdopen(wfd, "wb") as fout:
                rfd = -1
                wfd = -1
                shutil.copyfileobj(fin, fout, length=1024 * 1024)
                fout.flush()
                os.fsync(fout.fileno())
                os.chmod(fout.fileno(), file_mode)
            os.rename(tmp_name, "web-react.tsbuildinfo", src_dir_fd=cdir_fd, dst_dir_fd=cdir_fd)
            report("saved")
        except BaseException:
            if wfd >= 0:
                os.close(wfd)
            try:
                os.unlink(tmp_name, dir_fd=cdir_fd)
            except OSError:
                pass
            raise
    finally:
        os.close(cdir_fd)
finally:
    if rfd >= 0:
        os.close(rfd)
    os.close(src_dir_fd)
PY
  return 0
}

# OCV5-545:把 check-architecture.ts --json 的计数记进列车 summary.json(只记录,读不到就记 unreadable)。
master_note_architecture() { # <report.json>
  local counts v
  counts="$(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const total = Object.values(r.byRule || {}).reduce((n, x) => n + x, 0);
    console.log([total, r.identities, (r.grown || []).length, (r.stale || []).length, r.unmapped,
      Math.round(r.seconds)].join(" "));
  ' "$1" 2>/dev/null)" || counts=""
  if [[ -z "$counts" ]]; then
    tsum_note arch.report unreadable 2>/dev/null || :
    return 0
  fi
  local names=(violations identities grown stale unmapped seconds) i=0
  for v in $counts; do
    tsum_note "arch.${names[i]}" "$v" 2>/dev/null || :
    i=$((i + 1))
  done
  mlog "  architecture: violations/identities/grown/stale/unmapped/seconds = $counts"
}

# Scheduling hint only. A new tip must run the actual bundle gate even when
# the last failed input is byte-identical. Don't trust free-form log output.
master_retry_import_first() {
  local tip="$1" prior sha location file old current
  [[ "${LEASE_TRAIN_ACTIVE:-0}" == 1 && "${LEASE_TARGET_SHA:-}" == "$tip" &&
     "$tip" =~ ^[0-9a-f]{40}$ && "${LEASE_TRAIN_ID:-}" =~ ^tr-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ &&
     -f "${LEASE_DB:-}" && ! -L "$LEASE_DB" && -n "${REPO_ROOT:-}" ]] || return 1
  prior="$(sqlite3 -readonly -cmd '.timeout 250' -noheader "$LEASE_DB" "
    SELECT target_sha, json_extract(evidence_json,'$.hostImportV1')
    FROM train WHERE seq=(
      SELECT max(seq) FROM train WHERE resource='deploy:selfhost'
      AND seq < (SELECT seq FROM train WHERE id='$LEASE_TRAIN_ID'
        AND target_sha='$tip' AND resource='deploy:selfhost'))
    AND status='failed' AND json_valid(evidence_json);" 2>/dev/null)" || return 1
  IFS='|' read -r sha location <<<"$prior"
  [[ "$sha" =~ ^[0-9a-f]{40}$ && "$location" =~ ^packages/([a-zA-Z0-9_-]+/)+[a-zA-Z0-9_.-]+:[1-9][0-9]{0,7}$ ]] || return 1
  file="${location%:*}"
  old="$(git -C "$REPO_ROOT" rev-parse --verify "$sha:$file" 2>/dev/null)" || return 1
  current="$(git -C "$REPO_ROOT" rev-parse --verify "$tip:$file" 2>/dev/null)" || return 1
  [[ "$old" =~ ^[0-9a-f]{40}$ && "$old" == "$current" ]] || return 1
  mlog "  [prior-import] 上班动态导入来源未变 ($location blob=${old:0:12})；先重验宿主打包"
  tsum_note priorHostImportBlob "$old" 2>/dev/null || :
  return 0
}
