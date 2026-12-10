#!/usr/bin/env bash
# gh-pr-merge-guard.sh — Host physical `gh pr merge` wrapper for pre-merge DDL audit (OCV5-1193).
#
# Installed at /usr/local/bin/gh on active single-trunk-dogfood hosts (wrapping /usr/bin/gh).
#
# Guarantees:
#   1. Anti-recursion guard: fails closed if REAL_GH resolves to this wrapper script itself.
#   2. Zero-overhead passthrough: any `gh` invocation other than `gh pr merge` (or carrying
#      `-h` / `--help` / `--version` / `--disable-auto`) immediately `exec`s REAL_GH in pure bash.
#   3. Single-trunk dogfood scope: inspects `${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}/control/single-trunk-dogfood.json`
#      (enabled==true, matching non-blacklisted hostname, valid trunkBranch). Inactive hosts
#      passthrough immediately unless `OC_GH_MERGE_GUARD_FORCE=1`.
#   4. Fail-closed PR metadata inspection via `"$REAL_GH" pr view ... --json number,baseRefName,headRefName,headRefOid,files`.
#   5. Non-trunk PRs or PRs without auto-executed `migrations/*.sql` passthrough immediately.
#   6. Trunk PRs touching `migrations/*.sql` fetch `headRefOid` & `origin/$baseRefName` read-only
#      and enforce `oc-governor premerge-ddl-audit` BEFORE `gh pr merge` can execute.
set -Eeuo pipefail

REAL_GH="${OC_REAL_GH_BIN:-/usr/bin/gh}"

if [[ ! -x "$REAL_GH" || -d "$REAL_GH" ]]; then
  printf '✗ [gh-pr-merge-guard] REAL_GH binary not found or not executable: %s\n' "$REAL_GH" >&2
  exit 127
fi

_self_real="$(readlink -f -- "${BASH_SOURCE[0]:-$0}" 2>/dev/null || true)"
_gh_real="$(readlink -f -- "$REAL_GH" 2>/dev/null || true)"
if [[ -n "$_self_real" && -n "$_gh_real" && "$_self_real" == "$_gh_real" ]]; then
  printf '✗ [gh-pr-merge-guard] recursive wrapper detected: REAL_GH (%s -> %s) resolves to gh-pr-merge-guard itself\n' "$REAL_GH" "$_gh_real" >&2
  exit 1
fi

# ── Pure-bash zero-overhead subcommand & flag parser ─────────────────────────
cmd1=""
cmd2=""
pr_sel=""
passthrough=0
after_dd=0
declare -a repo_args=()
argv=("$@")
argc=$#
idx=0

while (( idx < argc )); do
  arg="${argv[idx]}"
  if (( after_dd )); then
    if [[ -z "$cmd1" ]]; then
      cmd1="$arg"
    elif [[ -z "$cmd2" ]]; then
      cmd2="$arg"
    elif [[ -z "$pr_sel" ]]; then
      pr_sel="$arg"
    fi
    (( idx += 1 ))
    continue
  fi

  case "$arg" in
    --)
      after_dd=1
      (( idx += 1 ))
      continue
      ;;
    -h|--help|--version|--disable-auto)
      passthrough=1
      break
      ;;
    -R|--repo)
      if (( idx + 1 < argc )); then
        repo_args=(-R "${argv[idx + 1]}")
        (( idx += 2 ))
        continue
      else
        passthrough=1
        break
      fi
      ;;
    --repo=*)
      repo_args=(-R "${arg#--repo=}")
      (( idx += 1 ))
      continue
      ;;
    -R?*)
      repo_args=(-R "${arg#-R}")
      (( idx += 1 ))
      continue
      ;;
  esac

  if [[ -z "$cmd1" ]]; then
    if [[ "$arg" == -* ]]; then
      (( idx += 1 ))
      continue
    fi
    cmd1="$arg"
    if [[ "$cmd1" != "pr" ]]; then
      passthrough=1
      break
    fi
    (( idx += 1 ))
    continue
  fi

  if [[ -z "$cmd2" ]]; then
    if [[ "$arg" == -* ]]; then
      (( idx += 1 ))
      continue
    fi
    cmd2="$arg"
    if [[ "$cmd2" != "merge" ]]; then
      passthrough=1
      break
    fi
    (( idx += 1 ))
    continue
  fi

  case "$arg" in
    -b|--body|-F|--body-file|-t|--subject|--match-head-commit|-A|--author-email|-[smrad]*[bFtAR])
      (( idx += 2 ))
      continue
      ;;
    --body=*|--body-file=*|--subject=*|--match-head-commit=*|--author-email=*|-b?*|-F?*|-t?*|-A?*)
      (( idx += 1 ))
      continue
      ;;
    -*)
      (( idx += 1 ))
      continue
      ;;
    *)
      if [[ -z "$pr_sel" ]]; then
        pr_sel="$arg"
      fi
      (( idx += 1 ))
      continue
      ;;
  esac
done

if (( passthrough )) || [[ "$cmd1" != "pr" || "$cmd2" != "merge" ]]; then
  exec "$REAL_GH" "$@"
fi

if [[ -n "$pr_sel" && "$pr_sel" == -* ]]; then
  printf '✗ [gh-pr-merge-guard] invalid PR selector starting with "-": %s\n' "$pr_sel" >&2
  exit 2
fi

# ── Check single-trunk-dogfood activation on current host ────────────────────
GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
FORCE_GUARD="${OC_GH_MERGE_GUARD_FORCE:-0}"

_dogfood_info="$(
  OC_GOV_ROOT_RESOLVED="$GOV_ROOT" OC_GH_MERGE_GUARD_FORCE_VAL="$FORCE_GUARD" python3 - <<'PY'
import errno, json, os, socket, stat, sys

PROD_HOST_BLACKLIST = frozenset({"kl-mirror", "ser135234097086"})
MAX_CONFIG_BYTES = 65536

def emit(state: str, trunk: str = "", reason: str = ""):
    clean_trunk = trunk.replace("\r", "").replace("\n", "").strip()
    clean_reason = reason.replace("\r", " ").replace("\n", " ").strip()
    print(state)
    print(clean_trunk)
    print(clean_reason)
    sys.exit(0)

real_host = socket.gethostname()
if real_host in PROD_HOST_BLACKLIST:
    emit("inactive", "", "production host")

gov_root = os.environ.get("OC_GOV_ROOT_RESOLVED") or "/opt/openclaude/harness-gate"
if ".." in gov_root.replace("\\", "/").split("/"):
    emit("invalid_config", "", f"parent traversal '..' forbidden in GOV_ROOT: {gov_root}")
gov_abs = os.path.abspath(os.path.normpath(gov_root))
try:
    gov_real = os.path.realpath(gov_abs)
except Exception:
    gov_real = gov_abs

def _is_under_opt(p: str) -> bool:
    return p == "/opt/openclaude" or p.startswith("/opt/openclaude/")

in_opt = any(_is_under_opt(p) for p in (gov_root, gov_abs, gov_real))
skip_owner = (not in_opt) and (os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1")
test_host = os.environ.get("OC_GOVERNOR_TEST_HOSTNAME") if skip_owner else None
host_now = test_host.strip() if (isinstance(test_host, str) and test_host.strip()) else real_host
if host_now in PROD_HOST_BLACKLIST:
    emit("inactive", "", "production host")

dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
parts = [p for p in gov_abs.split("/") if p] + ["control"]
cur_fd = -1
file_fd = -1
state = "absent"
trunk_branch = ""
reason = ""

try:
    cur_fd = os.open("/", dir_flags)
    cur_path = ""
    for part in parts:
        cur_path = f"{cur_path}/{part}"
        try:
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                state = "absent"
                break
            emit("invalid_config", "", f"unsafe control directory component {cur_path}: {exc.strerror or exc.errno}")
        os.close(cur_fd)
        cur_fd = next_fd
        dst = os.fstat(cur_fd)
        if not stat.S_ISDIR(dst.st_mode):
            emit("invalid_config", "", f"non-directory control component: {cur_path}")
        if _is_under_opt(cur_path) and (dst.st_uid != 0 or (dst.st_mode & 0o022) != 0):
            emit("invalid_config", "", f"untrusted owner/mode on {cur_path}")
        elif (cur_path == gov_abs or cur_path == f"{gov_abs}/control") and (dst.st_mode & 0o002) != 0:
            emit("invalid_config", "", f"world-writable control directory: {cur_path}")
    else:
        try:
            file_fd = os.open("single-trunk-dogfood.json", file_flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                state = "absent"
            else:
                emit("invalid_config", "", f"unsafe single-trunk-dogfood.json: {exc.strerror or exc.errno}")
        if file_fd >= 0:
            fst = os.fstat(file_fd)
            if not stat.S_ISREG(fst.st_mode):
                emit("invalid_config", "", "single-trunk-dogfood.json is not a regular file")
            if (fst.st_mode & 0o002) != 0 or (in_opt and ((fst.st_mode & 0o022) != 0 or fst.st_uid != 0)):
                emit("invalid_config", "", "single-trunk-dogfood.json has untrusted owner or writable permissions")
            if fst.st_size > MAX_CONFIG_BYTES:
                emit("invalid_config", "", "single-trunk-dogfood.json exceeds size limit")
            raw = os.read(file_fd, MAX_CONFIG_BYTES + 1).decode("utf-8")
            doc = json.loads(raw)
            if not isinstance(doc, dict):
                emit("invalid_config", "", "single-trunk-dogfood.json must be a JSON object")
            sv = doc.get("schemaVersion", 1)
            if isinstance(sv, bool) or sv != 1:
                emit("invalid_config", "", "invalid schemaVersion in single-trunk-dogfood.json")
            enabled = doc.get("enabled")
            if not isinstance(enabled, bool):
                emit("invalid_config", "", "missing boolean enabled in single-trunk-dogfood.json")
            cfg_host = doc.get("host")
            tb = doc.get("trunkBranch")
            if not isinstance(cfg_host, str) or not cfg_host.strip() or not isinstance(tb, str) or not tb.strip():
                emit("invalid_config", "", "missing host or trunkBranch in single-trunk-dogfood.json")
            if not enabled or cfg_host.strip() != host_now or cfg_host.strip() in PROD_HOST_BLACKLIST:
                state = "inactive"
            else:
                state = "active"
                trunk_branch = tb.strip()
except SystemExit:
    raise
except Exception as exc:
    emit("invalid_config", "", f"corrupted single-trunk-dogfood.json: {exc}")
finally:
    if file_fd >= 0:
        try: os.close(file_fd)
        except OSError: pass
    if cur_fd >= 0:
        try: os.close(cur_fd)
        except OSError: pass

if state in ("absent", "inactive") and os.environ.get("OC_GH_MERGE_GUARD_FORCE_VAL") == "1":
    state = "active"
    trunk_branch = (
        (os.environ.get("OC_GH_MERGE_GUARD_TRUNK_BRANCH") or "").strip()
        or "feat/v5-aurora-rewrite"
    )

emit(state, trunk_branch, reason)
PY
)"

mapfile -t _df_fields <<<"$_dogfood_info"
_df_state="${_df_fields[0]:-invalid_config}"
_trunk_branch="${_df_fields[1]:-}"
_df_reason="${_df_fields[2]:-}"

if [[ "$_df_state" == "invalid_config" ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: invalid or tampered single-trunk-dogfood.json (%s)\n' \
    "${_df_reason:-invalid_config}" >&2
  exit 1
fi

if [[ "$_df_state" != "active" || -z "$_trunk_branch" ]]; then
  exec "$REAL_GH" "$@"
fi

# ── Inspect PR metadata via REAL_GH (fail-closed on any view error) ──────────
declare -a view_args=(pr view)
[[ -n "$pr_sel" ]] && view_args+=("$pr_sel")
(( ${#repo_args[@]} > 0 )) && view_args+=("${repo_args[@]}")
view_args+=(--json number,baseRefName,headRefName,headRefOid,files)

pr_view_err_file="$(mktemp "${TMPDIR:-/tmp}/oc-gh-merge-guard.XXXXXX")"
cleanup_tmp() { rm -f -- "$pr_view_err_file" 2>/dev/null || true; }
trap cleanup_tmp EXIT

set +e
pr_json="$("$REAL_GH" "${view_args[@]}" 2>"$pr_view_err_file")"
pr_rc=$?
set -e

if [[ "$pr_rc" -ne 0 || -z "${pr_json// /}" ]]; then
  pr_err="$(cat "$pr_view_err_file" 2>/dev/null || true)"
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to query PR metadata via "gh pr view" (rc=%d)%s\n' \
    "$pr_rc" "${pr_err:+: $pr_err}" >&2
  exit "${pr_rc:-1}"
fi

set +e
_pr_parsed="$(
  python3 - "$_trunk_branch" "$pr_json" <<'PY'
import json, re, sys

trunk_raw, pr_raw = sys.argv[1], sys.argv[2]

def norm_branch(b: str) -> str:
    return re.sub(r"^(?:refs/heads/|origin/)", "", (b or "").strip())

AUTO_MIGRATION_DIR_RE = re.compile(r"(?:^|/)migrations/", re.IGNORECASE)
NON_AUTO_SQL_DIR_RE = re.compile(r"(?:^|/)(?:rollbacks|manual|compensations|deferred|__tests__)/", re.IGNORECASE)
SQL_TEST_FILE_RE = re.compile(r"(?:\.test|\.spec)\.", re.IGNORECASE)
SHA40_RE = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)

def is_auto_sql(p: str) -> bool:
    s = (p or "").replace("\\", "/").lstrip("./").strip()
    while s.startswith("./"):
        s = s[2:]
    if not s:
        return False
    if NON_AUTO_SQL_DIR_RE.search(s) or SQL_TEST_FILE_RE.search(s):
        return False
    return bool(AUTO_MIGRATION_DIR_RE.search(s)) and s.lower().endswith(".sql")

try:
    doc = json.loads(pr_raw)
except Exception as exc:
    sys.stderr.write(f"invalid PR JSON from gh pr view: {exc}\n")
    sys.exit(2)

if not isinstance(doc, dict):
    sys.stderr.write("expected JSON object from gh pr view\n")
    sys.exit(2)

num = str(doc.get("number") or "?")
base_ref = norm_branch(str(doc.get("baseRefName") or ""))
head_ref = norm_branch(str(doc.get("headRefName") or "")) or "HEAD"
head_oid = str(doc.get("headRefOid") or "").strip().lower()
files_raw = doc.get("files")

if not base_ref or not isinstance(files_raw, list):
    sys.stderr.write("missing baseRefName or files list in gh pr view response\n")
    sys.exit(2)

trunk_norm = norm_branch(trunk_raw)
ddl_files = []
for item in files_raw:
    candidates = []
    if isinstance(item, str):
        candidates.append(item)
    elif isinstance(item, dict):
        for k in ("path", "previousPath", "previous_filename"):
            v = item.get(k)
            if isinstance(v, str) and v.strip():
                candidates.append(v.strip())
    for c in candidates:
        if is_auto_sql(c) and c not in ddl_files:
            ddl_files.append(c)

needs_audit = (base_ref == trunk_norm) and (len(ddl_files) > 0)
if needs_audit and not SHA40_RE.fullmatch(head_oid):
    sys.stderr.write(f"invalid or missing 40-hex headRefOid in gh pr view: {head_oid!r}\n")
    sys.exit(2)

vals = [
    "1" if needs_audit else "0",
    num.replace("\r", "").replace("\n", ""),
    base_ref.replace("\r", "").replace("\n", ""),
    head_ref.replace("\r", "").replace("\n", ""),
    head_oid.replace("\r", "").replace("\n", ""),
]
print("\n".join(vals))
PY
)"
_parse_rc=$?
set -e

if [[ "$_parse_rc" -ne 0 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: malformed PR metadata returned by gh pr view\n' >&2
  exit 1
fi

mapfile -t _pf <<<"$_pr_parsed"
_needs_audit="${_pf[0]:-0}"
pr_num="${_pf[1]:-?}"
baseRefName="${_pf[2]:-}"
headRefName="${_pf[3]:-HEAD}"
headRefOid="${_pf[4]:-}"

if [[ "$_needs_audit" != "1" ]]; then
  exec "$REAL_GH" "$@"
fi

# ── Locate read-only local git repository & fetch PR / trunk commit objects ──
REPO_DIR="${OC_DOGFOOD_REPO_ROOT:-/opt/openclaude/openclaude-v5-selfhost}"
if [[ ! -d "$REPO_DIR" ]] || ! git -C "$REPO_DIR" -c safe.directory='*' rev-parse --git-dir >/dev/null 2>&1; then
  REPO_DIR="$(git -c safe.directory='*' rev-parse --show-toplevel 2>/dev/null || true)"
fi

if [[ -z "$REPO_DIR" || ! -d "$REPO_DIR" ]] || ! git -C "$REPO_DIR" -c safe.directory='*' rev-parse --git-dir >/dev/null 2>&1; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to locate local git repository for PR #%s DDL audit (checked OC_DOGFOOD_REPO_ROOT=%s)\n' \
    "$pr_num" "${OC_DOGFOOD_REPO_ROOT:-/opt/openclaude/openclaude-v5-selfhost}" >&2
  exit 1
fi

set +e
git -C "$REPO_DIR" -c safe.directory='*' fetch -q origin "$headRefOid" "$baseRefName" 2>/dev/null
git -C "$REPO_DIR" -c safe.directory='*' fetch -q origin "+refs/heads/${baseRefName}:refs/remotes/origin/${baseRefName}" 2>/dev/null
if ! git -C "$REPO_DIR" -c safe.directory='*' cat-file -e "${headRefOid}^{commit}" 2>/dev/null; then
  git -C "$REPO_DIR" -c safe.directory='*' fetch -q origin "$headRefName" "+refs/heads/${baseRefName}:refs/remotes/origin/${baseRefName}" 2>/dev/null
fi
set -e

if ! git -C "$REPO_DIR" -c safe.directory='*' cat-file -e "${headRefOid}^{commit}" 2>/dev/null; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: commit %s for PR #%s could not be fetched from origin in %s\n' \
    "$headRefOid" "$pr_num" "$REPO_DIR" >&2
  exit 1
fi

base_sha="$(git -C "$REPO_DIR" -c safe.directory='*' rev-parse --verify "origin/${baseRefName}^{commit}" 2>/dev/null || true)"
if [[ ! "$base_sha" =~ ^[0-9a-f]{40}$ ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to resolve origin/%s commit in %s\n' "$baseRefName" "$REPO_DIR" >&2
  exit 1
fi

GOV_BIN="${OC_V5_GOVERNOR_BIN:-${GOV_ROOT}/bin/oc-governor}"
if [[ ! -x "$GOV_BIN" || -d "$GOV_BIN" ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: host governor binary missing or not executable: %s\n' "$GOV_BIN" >&2
  exit 1
fi

gov_err_file="$(mktemp "${TMPDIR:-/tmp}/oc-gh-merge-gov.XXXXXX")"
cleanup_all() {
  rm -f -- "$pr_view_err_file" "$gov_err_file" 2>/dev/null || true
}
trap cleanup_all EXIT

set +e
gov_out="$(
  OC_GOVERNOR_ROOT="$GOV_ROOT" "$GOV_BIN" premerge-ddl-audit \
    --branch "$headRefName" \
    --target-branch "$baseRefName" \
    --sha "$headRefOid" \
    --base-ref "$base_sha" \
    --repo-root "$REPO_DIR" 2>"$gov_err_file"
)"
gov_rc=$?
set -e

set +e
python3 - "$gov_rc" "$pr_num" "$headRefName" "$baseRefName" "$headRefOid" "$gov_out" "$gov_err_file" <<'PY'
import json, pathlib, sys

rc_s, pr_num, head_br, base_br, head_sha, out_raw, err_path = sys.argv[1:]
rc = int(rc_s)
err_raw = ""
try:
    err_raw = pathlib.Path(err_path).read_text(encoding="utf-8", errors="replace")
except Exception:
    pass

def last_json(text: str):
    if not text or not text.strip():
        return None
    for line in reversed(text.strip().splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                cand = json.loads(s)
                if isinstance(cand, dict):
                    return cand
            except Exception:
                pass
    return None

doc = last_json(out_raw)
if rc == 0 and isinstance(doc, dict) and doc.get("ok") is True:
    sys.exit(0)

eff_doc = doc if isinstance(doc, dict) else last_json(err_raw)
status = (eff_doc or {}).get("status") or "blocked"
code = (eff_doc or {}).get("code") or f"EXIT_{rc or 1}"
sys.stderr.write(
    f"✗ [gh-pr-merge-guard] BLOCKED merging PR #{pr_num} ({head_br} @ {head_sha[:12]} -> {base_br}): "
    f"pre-merge DDL automatic audit failed (status={status}, code={code})\n"
)
if isinstance(eff_doc, dict):
    if eff_doc.get("auditRound") is not None or eff_doc.get("maxAuditRounds") is not None:
        sys.stderr.write(
            f"  Audit Round   : {eff_doc.get('auditRound', '?')}/{eff_doc.get('maxAuditRounds', 2)}\n"
        )
    if eff_doc.get("convergenceId"):
        sys.stderr.write(f"  Convergence ID: {eff_doc['convergenceId']}\n")
    if eff_doc.get("summary"):
        sys.stderr.write(f"  Summary       : {eff_doc['summary']}\n")
    reason = eff_doc.get("reason") or eff_doc.get("message") or eff_doc.get("semanticReason")
    if reason:
        sys.stderr.write(f"  Reason        : {reason}\n")
    blockers = eff_doc.get("blockers")
    if isinstance(blockers, list) and blockers:
        sys.stderr.write(f"  Blockers ({len(blockers)}):\n")
        for idx, b in enumerate(blockers):
            if not isinstance(b, dict):
                continue
            bid = str(b.get("id") or f"B{idx + 1}").strip()
            bfile = str(b.get("file") or "<migration.sql>").strip()
            bissue = str(b.get("issue") or b.get("summary") or "unspecified DDL blocker").strip()
            bfix = str(b.get("fix") or b.get("remediation") or "resolve reported DDL risk").strip()
            sys.stderr.write(f"    [{bid}] {bfile}: {bissue} -> 修复要求: {bfix}\n")
elif err_raw.strip():
    sys.stderr.write(f"  Governor Output: {err_raw.strip()}\n")

sys.exit(21 if rc == 21 else 1)
PY
verify_rc=$?
set -e

if [[ "$verify_rc" -ne 0 ]]; then
  exit "$verify_rc"
fi

printf '✓ [gh-pr-merge-guard] PR #%s DDL pre-merge audit verified\n' "$pr_num" >&2
exec "$REAL_GH" "$@"
