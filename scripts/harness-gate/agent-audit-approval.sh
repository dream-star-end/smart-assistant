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
#   - Collects bounded (<=24KB) read-only git/SQL/breaker context.
#   - Invokes either OC_GOVERNOR_AUDIT_CMD (test/override hook) or host `codex exec -s read-only`.
#   - Strictly parses a single JSON verdict; any timeout, CLI failure, non-JSON, or empty summary
#     fails closed with verdict="error", decision="reject", exit 1.
set -Eeuo pipefail

GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
KIND=""
CODE=""
BRANCH=""
APPROVAL_ID=""
SHA=""
BASE_REF=""
REPO_ROOT="."
FILES_JSON="[]"
REASON=""
SUMMARY=""
TIMEOUT_SEC="${OC_GOVERNOR_AUDIT_TIMEOUT_SEC:-120}"
MODEL="${OC_GOVERNOR_AUDIT_MODEL:-gpt-6.2-astra}"

now_iso() {
  if [[ -n "${OC_GOVERNOR_NOW_ISO:-}" ]]; then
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
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --approval-id) APPROVAL_ID="${2:-}"; shift 2 ;;
    --sha) SHA="${2:-}"; shift 2 ;;
    --base-ref) BASE_REF="${2:-}"; shift 2 ;;
    --repo-root) REPO_ROOT="${2:-}"; shift 2 ;;
    --files-json) FILES_JSON="${2:-}"; shift 2 ;;
    --reason) REASON="${2:-}"; shift 2 ;;
    --summary) SUMMARY="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT_SEC="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --gov-root) GOV_ROOT="${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: agent-audit-approval --kind <blast_voucher|a0_approval|breaker_unlock> --code <code> --branch <branch> [--approval-id <id>] [--sha <40hex>] [--base-ref <ref>] [--repo-root <dir>] [--files-json <json>] [--reason <text>] [--summary <text>] [--timeout <sec>] [--model <slug>]"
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

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oc-agent-audit.XXXXXX")"
cleanup() { rm -rf -- "$TMP_DIR" 2>/dev/null || true; }
trap cleanup EXIT

PROMPT_FILE="$TMP_DIR/prompt.txt"
OUT_FILE="$TMP_DIR/out.txt"
ERR_FILE="$TMP_DIR/err.txt"

# Build bounded (<=24KB) read-only context & audit prompt
if ! python3 - "$PROMPT_FILE" "$KIND" "$CODE" "$NORM_BRANCH" "$APPROVAL_ID" "$SHA" "$BASE_REF" "$REPO_ROOT" "$FILES_JSON" "$REASON" "$SUMMARY" "$GOV_ROOT" "$SINGLE_TRUNK_DOGFOOD_ACTIVE" <<'PY' 2>"$ERR_FILE"
import json, os, pathlib, re, stat, subprocess, sys

(
    prompt_path, kind, code, branch, approval_id, sha, base_ref,
    repo_root, files_json, reason, summary, gov_root, single_trunk_active_s
) = sys.argv[1:]
single_trunk_active = single_trunk_active_s == "1"

MAX_CONTEXT_BYTES = 24 * 1024
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")

try:
    files = json.loads(files_json) if files_json.strip() else []
    if not isinstance(files, list):
        files = []
except Exception:
    files = []
files = [str(f) for f in files if isinstance(f, str) and f.strip()]

def run_git(git_args):
    if not repo_root or not os.path.isdir(repo_root):
        return None
    try:
        return subprocess.run(
            ["git", "-C", repo_root, "-c", "safe.directory=*", *git_args],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15
        )
    except Exception:
        return None

def read_regular_bounded(path_obj: pathlib.Path, max_bytes: int = 8192) -> str:
    try:
        if not os.path.lexists(path_obj):
            return ""
        st = os.lstat(path_obj)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            return ""
        data = path_obj.read_bytes()[:max_bytes]
        return data.decode("utf-8", errors="replace")
    except Exception:
        return ""

sections = []

valid_sha = bool(SHA40_RE.fullmatch(sha))
gchk = run_git(["rev-parse", "--git-dir"]) if valid_sha else None
git_ok = bool(gchk is not None and gchk.returncode == 0)

if git_ok:
    resolved_base = ""
    if base_ref:
        br = run_git(["rev-parse", "--verify", f"{base_ref}^{{commit}}"])
        if br and br.returncode == 0:
            resolved_base = br.stdout.strip()
    if not resolved_base:
        br = run_git(["rev-parse", "--verify", f"{sha}^^{{commit}}"])
        if br and br.returncode == 0:
            resolved_base = br.stdout.strip()

    norm_files = [
        f.replace("\\", "/").lstrip("./")
        for f in files[:30]
        if f and f != "<inline-sql>"
    ]

    commit_section_added = False
    range_spec = f"{resolved_base}..{sha}" if (resolved_base and resolved_base != sha) else ""
    total_commits = 0
    if range_spec:
        cnt_res = run_git(["rev-list", "--count", range_spec])
        if cnt_res and cnt_res.returncode == 0:
            try:
                total_commits = int(cnt_res.stdout.strip())
            except Exception:
                total_commits = 0

    if range_spec and total_commits > 1:
        def _bounded(txt: str, limit: int) -> str:
            txt = txt.strip()
            if len(txt) <= limit:
                return txt
            return txt[:limit].rstrip() + "\n...[truncated]"

        if norm_files:
            touched_res = run_git([
                "log", "--no-merges", "-n", "12", "--date=short",
                "--format=commit %h (%ad) %s%n%b---",
                range_spec, "--", *norm_files,
            ])
            touched_txt = touched_res.stdout.strip() if (touched_res and touched_res.returncode == 0) else ""
            if not touched_txt:
                touched_res = run_git([
                    "log", "-n", "12", "--date=short",
                    "--format=commit %h (%ad) %s%n%b---",
                    range_spec, "--", *norm_files,
                ])
                touched_txt = touched_res.stdout.strip() if (touched_res and touched_res.returncode == 0) else ""
            if touched_txt:
                sections.append(
                    f"### Git Commits Touching Audited Files ({resolved_base[:12]}..{sha[:12]})\n"
                    + _bounded(touched_txt, 4096)
                )
                commit_section_added = True
        else:
            range_msgs = run_git([
                "log", "--no-merges", "-n", "12", "--date=short",
                "--format=commit %h (%ad) %s%n%b---",
                range_spec,
            ])
            range_msgs_txt = range_msgs.stdout.strip() if (range_msgs and range_msgs.returncode == 0) else ""
            if not range_msgs_txt:
                range_msgs = run_git([
                    "log", "-n", "12", "--date=short",
                    "--format=commit %h (%ad) %s%n%b---",
                    range_spec,
                ])
                range_msgs_txt = range_msgs.stdout.strip() if (range_msgs and range_msgs.returncode == 0) else ""
            if range_msgs_txt:
                sections.append(
                    f"### Git Commit Messages ({resolved_base[:12]}..{sha[:12]}, {total_commits} commits)\n"
                    + _bounded(range_msgs_txt, 4096)
                )
                commit_section_added = True

        summary_res = run_git(["log", "-n", "30", "--format=%h %s", range_spec])
        if summary_res and summary_res.returncode == 0 and summary_res.stdout.strip():
            note = "(多提交合并发布列车；tip 提交仅代表车尾最后一笔改动，涉及受审文件的变更意图请以上方「Git Commits Touching Audited Files」及实际 SQL/Diff 为准)\n"
            sections.append(
                f"### Git Commit Range Summary ({resolved_base[:12]}..{sha[:12]}, {total_commits} commits)\n"
                + note
                + _bounded(summary_res.stdout, 2048)
            )
            commit_section_added = True

    if not commit_section_added:
        msg_res = run_git(["log", "-1", "--format=%B", sha])
        if msg_res and msg_res.returncode == 0 and msg_res.stdout.strip():
            sections.append("### Git Commit Message\n" + msg_res.stdout.strip()[:2048])

    for f in files[:20]:
        nf = f.replace("\\", "/").lstrip("./")
        if nf.lower().endswith(".sql"):
            sh_res = run_git(["show", f"{sha}:{nf}"])
            if sh_res and sh_res.returncode == 0:
                sections.append(f"### SQL File ({nf} @ {sha[:12]})\n{sh_res.stdout[:8192]}")

    diff_args = (
        ["diff", "--no-ext-diff", "--unified=3", f"{resolved_base}..{sha}"]
        if resolved_base
        else ["show", "--no-ext-diff", "--format=", "--unified=3", sha]
    )
    if norm_files:
        diff_args += ["--", *norm_files]
    diff_res = run_git(diff_args)
    if diff_res and diff_res.returncode == 0 and diff_res.stdout.strip():
        sections.append("### Git Diff\n" + diff_res.stdout)
elif files and repo_root and os.path.isdir(repo_root):
    root_p = pathlib.Path(repo_root)
    for f in files[:20]:
        cand = pathlib.Path(f) if pathlib.Path(f).is_absolute() else root_p / f
        txt = read_regular_bounded(cand, 6144)
        if txt:
            sections.append(f"### Target File ({f})\n{txt}")

if kind == "breaker_unlock":
    ctrl = pathlib.Path(gov_root) / "control"
    for fname in ("breaker.json", "cost-breaker.json", "breaker-card.md"):
        txt = read_regular_bounded(ctrl / fname, 4096)
        if txt.strip():
            sections.append(f"### Control State: {fname}\n{txt.strip()}")
    rb_txt = read_regular_bounded(ctrl / "rollbacks.jsonl", 4096)
    if rb_txt.strip():
        tail_lines = "\n".join(rb_txt.strip().splitlines()[-10:])
        sections.append(f"### Recent Rollbacks (tail)\n{tail_lines}")

raw_ctx = "\n\n".join(sections)
ctx_bytes = raw_ctx.encode("utf-8")
if len(ctx_bytes) > MAX_CONTEXT_BYTES:
    raw_ctx = ctx_bytes[:MAX_CONTEXT_BYTES].decode("utf-8", errors="ignore") + "\n\n[TRUNCATED AT 24KB]"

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

prompt = f"""{role_header}
你只能基于下方只读上下文做出审慎、严格、fail-closed 的安全裁决，严禁修改任何文件或执行写命令。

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

## 审批单元数据
- approvalId: {approval_id or "(pending)"}
- kind: {kind}
- code: {code}
- branch: {branch}
- sha: {sha or "(none)"}
- baseRef: {base_ref or "(auto)"}
- files: {json.dumps(files, ensure_ascii=False)}
- summary: {summary or "(none)"}
- reason: {reason or "(none)"}

## 只读上下文（上限 24KB）
{raw_ctx or "(无附加 diff/状态上下文)"}

## 输出要求（严格遵守）
仅输出单个合法 JSON 对象，不要包含 Markdown 代码块、解释前缀或多余文字：
{{"verdict":"approve"|"reject","summary":"<白话中文一句话结论>","reason":"<具体审计依据>","riskLevel":"low"|"medium"|"high"}}
"""

pathlib.Path(prompt_path).write_text(prompt, encoding="utf-8")
PY
then
  DUR_MS=$(( $(now_ms) - START_MS ))
  ERR_SNIP="$(head -c 300 "$ERR_FILE" 2>/dev/null | tr '\r\n' '  ' || true)"
  emit_error_json "error" "" "独立审计 Agent 调用失败，已按严格全自动 fail-closed 拦截" "failed to collect read-only audit context" "${ERR_SNIP:-context collection failed}" "high" "$DUR_MS" 1
fi

CMD_RC=0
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

# Parse & validate model output strictly (fail-closed)
PARSE_RC=0
set +e
python3 - "$OUT_FILE" "$MODEL" "$CHECKED_AT" "$DUR_MS" <<'PY'
import json, pathlib, re, sys

out_path, model, checked_at, dur_s = sys.argv[1:]
dur_ms = max(0, int(dur_s))

def emit_fail(reason: str, err: str):
    print(json.dumps({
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
    }, ensure_ascii=False))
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
summary = summary[:400]

raw_reason = parsed.get("reason")
reason = " ".join(str(raw_reason).replace("\r", " ").replace("\n", " ").split()).strip()[:800] if isinstance(raw_reason, str) and raw_reason.strip() else summary

raw_risk = parsed.get("riskLevel")
risk_level = raw_risk if raw_risk in ("low", "medium", "high") else ("low" if verdict == "approve" else "high")

if verdict == "approve":
    print(json.dumps({
        "ok": True,
        "verdict": "approve",
        "decision": "approve",
        "model": model,
        "summary": summary,
        "reason": reason,
        "riskLevel": risk_level,
        "checkedAt": checked_at,
        "durationMs": dur_ms,
    }, ensure_ascii=False))
    sys.exit(0)

print(json.dumps({
    "ok": False,
    "verdict": "reject",
    "decision": "reject",
    "model": model,
    "summary": summary,
    "reason": reason,
    "riskLevel": risk_level,
    "checkedAt": checked_at,
    "durationMs": dur_ms,
}, ensure_ascii=False))
sys.exit(1)
PY
PARSE_RC=$?
set -e
exit "$PARSE_RC"
