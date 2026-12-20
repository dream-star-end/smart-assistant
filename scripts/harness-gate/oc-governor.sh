#!/usr/bin/env bash
# oc-governor.sh — Host Physical 4-Gate Governance Control Plane (OCV5-906 / OCV5-903 B2 & B3).
#
# Physical Gates:
#   1. Global Operating Mode   : mode [show | autonomous | debt_first | emergency_stop] --reason "..."
#   2. A0 Relaxation Seal      : approve-a0 / revoke-a0 / verify-a0 (--sha <40hex>)
#                                Byte-level parity with scripts/lib/a0ApprovalReceipt.ts:
#                                trimmed reason (>=8), canonical allowedPaths binding,
#                                optional root-only 0600 ${ROOT}/control/.hmac-key (no downgrade),
#                                strict root-owner/non-symlink/non-writable checks, and
#                                optional --publish-github-status (oc-v5/a0-approval).
#   3. Blast-Radius Hard-Lock  : check-blast-radius --branch <br> --files <...> [--voucher <path>]
#                                issue-blast-voucher --scope <ddl|billing> --files <...> --reason "..."
#   4. Dual Circuit Breaker    : record-rollback / trip-breaker / check-cost-breaker / unlock-breaker
#   Overview                   : status
set -Eeuo pipefail

GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
CTRL_DIR="$GOV_ROOT/control"
APPROVALS_DIR="$CTRL_DIR/a0-approvals"
VOUCHERS_DIR="$CTRL_DIR/blast-vouchers"
PENDING_APPROVALS_DIR="$CTRL_DIR/pending-approvals"
PENDING_LOCKS_DIR="$PENDING_APPROVALS_DIR/.locks"
AUDIT_CONVERGENCE_DIR="$CTRL_DIR/audit-convergence"
AUDIT_CONVERGENCE_LOCKS_DIR="$AUDIT_CONVERGENCE_DIR/.locks"
STEWARD_RECEIPTS_DIR="$GOV_ROOT/steward-receipts"
HMAC_KEY_FILE="$CTRL_DIR/.hmac-key"
MODE_FILE="$CTRL_DIR/mode.json"
AUDIT_FILE="$CTRL_DIR/audit.jsonl"
ROLLBACKS_FILE="$CTRL_DIR/rollbacks.jsonl"
BREAKER_FILE="$CTRL_DIR/breaker.json"
COST_BREAKER_FILE="$CTRL_DIR/cost-breaker.json"
BREAKER_CARD_FILE="$CTRL_DIR/breaker-card.md"
SINGLE_TRUNK_DOGFOOD_FILE="$CTRL_DIR/single-trunk-dogfood.json"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Single authoritative fail-closed, zero-TOCTOU single-trunk dogfood validator shared across oc-governor.
# Emits JSON: {"status":"prod_blocked"|"active"|"absent"|"invalid_config","host":"...","trunkBranch":str|null,"reason":"..."}
_inspect_single_trunk_dogfood() {
  OC_GOV_ROOT_RESOLVED="$GOV_ROOT" python3 - <<'PY'
import errno, json, os, socket, stat, sys

PROD_HOST_BLACKLIST = frozenset({"kl-mirror", "ser135234097086"})
MAX_CONFIG_BYTES = 64 * 1024

def emit(status: str, host: str, trunk: str | None = None, reason: str = ""):
    print(json.dumps({
        "status": status,
        "host": host,
        "trunkBranch": trunk,
        "reason": reason,
    }, ensure_ascii=False, separators=(",", ":")))
    sys.exit(0)

# 1. Always check real OS hostname first; production hosts are unconditionally blocked regardless of env vars.
real_host = socket.gethostname()
if real_host in PROD_HOST_BLACKLIST:
    emit("prod_blocked", real_host, None, f"real hostname {real_host} is in production blacklist")

gov_root_raw = os.environ.get("OC_GOV_ROOT_RESOLVED") or "/opt/openclaude/harness-gate"
if ".." in gov_root_raw.replace("\\", "/").split("/"):
    emit("invalid_config", real_host, None, f"parent traversal '..' forbidden in GOV_ROOT: {gov_root_raw}")
gov_root_norm = os.path.normpath(gov_root_raw)
gov_root_abs = os.path.abspath(gov_root_norm)
try:
    gov_root_real = os.path.realpath(gov_root_abs)
except Exception:
    gov_root_real = gov_root_abs

def _is_under_opt_openclaude(p: str) -> bool:
    return p == "/opt/openclaude" or p.startswith("/opt/openclaude/")

in_opt = any(_is_under_opt_openclaude(c) for c in (gov_root_norm, gov_root_abs, gov_root_real))

# 2. Test hooks are strictly forbidden whenever gov_root (or its realpath) is under /opt/openclaude/.
skip_owner = (not in_opt) and (os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1")
test_host = os.environ.get("OC_GOVERNOR_TEST_HOSTNAME") if skip_owner else None
host_now = test_host.strip() if (isinstance(test_host, str) and test_host.strip()) else real_host
if host_now in PROD_HOST_BLACKLIST:
    emit("prod_blocked", host_now, None, f"effective hostname {host_now} is in production blacklist")

# 3. Walk from "/" via O_NOFOLLOW|O_DIRECTORY and open config via O_NOFOLLOW|O_RDONLY|O_NONBLOCK (zero TOCTOU).
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)

parts = [p for p in gov_root_abs.split("/") if p] + ["control"]
cur_fd = -1
file_fd = -1
try:
    cur_fd = os.open("/", dir_flags)
    cur_path = ""
    for part in parts:
        cur_path = f"{cur_path}/{part}"
        try:
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                emit("absent", host_now, None, f"directory not found: {cur_path}")
            emit("invalid_config", host_now, None, f"unsafe directory component {cur_path}: {exc.strerror or exc.errno}")
        os.close(cur_fd)
        cur_fd = next_fd
        dst = os.fstat(cur_fd)
        if not stat.S_ISDIR(dst.st_mode):
            emit("invalid_config", host_now, None, f"non-directory component: {cur_path}")
        if _is_under_opt_openclaude(cur_path):
            if dst.st_uid != 0 or (dst.st_mode & 0o022) != 0:
                emit("invalid_config", host_now, None, f"untrusted owner/mode on {cur_path} (uid={dst.st_uid} mode={oct(dst.st_mode & 0o777)})")
        elif cur_path == gov_root_abs or cur_path == f"{gov_root_abs}/control":
            if (dst.st_mode & 0o002) != 0 or ((not skip_owner) and (dst.st_mode & 0o022) != 0):
                emit("invalid_config", host_now, None, f"writable control directory {cur_path} (mode={oct(dst.st_mode & 0o777)})")

    try:
        file_fd = os.open("single-trunk-dogfood.json", file_flags, dir_fd=cur_fd)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            emit("absent", host_now, None, "single-trunk-dogfood.json absent")
        emit("invalid_config", host_now, None, f"unsafe single-trunk-dogfood.json: {exc.strerror or exc.errno}")

    fst = os.fstat(file_fd)
    if not stat.S_ISREG(fst.st_mode):
        emit("invalid_config", host_now, None, "single-trunk-dogfood.json is not a regular file")
    if (fst.st_mode & 0o022) != 0:
        emit("invalid_config", host_now, None, f"single-trunk-dogfood.json is group/world writable (mode={oct(fst.st_mode & 0o777)})")
    if in_opt and fst.st_uid != 0:
        emit("invalid_config", host_now, None, f"single-trunk-dogfood.json under /opt/openclaude/ is not root-owned (uid={fst.st_uid})")
    if fst.st_size > MAX_CONFIG_BYTES:
        emit("invalid_config", host_now, None, "single-trunk-dogfood.json exceeds size limit")

    chunks = []
    total = 0
    while True:
        chunk = os.read(file_fd, 8192)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_CONFIG_BYTES:
            emit("invalid_config", host_now, None, "single-trunk-dogfood.json exceeds size limit during read")
        chunks.append(chunk)
    doc = json.loads(b"".join(chunks).decode("utf-8"))
    if not isinstance(doc, dict):
        emit("invalid_config", host_now, None, "single-trunk-dogfood.json must be a JSON object")
    sv = doc.get("schemaVersion")
    if isinstance(sv, bool) or sv != 1:
        emit("invalid_config", host_now, None, "invalid schemaVersion")
    if doc.get("enabled") is not True:
        emit("invalid_config", host_now, None, "single-trunk dogfood disabled")
    cfg_host = doc.get("host")
    if not isinstance(cfg_host, str) or not cfg_host.strip() or cfg_host in PROD_HOST_BLACKLIST or cfg_host != host_now:
        emit("invalid_config", host_now, None, f"host mismatch or forbidden host: {cfg_host!r} vs {host_now!r}")
    tb = doc.get("trunkBranch")
    if not isinstance(tb, str) or not tb.strip():
        emit("invalid_config", host_now, None, "missing or empty trunkBranch")
    emit("active", host_now, tb.strip(), "ok")
except SystemExit:
    raise
except Exception as exc:
    emit("invalid_config", host_now, None, f"invalid single-trunk-dogfood.json: {exc}")
finally:
    if file_fd >= 0:
        try: os.close(file_fd)
        except OSError: pass
    if cur_fd >= 0:
        try: os.close(cur_fd)
        except OSError: pass
PY
}

_assert_not_prod_host() { # [msg_suffix]
  local st_json st_status st_reason
  st_json="$(_inspect_single_trunk_dogfood)"
  mapfile -d '' -t _st_p < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.stdout.buffer.write(b"".join(str(d.get(k) or "").encode("utf-8")+b"\x00" for k in ("status","reason")))' "$st_json")
  st_status="${_st_p[0]:-invalid_config}"
  st_reason="${_st_p[1]:-}"
  if [[ "$st_status" == "prod_blocked" ]]; then
    echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: 生产主机永久物理硬锁${1:+，${1}}${st_reason:+（${st_reason}）}" >&2
    exit 21
  fi
}

# Returns 0 if <branch> is hard-locked (including unconditionally on prod hosts).
_is_hard_locked_commercial_branch() { # <branch>
  local br="${1:-}" st_json
  st_json="$(_inspect_single_trunk_dogfood)"
  python3 - "$br" "$st_json" <<'PY'
import json, re, sys
br = re.sub(r"^(?:refs/heads/|origin/)", "", str(sys.argv[1] or "").strip())
st = json.loads(sys.argv[2])
if st.get("status") == "prod_blocked":
    sys.exit(0)
if not (br == "feat/v5-aurora-rewrite" or "v5-aurora-rewrite" in br):
    sys.exit(1)
if st.get("status") == "active" and isinstance(st.get("trunkBranch"), str) and st["trunkBranch"].strip() == br:
    sys.exit(1)
sys.exit(0)
PY
}

die_usage() { echo "✗ [oc-governor] $*" >&2; exit 2; }
die_gate() { echo "✗ [oc-governor] $*" >&2; exit 1; }
actor_name() { id -un 2>/dev/null || echo "unknown"; }
_gov_root_is_opt() {
  case "${GOV_ROOT:-/opt/openclaude/harness-gate}" in
    /opt/openclaude|/opt/openclaude/*) return 0 ;;
  esac
  local _rp=""
  _rp="$(readlink -f -- "${GOV_ROOT:-/opt/openclaude/harness-gate}" 2>/dev/null || true)"
  case "$_rp" in
    /opt/openclaude|/opt/openclaude/*) return 0 ;;
  esac
  return 1
}
if _gov_root_is_opt; then
  export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  unset OC_GOVERNOR_NOW_ISO
fi
now_iso() {
  if ! _gov_root_is_opt && [[ -n "${OC_GOVERNOR_NOW_ISO:-}" ]]; then
    printf '%s\n' "$OC_GOVERNOR_NOW_ISO"
  else
    date -u +%Y-%m-%dT%H:%M:%SZ
  fi
}

append_audit_safe() {
  local payload="$1"
  [[ ! -L "$GOV_ROOT" && ! -L "$CTRL_DIR" && ! -L "$AUDIT_FILE" ]] || return 0
  if [[ -d "$CTRL_DIR" && -w "$CTRL_DIR" ]] || mkdir -p "$CTRL_DIR" 2>/dev/null; then
    if [[ ! -L "$AUDIT_FILE" && ( ! -e "$AUDIT_FILE" || -w "$AUDIT_FILE" ) ]]; then
      printf '%s\n' "$payload" >>"$AUDIT_FILE" 2>/dev/null || true
      chmod 0644 "$AUDIT_FILE" 2>/dev/null || true
    fi
  fi
}

atomic_write_file() {
  local dest="$1" content="$2" mode="${3:-0644}" tmp="${1}.tmp.$$.${RANDOM}" dest_dir
  dest_dir="$(dirname "$dest")"
  [[ ! -L "$dest_dir" && ! -L "$dest" ]] || die_gate "UNSAFE_CONTROL_FILE: refusing symlink destination $dest"
  mkdir -p "$dest_dir"
  printf '%s\n' "$content" >"$tmp"; chmod "$mode" "$tmp"; mv -f "$tmp" "$dest"
}

_assert_safe_dir_chain() {
  local skip_owner="${OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER:-0}"
  python3 - "$GOV_ROOT" "$GOV_ROOT/bin" "$CTRL_DIR" "$APPROVALS_DIR" "$VOUCHERS_DIR" "$PENDING_APPROVALS_DIR" "$PENDING_LOCKS_DIR" "$AUDIT_CONVERGENCE_DIR" "$AUDIT_CONVERGENCE_LOCKS_DIR" "$STEWARD_RECEIPTS_DIR" "$skip_owner" <<'PY'
import os, stat, sys
(
    gov_root, bin_dir, ctrl_dir, approvals_dir, vouchers_dir,
    pending_dir, locks_dir, conv_dir, conv_locks_dir, steward_dir, skip_owner_s
) = sys.argv[1:]
if ".." in gov_root.replace("\\", "/").split("/"):
    sys.stderr.write(f"UNSAFE_CONTROL_DIR: parent traversal '..' forbidden in GOV_ROOT: {gov_root}\n"); sys.exit(1)
gov_abs = os.path.abspath(gov_root)
try:
    gov_real = os.path.realpath(gov_abs)
except Exception:
    gov_real = gov_abs
in_opt = any(p == "/opt/openclaude" or p.startswith("/opt/openclaude/") for p in (gov_root, gov_abs, gov_real))
skip_owner = (not in_opt) and (skip_owner_s == "1")
for d in (
    gov_root, bin_dir, ctrl_dir, approvals_dir, vouchers_dir,
    pending_dir, locks_dir, conv_dir, conv_locks_dir, steward_dir,
):
    if not os.path.lexists(d):
        continue
    st = os.lstat(d)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        sys.stderr.write(f"UNSAFE_CONTROL_DIR: symlink or non-directory in control chain: {d}\n"); sys.exit(1)
    d_in_opt = in_opt or d == "/opt/openclaude" or d.startswith("/opt/openclaude/")
    if d_in_opt and (st.st_uid != 0 or (st.st_mode & 0o022) != 0):
        sys.stderr.write(f"UNSAFE_CONTROL_DIR: untrusted owner/mode on {d} (uid={st.st_uid} mode={oct(st.st_mode & 0o777)})\n"); sys.exit(1)
    if not skip_owner and not d_in_opt and (st.st_mode & 0o002) != 0:
        sys.stderr.write(f"UNSAFE_CONTROL_DIR: world-writable control dir {d} (mode={oct(st.st_mode & 0o777)})\n"); sys.exit(1)
PY
}

# [P1-18] Validate all existing paths with lstat/O_NOFOLLOW BEFORE creating directories or fchmodding; NEVER chmod symlink targets!
ensure_dirs() {
  _assert_safe_dir_chain || die_gate "UNSAFE_CONTROL_DIR: symlink or non-directory in control plane"
  python3 - "$GOV_ROOT" <<'PY' || die_gate "UNSAFE_CONTROL_DIR: failed to initialize control directories safely"
import errno, os, stat, sys

gov_root = sys.argv[1] or "/opt/openclaude/harness-gate"
if ".." in gov_root.replace("\\", "/").split("/"):
    sys.stderr.write(f"UNSAFE_CONTROL_DIR: '..' forbidden in GOV_ROOT: {gov_root}\n")
    sys.exit(1)
gov_abs = os.path.abspath(os.path.normpath(gov_root))
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)

def _open_or_mkdir_chain(parts: list[str], create_from: int):
    cur_fd = os.open("/", dir_flags)
    cur_path = ""
    try:
        for idx, part in enumerate(parts):
            cur_path = f"{cur_path}/{part}"
            created = False
            try:
                nfd = os.open(part, dir_flags, dir_fd=cur_fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT and idx >= create_from:
                    try:
                        os.mkdir(part, 0o755, dir_fd=cur_fd)
                        created = True
                    except OSError as mexc:
                        if mexc.errno != errno.EEXIST:
                            sys.stderr.write(f"UNSAFE_CONTROL_DIR: mkdir failed on {cur_path}: {mexc}\n")
                            sys.exit(1)
                    nfd = os.open(part, dir_flags, dir_fd=cur_fd)
                else:
                    sys.stderr.write(f"UNSAFE_CONTROL_DIR: unsafe or missing component {cur_path}: {exc}\n")
                    sys.exit(1)
            os.close(cur_fd)
            cur_fd = nfd
            dst = os.fstat(cur_fd)
            if not stat.S_ISDIR(dst.st_mode):
                sys.stderr.write(f"UNSAFE_CONTROL_DIR: non-directory {cur_path}\n")
                sys.exit(1)
            if created or cur_path.endswith(("/audit-convergence", "/audit-convergence/.locks")):
                try:
                    os.fchmod(cur_fd, 0o755)
                except OSError:
                    pass
    finally:
        if cur_fd >= 0:
            try: os.close(cur_fd)
            except OSError: pass

gov_parts = [p for p in gov_abs.split("/") if p]
# Allow creating parent test prefix components inside temporary GOV_ROOT while refusing any existing symlink along "/" -> GOV_ROOT
first_missing = len(gov_parts)
probe = ""
for i, seg in enumerate(gov_parts):
    probe = f"{probe}/{seg}"
    if not os.path.lexists(probe):
        first_missing = i
        break
    pst = os.lstat(probe)
    if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
        sys.stderr.write(f"UNSAFE_CONTROL_DIR: symlink or non-directory ancestor {probe}\n")
        sys.exit(1)

for suffix in (
    ["control", "a0-approvals"],
    ["control", "blast-vouchers"],
    ["control", "pending-approvals", ".locks"],
    ["control", "audit-convergence", ".locks"],
):
    _open_or_mkdir_chain(gov_parts + suffix, first_missing)
PY
  _assert_safe_dir_chain || die_gate "UNSAFE_CONTROL_DIR: unsafe control directory chain after initialization"
}

_prepare_ddl_outer_lock_path() {
  ensure_dirs
  python3 - "$GOV_ROOT" <<'PY'
import os, stat, sys
gov_abs = os.path.abspath(os.path.normpath(sys.argv[1] or "/opt/openclaude/harness-gate"))
in_opt = gov_abs == "/opt/openclaude" or gov_abs.startswith("/opt/openclaude/") or os.path.realpath(gov_abs).startswith("/opt/openclaude/")
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
lock_flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
cur_fd = os.open("/", dir_flags)
lfd = -1
try:
    for part in [p for p in gov_abs.split("/") if p] + ["control", "audit-convergence", ".locks"]:
        nfd = os.open(part, dir_flags, dir_fd=cur_fd)
        os.close(cur_fd)
        cur_fd = nfd
    lfd = os.open("ddl-auto-audit.lock", lock_flags, 0o644, dir_fd=cur_fd)
    lst = os.fstat(lfd)
    if not stat.S_ISREG(lst.st_mode) or (in_opt and lst.st_uid != 0):
        sys.stderr.write("UNSAFE_DDL_OUTER_LOCK: lock file invalid\n")
        sys.exit(1)
    try:
        os.fchmod(lfd, 0o644)
    except OSError:
        pass
    print(f"{gov_abs}/control/audit-convergence/.locks/ddl-auto-audit.lock")
finally:
    if lfd >= 0:
        try: os.close(lfd)
        except OSError: pass
    if cur_fd >= 0:
        try: os.close(cur_fd)
        except OSError: pass
PY
}

_resolve_steward_verifier_path() {
  [[ -n "${OC_GOVERNOR_STEWARD_VERIFIER:-}" ]] && { printf '%s\n' "$OC_GOVERNOR_STEWARD_VERIFIER"; return 0; }
  [[ -f "$GOV_ROOT/referee/scripts/lib/archStewardReceipt.ts" && ! -L "$GOV_ROOT/referee/scripts/lib/archStewardReceipt.ts" ]] && { printf '%s\n' "$GOV_ROOT/referee/scripts/lib/archStewardReceipt.ts"; return 0; }
  [[ -f "$SCRIPT_DIR/../lib/archStewardReceipt.ts" && ! -L "$SCRIPT_DIR/../lib/archStewardReceipt.ts" ]] && { printf '%s\n' "$SCRIPT_DIR/../lib/archStewardReceipt.ts"; return 0; }
  return 1
}

_resolve_trusted_node_modules_dir() {
  local verifier_path="${1:-}" candidate=""
  [[ -d "$GOV_ROOT/referee/node_modules" ]] && { printf '%s\n' "$GOV_ROOT/referee/node_modules"; return 0; }
  if [[ -n "$verifier_path" ]]; then
    candidate="$(cd "$(dirname "$verifier_path")/../.." 2>/dev/null && pwd)/node_modules"
    [[ -d "$candidate" ]] && { printf '%s\n' "$candidate"; return 0; }
  fi
  [[ -d "/opt/openclaude/node_modules" ]] && { printf '%s\n' "/opt/openclaude/node_modules"; return 0; }
  return 1
}

_verify_steward_receipt_authoritative() { # <40hex-sha> [40hex-base-sha]
  local sha="$1" base_sha="${2:-}" skip_owner="${OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER:-0}"
  local receipt_path="$STEWARD_RECEIPTS_DIR/${sha}.json"
  if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    printf '{"present":false,"ok":false,"verdict":"missing","hmacVerified":false,"reason":"missing_sha"}\n'
    return 0
  fi

  local pre_out="" pre_rc=0
  set +e
  pre_out="$(python3 - "$GOV_ROOT" "$CTRL_DIR" "$STEWARD_RECEIPTS_DIR" "$receipt_path" "$HMAC_KEY_FILE" "$skip_owner" <<'PY'
import json, os, stat, sys
gov_root, ctrl_dir, receipts_dir, receipt_path, hmac_path, skip_owner_s = sys.argv[1:]
skip_owner = skip_owner_s == "1"
def emit(present, verdict, reason, summary):
    print(json.dumps({"present": present, "ok": False, "verdict": verdict, "hmacVerified": False, "reason": reason, "summary": summary}, ensure_ascii=False))
    sys.exit(10)
for d in (gov_root, ctrl_dir, receipts_dir):
    if os.path.lexists(d):
        st = os.lstat(d)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            emit(False, "invalid", "untrusted_dir_symlink", f"控制或签收目录存在符号链接: {d}")
if not os.path.lexists(receipt_path):
    emit(False, "missing", "steward_receipt_missing", "暂无跨家族独立审计签收，请谨慎核查")
try: rst = os.lstat(receipt_path)
except OSError: emit(True, "invalid", "steward_receipt_stat_failed", "审计签收文件无法访问")
if stat.S_ISLNK(rst.st_mode) or not stat.S_ISREG(rst.st_mode): emit(True, "invalid", "steward_receipt_symlink", "审计签收必须为普通文件（禁止符号链接）")
if (rst.st_mode & 0o022) != 0: emit(True, "invalid", "steward_receipt_writable", "审计签收权限不安全（禁止组/全局可写）")
if not skip_owner and os.geteuid() == 0 and receipt_path.startswith("/opt/openclaude/") and rst.st_uid != 0:
    emit(True, "invalid", "steward_receipt_not_root", "审计签收属主非 root")
# B2: Mandatory .hmac-key — ZERO downgrade to plain sha256!
if not os.path.lexists(hmac_path): emit(True, "invalid", "hmac_key_missing", "宿主机未配置 .hmac-key，拒绝降级为明文 sha256 审计签收")
try: kst = os.lstat(hmac_path)
except OSError: emit(True, "invalid", "hmac_key_stat_failed", "HMAC 密钥文件无法访问")
if stat.S_ISLNK(kst.st_mode) or not stat.S_ISREG(kst.st_mode): emit(True, "invalid", "hmac_key_symlink", "HMAC 密钥必须为普通文件（禁止符号链接）")
if (kst.st_mode & 0o077) != 0: emit(True, "invalid", "hmac_key_insecure_perms", "HMAC 密钥权限不安全（须为 0600/0400）")
if not skip_owner and os.geteuid() == 0 and hmac_path.startswith("/opt/openclaude/") and kst.st_uid != 0:
    emit(True, "invalid", "hmac_key_not_root", "HMAC 密钥属主非 root")
try: key_str = open(hmac_path, encoding="utf-8").read().strip()
except OSError: emit(True, "invalid", "hmac_key_unreadable", "HMAC 密钥文件不可读")
if not key_str: emit(True, "invalid", "hmac_key_empty", "HMAC 密钥文件为空，拒绝放行")
print("OK")
PY
)"
  pre_rc=$?
  set -e
  if [[ "$pre_rc" -ne 0 ]]; then printf '%s\n' "$pre_out"; return 0; fi

  local verifier_path="" nm_dir="" tsx_cli=""
  verifier_path="$(_resolve_steward_verifier_path || true)"
  if [[ -z "$verifier_path" || ! -e "$verifier_path" ]]; then
    printf '{"present":true,"ok":false,"verdict":"invalid","hmacVerified":false,"reason":"steward_verifier_missing","summary":"缺少宿主可信权威 Steward 校验器，按 fail-closed 拦截"}\n'; return 0
  fi
  if [[ -x "$verifier_path" && "$verifier_path" != *.ts && "$verifier_path" != *.mjs && "$verifier_path" != *.js ]]; then
    local hook_out="" hook_rc=0
    set +e; hook_out="$(env -u NODE_OPTIONS -u NODE_PATH -u TSX_TSCONFIG_PATH "$verifier_path" "$receipt_path" "$sha" "$base_sha" "$HMAC_KEY_FILE" 2>/dev/null)"; hook_rc=$?; set -e
    [[ "$hook_rc" -eq 0 && "$hook_out" == \{* ]] && { printf '%s\n' "$hook_out"; return 0; }
    printf '{"present":true,"ok":false,"verdict":"invalid","hmacVerified":false,"reason":"steward_verifier_hook_failed","summary":"权威 Steward 校验器执行失败"}\n'; return 0
  fi
  nm_dir="$(_resolve_trusted_node_modules_dir "$verifier_path" || true)"
  if [[ -n "$nm_dir" && -f "$nm_dir/tsx/dist/cli.mjs" ]]; then tsx_cli="$nm_dir/tsx/dist/cli.mjs"
  elif [[ -f "/opt/openclaude/node_modules/tsx/dist/cli.mjs" ]]; then tsx_cli="/opt/openclaude/node_modules/tsx/dist/cli.mjs"; fi
  if [[ -z "$tsx_cli" ]]; then
    printf '{"present":true,"ok":false,"verdict":"invalid","hmacVerified":false,"reason":"steward_tsx_missing","summary":"缺少宿主可信 tsx 运行时，无法执行权威 Steward 校验"}\n'; return 0
  fi

  local node_out="" node_rc=0
  set +e
  node_out="$(env -u NODE_OPTIONS -u NODE_PATH -u TSX_TSCONFIG_PATH node "$tsx_cli" -e '
const { readFileSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
(async () => {
  const [verifierPath, receiptPath, headSha, baseSha, hmacKeyPath] = process.argv.slice(1);
  let raw;
  try { raw = JSON.parse(readFileSync(receiptPath, "utf8")); }
  catch { console.log(JSON.stringify({ present: true, ok: false, verdict: "invalid", hmacVerified: false, reason: "invalid_json", summary: "审计签收 JSON 损坏" })); return; }
  const mod = await import(pathToFileURL(verifierPath).href);
  const verifyFn = mod.verifyArchStewardReceipt ?? mod.verifyStewardReceipt;
  if (typeof verifyFn !== "function") { console.log(JSON.stringify({ present: true, ok: false, verdict: "invalid", hmacVerified: false, reason: "missing_verify_fn", summary: "权威校验器缺少校验函数" })); return; }
  const hmacKey = readFileSync(hmacKeyPath, "utf8").trim();
  const opts = { headSha, hmacKey, requireHmac: true };
  if (baseSha && /^[0-9a-f]{40}$/i.test(baseSha)) opts.baseSha = baseSha;
  const res = verifyFn(raw, opts);
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const meta = {};
  for (const k of ["authorFamily", "stewardFamily", "stewardModel"]) { if (typeof obj[k] === "string" && obj[k].trim()) meta[k] = obj[k].trim(); }
  const ue = obj.usageEvidence && typeof obj.usageEvidence === "object" ? obj.usageEvidence : null;
  if (ue && typeof ue.timestamp === "string" && ue.timestamp.trim()) meta.recordedAt = ue.timestamp.trim();
  else if (typeof obj.recordedAt === "string" && obj.recordedAt.trim()) meta.recordedAt = obj.recordedAt.trim();
  const hasHardVeto = Array.isArray(res.violations) && res.violations.some((v) => v && v.code === "STEWARD-HARD-VETO");
  const hmacOk = Boolean(res.hmacVerified);
  if (res.ok && hmacOk && obj.verdict === "approve") {
    const sf = meta.stewardFamily || "跨家族模型";
    const ml = meta.stewardModel ? `（${meta.stewardModel}）` : "";
    console.log(JSON.stringify({ present: true, ok: true, verdict: "approve", ...meta, hmacVerified: true, summary: `${sf}${ml} 跨家族独立审计通过 · HMAC 签章有效`, reason: "ok" }));
  } else if (hasHardVeto && hmacOk) {
    console.log(JSON.stringify({ present: true, ok: false, verdict: "veto", ...meta, hmacVerified: true, summary: `${meta.stewardFamily || "跨家族模型"} 独立审计否决（存在阻断项，不可绕过）`, reason: "STEWARD-HARD-VETO" }));
  } else {
    const first = Array.isArray(res.violations) && res.violations[0] ? `${res.violations[0].code}: ${res.violations[0].message}` : "verification_failed";
    console.log(JSON.stringify({ present: true, ok: false, verdict: "invalid", ...meta, hmacVerified: hmacOk, summary: `权威跨家族审计校验未通过（${first.slice(0, 140)}）`, reason: first }));
  }
})().catch((err) => { console.log(JSON.stringify({ present: true, ok: false, verdict: "invalid", hmacVerified: false, reason: String(err && err.message || err), summary: "权威 Steward 校验器异常" })); });
' -- "$verifier_path" "$receipt_path" "$sha" "$base_sha" "$HMAC_KEY_FILE" 2>/dev/null)"
  node_rc=$?
  set -e
  if [[ "$node_rc" -ne 0 || "$node_out" != \{* ]]; then
    printf '{"present":true,"ok":false,"verdict":"invalid","hmacVerified":false,"reason":"steward_verifier_exec_error","summary":"权威 Steward 校验器运行异常，按 fail-closed 拦截"}\n'
    return 0
  fi
  printf '%s\n' "$node_out"
}

write_breaker_card() {
  local trigger_summary="$1" train_or_ref="$2" ts="$3" raw_reason="$4"
  local clean_reason
  clean_reason="$(printf '%s' "$raw_reason" | tr '\r\n' '  ' | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//')"
  local card
  card="$(cat <<EOF
1. [触发总闸] ${trigger_summary}
2. [关联标识] ${train_or_ref} @ ${ts}
3. [直接诱因] ${clean_reason}
4. [处置要求] 完成根因复盘、补齐回归验证并确认保留集 6/6 全绿后方可人工解锁
5. [解锁指令] oc-governor unlock-breaker --reason "<根因结论与验证证据>"
EOF
)"
  atomic_write_file "$BREAKER_CARD_FILE" "$card" 0644
}

resolve_github_repo_slug() {
  local explicit="${1:-}" origin_url=""
  [[ -n "$explicit" ]] && { printf '%s\n' "$explicit"; return 0; }
  [[ -n "${GITHUB_REPOSITORY:-}" ]] && { printf '%s\n' "$GITHUB_REPOSITORY"; return 0; }
  [[ -n "${GH_REPO:-}" ]] && { printf '%s\n' "$GH_REPO"; return 0; }
  origin_url="$(git -c safe.directory='*' remote get-url origin 2>/dev/null || true)"
  [[ -n "$origin_url" ]] && python3 -c 'import re,sys; m=re.search(r"github\.com[:/]([A-Za-z0-9._-]+/[A-Za-z0-9._-]+?)(?:\.git)?$",sys.argv[1].strip()); print(m.group(1)) if m else None' "$origin_url" || true
}

# ── Gate 1: Global Operating Mode ──────────────────────────────────────────

cmd_mode() {
  local sub="${1:-show}"
  if [[ "$sub" == --* ]]; then sub="show"; elif [[ $# -gt 0 ]]; then shift; fi
  local reason=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --reason) reason="${2:-}"; shift 2 ;;
      *) die_usage "unknown mode argument: $1" ;;
    esac
  done
  if [[ "$sub" == "show" ]]; then
    if [[ -f "$MODE_FILE" ]]; then cat "$MODE_FILE"
    else printf '{"schemaVersion":1,"mode":"autonomous","autoMergeFrozen":false,"reason":"default uninitialized","updatedAt":null,"updatedBy":null}\n'; fi
    return 0
  fi
  case "$sub" in
    autonomous|debt_first|emergency_stop) ;;
    *) die_usage "mode must be show | autonomous | debt_first | emergency_stop (got: $sub)" ;;
  esac
  [[ -n "${reason// /}" ]] || die_usage "mode $sub requires --reason \"...\""
  ensure_dirs
  # NB6-host: Never allow switching to autonomous while circuit breaker is still tripped!
  if [[ "$sub" == "autonomous" ]]; then
    local breaker_tripped="0"
    breaker_tripped="$(python3 - "$BREAKER_FILE" "$COST_BREAKER_FILE" <<'PY'
import json, os, sys
for p in sys.argv[1:]:
    if os.path.isfile(p) and not os.path.islink(p):
        try:
            d = json.loads(open(p, encoding="utf-8").read())
            if isinstance(d, dict) and d.get("tripped") is True: print("1"); sys.exit(0)
        except Exception: print("1"); sys.exit(0)
print("0")
PY
)"
    [[ "$breaker_tripped" == "1" ]] && die_gate "BREAKER_TRIPPED_USE_UNLOCK: circuit breaker is currently tripped; verify root cause and run 'oc-governor unlock-breaker --reason \"...\"' instead of switching mode to autonomous"
  fi
  local ts actor prev_mode="autonomous" frozen="false"
  ts="$(now_iso)"; actor="$(actor_name)"
  if [[ -f "$MODE_FILE" ]]; then
    prev_mode="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("mode","autonomous"))' "$MODE_FILE" 2>/dev/null || echo "autonomous")"
  fi
  [[ "$sub" == "emergency_stop" || "$sub" == "debt_first" ]] && frozen="true"
  local mode_json audit_json
  mode_json="$(python3 -c 'import json,sys; m,f,r,t,a=sys.argv[1:]; print(json.dumps({"schemaVersion":1,"mode":m,"autoMergeFrozen":f=="true","reason":r,"updatedAt":t,"updatedBy":a}, ensure_ascii=False, indent=2))' "$sub" "$frozen" "$reason" "$ts" "$actor")"
  atomic_write_file "$MODE_FILE" "$mode_json" 0644
  audit_json="$(python3 -c 'import json,sys; t,a,pm,m,r=sys.argv[1:]; print(json.dumps({"ts":t,"action":"mode_set","actor":a,"prevMode":pm,"mode":m,"reason":r,"outcome":"ok"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$prev_mode" "$sub" "$reason")"
  append_audit_safe "$audit_json"
  printf '%s\n' "$mode_json"
}

# ── Gate 2: A0 Relaxation Approval Seal ────────────────────────────────────

cmd_approve_a0() {
  local sha="" reason="" ttl_hours="24" publish_gh=0 gh_repo="" hmac_key_file="$HMAC_KEY_FILE"
  local require_root_owner=1
  [[ "${OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER:-0}" == "1" ]] && require_root_owner=0
  local -a allowed_paths=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sha) sha="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      --ttl-hours) ttl_hours="${2:-}"; shift 2 ;;
      --allowed-path) allowed_paths+=("${2:-}"); shift 2 ;;
      --hmac-key-file) hmac_key_file="${2:-}"; shift 2 ;;
      --publish-github-status) publish_gh=1; shift ;;
      --github-repo) gh_repo="${2:-}"; shift 2 ;;
      --unsafe-test-skip-owner) require_root_owner=0; shift ;;
      *) die_usage "unknown approve-a0 argument: $1" ;;
    esac
  done
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die_usage "--sha must be a 40-char lowercase hex commit SHA"
  [[ "$ttl_hours" =~ ^[0-9]+([.][0-9]+)?$ ]] || die_usage "--ttl-hours must be a positive number"
  ensure_dirs
  local ts actor paths_joined="" out_payload doc_json risk_card gh_desc
  ts="$(now_iso)"; actor="$(actor_name)"
  (( ${#allowed_paths[@]} > 0 )) && paths_joined="$(printf '%s\n' "${allowed_paths[@]}")"

  out_payload="$(python3 - "$sha" "$reason" "$ttl_hours" "$ts" "$actor" "$paths_joined" "$hmac_key_file" "$require_root_owner" <<'PY'
import datetime as dt, hashlib, hmac, json, os, stat, sys
sha, raw_reason, ttl_s, issued_iso, actor, paths_raw, hmac_key_file, req_root_s = sys.argv[1:]
req_root = req_root_s == "1"
if "\n" in raw_reason or "\r" in raw_reason: raise SystemExit("--reason must be a single-line string")
reason = raw_reason.strip()
if len(reason) < 8: raise SystemExit("--reason must be at least 8 characters after trimming")
ttl = float(ttl_s)
if ttl <= 0 or ttl > 168: raise SystemExit("--ttl-hours must be in (0, 168]")
issued_dt = dt.datetime.fromisoformat(issued_iso.replace("Z", "+00:00"))
expires_iso = (issued_dt + dt.timedelta(hours=ttl)).strftime("%Y-%m-%dT%H:%M:%SZ")
issued_norm = issued_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
raw_lines = paths_raw.splitlines() if paths_raw else []
paths = []
if raw_lines:
    for p in raw_lines:
        if "\r" in p or "\n" in p or not p.strip(): raise SystemExit("--allowed-path entries must be non-empty single-line strings")
        paths.append(p.strip())
    paths = sorted(set(paths), key=lambda s: s.encode("utf-8"))
paths_canonical = "*" if not paths else json.dumps(paths, separators=(",", ":"), ensure_ascii=False)
canonical = f"a0-approval-v1\nsha={sha}\nissuedAt={issued_norm}\nexpiresAt={expires_iso}\nreason={reason}\nallowedPaths={paths_canonical}\n"
digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
hmac_hex = None
if hmac_key_file and os.path.lexists(hmac_key_file):
    st = os.lstat(hmac_key_file)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode): raise SystemExit(f"HMAC key file must be a regular file (no symlinks): {hmac_key_file}")
    if (st.st_mode & 0o077) != 0: raise SystemExit(f"HMAC key file must be mode 0600/0400 (no group/world access): {hmac_key_file}")
    if req_root and st.st_uid != 0: raise SystemExit(f"HMAC key file must be owned by root (uid=0, got uid={st.st_uid}): {hmac_key_file}")
    key_str = open(hmac_key_file, encoding="utf-8").read().strip()
    if not key_str: raise SystemExit(f"HMAC key file is empty: {hmac_key_file}")
    hmac_hex = hmac.new(key_str.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
risk_card = f"[A0-RISK-CARD] SHA {sha[:12]} approved by {actor} until {expires_iso} (TTL {ttl:g}h) — Reason: {' '.join(reason.split())}"
doc = {"schemaVersion": 1, "sha": sha, "reason": reason, "approvedBy": actor, "issuedAt": issued_norm, "expiresAt": expires_iso, "sha256": digest, "riskCard": risk_card}
if hmac_hex is not None: doc["hmacSha256"] = hmac_hex
if paths: doc["allowedPaths"] = paths
has_glob = any(ch in p for p in paths for ch in ("*", "?", "[", "]", "{", "}"))
has_unsafe_inline = any(ch in p for p in paths for ch in (" ", "\t", ",", "|", ";"))
paths_tag = "*" if not paths else ",".join(paths)
meta_prefix = f"sha={sha[:12]} exp={expires_iso} digest={digest[:16]} paths={paths_tag}"
reason_clean = " ".join(reason.split())
max_reason_len = 140 - len(meta_prefix) - 3
if paths and (max_reason_len < 8 or has_unsafe_inline) and not has_glob:
    paths_hash = hashlib.sha256(f"a0-paths-v1\n{paths_canonical}\n".encode("utf-8")).hexdigest()[:32]
    paths_tag = f"sha256:{paths_hash}"
    meta_prefix = f"sha={sha[:12]} exp={expires_iso} digest={digest[:16]} paths={paths_tag}"
    max_reason_len = 140 - len(meta_prefix) - 3
gh_desc_overflow = max_reason_len < 8 or (bool(paths) and has_unsafe_inline and has_glob)
gh_desc = "" if gh_desc_overflow else f"{meta_prefix} | {reason_clean if len(reason_clean) <= max_reason_len else reason_clean[:max(8, max_reason_len - 3)] + '...'}"[:140]
print(json.dumps({"doc": doc, "riskCard": risk_card, "ghDesc": gh_desc, "ghDescOverflow": gh_desc_overflow, "ghMetaLen": len(meta_prefix), "reason": reason}, ensure_ascii=False))
PY
)" || die_usage "failed to build A0 approval seal"

  local gh_desc_overflow="" gh_meta_len=""
  local -a _a0_fields=()
  mapfile -d '' -t _a0_fields < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); vals=[json.dumps(d["doc"],ensure_ascii=False,indent=2),d["riskCard"],d["ghDesc"],"1" if d["ghDescOverflow"] else "0",str(d["ghMetaLen"]),d["reason"]]; sys.stdout.buffer.write(b"".join(v.encode("utf-8")+b"\x00" for v in vals))' "$out_payload")
  doc_json="${_a0_fields[0]}"; risk_card="${_a0_fields[1]}"; gh_desc="${_a0_fields[2]}"; gh_desc_overflow="${_a0_fields[3]}"; gh_meta_len="${_a0_fields[4]}"; reason="${_a0_fields[5]}"

  if [[ "$publish_gh" == "1" ]]; then
    if [[ "$gh_desc_overflow" == "1" ]]; then
      die_gate "cannot publish oc-v5/a0-approval: explicit paths= scope + metadata (${gh_meta_len} chars) cannot fit in GitHub 140-char description with >=8-char reason (refusing to silently drop allowedPaths scope!)"
    fi
    local resolved_repo=""
    resolved_repo="$(resolve_github_repo_slug "$gh_repo")"
    [[ -n "$resolved_repo" ]] || die_usage "--publish-github-status requires --github-repo <owner/repo> (or GITHUB_REPOSITORY / GH_REPO)"
    command -v gh >/dev/null 2>&1 || die_usage "--publish-github-status requires gh CLI in PATH"
    # B4: Publish GitHub status BEFORE persisting local A0 approval so a failed GH publish leaves zero orphaned local artifact
    gh api -X POST "repos/${resolved_repo}/statuses/${sha}" \
      -f state=success \
      -f context="oc-v5/a0-approval" \
      -f description="$gh_desc" >/dev/null || die_gate "failed to publish GitHub status oc-v5/a0-approval on ${resolved_repo}@${sha}"
    atomic_write_file "$APPROVALS_DIR/${sha}.json" "$doc_json" 0644
    atomic_write_file "$APPROVALS_DIR/${sha}.card.txt" "$risk_card" 0644
    atomic_write_file "$APPROVALS_DIR/${sha}.gh.json" "$(python3 -c 'import json,sys; print(json.dumps({"publishedGithubStatus":True,"githubRepo":sys.argv[1],"sha":sys.argv[2],"publishedAt":sys.argv[3]}, ensure_ascii=False))' "$resolved_repo" "$sha" "$ts")" 0644
  else
    atomic_write_file "$APPROVALS_DIR/${sha}.json" "$doc_json" 0644
    atomic_write_file "$APPROVALS_DIR/${sha}.card.txt" "$risk_card" 0644
  fi

  append_audit_safe "$(python3 -c 'import json,sys; t,a,s,r,ttl,pgh=sys.argv[1:]; print(json.dumps({"ts":t,"action":"approve_a0","actor":a,"sha":s,"ttlHours":float(ttl),"reason":r,"publishedGithubStatus":pgh=="1","outcome":"ok"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$sha" "$reason" "$ttl_hours" "$publish_gh")"
  printf '%s\n' "$doc_json"
}

cmd_revoke_a0() {
  local sha="" reason="manual revoke" publish_gh=0 local_only=0 gh_repo=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sha) sha="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      --publish-github-status) publish_gh=1; shift ;;
      --github-repo) gh_repo="${2:-}"; shift 2 ;;
      --local-only) local_only=1; shift ;;
      *) die_usage "unknown revoke-a0 argument: $1" ;;
    esac
  done
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die_usage "--sha must be a 40-char lowercase hex commit SHA"
  ensure_dirs

  local recorded_repo=""
  if [[ -f "$APPROVALS_DIR/${sha}.gh.json" && ! -L "$APPROVALS_DIR/${sha}.gh.json" ]]; then
    recorded_repo="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1],encoding="utf-8")); print(d.get("githubRepo") or "")' "$APPROVALS_DIR/${sha}.gh.json" 2>/dev/null || true)"
  fi
  if [[ "$local_only" != "1" && -n "$recorded_repo" ]]; then
    publish_gh=1
    [[ -n "$gh_repo" ]] || gh_repo="$recorded_repo"
  fi

  local published_revoke=0
  if [[ "$publish_gh" == "1" ]]; then
    local resolved_repo="" revoke_desc=""
    resolved_repo="$(resolve_github_repo_slug "$gh_repo")"
    [[ -n "$resolved_repo" ]] || die_usage "revoke-a0 --publish-github-status requires --github-repo <owner/repo> (or GITHUB_REPOSITORY / GH_REPO)"
    command -v gh >/dev/null 2>&1 || die_usage "revoke-a0 --publish-github-status requires gh CLI in PATH"
    revoke_desc="$(python3 -c 'import sys; s,r=sys.argv[1], " ".join(sys.argv[2].split()); p=f"revoked sha={s[:12]} paths=* | "; print((p + (r or "manual revoke"))[:140])' "$sha" "$reason")"
    gh api -X POST "repos/${resolved_repo}/statuses/${sha}" \
      -f state=failure \
      -f context="oc-v5/a0-approval" \
      -f description="$revoke_desc" >/dev/null || die_gate "failed to publish revocation GitHub status oc-v5/a0-approval on ${resolved_repo}@${sha}"
    published_revoke=1
  fi

  rm -f "$APPROVALS_DIR/${sha}.json" "$APPROVALS_DIR/${sha}.card.txt" "$APPROVALS_DIR/${sha}.gh.json"
  append_audit_safe "$(python3 -c 'import json,sys; t,a,s,r,pr=sys.argv[1:]; print(json.dumps({"ts":t,"action":"revoke_a0","actor":a,"sha":s,"reason":r,"publishedGithubRevocation":pr=="1","outcome":"ok"}, ensure_ascii=False, separators=(",",":")))' "$(now_iso)" "$(actor_name)" "$sha" "$reason" "$published_revoke")"
  printf '{"ok":true,"revokedSha":"%s","publishedGithubRevocation":%s}\n' "$sha" "$( [[ "$published_revoke" == "1" ]] && echo true || echo false )"
}

cmd_verify_a0() {
  local sha="" file="" hmac_key_file="" require_root_owner=1
  [[ "${OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER:-0}" == "1" ]] && require_root_owner=0
  local -a check_paths=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sha) sha="${2:-}"; shift 2 ;;
      --file) file="${2:-}"; shift 2 ;;
      --path) check_paths+=("${2:-}"); shift 2 ;;
      --hmac-key-file) hmac_key_file="${2:-}"; shift 2 ;;
      --require-root-owner) require_root_owner=1; shift ;;
      --unsafe-test-skip-owner) require_root_owner=0; shift ;;
      *) die_usage "unknown verify-a0 argument: $1" ;;
    esac
  done
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die_usage "--sha must be a 40-char lowercase hex commit SHA"
  [[ -n "$file" ]] || file="$APPROVALS_DIR/${sha}.json"
  if [[ -z "$hmac_key_file" ]]; then
    hmac_key_file="$(dirname "$(dirname "$file")")/.hmac-key"
  fi
  local ts actor paths_nl=""
  ts="$(now_iso)"; actor="$(actor_name)"
  (( ${#check_paths[@]} > 0 )) && paths_nl="$(printf '%s\n' "${check_paths[@]}")"

  local check_out rc=0
  set +e
  check_out="$(python3 - "$file" "$sha" "$ts" "$require_root_owner" "$hmac_key_file" "$paths_nl" <<'PY'
import datetime as dt, hashlib, hmac, json, os, re, stat, sys
path, want_sha, now_iso, req_root_s, hmac_key_file, paths_nl = sys.argv[1:]
req_root = req_root_s == "1"
SHA40_RE, SHA64_RE = re.compile(r"^[0-9a-f]{40}$"), re.compile(r"^[0-9a-f]{64}$")
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$")
def fail(code: str, exit_code: int = 10): print(code); sys.exit(exit_code)
def glob_to_regex(glob: str) -> re.Pattern:
    out, i, n = [], 0, len(glob)
    while i < n:
        ch = glob[i]
        if ch == "*":
            if i + 1 < n and glob[i + 1] == "*":
                if i + 2 < n and glob[i + 2] == "/": out.append("(?:.+/)?"); i += 3; continue
                out.append(".*"); i += 2; continue
            out.append("[^/]*")
        elif ch in "+?^${}()|[]\\.": out.append("\\" + ch)
        else: out.append(ch)
        i += 1
    return re.compile("^" + "".join(out) + "$")
if not SHA40_RE.fullmatch(want_sha): fail("invalid_sha", 10)
try: st = os.lstat(path)
except OSError: fail("missing_file", 10)
if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode): fail("not_regular_file_or_symlink", 10)
if (st.st_mode & 0o022) != 0: fail("group_or_world_writable", 10)
if req_root and st.st_uid != 0: fail(f"owner_not_root:uid={st.st_uid}", 10)
try: doc = json.loads(open(path, encoding="utf-8").read())
except Exception: fail("invalid_json", 11)
if not isinstance(doc, dict): fail("not_json_object", 11)
if type(doc.get("schemaVersion")) is not int or doc.get("schemaVersion") != 1: fail("unsupported_schema_version", 11)
if doc.get("sha") != want_sha: fail("sha_mismatch", 11)
raw_reason = doc.get("reason")
if not isinstance(raw_reason, str) or "\r" in raw_reason or "\n" in raw_reason: fail("invalid_reason", 11)
trimmed_reason = raw_reason.strip()
if len(trimmed_reason) < 8: fail("reason_too_short", 11)
issued, expires = doc.get("issuedAt"), doc.get("expiresAt")
if not isinstance(issued, str) or not isinstance(expires, str) or not ISO_RE.fullmatch(issued) or not ISO_RE.fullmatch(expires): fail("invalid_timestamps", 11)
try:
    issued_dt, expires_dt, now_dt = (dt.datetime.fromisoformat(s.replace("Z", "+00:00")) for s in (issued, expires, now_iso))
except Exception: fail("invalid_timestamps", 11)
if expires_dt <= issued_dt: fail("expires_before_issued", 11)
if now_dt >= expires_dt: fail("approval_expired", 13)
allowed_paths = None
if "allowedPaths" in doc and doc["allowedPaths"] is not None:
    raw_paths = doc["allowedPaths"]
    if not isinstance(raw_paths, list) or len(raw_paths) == 0: fail("invalid_allowed_paths", 11)
    cleaned = []
    for item in raw_paths:
        if not isinstance(item, str) or "\r" in item or "\n" in item or not item.strip(): fail("invalid_allowed_paths", 11)
        cleaned.append(item.strip())
    allowed_paths = sorted(set(cleaned), key=lambda s: s.encode("utf-8"))
paths_canonical = "*" if allowed_paths is None else json.dumps(allowed_paths, separators=(",", ":"), ensure_ascii=False)
canonical = f"a0-approval-v1\nsha={want_sha}\nissuedAt={issued}\nexpiresAt={expires}\nreason={trimmed_reason}\nallowedPaths={paths_canonical}\n"
sig = doc.get("sha256")
if not isinstance(sig, str) or not SHA64_RE.fullmatch(sig): fail("missing_sha256", 12)
if not hmac.compare_digest(sig, hashlib.sha256(canonical.encode("utf-8")).hexdigest()): fail("signature_tampered", 12)
hmac_key = None
if hmac_key_file and os.path.lexists(hmac_key_file):
    kst = os.lstat(hmac_key_file)
    if stat.S_ISLNK(kst.st_mode) or not stat.S_ISREG(kst.st_mode): fail("invalid_hmac_key_file", 12)
    if (kst.st_mode & 0o077) != 0: fail("hmac_key_insecure_permissions", 12)
    if req_root and kst.st_uid != 0: fail("hmac_key_owner_not_root", 12)
    try: hmac_key = open(hmac_key_file, encoding="utf-8").read().strip()
    except OSError: fail("hmac_key_unreadable", 12)
    if not hmac_key: fail("hmac_key_empty", 12)
hmac_field = doc.get("hmacSha256")
if hmac_key is not None:
    if not isinstance(hmac_field, str) or not SHA64_RE.fullmatch(hmac_field): fail("hmac_required_downgrade_rejected", 12)
    if not hmac.compare_digest(hmac_field, hmac.new(hmac_key.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()): fail("hmac_tampered", 12)
elif hmac_field is not None: fail("unexpected_hmac_without_key", 12)
target_paths = [p.strip() for p in paths_nl.splitlines() if p.strip()]
if allowed_paths is not None and target_paths:
    matchers = [glob_to_regex(g) for g in allowed_paths]
    uncovered = [p for p in target_paths if not any(m.match(p) for m in matchers)]
    if uncovered: fail(f"allowed_paths_uncovered:{','.join(uncovered)}", 14)
print(json.dumps({"ok": True, "sha": want_sha, "expiresAt": expires, "hmacVerified": hmac_key is not None, "allowedPaths": allowed_paths, "riskCard": doc.get("riskCard")}))
PY
)"
  rc=$?
  set -e
  if [[ "$rc" -ne 0 ]]; then
    local action_tag="check_a0"
    [[ "$check_out" == "signature_tampered" || "$check_out" == "hmac_tampered" || "$check_out" == "hmac_required_downgrade_rejected" ]] && action_tag="a0_tamper"
    append_audit_safe "$(python3 -c 'import json,sys; print(json.dumps({"ts":sys.argv[1],"action":sys.argv[2],"actor":sys.argv[3],"sha":sys.argv[4],"reason":sys.argv[5],"outcome":"blocked"}))' "$ts" "$actor" "$action_tag" "$sha" "$check_out")"
    die_gate "A0 approval invalid for $sha: $check_out"
  fi
  printf '%s\n' "$check_out"
}

# ── Gate 3: Irreversible Blast-Radius Hard-Lock ────────────────────────────

_resolve_exact_base_sha() { # <repo_root> <40hex-sha> [base_ref]
  local repo_root="$1" sha="$2" base_ref="${3:-}" resolved=""
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  if [[ -n "$repo_root" && -d "$repo_root" ]] && git -C "$repo_root" -c safe.directory='*' cat-file -e "${sha}^{commit}" 2>/dev/null; then
    local ref="${base_ref:-${sha}^}"
    resolved="$(git -C "$repo_root" -c safe.directory='*' rev-parse --verify "${ref}^{commit}" 2>/dev/null || true)"
    [[ "$resolved" =~ ^[0-9a-f]{40}$ && "$resolved" != "$sha" ]] && printf '%s\n' "$resolved"
    return 0
  fi
  if [[ -n "$base_ref" && "$base_ref" =~ ^[0-9a-f]{40}$ && "$base_ref" != "$sha" ]]; then
    printf '%s\n' "$base_ref"
  fi
}

cmd_issue_blast_voucher() {
  local scope="" reason="" ttl_hours="4" sha="" branch="" approval_id="" explicit_id="" files_json="" files_nul=0
  local bind_file_digests=0 repo_root="." base_ref=""
  local -a files=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) explicit_id="${2:-}"; shift 2 ;;
      --scope) scope="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      --ttl-hours) ttl_hours="${2:-}"; shift 2 ;;
      --sha) sha="${2:-}"; shift 2 ;;
      --branch) branch="${2:-}"; shift 2 ;;
      --approval-id) approval_id="${2:-}"; shift 2 ;;
      --bind-file-digests) bind_file_digests=1; shift ;;
      --repo-root) repo_root="${2:-}"; shift 2 ;;
      --base-ref) base_ref="${2:-}"; shift 2 ;;
      --files-json) files_json="${2:-}"; shift 2 ;;
      --files-nul) files_nul=1; shift ;;
      --files) shift; while [[ $# -gt 0 && "$1" != --* ]]; do files+=("$1"); shift; done ;;
      *) die_usage "unknown issue-blast-voucher argument: $1" ;;
    esac
  done
  case "$scope" in ddl|billing|ddl+billing) ;; *) die_usage "--scope must be ddl | billing | ddl+billing" ;; esac
  [[ ${#reason} -ge 8 ]] || die_usage "--reason must be >= 8 characters"
  [[ -z "$explicit_id" || "$explicit_id" =~ ^bv-[a-z0-9_-]{4,64}$ ]] || die_usage "--id must match ^bv-[a-z0-9_-]{4,64}$"
  [[ -z "$sha" || "$sha" =~ ^[0-9a-f]{40}$ ]] || die_usage "--sha must be a 40-char lowercase hex commit SHA"
  [[ -z "$approval_id" || "$approval_id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--approval-id must match ^gov-[a-z0-9_-]{4,80}$"
  _assert_not_prod_host "禁止签发爆破半径凭证"
  if [[ -n "$branch" ]]; then
    if _is_hard_locked_commercial_branch "$branch"; then
      die_gate "COMMERCIAL_BRANCH_HARD_LOCK: refusing to issue blast voucher for commercial branch $branch"
    fi
  fi
  ensure_dirs
  local ts actor voucher_json voucher_id rc=0 tmp_nul="" st_json="" skip_owner="${OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER:-0}"
  ts="$(now_iso)"; actor="$(actor_name)"
  st_json="$(_inspect_single_trunk_dogfood)"
  if [[ "$files_nul" == "1" ]]; then tmp_nul="$(mktemp "${TMPDIR:-/tmp}/oc-bv-files.XXXXXX")"; cat >"$tmp_nul"; fi

  set +e
  voucher_json="$(OC_SINGLE_TRUNK_STATE_JSON="$st_json" python3 - "$scope" "$reason" "$ttl_hours" "$ts" "$actor" "$sha" "$branch" "$approval_id" "$explicit_id" "$files_json" "$tmp_nul" "$bind_file_digests" "$repo_root" "$base_ref" "$HMAC_KEY_FILE" "$skip_owner" "${files[@]}" <<'PY'
import datetime as dt, hashlib, hmac, json, os, posixpath, re, stat, subprocess, sys
(
    scope, reason, ttl_s, issued_iso, actor, sha, branch, approval_id,
    explicit_id, files_json, nul_path, bind_digests_s, repo_root, base_ref,
    hmac_key_file, skip_owner_s
) = sys.argv[1:17]
raw_argv = sys.argv[17:]
bind_digests = bind_digests_s == "1"
if "\n" in reason or "\r" in reason: raise SystemExit("--reason must be single-line")
ttl = float(ttl_s)
if ttl <= 0 or ttl > 72: raise SystemExit("--ttl-hours must be in (0, 72]")
raw_list = []
if files_json:
    parsed = json.loads(files_json)
    if not isinstance(parsed, list): raise SystemExit("--files-json must be a JSON array")
    raw_list.extend(parsed)
elif nul_path and os.path.isfile(nul_path):
    raw_list.extend(tok.decode("utf-8", errors="strict") for tok in open(nul_path, "rb").read().split(b"\x00") if tok)
else:
    raw_list.extend(raw_argv)
files_set = set()
for p in raw_list:
    if not isinstance(p, str) or not p: raise SystemExit("INVALID_FILE_PATH: empty path")
    if "\n" in p or "\r" in p or "\x00" in p: raise SystemExit("INVALID_FILE_PATH: control characters forbidden")
    files_set.add(p)
files = sorted(files_set)
if not files: raise SystemExit("--files must list at least one path")
norm_branch = re.sub(r"^(?:refs/heads/|origin/)", "", branch.strip()) if branch.strip() else ""
st_state = json.loads(os.environ.get("OC_SINGLE_TRUNK_STATE_JSON") or '{"status":"invalid_config"}')
if st_state.get("status") == "prod_blocked":
    sys.stderr.write("COMMERCIAL_BRANCH_HARD_LOCK\n"); sys.exit(21)
if (norm_branch == "feat/v5-aurora-rewrite" or "v5-aurora-rewrite" in norm_branch) and not (st_state.get("status") == "active" and st_state.get("trunkBranch") == norm_branch):
    sys.stderr.write("COMMERCIAL_BRANCH_HARD_LOCK\n"); sys.exit(21)

REGULAR_GIT_MODES = frozenset({"100644", "100755"})
EXCLUDED_MIGRATION_SEGMENTS = frozenset({"rollbacks", "manual", "compensations", "deferred", "__tests__"})
SQL_TEST_FILE_RE = re.compile(r"(?:\.test|\.spec)\.", re.IGNORECASE)
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")

def _norm_repo_rel(raw_p: str) -> str | None:
    if not raw_p or "\x00" in raw_p or "\\" in raw_p:
        return None
    s = raw_p
    while s.startswith("./"):
        s = s[2:]
    if not s or s.startswith("/"):
        return None
    segs = s.split("/")
    if any(seg in ("", ".", "..") for seg in segs):
        return None
    return s

def _is_companion_auto_sql(rel_p: str) -> bool:
    if not rel_p.endswith(".sql") or SQL_TEST_FILE_RE.search(rel_p):
        return False
    parts = rel_p.split("/")
    if len(parts) < 2 or parts[-2] != "migrations":
        return False
    if any(seg.lower() in EXCLUDED_MIGRATION_SEGMENTS for seg in parts[:-1]):
        return False
    return True

def _git_commit_exists(c_sha: str) -> bool:
    if not SHA40_RE.fullmatch(c_sha) or not repo_root or not os.path.isdir(repo_root):
        return False
    res = subprocess.run(["git", "-C", repo_root, "-c", "safe.directory=*", "cat-file", "-e", f"{c_sha}^{{commit}}"], capture_output=True)
    return res.returncode == 0

def _git_blob_sha256_strict(c_sha: str, rel_p: str) -> str:
    ls_res = subprocess.run(
        ["git", "-C", repo_root, "-c", "safe.directory=*", "ls-tree", "-z", c_sha, "--", rel_p],
        capture_output=True,
    )
    if ls_res.returncode != 0:
        raise SystemExit(f"git ls-tree failed for {c_sha}:{rel_p}")
    if not ls_res.stdout:
        return "DELETED"
    matched = None
    for ent in ls_res.stdout.split(b"\x00"):
        if not ent or b"\t" not in ent:
            continue
        hdr_b, p_b = ent.split(b"\t", 1)
        if p_b.decode("utf-8", errors="strict") == rel_p:
            matched = hdr_b.decode("ascii", errors="replace").split()
            break
    if matched is None:
        return "DELETED"
    if len(matched) < 3 or matched[0] not in REGULAR_GIT_MODES or matched[1] != "blob":
        raise SystemExit(f"non-regular git entry mode for {c_sha}:{rel_p}: {matched!r}")
    blob_res = subprocess.run(
        ["git", "-C", repo_root, "-c", "safe.directory=*", "cat-file", "blob", matched[2]],
        capture_output=True,
    )
    if blob_res.returncode != 0:
        raise SystemExit(f"git cat-file blob failed for {c_sha}:{rel_p}")
    return hashlib.sha256(blob_res.stdout).hexdigest()

def _parse_raw_diff_z(raw_b: bytes) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    if not raw_b:
        return out
    parts = raw_b.split(b"\x00")
    i, n = 0, len(parts)
    while i < n:
        meta = parts[i]; i += 1
        if not meta or not meta.startswith(b":"):
            continue
        flds = meta[1:].split(b" ")
        if len(flds) < 5:
            continue
        new_mode = flds[1].decode("ascii", errors="ignore")
        st_tok = flds[4].decode("ascii", errors="ignore")
        if not st_tok:
            continue
        code_ch = st_tok[0].upper()
        if code_ch in ("R", "C"):
            if i + 1 >= n: break
            path_b = parts[i + 1]; i += 2
        else:
            if i >= n: break
            path_b = parts[i]; i += 1
        try:
            p_s = path_b.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            continue
        np = _norm_repo_rel(p_s)
        if np is not None:
            out[np] = {"status": code_ch, "newMode": new_mode}
    return out

file_digests: dict[str, str] = {}
companion_digests: dict[str, str] = {}
file_base_digests: dict[str, str] = {}
scopes = set(scope.split("+"))
if bind_digests and "ddl" in scopes and SHA40_RE.fullmatch(sha) and _git_commit_exists(sha):
    ddl_targets = [f for f in files if ("ddl" == scope or f.lower().endswith(".sql"))]
    if not ddl_targets:
        raise SystemExit("--bind-file-digests found no SQL files in --files")
    for f in ddl_targets:
        if f == "<inline-sql>":
            raise SystemExit("--bind-file-digests cannot bind <inline-sql>")
        nf = _norm_repo_rel(f)
        if nf is None:
            raise SystemExit(f"--bind-file-digests unsafe repo-relative path: {f!r}")
        file_digests[nf] = _git_blob_sha256_strict(sha, nf)

    # [P1-5] Resolve verified common ancestor via git merge-base and fail-closed on any baseline or diff error!
    mb_sha = ""
    if base_ref.strip():
        br = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "rev-parse", "--verify", f"{base_ref.strip()}^{{commit}}"],
            capture_output=True,
            text=True,
        )
        if br.returncode != 0 or not SHA40_RE.fullmatch(br.stdout.strip()):
            raise SystemExit(f"--bind-file-digests unresolved --base-ref: {base_ref!r}")
        base_commit = br.stdout.strip()
        mb_res = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "merge-base", base_commit, sha],
            capture_output=True,
            text=True,
        )
        if mb_res.returncode != 0 or not SHA40_RE.fullmatch(mb_res.stdout.strip()):
            raise SystemExit(f"--bind-file-digests git merge-base failed for {base_ref!r} and {sha}")
        mb_sha = mb_res.stdout.strip()
        if mb_sha == sha:
            if base_commit == sha:
                pr = subprocess.run(
                    ["git", "-C", repo_root, "-c", "safe.directory=*", "rev-parse", "--verify", f"{sha}^^{{commit}}"],
                    capture_output=True,
                    text=True,
                )
                if pr.returncode == 0 and SHA40_RE.fullmatch(pr.stdout.strip()):
                    mb_sha = pr.stdout.strip()
                else:
                    rl = subprocess.run(
                        ["git", "-C", repo_root, "-c", "safe.directory=*", "rev-list", "--parents", "-n", "1", sha],
                        capture_output=True,
                        text=True,
                    )
                    if rl.returncode == 0 and len(rl.stdout.strip().split()) == 1:
                        mb_sha = ""
                    else:
                        raise SystemExit(f"--bind-file-digests cannot resolve parent baseline for {sha}")
            else:
                raise SystemExit(f"--bind-file-digests target --sha {sha} is already an ancestor of --base-ref {base_ref!r}")
    else:
        pr = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "rev-parse", "--verify", f"{sha}^^{{commit}}"],
            capture_output=True,
            text=True,
        )
        if pr.returncode == 0 and SHA40_RE.fullmatch(pr.stdout.strip()):
            mb_sha = pr.stdout.strip()
        else:
            rl = subprocess.run(
                ["git", "-C", repo_root, "-c", "safe.directory=*", "rev-list", "--parents", "-n", "1", sha],
                capture_output=True,
                text=True,
            )
            if rl.returncode == 0 and len(rl.stdout.strip().split()) == 1:
                mb_sha = ""
            else:
                raise SystemExit(f"--bind-file-digests failed to resolve parent or root commit for {sha}")

    if mb_sha:
        diff_res = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "diff", "--raw", "-z", f"{mb_sha}..{sha}"],
            capture_output=True,
        )
    else:
        diff_res = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "diff-tree", "--no-commit-id", "--raw", "-r", "--root", "-z", sha],
            capture_output=True,
        )
    if diff_res.returncode != 0:
        raise SystemExit(f"--bind-file-digests git diff failed (rc={diff_res.returncode}) for {mb_sha or '(root)'}..{sha}")

    changed_meta = _parse_raw_diff_z(diff_res.stdout)
    max_aud_by_dir: dict[str, str] = {}
    for nf in file_digests:
        if _is_companion_auto_sql(nf):
            d_dir = posixpath.dirname(nf)
            b_name = posixpath.basename(nf)
            if b_name > max_aud_by_dir.get(d_dir, ""):
                max_aud_by_dir[d_dir] = b_name
    for cf, info in sorted(changed_meta.items()):
        if (
            info["status"] != "D"
            and info["newMode"] in REGULAR_GIT_MODES
            and cf not in file_digests
            and _is_companion_auto_sql(cf)
        ):
            d_dir = posixpath.dirname(cf)
            if d_dir in max_aud_by_dir and posixpath.basename(cf) < max_aud_by_dir[d_dir]:
                cdg = _git_blob_sha256_strict(sha, cf)
                if cdg == "DELETED":
                    raise SystemExit(f"companion migration missing blob at {sha}:{cf}")
                companion_digests[cf] = cdg

    # [P1-6] Bind pre-image digests at mb_sha ("ABSENT" vs 64-hex) to distinguish new migrations from modified existing ones
    for nf in sorted(set(file_digests.keys()) | set(companion_digests.keys())):
        if not mb_sha:
            file_base_digests[nf] = "ABSENT"
        else:
            bdg = _git_blob_sha256_strict(mb_sha, nf)
            file_base_digests[nf] = "ABSENT" if bdg == "DELETED" else bdg
elif bind_digests and "ddl" in scopes:
    raise SystemExit("--bind-file-digests on DDL scope requires a valid 40-hex --sha present in --repo-root")

issued_dt = dt.datetime.fromisoformat(issued_iso.replace("Z", "+00:00"))
issued_norm = issued_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
expires_iso = (issued_dt + dt.timedelta(hours=ttl)).strftime("%Y-%m-%dT%H:%M:%SZ")
vid = explicit_id or ("bv-" + hashlib.sha256((f"approval:{approval_id}:{sha}:{norm_branch}:{scope}:{','.join(files)}" if approval_id else f"{issued_norm}:{scope}:{','.join(files)}:{os.getpid()}").encode("utf-8")).hexdigest()[:16])
canonical = f"blast-voucher-v1\nid={vid}\nscope={scope}\nissuedAt={issued_norm}\nexpiresAt={expires_iso}\nfiles={','.join(files)}\nreason={reason}\n"
if sha: canonical += f"sha={sha}\n"
if norm_branch: canonical += f"branch={norm_branch}\n"
if approval_id: canonical += f"approvalId={approval_id}\n"
fd_sorted = {k: file_digests[k] for k in sorted(file_digests.keys())} if file_digests else None
cd_sorted = {k: companion_digests[k] for k in sorted(companion_digests.keys())} if companion_digests else None
fbd_sorted = {k: file_base_digests[k] for k in sorted(file_base_digests.keys())} if file_base_digests else None
if fd_sorted:
    canonical += f"fileDigests={json.dumps(fd_sorted, separators=(',', ':'), ensure_ascii=False, sort_keys=True)}\n"
if cd_sorted:
    canonical += f"companionDigests={json.dumps(cd_sorted, separators=(',', ':'), ensure_ascii=False, sort_keys=True)}\n"
if fbd_sorted:
    canonical += f"fileBaseDigests={json.dumps(fbd_sorted, separators=(',', ':'), ensure_ascii=False, sort_keys=True)}\n"

hmac_hex = None
if hmac_key_file and os.path.lexists(hmac_key_file):
    kst = os.lstat(hmac_key_file)
    if stat.S_ISLNK(kst.st_mode) or not stat.S_ISREG(kst.st_mode):
        raise SystemExit(f"HMAC key file must be a regular file (no symlinks): {hmac_key_file}")
    if (kst.st_mode & 0o077) != 0:
        raise SystemExit(f"HMAC key file must be mode 0600/0400: {hmac_key_file}")
    in_opt_key = os.path.abspath(hmac_key_file).startswith("/opt/openclaude/") or os.path.realpath(hmac_key_file).startswith("/opt/openclaude/")
    skip_owner = (not in_opt_key) and (skip_owner_s == "1")
    if (not skip_owner) and in_opt_key and kst.st_uid != 0:
        raise SystemExit(f"HMAC key file under /opt/openclaude/ must be owned by root: {hmac_key_file}")
    k_str = open(hmac_key_file, encoding="utf-8").read().strip()
    if not k_str:
        raise SystemExit(f"HMAC key file is empty: {hmac_key_file}")
    hmac_hex = hmac.new(k_str.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()

doc = {"schemaVersion": 1, "id": vid, "scope": scope, "files": files, "reason": reason, "issuedBy": actor, "issuedAt": issued_norm, "expiresAt": expires_iso, "sha256": hashlib.sha256(canonical.encode("utf-8")).hexdigest()}
if hmac_hex is not None: doc["hmacSha256"] = hmac_hex
if sha: doc["sha"] = sha
if norm_branch: doc["branch"] = norm_branch
if approval_id: doc["approvalId"] = approval_id
if fd_sorted: doc["fileDigests"] = fd_sorted
if cd_sorted: doc["companionDigests"] = cd_sorted
if fbd_sorted: doc["fileBaseDigests"] = fbd_sorted
print(json.dumps(doc, ensure_ascii=False, indent=2))
PY
)"
  rc=$?
  set -e
  [[ -n "$tmp_nul" ]] && rm -f -- "$tmp_nul" 2>/dev/null || true
  if [[ "$rc" -ne 0 ]]; then [[ "$rc" -eq 21 ]] && die_gate "COMMERCIAL_BRANCH_HARD_LOCK"; die_usage "failed to issue blast voucher"; fi
  voucher_id="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["id"])' "$voucher_json")"
  atomic_write_file "$VOUCHERS_DIR/${voucher_id}.json" "$voucher_json" 0644
  append_audit_safe "$(python3 -c 'import json,sys; t,a,v,s,sh,br,aid,raw=sys.argv[1:]; d=json.loads(raw); ev={"ts":t,"action":"issue_blast_voucher","actor":a,"voucherId":v,"scope":s,"outcome":"ok"}; (ev.update({"sha":sh}) if sh else None); (ev.update({"branch":br}) if br else None); (ev.update({"approvalId":aid}) if aid else None); (ev.update({"fileDigestsBound":True}) if d.get("fileDigests") else None); print(json.dumps(ev, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$voucher_id" "$scope" "$sha" "$branch" "$approval_id" "$voucher_json")"
  printf '%s\n' "$voucher_json"
}

_verify_noncore_ts_only_diff() { # <repo_root> <40hex-sha> <40hex-base-sha> <files_json>
  local repo_root="$1" sha="$2" base_sha="$3" files_json="$4" verifier_path="" nm_dir="" ts_pkg=""
  verifier_path="$(_resolve_steward_verifier_path || true)"
  nm_dir="$(_resolve_trusted_node_modules_dir "$verifier_path" || true)"
  if [[ -n "$nm_dir" && -d "$nm_dir/typescript" ]]; then ts_pkg="$nm_dir/typescript"
  elif [[ -d "/opt/openclaude/node_modules/typescript" ]]; then ts_pkg="/opt/openclaude/node_modules/typescript"; fi
  if [[ -z "$ts_pkg" ]]; then printf '{"ok":false,"reason":"缺少宿主可信 typescript 编译器（fail-closed）"}\n'; return 0; fi
  if [[ ! "$base_sha" =~ ^[0-9a-f]{40}$ || "$base_sha" == "$sha" ]]; then
    printf '{"ok":false,"reason":"无法确定精确比较基线 baseSha，按 fail-closed 转人工审批"}\n'; return 0
  fi
  local out="" rc=0
  set +e
  out="$(env -u NODE_OPTIONS -u NODE_PATH -u TSX_TSCONFIG_PATH node -e '
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const [tsPkgPath, repoRoot, sha, baseCommit, filesJson] = process.argv.slice(1);
const fail = (reason) => { console.log(JSON.stringify({ ok: false, reason })); process.exit(0); };
let ts;
try { ts = require(tsPkgPath); } catch { fail("加载宿主 typescript 编译器失败（fail-closed）"); }
const files = JSON.parse(filesJson);
const TS_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
function git(args) {
  try { return { ok: true, out: execFileSync("git", ["-C", repoRoot, "-c", "safe.directory=*", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }) }; }
  catch { return { ok: false, out: "" }; }
}
function canonicalRuntimeJs(src, fileName) {
  if (!src || !src.trim()) return "";
  const isTsx = fileName.toLowerCase().endsWith(".tsx");
  const res = ts.transpileModule(src, {
    fileName, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true, preserveConstEnums: true, removeComments: true, ...(isTsx ? { jsx: ts.JsxEmit.Preserve } : {}) },
  });
  if (Array.isArray(res.diagnostics) && res.diagnostics.some((d) => d.category === ts.DiagnosticCategory.Error)) throw new Error("TS 语法校验失败");
  const sf = ts.createSourceFile("canonical.js", res.outputText, ts.ScriptTarget.ESNext, false, isTsx ? ts.ScriptKind.JSX : ts.ScriptKind.JS);
  const printed = ts.createPrinter({ removeComments: true }).printFile(sf).trim();
  return printed === "export {};" ? "" : printed;
}
if (!git(["rev-parse", "--git-dir"]).ok) fail("repo-root 不是有效 git 仓库");
if (!git(["cat-file", "-e", `${sha}^{commit}`]).ok) fail(`目标提交 ${sha.slice(0, 12)} 不存在`);
if (!git(["cat-file", "-e", `${baseCommit}^{commit}`]).ok) fail(`基线提交 ${baseCommit.slice(0, 12)} 不存在`);
for (const f of files) {
  const nf = String(f).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!TS_EXT_RE.test(nf)) fail(`核心计费文件 ${nf} 不是 TypeScript 源码`);
  const hasNew = git(["cat-file", "-e", `${sha}:${nf}`]).ok;
  const hasOld = git(["cat-file", "-e", `${baseCommit}:${nf}`]).ok;
  if (!hasNew && !hasOld) fail(`无法在基线或目标提交定位 ${nf}`);
  const newR = hasNew ? git(["show", `${sha}:${nf}`]) : { ok: true, out: "" };
  const oldR = hasOld ? git(["show", `${baseCommit}:${nf}`]) : { ok: true, out: "" };
  if (!newR.ok || !oldR.ok) fail(`读取 ${nf} 的 git 对象失败`);
  if (oldR.out === newR.out) fail(`未检测到 ${nf} 在基线与目标提交之间的内容差异`);
  try {
    if (canonicalRuntimeJs(oldR.out, path.basename(nf)) !== canonicalRuntimeJs(newR.out, path.basename(nf))) {
      fail(`核心计费文件 ${nf} 包含运行时代码变更（非纯注释/类型声明），需人工确认`);
    }
  } catch (err) { fail(`解析 ${nf} AST 失败（${err instanceof Error ? err.message : "unknown"}）`); }
}
console.log(JSON.stringify({ ok: true, reason: "ok" }));
' "$ts_pkg" "$repo_root" "$sha" "$base_sha" "$files_json" 2>/dev/null)"
  rc=$?
  set -e
  if [[ "$rc" -ne 0 || "$out" != \{* ]]; then printf '{"ok":false,"reason":"TS 语法树纯类型校验执行异常，按 fail-closed 拦截"}\n'; return 0; fi
  printf '%s\n' "$out"
}

cmd_check_blast_radius() {
  local branch="" voucher="" sql_snippet="" repo_root="." sha="" base_ref="" files_json="" files_nul=0
  local -a raw_files=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch) branch="${2:-}"; shift 2 ;;
      --voucher) voucher="${2:-}"; shift 2 ;;
      --sql) sql_snippet="${2:-}"; shift 2 ;;
      --repo-root) repo_root="${2:-}"; shift 2 ;;
      --sha) sha="${2:-}"; shift 2 ;;
      --base-ref) base_ref="${2:-}"; shift 2 ;;
      --files-json) files_json="${2:-}"; shift 2 ;;
      --files-nul) files_nul=1; shift ;;
      --files) shift; while [[ $# -gt 0 && "$1" != --* ]]; do raw_files+=("$1"); shift; done ;;
      *) die_usage "unknown check-blast-radius argument: $1" ;;
    esac
  done
  [[ -n "$branch" ]] || die_usage "check-blast-radius requires --branch <name>"
  local st_json_br="" st_status_br="" st_reason_br=""
  st_json_br="$(_inspect_single_trunk_dogfood)"
  mapfile -d '' -t _st_br < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.stdout.buffer.write(b"".join(str(d.get(k) or "").encode("utf-8")+b"\x00" for k in ("status","reason")))' "$st_json_br")
  st_status_br="${_st_br[0]:-invalid_config}"
  st_reason_br="${_st_br[1]:-}"
  if [[ "$st_status_br" == "prod_blocked" ]]; then
    python3 -c 'import json,sys; print(json.dumps({"ok":False,"classification":"absolute_reject","code":"COMMERCIAL_BRANCH_HARD_LOCK","branch":sys.argv[1],"message":"Physical hard-lock: production host is strictly off-limits"+(f" ({sys.argv[2]})" if sys.argv[2] else "")},ensure_ascii=False))' "$branch" "$st_reason_br" >&2
    exit 21
  fi
  local ts actor tmp_files_nul="" check_res rc=0 phase1_out="" phase1_rc=0 resolved_base_sha=""
  ts="$(now_iso)"; actor="$(actor_name)"
  resolved_base_sha="$(_resolve_exact_base_sha "$repo_root" "$sha" "$base_ref")"
  tmp_files_nul="$(mktemp "${TMPDIR:-/tmp}/oc-blast-files.XXXXXX")"
  if [[ "$files_nul" == "1" ]]; then cat >"$tmp_files_nul"
  elif (( ${#raw_files[@]} > 0 )); then printf '%s\0' "${raw_files[@]}" >"$tmp_files_nul"; fi

  set +e
  phase1_out="$(_pending_approval_py blast_p1 "$branch" "$tmp_files_nul" "$files_json" "$sql_snippet" "$repo_root" "$sha" "$base_ref" "$resolved_base_sha" "$voucher")"
  phase1_rc=$?
  set -e
  rm -f -- "$tmp_files_nul" 2>/dev/null || true
  if [[ "$phase1_rc" -eq 2 ]]; then die_usage "check-blast-radius invalid file path"; fi
  [[ "$phase1_rc" -eq 0 && "$phase1_out" == \{* ]] || die_gate "check-blast-radius internal error"

  local p1_phase=""
  p1_phase="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("phase",""))' "$phase1_out")"
  if [[ "$p1_phase" == "final" ]]; then
    local p1_exit=""
    p1_exit="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("exitCode",1))' "$phase1_out")"
    check_res="$(python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["payload"], ensure_ascii=False))' "$phase1_out")"
    if [[ "$p1_exit" -ne 0 ]]; then
      append_audit_safe "$(python3 -c 'import json,sys; t,a,b,raw=sys.argv[1:]; d=json.loads(raw); print(json.dumps({"ts":t,"action":"check_blast_radius","actor":a,"branch":b,"code":d.get("code","BLOCKED"),"classification":d.get("classification"),"outcome":"blocked"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$branch" "$check_res")"
      printf '%s\n' "$check_res" >&2; exit 1
    fi
    append_audit_safe "$(python3 -c 'import json,sys; t,a,b,s,raw=sys.argv[1:]; d=json.loads(raw); is_nc=bool(d.get("autoApprovedNonCoreBilling")); is_ba=bool(d.get("billingAdvisoryPass")); out="ok_billing_advisory" if is_ba else ("ok_auto_noncore_billing" if is_nc else "ok"); ev={"ts":t,"action":"check_blast_radius","actor":a,"branch":b,"classification":"auto_pass","outcome":out}; (ev.update({"sha":s}) if s else None); (ev.update({"billingFiles":d.get("billingFiles")}) if is_ba else None); (ev.update({"nonCoreBillingFiles":d.get("nonCoreBillingFiles")}) if is_nc else None); print(json.dumps(ev, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$branch" "$sha" "$check_res")"
    printf '%s\n' "$check_res"; return 0
  fi

  local core_ast_eligible="0" core_json="[]"
  core_ast_eligible="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print("1" if (not d["ddlHits"] and d["coreBillingHits"]) else "0")' "$phase1_out")"
  core_json="$(python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["coreBillingHits"], ensure_ascii=False))' "$phase1_out")"

  local ts_check_json='{"ok":false,"reason":""}'
  if [[ "$core_ast_eligible" == "1" && "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    if [[ -z "$resolved_base_sha" ]]; then
      ts_check_json='{"ok":false,"reason":"无法确定精确比较基线 baseSha，按保守策略转人工确认"}'
    else
      ts_check_json="$(_verify_noncore_ts_only_diff "$repo_root" "$sha" "$resolved_base_sha" "$core_json")"
    fi
  fi

  set +e
  check_res="$(_pending_approval_py blast_p3 "$branch" "$phase1_out" "$ts_check_json" "$voucher" "$VOUCHERS_DIR" "$ts" "$sha" "$repo_root" "$resolved_base_sha" "$base_ref")"
  rc=$?
  set -e
  if [[ "$rc" -ne 0 ]]; then
    append_audit_safe "$(python3 -c 'import json,sys; t,a,b,raw=sys.argv[1:]; d=json.loads(raw) if raw.startswith("{") else {}; print(json.dumps({"ts":t,"action":"check_blast_radius","actor":a,"branch":b,"code":d.get("code","BLOCKED"),"classification":d.get("classification"),"outcome":"blocked"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$branch" "$check_res")"
    printf '%s\n' "$check_res" >&2; exit 1
  fi
  append_audit_safe "$(python3 -c 'import json,sys; t,a,b,s,raw=sys.argv[1:]; d=json.loads(raw) if raw.startswith("{") else {}; out="ok_semantic_no_runtime_billing" if d.get("semanticNoRuntimeBillingChange") else ("ok_auto_noncore_billing" if d.get("autoApprovedNonCoreBilling") else "ok"); ev={"ts":t,"action":"check_blast_radius","actor":a,"branch":b,"classification":d.get("classification"),"outcome":out}; (ev.update({"sha":s}) if s else None); (ev.update({"coreBillingFiles":d.get("coreBillingFiles")}) if d.get("semanticNoRuntimeBillingChange") else None); (ev.update({"nonCoreBillingFiles":d.get("nonCoreBillingFiles")}) if d.get("autoApprovedNonCoreBilling") else None); (ev.update({"voucherId":d["voucherId"]}) if d.get("voucherId") else None); (ev.update({"voucherIds":d["voucherIds"]}) if d.get("voucherIds") else None); (ev.update({"voucherAutoDiscovered":bool(d["voucherAutoDiscovered"])}) if "voucherAutoDiscovered" in d else None); (ev.update({"voucherContentMatched":bool(d["voucherContentMatched"])}) if "voucherContentMatched" in d else None); print(json.dumps(ev, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$branch" "$sha" "$check_res")"
  printf '%s\n' "$check_res"
}

# ── Gate 3b: Structured Pending Approvals Queue (OCV5-914) ─────────────────
# Single shared Python engine for blast_p1/blast_p3/record/list/decide_prep/decide_commit/reconcile/update_resume/resolve
_pending_approval_py() {
  local st_json=""
  st_json="$(_inspect_single_trunk_dogfood)"
  OC_GOV_ROOT_RESOLVED="$GOV_ROOT" OC_SINGLE_TRUNK_STATE_JSON="$st_json" OC_GOVERNOR_STRICT_BILLING_LOCK="${OC_GOVERNOR_STRICT_BILLING_LOCK:-0}" python3 - "$@" <<'PY'
import datetime as dt, hashlib, hmac, json, os, pathlib, re, secrets, socket, stat, subprocess, sys
op, args = sys.argv[1], sys.argv[2:]
SHA40_RE, SHA64_RE = re.compile(r"^[0-9a-f]{40}$"), re.compile(r"^[0-9a-f]{64}$")
ID_RE, ID_FILE_RE = re.compile(r"^gov-[a-z0-9_-]{4,80}$"), re.compile(r"^gov-[a-z0-9_-]{4,80}\.json$")
VOUCHER_FILE_RE = re.compile(r"^bv-[a-z0-9_-]{4,64}\.json$")
MAX_BYTES = 256 * 1024
VALID_STATUSES = {"pending", "approving", "approved", "rejected", "expired", "reconcile_required"}
TEST_FILE_RE = re.compile(r"^packages/commercial/src/(?:billing|payment)/(?:.*/)?__tests__/.*\.(?:test|spec)\.[cm]?[jt]sx?$|^packages/commercial/src/(?:billing|payment)/.*\.(?:test|spec)\.[cm]?[jt]sx?$")
BILLING_DIR_RE, PAYMENT_DIR_RE = re.compile(r"^packages/commercial/src/billing/"), re.compile(r"^packages/commercial/src/payment/")
BILLING_CORE_EXTRA_PATHS = frozenset({"packages/protocol/src/serviceTiers.ts"})
DEFAULT_BILLING_NONCORE_ALLOWLIST = frozenset(f"packages/commercial/src/billing/{n}" for n in ("apiKeyMessageAudit.ts", "apiKeyUsageReport.ts", "ledgerRowContext.ts", "usageReport.ts"))
def _load_billing_noncore_allowlist() -> frozenset[str]:
    p = pathlib.Path(os.environ.get("OC_GOV_ROOT_RESOLVED") or "/opt/openclaude/harness-gate") / "referee" / "arch" / "a0-protected-paths.json"
    if not os.path.lexists(p): return DEFAULT_BILLING_NONCORE_ALLOWLIST
    try:
        st, skip_owner = os.lstat(p), os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1"
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or (st.st_mode & 0o022) != 0 or (not skip_owner and os.geteuid() == 0 and str(p).startswith("/opt/openclaude/") and st.st_uid != 0): return DEFAULT_BILLING_NONCORE_ALLOWLIST
        raw = (json.loads(p.read_text(encoding="utf-8")) or {}).get("billingNonCoreAllowlist")
        if isinstance(raw, list) and all(isinstance(x, str) and x.startswith("packages/commercial/src/billing/") for x in raw): return frozenset(x.replace("\\", "/").lstrip("./") for x in raw)
    except Exception: pass
    return DEFAULT_BILLING_NONCORE_ALLOWLIST
BILLING_NONCORE_ALLOWLIST = _load_billing_noncore_allowlist()
def _classify_billing(f: str, nf: str, core_b: list, noncore_b: list):
    if TEST_FILE_RE.search(nf): return
    if nf in BILLING_CORE_EXTRA_PATHS or PAYMENT_DIR_RE.search(nf) or (BILLING_DIR_RE.search(nf) and nf not in BILLING_NONCORE_ALLOWLIST): core_b.append(f)
    elif BILLING_DIR_RE.search(nf): noncore_b.append(f)

# OCV5-1194: Deterministic destructive-DDL mechanical blacklist (replaces narrow syntax whitelist & removes LLM audit gate).
# Safely tokenizes comments/strings/identifiers/dollar-quotes, tracks file-local TEMP/TEMPORARY tables,
# recursively inspects DO $$ ... $$ anonymous blocks and EXECUTE string literals, and blocks ONLY truly destructive
# or rolling-upgrade-breaking operations:
#   1. DROP TABLE (non-temp) / DROP DATABASE / DROP SCHEMA
#   2. TRUNCATE (non-temp)
#   3. ALTER TABLE ... DROP [COLUMN] (allows DROP CONSTRAINT / DEFAULT / NOT NULL / IDENTITY / EXPRESSION)
#   4. ALTER TABLE ... RENAME TO / RENAME [COLUMN] ... TO (allows RENAME CONSTRAINT)
#   5. ALTER TABLE ... ALTER [COLUMN] ... [SET DATA] TYPE
#   6. ALTER TABLE ... ADD [COLUMN] ... NOT NULL without DEFAULT (or GENERATED ALWAYS AS)
#   7. Unqualified DELETE FROM <table> without WHERE
#   8. Unterminated SQL comments / string quotes / dollar-quotes (fail-closed)
# Routine non-destructive migrations (CREATE TABLE/INDEX/FUNCTION/TRIGGER/VIEW/TYPE/SEQUENCE, ALTER ADD COLUMN,
# ADD/VALIDATE/DROP CONSTRAINT, GRANT/REVOKE, INSERT/UPDATE, conditional DELETE ... WHERE, idempotent DO blocks)
# pass deterministically in milliseconds with zero LLM calls.
DO_BLOCK_RE = re.compile(r"^DO\s+(?:LANGUAGE\s+(?:'plpgsql'|plpgsql)\s+)?(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)([\s\S]*)\1(?:\s+LANGUAGE\s+(?:'plpgsql'|plpgsql))?\s*$", re.IGNORECASE)
_TEMP_TABLE_CREATE_RE = re.compile(r"^CREATE\s+(?:GLOBAL\s+|LOCAL\s+)?TEMP(?:ORARY)?\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:\"(?:\"\"|[^\"])+\"|[A-Za-z_][\w$]*)(?:\.(?:\"(?:\"\"|[^\"])+\"|[A-Za-z_][\w$]*))?)", re.IGNORECASE)
_DROP_TABLE_RE = re.compile(r"\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(.+?)(?:\s+(?:CASCADE|RESTRICT)\s*$|$)", re.IGNORECASE)
_DROP_DB_SCHEMA_RE = re.compile(r"\bDROP\s+(?:DATABASE|SCHEMA)\b", re.IGNORECASE)
_TRUNCATE_RE = re.compile(r"\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(.+?)(?:\s+(?:RESTART\s+IDENTITY|CONTINUE\s+IDENTITY|CASCADE|RESTRICT)\b|$)", re.IGNORECASE)
_ALTER_DROP_COL_RE = re.compile(r"\bDROP\s+(?:COLUMN\s+(?:IF\s+EXISTS\s+)?|(?:IF\s+EXISTS\s+)?(?!(?:CONSTRAINT|DEFAULT|IDENTITY|EXPRESSION|NOT\s+NULL)\b))(?:(?:\"_id_\"|[A-Za-z_][\w$]*))", re.IGNORECASE)
_ALTER_RENAME_RE = re.compile(r"\bRENAME\s+(?:TO\b|COLUMN\b|(?!(?:CONSTRAINT)\b)(?:\"_id_\"|[A-Za-z_][\w$]*)\s+TO\b)", re.IGNORECASE)
_ALTER_COL_TYPE_RE = re.compile(r"\bALTER\s+(?:COLUMN\s+)?(?:\"_id_\"|[A-Za-z_][\w$]*)\s+(?:SET\s+DATA\s+)?TYPE\b", re.IGNORECASE)
_EXEC_LITERAL_RE = re.compile(r"'((?:''|[^'])*)'|(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)([\s\S]*?)\2")
_EXEC_DESTRUCTIVE_RE = re.compile(r"(?:^|;)\s*(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)\b|TRUNCATE\b|ALTER\s+TABLE\b[\s\S]*\b(?:DROP\s+COLUMN\b|RENAME\s+TO\b|RENAME\s+COLUMN\b|SET\s+DATA\s+TYPE\b|ALTER\s+(?:COLUMN\s+)?\S+\s+TYPE\b))", re.IGNORECASE)

def _split_sql_stmts(sql_text: str) -> tuple[bool, str, list[str]]:
    stmts, buf, i, n, in_sq, in_eq, in_dq, dtag, bc = [], [], 0, len(sql_text), False, False, False, None, 0
    while i < n:
        ch = sql_text[i]
        if bc > 0:
            if sql_text[i:i+2] == "/*": bc += 1; i += 2
            elif sql_text[i:i+2] == "*/": bc -= 1; i += 2; buf.append(" ")
            else: i += 1
        elif in_eq:
            buf.append(ch)
            if ch == "\\" and i + 1 < n: buf.append(sql_text[i+1]); i += 2
            elif ch == "'" and i + 1 < n and sql_text[i+1] == "'": buf.append("'"); i += 2
            else: in_eq = (ch != "'"); i += 1
        elif in_sq or in_dq:
            q = "'" if in_sq else '"'; buf.append(ch)
            if ch == q and i + 1 < n and sql_text[i+1] == q: buf.append(q); i += 2
            else: in_sq, in_dq, i = (False if ch == q else in_sq), (False if ch == q else in_dq), i + 1
        elif dtag is not None:
            if sql_text.startswith(dtag, i): buf.append(dtag); i += len(dtag); dtag = None
            else: buf.append(ch); i += 1
        elif sql_text[i:i+2] == "--": nl = sql_text.find("\n", i); i = n if nl < 0 else nl + 1; buf.append(" ")
        elif sql_text[i:i+2] == "/*": bc = 1; i += 2
        elif ch in ("E", "e") and i + 1 < n and sql_text[i+1] == "'" and (i == 0 or not (sql_text[i-1].isalnum() or sql_text[i-1] in ("_", "$"))): in_eq = True; buf.append("E'"); i += 2
        elif ch == "'": in_sq = True; buf.append(ch); i += 1
        elif ch == '"': in_dq = True; buf.append(ch); i += 1
        elif ch == "$":
            m = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", sql_text[i:])
            if m: dtag = m.group(0); buf.append(dtag); i += len(dtag)
            else: buf.append(ch); i += 1
        elif ch == ";": stmts.append("".join(buf).strip()); buf = []; i += 1
        else: buf.append(ch); i += 1
    if bc > 0 or in_sq or in_eq or in_dq or dtag is not None: return False, "SQL 语法存在未闭合注释或引号（fail-closed）", []
    if "".join(buf).strip(): stmts.append("".join(buf).strip())
    return True, "ok", stmts

def _norm_table_ident(raw: str) -> str:
    s = raw.strip().split()[-1] if raw.strip() else ""
    if "." in s:
        s = s.split(".")[-1]
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        s = s[1:-1].replace('""', '"')
    return s.lower()

def _strip_dollar_bodies(sql_text: str) -> str:
    return re.sub(r"(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)[\s\S]*?\1", " '' ", sql_text)

def _sanitize_sql(norm: str) -> str:
    no_dq_body = _strip_dollar_bodies(norm)
    return re.sub(r'"(?:""|[^"])*"', '"_id_"', re.sub(r"[Ee]'(?:\\.|''|[^'\\])*'|'(?:''|[^'])*'", "''", no_dq_body))

def _split_top_level_commas(text: str) -> list[str]:
    clauses, depth, cur = [], 0, []
    for ch in text:
        if ch == "," and depth == 0:
            clauses.append("".join(cur).strip())
            cur = []
        else:
            if ch == "(": depth += 1
            elif ch == ")": depth = max(0, depth - 1)
            cur.append(ch)
    if cur:
        clauses.append("".join(cur).strip())
    return clauses

def _strip_leading_cte(sanitized: str) -> str:
    s = sanitized.strip()
    if not re.match(r"^WITH\b", s, re.IGNORECASE):
        return s
    i, n = 4, len(s)
    m_rec = re.match(r"\s+RECURSIVE\b", s[i:], re.IGNORECASE)
    if m_rec:
        i += m_rec.end()
    while i < n:
        m_as = re.search(r"\bAS\s*(?:(?:NOT\s+)?MATERIALIZED\s*)?\(", s[i:], re.IGNORECASE)
        if not m_as:
            break
        i += m_as.end()
        depth = 1
        while i < n and depth > 0:
            if s[i] == "(": depth += 1
            elif s[i] == ")": depth -= 1
            i += 1
        while i < n and s[i].isspace():
            i += 1
        if i < n and s[i] == ",":
            i += 1
            continue
        return s[i:].strip()
    return s

def _check_single_safe_ddl(raw_stmt: str, temp_tables: set[str], in_do: bool = False) -> tuple[bool, str]:
    norm = re.sub(r"\s+", " ", raw_stmt).strip()
    if not norm:
        return True, "ok"
    m_tmp = _TEMP_TABLE_CREATE_RE.match(norm)
    if m_tmp:
        temp_tables.add(_norm_table_ident(m_tmp.group(1)))
        return True, "ok"
    if re.match(r"^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b", norm, re.IGNORECASE):
        return True, "ok"
    if in_do and re.match(r"^EXECUTE\b", norm, re.IGNORECASE):
        for lm in _EXEC_LITERAL_RE.finditer(raw_stmt):
            lit = lm.group(1) if lm.group(1) is not None else (lm.group(3) or "")
            lit_clean = re.sub(r"\s+", " ", lit).strip()
            if re.match(r"^(?:GRANT|REVOKE|COMMENT\s+ON)\b", lit_clean, re.IGNORECASE):
                continue
            if _EXEC_DESTRUCTIVE_RE.search(lit_clean):
                return False, f"检测到破坏性动态 DDL（EXECUTE）: {norm[:80]}"
        return True, "ok"
    sanitized = _sanitize_sql(norm)
    if _DROP_DB_SCHEMA_RE.search(sanitized):
        return False, f"检测到破坏性 DDL（DROP DATABASE/SCHEMA）: {norm[:80]}"
    m_drop_tbl = _DROP_TABLE_RE.search(norm)
    if m_drop_tbl and re.match(r"^(?:DROP\s+TABLE\b)", sanitized, re.IGNORECASE):
        targets = [_norm_table_ident(part) for part in m_drop_tbl.group(1).split(",") if part.strip()]
        if not targets or any(t not in temp_tables for t in targets):
            return False, f"检测到破坏性 DDL（DROP TABLE）: {norm[:80]}"
        return True, "ok"
    m_trunc = _TRUNCATE_RE.search(norm)
    if m_trunc and re.match(r"^TRUNCATE\b", sanitized, re.IGNORECASE):
        targets = [_norm_table_ident(part) for part in m_trunc.group(1).split(",") if part.strip()]
        if not targets or any(t not in temp_tables for t in targets):
            return False, f"检测到破坏性 DDL（TRUNCATE）: {norm[:80]}"
        return True, "ok"
    if re.match(r"^ALTER\s+TABLE\b", sanitized, re.IGNORECASE):
        head_m = re.match(r"^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:\"_id_\"|[A-Za-z_][\w$]*)(?:\.(?:\"_id_\"|[A-Za-z_][\w$]*))?\s*", sanitized, re.IGNORECASE)
        body = sanitized[head_m.end():] if head_m else sanitized
        for cl in _split_top_level_commas(body):
            if _ALTER_DROP_COL_RE.match(cl):
                return False, f"检测到破坏性 DDL（ALTER TABLE DROP COLUMN）: {norm[:80]}"
            if _ALTER_RENAME_RE.match(cl):
                return False, f"检测到破坏性 DDL（ALTER TABLE RENAME）: {norm[:80]}"
            if _ALTER_COL_TYPE_RE.match(cl):
                return False, f"检测到破坏性 DDL（ALTER COLUMN TYPE）: {norm[:80]}"
            if re.match(r"^ADD\s+(?:COLUMN\s+)?(?!CONSTRAINT\b)", cl, re.IGNORECASE):
                if re.search(r"\bNOT\s+NULL\b", cl, re.IGNORECASE) and not re.search(r"\b(?:DEFAULT|GENERATED\s+ALWAYS\s+AS)\b", cl, re.IGNORECASE):
                    return False, f"检测到破坏性 DDL（无 DEFAULT 的 NOT NULL 列变更）: {norm[:80]}"
    main_stmt = _strip_leading_cte(sanitized)
    if re.match(r"^DELETE\s+FROM\b", main_stmt, re.IGNORECASE):
        depth, top_chunks = 0, []
        for ch in main_stmt:
            if ch == "(": depth += 1
            elif ch == ")": depth = max(0, depth - 1)
            elif depth == 0: top_chunks.append(ch)
        top_sql = "".join(top_chunks)
        if not re.search(r"\bWHERE\b", top_sql, re.IGNORECASE):
            return False, f"检测到破坏性 DML（无 WHERE 条件的整表 DELETE FROM）: {norm[:80]}"
    return True, "ok"

def _strip_plpgsql_prefixes(stmt: str) -> str:
    s = stmt.strip()
    while s:
        m_decl = re.match(r"^DECLARE\b[\s\S]*?\bBEGIN\b\s*", s, re.IGNORECASE)
        if m_decl:
            s = s[m_decl.end():].strip(); continue
        m_blk = re.match(r"^(?:BEGIN|ELSE|END\s+IF|END\s+LOOP|END\s+CASE|END|LOOP)\b\s*", s, re.IGNORECASE)
        if m_blk:
            s = s[m_blk.end():].strip(); continue
        m_if = re.match(r"^(?:IF|ELSIF)\b[\s\S]*?\bTHEN\b\s*", s, re.IGNORECASE)
        if m_if:
            s = s[m_if.end():].strip(); continue
        m_exc = re.match(r"^EXCEPTION\s+WHEN\b[\s\S]*?\bTHEN\b\s*", s, re.IGNORECASE)
        if m_exc:
            s = s[m_exc.end():].strip(); continue
        m_for = re.match(r"^FOR\b[\s\S]*?\bLOOP\b\s*", s, re.IGNORECASE)
        if m_for:
            s = s[m_for.end():].strip(); continue
        break
    return s

def is_safe_ddl_sql(sql_text: str) -> tuple[bool, str]:
    ok, err, stmts = _split_sql_stmts(sql_text)
    if not ok: return False, err
    temp_tables: set[str] = set()
    for st in stmts:
        if not st: continue
        norm = re.sub(r"\s+", " ", st).strip()
        if re.match(r"^DO\b", norm, re.IGNORECASE):
            m = DO_BLOCK_RE.match(st.strip())
            if not m:
                return False, f"SQL 匿名块语法无法解析（fail-closed）: {norm[:80]}"
            i_ok, i_err, inner = _split_sql_stmts(m.group(2))
            if not i_ok: return False, i_err
            in_decl = False
            for ist in inner:
                s = ist.strip()
                if not s: continue
                if not in_decl and re.match(r"^DECLARE\b", s, re.IGNORECASE) and not re.search(r"\bBEGIN\b", s, re.IGNORECASE):
                    in_decl = True
                    continue
                if in_decl:
                    bm = re.search(r"\bBEGIN\b", s, re.IGNORECASE)
                    if not bm:
                        continue
                    in_decl = False
                    s = s[bm.end():].strip()
                s = _strip_plpgsql_prefixes(s)
                if not s: continue
                s_ok, s_msg = _check_single_safe_ddl(s, temp_tables, in_do=True)
                if not s_ok: return False, s_msg
            continue
        s_ok, s_msg = _check_single_safe_ddl(st, temp_tables, in_do=False)
        if not s_ok: return False, s_msg
    return True, "ok"

def parse_lossless_files(nul_path: str, files_json: str) -> list[str]:
    raw_list = []
    if files_json:
        try: parsed = json.loads(files_json)
        except Exception: sys.stderr.write("INVALID_FILES_JSON\n"); sys.exit(2)
        if not isinstance(parsed, list): sys.stderr.write("INVALID_FILES_JSON\n"); sys.exit(2)
        raw_list = parsed
    elif nul_path and os.path.isfile(nul_path):
        raw_list = [tok.decode("utf-8", errors="strict") for tok in pathlib.Path(nul_path).read_bytes().split(b"\x00") if tok]
    seen, out = set(), []
    for p in raw_list:
        if not isinstance(p, str) or not p: sys.stderr.write("INVALID_FILE_PATH: empty path\n"); sys.exit(2)
        if "\n" in p or "\r" in p or "\x00" in p: sys.stderr.write(f"INVALID_FILE_PATH: control chars forbidden in {p!r}\n"); sys.exit(2)
        if p not in seen: seen.add(p); out.append(p)
    return out

def norm_rel(p: str) -> str:
    s = p.replace("\\", "/")
    while s.startswith("./"): s = s[2:]
    return s
AUTO_MIGRATION_DIR_RE = re.compile(r"(?:^|/)migrations/", re.IGNORECASE)
NON_AUTO_SQL_DIR_RE = re.compile(r"(?:^|/)(?:rollbacks|manual|compensations|deferred|__tests__)/", re.IGNORECASE)
SQL_TEST_FILE_RE = re.compile(r"(?:\.test|\.spec)\.", re.IGNORECASE)
def is_auto_executed_sql_migration(nf: str) -> bool:
    s = norm_rel(nf)
    if not s: return False
    if NON_AUTO_SQL_DIR_RE.search(s) or SQL_TEST_FILE_RE.search(s): return False
    return bool(AUTO_MIGRATION_DIR_RE.search(s)) and s.lower().endswith(".sql")
def parse_agent_audit(raw: str):
    if not raw or not raw.strip(): return None
    try: d = json.loads(raw)
    except Exception: sys.stderr.write("INVALID_AGENT_AUDIT_JSON: malformed JSON\n"); sys.exit(2)
    if not isinstance(d, dict): sys.stderr.write("INVALID_AGENT_AUDIT_JSON: expected object\n"); sys.exit(2)
    verdict = d.get("verdict")
    model = d.get("model")
    summary = d.get("summary")
    checked_at = d.get("checkedAt")
    if verdict not in ("approve", "reject", "error") or not isinstance(model, str) or not model.strip() or not isinstance(summary, str) or not summary.strip() or not isinstance(checked_at, str) or not checked_at.strip():
        sys.stderr.write("INVALID_AGENT_AUDIT_JSON: missing required fields\n"); sys.exit(2)
    out = {"verdict": verdict, "model": model.strip(), "summary": " ".join(summary.replace("\r", " ").replace("\n", " ").split()).strip()[:500], "checkedAt": checked_at.strip()}
    if isinstance(d.get("reason"), str) and d["reason"].strip():
        out["reason"] = " ".join(d["reason"].replace("\r", " ").replace("\n", " ").split()).strip()[:1600]
    if d.get("riskLevel") in ("low", "medium", "high"):
        out["riskLevel"] = d["riskLevel"]
    if isinstance(d.get("error"), str) and d["error"].strip():
        out["error"] = " ".join(d["error"].replace("\r", " ").replace("\n", " ").split()).strip()[:600]
    dur = d.get("durationMs")
    if isinstance(dur, (int, float)) and not isinstance(dur, bool) and dur >= 0:
        out["durationMs"] = int(dur)
    ar = d.get("auditRound")
    if isinstance(ar, int) and not isinstance(ar, bool) and ar >= 1:
        out["auditRound"] = ar
    mar = d.get("maxAuditRounds")
    if isinstance(mar, int) and not isinstance(mar, bool) and mar >= 1:
        out["maxAuditRounds"] = mar
    cid = d.get("convergenceId")
    if isinstance(cid, str) and re.fullmatch(r"conv-[0-9a-f]{16}", cid.strip()):
        out["convergenceId"] = cid.strip()
    if d.get("cachedRound1") is True:
        out["cachedRound1"] = True
    if d.get("cachedApproved") is True:
        out["cachedApproved"] = True
    if isinstance(d.get("code"), str) and d["code"].strip():
        out["code"] = d["code"].strip()[:80]
    if isinstance(d.get("blockers"), list):
        clean_b = []
        for idx, b in enumerate(d["blockers"][:24], start=1):
            if isinstance(b, dict):
                clean_b.append({
                    "id": str(b.get("id") or f"B{idx}").strip()[:32],
                    "file": str(b.get("file") or "").strip()[:240],
                    "issue": " ".join(str(b.get("issue") or "").replace("\r", " ").replace("\n", " ").split()).strip()[:480],
                    "fix": " ".join(str(b.get("fix") or "").replace("\r", " ").replace("\n", " ").split()).strip()[:480],
                })
        out["blockers"] = clean_b
    if isinstance(d.get("blockerVerdicts"), list):
        out["blockerVerdicts"] = [bv for bv in d["blockerVerdicts"][:32] if isinstance(bv, dict)]
    if isinstance(d.get("newRegressions"), list):
        out["newRegressions"] = [nr for nr in d["newRegressions"][:16] if isinstance(nr, dict)]
    return out
def norm_branch_name(b: str) -> str: return re.sub(r"^(?:refs/heads/|origin/)", "", str(b or "").strip())
_ST_STATE = json.loads(os.environ.get("OC_SINGLE_TRUNK_STATE_JSON") or '{"status":"invalid_config","host":"","trunkBranch":null}')
def _single_trunk_dogfood_trunk() -> str | None:
    if _ST_STATE.get("status") == "active" and isinstance(_ST_STATE.get("trunkBranch"), str) and _ST_STATE["trunkBranch"].strip():
        return _ST_STATE["trunkBranch"].strip()
    return None
def is_commercial_branch(nb: str) -> bool:
    if _ST_STATE.get("status") == "prod_blocked": return True
    if not (nb == "feat/v5-aurora-rewrite" or "v5-aurora-rewrite" in nb): return False
    allowed = _single_trunk_dogfood_trunk()
    return allowed != nb
def canonical_sort(val):
    if isinstance(val, list): return [canonical_sort(x) for x in val]
    return {k: canonical_sort(val[k]) for k in sorted(val.keys())} if isinstance(val, dict) else val
def compute_sig(doc: dict) -> str: return hashlib.sha256(("pending-approval-v1\n" + json.dumps(canonical_sort({k: v for k, v in doc.items() if k != "sha256"}), separators=(",", ":"), ensure_ascii=False)).encode("utf-8")).hexdigest()
def verify_sig(doc: dict) -> bool: return bool(re.fullmatch(r"[0-9a-f]{64}", str(doc.get("sha256") or ""))) and hmac.compare_digest(str(doc.get("sha256") or ""), compute_sig(doc))

def write_exclusive_atomic(target: pathlib.Path, content: str):
    tmp_path = target.parent / f".{target.name}.tmp.{os.getpid()}.{secrets.token_hex(6)}"
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content); fh.flush(); os.fsync(fh.fileno())
        os.chmod(str(tmp_path), 0o644)
        os.replace(str(tmp_path), str(target))
    except Exception:
        try: os.unlink(str(tmp_path))
        except OSError: pass
        raise

def load_verified(pending_dir: str, approval_id: str) -> tuple[pathlib.Path, dict]:
    root = pathlib.Path(pending_dir).resolve()
    fpath = root / f"{approval_id}.json"
    if fpath.parent != root or not ID_RE.fullmatch(approval_id): sys.stderr.write("INVALID_APPROVAL_PATH\n"); sys.exit(2)
    if not os.path.lexists(fpath): sys.stderr.write(f"NOT_FOUND: pending approval {approval_id} not found\n"); sys.exit(10)
    st = os.lstat(fpath)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or fpath.resolve().parent != root: sys.stderr.write(f"INVALID_APPROVAL_FILE: {approval_id}\n"); sys.exit(10)
    try: doc = json.loads(fpath.read_text(encoding="utf-8"))
    except Exception: sys.stderr.write(f"INVALID_JSON: {approval_id}\n"); sys.exit(11)
    if not isinstance(doc, dict) or doc.get("schemaVersion") != 1 or doc.get("id") != approval_id: sys.stderr.write(f"INVALID_SCHEMA: {approval_id}\n"); sys.exit(11)
    if not verify_sig(doc): sys.stderr.write(f"APPROVAL_TAMPERED: sha256 mismatch for {approval_id}\n"); sys.exit(12)
    return fpath, doc

def run_git(repo_dir: str, git_args: list[str]):
    if not repo_dir or not os.path.isdir(repo_dir): return None
    try: return subprocess.run(["git", "-C", repo_dir, "-c", "safe.directory=*", *git_args], capture_output=True, text=True, encoding="utf-8", errors="replace")
    except Exception: return None

def is_safe_vouchers_dir(vouchers_dir: str):
    if not vouchers_dir or not os.path.lexists(vouchers_dir): return None
    vdir_abs = os.path.abspath(vouchers_dir)
    chain = [d for d in dict.fromkeys((vdir_abs, os.path.dirname(vdir_abs), os.path.dirname(os.path.dirname(vdir_abs)))) if d and d != os.path.dirname(d)]
    stats = []
    for d in chain:
        try: dst = os.lstat(d)
        except OSError: return None
        if stat.S_ISLNK(dst.st_mode) or not stat.S_ISDIR(dst.st_mode): return None
        stats.append(dst)
    try: vdir_res = pathlib.Path(vouchers_dir).resolve()
    except Exception: return None
    skip_owner = os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1"
    in_opt = vdir_abs.startswith("/opt/openclaude/") or str(vdir_res).startswith("/opt/openclaude/")
    if not skip_owner and os.geteuid() == 0 and in_opt and any(dst.st_uid != 0 or (dst.st_mode & 0o022) != 0 for dst in stats): return None
    return vdir_res, in_opt

REGULAR_GIT_MODES = frozenset({"100644", "100755"})

def _git_commit_exists_in_repo(repo_dir: str, c_sha: str) -> bool:
    if not repo_dir or not os.path.isdir(repo_dir) or not SHA40_RE.fullmatch(c_sha):
        return False
    try:
        res = subprocess.run(["git", "-C", repo_dir, "-c", "safe.directory=*", "cat-file", "-e", f"{c_sha}^{{commit}}"], capture_output=True)
        return res.returncode == 0
    except Exception:
        return False

def _git_blob_digest_at_commit(repo_dir: str, c_sha: str, rel_p: str) -> str | None:
    if not repo_dir or not os.path.isdir(repo_dir):
        return None
    try:
        ls_res = subprocess.run(["git", "-C", repo_dir, "-c", "safe.directory=*", "ls-tree", "-z", c_sha, "--", rel_p], capture_output=True)
        if ls_res.returncode != 0:
            return None
        if not ls_res.stdout:
            return "DELETED"
        matched = None
        for ent in ls_res.stdout.split(b"\x00"):
            if not ent or b"\t" not in ent:
                continue
            hdr_b, p_b = ent.split(b"\t", 1)
            if p_b.decode("utf-8", errors="strict") == rel_p:
                matched = hdr_b.decode("ascii", errors="replace").split()
                break
        if matched is None:
            return "DELETED"
        if len(matched) < 3 or matched[0] not in REGULAR_GIT_MODES or matched[1] != "blob":
            return None
        blob_res = subprocess.run(["git", "-C", repo_dir, "-c", "safe.directory=*", "cat-file", "blob", matched[2]], capture_output=True)
        if blob_res.returncode != 0:
            return None
        return hashlib.sha256(blob_res.stdout).hexdigest()
    except Exception:
        return None

def _resolve_verified_merge_base_in_repo(repo_dir: str, c_sha: str, resolved_base_sha: str, base_ref_arg: str) -> tuple[bool, str]:
    if not repo_dir or not os.path.isdir(repo_dir) or not SHA40_RE.fullmatch(c_sha):
        return False, ""
    def _is_true_root(sha_v: str) -> bool:
        shw = run_git(repo_dir, ["rev-parse", "--is-shallow-repository"])
        if shw is None or shw.returncode != 0 or shw.stdout.strip() != "false":
            return False
        rl = run_git(repo_dir, ["rev-list", "--parents", "-n", "1", sha_v])
        return rl is not None and rl.returncode == 0 and len(rl.stdout.strip().split()) == 1

    if base_ref_arg.strip():
        b_sha = resolved_base_sha.strip()
        if not SHA40_RE.fullmatch(b_sha):
            br = run_git(repo_dir, ["rev-parse", "--verify", f"{base_ref_arg.strip()}^{{commit}}"])
            if br is None or br.returncode != 0 or not SHA40_RE.fullmatch(br.stdout.strip()):
                return False, ""
            b_sha = br.stdout.strip()
        mb = run_git(repo_dir, ["merge-base", b_sha, c_sha])
        if mb is None or mb.returncode != 0 or not SHA40_RE.fullmatch(mb.stdout.strip()):
            return False, ""
        mb_sha = mb.stdout.strip()
        if mb_sha == c_sha:
            if b_sha == c_sha:
                pr = run_git(repo_dir, ["rev-parse", "--verify", f"{c_sha}^^{{commit}}"])
                if pr is not None and pr.returncode == 0 and SHA40_RE.fullmatch(pr.stdout.strip()):
                    return True, pr.stdout.strip()
                if _is_true_root(c_sha):
                    return True, ""
            return False, ""
        return True, mb_sha
    if SHA40_RE.fullmatch(resolved_base_sha.strip()) and _git_commit_exists_in_repo(repo_dir, resolved_base_sha.strip()):
        return True, resolved_base_sha.strip()
    pr = run_git(repo_dir, ["rev-parse", "--verify", f"{c_sha}^^{{commit}}"])
    if pr is not None and pr.returncode == 0 and SHA40_RE.fullmatch(pr.stdout.strip()):
        return True, pr.stdout.strip()
    if _is_true_root(c_sha):
        return True, ""
    return False, ""

def verify_voucher_file(voucher_arg: str, vouchers_dir: str, now_iso: str, sha_arg: str, norm_branch: str, ddl_hits: list, billing_hits: list, require_bound: bool = False, repo_root: str = ".", resolved_base_sha: str = "", base_ref_arg: str = "", allow_partial_ddl_cover: bool = False) -> tuple[bool, int, dict]:
    inv_path = {"ok": False, "classification": "human_review_required", "code": "INVALID_VOUCHER_PATH", "branch": norm_branch}
    tampered = {"ok": False, "classification": "human_review_required", "code": "VOUCHER_TAMPERED", "branch": norm_branch}
    dir_ok = is_safe_vouchers_dir(vouchers_dir)
    if dir_ok is None: return False, 23, inv_path
    vdir_res, in_opt = dir_ok
    vpath = pathlib.Path(voucher_arg)
    if not vpath.is_absolute(): vpath = pathlib.Path(vouchers_dir) / (voucher_arg if voucher_arg.endswith(".json") else f"{voucher_arg}.json")
    try: st = os.lstat(vpath)
    except OSError: return False, 23, inv_path
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES or (st.st_mode & 0o022) != 0: return False, 23, inv_path
    try: vpath_res = vpath.resolve()
    except Exception: return False, 23, inv_path
    skip_owner = os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1"
    v_in_opt = in_opt or os.path.abspath(str(vpath)).startswith("/opt/openclaude/") or str(vpath_res).startswith("/opt/openclaude/")
    if vpath_res.parent != vdir_res or (not skip_owner and os.geteuid() == 0 and v_in_opt and st.st_uid != 0): return False, 23, inv_path
    try: vdoc = json.loads(vpath.read_text(encoding="utf-8"))
    except Exception: return False, 24, tampered
    if not isinstance(vdoc, dict) or type(vdoc.get("schemaVersion")) is not int or vdoc.get("schemaVersion") != 1: return False, 24, tampered
    vid, scope, issued, expires, reason, raw_files = vdoc.get("id"), vdoc.get("scope"), vdoc.get("issuedAt"), vdoc.get("expiresAt"), vdoc.get("reason"), vdoc.get("files")
    if not all(isinstance(x, str) for x in (vid, scope, issued, expires, reason)) or not vid or vid != vpath.stem: return False, 24, tampered
    if not isinstance(raw_files, list) or not all(isinstance(x, str) and x for x in raw_files): return False, 24, tampered
    vsha, vbranch, vapproval_id = vdoc.get("sha") or "", vdoc.get("branch") or "", vdoc.get("approvalId") or ""
    if not all(isinstance(x, str) for x in (vsha, vbranch, vapproval_id)): return False, 24, tampered

    fd_sorted = None
    if "fileDigests" in vdoc:
        raw_fd = vdoc.get("fileDigests")
        if not isinstance(raw_fd, dict) or not raw_fd: return False, 24, tampered
        for k, v in raw_fd.items():
            if not isinstance(k, str) or not k or not isinstance(v, str) or (v != "DELETED" and not SHA64_RE.fullmatch(v)):
                return False, 24, tampered
        fd_sorted = {k: raw_fd[k] for k in sorted(raw_fd.keys())}

    cd_sorted = None
    if "companionDigests" in vdoc:
        raw_cd = vdoc.get("companionDigests")
        if fd_sorted is None or not isinstance(raw_cd, dict) or not raw_cd: return False, 24, tampered
        for k, v in raw_cd.items():
            if not isinstance(k, str) or not k or not isinstance(v, str) or not SHA64_RE.fullmatch(v):
                return False, 24, tampered
        cd_sorted = {k: raw_cd[k] for k in sorted(raw_cd.keys())}

    fbd_sorted = None
    if "fileBaseDigests" in vdoc:
        raw_fbd = vdoc.get("fileBaseDigests")
        if fd_sorted is None or not isinstance(raw_fbd, dict) or not raw_fbd: return False, 24, tampered
        for k, v in raw_fbd.items():
            if not isinstance(k, str) or not k or not isinstance(v, str) or (v != "ABSENT" and not SHA64_RE.fullmatch(v)):
                return False, 24, tampered
        fbd_sorted = {k: raw_fbd[k] for k in sorted(raw_fbd.keys())}

    vfiles = sorted(raw_files)
    canonical = f"blast-voucher-v1\nid={vid}\nscope={scope}\nissuedAt={issued}\nexpiresAt={expires}\nfiles={','.join(vfiles)}\nreason={reason}\n"
    if vsha: canonical += f"sha={vsha}\n"
    if vbranch: canonical += f"branch={vbranch}\n"
    if vapproval_id: canonical += f"approvalId={vapproval_id}\n"
    if fd_sorted is not None:
        canonical += f"fileDigests={json.dumps(fd_sorted, separators=(',', ':'), ensure_ascii=False, sort_keys=True)}\n"
    if cd_sorted is not None:
        canonical += f"companionDigests={json.dumps(cd_sorted, separators=(',', ':'), ensure_ascii=False, sort_keys=True)}\n"
    if fbd_sorted is not None:
        canonical += f"fileBaseDigests={json.dumps(fbd_sorted, separators=(',', ':'), ensure_ascii=False, sort_keys=True)}\n"

    stored_sha = vdoc.get("sha256")
    if not isinstance(stored_sha, str) or not SHA64_RE.fullmatch(stored_sha) or not hmac.compare_digest(stored_sha, hashlib.sha256(canonical.encode("utf-8")).hexdigest()): return False, 24, tampered

    # [P1-7] Whenever host .hmac-key exists, content-bound vouchers (with fileDigests/fileBaseDigests) MUST carry a valid hmacSha256 (no downgrade to plain sha256!)
    hmac_path = vdir_res.parent / ".hmac-key"
    hmac_key_exists = os.path.lexists(hmac_path)
    hmac_val = vdoc.get("hmacSha256")
    is_content_bound_voucher = (fd_sorted is not None) or (cd_sorted is not None) or (fbd_sorted is not None)
    if is_content_bound_voucher and hmac_key_exists and hmac_val is None:
        return False, 24, tampered
    if hmac_val is not None:
        hmac_ok = False
        if isinstance(hmac_val, str) and SHA64_RE.fullmatch(hmac_val) and hmac_key_exists:
            try:
                kst = os.lstat(hmac_path)
                if not stat.S_ISLNK(kst.st_mode) and stat.S_ISREG(kst.st_mode) and (kst.st_mode & 0o077) == 0 and (skip_owner or os.geteuid() != 0 or not (in_opt or str(hmac_path.resolve()).startswith("/opt/openclaude/")) or kst.st_uid == 0):
                    kstr = hmac_path.read_text(encoding="utf-8").strip()
                    if kstr: hmac_ok = hmac.compare_digest(hmac_val, hmac.new(kstr.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest())
            except OSError: hmac_ok = False
        if not hmac_ok: return False, 24, tampered
    try:
        now_dt, expires_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00")), dt.datetime.fromisoformat(expires.replace("Z", "+00:00"))
        if now_dt.tzinfo is None or expires_dt.tzinfo is None: raise ValueError("naive")
    except Exception: return False, 24, tampered
    if now_dt >= expires_dt: return False, 25, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_EXPIRED", "branch": norm_branch}

    vnb = norm_branch_name(vbranch)
    content_matched = False
    if require_bound:
        if "<inline-sql>" in ddl_hits:
            return False, 28, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_FILES_UNCOVERED", "uncovered": ["<inline-sql>"]}
        exact_sha_ok = bool(SHA40_RE.fullmatch(sha_arg) and SHA40_RE.fullmatch(vsha) and sha_arg == vsha)
        exact_br_ok = bool(norm_branch and vnb and vnb == norm_branch)
    else:
        exact_sha_ok = (not vsha) or bool(SHA40_RE.fullmatch(sha_arg) and sha_arg == vsha)
        exact_br_ok = (not vbranch) or (vnb == norm_branch)

    if not (exact_sha_ok and exact_br_ok):
        # Cross-merge / cross-branch content-digest reuse strictly restricted to DDL vouchers with verified fileDigests + fileBaseDigests
        if (
            fd_sorted is not None
            and SHA40_RE.fullmatch(vsha)
            and (not require_bound or (bool(vnb) and bool(norm_branch)))
            and scope == "ddl"
            and not billing_hits
            and "<inline-sql>" not in ddl_hits
            and bool(ddl_hits)
            and SHA40_RE.fullmatch(sha_arg)
            and _git_commit_exists_in_repo(repo_root, sha_arg)
        ):
            vfiles_norm_set = {norm_rel(x) for x in vfiles} | set(vfiles)
            covered_ddl = [x for x in ddl_hits if x in vfiles_norm_set or norm_rel(x) in vfiles_norm_set]
            uncovered_ddl = [x for x in ddl_hits if x not in vfiles_norm_set and norm_rel(x) not in vfiles_norm_set]
            if allow_partial_ddl_cover:
                if not covered_ddl:
                    return False, 28, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_FILES_UNCOVERED", "uncovered": uncovered_ddl}
            elif uncovered_ddl:
                return False, 28, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_FILES_UNCOVERED", "uncovered": uncovered_ddl}

            for f in (covered_ddl if allow_partial_ddl_cover else ddl_hits):
                nf = norm_rel(f)
                if nf not in fd_sorted:
                    return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_CONTENT_MISMATCH", "file": nf, "branch": norm_branch}

            # [P1-4] Verify ALL fileDigests signed into the original voucher (including same-batch audited prerequisite non-whitelisted migrations)
            for vf, exp_dg in fd_sorted.items():
                act_dg = _git_blob_digest_at_commit(repo_root, sha_arg, vf)
                if act_dg is None:
                    return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_CONTENT_MISMATCH", "file": vf, "branch": norm_branch}
                if exp_dg == "DELETED":
                    if act_dg != "DELETED":
                        return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_CONTENT_MISMATCH", "file": vf, "branch": norm_branch}
                elif not SHA64_RE.fullmatch(act_dg) or not hmac.compare_digest(act_dg, exp_dg):
                    return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_CONTENT_MISMATCH", "file": vf, "branch": norm_branch}

            if cd_sorted is not None:
                for cf, exp_cd in cd_sorted.items():
                    act_cd = _git_blob_digest_at_commit(repo_root, sha_arg, cf)
                    if act_cd is None or not SHA64_RE.fullmatch(act_cd) or not hmac.compare_digest(act_cd, exp_cd):
                        return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_CONTENT_MISMATCH", "companionFile": cf, "branch": norm_branch}

            # [P1-6] Cross-SHA reuse MUST verify fileBaseDigests against verified comparison baseline (preventing rewrite of already-applied old migrations)
            if fbd_sorted is None:
                return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BASE_MISMATCH", "reason": "missing fileBaseDigests for cross-SHA reuse", "branch": norm_branch}
            required_base_keys = set(fd_sorted.keys()) | set((cd_sorted or {}).keys())
            if not required_base_keys.issubset(set(fbd_sorted.keys())):
                return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BASE_MISMATCH", "reason": "incomplete fileBaseDigests coverage", "branch": norm_branch}
            mb_ok, eff_base_sha = _resolve_verified_merge_base_in_repo(repo_root, sha_arg, resolved_base_sha, base_ref_arg)
            if not mb_ok:
                return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BASE_MISMATCH", "reason": "cannot verify comparison merge-base for fileBaseDigests", "branch": norm_branch}
            for bf, exp_bd in fbd_sorted.items():
                if not eff_base_sha:
                    act_bd = "ABSENT"
                else:
                    raw_bd = _git_blob_digest_at_commit(repo_root, eff_base_sha, bf)
                    if raw_bd is None:
                        return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BASE_MISMATCH", "file": bf, "branch": norm_branch}
                    act_bd = "ABSENT" if raw_bd == "DELETED" else raw_bd
                if exp_bd == "ABSENT":
                    if act_bd != "ABSENT":
                        return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BASE_MISMATCH", "file": bf, "expectedBaseDigest": "ABSENT", "actualBaseDigest": act_bd, "branch": norm_branch}
                elif not SHA64_RE.fullmatch(act_bd) or not hmac.compare_digest(act_bd, exp_bd):
                    return False, 31, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BASE_MISMATCH", "file": bf, "expectedBaseDigest": exp_bd, "actualBaseDigest": act_bd, "branch": norm_branch}

            content_matched = True
        else:
            if not exact_sha_ok:
                return False, 29, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_SHA_MISMATCH", "voucherSha": vsha, "targetSha": sha_arg, "branch": norm_branch}
            return False, 30, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_BRANCH_MISMATCH", "voucherBranch": vbranch, "branch": norm_branch}

    scopes = set(scope.split("+"))
    if ddl_hits and "ddl" not in scopes: return False, 26, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_SCOPE_MISMATCH", "need": "ddl"}
    if billing_hits and "billing" not in scopes: return False, 27, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_SCOPE_MISMATCH", "need": "billing"}
    vfiles_all_set = set(vfiles) | ({norm_rel(x) for x in vfiles} if (content_matched or allow_partial_ddl_cover) else set())
    covered_hits = [x for x in ddl_hits if x != "<inline-sql>" and (x in vfiles_all_set or norm_rel(x) in vfiles_all_set)]
    if allow_partial_ddl_cover and not billing_hits:
        if not covered_hits:
            return False, 28, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_FILES_UNCOVERED", "uncovered": ddl_hits}
    else:
        uncovered = [x for x in (ddl_hits + billing_hits) if x != "<inline-sql>" and x not in vfiles_all_set and (not content_matched or norm_rel(x) not in vfiles_all_set)]
        if uncovered: return False, 28, {"ok": False, "classification": "human_review_required", "code": "VOUCHER_FILES_UNCOVERED", "uncovered": uncovered}
    return True, 0, {"vid": vid, "expiresAt": expires, "expiresDt": expires_dt, "contentMatched": content_matched, "coveredDdlHits": covered_hits}

def find_matching_voucher(vouchers_dir: str, now_iso: str, sha_arg: str, norm_branch: str, ddl_hits: list, billing_hits: list, repo_root: str = ".", resolved_base_sha: str = "", base_ref_arg: str = ""):
    if not SHA40_RE.fullmatch(sha_arg) or "<inline-sql>" in ddl_hits or (not ddl_hits and not billing_hits) or is_safe_vouchers_dir(vouchers_dir) is None: return None, ""
    try: entries = sorted(pathlib.Path(vouchers_dir).iterdir(), key=lambda p: p.name)
    except OSError: return None, ""
    best = None
    mismatch_code = ""
    for ent in entries:
        if not VOUCHER_FILE_RE.fullmatch(ent.name): continue
        ok_v, v_rc, v_pay = verify_voucher_file(ent.name, vouchers_dir, now_iso, sha_arg, norm_branch, ddl_hits, billing_hits, require_bound=True, repo_root=repo_root, resolved_base_sha=resolved_base_sha, base_ref_arg=base_ref_arg)
        if not ok_v:
            if v_rc == 31 or v_pay.get("code") in ("VOUCHER_CONTENT_MISMATCH", "VOUCHER_BASE_MISMATCH"):
                if not mismatch_code or v_pay.get("code") == "VOUCHER_BASE_MISMATCH":
                    mismatch_code = str(v_pay.get("code") or "VOUCHER_CONTENT_MISMATCH")
            continue
        # Prefer exact (sha, branch) bound match over cross-merge content match, then latest expiresAt
        cand_key = (0 if v_pay.get("contentMatched") else 1, v_pay["expiresDt"], v_pay["vid"])
        if best is None or cand_key > best[0]: best = (cand_key, v_pay)
    if best is not None:
        return {**best[1], "vids": [best[1]["vid"]]}, ""

    # [P1-16] Multi-Voucher Union for multi-PR release trains touching multiple pre-audited DDL migrations
    if bool(ddl_hits) and not billing_hits and "<inline-sql>" not in ddl_hits and len(ddl_hits) > 1:
        union_candidates = []
        for ent in entries:
            if not VOUCHER_FILE_RE.fullmatch(ent.name): continue
            ok_u, u_rc, u_pay = verify_voucher_file(
                ent.name,
                vouchers_dir,
                now_iso,
                sha_arg,
                norm_branch,
                ddl_hits,
                billing_hits,
                require_bound=True,
                repo_root=repo_root,
                resolved_base_sha=resolved_base_sha,
                base_ref_arg=base_ref_arg,
                allow_partial_ddl_cover=True,
            )
            if not ok_u:
                if u_rc == 31 or u_pay.get("code") in ("VOUCHER_CONTENT_MISMATCH", "VOUCHER_BASE_MISMATCH"):
                    if not mismatch_code or u_pay.get("code") == "VOUCHER_BASE_MISMATCH":
                        mismatch_code = str(u_pay.get("code") or "VOUCHER_CONTENT_MISMATCH")
                continue
            cand_key = (0 if u_pay.get("contentMatched") else 1, u_pay["expiresDt"], u_pay["vid"])
            union_candidates.append((cand_key, u_pay))
        if union_candidates:
            union_candidates.sort(key=lambda pair: pair[0], reverse=True)
            target_hits = set(ddl_hits)
            selected = []
            covered_so_far: set[str] = set()
            for _, cand_pay in union_candidates:
                newly = set(cand_pay.get("coveredDdlHits") or []) - covered_so_far
                if newly:
                    selected.append(cand_pay)
                    covered_so_far |= newly
                    if target_hits.issubset(covered_so_far):
                        break
            if target_hits.issubset(covered_so_far) and selected:
                return {
                    "vid": selected[0]["vid"],
                    "vids": [v["vid"] for v in selected],
                    "expiresAt": min(v["expiresAt"] for v in selected),
                    "expiresDt": min(v["expiresDt"] for v in selected),
                    "contentMatched": any(bool(v.get("contentMatched")) for v in selected),
                }, ""

    return None, mismatch_code

def reconcile_approving_doc(fpath: pathlib.Path, doc: dict, vouchers_dir: str, approvals_dir: str, breaker_file: str, cost_breaker_file: str) -> tuple[str, dict]:
    kind = str(doc.get("kind") or "")
    cur_ver = int(doc.get("version") or 1)
    sha = str(doc.get("sha") or "")
    pid = str(doc.get("pendingArtifactId") or "")
    pub_gh = bool(doc.get("publishGithubStatus"))
    state, err_msg, resume_def = "unclear", "interrupted approving state could not be verified", "not_applicable"
    if kind == "blast_voucher" and pid:
        resume_def = "not_started"
        vp = pathlib.Path(vouchers_dir) / f"{pid}.json"
        if not os.path.lexists(vp): state, err_msg = "absent", "recovered from interrupted approving state (no voucher created)"
        elif not vp.is_symlink() and vp.is_file():
            try:
                vd = json.loads(vp.read_text(encoding="utf-8"))
                if isinstance(vd, dict) and vd.get("id") == pid and isinstance(vd.get("sha256"), str) and len(vd["sha256"]) == 64: state = "present"
                else: err_msg = f"voucher file {pid}.json schema invalid"
            except Exception: err_msg = f"voucher file {pid}.json unreadable"
        else: err_msg = f"voucher path {pid}.json is symlink or non-regular"
    elif kind == "a0_approval" and SHA40_RE.fullmatch(sha):
        pid = pid or f"a0-{sha}"
        ap = pathlib.Path(approvals_dir) / f"{sha}.json"
        gp = pathlib.Path(approvals_dir) / f"{sha}.gh.json"
        a_exists, g_exists = os.path.lexists(ap), os.path.lexists(gp)
        if not a_exists and not g_exists:
            state, err_msg = "absent", "recovered from interrupted approving state (no A0 artifact created)"
        elif a_exists and not ap.is_symlink() and ap.is_file():
            gh_ok = True
            if pub_gh:
                gh_ok = False
                if g_exists and not gp.is_symlink() and gp.is_file():
                    try: gh_ok = bool(json.loads(gp.read_text(encoding="utf-8")).get("publishedGithubStatus") is True)
                    except Exception: gh_ok = False
            if gh_ok: state = "present"
            else: err_msg = "local A0 file exists without confirmed GitHub status publish"
        else: err_msg = "A0 approval file state inconsistent"
    elif kind == "breaker_unlock":
        pid = pid or f"unlock-{doc.get('id')}"
        tripped_vals = []
        ok_read = True
        for bf in (breaker_file, cost_breaker_file):
            if os.path.lexists(bf):
                try: tripped_vals.append(bool(json.loads(open(bf, encoding="utf-8").read()).get("tripped")))
                except Exception: ok_read = False
        if not ok_read: err_msg = "breaker state files unreadable during reconcile"
        elif any(tripped_vals): state, err_msg = "absent", "recovered from interrupted approving state (breaker still tripped)"
        else: state = "present"

    upd = {**doc}
    upd.pop("pendingArtifactId", None)
    upd["version"] = cur_ver + 1
    if state == "present":
        upd.pop("lastError", None); upd["status"] = "approved"
        dec = dict(upd.get("decision") or {}); dec["issuedArtifactId"] = pid; dec["resumeStatus"] = resume_def; upd["decision"] = dec
    elif state == "absent":
        upd["status"] = "pending"; upd.pop("decision", None); upd["lastError"] = err_msg
    else:
        upd["status"] = "reconcile_required"; upd["lastError"] = err_msg
        if pid:
            dec = dict(upd.get("decision") or {}); dec["issuedArtifactId"] = pid; upd["decision"] = dec
    upd["sha256"] = compute_sig(upd)
    write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
    return upd["status"], upd

if op == "blast_p1":
    branch, nul_path, files_json, sql_snippet, repo_root, sha_arg, base_ref, resolved_base_sha, voucher_arg = args
    norm_branch = norm_branch_name(branch)
    files = parse_lossless_files(nul_path, files_json)
    def emit_final(code_rc, payload):
        print(json.dumps({"phase": "final", "exitCode": code_rc, "payload": payload}, ensure_ascii=False)); sys.exit(0)
    if is_commercial_branch(norm_branch):
        emit_final(21, {"ok": False, "classification": "absolute_reject", "code": "COMMERCIAL_BRANCH_HARD_LOCK", "branch": branch, "message": "Physical hard-lock: commercial branch feat/v5-aurora-rewrite is strictly off-limits"})
    valid_sha = bool(SHA40_RE.fullmatch(sha_arg))
    gchk = run_git(repo_root, ["rev-parse", "--git-dir"]) if valid_sha else None
    git_ok = bool(gchk is not None and gchk.returncode == 0)
    if valid_sha and len(files) == 0 and not sql_snippet:
        if not git_ok:
            emit_final(22, {"ok": False, "classification": "human_review_required", "code": "EMPTY_FILE_LIST_UNVERIFIED", "branch": branch, "semanticReason": "传入了 --sha 但文件清单为空且无法通过 git 验证为空提交（fail-closed）"})
        chk = run_git(repo_root, ["diff", "--name-only", f"{resolved_base_sha}...{sha_arg}"] if resolved_base_sha else ["diff-tree", "--no-commit-id", "--root", "-r", "--name-only", sha_arg])
        if chk is None or chk.returncode != 0 or any(line for line in chk.stdout.splitlines() if line):
            emit_final(22, {"ok": False, "classification": "human_review_required", "code": "EMPTY_FILE_LIST_MISMATCH", "branch": branch, "semanticReason": "传入的文件清单为空但目标提交存在变更文件或 diff 校验失败（fail-closed）"})
    deleted_paths = set()
    if git_ok:
        st_cmd = ["diff", "-z", "--name-status", f"{resolved_base_sha}...{sha_arg}"] if resolved_base_sha else ["diff-tree", "--no-commit-id", "--root", "-r", "-z", "--name-status", sha_arg]
        st_res = subprocess.run(["git", "-C", repo_root, "-c", "safe.directory=*", *st_cmd], capture_output=True)
        if st_res.returncode == 0:
            toks, idx = st_res.stdout.split(b"\x00"), 0
            while idx < len(toks):
                if not toks[idx]: idx += 1; continue
                sc = toks[idx].decode("utf-8", errors="replace"); idx += 1
                if sc.startswith(("R", "C")):
                    if idx + 1 < len(toks): deleted_paths.add(norm_rel(toks[idx].decode("utf-8", errors="replace"))); idx += 2
                elif idx < len(toks):
                    if sc == "D": deleted_paths.add(norm_rel(toks[idx].decode("utf-8", errors="replace")))
                    idx += 1
    ddl_hits, core_b, noncore_b, sql_reason = [], [], [], ""
    if sql_snippet:
        safe_ok, safe_msg = is_safe_ddl_sql(sql_snippet)
        if not safe_ok: ddl_hits.append("<inline-sql>"); sql_reason = safe_msg
    root_path = pathlib.Path(repo_root)
    for f in files:
        nf = norm_rel(f)
        _classify_billing(f, nf, core_b, noncore_b)
        if is_auto_executed_sql_migration(nf):
            if valid_sha:
                if not git_ok: ddl_hits.append(f); sql_reason = f"无法通过 git 读取目标提交 SQL 文件 {f}（fail-closed）"
                elif nf in deleted_paths and (run_git(repo_root, ["cat-file", "-e", f"{sha_arg}:{nf}"]) or type("R", (), {"returncode": 1})()).returncode != 0: pass
                else:
                    gshow = run_git(repo_root, ["show", f"{sha_arg}:{nf}"])
                    if gshow is None or gshow.returncode != 0: ddl_hits.append(f); sql_reason = f"git show {sha_arg[:12]}:{nf} 读取 SQL 文件失败，拒绝回退脏工作树（fail-closed）"
                    else:
                        s_ok, s_msg = is_safe_ddl_sql(gshow.stdout)
                        if not s_ok: ddl_hits.append(f); sql_reason = s_msg
            else:
                cand = pathlib.Path(f) if pathlib.Path(f).is_absolute() else root_path / f
                if cand.is_file():
                    s_ok, s_msg = is_safe_ddl_sql(cand.read_text(encoding="utf-8", errors="replace"))
                    if not s_ok: ddl_hits.append(f); sql_reason = s_msg
                else: ddl_hits.append(f); sql_reason = f"SQL 文件 {f} 不存在，无法证明安全增量白名单（fail-closed）"
    strict_billing = os.environ.get("OC_GOVERNOR_STRICT_BILLING_LOCK") == "1"
    # B6: Only short-circuit auto_pass when NO --voucher was supplied; explicit --voucher MUST still validate sha/branch!
    if not ddl_hits and not core_b and not voucher_arg:
        pay = {"ok": True, "classification": "auto_pass", "branch": branch, "checkedFiles": len(files)}
        if noncore_b: pay["autoApprovedNonCoreBilling"] = True; pay["nonCoreBillingFiles"] = noncore_b
        emit_final(0, pay)
    # OCV5-955: Personal selfhost edition keeps ONLY 2 physical blast-radius hard locks (commercial branch + destructive SQL DDL).
    # Billing files pass with an advisory log unless OC_GOVERNOR_STRICT_BILLING_LOCK=1 is explicitly set.
    if not ddl_hits and core_b and not strict_billing and not voucher_arg:
        sys.stderr.write(f"⚠ [oc-governor] billing files touched on {branch} (personal edition advisory pass; set OC_GOVERNOR_STRICT_BILLING_LOCK=1 to enforce): {', '.join(core_b)}\n")
        pay = {"ok": True, "classification": "auto_pass", "branch": branch, "checkedFiles": len(files), "billingAdvisoryPass": True, "billingFiles": core_b, "coreBillingFiles": core_b}
        if noncore_b: pay["autoApprovedNonCoreBilling"] = True; pay["nonCoreBillingFiles"] = noncore_b
        emit_final(0, pay)
    print(json.dumps({"phase": "evaluate", "normBranch": norm_branch, "checkedFiles": len(files), "ddlHits": ddl_hits, "coreBillingHits": core_b if strict_billing else [], "advisoryBillingHits": [] if strict_billing else core_b, "nonCoreBillingHits": noncore_b, "sqlReadFailReason": sql_reason}, ensure_ascii=False))

elif op == "blast_p3":
    branch, p1_raw, ts_raw, voucher_arg, vouchers_dir, now_iso, sha_arg = args[:7]
    repo_root = args[7] if len(args) > 7 else "."
    resolved_base_sha = args[8] if len(args) > 8 else ""
    base_ref_arg = args[9] if len(args) > 9 else ""
    p1, ts_res = json.loads(p1_raw), json.loads(ts_raw)
    norm_branch, ddl_hits, core_b, advisory_b, noncore_b, checked_files = p1["normBranch"], p1["ddlHits"], p1["coreBillingHits"], p1.get("advisoryBillingHits") or [], p1["nonCoreBillingHits"], p1["checkedFiles"]
    valid_sha = bool(SHA40_RE.fullmatch(sha_arg))
    if not ddl_hits and not core_b:
        # B6: Explicit voucher supplied on clean/advisory-only files — still enforce voucher integrity/sha/branch!
        ok_v, v_rc, v_pay = verify_voucher_file(voucher_arg, vouchers_dir, now_iso, sha_arg, norm_branch, [], [], repo_root=repo_root, resolved_base_sha=resolved_base_sha, base_ref_arg=base_ref_arg)
        if not ok_v: print(json.dumps(v_pay, ensure_ascii=False)); sys.exit(v_rc)
        pay = {"ok": True, "classification": "auto_pass", "branch": branch, "voucherId": v_pay["vid"], "checkedFiles": checked_files}
        if advisory_b:
            sys.stderr.write(f"⚠ [oc-governor] billing files touched on {branch} (personal edition advisory pass; set OC_GOVERNOR_STRICT_BILLING_LOCK=1 to enforce): {', '.join(advisory_b)}\n")
            pay["billingAdvisoryPass"] = True; pay["billingFiles"] = advisory_b; pay["coreBillingFiles"] = advisory_b
        if noncore_b: pay["autoApprovedNonCoreBilling"] = True; pay["nonCoreBillingFiles"] = noncore_b
        print(json.dumps(pay, ensure_ascii=False)); sys.exit(0)
    if not ddl_hits and core_b and valid_sha and ts_res.get("ok"):
        v_id = None
        if voucher_arg:
            ok_v, v_rc, v_pay = verify_voucher_file(voucher_arg, vouchers_dir, now_iso, sha_arg, norm_branch, [], [], repo_root=repo_root, resolved_base_sha=resolved_base_sha, base_ref_arg=base_ref_arg)
            if not ok_v: print(json.dumps(v_pay, ensure_ascii=False)); sys.exit(v_rc)
            v_id = v_pay["vid"]
        pay = {"ok": True, "classification": "auto_pass", "branch": branch, "semanticNoRuntimeBillingChange": True, "coreBillingFiles": core_b, "checkedFiles": checked_files}
        if noncore_b: pay["autoApprovedNonCoreBilling"] = True; pay["nonCoreBillingFiles"] = noncore_b
        if v_id: pay["voucherId"] = v_id
        print(json.dumps(pay, ensure_ascii=False)); sys.exit(0)
    semantic_reason = (p1.get("sqlReadFailReason") or "检测到破坏性或非白名单数据库变更，需要你确认") if ddl_hits else (str(ts_res.get("reason") or "") if (valid_sha and ts_res.get("reason")) else "命中核心计费/支付生产文件，需要你确认")
    billing_hits = core_b
    if not voucher_arg:
        auto_v, mismatch_hint = find_matching_voucher(vouchers_dir, now_iso, sha_arg, norm_branch, ddl_hits, billing_hits, repo_root=repo_root, resolved_base_sha=resolved_base_sha, base_ref_arg=base_ref_arg)
        if auto_v is not None:
            ok_pay = {"ok": True, "classification": "human_review_required", "branch": branch, "voucherId": auto_v["vid"], "voucherIds": auto_v.get("vids") or [auto_v["vid"]], "voucherAutoDiscovered": True, "ddlFiles": ddl_hits, "billingFiles": billing_hits, "coreBillingFiles": core_b, "nonCoreBillingFiles": noncore_b}
            if auto_v.get("contentMatched") is True:
                ok_pay["voucherContentMatched"] = True
            print(json.dumps(ok_pay, ensure_ascii=False)); sys.exit(0)
        code = "DESTRUCTIVE_DDL_LOCKED" if ddl_hits else "BILLING_CORE_LOCKED"
        risk_cat = "ux_degradation" if code == "DESTRUCTIVE_DDL_LOCKED" else "billing_change"
        err_pay = {"ok": False, "classification": "human_review_required", "code": code, "riskCategory": risk_cat, "branch": branch, "ddlFiles": ddl_hits, "billingFiles": billing_hits, "coreBillingFiles": core_b, "nonCoreBillingFiles": noncore_b, "semanticReason": semantic_reason}
        if mismatch_hint:
            err_pay["voucherRejectCode"] = mismatch_hint
        print(json.dumps(err_pay, ensure_ascii=False)); sys.exit(22)
    ok_v, v_rc, v_pay = verify_voucher_file(voucher_arg, vouchers_dir, now_iso, sha_arg, norm_branch, ddl_hits, billing_hits, repo_root=repo_root, resolved_base_sha=resolved_base_sha, base_ref_arg=base_ref_arg)
    if not ok_v: print(json.dumps(v_pay, ensure_ascii=False)); sys.exit(v_rc)
    exp_pay = {"ok": True, "classification": "human_review_required", "branch": branch, "voucherId": v_pay["vid"], "ddlFiles": ddl_hits, "billingFiles": billing_hits, "coreBillingFiles": core_b, "nonCoreBillingFiles": noncore_b}
    if v_pay.get("contentMatched") is True:
        exp_pay["voucherContentMatched"] = True
    print(json.dumps(exp_pay, ensure_ascii=False))

elif op == "record":
    (approval_id, kind, code, branch, sha, train_id, ticket_id, scope, title_arg, summary_arg, ttl_s, repo_root, total_files_s, files_nul_path, files_json, now_iso, pending_dir, classification, allow_whole_s, steward_raw, risk_cat_arg) = args[:21]
    resolved_base_sha = args[21] if len(args) > 21 else ""
    norm_branch = norm_branch_name(branch)
    if is_commercial_branch(norm_branch): sys.stderr.write("COMMERCIAL_BRANCH_HARD_LOCK: 商业分支永久硬锁\n"); sys.exit(21)
    ttl = float(ttl_s)
    if ttl <= 0 or ttl > 720: sys.stderr.write("--ttl-hours must be in (0, 720]\n"); sys.exit(2)
    pending_root = pathlib.Path(pending_dir).resolve()
    dest_path = pending_root / f"{approval_id}.json"
    if dest_path.parent != pending_root: sys.stderr.write("invalid approval path\n"); sys.exit(2)
    now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
    next_version, next_round, prev_expired_at = 1, 1, ""
    if os.path.lexists(dest_path):
        st = os.lstat(dest_path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode): sys.stderr.write(f"INVALID_APPROVAL_FILE: {dest_path}\n"); sys.exit(1)
        existing = json.loads(dest_path.read_text(encoding="utf-8"))
        if not isinstance(existing, dict) or existing.get("id") != approval_id: sys.stderr.write(f"INVALID_EXISTING_SCHEMA: {dest_path}\n"); sys.exit(1)
        ex_status = str(existing.get("status") or "")
        ex_expired = ex_status == "expired"
        if ex_status == "pending":
            try: ex_expired = now_dt >= dt.datetime.fromisoformat(str(existing.get("expiresAt") or "").replace("Z", "+00:00"))
            except Exception: ex_expired = False
        if not ex_expired:
            print(json.dumps({"written": False, "doc": existing}, ensure_ascii=False)); sys.exit(0)
        ts_compact = now_dt.strftime("%Y%m%dT%H%M%SZ")
        arch_path, suffix = pending_root / f"{approval_id}.expired-{ts_compact}.json", 1
        while os.path.lexists(arch_path):
            arch_path = pending_root / f"{approval_id}.expired-{ts_compact}-{suffix}.json"; suffix += 1
        archived = {**existing, "status": "expired"}; archived["sha256"] = compute_sig(archived)
        write_exclusive_atomic(arch_path, json.dumps(archived, ensure_ascii=False, indent=2) + "\n")
        next_version, next_round, prev_expired_at = int(existing.get("version") or 1) + 1, int(existing.get("round") or 1) + 1, str(existing.get("expiresAt") or "")

    files = sorted(parse_lossless_files(files_nul_path, files_json))
    total_files = int(total_files_s) if total_files_s else len(files)
    core_b, noncore_b, ddl_f, root_path = [], [], [], pathlib.Path(repo_root)
    for f in files:
        nf = norm_rel(f)
        _classify_billing(f, nf, core_b, noncore_b)
        if is_auto_executed_sql_migration(nf):
            sql_text = None
            if sha:
                gshow = run_git(repo_root, ["show", f"{sha}:{nf}"])
                if gshow is not None and gshow.returncode == 0: sql_text = gshow.stdout
                else: ddl_f.append(f); continue
            else:
                cand = pathlib.Path(f) if pathlib.Path(f).is_absolute() else root_path / f
                if cand.is_file(): sql_text = cand.read_text(encoding="utf-8", errors="replace")
            if sql_text is None or not is_safe_ddl_sql(sql_text)[0]: ddl_f.append(f)

    has_ddl = bool(ddl_f) or code == "DESTRUCTIVE_DDL_LOCKED" or (scope and "ddl" in scope.split("+"))
    if not scope and kind == "blast_voucher":
        scope = "ddl+billing" if (has_ddl and (core_b or noncore_b)) else ("ddl" if has_ddl else "billing")
    if risk_cat_arg in ("ux_degradation", "billing_change"): risk_cat = risk_cat_arg
    elif code == "BILLING_CORE_LOCKED" or scope == "billing" or (core_b and not has_ddl): risk_cat = "billing_change"
    elif has_ddl or code == "DESTRUCTIVE_DDL_LOCKED" or kind == "breaker_unlock": risk_cat = "ux_degradation"
    elif any(PAYMENT_DIR_RE.search(norm_rel(f)) or BILLING_DIR_RE.search(norm_rel(f)) for f in files): risk_cat = "billing_change"
    else: risk_cat = "ux_degradation"

    dogfood_trunk = _single_trunk_dogfood_trunk()
    if dogfood_trunk and norm_branch == dogfood_trunk:
        comm_detail = f"仅作用于本机单主干 Dogfood（{dogfood_trunk}）本地门禁审核，不会触发 kl-mirror 商业生产切流"
    elif norm_branch == "feat/v5-selfhost":
        comm_detail = "仅作用于个人版，完全不会影响商业版"
    else:
        comm_detail = "仅作用于当前测试分支，完全不会影响商业版"
    is_billing_risk = risk_cat == "billing_change" or bool(core_b)
    b_light = {"key": "billingFormulaSafety", "label": "计费方式影响", "level": "red" if is_billing_risk else "green", "detail": "涉及核心计费或支付逻辑，可能会改变扣费或定价方式" if is_billing_risk else "不涉及扣费、定价或支付逻辑，计费方式不变"}
    d_light = {"key": "dataIntegrity", "label": "数据与体验安全", "level": "red" if has_ddl else ("yellow" if risk_cat == "ux_degradation" else "green"), "detail": "包含数据库删除或不可逆修改，可能影响用户数据或线上体验" if has_ddl else ("涉及用户体验底线或稳定性防线，请确认不会导致体验下降" if risk_cat == "ux_degradation" else "无删表或破坏性结构修改，用户数据安全")}
    r_light = {"key": "rollbackSafety", "label": "回滚恢复能力", "level": "yellow" if has_ddl else "green", "detail": "含数据库结构变更，上线后若异常需要额外人工回滚" if has_ddl else "支持一键秒级回滚，异常可自动恢复到上一版本"}
    safety_lights = [{"key": "commercialIsolation", "label": "商业版隔离", "level": "green", "detail": comm_detail}, b_light, d_light, r_light]

    st_parsed = json.loads(steward_raw)
    steward_verdict = {"present": bool(st_parsed.get("present")), "verdict": str(st_parsed.get("verdict") or "missing")}
    for k in ("authorFamily", "stewardFamily", "stewardModel", "recordedAt", "summary"):
        if isinstance(st_parsed.get(k), str) and st_parsed[k].strip(): steward_verdict[k] = st_parsed[k].strip()
    if steward_verdict["present"]: steward_verdict["hmacVerified"] = bool(st_parsed.get("hmacVerified"))

    def _clean_subject(raw_subj: str) -> str:
        s = re.sub(r"^(?:feat|fix|bug|refactor|chore|ci|docs|perf|test|revert|style|build)(?:\([^)]*\))?!?:\s*", "", raw_subj.strip(), flags=re.IGNORECASE)
        s = re.sub(r"\[?OCV5-\d+\]?:?\s*", "", s, flags=re.IGNORECASE)
        s = re.sub(r"\(\s*\)", "", s)
        s = re.sub(r"\b[0-9a-f]{12,40}\b", "", s)
        return re.sub(r"\s+", " ", s).strip(" ：:;-")

    clean_subj = ""
    if sha:
        target_paths = [
            norm_rel(f) for f in (ddl_f or core_b or files)[:30]
            if f and f != "<inline-sql>"
        ]
        cleaned_subjects = []
        if resolved_base_sha and resolved_base_sha != sha and target_paths:
            range_spec = f"{resolved_base_sha}..{sha}"
            glog_touched = run_git(repo_root, ["log", "--no-merges", "--format=%s", "-n", "10", range_spec, "--", *target_paths])
            lines = glog_touched.stdout.splitlines() if (glog_touched is not None and glog_touched.returncode == 0) else []
            if not any(ln.strip() for ln in lines):
                glog_touched = run_git(repo_root, ["log", "--format=%s", "-n", "10", range_spec, "--", *target_paths])
                lines = glog_touched.stdout.splitlines() if (glog_touched is not None and glog_touched.returncode == 0) else []
            seen_subj = set()
            for ln in lines:
                cs = _clean_subject(ln)
                if cs and cs not in seen_subj:
                    seen_subj.add(cs)
                    cleaned_subjects.append(cs)
        if cleaned_subjects:
            if len(cleaned_subjects) == 1:
                clean_subj = cleaned_subjects[0]
            elif len(cleaned_subjects) == 2:
                clean_subj = f"{cleaned_subjects[0]}；{cleaned_subjects[1]}"
            else:
                clean_subj = f"{cleaned_subjects[0]}；{cleaned_subjects[1]} 等 {len(cleaned_subjects)} 项变更"
        else:
            glog = run_git(repo_root, ["log", "-1", "--format=%s", sha])
            if glog is not None and glog.returncode == 0 and glog.stdout.strip():
                clean_subj = _clean_subject(glog.stdout.strip().splitlines()[0])

    if clean_subj: what_changed = f"本次改动：{clean_subj}（涉及 {len(files)} 个关键文件）。" if files else f"本次改动：{clean_subj}。"
    elif has_ddl: what_changed = f"本次改动包含 {len(ddl_f) or len(files) or 1} 处数据库结构删除或修改操作。"
    elif risk_cat == "billing_change": what_changed = f"本次改动修改了 {len(core_b) or len(files) or 1} 个核心计费或支付逻辑文件。"
    elif kind == "breaker_unlock": what_changed = "线上近期触发了自动保护暂停，现申请恢复个人版自动发版。"
    else: what_changed = f"本次改动调整了 {len(files) or total_files or 1} 项影响用户体验或核心保护的设置。"

    if has_ddl or code == "DESTRUCTIVE_DDL_LOCKED": why_need_you = "命中「用户体验可能下降」：检测到可能影响用户数据或线上体验的破坏性数据库变更，确认后才会放行。"
    elif risk_cat == "billing_change": why_need_you = "命中「计费方式可能变化」：本次改动涉及核心扣费/定价逻辑，可能会改变计费方式，需要你确认后才会生效。"
    elif kind == "breaker_unlock": why_need_you = "命中「用户体验可能下降」：近期连续出现异常回滚，系统已暂停自动发版，确认问题已修复后才会恢复。"
    else: why_need_you = "命中「用户体验可能下降」：本次改动放宽了页面体验或稳定性保护底线，可能会导致用户体验变差，需要你确认后才会放行。"

    sv = steward_verdict["verdict"]
    if sv == "veto": recommendation = {"action": "reject", "label": "建议驳回整改", "reason": "独立复核发现明确阻断风险，建议先驳回退回助手修复后再提交。"}
    elif sv == "invalid": recommendation = {"action": "caution", "label": "请核对后再决定", "reason": "独立复核结果未通过核验，请先确认改动细节无误后再拍板。"}
    elif sv == "approve" and steward_verdict.get("hmacVerified") is True:
        if has_ddl: recommendation = {"action": "caution", "label": "请核对后再决定", "reason": "独立复核已通过，但包含数据库结构变更，请确认无数据丢失风险后再批准。"}
        elif risk_cat == "billing_change": recommendation = {"action": "approve", "label": "建议批准", "reason": "独立复核已通过，商业版已隔离且支持秒级回滚；若计费调整符合预期可直接批准。"}
        else: recommendation = {"action": "approve", "label": "建议批准", "reason": "独立复核已通过，影响范围可控且支持秒级回滚，可直接批准放行。"}
    else:
        if has_ddl: recommendation = {"action": "caution", "label": "请核对后再决定", "reason": "本次包含数据库结构删除或修改且暂无独立复核结论，请确认不会影响用户数据后再决定。"}
        elif risk_cat == "billing_change": recommendation = {"action": "caution", "label": "请核对后再决定", "reason": "本次涉及核心扣费逻辑且暂无独立复核结论，请确认计费方式调整符合预期后再决定。"}
        else: recommendation = {"action": "caution", "label": "请核对后再决定", "reason": "暂无独立复核结论，请先确认改动不会导致用户体验下降后再决定。"}

    if title_arg.strip(): title = title_arg.strip()
    elif has_ddl or code == "DESTRUCTIVE_DDL_LOCKED": title = "数据库结构删除/修改，需要你确认"
    elif risk_cat == "billing_change": title = "计费规则变更，需要你确认"
    elif kind == "breaker_unlock": title = "恢复自动发版，需要你确认"
    else: title = "可能影响用户体验的变更，需要你确认"

    plain_summary = summary_arg.strip() if summary_arg.strip() else f"{what_changed}{why_need_you}"
    if kind == "blast_voucher":
        approve_effect = "立即放行本次变更并自动继续发版，同时自动通知助手继续后续处理"
        reject_effect = "拦下本次变更，线上版本与计费方式保持不变，退回助手调整" if risk_cat == "billing_change" else "拦下本次变更，线上版本与用户数据保持不变，退回助手调整"
    elif kind == "a0_approval":
        approve_effect, reject_effect = "立即放行本次变更并继续发版流程，同时自动通知助手继续后续处理", "拦下本次变更，原有体验与计费保护底线保持不变，退回助手调整"
    else:
        approve_effect, reject_effect = "解除暂停状态，恢复个人版自动发版，并通知助手继续处理", "保持暂停状态，继续拦截新改动上线，直到问题彻底解决"

    doc = {
        "schemaVersion": 1, "version": next_version, "round": next_round, "classification": classification, "id": approval_id,
        "kind": kind, "status": "pending", "code": code, "riskCategory": risk_cat, "branch": norm_branch,
        "title": title, "plainSummary": plain_summary, "whatChanged": what_changed, "whyNeedYou": why_need_you,
        "recommendation": recommendation, "approveEffect": approve_effect, "rejectEffect": reject_effect,
        "files": files, "totalChangedFiles": total_files, "safetyLights": safety_lights, "stewardVerdict": steward_verdict,
        "createdAt": now_dt.strftime("%Y-%m-%dT%H:%M:%SZ"), "expiresAt": (now_dt + dt.timedelta(hours=ttl)).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    if scope: doc["scope"] = scope
    if sha: doc["sha"] = sha
    if resolved_base_sha: doc["baseSha"] = resolved_base_sha
    if train_id: doc["trainId"] = train_id
    if ticket_id: doc["ticketId"] = ticket_id
    if allow_whole_s == "1": doc["allowWholeCommit"] = True
    if prev_expired_at: doc["previousExpiredAt"] = prev_expired_at
    doc["sha256"] = compute_sig(doc)
    write_exclusive_atomic(dest_path, json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"written": True, "doc": doc}, ensure_ascii=False))

elif op == "list":
    pending_dir, status_filter, limit_s, now_iso = args
    limit, now_dt, items = min(int(limit_s), 500), dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00")), []
    root = pathlib.Path(pending_dir)
    if root.is_dir() and not root.is_symlink():
        root_resolved = root.resolve()
        for ent in sorted(root.iterdir()):
            if not ID_FILE_RE.fullmatch(ent.name): continue
            try: st = os.lstat(ent)
            except OSError: continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size > MAX_BYTES or ent.resolve().parent != root_resolved: continue
            try: doc = json.loads(ent.read_text(encoding="utf-8"))
            except Exception: continue
            if not isinstance(doc, dict) or doc.get("schemaVersion") != 1 or doc.get("id") != ent.stem or not verify_sig(doc): continue
            eff = str(doc.get("status") or "")
            if eff not in VALID_STATUSES: continue
            if eff == "pending":
                try:
                    if now_dt >= dt.datetime.fromisoformat(str(doc.get("expiresAt") or "").replace("Z", "+00:00")): eff = "expired"; doc = {**doc, "status": "expired"}
                except Exception: continue
            if status_filter == "all" or eff == status_filter: items.append(doc)
    items.sort(key=lambda d: (str(d.get("createdAt") or ""), str(d.get("id") or "")), reverse=True)
    print(json.dumps({"items": items[:limit]}, ensure_ascii=False, indent=2))

elif op == "reconcile":
    pending_dir, vouchers_dir, approvals_dir, breaker_file, cost_breaker_file, approval_id = args
    fpath, doc = load_verified(pending_dir, approval_id)
    if doc.get("status") == "approving":
        _, doc = reconcile_approving_doc(fpath, doc, vouchers_dir, approvals_dir, breaker_file, cost_breaker_file)
    print(json.dumps(doc, ensure_ascii=False, indent=2))

elif op == "inspect_pending":
    pending_dir, vouchers_dir, approvals_dir, breaker_file, cost_breaker_file, approval_id, exp_ver_s, exp_sha, now_iso = args
    fpath, doc = load_verified(pending_dir, approval_id)
    norm_branch = norm_branch_name(doc.get("branch"))
    if is_commercial_branch(norm_branch): sys.stderr.write("COMMERCIAL_BRANCH_HARD_LOCK: commercial branch cannot be auto-audited\n"); sys.exit(21)
    if str(doc.get("classification") or "") == "absolute_reject": sys.stderr.write("ABSOLUTE_REJECT_FORBIDDEN\n"); sys.exit(21)
    if str(doc.get("status") or "") == "approving":
        rec_st, rec_doc = reconcile_approving_doc(fpath, doc, vouchers_dir, approvals_dir, breaker_file, cost_breaker_file)
        if rec_st == "reconcile_required": sys.stderr.write(f"RECONCILE_REQUIRED: {rec_doc.get('lastError')}\n"); sys.exit(20)
        doc = rec_doc
    cur_ver = int(doc.get("version") or 1)
    if exp_ver_s and cur_ver != int(exp_ver_s): sys.stderr.write(f"CONFLICT_VERSION_MISMATCH: expected={exp_ver_s} actual={cur_ver}\n"); sys.exit(17)
    if exp_sha and not hmac.compare_digest(str(doc.get("sha256") or ""), exp_sha): sys.stderr.write("CONFLICT_SHA256_MISMATCH\n"); sys.exit(17)
    cur_status = str(doc.get("status") or "")
    if cur_status != "pending": sys.stderr.write(f"ALREADY_RESOLVED: approval {approval_id} is already in state '{cur_status}'\n"); sys.exit(15)
    now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
    if now_dt >= dt.datetime.fromisoformat(str(doc.get("expiresAt") or "").replace("Z", "+00:00")):
        sys.stderr.write(f"APPROVAL_EXPIRED: approval {approval_id} expired at {doc.get('expiresAt')}\n"); sys.exit(16)
    print(json.dumps(doc, ensure_ascii=False))

elif op == "decide_prep":
    pending_dir, vouchers_dir, approvals_dir, breaker_file, cost_breaker_file, approval_id, decision, actor, note, exp_ver_s, exp_sha, allow_whole_s, pub_gh_s, now_iso, agent_audit_raw = args
    fpath, doc = load_verified(pending_dir, approval_id)
    norm_branch = norm_branch_name(doc.get("branch"))
    if is_commercial_branch(norm_branch): sys.stderr.write("COMMERCIAL_BRANCH_HARD_LOCK: commercial branch cannot be approved\n"); sys.exit(21)
    if str(doc.get("classification") or "") == "absolute_reject": sys.stderr.write("ABSOLUTE_REJECT_FORBIDDEN\n"); sys.exit(21)

    # B4: Self-heal stale 'approving' state inside per-ID flock before proceeding!
    if str(doc.get("status") or "") == "approving":
        rec_st, rec_doc = reconcile_approving_doc(fpath, doc, vouchers_dir, approvals_dir, breaker_file, cost_breaker_file)
        if rec_st == "approved":
            if decision == "approve":
                print(json.dumps({"done": True, "doc": rec_doc}, ensure_ascii=False)); sys.exit(0)
            sys.stderr.write(f"ALREADY_RESOLVED: approval {approval_id} reconciled as approved\n"); sys.exit(15)
        elif rec_st == "reconcile_required":
            sys.stderr.write(f"RECONCILE_REQUIRED: {rec_doc.get('lastError')}\n"); sys.exit(20)
        doc = rec_doc  # Rolled back to pending cleanly!

    cur_ver = int(doc.get("version") or 1)
    if exp_ver_s and cur_ver != int(exp_ver_s): sys.stderr.write(f"CONFLICT_VERSION_MISMATCH: expected={exp_ver_s} actual={cur_ver}\n"); sys.exit(17)
    if exp_sha and not hmac.compare_digest(str(doc.get("sha256") or ""), exp_sha): sys.stderr.write("CONFLICT_SHA256_MISMATCH\n"); sys.exit(17)
    cur_status = str(doc.get("status") or "")
    if cur_status != "pending": sys.stderr.write(f"ALREADY_RESOLVED: approval {approval_id} is already in state '{cur_status}'\n"); sys.exit(15)
    now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
    if now_dt >= dt.datetime.fromisoformat(str(doc.get("expiresAt") or "").replace("Z", "+00:00")):
        sys.stderr.write(f"APPROVAL_EXPIRED: approval {approval_id} expired at {doc.get('expiresAt')}\n"); sys.exit(16)

    agent_audit = parse_agent_audit(agent_audit_raw)
    actor_clean = actor.strip()
    decided_by_kind = "agent_auditor" if actor_clean.startswith("agent-auditor:") else "human_admin"
    clean_note = " ".join(note.replace("\r", " ").replace("\n", " ").split()).strip()
    dec_obj = {"action": decision, "decidedBy": actor_clean, "decidedByKind": decided_by_kind, "decidedAt": now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")}
    if clean_note: dec_obj["note"] = clean_note
    if agent_audit is not None: dec_obj["agentAudit"] = agent_audit
    if decision == "reject":
        upd = {**doc}; upd.pop("pendingArtifactId", None)
        if agent_audit is not None:
            upd["agentAudit"] = agent_audit
            if agent_audit.get("verdict") == "error":
                upd["lastError"] = str(agent_audit.get("error") or agent_audit.get("reason") or clean_note or "agent audit error").strip()[:300]
            else:
                upd.pop("lastError", None)
        else:
            upd.pop("lastError", None)
        upd["status"] = "rejected"; upd["version"] = cur_ver + 1; upd["decision"] = dec_obj; upd["sha256"] = compute_sig(upd)
        write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({"done": True, "doc": upd}, ensure_ascii=False)); sys.exit(0)

    kind = str(doc.get("kind") or "")
    files = [x for x in (doc.get("files") or []) if isinstance(x, str) and x]
    sha = str(doc.get("sha") or "").strip()
    scope = str(doc.get("scope") or "").strip()
    if kind == "blast_voucher":
        scope = scope or ("ddl" if doc.get("code") == "DESTRUCTIVE_DDL_LOCKED" else "billing")
        if scope not in ("ddl", "billing", "ddl+billing") or not files: sys.stderr.write("INVALID_BLAST_APPROVAL\n"); sys.exit(11)
        pending_aid = "bv-" + hashlib.sha256(f"{approval_id}:{cur_ver}:{sha}".encode("utf-8")).hexdigest()[:16]
    elif kind == "a0_approval":
        if not SHA40_RE.fullmatch(sha): sys.stderr.write("MISSING_A0_SHA\n"); sys.exit(11)
        if not files and allow_whole_s != "1" and doc.get("allowWholeCommit") is not True:
            sys.stderr.write("A0_WHOLE_COMMIT_CONFIRM_REQUIRED: empty files list requires explicit --allow-whole-commit\n"); sys.exit(14)
        pending_aid = f"a0-{sha}"
    elif kind == "breaker_unlock":
        if len(clean_note) < 8: sys.stderr.write("REASON_TOO_SHORT: breaker_unlock requires --note with at least 8 characters\n"); sys.exit(14)
        pending_aid = f"unlock-{approval_id}"
    else: sys.stderr.write(f"INVALID_KIND: {kind}\n"); sys.exit(11)

    app = {**doc}; app.pop("lastError", None); app["status"] = "approving"; app["version"] = cur_ver; app["pendingArtifactId"] = pending_aid; app["decision"] = dec_obj
    if agent_audit is not None: app["agentAudit"] = agent_audit
    if kind == "a0_approval" and pub_gh_s == "1": app["publishGithubStatus"] = True
    app["sha256"] = compute_sig(app)
    write_exclusive_atomic(fpath, json.dumps(app, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"done": False, "kind": kind, "scope": scope, "branch": norm_branch, "sha": sha, "baseSha": str(doc.get("baseSha") or ""), "files": files, "curVersion": cur_ver, "cleanNote": clean_note, "pendingArtifactId": pending_aid}, ensure_ascii=False))

elif op == "decide_commit":
    pending_dir, vouchers_dir, approvals_dir, breaker_file, approval_id, kind, sha, cur_ver_s, mint_rc_s, issued_id, pending_aid, default_resume, pub_gh_s, mint_out, fail_after_s = args
    cur_ver, mint_rc, fail_after, pub_gh = int(cur_ver_s), int(mint_rc_s), fail_after_s == "1", pub_gh_s == "1"
    fpath = pathlib.Path(pending_dir).resolve() / f"{approval_id}.json"
    doc = json.loads(fpath.read_text(encoding="utf-8"))
    gh_verified = True
    if kind == "a0_approval" and pub_gh and mint_rc == 0:
        gp = pathlib.Path(approvals_dir) / f"{sha}.gh.json"
        try: gh_verified = gp.is_file() and not gp.is_symlink() and json.loads(gp.read_text(encoding="utf-8")).get("publishedGithubStatus") is True
        except Exception: gh_verified = False
    if mint_rc == 0 and issued_id and gh_verified and not fail_after:
        upd = {**doc}; upd.pop("lastError", None); upd.pop("pendingArtifactId", None); upd["status"] = "approved"; upd["version"] = cur_ver + 1
        dec = dict(upd.get("decision") or {}); dec["issuedArtifactId"] = issued_id; dec["resumeStatus"] = default_resume; upd["decision"] = dec; upd["sha256"] = compute_sig(upd)
        write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(upd, ensure_ascii=False, indent=2)); sys.exit(0)

    detected = issued_id if (issued_id and (mint_rc == 0 or fail_after)) else ""
    if not detected:
        if kind == "blast_voucher" and pending_aid and os.path.isfile(os.path.join(vouchers_dir, f"{pending_aid}.json")): detected = pending_aid
        elif kind == "a0_approval" and sha and os.path.isfile(os.path.join(approvals_dir, f"{sha}.json")): detected = pending_aid or f"a0-{sha}"
        elif kind == "breaker_unlock" and os.path.isfile(breaker_file):
            try:
                if json.loads(open(breaker_file, encoding="utf-8").read()).get("tripped") is False: detected = pending_aid or f"unlock-{approval_id}"
            except Exception: pass
    err_summary = ("simulated post-mint persistence error" if fail_after else ("GitHub status publish not confirmed" if not gh_verified else mint_out.strip() or f"mint failed (rc={mint_rc})"))[:300]
    upd = {**doc}; upd.pop("pendingArtifactId", None); upd["version"] = cur_ver + 1; upd["lastError"] = err_summary
    if detected:
        upd["status"] = "reconcile_required"
        dec = dict(upd.get("decision") or {}); dec["issuedArtifactId"] = detected; upd["decision"] = dec; upd["sha256"] = compute_sig(upd)
        write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
        sys.stderr.write(f"RECONCILE_REQUIRED: artifact {detected} already created ({err_summary})\n"); sys.exit(20)
    upd["status"] = "pending"; upd.pop("decision", None); upd.pop("agentAudit", None); upd["sha256"] = compute_sig(upd)
    write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
    sys.stderr.write(f"ARTIFACT_MINT_FAILED: rolled back to pending ({err_summary})\n"); sys.exit(1)

elif op == "update_resume":
    pending_dir, approval_id, resume_status, claim_from, expected_unit, resume_unit, train_id, resume_detail, now_iso = args
    fpath, doc = load_verified(pending_dir, approval_id)
    if doc.get("status") != "approved": sys.stderr.write(f"NOT_APPROVED: cannot update resume status when status='{doc.get('status')}'\n"); sys.exit(15)
    dec = dict(doc.get("decision") or {})
    cur_resume = str(dec.get("resumeStatus") or "not_started")
    if not claim_from.strip() and not expected_unit.strip() and cur_resume in ("starting", "started", "running", "completed"):
        sys.stderr.write(f"RESUME_FENCE_REQUIRED: cannot overwrite active/terminal resumeStatus='{cur_resume}' without --claim-from or --expected-unit\n"); sys.exit(18)
    if claim_from.strip():
        allowed = {s.strip() for s in claim_from.split(",") if s.strip()}
        if cur_resume not in allowed:
            sys.stderr.write(f"RESUME_ALREADY_CLAIMED: current resumeStatus='{cur_resume}' not in [{claim_from}]\n"); sys.exit(18)
    if expected_unit.strip():
        cur_unit = str(dec.get("resumeUnit") or "").strip()
        if cur_unit != expected_unit.strip():
            sys.stderr.write(f"RESUME_UNIT_MISMATCH: current resumeUnit='{cur_unit}' != expected '{expected_unit.strip()}'\n"); sys.exit(18)
    dec["resumeStatus"] = resume_status
    if resume_status == "starting":
        now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
        dec["resumeClaimExpiresAt"] = (now_dt + dt.timedelta(seconds=60)).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        dec.pop("resumeClaimExpiresAt", None)
    if resume_unit.strip():
        dec["resumeUnit"] = resume_unit.strip()
    elif resume_status in ("not_started_busy", "head_moved", "not_applicable", "skipped"):
        dec.pop("resumeUnit", None)
    if resume_detail.strip(): dec["resumeDetail"] = resume_detail.strip()
    upd = {**doc, "decision": dec, "version": int(doc.get("version") or 1) + 1}
    if train_id.strip(): upd["trainId"] = train_id.strip()
    upd["sha256"] = compute_sig(upd)
    write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(upd, ensure_ascii=False, indent=2))

elif op == "resolve":
    pending_dir, approval_id, decision, actor, note, voucher_id, resume_status, resume_unit, resume_detail, now_iso = args
    fpath, doc = load_verified(pending_dir, approval_id)
    if is_commercial_branch(norm_branch_name(doc.get("branch"))): sys.stderr.write("COMMERCIAL_BRANCH_HARD_LOCK\n"); sys.exit(21)
    if str(doc.get("classification") or "") == "absolute_reject": sys.stderr.write("ABSOLUTE_REJECT_FORBIDDEN\n"); sys.exit(21)
    if str(doc.get("status") or "") != "pending": sys.stderr.write(f"ALREADY_RESOLVED: state='{doc.get('status')}'\n"); sys.exit(15)
    now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
    if now_dt >= dt.datetime.fromisoformat(str(doc.get("expiresAt") or "").replace("Z", "+00:00")): sys.stderr.write("APPROVAL_EXPIRED\n"); sys.exit(16)
    dec_obj = {"action": decision, "decidedBy": actor.strip(), "decidedAt": now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")}
    if note.strip(): dec_obj["note"] = note.strip()
    if voucher_id.strip(): dec_obj["issuedArtifactId"] = voucher_id.strip()
    if resume_status.strip(): dec_obj["resumeStatus"] = resume_status.strip()
    if resume_unit.strip(): dec_obj["resumeUnit"] = resume_unit.strip()
    if resume_detail.strip(): dec_obj["resumeDetail"] = resume_detail.strip()
    upd = {**doc, "status": "approved" if decision == "approve" else "rejected", "version": int(doc.get("version") or 1) + 1, "decision": dec_obj}
    upd["sha256"] = compute_sig(upd)
    write_exclusive_atomic(fpath, json.dumps(upd, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(upd, ensure_ascii=False, indent=2))
PY
}

cmd_record_pending_approval() {
  local id="" kind="" code="" branch="" sha="" base_ref="" train_id="" ticket_id="" scope="" risk_category="" title="" summary="" ttl_hours="24" repo_root="." total_files="" files_json="" files_nul=0 classification="human_review_required" allow_whole_commit=0
  local -a raw_files=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) id="${2:-}"; shift 2 ;; --kind) kind="${2:-}"; shift 2 ;; --code) code="${2:-}"; shift 2 ;; --branch) branch="${2:-}"; shift 2 ;;
      --sha) sha="${2:-}"; shift 2 ;; --base-ref) base_ref="${2:-}"; shift 2 ;; --train) train_id="${2:-}"; shift 2 ;; --ticket) ticket_id="${2:-}"; shift 2 ;;
      --scope) scope="${2:-}"; shift 2 ;; --risk-category) risk_category="${2:-}"; shift 2 ;; --title) title="${2:-}"; shift 2 ;; --summary) summary="${2:-}"; shift 2 ;;
      --ttl-hours) ttl_hours="${2:-}"; shift 2 ;; --repo-root) repo_root="${2:-}"; shift 2 ;; --total-files) total_files="${2:-}"; shift 2 ;;
      --classification) classification="${2:-}"; shift 2 ;; --allow-whole-commit) allow_whole_commit=1; shift ;; --files-json) files_json="${2:-}"; shift 2 ;; --files-nul) files_nul=1; shift ;;
      --files) shift; while [[ $# -gt 0 && "$1" != --* ]]; do raw_files+=("$1"); shift; done ;;
      *) die_usage "unknown record-pending-approval argument: $1" ;;
    esac
  done
  [[ "$id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--id must match ^gov-[a-z0-9_-]{4,80}$ (got: ${id:-<empty>})"
  case "$kind" in blast_voucher|a0_approval|breaker_unlock) ;; *) die_usage "--kind must be blast_voucher | a0_approval | breaker_unlock" ;; esac
  case "$risk_category" in ""|ux_degradation|billing_change) ;; *) die_usage "--risk-category must be ux_degradation | billing_change" ;; esac
  case "$classification" in human_review_required|auto_pass) ;; absolute_reject) die_gate "ABSOLUTE_REJECT_FORBIDDEN: classification=absolute_reject 禁止创建审批单" ;; *) die_usage "--classification must be human_review_required | auto_pass | absolute_reject" ;; esac
  [[ -n "${code// /}" ]] || die_usage "--code is required"
  [[ -n "${branch// /}" ]] || die_usage "--branch is required"
  [[ -z "$sha" || "$sha" =~ ^[0-9a-f]{40}$ ]] || die_usage "--sha must be a 40-char lowercase hex commit SHA"
  [[ "$ttl_hours" =~ ^[0-9]+([.][0-9]+)?$ ]] || die_usage "--ttl-hours must be a positive number"
  [[ -z "$total_files" || "$total_files" =~ ^[0-9]+$ ]] || die_usage "--total-files must be a non-negative integer"
  _assert_not_prod_host "禁止创建审批单"
  if _is_hard_locked_commercial_branch "$branch"; then
    die_gate "COMMERCIAL_BRANCH_HARD_LOCK: 商业分支 feat/v5-aurora-rewrite 永久物理硬锁，禁止创建审批单"
  fi
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$PENDING_LOCKS_DIR/${id}.lock"
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: symlink lock file refused: $lock_file"
  local ts actor resolved_base_sha="" steward_json='{"present":false,"ok":false,"verdict":"missing","hmacVerified":false}'
  ts="$(now_iso)"; actor="$(actor_name)"
  if [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    resolved_base_sha="$(_resolve_exact_base_sha "$repo_root" "$sha" "$base_ref")"
    if [[ -z "$resolved_base_sha" ]]; then
      [[ -e "$STEWARD_RECEIPTS_DIR/${sha}.json" || -L "$STEWARD_RECEIPTS_DIR/${sha}.json" ]] && steward_json='{"present":true,"ok":false,"verdict":"invalid","hmacVerified":false,"summary":"无法确定比较基线，需人工核验"}'
    else steward_json="$(_verify_steward_receipt_authoritative "$sha" "$resolved_base_sha")"; fi
  fi
  local tmp_files_nul="" out_res="" rc=0
  tmp_files_nul="$(mktemp "${TMPDIR:-/tmp}/oc-rec-files.XXXXXX")"
  if [[ "$files_nul" == "1" ]]; then cat >"$tmp_files_nul"
  elif (( ${#raw_files[@]} > 0 )); then printf '%s\0' "${raw_files[@]}" >"$tmp_files_nul"; fi
  set +e
  out_res="$(exec 9>"$lock_file"; flock -w 15 -x 9 || { echo "LOCK_TIMEOUT: could not acquire lock for $id" >&2; exit 19; }; _pending_approval_py record "$id" "$kind" "$code" "$branch" "$sha" "$train_id" "$ticket_id" "$scope" "$title" "$summary" "$ttl_hours" "$repo_root" "$total_files" "$tmp_files_nul" "$files_json" "$ts" "$PENDING_APPROVALS_DIR" "$classification" "$allow_whole_commit" "$steward_json" "$risk_category" "$resolved_base_sha")"
  rc=$?; set -e
  rm -f -- "$tmp_files_nul" 2>/dev/null || true
  if [[ "$rc" -ne 0 ]]; then [[ "$rc" -eq 2 ]] && die_usage "record-pending-approval failed"; die_gate "record-pending-approval rejected (rc=$rc)"; fi
  local was_written="" doc_pretty=""
  was_written="$(python3 -c 'import json,sys; print("1" if json.loads(sys.argv[1]).get("written") else "0")' "$out_res")"
  doc_pretty="$(python3 -c 'import json,sys; print(json.dumps(json.loads(sys.argv[1])["doc"], ensure_ascii=False, indent=2))' "$out_res")"
  [[ "$was_written" == "1" ]] && append_audit_safe "$(python3 -c 'import json,sys; t,a,i,k,c,b,cls=sys.argv[1:]; print(json.dumps({"ts":t,"action":"record_pending_approval","actor":a,"approvalId":i,"kind":k,"code":c,"branch":b,"classification":cls,"outcome":"ok"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$id" "$kind" "$code" "$branch" "$classification")"
  printf '%s\n' "$doc_pretty"
}

cmd_list_pending_approvals() {
  local status_filter="pending" limit_arg="200"
  while [[ $# -gt 0 ]]; do case "$1" in --status) status_filter="${2:-}"; shift 2 ;; --limit) limit_arg="${2:-}"; shift 2 ;; *) die_usage "unknown list-pending-approvals argument: $1" ;; esac; done
  case "$status_filter" in pending|all|approving|approved|rejected|expired|reconcile_required) ;; *) die_usage "--status invalid" ;; esac
  [[ "$limit_arg" =~ ^[1-9][0-9]*$ ]] || die_usage "--limit must be a positive integer"
  _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  _pending_approval_py list "$PENDING_APPROVALS_DIR" "$status_filter" "$limit_arg" "$(now_iso)"
}

cmd_reconcile_pending_approval() {
  local id=""
  while [[ $# -gt 0 ]]; do case "$1" in --id) id="${2:-}"; shift 2 ;; *) die_usage "unknown reconcile-pending-approval argument: $1" ;; esac; done
  [[ "$id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--id must match ^gov-[a-z0-9_-]{4,80}$"
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$PENDING_LOCKS_DIR/${id}.lock" out_json="" rc=0
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: $lock_file"
  set +e; out_json="$(exec 9>"$lock_file"; flock -w 15 -x 9 || { echo "LOCK_TIMEOUT: $id" >&2; exit 19; }; _pending_approval_py reconcile "$PENDING_APPROVALS_DIR" "$VOUCHERS_DIR" "$APPROVALS_DIR" "$BREAKER_FILE" "$COST_BREAKER_FILE" "$id")"; rc=$?; set -e
  [[ "$rc" -eq 0 ]] || die_gate "reconcile-pending-approval failed (rc=$rc)"
  printf '%s\n' "$out_json"
}

cmd_decide_pending_approval() {
  local id="" decision="" actor_arg="" note="" expected_version="" expected_sha256="" allow_whole_commit=0 publish_gh=0 gh_repo="" agent_audit_json=""
  local repo_root="." base_ref="" voucher_ttl_hours="" bind_file_digests=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) id="${2:-}"; shift 2 ;; --decision) decision="${2:-}"; shift 2 ;; --actor) actor_arg="${2:-}"; shift 2 ;; --expected-version) expected_version="${2:-}"; shift 2 ;;
      --expected-sha256) expected_sha256="${2:-}"; shift 2 ;; --note) note="${2:-}"; shift 2 ;; --allow-whole-commit) allow_whole_commit=1; shift ;;
      --publish-github-status) publish_gh=1; shift ;; --github-repo) gh_repo="${2:-}"; shift 2 ;; --agent-audit-json) agent_audit_json="${2:-}"; shift 2 ;;
      --repo-root) repo_root="${2:-}"; shift 2 ;; --base-ref) base_ref="${2:-}"; shift 2 ;; --voucher-ttl-hours) voucher_ttl_hours="${2:-}"; shift 2 ;; --bind-file-digests) bind_file_digests=1; shift ;;
      *) die_usage "unknown decide-pending-approval argument: $1" ;;
    esac
  done
  [[ "$id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--id must match ^gov-[a-z0-9_-]{4,80}$"
  case "$decision" in approve|reject) ;; *) die_usage "--decision must be approve | reject" ;; esac
  [[ -n "${actor_arg// /}" ]] || die_usage "--actor <name> is required"
  [[ -z "$expected_version" || "$expected_version" =~ ^[1-9][0-9]*$ ]] || die_usage "--expected-version must be a positive integer"
  [[ -z "$expected_sha256" || "$expected_sha256" =~ ^[0-9a-f]{64}$ ]] || die_usage "--expected-sha256 must be a 64-char lowercase hex SHA-256"
  [[ -z "$voucher_ttl_hours" || "$voucher_ttl_hours" =~ ^[0-9]+([.][0-9]+)?$ ]] || die_usage "--voucher-ttl-hours must be a positive number"
  _assert_not_prod_host "禁止审批放行"
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$PENDING_LOCKS_DIR/${id}.lock" ts out_json rc=0
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: $lock_file"
  ts="$(now_iso)"
  set +e
  out_json="$(
    exec 9>"$lock_file"
    flock -w 15 -x 9 || { echo "LOCK_TIMEOUT: could not acquire lock for $id" >&2; exit 19; }
    prep_out="$(_pending_approval_py decide_prep "$PENDING_APPROVALS_DIR" "$VOUCHERS_DIR" "$APPROVALS_DIR" "$BREAKER_FILE" "$COST_BREAKER_FILE" "$id" "$decision" "$actor_arg" "$note" "$expected_version" "$expected_sha256" "$allow_whole_commit" "$publish_gh" "$ts" "$agent_audit_json")"
    prep_rc=$?; [[ "$prep_rc" -eq 0 ]] || exit "$prep_rc"
    mapfile -d '' -t _dp < <(python3 -c 'import json,sys; d=json.load(sys.stdin); vals=["1" if d.get("done") else "0", json.dumps(d.get("doc"),ensure_ascii=False,indent=2) if d.get("done") else "", str(d.get("kind","")), str(d.get("scope","")), str(d.get("branch","")), str(d.get("sha","")), str(d.get("curVersion","")), str(d.get("cleanNote","")), str(d.get("pendingArtifactId","")), json.dumps(d.get("files",[]),ensure_ascii=False), str(d.get("baseSha",""))]; sys.stdout.buffer.write(b"".join(v.encode("utf-8")+b"\x00" for v in vals))' <<<"$prep_out")
    if [[ "${_dp[0]}" == "1" ]]; then printf '%s\n' "${_dp[1]}"; exit 0; fi
    kind="${_dp[2]}"; scope="${_dp[3]}"; branch="${_dp[4]}"; sha="${_dp[5]}"; cur_ver="${_dp[6]}"; clean_note="${_dp[7]}"; pending_aid="${_dp[8]}"; files_json_arg="${_dp[9]}"; doc_base_sha="${_dp[10]}"
    artifact_reason="Approved ${id} by ${actor_arg}${clean_note:+: ${clean_note}}"
    mint_out=""; mint_rc=0; issued_id=""; default_resume="not_applicable"
    if [[ "${OC_GOVERNOR_TEST_FAIL_BEFORE_MINT:-0}" == "1" ]]; then mint_rc=1; mint_out="simulated pre-mint failure"
    elif [[ "$kind" == "blast_voucher" ]]; then
      default_resume="not_started"
      eff_base_ref="${base_ref:-$doc_base_sha}"
      auto_bind_ddl=0
      if [[ "$scope" == "ddl" && "$sha" =~ ^[0-9a-f]{40}$ && -n "$repo_root" && -d "$repo_root" ]] && git -C "$repo_root" -c safe.directory='*' cat-file -e "${sha}^{commit}" 2>/dev/null; then
        auto_bind_ddl=1
      fi
      if [[ "$auto_bind_ddl" == "1" ]]; then
        eff_v_ttl="${voucher_ttl_hours:-24}"
      else
        eff_v_ttl="${voucher_ttl_hours:-4}"
      fi
      b_args=(--id "$pending_aid" --scope "$scope" --reason "$artifact_reason" --ttl-hours "$eff_v_ttl" --branch "$branch" --approval-id "$id" --files-json "$files_json_arg")
      [[ -n "$sha" ]] && b_args+=(--sha "$sha")
      if [[ "$auto_bind_ddl" == "1" || "$bind_file_digests" == "1" ]]; then
        b_args+=(--bind-file-digests --repo-root "$repo_root")
        [[ -n "$eff_base_ref" ]] && b_args+=(--base-ref "$eff_base_ref")
      fi
      mint_out="$(cmd_issue_blast_voucher "${b_args[@]}" 2>&1)"; mint_rc=$?
      [[ "$mint_rc" -eq 0 ]] && issued_id="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])' <<<"$mint_out" 2>/dev/null || true)"
    elif [[ "$kind" == "a0_approval" ]]; then
      mapfile -d '' -t file_arr < <(python3 -c 'import json,sys; sys.stdout.buffer.write(b"".join((f.encode("utf-8")+b"\x00") for f in json.load(sys.stdin)["files"]))' <<<"$prep_out")
      a_args=(--sha "$sha" --reason "$artifact_reason" --ttl-hours 24)
      for af in "${file_arr[@]}"; do a_args+=(--allowed-path "$af"); done
      if [[ "$publish_gh" == "1" ]]; then a_args+=(--publish-github-status); [[ -n "$gh_repo" ]] && a_args+=(--github-repo "$gh_repo"); fi
      mint_out="$(cmd_approve_a0 "${a_args[@]}" 2>&1)"; mint_rc=$?; [[ "$mint_rc" -eq 0 ]] && issued_id="$pending_aid"
    elif [[ "$kind" == "breaker_unlock" ]]; then
      mint_out="$(cmd_unlock_breaker --reason "$clean_note" --actor "$actor_arg" 2>&1)"; mint_rc=$?; [[ "$mint_rc" -eq 0 ]] && issued_id="$pending_aid"
    fi
    _pending_approval_py decide_commit "$PENDING_APPROVALS_DIR" "$VOUCHERS_DIR" "$APPROVALS_DIR" "$BREAKER_FILE" "$id" "$kind" "$sha" "$cur_ver" "$mint_rc" "$issued_id" "$pending_aid" "$default_resume" "$publish_gh" "$mint_out" "${OC_GOVERNOR_TEST_FAIL_AFTER_MINT:-0}"
  )"
  rc=$?; set -e
  if [[ "$rc" -ne 0 ]]; then
    append_audit_safe "$(python3 -c 'import json,sys; t,a,i,d,r=sys.argv[1:]; print(json.dumps({"ts":t,"action":"decide_pending_approval","actor":a,"approvalId":i,"decision":d,"rc":int(r),"outcome":"failed"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor_arg" "$id" "$decision" "$rc")"
    die_gate "decide-pending-approval failed (rc=$rc)"
  fi
  local out_art=""
  out_art="$(python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("decision") or {}).get("issuedArtifactId") or "")' <<<"$out_json" 2>/dev/null || true)"
  append_audit_safe "$(python3 -c 'import json,sys; t,a,i,d,v=sys.argv[1:]; ev={"ts":t,"action":"decide_pending_approval","actor":a,"approvalId":i,"decision":d,"outcome":"ok"}; (ev.update({"issuedArtifactId":v}) if v else None); print(json.dumps(ev, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor_arg" "$id" "$decision" "$out_art")"
  printf '%s\n' "$out_json"
}

_gov_root_is_opt_openclaude() {
  python3 - "$GOV_ROOT" <<'PY'
import os, sys
raw = sys.argv[1] or "/opt/openclaude/harness-gate"
if ".." in raw.replace("\\", "/").split("/"):
    sys.exit(0)
abs_p = os.path.abspath(raw)
try:
    real_p = os.path.realpath(abs_p)
except Exception:
    real_p = abs_p
for p in (raw, abs_p, real_p):
    if p == "/opt/openclaude" or p.startswith("/opt/openclaude/"):
        sys.exit(0)
sys.exit(1)
PY
}

_resolve_audit_script_path() {
  if [[ -n "${OC_GOVERNOR_AUDIT_BIN:-}" ]]; then
    if _gov_root_is_opt_openclaude; then
      echo "✗ [oc-governor] UNSAFE_AUDIT_BIN: OC_GOVERNOR_AUDIT_BIN is forbidden under /opt/openclaude/" >&2
      return 1
    fi
    if [[ -f "$OC_GOVERNOR_AUDIT_BIN" && ! -d "$OC_GOVERNOR_AUDIT_BIN" ]]; then
      printf '%s\n' "$OC_GOVERNOR_AUDIT_BIN"
      return 0
    fi
    return 1
  fi
  if [[ -x "$GOV_ROOT/bin/agent-audit-approval" && ! -d "$GOV_ROOT/bin/agent-audit-approval" ]]; then
    printf '%s\n' "$GOV_ROOT/bin/agent-audit-approval"
    return 0
  fi
  if [[ -f "$SCRIPT_DIR/agent-audit-approval.sh" ]]; then
    printf '%s\n' "$SCRIPT_DIR/agent-audit-approval.sh"
    return 0
  fi
  return 1
}

cmd_auto_audit_approval() {
  local id="" kind="" code="" branch="" sha="" base_ref="" repo_root="." scope="" train_id="" ticket_id=""
  local total_files="" files_json="" files_nul=0 title="" summary="" risk_category="" classification="human_review_required"
  local ttl_hours="24" voucher_ttl_hours="" convergence_key="" allow_whole_commit=0 publish_gh=0 gh_repo="" reason="" model="" timeout_sec=""
  local expected_version="" expected_sha256=""
  local -a raw_files=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) id="${2:-}"; shift 2 ;;
      --kind) kind="${2:-}"; shift 2 ;;
      --code) code="${2:-}"; shift 2 ;;
      --branch) branch="${2:-}"; shift 2 ;;
      --sha) sha="${2:-}"; shift 2 ;;
      --base-ref) base_ref="${2:-}"; shift 2 ;;
      --repo-root) repo_root="${2:-}"; shift 2 ;;
      --scope) scope="${2:-}"; shift 2 ;;
      --train) train_id="${2:-}"; shift 2 ;;
      --ticket) ticket_id="${2:-}"; shift 2 ;;
      --convergence-key) convergence_key="${2:-}"; shift 2 ;;
      --voucher-ttl-hours) voucher_ttl_hours="${2:-}"; shift 2 ;;
      --total-files) total_files="${2:-}"; shift 2 ;;
      --files-json) files_json="${2:-}"; shift 2 ;;
      --files-nul) files_nul=1; shift ;;
      --title) title="${2:-}"; shift 2 ;;
      --summary) summary="${2:-}"; shift 2 ;;
      --risk-category) risk_category="${2:-}"; shift 2 ;;
      --classification) classification="${2:-}"; shift 2 ;;
      --ttl-hours) ttl_hours="${2:-}"; shift 2 ;;
      --allow-whole-commit) allow_whole_commit=1; shift ;;
      --publish-github-status) publish_gh=1; shift ;;
      --github-repo) gh_repo="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      --model) model="${2:-}"; shift 2 ;;
      --timeout) timeout_sec="${2:-}"; shift 2 ;;
      --expected-version) expected_version="${2:-}"; shift 2 ;;
      --expected-sha256) expected_sha256="${2:-}"; shift 2 ;;
      --files) shift; while [[ $# -gt 0 && "$1" != --* ]]; do raw_files+=("$1"); shift; done ;;
      *) die_usage "unknown auto-audit-approval argument: $1" ;;
    esac
  done

  [[ "$id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--id must match ^gov-[a-z0-9_-]{4,80}$ (got: ${id:-<empty>})"
  _assert_not_prod_host "禁止自动审计或建单"
  if [[ "$classification" == "absolute_reject" ]]; then
    echo "✗ [oc-governor] ABSOLUTE_REJECT_FORBIDDEN: classification=absolute_reject 禁止自动审计或建单" >&2
    exit 21
  fi
  if [[ -n "${branch// /}" ]]; then
    if _is_hard_locked_commercial_branch "$branch"; then
      echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: 商业分支 feat/v5-aurora-rewrite 永久物理硬锁，禁止自动审计或建单" >&2
      exit 21
    fi
  fi

  # [P1-13] Acquire outer control-plane mutex across "audit + voucher mint" whenever handling blast_voucher DDL approvals
  local outer_ddl_locked=0 outer_ddl_lock_path="" outer_wait_sec=240
  if [[ "$timeout_sec" =~ ^[1-9][0-9]*$ ]]; then
    outer_wait_sec=$(( timeout_sec + 60 ))
  fi
  if [[ "${_OC_DDL_AUTO_AUDIT_LOCK_HELD:-0}" != "1" && "$kind" == "blast_voucher" && "$code" == "DESTRUCTIVE_DDL_LOCKED" ]]; then
    outer_ddl_lock_path="$(_prepare_ddl_outer_lock_path)" || die_gate "unsafe audit-convergence outer lock directory"
    [[ ! -L "$outer_ddl_lock_path" ]] || die_gate "UNSAFE_LOCK_FILE: $outer_ddl_lock_path"
    exec 7>"$outer_ddl_lock_path"
    flock -w "$outer_wait_sec" -x 7 || die_gate "LOCK_TIMEOUT: could not acquire ddl-auto-audit outer lock"
    export _OC_DDL_AUTO_AUDIT_LOCK_HELD=1
    outer_ddl_locked=1
  fi

  # Mode 1: Create approval record first if --kind/--code/--branch provided
  if [[ -n "$kind" || -n "$code" || -n "$branch" ]]; then
    [[ -n "$kind" && -n "$code" && -n "$branch" ]] || die_usage "auto-audit-approval create mode requires --kind, --code, and --branch together"
    local -a rec_args=(
      --id "$id" --kind "$kind" --code "$code" --branch "$branch"
      --classification "$classification" --ttl-hours "$ttl_hours" --repo-root "$repo_root"
    )
    [[ -n "$sha" ]] && rec_args+=(--sha "$sha")
    [[ -n "$base_ref" ]] && rec_args+=(--base-ref "$base_ref")
    [[ -n "$scope" ]] && rec_args+=(--scope "$scope")
    [[ -n "$train_id" ]] && rec_args+=(--train "$train_id")
    [[ -n "$ticket_id" ]] && rec_args+=(--ticket "$ticket_id")
    [[ -n "$total_files" ]] && rec_args+=(--total-files "$total_files")
    [[ -n "$title" ]] && rec_args+=(--title "$title")
    [[ -n "$summary" ]] && rec_args+=(--summary "$summary")
    [[ -n "$risk_category" ]] && rec_args+=(--risk-category "$risk_category")
    [[ "$allow_whole_commit" == "1" ]] && rec_args+=(--allow-whole-commit)
    if [[ -n "$files_json" ]]; then
      rec_args+=(--files-json "$files_json")
    elif [[ "$files_nul" == "1" ]]; then
      rec_args+=(--files-nul)
    elif (( ${#raw_files[@]} > 0 )); then
      rec_args+=(--files "${raw_files[@]}")
    fi
    local rec_err="" rec_rc=0
    set +e
    if [[ "$files_nul" == "1" ]]; then
      rec_err="$(cmd_record_pending_approval "${rec_args[@]}" 2>&1 >/dev/null)"
    else
      rec_err="$(cmd_record_pending_approval "${rec_args[@]}" 2>&1 >/dev/null </dev/null)"
    fi
    rec_rc=$?
    set -e
    if [[ "$rec_rc" -ne 0 ]]; then
      [[ -n "$rec_err" ]] && printf '%s\n' "$rec_err" >&2
      if [[ "$rec_err" == *"COMMERCIAL_BRANCH_HARD_LOCK"* || "$rec_err" == *"ABSOLUTE_REJECT_FORBIDDEN"* ]]; then
        exit 21
      fi
      die_gate "auto-audit-approval record phase failed (rc=$rec_rc)"
    fi
  fi

  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$PENDING_LOCKS_DIR/${id}.lock" ts
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: $lock_file"
  ts="$(now_iso)"

  local doc_json="" insp_rc=0
  set +e
  doc_json="$(exec 9>"$lock_file"; flock -w 15 -x 9 || { echo "LOCK_TIMEOUT: could not acquire lock for $id" >&2; exit 19; }; _pending_approval_py inspect_pending "$PENDING_APPROVALS_DIR" "$VOUCHERS_DIR" "$APPROVALS_DIR" "$BREAKER_FILE" "$COST_BREAKER_FILE" "$id" "$expected_version" "$expected_sha256" "$ts")"
  insp_rc=$?
  set -e
  if [[ "$insp_rc" -ne 0 ]]; then
    [[ "$insp_rc" -eq 21 ]] && exit 21
    die_gate "auto-audit-approval inspect failed (rc=$insp_rc)"
  fi

  local -a _doc_fields=()
  mapfile -d '' -t _doc_fields < <(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
vals = [
    str(d.get("kind") or ""),
    str(d.get("code") or ""),
    str(d.get("branch") or ""),
    str(d.get("sha") or ""),
    json.dumps(d.get("files") or [], ensure_ascii=False),
    str(d.get("plainSummary") or ""),
    "1" if d.get("allowWholeCommit") is True else "0",
    str(d.get("ticketId") or ""),
    str(d.get("baseSha") or ""),
    str(d.get("scope") or ""),
]
sys.stdout.buffer.write(b"".join(v.encode("utf-8") + b"\x00" for v in vals))
' "$doc_json")
  local doc_kind="${_doc_fields[0]}" doc_code="${_doc_fields[1]}" doc_branch="${_doc_fields[2]}"
  local doc_sha="${_doc_fields[3]}" doc_files_json="${_doc_fields[4]}" doc_summary="${_doc_fields[5]}"
  local doc_allow_whole="${_doc_fields[6]}" doc_ticket="${_doc_fields[7]}" doc_base_sha="${_doc_fields[8]}"
  local doc_scope="${_doc_fields[9]}"
  [[ "$doc_allow_whole" == "1" ]] && allow_whole_commit=1
  local eff_ticket="${ticket_id:-$doc_ticket}"
  local eff_base_ref="${base_ref:-$doc_base_sha}"

  if [[ "$outer_ddl_locked" == "0" && "${_OC_DDL_AUTO_AUDIT_LOCK_HELD:-0}" != "1" && "$doc_kind" == "blast_voucher" && "$doc_code" == "DESTRUCTIVE_DDL_LOCKED" ]]; then
    outer_ddl_lock_path="$(_prepare_ddl_outer_lock_path)" || die_gate "unsafe audit-convergence outer lock directory"
    [[ ! -L "$outer_ddl_lock_path" ]] || die_gate "UNSAFE_LOCK_FILE: $outer_ddl_lock_path"
    exec 7>"$outer_ddl_lock_path"
    flock -w "$outer_wait_sec" -x 7 || die_gate "LOCK_TIMEOUT: could not acquire ddl-auto-audit outer lock"
    export _OC_DDL_AUTO_AUDIT_LOCK_HELD=1
    outer_ddl_locked=1
  fi

  local default_model="${model:-${OC_GOVERNOR_AUDIT_MODEL:-gpt-6.3-astra}}"
  local audit_bin="" tmp_audit_out="" audit_rc=1 audit_missing=0
  tmp_audit_out="$(mktemp "${TMPDIR:-/tmp}/oc-gov-audit-out.XXXXXX")"
  audit_bin="$(_resolve_audit_script_path || true)"
  if [[ -z "$audit_bin" ]]; then
    audit_missing=1
    audit_rc=127
  else
    local -a audit_args=(
      --kind "$doc_kind"
      --code "$doc_code"
      --scope "$doc_scope"
      --branch "$doc_branch"
      --approval-id "$id"
      --repo-root "$repo_root"
      --files-json "$doc_files_json"
      --gov-root "$GOV_ROOT"
    )
    [[ -n "$doc_sha" ]] && audit_args+=(--sha "$doc_sha")
    [[ -n "$eff_base_ref" ]] && audit_args+=(--base-ref "$eff_base_ref")
    [[ -n "$doc_summary" ]] && audit_args+=(--summary "$doc_summary")
    [[ -n "$reason" ]] && audit_args+=(--reason "$reason")
    [[ -n "$eff_ticket" ]] && audit_args+=(--ticket "$eff_ticket")
    [[ -n "$convergence_key" ]] && audit_args+=(--convergence-key "$convergence_key")
    [[ -n "$model" ]] && audit_args+=(--model "$model")
    [[ -n "$timeout_sec" ]] && audit_args+=(--timeout "$timeout_sec")
    set +e
    if [[ -x "$audit_bin" ]]; then
      OC_GOVERNOR_ROOT="$GOV_ROOT" "$audit_bin" "${audit_args[@]}" >"$tmp_audit_out" 2>/dev/null
      audit_rc=$?
    else
      OC_GOVERNOR_ROOT="$GOV_ROOT" bash "$audit_bin" "${audit_args[@]}" >"$tmp_audit_out" 2>/dev/null
      audit_rc=$?
    fi
    set -e
    if [[ "$audit_rc" -eq 21 ]]; then
      rm -f -- "$tmp_audit_out" 2>/dev/null || true
      echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: audit script hard-locked commercial branch" >&2
      exit 21
    fi
  fi

  local parsed_audit=""
  parsed_audit="$(python3 - "$tmp_audit_out" "$audit_rc" "$audit_missing" "$default_model" "$ts" <<'PY'
import json, pathlib, re, sys
out_file_p, rc_s, missing_s, default_model, ts = sys.argv[1:]
raw = pathlib.Path(out_file_p).read_text(encoding="utf-8", errors="replace") if pathlib.Path(out_file_p).is_file() else ""
rc = int(rc_s)
missing = missing_s == "1"

def make_error(reason: str, err: str):
    return {
        "verdict": "error",
        "model": default_model,
        "summary": "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截",
        "reason": reason,
        "riskLevel": "high",
        "error": err,
        "checkedAt": ts,
        "durationMs": 0,
    }

def attach_conv_meta(dst: dict, src: dict):
    ar = src.get("auditRound")
    if isinstance(ar, int) and not isinstance(ar, bool) and ar >= 1:
        dst["auditRound"] = ar
    mar = src.get("maxAuditRounds")
    if isinstance(mar, int) and not isinstance(mar, bool) and mar >= 1:
        dst["maxAuditRounds"] = mar
    cid = src.get("convergenceId")
    if isinstance(cid, str) and re.fullmatch(r"conv-[0-9a-f]{16}", cid.strip()):
        dst["convergenceId"] = cid.strip()
    if src.get("cachedRound1") is True:
        dst["cachedRound1"] = True
    if src.get("cachedApproved") is True:
        dst["cachedApproved"] = True
    if isinstance(src.get("code"), str) and src["code"].strip():
        dst["code"] = src["code"].strip()[:80]
    if isinstance(src.get("blockers"), list):
        clean_b = []
        for idx, b in enumerate(src["blockers"][:500], start=1):
            if isinstance(b, dict):
                clean_b.append({
                    "id": str(b.get("id") or f"B{idx}").strip()[:32],
                    "file": str(b.get("file") or "").strip()[:240],
                    "issue": " ".join(str(b.get("issue") or "").replace("\r", " ").replace("\n", " ").split()).strip()[:480],
                    "fix": " ".join(str(b.get("fix") or "").replace("\r", " ").replace("\n", " ").split()).strip()[:480],
                })
        dst["blockers"] = clean_b
    if isinstance(src.get("blockerVerdicts"), list):
        dst["blockerVerdicts"] = [bv for bv in src["blockerVerdicts"][:500] if isinstance(bv, dict)]
    if isinstance(src.get("newRegressions"), list):
        dst["newRegressions"] = [nr for nr in src["newRegressions"][:500] if isinstance(nr, dict)]

doc = None
if not missing and raw.strip():
    for line in reversed(raw.strip().splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                cand = json.loads(s)
                if isinstance(cand, dict):
                    doc = cand
                    break
            except Exception:
                pass

if missing:
    audit_obj = make_error("缺少独立审计脚本 agent-audit-approval，按 fail-closed 拦截", "agent-audit-approval script not found")
elif doc is None:
    audit_obj = make_error(f"独立审计脚本返回非 JSON 输出 (rc={rc})，按 fail-closed 拦截", f"non-JSON output from agent-audit-approval (rc={rc})")
else:
    raw_v = doc.get("verdict")
    model = str(doc.get("model") or default_model).strip() or default_model
    checked_at = str(doc.get("checkedAt") or ts).strip() or ts
    summary = " ".join(str(doc.get("summary") or "").replace("\r", " ").replace("\n", " ").split()).strip()
    reason = " ".join(str(doc.get("reason") or "").replace("\r", " ").replace("\n", " ").split()).strip()
    err = " ".join(str(doc.get("error") or "").replace("\r", " ").replace("\n", " ").split()).strip()
    risk = doc.get("riskLevel") if doc.get("riskLevel") in ("low", "medium", "high") else None
    dur = doc.get("durationMs") if isinstance(doc.get("durationMs"), (int, float)) and not isinstance(doc.get("durationMs"), bool) and doc.get("durationMs") >= 0 else None

    if rc == 0 and raw_v == "approve" and summary:
        audit_obj = {"verdict": "approve", "model": model, "summary": summary[:500], "checkedAt": checked_at}
        if reason: audit_obj["reason"] = reason[:1600]
        if risk: audit_obj["riskLevel"] = risk
        if dur is not None: audit_obj["durationMs"] = int(dur)
        attach_conv_meta(audit_obj, doc)
    elif raw_v == "reject" and summary:
        audit_obj = {"verdict": "reject", "model": model, "summary": summary[:500], "checkedAt": checked_at}
        if reason: audit_obj["reason"] = reason[:1600]
        if risk: audit_obj["riskLevel"] = risk
        if dur is not None: audit_obj["durationMs"] = int(dur)
        attach_conv_meta(audit_obj, doc)
    else:
        audit_obj = {
            "verdict": "error",
            "model": model,
            "summary": (summary or "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截")[:500],
            "reason": (reason or f"独立审计返回异常 (verdict={raw_v!r}, rc={rc})，按 fail-closed 拦截")[:1600],
            "riskLevel": risk or "high",
            "error": (err or f"auditor returned rc={rc} verdict={raw_v!r}")[:600],
            "checkedAt": checked_at,
        }
        if dur is not None: audit_obj["durationMs"] = int(dur)
        attach_conv_meta(audit_obj, doc)

print(json.dumps(audit_obj, ensure_ascii=False))
PY
)"
  rm -f -- "$tmp_audit_out" 2>/dev/null || true

  local -a _af=()
  mapfile -d '' -t _af < <(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
vals = [
    str(d.get("verdict") or "error"),
    str(d.get("model") or "gpt-6.3-astra"),
    str(d.get("summary") or ""),
    str(d.get("reason") or ""),
    str(d.get("error") or ""),
]
sys.stdout.buffer.write(b"".join(v.encode("utf-8") + b"\x00" for v in vals))
' "$parsed_audit")
  local audit_verdict="${_af[0]}" audit_model="${_af[1]}" audit_summary="${_af[2]}" audit_reason="${_af[3]}" audit_error="${_af[4]}"
  local auditor_actor="agent-auditor:${audit_model}"

  if [[ "$audit_verdict" == "approve" ]]; then
    local approve_note="$audit_summary"
    if [[ "$doc_kind" == "breaker_unlock" && ${#approve_note} -lt 8 ]]; then
      approve_note="${approve_note} — 独立审计 Agent 自动核验通过"
    fi
    local -a dec_args=(
      --id "$id"
      --decision approve
      --actor "$auditor_actor"
      --note "$approve_note"
      --agent-audit-json "$parsed_audit"
      --repo-root "$repo_root"
    )
    [[ -n "$eff_base_ref" ]] && dec_args+=(--base-ref "$eff_base_ref")
    [[ -n "$voucher_ttl_hours" ]] && dec_args+=(--voucher-ttl-hours "$voucher_ttl_hours")
    [[ -n "$expected_version" ]] && dec_args+=(--expected-version "$expected_version")
    [[ -n "$expected_sha256" ]] && dec_args+=(--expected-sha256 "$expected_sha256")
    [[ "$allow_whole_commit" == "1" ]] && dec_args+=(--allow-whole-commit)
    [[ "$publish_gh" == "1" ]] && dec_args+=(--publish-github-status)
    [[ -n "$gh_repo" ]] && dec_args+=(--github-repo "$gh_repo")

    local dec_out="" dec_rc=0
    set +e
    dec_out="$(cmd_decide_pending_approval "${dec_args[@]}")"
    dec_rc=$?
    set -e
    if [[ "$dec_rc" -eq 0 ]]; then
      local issued_id=""
      issued_id="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print((d.get("decision") or {}).get("issuedArtifactId") or "")' "$dec_out" 2>/dev/null || true)"
      append_audit_safe "$(python3 -c '
import json, sys
ts, actor, aid, kind, code, branch, model, summary, vid, pa_raw = sys.argv[1:]
pa = json.loads(pa_raw)
ev = {"ts": ts, "action": "agent_auto_audit", "actor": actor, "approvalId": aid, "kind": kind, "code": code, "branch": branch, "verdict": "approve", "model": model, "summary": summary, "outcome": "ok"}
if vid: ev["issuedArtifactId"] = vid
if pa.get("auditRound") is not None: ev["auditRound"] = pa["auditRound"]
if pa.get("convergenceId"): ev["convergenceId"] = pa["convergenceId"]
if pa.get("cachedApproved") is True: ev["cachedApproved"] = True
print(json.dumps(ev, ensure_ascii=False, separators=(",", ":")))
' "$ts" "$auditor_actor" "$id" "$doc_kind" "$doc_code" "$doc_branch" "$audit_model" "$audit_summary" "$issued_id" "$parsed_audit")"
      if [[ "$outer_ddl_locked" == "1" ]]; then
        export _OC_DDL_AUTO_AUDIT_LOCK_HELD=0
        exec 7>&-
      fi
      printf '%s\n' "$dec_out"
      return 0
    fi

    # Fail-closed fallback if artifact mint failed after approve: never leave pending!
    local mint_err_audit="" rej_out=""
    mint_err_audit="$(python3 -c '
import json, sys
model, ts, rc_s = sys.argv[1:]
print(json.dumps({"verdict": "error", "model": model, "summary": "独立审计通过但签发治理产物失败，已按 fail-closed 拦截", "reason": f"decide-pending-approval approve failed (rc={rc_s})", "riskLevel": "high", "error": f"artifact mint failed (rc={rc_s})", "checkedAt": ts, "durationMs": 0}, ensure_ascii=False))
' "$audit_model" "$ts" "$dec_rc")"
    set +e
    rej_out="$(cmd_decide_pending_approval --id "$id" --decision reject --actor "$auditor_actor" --note "独立审计通过但签发治理产物失败，已按 fail-closed 拦截" --agent-audit-json "$mint_err_audit" 2>/dev/null)"
    set -e
    append_audit_safe "$(python3 -c '
import json, sys
ts, actor, aid, kind, code, branch, model, rc_s = sys.argv[1:]
print(json.dumps({"ts": ts, "action": "agent_auto_audit", "actor": actor, "approvalId": aid, "kind": kind, "code": code, "branch": branch, "verdict": "error", "model": model, "summary": "独立审计通过但签发治理产物失败，已按 fail-closed 拦截", "error": f"artifact mint failed (rc={rc_s})", "outcome": "error"}, ensure_ascii=False, separators=(",", ":")))
' "$ts" "$auditor_actor" "$id" "$doc_kind" "$doc_code" "$doc_branch" "$audit_model" "$dec_rc")"
    [[ -n "$rej_out" ]] && printf '%s\n' "$rej_out"
    exit 1
  fi

  # Strict no-pending policy: verdict == reject or error -> immediately persist as rejected!
  local rej_note="${audit_summary:-${audit_error:-独立审计 Agent 按 fail-closed 拦截}}"
  local -a rej_args=(
    --id "$id"
    --decision reject
    --actor "$auditor_actor"
    --note "$rej_note"
    --agent-audit-json "$parsed_audit"
  )
  [[ -n "$expected_version" ]] && rej_args+=(--expected-version "$expected_version")
  [[ -n "$expected_sha256" ]] && rej_args+=(--expected-sha256 "$expected_sha256")
  local rej_doc="" rej_rc=0
  set +e
  rej_doc="$(cmd_decide_pending_approval "${rej_args[@]}")"
  rej_rc=$?
  set -e
  local audit_outcome="error"
  [[ "$audit_verdict" == "reject" ]] && audit_outcome="rejected"
  append_audit_safe "$(python3 -c '
import json, sys
ts, actor, aid, kind, code, branch, verdict, model, summary, reason, err, outcome, pa_raw = sys.argv[1:]
pa = json.loads(pa_raw)
ev = {"ts": ts, "action": "agent_auto_audit", "actor": actor, "approvalId": aid, "kind": kind, "code": pa.get("code") or code, "branch": branch, "verdict": verdict, "model": model, "summary": summary, "outcome": outcome}
if reason: ev["reason"] = reason
if err: ev["error"] = err
if pa.get("auditRound") is not None: ev["auditRound"] = pa["auditRound"]
if pa.get("convergenceId"): ev["convergenceId"] = pa["convergenceId"]
if pa.get("cachedRound1") is True: ev["cachedRound1"] = True
print(json.dumps(ev, ensure_ascii=False, separators=(",", ":")))
' "$ts" "$auditor_actor" "$id" "$doc_kind" "$doc_code" "$doc_branch" "$audit_verdict" "$audit_model" "$audit_summary" "$audit_reason" "$audit_error" "$audit_outcome" "$parsed_audit")"
  if [[ "$rej_rc" -eq 0 && -n "$rej_doc" ]]; then
    printf '%s\n' "$rej_doc"
  fi
  exit 1
}

cmd_auto_audit_breaker() {
  local reason="" branch="" repo_root="." model="" timeout_sec=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --reason) reason="${2:-}"; shift 2 ;;
      --branch) branch="${2:-}"; shift 2 ;;
      --repo-root) repo_root="${2:-}"; shift 2 ;;
      --model) model="${2:-}"; shift 2 ;;
      --timeout) timeout_sec="${2:-}"; shift 2 ;;
      *) die_usage "unknown auto-audit-breaker argument: $1" ;;
    esac
  done
  local st_json="" st_status="" st_trunk="" st_reason=""
  st_json="$(_inspect_single_trunk_dogfood)"
  mapfile -d '' -t _st_brk < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.stdout.buffer.write(b"".join(str(d.get(k) or "").encode("utf-8")+b"\x00" for k in ("status","trunkBranch","reason")))' "$st_json")
  st_status="${_st_brk[0]:-invalid_config}"
  st_trunk="${_st_brk[1]:-}"
  st_reason="${_st_brk[2]:-}"
  if [[ "$st_status" == "prod_blocked" ]]; then
    echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: 生产主机永久物理硬锁，禁止自动审计解锁${st_reason:+（${st_reason}）}" >&2
    exit 21
  fi
  if [[ "$st_status" == "invalid_config" ]]; then
    echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: single-trunk-dogfood.json 校验失败（${st_reason:-invalid_config}），已按 fail-closed 拦截熔断自动审计" >&2
    exit 21
  fi
  if [[ -z "${branch// /}" ]]; then
    if [[ "$st_status" == "active" && -n "$st_trunk" ]]; then
      branch="$st_trunk"
    elif [[ "$st_status" == "absent" ]]; then
      branch="feat/v5-selfhost"
    else
      echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: single-trunk-dogfood.json 状态未知（${st_status}），已按 fail-closed 拦截" >&2
      exit 21
    fi
  fi
  if _is_hard_locked_commercial_branch "$branch"; then
    echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: 商业分支 feat/v5-aurora-rewrite 永久物理硬锁，禁止自动审计解锁" >&2
    exit 21
  fi
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local state_info=""
  state_info="$(python3 - "$BREAKER_FILE" "$COST_BREAKER_FILE" <<'PY'
import json, os, sys
bf, cf = sys.argv[1:]
b_tripped, c_tripped, details = False, False, []
for label, p in (("breaker", bf), ("cost", cf)):
    if os.path.isfile(p) and not os.path.islink(p):
        try:
            d = json.loads(open(p, encoding="utf-8").read())
            if isinstance(d, dict) and d.get("tripped") is True:
                if label == "cost":
                    c_tripped = True
                    details.append(f"dailyUsd={d.get('dailyUsd')} >= limitUsd={d.get('limitUsd')}")
                else:
                    b_tripped = True
                    if d.get("reason"): details.append(str(d.get("reason")))
        except Exception:
            if label == "cost": c_tripped = True
            else: b_tripped = True
            details.append(f"{label}.json corrupt")
if not b_tripped and not c_tripped:
    print("none\t")
elif c_tripped:
    print("COST_BREAKER_TRIPPED\t" + "; ".join(details))
else:
    print("CIRCUIT_BREAKER_TRIPPED\t" + "; ".join(details))
PY
)"
  local breaker_code="" breaker_detail=""
  IFS=$'\t' read -r breaker_code breaker_detail <<<"$state_info"
  if [[ "$breaker_code" == "none" ]]; then
    printf '{"ok":true,"tripped":false,"alreadyUnlocked":true,"message":"circuit breaker is not tripped"}\n'
    return 0
  fi

  local ts_compact approval_id
  ts_compact="$(now_iso | tr -cd '0-9A-Za-z' | tr 'A-Z' 'a-z')"
  approval_id="gov-breaker-${ts_compact}"
  if [[ -e "$PENDING_APPROVALS_DIR/${approval_id}.json" ]]; then
    approval_id="${approval_id}-$(python3 -c 'import secrets; print(secrets.token_hex(3))')"
  fi
  local summary_txt="申请由独立审计 Agent 核查并解除熔断保护"
  [[ -n "$breaker_detail" ]] && summary_txt="${summary_txt}（${breaker_detail}）"
  [[ -n "${reason// /}" ]] && summary_txt="${summary_txt}：${reason}"

  local -a audit_cmd_args=(
    --id "$approval_id"
    --kind breaker_unlock
    --code "$breaker_code"
    --branch "$branch"
    --repo-root "$repo_root"
    --summary "$summary_txt"
  )
  [[ -n "$reason" ]] && audit_cmd_args+=(--reason "$reason")
  [[ -n "$model" ]] && audit_cmd_args+=(--model "$model")
  [[ -n "$timeout_sec" ]] && audit_cmd_args+=(--timeout "$timeout_sec")
  cmd_auto_audit_approval "${audit_cmd_args[@]}"
}

cmd_update_approval_resume() {
  local id="" resume_status="" claim_from="" expected_unit="" resume_unit="" train_id="" resume_detail=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) id="${2:-}"; shift 2 ;; --status) resume_status="${2:-}"; shift 2 ;; --claim-from) claim_from="${2:-}"; shift 2 ;; --expected-unit) expected_unit="${2:-}"; shift 2 ;;
      --unit) resume_unit="${2:-}"; shift 2 ;; --train) train_id="${2:-}"; shift 2 ;; --detail) resume_detail="${2:-}"; shift 2 ;; *) die_usage "unknown update-approval-resume argument: $1" ;;
    esac
  done
  [[ "$id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--id must match ^gov-[a-z0-9_-]{4,80}$"
  case "$resume_status" in starting|running|started|not_started_busy|head_moved|failed|completed|skipped|not_applicable|not_started) ;; *) die_usage "invalid --status: $resume_status" ;; esac
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$PENDING_LOCKS_DIR/${id}.lock" ts actor out_json rc=0
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: $lock_file"
  ts="$(now_iso)"; actor="$(actor_name)"
  set +e; out_json="$(exec 9>"$lock_file"; flock -w 15 -x 9 || { echo "LOCK_TIMEOUT: could not acquire lock for $id" >&2; exit 19; }; _pending_approval_py update_resume "$PENDING_APPROVALS_DIR" "$id" "$resume_status" "$claim_from" "$expected_unit" "$resume_unit" "$train_id" "$resume_detail" "$ts")"; rc=$?; set -e
  [[ "$rc" -eq 0 ]] || die_gate "update-approval-resume failed (rc=$rc)"
  append_audit_safe "$(python3 -c 'import json,sys; t,a,i,s,u=sys.argv[1:]; ev={"ts":t,"action":"update_approval_resume","actor":a,"approvalId":i,"resumeStatus":s,"outcome":"ok"}; (ev.update({"resumeUnit":u}) if u else None); print(json.dumps(ev, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$id" "$resume_status" "$resume_unit")"
  printf '%s\n' "$out_json"
}

cmd_resolve_pending_approval() {
  local id="" decision="" actor_arg="" note="" voucher_id="" resume_status="" resume_unit="" resume_detail=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) id="${2:-}"; shift 2 ;; --decision) decision="${2:-}"; shift 2 ;; --actor) actor_arg="${2:-}"; shift 2 ;; --note) note="${2:-}"; shift 2 ;;
      --voucher-id) voucher_id="${2:-}"; shift 2 ;; --resume-status) resume_status="${2:-}"; shift 2 ;; --resume-unit) resume_unit="${2:-}"; shift 2 ;; --resume-detail) resume_detail="${2:-}"; shift 2 ;;
      *) die_usage "unknown resolve-pending-approval argument: $1" ;;
    esac
  done
  [[ "$id" =~ ^gov-[a-z0-9_-]{4,80}$ ]] || die_usage "--id must match ^gov-[a-z0-9_-]{4,80}$"
  case "$decision" in approve|reject) ;; *) die_usage "--decision must be approve | reject" ;; esac
  [[ -n "${actor_arg// /}" ]] || die_usage "--actor <name> is required"
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$PENDING_LOCKS_DIR/${id}.lock" ts out_json rc=0
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: $lock_file"
  ts="$(now_iso)"
  set +e; out_json="$(exec 9>"$lock_file"; flock -w 15 -x 9 || { echo "LOCK_TIMEOUT: could not acquire lock for $id" >&2; exit 19; }; _pending_approval_py resolve "$PENDING_APPROVALS_DIR" "$id" "$decision" "$actor_arg" "$note" "$voucher_id" "$resume_status" "$resume_unit" "$resume_detail" "$ts")"; rc=$?; set -e
  [[ "$rc" -eq 0 ]] || die_gate "resolve-pending-approval failed (rc=$rc)"
  append_audit_safe "$(python3 -c 'import json,sys; t,a,i,d,v=sys.argv[1:]; ev={"ts":t,"action":"resolve_pending_approval","actor":a,"approvalId":i,"decision":d,"outcome":"ok"}; (ev.update({"issuedArtifactId":v}) if v else None); print(json.dumps(ev, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor_arg" "$id" "$decision" "$voucher_id")"
  printf '%s\n' "$out_json"
}

# ── Gate 4: Dual Circuit Breaker & 5-Line Root-Cause Card ──────────────────

_record_or_trip_rollback() {
  local force_trip="$1"; shift
  local train="" reason=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --train) train="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      *) die_usage "unknown rollback argument: $1" ;;
    esac
  done
  [[ -n "${train// /}" ]] || die_usage "--train <id> is required"
  [[ -n "${reason// /}" ]] || die_usage "--reason \"...\" is required"
  ensure_dirs
  local ts actor count_7d tripped="false"
  ts="$(now_iso)"; actor="$(actor_name)"
  printf '%s\n' "$(python3 -c 'import json,sys; print(json.dumps({"ts":sys.argv[1],"train":sys.argv[2],"reason":sys.argv[3],"actor":sys.argv[4]}, ensure_ascii=False, separators=(",",":")))' "$ts" "$train" "$reason" "$actor")" >>"$ROLLBACKS_FILE"
  chmod 0644 "$ROLLBACKS_FILE" 2>/dev/null || true

  count_7d="$(python3 - "$ROLLBACKS_FILE" "$ts" <<'PY'
import datetime as dt, json, sys
path, now_iso = sys.argv[1:]
now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
since_dt = now_dt - dt.timedelta(days=7)
n = 0
for line in open(path, encoding="utf-8"):
    if not line.strip(): continue
    try:
        t = dt.datetime.fromisoformat(str(json.loads(line)["ts"]).replace("Z", "+00:00"))
        if since_dt <= t <= now_dt: n += 1
    except Exception: pass
print(n)
PY
)"
  local strict_rb_lock="${OC_GOVERNOR_STRICT_ROLLBACK_LOCK:-0}"
  local rollback_alert="false"
  [[ "$count_7d" -ge 2 ]] && rollback_alert="true"
  # OCV5-955: Personal selfhost edition retains rollback accounting & alerts without auto-switching to debt_first
  # or locking out follow-up fixes (set OC_GOVERNOR_STRICT_ROLLBACK_LOCK=1 to opt into legacy 2-rollback auto-lock).
  # Explicit operator `trip-breaker` (force_trip=1) still trips the breaker immediately.
  if [[ "$force_trip" == "1" ]] || { [[ "$strict_rb_lock" == "1" ]] && [[ "$count_7d" -ge 2 ]]; }; then
    tripped="true"
  fi
  if [[ "$tripped" == "true" ]]; then
    local cur_mode="autonomous" next_mode="debt_first"
    [[ -f "$MODE_FILE" ]] && cur_mode="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("mode","autonomous"))' "$MODE_FILE" 2>/dev/null || echo "autonomous")"
    [[ "$cur_mode" == "emergency_stop" ]] && next_mode="emergency_stop"
    local mode_reason="circuit breaker tripped: ${count_7d} rollback(s) in 7d (latest train=${train})"
    atomic_write_file "$MODE_FILE" "$(python3 -c 'import json,sys; print(json.dumps({"schemaVersion":1,"mode":sys.argv[1],"autoMergeFrozen":True,"reason":sys.argv[2],"updatedAt":sys.argv[3],"updatedBy":sys.argv[4]}, ensure_ascii=False, indent=2))' "$next_mode" "$mode_reason" "$ts" "$actor")" 0644
    atomic_write_file "$BREAKER_FILE" "$(python3 -c 'import json,sys; print(json.dumps({"schemaVersion":1,"tripped":True,"kind":"rollback_breaker","rollbackCount7d":int(sys.argv[1]),"latestTrain":sys.argv[2],"reason":sys.argv[3],"trippedAt":sys.argv[4]}, ensure_ascii=False, indent=2))' "$count_7d" "$train" "$reason" "$ts")" 0644
    write_breaker_card "7天内回滚熔断触发（累计 ${count_7d} 次，已自动切入 ${next_mode} 并冻结新特性合入）" "$train" "$ts" "$reason"
  elif [[ "$count_7d" -ge 2 ]]; then
    echo "⚠ [oc-governor] rollback alert: ${count_7d} rollback(s) in 7d (latest train=${train}, reason=${reason}); personal edition retains rollback accounting without auto-locking to debt_first" >&2
  fi
  append_audit_safe "$(python3 -c 'import json,sys; print(json.dumps({"ts":sys.argv[1],"action":sys.argv[2],"actor":sys.argv[3],"train":sys.argv[4],"rollbackCount7d":int(sys.argv[5]),"rollbackAlert":sys.argv[6]=="true","breakerTripped":sys.argv[7]=="true","outcome":"ok"}))' "$ts" "$actor" "$([[ "$force_trip" == "1" ]] && echo trip_breaker || echo record_rollback)" "$train" "$count_7d" "$rollback_alert" "$tripped")"
  python3 -c 'import json,sys; print(json.dumps({"ok":True,"train":sys.argv[1],"rollbackCount7d":int(sys.argv[2]),"rollbackAlert":sys.argv[3]=="true","breakerTripped":sys.argv[4]=="true","breakerCard":sys.argv[5] if sys.argv[4]=="true" else None}))' "$train" "$count_7d" "$rollback_alert" "$tripped" "$BREAKER_CARD_FILE"
}

cmd_check_cost_breaker() {
  local daily_usd="" limit_usd=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --daily-usd) daily_usd="${2:-}"; shift 2 ;;
      --limit-usd) limit_usd="${2:-}"; shift 2 ;;
      *) die_usage "unknown check-cost-breaker argument: $1" ;;
    esac
  done
  [[ "$daily_usd" =~ ^[0-9]+([.][0-9]+)?$ ]] || die_usage "--daily-usd must be a non-negative number"
  [[ "$limit_usd" =~ ^[0-9]+([.][0-9]+)?$ ]] || die_usage "--limit-usd must be a positive number"
  ensure_dirs
  local ts actor eval_out tripped
  ts="$(now_iso)"; actor="$(actor_name)"
  eval_out="$(python3 -c 'import json,sys; d,l,ts=float(sys.argv[1]),float(sys.argv[2]),sys.argv[3]; assert l>0; print(json.dumps({"schemaVersion":1,"tripped":d>=l,"dailyUsd":d,"limitUsd":l,"checkedAt":ts}, indent=2))' "$daily_usd" "$limit_usd" "$ts")" || die_usage "invalid cost breaker numbers"
  atomic_write_file "$COST_BREAKER_FILE" "$eval_out" 0644
  tripped="$(python3 -c 'import json,sys; print("true" if json.loads(sys.argv[1])["tripped"] else "false")' "$eval_out")"
  if [[ "$tripped" == "true" ]]; then
    local cur_mode="autonomous" next_mode="debt_first"
    [[ -f "$MODE_FILE" ]] && cur_mode="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("mode","autonomous"))' "$MODE_FILE" 2>/dev/null || echo "autonomous")"
    [[ "$cur_mode" == "emergency_stop" ]] && next_mode="emergency_stop"
    local reason="daily compute spend \$${daily_usd} exceeded hard limit \$${limit_usd}"
    atomic_write_file "$MODE_FILE" "$(python3 -c 'import json,sys; print(json.dumps({"schemaVersion":1,"mode":sys.argv[1],"autoMergeFrozen":True,"reason":sys.argv[2],"updatedAt":sys.argv[3],"updatedBy":sys.argv[4]}, ensure_ascii=False, indent=2))' "$next_mode" "$reason" "$ts" "$actor")" 0644
    atomic_write_file "$BREAKER_FILE" "$(python3 -c 'import json,sys; print(json.dumps({"schemaVersion":1,"tripped":True,"kind":"cost_breaker","dailyUsd":float(sys.argv[1]),"limitUsd":float(sys.argv[2]),"reason":sys.argv[3],"trippedAt":sys.argv[4]}, ensure_ascii=False, indent=2))' "$daily_usd" "$limit_usd" "$reason" "$ts")" 0644
    write_breaker_card "单日算力预算熔断触发（\$${daily_usd} >= \$${limit_usd}，已切入 ${next_mode}）" "cost-guard" "$ts" "$reason"
    append_audit_safe "$(python3 -c 'import json,sys; print(json.dumps({"ts":sys.argv[1],"action":"check_cost_breaker","actor":sys.argv[2],"dailyUsd":float(sys.argv[3]),"limitUsd":float(sys.argv[4]),"outcome":"tripped"}))' "$ts" "$actor" "$daily_usd" "$limit_usd")"
    printf '%s\n' "$eval_out" >&2; exit 1
  fi
  append_audit_safe "$(python3 -c 'import json,sys; print(json.dumps({"ts":sys.argv[1],"action":"check_cost_breaker","actor":sys.argv[2],"dailyUsd":float(sys.argv[3]),"limitUsd":float(sys.argv[4]),"outcome":"ok"}))' "$ts" "$actor" "$daily_usd" "$limit_usd")"
  printf '%s\n' "$eval_out"
}

cmd_unlock_breaker() {
  local reason="" actor_override=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --reason) reason="${2:-}"; shift 2 ;;
      --actor) actor_override="${2:-}"; shift 2 ;;
      *) die_usage "unknown unlock-breaker argument: $1" ;;
    esac
  done
  [[ ${#reason} -ge 8 ]] || die_usage "unlock-breaker requires --reason \"<>=8 chars>\""
  local st_json="" st_status="" st_reason=""
  st_json="$(_inspect_single_trunk_dogfood)"
  mapfile -d '' -t _st_unl < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.stdout.buffer.write(b"".join(str(d.get(k) or "").encode("utf-8")+b"\x00" for k in ("status","reason")))' "$st_json")
  st_status="${_st_unl[0]:-invalid_config}"
  st_reason="${_st_unl[1]:-}"
  if [[ "$st_status" == "prod_blocked" ]]; then
    echo "✗ [oc-governor] COMMERCIAL_BRANCH_HARD_LOCK: 生产主机永久物理硬锁，禁止直接解锁熔断${st_reason:+（${st_reason}）}" >&2
    exit 21
  fi
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local ts actor
  ts="$(now_iso)"; actor="${actor_override:-$(actor_name)}"
  atomic_write_file "$BREAKER_FILE" "$(python3 -c 'import json,sys; print(json.dumps({"schemaVersion":1,"tripped":False,"unlockedAt":sys.argv[1],"unlockedBy":sys.argv[2],"unlockReason":sys.argv[3]}, ensure_ascii=False, indent=2))' "$ts" "$actor" "$reason")" 0644
  if [[ -f "$COST_BREAKER_FILE" ]]; then
    atomic_write_file "$COST_BREAKER_FILE" "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d["tripped"]=False; d["unlockedAt"]=sys.argv[2]; print(json.dumps(d, ensure_ascii=False, indent=2))' "$COST_BREAKER_FILE" "$ts")" 0644
  fi
  atomic_write_file "$MODE_FILE" "$(python3 -c 'import json,sys; print(json.dumps({"schemaVersion":1,"mode":"autonomous","autoMergeFrozen":False,"reason":"unlocked: "+sys.argv[1],"updatedAt":sys.argv[2],"updatedBy":sys.argv[3]}, ensure_ascii=False, indent=2))' "$reason" "$ts" "$actor")" 0644
  rm -f "$BREAKER_CARD_FILE"
  append_audit_safe "$(python3 -c 'import json,sys; print(json.dumps({"ts":sys.argv[1],"action":"unlock_breaker","actor":sys.argv[2],"reason":sys.argv[3],"outcome":"ok"}))' "$ts" "$actor" "$reason")"
  printf '{"ok":true,"mode":"autonomous","tripped":false}\n'
}

cmd_status() {
  _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local st_json=""
  st_json="$(_inspect_single_trunk_dogfood)"
  OC_SINGLE_TRUNK_STATE_JSON="$st_json" python3 - "$GOV_ROOT" "$(now_iso)" <<'PY'
import datetime as dt, hashlib, hmac, json, os, pathlib, stat, sys
root, now_iso = pathlib.Path(sys.argv[1]), sys.argv[2]
now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
since_7d = now_dt - dt.timedelta(days=7)
ctrl = root / "control"
def load_json(p):
    try: return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None
    except Exception: return None
mode_doc = load_json(ctrl / "mode.json") or {"schemaVersion": 1, "mode": "autonomous", "autoMergeFrozen": False, "reason": "default uninitialized"}
hmac_key = None
hmac_path = ctrl / ".hmac-key"
if hmac_path.exists() and not hmac_path.is_symlink() and (os.lstat(hmac_path).st_mode & 0o077) == 0:
    try: hmac_key = hmac_path.read_text(encoding="utf-8").strip() or None
    except Exception: hmac_key = None
active_a0, expired_a0, tampered_a0 = [], 0, 0
if (ctrl / "a0-approvals").is_dir():
    for f in sorted((ctrl / "a0-approvals").glob("*.json")):
        if f.name.endswith(".gh.json"): continue
        doc = load_json(f)
        if not isinstance(doc, dict): tampered_a0 += 1; continue
        sha = str(doc.get("sha") or "")
        issued = str(doc.get("issuedAt") or "")
        expires = str(doc.get("expiresAt") or "")
        reason = str(doc.get("reason") or "").strip()
        raw_paths = doc.get("allowedPaths")
        paths_canonical = "*" if raw_paths is None else json.dumps(sorted(set(str(p).strip() for p in raw_paths)), separators=(",", ":"), ensure_ascii=False) if isinstance(raw_paths, list) else None
        if paths_canonical is None: tampered_a0 += 1; continue
        canonical = f"a0-approval-v1\nsha={sha}\nissuedAt={issued}\nexpiresAt={expires}\nreason={reason}\nallowedPaths={paths_canonical}\n"
        if hashlib.sha256(canonical.encode("utf-8")).hexdigest() != doc.get("sha256"): tampered_a0 += 1; continue
        if hmac_key is not None:
            expected_hmac = hmac.new(hmac_key.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
            if not isinstance(doc.get("hmacSha256"), str) or not hmac.compare_digest(doc["hmacSha256"], expected_hmac):
                tampered_a0 += 1; continue
        try: exp_dt = dt.datetime.fromisoformat(expires.replace("Z", "+00:00"))
        except Exception: tampered_a0 += 1; continue
        if now_dt >= exp_dt: expired_a0 += 1
        else: active_a0.append(sha)
active_vouchers = 0
if (ctrl / "blast-vouchers").is_dir():
    for f in (ctrl / "blast-vouchers").glob("*.json"):
        doc = load_json(f)
        if doc:
            try:
                if now_dt < dt.datetime.fromisoformat(str(doc.get("expiresAt") or "").replace("Z", "+00:00")): active_vouchers += 1
            except Exception: pass
blocked_blast_7d, rollbacks_7d = 0, 0
if (ctrl / "audit.jsonl").is_file():
    for line in (ctrl / "audit.jsonl").read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip(): continue
        try:
            ev = json.loads(line)
            t = dt.datetime.fromisoformat(str(ev.get("ts") or "").replace("Z", "+00:00"))
            if since_7d <= t <= now_dt and ev.get("action") == "check_blast_radius" and ev.get("outcome") == "blocked": blocked_blast_7d += 1
        except Exception: pass
if (ctrl / "rollbacks.jsonl").is_file():
    for line in (ctrl / "rollbacks.jsonl").read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip(): continue
        try:
            t = dt.datetime.fromisoformat(str(json.loads(line).get("ts") or "").replace("Z", "+00:00"))
            if since_7d <= t <= now_dt: rollbacks_7d += 1
        except Exception: pass
breaker_doc = load_json(ctrl / "breaker.json") or {"tripped": False}
cost_doc = load_json(ctrl / "cost-breaker.json") or {"tripped": False}
card_path = ctrl / "breaker-card.md"
st_state = json.loads(os.environ.get("OC_SINGLE_TRUNK_STATE_JSON") or '{"status":"invalid_config","host":"","trunkBranch":null}')
single_trunk_dogfood = {
    "enabled": st_state.get("status") == "active",
    "host": str(st_state.get("host") or ""),
    "trunkBranch": st_state.get("trunkBranch") if st_state.get("status") == "active" else None,
}
print(json.dumps({
    "schemaVersion": 1, "root": str(root), "checkedAt": now_iso,
    "gate1_mode": mode_doc,
    "gate2_a0_approvals": {"activeCount": len(active_a0), "activeShas": active_a0, "expiredCount": expired_a0, "tamperedCount": tampered_a0, "hmacActive": hmac_key is not None},
    "gate3_blast_radius": {"hardLockedBranches": ["feat/v5-aurora-rewrite"], "singleTrunkDogfood": single_trunk_dogfood, "activeVouchers": active_vouchers, "blockedAttempts7d": blocked_blast_7d},
    "gate4_circuit_breaker": {"tripped": bool(breaker_doc.get("tripped") or cost_doc.get("tripped")), "kind": breaker_doc.get("kind"), "rollbackCount7d": rollbacks_7d, "costBreakerTripped": bool(cost_doc.get("tripped")), "dailyUsd": cost_doc.get("dailyUsd"), "limitUsd": cost_doc.get("limitUsd"), "breakerCardPresent": card_path.is_file(), "breakerCardPath": str(card_path) if card_path.is_file() else None},
}, ensure_ascii=False, indent=2))
PY
}

cmd_list_audit_convergence() {
  local status_filter="active" limit_arg="200"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --status) status_filter="${2:-}"; shift 2 ;;
      --limit) limit_arg="${2:-}"; shift 2 ;;
      *) die_usage "unknown list-audit-convergence argument: $1" ;;
    esac
  done
  case "$status_filter" in active|all) ;; *) die_usage "--status must be active | all" ;; esac
  [[ "$limit_arg" =~ ^[1-9][0-9]*$ ]] || die_usage "--limit must be a positive integer"
  _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  python3 - "$GOV_ROOT" "$status_filter" "$limit_arg" "$(now_iso)" <<'PY' || die_gate "list-audit-convergence failed (corrupt or tampered convergence ledger)"
import datetime as dt, errno, hashlib, hmac, json, os, re, stat, sys
gov_root_raw, status_filter, limit_s, now_iso = sys.argv[1:]
limit = min(int(limit_s), 500)
now_dt = dt.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
CONV_ID_RE = re.compile(r"^conv-[0-9a-f]{16}$")
CONV_ACTIVE_RE = re.compile(r"^conv-[0-9a-f]{16}\.json$")
CONV_RESET_RE = re.compile(r"^conv-[0-9a-f]{16}\.reset-\d{8}T\d{6}Z(?:-\d+)?\.json$")
CONV_TMP_RE = re.compile(r"^\.conv-[0-9a-f]{16}(?:\.reset-\d{8}T\d{6}Z(?:-\d+)?)?\.json\.tmp\.[0-9]+\.[0-9a-f]+$")
SHA64_RE = re.compile(r"^[0-9a-f]{64}$")

def csort(v):
    if isinstance(v, list): return [csort(x) for x in v]
    return {k: csort(v[k]) for k in sorted(v.keys())} if isinstance(v, dict) else v

def verify_conv(doc: dict) -> bool:
    sig = doc.get("sha256")
    if not isinstance(sig, str) or not SHA64_RE.fullmatch(sig): return False
    body = json.dumps(csort({k: v for k, v in doc.items() if k != "sha256"}), separators=(",", ":"), ensure_ascii=False)
    return hmac.compare_digest(sig, hashlib.sha256(("audit-convergence-v1\n" + body).encode("utf-8")).hexdigest())

gov_abs = os.path.abspath(os.path.normpath(gov_root_raw))
in_opt = any(p == "/opt/openclaude" or p.startswith("/opt/openclaude/") for p in (gov_root_raw, gov_abs, os.path.realpath(gov_abs)))
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
cur_fd = os.open("/", dir_flags)
try:
    for part in [p for p in gov_abs.split("/") if p] + ["control", "audit-convergence"]:
        try:
            nfd = os.open(part, dir_flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                print(json.dumps({"ok": True, "count": 0, "items": []}, ensure_ascii=False, indent=2))
                sys.exit(0)
            raise
        os.close(cur_fd)
        cur_fd = nfd
    items = []
    for ent in sorted(os.listdir(cur_fd)):
        if ent == ".locks": continue
        lst_ent = os.stat(ent, dir_fd=cur_fd, follow_symlinks=False)
        if stat.S_ISLNK(lst_ent.st_mode) or not stat.S_ISREG(lst_ent.st_mode):
            sys.stderr.write(f"UNSAFE_CONVERGENCE_FILE: {ent}\n"); sys.exit(1)
        if CONV_TMP_RE.fullmatch(ent):
            continue
        is_act = bool(CONV_ACTIVE_RE.fullmatch(ent))
        is_rst = bool(CONV_RESET_RE.fullmatch(ent))
        if not is_act and not is_rst:
            sys.stderr.write(f"TAMPERED_CONVERGENCE_ENTRY: {ent}\n"); sys.exit(1)
        if status_filter == "active" and is_rst:
            if (lst_ent.st_mode & 0o022) != 0 or (in_opt and lst_ent.st_uid != 0):
                sys.stderr.write(f"UNSAFE_CONVERGENCE_FILE: {ent}\n"); sys.exit(1)
            continue
        ffd = os.open(ent, file_flags, dir_fd=cur_fd)
        try:
            fst = os.fstat(ffd)
            if not stat.S_ISREG(fst.st_mode) or (fst.st_mode & 0o022) != 0 or fst.st_size > 256 * 1024 or (in_opt and fst.st_uid != 0):
                sys.stderr.write(f"UNSAFE_CONVERGENCE_FILE: {ent}\n"); sys.exit(1)
            raw = os.read(ffd, 256 * 1024 + 1)
            doc = json.loads(raw.decode("utf-8"))
        finally:
            os.close(ffd)
        if not isinstance(doc, dict) or type(doc.get("schemaVersion")) is not int or doc.get("schemaVersion") != 1:
            sys.stderr.write(f"INVALID_CONVERGENCE_SCHEMA: {ent}\n"); sys.exit(1)
        cid = doc.get("id")
        if not isinstance(cid, str) or not CONV_ID_RE.fullmatch(cid) or not verify_conv(doc):
            sys.stderr.write(f"TAMPERED_CONVERGENCE_SIGNATURE: {ent}\n"); sys.exit(1)
        eff = str(doc.get("status") or "")
        exp_dt = dt.datetime.fromisoformat(str(doc.get("expiresAt") or "").replace("Z", "+00:00"))
        out_doc = dict(doc)
        if is_act and eff in ("round1_rejected", "max_rounds_exceeded") and now_dt >= exp_dt:
            eff = "expired"
            out_doc["effectiveStatus"] = "expired"
        else:
            out_doc["effectiveStatus"] = eff
        if status_filter == "active":
            if is_act and eff in ("round1_rejected", "max_rounds_exceeded"):
                items.append(out_doc)
        else:
            items.append(out_doc)
    items.sort(key=lambda d: (str(d.get("updatedAt") or ""), str(d.get("createdAt") or ""), str(d.get("id") or "")), reverse=True)
    print(json.dumps({"ok": True, "count": len(items[:limit]), "items": items[:limit]}, ensure_ascii=False, indent=2))
finally:
    os.close(cur_fd)
PY
}

cmd_reset_audit_convergence() {
  local conv_id="" reason=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --id) conv_id="${2:-}"; shift 2 ;;
      --reason) reason="${2:-}"; shift 2 ;;
      *) die_usage "unknown reset-audit-convergence argument: $1" ;;
    esac
  done
  [[ "$conv_id" =~ ^conv-[0-9a-f]{16}$ ]] || die_usage "--id must match ^conv-[0-9a-f]{16}$ (got: ${conv_id:-<empty>})"
  [[ "$reason" != *$'\n'* && "$reason" != *$'\r'* ]] || die_usage "--reason must be single-line"
  local trimmed_reason
  trimmed_reason="$(python3 -c 'import sys; print(sys.argv[1].strip())' "$reason")"
  [[ ${#trimmed_reason} -ge 8 ]] || die_usage "reset-audit-convergence requires --reason \"<>=8 chars>\""
  _assert_not_prod_host "禁止重置 DDL 审计收敛账本"
  ensure_dirs; _assert_safe_dir_chain || die_gate "unsafe control directory chain"
  local lock_file="$AUDIT_CONVERGENCE_LOCKS_DIR/convergence.lock"
  [[ ! -L "$lock_file" ]] || die_gate "UNSAFE_LOCK_FILE: symlink lock file refused: $lock_file"
  local ts actor out_json="" rc=0
  ts="$(now_iso)"; actor="$(actor_name)"
  set +e
  out_json="$(
    exec 9>"$lock_file"
    flock -w 30 -x 9 || { echo "LOCK_TIMEOUT: could not acquire convergence lock" >&2; exit 19; }
    python3 - "$GOV_ROOT" "$conv_id" "$trimmed_reason" "$ts" "$actor" <<'PY'
import datetime as dt, errno, hashlib, hmac, json, os, re, secrets, stat, sys
gov_root_raw, conv_id, reason, ts, actor = sys.argv[1:]
SHA64_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_CONV_BYTES = 256 * 1024

def csort(v):
    if isinstance(v, list): return [csort(x) for x in v]
    return {k: csort(v[k]) for k in sorted(v.keys())} if isinstance(v, dict) else v

def compute_conv(doc: dict) -> str:
    body = json.dumps(csort({k: v for k, v in doc.items() if k != "sha256"}), separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(("audit-convergence-v1\n" + body).encode("utf-8")).hexdigest()

gov_abs = os.path.abspath(os.path.normpath(gov_root_raw))
in_opt = any(p == "/opt/openclaude" or p.startswith("/opt/openclaude/") for p in (gov_root_raw, gov_abs, os.path.realpath(gov_abs)))
dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
cur_fd = os.open("/", dir_flags)
try:
    for part in [p for p in gov_abs.split("/") if p] + ["control", "audit-convergence"]:
        nfd = os.open(part, dir_flags, dir_fd=cur_fd)
        os.close(cur_fd)
        cur_fd = nfd
    src_name = f"{conv_id}.json"
    try:
        lst_src = os.stat(src_name, dir_fd=cur_fd, follow_symlinks=False)
    except FileNotFoundError:
        sys.stderr.write(f"NOT_FOUND: convergence ledger {conv_id} not found\n"); sys.exit(10)
    if stat.S_ISLNK(lst_src.st_mode) or not stat.S_ISREG(lst_src.st_mode) or (in_opt and lst_src.st_uid != 0):
        sys.stderr.write(f"UNSAFE_CONVERGENCE_FILE: {src_name}\n"); sys.exit(12)

    try:
        ffd = os.open(src_name, file_flags, dir_fd=cur_fd)
    except OSError as exc:
        if exc.errno == errno.ENOENT:
            sys.stderr.write(f"NOT_FOUND: convergence ledger {conv_id} not found\n"); sys.exit(10)
        sys.stderr.write(f"UNSAFE_CONVERGENCE_FILE: {src_name}: {exc}\n"); sys.exit(12)

    doc = None
    corrupt_tag = ""
    raw_head = b""
    raw_sha256_h = hashlib.sha256()
    orig_size = 0
    try:
        fst = os.fstat(ffd)
        if not stat.S_ISREG(fst.st_mode) or (in_opt and fst.st_uid != 0):
            sys.stderr.write(f"UNSAFE_CONVERGENCE_FILE: {src_name}\n"); sys.exit(12)
        orig_size = fst.st_size
        chunks = []
        while True:
            ch = os.read(ffd, 65536)
            if not ch:
                break
            raw_sha256_h.update(ch)
            if len(raw_head) < 65536:
                raw_head += ch[: 65536 - len(raw_head)]
            if orig_size <= MAX_CONV_BYTES:
                chunks.append(ch)
        if (fst.st_mode & 0o022) != 0:
            corrupt_tag = f"insecure_mode_{oct(fst.st_mode & 0o777)}"
        elif orig_size > MAX_CONV_BYTES:
            corrupt_tag = f"oversized_{orig_size}_bytes"
        else:
            try:
                doc = json.loads(b"".join(chunks).decode("utf-8"))
            except Exception as exc:
                corrupt_tag = f"invalid_json:{type(exc).__name__}"
    finally:
        os.close(ffd)

    if not corrupt_tag:
        if not isinstance(doc, dict) or type(doc.get("schemaVersion")) is not int or doc.get("schemaVersion") != 1 or doc.get("id") != conv_id:
            corrupt_tag = "invalid_schema"
        else:
            sig = doc.get("sha256")
            if not isinstance(sig, str) or not SHA64_RE.fullmatch(sig) or not hmac.compare_digest(sig, compute_conv(doc)):
                corrupt_tag = "signature_mismatch"

    ts_dt = dt.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    ts_norm = ts_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    ts_compact = ts_dt.strftime("%Y%m%dT%H%M%SZ")
    existing_names = set(os.listdir(cur_fd))
    arch_name = f"{conv_id}.reset-{ts_compact}.json"
    suffix = 1
    while arch_name in existing_names:
        arch_name = f"{conv_id}.reset-{ts_compact}-{suffix}.json"
        suffix += 1

    # [P1-17] Always allow safely resetting & archiving corrupt or >256KiB regular ledgers via O_NOFOLLOW dir_fd!
    if corrupt_tag:
        prev_status = "corrupt_or_oversized"
        head_txt = raw_head.decode("utf-8", errors="replace")
        def _hint(k: str) -> str:
            if isinstance(doc, dict) and isinstance(doc.get(k), str):
                return doc[k].strip()[:200]
            m = re.search(rf'"{k}"\s*:\s*"([^"\r\n]*)"', head_txt)
            return m.group(1).strip()[:200] if m else ""
        archived = {
            "schemaVersion": 1,
            "id": conv_id,
            "kind": "blast_voucher",
            "code": "DESTRUCTIVE_DDL_LOCKED",
            "previousStatus": prev_status,
            "status": "reset",
            "auditRound": 1,
            "maxAuditRounds": 2,
            "branch": _hint("branch"),
            "sha": _hint("sha"),
            "baseSha": _hint("baseSha"),
            "files": [],
            "blockers": [],
            "corruptRecovery": {
                "reason": corrupt_tag[:200],
                "originalSizeBytes": orig_size,
                "originalRawSha256": raw_sha256_h.hexdigest(),
            },
            "createdAt": ts_norm,
            "updatedAt": ts_norm,
            "expiresAt": ts_norm,
            "resetAt": ts_norm,
            "resetBy": actor,
            "resetReason": reason,
        }
        tk_h = _hint("ticketId")
        ck_h = _hint("convergenceKey")
        if tk_h: archived["ticketId"] = tk_h
        if ck_h: archived["convergenceKey"] = ck_h
    else:
        assert isinstance(doc, dict)
        prev_status = str(doc.get("status") or "")
        archived = {
            **doc,
            "previousStatus": prev_status,
            "status": "reset",
            "resetAt": ts_norm,
            "resetBy": actor,
            "resetReason": reason,
            "updatedAt": ts_norm,
        }

    archived["sha256"] = compute_conv(archived)
    payload = (json.dumps(archived, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if len(payload) > MAX_CONV_BYTES:
        archived.pop("round1", None)
        archived.pop("round2", None)
        archived.pop("approvedFileDigests", None)
        archived.pop("approvedCompanionDigests", None)
        archived.pop("approvedBaseDigests", None)
        archived["files"] = [str(x)[:240] for x in (archived.get("files") or [])[:64]]
        archived["blockers"] = [
            {
                "id": str(b.get("id") or "B1")[:32],
                "file": str(b.get("file") or "")[:160],
                "issue": str(b.get("issue") or "")[:120],
                "fix": str(b.get("fix") or "")[:120],
            }
            for b in (archived.get("blockers") or [])[:32]
            if isinstance(b, dict)
        ]
        archived["sha256"] = compute_conv(archived)
        payload = (json.dumps(archived, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(payload) > MAX_CONV_BYTES:
        archived["files"] = []
        archived["blockers"] = []
        archived["sha256"] = compute_conv(archived)
        payload = (json.dumps(archived, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(payload) > MAX_CONV_BYTES:
        raise RuntimeError(f"reset archive exceeds MAX_CONV_BYTES ({len(payload)})")

    tmp_name = f".{arch_name}.tmp.{os.getpid()}.{secrets.token_hex(6)}"
    create_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    tfd = os.open(tmp_name, create_flags, 0o644, dir_fd=cur_fd)
    try:
        w = 0
        while w < len(payload):
            w += os.write(tfd, payload[w:])
        os.fsync(tfd)
        os.fchmod(tfd, 0o644)
        os.close(tfd)
        tfd = -1
        os.replace(tmp_name, arch_name, src_dir_fd=cur_fd, dst_dir_fd=cur_fd)
        os.unlink(src_name, dir_fd=cur_fd)
        try: os.fsync(cur_fd)
        except OSError: pass
    except Exception:
        if tfd >= 0:
            try: os.close(tfd)
            except OSError: pass
        try: os.unlink(tmp_name, dir_fd=cur_fd)
        except OSError: pass
        raise
    print(json.dumps({
        "ok": True,
        "id": conv_id,
        "previousStatus": prev_status,
        "status": "reset",
        "archivedFile": arch_name,
        "resetAt": ts_norm,
        "resetBy": actor,
        "reason": reason,
    }, ensure_ascii=False))
finally:
    os.close(cur_fd)
PY
  )"
  rc=$?
  set -e
  [[ "$rc" -eq 0 ]] || die_gate "reset-audit-convergence failed (rc=$rc)"
  append_audit_safe "$(python3 -c 'import json,sys; t,a,raw=sys.argv[1:]; d=json.loads(raw); print(json.dumps({"ts":t,"action":"reset_audit_convergence","actor":a,"convergenceId":d["id"],"previousStatus":d["previousStatus"],"archivedFile":d["archivedFile"],"reason":d["reason"],"outcome":"ok"}, ensure_ascii=False, separators=(",",":")))' "$ts" "$actor" "$out_json")"
  printf '%s\n' "$out_json"
}

cmd_premerge_ddl_audit() {
  local branch="" target_branch="feat/v5-aurora-rewrite" sha="" base_ref="" repo_root="."
  local ticket_id="" convergence_key="" model="" timeout_sec="" ttl_hours="24"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch) branch="${2:-}"; shift 2 ;;
      --target-branch) target_branch="${2:-}"; shift 2 ;;
      --sha) sha="${2:-}"; shift 2 ;;
      --base-ref) base_ref="${2:-}"; shift 2 ;;
      --repo-root) repo_root="${2:-}"; shift 2 ;;
      --ticket) ticket_id="${2:-}"; shift 2 ;;
      --convergence-key) convergence_key="${2:-}"; shift 2 ;;
      --model) model="${2:-}"; shift 2 ;;
      --timeout) timeout_sec="${2:-}"; shift 2 ;;
      --ttl-hours) ttl_hours="${2:-}"; shift 2 ;;
      *) die_usage "unknown premerge-ddl-audit argument: $1" ;;
    esac
  done
  [[ -n "${branch// /}" ]] || die_usage "premerge-ddl-audit requires --branch <candidate-br>"
  [[ -n "${target_branch// /}" ]] || target_branch="feat/v5-aurora-rewrite"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die_usage "premerge-ddl-audit requires --sha <40hex>"
  [[ "$ttl_hours" =~ ^[0-9]+([.][0-9]+)?$ ]] || die_usage "--ttl-hours must be a positive number"

  # 1. First-line physical hard lock: prod host OR target/candidate commercial branch without active single-trunk dogfood -> exit 21 immediately!
  local st_json="" st_status="" st_trunk="" st_reason=""
  st_json="$(_inspect_single_trunk_dogfood)"
  mapfile -d '' -t _st_pm < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.stdout.buffer.write(b"".join(str(d.get(k) or "").encode("utf-8")+b"\x00" for k in ("status","trunkBranch","reason")))' "$st_json")
  st_status="${_st_pm[0]:-invalid_config}"
  st_trunk="${_st_pm[1]:-}"
  st_reason="${_st_pm[2]:-}"

  local norm_br norm_target
  norm_br="$(python3 -c 'import re,sys; print(re.sub(r"^(?:refs/heads/|origin/)", "", sys.argv[1].strip()))' "$branch")"
  norm_target="$(python3 -c 'import re,sys; print(re.sub(r"^(?:refs/heads/|origin/)", "", sys.argv[1].strip()))' "$target_branch")"

  if [[ "$st_status" == "prod_blocked" ]] || _is_hard_locked_commercial_branch "$norm_target" || _is_hard_locked_commercial_branch "$norm_br"; then
    local lock_msg
    lock_msg="$(python3 - "$norm_br" "$norm_target" "$sha" "$st_status" "$st_reason" <<'PY'
import json, sys
br, tb, sha, st, rsn = sys.argv[1:]
summary = "生产主机永久物理硬锁，禁止自动审计放行" if st == "prod_blocked" else f"商业分支 {tb} 永久物理硬锁，未激活单主干 dogfood 禁止合前自动审计"
reason = f"COMMERCIAL_BRANCH_HARD_LOCK: {rsn or 'commercial branch is strictly off-limits'}"
print(json.dumps({"ok": False, "status": "hard_locked", "code": "COMMERCIAL_BRANCH_HARD_LOCK", "branch": br, "targetBranch": tb, "sha": sha, "summary": summary, "reason": reason, "blockers": [], "ddlFiles": []}, ensure_ascii=False))
PY
)"
    echo "✗ [premerge-ddl-audit] COMMERCIAL_BRANCH_HARD_LOCK (${st_reason:-hard locked})" >&2
    printf '%s\n' "$lock_msg"
    exit 21
  fi

  # 2. Resolve resolved_base & losslessly extract <resolved_base>...<sha> changed auto-executed migrations/*.sql (including R/C dual paths)
  local git_prep="" git_rc=0
  set +e
  git_prep="$(python3 - "$repo_root" "$sha" "$base_ref" "$norm_target" "$norm_br" <<'PY'
import json, os, re, subprocess, sys
repo_root, sha, base_ref, target_br, norm_br = sys.argv[1:]
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
AUTO_MIG_RE = re.compile(r"(?:^|/)migrations/", re.IGNORECASE)
NON_AUTO_RE = re.compile(r"(?:^|/)(?:rollbacks|manual|compensations|deferred|__tests__)/", re.IGNORECASE)
TEST_SQL_RE = re.compile(r"(?:\.test|\.spec)\.", re.IGNORECASE)

def emit_err(code: str, msg: str):
    print(json.dumps({"ok": False, "status": "error", "code": code, "branch": norm_br, "targetBranch": target_br, "sha": sha, "summary": msg, "reason": msg, "blockers": [], "ddlFiles": []}, ensure_ascii=False))
    sys.exit(10)

def norm_rel(p: str) -> str:
    s = p.replace("\\", "/")
    while s.startswith("./"): s = s[2:]
    return s

def is_auto_sql(p: str) -> bool:
    s = norm_rel(p)
    if not s or NON_AUTO_RE.search(s) or TEST_SQL_RE.search(s): return False
    return bool(AUTO_MIG_RE.search(s)) and s.lower().endswith(".sql")

def git_txt(args: list[str]) -> tuple[int, str]:
    r = subprocess.run(["git", "-C", repo_root, "-c", "safe.directory=*", *args], capture_output=True, text=True, encoding="utf-8", errors="replace")
    return r.returncode, r.stdout.strip()

if not repo_root or not os.path.isdir(repo_root):
    emit_err("INVALID_REPO_ROOT", f"repo-root directory not found: {repo_root}")
rc_g, _ = git_txt(["rev-parse", "--git-dir"])
if rc_g != 0:
    emit_err("INVALID_GIT_REPO", f"not a valid git repository: {repo_root}")
rc_c, _ = git_txt(["rev-parse", "--verify", f"{sha}^{{commit}}"])
if rc_c != 0:
    emit_err("GIT_COMMIT_UNVERIFIED", f"commit {sha} not found in repository {repo_root}")

def _is_true_root_commit(sha_v: str) -> bool:
    rc_s, out_s = git_txt(["rev-parse", "--is-shallow-repository"])
    if rc_s != 0 or out_s != "false":
        return False
    rc_rl, out_rl = git_txt(["rev-list", "--parents", "-n", "1", sha_v])
    return rc_rl == 0 and len(out_rl.split()) == 1

resolved_base = ""
if base_ref.strip():
    rc_b, out_b = git_txt(["rev-parse", "--verify", f"{base_ref.strip()}^{{commit}}"])
    if rc_b != 0 or not SHA40_RE.fullmatch(out_b):
        emit_err("UNRESOLVED_BASE_REF", f"explicit --base-ref {base_ref!r} could not be resolved as a commit")
    if out_b == sha:
        rc_p, out_p = git_txt(["rev-parse", "--verify", f"{sha}^^{{commit}}"])
        if rc_p == 0 and SHA40_RE.fullmatch(out_p):
            resolved_base = out_p
        elif _is_true_root_commit(sha):
            resolved_base = ""
        else:
            emit_err("UNRESOLVED_BASE_REF", f"cannot resolve parent/root baseline when --base-ref equals --sha ({sha})")
    else:
        rc_mb, out_mb = git_txt(["merge-base", out_b, sha])
        if rc_mb != 0 or not SHA40_RE.fullmatch(out_mb):
            emit_err("UNRESOLVED_MERGE_BASE", f"unable to compute merge-base between {out_b} and {sha}")
        resolved_base = out_mb
else:
    found_trunk = ""
    for cand_ref in (f"origin/{target_br}", f"refs/heads/{target_br}"):
        rc_ref, _ = git_txt(["rev-parse", "--verify", f"{cand_ref}^{{commit}}"])
        if rc_ref == 0:
            found_trunk = cand_ref
            break
    if found_trunk:
        rc_mb, out_mb = git_txt(["merge-base", found_trunk, sha])
        if rc_mb != 0 or not SHA40_RE.fullmatch(out_mb):
            emit_err("UNRESOLVED_MERGE_BASE", f"unable to compute merge-base between {found_trunk} and {sha}")
        resolved_base = out_mb if out_mb != sha else ""
        if out_mb == sha:
            resolved_base = sha
    elif _is_true_root_commit(sha):
        resolved_base = ""
    else:
        emit_err("UNRESOLVED_TRUNK_BASE", f"missing target trunk reference (origin/{target_br} or refs/heads/{target_br}); fetch target trunk or pass --base-ref")

diff_cmd = ["diff", "-z", "--name-status", f"{resolved_base}...{sha}"] if resolved_base else ["diff-tree", "--no-commit-id", "--root", "-r", "-z", "--name-status", sha]
d_res = subprocess.run(["git", "-C", repo_root, "-c", "safe.directory=*", *diff_cmd], capture_output=True)
if d_res.returncode != 0:
    emit_err("GIT_DIFF_FAILED", f"failed to extract changed files for {resolved_base or '(root)'}...{sha}")

toks = d_res.stdout.split(b"\x00")
idx, n = 0, len(toks)
changed: list[str] = []
seen: set[str] = set()
def add_p(raw_b: bytes):
    s = norm_rel(raw_b.decode("utf-8", errors="strict"))
    if s and s not in seen:
        seen.add(s)
        changed.append(s)

try:
    while idx < n:
        if not toks[idx]:
            idx += 1
            continue
        sc = toks[idx].decode("ascii", errors="replace")
        idx += 1
        if sc.startswith(("R", "C")):
            if idx + 1 >= n: break
            add_p(toks[idx])
            add_p(toks[idx + 1])
            idx += 2
        else:
            if idx >= n: break
            add_p(toks[idx])
            idx += 1
except UnicodeDecodeError as exc:
    emit_err("INVALID_UTF8_PATH", f"non-UTF8 file path in git diff: {exc}")

sql_files = [p for p in changed if is_auto_sql(p)]
print(json.dumps({"resolvedBase": resolved_base, "sqlFiles": sql_files}, ensure_ascii=False))
PY
)"
  git_rc=$?
  set -e
  if [[ "$git_rc" -ne 0 ]]; then
    echo "✗ [premerge-ddl-audit] failed to prepare git diff context" >&2
    [[ -n "$git_prep" ]] && printf '%s\n' "$git_prep" || printf '{"ok":false,"status":"error","code":"GIT_PREP_FAILED","branch":"%s","sha":"%s","ddlFiles":[]}\n' "$norm_br" "$sha"
    exit 1
  fi

  local -a _gp=()
  mapfile -d '' -t _gp < <(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); vals=[str(d.get("resolvedBase") or ""), json.dumps(d.get("sqlFiles") or [], ensure_ascii=False), str(len(d.get("sqlFiles") or []))]; sys.stdout.buffer.write(b"".join(v.encode("utf-8")+b"\x00" for v in vals))' "$git_prep")
  local resolved_base="${_gp[0]}" sql_files_json="${_gp[1]}" sql_count="${_gp[2]}"

  # Fast path: zero auto-executed migrations/*.sql touched -> auto_pass!
  if [[ "$sql_count" == "0" ]]; then
    python3 -c 'import json,sys; br,tb,sha,bs=sys.argv[1:]; print(json.dumps({"ok":True,"status":"auto_pass","branch":br,"targetBranch":tb,"sha":sha,"baseSha":bs,"ddlFiles":[]}, ensure_ascii=False))' "$norm_br" "$norm_target" "$sha" "$resolved_base"
    return 0
  fi

  # 3. Check blast-radius DDL whitelist & content-bound / SHA-bound voucher auto-discovery (ignoring non-strict billing)
  local blast_out="" blast_err="" blast_rc=0 tmp_berr=""
  tmp_berr="$(mktemp "${TMPDIR:-/tmp}/oc-pm-berr.XXXXXX")"
  local -a br_args=(--branch "$norm_br" --sha "$sha" --repo-root "$repo_root" --files-json "$sql_files_json")
  [[ -n "$resolved_base" ]] && br_args+=(--base-ref "$resolved_base")
  set +e
  blast_out="$(OC_GOVERNOR_STRICT_BILLING_LOCK=0 cmd_check_blast_radius "${br_args[@]}" 2>"$tmp_berr")"
  blast_rc=$?
  set -e
  blast_err="$(cat "$tmp_berr" 2>/dev/null || true)"
  rm -f -- "$tmp_berr" 2>/dev/null || true

  if [[ "$blast_rc" -eq 21 ]]; then
    python3 -c 'import json,sys; br,tb,sha=sys.argv[1:]; print(json.dumps({"ok":False,"status":"hard_locked","code":"COMMERCIAL_BRANCH_HARD_LOCK","branch":br,"targetBranch":tb,"sha":sha,"ddlFiles":[]}, ensure_ascii=False))' "$norm_br" "$norm_target" "$sha"
    exit 21
  fi

  if [[ "$blast_rc" -eq 0 ]]; then
    python3 - "$blast_out" "$norm_br" "$norm_target" "$sha" "$resolved_base" <<'PY'
import json, sys
raw, br, tb, sha, bs = sys.argv[1:]
d = json.loads(raw)
vid = d.get("voucherId")
if vid:
    out = {
        "ok": True,
        "status": "voucher_reused",
        "voucherId": vid,
        "voucherIds": d.get("voucherIds") or [vid],
        "voucherAutoDiscovered": True,
        "branch": br,
        "targetBranch": tb,
        "sha": sha,
        "baseSha": bs,
        "ddlFiles": d.get("ddlFiles") or [],
    }
    if d.get("voucherContentMatched") is True:
        out["voucherContentMatched"] = True
    print(json.dumps(out, ensure_ascii=False))
else:
    print(json.dumps({
        "ok": True,
        "status": "auto_pass",
        "branch": br,
        "targetBranch": tb,
        "sha": sha,
        "baseSha": bs,
        "ddlFiles": [],
    }, ensure_ascii=False))
PY
    return 0
  fi

  local ddl_files_json=""
  ddl_files_json="$(python3 - "$blast_err" "$sql_files_json" <<'PY'
import json, sys
berr, fallback_json = sys.argv[1:]
ddl = None
for line in reversed(berr.strip().splitlines()):
    s = line.strip()
    if s.startswith("{") and s.endswith("}"):
        try:
            d = json.loads(s)
            if isinstance(d, dict) and isinstance(d.get("ddlFiles"), list) and d["ddlFiles"]:
                ddl = d["ddlFiles"]
                break
        except Exception:
            pass
print(json.dumps(ddl if ddl is not None else json.loads(fallback_json), ensure_ascii=False))
PY
)"

  # OCV5-1194: Mechanical-only destructive DDL gate by default (ZERO automatic LLM audit calls!).
  # Legacy LLM auto-audit is strictly opt-in via OC_V5_ENABLE_LLM_DDL_AUDIT=1 (and not disabled).
  if [[ "${OC_V5_ENABLE_LLM_DDL_AUDIT:-0}" != "1" || "${OC_V5_DISABLE_AGENT_AUTO_AUDIT:-0}" == "1" ]]; then
    local mech_reason=""
    mech_reason="$(python3 - "$blast_err" <<'PY'
import json, sys
berr = sys.argv[1]
for line in reversed(berr.strip().splitlines()):
    s = line.strip()
    if s.startswith("{") and s.endswith("}"):
        try:
            d = json.loads(s)
            if isinstance(d, dict) and d.get("semanticReason"):
                print(str(d["semanticReason"]))
                sys.exit(0)
        except Exception:
            pass
print("检测到破坏性 DDL 语句（DROP TABLE/COLUMN、TRUNCATE、RENAME、ALTER COLUMN TYPE、无 DEFAULT NOT NULL 或无 WHERE DELETE）")
PY
)"
    echo "✗ [premerge-ddl-audit] DESTRUCTIVE_DDL_LOCKED (纯机械黑名单拦截，不再自动调用大模型审计): ${mech_reason}" >&2
    echo "  补救: 改为 Expand-Contract 非破坏性迁移，或由宿主机 root 签发凭证 oc-governor issue-blast-voucher --scope ddl --files ..." >&2
    python3 -c 'import json,sys; br,tb,sha,bs,df,rsn=sys.argv[1:]; print(json.dumps({"ok":False,"status":"blocked","code":"DESTRUCTIVE_DDL_LOCKED","mode":"mechanical","branch":br,"targetBranch":tb,"sha":sha,"baseSha":bs,"summary":f"纯机械拦截破坏性 DDL: {rsn}","reason":rsn,"ddlFiles":json.loads(df)}, ensure_ascii=False))' "$norm_br" "$norm_target" "$sha" "$resolved_base" "$ddl_files_json" "$mech_reason"
    exit 22
  fi

  # 4. [P1-13] Acquire outer control-plane mutex across "voucher recheck -> 1+1 audit -> voucher mint" to eliminate concurrent duplicate LLM calls!
  ensure_dirs
  local pm_outer_locked=0 pm_outer_lock_path="" pm_wait_sec=240
  if [[ "$timeout_sec" =~ ^[1-9][0-9]*$ ]]; then
    pm_wait_sec=$(( timeout_sec + 60 ))
  fi
  if [[ "${_OC_DDL_AUTO_AUDIT_LOCK_HELD:-0}" != "1" ]]; then
    pm_outer_lock_path="$(_prepare_ddl_outer_lock_path)" || die_gate "unsafe audit-convergence outer lock directory"
    [[ ! -L "$pm_outer_lock_path" ]] || die_gate "UNSAFE_LOCK_FILE: $pm_outer_lock_path"
    exec 7>"$pm_outer_lock_path"
    flock -w "$pm_wait_sec" -x 7 || die_gate "LOCK_TIMEOUT: could not acquire ddl-auto-audit outer lock"
    export _OC_DDL_AUTO_AUDIT_LOCK_HELD=1
    pm_outer_locked=1

    # Re-check matching vouchers inside the mutex in case a concurrent caller just minted one!
    local rechk_out="" rechk_rc=0
    set +e
    rechk_out="$(OC_GOVERNOR_STRICT_BILLING_LOCK=0 cmd_check_blast_radius "${br_args[@]}" 2>/dev/null)"
    rechk_rc=$?
    set -e
    if [[ "$rechk_rc" -eq 0 ]]; then
      python3 - "$rechk_out" "$norm_br" "$norm_target" "$sha" "$resolved_base" <<'PY'
import json, sys
raw, br, tb, sha, bs = sys.argv[1:]
d = json.loads(raw)
vid = d.get("voucherId")
if vid:
    out = {
        "ok": True,
        "status": "voucher_reused",
        "voucherId": vid,
        "voucherIds": d.get("voucherIds") or [vid],
        "voucherAutoDiscovered": True,
        "branch": br,
        "targetBranch": tb,
        "sha": sha,
        "baseSha": bs,
        "ddlFiles": d.get("ddlFiles") or [],
    }
    if d.get("voucherContentMatched") is True:
        out["voucherContentMatched"] = True
    print(json.dumps(out, ensure_ascii=False))
else:
    print(json.dumps({"ok": True, "status": "auto_pass", "branch": br, "targetBranch": tb, "sha": sha, "baseSha": bs, "ddlFiles": []}, ensure_ascii=False))
PY
      export _OC_DDL_AUTO_AUDIT_LOCK_HELD=0
      exec 7>&-
      return 0
    fi
  fi

  local approval_id="gov-ddl-${sha:0:12}"
  if [[ -e "$PENDING_APPROVALS_DIR/${approval_id}.json" ]]; then
    local can_reuse_pending="0"
    can_reuse_pending="$(python3 - "$PENDING_APPROVALS_DIR/${approval_id}.json" "$(now_iso)" <<'PY'
import datetime as dt, json, sys
p, now_s = sys.argv[1:]
try:
    d = json.loads(open(p, encoding="utf-8").read())
    st = str(d.get("status") or "")
    now_dt = dt.datetime.fromisoformat(now_s.replace("Z", "+00:00"))
    exp_dt = dt.datetime.fromisoformat(str(d.get("expiresAt") or "").replace("Z", "+00:00"))
    if st == "pending" or (st == "expired") or (st == "pending" and now_dt >= exp_dt):
        print("1"); sys.exit(0)
except Exception:
    pass
print("0")
PY
)"
    if [[ "$can_reuse_pending" != "1" ]]; then
      approval_id="gov-ddl-${sha:0:12}-$(python3 -c 'import secrets; print(secrets.token_hex(3))')"
    fi
  fi

  local -a aa_args=(
    --id "$approval_id"
    --kind blast_voucher
    --code DESTRUCTIVE_DDL_LOCKED
    --branch "$norm_br"
    --sha "$sha"
    --repo-root "$repo_root"
    --scope ddl
    --files-json "$ddl_files_json"
    --voucher-ttl-hours "$ttl_hours"
  )
  [[ -n "$resolved_base" ]] && aa_args+=(--base-ref "$resolved_base")
  [[ -n "$ticket_id" ]] && aa_args+=(--ticket "$ticket_id")
  [[ -n "$convergence_key" ]] && aa_args+=(--convergence-key "$convergence_key")
  [[ -n "$model" ]] && aa_args+=(--model "$model")
  [[ -n "$timeout_sec" ]] && aa_args+=(--timeout "$timeout_sec")

  local aa_out="" aa_err="" aa_rc=0 tmp_aaerr=""
  tmp_aaerr="$(mktemp "${TMPDIR:-/tmp}/oc-pm-aaerr.XXXXXX")"
  set +e
  aa_out="$(cmd_auto_audit_approval "${aa_args[@]}" 2>"$tmp_aaerr")"
  aa_rc=$?
  set -e
  aa_err="$(cat "$tmp_aaerr" 2>/dev/null || true)"
  rm -f -- "$tmp_aaerr" 2>/dev/null || true

  if [[ "$aa_rc" -eq 21 ]]; then
    echo "✗ [premerge-ddl-audit] COMMERCIAL_BRANCH_HARD_LOCK" >&2
    python3 -c 'import json,sys; br,tb,sha=sys.argv[1:]; print(json.dumps({"ok":False,"status":"hard_locked","code":"COMMERCIAL_BRANCH_HARD_LOCK","branch":br,"targetBranch":tb,"sha":sha,"ddlFiles":[]}, ensure_ascii=False))' "$norm_br" "$norm_target" "$sha"
    exit 21
  fi

  if [[ "$aa_rc" -eq 0 ]]; then
    local minted_vid=""
    minted_vid="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print((d.get("decision") or {}).get("issuedArtifactId") or "")' "$aa_out" 2>/dev/null || true)"
    local -a rev_args=(--branch "$norm_br" --sha "$sha" --repo-root "$repo_root" --files-json "$ddl_files_json" --voucher "$minted_vid")
    [[ -n "$resolved_base" ]] && rev_args+=(--base-ref "$resolved_base")
    local rev_rc=0
    set +e
    OC_GOVERNOR_STRICT_BILLING_LOCK=0 cmd_check_blast_radius "${rev_args[@]}" >/dev/null 2>&1
    rev_rc=$?
    set -e
    if [[ "$rev_rc" -ne 0 || -z "$minted_vid" ]]; then
      echo "✗ [premerge-ddl-audit] minted voucher failed post-issue verification (vid=${minted_vid:-<empty>}, rc=${rev_rc})" >&2
      python3 -c 'import json,sys; aid,br,tb,sha,bs,df=sys.argv[1:]; print(json.dumps({"ok":False,"status":"error","code":"DESTRUCTIVE_DDL_LOCKED","approvalId":aid,"branch":br,"targetBranch":tb,"sha":sha,"baseSha":bs,"summary":"签发 DDL 凭证复验失败，已按 fail-closed 拦截","reason":"minted blast voucher failed check-blast-radius re-verification","blockers":[],"ddlFiles":json.loads(df)}, ensure_ascii=False))' "$approval_id" "$norm_br" "$norm_target" "$sha" "$resolved_base" "$ddl_files_json"
      exit 1
    fi
    python3 - "$aa_out" "$approval_id" "$minted_vid" "$norm_br" "$norm_target" "$sha" "$resolved_base" "$ddl_files_json" <<'PY'
import json, sys
raw, aid, vid, br, tb, sha, bs, df_json = sys.argv[1:]
d = json.loads(raw)
aa = d.get("agentAudit") or {}
out = {
    "ok": True,
    "status": "approved",
    "approvalId": aid,
    "voucherId": vid,
    "auditRound": int(aa.get("auditRound") or 1),
    "maxAuditRounds": int(aa.get("maxAuditRounds") or 2),
    "convergenceId": str(aa.get("convergenceId") or ""),
    "model": str(aa.get("model") or ""),
    "summary": str(aa.get("summary") or ""),
    "branch": br,
    "targetBranch": tb,
    "sha": sha,
    "baseSha": bs,
    "ddlFiles": json.loads(df_json),
}
if aa.get("cachedApproved") is True:
    out["cachedApproved"] = True
print(json.dumps(out, ensure_ascii=False))
PY
    if [[ "$pm_outer_locked" == "1" ]]; then
      export _OC_DDL_AUTO_AUDIT_LOCK_HELD=0
      exec 7>&-
    fi
    return 0
  fi

  # Rejected / 1+1 cap reached / error -> print readable blockers to stderr & single-line structured JSON to stdout, exit 1
  python3 - "$aa_out" "$aa_err" "$approval_id" "$norm_br" "$norm_target" "$sha" "$resolved_base" "$ddl_files_json" "${model:-${OC_GOVERNOR_AUDIT_MODEL:-gpt-6.3-astra}}" <<'PY'
import json, sys
raw_out, raw_err, aid, br, tb, sha, bs, df_json, def_model = sys.argv[1:]
ddl_files = json.loads(df_json)
doc = None
if raw_out.strip():
    try:
        doc = json.loads(raw_out)
    except Exception:
        for line in reversed(raw_out.strip().splitlines()):
            s = line.strip()
            if s.startswith("{") and s.endswith("}"):
                try:
                    doc = json.loads(s); break
                except Exception:
                    pass
aa = (doc.get("agentAudit") if isinstance(doc, dict) and isinstance(doc.get("agentAudit"), dict) else {}) or {}
verdict = str(aa.get("verdict") or "error")
aa_code = str(aa.get("code") or "")
if aa_code == "DDL_AUDIT_CONVERGENCE_CAP_REACHED":
    status = "cap_reached"
    out_code = "DDL_AUDIT_CONVERGENCE_CAP_REACHED"
elif verdict == "reject":
    status = "rejected"
    out_code = "DESTRUCTIVE_DDL_LOCKED"
else:
    status = "error"
    out_code = aa_code if aa_code else "DESTRUCTIVE_DDL_LOCKED"

summary = str(aa.get("summary") or "合前 DDL 自动审计未通过，已按 fail-closed 拦截")
reason = str(aa.get("reason") or raw_err.strip() or summary)
blockers = aa.get("blockers") if isinstance(aa.get("blockers"), list) else []
ar = aa.get("auditRound")
mar = int(aa.get("maxAuditRounds") or 2)
cid = str(aa.get("convergenceId") or "")
mdl = str(aa.get("model") or def_model)

out = {
    "ok": False,
    "status": status,
    "code": out_code,
    "approvalId": aid,
    "maxAuditRounds": mar,
    "model": mdl,
    "summary": summary,
    "reason": reason,
    "blockers": blockers,
    "branch": br,
    "targetBranch": tb,
    "sha": sha,
    "baseSha": bs,
    "ddlFiles": ddl_files,
}
if isinstance(ar, int) and ar >= 1:
    out["auditRound"] = ar
if cid:
    out["convergenceId"] = cid
if aa.get("cachedRound1") is True:
    out["cachedRound1"] = True

round_tag = f" [round {ar}/{mar}]" if isinstance(ar, int) else ""
conv_tag = f" ({cid})" if cid else ""
sys.stderr.write(f"✗ [premerge-ddl-audit] {out_code}{round_tag}{conv_tag}: {summary}\n")
if reason and reason != summary:
    sys.stderr.write(f"  原因: {reason}\n")
for b in blockers:
    if isinstance(b, dict):
        sys.stderr.write(f"  - [{b.get('id', 'B?')}] {b.get('file', '')}: {b.get('issue', '')} -> 修复要求: {b.get('fix', '')}\n")

print(json.dumps(out, ensure_ascii=False))
PY
  exit 1
}

usage() {
  cat <<'EOF'
Usage: oc-governor <command> [options]
  mode [show | autonomous | debt_first | emergency_stop] [--reason "..."]
  approve-a0 --sha <40hex> --reason "..." [--ttl-hours 24] [--allowed-path <p>] [--publish-github-status] [--github-repo <owner/repo>]
  revoke-a0 --sha <40hex> [--reason "..."]
  verify-a0 --sha <40hex> [--file <path>] [--path <rel>] [--hmac-key-file <path>] [--unsafe-test-skip-owner]
  check-blast-radius --branch <br> [--files <f1> [f2...] | --files-nul] [--sha <40hex>] [--base-ref <ref>] [--repo-root <dir>] [--voucher <id|path>]
  issue-blast-voucher --scope <ddl|billing|ddl+billing> --files <...> --reason "..." [--ttl-hours 4] [--sha <40hex>] [--branch <br>] [--approval-id <gov-...>] [--bind-file-digests] [--repo-root <dir>] [--base-ref <ref>]
  premerge-ddl-audit --branch <candidate-br> [--target-branch <trunk>] --sha <40hex> [--base-ref <ref>] --repo-root <dir> [--ticket <OCV5-xxx>] [--convergence-key <key>] [--model <slug>] [--timeout <sec>] [--ttl-hours <24>]
  list-audit-convergence [--status active|all] [--limit N]
  reset-audit-convergence --id <conv-...> --reason "<>=8 chars>"
  record-pending-approval --id <gov-...> --kind <blast_voucher|a0_approval|breaker_unlock> --code <code> --branch <br> [--risk-category <ux_degradation|billing_change>] [--sha <40hex>] [--base-ref <ref>] [--train <id>] [--ticket <id>] [--scope <scope>] [--classification <cls>] [--title "..."] [--summary "..."] [--ttl-hours 24] [--repo-root <dir>] [--total-files N] [--allow-whole-commit] [--files f1 f2 ...]
  list-pending-approvals [--status pending|all] [--limit N]
  decide-pending-approval --id <gov-...> --decision <approve|reject> --actor <name> [--expected-version N] [--expected-sha256 <hex>] [--note "..."] [--agent-audit-json <json>] [--repo-root <dir>] [--base-ref <ref>] [--voucher-ttl-hours <h>] [--bind-file-digests] [--allow-whole-commit] [--publish-github-status] [--github-repo <owner/repo>]
  auto-audit-approval --id <gov-...> [--kind <blast_voucher|a0_approval|breaker_unlock> --code <code> --branch <br> ...] [--repo-root <dir>] [--ticket <id>] [--convergence-key <key>] [--voucher-ttl-hours <h>] [--publish-github-status] [--github-repo <owner/repo>] [--model <slug>] [--timeout <sec>]
  auto-audit-breaker [--reason "..."] [--branch <trunkBranch|feat/v5-selfhost>] [--repo-root <dir>] [--model <slug>] [--timeout <sec>]
  reconcile-pending-approval --id <gov-...>
  update-approval-resume --id <gov-...> --status <starting|running|started|not_started_busy|head_moved|failed|completed|skipped|not_applicable> [--claim-from <csv>] [--unit <u>] [--train <t>] [--detail "..."]
  resolve-pending-approval --id <gov-...> --decision <approve|reject> --actor <name> [--note "..."] [--voucher-id <id>] [--resume-status <st>] [--resume-unit <u>] [--resume-detail <d>]
  record-rollback --train <id> --reason "..."
  trip-breaker --train <id> --reason "..."
  check-cost-breaker --daily-usd <n> --limit-usd <m>
  unlock-breaker --reason "..."
  status
EOF
}

main() {
  local cmd="${1:-}"
  if [[ -z "$cmd" || "$cmd" == "-h" || "$cmd" == "--help" ]]; then usage; exit 0; fi
  shift
  case "$cmd" in
    mode) cmd_mode "$@" ;;
    approve-a0) cmd_approve_a0 "$@" ;;
    revoke-a0) cmd_revoke_a0 "$@" ;;
    verify-a0) cmd_verify_a0 "$@" ;;
    check-blast-radius) cmd_check_blast_radius "$@" ;;
    issue-blast-voucher) cmd_issue_blast_voucher "$@" ;;
    premerge-ddl-audit) cmd_premerge_ddl_audit "$@" ;;
    list-audit-convergence) cmd_list_audit_convergence "$@" ;;
    reset-audit-convergence) cmd_reset_audit_convergence "$@" ;;
    record-pending-approval) cmd_record_pending_approval "$@" ;;
    list-pending-approvals) cmd_list_pending_approvals "$@" ;;
    decide-pending-approval) cmd_decide_pending_approval "$@" ;;
    auto-audit-approval) cmd_auto_audit_approval "$@" ;;
    auto-audit-breaker) cmd_auto_audit_breaker "$@" ;;
    reconcile-pending-approval) cmd_reconcile_pending_approval "$@" ;;
    update-approval-resume) cmd_update_approval_resume "$@" ;;
    resolve-pending-approval) cmd_resolve_pending_approval "$@" ;;
    record-rollback) _record_or_trip_rollback 0 "$@" ;;
    trip-breaker) _record_or_trip_rollback 1 "$@" ;;
    check-cost-breaker) cmd_check_cost_breaker "$@" ;;
    unlock-breaker) cmd_unlock_breaker "$@" ;;
    status) cmd_status "$@" ;;
    *) die_usage "unknown command: $cmd" ;;
  esac
}

main "$@"
