#!/usr/bin/env bash
# v5-selfhost-master-release-lib.sh — 阶段 1:只建不可变 master release,不切 live。
# 由 deploy-v5-selfhost.sh source。禁止在已有 rel-* 里 npm ci;半成品永不叫 rel-*。
# 日志一律 stderr,避免将来落入命令替换。

# 独立于 runtime-releases。不要跟 /var/lib/openclaude-v5-selfhost/runtime-releases 混用。
MASTER_RELEASES_ROOT="${MASTER_RELEASES_ROOT:-/opt/openclaude/openclaude-v5-selfhost-releases}"
MASTER_LIVE_LINK="${MASTER_LIVE_LINK:-/opt/openclaude/openclaude-v5-selfhost-live}"
MASTER_RELEASE_COMPLETE_SCHEMA_VERSION=2
# 内部变量无条件清空,不继承环境。继承的 MASTER_STAGING 曾让 --status 的 EXIT
# 无边界 rm -rf 任意目录(含 git 工作树 / 仍被 bind 的 release)。
MASTER_STAGING=""
MASTER_STAGING_DEV=""
MASTER_STAGING_INO=""
# 发布门的私有 TMPDIR(tsx 编译缓存落在里面)。同样不继承环境,理由同 MASTER_STAGING。
MASTER_GATE_TMPDIR=""
MASTER_GATE_TMP_PREFIX="${MASTER_GATE_TMP_PREFIX:-/tmp/oc-selfhost-gate-tmp}"
BUILT_MASTER_RELEASE="${BUILT_MASTER_RELEASE:-}"
# Internal same-process seal provenance; never inherit from external env.
BUILT_MASTER_RELEASE_DIR=""
BUILT_MASTER_RELEASE_ARTIFACT_SHA256=""
MASTER_DEPS_MODE="${MASTER_DEPS_MODE:-}"
MASTER_DEPS_ELAPSED_S="${MASTER_DEPS_ELAPSED_S:-}"
MASTER_FRONTEND_ELAPSED_S="${MASTER_FRONTEND_ELAPSED_S:-}"
BREAKGLASS_ROOT="${BREAKGLASS_ROOT:-/opt/openclaude/v5-selfhost-breakglass}"
CUTOVER_GRACE_FILE="${CUTOVER_GRACE_FILE:-/run/openclaude-v5-selfhost/cutover-grace-until}"
CUTOVER_GRACE_SEC="${CUTOVER_GRACE_SEC:-90}"
CUTOVER_HAS_MIGRATION="${CUTOVER_HAS_MIGRATION:-0}"
CUTOVER_MIGRATION_FILES="${CUTOVER_MIGRATION_FILES:-}"
CUTOVER_UNIT_SNAP="${CUTOVER_UNIT_SNAP:-}"
SURVIVOR_STATE="${SURVIVOR_STATE:-/run/openclaude-v5-selfhost/cutover-survivor.state}"
SURVIVOR_COMMITTED="${SURVIVOR_COMMITTED:-/run/openclaude-v5-selfhost/cutover-survivor.committed}"

source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-host-log-policy.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-model-policy.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-cutover-units.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-gate-receipts.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-build-jobs.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-load-budget.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-selfhost-governance-gates.sh"

mlog() { echo "$*" >&2; }

# shellcheck source=scripts/lib/master-release/01-staging-and-artifact.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/master-release/01-staging-and-artifact.sh"

# OCV5-581: L0 发车预检(只读)。构建前一次报出全部确定性前置缺口,不再等列车跑到对应的门才逐个暴露。
# 不替代任何门:迁移门、Box 门、磁盘门照常在原位置再跑一遍。
# shellcheck source=scripts/lib/v5-release-preflight.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-release-preflight.sh"

# shellcheck source=scripts/lib/master-release/02-preflight-and-frontend.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/master-release/02-preflight-and-frontend.sh"

build_master_release() {
  local full_sha short_sha ts staging reldir donor t0 t1 build_id web_key web_donor
  MASTER_GATE_RECEIPT_IDS=""
  MASTER_GATE_RECEIPT_SHA=""
  MASTER_LOCAL_GATE_CACHE_READY=0
  MASTER_LOCAL_GATE_PLAN_FILE=""
  MASTER_LOCAL_GATE_SHA=""
  BUILT_MASTER_RELEASE=""
  BUILT_MASTER_RELEASE_DIR=""
  BUILT_MASTER_RELEASE_ARTIFACT_SHA256=""
  MASTER_DEPS_MODE=""
  MASTER_DEPS_ELAPSED_S=""
  MASTER_FRONTEND_ELAPSED_S=""
  MASTER_FRONTEND_TSC_S=""
  MASTER_FRONTEND_MODE=""

  # Explicit invocation pin; build-master-only keeps the no-argument HEAD snapshot.
  full_sha="${1:-$(git -c safe.directory='*' -C "$REPO_ROOT" rev-parse HEAD)}"
  [[ "$full_sha" =~ ^[0-9a-f]{40}$ ]] || die "source commit 不是 40 位 hex: $full_sha"
  short_sha="$(git -c safe.directory='*' -C "$REPO_ROOT" rev-parse --short=9 "$full_sha")"
  ts="$(date -u +%Y%m%d-%H%M%S)"
  staging="$MASTER_RELEASES_ROOT/.staging-${short_sha}-$$-${ts}"
  reldir="$MASTER_RELEASES_ROOT/rel-${short_sha}-${ts}"

  mlog "── build_master_release staging→$reldir (pinned $short_sha) ──"
  if [[ "${DRY:-0}" == 1 ]]; then
    mlog "  [dry-run] git archive $full_sha → $staging; 硬链或 npm ci; Wave 1/2 governance fast gates; staging vite; .complete; mv -T → $reldir"
    BUILT_MASTER_RELEASE="$reldir"
    return 0
  fi

  # Start own-tree history before runtime/C/D children; all prior host history stays external.
  master_gate_load_budget_start
  # Shared tsx cache belongs to live services and other work; only private gate dirs are cleaned.
  assert_master_releases_disk
  command -v python3 >/dev/null 2>&1 || die "缺少 python3(算 artifact digest 需要)"
  command -v npm >/dev/null 2>&1 || die "缺少 npm"
  command -v jq >/dev/null 2>&1 || die "缺少 jq"
  [[ ! -e "$reldir" ]] || die "目标已存在,拒绝覆盖: $reldir"
  # OCV5-583 资源准入前移:主机忙(负载、被持有的 test-mutex、别的会话在跑全量测试)时,以前先建候选
  # (archive + 依赖)再在 Box 门前等最多 900s;现在先在这里等,超时就在建任何东西之前放弃。
  # Box 门前那次等待保留(构建期间可能又忙起来),通常立即通过。
  master_gate_wait_host_idle admission "$full_sha" \
    || die "发车准入:主机空闲未能确认，未建候选(live 未改)"
  # P2(OCV5-648):后台 runtime 构建在准入之后才起。先起的话它把 load1 推到 20+,准入等的就是本列车自己。
  if [[ "${MASTER_RUNTIME_BG_AFTER_ADMISSION:-0}" == 1 ]]; then
    start_runtime_release_bg "$full_sha"
  fi

  mkdir -p -- "$MASTER_RELEASES_ROOT"
  chown 0:0 -- "$MASTER_RELEASES_ROOT"
  chmod 0755 -- "$MASTER_RELEASES_ROOT"
  [[ -d "$MASTER_RELEASES_ROOT" && ! -L "$MASTER_RELEASES_ROOT" ]] \
    || die "MASTER_RELEASES_ROOT 必须是普通目录: $MASTER_RELEASES_ROOT"

  mkdir -p -- "$staging" || die "无法创建 staging $staging"
  chmod 0755 -- "$staging" || die "无法收敛 staging 权限 $staging"
  MASTER_STAGING="$(readlink -f -- "$staging")"
  [[ -n "$MASTER_STAGING" && -d "$MASTER_STAGING" ]] || die "staging 规范化失败: $staging"
  MASTER_STAGING_DEV="$(stat -c '%d' -- "$MASTER_STAGING")"
  MASTER_STAGING_INO="$(stat -c '%i' -- "$MASTER_STAGING")"
  staging="$MASTER_STAGING"
  if ! git -c safe.directory='*' -C "$REPO_ROOT" archive --format=tar "$full_sha" \
      | ( umask 022 && tar --no-same-permissions --no-same-owner -x -C "$staging" ); then
    cleanup_master_staging
    die "git archive/解包失败"
  fi
  [[ -f "$staging/package-lock.json" ]] || {
    cleanup_master_staging
    die "archive 后缺 package-lock.json"
  }
  [[ -f "$staging/deploy/v5/release-metadata.json" ]] || {
    cleanup_master_staging
    die "archive 后缺 deploy/v5/release-metadata.json"
  }

  tsum_mark B 2>/dev/null || :
  t0="$(date +%s)"
  donor="$(find_master_release_donor "$staging/package-lock.json" || true)"
  if [[ -n "$donor" && -d "$donor/node_modules" ]]; then
    if ! copy_master_donor_node_modules "$donor" "$staging"; then
      cleanup_master_staging
      die "cp -al node_modules 失败(donor=$donor)"
    fi
    MASTER_DEPS_MODE="hardlink"
    mlog "  lock 未变 → 硬链复用 node_modules ← $donor"
    if ! break_hardlink_restore_exec "$staging"; then
      cleanup_master_staging
      die "拆硬链恢复 staging 可执行位失败(donor=$donor)"
    fi
  else
    mlog "  lock 变化/无 donor/--force-npm-ci → 在 staging 内 npm ci(绝不写 rel-*)"
    if ! ( cd "$staging" && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --no-audit --no-fund ); then
      cleanup_master_staging
      die "staging npm ci 失败"
    fi
    MASTER_DEPS_MODE="npm-ci"
  fi
  t1="$(date +%s)"
  MASTER_DEPS_ELAPSED_S="$((t1 - t0))"
  mlog "  deps elapsed=${MASTER_DEPS_ELAPSED_S}s mode=$MASTER_DEPS_MODE"
  [[ -d "$staging/node_modules/tsx" ]] || {
    cleanup_master_staging
    die "staging 缺 node_modules/tsx"
  }
  if ! create_master_gate_tmpdir; then
    cleanup_master_staging
    die "无法创建发布门私有 TMPDIR(${MASTER_GATE_TMP_PREFIX}.$$.*)"
  fi
  mlog "  发布门 TMPDIR=$MASTER_GATE_TMPDIR(tsx 缓存只属于本次构建,门跑完即删)"
  # Slim runs D, SAST and DDL without C/Box receipts. Do not fetch or
  # compute those 24 unused proofs. Never carry evidence between builds.
  if [[ "${V5_SELFHOST_FULL_GOVERNANCE_GATES:-0}" == 1 ]]; then
    master_gate_receipt_prepare "$staging" "$full_sha"
  else
    master_gate_receipt_reset
  fi
  # OCV5-955 / OCV5-957: 个人版无论 Fast 还是 Full Lane，默认遵循 P0 脱重甲精简保命门
  # （仅阻断密钥 SAST + 破坏性 DDL / 迁移零缺口 + 核心构建；不因 Full Lane 复活已废除的 A0/Arch Steward/Debt-TTL/棘轮）。
  # Full Lane 的增厚保障体现在前置 GH Actions 全量 CI 绿门 + 完整外部金丝雀 C1-C3/G1/S1 验收；
  # 仅显式设 V5_SELFHOST_FULL_GOVERNANCE_GATES=1 时启用全量历史静态治理门。
  master_run_governance_fast_gates "$staging" "$full_sha" || { cleanup_master_staging; die "pinned Wave 1/2 governance fast gates 失败(live 未改)"; }
  # P3: C/D share up to three load-budgeted slots; Box/ccb-mcp stay isolated.
  # Keep literal commands in these nested functions: parity/incident gates inspect this body.
  master_job_bundles() {
    [[ "$full_gates" != 1 ]] || tsum_mark P.mcp-bundle 2>/dev/null || :
    # openclaude-memory MCP server 预编译 CJS(dist/ 被 gitignore,git archive 不带产物,
    # 必须在 staging 构建;缺产物则引擎回落 tsx ~7s 冷启动路径,故 fail-loud)。
    if [[ -f "$staging/packages/mcp-memory/scripts/build-oc-memory-mcp.sh" ]]; then
      mlog "  build oc-memory MCP bundle @ staging"
      if ! ( cd "$staging" && bash packages/mcp-memory/scripts/build-oc-memory-mcp.sh ); then
        mlog "staging oc-memory MCP bundle 构建失败"
        return 1
      fi
      [[ -s "$staging/packages/mcp-memory/dist/oc-memory-mcp.cjs" ]] || {
        mlog "构建后缺 staging packages/mcp-memory/dist/oc-memory-mcp.cjs"
        return 1
      }
    fi
    if [[ -f "$staging/packages/mcp-memory/scripts/build-oc-memory-cli.sh" ]]; then
      mlog "  build oc-memory CLI bundle @ staging"
      if ! ( cd "$staging" && bash packages/mcp-memory/scripts/build-oc-memory-cli.sh ); then
        mlog "staging oc-memory CLI bundle 构建失败"
        return 1
      fi
      [[ -s "$staging/packages/mcp-memory/dist/oc-memory.cjs" ]] || {
        mlog "构建后缺 staging packages/mcp-memory/dist/oc-memory.cjs"
        return 1
      }
    fi

    [[ "$full_gates" != 1 ]] || tsum_mark P.host-bundles 2>/dev/null || :
    if [[ -f "$staging/scripts/build-v5-selfhost-bundles.mjs" ]]; then
      local _hb_t0 _hb_t1
      _hb_t0="$(date +%s)"
      mlog "  build host runtime bundles @ staging"
      # Capture only the optional machine-readable source coordinate, never stdout/stderr.
      if ! SELFHOST_HOST_IMPORT="$(cd "$staging" && node "$staging/scripts/build-v5-selfhost-bundles.mjs" "$staging" --failure-fd3 3>&1 1>&2)"; then
        if [[ "$full_gates" != 1 && -n "$SELFHOST_HOST_IMPORT" ]]; then
          printf '%s\n' "$SELFHOST_HOST_IMPORT" >"$MASTER_GATE_TMPDIR/host-import" || return 1
        fi
        mlog "staging host runtime bundles 构建失败"
        return 1
      fi
      _hb_t1="$(date +%s)"
      if [[ "$full_gates" == 1 ]]; then
        tsum_note hostBundlesElapsedSec "$((_hb_t1 - _hb_t0))" 2>/dev/null || :
      else
        printf '%s\n' "$((_hb_t1 - _hb_t0))" >"$MASTER_GATE_TMPDIR/host-elapsed" || return 1
      fi
      mlog "  ✓ P.host-bundles elapsed=$((_hb_t1 - _hb_t0))s"
    fi
  }

  tsum_mark C.parallel 2>/dev/null || :
  MASTER_BUILD_JOB_FAILED=0
  master_job_cursor_sand() {
    mlog "  Cursor Sand InferenceService contract gate @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-cursor-sand-inference.ts ); then
      mlog "pinned Cursor Sand InferenceService contract gate 失败"
      return 1
    fi
  }
  master_job_delegate_billing() {
    mlog "  delegate engine billing requestId contract gate @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-delegate-billing-requestid.ts ); then
      mlog "pinned delegate engine billing requestId contract gate 失败"
      return 1
    fi
  }
  master_job_callback_ws() {
    mlog "  callback payload hash WS proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" node scripts/check-v5-callback-payload-hash.mjs ); then
      mlog "pinned callback payload hash WS proof 失败"
      return 1
    fi
  }
  master_job_cron_submit() {
    mlog "  cron submit durability + execution-heartbeat proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-cron-submit-boundary.ts ); then
      mlog "pinned cron submit durability boundary gate 失败"
      return 1
    fi
  }
  master_job_prompt_privacy() {
    mlog "  fresh prompt privacy lifecycle proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-prompt-privacy-proofs.ts ); then
      mlog "pinned prompt privacy lifecycle proof 失败"
      return 1
    fi
  }
  master_job_session_boundary() {
    mlog "  session workspace boundary in every engine prompt @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-session-workspace-boundary.ts ); then
      mlog "pinned session workspace boundary proof 失败"
      return 1
    fi
  }
  master_job_system_approval() {
    mlog "  durable system approval fencing proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-system-approval-proofs.ts ); then
      mlog "pinned system approval fencing proof failed"
      return 1
    fi
  }
  master_job_system_executor() {
    mlog "  independent browser approval and frozen executor proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-system-executor-proofs.ts ); then
      mlog "pinned system executor fencing proof failed"
      return 1
    fi
  }
  master_job_session_rootfix() {
    mlog "  session unavailable / data-safety rootfix contract gate @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" npx --no-install tsx scripts/check-v5-session-unavailable-rootfix.ts ); then
      mlog "pinned session unavailable / data-safety rootfix contract gate 失败"
      return 1
    fi
  }
  master_job_host_log_policy() {
    mlog "  host log policy filesystem/logrotate gate @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" bash scripts/v5-selfhost-host-log-policy.test.sh ); then
      mlog "pinned host log policy filesystem/logrotate gate 失败"
      return 1
    fi
  }
  master_job_model_policy() {
    mlog "  model policy artifact/recovery gate @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" bash scripts/v5-selfhost-model-policy.test.sh ); then
      mlog "pinned model policy artifact/recovery gate failed"
      return 1
    fi
  }
  master_job_codex_chatgpt_ws() {
    mlog "  codex-chatgpt-ws proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL -u OC_V5_PROOF_TEST_DATABASE_URL \
        npx --no-install tsx scripts/check-v5-codex-chatgpt-ws.ts ); then
      mlog "pinned imported codex-chatgpt-ws proof failed"
      return 1
    fi
  }
  master_job_platform_tool_proofs() {
    mlog "  ocv5-376 platform tool proofs @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL -u OC_V5_PROOF_TEST_DATABASE_URL \
        npx --no-install tsx scripts/check-v5-ocv5-376-platform-tool-proofs.ts ); then
      mlog "pinned imported ocv5-376-platform-tool-proofs proof failed"
      return 1
    fi
  }
  master_job_terminal_unproven() {
    mlog "  box terminal unproven probe proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL -u OC_V5_PROOF_TEST_DATABASE_URL \
        npx --no-install tsx scripts/check-v5-box-terminal-unproven-probe.ts ); then
      mlog "pinned imported box-terminal-unproven-probe proof failed"
      return 1
    fi
  }
  master_job_upload_retention() {
    mlog "  upload retention HTTP responsiveness proof @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL -u OC_V5_PROOF_TEST_DATABASE_URL \
        npx --no-install tsx scripts/check-v5-upload-retention-proof.ts ); then
      mlog "pinned upload retention HTTP responsiveness proof failed"
      return 1
    fi
  }
  # OCV5-545 / OCV5-847: 架构护栏在 pinned staging 跑强制期(--enforce),计数写进 summary.json。
  # 新增/增长违规、未清理的 stale 基线、或检查器 fail-closed(退出 2)均让列车失败。
  master_job_architecture() {
    local exec_root
    mlog "  architecture guardrails (enforced, host-pinned referee) @ pinned staging"
    exec_root="$(master_referee_prepare_exec_root "$staging" scripts/check-architecture.ts "$full_sha")" || return 1
    if ! ( cd "$exec_root" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u TSX_TSCONFIG_PATH npx --no-install tsx scripts/check-architecture.ts \
        --root "$staging" --enforce --json "$MASTER_GATE_TMPDIR/architecture.json" ); then
      mlog "pinned architecture guardrails 失败(新增/增长/过期基线违规或检查器 fail-closed)"
      return 1
    fi
  }
  # OCV5-404:committed 后会把本 release 的 watch.sh 装到宿主,所以它的判定逻辑与停用/重新武装
  # 行为必须先在 pinned staging 上过一遍。测试只写 mktemp 目录,不碰宿主标记与安装副本。
  # OCV5-418:门禁失败 stay 路径(survivor kept-failed / 维护窗口 / 列车 failed / 告警)同样先在 staging 跑。
  # OCV5-420:中途退出 / 补偿失败的列车终态(recovery_required、不结算搭车)同样先在 staging 跑。
  # OCV5-420 二期:autorecover(不等人,自动恢复/重跑/升级派 AI)与 watch.sh --auto-recover 同样先在 staging 跑。
  master_job_watch_gate() {
    mlog "  selfhost watch selftest + disarm-observe / lock / rearm / gate-fail-stay behavior @ pinned staging"
    # OCV5-447:清单只在 scripts/v5-selfhost-watch-gate.sh 一处,PR CI(v5-selfhost-gates.yml)跑同一份。
    if [[ ! -f "$staging/scripts/v5-selfhost-watch-gate.sh" ]]; then
      mlog "新候选缺 scripts/v5-selfhost-watch-gate.sh"
      return 1
    fi
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" bash scripts/v5-selfhost-watch-gate.sh \
        --log-dir "$MASTER_GATE_TMPDIR/watch-gate" ); then
      mlog "pinned selfhost watch gate 失败(失败的脚本与日志尾见上方 FAIL 行)"
      return 1
    fi
  }
  master_job_frontend() {
    local tsc_sec
    # D's attempt log only. Intervals overlap (Vite, proof/pool and tsc);
    # never add them or treat these observations as a build receipt.
    local _web_begin="${EPOCHREALTIME:-}" _web_at _dist_reason=no_verified_donor
    master_web_phase() {
      local start="${2//[.,]/}" end="${EPOCHREALTIME:-}" elapsed=unknown
      end="${end//[.,]/}"
      if [[ "$start" =~ ^[1-9][0-9]{14,16}$ && "$end" =~ ^[1-9][0-9]{14,16}$ ]] && (( end >= start )); then
        elapsed=$(( (end - start) / 1000 ))
      fi
      mlog "web-diag phase=$1 elapsed_ms=$elapsed start_ms=${start%???} $3" || :
    }
    master_web_tsc_report() {
      local file="$MASTER_GATE_TMPDIR/frontend-tsc-sec.diag" line
      if [[ -f "$MASTER_GATE_TMPDIR/frontend-late-push" ]]; then
        mlog "web-diag phase=tsc reason=late_push" || :
      elif [[ -f "$file" && ! -L "$file" ]] && IFS= read -r -n 1536 line 2>/dev/null <"$file" &&
           [[ "$line" =~ ^elapsed_ms=[0-9]+\ start_ms=[0-9]+\ [a-zA-Z0-9_=.+\ -]+$ ]]; then
        mlog "web-diag phase=tsc $line" || :
      else
        mlog "web-diag phase=tsc reason=unavailable" || :
      fi
    }
    t0="$(date +%s)"
    MASTER_FRONTEND_TSC_S=0
    web_key="$(master_web_dist_key "$full_sha" || true)"
    web_donor=""
    if [[ -n "$web_key" && "${OC_V5_FORCE_WEB_BUILD:-0}" != 1 ]]; then
      local lookup_rc=0
      web_donor="$(find_web_dist_donor "$web_key" "$staging")" || lookup_rc=$?
      if [[ "$lookup_rc" != 0 && "$lookup_rc" != 1 ]]; then
        master_web_phase dist "$_web_begin" "reason=copy_failed"
        mlog "复用 web dist 失败或复制后的摘要不符"
        return 1
      fi
      [[ "$lookup_rc" == 0 ]] || web_donor=""
      [[ -z "$web_donor" ]] || _dist_reason=verified
    elif [[ -z "$web_key" ]]; then
      _dist_reason=key_unavailable
    else
      _dist_reason=forced
    fi
    master_web_phase dist "$_web_begin" "reason=$_dist_reason key=${web_key:0:12}"
    _web_at="${EPOCHREALTIME:-}"
    if [[ -n "$web_donor" ]]; then
      mlog "  web-react 构建输入未变(key=${web_key:0:12})→ 复用 $web_donor 的 dist(摘要已复核)"
      master_seed_frontend_buildinfo "$web_donor" "$staging" || return 1
      master_web_phase seed_copy "$_web_at" "policy=prefer_donor"
      MASTER_FRONTEND_MODE="reused"
    else
      [[ -n "$web_key" ]] || mlog "  web dist key 取不到 → 照常构建"
      master_seed_frontend_buildinfo "${donor:-}" "$staging" 1 || return 1
      master_web_phase seed_copy "$_web_at" "policy=freshest"
      local _web_skip_local_tsc=0
      local _web_vite_pid="" _web_vite_done=0 _web_proof_rc=0
      # Always build the local bundle on a dist miss. Only the order of
      # proof and compilation changes; join exactly once, including errors.
      master_web_vite() (
        umask 022
        cd "$staging/packages/web-react" || exit 1
        local began="${EPOCHREALTIME:-}" rc=0
        TMPDIR="$MASTER_GATE_TMPDIR" NODE_OPTIONS="--max-old-space-size=4096" \
          "$staging/node_modules/.bin/vite" build || rc=$?
        master_web_phase vite "$began" "rc=$rc"
        exit "$rc"
      )
      master_web_join_vite() {
        if [[ "$_web_vite_done" == 1 ]]; then return 0; fi
        if [[ -n "$_web_vite_pid" ]]; then
          wait "$_web_vite_pid" || return $?
        else
          master_web_vite || return $?
        fi
        _web_vite_done=1
      }
      # Fast trains cannot inherit a generic CI green flag. Only the real
      # worker's matching train may try the same bounded proof as full.
      if [[ "${OC_V5_FORCE_LOCAL_WEB_TSC:-0}" != 1 &&
            -x "$staging/node_modules/.bin/vite" && "${OC_V5_SERIAL_WEB_BUILD:-0}" != 1 ]] &&
         { [[ "${SELFHOST_EFFECTIVE_LANE:-}" == full ]] ||
           [[ "${SELFHOST_EFFECTIVE_LANE:-}" == fast &&
              "${LEASE_TRAIN_ID:-}" =~ ^tr-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ &&
              "${OC_V5_LEASE_TRAIN_ID:-}" == "$LEASE_TRAIN_ID" ]]; }; then
        if [[ "$SELFHOST_EFFECTIVE_LANE" == full && "${OC_V5_CI_GREEN_SHA:-}" == "$full_sha" ]]; then
          _web_skip_local_tsc=1
        elif [[ -z "${OC_V5_CI_GREEN_SHA:-}" && "${LEASE_TRAIN_ACTIVE:-0}" == 1 &&
                "${LEASE_CAPACITY_OWNER:-}" =~ ^worker:[0-9]+$ && "${LEASE_TARGET_SHA:-}" == "$full_sha" &&
                "${OC_V5_FORCE_WEB_BUILD:-0}" != 1 && "${OC_V5_ALLOW_WORKTREE_DONOR:-0}" != 1 ]]; then
          local -a _web_proof=(timeout -k 2s 15s bash "$SCRIPT_DIR/lib/v5-selfhost-web-typecheck.sh" "$REPO_ROOT" "$full_sha" "$staging")
          if [[ -x "$staging/node_modules/.bin/tsc" ]]; then
            master_web_vite &
            _web_vite_pid=$!
          fi
          _web_at="${EPOCHREALTIME:-}"
          "${_web_proof[@]}" --overlap "$MASTER_GATE_TMPDIR/web-push-pending" || _web_proof_rc=$?
          master_web_phase proof "$_web_at" "probe=initial rc=$_web_proof_rc"
          if [[ "$_web_proof_rc" == 75 && -n "$_web_vite_pid" ]]; then
            # No CI credit until a fresh complete proof after Vite. A
            # still-pending/failed run must compile locally, never retry Vite.
            mlog "  web-react: CI 仅余归类，先完成本地 Vite，再核验完整证据"
            master_web_join_vite || { mlog "staging web-react vite build 失败"; return 1; }
            _web_proof_rc=0
            _web_at="${EPOCHREALTIME:-}"
            "${_web_proof[@]}" || _web_proof_rc=$?
            master_web_phase proof "$_web_at" "probe=after_vite rc=$_web_proof_rc"
          fi
          if (( _web_proof_rc == 0 )); then
            _web_skip_local_tsc=1
          else
            mlog "  web-react: 同树 CI 证据不足，执行本地 tsc -b (lane=$SELFHOST_EFFECTIVE_LANE proof_rc=$_web_proof_rc)"
          fi
        fi
      fi
      local _web_pool_verified=0
      if [[ "$_web_skip_local_tsc" != 1 && "${OC_V5_FORCE_LOCAL_WEB_TSC:-0}" != 1 &&
            "${OC_V5_SELFHOST_POOL_WEB_TS:-1}" != 0 && "${OC_V5_SERIAL_WEB_BUILD:-0}" != 1 &&
            -x "$staging/node_modules/.bin/vite" &&
            -f "$SCRIPT_DIR/lib/v5-selfhost-pool-web-ts.py" ]] &&
         { [[ "${LEASE_TRAIN_ACTIVE:-0}" == 1 && "${LEASE_TARGET_SHA:-}" == "$full_sha" &&
              "${LEASE_CAPACITY_OWNER:-}" =~ ^worker:[0-9]+$ ]] ||
           [[ "${OC_V5_SELFHOST_POOL_WEB_TS:-}" == force ]]; }; then
        if [[ -z "$_web_vite_pid" && -x "$staging/node_modules/.bin/tsc" ]]; then
          master_web_vite &
          _web_vite_pid=$!
        fi
        local _pool_web_rc=0
        _web_at="${EPOCHREALTIME:-}"
        python3 -I -B "$SCRIPT_DIR/lib/v5-selfhost-pool-web-ts.py" "$REPO_ROOT" "$full_sha" "$staging" || _pool_web_rc=$?
        master_web_phase pool "$_web_at" "rc=$_pool_web_rc"
        if (( _pool_web_rc == 0 )); then
          _web_skip_local_tsc=1
          _web_pool_verified=1
        elif (( _pool_web_rc == 75 )); then
          mlog "  web-react: 未采用远端类型检查 (rc=75)，无缝回退本地 tsc -b"
        else
          mlog "  web-react: 构建池远端 typecheck 失败 (rc=$_pool_web_rc)，终止发布"
          master_web_join_vite || true
          return 1
        fi
      fi
      if [[ "$_web_skip_local_tsc" == 1 ]]; then
        if [[ "$_web_pool_verified" == 1 ]]; then
          mlog "  web-react: 构建池远端 KVM 已验证目标代码树 (${full_sha:0:12}) 的 typecheck，跳过本地重复 tsc -b，仅完成 vite build"
        else
          mlog "  web-react: ${SELFHOST_EFFECTIVE_LANE^} Lane CI 已验证目标代码树 (${full_sha:0:12}) 的 typecheck，跳过本地重复 tsc -b，仅执行 vite build"
        fi
        master_web_join_vite || { mlog "staging web-react vite build 失败"; return 1; }
      elif [[ "${OC_V5_SERIAL_WEB_BUILD:-0}" != 1 && -x "$staging/node_modules/.bin/tsc" && -x "$staging/node_modules/.bin/vite" ]]; then
        mlog "  web-react official build @ staging(tsc -b + vite build, 不碰工作树 dist)"
        local _tsc_rc=0 _vite_rc=0 _tsc_pid="" _push_id="" _slots=unknown _vite_joined="$_web_vite_done"
        # master_build_job_start's admission budget is a cap, not the
        # actual overlap. Correlate the vite/tsc start_ms + elapsed_ms.
        [[ "${limit:-}" =~ ^[23]$ ]] && _slots="$limit"
        local -a _tsc=("$staging/node_modules/.bin/tsc" -b)
        if [[ "$_web_proof_rc" == 76 && -f "$MASTER_GATE_TMPDIR/web-push-pending" ]] &&
           read -r _push_id <"$MASTER_GATE_TMPDIR/web-push-pending" && [[ "$_push_id" =~ ^[1-9][0-9]*$ ]] &&
           [[ "${_tsc[0]}" -ef "$staging/node_modules/typescript/bin/tsc" ]]; then
          _tsc=(python3 -I -B "$SCRIPT_DIR/lib/v5-selfhost-tsc-tail.py" "${_tsc[0]}" "${_web_proof[@]}" --late-push "$_push_id")
        fi
        _web_at="${EPOCHREALTIME:-}"
        ( umask 022 && cd "$staging/packages/web-react" && TMPDIR="$MASTER_GATE_TMPDIR" \
            OC_V5_SELFHOST_TSC_TIMER_FILE="$MASTER_GATE_TMPDIR/frontend-tsc-sec" \
            NODE_OPTIONS="--max-old-space-size=4096 --require=\"$SCRIPT_DIR/lib/v5-selfhost-tsc-timer.cjs\"" \
            "${_tsc[@]}" ) &
        _tsc_pid=$!
        master_web_join_vite || _vite_rc=$?
        wait "$_tsc_pid" || _tsc_rc=$?
        master_web_phase local "$_web_at" "mode=parallel slots=$_slots vite_joined_before_tsc=$_vite_joined tsc_rc=$_tsc_rc vite_rc=$_vite_rc"
        master_web_tsc_report
        if [[ "$_tsc_rc" == 0 && ! -f "$MASTER_GATE_TMPDIR/frontend-late-push" ]] && declare -F master_save_frontend_buildinfo >/dev/null; then
          _web_at="${EPOCHREALTIME:-}"
          master_save_frontend_buildinfo "$staging"
          master_web_phase persist "$_web_at" "mode=parallel"
        fi
        if [[ "$_tsc_rc" != 0 || "$_vite_rc" != 0 ]]; then
          mlog "staging web-react 并行构建失败 (tsc=$_tsc_rc vite=$_vite_rc)"
          return 1
        fi
      else
        mlog "  web-react official build @ staging(不碰工作树 dist)"
        local _npm_rc=0
        _web_at="${EPOCHREALTIME:-}"
        ( umask 022 && cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" \
            OC_V5_SELFHOST_TSC_TIMER_FILE="$MASTER_GATE_TMPDIR/frontend-tsc-sec" \
            NODE_OPTIONS="--max-old-space-size=4096 --require=\"$SCRIPT_DIR/lib/v5-selfhost-tsc-timer.cjs\"" \
            npm run build --workspace packages/web-react ) || _npm_rc=$?
        master_web_phase local "$_web_at" "mode=serial npm_rc=$_npm_rc"
        master_web_tsc_report
        if [[ "$_npm_rc" != 0 ]]; then
          mlog "staging web-react 构建失败"
          return 1
        fi
        if declare -F master_save_frontend_buildinfo >/dev/null; then
          _web_at="${EPOCHREALTIME:-}"
          master_save_frontend_buildinfo "$staging"
          master_web_phase persist "$_web_at" "mode=serial"
        fi
      fi
      if [[ "$_web_skip_local_tsc" != 1 ]]; then
        MASTER_FRONTEND_TSC_S=unknown
        if [[ -f "$MASTER_GATE_TMPDIR/frontend-tsc-sec" ]] \
          && read -r tsc_sec <"$MASTER_GATE_TMPDIR/frontend-tsc-sec" \
          && [[ "$tsc_sec" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
          MASTER_FRONTEND_TSC_S="$tsc_sec"
        fi
      fi
      MASTER_FRONTEND_MODE="built"
    fi
    t1="$(date +%s)"
    MASTER_FRONTEND_ELAPSED_S="$((t1 - t0))"
    mlog "  frontend elapsed=${MASTER_FRONTEND_ELAPSED_S}s mode=$MASTER_FRONTEND_MODE"
    [[ -f "$staging/packages/web-react/dist/index.html" ]] || {
      mlog "构建后缺 staging dist/index.html"
      return 1
    }
    build_id="$(grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' "$staging/packages/web-react/dist/index.html" \
      | grep -o '[0-9a-f]\{8,32\}' | head -1 || true)"
    [[ -n "$build_id" ]] || {
      mlog "staging dist/index.html 缺 oc-build meta"
      return 1
    }
    mlog "  dist oc-build=$build_id"
    if ! write_web_dist_reuse_record "$staging" "$web_key" "$MASTER_FRONTEND_MODE" "$full_sha" "$web_donor"; then
      mlog "写 $WEB_DIST_REUSE_RECORD 失败"
      return 1
    fi

    printf '%s %s %s\n' "$MASTER_FRONTEND_MODE" "$MASTER_FRONTEND_ELAPSED_S" "$MASTER_FRONTEND_TSC_S" >"$MASTER_GATE_TMPDIR/frontend.result"
  }

  local job job_id job_fn gate_id full_gates="${V5_SELFHOST_FULL_GOVERNANCE_GATES:-0}"
  if [[ "$full_gates" != 1 ]]; then
    mlog "  · [release-slim] lane=${OC_V5_SELFHOST_LANE:-fast}：保持 P0 精简保命门（密钥 SAST + 破坏性 DDL / 迁移零缺口 + 前端/核心构建与 donor 制品复用），跳过 17 项历史 proof/架构并行门与 7 项 Box/Incident 串行门（设 V5_SELFHOST_FULL_GOVERNANCE_GATES=1 启用全量历史门）"
  else
    mlog "  · [full-gates] lane=${OC_V5_SELFHOST_LANE:-full}：显式启用全量历史并行/串行门（V5_SELFHOST_FULL_GOVERNANCE_GATES=1）"
  fi
  local bundles_done=0
  if [[ "$full_gates" != 1 && "${LEASE_TRAIN_ACTIVE:-0}" == 1 ]] &&
     master_retry_import_first "$full_sha"; then
    SELFHOST_HOST_IMPORT=""
    if ! master_build_job_start P.bundles master_job_bundles || ! master_build_jobs_wait; then
      cleanup_master_staging
      die "pinned bundles 前置复验失败，未启动前端任务"
    fi
    bundles_done=1
  fi
  for job in \
    D:master_job_frontend \
    C.session-rootfix:master_job_session_rootfix:session-unavailable-rootfix \
    C.watch-gate:master_job_watch_gate:watch-gate \
    C.cursor-sand:master_job_cursor_sand \
    C.delegate-billing:master_job_delegate_billing:delegate-billing-requestid \
    C.callback-ws:master_job_callback_ws:callback-payload-hash \
    C.cron-submit:master_job_cron_submit:cron-submit-boundary \
    C.prompt-privacy:master_job_prompt_privacy:prompt-privacy-lifecycle \
    C.session-boundary:master_job_session_boundary \
    C.system-approval:master_job_system_approval:system-approval-fencing \
    C.system-executor:master_job_system_executor:system-executor-fencing \
    C.host-log-policy:master_job_host_log_policy \
    C.model-policy:master_job_model_policy \
    C.codex-chatgpt-ws:master_job_codex_chatgpt_ws \
    C.platform-tool-proofs:master_job_platform_tool_proofs \
    C.terminal-unproven:master_job_terminal_unproven \
    C.upload-retention:master_job_upload_retention \
    C.architecture:master_job_architecture \
  ; do
    [[ "$full_gates" == 1 || "$job" == D:* ]] || continue
    IFS=: read -r job_id job_fn gate_id <<<"$job"
    # Receipt decisions write summary evidence only in the parent. A hit never
    # bypasses a prior worker failure; all local jobs still meet the final barrier.
    if ! master_build_jobs_poll; then
      cleanup_master_staging
      die "pinned C/D 并行任务失败(收据不能绕过已失败任务)"
    fi
    if [[ -n "$gate_id" ]] && master_gate_receipt_has "$gate_id" "$full_sha"; then continue; fi
    if master_local_gate_has_job "$job_id" "$full_sha"; then continue; fi
    if ! master_build_job_start "$job_id" "$job_fn"; then
      cleanup_master_staging
      die "pinned C/D 并行任务失败或负载预算超时"
    fi
  done
  # Slim: MCP -> host bundles write separate outputs from D (web-react/dist).
  # Admit last, under the same load budget and cleanup barrier. No receipt can
  # bypass packaging; no child may write the parent's train summary.
  SELFHOST_HOST_IMPORT=""
  if [[ "$full_gates" != 1 && "${bundles_done:-0}" == 0 ]] && ! master_build_job_start P.bundles master_job_bundles; then
    cleanup_master_staging
    die "pinned bundles 并行任务未启动或负载预算超时"
  fi
  if ! master_build_jobs_wait; then
    cleanup_master_staging
    die "pinned C/D/bundles 并行任务失败(逐项退出码与日志见上)"
  fi
  # Only the parent writes the summary; never source/eval a worker's result.
  local frontend_extra
  if ! read -r MASTER_FRONTEND_MODE MASTER_FRONTEND_ELAPSED_S MASTER_FRONTEND_TSC_S frontend_extra <"$MASTER_GATE_TMPDIR/D/frontend.result" \
    || [[ ! "$MASTER_FRONTEND_MODE" =~ ^(built|reused)$ || ! "$MASTER_FRONTEND_ELAPSED_S" =~ ^[0-9]+$ || -n "$frontend_extra" ]]; then
    cleanup_master_staging
    die "frontend 结果缺失/非法"
  fi
  [[ "$MASTER_FRONTEND_TSC_S" =~ ^[0-9]+([.][0-9]+)?$ ]] || MASTER_FRONTEND_TSC_S=unknown
  tsum_note frontendElapsedSec "$MASTER_FRONTEND_ELAPSED_S" 2>/dev/null || :
  tsum_note frontendTscSec "$MASTER_FRONTEND_TSC_S" 2>/dev/null || :
  [[ ! -f "$MASTER_GATE_TMPDIR/D/frontend-late-push" ]] || tsum_note frontendProof late-full-push 2>/dev/null || :
  if [[ "$full_gates" == 1 ]]; then
    master_note_architecture "$MASTER_GATE_TMPDIR/C.architecture/architecture.json"
  fi
  tsum_mark C.box-success-recovery 2>/dev/null || :
  # OCV5-557:Box 门不与后台 runtime 构建并行,也不在主机繁忙时发车(见上方「Box 门假失败治理」)。
  if declare -F await_runtime_release_bg >/dev/null; then
    t0="$(date +%s)"
    await_runtime_release_bg
    tsum_note runtimeWaitBeforeBoxSec "$(( $(date +%s) - t0 ))" 2>/dev/null || :
  fi
  local box_idle_checked=0 gate_db_created=0
  master_ensure_box_host_idle() {
    if [[ "$box_idle_checked" == 1 ]]; then return 0; fi
    if ! master_gate_wait_host_idle box-gates "$full_sha"; then
      cleanup_master_staging
      die "Box 门发车前主机持续繁忙超过 ${MASTER_GATE_IDLE_TIMEOUT_S}s(负载 >= ${MASTER_BOX_GATE_LOAD_MAX} 或别的会话在跑全量测试,原因见上;live 未改)"
    fi
    box_idle_checked=1
  }
  master_ensure_gate_db() {
    if [[ "$gate_db_created" == 1 ]]; then return 0; fi
    if [[ ! -f "$staging/scripts/lib/gateTestDb.mjs" ]] || ! master_gate_db_create "$staging"; then
      cleanup_master_staging
      die "建本班列车独立测试库失败(live 未改)"
    fi
    gate_db_created=1
  }
  if [[ "$full_gates" == 1 ]]; then
  if ! master_local_gate_has box-success-recovery "$full_sha"; then
    master_ensure_box_host_idle
    master_ensure_gate_db
    mlog "  Box success recovery behavioral gate @ pinned staging(封存前;已封存 rel 的切流/回退不跑这道门)"
    if [[ ! -f "$staging/scripts/check-v5-box-success-recovery.ts" ]]; then
      cleanup_master_staging
      die "新候选缺 scripts/check-v5-box-success-recovery.ts"
    fi
    # 本机已核 loopback 实例只由 selfhost wrapper 显式提供;门连的是上面新建的本班列车测试库。
    # 两道 DB 门的命令写在这里(check-v5-incident-regressions 只认 build_master_release 里的调用),
    # 显式去掉 OC_V5_PROOF_TEST_DATABASE_URL:success recovery 门里它优先于 TEST_DATABASE_URL,留着就连回共享库。
    master_gate_box_success_recovery() {
      ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u OC_V5_PROOF_TEST_DATABASE_URL \
          OC_V5_GATE_LOAD_SCALE="$MASTER_GATE_LOAD_SCALE" TEST_DATABASE_URL="$MASTER_GATE_DB_URL" \
          npx --no-install tsx scripts/check-v5-box-success-recovery.ts --candidate-sha "$full_sha" )
    }
    if ! master_gate_retryable box-success-recovery master_gate_box_success_recovery; then
      cleanup_master_staging
      die "pinned Box success recovery behavioral gate 失败"
    fi
    master_local_gate_record box-success-recovery "$full_sha"
  fi
  tsum_mark C.box-continuation 2>/dev/null || :
  if ! master_local_gate_has box-continuation "$full_sha"; then
    master_ensure_box_host_idle
    mlog "  Box multitool continuation gate @ pinned staging(封存前;已封存 rel 的切流/回退不跑这道门)"
    if [[ ! -f "$staging/scripts/check-v5-box-continuation.ts" ]]; then
      cleanup_master_staging
      die "新候选缺 scripts/check-v5-box-continuation.ts"
    fi
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL \
        npx --no-install tsx scripts/check-v5-box-continuation.ts --expect-sha "$full_sha" ); then
      cleanup_master_staging
      die "pinned Box multitool continuation gate 失败"
    fi
    master_local_gate_record box-continuation "$full_sha"
  fi
  tsum_mark C.box-incident-proofs 2>/dev/null || :
  if ! master_local_gate_has box-incident-proofs "$full_sha"; then
    master_ensure_box_host_idle
    master_ensure_gate_db
    mlog "  Box incident proofs gate (OCV5-488) @ pinned staging(封存前;已封存 rel 的切流/回退不跑这道门)"
    if [[ ! -f "$staging/scripts/check-v5-box-incident-proofs.ts" ]]; then
      cleanup_master_staging
      die "新候选缺 scripts/check-v5-box-incident-proofs.ts"
    fi
    # 与 success recovery 门同一个本班列车测试库;Box 只在 exec 端点模拟。之后的门不用库,随即删掉。
    master_gate_box_incident_proofs() {
      ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u OC_V5_PROOF_TEST_DATABASE_URL \
          OC_V5_GATE_LOAD_SCALE="$MASTER_GATE_LOAD_SCALE" TEST_DATABASE_URL="$MASTER_GATE_DB_URL" \
          npx --no-install tsx scripts/check-v5-box-incident-proofs.ts --expect-sha "$full_sha" )
    }
    if ! master_gate_retryable box-incident-proofs master_gate_box_incident_proofs; then
      cleanup_master_staging
      die "pinned Box incident proofs gate (OCV5-488) 失败"
    fi
    master_local_gate_record box-incident-proofs "$full_sha"
  fi
  tsum_mark C.box-longtask 2>/dev/null || :
  if ! master_local_gate_has box-longtask "$full_sha"; then
    master_ensure_box_host_idle
    master_ensure_gate_db
    tsum_note gateEvidence.box-longtask local 2>/dev/null || :
    mlog "  Box long-task generations gate @ pinned staging"
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u OC_V5_PROOF_TEST_DATABASE_URL -u OCV5_289_JOURNAL_TEST_DATABASE_URL \
        OC_V5_GATE_LOAD_SCALE="$MASTER_GATE_LOAD_SCALE" TEST_DATABASE_URL="$MASTER_GATE_DB_URL" \
        npx --no-install tsx scripts/check-v5-box-longtask.ts --expect-sha "$full_sha" ); then
      cleanup_master_staging
      die "pinned Box long-task generations gate 失败"
    fi
    master_local_gate_record box-longtask "$full_sha"
  fi
  # OCV5-763: reverse-imported commercial incidents need actual selfhost runners.
  # Existing train-isolated test DB only; no production credentials or model invocation.
  tsum_mark C.master-incident-proofs 2>/dev/null || :
  if ! master_local_gate_has master-incident-proofs "$full_sha"; then
    master_ensure_box_host_idle
    master_ensure_gate_db
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u OC_V5_PROOF_TEST_DATABASE_URL \
        REQUIRE_TEST_DB=1 TEST_DATABASE_URL="$MASTER_GATE_DB_URL" \
        npx --no-install tsx scripts/check-v5-master-incident-proofs.ts ); then
      cleanup_master_staging
      die "pinned imported master incident proofs failed"
    fi
    master_local_gate_record master-incident-proofs "$full_sha"
  fi
  master_gate_db_drop
  tsum_mark C.ccb-mcp 2>/dev/null || :
  if ! master_local_gate_has ccb-mcp-availability "$full_sha"; then
    mlog "  CCB MCP availability contract gate @ pinned staging"
    master_gate_ccb_mcp() {
      ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" OC_V5_GATE_LOAD_SCALE="$MASTER_GATE_LOAD_SCALE" \
          npx --no-install tsx scripts/check-v5-ccb-mcp-availability.ts )
    }
    if ! master_gate_retryable ccb-mcp master_gate_ccb_mcp; then
      cleanup_master_staging
      die "pinned CCB MCP availability contract gate 失败"
    fi
    master_local_gate_record ccb-mcp-availability "$full_sha"
  fi
  # Before sealing: fresh same-candidate CCB and real late stop proof; no production DB.
  tsum_mark C.codex-late-stop 2>/dev/null || :
  if ! master_local_gate_has codex-late-stop-closure "$full_sha"; then
    if ! ( cd "$staging" && TMPDIR="$MASTER_GATE_TMPDIR" bash scripts/check-v5-codex-late-stop-proof.sh ); then
      cleanup_master_staging
      die "pinned Codex late-stop closure proof failed"
    fi
    master_local_gate_record codex-late-stop-closure "$full_sha"
  fi
  fi
  cleanup_master_gate_tmpdir

  # Full governance keeps all proof jobs and Box gates ahead of packaging.
  if [[ "$full_gates" == 1 ]] && ! master_job_bundles; then
    cleanup_master_staging
    die "staging MCP/host bundles 构建失败"
  fi

  tsum_mark P.seal 2>/dev/null || :
  # 构建期缓存不进 artifact。rm 只丢掉本树的目录项;硬链文件 nlink>1 时 donor 仍在。
  rm -rf -- \
    "$staging/node_modules/.vite" \
    "$staging/node_modules/.cache" \
    "$staging/packages/web-react/node_modules/.vite" \
    "$staging/packages/web-react/node_modules/.cache"

  if ! write_master_version_json "$staging" "$short_sha"; then
    cleanup_master_staging
    die "写 VERSION.json 失败"
  fi
  write_flavor_manifest "$staging" selfhost "$full_sha" \
    || { cleanup_master_staging; die "写 flavor.manifest.json 失败"; }
  if ! harden_unique_release_tree "$staging"; then
    cleanup_master_staging
    die "harden unique files 失败"
  fi
  if ! write_strong_release_marker_local "$staging" "$full_sha" "$short_sha" "$ts" \
    "$MASTER_RELEASE_COMPLETE_SCHEMA_VERSION"; then
    cleanup_master_staging
    die "写 .complete / digest 失败"
  fi
  if ! mv -T -- "$staging" "$reldir"; then
    cleanup_master_staging
    die "mv -T staging→rel 失败"
  fi
  MASTER_STAGING=""
  MASTER_STAGING_DEV=""
  MASTER_STAGING_INO=""
  BUILT_MASTER_RELEASE="$reldir"
  BUILT_MASTER_RELEASE_DIR="$reldir"
  # Only the same-process, freshly sealed tree may seed the private web bucket.
  # Optional cache failures must never change the release or the train outcome.
  if declare -F prewarm_seed_web_from_release >/dev/null; then
    tsum_mark P.web-cache 2>/dev/null || :
    prewarm_seed_web_from_release "$reldir" "$full_sha" || mlog "  · private web cache seed skipped; release unaffected"
  fi
  mlog "  ✓ master release 就绪: $reldir deps=${MASTER_DEPS_MODE}/${MASTER_DEPS_ELAPSED_S}s frontend=${MASTER_FRONTEND_ELAPSED_S}s/${MASTER_FRONTEND_MODE}"
}

cmd_build_master_only() {
  log "══ v5 selfhost --build-master-only(只建不切) ══"
  [[ "$REPO_ROOT" == /opt/openclaude/openclaude-v5-selfhost ]] || die "必须在 /opt/openclaude/openclaude-v5-selfhost 内执行"
  local cmd; for cmd in git npm jq python3 tar find sha256sum; do require_cmd "$cmd"; done
  build_master_release
  [[ -n "$BUILT_MASTER_RELEASE" ]] || die "build_master_release 未设置 BUILT_MASTER_RELEASE"
  if [[ "${DRY:-0}" == 1 ]]; then log "✓ dry-run 结束(未落盘): $BUILT_MASTER_RELEASE"; return 0; fi
  [[ -f "$BUILT_MASTER_RELEASE/.complete" ]] || die "缺 .complete: $BUILT_MASTER_RELEASE"
  log "  path=$BUILT_MASTER_RELEASE sourceCommit=$(jq -er '.sourceCommit' "$BUILT_MASTER_RELEASE/.complete") depsMode=$MASTER_DEPS_MODE elapsed=${MASTER_DEPS_ELAPSED_S}s frontend=${MASTER_FRONTEND_ELAPSED_S}s"
  log "✓ build-master-only 完成(未改 unit / 未切 symlink / 未重启)"
}

# OCV5-450: the detector lives in scripts/lib/v5-migration-ddl.sh (shared with the PR precheck).
# shellcheck source=scripts/lib/v5-migration-ddl.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/v5-migration-ddl.sh"

# shellcheck source=scripts/lib/master-release/03-cutover-and-migrations.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/master-release/03-cutover-and-migrations.sh"
