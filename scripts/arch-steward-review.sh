#!/usr/bin/env bash
# Architecture Steward Cross-Family Review Wrapper (OCV5-905 / OCV5-903 B2 & B3 / OCV5-949).
#
# Encapsulates the standardized 4-dimension Architecture Steward prompt:
#   1. godClassAppend    — prevents appending new branches/features into Top-20 append magnets
#   2. wheelReinvention  — catches duplicated utilities / 12-line clones instead of @openclaude/kernel reuse
#   3. boundaryIntegrity — enforces arch/modules.json layering, subdomain boundaries & gate couplings
#   4. complexityDrift   — blocks >100L / CC_direct > 20 / unnecessary state or branching bloat
#
# Calls a verified CROSS-FAMILY strong model (hard-verified before spending any tokens),
# writes a tamper-evident signed production `ArchStewardReceipt` JSON into the authoritative
# receipt directory (default `/opt/openclaude/harness-gate/steward-receipts/<headSha>.json`),
# validates it via `scripts/check-cross-family-audit.ts --enforce-commit`, optionally copies it
# to `--out <path>`, and optionally publishes GitHub Commit Status `oc-v5/arch-steward`.
#
# Security & 1+1 invariants (B3 / OCV5-949):
#   - `--dry-run` emits a non-production schema (`oc.v5.arch-steward-dry-run/1`, `dryRun: true`,
#     never `verdict: "approve"`), NEVER signs a production receipt, and NEVER publishes a GitHub status.
#   - Production runs ALWAYS query, lock, and install under the authoritative receipt directory;
#     `--out` is strictly an export copy and can never bypass existing vetos or round counts.
#   - Round 2 verifies Steward model/family/provider identity and resumes the real Round 1 session;
#     unresumable sessions fail closed for human adjudication instead of starting a fresh session.
#
# Usage:
#   scripts/arch-steward-review.sh --author-model <slug> [--steward-model <slug>]
#     [--base <ref>] [--head <ref>] [--out <path.json>] [--root <repo>]
#     [--review-chain <id>] [--prior-receipt <auto|path|none>] [--max-rounds <1|2>]
#     [--channel auto|codex|agy|command] [--publish-github-status] [--github-repo <owner/repo>]
#     [--dry-run] [--print-prompt] [--unsafe-test-skip-owner]
#
# Exit: 0 approved (or low-risk fast pass / --dry-run / --print-prompt),
#       1 cross-family violation, 1+1 cap/session/history policy block, or Steward VETO,
#       2 CLI / git / channel / prior-receipt / publish error.
set -euo pipefail

die() { echo "✗ [arch-steward-review] $*" >&2; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
GOV_ROOT="${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}"
DEFAULT_HOST_RECEIPT_DIR="${GOV_ROOT}/steward-receipts"

root=""
base_ref=""
head_ref="HEAD"
author_model="${OC_AUTHOR_MODEL:-}"
steward_model="${OC_STEWARD_MODEL:-}"
out_path=""
hmac_key_file=""
review_chain="${OC_STEWARD_REVIEW_CHAIN:-}"
prior_receipt="auto"
max_rounds="2"
channel="auto"
dry_run=0
print_prompt=0
publish_gh=0
gh_repo=""
unsafe_test_skip_owner=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) root="${2:-}"; shift 2 ;;
    --base) base_ref="${2:-}"; shift 2 ;;
    --head) head_ref="${2:-}"; shift 2 ;;
    --author-model) author_model="${2:-}"; shift 2 ;;
    --steward-model) steward_model="${2:-}"; shift 2 ;;
    --out) out_path="${2:-}"; shift 2 ;;
    --hmac-key-file) hmac_key_file="${2:-}"; shift 2 ;;
    --review-chain) review_chain="${2:-}"; shift 2 ;;
    --prior-receipt) prior_receipt="${2:-}"; shift 2 ;;
    --max-rounds) max_rounds="${2:-}"; shift 2 ;;
    --channel) channel="${2:-}"; shift 2 ;;
    --publish-github-status) publish_gh=1; shift ;;
    --github-repo) gh_repo="${2:-}"; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    --print-prompt) print_prompt=1; shift ;;
    --unsafe-test-skip-owner) unsafe_test_skip_owner=1; shift ;;
    -h|--help)
      sed -n '2,33p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "未知参数: $1" ;;
  esac
done

if [[ "$dry_run" == 1 && "$publish_gh" == 1 ]]; then
  die "--dry-run 禁止与 --publish-github-status 联用（绝不向 GitHub 发布干跑状态）"
fi

if [[ -z "$root" ]]; then
  root="$(git rev-parse --show-toplevel 2>/dev/null || printf '%s' "$DEFAULT_ROOT")"
fi
root="$(cd "$root" && pwd)"

[[ -n "$author_model" ]] || die "缺 --author-model（或设置 OC_AUTHOR_MODEL）"
case "$channel" in
  auto|codex|agy|command) ;;
  *) die "非法 --channel: $channel（允许 auto|codex|agy|command）" ;;
esac

AUDIT_SCRIPT="$DEFAULT_ROOT/scripts/check-cross-family-audit.ts"
[[ -f "$AUDIT_SCRIPT" ]] || die "缺少 $AUDIT_SCRIPT"
INCREMENTAL_SCRIPT="$DEFAULT_ROOT/scripts/lib/archStewardIncremental.ts"
[[ -f "$INCREMENTAL_SCRIPT" ]] || die "缺少 $INCREMENTAL_SCRIPT"

TSX_CMD=()
if [[ -f "$DEFAULT_ROOT/node_modules/tsx/dist/cli.mjs" ]]; then
  TSX_CMD=(node "$DEFAULT_ROOT/node_modules/tsx/dist/cli.mjs")
elif command -v tsx >/dev/null 2>&1; then
  TSX_CMD=(tsx)
else
  TSX_CMD=(node --import tsx)
fi

run_tsx() {
  "${TSX_CMD[@]}" "$@"
}

resolve_github_repo_slug() {
  local explicit="${1:-}"
  if [[ -n "$explicit" ]]; then printf '%s\n' "$explicit"; return 0; fi
  if [[ -n "${GITHUB_REPOSITORY:-}" ]]; then printf '%s\n' "$GITHUB_REPOSITORY"; return 0; fi
  if [[ -n "${GH_REPO:-}" ]]; then printf '%s\n' "$GH_REPO"; return 0; fi
  local origin_url=""
  origin_url="$(git -C "$root" remote get-url origin 2>/dev/null || true)"
  if [[ -n "$origin_url" ]]; then
    node -e '
      const m = (process.argv[1] || "").trim().match(/github\.com[:/]([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/);
      if (m) console.log(m[1]);
    ' "$origin_url"
  fi
}

validate_export_out_path() {
  local dst="$1"
  local auth_dir="$2"
  local allow_same_src="${3:-}"
  [[ -n "$dst" ]] || { printf 'skip'; return 0; }
  node -e '
    const fs = require("node:fs"), path = require("node:path");
    const resolveReal = (raw) => {
      const abs = path.resolve(raw);
      const tail = [];
      let cur = abs;
      while (true) {
        try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch (e) {
          if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e;
          const parent = path.dirname(cur);
          if (parent === cur) return abs;
          tail.push(path.basename(cur));
          cur = parent;
        }
      }
    };
    const isInside = (rootDir, target) => {
      const rel = path.relative(rootDir, target);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    };
    const [dstRaw, authDirRaw, allowSrcRaw] = process.argv.slice(1);
    const dstAbs = path.resolve(dstRaw);
    const authReal = resolveReal(authDirRaw);
    const dstParentReal = path.join(resolveReal(path.dirname(dstAbs)), path.basename(dstAbs));
    const dstTargetReal = resolveReal(dstAbs);
    if (allowSrcRaw) {
      const srcReal = resolveReal(allowSrcRaw);
      if (dstTargetReal === srcReal && dstParentReal === srcReal) {
        process.stdout.write("same");
        process.exit(0);
      }
    }
    if (isInside(authReal, dstParentReal) || isInside(authReal, dstTargetReal)) {
      console.error(`export/dry-run --out path (${dstAbs}) must stay outside authoritative receipt directory (${authReal})`);
      process.exit(1);
    }
    process.stdout.write("ok");
  ' "$dst" "$auth_dir" "$allow_same_src"
}

copy_export_receipt() {
  local src="$1"
  local dst="$2"
  local auth_dir="$3"
  [[ -n "$dst" ]] || return 0
  local mode=""
  mode="$(validate_export_out_path "$dst" "$auth_dir" "$src")" || { echo "✗ [arch-steward-review] 非法 --out 导出目标: $dst" >&2; return 2; }
  if [[ "$mode" == "same" ]]; then return 0; fi
  node -e '
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
    const [src, dst] = process.argv.slice(1);
    const dir = path.dirname(dst);
    fs.mkdirSync(dir, { recursive: true });
    const data = fs.readFileSync(src);
    const tmp = path.join(dir, `.${path.basename(dst)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, dst);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  ' "$src" "$dst"
}

held_lock_fds=()

release_steward_locks() {
  local fd=""
  if [[ "${#held_lock_fds[@]}" -gt 0 ]]; then
    for fd in "${held_lock_fds[@]}"; do
      [[ -n "$fd" ]] && eval "exec ${fd}>&-" 2>/dev/null || true
    done
  fi
  held_lock_fds=()
}

acquire_locks_for_files() {
  local locks_dir="$1"
  local sha_lock_file="$2"
  shift 2
  local -a chain_files=("$@")
  release_steward_locks
  mkdir -p "$locks_dir"
  local lock_fd=10 lf=""
  if [[ "${#chain_files[@]}" -gt 0 ]]; then
    for lf in "${chain_files[@]}"; do
      eval "exec ${lock_fd}>\"\$lf\"" || die "无法打开链锁文件: $lf"
      flock -x "$lock_fd" || die "获取链锁失败: $lf"
      held_lock_fds+=("$lock_fd")
      lock_fd=$((lock_fd + 1))
    done
    held_lock_sig="$(printf '%s\n' "${chain_files[@]}")"
  else
    held_lock_sig=""
  fi
  exec 9>"$sha_lock_file" || die "无法打开 SHA 锁文件: $sha_lock_file"
  flock -x 9 || die "获取 SHA 锁失败: $sha_lock_file"
  held_lock_fds+=(9)
}

acquire_and_prepare_steward() {
  local require_chain_flag="$1"
  local -a prep_args=(
    prepare
    --root "$root"
    --base-sha "$base_sha"
    --head-sha "$head_sha"
    --head-ref "$head_ref"
    --receipt-dir "$auth_receipt_dir"
    --prior-receipt "$prior_receipt"
    --max-rounds "$max_rounds"
    --triggers-json "$triggers_json"
    --steward-model "$steward_model"
    --steward-family "$steward_family"
    --channel "$effective_channel"
    "${hmac_args[@]}"
  )
  [[ -n "$export_out_path" ]] && prep_args+=(--out-path "$export_out_path")
  [[ -n "$review_chain" ]] && prep_args+=(--review-chain "$review_chain")
  [[ "$require_chain_flag" == "0" ]] && prep_args+=(--allow-no-chain-if-clean)
  if [[ "$dry_run" == 1 || "$print_prompt" == 1 ]]; then
    prep_args+=(--read-only)
    incr_json="$(run_tsx "$INCREMENTAL_SCRIPT" "${prep_args[@]}")" || exit $?
    return 0
  fi

  command -v flock >/dev/null 2>&1 || die "生产签发需要 flock 排他锁工具，但当前 PATH 中未找到 flock"
  local -a lock_args=(lock-keys --root "$root" --head-sha "$head_sha" --head-ref "$head_ref" --receipt-dir "$auth_receipt_dir" "${hmac_args[@]}")
  [[ "$require_chain_flag" == "1" ]] && lock_args+=(--require-chain)
  [[ -n "$review_chain" ]] && lock_args+=(--review-chain "$review_chain")
  local lock_json="" locks_dir="" sha_lock_file=""
  lock_json="$(run_tsx "$INCREMENTAL_SCRIPT" "${lock_args[@]}")" || exit $?
  locks_dir="$(node -e 'console.log(JSON.parse(process.argv[1]).locksDir || "")' "$lock_json")"
  sha_lock_file="$(node -e 'console.log(JSON.parse(process.argv[1]).shaLockFile || "")' "$lock_json")"
  local -a chain_lock_files=()
  mapfile -t chain_lock_files < <(node -e 'for (const f of JSON.parse(process.argv[1]).chainLockFiles || []) console.log(f)' "$lock_json")
  [[ -n "$sha_lock_file" ]] || die "未能解析 SHA 锁路径"
  if [[ "$require_chain_flag" == "1" && "${#chain_lock_files[@]}" -eq 0 ]]; then
    die "未能解析完整的链锁路径"
  fi

  local attempt=0 prep_sig=""
  held_lock_sig=""
  for attempt in 1 2 3 4 5 6; do
    acquire_locks_for_files "$locks_dir" "$sha_lock_file" "${chain_lock_files[@]}"
    incr_json="$(run_tsx "$INCREMENTAL_SCRIPT" "${prep_args[@]}")" || exit $?
    mapfile -t chain_lock_files < <(node -e 'for (const f of JSON.parse(process.argv[1]).chainLockFiles || []) console.log(f)' "$incr_json")
    if [[ "${#chain_lock_files[@]}" -gt 0 ]]; then
      prep_sig="$(printf '%s\n' "${chain_lock_files[@]}")"
    else
      prep_sig=""
    fi
    if [[ "$prep_sig" == "$held_lock_sig" ]]; then
      return 0
    fi
  done
  release_steward_locks
  die "获取规范审查链排他锁在 6 次重试后仍未收敛"
}

heal_chain_index() {
  local target_chain="$1"
  local receipt_file="$2"
  [[ -n "$target_chain" ]] || return 0
  run_tsx "$INCREMENTAL_SCRIPT" record-chain \
    --root "$root" \
    --receipt-dir "$auth_receipt_dir" \
    --review-chain "$target_chain" \
    --alias-chains-json "$review_chain_aliases_json" \
    --receipt-path "$receipt_file" \
    "${hmac_args[@]}"
}

run_enforce_pr_json() {
  local receipt_file="$1"
  local -a args=(--enforce-pr --root "$root" --base "$base_sha" --head "$head_sha" --receipt-dir "$auth_receipt_dir" --json "${hmac_args[@]}")
  [[ -n "$receipt_file" ]] && args+=(--receipt "$receipt_file")
  [[ -n "$gh_repo" ]] && args+=(--github-repo "$gh_repo")
  enforce_json=""
  enforce_rc=0
  enforce_json="$(run_tsx "$AUDIT_SCRIPT" "${args[@]}")" || enforce_rc=$?
}

classify_enforce_pr_result() {
  local rc="$1"
  local verdict="$2"
  local raw_json="$3"
  node -e '
    const rc = Number(process.argv[1]);
    const verdict = process.argv[2] || "";
    const raw = process.argv[3] || "";
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (!parsed || typeof parsed !== "object") {
      console.log(`reject\tenforce-pr returned non-JSON output (rc=${rc})`);
      process.exit(0);
    }
    const violations = Array.isArray(parsed.receiptVerification?.violations)
      ? parsed.receiptVerification.violations
      : [];
    const lookupErr = typeof parsed.receiptLookup?.error === "string" ? parsed.receiptLookup.error : "";
    const ghBad = Boolean(
      parsed.githubStatus &&
      (parsed.githubStatus.verdict === "veto" || parsed.githubStatus.incomplete || parsed.githubStatus.invalid)
    );
    const summaryParts = [];
    if (lookupErr) summaryParts.push(lookupErr);
    for (const v of violations) summaryParts.push(`${v.code}: ${v.message}`);
    if (ghBad && !lookupErr) summaryParts.push(`github: ${parsed.githubStatus.reason || "veto/invalid"}`);
    const summary = summaryParts.join("; ").replace(/[\r\n\t]+/g, " ");
    if (rc === 0 && parsed.ok === true && verdict === "approve" && !ghBad) {
      console.log(`approve\t${summary}`);
      process.exit(0);
    }
    const pureHardVeto =
      rc === 1 &&
      verdict === "veto" &&
      !lookupErr &&
      !ghBad &&
      violations.length > 0 &&
      violations.every((v) => v && v.code === "STEWARD-HARD-VETO");
    if (pureHardVeto) {
      console.log(`veto\t${summary}`);
      process.exit(0);
    }
    console.log(`reject\t${summary || `enforce-pr rejected receipt (rc=${rc})`}`);
  ' "$rc" "$verdict" "$raw_json"
}

publish_github_steward_status() {
  local state="$1" verdict="$2" sha="$3" a_fam="$4" s_fam="$5" digest_full="$6"
  local resolved_repo=""
  resolved_repo="$(resolve_github_repo_slug "$gh_repo")"
  if [[ -z "$resolved_repo" ]]; then
    echo "✗ [arch-steward-review] --publish-github-status 需要 --github-repo <owner/repo>（或 GITHUB_REPOSITORY / GH_REPO）" >&2
    return 2
  fi
  if ! command -v gh >/dev/null 2>&1; then
    echo "✗ [arch-steward-review] --publish-github-status 需要 PATH 中可用的 gh CLI" >&2
    return 2
  fi
  local digest_short=""
  digest_short="$(node -e 'const [a, h] = String(process.argv[1] || "").split(":"); process.stdout.write(`${a}:${(h || "").slice(0, 16)}`);' "$digest_full")"
  local gh_desc="verdict=${verdict} sha=${sha:0:12} author=${a_fam} steward=${s_fam} digest=${digest_short}"
  if ! gh api -X POST "repos/${resolved_repo}/statuses/${sha}" \
    -f state="$state" \
    -f context="oc-v5/arch-steward" \
    -f description="${gh_desc:0:140}" >/dev/null; then
    echo "✗ [arch-steward-review] 发布 GitHub status oc-v5/arch-steward 失败 (${resolved_repo}@${sha})" >&2
    return 2
  fi
  echo "[arch-steward-review] Published GitHub status oc-v5/arch-steward (${state}/${verdict}) on ${resolved_repo}@${sha:0:12}"
}

extract_codex_session_id() {
  local events_file="$1"
  node -e '
    const fs = require("node:fs");
    const SESSION_EVENTS = new Set([
      "thread.started",
      "thread.resumed",
      "session.started",
      "session.resumed",
      "session_meta",
    ]);
    const ids = new Set();
    const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const evType = typeof ev?.type === "string" ? ev.type.trim() : "";
      if (!SESSION_EVENTS.has(evType)) continue;
      const raw =
        ev?.thread_id ||
        ev?.session_id ||
        ev?.thread?.id ||
        (evType === "session_meta" ? (ev?.payload?.session_id || ev?.payload?.id) : "");
      if (typeof raw === "string" && raw.trim()) ids.add(raw.trim());
    }
    if (ids.size > 1) {
      console.error(`conflicting codex session IDs in event stream: ${[...ids].join(", ")}`);
      process.exit(1);
    }
    if (ids.size === 1) process.stdout.write([...ids][0]);
  ' "$events_file"
}

# 1. Single-process preflight: verify cross-family strong model pair + evaluate structural risk
preflight_args=(--steward-preflight --root "$root" --head "$head_ref" --author-model "$author_model")
[[ -n "$steward_model" ]] && preflight_args+=(--steward-model "$steward_model")
[[ -n "$base_ref" ]] && preflight_args+=(--base "$base_ref")
risk_json="$(run_tsx "$AUDIT_SCRIPT" "${preflight_args[@]}")" || exit $?

author_family="$(node -e 'console.log(JSON.parse(process.argv[1]).authorFamily)' "$risk_json")"
steward_model="$(node -e 'console.log(JSON.parse(process.argv[1]).stewardModel)' "$risk_json")"
steward_family="$(node -e 'console.log(JSON.parse(process.argv[1]).stewardFamily)' "$risk_json")"
head_sha="$(node -e 'console.log(JSON.parse(process.argv[1]).headSha)' "$risk_json")"
base_sha="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.diffBaseSha || d.baseSha)' "$risk_json")"
requires_steward="$(node -e 'console.log(JSON.parse(process.argv[1]).risk.requiresSteward ? "1" : "0")' "$risk_json")"
triggers_csv="$(node -e 'console.log(JSON.parse(process.argv[1]).risk.triggers.join(", "))' "$risk_json")"
triggers_json="$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).risk.triggers))' "$risk_json")"
hits_markdown="$(node -e '
  const r = JSON.parse(process.argv[1]).risk;
  if (!r.hits.length) {
    console.log("- (none: low-risk change; dry-run/explicit review requested)");
  } else {
    for (const h of r.hits) {
      console.log(`- [${h.code}] ${h.summary}`);
      for (const e of h.evidence.slice(0, 8)) console.log(`    * ${e}`);
    }
  }
' "$risk_json")"

diff_stat="$(git -C "$root" diff --shortstat "${base_sha}..${head_sha}" 2>/dev/null || true)"

# Authoritative receipt dir is ALWAYS decoupled from --out export path (B1)
auth_receipt_dir="${OC_STEWARD_RECEIPT_DIR:-$DEFAULT_HOST_RECEIPT_DIR}"
auth_receipt_path="${auth_receipt_dir}/${head_sha}.json"
export_out_path="$out_path"

# Pre-validate --out path boundary before any lock, model call, or dry-run write
if [[ "$dry_run" == 1 ]]; then
  dry_out_check="${export_out_path:-${TMPDIR:-/tmp}/arch-steward-dry-run-${head_sha:0:12}.json}"
  validate_export_out_path "$dry_out_check" "$auth_receipt_dir" "" >/dev/null || die "干跑 --out 禁止写入权威回执目录: $dry_out_check"
elif [[ "$print_prompt" == 0 && -n "$export_out_path" ]]; then
  validate_export_out_path "$export_out_path" "$auth_receipt_dir" "$auth_receipt_path" >/dev/null || die "生产导出 --out 禁止指向权威回执目录内的其他文件: $export_out_path"
fi

# Resolve effective channel before prepare so Round 2 can verify provider identity
effective_channel="$channel"
if [[ "$effective_channel" == "auto" ]]; then
  if [[ -n "${OC_STEWARD_REVIEW_CMD:-}" ]]; then
    effective_channel="command"
  elif [[ "$steward_family" == "openai-gpt" ]]; then
    effective_channel="codex"
  else
    effective_channel="agy"
  fi
fi

# Resolve HMAC key against authoritative receipt dir (NOT export --out path)
effective_hmac_key_file="$hmac_key_file"
if [[ -z "$effective_hmac_key_file" && -z "${OC_STEWARD_HMAC_KEY:-}" ]]; then
  host_hmac_match="$(node -e '
    const fs = require("node:fs"), path = require("node:path");
    const canon = (p) => { try { return fs.realpathSync(p); } catch (e) { if (e && e.code === "ENOENT") return path.resolve(p); throw e; } };
    const authDir = canon(path.resolve(process.argv[1]));
    const govRoot = canon(path.resolve(process.argv[2]));
    const rel = path.relative(govRoot, authDir);
    const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    process.stdout.write(inside ? path.join(govRoot, "control", ".hmac-key") : "");
  ' "$auth_receipt_dir" "$GOV_ROOT")"
  if [[ -n "$host_hmac_match" && ( -e "$host_hmac_match" || -L "$host_hmac_match" ) ]]; then
    effective_hmac_key_file="$host_hmac_match"
  fi
fi

hmac_args=()
[[ -n "$effective_hmac_key_file" ]] && hmac_args+=(--hmac-key-file "$effective_hmac_key_file")
if [[ "$unsafe_test_skip_owner" == 1 || "${OC_STEWARD_UNSAFE_TEST_SKIP_OWNER:-0}" == 1 ]]; then
  hmac_args+=(--unsafe-test-skip-owner)
fi

# 1c/1d. Canonical expanded chain + SHA exclusive lock (fixed-point loop) + native 1+1 prepare (OCV5-949)
incr_json=""
acquire_and_prepare_steward "$requires_steward"
already_vetoed="$(node -e 'console.log(JSON.parse(process.argv[1]).alreadyVetoed ? "1" : "0")' "$incr_json")"
already_approved="$(node -e 'console.log(JSON.parse(process.argv[1]).alreadyApproved ? "1" : "0")' "$incr_json")"
fast_pass="$(node -e 'console.log(JSON.parse(process.argv[1]).fastPass ? "1" : "0")' "$incr_json")"
round_index="$(node -e 'console.log(JSON.parse(process.argv[1]).roundIndex || 1)' "$incr_json")"
review_chain_resolved="$(node -e 'console.log(JSON.parse(process.argv[1]).reviewChainId || "")' "$incr_json")"
review_chain_aliases_json="$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).reviewChainAliases || []))' "$incr_json")"
prior_head_sha="$(node -e 'console.log(JSON.parse(process.argv[1]).priorHeadSha || "")' "$incr_json")"
resume_session_id="$(node -e 'console.log(JSON.parse(process.argv[1]).resumeSessionId || "")' "$incr_json")"
incremental_section="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).incrementalPromptSection || "")' "$incr_json")"
effective_triggers_json="$(node -e 'console.log(JSON.stringify(JSON.parse(process.argv[1]).effectiveTriggers || []))' "$incr_json")"
if [[ "$requires_steward" == "0" && "$effective_triggers_json" != "[]" ]]; then
  triggers_json="$effective_triggers_json"
  triggers_csv="$(node -e 'console.log(JSON.parse(process.argv[1]).join(", "))' "$triggers_json")"
fi

# 1e. Zero-trigger fast exit ONLY after verifying 0 same-SHA/chain/ancestor/GitHub open vetos (Blocker 1)
if [[ "$dry_run" == 0 && "$print_prompt" == 0 && "$fast_pass" == "1" ]]; then
  if [[ -n "${GITHUB_TOKEN:-${GH_TOKEN:-}}" ]]; then
    run_enforce_pr_json ""
    if [[ "$enforce_rc" != 0 ]]; then
      IFS=$'\t' read -r _fast_dec _fast_sum <<<"$(classify_enforce_pr_result "$enforce_rc" "approve" "$enforce_json")"
      echo "✗ [arch-steward-review] zero-trigger fast pass blocked by PR gate: ${_fast_sum:-rc=${enforce_rc}}" >&2
      exit "$enforce_rc"
    fi
  fi
  echo "[arch-steward-review] LOW-RISK FAST PASS: 0/6 structural risk triggers fired and 0 open vetos for ${base_sha:0:12}..${head_sha:0:12}; skipping LLM review."
  exit 0
fi

# B5: Existing verified same-SHA veto blocks LLM re-invocation, heals chain index inside lock, publishes GH failure before optional --out export
if [[ "$already_vetoed" == "1" ]]; then
  existing_veto_path="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.receiptPath)' "$incr_json")"
  existing_veto_digest="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.receiptDigest)' "$incr_json")"
  existing_veto_af="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.authorFamily)' "$incr_json")"
  existing_veto_sf="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.stewardFamily)' "$incr_json")"
  existing_veto_chain="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.reviewChainId || "")' "$incr_json")"
  heal_chain="${review_chain_resolved:-$existing_veto_chain}"
  heal_rc=0
  heal_chain_index "$heal_chain" "$existing_veto_path" || heal_rc=$?
  if [[ "$heal_rc" != 0 ]]; then
    echo "⚠ [arch-steward-review] 重试修复链索引失败 (rc=${heal_rc})，继续确保发布 GitHub failure 状态" >&2
  fi
  echo "✗ [arch-steward-review] STEWARD-HARD-VETO: commit ${head_sha:0:12} already has a verified local veto receipt (${existing_veto_path}); resolve blockers in a new commit" >&2
  retry_gh_rc=0
  if [[ "$publish_gh" == 1 ]]; then
    publish_github_steward_status "failure" "veto" "$head_sha" "$existing_veto_af" "$existing_veto_sf" "$existing_veto_digest" || retry_gh_rc=$?
  fi
  copy_export_receipt "$existing_veto_path" "$export_out_path" "$auth_receipt_dir" || true
  if [[ "$retry_gh_rc" != 0 ]]; then exit "$retry_gh_rc"; fi
  exit 1
fi

# Idempotent same-SHA approve retry: skip model call, but STILL run full --enforce-pr check before publishing success (Blocker 4)
if [[ "$already_approved" == "1" ]]; then
  existing_approve_path="$(node -e 'console.log(JSON.parse(process.argv[1]).existingApprove.receiptPath)' "$incr_json")"
  existing_approve_digest="$(node -e 'console.log(JSON.parse(process.argv[1]).existingApprove.receiptDigest)' "$incr_json")"
  existing_approve_af="$(node -e 'console.log(JSON.parse(process.argv[1]).existingApprove.authorFamily)' "$incr_json")"
  existing_approve_sf="$(node -e 'console.log(JSON.parse(process.argv[1]).existingApprove.stewardFamily)' "$incr_json")"
  existing_approve_chain="$(node -e 'console.log(JSON.parse(process.argv[1]).existingApprove.reviewChainId || "")' "$incr_json")"
  run_enforce_pr_json "$existing_approve_path"
  IFS=$'\t' read -r reuse_decision reuse_summary <<<"$(classify_enforce_pr_result "$enforce_rc" "approve" "$enforce_json")"
  if [[ "$reuse_decision" != "approve" ]]; then
    echo "✗ [arch-steward-review] Reused local approve receipt rejected by --enforce-pr: ${reuse_summary:-rc=${enforce_rc}}" >&2
    if [[ "$enforce_rc" != 0 ]]; then exit "$enforce_rc"; fi
    exit 1
  fi
  heal_chain="${review_chain_resolved:-$existing_approve_chain}"
  heal_rc=0
  retry_gh_rc=0
  retry_export_rc=0
  heal_chain_index "$heal_chain" "$existing_approve_path" || heal_rc=$?
  if [[ "$heal_rc" != 0 ]]; then
    echo "⚠ [arch-steward-review] 重试修复批准链索引失败 (rc=${heal_rc})" >&2
  fi
  echo "[arch-steward-review] Reusing verified same-SHA approve receipt (no model call): ${existing_approve_path}"
  if [[ "$publish_gh" == 1 && "$heal_rc" == 0 ]]; then
    publish_github_steward_status "success" "approve" "$head_sha" "$existing_approve_af" "$existing_approve_sf" "$existing_approve_digest" || retry_gh_rc=$?
  fi
  copy_export_receipt "$existing_approve_path" "$export_out_path" "$auth_receipt_dir" || retry_export_rc=$?
  if [[ "$retry_gh_rc" != 0 ]]; then exit "$retry_gh_rc"; fi
  if [[ "$heal_rc" != 0 ]]; then exit "$heal_rc"; fi
  if [[ "$retry_export_rc" != 0 ]]; then exit "$retry_export_rc"; fi
  exit 0
fi

if [[ "$dry_run" == 0 && "$print_prompt" == 0 && "$round_index" -gt 1 && ( -z "$prior_head_sha" || -z "$resume_session_id" ) ]]; then
  echo "✗ [arch-steward-review] STEWARD-SESSION-UNRESUMABLE: round ${round_index} requires both priorHeadSha and resumableSessionId; escalate for human adjudication" >&2
  exit 1
fi

# 2. Build standardized 4-dimension Architecture Steward prompt
prompt="$(cat <<EOF
你是 OpenClaude V5 的「跨家族架构看护员（Architecture Steward）」。
你的职责与开发实现者严格分离：你是独立、只读、具备**不可被开发队长单方驳回的硬否决权（Hard Veto）**的架构守门员。

审查元数据：
- 仓库提交范围：\`git diff ${base_sha}..${head_sha}\`（${diff_stat:-stat unavailable}）
- 精确绑定提交：\`headSha=${head_sha}\` / \`baseSha=${base_sha}\`
- 审查轮次：Round ${round_index} / ${max_rounds}${prior_head_sha:+（同会话增量复核上轮 ${prior_head_sha:0:12}）}
- 开发模型 / 家族：\`${author_model}\`（\`${author_family}\`）
- 看护员模型 / 家族：\`${steward_model}\`（\`${steward_family}\`）
- 机械触发的结构风险规则：
${hits_markdown}

你必须围绕以下 **4 个核心架构维度** 逐项审阅 \`git diff ${base_sha}..${head_sha}\` 与直接受影响的调用方：
1. \`godClassAppend\`（上帝类局部追加）：是否把新功能/新状态/新分支硬塞进 \`arch/append-magnets.json\` Top-20 追加磁铁或巨型文件，而非通过 Strangler Fig 抽离到独立子模块？
2. \`wheelReinvention\`（重复造轮子）：是否重新实现了 \`@openclaude/kernel\` 或既有公共工具，或引入了 >=12 行复制粘贴克隆块？
3. \`boundaryIntegrity\`（分层/子域边界破损）：是否破坏 \`arch/modules.json\` 的单向分层 / 进程作用域 / 模块内子域边界，或破坏 \`arch/gate-couplings.json\` 门耦合，或越权触碰 T2 核心路径（gateway/protocol/storage/billing/migrations/deploy）而未守恒不变量？
4. \`complexityDrift\`（无谓复杂度膨胀）：是否引入 >100 行或 \`CC_direct > 20\` 的复杂函数、深层嵌套、或可避免的状态/分支膨胀？${incremental_section}

硬性裁决规则：
- 存在任意 P0/P1 真实架构阻断项时，必须输出 \`"verdict": "veto"\` 并在 \`blockers\` 中列出具体 \`location\`、\`reason\` 与 \`remediation\`。
- 若四维均无阻断项（可附非阻断 \`concern\` 建议），输出 \`"verdict": "approve"\` 且 \`"blockers": []\`。
- 只输出严格合法的单个 JSON 对象（不要额外解释散文），格式如下：
{
  "verdict": "approve" | "veto",
  "dimensions": {
    "godClassAppend": { "status": "pass" | "concern" | "veto", "notes": "..." },
    "wheelReinvention": { "status": "pass" | "concern" | "veto", "notes": "..." },
    "boundaryIntegrity": { "status": "pass" | "concern" | "veto", "notes": "..." },
    "complexityDrift": { "status": "pass" | "concern" | "veto", "notes": "..." }
  },
  "blockers": [
    {
      "dimension": "godClassAppend" | "wheelReinvention" | "boundaryIntegrity" | "complexityDrift",
      "severity": "P0" | "P1",
      "location": "path/to/file.ts:123",
      "reason": "...",
      "remediation": "..."
    }
  ]
}
EOF
)"

if [[ "$print_prompt" == 1 ]]; then
  printf '%s\n' "$prompt"
  exit 0
fi

# 3. Dry-run mode: emit NON-PRODUCTION dry-run preview artifact ONLY (never approve, never sign, never publish!)
if [[ "$dry_run" == 1 ]]; then
  dry_out="${export_out_path:-${TMPDIR:-/tmp}/arch-steward-dry-run-${head_sha:0:12}.json}"
  now_iso="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  mkdir -p "$(dirname "$dry_out")"
  node -e '
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
    const [outFile, headSha, baseSha, authorModel, authorFamily, stewardModel, stewardFamily, triggersJson, nowIso] = process.argv.slice(1);
    const preview = {
      schemaVersion: "oc.v5.arch-steward-dry-run/1",
      dryRun: true,
      note: "NON-PRODUCTION DRY-RUN PREVIEW ONLY — hard-rejected by check-cross-family-audit.ts --enforce-commit/--enforce-pr.",
      headSha, baseSha, authorModel, authorFamily, stewardModel, stewardFamily,
      verdict: "dry-run-preview",
      triggers: JSON.parse(triggersJson),
      dimensions: {
        godClassAppend: { status: "concern", notes: "[dry-run] preview only — no cross-family model executed" },
        wheelReinvention: { status: "concern", notes: "[dry-run] preview only — no cross-family model executed" },
        boundaryIntegrity: { status: "concern", notes: "[dry-run] preview only — no cross-family model executed" },
        complexityDrift: { status: "concern", notes: "[dry-run] preview only — no cross-family model executed" }
      },
      blockers: [],
      usageEvidence: {
        jobId: `dry-run-${headSha.slice(0, 12)}`,
        sessionKey: `steward-dry-run:${stewardFamily}`,
        timestamp: nowIso,
        provider: "dry-run",
        command: "scripts/arch-steward-review.sh --dry-run"
      }
    };
    const dir = path.dirname(outFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(outFile)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(preview, null, 2)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, outFile);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  ' "$dry_out" "$head_sha" "$base_sha" "$author_model" "$author_family" "$steward_model" "$steward_family" "$triggers_json" "$now_iso"

  echo "[arch-steward-review] DRY-RUN preview written (NON-PRODUCTION; rejected by --enforce-commit):"
  echo "  headSha      : $head_sha"
  echo "  baseSha      : $base_sha"
  echo "  pair         : $author_model ($author_family) -> $steward_model ($steward_family)"
  echo "  triggers     : ${triggers_csv:-none (low-risk)}"
  echo "  previewOut   : $dry_out"
  exit 0
fi

# 4. Execute cross-family review (Round 1 fresh session; Round 2 true same-session resume)
tmp_raw="$(mktemp)"
tmp_unsigned="$(mktemp)"
tmp_events="$(mktemp)"
tmp_session_meta="$(mktemp)"
tmp_signed=""
cleanup() { rm -f "$tmp_raw" "$tmp_unsigned" "$tmp_events" "$tmp_session_meta" ${tmp_signed:+"$tmp_signed"}; }
trap cleanup EXIT

job_id="steward-${head_sha:0:12}-$(date -u +%Y%m%d%H%M%S)"
session_key="arch-steward:${steward_family}:${head_sha:0:12}"
captured_session_id=""
resumed_from_session_id=""
session_resumed="0"
invoked_cmd=""

case "$effective_channel" in
  command)
    [[ -n "${OC_STEWARD_REVIEW_CMD:-}" ]] || die "--channel command 需要设置环境变量 OC_STEWARD_REVIEW_CMD"
    invoked_cmd="$OC_STEWARD_REVIEW_CMD"
    if [[ -n "$resume_session_id" ]]; then
      if ! printf '%s\n' "$prompt" | env \
        STEWARD_HEAD_SHA="$head_sha" \
        STEWARD_BASE_SHA="$base_sha" \
        STEWARD_MODEL="$steward_model" \
        STEWARD_FAMILY="$steward_family" \
        AUTHOR_MODEL="$author_model" \
        AUTHOR_FAMILY="$author_family" \
        STEWARD_ROUND_INDEX="$round_index" \
        STEWARD_PRIOR_HEAD_SHA="$prior_head_sha" \
        STEWARD_REVIEW_CHAIN="$review_chain_resolved" \
        STEWARD_RESUME_SESSION_ID="$resume_session_id" \
        STEWARD_SESSION_META_FILE="$tmp_session_meta" \
        bash -c "$OC_STEWARD_REVIEW_CMD" > "$tmp_raw"; then
        echo "✗ [arch-steward-review] STEWARD-SESSION-RESUME-FAILED: command channel failed resuming session ${resume_session_id}; escalate for human adjudication" >&2
        exit 1
      fi
      confirmed_sid="$(head -n 1 "$tmp_session_meta" 2>/dev/null | tr -d '\r\n' || true)"
      if [[ "$confirmed_sid" != "$resume_session_id" ]]; then
        echo "✗ [arch-steward-review] STEWARD-SESSION-RESUME-MISMATCH: command channel did not confirm resumed session ${resume_session_id} (got ${confirmed_sid:-empty}); escalate for human adjudication" >&2
        exit 1
      fi
      captured_session_id="$resume_session_id"
      resumed_from_session_id="$resume_session_id"
      session_key="command:${resume_session_id}"
      session_resumed="1"
    else
      printf '%s\n' "$prompt" | env \
        STEWARD_HEAD_SHA="$head_sha" \
        STEWARD_BASE_SHA="$base_sha" \
        STEWARD_MODEL="$steward_model" \
        STEWARD_FAMILY="$steward_family" \
        AUTHOR_MODEL="$author_model" \
        AUTHOR_FAMILY="$author_family" \
        STEWARD_ROUND_INDEX="$round_index" \
        STEWARD_PRIOR_HEAD_SHA="$prior_head_sha" \
        STEWARD_REVIEW_CHAIN="$review_chain_resolved" \
        STEWARD_RESUME_SESSION_ID="" \
        STEWARD_SESSION_META_FILE="$tmp_session_meta" \
        bash -c "$OC_STEWARD_REVIEW_CMD" > "$tmp_raw"
      captured_session_id="$(head -n 1 "$tmp_session_meta" 2>/dev/null | tr -d '\r\n' || true)"
      if [[ -n "$captured_session_id" ]]; then
        session_key="command:${captured_session_id}"
      fi
    fi
    ;;
  codex)
    command -v codex >/dev/null 2>&1 || die "未找到 codex CLI（可设置 OC_STEWARD_REVIEW_CMD 或使用 --channel command）"
    if [[ -n "$resume_session_id" ]]; then
      invoked_cmd="codex exec resume $resume_session_id -m $steward_model -c sandbox_mode=\"read-only\" --json"
      if ! (cd "$root" && printf '%s\n' "$prompt" | codex exec resume "$resume_session_id" -m "$steward_model" -c 'sandbox_mode="read-only"' --json -o "$tmp_raw" - > "$tmp_events"); then
        echo "✗ [arch-steward-review] STEWARD-SESSION-RESUME-FAILED: codex failed to resume session ${resume_session_id}; escalate for human adjudication" >&2
        exit 1
      fi
      if ! resumed_tid="$(extract_codex_session_id "$tmp_events")"; then
        echo "✗ [arch-steward-review] STEWARD-SESSION-RESUME-MISMATCH: conflicting codex session events while resuming ${resume_session_id}; escalate for human adjudication" >&2
        exit 1
      fi
      if [[ -z "$resumed_tid" || "$resumed_tid" != "$resume_session_id" ]]; then
        echo "✗ [arch-steward-review] STEWARD-SESSION-RESUME-MISMATCH: expected explicit codex session ${resume_session_id}, got ${resumed_tid:-empty}; escalate for human adjudication" >&2
        exit 1
      fi
      captured_session_id="$resume_session_id"
      resumed_from_session_id="$resume_session_id"
      session_key="codex:${resume_session_id}"
      session_resumed="1"
    else
      invoked_cmd="codex exec --json -s read-only -m $steward_model"
      (cd "$root" && printf '%s\n' "$prompt" | codex exec --json -s read-only -m "$steward_model" -o "$tmp_raw" - > "$tmp_events")
      if ! captured_session_id="$(extract_codex_session_id "$tmp_events")"; then
        echo "✗ [arch-steward-review] STEWARD-SESSION-MISMATCH: conflicting codex session events during Round 1" >&2
        exit 1
      fi
      if [[ -n "$captured_session_id" ]]; then
        session_key="codex:${captured_session_id}"
      fi
    fi
    ;;
  agy)
    if [[ -n "$resume_session_id" ]]; then
      echo "✗ [arch-steward-review] STEWARD-SESSION-UNRESUMABLE: agy channel cannot resume session ${resume_session_id}; escalate for human adjudication" >&2
      exit 1
    fi
    if command -v agy >/dev/null 2>&1; then
      invoked_cmd="agy --model $steward_model"
      (cd "$root" && printf '%s\n' "$prompt" | agy --model "$steward_model" > "$tmp_raw")
    else
      die "未找到 agy CLI 跨家族审查通道（可配置 OC_STEWARD_REVIEW_CMD 接入平台跨家族 delegate 通道）"
    fi
    ;;
esac

# 5. Parse real cross-family model JSON verdict and assemble production ArchStewardReceipt
now_iso="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
node -e '
  const fs = require("node:fs");
  const [
    rawFile, headSha, baseSha, authorModel, authorFamily, stewardModel, stewardFamily,
    triggersJson, jobId, sessionKey, nowIso, channel, invokedCmd,
    reviewChain, roundIndexStr, priorHeadSha, resumableSessionId, resumedFromSessionId, sessionResumedStr
  ] = process.argv.slice(1);
  const text = fs.readFileSync(rawFile, "utf8").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("steward output did not contain a valid JSON object");
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1));
  if (parsed.verdict !== "approve" && parsed.verdict !== "veto") {
    throw new Error(`steward verdict must be "approve" or "veto", got ${JSON.stringify(parsed.verdict)}`);
  }
  const VALID_DIMS = new Set(["godClassAppend", "wheelReinvention", "boundaryIntegrity", "complexityDrift"]);
  const dimsObj = parsed.dimensions && typeof parsed.dimensions === "object" ? parsed.dimensions : {};
  const hasVetoDim = [...VALID_DIMS].some((k) => dimsObj[k]?.status === "veto");
  const blockers = Array.isArray(parsed.blockers) ? parsed.blockers : null;
  if (blockers === null) {
    throw new Error("steward output blockers must be an array");
  }
  if (parsed.verdict === "veto" || hasVetoDim) {
    if (blockers.length === 0) {
      throw new Error("steward veto verdict requires at least one structured blocker (non-empty blockers array)");
    }
    for (const [idx, b] of blockers.entries()) {
      if (
        !b || typeof b !== "object" ||
        !VALID_DIMS.has(b.dimension) ||
        (b.severity !== "P0" && b.severity !== "P1") ||
        typeof b.location !== "string" || !b.location.trim() ||
        typeof b.reason !== "string" || !b.reason.trim()
      ) {
        throw new Error(`steward blocker[${idx}] is missing valid dimension/severity/location/reason`);
      }
    }
  }
  const usageEvidence = {
    jobId,
    sessionKey,
    ...(resumableSessionId ? { resumableSessionId } : {}),
    ...(resumedFromSessionId ? { resumedFromSessionId } : {}),
    ...(sessionResumedStr === "1" ? { sessionResumed: true } : {}),
    timestamp: nowIso,
    provider: channel,
    command: invokedCmd
  };
  const receipt = {
    schemaVersion: "oc.v5.arch-steward-receipt/1",
    headSha,
    baseSha,
    ...(reviewChain ? { reviewChainId: reviewChain } : {}),
    roundIndex: Number.parseInt(roundIndexStr, 10) || 1,
    ...(priorHeadSha ? { priorHeadSha } : {}),
    authorModel,
    authorFamily,
    stewardModel,
    stewardFamily,
    verdict: parsed.verdict,
    triggers: JSON.parse(triggersJson),
    dimensions: parsed.dimensions,
    blockers,
    usageEvidence
  };
  process.stdout.write(JSON.stringify(receipt, null, 2));
' "$tmp_raw" "$head_sha" "$base_sha" "$author_model" "$author_family" "$steward_model" "$steward_family" \
  "$triggers_json" "$job_id" "$session_key" "$now_iso" "$effective_channel" "$invoked_cmd" \
  "$review_chain_resolved" "$round_index" "$prior_head_sha" "$captured_session_id" "$resumed_from_session_id" "$session_resumed" \
  > "$tmp_unsigned"

mkdir -p "$auth_receipt_dir"
tmp_signed="${auth_receipt_path}.tmp.$$"
run_tsx "$AUDIT_SCRIPT" --sign-receipt "$tmp_unsigned" --out "$tmp_signed" "${hmac_args[@]}"
chmod 0644 "$tmp_signed" 2>/dev/null || true

# 6. Mechanically enforce receipt BEFORE installing; install veto ONLY on pure valid HARD-VETO (Blocker 6)
run_enforce_pr_json "$tmp_signed"
receipt_meta="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log([String(d.verdict || "veto"), String(d.receiptDigest || "")].join("\t"));' "$tmp_signed")"
IFS=$'\t' read -r receipt_verdict receipt_digest <<<"$receipt_meta"
IFS=$'\t' read -r install_decision enforce_summary <<<"$(classify_enforce_pr_result "$enforce_rc" "$receipt_verdict" "$enforce_json")"

if [[ -n "$enforce_summary" && "$install_decision" != "approve" ]]; then
  echo "✗ [arch-steward-review] ${enforce_summary}" >&2
fi

installed_auth=0
chain_rc=0
gh_rc=0
export_rc=0
if [[ "$install_decision" == "approve" || "$install_decision" == "veto" ]]; then
  run_tsx "$INCREMENTAL_SCRIPT" assert-can-install \
    --root "$root" \
    --head-sha "$head_sha" \
    --receipt-dir "$auth_receipt_dir" \
    --new-verdict "$receipt_verdict" \
    "${hmac_args[@]}" || exit 1
  mv -f "$tmp_signed" "$auth_receipt_path"
  tmp_signed=""
  installed_auth=1
  echo "[arch-steward-review] Production receipt written: $auth_receipt_path"
  heal_chain_index "$review_chain_resolved" "$auth_receipt_path" || chain_rc=$?
  if [[ "$chain_rc" != 0 ]]; then
    echo "⚠ [arch-steward-review] 链索引写入失败 (rc=${chain_rc})" >&2
  fi
else
  echo "✗ [arch-steward-review] Refusing to install invalid receipt (verdict=${receipt_verdict}, rc=${enforce_rc}); existing authoritative state preserved for retry" >&2
fi

if [[ "$publish_gh" == 1 && "$installed_auth" == 1 ]]; then
  if [[ "$install_decision" == "approve" && "$chain_rc" == 0 ]]; then
    publish_github_steward_status "success" "approve" "$head_sha" "$author_family" "$steward_family" "$receipt_digest" || gh_rc=$?
  elif [[ "$install_decision" == "veto" ]]; then
    publish_github_steward_status "failure" "veto" "$head_sha" "$author_family" "$steward_family" "$receipt_digest" || gh_rc=$?
  fi
fi

if [[ "$installed_auth" == 1 ]]; then
  copy_export_receipt "$auth_receipt_path" "$export_out_path" "$auth_receipt_dir" || export_rc=$?
fi

if [[ "$gh_rc" != 0 ]]; then exit "$gh_rc"; fi
if [[ "$enforce_rc" != 0 ]]; then exit "$enforce_rc"; fi
if [[ "$install_decision" != "approve" ]]; then exit 1; fi
if [[ "$chain_rc" != 0 ]]; then exit "$chain_rc"; fi
if [[ "$export_rc" != 0 ]]; then exit "$export_rc"; fi
exit 0
