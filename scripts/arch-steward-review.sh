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

copy_export_receipt() {
  local src="$1"
  local dst="$2"
  [[ -n "$dst" ]] || return 0
  local same=""
  same="$(node -e '
    const fs = require("node:fs"), path = require("node:path");
    const canon = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    process.stdout.write(canon(process.argv[1]) === canon(process.argv[2]) ? "1" : "0");
  ' "$src" "$dst")"
  if [[ "$same" == "1" ]]; then return 0; fi
  mkdir -p "$(dirname "$dst")"
  local tmp_copy="${dst}.tmp.$$"
  cp "$src" "$tmp_copy"
  chmod 0644 "$tmp_copy" 2>/dev/null || true
  mv -f "$tmp_copy" "$dst"
}

publish_github_steward_status() {
  local state="$1" verdict="$2" sha="$3" a_fam="$4" s_fam="$5" digest_full="$6"
  local resolved_repo=""
  resolved_repo="$(resolve_github_repo_slug "$gh_repo")"
  [[ -n "$resolved_repo" ]] || die "--publish-github-status 需要 --github-repo <owner/repo>（或 GITHUB_REPOSITORY / GH_REPO）"
  command -v gh >/dev/null 2>&1 || die "--publish-github-status 需要 PATH 中可用的 gh CLI"
  local digest_short=""
  digest_short="$(node -e 'const [a, h] = String(process.argv[1] || "").split(":"); process.stdout.write(`${a}:${(h || "").slice(0, 16)}`);' "$digest_full")"
  local gh_desc="verdict=${verdict} sha=${sha:0:12} author=${a_fam} steward=${s_fam} digest=${digest_short}"
  gh api -X POST "repos/${resolved_repo}/statuses/${sha}" \
    -f state="$state" \
    -f context="oc-v5/arch-steward" \
    -f description="${gh_desc:0:140}" >/dev/null || die "发布 GitHub status oc-v5/arch-steward 失败 (${resolved_repo}@${sha})"
  echo "[arch-steward-review] Published GitHub status oc-v5/arch-steward (${state}/${verdict}) on ${resolved_repo}@${sha:0:12}"
}

extract_codex_session_id() {
  local events_file="$1"
  node -e '
    const fs = require("node:fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const id = ev?.thread_id || ev?.session_id || ev?.thread?.id || ev?.payload?.session_id || ev?.payload?.id;
      if (typeof id === "string" && id.trim()) { process.stdout.write(id.trim()); break; }
    }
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
base_sha="$(node -e 'console.log(JSON.parse(process.argv[1]).baseSha)' "$risk_json")"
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

# 1b. Fast exit BEFORE locking/round check if zero structural risk triggers fired
if [[ "$dry_run" == 0 && "$print_prompt" == 0 && "$requires_steward" == "0" ]]; then
  echo "[arch-steward-review] LOW-RISK FAST PASS: 0/6 structural risk triggers fired for ${base_sha:0:12}..${head_sha:0:12}; skipping LLM review."
  exit 0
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

# 1c. Hierarchical exclusive lock (chain -> sha) for production runs (B2)
if [[ "$dry_run" == 0 && "$print_prompt" == 0 ]]; then
  lock_args=(lock-keys --root "$root" --head-sha "$head_sha" --head-ref "$head_ref" --receipt-dir "$auth_receipt_dir")
  [[ -n "$review_chain" ]] && lock_args+=(--review-chain "$review_chain")
  lock_json="$(run_tsx "$INCREMENTAL_SCRIPT" "${lock_args[@]}")" || exit $?
  locks_dir="$(node -e 'console.log(JSON.parse(process.argv[1]).locksDir || "")' "$lock_json")"
  chain_lock_file="$(node -e 'console.log(JSON.parse(process.argv[1]).chainLockFile || "")' "$lock_json")"
  sha_lock_file="$(node -e 'console.log(JSON.parse(process.argv[1]).shaLockFile || "")' "$lock_json")"
  mkdir -p "$locks_dir"
  if command -v flock >/dev/null 2>&1; then
    if [[ -n "$chain_lock_file" ]]; then
      exec 8>"$chain_lock_file"
      flock -x 8
    fi
    exec 9>"$sha_lock_file"
    flock -x 9
  fi
fi

# 1d. Native 1+1 hard cap, review-chain state, same-SHA veto & same-session verification (OCV5-949)
prep_args=(
  prepare
  --root "$root"
  --base-sha "$base_sha"
  --head-sha "$head_sha"
  --head-ref "$head_ref"
  --receipt-dir "$auth_receipt_dir"
  --prior-receipt "$prior_receipt"
  --max-rounds "$max_rounds"
  --steward-model "$steward_model"
  --steward-family "$steward_family"
  --channel "$effective_channel"
)
[[ -n "$export_out_path" ]] && prep_args+=(--out-path "$export_out_path")
[[ -n "$review_chain" ]] && prep_args+=(--review-chain "$review_chain")
[[ -n "$effective_hmac_key_file" ]] && prep_args+=(--hmac-key-file "$effective_hmac_key_file")
if [[ "$unsafe_test_skip_owner" == 1 || "${OC_STEWARD_UNSAFE_TEST_SKIP_OWNER:-0}" == 1 ]]; then
  prep_args+=(--unsafe-test-skip-owner)
fi
if [[ "$dry_run" == 1 || "$print_prompt" == 1 ]]; then
  prep_args+=(--read-only)
fi

incr_json="$(run_tsx "$INCREMENTAL_SCRIPT" "${prep_args[@]}")" || exit $?
already_vetoed="$(node -e 'console.log(JSON.parse(process.argv[1]).alreadyVetoed ? "1" : "0")' "$incr_json")"
round_index="$(node -e 'console.log(JSON.parse(process.argv[1]).roundIndex || 1)' "$incr_json")"
review_chain_resolved="$(node -e 'console.log(JSON.parse(process.argv[1]).reviewChainId || "")' "$incr_json")"
prior_head_sha="$(node -e 'console.log(JSON.parse(process.argv[1]).priorHeadSha || "")' "$incr_json")"
resume_session_id="$(node -e 'console.log(JSON.parse(process.argv[1]).resumeSessionId || "")' "$incr_json")"
incremental_section="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).incrementalPromptSection || "")' "$incr_json")"

# B5: Existing verified same-SHA veto blocks LLM re-invocation, but allows idempotent GH failure republish
if [[ "$already_vetoed" == "1" ]]; then
  existing_veto_path="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.receiptPath)' "$incr_json")"
  existing_veto_digest="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.receiptDigest)' "$incr_json")"
  existing_veto_af="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.authorFamily)' "$incr_json")"
  existing_veto_sf="$(node -e 'console.log(JSON.parse(process.argv[1]).existingVeto.stewardFamily)' "$incr_json")"
  echo "✗ [arch-steward-review] STEWARD-HARD-VETO: commit ${head_sha:0:12} already has a verified local veto receipt (${existing_veto_path}); resolve blockers in a new commit" >&2
  copy_export_receipt "$existing_veto_path" "$export_out_path"
  if [[ "$publish_gh" == 1 ]]; then
    publish_github_steward_status "failure" "veto" "$head_sha" "$existing_veto_af" "$existing_veto_sf" "$existing_veto_digest"
  fi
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
    const fs = require("node:fs");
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
    fs.writeFileSync(outFile, `${JSON.stringify(preview, null, 2)}\n`, "utf8");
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
      resumed_tid="$(extract_codex_session_id "$tmp_events")"
      if [[ -n "$resumed_tid" && "$resumed_tid" != "$resume_session_id" ]]; then
        echo "✗ [arch-steward-review] STEWARD-SESSION-RESUME-MISMATCH: expected codex session ${resume_session_id}, got ${resumed_tid}; escalate for human adjudication" >&2
        exit 1
      fi
      captured_session_id="$resume_session_id"
      resumed_from_session_id="$resume_session_id"
      session_key="codex:${resume_session_id}"
      session_resumed="1"
    else
      invoked_cmd="codex exec --json -s read-only -m $steward_model"
      (cd "$root" && printf '%s\n' "$prompt" | codex exec --json -s read-only -m "$steward_model" -o "$tmp_raw" - > "$tmp_events")
      captured_session_id="$(extract_codex_session_id "$tmp_events")"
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
    blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
    usageEvidence
  };
  process.stdout.write(JSON.stringify(receipt, null, 2));
' "$tmp_raw" "$head_sha" "$base_sha" "$author_model" "$author_family" "$steward_model" "$steward_family" \
  "$triggers_json" "$job_id" "$session_key" "$now_iso" "$effective_channel" "$invoked_cmd" \
  "$review_chain_resolved" "$round_index" "$prior_head_sha" "$captured_session_id" "$resumed_from_session_id" "$session_resumed" \
  > "$tmp_unsigned"

mkdir -p "$auth_receipt_dir"
hmac_args=()
[[ -n "$effective_hmac_key_file" ]] && hmac_args+=(--hmac-key-file "$effective_hmac_key_file")
if [[ "$unsafe_test_skip_owner" == 1 || "${OC_STEWARD_UNSAFE_TEST_SKIP_OWNER:-0}" == 1 ]]; then
  hmac_args+=(--unsafe-test-skip-owner)
fi

tmp_signed="${auth_receipt_path}.tmp.$$"
run_tsx "$AUDIT_SCRIPT" --sign-receipt "$tmp_unsigned" --out "$tmp_signed" "${hmac_args[@]}"
chmod 0644 "$tmp_signed" 2>/dev/null || true

# 6. Mechanically enforce receipt BEFORE installing; enforce veto-wins inside lock; update chain index; copy --out
# Use --enforce-pr so stacked R1 veto -> R2 fix commit on a PR branch is verified on exact headSha (matching PR CI)
# while still failing closed on same-SHA local host veto, schema/trigger/cross-family/HMAC errors.
enforce_args=(--enforce-pr --root "$root" --base "$base_sha" --head "$head_sha" --receipt "$tmp_signed" --receipt-dir "$auth_receipt_dir" "${hmac_args[@]}")
enforce_rc=0
run_tsx "$AUDIT_SCRIPT" "${enforce_args[@]}" || enforce_rc=$?
receipt_meta="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log([String(d.verdict || "veto"), String(d.receiptDigest || "")].join("\t"));' "$tmp_signed")"
IFS=$'\t' read -r receipt_verdict receipt_digest <<<"$receipt_meta"

if [[ "$enforce_rc" == 0 || "$receipt_verdict" == "veto" ]]; then
  run_tsx "$INCREMENTAL_SCRIPT" assert-can-install \
    --root "$root" \
    --head-sha "$head_sha" \
    --receipt-dir "$auth_receipt_dir" \
    --new-verdict "$receipt_verdict" \
    "${hmac_args[@]}" || exit 1
  mv -f "$tmp_signed" "$auth_receipt_path"
  tmp_signed=""
  echo "[arch-steward-review] Production receipt written: $auth_receipt_path"
  if [[ -n "$review_chain_resolved" ]]; then
    run_tsx "$INCREMENTAL_SCRIPT" record-chain \
      --root "$root" \
      --receipt-dir "$auth_receipt_dir" \
      --review-chain "$review_chain_resolved" \
      --receipt-path "$auth_receipt_path" \
      "${hmac_args[@]}"
  fi
  copy_export_receipt "$auth_receipt_path" "$export_out_path"
fi

if [[ "$publish_gh" == 1 ]]; then
  if [[ "$enforce_rc" == 0 && "$receipt_verdict" == "approve" ]]; then
    publish_github_steward_status "success" "approve" "$head_sha" "$author_family" "$steward_family" "$receipt_digest"
  else
    publish_github_steward_status "failure" "veto" "$head_sha" "$author_family" "$steward_family" "$receipt_digest"
  fi
fi

exit "$enforce_rc"
