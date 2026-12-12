#!/usr/bin/env bash
# agent-audit-approval.sh — Independent Read-Only Agent Auditor for OCV5-1014 / OCV5-1174.
#
# Evaluates a personal-edition / single-trunk dogfood governance gate trigger
# (blast_voucher / a0_approval / breaker_unlock) in strict fail-closed mode:
#   - Commercial branch (feat/v5-aurora-rewrite / *v5-aurora-rewrite*) is physically hard-locked
#     on line 1 (exits 21 immediately without invoking any model), EXCEPT when a validated,
#     non-symlink, non-group/world-writable (and root-owned under /opt/openclaude/)
#     $GOV_ROOT/control/single-trunk-dogfood.json explicitly enables single-trunk dogfood for the
#     exact current non-prod hostname and matching trunkBranch. Production hosts
#     (kl-mirror, ser135234097086) remain permanently hard-locked.
#   - Collects bounded (default <=512KB total, <=256KB per file; env-configurable up to 2MB/1MB) read-only
#     git/SQL/companion-migration/breaker context with explicit truncation markers and deduped SQL diffs.
#   - Invokes either OC_GOVERNOR_AUDIT_CMD (test/override hook) or host `codex exec -s read-only`.
#   - Strictly parses a single JSON verdict; any timeout, CLI failure, non-JSON, or empty summary
#     fails closed with verdict="error", decision="reject", exit 1.
set -Eeuo pipefail

GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
KIND=""
CODE=""
SCOPE=""
BRANCH=""
APPROVAL_ID=""
SHA=""
SHA_SET=0
BASE_REF=""
REPO_ROOT="."
FILES_JSON="[]"
REASON=""
SUMMARY=""
CONVERGENCE_KEY=""
TICKET_ID=""
TIMEOUT_SEC="${OC_GOVERNOR_AUDIT_TIMEOUT_SEC:-240}"
MODEL="${OC_GOVERNOR_AUDIT_MODEL:-gpt-6.3-astra}"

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

now_iso() {
  if ! _gov_root_is_opt && [[ -n "${OC_GOVERNOR_NOW_ISO:-}" ]]; then
    printf '%s\n' "$OC_GOVERNOR_NOW_ISO"
  else
    date -u +%Y-%m-%dT%H:%M:%SZ
  fi
}

now_ms() {
  python3 -c 'import time; print(int(time.time() * 1000))'
}

emit_error_json() {
  local verdict="$1" code_field="$2" summary_msg="$3" reason_msg="$4" err_msg="$5" risk_level="$6" dur_ms="$7" exit_code="$8"
  local ts
  ts="$(now_iso)"
  python3 - "$verdict" "$code_field" "$MODEL" "$summary_msg" "$reason_msg" "$err_msg" "$risk_level" "$ts" "$dur_ms" <<'PY'
import json, sys
verdict, code_field, model, summary, reason, err, risk, ts, dur_s = sys.argv[1:]
doc = {
    "ok": False,
    "verdict": verdict,
    "decision": "reject",
    "model": model,
    "summary": summary,
    "reason": reason,
    "checkedAt": ts,
    "durationMs": max(0, int(dur_s)),
}
if code_field:
    doc["code"] = code_field
if risk in ("low", "medium", "high"):
    doc["riskLevel"] = risk
if err:
    doc["error"] = err
print(json.dumps(doc, ensure_ascii=False))
PY
  exit "$exit_code"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --kind) KIND="${2:-}"; shift 2 ;;
    --code) CODE="${2:-}"; shift 2 ;;
    --scope) SCOPE="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --approval-id) APPROVAL_ID="${2:-}"; shift 2 ;;
    --sha) SHA="${2:-}"; SHA_SET=1; shift 2 ;;
    --base-ref) BASE_REF="${2:-}"; shift 2 ;;
    --repo-root) REPO_ROOT="${2:-}"; shift 2 ;;
    --files-json) FILES_JSON="${2:-}"; shift 2 ;;
    --reason) REASON="${2:-}"; shift 2 ;;
    --summary) SUMMARY="${2:-}"; shift 2 ;;
    --convergence-key) CONVERGENCE_KEY="${2:-}"; shift 2 ;;
    --ticket) TICKET_ID="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT_SEC="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --gov-root) GOV_ROOT="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: agent-audit-approval --kind <blast_voucher|a0_approval|breaker_unlock> --code <code> --branch <branch> [--approval-id <id>] [--sha <40hex>] [--base-ref <ref>] [--repo-root <dir>] [--files-json <json>] [--reason <text>] [--summary <text>] [--convergence-key <key>] [--ticket <id>] [--timeout <sec>] [--model <slug>]"
      exit 0
      ;;
    *)
      emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "invalid CLI argument: $1" "unknown argument: $1" "high" 0 1
      ;;
  esac
done

START_MS="$(now_ms)"

# Inspect single-trunk dogfood config in strict fail-closed, zero-TOCTOU mode.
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

# ── First-line physical hard lock: Prod hosts are ALWAYS rejected (exit 21) regardless of branch;
#    commercial branch is NEVER audited or approved unless explicitly allowed by validated
#    single-trunk-dogfood.json on this exact non-prod host ──
ST_JSON="$(_inspect_single_trunk_dogfood)"
mapfile -d '' -t _st_fields < <(python3 -c '
import json, sys
d = json.loads(sys.argv[1])
vals = [str(d.get("status") or "invalid_config"), str(d.get("trunkBranch") or ""), str(d.get("reason") or "")]
sys.stdout.buffer.write(b"".join(v.encode("utf-8") + b"\x00" for v in vals))
' "$ST_JSON")
ST_STATUS="${_st_fields[0]:-invalid_config}"
DOGFOOD_TRUNK="${_st_fields[1]:-}"
ST_REASON="${_st_fields[2]:-}"

if [[ "$ST_STATUS" == "prod_blocked" ]]; then
  emit_error_json \
    "reject" \
    "COMMERCIAL_BRANCH_HARD_LOCK" \
    "生产主机永久物理硬锁，禁止自动审计放行" \
    "COMMERCIAL_BRANCH_HARD_LOCK: ${ST_REASON:-production host is strictly off-limits}" \
    "" \
    "high" \
    0 \
    21
fi

NORM_BRANCH="${BRANCH#"${BRANCH%%[![:space:]]*}"}"
NORM_BRANCH="${NORM_BRANCH%"${NORM_BRANCH##*[![:space:]]}"}"
NORM_BRANCH="${NORM_BRANCH#refs/heads/}"
NORM_BRANCH="${NORM_BRANCH#origin/}"
SINGLE_TRUNK_DOGFOOD_ACTIVE="0"
if [[ "$ST_STATUS" == "active" && -n "$DOGFOOD_TRUNK" && "$DOGFOOD_TRUNK" == "$NORM_BRANCH" ]]; then
  SINGLE_TRUNK_DOGFOOD_ACTIVE="1"
fi
if [[ "$NORM_BRANCH" == "feat/v5-aurora-rewrite" || "$NORM_BRANCH" == *v5-aurora-rewrite* ]]; then
  if [[ "$SINGLE_TRUNK_DOGFOOD_ACTIVE" != "1" ]]; then
    emit_error_json \
      "reject" \
      "COMMERCIAL_BRANCH_HARD_LOCK" \
      "商业分支 feat/v5-aurora-rewrite 永久物理硬锁，禁止自动审计放行" \
      "COMMERCIAL_BRANCH_HARD_LOCK: commercial branch ${BRANCH} is strictly off-limits${ST_REASON:+ (${ST_REASON})}" \
      "" \
      "high" \
      0 \
      21
  fi
fi

case "$KIND" in
  blast_voucher|a0_approval|breaker_unlock) ;;
  *)
    emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "invalid --kind: ${KIND:-<empty>}" "invalid --kind: ${KIND:-<empty>}" "high" 0 1
    ;;
esac

if [[ -z "${CODE// /}" || -z "${BRANCH// /}" ]]; then
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "missing required --code or --branch" "missing required --code or --branch" "high" 0 1
fi

if [[ ! "$TIMEOUT_SEC" =~ ^[1-9][0-9]*$ ]]; then
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "invalid --timeout: ${TIMEOUT_SEC}" "invalid --timeout: ${TIMEOUT_SEC}" "high" 0 1
fi

if [[ -z "${FILES_JSON// /}" ]]; then
  FILES_JSON="[]"
fi

if [[ "$CONVERGENCE_KEY" == *$'\n'* || "$CONVERGENCE_KEY" == *$'\r'* || "$TICKET_ID" == *$'\n'* || "$TICKET_ID" == *$'\r'* ]]; then
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "control characters forbidden in --convergence-key / --ticket" "invalid convergence-key or ticket" "high" 0 1
fi

if [[ -n "${OC_GOVERNOR_AUDIT_CMD:-}" ]]; then
  if python3 - "$GOV_ROOT" <<'PY'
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
  then
    DUR_MS=$(( $(now_ms) - START_MS ))
    emit_error_json "error" "UNSAFE_AUDIT_CMD" "真实控制目录下禁止自定义 OC_GOVERNOR_AUDIT_CMD 测试替身，已按 fail-closed 拦截" "OC_GOVERNOR_AUDIT_CMD is strictly forbidden under /opt/openclaude/" "unsafe test hook under /opt/openclaude/" "high" "$DUR_MS" 1
  fi
fi

if _gov_root_is_opt; then
  export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  unset OC_GOVERNOR_NOW_ISO
fi

IS_DDL_CONVERGENCE="0"
if [[ "$KIND" == "blast_voucher" && "$CODE" == "DESTRUCTIVE_DDL_LOCKED" && ( -z "$SCOPE" || "$SCOPE" == "ddl" ) && "$SHA_SET" == "1" && "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  IS_DDL_CONVERGENCE="1"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oc-agent-audit.XXXXXX")"
cleanup() { rm -rf -- "$TMP_DIR" 2>/dev/null || true; }
trap cleanup EXIT

PROMPT_FILE="$TMP_DIR/prompt.txt"
OUT_FILE="$TMP_DIR/out.txt"
ERR_FILE="$TMP_DIR/err.txt"
CONV_STATE_FILE="$TMP_DIR/conv_state.json"
SHORT_CIRCUIT_FILE="$TMP_DIR/short_circuit.json"
SHORT_CIRCUIT_RC_FILE="$TMP_DIR/short_circuit.rc"
NOW_AT_START="$(now_iso)"

if [[ "$IS_DDL_CONVERGENCE" == "1" ]]; then
  if ! CONV_LOCK_PATH="$(python3 - "$GOV_ROOT" <<'PY' 2>"$ERR_FILE"
import errno, os, stat, sys

gov_root_raw = sys.argv[1] or "/opt/openclaude/harness-gate"
if ".." in gov_root_raw.replace("\\", "/").split("/"):
    sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: parent traversal '..' forbidden in GOV_ROOT: {gov_root_raw}\n")
    sys.exit(1)
gov_abs = os.path.abspath(os.path.normpath(gov_root_raw))
try:
    gov_real = os.path.realpath(gov_abs)
except Exception:
    gov_real = gov_abs

def _in_opt(p: str) -> bool:
    return p == "/opt/openclaude" or p.startswith("/opt/openclaude/")

in_opt = any(_in_opt(p) for p in (gov_root_raw, gov_abs, gov_real))
skip_owner = (not in_opt) and (os.environ.get("OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER") == "1")

dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
gov_parts = [p for p in gov_abs.split("/") if p]
all_parts = gov_parts + ["control", "audit-convergence", ".locks"]
create_from_idx = max(0, len(gov_parts) - 1)

cur_fd = -1
lock_fd = -1
try:
    cur_fd = os.open("/", dir_flags)
    cur_path = ""
    for idx, part in enumerate(all_parts):
        cur_path = f"{cur_path}/{part}"
        created = False
        try:
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT and idx >= create_from_idx:
                if in_opt and os.geteuid() != 0:
                    sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: non-root cannot initialize {cur_path}\n")
                    sys.exit(1)
                try:
                    os.mkdir(part, 0o755, dir_fd=cur_fd)
                    created = True
                except OSError as mexc:
                    if mexc.errno != errno.EEXIST:
                        sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: mkdir failed on {cur_path}: {mexc}\n")
                        sys.exit(1)
                next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            else:
                sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: unsafe or missing component {cur_path}: {exc}\n")
                sys.exit(1)
        os.close(cur_fd)
        cur_fd = next_fd
        if created:
            try:
                os.fchmod(cur_fd, 0o755)
            except OSError:
                pass
        dst = os.fstat(cur_fd)
        if not stat.S_ISDIR(dst.st_mode):
            sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: non-directory {cur_path}\n")
            sys.exit(1)
        if _in_opt(cur_path):
            if dst.st_uid != 0 or (dst.st_mode & 0o022) != 0:
                sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: untrusted owner/mode on {cur_path} (uid={dst.st_uid} mode={oct(dst.st_mode & 0o777)})\n")
                sys.exit(1)
        elif idx >= create_from_idx:
            if (dst.st_mode & 0o002) != 0:
                sys.stderr.write(f"UNSAFE_CONVERGENCE_DIR: world-writable directory {cur_path} (mode={oct(dst.st_mode & 0o777)})\n")
                sys.exit(1)

    lock_flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    lock_fd = os.open("convergence.lock", lock_flags, 0o644, dir_fd=cur_fd)
    lst = os.fstat(lock_fd)
    if not stat.S_ISREG(lst.st_mode):
        sys.stderr.write("UNSAFE_CONVERGENCE_LOCK: lock file is not a regular file\n")
        sys.exit(1)
    if in_opt and lst.st_uid != 0:
        sys.stderr.write("UNSAFE_CONVERGENCE_LOCK: lock file under /opt/openclaude is not root-owned\n")
        sys.exit(1)
    try:
        os.fchmod(lock_fd, 0o644)
    except OSError:
        pass
    print(f"{gov_abs}/control/audit-convergence/.locks/convergence.lock")
finally:
    if lock_fd >= 0:
        try: os.close(lock_fd)
        except OSError: pass
    if cur_fd >= 0:
        try: os.close(cur_fd)
        except OSError: pass
PY
)"
  then
    DUR_MS=$(( $(now_ms) - START_MS ))
    ERR_SNIP="$(head -c 300 "$ERR_FILE" 2>/dev/null | tr '\r\n' '  ' || true)"
    emit_error_json "error" "AUDIT_CONVERGENCE_TAMPERED" "DDL 审计收敛目录或锁校验失败，已按严格 fail-closed 拦截" "${ERR_SNIP:-unsafe audit-convergence directory chain}" "${ERR_SNIP:-unsafe audit-convergence directory chain}" "high" "$DUR_MS" 1
  fi
  if [[ -L "$CONV_LOCK_PATH" ]]; then
    DUR_MS=$(( $(now_ms) - START_MS ))
    emit_error_json "error" "AUDIT_CONVERGENCE_TAMPERED" "DDL 审计收敛锁文件存在非法符号链接，已按 fail-closed 拦截" "UNSAFE_CONVERGENCE_LOCK: symlink refused" "symlink lock file refused" "high" "$DUR_MS" 1
  fi
  LOCK_WAIT_SEC=$(( TIMEOUT_SEC + 30 ))
  (( LOCK_WAIT_SEC < 30 )) && LOCK_WAIT_SEC=30
  exec 8>"$CONV_LOCK_PATH"
  if ! flock -w "$LOCK_WAIT_SEC" -x 8; then
    DUR_MS=$(( $(now_ms) - START_MS ))
    emit_error_json "error" "AUDIT_CONVERGENCE_LOCK_TIMEOUT" "等待 DDL 审计收敛排他锁超时，已按 fail-closed 拦截" "timed out waiting for audit-convergence flock (${LOCK_WAIT_SEC}s)" "convergence flock timeout" "high" "$DUR_MS" 1
  fi
fi

# Build bounded (default <=512KB total, <=256KB per file) read-only context, evaluate 1+1 convergence, & build audit prompt
if ! python3 - "$PROMPT_FILE" "$KIND" "$CODE" "$NORM_BRANCH" "$APPROVAL_ID" "$SHA" "$SHA_SET" "$BASE_REF" "$REPO_ROOT" "$FILES_JSON" "$REASON" "$SUMMARY" "$GOV_ROOT" "$SINGLE_TRUNK_DOGFOOD_ACTIVE" "$DOGFOOD_TRUNK" "$IS_DDL_CONVERGENCE" "$CONVERGENCE_KEY" "$TICKET_ID" "$NOW_AT_START" "$MODEL" "$START_MS" "$CONV_STATE_FILE" "$SHORT_CIRCUIT_FILE" "$SHORT_CIRCUIT_RC_FILE" <<'PY' 2>"$ERR_FILE"
import datetime as dt, errno, hashlib, hmac, json, os, pathlib, posixpath, re, selectors, stat, subprocess, sys, time

(
    prompt_path, kind, code, branch, approval_id, sha, sha_set_s, base_ref,
    repo_root, files_json, reason, summary, gov_root, single_trunk_active_s,
    dogfood_trunk, is_ddl_conv_s, convergence_key, ticket_id, now_iso_str,
    model_slug, start_ms_s, conv_state_path, short_circuit_path, short_circuit_rc_path
) = sys.argv[1:]
single_trunk_active = single_trunk_active_s == "1"
is_ddl_convergence = is_ddl_conv_s == "1"
convergence_key = convergence_key.strip()
ticket_id = ticket_id.strip()
sha_was_provided = (sha_set_s == "1") or bool(sha)

def _parse_bounded_int(env_key: str, default_val: int, min_val: int, max_val: int) -> int:
    raw = os.environ.get(env_key, "").strip()
    if not raw:
        return default_val
    try:
        parsed = int(raw, 10)
    except Exception:
        return default_val
    if parsed < min_val:
        return min_val
    if parsed > max_val:
        return max_val
    return parsed

MAX_CONTEXT_BYTES = _parse_bounded_int("OC_GOVERNOR_AUDIT_MAX_CONTEXT_BYTES", 512 * 1024, 4096, 2 * 1024 * 1024)
MAX_FILE_BYTES = min(
    _parse_bounded_int("OC_GOVERNOR_AUDIT_MAX_FILE_BYTES", 256 * 1024, 1024, 1024 * 1024),
    MAX_CONTEXT_BYTES,
)
TRUNCATION_NOTICE_RESERVE = min(4096, max(512, MAX_CONTEXT_BYTES // 8))
MAX_EXPANDED_AUDITED_FILES = 100
MAX_COMPANION_FILES = 50
REGULAR_GIT_MODES = frozenset({"100644", "100755"})
EXCLUDED_MIGRATION_SEGMENTS = frozenset({"rollbacks", "manual", "compensations", "deferred"})
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")

try:
    files = json.loads(files_json) if files_json.strip() else []
    if not isinstance(files, list):
        files = []
except Exception:
    files = []
files = [str(f) for f in files if isinstance(f, str) and f.strip()]

def _norm_repo_rel(raw_path: str) -> str | None:
    if not raw_path or "\x00" in raw_path or "\\" in raw_path:
        return None
    p = raw_path
    while p.startswith("./"):
        p = p[2:]
    if not p or p.startswith("/"):
        return None
    segs = p.split("/")
    if any(s in ("", ".", "..") for s in segs):
        return None
    return p

def _is_auto_migration_sql(rel_path: str) -> bool:
    # Aligns with packages/commercial/src/db/migrate.ts listMigrations():
    # flat readdir() inside a `migrations` directory, lowercase `.sql` only, excluding non-auto dirs.
    if not rel_path.endswith(".sql"):
        return False
    parts = rel_path.split("/")
    if len(parts) < 2 or parts[-2] != "migrations":
        return False
    if any(seg.lower() in EXCLUDED_MIGRATION_SEGMENTS for seg in parts[:-1]):
        return False
    return True

def run_git_stream_bounded(git_args, max_bytes: int, timeout_sec: float = 30.0) -> tuple[bytes, bool, bool]:
    """Stream up to max_bytes+1 bytes from git stdout with strict wall-clock deadline protection.
    Returns (data_up_to_cap, exceeded_cap, ok).
    """
    if not repo_root or not os.path.isdir(repo_root) or max_bytes < 0:
        return b"", False, False
    cmd = ["git", "-C", repo_root, "-c", "safe.directory=*", "-c", "core.quotePath=false", *git_args]
    proc = None
    sel = None
    chunks: list[bytes] = []
    read_total = 0
    exceeded = False
    limit = max_bytes + 1
    deadline = time.monotonic() + max(1.0, float(timeout_sec))
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        os.set_blocking(fd, False)
        sel = selectors.DefaultSelector()
        sel.register(fd, selectors.EVENT_READ)
        eof = False
        while read_total < limit and not eof:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError("git stream read timed out")
            events = sel.select(timeout=min(0.5, rem))
            if not events:
                if proc.poll() is not None:
                    # Drain any buffered bytes before exiting loop
                    pass
                else:
                    continue
            while read_total < limit:
                try:
                    chunk = os.read(fd, min(8192, limit - read_total))
                except BlockingIOError:
                    break
                if not chunk:
                    eof = True
                    break
                chunks.append(chunk)
                read_total += len(chunk)
        if read_total > max_bytes:
            exceeded = True
        try:
            sel.unregister(fd)
        except Exception:
            pass
        try:
            proc.stdout.close()
        except Exception:
            pass
        if exceeded:
            try:
                proc.terminate()
            except Exception:
                pass
            try:
                proc.wait(timeout=2)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=2)
                except Exception:
                    pass
            return b"".join(chunks)[:max_bytes], True, True
        rem_wait = max(0.5, deadline - time.monotonic())
        rc = proc.wait(timeout=rem_wait)
        if rc != 0:
            return b"", False, False
        return b"".join(chunks), False, True
    except Exception:
        if proc is not None:
            try:
                proc.kill()
                proc.wait(timeout=2)
            except Exception:
                pass
        return b"", False, False
    finally:
        if sel is not None:
            try:
                sel.close()
            except Exception:
                pass

def run_git(git_args, *, binary: bool = False, max_bytes: int = 4 * 1024 * 1024):
    raw, exceeded, ok = run_git_stream_bounded(git_args, max_bytes=max_bytes, timeout_sec=30.0)
    if not ok:
        return None
    class _Res:
        def __init__(self, out, trunc):
            self.returncode = 0
            self.stdout = out
            self.truncated = trunc
    if binary:
        return _Res(raw, exceeded)
    return _Res(raw.decode("utf-8", errors="replace"), exceeded)

def git_object_meta(spec: str) -> tuple[str, int] | None:
    """Return (object_type, size_bytes) via `git cat-file --batch-check` without reading payload."""
    if not repo_root or not os.path.isdir(repo_root):
        return None
    try:
        res = subprocess.run(
            [
                "git", "-C", repo_root, "-c", "safe.directory=*",
                "cat-file", "--batch-check=%(objecttype)\t%(objectsize)",
            ],
            input=(spec + "\n").encode("utf-8"),
            capture_output=True,
            timeout=10,
        )
        if res.returncode != 0:
            return None
        line = res.stdout.decode("utf-8", errors="replace").strip()
        if not line or line.endswith(" missing") or "\t" not in line:
            return None
        otype, osize_s = line.split("\t", 1)
        return otype.strip(), int(osize_s.strip(), 10)
    except Exception:
        return None

def format_truncated_bytes(raw_bytes: bytes, total_bytes: int, max_bytes: int, exceeded_hint: bool = False) -> tuple[str, bool, int, int]:
    total_report = max(total_bytes, len(raw_bytes))
    if max_bytes <= 0:
        return f"[TRUNCATED: showed 0 / {total_report} bytes]", True, 0, total_report
    if not exceeded_hint and len(raw_bytes) <= max_bytes and total_report <= max_bytes:
        txt = raw_bytes.decode("utf-8", errors="replace")
        return txt, False, len(raw_bytes), total_report
    clipped = raw_bytes[:max_bytes].decode("utf-8", errors="ignore")
    shown_bytes = len(clipped.encode("utf-8"))
    total_label = f"{total_report}+" if (exceeded_hint and total_bytes < 0) else str(total_report)
    marker = f"\n\n[TRUNCATED: showed {shown_bytes} / {total_label} bytes]"
    return clipped + marker, True, shown_bytes, total_report

def truncate_utf8(text: str, max_bytes: int) -> tuple[str, bool, int, int]:
    raw = text.encode("utf-8")
    return format_truncated_bytes(raw, len(raw), max_bytes, exceeded_hint=(len(raw) > max_bytes))

def read_regular_bounded_in_root(root_dir: str, rel_path: str, max_bytes: int = 8192) -> tuple[str, bool, int, int, str]:
    """Safely open a regular file strictly inside root_dir with zero-TOCTOU O_NOFOLLOW traversal
    (including opening root_dir itself with O_NOFOLLOW).
    Returns (text, was_truncated, shown_bytes, total_bytes, err_reason).
    """
    norm_rel = _norm_repo_rel(rel_path)
    if norm_rel is None:
        return "", False, 0, 0, "unsafe_or_outside_root_path"
    if not root_dir or not os.path.isdir(root_dir):
        return "", False, 0, 0, "missing_root_dir"
    step_dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    segs = norm_rel.split("/")
    cur_fd = -1
    file_fd = -1
    try:
        # Open root_dir itself with O_NOFOLLOW so a symlinked root or control dir is rejected.
        cur_fd = os.open(root_dir, step_dir_flags)
        for seg in segs[:-1]:
            next_fd = os.open(seg, step_dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            dst = os.fstat(cur_fd)
            if not stat.S_ISDIR(dst.st_mode):
                return "", False, 0, 0, "non_directory_component"
        file_fd = os.open(segs[-1], file_flags, dir_fd=cur_fd)
        fst = os.fstat(file_fd)
        if not stat.S_ISREG(fst.st_mode):
            return "", False, 0, 0, "not_regular_file"
        total_bytes = int(fst.st_size)
        chunks: list[bytes] = []
        read_total = 0
        limit = max_bytes + 1
        while read_total < limit:
            chunk = os.read(file_fd, min(8192, limit - read_total))
            if not chunk:
                break
            chunks.append(chunk)
            read_total += len(chunk)
        raw = b"".join(chunks)
        exceeded = len(raw) > max_bytes
        txt, was_trunc, shown_b, total_b = format_truncated_bytes(
            raw[:max_bytes], max(total_bytes, len(raw)), max_bytes, exceeded_hint=exceeded
        )
        return txt, was_trunc, shown_b, total_b, ""
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            return "", False, 0, 0, "symlink_or_traversal_blocked"
        return "", False, 0, 0, f"os_error:{exc.errno}"
    finally:
        if file_fd >= 0:
            try:
                os.close(file_fd)
            except OSError:
                pass
        if cur_fd >= 0:
            try:
                os.close(cur_fd)
            except OSError:
                pass

def _parse_raw_z(raw: bytes) -> dict[str, dict[str, str]]:
    """Parse `git diff --raw -z` or `git diff-tree --raw -r --root -z` bytes losslessly.
    Each entry maps exact UTF-8 repo-relative path -> {status, oldMode, newMode, oldOid, newOid}.
    Non-UTF-8 paths are intentionally skipped from dedup/companion maps so they fall back to raw diff.
    """
    result: dict[str, dict[str, str]] = {}
    if not raw:
        return result
    parts = raw.split(b"\x00")
    i = 0
    n = len(parts)
    while i < n:
        meta = parts[i]
        i += 1
        if not meta:
            continue
        if not meta.startswith(b":"):
            continue
        fields = meta[1:].split(b" ")
        if len(fields) < 5:
            continue
        old_mode = fields[0].decode("ascii", errors="ignore")
        new_mode = fields[1].decode("ascii", errors="ignore")
        old_oid = fields[2].decode("ascii", errors="ignore")
        new_oid = fields[3].decode("ascii", errors="ignore")
        status_tok = fields[4].decode("ascii", errors="ignore")
        if not status_tok:
            continue
        code_ch = status_tok[0].upper()
        if code_ch in ("R", "C"):
            if i + 1 >= n:
                break
            _old_b = parts[i]
            path_b = parts[i + 1]
            i += 2
        else:
            if i >= n:
                break
            path_b = parts[i]
            i += 1
        try:
            path_s = path_b.decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            continue
        norm_p = _norm_repo_rel(path_s)
        if norm_p is None:
            continue
        result[norm_p] = {
            "status": code_ch,
            "oldMode": old_mode,
            "newMode": new_mode,
            "oldOid": old_oid,
            "newOid": new_oid,
        }
    return result

meta_sections: list[str] = []
truncated_records: list[tuple[str, str]] = []  # (path_or_label, detail_str)

sha_trimmed = sha.strip()
valid_sha = bool(SHA40_RE.fullmatch(sha_trimmed))
git_ok = False
sha_unavailable_reason = ""
if sha_was_provided:
    if not valid_sha:
        sys.stderr.write(f"INVALID_SHA: bound --sha is empty or not a 40-hex commit id: {sha!r}\n")
        sys.exit(2)
    gchk = run_git(["rev-parse", "--git-dir"])
    vchk = run_git(["rev-parse", "--verify", f"{sha_trimmed}^{{commit}}"]) if (gchk and gchk.returncode == 0) else None
    if vchk and vchk.returncode == 0:
        git_ok = True
    else:
        # Never fall back to reading unverified worktree files when --sha was bound!
        sha_unavailable_reason = f"bound commit {sha_trimmed} could not be verified in repo {repo_root!r}; worktree fallback is disabled"
        meta_sections.append(
            "### Git Context Unavailable\n"
            f"(无法在仓库核验绑定提交 {sha_trimmed}；严禁回退读取工作树文件，若无其他权威证据请严格 fail-closed reject)"
        )

resolved_base = ""
range_spec = ""
all_norm_files: list[str] = []
unsafe_input_files: list[str] = []
seen_norm: set[str] = set()
for f in files:
    if f == "<inline-sql>":
        continue
    nf = _norm_repo_rel(f)
    if nf is None:
        unsafe_input_files.append(f)
        continue
    if nf not in seen_norm:
        seen_norm.add(nf)
        all_norm_files.append(nf)

if unsafe_input_files:
    for uf in unsafe_input_files[:20]:
        truncated_records.append((uf, "rejected unsafe/non-repo-relative path (not read)"))

# Planned work queues assembled in strict priority order:
#   Priority 1: Commit / Control metadata
#   Priority 2: ALL Audited Evidence (Audited SQL blobs + Audited Diffs) — NEVER crowded out by Companion!
#   Priority 3: Same-batch Companion Migrations (read-only reference, remaining budget only)
#   Priority 4: Explicit Truncation / Missing-Evidence Notice
audited_sql_plan: list[tuple[str, str, int]] = []    # (path, git_spec, known_total_bytes)
audited_diff_files: list[str] = []                   # audited files requiring git diff
companion_sql_plan: list[tuple[str, str, int, str]] = []  # (path, git_spec, known_total_bytes, order_note)
worktree_fallback_files: list[str] = []
full_commit_diff_needed = False
deduped_added_sql_count = 0

if git_ok:
    if base_ref.strip():
        br = run_git(["rev-parse", "--verify", f"{base_ref.strip()}^{{commit}}"])
        if br and br.returncode == 0:
            b_commit = br.stdout.strip()
            if b_commit == sha_trimmed:
                pr_eq = run_git(["rev-parse", "--verify", f"{sha_trimmed}^^{{commit}}"])
                resolved_base = pr_eq.stdout.strip() if (pr_eq and pr_eq.returncode == 0) else ""
            else:
                mb_res = run_git(["merge-base", b_commit, sha_trimmed])
                if not mb_res or mb_res.returncode != 0 or not SHA40_RE.fullmatch(mb_res.stdout.strip()):
                    sys.stderr.write(f"UNRESOLVED_BASE_REF: unable to compute merge-base between {base_ref!r} and {sha_trimmed}\n")
                    sys.exit(2)
                resolved_base = mb_res.stdout.strip()
        else:
            sys.stderr.write(f"UNRESOLVED_BASE_REF: explicit --base-ref {base_ref!r} could not be resolved as a commit\n")
            sys.exit(2)
    else:
        br = run_git(["rev-parse", "--verify", f"{sha_trimmed}^^{{commit}}"])
        if br and br.returncode == 0:
            resolved_base = br.stdout.strip()

    range_spec = f"{resolved_base}..{sha_trimmed}" if (resolved_base and resolved_base != sha_trimmed) else ""
    total_commits = 0
    if range_spec:
        cnt_res = run_git(["rev-list", "--count", range_spec])
        if cnt_res and cnt_res.returncode == 0:
            try:
                total_commits = int(cnt_res.stdout.strip())
            except Exception:
                total_commits = 0

    commit_section_added = False
    if range_spec and total_commits > 1:
        def _bounded(txt: str, limit: int) -> str:
            txt = txt.strip()
            if len(txt) <= limit:
                return txt
            return txt[:limit].rstrip() + "\n...[truncated]"

        if all_norm_files:
            lit_specs = [f":(literal){nf}" for nf in all_norm_files[:MAX_EXPANDED_AUDITED_FILES]]
            touched_res = run_git([
                "log", "--no-merges", "-n", "25", "--date=short",
                "--format=commit %h (%ad) %s%n%b---",
                range_spec, "--", *lit_specs,
            ])
            touched_txt = touched_res.stdout.strip() if (touched_res and touched_res.returncode == 0) else ""
            if not touched_txt:
                touched_res = run_git([
                    "log", "-n", "25", "--date=short",
                    "--format=commit %h (%ad) %s%n%b---",
                    range_spec, "--", *lit_specs,
                ])
                touched_txt = touched_res.stdout.strip() if (touched_res and touched_res.returncode == 0) else ""
            if touched_txt:
                meta_sections.append(
                    f"### Git Commits Touching Audited Files ({resolved_base[:12]}..{sha_trimmed[:12]})\n"
                    + _bounded(touched_txt, 8192)
                )
                commit_section_added = True
        else:
            range_msgs = run_git([
                "log", "--no-merges", "-n", "25", "--date=short",
                "--format=commit %h (%ad) %s%n%b---",
                range_spec,
            ])
            range_msgs_txt = range_msgs.stdout.strip() if (range_msgs and range_msgs.returncode == 0) else ""
            if not range_msgs_txt:
                range_msgs = run_git([
                    "log", "-n", "25", "--date=short",
                    "--format=commit %h (%ad) %s%n%b---",
                    range_spec,
                ])
                range_msgs_txt = range_msgs.stdout.strip() if (range_msgs and range_msgs.returncode == 0) else ""
            if range_msgs_txt:
                meta_sections.append(
                    f"### Git Commit Messages ({resolved_base[:12]}..{sha_trimmed[:12]}, {total_commits} commits)\n"
                    + _bounded(range_msgs_txt, 8192)
                )
                commit_section_added = True

        summary_res = run_git(["log", "-n", "60", "--format=%h %s", range_spec])
        if summary_res and summary_res.returncode == 0 and summary_res.stdout.strip():
            note = "(多提交合并发布列车；tip 提交仅代表车尾最后一笔改动，涉及受审文件的变更意图请以上方「Git Commits Touching Audited Files」及实际 SQL/Diff 为准)\n"
            meta_sections.append(
                f"### Git Commit Range Summary ({resolved_base[:12]}..{sha_trimmed[:12]}, {total_commits} commits)\n"
                + note
                + _bounded(summary_res.stdout, 4096)
            )
            commit_section_added = True

    if not commit_section_added:
        msg_res = run_git(["log", "-1", "--format=%B", sha_trimmed])
        if msg_res and msg_res.returncode == 0 and msg_res.stdout.strip():
            meta_sections.append("### Git Commit Message\n" + msg_res.stdout.strip()[:4096])

    # Inspect all changed files in range/commit via raw NUL-delimited metadata (exact path + mode + oid).
    changed_meta: dict[str, dict[str, str]] = {}
    changed_meta_truncated = False
    if range_spec:
        raw_res = run_git(["diff", "--raw", "-z", range_spec], binary=True)
        if not raw_res or raw_res.returncode != 0:
            sys.stderr.write(f"GIT_DIFF_FAILED: git diff --raw -z {range_spec} failed\n")
            sys.exit(2)
        changed_meta = _parse_raw_z(raw_res.stdout)
        changed_meta_truncated = bool(getattr(raw_res, "truncated", False))
    elif not resolved_base:
        raw_res = run_git(["diff-tree", "--no-commit-id", "--raw", "-r", "--root", "-z", sha_trimmed], binary=True)
        if not raw_res or raw_res.returncode != 0:
            sys.stderr.write(f"GIT_DIFF_FAILED: git diff-tree --root {sha_trimmed} failed\n")
            sys.exit(2)
        changed_meta = _parse_raw_z(raw_res.stdout)
        changed_meta_truncated = bool(getattr(raw_res, "truncated", False))
    if changed_meta_truncated:
        if is_ddl_convergence:
            sys.stderr.write("GIT_DIFF_TRUNCATED: changed-files index exceeded 4MB metadata cap during DDL convergence\n")
            sys.exit(2)
        truncated_records.append(("<changed-files-index>", "git raw file list exceeded metadata cap (4MB); companion/diff index incomplete"))

    all_audited_set = set(all_norm_files)
    expanded_audited = all_norm_files[:MAX_EXPANDED_AUDITED_FILES]
    for omitted_f in all_norm_files[MAX_EXPANDED_AUDITED_FILES:]:
        truncated_records.append((omitted_f, f"omitted audited file (exceeded per-run expansion cap {MAX_EXPANDED_AUDITED_FILES})"))

    for nf in expanded_audited:
        ch = changed_meta.get(nf)
        is_sql = nf.lower().endswith(".sql")
        if is_sql:
            # Only treat as regular SQL blob when mode is regular (not 120000 symlink / 160000 submodule).
            mode_ok = True
            oid_spec = f"{sha_trimmed}:{nf}"
            if ch is not None:
                if ch["status"] == "D":
                    mode_ok = False
                elif ch["newMode"] not in REGULAR_GIT_MODES:
                    mode_ok = False
                elif ch["newOid"] and not set(ch["newOid"]).issubset({"0"}):
                    oid_spec = ch["newOid"]
            if mode_ok:
                meta_info = git_object_meta(oid_spec)
                if meta_info is not None and meta_info[0] == "blob":
                    audited_sql_plan.append((nf, oid_spec, meta_info[1]))
                    # Dedupe from Git Diff ONLY when verified added regular file blob.
                    if ch is not None and ch["status"] == "A" and ch["newMode"] in REGULAR_GIT_MODES:
                        deduped_added_sql_count += 1
                        continue
        audited_diff_files.append(nf)

    if not all_norm_files:
        if changed_meta:
            all_changed = sorted(changed_meta.keys())
            audited_diff_files = all_changed[:MAX_EXPANDED_AUDITED_FILES]
            for omitted_cf in all_changed[MAX_EXPANDED_AUDITED_FILES:]:
                truncated_records.append((omitted_cf, f"omitted changed file in full-commit diff (exceeded cap {MAX_EXPANDED_AUDITED_FILES})"))
        else:
            full_commit_diff_needed = True

    # Auto-attach same-batch companion migrations in the same migrations/ directory (aligned with migrate.ts).
    audited_migs_by_dir: dict[str, list[str]] = {}
    for nf in all_norm_files:
        if _is_auto_migration_sql(nf):
            d = posixpath.dirname(nf)
            audited_migs_by_dir.setdefault(d, []).append(posixpath.basename(nf))

    if audited_migs_by_dir and changed_meta:
        companion_candidates = sorted(
            p for p, info in changed_meta.items()
            if info["status"] != "D"
            and info["newMode"] in REGULAR_GIT_MODES
            and p not in all_audited_set
            and _is_auto_migration_sql(p)
            and posixpath.dirname(p) in audited_migs_by_dir
        )
        for cf in companion_candidates[:MAX_COMPANION_FILES]:
            info = changed_meta[cf]
            oid_spec = info["newOid"] if (info["newOid"] and not set(info["newOid"]).issubset({"0"})) else f"{sha_trimmed}:{cf}"
            meta_info = git_object_meta(oid_spec)
            if meta_info is None or meta_info[0] != "blob":
                continue
            cf_base = posixpath.basename(cf)
            d = posixpath.dirname(cf)
            aud_names = sorted(audited_migs_by_dir[d])
            precedes = [a for a in aud_names if cf_base < a]
            if info["status"] != "A":
                order_note = "MODIFIED existing migration — migrate.ts skips already-applied versions; new statements here WILL NOT re-run on existing DBs"
            elif precedes:
                order_note = f"new file, lexical order BEFORE {', '.join(precedes[:3])}"
            else:
                order_note = "lexical order AFTER all audited migrations in dir — NOT a prerequisite"
            companion_sql_plan.append((cf, oid_spec, meta_info[1], order_note))
        for omitted_cf in companion_candidates[MAX_COMPANION_FILES:]:
            truncated_records.append((omitted_cf, f"omitted companion migration (exceeded cap {MAX_COMPANION_FILES})"))

    if all_norm_files and not audited_diff_files and deduped_added_sql_count > 0:
        meta_sections.append(
            "### Git Diff Note\n"
            "(受审文件均为本次新增普通 SQL 文件，已在下方「SQL File」中展示原文，略去重复的整文件新增 diff 以节省审计预算)"
        )
elif not sha_was_provided and all_norm_files and repo_root and os.path.isdir(repo_root):
    # Only reached when no --sha was bound; strictly confined to repo_root via O_NOFOLLOW traversal.
    worktree_fallback_files = all_norm_files[:MAX_EXPANDED_AUDITED_FILES]
    for omitted_f in all_norm_files[MAX_EXPANDED_AUDITED_FILES:]:
        truncated_records.append((omitted_f, f"omitted target file (exceeded cap {MAX_EXPANDED_AUDITED_FILES})"))

if kind == "breaker_unlock":
    for fname in ("breaker.json", "cost-breaker.json", "breaker-card.md"):
        txt, _, _, _, err = read_regular_bounded_in_root(gov_root, f"control/{fname}", 16384)
        if not err and txt.strip():
            meta_sections.append(f"### Control State: {fname}\n{txt.strip()}")
    rb_txt, _, _, _, err = read_regular_bounded_in_root(gov_root, "control/rollbacks.jsonl", 16384)
    if not err and rb_txt.strip():
        tail_lines = "\n".join(rb_txt.strip().splitlines()[-20:])
        meta_sections.append(f"### Recent Rollbacks (tail)\n{tail_lines}")

CONV_ID_RE = re.compile(r"^conv-[0-9a-f]{16}$")
CONV_ACTIVE_FILE_RE = re.compile(r"^conv-[0-9a-f]{16}\.json$")
CONV_RESET_FILE_RE = re.compile(r"^conv-[0-9a-f]{16}\.reset-\d{8}T\d{6}Z(?:-\d+)?\.json$")
CONV_TMP_FILE_RE = re.compile(r"^\.conv-[0-9a-f]{16}(?:\.reset-\d{8}T\d{6}Z(?:-\d+)?)?\.json\.tmp\.[0-9]+\.[0-9a-f]+$")
SHA64_RE = re.compile(r"^[0-9a-f]{64}$")

def _canonical_sort(val):
    if isinstance(val, list):
        return [_canonical_sort(x) for x in val]
    if isinstance(val, dict):
        return {k: _canonical_sort(val[k]) for k in sorted(val.keys())}
    return val

def _compute_conv_sig(doc: dict) -> str:
    payload = json.dumps(
        _canonical_sort({k: v for k, v in doc.items() if k != "sha256"}),
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(("audit-convergence-v1\n" + payload).encode("utf-8")).hexdigest()

def _verify_conv_sig(doc: dict) -> bool:
    sig = doc.get("sha256")
    return isinstance(sig, str) and bool(SHA64_RE.fullmatch(sig)) and hmac.compare_digest(sig, _compute_conv_sig(doc))

def _git_blob_sha256(commit_sha: str, rel_path: str) -> str | None:
    if not repo_root or not os.path.isdir(repo_root):
        return None
    try:
        ls_res = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "ls-tree", "-z", commit_sha, "--", rel_path],
            capture_output=True,
            timeout=15,
        )
        if ls_res.returncode != 0:
            return None
        if not ls_res.stdout:
            return "DELETED"
        matched_entry = None
        for entry in ls_res.stdout.split(b"\x00"):
            if not entry or b"\t" not in entry:
                continue
            hdr_b, path_b = entry.split(b"\t", 1)
            try:
                p_str = path_b.decode("utf-8", errors="strict")
            except UnicodeDecodeError:
                continue
            if p_str == rel_path:
                matched_entry = hdr_b.decode("ascii", errors="replace").split()
                break
        if matched_entry is None:
            return "DELETED"
        if len(matched_entry) < 3:
            return None
        mode_s, otype_s, oid_s = matched_entry[0], matched_entry[1], matched_entry[2]
        if mode_s not in REGULAR_GIT_MODES or otype_s != "blob":
            return f"NON_REGULAR:{mode_s}:{oid_s}"
        proc = subprocess.Popen(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "cat-file", "blob", oid_s],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
        assert proc.stdout is not None
        h = hashlib.sha256()
        while True:
            chunk = proc.stdout.read(65536)
            if not chunk:
                break
            h.update(chunk)
        proc.stdout.close()
        rc = proc.wait(timeout=20)
        if rc != 0:
            return None
        return h.hexdigest()
    except Exception:
        return None

def _worktree_file_sha256_in_root(root_dir: str, rel_path: str) -> str | None:
    norm_rel = _norm_repo_rel(rel_path)
    if norm_rel is None or not root_dir or not os.path.isdir(root_dir):
        return None
    step_dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    segs = norm_rel.split("/")
    cur_fd = -1
    file_fd = -1
    try:
        cur_fd = os.open(root_dir, step_dir_flags)
        for seg in segs[:-1]:
            try:
                next_fd = os.open(seg, step_dir_flags, dir_fd=cur_fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    return "DELETED"
                return None
            os.close(cur_fd)
            cur_fd = next_fd
            if not stat.S_ISDIR(os.fstat(cur_fd).st_mode):
                return None
        try:
            file_fd = os.open(segs[-1], file_flags, dir_fd=cur_fd)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                return "DELETED"
            return None
        fst = os.fstat(file_fd)
        if not stat.S_ISREG(fst.st_mode):
            return None
        h = hashlib.sha256()
        while True:
            chunk = os.read(file_fd, 65536)
            if not chunk:
                break
            h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None
    finally:
        if file_fd >= 0:
            try: os.close(file_fd)
            except OSError: pass
        if cur_fd >= 0:
            try: os.close(cur_fd)
            except OSError: pass

def _is_git_ancestor(anc_sha: str, desc_sha: str) -> bool:
    if not SHA40_RE.fullmatch(anc_sha) or not SHA40_RE.fullmatch(desc_sha):
        return False
    if not repo_root or not os.path.isdir(repo_root):
        return False
    try:
        res = subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", "merge-base", "--is-ancestor", anc_sha, desc_sha],
            capture_output=True,
            timeout=10,
        )
        return res.returncode == 0
    except Exception:
        return False

def _load_verified_convergence_ledgers(gov_root_raw: str, now_dt: dt.datetime) -> list[dict]:
    if ".." in gov_root_raw.replace("\\", "/").split("/"):
        sys.stderr.write("CONVERGENCE_LEDGER_TAMPERED: '..' forbidden in GOV_ROOT\n")
        sys.exit(3)
    gov_abs = os.path.abspath(os.path.normpath(gov_root_raw))
    try:
        gov_real = os.path.realpath(gov_abs)
    except Exception:
        gov_real = gov_abs
    in_opt = any(p == "/opt/openclaude" or p.startswith("/opt/openclaude/") for p in (gov_root_raw, gov_abs, gov_real))
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    gov_parts = [p for p in gov_abs.split("/") if p]
    parts = gov_parts + ["control", "audit-convergence"]
    check_from_idx = max(0, len(gov_parts) - 1)
    cur_fd = -1
    locks_fd = -1
    lck_fd = -1
    try:
        cur_fd = os.open("/", dir_flags)
        cur_path = ""
        for idx, part in enumerate(parts):
            cur_path = f"{cur_path}/{part}"
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            dst = os.fstat(cur_fd)
            if not stat.S_ISDIR(dst.st_mode):
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: non-directory {cur_path}\n")
                sys.exit(3)
            if cur_path == "/opt/openclaude" or cur_path.startswith("/opt/openclaude/"):
                if dst.st_uid != 0 or (dst.st_mode & 0o022) != 0:
                    sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: untrusted owner/mode on {cur_path}\n")
                    sys.exit(3)
            elif idx >= check_from_idx and (dst.st_mode & 0o002) != 0:
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: world-writable directory {cur_path}\n")
                sys.exit(3)

        # Zero-TOCTOU verification that held flock fd 8 matches O_NOFOLLOW .locks/convergence.lock
        locks_fd = os.open(".locks", dir_flags, dir_fd=cur_fd)
        lck_fd = os.open("convergence.lock", file_flags, dir_fd=locks_fd)
        lck_st = os.fstat(lck_fd)
        fd8_st = os.fstat(8)
        if not stat.S_ISREG(lck_st.st_mode) or (lck_st.st_dev, lck_st.st_ino) != (fd8_st.st_dev, fd8_st.st_ino):
            sys.stderr.write("CONVERGENCE_LEDGER_TAMPERED: flock fd mismatch with O_NOFOLLOW convergence.lock\n")
            sys.exit(3)

        active_records: list[dict] = []
        MAX_LEDGER_BYTES = 256 * 1024
        now_epoch = time.time()
        for ent_name in sorted(os.listdir(cur_fd)):
            if ent_name == ".locks":
                continue
            try:
                lst_ent = os.stat(ent_name, dir_fd=cur_fd, follow_symlinks=False)
            except OSError as exc:
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: cannot lstat {ent_name}: {exc}\n")
                sys.exit(3)
            if stat.S_ISLNK(lst_ent.st_mode) or not stat.S_ISREG(lst_ent.st_mode):
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: symlink or non-regular file {ent_name}\n")
                sys.exit(3)
            if (lst_ent.st_mode & 0o022) != 0:
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: writable mode {oct(lst_ent.st_mode & 0o777)} on {ent_name}\n")
                sys.exit(3)
            if in_opt and lst_ent.st_uid != 0:
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: non-root owner on {ent_name}\n")
                sys.exit(3)

            if CONV_TMP_FILE_RE.fullmatch(ent_name):
                if (now_epoch - lst_ent.st_mtime) > 300:
                    try:
                        os.unlink(ent_name, dir_fd=cur_fd)
                    except OSError:
                        pass
                continue

            is_active_name = bool(CONV_ACTIVE_FILE_RE.fullmatch(ent_name))
            is_reset_name = bool(CONV_RESET_FILE_RE.fullmatch(ent_name))
            if not is_active_name and not is_reset_name:
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: unexpected entry in audit-convergence: {ent_name}\n")
                sys.exit(3)
            if is_reset_name:
                # Reset archives are historical inactive records; safety mode/owner/symlink checks already passed above.
                continue

            ffd = -1
            rec = None
            corrupt_reason = ""
            try:
                ffd = os.open(ent_name, file_flags, dir_fd=cur_fd)
                fst = os.fstat(ffd)
                if not stat.S_ISREG(fst.st_mode) or (fst.st_mode & 0o022) != 0 or (in_opt and fst.st_uid != 0):
                    sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: unsafe file state on {ent_name}\n")
                    sys.exit(3)
                if fst.st_size > MAX_LEDGER_BYTES:
                    corrupt_reason = f"oversized ledger {ent_name} ({fst.st_size} bytes)"
                else:
                    chunks: list[bytes] = []
                    total = 0
                    while True:
                        chunk = os.read(ffd, 8192)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > MAX_LEDGER_BYTES:
                            corrupt_reason = f"oversized read {ent_name}"
                            break
                        chunks.append(chunk)
                    raw_all = b"".join(chunks)
                    if not corrupt_reason:
                        try:
                            rec = json.loads(raw_all.decode("utf-8"))
                        except Exception as exc:
                            corrupt_reason = f"failed to parse {ent_name}: {exc}"
            except SystemExit:
                raise
            except Exception as exc:
                corrupt_reason = f"failed to read {ent_name}: {exc}"
            finally:
                if ffd >= 0:
                    try: os.close(ffd)
                    except OSError: pass

            if not corrupt_reason:
                if not isinstance(rec, dict) or type(rec.get("schemaVersion")) is not int or rec.get("schemaVersion") != 1:
                    corrupt_reason = f"invalid schemaVersion in {ent_name}"
                else:
                    rec_id = rec.get("id")
                    if not isinstance(rec_id, str) or not CONV_ID_RE.fullmatch(rec_id):
                        corrupt_reason = f"invalid id in {ent_name}"
                    elif ent_name != f"{rec_id}.json":
                        corrupt_reason = f"filename mismatch {ent_name} vs {rec_id}"
                    elif rec.get("status") not in ("round1_rejected", "max_rounds_exceeded", "converged_approved", "reset"):
                        corrupt_reason = f"invalid status {rec.get('status')!r} in {ent_name}"
                    elif not _verify_conv_sig(rec):
                        corrupt_reason = f"signature mismatch in {ent_name}"

            exp_dt = None
            if not corrupt_reason and isinstance(rec, dict):
                exp_s = rec.get("expiresAt")
                if not isinstance(exp_s, str):
                    corrupt_reason = f"missing expiresAt in {ent_name}"
                else:
                    try:
                        exp_dt = dt.datetime.fromisoformat(exp_s.replace("Z", "+00:00"))
                        if exp_dt.tzinfo is None:
                            raise ValueError("naive expiresAt")
                    except Exception:
                        corrupt_reason = f"invalid expiresAt in {ent_name}"

            if corrupt_reason:
                # [N02] NEVER trust unverified identity fields inside a corrupt/tampered active ledger; fail-closed until explicit operator reset!
                sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: {corrupt_reason}\n")
                sys.exit(3)

            assert isinstance(rec, dict) and exp_dt is not None
            rec_status = rec.get("status")
            if is_active_name and rec_status in ("round1_rejected", "max_rounds_exceeded", "converged_approved") and now_dt < exp_dt:
                active_records.append(rec)
        return active_records
    except SystemExit:
        raise
    except Exception as exc:
        sys.stderr.write(f"CONVERGENCE_LEDGER_TAMPERED: {exc}\n")
        sys.exit(3)
    finally:
        for fd_x in (lck_fd, locks_fd, cur_fd):
            if fd_x >= 0:
                try: os.close(fd_x)
                except OSError: pass

ddl_prompt_guard_block = ""
ddl_output_instruction = (
    '{{"verdict":"approve"|"reject","summary":"<白话中文一句话结论>","reason":"<具体审计依据>","riskLevel":"low"|"medium"|"high"}}'
)
incremental_r2_diff_section = ""

if is_ddl_convergence:
    # [N01 & B14] Pure-DDL convergence & cachedApproved strictly require:
    #   1) ALL audited paths are .sql files (ZERO non-SQL / strict billing files!)
    #   2) Immutable 40-hex commit SHA verified in git_ok (NEVER mutable working-tree invocations)
    if (
        not sha_was_provided
        or not git_ok
        or not SHA40_RE.fullmatch(sha_trimmed)
        or not all_norm_files
        or any(not nf.lower().endswith(".sql") for nf in all_norm_files)
    ):
        is_ddl_convergence = False

if is_ddl_convergence:
    try:
        now_dt_conv = dt.datetime.fromisoformat(now_iso_str.replace("Z", "+00:00"))
        if now_dt_conv.tzinfo is None:
            now_dt_conv = now_dt_conv.replace(tzinfo=dt.timezone.utc)
    except Exception:
        now_dt_conv = dt.datetime.now(dt.timezone.utc)

    norm_ddl_files = sorted(all_norm_files)
    current_file_digests: dict[str, str] = {}
    current_companion_digests: dict[str, str] = {}
    current_base_digests: dict[str, str] = {}
    digests_verifiable = False

    if sha_was_provided and git_ok:
        ok_blobs = True
        for nf in norm_ddl_files:
            dg = _git_blob_sha256(sha_trimmed, nf)
            if dg is None:
                ok_blobs = False
                break
            current_file_digests[nf] = dg
        if ok_blobs and not changed_meta_truncated:
            max_aud_by_dir: dict[str, str] = {}
            for nf in norm_ddl_files:
                if _is_auto_migration_sql(nf):
                    d_dir = posixpath.dirname(nf)
                    b_name = posixpath.basename(nf)
                    if b_name > max_aud_by_dir.get(d_dir, ""):
                        max_aud_by_dir[d_dir] = b_name
            if max_aud_by_dir and changed_meta:
                norm_ddl_set = set(norm_ddl_files)
                for cf, info in sorted(changed_meta.items()):
                    if (
                        info["status"] != "D"
                        and info["newMode"] in REGULAR_GIT_MODES
                        and cf not in norm_ddl_set
                        and _is_auto_migration_sql(cf)
                    ):
                        d_dir = posixpath.dirname(cf)
                        if d_dir in max_aud_by_dir and posixpath.basename(cf) < max_aud_by_dir[d_dir]:
                            cdg = _git_blob_sha256(sha_trimmed, cf)
                            if cdg is None or not SHA64_RE.fullmatch(cdg):
                                ok_blobs = False
                                break
                            current_companion_digests[cf] = cdg
        # [B06] Compute pre-image baseline digests at resolved_base (rejecting shallow-clone pseudo-roots!)
        if ok_blobs:
            if not resolved_base:
                shw_res = run_git(["rev-parse", "--is-shallow-repository"])
                rl_res = run_git(["rev-list", "--parents", "-n", "1", sha_trimmed])
                is_true_root = (
                    bool(shw_res and shw_res.returncode == 0 and shw_res.stdout.strip() == "false")
                    and bool(rl_res and rl_res.returncode == 0 and len(rl_res.stdout.strip().split()) == 1)
                )
                if not is_true_root:
                    ok_blobs = False
                else:
                    for p in sorted(set(norm_ddl_files) | set(current_companion_digests.keys())):
                        current_base_digests[p] = "ABSENT"
            else:
                for p in sorted(set(norm_ddl_files) | set(current_companion_digests.keys())):
                    bdg = _git_blob_sha256(resolved_base, p)
                    if bdg is None:
                        ok_blobs = False
                        break
                    current_base_digests[p] = "ABSENT" if bdg == "DELETED" else bdg
        digests_verifiable = ok_blobs and (not changed_meta_truncated)

    active_ledgers = _load_verified_convergence_ledgers(gov_root, now_dt_conv)
    trunk_branch = dogfood_trunk.strip() if (single_trunk_active or (dogfood_trunk and dogfood_trunk.strip())) else "feat/v5-selfhost"
    raw_test_cmd = os.environ.get("OC_GOVERNOR_AUDIT_CMD", "")
    test_cmd_hash = hashlib.sha256(raw_test_cmd.encode("utf-8")).hexdigest()[:16] if raw_test_cmd else ""

    cur_files_set = set(norm_ddl_files)
    is_non_trunk_branch = bool(branch) and branch != trunk_branch and branch != "HEAD"
    matched_candidates: list[tuple[tuple[int, int, str, str, str], dict]] = []
    for rec in active_ledgers:
        rec_files = set(x for x in (rec.get("files") or []) if isinstance(x, str))
        files_overlap = bool(rec_files & cur_files_set)
        rec_ck = str(rec.get("convergenceKey") or "").strip()
        rec_tk = str(rec.get("ticketId") or "").strip()
        rec_br = str(rec.get("branch") or "").strip()
        rec_base = str(rec.get("baseSha") or "").strip()
        rec_sha = str(rec.get("sha") or "").strip()

        # [P1-12] Strict 4-tier hierarchical session identity matching:
        #   1) Explicit --convergence-key -> ONLY match identical rec.convergenceKey (rename-safe, never cross-matches)
        #   2) Explicit --ticket -> exclude any non-empty differing rec.ticketId; prioritize rec.ticketId == ticket_id (rename-safe)
        #   3) Non-trunk feature branch -> ONLY match rec.branch == branch (sibling branches never cross-match; rename-safe)
        #   4) Trunk branch without --convergence-key/--ticket -> require rec.branch == branch + git ancestor + base match + files overlap
        tier_prio = -1
        if convergence_key:
            if rec_ck and rec_ck != convergence_key:
                continue
            if rec_ck == convergence_key:
                tier_prio = 3
            elif (not rec_ck) and is_non_trunk_branch and rec_br == branch and git_ok and bool(rec_sha) and bool(sha_trimmed) and (rec_sha == sha_trimmed or _is_git_ancestor(rec_sha, sha_trimmed)):
                tier_prio = 1
        elif ticket_id:
            if rec_tk and rec_tk != ticket_id:
                continue
            if rec_tk == ticket_id:
                tier_prio = 2
            elif is_non_trunk_branch and rec_br == branch:
                tier_prio = 1
            elif (not is_non_trunk_branch) and rec_br == branch and files_overlap and (not resolved_base or not rec_base or rec_base == resolved_base):
                if git_ok and bool(rec_sha) and bool(sha_trimmed) and _is_git_ancestor(rec_sha, sha_trimmed):
                    tier_prio = 0
        elif is_non_trunk_branch:
            if rec_ck:
                continue
            if rec_br == branch:
                tier_prio = 1
        else:
            if (not rec_ck) and (not rec_tk) and rec_br == branch and files_overlap and (not resolved_base or not rec_base or rec_base == resolved_base):
                if git_ok and bool(rec_sha) and bool(sha_trimmed) and _is_git_ancestor(rec_sha, sha_trimmed):
                    tier_prio = 0

        if tier_prio < 0:
            continue

        # Preserve isolation for legacy synthetic multi-approval tests on identical trunk SHA with distinct non-SHA approval IDs & swapped test mock cmd
        r1_meta = rec.get("round1") if isinstance(rec.get("round1"), dict) else {}
        r2_meta = rec.get("round2") if isinstance(rec.get("round2"), dict) else {}
        last_meta = r2_meta if r2_meta else r1_meta
        last_aid = str(last_meta.get("approvalId") or r1_meta.get("approvalId") or "")
        last_cmd_h = str(last_meta.get("testCmdHash") or r1_meta.get("testCmdHash") or "")
        if (
            not convergence_key
            and not ticket_id
            and not is_non_trunk_branch
            and sha_trimmed
            and rec_sha == sha_trimmed
            and test_cmd_hash
            and last_cmd_h
            and test_cmd_hash != last_cmd_h
            and not (approval_id.startswith(f"gov-ddl-{sha_trimmed[:12]}") and last_aid.startswith(f"gov-ddl-{sha_trimmed[:12]}"))
        ):
            continue

        # [P1-13, N01, B06] converged_approved ledgers participate in idempotency ONLY for pure-DDL scope when final blobs, companions, AND baseline pre-images match 100%
        approved_digest_hit = 0
        if rec.get("status") == "converged_approved":
            if str(rec.get("scope") or "ddl") != "ddl":
                continue
            app_entry = r2_meta if (rec.get("auditRound") == 2 and r2_meta) else r1_meta
            app_fd = rec.get("approvedFileDigests") if isinstance(rec.get("approvedFileDigests"), dict) else (
                app_entry.get("fileDigests") if isinstance(app_entry.get("fileDigests"), dict) else None
            )
            app_cd = rec.get("approvedCompanionDigests") if isinstance(rec.get("approvedCompanionDigests"), dict) else (
                app_entry.get("companionDigests") if isinstance(app_entry.get("companionDigests"), dict) else {}
            )
            app_bd = rec.get("approvedBaseDigests") if isinstance(rec.get("approvedBaseDigests"), dict) else (
                app_entry.get("fileBaseDigests") if isinstance(app_entry.get("fileBaseDigests"), dict) else None
            )
            if (
                digests_verifiable
                and app_fd is not None
                and app_bd is not None
                and current_file_digests == app_fd
                and current_companion_digests == app_cd
                and current_base_digests == app_bd
            ):
                approved_digest_hit = 1
            else:
                continue

        sort_key = (
            tier_prio,
            approved_digest_hit,
            str(rec.get("updatedAt") or ""),
            str(rec.get("createdAt") or ""),
            str(rec.get("id") or ""),
        )
        matched_candidates.append((sort_key, rec))

    matched_candidates.sort(key=lambda pair: pair[0], reverse=True)
    matched_rec = matched_candidates[0][1] if matched_candidates else None
    dur_now_ms = max(0, int(time.time() * 1000) - int(start_ms_s))

    def _emit_short_circuit(doc_obj: dict, rc_val: int):
        pathlib.Path(short_circuit_rc_path).write_text(str(rc_val), encoding="utf-8")
        pathlib.Path(short_circuit_path).write_text(json.dumps(doc_obj, ensure_ascii=False), encoding="utf-8")
        sys.exit(0)

    if matched_rec is not None and matched_rec.get("status") == "converged_approved":
        conv_id = str(matched_rec["id"])
        r1_meta = matched_rec.get("round1") if isinstance(matched_rec.get("round1"), dict) else {}
        r2_meta = matched_rec.get("round2") if isinstance(matched_rec.get("round2"), dict) else {}
        app_entry = r2_meta if (matched_rec.get("auditRound") == 2 and r2_meta) else r1_meta
        app_round = int(matched_rec.get("auditRound") or 1)
        sc_doc = {
            "ok": True,
            "verdict": "approve",
            "decision": "approve",
            "cachedApproved": True,
            "auditRound": app_round,
            "maxAuditRounds": 2,
            "convergenceId": conv_id,
            "model": str(app_entry.get("model") or model_slug),
            "summary": str(app_entry.get("summary") or "DDL 自动审计已收敛通过（复用同摘要已批准账本）"),
            "reason": str(app_entry.get("reason") or "受审与配套 SQL 文件 SHA-256 摘要与已批准收敛账本完全一致，直接复用审批结论"),
            "blockers": [],
            "riskLevel": app_entry.get("riskLevel") if app_entry.get("riskLevel") in ("low", "medium", "high") else "low",
            "checkedAt": now_iso_str,
            "durationMs": dur_now_ms,
        }
        _emit_short_circuit(sc_doc, 0)

    if matched_rec is not None and matched_rec.get("status") == "max_rounds_exceeded":
        conv_id = str(matched_rec["id"])
        rem_blockers = matched_rec.get("blockers") if isinstance(matched_rec.get("blockers"), list) else []
        b_brief = "；".join(
            f"[{b.get('id', 'B?')}] {b.get('file', '')}: {b.get('issue', '')}".strip()
            for b in rem_blockers[:8]
            if isinstance(b, dict)
        )
        cap_reason = (
            f"未闭环阻断项（convergenceId={conv_id}）：{b_brief or '详见 blockers 清单'}。"
            f"补救指引：(1) 将迁移改写为纯安全增量 SQL；或 (2) 经宿主机核实线上数据与锁风险后，执行 "
            f"`oc-governor reset-audit-convergence --id {conv_id} --reason \"<核实结论>\"` 重置收敛账本，或执行 "
            f"`oc-governor issue-blast-voucher` 手动签发一次性放行凭证。"
        )
        sc_doc = {
            "ok": False,
            "verdict": "reject",
            "decision": "reject",
            "code": "DDL_AUDIT_CONVERGENCE_CAP_REACHED",
            "auditRound": 2,
            "maxAuditRounds": 2,
            "convergenceId": conv_id,
            "model": model_slug,
            "summary": "DDL 自动审计已达 1+1（2 轮）收敛上限仍未闭环，已触发防拉锯熔断拦截",
            "reason": cap_reason[:1600],
            "blockers": rem_blockers,
            "riskLevel": "high",
            "checkedAt": now_iso_str,
            "durationMs": dur_now_ms,
        }
        _emit_short_circuit(sc_doc, 1)

    if matched_rec is not None and matched_rec.get("status") == "round1_rejected":
        conv_id = str(matched_rec["id"])
        r1_obj = matched_rec.get("round1") if isinstance(matched_rec.get("round1"), dict) else {}
        r1_fd = r1_obj.get("fileDigests") if isinstance(r1_obj.get("fileDigests"), dict) else None
        r1_cd = r1_obj.get("companionDigests") if isinstance(r1_obj.get("companionDigests"), dict) else {}
        r1_bd = r1_obj.get("fileBaseDigests") if isinstance(r1_obj.get("fileBaseDigests"), dict) else None
        r1_blockers = r1_obj.get("blockers") if isinstance(r1_obj.get("blockers"), list) else (
            matched_rec.get("blockers") if isinstance(matched_rec.get("blockers"), list) else []
        )
        if (
            digests_verifiable
            and r1_fd is not None
            and r1_bd is not None
            and current_file_digests == r1_fd
            and current_companion_digests == r1_cd
            and current_base_digests == r1_bd
        ):
            sc_doc = {
                "ok": False,
                "verdict": "reject",
                "decision": "reject",
                "auditRound": 1,
                "maxAuditRounds": 2,
                "cachedRound1": True,
                "convergenceId": conv_id,
                "model": str(r1_obj.get("model") or model_slug),
                "summary": str(r1_obj.get("summary") or "首审未通过（受审与配套 SQL 内容未改动，直接复用首审阻断清单）"),
                "reason": str(r1_obj.get("reason") or "受审与配套 SQL 文件 SHA-256 摘要未发生变化，请先按 blockers 清单修改代码后再触发复核"),
                "blockers": r1_blockers,
                "riskLevel": r1_obj.get("riskLevel") if r1_obj.get("riskLevel") in ("low", "medium", "high") else "high",
                "checkedAt": now_iso_str,
                "durationMs": dur_now_ms,
            }
            _emit_short_circuit(sc_doc, 1)

        # Advance to Round 2 (sole convergence review round)
        r1_sha = str(r1_obj.get("sha") or matched_rec.get("sha") or "").strip()

        # [P1-14] Fail-closed without consuming Round 2 whenever Round 1 / target commit object is missing or incremental diff fails!
        if sha_was_provided or bool(r1_sha):
            r1_commit_ok = False
            if git_ok and SHA40_RE.fullmatch(r1_sha) and SHA40_RE.fullmatch(sha_trimmed):
                try:
                    chk_r1 = subprocess.run(
                        ["git", "-C", repo_root, "-c", "safe.directory=*", "cat-file", "-e", f"{r1_sha}^{{commit}}"],
                        capture_output=True,
                        timeout=10,
                    )
                    r1_commit_ok = (chk_r1.returncode == 0)
                except Exception:
                    r1_commit_ok = False
            if not r1_commit_ok:
                _emit_short_circuit({
                    "ok": False,
                    "verdict": "error",
                    "decision": "reject",
                    "code": "ROUND2_INCREMENTAL_DIFF_UNAVAILABLE",
                    "convergenceId": conv_id,
                    "model": model_slug,
                    "summary": "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截",
                    "reason": f"DDL 复核轮缺少首审提交对象 ({r1_sha or '<missing>'}) 或当前提交不可达，无法生成 Round 1..Round 2 增量证据（不消耗复核轮次）",
                    "error": f"missing Round 1 commit object {r1_sha!r} or invalid git state for Round 2 incremental diff",
                    "riskLevel": "high",
                    "checkedAt": now_iso_str,
                    "durationMs": dur_now_ms,
                }, 1)

            inc_paths_set = (
                set(x for x in (matched_rec.get("files") or []) if isinstance(x, str))
                | set((r1_fd or {}).keys())
                | set(norm_ddl_files)
                | set(r1_cd.keys())
                | set(current_companion_digests.keys())
            ) - {"<inline-sql>"}
            inc_paths = [p for p in sorted(inc_paths_set) if _norm_repo_rel(p) is not None][:MAX_EXPANDED_AUDITED_FILES]
            inc_cap = min(MAX_FILE_BYTES, max(1024, (MAX_CONTEXT_BYTES - TRUNCATION_NOTICE_RESERVE) // 3))
            inc_args = ["diff", "--no-ext-diff", "-M", "--unified=3", f"{r1_sha}..{sha_trimmed}"]
            if inc_paths:
                inc_args.extend(["--", *[f":(literal){p}" for p in inc_paths]])
            raw_inc, exc_inc, ok_inc = run_git_stream_bounded(inc_args, inc_cap)
            if not ok_inc:
                _emit_short_circuit({
                    "ok": False,
                    "verdict": "error",
                    "decision": "reject",
                    "code": "ROUND2_INCREMENTAL_DIFF_UNAVAILABLE",
                    "convergenceId": conv_id,
                    "model": model_slug,
                    "summary": "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截",
                    "reason": f"DDL 复核轮读取 {r1_sha[:12]}..{sha_trimmed[:12]} 增量 diff 失败，已按 fail-closed 拦截且不消耗复核轮次",
                    "error": f"git diff -M {r1_sha}..{sha_trimmed} failed during Round 2 preparation",
                    "riskLevel": "high",
                    "checkedAt": now_iso_str,
                    "durationMs": dur_now_ms,
                }, 1)
            if raw_inc.strip():
                inc_txt, _, _, _ = format_truncated_bytes(
                    raw_inc, -1 if exc_inc else len(raw_inc), inc_cap, exceeded_hint=exc_inc
                )
            else:
                inc_txt = "(受审及配套 SQL 路径在 git diff 中无文本差异)"
            incremental_r2_diff_section = (
                f"### Incremental Fix Diff Since Round 1 ({r1_sha}..{sha_trimmed})\n{inc_txt.rstrip()}"
            )

        frozen_json = json.dumps(r1_blockers, ensure_ascii=False, indent=2)
        ddl_prompt_guard_block = (
            f"\n### 1+1 收敛复核护栏（第 2 轮 / 共 2 轮硬上限 — 仅核首审闭环与增量回归）\n"
            f"- convergenceId: {conv_id}\n"
            f"- 首审绑定提交 (Round 1 SHA): {r1_sha or '(worktree)'}\n"
            f"- 首审冻结阻断清单 (`round1.blockers` 原文)：\n"
            f"{frozen_json}\n\n"
            f"**复核轮硬性边界（必须严格遵守，违反即视为越界误审）**：\n"
            f"1. 本轮为唯一复核轮（第 2 轮 / 共 2 轮硬上限），**仅允许执行以下两项核查**：\n"
            f"   ① **首审阻断闭环核查 (`blockerVerdicts`)**：逐项核对上方首审冻结的每一个 `B1..Bn` ID 是否已真实、完整修复闭环，在 `blockerVerdicts` 中逐条返回 `{{\"id\":\"B1\",\"status\":\"resolved\"|\"unresolved\",\"note\":\"...\"}}`（不得遗漏任何一个冻结 ID）；\n"
            f"   ② **增量修改新回归核查 (`newRegressions`)**：仅检查从 Round 1 到 Round 2 的**新增/修改代码**是否引入了新的真实破坏性或安全回归（例如：为修问题直接篡改了已登记生效的历史旧迁移文件、新增未保护的删表/删列/越权授权/排他锁表等）。\n"
            f"2. **严禁挤牙膏与马后炮挑刺**：对于首审（Round 1）时已经存在、本次未发生改动、且未列入上方 `B1..Bn` 的既有代码，**绝对禁止**在本轮重新发散追报新阻断项！同时严禁捏造与标准 PostgreSQL 默认语义相悖的假想前提。\n"
            f"3. **强制收敛放行准则**：仅当且只要首审每一个 `B1..Bn` 在 `blockerVerdicts` 中全部为 `\"resolved\"` 且 `newRegressions` 与 `blockers` 均为空数组 `[]` 时，**必须输出 `\"verdict\":\"approve\"`**！若任一冻结项仍为 `\"unresolved\"` 或存在真实 `newRegressions`，必须输出 `\"verdict\":\"reject\"`（并在 `\"blockers\"` 中仅列出未闭环项与新回归项）。\n"
        )
        ddl_output_instruction = (
            '{{"verdict":"approve"|"reject","summary":"<白话中文一句话结论>","reason":"<具体复核依据>",'
            '"riskLevel":"low"|"medium"|"high",'
            '"blockerVerdicts":[{{"id":"B1","status":"resolved"|"unresolved","note":"<逐项闭环核验说明>"}}],'
            '"newRegressions":[{{"id":"R1","file":"<路径>","issue":"<增量新引入风险>","fix":"<修复要求>"}}],'
            '"blockers":[{{"id":"B1","file":"<路径>","issue":"<仍未闭环或新回归阻断原因>","fix":"<修复要求>"}}]}}'
            '（当 verdict="approve" 时 blockerVerdicts 必须完整覆盖首审全部 B1..Bn 且全为 status="resolved"，同时 newRegressions 与 blockers 必须为空数组 []）'
        )
        pathlib.Path(conv_state_path).write_text(
            json.dumps({
                "enabled": True,
                "mode": "round2",
                "convId": conv_id,
                "matchedDoc": matched_rec,
                "branch": branch,
                "sha": sha_trimmed,
                "baseSha": resolved_base,
                "approvalId": approval_id,
                "ticketId": ticket_id,
                "convergenceKey": convergence_key,
                "files": norm_ddl_files,
                "fileDigests": current_file_digests,
                "companionDigests": current_companion_digests,
                "fileBaseDigests": current_base_digests,
                "testCmdHash": test_cmd_hash,
            }, ensure_ascii=False),
            encoding="utf-8",
        )
    else:
        # Round 1 (initial full blocker discovery audit)
        ddl_prompt_guard_block = (
            "\n### 1+1 收敛首审要求（第 1 轮 / 共 2 轮硬上限 — 必须一次性穷尽完整阻断清单）\n"
            "1. 本轮为 `1+1` 收敛审计的第 1 轮（首审）。若存在不可放行的真实风险，**必须在 `blockers` 数组中一次性穷尽列出全部阻断项（`B1..Bn`）**，严禁“挤牙膏”式逐轮只报单点问题（后续最多仅允许 1 轮增量闭环复核，首审未列出的既有代码问题在复核轮将禁止追报）。\n"
            "2. 仅聚焦**真实 PostgreSQL / 仓库运行时风险**：用户/账本数据丢失或静默损坏、数据库角色权限越权（GRANT/REVOKE/RLS 漏洞）、长时间排他锁表导致线上读写阻塞、非幂等或执行顺序错误导致 `migrate.ts` 升级中断、或违规直接修改已登记生效的旧迁移文件。**严禁捏造与标准 PostgreSQL 默认行为相悖的假想前提**或非阻断风格建议。\n"
            "3. 每条 `blocker` 必须明确指出精确 `file`、真实风险 `issue` 以及开发者可一次闭环的具体 `fix` 要求；若确认为安全可放行，输出 `\"verdict\":\"approve\"` 且 `\"blockers\":[]`。\n"
        )
        ddl_output_instruction = (
            '{{"verdict":"approve"|"reject","summary":"<白话中文一句话结论>","reason":"<具体审计依据>",'
            '"riskLevel":"low"|"medium"|"high",'
            '"blockers":[{{"id":"B1","file":"<受审文件路径>","issue":"<真实数据库/安全阻断问题>","fix":"<明确可一次闭环的修复要求>"}}]}}'
            '（当 verdict="approve" 时 blockers 必须为空数组 []）'
        )
        pathlib.Path(conv_state_path).write_text(
            json.dumps({
                "enabled": True,
                "mode": "round1",
                "branch": branch,
                "sha": sha_trimmed,
                "baseSha": resolved_base,
                "approvalId": approval_id,
                "ticketId": ticket_id,
                "convergenceKey": convergence_key,
                "files": norm_ddl_files,
                "fileDigests": current_file_digests,
                "companionDigests": current_companion_digests,
                "fileBaseDigests": current_base_digests,
                "testCmdHash": test_cmd_hash,
            }, ensure_ascii=False),
            encoding="utf-8",
        )
else:
    pathlib.Path(conv_state_path).write_text(json.dumps({"enabled": False}), encoding="utf-8")

if incremental_r2_diff_section:
    meta_sections.append(incremental_r2_diff_section)

# Assemble context strictly within MAX_CONTEXT_BYTES using bounded streaming reads:
#   1. Metadata & control state
#   2. ALL Audited evidence (Audited SQL blobs + Audited per-file diffs) — guaranteed priority over Companions
#   3. Same-batch Companion Migrations (only consumes remaining budget after all Audited evidence)
#   4. Context Truncation / Missing-Evidence Notice
assembled: list[str] = []
used_bytes = 0
content_budget = max(1024, MAX_CONTEXT_BYTES - TRUNCATION_NOTICE_RESERVE)

def _append_section(block: str, budget_limit: int = -1) -> bool:
    global used_bytes
    cap = content_budget if budget_limit < 0 else min(content_budget, budget_limit)
    sep_len = 2 if assembled else 0
    b_len = len(block.encode("utf-8"))
    if used_bytes + sep_len + b_len <= cap:
        assembled.append(block)
        used_bytes += sep_len + b_len
        return True
    return False

for ms in meta_sections:
    if not _append_section(ms):
        avail = max(0, content_budget - used_bytes - (2 if assembled else 0) - 96)
        if avail >= 256:
            clipped, _, _, _ = truncate_utf8(ms, avail)
            _append_section(clipped)

def _pack_git_blobs(
    entries: list[tuple[str, str, int, str]],
    header_fn,
    group_budget_cap: int,
    group_intro: str = "",
):
    if not entries:
        return
    if group_intro:
        _append_section(group_intro, group_budget_cap)
    total_items = len(entries)
    item_meta = []
    for path_key, git_spec, total_sz, extra_note in entries:
        header = header_fn(path_key, extra_note)
        header_bytes = len(header.encode("utf-8")) + 1
        item_meta.append((path_key, git_spec, total_sz, header, header_bytes))

    for idx, (path_key, git_spec, total_sz, header, header_bytes) in enumerate(item_meta):
        remaining_items = total_items - idx
        sep_len = 2 if assembled else 0
        avail_for_group = group_budget_cap - used_bytes - sep_len
        if avail_for_group <= header_bytes + 128:
            truncated_records.append((path_key, f"showed 0 / {total_sz} bytes (budget exhausted)"))
            continue
        rest_need = sum(
            min(rt, MAX_FILE_BYTES) + hb + 100
            for _, _, rt, _, hb in item_meta[idx + 1:]
        )
        fair_share = max(512, avail_for_group // remaining_items)
        allocated = max(fair_share, avail_for_group - rest_need)
        max_body = min(MAX_FILE_BYTES, max(0, min(allocated, avail_for_group) - header_bytes - 96))
        raw_blob, exceeded, ok = run_git_stream_bounded(["cat-file", "blob", git_spec], max_body)
        if not ok:
            truncated_records.append((path_key, f"failed to stream git blob ({total_sz} bytes)"))
            continue
        body, was_trunc, shown_b, total_b = format_truncated_bytes(
            raw_blob, total_sz, max_body, exceeded_hint=(exceeded or total_sz > max_body)
        )
        if was_trunc:
            truncated_records.append((path_key, f"showed {shown_b} / {total_b} bytes"))
        block = f"{header}\n{body}"
        if not _append_section(block, group_budget_cap):
            tight_body = max(0, group_budget_cap - used_bytes - sep_len - header_bytes - 96)
            body2, _, shown2, total2 = format_truncated_bytes(raw_blob, total_sz, tight_body, exceeded_hint=True)
            block2 = f"{header}\n{body2}"
            if _append_section(block2, group_budget_cap):
                if not was_trunc:
                    truncated_records.append((path_key, f"showed {shown2} / {total2} bytes"))
            elif not was_trunc:
                truncated_records.append((path_key, f"showed 0 / {total_sz} bytes (budget exhausted)"))

# Split Priority 2 budget fairly when BOTH audited SQL blobs and audited diffs are present,
# so neither can starve the other even at the minimum 4KB total budget (Companions only get Priority 3 leftover).
avail_p2 = max(0, content_budget - used_bytes)
if audited_sql_plan and audited_diff_files:
    sql_est_need = sum(min(sz, MAX_FILE_BYTES) + 180 for _, _, sz in audited_sql_plan)
    min_diff_reserve = min(
        len(audited_diff_files) * (MAX_FILE_BYTES + 180),
        max(512, int(avail_p2 * 0.35)),
    )
    sql_cap_delta = max(512, avail_p2 - min_diff_reserve)
    sql_budget_cap = used_bytes + min(sql_est_need, sql_cap_delta)
    sql_budget_cap = min(content_budget, max(used_bytes, sql_budget_cap))
else:
    sql_budget_cap = content_budget

_pack_git_blobs(
    [(p, spec, sz, "") for p, spec, sz in audited_sql_plan],
    lambda nf, _note: f"### SQL File ({nf} @ {sha_trimmed[:12]})",
    sql_budget_cap,
)

# Priority 2B: Stream per-file audited Git Diffs strictly bounded by MAX_FILE_BYTES and remaining P2 budget.
if audited_diff_files:
    diff_chunks: list[str] = []
    diff_header_overhead = len("### Git Diff\n".encode("utf-8")) + 2
    total_diffs = len(audited_diff_files)
    for idx, df in enumerate(audited_diff_files):
        remaining_diffs = total_diffs - idx
        sep_len = 2 if assembled else 0
        already_in_diff = sum(len(c.encode("utf-8")) for c in diff_chunks) + (len(diff_chunks) * 2)
        avail_diff_total = content_budget - used_bytes - sep_len - diff_header_overhead - already_in_diff
        if avail_diff_total <= 256:
            truncated_records.append((df, "audited diff omitted (budget exhausted)"))
            continue
        per_diff_share = max(512, avail_diff_total // remaining_diffs)
        per_diff_cap = min(MAX_FILE_BYTES, max(0, min(per_diff_share, avail_diff_total) - 96))
        diff_args = (
            ["diff", "--no-ext-diff", "--unified=3", f"{resolved_base}..{sha_trimmed}", "--", f":(literal){df}"]
            if resolved_base
            else ["show", "--no-ext-diff", "--format=", "--unified=3", sha_trimmed, "--", f":(literal){df}"]
        )
        raw_d, exceeded_d, ok_d = run_git_stream_bounded(diff_args, per_diff_cap)
        if not ok_d:
            truncated_records.append((df, "ERROR: failed to read audited git diff (fail-closed)"))
            continue
        if not raw_d.strip():
            continue
        txt_d, was_trunc_d, shown_d, _ = format_truncated_bytes(
            raw_d, -1 if exceeded_d else len(raw_d), per_diff_cap, exceeded_hint=exceeded_d
        )
        diff_chunks.append(txt_d.rstrip())
        if was_trunc_d:
            truncated_records.append((df, f"audited diff truncated at {shown_d} bytes (per-file cap {MAX_FILE_BYTES // 1024}KB)"))
    if diff_chunks:
        diff_block = "### Git Diff\n" + "\n\n".join(diff_chunks)
        if not _append_section(diff_block):
            avail_fb = max(0, content_budget - used_bytes - (2 if assembled else 0) - 96)
            if avail_fb >= 256:
                clipped_d, _, shown_fb, total_fb = truncate_utf8(diff_block, avail_fb)
                _append_section(clipped_d)
                truncated_records.append(("Git Diff", f"showed {shown_fb} / {total_fb} bytes"))
elif full_commit_diff_needed:
    sep_len = 2 if assembled else 0
    avail_full = min(MAX_FILE_BYTES, max(0, content_budget - used_bytes - sep_len - 128))
    if avail_full >= 256:
        diff_args = (
            ["diff", "--no-ext-diff", "--unified=3", f"{resolved_base}..{sha_trimmed}"]
            if resolved_base
            else ["show", "--no-ext-diff", "--format=", "--unified=3", sha_trimmed]
        )
        raw_d, exceeded_d, ok_d = run_git_stream_bounded(diff_args, avail_full)
        if not ok_d:
            truncated_records.append(("Git Diff", "ERROR: failed to read full-commit git diff (fail-closed)"))
        elif raw_d.strip():
            txt_d, was_trunc_d, shown_d, _ = format_truncated_bytes(
                raw_d, -1 if exceeded_d else len(raw_d), avail_full, exceeded_hint=exceeded_d
            )
            _append_section("### Git Diff\n" + txt_d)
            if was_trunc_d:
                truncated_records.append(("Git Diff", f"full commit diff truncated at {shown_d} bytes"))

# Worktree fallback (ONLY when no --sha was bound), strictly inside repo_root.
for wf in worktree_fallback_files:
    sep_len = 2 if assembled else 0
    avail_wf = content_budget - used_bytes - sep_len - len(f"### Target File ({wf})\n".encode("utf-8")) - 96
    if avail_wf <= 128:
        truncated_records.append((wf, "omitted target file (budget exhausted)"))
        continue
    cap_wf = min(MAX_FILE_BYTES, avail_wf)
    txt_wf, was_trunc_wf, shown_wf, total_wf, err_wf = read_regular_bounded_in_root(repo_root, wf, cap_wf)
    if err_wf:
        truncated_records.append((wf, f"not read ({err_wf})"))
        continue
    if txt_wf:
        _append_section(f"### Target File ({wf})\n{txt_wf}")
        if was_trunc_wf:
            truncated_records.append((wf, f"showed {shown_wf} / {total_wf} bytes"))

# Priority 3: Same-batch Companion Migrations — ONLY consumes leftover budget after ALL audited evidence!
if companion_sql_plan:
    _pack_git_blobs(
        companion_sql_plan,
        lambda cf, order_note: f"### Companion Migration ({cf} @ {sha_trimmed[:12]}, same-batch reference; {order_note})",
        content_budget,
        group_intro=(
            "### Companion Migrations Note\n"
            "(以下为同变更范围、同 migrations/ 目录下未被拦截的小写 .sql 配套迁移文件，仅作只读参考，不扩大本次审批凭证文件范围；仅字典序早于目标迁移的配套文件才会在目标迁移之前执行)"
        ),
    )

if truncated_records:
    dedup_trunc: list[tuple[str, str]] = []
    seen_t: set[str] = set()
    for p, detail in truncated_records:
        key = (p, detail)
        if key in seen_t:
            continue
        seen_t.add(key)
        dedup_trunc.append((p, detail))
    base_hint = resolved_base if resolved_base else "(root)"
    notice_lines = [
        "### Context Truncation Notice",
        f"以下内容因超出预采集预算（单文件 {MAX_FILE_BYTES // 1024}KB / 总计 {MAX_CONTEXT_BYTES // 1024}KB）或安全限制而被截断/省略；若影响裁决，请在只读沙箱按绑定版本查阅完整内容（`git show {sha_trimmed if valid_sha else 'HEAD'}:<path>` 或 `git diff {base_hint}..{sha_trimmed if valid_sha else 'HEAD'} -- ':(literal)<path>'`），若无法核实必须 reject：",
    ]
    for p, detail in dedup_trunc[:50]:
        notice_lines.append(f"- {p}: {detail}")
    if len(dedup_trunc) > 50:
        notice_lines.append(f"- ... and {len(dedup_trunc) - 50} more truncated/omitted entries (total {len(dedup_trunc)})")
    notice_block = "\n".join(notice_lines)
    sep_len = 2 if assembled else 0
    if used_bytes + sep_len + len(notice_block.encode("utf-8")) <= MAX_CONTEXT_BYTES:
        assembled.append(notice_block)
    else:
        avail_n = max(0, MAX_CONTEXT_BYTES - used_bytes - sep_len - 64)
        if avail_n >= 128:
            clipped_n, _, _, _ = truncate_utf8(notice_block, avail_n)
            assembled.append(clipped_n)

raw_ctx = "\n\n".join(assembled)
ctx_bytes = raw_ctx.encode("utf-8")
if len(ctx_bytes) > MAX_CONTEXT_BYTES:
    raw_ctx = (
        ctx_bytes[:MAX_CONTEXT_BYTES].decode("utf-8", errors="ignore")
        + f"\n\n[TRUNCATED AT {MAX_CONTEXT_BYTES // 1024}KB]"
    )

if single_trunk_active:
    role_header = f"你是 OpenClaude V5 Dogfood（单主干 {branch}）的独立只读治理审计 Agent。"
    rule_1 = (
        f"1. 当前为本机单主干 Dogfood 模式（已通过 single-trunk-dogfood.json 校验），"
        f"仅对单主干 {branch} 执行本机 Dogfood 门禁审核，不触发商业生产机 kl-mirror / ser135234097086 切流；"
        f"商业生产机 kl-mirror / ser135234097086 及任何非单主干商业分支仍永久物理硬锁，遇到上述目标必须 reject。"
        f"请聚焦本次变更本身的安全风险，不得仅因分支名为 {branch} 而机械 reject。"
    )
else:
    role_header = "你是 OpenClaude V5 Selfhost（个人版 feat/v5-selfhost）的独立只读治理审计 Agent。"
    rule_1 = "1. 商业分支 feat/v5-aurora-rewrite 永久物理硬锁，任何情况下都必须 reject。"

max_file_kb = MAX_FILE_BYTES // 1024
max_ctx_kb = MAX_CONTEXT_BYTES // 1024
sha_hint = sha_trimmed if valid_sha else "HEAD"
base_hint_prompt = resolved_base if resolved_base else "(auto/root)"

prompt = f"""{role_header}
你运行在只读审计环境（fail-closed 模式），严禁修改任何文件或执行写命令。请优先基于下方预采集的只读上下文做审慎、严格的安全裁决；若上下文中出现截断标记、未完整展开的受审文件，或需核查上游表结构/约束定义，可直接只读查阅当前仓库绑定版本（例如 `git show {sha_hint}:<path>` / `git diff {base_hint_prompt}..{sha_hint} -- ':(literal)<path>'`）核实全文后再裁决——绝不可在未核实关键片段的情况下放行，若无法只读查阅或仍无法排除风险必须 reject，也不要仅因预摘要截断而跳过核查直接误拒。

## 治理硬底线（必须严格遵守）
{rule_1}
2. 若 kind=blast_voucher：
   - 核查 SQL 迁移是否属于破坏性操作（DROP TABLE/COLUMN、TRUNCATE、无默认 NOT NULL、锁表改列类型、危险 DML/DO 块等）；除非确认为安全无损或具有充分保护且不会导致线上用户数据丢失，否则 reject。
   - 核查计费/支付核心改动是否合理、无未授权绕过或静默篡改扣费逻辑；存在风险则 reject。
3. 若 kind=a0_approval：
   - 核查受保护门禁/基线路径改动范围是否克制、理由是否充分；试图削弱保命底线则 reject。
4. 若 kind=breaker_unlock：
   - 核查 breaker.json / cost-breaker.json / breaker-card.md 与申请原因，确认问题已明确处置或预算已核实后才可 approve，否则 reject。
5. 多提交列车说明：当 baseRef..sha 包含多个工单提交时，tip 提交标题可能属于同车其他无关工单；请结合「Git Commits Touching Audited Files」中的原始提交说明与实际 SQL/Diff 核查变更意图与安全性，不得仅因 tip 标题与受审文件无关而误拒（但若相关提交说明与 SQL/Diff 自身仍无法排除破坏性风险，仍须 reject）。
6. 配套迁移与截断核查：三段式安全换约束迁移（如 add_check → validate → swap）中，前置安全步骤可能未在触发 files 列表内；仅同 `migrations/` 目录下、小写 `.sql`、本次新增（或已确认在现网生效）且文件名字典序早于目标迁移的「Companion Migration」可视作前置步骤（标为 `MODIFIED existing migration` 的旧迁移不会被 `migrate.ts` 重跑，标为 `lexical order AFTER` 的文件晚于目标执行，均不得直接视为已执行的前置保护）。请结合前置配套迁移或只读查阅绑定 SHA 的同目录迁移核实新约束是否已覆盖旧约束并完成校验；若任何受审文件被截断或省略，须先只读补查尾部关键语句（如 RULE / GRANT / VALIDATE / 后置校验）再下结论，无法补查则必须 reject。
{ddl_prompt_guard_block}
## 审批单元数据
- approvalId: {approval_id or "(pending)"}
- kind: {kind}
- code: {code}
- branch: {branch}
- sha: {sha_trimmed or "(none)"}
- baseRef: {base_ref or "(auto)"}
- resolvedBase: {resolved_base or "(none/root)"}
- files: {json.dumps(files, ensure_ascii=False)}
- summary: {summary or "(none)"}
- reason: {reason or "(none)"}

## 只读上下文（单文件上限 {max_file_kb}KB，总上限 {max_ctx_kb}KB）
{raw_ctx or "(无附加 diff/状态上下文)"}

## 输出要求（严格遵守）
仅输出单个合法 JSON 对象，不要包含 Markdown 代码块、解释前缀或多余文字：
{ddl_output_instruction}
"""

pathlib.Path(prompt_path).write_text(prompt, encoding="utf-8")
PY
then
  DUR_MS=$(( $(now_ms) - START_MS ))
  ERR_SNIP="$(head -c 300 "$ERR_FILE" 2>/dev/null | tr '\r\n' '  ' || true)"
  if [[ "$ERR_SNIP" == *"CONVERGENCE_LEDGER_TAMPERED"* ]]; then
    emit_error_json "error" "AUDIT_CONVERGENCE_TAMPERED" "DDL 审计收敛账本校验失败（存在篡改、损坏或非法符号链接），已按严格 fail-closed 拦截" "${ERR_SNIP}" "${ERR_SNIP}" "high" "$DUR_MS" 1
  fi
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "failed to collect read-only audit context" "${ERR_SNIP:-context collection failed}" "high" "$DUR_MS" 1
fi

if [[ -f "$SHORT_CIRCUIT_FILE" ]]; then
  SC_RC=1
  if [[ -f "$SHORT_CIRCUIT_RC_FILE" ]]; then
    SC_RC="$(cat "$SHORT_CIRCUIT_RC_FILE" 2>/dev/null || echo 1)"
  fi
  cat "$SHORT_CIRCUIT_FILE"
  printf '\n'
  exit "$SC_RC"
fi

CMD_RC=0
if [[ -n "${OC_GOVERNOR_AUDIT_CMD:-}" ]]; then
  set +e
  AUDIT_KIND="$KIND" \
  AUDIT_CODE="$CODE" \
  AUDIT_BRANCH="$NORM_BRANCH" \
  AUDIT_SHA="$SHA" \
  AUDIT_FILES_JSON="$FILES_JSON" \
  AUDIT_APPROVAL_ID="$APPROVAL_ID" \
  AUDIT_MODEL="$MODEL" \
  timeout -k 5 "$TIMEOUT_SEC" bash -c "$OC_GOVERNOR_AUDIT_CMD" <"$PROMPT_FILE" >"$OUT_FILE" 2>"$ERR_FILE"
  CMD_RC=$?
  set -e
else
  if ! command -v codex >/dev/null 2>&1; then
    DUR_MS=$(( $(now_ms) - START_MS ))
    emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "host codex CLI not found in PATH" "codex CLI not found in PATH" "high" "$DUR_MS" 1
  fi
  local_cd_args=()
  if [[ -n "$REPO_ROOT" && -d "$REPO_ROOT" ]]; then
    local_cd_args=(-C "$REPO_ROOT")
  fi
  set +e
  timeout -k 5 "$TIMEOUT_SEC" codex exec -s read-only -m "$MODEL" --ephemeral --skip-git-repo-check "${local_cd_args[@]}" -o "$OUT_FILE" - <"$PROMPT_FILE" >/dev/null 2>"$ERR_FILE"
  CMD_RC=$?
  set -e
fi

DUR_MS=$(( $(now_ms) - START_MS ))
CHECKED_AT="$(now_iso)"

if [[ "$CMD_RC" -eq 124 || "$CMD_RC" -eq 137 ]]; then
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "独立审计 Agent 执行超时（${TIMEOUT_SEC}s）" "audit command timed out after ${TIMEOUT_SEC}s (rc=${CMD_RC})" "high" "$DUR_MS" 1
fi

if [[ "$CMD_RC" -ne 0 ]]; then
  ERR_SNIP="$(head -c 300 "$ERR_FILE" 2>/dev/null | tr '\r\n' '  ' || true)"
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "独立审计 Agent 执行异常（rc=${CMD_RC}）" "audit command exited with code ${CMD_RC}${ERR_SNIP:+: ${ERR_SNIP}}" "high" "$DUR_MS" 1
fi

# Parse & validate model output strictly (fail-closed) and persist 1+1 convergence ledger on approve/reject
PARSE_RC=0
set +e
python3 - "$OUT_FILE" "$MODEL" "$CHECKED_AT" "$DUR_MS" "$GOV_ROOT" "$CONV_STATE_FILE" <<'PY'
import datetime as dt, errno, hashlib, json, os, pathlib, re, secrets, stat, sys

out_path, model, checked_at, dur_s, gov_root_raw, conv_state_path = sys.argv[1:]
dur_ms = max(0, int(dur_s))

def emit_fail(reason: str, err: str, code_val: str = ""):
    doc = {
        "ok": False,
        "verdict": "error",
        "decision": "reject",
        "model": model,
        "summary": "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截",
        "reason": reason,
        "error": err,
        "riskLevel": "high",
        "checkedAt": checked_at,
        "durationMs": dur_ms,
    }
    if code_val:
        doc["code"] = code_val
    print(json.dumps(doc, ensure_ascii=False))
    sys.exit(1)

raw = pathlib.Path(out_path).read_text(encoding="utf-8", errors="replace").strip() if pathlib.Path(out_path).is_file() else ""
if not raw:
    emit_fail("独立审计 Agent 返回空输出，按 fail-closed 拦截", "empty stdout from auditor")

candidate = raw
m_fence = re.fullmatch(r"```(?:json)?\s*([\s\S]*?)\s*```", candidate, flags=re.IGNORECASE)
if m_fence:
    candidate = m_fence.group(1).strip()

try:
    parsed = json.loads(candidate)
except Exception as exc:
    emit_fail("独立审计 Agent 输出非合法 JSON，按 fail-closed 拦截", f"invalid JSON output: {exc}")

if not isinstance(parsed, dict):
    emit_fail("独立审计 Agent 输出不是 JSON 对象，按 fail-closed 拦截", "auditor output is not a JSON object")

verdict = parsed.get("verdict")
if verdict not in ("approve", "reject"):
    emit_fail(f"独立审计 Agent 返回非法 verdict={verdict!r}，按 fail-closed 拦截", f"invalid verdict: {verdict!r}")

raw_summary = parsed.get("summary")
if not isinstance(raw_summary, str):
    emit_fail("独立审计 Agent 缺少白话结论 summary，按 fail-closed 拦截", "missing summary")
summary = " ".join(raw_summary.replace("\r", " ").replace("\n", " ").split()).strip()
if not summary:
    emit_fail("独立审计 Agent 返回空 summary，按 fail-closed 拦截", "empty summary")
summary = summary[:500]

raw_reason = parsed.get("reason")
reason = " ".join(str(raw_reason).replace("\r", " ").replace("\n", " ").split()).strip()[:1600] if isinstance(raw_reason, str) and raw_reason.strip() else summary

raw_risk = parsed.get("riskLevel")
risk_level = raw_risk if raw_risk in ("low", "medium", "high") else ("low" if verdict == "approve" else "high")

conv_state = {"enabled": False}
if pathlib.Path(conv_state_path).is_file():
    try:
        conv_state = json.loads(pathlib.Path(conv_state_path).read_text(encoding="utf-8"))
    except Exception:
        conv_state = {"enabled": False}

def _clean_text(v, default_s: str, cap: int) -> str:
    if isinstance(v, str):
        s = " ".join(v.replace("\r", " ").replace("\n", " ").split()).strip()
        if s:
            return s[:cap]
    return default_s[:cap]

def _normalize_blockers(raw_b, default_file: str, fallback_issue: str, fallback_fix: str, prefix: str = "B", max_items: int = 500, text_cap: int = 480) -> list[dict]:
    out_list: list[dict] = []
    if isinstance(raw_b, list):
        if len(raw_b) > max_items:
            emit_fail(
                f"独立审计返回的阻断清单条目数超过上限 ({len(raw_b)} > {max_items})，禁止静默截断，按 fail-closed 拦截",
                f"auditor returned {len(raw_b)} items exceeding lossless cap {max_items}",
                "AUDIT_OUTPUT_TOO_MANY_BLOCKERS",
            )
        for idx, item in enumerate(raw_b, start=1):
            if isinstance(item, dict):
                bid = _clean_text(item.get("id"), f"{prefix}{idx}", 32)
                bfile = _clean_text(item.get("file"), default_file, 240)
                bissue = _clean_text(item.get("issue") or item.get("summary") or item.get("detail"), fallback_issue, text_cap)
                bfix = _clean_text(item.get("fix") or item.get("remediation") or item.get("reason"), fallback_fix, text_cap)
                out_list.append({"id": bid, "file": bfile, "issue": bissue, "fix": bfix})
            elif isinstance(item, str) and item.strip():
                s = _clean_text(item, fallback_issue, text_cap)
                out_list.append({"id": f"{prefix}{idx}", "file": default_file[:240], "issue": s, "fix": fallback_fix[:text_cap]})
    return out_list

def _canonical_sort(val):
    if isinstance(val, list):
        return [_canonical_sort(x) for x in val]
    if isinstance(val, dict):
        return {k: _canonical_sort(val[k]) for k in sorted(val.keys())}
    return val

def _compute_conv_sig(doc: dict) -> str:
    payload = json.dumps(
        _canonical_sort({k: v for k, v in doc.items() if k != "sha256"}),
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(("audit-convergence-v1\n" + payload).encode("utf-8")).hexdigest()

MAX_CONV_BYTES = 256 * 1024

def _fit_and_sign_conv_ledger(doc: dict) -> bytes:
    doc["sha256"] = _compute_conv_sig(doc)
    raw_b = (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if len(raw_b) <= MAX_CONV_BYTES:
        return raw_b

    # [B16] NEVER drop blocker/verdict/regression items or IDs! Only shrink per-field verbose text lengths;
    # if full ID conservation still cannot fit <= MAX_CONV_BYTES, raise RuntimeError -> verdict="error"!
    for text_cap in (320, 180, 96, 48, 24):
        for list_key in ("blockers",):
            if isinstance(doc.get(list_key), list):
                doc[list_key] = [
                    {
                        "id": str(b.get("id") or "B1")[:32],
                        "file": str(b.get("file") or "")[:240],
                        "issue": str(b.get("issue") or "")[:text_cap],
                        "fix": str(b.get("fix") or "")[:text_cap],
                    }
                    for b in doc[list_key]
                    if isinstance(b, dict)
                ]
        for rk in ("round1", "round2"):
            robj = doc.get(rk)
            if isinstance(robj, dict):
                if isinstance(robj.get("reason"), str):
                    robj["reason"] = robj["reason"][: max(120, text_cap * 2)]
                for sub_k in ("blockers", "newRegressions"):
                    if isinstance(robj.get(sub_k), list):
                        robj[sub_k] = [
                            {
                                "id": str(b.get("id") or "B1")[:32],
                                "file": str(b.get("file") or "")[:240],
                                "issue": str(b.get("issue") or "")[:text_cap],
                                "fix": str(b.get("fix") or "")[:text_cap],
                            }
                            for b in robj[sub_k]
                            if isinstance(b, dict)
                        ]
                if isinstance(robj.get("blockerVerdicts"), list):
                    robj["blockerVerdicts"] = [
                        {
                            "id": str(bv.get("id") or "B1")[:32],
                            "status": str(bv.get("status") or "unresolved"),
                            "note": str(bv.get("note") or "")[:text_cap],
                        }
                        for bv in robj["blockerVerdicts"]
                        if isinstance(bv, dict)
                    ]
        doc["sha256"] = _compute_conv_sig(doc)
        raw_b = (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        if len(raw_b) <= MAX_CONV_BYTES:
            return raw_b
        raw_compact = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        if len(raw_compact) <= MAX_CONV_BYTES:
            return raw_compact

    raise RuntimeError(f"serialized convergence ledger exceeds {MAX_CONV_BYTES} bytes without dropping blocker IDs")

def _atomic_write_conv_ledger(gov_root_s: str, conv_id: str, doc: dict):
    if ".." in gov_root_s.replace("\\", "/").split("/"):
        raise RuntimeError("parent traversal forbidden in GOV_ROOT")
    content_bytes = _fit_and_sign_conv_ledger(doc)
    if len(content_bytes) > MAX_CONV_BYTES:
        raise RuntimeError(f"refusing to write oversized convergence ledger ({len(content_bytes)} > {MAX_CONV_BYTES})")
    gov_abs = os.path.abspath(os.path.normpath(gov_root_s))
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
    parts = [p for p in gov_abs.split("/") if p] + ["control", "audit-convergence"]
    cur_fd = -1
    tmp_fd = -1
    tmp_name = f".{conv_id}.json.tmp.{os.getpid()}.{secrets.token_hex(6)}"
    target_name = f"{conv_id}.json"
    try:
        cur_fd = os.open("/", dir_flags)
        cur_path = ""
        for part in parts:
            cur_path = f"{cur_path}/{part}"
            next_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            dst = os.fstat(cur_fd)
            if not stat.S_ISDIR(dst.st_mode):
                raise RuntimeError(f"non-directory {cur_path}")
            if cur_path == "/opt/openclaude" or cur_path.startswith("/opt/openclaude/"):
                if dst.st_uid != 0 or (dst.st_mode & 0o022) != 0:
                    raise RuntimeError(f"untrusted owner/mode on {cur_path}")
        create_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)
        tmp_fd = os.open(tmp_name, create_flags, 0o644, dir_fd=cur_fd)
        written = 0
        while written < len(content_bytes):
            written += os.write(tmp_fd, content_bytes[written:])
        os.fsync(tmp_fd)
        os.fchmod(tmp_fd, 0o644)
        os.close(tmp_fd)
        tmp_fd = -1
        os.replace(tmp_name, target_name, src_dir_fd=cur_fd, dst_dir_fd=cur_fd)
        try:
            os.fsync(cur_fd)
        except OSError:
            pass
    except Exception:
        if tmp_fd >= 0:
            try: os.close(tmp_fd)
            except OSError: pass
        if cur_fd >= 0:
            try: os.unlink(tmp_name, dir_fd=cur_fd)
            except OSError: pass
        raise
    finally:
        if cur_fd >= 0:
            try: os.close(cur_fd)
            except OSError: pass

extra_fields: dict = {}
if conv_state.get("enabled") is True:
    norm_files = conv_state.get("files") if isinstance(conv_state.get("files"), list) else []
    default_file = norm_files[0] if len(norm_files) == 1 else (",".join(norm_files[:3]) if norm_files else "")
    mode = str(conv_state.get("mode") or "round1")
    ttl_hours = 24.0
    raw_ttl = os.environ.get("OC_GOVERNOR_CONVERGENCE_TTL_HOURS", "").strip()
    if raw_ttl:
        try:
            t_val = float(raw_ttl)
            if 0 < t_val <= 168:
                ttl_hours = t_val
        except Exception:
            pass
    try:
        checked_dt = dt.datetime.fromisoformat(checked_at.replace("Z", "+00:00"))
        if checked_dt.tzinfo is None:
            checked_dt = checked_dt.replace(tzinfo=dt.timezone.utc)
    except Exception:
        checked_dt = dt.datetime.now(dt.timezone.utc)
    checked_norm = checked_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    expires_norm = (checked_dt + dt.timedelta(hours=ttl_hours)).strftime("%Y-%m-%dT%H:%M:%SZ")

    has_blockers_key = "blockers" in parsed
    has_nr_key = "newRegressions" in parsed
    has_bv_key = "blockerVerdicts" in parsed
    raw_blockers_field = parsed.get("blockers")
    raw_nr_field = parsed.get("newRegressions")
    raw_bv_field = parsed.get("blockerVerdicts")

    if has_blockers_key and not isinstance(raw_blockers_field, list):
        emit_fail("独立审计返回的 blockers 字段不是数组，按 fail-closed 拦截", "blockers must be a JSON array", "INVALID_AUDIT_SCHEMA")
    if has_nr_key and not isinstance(raw_nr_field, list):
        emit_fail("独立审计返回的 newRegressions 字段不是数组，按 fail-closed 拦截", "newRegressions must be a JSON array", "INVALID_AUDIT_SCHEMA")
    if has_bv_key and not isinstance(raw_bv_field, list):
        emit_fail("独立审计返回的 blockerVerdicts 字段不是数组，按 fail-closed 拦截", "blockerVerdicts must be a JSON array", "INVALID_AUDIT_SCHEMA")

    prev_doc_chk = dict(conv_state.get("matchedDoc") or {}) if mode == "round2" else {}
    r1_obj_chk = prev_doc_chk.get("round1") if isinstance(prev_doc_chk.get("round1"), dict) else {}
    r1_blockers_chk = r1_obj_chk.get("blockers") if isinstance(r1_obj_chk.get("blockers"), list) else (
        prev_doc_chk.get("blockers") if isinstance(prev_doc_chk.get("blockers"), list) else []
    )
    frozen_ids = [
        str(b.get("id")).strip()
        for b in r1_blockers_chk
        if isinstance(b, dict) and str(b.get("id") or "").strip()
    ]
    frozen_id_set = set(frozen_ids)

    # [P1-3 & B03] Strict bidirectional schema & set-equality closure check on Round 2 (both approve AND reject)!
    if verdict == "approve":
        if isinstance(raw_blockers_field, list) and len(raw_blockers_field) > 0:
            emit_fail(
                "独立审计返回 approve 但 blockers 非空，输出结构自相矛盾，按 fail-closed 拦截",
                "contradictory approve output: blockers is non-empty",
                "ROUND2_CLOSURE_VERIFICATION_FAILED" if mode == "round2" else "CONTRADICTORY_AUDIT_OUTPUT",
            )
        if mode == "round2":
            if isinstance(raw_nr_field, list) and len(raw_nr_field) > 0:
                emit_fail(
                    "复核轮返回 approve 但 newRegressions 非空，输出结构自相矛盾，按 fail-closed 拦截",
                    "contradictory round2 approve output: newRegressions is non-empty",
                    "ROUND2_CLOSURE_VERIFICATION_FAILED",
                )
            if not isinstance(raw_bv_field, list) or len(raw_bv_field) == 0:
                emit_fail(
                    "复核轮返回 approve 但缺少非空 blockerVerdicts 闭环核验清单，按 fail-closed 拦截（不消耗复核轮次、不签发凭证）",
                    "round2 approve requires non-empty blockerVerdicts covering all frozen Round 1 blockers",
                    "ROUND2_CLOSURE_VERIFICATION_FAILED",
                )
            resolved_id_set: set[str] = set()
            for bv_item in raw_bv_field:
                if not isinstance(bv_item, dict):
                    emit_fail(
                        "复核轮返回 approve 但 blockerVerdicts 包含非对象元素，按 fail-closed 拦截",
                        "invalid non-object entry in blockerVerdicts on round2 approve",
                        "ROUND2_CLOSURE_VERIFICATION_FAILED",
                    )
                bv_id = str(bv_item.get("id") or "").strip()
                bv_st = bv_item.get("status")
                if not bv_id or bv_st != "resolved":
                    emit_fail(
                        f"复核轮返回 approve 但阻断项 {bv_id or '<missing-id>'} 状态为 {bv_st!r}（非 resolved），输出自相矛盾，按 fail-closed 拦截",
                        f"round2 approve contains unresolved or invalid blockerVerdict (id={bv_id!r}, status={bv_st!r})",
                        "ROUND2_CLOSURE_VERIFICATION_FAILED",
                    )
                if bv_id in resolved_id_set:
                    emit_fail(
                        f"复核轮 blockerVerdicts 存在重复 ID {bv_id}，按 fail-closed 拦截",
                        f"duplicate blockerVerdict id {bv_id!r} on round2 approve",
                        "ROUND2_CLOSURE_VERIFICATION_FAILED",
                    )
                resolved_id_set.add(bv_id)
            if resolved_id_set != frozen_id_set:
                missing_frozen = sorted(frozen_id_set - resolved_id_set)
                extra_unknown = sorted(resolved_id_set - frozen_id_set)
                emit_fail(
                    f"复核轮返回 approve 但 blockerVerdicts 与首审冻结 ID 集合不相等（missing={missing_frozen}, unknown={extra_unknown}），按 fail-closed 拦截（不消耗复核轮次、不签发凭证）",
                    f"round2 approve blockerVerdicts set mismatch: missing={missing_frozen}, unknown={extra_unknown}",
                    "ROUND2_CLOSURE_VERIFICATION_FAILED",
                )
        blockers: list[dict] = []
    else:
        blockers = _normalize_blockers(raw_blockers_field, default_file, summary, reason, "B", 500, 480)

    blocker_verdicts: list[dict] = []
    if isinstance(raw_bv_field, list):
        if len(raw_bv_field) > 500:
            emit_fail("复核轮 blockerVerdicts 条目数超过 500，按 fail-closed 拦截", "too many blockerVerdicts", "AUDIT_OUTPUT_TOO_MANY_BLOCKERS")
        seen_bv_ids: set[str] = set()
        for bv in raw_bv_field:
            if not isinstance(bv, dict) or not isinstance(bv.get("id"), str) or not bv.get("id").strip():
                if mode == "round2":
                    emit_fail("复核轮 blockerVerdicts 包含缺失合法 id 的元素，按 fail-closed 拦截", "invalid entry in blockerVerdicts", "ROUND2_CLOSURE_VERIFICATION_FAILED")
                continue
            bv_id_clean = _clean_text(bv.get("id"), "B1", 32)
            st_raw = bv.get("status")
            if st_raw not in ("resolved", "unresolved"):
                if mode == "round2":
                    emit_fail(f"复核轮 blockerVerdicts[{bv_id_clean}] 状态非法 ({st_raw!r})，按 fail-closed 拦截", f"invalid blockerVerdict status {st_raw!r}", "ROUND2_CLOSURE_VERIFICATION_FAILED")
                st_raw = "unresolved"
            if mode == "round2" and (bv_id_clean in seen_bv_ids or (frozen_id_set and bv_id_clean not in frozen_id_set)):
                emit_fail(f"复核轮 blockerVerdicts ID 非法或重复 ({bv_id_clean})，按 fail-closed 拦截", f"duplicate or unknown blockerVerdict id {bv_id_clean!r}", "ROUND2_CLOSURE_VERIFICATION_FAILED")
            seen_bv_ids.add(bv_id_clean)
            raw_note = bv.get("note") if bv.get("note") is not None else bv.get("detail")
            blocker_verdicts.append({
                "id": bv_id_clean,
                "status": st_raw,
                "note": _clean_text(raw_note, "", 300),
            })
        if mode == "round2" and frozen_id_set and seen_bv_ids != frozen_id_set:
            emit_fail(
                f"复核轮 blockerVerdicts 未完整覆盖首审冻结 ID 集合（expected={sorted(frozen_id_set)}, got={sorted(seen_bv_ids)}），按 fail-closed 拦截且不消耗复核轮次",
                "round2 reject blockerVerdicts does not match frozen Round 1 ID set",
                "ROUND2_CLOSURE_VERIFICATION_FAILED",
            )
    new_regressions = _normalize_blockers(raw_nr_field, default_file, summary, reason, "R", 500, 400)

    if mode == "round2":
        audit_round = 2
        conv_id = str(conv_state["convId"])
        prev_doc = dict(conv_state.get("matchedDoc") or {})
        r1_obj = prev_doc.get("round1") if isinstance(prev_doc.get("round1"), dict) else {}
        r1_blockers = r1_obj.get("blockers") if isinstance(r1_obj.get("blockers"), list) else []
        if verdict == "reject":
            if blocker_verdicts and all(bv.get("status") == "resolved" for bv in blocker_verdicts) and not new_regressions and not blockers:
                emit_fail(
                    "复核轮返回 reject 但全部首审冻结项均为 resolved 且无 newRegressions 与 blockers，输出结构自相矛盾，按 error 拦截且不消耗复核轮次",
                    "contradictory round2 reject output: all blockerVerdicts resolved and zero newRegressions/blockers",
                    "ROUND2_CLOSURE_VERIFICATION_FAILED",
                )
            if not blockers:
                unresolved_ids = {bv["id"] for bv in blocker_verdicts if bv.get("status") == "unresolved"}
                carried = [b for b in r1_blockers if isinstance(b, dict) and b.get("id") in unresolved_ids]
                blockers = carried + new_regressions
                if not blockers:
                    blockers = [{"id": "B1", "file": default_file, "issue": summary, "fix": reason}]
        r2_entry = {
            "sha": str(conv_state.get("sha") or ""),
            "baseSha": str(conv_state.get("baseSha") or ""),
            "approvalId": str(conv_state.get("approvalId") or ""),
            "model": model,
            "verdict": verdict,
            "summary": summary,
            "reason": reason,
            "riskLevel": risk_level,
            "blockers": blockers,
            "fileDigests": conv_state.get("fileDigests") or {},
            "companionDigests": conv_state.get("companionDigests") or {},
            "fileBaseDigests": conv_state.get("fileBaseDigests") or {},
            "checkedAt": checked_norm,
        }
        if conv_state.get("testCmdHash"):
            r2_entry["testCmdHash"] = conv_state["testCmdHash"]
        if blocker_verdicts:
            r2_entry["blockerVerdicts"] = blocker_verdicts
        if new_regressions:
            r2_entry["newRegressions"] = new_regressions
        ledger_doc = {
            **prev_doc,
            "schemaVersion": 1,
            "id": conv_id,
            "status": "converged_approved" if verdict == "approve" else "max_rounds_exceeded",
            "auditRound": 2,
            "maxAuditRounds": 2,
            "sha": str(conv_state.get("sha") or prev_doc.get("sha") or ""),
            "baseSha": str(conv_state.get("baseSha") or prev_doc.get("baseSha") or ""),
            "files": norm_files if (verdict == "approve" and norm_files) else sorted(set((prev_doc.get("files") or []) + norm_files)),
            "blockers": blockers,
            "round2": r2_entry,
            "updatedAt": checked_norm,
        }
        if verdict == "approve":
            ledger_doc["scope"] = "ddl"
            ledger_doc["approvedFileDigests"] = conv_state.get("fileDigests") or {}
            ledger_doc["approvedCompanionDigests"] = conv_state.get("companionDigests") or {}
            ledger_doc["approvedBaseDigests"] = conv_state.get("fileBaseDigests") or {}
        if conv_state.get("ticketId"):
            ledger_doc["ticketId"] = conv_state["ticketId"]
        if conv_state.get("convergenceKey"):
            ledger_doc["convergenceKey"] = conv_state["convergenceKey"]
        ledger_doc["sha256"] = _compute_conv_sig(ledger_doc)
    else:
        audit_round = 1
        conv_id = "conv-" + secrets.token_hex(8)
        if verdict == "reject" and not blockers:
            # Backward-compatible auto-synthesis for legacy mock auditors without blockers array
            blockers = [{"id": "B1", "file": default_file, "issue": summary, "fix": reason}]
        r1_entry = {
            "sha": str(conv_state.get("sha") or ""),
            "baseSha": str(conv_state.get("baseSha") or ""),
            "approvalId": str(conv_state.get("approvalId") or ""),
            "model": model,
            "verdict": verdict,
            "summary": summary,
            "reason": reason,
            "riskLevel": risk_level,
            "blockers": blockers,
            "fileDigests": conv_state.get("fileDigests") or {},
            "companionDigests": conv_state.get("companionDigests") or {},
            "fileBaseDigests": conv_state.get("fileBaseDigests") or {},
            "checkedAt": checked_norm,
        }
        if conv_state.get("testCmdHash"):
            r1_entry["testCmdHash"] = conv_state["testCmdHash"]
        ledger_doc = {
            "schemaVersion": 1,
            "id": conv_id,
            "kind": "blast_voucher",
            "code": "DESTRUCTIVE_DDL_LOCKED",
            "scope": "ddl",
            "status": "converged_approved" if verdict == "approve" else "round1_rejected",
            "auditRound": 1,
            "maxAuditRounds": 2,
            "branch": str(conv_state.get("branch") or ""),
            "sha": str(conv_state.get("sha") or ""),
            "baseSha": str(conv_state.get("baseSha") or ""),
            "files": norm_files,
            "blockers": blockers,
            "round1": r1_entry,
            "createdAt": checked_norm,
            "updatedAt": checked_norm,
            "expiresAt": expires_norm,
        }
        if verdict == "approve":
            ledger_doc["scope"] = "ddl"
            ledger_doc["approvedFileDigests"] = conv_state.get("fileDigests") or {}
            ledger_doc["approvedCompanionDigests"] = conv_state.get("companionDigests") or {}
            ledger_doc["approvedBaseDigests"] = conv_state.get("fileBaseDigests") or {}
        if conv_state.get("ticketId"):
            ledger_doc["ticketId"] = conv_state["ticketId"]
        if conv_state.get("convergenceKey"):
            ledger_doc["convergenceKey"] = conv_state["convergenceKey"]
        ledger_doc["sha256"] = _compute_conv_sig(ledger_doc)

    try:
        _atomic_write_conv_ledger(gov_root_raw, conv_id, ledger_doc)
    except Exception as exc:
        emit_fail("写入 DDL 审计收敛账本失败，已按严格 fail-closed 拦截", f"failed to persist convergence ledger: {exc}", "AUDIT_CONVERGENCE_PERSIST_FAILED")

    persisted_blockers = ledger_doc.get("blockers") if isinstance(ledger_doc.get("blockers"), list) else blockers
    extra_fields = {
        "auditRound": audit_round,
        "maxAuditRounds": 2,
        "convergenceId": conv_id,
        "blockers": persisted_blockers,
    }
    if blocker_verdicts:
        extra_fields["blockerVerdicts"] = blocker_verdicts
    if new_regressions:
        extra_fields["newRegressions"] = new_regressions

if verdict == "approve":
    out_doc = {
        "ok": True,
        "verdict": "approve",
        "decision": "approve",
        "model": model,
        "summary": summary,
        "reason": reason,
        "riskLevel": risk_level,
        "checkedAt": checked_at,
        "durationMs": dur_ms,
        **extra_fields,
    }
    print(json.dumps(out_doc, ensure_ascii=False))
    sys.exit(0)

out_doc = {
    "ok": False,
    "verdict": "reject",
    "decision": "reject",
    "model": model,
    "summary": summary,
    "reason": reason,
    "riskLevel": risk_level,
    "checkedAt": checked_at,
    "durationMs": dur_ms,
    **extra_fields,
}
print(json.dumps(out_doc, ensure_ascii=False))
sys.exit(1)
PY
PARSE_RC=$?
set -e
exit "$PARSE_RC"
