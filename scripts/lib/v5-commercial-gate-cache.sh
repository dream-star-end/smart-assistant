#!/usr/bin/env bash
# Commercial deploy-v5.sh local input-digest gate cache & frontend tsbuildinfo helpers.
# Evidence only: any cache error or miss runs the original gate. Never inherit acceptance
# across invocations. Loaded by scripts/deploy-v5.sh in place.

COMMERCIAL_GATE_CACHE_READY=0
COMMERCIAL_GATE_PLAN_FILE=""
COMMERCIAL_GATE_CACHE_SHA=""
COMMERCIAL_CI_RECEIPT_IDS=""
COMMERCIAL_CI_RECEIPT_SHA=""

commercial_gate_cache_reset() {
  COMMERCIAL_GATE_CACHE_READY=0
  COMMERCIAL_GATE_PLAN_FILE=""
  COMMERCIAL_GATE_CACHE_SHA=""
  COMMERCIAL_CI_RECEIPT_IDS=""
  COMMERCIAL_CI_RECEIPT_SHA=""
}

commercial_gate_cache_helper_path() {
  local src="${BASH_SOURCE[0]:-}" dir=""
  if [[ -n "$src" && -f "$(dirname -- "$src")/v5-commercial-local-gate-cache.py" ]]; then
    dir="$(cd "$(dirname -- "$src")" && pwd)"
    printf '%s/v5-commercial-local-gate-cache.py' "$dir"
    return 0
  fi
  if [[ -n "${SCRIPT_DIR:-}" && -f "$SCRIPT_DIR/lib/v5-commercial-local-gate-cache.py" ]]; then
    printf '%s/lib/v5-commercial-local-gate-cache.py' "$SCRIPT_DIR"
    return 0
  fi
  return 1
}

commercial_resolve_master_bun_id() {
  # Match exact Bun lookup in packages/gateway/src/__tests__/cc5BashTimeoutProof.test.ts:38-56:
  # first existing path in [OC_BUN_BIN, BUN_BIN, ...PATH/bun, /usr/local/bin/bun,
  # /usr/bin/bun, ~/.local/bin/bun, ~/.bun/bin/bun]. Never skip an existing non-executable
  # candidate (fail-closed to empty -> cache miss).
  local -a cands=()
  local dir="" cand="" ver="" real=""
  [[ -n "${OC_BUN_BIN:-}" ]] && cands+=("$OC_BUN_BIN")
  [[ -n "${BUN_BIN:-}" ]] && cands+=("$BUN_BIN")
  local IFS=':'
  for dir in ${PATH:-}; do
    [[ -n "$dir" ]] && cands+=("${dir}/bun")
  done
  unset IFS
  cands+=("/usr/local/bin/bun" "/usr/bin/bun")
  [[ -n "${HOME:-}" ]] && cands+=("${HOME}/.local/bin/bun" "${HOME}/.bun/bin/bun")
  for cand in "${cands[@]}"; do
    [[ -e "$cand" ]] || continue
    if [[ -x "$cand" ]] && ver="$("$cand" --version 2>/dev/null)" && [[ -n "$ver" ]]; then
      real="$(readlink -f -- "$cand" 2>/dev/null || printf '%s' "$cand")"
      printf '%s:%s' "$real" "$ver"
      return 0
    fi
    return 1
  done
  return 1
}

commercial_resolve_codex_bun_id() {
  # Match exact Bun lookup in scripts/check-v5-codex-late-stop-proof.sh:6-8:
  # command -v bun -> fallback $HOME/.bun/bin/bun. Never consult OC_BUN_BIN/BUN_BIN.
  local cand="" ver="" real=""
  cand="$(command -v bun 2>/dev/null || true)"
  [[ -n "$cand" ]] || cand="${HOME:+${HOME}/.bun/bin/bun}"
  if [[ -n "$cand" && -x "$cand" ]] && ver="$("$cand" --version 2>/dev/null)" && [[ -n "$ver" ]]; then
    real="$(readlink -f -- "$cand" 2>/dev/null || printf '%s' "$cand")"
    printf '%s:%s' "$real" "$ver"
    return 0
  fi
  return 1
}

# Terminate one or more PID subtrees (SIGTERM -> wait -> SIGKILL -> wait) using /proc
# descendant enumeration so multi-layer subshells and reparented workers are fully dead
# before callers delete scratch directories.
commercial_kill_pid_tree() { # <pid> [pid...]
  (( $# > 0 )) || return 0
  PYTHONDONTWRITEBYTECODE=1 python3 - "$@" <<'PY' 2>/dev/null || true
import os
import signal
import sys
import time

roots = [int(a) for a in sys.argv[1:] if a.isdigit() and int(a) > 1]
if not roots:
    raise SystemExit(0)

self_pid = os.getpid()

def snapshot_children() -> dict[int, list[int]]:
    children: dict[int, list[int]] = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return children
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        try:
            with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("PPid:"):
                        ppid = int(line.split(":", 1)[1].strip())
                        children.setdefault(ppid, []).append(pid)
                        break
        except OSError:
            continue
    return children

def is_alive(pid: int) -> bool:
    if pid <= 1 or pid == self_pid:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.startswith("State:"):
                    return not line.split(":", 1)[1].strip().startswith("Z")
    except OSError:
        return False
    return True

def expand_seen(seen: set[int]) -> None:
    cmap = snapshot_children()
    queue = list(seen)
    while queue:
        cur = queue.pop()
        for ch in cmap.get(cur, ()):
            if ch != self_pid and ch not in seen:
                seen.add(ch)
                queue.append(ch)

seen: set[int] = set(roots)
expand_seen(seen)

def signal_all(sig: int) -> None:
    expand_seen(seen)
    for pid in list(seen):
        if pid != self_pid:
            try:
                os.kill(pid, sig)
            except OSError:
                pass

signal_all(signal.SIGTERM)
deadline = time.monotonic() + 1.5
while time.monotonic() < deadline:
    expand_seen(seen)
    if not any(is_alive(p) for p in seen):
        raise SystemExit(0)
    time.sleep(0.05)

signal_all(signal.SIGKILL)
kill_deadline = time.monotonic() + 2.0
while time.monotonic() < kill_deadline:
    expand_seen(seen)
    if not any(is_alive(p) for p in seen):
        raise SystemExit(0)
    time.sleep(0.05)
PY
  return 0
}

# Verify that every @openclaude/* workspace symlink inside <root>/node_modules resolves
# strictly inside <root>/packages/..., plus the cheap runtime dependency pre-checks
# (tsx loader + better-sqlite3 resolution from packages/gateway) matching
# scripts/check-v5-cron-submit-boundary.ts:verifyPinnedWorkspace. Runs unconditionally on
# every build_release invocation (~50ms) even when behavioral proof receipts hit.
commercial_verify_pinned_workspaces_local() { # <repo-or-staging-root>
  local root="$1"
  python3 - "$root" <<'PY' || return 1
import json
import os
import sys

root = os.path.realpath(sys.argv[1])
pkg_path = os.path.join(root, "package.json")
if not os.path.isfile(pkg_path):
    sys.stderr.write(f"FATAL: pinned workspace check: missing {pkg_path}\n")
    raise SystemExit(1)

with open(pkg_path, "r", encoding="utf-8") as fh:
    root_pkg = json.load(fh)

workspaces = root_pkg.get("workspaces") or []
expected = {}
for ws in workspaces:
    if not isinstance(ws, str) or "*" in ws:
        continue
    ws_dir = os.path.realpath(os.path.join(root, ws))
    if not (ws_dir == root or ws_dir.startswith(root + os.sep)):
        sys.stderr.write(f"FATAL: workspace dir escaped pinned tree: {ws} -> {ws_dir}\n")
        raise SystemExit(1)
    ws_pkg_file = os.path.join(ws_dir, "package.json")
    if not os.path.isfile(ws_pkg_file):
        sys.stderr.write(f"FATAL: missing workspace manifest: {ws_pkg_file}\n")
        raise SystemExit(1)
    with open(ws_pkg_file, "r", encoding="utf-8") as wfh:
        wdoc = json.load(wfh)
    name = wdoc.get("name")
    if isinstance(name, str) and name.startswith("@openclaude/"):
        expected[name.split("/", 1)[1]] = ws_dir

scope_dir = os.path.join(root, "node_modules", "@openclaude")
if not os.path.isdir(scope_dir):
    sys.stderr.write(f"FATAL: missing pinned @openclaude scope dir: {scope_dir}\n")
    raise SystemExit(1)

for short_name, want_dir in sorted(expected.items()):
    link_path = os.path.join(scope_dir, short_name)
    if not os.path.exists(link_path):
        sys.stderr.write(f"FATAL: missing @openclaude/{short_name} in {scope_dir}\n")
        raise SystemExit(1)
    actual_dir = os.path.realpath(link_path)
    if actual_dir != want_dir:
        sys.stderr.write(
            f"FATAL: @openclaude/{short_name} escaped pinned tree: actual={actual_dir} want={want_dir}\n"
        )
        raise SystemExit(1)

for entry in os.listdir(scope_dir):
    full = os.path.join(scope_dir, entry)
    actual = os.path.realpath(full)
    if not (actual == root or actual.startswith(root + os.sep)):
        sys.stderr.write(f"FATAL: @openclaude/{entry} escaped pinned tree: {actual} (root={root})\n")
        raise SystemExit(1)

tsx_loader = os.path.join(root, "node_modules", "tsx", "dist", "loader.mjs")
if not os.path.isfile(tsx_loader):
    sys.stderr.write(f"FATAL: tsx loader missing: {tsx_loader}\n")
    raise SystemExit(1)
tsx_real = os.path.realpath(tsx_loader)
if not tsx_real.startswith(root + os.sep):
    sys.stderr.write(f"FATAL: tsx loader escaped pinned tree: {tsx_real} (root={root})\n")
    raise SystemExit(1)
PY
  node -e '
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const root = fs.realpathSync(process.argv[1]);
const gwPkg = path.join(root, "packages", "gateway", "package.json");
if (!fs.existsSync(gwPkg)) {
  process.stderr.write(`FATAL: missing gateway package.json: ${gwPkg}\n`);
  process.exit(1);
}
const req = createRequire(gwPkg);
let sqlite;
try {
  sqlite = fs.realpathSync(req.resolve("better-sqlite3"));
} catch (err) {
  process.stderr.write(`FATAL: better-sqlite3 unreadable under ${process.execPath} ${process.version}: ${err.message}\n`);
  process.exit(1);
}
if (!sqlite.startsWith(root + path.sep)) {
  process.stderr.write(`FATAL: better-sqlite3 escaped pinned tree: ${sqlite} (root=${root})\n`);
  process.exit(1);
}
' "$root"
}

commercial_verify_pinned_workspaces_remote() { # <remote-staging-root>
  local staging="$1"
  {
    declare -f commercial_verify_pinned_workspaces_local
    printf 'commercial_verify_pinned_workspaces_local "$1"\n'
  } | ssh "$KL_HOST" bash -s -- "$staging"
}

commercial_gate_cache_prepare() { # <exact-sha> <work-tmpdir> <remote-node-ver>
  local sha="$1" tmpdir="$2" remote_node_ver="${3:-}" helper cache_dir plan_file
  local node_ver npm_ver py_ver master_bun_id="" codex_bun_id="" img_ref="" stats
  local ci_receipt="" ci_ids="" ci_run=""
  commercial_gate_cache_reset
  [[ "${DRY:-0}" != 1 ]] || return 0
  [[ -n "${REPO_ROOT:-}" && -n "$tmpdir" && -d "$tmpdir" ]] || return 0
  # OCV5-962: CI OIDC SLSA signed gate receipt fast-path (default ON = 1; escape hatch = 0).
  # Fail-closed: any timeout, signature error, policy drift or fork mismatch falls back to local.
  # Target repository is locked to deploy/v5/commercial-gate-receipt-policy.json (no env redirect).
  if [[ "${OC_V5_CI_GATE_RECEIPTS:-1}" == 1 && "${OC_V5_FORCE_LOCAL_GATES:-0}" != 1 ]]; then
    if [[ -f "$REPO_ROOT/scripts/v5-commercial-gate-receipts.ts" ]] \
      && ci_receipt="$(cd "$REPO_ROOT" && TMPDIR="$tmpdir" \
          OC_V5_CI_GATE_RECEIPTS=1 \
          timeout -k 2s 90s node --import tsx scripts/v5-commercial-gate-receipts.ts verify "$REPO_ROOT" "$sha" "$tmpdir")" \
      && ci_ids="$(jq -er '.gates | select(type=="array" and length > 0) | .[]' <<< "$ci_receipt" 2>/dev/null)" \
      && ci_run="$(jq -er '"\(.runId)/\(.runAttempt)"' <<< "$ci_receipt" 2>/dev/null)"; then
      COMMERCIAL_CI_RECEIPT_IDS="$ci_ids"
      COMMERCIAL_CI_RECEIPT_SHA="$sha"
      echo "  · commercial CI signed gate receipt verified (run $ci_run @ ${sha:0:12})" >&2
    else
      COMMERCIAL_CI_RECEIPT_IDS=""
      COMMERCIAL_CI_RECEIPT_SHA=""
      echo "  · commercial CI signed gate receipt miss/invalid → fallback to local cache/gates" >&2
    fi
  fi
  [[ "${OC_V5_COMMERCIAL_LOCAL_GATE_CACHE:-1}" == 1 ]] || return 0
  helper="$(commercial_gate_cache_helper_path)" || return 0
  git -C "$REPO_ROOT" cat-file -e "${sha}^{commit}" 2>/dev/null || return 0
  node_ver="$(node --version 2>/dev/null)" || return 0
  npm_ver="$(npm --version 2>/dev/null)" || return 0
  py_ver="$(python3 --version 2>/dev/null)" || return 0
  master_bun_id="$(commercial_resolve_master_bun_id 2>/dev/null || true)"
  codex_bun_id="$(commercial_resolve_codex_bun_id 2>/dev/null || true)"
  img_ref="${RUNTIME_IMAGE_REF:-${RUNTIME_IMAGE:-}}"
  cache_dir="${OC_V5_COMMERCIAL_GATE_CACHE_DIR:-/var/lib/openclaude-v5-commercial/gate-receipts}"
  plan_file="$tmpdir/commercial-gate-plan.json"
  if stats="$(PYTHONDONTWRITEBYTECODE=1 python3 "$helper" plan \
      "$cache_dir" "$REPO_ROOT" "$sha" "$plan_file" \
      "$node_ver" "$remote_node_ver" "$npm_ver" "$py_ver" \
      "$img_ref" "${RUNTIME_IMAGE_ID:-}" "$master_bun_id" "$codex_bun_id" \
      "${OC_V5_FORCE_LOCAL_GATES:-0}")"; then
    COMMERCIAL_GATE_CACHE_READY=1
    COMMERCIAL_GATE_PLAN_FILE="$plan_file"
    COMMERCIAL_GATE_CACHE_SHA="$sha"
    echo "  · commercial gate input-digest cache ready ($stats hits @ ${sha:0:12})" >&2
  else
    echo "  · commercial gate input-digest cache unavailable → running all proofs" >&2
  fi
  return 0
}

commercial_gate_cache_has() { # <gate-id> <exact-sha>
  local gate_id="$1" sha="$2" helper ref=""
  if [[ -n "${COMMERCIAL_CI_RECEIPT_SHA:-}" && "$COMMERCIAL_CI_RECEIPT_SHA" == "$sha" \
      && $'\n'"${COMMERCIAL_CI_RECEIPT_IDS:-}"$'\n' == *$'\n'"$gate_id"$'\n'* ]]; then
    echo "  ✓ [$gate_id] reuse verified CI OIDC gate receipt (${sha:0:12})" >&2
    return 0
  fi
  [[ "${COMMERCIAL_GATE_CACHE_READY:-0}" == 1 && "${COMMERCIAL_GATE_CACHE_SHA:-}" == "$sha" \
    && -n "${COMMERCIAL_GATE_PLAN_FILE:-}" ]] || return 1
  helper="$(commercial_gate_cache_helper_path)" || return 1
  if ref="$(PYTHONDONTWRITEBYTECODE=1 python3 "$helper" has "$COMMERCIAL_GATE_PLAN_FILE" "$sha" "$gate_id")"; then
    echo "  ✓ [$gate_id] reuse verified local input receipt ($ref)" >&2
    return 0
  fi
  return 1
}

commercial_gate_cache_record() { # <gate-id> <exact-sha>
  local gate_id="$1" sha="$2" helper
  [[ "${COMMERCIAL_GATE_CACHE_READY:-0}" == 1 && "${COMMERCIAL_GATE_CACHE_SHA:-}" == "$sha" \
    && -n "${COMMERCIAL_GATE_PLAN_FILE:-}" ]] || return 0
  helper="$(commercial_gate_cache_helper_path)" || return 0
  PYTHONDONTWRITEBYTECODE=1 python3 "$helper" record "$COMMERCIAL_GATE_PLAN_FILE" "$sha" "$gate_id" \
    || echo "  ⚠ [$gate_id] commercial gate receipt write skipped" >&2
  return 0
}

# Seed warm packages/web-react/tsconfig.tsbuildinfo into remote staging on KL_HOST.
# Mirrors selfhost OCV5-775 security contract: O_NOFOLLOW, per-component dir_fd trust
# check (owner == euid, not group/other writable), private inode copy with utime(0,0),
# atomic rename. Best-effort: failure cleanly falls back to cold tsc -b.
commercial_seed_remote_frontend_buildinfo() { # <staging> <current-release>
  local staging="$1" cur="${2:-}" cache_dir="${OC_V5_TSC_CACHE_DIR:-${RELEASES_ROOT}/.tsc-cache}"
  [[ "${OC_V5_FRONTEND_BUILDINFO_SEED:-1}" == 1 && "${DRY:-0}" != 1 ]] || return 0
  ssh "$KL_HOST" python3 - "$staging" "$cur" "$RELEASES_ROOT" "$cache_dir" <<'PY' || true
import os
from pathlib import Path
import shutil
import stat
import sys

staging, cur_rel, releases_root, cache_raw = sys.argv[1:5]
euid = os.geteuid()
MAX_BYTES = 64 * 1024 * 1024
O_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
O_FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)

def dir_stat_trusted(st: os.stat_result, allow_root_sticky: bool) -> bool:
    if not stat.S_ISDIR(st.st_mode):
        return False
    if st.st_uid == euid and (st.st_mode & 0o022) == 0:
        return True
    if allow_root_sticky and st.st_uid == 0:
        return (st.st_mode & 0o022) == 0 or (st.st_mode & stat.S_ISVTX) != 0
    return False

def open_trusted_dir_fd(raw_path: str, is_cache_path: bool, tail_strict_depth: int = 1) -> int | None:
    p = Path(raw_path)
    if not p.is_absolute() or ".." in p.parts or "." in p.parts:
        return None
    parts = p.parts[1:]
    strict_from = max(0, len(parts) - tail_strict_depth)
    try:
        fd = os.open("/", O_DIR_FLAGS)
    except OSError:
        return None
    try:
        allow_sticky_root = not (is_cache_path and euid == 0) and len(parts) > tail_strict_depth
        if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_sticky_root):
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

def valid_file_stat(st: os.stat_result) -> bool:
    return (
        stat.S_ISREG(st.st_mode)
        and st.st_uid == euid
        and (st.st_mode & 0o022) == 0
        and 0 < st.st_size <= MAX_BYTES
    )

dest_fd = open_trusted_dir_fd(f"{staging}/packages/web-react", is_cache_path=False, tail_strict_depth=3)
if dest_fd is None:
    raise SystemExit(0)

open_fds: list[int] = []
candidates: list[tuple[int, int, int, str]] = []
try:
    def add_cand(dir_path: str, filename: str, prio: int, is_cache: bool, strict_depth: int) -> None:
        dfd = open_trusted_dir_fd(dir_path, is_cache_path=is_cache, tail_strict_depth=strict_depth)
        if dfd is None:
            return
        try:
            st = os.stat(filename, dir_fd=dfd, follow_symlinks=False)
        except OSError:
            os.close(dfd)
            return
        if not valid_file_stat(st):
            os.close(dfd)
            return
        open_fds.append(dfd)
        candidates.append((st.st_mtime_ns, prio, dfd, filename))

    if cache_raw:
        add_cand(cache_raw, "web-react.tsbuildinfo", prio=3, is_cache=True, strict_depth=1)
    if cur_rel:
        add_cand(f"{cur_rel}/packages/web-react", "tsconfig.tsbuildinfo", prio=2, is_cache=False, strict_depth=3)
    if releases_root:
        rr = Path(releases_root)
        if not rr.is_symlink() and rr.is_dir():
            rels: list[tuple[int, Path]] = []
            try:
                for entry in rr.iterdir():
                    if entry.name.startswith("rel-") and not entry.is_symlink() and entry.is_dir():
                        if (entry / ".complete").is_file() and not (entry / ".complete").is_symlink():
                            rels.append((entry.stat().st_mtime_ns, entry))
            except OSError:
                rels = []
            rels.sort(key=lambda x: x[0], reverse=True)
            for _mt, rpath in rels[:4]:
                add_cand(f"{rpath}/packages/web-react", "tsconfig.tsbuildinfo", prio=1, is_cache=False, strict_depth=3)

    for _mt, _prio, src_dfd, fname in sorted(candidates, key=lambda x: (x[0], x[1]), reverse=True):
        rfd = -1
        try:
            rfd = os.open(fname, O_FILE_FLAGS, dir_fd=src_dfd)
            if not valid_file_stat(os.fstat(rfd)):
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
                sys.stderr.write(f"  · seeded warm frontend tsbuildinfo ({fname})\n")
                break
            except BaseException:
                if wfd >= 0:
                    os.close(wfd)
                try:
                    os.unlink(tmp_name, dir_fd=dest_fd)
                except OSError:
                    pass
                raise
        except OSError:
            continue
        finally:
            if rfd >= 0:
                os.close(rfd)
finally:
    for dfd in open_fds:
        os.close(dfd)
    os.close(dest_fd)
PY
}

commercial_save_remote_frontend_buildinfo() { # <staging>
  local staging="$1" cache_dir="${OC_V5_TSC_CACHE_DIR:-${RELEASES_ROOT}/.tsc-cache}"
  [[ "${OC_V5_FRONTEND_BUILDINFO_SEED:-1}" == 1 && "${DRY:-0}" != 1 ]] || return 0
  ssh "$KL_HOST" python3 - "$staging" "$cache_dir" <<'PY' || true
import os
from pathlib import Path
import shutil
import stat
import sys

staging, cache_raw = sys.argv[1:3]
euid = os.geteuid()
MAX_BYTES = 64 * 1024 * 1024
O_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
O_FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)

def dir_stat_trusted(st: os.stat_result, allow_root_sticky: bool) -> bool:
    if not stat.S_ISDIR(st.st_mode):
        return False
    if st.st_uid == euid and (st.st_mode & 0o022) == 0:
        return True
    if allow_root_sticky and st.st_uid == 0:
        return (st.st_mode & 0o022) == 0 or (st.st_mode & stat.S_ISVTX) != 0
    return False

def open_trusted_dir_fd(raw_path: str, create_last: bool, is_cache_path: bool, tail_strict_depth: int = 1) -> int:
    p = Path(raw_path)
    if not p.is_absolute() or ".." in p.parts or "." in p.parts:
        raise ValueError("non-canonical path")
    parts = p.parts[1:]
    strict_from = max(0, len(parts) - tail_strict_depth)
    dir_mode = 0o755 if euid == 0 else 0o700
    fd = os.open("/", O_DIR_FLAGS)
    try:
        allow_sticky_root = not (is_cache_path and euid == 0) and len(parts) > tail_strict_depth
        if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_sticky_root):
            raise ValueError("untrusted root")
        for idx, comp in enumerate(parts):
            allow_sticky = (not (is_cache_path and euid == 0)) and (idx < strict_from)
            if create_last and idx == len(parts) - 1:
                try:
                    os.mkdir(comp, dir_mode, dir_fd=fd)
                except FileExistsError:
                    pass
            nxt = os.open(comp, O_DIR_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nxt
            if not dir_stat_trusted(os.fstat(fd), allow_root_sticky=allow_sticky):
                raise ValueError(f"untrusted dir: {comp}")
        return fd
    except BaseException:
        os.close(fd)
        raise

try:
    src_fd = open_trusted_dir_fd(f"{staging}/packages/web-react", False, False, 3)
except (OSError, ValueError):
    raise SystemExit(0)

rfd = -1
try:
    try:
        rfd = os.open("tsconfig.tsbuildinfo", O_FILE_FLAGS, dir_fd=src_fd)
    except OSError:
        raise SystemExit(0)
    st = os.fstat(rfd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != euid or (st.st_mode & 0o022) != 0 or st.st_size <= 0 or st.st_size > MAX_BYTES:
        raise SystemExit(0)
    cdir_fd = open_trusted_dir_fd(cache_raw, True, True, 1)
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
    os.close(src_fd)
PY
}

# OCV5-962 (B4): Record trusted web dist provenance (webDistSourceCommit + full-tree
# webDistTreeSha256) inside <staging>/packages/web-react/.web-dist-provenance.json.
# Written before publish_strong_release so it is sealed into .complete.artifactSha256.
commercial_record_web_dist_provenance() { # <staging> <web_source_sha> [origin]
  local staging="$1" web_sha="$2" origin="${3:-built}"
  [[ -n "$staging" && "$web_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  ssh "$KL_HOST" "python3 - $(printf '%q ' "$staging" "$web_sha" "$origin")" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile

staging, web_sha, origin = sys.argv[1:4]
web_dir = Path(staging) / "packages" / "web-react"
dist_dir = web_dir / "dist"
if not dist_dir.is_dir() or dist_dir.is_symlink():
    raise SystemExit("missing dist directory")

def hash_dist_tree(root: Path) -> str:
    entries = []
    has_index = False
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        dp = Path(dirpath)
        for d in dirnames:
            if (dp / d).is_symlink():
                raise SystemExit(f"symlink directory in dist rejected: {dp / d}")
        for fn in filenames:
            fp = dp / fn
            st = fp.lstat()
            if not stat.S_ISREG(st.st_mode):
                raise SystemExit(f"non-regular file in dist rejected: {fp}")
            rel = fp.relative_to(root).as_posix()
            if rel == "index.html":
                has_index = True
            fh = hashlib.sha256()
            with open(fp, "rb") as handle:
                while chunk := handle.read(1048576):
                    fh.update(chunk)
            entries.append((rel, format(stat.S_IMODE(st.st_mode), "o"), st.st_size, fh.hexdigest()))
    if not has_index or not entries:
        raise SystemExit("dist missing index.html or empty")
    entries.sort(key=lambda r: r[0])
    h = hashlib.sha256()
    for rel, mode, size, digest in entries:
        h.update(f"{rel}\0{mode}\0{size}\0{digest}\n".encode("utf-8"))
    return h.hexdigest()

tree_sha = hash_dist_tree(dist_dir)
doc = {
    "schema": "oc.v5.commercial.web-dist-provenance/1",
    "webDistSourceCommit": web_sha,
    "webDistTreeSha256": tree_sha,
    "viteTaskboardEnabled": "1",
    "origin": origin,
}
raw = (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
fd, tmp_name = tempfile.mkstemp(prefix=".web-dist-prov.tmp-", dir=str(web_dir))
try:
    with os.fdopen(fd, "wb") as out:
        out.write(raw)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(tmp_name, 0o644)
    os.replace(tmp_name, web_dir / ".web-dist-provenance.json")
except BaseException:
    try:
        os.unlink(tmp_name)
    except OSError:
        pass
    raise
PY
}

# OCV5-962 (B1): Shared same-tree full-coverage CI evidence verifier for deploy-v5.sh & preflight.
# Mirrors .github/scripts/ci-same-tree-evidence.sh (incl. OCV5-1141 rerun --failed):
#   1. Target commit's git tree SHA is verified byte-for-byte against the candidate PR run's
#      ci-tested-tree/tree artifact (supports Squash-merged PR heads not in local git objects);
#   2. Candidate has a latest completed/success pull_request run of v5-ci.yml (rid, attempt);
#   3. That run's ci-tested-tree artifact proves tested tree == target_tree, coverage == full,
#      run_id == rid, and valid positive run_attempt <= attempt. When art_attempt < attempt
#      (gh run rerun --failed), verifies latest runs/{rid}/jobs has a single completed/success
#      tested-tree matching attempts/{art_attempt}/jobs timestamps (since GitHub API marks
#      inherited jobs with run_attempt=attempt while preserving started_at/completed_at) and
#      zero skipped/failed non-meta jobs;
#   4. Every required context from branch protection is completed with conclusion success|neutral
#      inside THAT EXACT run/attempt's jobs (never skipped, never mingled across older runs).
commercial_verify_same_tree_ci_evidence() { # <target_sha> <evidence_sha> <required_contexts>
  local target_sha="$1" evidence_sha="$2" required_contexts="$3"
  local workflow="${CI_WORKFLOW_FILE:-v5-ci.yml}"
  local target_tree latest st concl rid attempt work tested coverage art_rid art_attempt
  local rerun_jobs_ok="" has_art_jobs="false" ctx ctx_status jst jconcl dl_rc=0
  [[ "$target_sha" =~ ^[0-9a-f]{40}$ && "$evidence_sha" =~ ^[0-9a-f]{40}$ && -n "$required_contexts" ]] || return 1
  target_tree="$(git -C "$REPO_ROOT" rev-parse "${target_sha}^{tree}" 2>/dev/null)" || return 1
  [[ "$target_tree" =~ ^[0-9a-f]{40}$ ]] || return 1

  _same_tree_fetch_jobs_json() { # <api_path> <dest_file>
    local api_path="$1" dest="$2" raw
    raw="$(_ci_gh_api_retry --paginate "$api_path" 2>/dev/null)" || return 1
    [[ -n "$raw" ]] || return 1
    jq -s '
      if length == 0 then error("empty response")
      elif (all(.[]; type == "object" and (.jobs | type == "array")) | not) then error("invalid jobs page")
      else
        ([.[].jobs[]]) as $raw
        | if any(.[]; has("total_count")) then
            if (all(.[]; (.total_count | type == "number" and . >= 0 and floor == .)) | not) then error("invalid total_count")
            elif (.[0].total_count) as $tc | (all(.[]; .total_count == $tc) | not) then error("total_count mismatch across pages")
            elif ($raw | length) != .[0].total_count then error("incomplete pagination")
            elif any($raw[]; has("id")) and (
              (all($raw[]; (.id | type == "number" and . > 0 and floor == .)) | not)
              or ([$raw[].id] | unique | length) != .[0].total_count
            ) then error("invalid or duplicate job id across pages")
            else $raw
            end
          else
            $raw
          end
      end
    ' <<<"$raw" >"$dest" 2>/dev/null
  }

  latest="$(_ci_gh_api_retry "repos/{owner}/{repo}/actions/workflows/${workflow}/runs?head_sha=${evidence_sha}&event=pull_request&per_page=50" \
    --jq '[.workflow_runs[]] | sort_by(.created_at) | last | if . == null then "" else [(.status // ""), (.conclusion // "none"), ((.id // 0) | tostring), ((.run_attempt // "missing") | tostring)] | @tsv end')" || return 1
  [[ -n "$latest" ]] || return 1
  IFS=$'\t' read -r st concl rid attempt <<<"$latest"
  if [[ "$st" != completed || "$concl" != success || ! "$rid" =~ ^[1-9][0-9]*$ || ! "$attempt" =~ ^[1-9][0-9]*$ ]]; then
    echo "  · same-tree 候选 ${evidence_sha:0:12}:最新 pull_request 运行未全绿或缺少合法 run_attempt(${st:-none}/${concl:-none} attempt=${attempt:-missing}),拒绝复用" >&2
    return 1
  fi

  work="$(mktemp -d)" || return 1
  if [[ -n "${GH_REPO:-}" ]]; then
    gh run download "$rid" -R "$GH_REPO" -n ci-tested-tree -D "$work/a" >/dev/null 2>&1 || dl_rc=$?
  else
    (cd "$REPO_ROOT" && gh run download "$rid" -n ci-tested-tree -D "$work/a") >/dev/null 2>&1 || dl_rc=$?
  fi
  if [[ "$dl_rc" -ne 0 ]]; then
    rm -rf "$work"
    echo "  · same-tree 候选 ${evidence_sha:0:12}:运行 $rid 缺少 ci-tested-tree 产物,拒绝复用" >&2
    return 1
  fi
  tested="$(tr -d '[:space:]' <"$work/a/tree" 2>/dev/null || true)"
  coverage="$(tr -d '[:space:]' <"$work/a/coverage" 2>/dev/null || true)"
  art_rid="$(tr -d '[:space:]' <"$work/a/run_id" 2>/dev/null || true)"
  art_attempt="$(tr -d '[:space:]' <"$work/a/run_attempt" 2>/dev/null || true)"

  if [[ "$tested" != "$target_tree" ]]; then
    rm -rf "$work"
    echo "  · same-tree 候选 ${evidence_sha:0:12}:运行 $rid 被测 tree=${tested:-?} ≠ 目标 tree=$target_tree,拒绝复用" >&2
    return 1
  fi
  if [[ "$coverage" != "full" ]]; then
    rm -rf "$work"
    echo "  · same-tree 候选 ${evidence_sha:0:12}:运行 $rid 为裁剪运行(coverage=${coverage:-missing}),拒绝复用" >&2
    return 1
  fi
  if [[ -z "$art_rid" || "$art_rid" != "$rid" ]]; then
    rm -rf "$work"
    echo "  · same-tree 候选 ${evidence_sha:0:12}:ci-tested-tree run_id=${art_rid:-missing} ≠ $rid,拒绝复用" >&2
    return 1
  fi
  if [[ ! "$art_attempt" =~ ^[1-9][0-9]*$ ]]; then
    rm -rf "$work"
    echo "  · same-tree 候选 ${evidence_sha:0:12}:ci-tested-tree run_attempt=${art_attempt:-missing} 非法或缺失,拒绝复用" >&2
    return 1
  fi
  if [[ "$art_attempt" != "$attempt" ]]; then
    if (( art_attempt > attempt )); then
      rm -rf "$work"
      echo "  · same-tree 候选 ${evidence_sha:0:12}:ci-tested-tree run_attempt=$art_attempt > $attempt,拒绝复用" >&2
      return 1
    fi
    if ! _same_tree_fetch_jobs_json "repos/{owner}/{repo}/actions/runs/${rid}/jobs?per_page=100" "$work/latest-jobs.json"; then
      rm -rf "$work"
      echo "  · same-tree 候选 ${evidence_sha:0:12}:ci-tested-tree run_attempt=$art_attempt < $attempt 且无法核验 runs/$rid/jobs 分页完整性,拒绝复用" >&2
      return 1
    fi
    if _same_tree_fetch_jobs_json "repos/{owner}/{repo}/actions/runs/${rid}/attempts/${art_attempt}/jobs?per_page=100" "$work/art-jobs.json"; then
      has_art_jobs="true"
    else
      printf '[]\n' >"$work/art-jobs.json"
      has_art_jobs="false"
    fi
    rerun_jobs_ok="$(jq -n -r \
      --arg art_att "$art_attempt" \
      --arg run_att "$attempt" \
      --arg has_art "$has_art_jobs" \
      --slurpfile latest_wrap "$work/latest-jobs.json" \
      --slurpfile art_wrap "$work/art-jobs.json" '
        ($latest_wrap[0] // []) as $jobs
        | ($art_wrap[0] // []) as $art_jobs
        | ([$jobs[] | select(.name == "tested-tree")]) as $cur_tt_all
        | ($jobs | type == "array" and length > 0)
        and ($cur_tt_all | length == 1)
        and ($cur_tt_all[0] as $cur_tt |
          $cur_tt.status == "completed"
          and $cur_tt.conclusion == "success"
          and (
            if $has_art == "true" then
              ($art_jobs | type == "array" and length > 0)
              and ([$art_jobs[] | select(.name == "tested-tree")] as $art_tt_all |
                ($art_tt_all | length == 1)
                and ($art_tt_all[0] as $art_tt |
                  $art_tt.status == "completed"
                  and $art_tt.conclusion == "success"
                  and ((($art_tt.run_attempt // "") | tostring) == $art_att)
                  and ($art_tt.started_at | type == "string" and length > 0)
                  and ($art_tt.completed_at | type == "string" and length > 0)
                  and (
                    ((($cur_tt.run_attempt // "") | tostring) == $art_att)
                    or ((($cur_tt.run_attempt // "") | tostring) == $run_att)
                  )
                  and $cur_tt.started_at == $art_tt.started_at
                  and $cur_tt.completed_at == $art_tt.completed_at
                )
              )
            else
              ((($cur_tt.run_attempt // "") | tostring) == $art_att)
            end
          )
        )
        and ([$jobs[] | select(.name != "same-tree-evidence" and .name != "tested-tree")] | length > 0)
        and ([$jobs[] | select(.name != "same-tree-evidence") | select(.status != "completed" or (.conclusion != "success" and .conclusion != "neutral"))] | length == 0)
      ' 2>/dev/null || echo false)"
    if [[ "$rerun_jobs_ok" != "true" ]]; then
      rm -rf "$work"
      echo "  · same-tree 候选 ${evidence_sha:0:12}:ci-tested-tree run_attempt=$art_attempt < $attempt 且无法核验 rerun --failed tested-tree 与全部非 skip job 绿态,拒绝复用" >&2
      return 1
    fi
  fi

  if ! _same_tree_fetch_jobs_json "repos/{owner}/{repo}/actions/runs/${rid}/attempts/${attempt}/jobs" "$work/attempt-jobs.json"; then
    rm -rf "$work"
    return 1
  fi
  while IFS= read -r ctx; do
    [[ -n "$ctx" ]] || continue
    ctx_status="$(jq -r --arg n "$ctx" '
      [.[] | select(.name == $n)] as $matches
      | if ($matches | length) == 0 then "MISSING"
        elif any($matches[]; .status != "completed" or (.conclusion != "success" and .conclusion != "neutral")) then
          ($matches[] | select(.status != "completed" or (.conclusion != "success" and .conclusion != "neutral")) | "BAD\t\(.status // "")\t\(.conclusion // "")")
        else "OK"
        end
    ' "$work/attempt-jobs.json" 2>/dev/null | head -n 1)"
    if [[ "$ctx_status" == "MISSING" || -z "$ctx_status" ]]; then
      rm -rf "$work"
      echo "  · same-tree 候选 ${evidence_sha:0:12}:运行 $rid(attempt=$attempt) 缺失必需 job '$ctx',拒绝复用" >&2
      return 1
    fi
    if [[ "$ctx_status" != "OK" ]]; then
      IFS=$'\t' read -r _ jst jconcl <<<"$ctx_status"
      rm -rf "$work"
      echo "  · same-tree 候选 ${evidence_sha:0:12}:运行 $rid(attempt=$attempt) 必需 job '$ctx' 状态异常(${jst}/${jconcl}),拒绝复用" >&2
      return 1
    fi
  done <<<"$required_contexts"
  rm -rf "$work"
  return 0
}

# OCV5-962 (B4): Verify donor's strong .complete seal (physical boundary under RELEASES_ROOT,
# root:root ownership/mode, schema v2, metadataSha256, AND full-tree artifactSha256 covering
# .web-dist-provenance.json and packages/web-react/dist) before trusting sidecar provenance.
commercial_verify_web_dist_donor_strong_seal() { # <donor-release-dir>
  local donor="$1" probe kind
  [[ -n "$donor" ]] || return 1
  declare -F release_marker_probe >/dev/null 2>&1 || return 1
  probe="$(release_marker_probe "$donor" 2>/dev/null)" || return 1
  IFS=$'\t' read -r kind _ <<<"$probe"
  [[ "$kind" == "strong" ]]
}

# OCV5-962 (B4): Non-`--with-dist` inheritance propagates the donor's TRUE webDistSourceCommit
# and webDistTreeSha256 (ONLY after verifying the donor's strong .complete seal AND live dist
# bytes), NEVER substituting the new release's sourceCommit or trusting unsealed provenance.
commercial_propagate_inherited_web_dist_provenance() { # <cur-release> <staging>
  local cur="$1" staging="$2"
  [[ -n "$cur" && -n "$staging" ]] || return 0
  if ! commercial_verify_web_dist_donor_strong_seal "$cur"; then
    ssh "$KL_HOST" "rm -f -- $(printf '%q' "$staging/packages/web-react/.web-dist-provenance.json")" 2>/dev/null || true
    return 0
  fi
  ssh "$KL_HOST" "python3 - $(printf '%q ' "$cur" "$staging")" <<'PY' || true
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

cur, staging = sys.argv[1:3]
src_prov = Path(cur) / "packages" / "web-react" / ".web-dist-provenance.json"
dst_web = Path(staging) / "packages" / "web-react"
dst_dist = dst_web / "dist"
dst_prov = dst_web / ".web-dist-provenance.json"

def drop_dst_prov() -> None:
    try:
        if dst_prov.exists() or dst_prov.is_symlink():
            dst_prov.unlink()
    except OSError:
        pass

if src_prov.is_symlink() or not src_prov.is_file() or not dst_dist.is_dir() or dst_dist.is_symlink():
    drop_dst_prov()
    raise SystemExit(0)

try:
    doc = json.loads(src_prov.read_text(encoding="utf-8"))
except Exception:
    drop_dst_prov()
    raise SystemExit(0)

sha40 = re.compile(r"^[0-9a-f]{40}$")
sha64 = re.compile(r"^[0-9a-f]{64}$")
if (
    not isinstance(doc, dict)
    or doc.get("schema") != "oc.v5.commercial.web-dist-provenance/1"
    or doc.get("viteTaskboardEnabled") != "1"
    or not isinstance(doc.get("webDistSourceCommit"), str)
    or not sha40.fullmatch(doc["webDistSourceCommit"])
    or not isinstance(doc.get("webDistTreeSha256"), str)
    or not sha64.fullmatch(doc["webDistTreeSha256"])
):
    drop_dst_prov()
    raise SystemExit(0)

entries = []
has_index = False
for dirpath, dirnames, filenames in os.walk(dst_dist, followlinks=False):
    dirnames.sort()
    filenames.sort()
    dp = Path(dirpath)
    for d in dirnames:
        if (dp / d).is_symlink():
            drop_dst_prov()
            raise SystemExit(0)
    for fn in filenames:
        fp = dp / fn
        st = fp.lstat()
        if not stat.S_ISREG(st.st_mode):
            drop_dst_prov()
            raise SystemExit(0)
        rel = fp.relative_to(dst_dist).as_posix()
        if rel == "index.html":
            has_index = True
        fh = hashlib.sha256()
        with open(fp, "rb") as handle:
            while chunk := handle.read(1048576):
                fh.update(chunk)
        entries.append((rel, format(stat.S_IMODE(st.st_mode), "o"), st.st_size, fh.hexdigest()))

if not has_index or not entries:
    drop_dst_prov()
    raise SystemExit(0)

entries.sort(key=lambda r: r[0])
h = hashlib.sha256()
for rel, mode, size, digest in entries:
    h.update(f"{rel}\0{mode}\0{size}\0{digest}\n".encode("utf-8"))
if h.hexdigest() != doc["webDistTreeSha256"]:
    drop_dst_prov()
    raise SystemExit(0)

out_doc = {
    "schema": "oc.v5.commercial.web-dist-provenance/1",
    "webDistSourceCommit": doc["webDistSourceCommit"],
    "webDistTreeSha256": doc["webDistTreeSha256"],
    "viteTaskboardEnabled": "1",
    "origin": "inherited",
}
raw = (json.dumps(out_doc, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
fd, tmp_name = tempfile.mkstemp(prefix=".web-dist-prov.tmp-", dir=str(dst_web))
try:
    with os.fdopen(fd, "wb") as out:
        out.write(raw)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(tmp_name, 0o644)
    os.replace(tmp_name, dst_prov)
except BaseException:
    try:
        os.unlink(tmp_name)
    except OSError:
        pass
    raise
PY
}

# OCV5-962 (B4): Verify donor's strong .complete seal (artifactSha256 + physical boundary) FIRST,
# then verify donor's full-tree web dist SHA-256 against its .web-dist-provenance.json,
# cp -al into staging, re-verify actual copied bytes, and write staging provenance preserving
# the donor's true webDistSourceCommit + webDistTreeSha256.
commercial_verify_and_copy_web_dist() { # <donor> <staging> <expected_web_sha>
  local donor="$1" staging="$2" expected_sha="$3"
  [[ -n "$donor" && -n "$staging" && "$expected_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  commercial_verify_web_dist_donor_strong_seal "$donor" || return 1
  ssh "$KL_HOST" "python3 - $(printf '%q ' "$donor" "$staging" "$expected_sha")" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

donor, staging, expected_sha = sys.argv[1:4]
donor_web = Path(donor) / "packages" / "web-react"
donor_dist = donor_web / "dist"
donor_prov = donor_web / ".web-dist-provenance.json"
staging_web = Path(staging) / "packages" / "web-react"
staging_dist = staging_web / "dist"
staging_prov = staging_web / ".web-dist-provenance.json"

sha64 = re.compile(r"^[0-9a-f]{64}$")
if donor_prov.is_symlink() or not donor_prov.is_file() or donor_dist.is_symlink() or not donor_dist.is_dir():
    raise SystemExit("donor missing trusted web dist provenance or dist dir")

doc = json.loads(donor_prov.read_text(encoding="utf-8"))
if (
    not isinstance(doc, dict)
    or doc.get("schema") != "oc.v5.commercial.web-dist-provenance/1"
    or doc.get("viteTaskboardEnabled") != "1"
    or doc.get("webDistSourceCommit") != expected_sha
    or not isinstance(doc.get("webDistTreeSha256"), str)
    or not sha64.fullmatch(doc["webDistTreeSha256"])
):
    raise SystemExit("donor web dist provenance schema/commit/digest invalid")
want_tree = doc["webDistTreeSha256"]

def hash_dist_tree(root: Path) -> str:
    entries = []
    has_index = False
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        dp = Path(dirpath)
        for d in dirnames:
            if (dp / d).is_symlink():
                raise SystemExit(f"symlink dir in dist rejected: {dp / d}")
        for fn in filenames:
            fp = dp / fn
            st = fp.lstat()
            if not stat.S_ISREG(st.st_mode):
                raise SystemExit(f"non-regular file in dist rejected: {fp}")
            rel = fp.relative_to(root).as_posix()
            if rel == "index.html":
                has_index = True
            fh = hashlib.sha256()
            with open(fp, "rb") as handle:
                while chunk := handle.read(1048576):
                    fh.update(chunk)
            entries.append((rel, format(stat.S_IMODE(st.st_mode), "o"), st.st_size, fh.hexdigest()))
    if not has_index or not entries:
        raise SystemExit("dist missing index.html or empty")
    entries.sort(key=lambda r: r[0])
    h = hashlib.sha256()
    for rel, mode, size, digest in entries:
        h.update(f"{rel}\0{mode}\0{size}\0{digest}\n".encode("utf-8"))
    return h.hexdigest()

if hash_dist_tree(donor_dist) != want_tree:
    raise SystemExit("donor dist full-tree digest mismatch")

staging_web.mkdir(parents=True, exist_ok=True)
if staging_dist.exists() or staging_dist.is_symlink():
    shutil.rmtree(staging_dist)
cp_rc = subprocess.run(["cp", "-al", str(donor_dist), str(staging_dist)], check=False).returncode
if cp_rc != 0:
    raise SystemExit("cp -al dist failed")

if hash_dist_tree(staging_dist) != want_tree:
    shutil.rmtree(staging_dist, ignore_errors=True)
    raise SystemExit("copied staging dist full-tree digest mismatch")

out_doc = {
    "schema": "oc.v5.commercial.web-dist-provenance/1",
    "webDistSourceCommit": expected_sha,
    "webDistTreeSha256": want_tree,
    "viteTaskboardEnabled": "1",
    "origin": "reused",
}
raw = (json.dumps(out_doc, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
fd, tmp_name = tempfile.mkstemp(prefix=".web-dist-prov.tmp-", dir=str(staging_web))
try:
    with os.fdopen(fd, "wb") as out:
        out.write(raw)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(tmp_name, 0o644)
    os.replace(tmp_name, staging_prov)
except BaseException:
    try:
        os.unlink(tmp_name)
    except OSError:
        pass
    raise
PY
}

# OCV5-962 (B4): List up to <limit> (default 6) recent strong-sealed historical web-dist release
# donors (sorted by mtime desc) under <releases_root>, excluding <exclude_cur>.
# Pre-filters for strong .complete schema (schemaVersion + artifactSha256 + metadataSha256) AND
# trusted .web-dist-provenance.json; caller still runs full release_marker_probe before copying.
commercial_list_web_dist_fallback_donors() { # <releases_root> <exclude_cur> <limit>
  local releases_root="$1" exclude_cur="${2:-}" limit="${3:-6}" schema="${RELEASE_COMPLETE_SCHEMA_VERSION:-2}"
  [[ -n "$releases_root" ]] || return 0
  ssh "$KL_HOST" "python3 - $(printf '%q ' "$releases_root" "$exclude_cur" "$limit" "$schema")" <<'PY' 2>/dev/null || true
import json
from pathlib import Path
import re
import sys

root_raw, exclude_cur, limit_raw, schema_raw = sys.argv[1:5]
limit = max(1, int(limit_raw)) if limit_raw.isdigit() else 6
schema_want = int(schema_raw) if schema_raw.isdigit() else 2
sha40 = re.compile(r"^[0-9a-f]{40}$")
sha64 = re.compile(r"^[0-9a-f]{64}$")
root = Path(root_raw)
if not root.is_dir() or root.is_symlink():
    raise SystemExit(0)

cands = []
try:
    for entry in root.iterdir():
        if not entry.name.startswith("rel-") or entry.is_symlink() or not entry.is_dir():
            continue
        if exclude_cur and str(entry) == exclude_cur:
            continue
        marker = entry / ".complete"
        prov = entry / "packages" / "web-react" / ".web-dist-provenance.json"
        index_html = entry / "packages" / "web-react" / "dist" / "index.html"
        if marker.is_symlink() or not marker.is_file():
            continue
        if prov.is_symlink() or not prov.is_file():
            continue
        if index_html.is_symlink() or not index_html.is_file():
            continue
        try:
            mdoc = json.loads(marker.read_text(encoding="utf-8"))
            pdoc = json.loads(prov.read_text(encoding="utf-8"))
        except Exception:
            continue
        if (
            not isinstance(mdoc, dict)
            or mdoc.get("schemaVersion") != schema_want
            or not isinstance(mdoc.get("sourceCommit"), str)
            or not sha40.fullmatch(mdoc["sourceCommit"])
            or not isinstance(mdoc.get("metadataSha256"), str)
            or not sha64.fullmatch(mdoc["metadataSha256"])
            or not isinstance(mdoc.get("artifactSha256"), str)
            or not sha64.fullmatch(mdoc["artifactSha256"])
        ):
            continue
        if (
            not isinstance(pdoc, dict)
            or pdoc.get("schema") != "oc.v5.commercial.web-dist-provenance/1"
            or pdoc.get("viteTaskboardEnabled") != "1"
            or not isinstance(pdoc.get("webDistSourceCommit"), str)
            or not sha40.fullmatch(pdoc["webDistSourceCommit"])
            or not isinstance(pdoc.get("webDistTreeSha256"), str)
            or not sha64.fullmatch(pdoc["webDistTreeSha256"])
        ):
            continue
        try:
            mt = entry.stat().st_mtime_ns
        except OSError:
            continue
        cands.append((mt, entry.name, str(entry), pdoc["webDistSourceCommit"]))
except OSError:
    raise SystemExit(0)

cands.sort(key=lambda x: (x[0], x[1]), reverse=True)
for _mt, _name, full_path, web_src in cands[:limit]:
    sys.stdout.write(f"{full_path}\t{web_src}\n")
PY
}

# OCV5-962 (B6): Resolve the remote host Bun version via the exact same hotcfg_rmt channel
# and remote oc_hotcfg_resolve_bun_version() resolver used by oc_hotcfg_finalize_release.
# Never forwards controller-local OC_BUN_BIN and never passes empty trailing args over SSH.
commercial_resolve_remote_host_bun_version() {
  local ver
  ver="$(hotcfg_rmt oc_hotcfg_resolve_bun_version 2>/dev/null | tr -d '\r\n')" || return 1
  [[ -n "$ver" ]] || return 1
  printf '%s\n' "$ver"
}

# OCV5-962 (B6): Bind host Bun version into runtime inputDigest v4 algorithm.
RUNTIME_INPUT_DIGEST_V4_ALG="v4-rsync-excludes-bun"
commercial_runtime_digest_with_bun() { # <base_v3_digest> <bun_ver>
  local base="$1" bun_ver="$2"
  [[ "$base" =~ ^[0-9a-f]{64}$ && -n "$bun_ver" ]] || return 1
  printf 'alg:%s\nbase:%s\nbun:%s\n' "$RUNTIME_INPUT_DIGEST_V4_ALG" "$base" "$bun_ver" \
    | sha256sum | awk '{print $1}'
}

commercial_record_runtime_input_digest() { # <release-dir> <base-digest> <image-id> <source-sha> [bun-ver]
  local rel="$1" base_digest="$2" image_id="$3" sha="$4" bun_ver="${5:-}" v4_digest
  [[ -n "$bun_ver" ]] || bun_ver="$(ssh "$KL_HOST" "jq -er '.bunVersion | select(type==\"string\" and length>0)' '$rel/MANIFEST.json'" 2>/dev/null)" || return 1
  v4_digest="$(commercial_runtime_digest_with_bun "$base_digest" "$bun_ver")" || return 1
  ssh "$KL_HOST" "bash -s -- $(printf '%q ' "$rel" "$v4_digest" "$image_id" "$sha" "$bun_ver" "$RUNTIME_INPUT_DIGEST_V4_ALG")" <<'REMOTE'
set -Eeuo pipefail
rel="$1"; digest="$2"; image_id="$3"; sha="$4"; bun="$5"; alg="$6"
test -f "$rel/MANIFEST.json"
tmp="${rel}/MANIFEST.json.input.$$"
jq --arg d "$digest" --arg img "$image_id" --arg sha "$sha" --arg bun "$bun" --arg alg "$alg" '
  .inputDigest = $d | .inputDigestAlg = $alg
  | .inputDigestProvenance = {imageId:$img, sourceCommit:$sha, bunVersion:$bun, alg:$alg, reused:false}
' "$rel/MANIFEST.json" >"$tmp"
mv -f -- "$tmp" "$rel/MANIFEST.json"
REMOTE
}

# OCV5-962 (B5): Full runtime donor verification — full manifest content+mode hash check
# plus finalize-equivalent MCP CJS and CC5 bridge closure checks.
commercial_verify_runtime_donor_full() { # <release-dir>
  local cand="$1"
  hotcfg_rmt oc_hotcfg_verify_manifest_full "$cand" || return 1
  hotcfg_rmt oc_hotcfg_assert_runtime_mcp_cjs "$cand" || return 1
  hotcfg_rmt oc_hotcfg_assert_runtime_cc5_bridge "$cand" || return 1
  return 0
}

# OCV5-962 (B5/B6): List up to <limit> (default 6) recent historical runtime releases (sorted by
# mtime desc) under <hotcfg_root>, excluding <exclude_prev>, whose MANIFEST.json matches
# v4-rsync-excludes-bun inputDigest AND exact host bunVersion.
commercial_list_runtime_fallback_donors() { # <hotcfg_root> <exclude_prev> <limit> <want_digest> <want_bun_ver>
  local hotcfg_root="$1" exclude_prev="${2:-}" limit="${3:-6}" want_digest="$4" want_bun_ver="$5"
  [[ -n "$hotcfg_root" && "$want_digest" =~ ^[0-9a-f]{64}$ && -n "$want_bun_ver" ]] || return 0
  ssh "$KL_HOST" "python3 - $(printf '%q ' "$hotcfg_root" "$exclude_prev" "$limit" "$want_digest" "$want_bun_ver")" <<'PY' 2>/dev/null || true
import json
from pathlib import Path
import sys

root_raw, exclude_prev, limit_raw, want_digest, want_bun = sys.argv[1:6]
limit = max(1, int(limit_raw)) if limit_raw.isdigit() else 6
root = Path(root_raw)
if not root.is_dir() or root.is_symlink():
    raise SystemExit(0)

cands = []
try:
    for entry in root.iterdir():
        if not entry.name.startswith("rel-") or entry.is_symlink() or not entry.is_dir():
            continue
        if exclude_prev and str(entry) == exclude_prev:
            continue
        mf = entry / "MANIFEST.json"
        if mf.is_symlink() or not mf.is_file():
            continue
        try:
            mt = entry.stat().st_mtime_ns
        except OSError:
            continue
        cands.append((mt, entry.name, entry, mf))
except OSError:
    raise SystemExit(0)

cands.sort(key=lambda x: (x[0], x[1]), reverse=True)
for _mt, _name, entry, mf in cands[:limit]:
    try:
        doc = json.loads(mf.read_text(encoding="utf-8"))
    except Exception:
        continue
    prov = doc.get("inputDigestProvenance") if isinstance(doc, dict) else None
    if (
        isinstance(doc, dict)
        and doc.get("inputDigestAlg") == "v4-rsync-excludes-bun"
        and doc.get("inputDigest") == want_digest
        and doc.get("bunVersion") == want_bun
        and isinstance(prov, dict)
        and prov.get("bunVersion") == want_bun
    ):
        sys.stdout.write(f"{entry}\n")
PY
}
