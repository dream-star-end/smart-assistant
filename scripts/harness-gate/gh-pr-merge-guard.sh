#!/usr/bin/env bash
# gh-pr-merge-guard.sh — Host physical `gh pr merge` wrapper for pre-merge DDL audit (OCV5-1193).
#
# Installed at /usr/local/bin/gh on active single-trunk-dogfood hosts (wrapping /usr/bin/gh).
#
# Security & Correctness Guarantees (OCV5-1193 R2 hardened):
#   1. Installed-path lockdown: when executed from /usr/*, /bin/*, /sbin/*, or /opt/openclaude/*
#      (or OC_GH_MERGE_GUARD_SIMULATE_INSTALLED=1), pins REAL_GH=/usr/bin/gh,
#      GOV_ROOT=/opt/openclaude/harness-gate, GOV_BIN=/opt/openclaude/harness-gate/bin/oc-governor,
#      and REPO_DIR=/opt/openclaude/openclaude-v5-selfhost, ignoring caller env overrides.
#   2. Anti-recursion guard: fails closed if REAL_GH resolves to this wrapper script itself.
#   3. Full-argv pflag-compatible boolean parser: evaluates last-wins effective values across all
#      arguments (defeating `--help=false` / `--disable-auto=false` early-break smuggling).
#   4. Physical hard-lock (exit 21) on production hosts (`kl-mirror` / `ser135234097086`) and on
#      inactive/absent `single-trunk-dogfood.json` hosts whenever merging into a commercial trunk.
#   5. Server-side SHA lock & anti-TOCTOU: blocks `--auto` on protected trunk PRs, verifies any
#      user-supplied `--match-head-commit` matches `headRefOid`, and automatically injects
#      `--match-head-commit "$headRefOid"` on every merge execution (including non-SQL fast-pass).
#   6. Unpaginated local Git diff & repo identity binding: queries `url`, `baseRefOid`, `headRefOid`
#      (never relying on 100-file truncated `pr view --json files`), verifies origin repo slug,
#      fetches exact `baseRefOid` & `headRefOid`, computes `merge-base`, and inspects full
#      `git diff -z --name-status <merge_base>...<headRefOid>` before allowing merge.
set -Eeuo pipefail

_self_real="$(readlink -f -- "${BASH_SOURCE[0]:-$0}" 2>/dev/null || true)"
if [[ -z "$_self_real" ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to resolve wrapper realpath\n' >&2
  exit 1
fi

_is_system_installed=0
case "$_self_real" in
  /usr/*|/bin/*|/sbin/*|/opt/openclaude/*)
    _is_system_installed=1
    ;;
esac
if [[ "${OC_GH_MERGE_GUARD_SIMULATE_INSTALLED:-0}" == "1" ]]; then
  _is_system_installed=1
fi

if (( _is_system_installed == 1 )); then
  export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  REAL_GH="/usr/bin/gh"
  GOV_ROOT="/opt/openclaude/harness-gate"
  GOV_BIN="/opt/openclaude/harness-gate/bin/oc-governor"
  FIXED_REPO_DIR="/opt/openclaude/openclaude-v5-selfhost"
  FORCE_GUARD="0"
  unset OC_REAL_GH_BIN OC_GOVERNOR_ROOT OC_V5_GOVERNOR_BIN OC_DOGFOOD_REPO_ROOT \
    OC_GH_MERGE_GUARD_FORCE OC_GH_MERGE_GUARD_TRUNK_BRANCH \
    OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER OC_GOVERNOR_TEST_HOSTNAME \
    OC_GOVERNOR_AUDIT_CMD OC_GOVERNOR_AUDIT_BIN OC_V5_DISABLE_AGENT_AUTO_AUDIT \
    OC_V5_ENABLE_LLM_DDL_AUDIT OC_V5_ENABLE_LLM_AUTO_AUDIT \
    OC_GOVERNOR_NOW_ISO OC_EXPECTED_REPO_SLUG
else
  REAL_GH="${OC_REAL_GH_BIN:-/usr/bin/gh}"
  GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
  GOV_BIN="${OC_V5_GOVERNOR_BIN:-${GOV_ROOT}/bin/oc-governor}"
  FIXED_REPO_DIR=""
  FORCE_GUARD="${OC_GH_MERGE_GUARD_FORCE:-0}"
fi

if [[ ! -x "$REAL_GH" || -d "$REAL_GH" ]]; then
  printf '✗ [gh-pr-merge-guard] REAL_GH binary not found or not executable: %s\n' "$REAL_GH" >&2
  exit 127
fi

_gh_real="$(readlink -f -- "$REAL_GH" 2>/dev/null || true)"
if [[ -n "$_gh_real" && "$_self_real" == "$_gh_real" ]]; then
  printf '✗ [gh-pr-merge-guard] recursive wrapper detected: REAL_GH (%s -> %s) resolves to gh-pr-merge-guard itself\n' "$REAL_GH" "$_gh_real" >&2
  exit 1
fi

# ── Full-argv pflag-compatible subcommand & option parser ─────────────────────
_BOOL_OUT=-1
_parse_pflag_bool() {
  case "${1:-}" in
    true|TRUE|True|1|t|T) _BOOL_OUT=1 ;;
    false|FALSE|False|0|f|F) _BOOL_OUT=0 ;;
    *) _BOOL_OUT=-1 ;;
  esac
}

cmd1=""
cmd2=""
pr_sel=""
cli_repo_raw=""
declare -a repo_args=()
declare -a user_match_commits=()
has_match_head_commit=0

after_dd=0
dd_idx=-1
merge_before_dd=0

effective_help=0
effective_version=0
effective_disable_auto=0
effective_auto=0
eff_merge=0
eff_squash=0
eff_rebase=0
saw_malformed_bool=0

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
      dd_idx=$idx
      (( idx += 1 ))
      continue
      ;;
    --help)
      effective_help=1
      (( idx += 1 ))
      continue
      ;;
    --help=*)
      _parse_pflag_bool "${arg#--help=}"
      if (( _BOOL_OUT == 1 )); then
        effective_help=1
      elif (( _BOOL_OUT == 0 )); then
        effective_help=0
      else
        effective_help=0
        saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --version)
      effective_version=1
      (( idx += 1 ))
      continue
      ;;
    --version=*)
      _parse_pflag_bool "${arg#--version=}"
      if (( _BOOL_OUT == 1 )); then
        effective_version=1
      elif (( _BOOL_OUT == 0 )); then
        effective_version=0
      else
        effective_version=0
        saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --repo)
      if (( idx + 1 >= argc )); then
        printf '✗ [gh-pr-merge-guard] --repo requires an argument\n' >&2
        exit 2
      fi
      cli_repo_raw="${argv[idx + 1]}"
      repo_args=(-R "$cli_repo_raw")
      (( idx += 2 ))
      continue
      ;;
    --repo=*)
      cli_repo_raw="${arg#--repo=}"
      repo_args=(-R "$cli_repo_raw")
      (( idx += 1 ))
      continue
      ;;
  esac

  if [[ -z "$cmd1" ]]; then
    if [[ "$arg" == --* ]]; then
      (( idx += 1 ))
      continue
    fi
    if [[ "$arg" == -* && "$arg" != "-" ]]; then
      local_len=${#arg}
      k=1
      while (( k < local_len )); do
        ch="${arg:k:1}"
        case "$ch" in
          h)
            if (( k + 1 < local_len )) && [[ "${arg:k+1:1}" == "=" ]]; then
              _parse_pflag_bool "${arg:k+2}"
              if (( _BOOL_OUT == 1 )); then effective_help=1
              elif (( _BOOL_OUT == 0 )); then effective_help=0
              else effective_help=0; saw_malformed_bool=1
              fi
              break
            fi
            effective_help=1
            ;;
          R)
            if (( k + 1 < local_len )); then
              cli_repo_raw="${arg:k+1}"
              repo_args=(-R "$cli_repo_raw")
            else
              if (( idx + 1 >= argc )); then
                printf '✗ [gh-pr-merge-guard] -R requires an argument\n' >&2
                exit 2
              fi
              cli_repo_raw="${argv[idx + 1]}"
              repo_args=(-R "$cli_repo_raw")
              (( idx += 1 ))
            fi
            break
            ;;
        esac
        (( k += 1 ))
      done
      (( idx += 1 ))
      continue
    fi
    cmd1="$arg"
    if [[ "$cmd1" != "pr" ]]; then
      exec "$REAL_GH" "$@"
    fi
    (( idx += 1 ))
    continue
  fi

  if [[ -z "$cmd2" ]]; then
    if [[ "$arg" == --* ]]; then
      (( idx += 1 ))
      continue
    fi
    if [[ "$arg" == -* && "$arg" != "-" ]]; then
      local_len=${#arg}
      k=1
      while (( k < local_len )); do
        ch="${arg:k:1}"
        case "$ch" in
          h)
            if (( k + 1 < local_len )) && [[ "${arg:k+1:1}" == "=" ]]; then
              _parse_pflag_bool "${arg:k+2}"
              if (( _BOOL_OUT == 1 )); then effective_help=1
              elif (( _BOOL_OUT == 0 )); then effective_help=0
              else effective_help=0; saw_malformed_bool=1
              fi
              break
            fi
            effective_help=1
            ;;
          R)
            if (( k + 1 < local_len )); then
              cli_repo_raw="${arg:k+1}"
              repo_args=(-R "$cli_repo_raw")
            else
              if (( idx + 1 >= argc )); then
                printf '✗ [gh-pr-merge-guard] -R requires an argument\n' >&2
                exit 2
              fi
              cli_repo_raw="${argv[idx + 1]}"
              repo_args=(-R "$cli_repo_raw")
              (( idx += 1 ))
            fi
            break
            ;;
        esac
        (( k += 1 ))
      done
      (( idx += 1 ))
      continue
    fi
    cmd2="$arg"
    if [[ "$cmd2" != "merge" ]]; then
      exec "$REAL_GH" "$@"
    fi
    merge_before_dd=1
    (( idx += 1 ))
    continue
  fi

  case "$arg" in
    --disable-auto)
      effective_disable_auto=1
      (( idx += 1 ))
      continue
      ;;
    --disable-auto=*)
      _parse_pflag_bool "${arg#--disable-auto=}"
      if (( _BOOL_OUT == 1 )); then
        effective_disable_auto=1
      elif (( _BOOL_OUT == 0 )); then
        effective_disable_auto=0
      else
        effective_disable_auto=0
        saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --auto)
      effective_auto=1
      (( idx += 1 ))
      continue
      ;;
    --auto=*)
      _parse_pflag_bool "${arg#--auto=}"
      if (( _BOOL_OUT == 0 )); then
        effective_auto=0
      else
        effective_auto=1
        (( _BOOL_OUT < 0 )) && saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --merge)
      eff_merge=1
      (( idx += 1 ))
      continue
      ;;
    --merge=*)
      _parse_pflag_bool "${arg#--merge=}"
      if (( _BOOL_OUT == 0 )); then
        eff_merge=0
      else
        eff_merge=1
        (( _BOOL_OUT < 0 )) && saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --squash)
      eff_squash=1
      (( idx += 1 ))
      continue
      ;;
    --squash=*)
      _parse_pflag_bool "${arg#--squash=}"
      if (( _BOOL_OUT == 0 )); then
        eff_squash=0
      else
        eff_squash=1
        (( _BOOL_OUT < 0 )) && saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --rebase)
      eff_rebase=1
      (( idx += 1 ))
      continue
      ;;
    --rebase=*)
      _parse_pflag_bool "${arg#--rebase=}"
      if (( _BOOL_OUT == 0 )); then
        eff_rebase=0
      else
        eff_rebase=1
        (( _BOOL_OUT < 0 )) && saw_malformed_bool=1
      fi
      (( idx += 1 ))
      continue
      ;;
    --match-head-commit)
      if (( idx + 1 >= argc )); then
        printf '✗ [gh-pr-merge-guard] --match-head-commit requires a commit SHA\n' >&2
        exit 2
      fi
      has_match_head_commit=1
      user_match_commits+=("${argv[idx + 1]}")
      (( idx += 2 ))
      continue
      ;;
    --match-head-commit=*)
      has_match_head_commit=1
      user_match_commits+=("${arg#--match-head-commit=}")
      (( idx += 1 ))
      continue
      ;;
    --body|--body-file|--subject|--author-email)
      if (( idx + 1 >= argc )); then
        printf '✗ [gh-pr-merge-guard] %s requires an argument\n' "$arg" >&2
        exit 2
      fi
      (( idx += 2 ))
      continue
      ;;
    --body=*|--body-file=*|--subject=*|--author-email=*)
      (( idx += 1 ))
      continue
      ;;
    --*)
      (( idx += 1 ))
      continue
      ;;
    -*)
      if [[ "$arg" == "-" ]]; then
        if [[ -z "$pr_sel" ]]; then
          pr_sel="$arg"
        fi
        (( idx += 1 ))
        continue
      fi
      local_len=${#arg}
      k=1
      while (( k < local_len )); do
        ch="${arg:k:1}"
        case "$ch" in
          h)
            if (( k + 1 < local_len )) && [[ "${arg:k+1:1}" == "=" ]]; then
              _parse_pflag_bool "${arg:k+2}"
              if (( _BOOL_OUT == 1 )); then effective_help=1
              elif (( _BOOL_OUT == 0 )); then effective_help=0
              else effective_help=0; saw_malformed_bool=1
              fi
              break
            fi
            effective_help=1
            ;;
          m) eff_merge=1 ;;
          s) eff_squash=1 ;;
          r) eff_rebase=1 ;;
          R)
            if (( k + 1 < local_len )); then
              cli_repo_raw="${arg:k+1}"
              repo_args=(-R "$cli_repo_raw")
            else
              if (( idx + 1 >= argc )); then
                printf '✗ [gh-pr-merge-guard] -R requires an argument\n' >&2
                exit 2
              fi
              cli_repo_raw="${argv[idx + 1]}"
              repo_args=(-R "$cli_repo_raw")
              (( idx += 1 ))
            fi
            break
            ;;
          b|F|t|A)
            if (( k + 1 >= local_len )); then
              if (( idx + 1 >= argc )); then
                printf '✗ [gh-pr-merge-guard] -%s requires an argument\n' "$ch" >&2
                exit 2
              fi
              (( idx += 1 ))
            fi
            break
            ;;
        esac
        (( k += 1 ))
      done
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

saw_merge_strategy=0
if (( eff_merge == 1 || eff_squash == 1 || eff_rebase == 1 )); then
  saw_merge_strategy=1
fi

if [[ -z "$cmd1" ]] && (( effective_version == 1 && saw_malformed_bool == 0 )); then
  exec "$REAL_GH" "$@"
fi

if (( effective_help == 1 && saw_malformed_bool == 0 )); then
  exec "$REAL_GH" "$@"
fi

if [[ "$cmd1" != "pr" || "$cmd2" != "merge" ]]; then
  exec "$REAL_GH" "$@"
fi

if (( merge_before_dd == 0 )); then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: "--" before "pr merge" subcommand is forbidden\n' >&2
  exit 2
fi

if (( effective_disable_auto == 1 && effective_auto == 0 && saw_merge_strategy == 0 && has_match_head_commit == 0 && saw_malformed_bool == 0 )); then
  exec "$REAL_GH" "$@"
fi

if [[ -n "$pr_sel" && "$pr_sel" == -* ]]; then
  printf '✗ [gh-pr-merge-guard] invalid PR selector starting with "-": %s\n' "$pr_sel" >&2
  exit 2
fi

unset pr_view_err_file gov_err_file
declare -a _owned_tmp_files=()
_cleanup_owned_tmp_files() {
  if (( ${#_owned_tmp_files[@]} > 0 )); then
    rm -f -- "${_owned_tmp_files[@]}" 2>/dev/null || true
    _owned_tmp_files=()
  fi
}

_exec_locked_merge() {
  local locked_sha="$1"
  local allow_no_inject="${2:-0}"
  _cleanup_owned_tmp_files
  if (( has_match_head_commit == 1 || allow_no_inject == 1 )); then
    exec "$REAL_GH" "${argv[@]}"
  fi
  local -a final_argv=()
  if (( dd_idx >= 0 )); then
    final_argv=("${argv[@]:0:dd_idx}" --match-head-commit "$locked_sha" "${argv[@]:dd_idx}")
  else
    final_argv=("${argv[@]}" --match-head-commit "$locked_sha")
  fi
  exec "$REAL_GH" "${final_argv[@]}"
}

# ── Check production host blacklist & single-trunk-dogfood state ──────────────
_dogfood_info="$(
  OC_GOV_ROOT_RESOLVED="$GOV_ROOT" \
  OC_GH_MERGE_GUARD_FORCE_VAL="$FORCE_GUARD" \
  OC_GH_MERGE_GUARD_LOCKED="$_is_system_installed" \
  python3 - <<'PY'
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
    emit("prod_blocked", "", f"real hostname {real_host} is in production blacklist")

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

locked = os.environ.get("OC_GH_MERGE_GUARD_LOCKED") == "1"
in_opt = locked or any(_is_under_opt(p) for p in (gov_root, gov_abs, gov_real))
skip_owner = (not in_opt) and (os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1")
test_host = os.environ.get("OC_GOVERNOR_TEST_HOSTNAME") if skip_owner else None
host_now = test_host.strip() if (isinstance(test_host, str) and test_host.strip()) else real_host
if host_now in PROD_HOST_BLACKLIST:
    emit("prod_blocked", "", f"effective hostname {host_now} is in production blacklist")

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
                reason = f"missing {cur_path}"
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
                reason = "single-trunk-dogfood.json absent"
            else:
                emit("invalid_config", "", f"unsafe single-trunk-dogfood.json: {exc.strerror or exc.errno}")
        if file_fd >= 0:
            fst = os.fstat(file_fd)
            if not stat.S_ISREG(fst.st_mode):
                emit("invalid_config", "", "single-trunk-dogfood.json is not a regular file")
            if (fst.st_mode & 0o002) != 0 or (_is_under_opt(gov_abs) and ((fst.st_mode & 0o022) != 0 or fst.st_uid != 0)):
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
            if not enabled:
                state = "inactive"
                reason = "single-trunk dogfood enabled=false"
            elif cfg_host.strip() in PROD_HOST_BLACKLIST or cfg_host.strip() != host_now:
                state = "inactive"
                reason = f"configured host {cfg_host.strip()!r} != current host {host_now!r}"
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

if (not locked) and state in ("absent", "inactive") and os.environ.get("OC_GH_MERGE_GUARD_FORCE_VAL") == "1":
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

if [[ "$_df_state" == "prod_blocked" ]]; then
  printf '✗ [gh-pr-merge-guard] COMMERCIAL_BRANCH_HARD_LOCK: production host is permanently hard-locked (%s)\n' \
    "${_df_reason:-production blacklist}" >&2
  exit 21
fi

if [[ "$_df_state" == "invalid_config" ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: invalid or tampered single-trunk-dogfood.json (%s)\n' \
    "${_df_reason:-invalid_config}" >&2
  exit 1
fi

# ── Inspect PR metadata via REAL_GH (fail-closed on any view error) ──────────
declare -a view_base_args=(pr view)
[[ -n "$pr_sel" ]] && view_base_args+=("$pr_sel")
(( ${#repo_args[@]} > 0 )) && view_base_args+=("${repo_args[@]}")

pr_view_err_file="$(mktemp "${TMPDIR:-/tmp}/oc-gh-merge-guard.XXXXXX")"
_owned_tmp_files+=("$pr_view_err_file")
trap _cleanup_owned_tmp_files EXIT

set +e
pr_json="$("$REAL_GH" "${view_base_args[@]}" --json number,url,baseRefName,baseRefOid,headRefName,headRefOid,isMergeQueueEnabled 2>"$pr_view_err_file")"
pr_rc=$?
if [[ "$pr_rc" -ne 0 ]] && grep -Eq '^Unknown JSON field: "(baseRefOid|isMergeQueueEnabled)"$' "$pr_view_err_file" 2>/dev/null; then
  # Compatibility path for older gh CLIs (e.g. Ubuntu gh 2.45.0) whose `gh pr view --json`
  # lacks `baseRefOid` and/or `isMergeQueueEnabled`: resolve selector via universally
  # supported 5-field `gh pr view`, then fetch the atomic 7-field snapshot via `gh api graphql`
  # pinned explicitly with `--hostname` to the exact host from the resolved PR URL.
  : >"$pr_view_err_file"
  _basic_pr_json="$("$REAL_GH" "${view_base_args[@]}" --json number,url,baseRefName,headRefName,headRefOid 2>"$pr_view_err_file")"
  pr_rc=$?
  pr_json=""
  if [[ "$pr_rc" -eq 0 && -n "${_basic_pr_json// /}" ]]; then
    _gql_target="$(
      python3 - "$_basic_pr_json" 2>>"$pr_view_err_file" <<'PY'
import json, re, sys

try:
    doc = json.loads(sys.argv[1])
except Exception as exc:
    sys.stderr.write(f"invalid fallback gh pr view JSON: {exc}\n")
    sys.exit(1)

if not isinstance(doc, dict):
    sys.stderr.write("fallback gh pr view did not return a JSON object\n")
    sys.exit(1)

url = str(doc.get("url") or "").strip()
num_raw = doc.get("number")
if isinstance(num_raw, bool) or not isinstance(num_raw, int) or num_raw <= 0:
    sys.stderr.write(f"invalid PR number in fallback gh pr view: {num_raw!r}\n")
    sys.exit(1)

# Reject host:port per gh 2.45.0 ghinstance.HostnameValidator (no ':' allowed in --hostname).
m = re.match(
    r"^https?://([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)/pull/([1-9][0-9]*)/?$",
    url,
    re.IGNORECASE,
)
if not m:
    sys.stderr.write(f"unable to parse canonical portless PR URL from fallback gh pr view: {url!r}\n")
    sys.exit(1)

host, owner, repo, url_num_s = m.group(1).lower(), m.group(2), m.group(3), m.group(4)
if repo.lower().endswith(".git"):
    repo = repo[:-4]
if not repo or owner in (".", "..") or repo in (".", ".."):
    sys.stderr.write(f"unsafe owner/repo parsed from PR URL: {owner!r}/{repo!r}\n")
    sys.exit(1)
if int(url_num_s) != num_raw:
    sys.stderr.write(f"PR number mismatch between number ({num_raw}) and url ({url_num_s})\n")
    sys.exit(1)

print(host)
print(owner)
print(repo)
print(str(num_raw))
PY
    )"
    pr_rc=$?
    if [[ "$pr_rc" -eq 0 ]]; then
      mapfile -t _gt <<<"$_gql_target"
      _gql_host="${_gt[0]:-}"
      _gql_owner="${_gt[1]:-}"
      _gql_repo="${_gt[2]:-}"
      _gql_num="${_gt[3]:-}"
      if [[ -z "$_gql_host" ]]; then
        pr_rc=1
      else
        _gql_raw="$(
          "$REAL_GH" api graphql --hostname "$_gql_host" \
            -f "owner=${_gql_owner}" \
            -f "name=${_gql_repo}" \
            -F "number=${_gql_num}" \
            -f 'query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { number url baseRefName baseRefOid headRefName headRefOid isMergeQueueEnabled } } }' \
            2>>"$pr_view_err_file"
        )"
        pr_rc=$?
      fi
      if [[ "$pr_rc" -eq 0 && -n "${_gql_raw// /}" ]]; then
        pr_json="$(
          python3 - "$_basic_pr_json" "$_gql_raw" 2>>"$pr_view_err_file" <<'PY'
import json, sys

basic = json.loads(sys.argv[1])
try:
    gql = json.loads(sys.argv[2])
except Exception as exc:
    sys.stderr.write(f"invalid JSON from gh api graphql fallback: {exc}\n")
    sys.exit(1)

if not isinstance(gql, dict):
    sys.stderr.write("expected JSON object from gh api graphql fallback\n")
    sys.exit(1)
if "errors" in gql:
    sys.stderr.write(f"GraphQL errors key present in PR metadata query: {json.dumps(gql.get('errors'))}\n")
    sys.exit(1)

pr = ((gql.get("data") or {}).get("repository") or {}).get("pullRequest")
if not isinstance(pr, dict):
    sys.stderr.write("missing data.repository.pullRequest in gh api graphql response\n")
    sys.exit(1)

b_num = basic.get("number")
g_num = pr.get("number")
if isinstance(b_num, bool) or not isinstance(b_num, int) or b_num <= 0:
    sys.stderr.write(f"invalid integer PR number in fallback gh pr view: {b_num!r}\n")
    sys.exit(1)
if isinstance(g_num, bool) or not isinstance(g_num, int) or g_num <= 0:
    sys.stderr.write(f"invalid integer PR number in gh api graphql response: {g_num!r}\n")
    sys.exit(1)
if g_num != b_num:
    sys.stderr.write(f"PR number changed between gh pr view ({b_num}) and graphql ({g_num})\n")
    sys.exit(1)

if not isinstance(pr.get("isMergeQueueEnabled"), bool):
    sys.stderr.write(
        f"missing or non-boolean isMergeQueueEnabled in gh api graphql response: {pr.get('isMergeQueueEnabled')!r}\n"
    )
    sys.exit(1)

b_url = str(basic.get("url") or "").strip().rstrip("/").lower()
g_url = str(pr.get("url") or "").strip().rstrip("/").lower()
if not g_url or b_url != g_url:
    sys.stderr.write(f"PR url mismatch between gh pr view ({b_url!r}) and graphql ({g_url!r})\n")
    sys.exit(1)

b_head = str(basic.get("headRefOid") or "").strip().lower()
g_head = str(pr.get("headRefOid") or "").strip().lower()
if not g_head or b_head != g_head:
    sys.stderr.write(
        f"PR headRefOid changed concurrently during metadata resolution ({b_head!r} -> {g_head!r}); retry merge\n"
    )
    sys.exit(1)

b_base_name = str(basic.get("baseRefName") or "").strip()
g_base_name = str(pr.get("baseRefName") or "").strip()
if not g_base_name or b_base_name != g_base_name:
    sys.stderr.write(
        f"PR baseRefName changed concurrently during metadata resolution ({b_base_name!r} -> {g_base_name!r}); retry merge\n"
    )
    sys.exit(1)

print(json.dumps(pr))
PY
        )"
        pr_rc=$?
      elif [[ "$pr_rc" -eq 0 ]]; then
        pr_rc=1
      fi
    fi
  elif [[ "$pr_rc" -eq 0 ]]; then
    pr_rc=1
  fi
fi
set -e

if [[ "$pr_rc" -ne 0 || -z "${pr_json// /}" ]]; then
  pr_err="$(cat "$pr_view_err_file" 2>/dev/null || true)"
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to query PR metadata via "gh pr view" (rc=%d)%s\n' \
    "$pr_rc" "${pr_err:+: $pr_err}" >&2
  exit "$(( pr_rc != 0 ? pr_rc : 1 ))"
fi

set +e
_pr_parsed="$(
  python3 - "$_df_state" "$_trunk_branch" "$cli_repo_raw" "$pr_json" "${user_match_commits[@]}" <<'PY'
import json, re, sys

df_state, trunk_raw, cli_repo_raw, pr_raw = sys.argv[1:5]
user_matches = sys.argv[5:]

SHA40_RE = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)

def norm_branch(b: str) -> str:
    return re.sub(r"^(?:refs/heads/|origin/)", "", (b or "").strip())

def extract_url_slug(url: str) -> str:
    m = re.search(r"github\.com[:/]([^/\s]+/[^/\s]+?)/pull/[0-9]+", (url or "").strip(), re.IGNORECASE)
    if m:
        return re.sub(r"\.git$", "", m.group(1), flags=re.IGNORECASE).lower()
    return ""

def extract_cli_slug(raw: str) -> str:
    s = re.sub(r"\.git/?$", "", (raw or "").strip().strip("/"), flags=re.IGNORECASE)
    if not s:
        return ""
    parts = [p for p in s.split("/") if p]
    if len(parts) >= 2:
        return f"{parts[-2]}/{parts[-1]}".lower()
    return s.lower()

try:
    doc = json.loads(pr_raw)
except Exception as exc:
    sys.stderr.write(f"invalid PR JSON from gh pr view: {exc}\n")
    sys.exit(2)

if not isinstance(doc, dict):
    sys.stderr.write("expected JSON object from gh pr view\n")
    sys.exit(2)

num_raw = doc.get("number")
if isinstance(num_raw, bool) or not isinstance(num_raw, int) or num_raw <= 0:
    sys.stderr.write(f"invalid PR number in gh pr view response: {num_raw!r}\n")
    sys.exit(2)
num = str(num_raw)
url = str(doc.get("url") or "").strip()
base_ref = norm_branch(str(doc.get("baseRefName") or ""))
base_oid = str(doc.get("baseRefOid") or "").strip().lower()
head_ref = norm_branch(str(doc.get("headRefName") or "")) or "HEAD"
head_oid = str(doc.get("headRefOid") or "").strip().lower()

if not base_ref:
    sys.stderr.write("missing baseRefName in gh pr view response\n")
    sys.exit(2)
if not SHA40_RE.fullmatch(base_oid):
    sys.stderr.write(f"invalid or missing 40-hex baseRefOid in gh pr view: {base_oid!r}\n")
    sys.exit(2)
if not SHA40_RE.fullmatch(head_oid):
    sys.stderr.write(f"invalid or missing 40-hex headRefOid in gh pr view: {head_oid!r}\n")
    sys.exit(2)

for um in user_matches:
    um_norm = (um or "").strip().lower()
    if not SHA40_RE.fullmatch(um_norm) or um_norm != head_oid:
        sys.stderr.write(
            f"--match-head-commit ({um!r}) does not match PR #{num} headRefOid ({head_oid})\n"
        )
        sys.exit(3)

url_slug = extract_url_slug(url)
cli_slug = extract_cli_slug(cli_repo_raw)
if url_slug and cli_slug and url_slug != cli_slug:
    sys.stderr.write(f"PR url repo ({url_slug}) does not match -R/--repo ({cli_slug})\n")
    sys.exit(4)
target_slug = url_slug or cli_slug

trunk_norm = norm_branch(trunk_raw)
is_commercial_trunk = (base_ref == "feat/v5-aurora-rewrite") or ("v5-aurora-rewrite" in base_ref)
is_configured_trunk = (df_state == "active") and bool(trunk_norm) and (base_ref == trunk_norm)

if is_commercial_trunk and not (df_state == "active" and trunk_norm == base_ref):
    sys.stderr.write(
        f"COMMERCIAL_BRANCH_HARD_LOCK: single-trunk dogfood is not active on this host for {base_ref}\n"
    )
    sys.exit(21)

is_protected_trunk = is_commercial_trunk or is_configured_trunk
is_mq = doc.get("isMergeQueueEnabled")
if is_protected_trunk:
    if is_mq is True:
        sys.stderr.write(
            f"GitHub Merge Queue is enabled on protected trunk {base_ref}; gh pr merge would defer asynchronously via enablePullRequestAutoMerge without re-verifying final merge-group DDL checks\n"
        )
        sys.exit(5)
    if not isinstance(is_mq, bool) or is_mq is not False:
        sys.stderr.write(
            f"unknown or non-boolean isMergeQueueEnabled ({is_mq!r}) on protected trunk {base_ref}; explicit false required\n"
        )
        sys.exit(6)

vals = [
    "1" if is_protected_trunk else "0",
    num.replace("\r", "").replace("\n", ""),
    base_ref.replace("\r", "").replace("\n", ""),
    base_oid,
    head_ref.replace("\r", "").replace("\n", ""),
    head_oid,
    target_slug.replace("\r", "").replace("\n", ""),
]
print("\n".join(vals))
PY
)"
_parse_rc=$?
set -e

if [[ "$_parse_rc" -eq 21 ]]; then
  printf '✗ [gh-pr-merge-guard] COMMERCIAL_BRANCH_HARD_LOCK: single-trunk dogfood is not active on this host\n' >&2
  exit 21
elif [[ "$_parse_rc" -eq 3 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: user --match-head-commit does not match current PR headRefOid\n' >&2
  exit 1
elif [[ "$_parse_rc" -eq 4 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: PR repository slug mismatch between URL and -R/--repo\n' >&2
  exit 1
elif [[ "$_parse_rc" -eq 5 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: protected single-trunk PR targets a Merge Queue branch (deferred queue auto-merge is blocked until server-side merge_group DDL status is enforced)\n' >&2
  exit 1
elif [[ "$_parse_rc" -eq 6 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: protected single-trunk PR has missing or non-boolean isMergeQueueEnabled metadata (explicit false required)\n' >&2
  exit 1
elif [[ "$_parse_rc" -ne 0 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: malformed PR metadata returned by gh pr view (require valid 40-hex baseRefOid & headRefOid)\n' >&2
  exit 1
fi

mapfile -t _pf <<<"$_pr_parsed"
_is_protected_trunk="${_pf[0]:-0}"
pr_num="${_pf[1]:-?}"
baseRefName="${_pf[2]:-}"
baseRefOid="${_pf[3]:-}"
headRefName="${_pf[4]:-HEAD}"
headRefOid="${_pf[5]:-}"
targetRepoSlug="${_pf[6]:-}"

if [[ "$_is_protected_trunk" != "1" ]]; then
  if (( effective_auto == 1 )); then
    _exec_locked_merge "$headRefOid" 1
  fi
  _exec_locked_merge "$headRefOid" 0
fi

if (( effective_auto == 1 )); then
  printf '✗ [gh-pr-merge-guard] 禁止对单主干 PR 使用 gh pr merge --auto 延迟自动合并（无法锁定受审 headRefOid）；请待检查就绪后直接同步执行 gh pr merge\n' >&2
  exit 1
fi

# ── Locate local git repository & verify target repository identity ──────────
if (( _is_system_installed == 1 )); then
  REPO_DIR="$FIXED_REPO_DIR"
else
  REPO_DIR="${OC_DOGFOOD_REPO_ROOT:-/opt/openclaude/openclaude-v5-selfhost}"
  if [[ ! -d "$REPO_DIR" ]] || ! git -C "$REPO_DIR" -c safe.directory='*' rev-parse --git-dir >/dev/null 2>&1; then
    REPO_DIR="$(git -c safe.directory='*' rev-parse --show-toplevel 2>/dev/null || true)"
  fi
fi

if [[ -z "$REPO_DIR" || ! -d "$REPO_DIR" ]] || ! git -C "$REPO_DIR" -c safe.directory='*' rev-parse --git-dir >/dev/null 2>&1; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to locate local git repository for PR #%s DDL audit (checked %s)\n' \
    "$pr_num" "${REPO_DIR:-/opt/openclaude/openclaude-v5-selfhost}" >&2
  exit 1
fi

origin_url="$(git -C "$REPO_DIR" -c safe.directory='*' remote get-url origin 2>/dev/null || true)"
if [[ -z "${origin_url// /}" ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: local repository %s has no origin remote configured\n' "$REPO_DIR" >&2
  exit 1
fi

if ! python3 - "$origin_url" "$targetRepoSlug" "$cli_repo_raw" "$_is_system_installed" <<'PY'
import os, re, sys

origin_url, target_slug, cli_repo_raw, sys_inst = [s.strip() for s in sys.argv[1:5]]
m = re.search(r"github\.com[:/]([^/\s]+/[^/\s]+?)(?:\.git)?/?$", origin_url, re.IGNORECASE)
if m:
    origin_slug = m.group(1).lower()
    if not target_slug or origin_slug != target_slug.lower():
        sys.stderr.write(
            f"✗ [gh-pr-merge-guard] FAIL-CLOSED: repository identity mismatch: PR targets {target_slug or '<missing-url-slug>'} "
            f"but local REPO_DIR origin is {origin_slug}\n"
        )
        sys.exit(1)
elif sys_inst == "1":
    sys.stderr.write(
        f"✗ [gh-pr-merge-guard] FAIL-CLOSED: installed guard requires an authoritative GitHub origin URL in REPO_DIR (got {origin_url!r})\n"
    )
    sys.exit(1)
elif cli_repo_raw:
    exp = (os.environ.get("OC_EXPECTED_REPO_SLUG") or "").strip().lower()
    if exp and target_slug and target_slug.lower() != exp:
        sys.stderr.write(
            f"✗ [gh-pr-merge-guard] FAIL-CLOSED: repository identity mismatch: PR targets {target_slug} != expected {exp}\n"
        )
        sys.exit(1)
sys.exit(0)
PY
then
  exit 1
fi

# ── Read-only fetch exact baseRefOid & headRefOid and compute full local diff ─
set +e
git -C "$REPO_DIR" -c safe.directory='*' fetch -q origin "$baseRefOid" "$headRefOid" 2>/dev/null
if ! git -C "$REPO_DIR" -c safe.directory='*' cat-file -e "${baseRefOid}^{commit}" 2>/dev/null || \
   ! git -C "$REPO_DIR" -c safe.directory='*' cat-file -e "${headRefOid}^{commit}" 2>/dev/null; then
  git -C "$REPO_DIR" -c safe.directory='*' fetch -q origin \
    "+refs/heads/${baseRefName}:refs/remotes/origin/${baseRefName}" \
    "$headRefName" 2>/dev/null
fi
set -e

if ! git -C "$REPO_DIR" -c safe.directory='*' cat-file -e "${baseRefOid}^{commit}" 2>/dev/null; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: baseRefOid %s for PR #%s could not be verified in %s (possible cross-repo mismatch or unfetched base)\n' \
    "$baseRefOid" "$pr_num" "$REPO_DIR" >&2
  exit 1
fi

if ! git -C "$REPO_DIR" -c safe.directory='*' cat-file -e "${headRefOid}^{commit}" 2>/dev/null; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: headRefOid %s for PR #%s could not be fetched from origin in %s\n' \
    "$headRefOid" "$pr_num" "$REPO_DIR" >&2
  exit 1
fi

merge_base_sha="$(git -C "$REPO_DIR" -c safe.directory='*' merge-base "$baseRefOid" "$headRefOid" 2>/dev/null || true)"
if [[ ! "$merge_base_sha" =~ ^[0-9a-f]{40}$ ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: unable to compute merge-base between base %s and head %s in %s\n' \
    "$baseRefOid" "$headRefOid" "$REPO_DIR" >&2
  exit 1
fi

set +e
_has_ddl="$(
  python3 - "$REPO_DIR" "$merge_base_sha" "$headRefOid" <<'PY'
import re, subprocess, sys

repo_dir, mb_sha, head_sha = sys.argv[1:4]
AUTO_MIGRATION_DIR_RE = re.compile(r"(?:^|/)migrations/", re.IGNORECASE)
NON_AUTO_SQL_DIR_RE = re.compile(r"(?:^|/)(?:rollbacks|manual|compensations|deferred|__tests__)/", re.IGNORECASE)
SQL_TEST_FILE_RE = re.compile(r"(?:\.test|\.spec)\.", re.IGNORECASE)

def is_auto_sql(p: str) -> bool:
    s = (p or "").replace("\\", "/").strip()
    while s.startswith("./"):
        s = s[2:]
    if not s:
        return False
    if NON_AUTO_SQL_DIR_RE.search(s) or SQL_TEST_FILE_RE.search(s):
        return False
    return bool(AUTO_MIGRATION_DIR_RE.search(s)) and s.lower().endswith(".sql")

res = subprocess.run(
    ["git", "-C", repo_dir, "-c", "safe.directory=*", "diff", "-z", "--name-status", f"{mb_sha}...{head_sha}"],
    capture_output=True,
)
if res.returncode != 0:
    sys.stderr.write(res.stderr.decode("utf-8", errors="replace"))
    sys.exit(2)

toks = res.stdout.split(b"\x00")
paths = []
i = 0
while i < len(toks):
    st = toks[i].decode("utf-8", errors="replace")
    i += 1
    if not st:
        continue
    if st.startswith(("R", "C")):
        old_p = toks[i].decode("utf-8", errors="replace") if i < len(toks) else ""
        new_p = toks[i + 1].decode("utf-8", errors="replace") if i + 1 < len(toks) else ""
        i += 2
        if old_p:
            paths.append(old_p)
        if new_p:
            paths.append(new_p)
    else:
        fp = toks[i].decode("utf-8", errors="replace") if i < len(toks) else ""
        i += 1
        if fp:
            paths.append(fp)

ddl_hits = [p for p in paths if is_auto_sql(p)]
print("1" if ddl_hits else "0")
PY
)"
_diff_rc=$?
set -e

if [[ "$_diff_rc" -ne 0 ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: local git diff %s...%s failed in %s\n' \
    "${merge_base_sha:0:12}" "${headRefOid:0:12}" "$REPO_DIR" >&2
  exit 1
fi

if [[ "${_has_ddl// /}" != "1" ]]; then
  _exec_locked_merge "$headRefOid" 0
fi

if [[ ! -x "$GOV_BIN" || -d "$GOV_BIN" ]]; then
  printf '✗ [gh-pr-merge-guard] FAIL-CLOSED: host governor binary missing or not executable: %s\n' "$GOV_BIN" >&2
  exit 1
fi

gov_err_file="$(mktemp "${TMPDIR:-/tmp}/oc-gh-merge-gov.XXXXXX")"
_owned_tmp_files+=("$gov_err_file")

pr_conv_key="pr:${targetRepoSlug:-local}:${pr_num}"
set +e
gov_out="$(
  OC_GOVERNOR_ROOT="$GOV_ROOT" "$GOV_BIN" premerge-ddl-audit \
    --branch "$headRefName" \
    --target-branch "$baseRefName" \
    --sha "$headRefOid" \
    --base-ref "$merge_base_sha" \
    --convergence-key "$pr_conv_key" \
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
    f"mechanical destructive-DDL check failed (status={status}, code={code})\n"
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

printf '✓ [gh-pr-merge-guard] PR #%s mechanical DDL safety check passed (0 LLM calls)\n' "$pr_num" >&2
_exec_locked_merge "$headRefOid" 0
