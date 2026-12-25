# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (01-cli-and-transport.sh); do not execute directly.

CP_USER_IMPACT_EVIDENCE=""
VALIDATION_PROFILE="normal"; VALIDATION_AUTHORIZATION_REF=""
VALIDATION_SCOPE_JSON="null"; VALIDATION_SCOPE_RESTORED=0
DRY=0; MODE="deploy"; ROLLBACK_N=1; RESTART_EGRESS=0; WITH_DIST=0; ALLOW_UNVERIFIED_CI=0; HOT_CONFIG=0; HOT_CONFIG_FORCE=0
DEFER_KNOWLEDGE_PLANET_UPGRADE=0
KNOWLEDGE_PLANET_VERIFY_USER=""
CUTOVER_NONCE=""; CUTOVER_TARGET_IMAGE=""
# P3 cohort lane 参数
RESUME_BUILT_RELEASE="" # ordinary-only sealed artifacts from an idle-gate failure
REQUIRE_DUAL_SLOT=0
STUDIO_FLOW_ROLLOUT=0
CANARY_RELEASE=""     # --canary [<rel-*目录名>];空=从当前 HEAD build_release
PROMOTE_PCT=""        # --promote <0..100>
DRAIN_WS=0; DRAIN_WS_ON_TIMEOUT="${OC_V5_CUTOVER_DRAIN_WS_ON_TIMEOUT:-0}"; SINGLE_SLOT_IDLE=0 # --finalize/--stage=cutover/--single-slot-idle
DEPLOY_STAGE=""; KEEP_OLD_STANDBY_SEC=""; KEEP_OLD_STANDBY_SEC_EXPLICIT=0 # --stage=prewarm|cutover & --keep-old-standby-sec=<N>
OC_V5_CUTOVER_DRAIN_WAIT_SEC="${OC_V5_CUTOVER_DRAIN_WAIT_SEC:-600}"; OC_V5_CUTOVER_DRAIN_POLL_SEC="${OC_V5_CUTOVER_DRAIN_POLL_SEC:-2}"
CUTOVER_FENCED_SLOT=""; CUTOVER_FENCE_OWNER_ID=""; CUTOVER_FENCE_STATE_FILE=""
CUTOVER_DRAIN_TIMED_OUT=0; CUTOVER_DRAIN_OUTCOME=""; CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS=0
DECLARED_WAIVER_KEYS=()
WAIVER_COMMITTED=0; WAIVER_COMMITTED_FILE=""; WAIVER_REVOKED=0; WAIVER_REVOKED_FILE=""; WAIVER_TRACK_FILE=""
WAIVER_PRESERVE_ON_UNCERTAIN=0; PENDING_CI_WAIVER_REASON=""; CANDIDATE_PREP_RECOVERED=0; PREWARM_SKIP_UNIT_STOP=0
SMOKE_TURN_QUOTA_FALLBACK_MODEL=""
SMOKE_TURN_QUOTA_FALLBACK_REASON=""
# runtime hotcfg 两机制**各自独立开关,默认关**(§5:合并后未部署期间生产行为零变化)。
# 首次开启用 --enable-*;开启后写入 env 的 tuple 键会让后续 deploy 自动持续走该机制。
# --disable-*(R2-B1):该轴本次激活写**空值**(三态写:键在值空=禁用),走完整 saga+smoke。
ENABLE_BUNDLE_FLAG=0; ENABLE_RELEASE_FLAG=0
DISABLE_BUNDLE_FLAG=0; DISABLE_RELEASE_FLAG=0
# --emergency-tuple 的显式候选(R2-M1;空=取当前 env 现值)
EMERG_IMAGE=""; EMERG_IMAGE_ID=""; EMERG_BUNDLE=""
# 普通 deploy 的在线 slim image 切换候选。只作为 build_runtime_release 的输入，
# 绝不预写线上 env；四键仍由 hotcfg joint saga 一次提交。
TARGET_RUNTIME_IMAGE=""; TARGET_RUNTIME_IMAGE_ID=""
# dx-declared P0 containment lane. These values are invalid unless supplied as one exact set.
EMERGENCY_INCIDENT=""; EMERGENCY_APPROVAL=""; EMERGENCY_COMMIT=""
EMERGENCY_APPROVAL_EVIDENCE=""
EMERGENCY_CLOSE_INCIDENT=""; PROTECTED_MERGE_SHA=""; CI_EVIDENCE_FILE=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    # 代码+前端两生效面合并为一次重启(见 deploy() 内注释,2026-07-10 成对重启事故)
    --with-dist) WITH_DIST=1 ;;
    --require-dual-slot) REQUIRE_DUAL_SLOT=1 ;;
    --studio-flow-rollout) STUDIO_FLOW_ROLLOUT=1 ;;
    --validation-profile=*) VALIDATION_PROFILE="${arg#*=}" ;;
    --validation-authorization-ref=*) VALIDATION_AUTHORIZATION_REF="${arg#*=}" ;;
    --resume-built-release=*) RESUME_BUILT_RELEASE="${arg#*=}" ;;
    --hot-config) HOT_CONFIG=1 ;;
    --hot-config-force) HOT_CONFIG=1; HOT_CONFIG_FORCE=1 ;;
    # 一次性 setup-first lane：仅把扫码实时感知/加密持久化先上线，DB 继续钉旧
    # Knowledge Planet v1.0。用户扫码后，正常 deploy 再消费同一账号升级到 v1.1。
    --defer-knowledge-planet-upgrade) DEFER_KNOWLEDGE_PLANET_UPGRADE=1 ;;
    --enable-platform-bundle) ENABLE_BUNDLE_FLAG=1 ;;
    --enable-runtime-release) ENABLE_RELEASE_FLAG=1 ;;
    --disable-platform-bundle) DISABLE_BUNDLE_FLAG=1 ;;
    --disable-runtime-release) DISABLE_RELEASE_FLAG=1 ;;
    --emergency-tuple) MODE="emergency-tuple" ;;
    --activate-emergency-tuple) MODE="activate-emergency-tuple" ;;
    --image=*) EMERG_IMAGE="${arg#*=}" ;;
    --image-id=*) EMERG_IMAGE_ID="${arg#*=}" ;;
    --bundle=*) EMERG_BUNDLE="${arg#*=}" ;;
    --runtime-image=*) TARGET_RUNTIME_IMAGE="${arg#*=}" ;;
    --runtime-image-id=*) TARGET_RUNTIME_IMAGE_ID="${arg#*=}" ;;
    --bootstrap) MODE="bootstrap" ;;
    --migrate-bluegreen) MODE="migrate-bluegreen" ;;
    --smoke) MODE="smoke" ;;
    --verify-knowledge-planet-user=*)
      MODE="knowledge-planet-verify"
      KNOWLEDGE_PLANET_VERIFY_USER="${arg#*=}"
      ;;
    --census-ccb-baseline) MODE="baseline-census" ;;
    --remount-ccb-baseline) MODE="baseline-remount" ;;
    --install-monitor) MODE="install-monitor" ;;
    --dist) MODE="dist" ;;
    --prepare-offline-cutover) MODE="prepare-offline-cutover" ;;
    --offline-recycle) MODE="offline-recycle" ;;
    --stage) MODE="stage" ;;
    --stage=*)
      DEPLOY_STAGE="${arg#*=}"
      case "$DEPLOY_STAGE" in
        prewarm) MODE="canary" ;;
        cutover) MODE="finalize" ;;
        *) echo "✗ 未知 --stage 参数: '$DEPLOY_STAGE'(仅支持 --stage=prewarm 或 --stage=cutover)" >&2; exit 2 ;;
      esac
      ;;
    --keep-old-standby-sec=*) KEEP_OLD_STANDBY_SEC="${arg#*=}"; KEEP_OLD_STANDBY_SEC_EXPLICIT=1 ;;
    --single-slot-idle) SINGLE_SLOT_IDLE=1 ;;
    --drain-ws-on-timeout) DRAIN_WS_ON_TIMEOUT=1 ;;
    --no-drain-ws-on-timeout) DRAIN_WS_ON_TIMEOUT=0 ;;
    --help|-h)
      print_deploy_usage
      exit 0
      ;;
    --activate-staged) MODE="activate-staged" ;;
    --rollback) MODE="rollback"; ROLLBACK_N=1 ;;
    --rollback=*) MODE="rollback"; ROLLBACK_N="${arg#*=}" ;;
    # 陈旧 production-mutation lease 回收(C1):只读探测 + 条件清理,不抢任何本地/全局锁。
    --allow-unverified-ci) ALLOW_UNVERIFIED_CI=1 ;;
    --allow-legacy-manifest-missing) ALLOW_LEGACY_MANIFEST_MISSING=1 ;;
    --reclaim-mutation-lease) MODE="reclaim-mutation-lease" ;;
    --reclaim-mutation-inflight) MODE="reclaim-mutation-inflight" ;;
    # 模型权威(方案 §7 步 4/5)。preflight 是四面活体门,cutover 是不可逆地板。
    --model-authority-preflight) MODE="model-authority-preflight" ;;
    --enable-model-authority) MODE="enable-model-authority" ;;
    --disable-model-authority) MODE="disable-model-authority" ;;
    --model-authority-observation-status) MODE="model-authority-observation-status" ;;
    --enable-seed-authority-by-rev) MODE="enable-seed-authority-by-rev" ;;
    --record-model-authority-emergency-drill) MODE="record-model-authority-emergency-drill" ;;
    --model-authority-cutover) MODE="model-authority-cutover" ;;
    --enable-runtime-tape-batching) MODE="enable-runtime-tape-batching" ;;
    # ── P3 双 master cohort lane(全部经 deploy_state CAS + journal;§D5 逐步)──
    --canary) MODE="canary" ;;
    --canary=*) MODE="canary"; CANARY_RELEASE="${arg#*=}" ;;
    --promote=*) MODE="promote"; PROMOTE_PCT="${arg#*=}" ;;
    --finalize) MODE="finalize" ;;
    --drain-ws) DRAIN_WS=1 ;;
    --abort) MODE="abort" ;;
    --recover) MODE="recover" ;;
    --authorize-emergency=*) MODE="authorize-emergency"; EMERGENCY_INCIDENT="${arg#*=}" ;;
    --emergency-containment=*) EMERGENCY_INCIDENT="${arg#*=}" ;;
    --emergency-approval=*) EMERGENCY_APPROVAL="${arg#*=}" ;;
    --emergency-commit=*) EMERGENCY_COMMIT="${arg#*=}" ;;
    --emergency-approval-evidence=*) EMERGENCY_APPROVAL_EVIDENCE="${arg#*=}" ;;
    --close-emergency-debt=*) MODE="close-emergency-debt"; EMERGENCY_CLOSE_INCIDENT="${arg#*=}" ;;
    --protected-merge-sha=*) PROTECTED_MERGE_SHA="${arg#*=}" ;;
    --ci-evidence-file=*) CI_EVIDENCE_FILE="${arg#*=}" ;;
    --publish-luna) MODE="publish-luna" ;;
    --hide-luna) MODE="hide-luna" ;;
    --cutover-nonce=*) CUTOVER_NONCE="${arg#*=}" ;;
    --target-image=*) CUTOVER_TARGET_IMAGE="${arg#*=}" ;;
    # egress split(2026-07-02):openclaude-v5-egress 持有在飞 LLM 流,默认部署
    # 【不】重启它(这正是解耦目的);仅 egress 相关代码(anthropicProxy/账号池/
    # 计费 finalize/egress/*)变更时显式带本 flag。重启走 SIGTERM drain。
    --egress) RESTART_EGRESS=1 ;;
    --user-impact-evidence=*) CP_USER_IMPACT_EVIDENCE="${arg#*=}" ;;
    --failure-policy=*) COMMERCIAL_FAILURE_POLICY="${arg#*=}" ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done
if [[ "$STUDIO_FLOW_ROLLOUT" == 1 ]]; then
  if [[ "$MODE" != deploy || "$DRY" != 0 || "$WITH_DIST$RESTART_EGRESS$REQUIRE_DUAL_SLOT" != 111 ||
        -n "${OC_V5_DEPLOY_LOCK_FD:-}$CP_USER_IMPACT_EVIDENCE$VALIDATION_AUTHORIZATION_REF${COMMERCIAL_FAILURE_POLICY:-}" ]]; then
    echo '✗ --studio-flow-rollout requires the queued --with-dist --egress --require-dual-slot lane' >&2
    exit 2
  fi
fi
if [[ "$REQUIRE_DUAL_SLOT" == 1 ]]; then
  [[ "$MODE" == deploy && "$WITH_DIST" == 1 && "$SINGLE_SLOT_IDLE" == 0 &&
     -z "$DEPLOY_STAGE$RESUME_BUILT_RELEASE$EMERGENCY_INCIDENT" && "$HOT_CONFIG" == 0 &&
     "$ALLOW_UNVERIFIED_CI" == 0 && "$VALIDATION_PROFILE" == normal &&
     "$ALLOW_LEGACY_MANIFEST_MISSING" == 0 && "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 0 &&
     "$ENABLE_BUNDLE_FLAG$ENABLE_RELEASE_FLAG$DISABLE_BUNDLE_FLAG$DISABLE_RELEASE_FLAG" == 0000 &&
     -z "$TARGET_RUNTIME_IMAGE$TARGET_RUNTIME_IMAGE_ID$EMERG_IMAGE$EMERG_IMAGE_ID$EMERG_BUNDLE" &&
     -z "${V5_TURN_MODELS+x}" && "${V5_SMOKE_TURN:-1}" == 1 && "${V5_SMOKE_E2E:-1}" == 1 &&
     "${V5_CANARY_REQUIRE_COST:-1}" == 1 && "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 0 &&
     "${OC_V5_SKIP_EGRESS_SURFACE_GATE:-0}" == 0 && "${OC_V5_SKIP_MUTATION_LEASE:-0}" == 0 &&
     -z "${OC_CAPMATRIX_COMPAT:-}" && "$DRAIN_WS" == 0 && "$DRAIN_WS_ON_TIMEOUT" == 0 ]] || {
    echo '✗ --require-dual-slot requires ordinary --with-dist, normal validation, no overrides' >&2
    exit 2
  }
fi
# A model exclusion is an explicit per-batch CLI scope, never an inherited global switch.
case "$VALIDATION_PROFILE" in
  normal)
    [[ -z "$VALIDATION_AUTHORIZATION_REF" ]] || { echo '✗ validation authorization requires an explicit profile' >&2; exit 2; }
    ;;
  skip-grok)
    [[ "$MODE" == deploy && "$WITH_DIST" == 1 && -z "$RESUME_BUILT_RELEASE" ]] || { echo '✗ skip-grok requires ordinary --with-dist; recovery inherits its saved scope' >&2; exit 2; }
    [[ ${#VALIDATION_AUTHORIZATION_REF} -ge 8 && ${#VALIDATION_AUTHORIZATION_REF} -le 512 && ! "$VALIDATION_AUTHORIZATION_REF" =~ [[:cntrl:]] ]] || { echo '✗ skip-grok requires a traceable authorization reference' >&2; exit 2; }
    [[ -z "${V5_TURN_MODELS+x}" && "${V5_SMOKE_TURN:-1}" == 1 && "${V5_SMOKE_E2E:-1}" == 1 && "${V5_CANARY_REQUIRE_COST:-1}" == 1       && "$ALLOW_UNVERIFIED_CI" == 0 && "$ALLOW_LEGACY_MANIFEST_MISSING" == 0 && "$HOT_CONFIG" == 0       && "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 0 && "${OC_V5_SKIP_MUTATION_LEASE:-0}" == 0 && -z "${OC_CAPMATRIX_COMPAT:-}" ]] || {
      echo '✗ skip-grok cannot combine model overrides or any other gate/lease waiver' >&2; exit 2;
    }
    ;;
  *) echo "✗ unknown validation profile: $VALIDATION_PROFILE" >&2; exit 2 ;;
esac

if [[ -n "$EMERGENCY_INCIDENT$EMERGENCY_APPROVAL$EMERGENCY_COMMIT" ]]; then
  [[ -n "$EMERGENCY_INCIDENT" && -n "$EMERGENCY_APPROVAL" && -n "$EMERGENCY_COMMIT" ]] \
    || { echo "✗ emergency containment 必须同时提供 incident/approval/exact commit" >&2; exit 2; }
  [[ "$MODE" == canary || "$MODE" == finalize || "$MODE" == authorize-emergency ]] \
    || { echo "✗ emergency 参数只允许独立 --authorize-emergency / --canary / --finalize" >&2; exit 2; }
  [[ "$EMERGENCY_INCIDENT" =~ ^INC-[0-9]{8}-[A-Z0-9-]{3,40}$ ]] \
    || { echo "✗ emergency incident id 非法:$EMERGENCY_INCIDENT" >&2; exit 2; }
  [[ ${#EMERGENCY_APPROVAL} -ge 8 && ${#EMERGENCY_APPROVAL} -le 256 ]] \
    || { echo "✗ emergency approval ref 长度需 8..256" >&2; exit 2; }
  [[ "$EMERGENCY_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
    || { echo "✗ emergency exact commit 必须是 40 位小写 sha" >&2; exit 2; }
fi
if [[ "$MODE" == authorize-emergency ]]; then
  [[ -f "$EMERGENCY_APPROVAL_EVIDENCE" ]] \
    || { echo "✗ --authorize-emergency 需要 --emergency-approval-evidence=<dx approval json>" >&2; exit 2; }
elif [[ -n "$EMERGENCY_APPROVAL_EVIDENCE" ]]; then
  echo "✗ approval evidence 只允许在独立 --authorize-emergency invocation 中使用" >&2
  exit 2
fi
if [[ "$MODE" == close-emergency-debt ]]; then
  [[ "$EMERGENCY_CLOSE_INCIDENT" =~ ^INC-[0-9]{8}-[A-Z0-9-]{3,40}$ ]] \
    || { echo "✗ --close-emergency-debt incident id 非法" >&2; exit 2; }
  [[ "$PROTECTED_MERGE_SHA" =~ ^[0-9a-f]{40}$ && -f "$CI_EVIDENCE_FILE" ]] \
    || { echo "✗ close debt 需要 --protected-merge-sha=<40sha> + --ci-evidence-file=<json>" >&2; exit 2; }
fi
[[ "$MODE" == "rollback" && ! "$ROLLBACK_N" =~ ^[1-5]$ ]] && { echo "✗ --rollback=N 需 N∈1..5" >&2; exit 2; }
[[ "$MODE" == "promote" && ! "$PROMOTE_PCT" =~ ^([0-9]|[1-9][0-9]|100)$ ]] && { echo "✗ --promote=<pct> 需 pct∈0..100" >&2; exit 2; }
if [[ -n "$KEEP_OLD_STANDBY_SEC" ]]; then
  [[ "$KEEP_OLD_STANDBY_SEC" =~ ^[0-9]+$ ]] && (( KEEP_OLD_STANDBY_SEC <= 86400 )) \
    || { echo "✗ --keep-old-standby-sec 必须为 0..86400 的非负整数(实得:$KEEP_OLD_STANDBY_SEC)" >&2; exit 2; }
  [[ "$MODE" == "finalize" || "$MODE" == "deploy" ]] \
    || { echo "✗ --keep-old-standby-sec 仅允许与 --stage=cutover / --finalize / 普通 deploy 同用" >&2; exit 2; }
elif [[ "$DEPLOY_STAGE" == "cutover" ]]; then
  KEEP_OLD_STANDBY_SEC=900
else
  KEEP_OLD_STANDBY_SEC=0
fi
[[ "$SINGLE_SLOT_IDLE" != 1 || "$MODE" == "deploy" ]] || { echo "✗ --single-slot-idle 仅允许与普通 deploy 同用" >&2; exit 2; }
if [[ "$DEPLOY_STAGE" == "prewarm" && "$RESTART_EGRESS" == 1 ]]; then
  echo "✗ --stage=prewarm(L0 零中断预热)禁止组合 --egress(共享 egress 尚未槽隔离，会切换线上 egress)" >&2
  exit 2
fi
[[ "$OC_V5_CUTOVER_DRAIN_WAIT_SEC" =~ ^[0-9]+$ ]] || OC_V5_CUTOVER_DRAIN_WAIT_SEC=600
[[ "$OC_V5_CUTOVER_DRAIN_POLL_SEC" =~ ^[1-9][0-9]*$ ]] || OC_V5_CUTOVER_DRAIN_POLL_SEC=2
[[ "$MODE" == "knowledge-planet-verify" && ! "$KNOWLEDGE_PLANET_VERIFY_USER" =~ ^[1-9][0-9]{0,15}$ ]] \
  && { echo "✗ --verify-knowledge-planet-user=<id> 需正整数用户 ID" >&2; exit 2; }
if [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 1 \
      && ( "$MODE" != "deploy" || "$WITH_DIST" != 1 ) ]]; then
  echo "✗ --defer-knowledge-planet-upgrade 仅允许与普通 deploy + --with-dist 同用" >&2
  exit 2
fi
if [[ -n "${RESUME_BUILT_RELEASE:-}" ]]; then
  [[ "$MODE" == deploy && "$WITH_DIST" == 1 && "$DRY" == 0 && "$ALLOW_UNVERIFIED_CI" == 0 && "$ALLOW_LEGACY_MANIFEST_MISSING" == 0 && "$HOT_CONFIG" == 0 && "$DEFER_KNOWLEDGE_PLANET_UPGRADE" == 0 && "${V5_SMOKE_E2E:-1}" == 1 && "${V5_SMOKE_TURN:-1}" == 1 && "${V5_CANARY_REQUIRE_COST:-1}" == 1 \
    && "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 0 && "${OC_V5_SKIP_EGRESS_SURFACE_GATE:-0}" == 0 && "${OC_V5_SKIP_MUTATION_LEASE:-0}" == 0 && -z "${OC_CAPMATRIX_COMPAT:-}" \
    && "$ENABLE_BUNDLE_FLAG$ENABLE_RELEASE_FLAG$DISABLE_BUNDLE_FLAG$DISABLE_RELEASE_FLAG" == 0000 \
    && -z "$TARGET_RUNTIME_IMAGE$TARGET_RUNTIME_IMAGE_ID$EMERGENCY_INCIDENT$EMERGENCY_APPROVAL$EMERGENCY_COMMIT" ]] || {
    echo '✗ --resume-built-release requires ordinary --with-dist (optional --egress), all gates, existing axes; no force/waiver/image/dry-run flags' >&2
    exit 2
  }
fi

if [[ "$HOT_CONFIG" == 1 ]]; then
  [[ "$MODE" == "deploy" ]] || {
    echo "✗ --hot-config 只允许普通 deploy lane(不要和 --canary/--dist/--smoke 叠用)" >&2
    exit 2
  }
  [[ "$WITH_DIST" != 1 ]] || {
    echo "✗ --hot-config 与 --with-dist 互斥:热配置路径明确不重建 dist。若要同时看路由,请跑 scripts/v5-change-route.sh" >&2
    exit 2
  }
  [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" != 1 ]] || {
    echo "✗ --hot-config 不能与 --defer-knowledge-planet-upgrade 同用" >&2
    exit 2
  }
  # 安全带:allow 集为空。打印改动路由后拒绝部署,避免绿灯空发布。
  # 日常请直接跑 scripts/v5-change-route.sh;本旗标不会抢锁、不会 SSH。
  if [[ "${V5_DEPLOY_SOURCE_ONLY:-0}" != 1 ]]; then
    echo "── --hot-config 是安全带,不会部署。改动路由如下 ──"
    bash "$SCRIPT_DIR/v5-change-route.sh" || true
  fi
  echo "✗ --hot-config 拒绝执行 deploy:当前没有任何已证明的热配置生效面。请走 scripts/v5-change-route.sh 给出的 lane。" >&2
  if [[ "$HOT_CONFIG_FORCE" == 1 ]]; then
    echo "✗ --hot-config-force 也不能把空发布变成真发布。紧急绕过只留在 v5-hot-config-lib.sh --check + 审计日志,deploy 入口不再走写 lane。" >&2
  fi
  exit 2
fi
[[ -n "$CUTOVER_NONCE" && ! "$CUTOVER_NONCE" =~ ^[0-9a-f]{32}$ ]] && { echo "✗ cutover nonce 必须是 32 位小写 hex" >&2; exit 2; }
[[ "$CADDY_HTTP_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( CADDY_HTTP_PORT <= 65535 )) \
  || { echo "✗ CADDY_HTTP_PORT 必须是 1..65535 的规范十进制端口" >&2; exit 2; }
if [[ ! "$BASELINE_REMOUNT_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] \
  || (( BASELINE_REMOUNT_TIMEOUT_SECONDS < 60 || BASELINE_REMOUNT_TIMEOUT_SECONDS > 7200 )); then
  echo "✗ OC_V5_BASELINE_REMOUNT_TIMEOUT_SECONDS 必须为 60..7200 秒" >&2
  exit 2
fi
# R2-B1/R2-M1 旗标一致性
[[ "$ENABLE_RELEASE_FLAG" == 1 && "$DISABLE_RELEASE_FLAG" == 1 ]] && { echo "✗ --enable-runtime-release 与 --disable-runtime-release 互斥" >&2; exit 2; }
[[ "$ENABLE_BUNDLE_FLAG" == 1 && "$DISABLE_BUNDLE_FLAG" == 1 ]] && { echo "✗ --enable-platform-bundle 与 --disable-platform-bundle 互斥" >&2; exit 2; }
if [[ ( "$DISABLE_RELEASE_FLAG" == 1 || "$DISABLE_BUNDLE_FLAG" == 1 ) && "$MODE" != "deploy" && "$MODE" != "dist" ]]; then
  echo "✗ --disable-* 仅适用于 deploy / --dist(禁用轴须走完整激活 saga+smoke)" >&2; exit 2
fi
# --image/--image-id 的合法宿主:emergency-tuple(显式候选)与 --disable-runtime-release
# (R3-B1:瘦身稳态下禁用 release 轴必须显式给出**内嵌源码**镜像,否则 tuple 可行性守卫
# 会拒'瘦身镜像+空 release';--bundle 仅 emergency-tuple 用)。
if [[ -n "$EMERG_BUNDLE" && "$MODE" != "emergency-tuple" ]]; then
  echo "✗ --bundle 是 --emergency-tuple 的显式候选参数,不用于其它模式" >&2; exit 2
fi
if [[ -n "$EMERG_IMAGE$EMERG_IMAGE_ID" && "$MODE" != "emergency-tuple" && "$DISABLE_RELEASE_FLAG" != 1 ]]; then
  echo "✗ --image/--image-id 仅用于 --emergency-tuple 或 --disable-runtime-release" >&2; exit 2
fi
if [[ "$DISABLE_RELEASE_FLAG" == 1 && ( ( -n "$EMERG_IMAGE" && -z "$EMERG_IMAGE_ID" ) || ( -z "$EMERG_IMAGE" && -n "$EMERG_IMAGE_ID" ) ) ]]; then
  echo "✗ --disable-runtime-release 的 --image=/--image-id= 必须成对出现(ID 钉死,防 tag 漂移;单传 --image-id 会被静默忽略故拒)" >&2; exit 2
fi
if [[ -n "$TARGET_RUNTIME_IMAGE$TARGET_RUNTIME_IMAGE_ID" ]]; then
  [[ "$MODE" == "deploy" ]] \
    || { echo "✗ --runtime-image/--runtime-image-id 只允许普通 deploy" >&2; exit 2; }
  [[ -n "$TARGET_RUNTIME_IMAGE" && -n "$TARGET_RUNTIME_IMAGE_ID" ]] \
    || { echo "✗ --runtime-image/--runtime-image-id 必须成对提供" >&2; exit 2; }
  [[ "$TARGET_RUNTIME_IMAGE" =~ ^[A-Za-z0-9._/:@-]+$ ]] \
    || { echo "✗ --runtime-image 格式非法" >&2; exit 2; }
  [[ "$TARGET_RUNTIME_IMAGE_ID" =~ ^sha256:[0-9a-f]{64}$ ]] \
    || { echo "✗ --runtime-image-id 必须是 sha256:64位小写hex" >&2; exit 2; }
  [[ "$DISABLE_RELEASE_FLAG" != 1 ]] \
    || { echo "✗ 在线 slim image 切换不能同时 --disable-runtime-release" >&2; exit 2; }
fi

if [[ -n "$COMMERCIAL_FAILURE_POLICY" ]]; then
  [[ "$COMMERCIAL_FAILURE_POLICY" == user-impact-only && ( "$MODE" == deploy || "$MODE" == recover || ( "$MODE" == rollback && "$ROLLBACK_N" == 1 ) ) ]] \
    || { echo '✗ --failure-policy=user-impact-only supports normal deploy, exact-context recover, or confirmed-impact N1 rollback only' >&2; exit 2; }
  [[ "$DEFER_KNOWLEDGE_PLANET_UPGRADE" != 1 ]] \
    || { echo '✗ setup-first requires its own policy adapter; no exposure performed' >&2; exit 2; }
fi

[[ -z "$CP_USER_IMPACT_EVIDENCE" || ( "$MODE" == rollback && "$COMMERCIAL_FAILURE_POLICY" == user-impact-only && "$CP_USER_IMPACT_EVIDENCE" =~ ^[0-9a-f]{64}$ ) ]] || { echo "invalid operator user-impact evidence" >&2; exit 2; }

# ── P1-4: 跨机 SSH ControlMaster 长连接复用 ──
# 进程专属控制目录（mktemp -d，路径严格短于 Unix domain socket 104 字节上限），
# 供短命令 ssh/scp/rsync 复用已认证通道；OC_V5_SSH_MUX=0 可完整关闭兜底。
# 硬安全边界：后台长持锁 production-mutation lease SSH 与长阻塞交互 SSH 必须显式隔离
# (-o ControlMaster=no -o ControlPath=none)，绝不与短命令共享复用通道。
OC_V5_SSH_MUX="${OC_V5_SSH_MUX:-1}"
OC_V5_SSH_MUX_PERSIST="${OC_V5_SSH_MUX_PERSIST:-300}"
[[ "$OC_V5_SSH_MUX_PERSIST" =~ ^[1-9][0-9]*$ ]] || OC_V5_SSH_MUX_PERSIST=300
DEPLOY_SSH_MUX_ACTIVE=0
DEPLOY_SSH_MUX_DIR=""
DEPLOY_SSH_MUX_PATH=""
DEPLOY_SSH_MUX_HOST=""
DEPLOY_SSH_MUX_RSYNC_SAVED=0
DEPLOY_SSH_MUX_RSYNC_PREV=""

_deploy_ssh_args_disables_mux() {
  local opt_arg=0 a
  for a in "$@"; do
    if [[ "$opt_arg" == 1 ]]; then
      opt_arg=0
      case "$a" in
        ControlMaster=*|ControlPath=*|controlmaster=*|controlpath=*) return 0 ;;
      esac
      continue
    fi
    case "$a" in
      --) return 1 ;;
      -o) opt_arg=1 ;;
      -O|-O*|-N|-f|-L|-L*|-R|-R*|-D|-D*|-W|-W*) return 0 ;;
      -oControlMaster=*|-oControlPath=*|-ocontrolmaster=*|-ocontrolpath=*) return 0 ;;
      -[bcDEeFIiJLlmOpQRSWw]) opt_arg=1 ;;
      -*) ;;
      *) return 1 ;; # reached destination host; never inspect remote command args
    esac
  done
  return 1
}

deploy_ssh_mux_init() {
  [[ "${DEPLOY_SSH_MUX_ACTIVE:-0}" != 1 ]] || return 0
  [[ "${DRY:-0}" != 1 && "${OC_V5_SSH_MUX:-1}" != 0 ]] || return 0
  local base="${OC_V5_SSH_MUX_TMPDIR:-/tmp}" dir sock_path
  base="${base%/}"
  [[ -n "$base" ]] || base="/tmp"
  dir="$(umask 077 && mktemp -d "${base}/ocv5-ssh-XXXXXX" 2>/dev/null)" || return 0
  chmod 0700 "$dir" 2>/dev/null || true
  # OpenSSH %C expands to a 40-char hash; enforce strict <104-byte sun_path budget.
  if (( ${#dir} + 41 < 104 )); then
    sock_path="${dir}/%C"
  elif (( ${#dir} + 2 < 104 )); then
    sock_path="${dir}/m"
  else
    rm -rf -- "$dir" 2>/dev/null || true
    dir="$(umask 077 && mktemp -d /tmp/ocv5-ssh-XXXXXX 2>/dev/null)" || return 0
    chmod 0700 "$dir" 2>/dev/null || true
    sock_path="${dir}/%C"
  fi
  DEPLOY_SSH_MUX_DIR="$dir"
  DEPLOY_SSH_MUX_PATH="$sock_path"
  DEPLOY_SSH_MUX_HOST="${KL_HOST:-}"
  DEPLOY_SSH_MUX_ACTIVE=1
  if [[ "${RSYNC_RSH+x}" == x ]]; then
    DEPLOY_SSH_MUX_RSYNC_SAVED=1
    DEPLOY_SSH_MUX_RSYNC_PREV="$RSYNC_RSH"
  else
    DEPLOY_SSH_MUX_RSYNC_SAVED=0
    DEPLOY_SSH_MUX_RSYNC_PREV=""
  fi
  export RSYNC_RSH="ssh -o ControlMaster=auto -o ControlPersist=${OC_V5_SSH_MUX_PERSIST} -o ControlPath=${DEPLOY_SSH_MUX_PATH}"
}

deploy_ssh_mux_cleanup() {
  local dir="${DEPLOY_SSH_MUX_DIR:-}" path="${DEPLOY_SSH_MUX_PATH:-}" host="${DEPLOY_SSH_MUX_HOST:-${KL_HOST:-}}"
  local was_active="${DEPLOY_SSH_MUX_ACTIVE:-0}"
  DEPLOY_SSH_MUX_ACTIVE=0
  DEPLOY_SSH_MUX_DIR=""
  DEPLOY_SSH_MUX_PATH=""
  DEPLOY_SSH_MUX_HOST=""
  if [[ "$was_active" == 1 ]]; then
    if [[ "${DEPLOY_SSH_MUX_RSYNC_SAVED:-0}" == 1 ]]; then
      export RSYNC_RSH="$DEPLOY_SSH_MUX_RSYNC_PREV"
    else
      unset RSYNC_RSH
    fi
    DEPLOY_SSH_MUX_RSYNC_SAVED=0
    DEPLOY_SSH_MUX_RSYNC_PREV=""
  fi
  if [[ "$was_active" == 1 && -n "$path" && -n "$host" ]]; then
    command ssh -O exit -o "ControlPath=${path}" "$host" >/dev/null 2>&1 || true
  fi
  if [[ -n "$dir" && -d "$dir" ]]; then
    rm -rf -- "$dir" 2>/dev/null || true
  fi
}

ssh() {
  if [[ "${DEPLOY_SSH_MUX_ACTIVE:-0}" == 1 && -n "${DEPLOY_SSH_MUX_PATH:-}" ]] \
    && ! _deploy_ssh_args_disables_mux "$@"; then
    command ssh \
      -o ControlMaster=auto \
      -o "ControlPersist=${OC_V5_SSH_MUX_PERSIST:-300}" \
      -o "ControlPath=${DEPLOY_SSH_MUX_PATH}" \
      "$@"
  else
    command ssh "$@"
  fi
}

scp() {
  if [[ "${DEPLOY_SSH_MUX_ACTIVE:-0}" == 1 && -n "${DEPLOY_SSH_MUX_PATH:-}" ]] \
    && ! _deploy_ssh_args_disables_mux "$@"; then
    command scp \
      -o ControlMaster=auto \
      -o "ControlPersist=${OC_V5_SSH_MUX_PERSIST:-300}" \
      -o "ControlPath=${DEPLOY_SSH_MUX_PATH}" \
      "$@"
  else
    command scp "$@"
  fi
}

run() { if [[ "$DRY" == 1 ]]; then echo "  [dry-run] $*"; else eval "$@"; fi; }
sshk() { if [[ "$DRY" == 1 ]]; then echo "  [dry-run] ssh $KL_HOST '$*'"; else ssh "$KL_HOST" "$@"; fi; }

slot_baseline_dir() { # <A|B>
  printf '%s/packages/commercial/agent-sandbox/ccb-baseline\n' "$(slot_src "$1")"
}

run_baseline_guard_remote() { # <mode> <absolute-path> [extra-args...]
  local guard_mode="$1" target="$2" qmode qtarget extra_q="" q a
  shift 2
  [[ "$guard_mode" =~ ^(check-release|harden-release|check-release-legacy-cursor|harden-release-legacy-cursor|check-structure-release|check-structure-release-legacy-cursor|check-dir|harden-dir|verify-release|write-manifest)$ ]] \
    || { echo "✗ baseline guard mode 非法:$guard_mode" >&2; return 2; }
  [[ "$target" =~ ^/[A-Za-z0-9._/-]+$ ]] \
    || { echo "✗ baseline guard path 非法:$target" >&2; return 2; }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] baseline guard $guard_mode $target $*"
    return 0
  fi
  printf -v qmode '%q' "$guard_mode"
  printf -v qtarget '%q' "$target"
  for a in "$@"; do
    printf -v q '%q' "$a"
    extra_q+=" $q"
  done
  ssh "$KL_HOST" "bash -s -- $qmode $qtarget$extra_q" < "$BASELINE_GUARD_SCRIPT"
}

assert_release_baseline_security() { # <absolute-release-root>
  run_baseline_guard_remote check-release "$1" \
    || { echo "✗ 目标 release 的 CCB baseline 不完整/不安全:$1" >&2; return 1; }
}

harden_release_baseline() { # <absolute-release-root>
  run_baseline_guard_remote harden-release "$1" \
    || { echo "✗ release CCB baseline 权限收紧/复验失败:$1" >&2; return 1; }
}

harden_legacy_release_baseline() { # <absolute-release-root>
  run_baseline_guard_remote harden-release-legacy-cursor "$1" \
    || { echo "✗ legacy release CCB baseline 权限收紧/复验失败:$1" >&2; return 1; }
}

assert_legacy_release_baseline_security() { # <absolute-release-root>
  run_baseline_guard_remote check-release-legacy-cursor "$1" \
    || { echo "✗ legacy serving release 的 CCB baseline 不完整/不安全:$1" >&2; return 1; }
}

write_release_baseline_manifest() { # <release-root> <40-hex-source>
  local root="$1" sha="$2"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "✗ write baseline manifest: sourceCommit 非法" >&2; return 1; }
  run_baseline_guard_remote write-manifest "$root" "$sha" \
    || { echo "✗ 写入 .baseline-manifest.json 失败:$root" >&2; return 1; }
}

# True when this release's .complete.sourceCommit is a strict ancestor of
# LEGACY_MANIFEST_CUTOFF_COMMIT (the first SHA that writes manifests).
# Empty cutoff → never auto-allow (fail-closed until the merge SHA is filled).
release_source_predates_manifest_cutoff() { # <release-root>
  local release="$1" serving_sha
  [[ "$LEGACY_MANIFEST_CUTOFF_COMMIT" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ -n "$release" ]] || return 1
  [[ "${DRY:-0}" == 1 ]] && return 1
  serving_sha="$(ssh "$KL_HOST" "jq -er '.sourceCommit | select(type==\"string\" and test(\"^[0-9a-f]{40}$\"))' '$release/.complete'" 2>/dev/null)" || return 1
  [[ "$serving_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$serving_sha" != "$LEGACY_MANIFEST_CUTOFF_COMMIT" ]] || return 1
  git -C "$REPO_ROOT" merge-base --is-ancestor "$serving_sha" "$LEGACY_MANIFEST_CUTOFF_COMMIT" 2>/dev/null
}

# Two-question baseline verify: (a) release matches its own manifest;
# (b) current checkout MIN_SECURITY_POLICY. Missing manifest is FATAL unless
# --allow-legacy-manifest-missing / rollback flag / cutoff ancestry / one-cycle
# fallback classifier says otherwise.
verify_release_baseline_security() { # <absolute-release-root>
  local release="$1"
  local extra=()
  if [[ "${ALLOW_LEGACY_MANIFEST_MISSING:-0}" == 1 \
     || "${ROLLBACK_LEGACY_BASELINE_OK:-0}" == 1 ]] \
     || release_source_predates_manifest_cutoff "$release" \
     || { [[ "${OC_V5_LEGACY_BASELINE_FALLBACK:-1}" == 1 ]] && serving_release_uses_legacy_baseline "$release"; }; then
    extra+=(--allow-legacy-manifest-missing)
  fi
  run_baseline_guard_remote verify-release "$release" "${extra[@]}" \
    || { echo "✗ release baseline 两问校验失败:$release" >&2; return 1; }
}

# One-cycle fallback classifier for missing-manifest releases.
# Compensation/rollback may re-serve a predecessor that predates skills added
# in this checkout (e.g. multi-model-review). Official --rollback already
# prefixes ROLLBACK_LEGACY_BASELINE_OK=1; compensation callers historically did
# not, so this helper still returns true when serving != BUILT_RELEASE.
# --recover has no build (BUILT_RELEASE empty). Identity is serving .complete
# sourceCommit vs this checkout HEAD: unequal → legacy; unreadable / non-40-hex
# / ssh fail / DRY → strict (fail-closed, same as today).
# verify_release_baseline_security consults this only when
# OC_V5_LEGACY_BASELINE_FALLBACK=1 (default). Delete after cutoff is filled
# and every live/rollback target has .baseline-manifest.json.
serving_release_uses_legacy_baseline() { # <serving-release>
  local serving="${1:-}" serving_sha checkout_sha
  [[ "${ROLLBACK_LEGACY_BASELINE_OK:-0}" == 1 ]] && return 0
  [[ -n "${BUILT_RELEASE:-}" && -n "$serving" && "$serving" != "$BUILT_RELEASE" ]] && return 0
  # Fast path above covers this invocation's new vs predecessor. Recover (and
  # any lane that never assigned BUILT_RELEASE) must still classify by source.
  [[ -n "${BUILT_RELEASE:-}" ]] && return 1
  [[ -n "$serving" ]] || return 1
  [[ "${DRY:-0}" == 1 ]] && return 1
  serving_sha="$(ssh "$KL_HOST" "jq -er '.sourceCommit | select(type==\"string\" and test(\"^[0-9a-f]{40}$\"))' '$serving/.complete'" 2>/dev/null)" || return 1
  [[ "$serving_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  checkout_sha="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null)" || return 1
  [[ "$checkout_sha" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$serving_sha" != "$checkout_sha" ]] && return 0
  return 1
}

install_v5_slot_units() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 安装 A/B slot + loopback baseline port guard units，启用并实测 18893 占位"
    return 0
  fi
  local unit
  for unit in openclaude-v5.service openclaude-v5-b.service \
    "$V5_BASELINE_PORT_GUARD_SOCKET" "$V5_BASELINE_PORT_GUARD_SERVICE"; do
    rsync -az "$REPO_ROOT/deploy/v5/$unit" \
      "$KL_HOST:/etc/systemd/system/$unit" || return 1
  done
  ssh "$KL_HOST" "set -Eeuo pipefail
    test -x /usr/lib/systemd/systemd-socket-proxyd
    systemd-analyze verify \
      /etc/systemd/system/openclaude-v5.service \
      /etc/systemd/system/openclaude-v5-b.service \
      /etc/systemd/system/$V5_BASELINE_PORT_GUARD_SOCKET \
      /etc/systemd/system/$V5_BASELINE_PORT_GUARD_SERVICE
    systemctl daemon-reload
    systemctl enable '$V5_BASELINE_PORT_GUARD_SOCKET' >/dev/null
    # Restarting a required socket propagates to A/B dependents on systemd 255.
    # Never hide a master restart in this pre-maintenance preparation lane.
    if ! systemctl is-active --quiet '$V5_BASELINE_PORT_GUARD_SOCKET'; then
      systemctl start '$V5_BASELINE_PORT_GUARD_SOCKET'
    fi" || return 1
  assert_v5_baseline_port_guard
}

# 高频 monitor 是 host ops surface，不属于 A/B master release。固定版本目录 + current
# 指针让 active slot 切换/回滚都不会把 timer 带回旧脚本；安装仍只走本脚本的部署锁、
# production-mutation lease 与 mutation supervisor。
install_v5_host_monitor() {
  echo "══ v5 host monitor bundle 原子安装(A/B 独立)══"
  local local_stage remote_stage monitor_sha rc=0
  local_stage="$(mktemp -d "${TMPDIR:-/tmp}/oc-v5-monitor-stage.XXXXXX")" || return 1
  for file in scripts/v5-monitor.sh scripts/v5-daily-check.sh \
    scripts/v5-alert-fail.sh scripts/v5-alert-fanout.sql \
    scripts/v5-monitor-host-install-remote.sh \
    deploy/v5/openclaude-v5-monitor.service deploy/v5/openclaude-v5-monitor.timer \
    deploy/v5/openclaude-v5-daily.service deploy/v5/openclaude-v5-daily.timer \
    deploy/v5/openclaude-v5-alert-fail@.service; do
    [[ -f "$REPO_ROOT/$file" ]] || {
      echo "✗ monitor bundle 缺文件:$file" >&2
      rm -rf -- "$local_stage"
      return 1
    }
    cp -a -- "$REPO_ROOT/$file" "$local_stage/$(basename "$file")"
  done
  chmod 0755 "$local_stage/v5-monitor.sh" "$local_stage/v5-daily-check.sh" \
    "$local_stage/v5-alert-fail.sh" \
    "$local_stage/v5-monitor-host-install-remote.sh"
  chmod 0644 "$local_stage/v5-alert-fanout.sql" "$local_stage"/*.service "$local_stage"/*.timer
  (
    cd "$local_stage"
    sha256sum v5-monitor.sh v5-daily-check.sh v5-alert-fail.sh v5-alert-fanout.sql \
      v5-monitor-host-install-remote.sh \
      openclaude-v5-monitor.service openclaude-v5-monitor.timer \
      openclaude-v5-daily.service openclaude-v5-daily.timer \
      openclaude-v5-alert-fail@.service > SHA256SUMS
  )
  monitor_sha="$(sha256sum "$local_stage/SHA256SUMS" | awk '{print $1}')"
  remote_stage="/var/lib/openclaude-v5/.monitor-stage-${monitor_sha}-$$"

  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] ship monitor-$monitor_sha → $KL_HOST:$V5_MONITOR_ROOT/releases/monitor-$monitor_sha"
    echo "  [dry-run] stop monitor+daily timers，等待 oneshot/alert-fail 自然排空 → exact pool-state migration → atomically install current+units → live monitor oneshot → restore both timers"
    rm -rf -- "$local_stage"
    return 0
  fi

  if ! ssh "$KL_HOST" "rm -rf -- '$remote_stage' && install -d -m 0700 '$remote_stage'" \
      || ! rsync -az --chmod=F600,D700 "$local_stage/" "$KL_HOST:$remote_stage/"; then
    echo "✗ monitor bundle staging 上传失败" >&2
    ssh "$KL_HOST" "rm -rf -- '$remote_stage'" >/dev/null 2>&1 || true
    rm -rf -- "$local_stage"
    return 1
  fi
  rm -rf -- "$local_stage"

  if ssh "$KL_HOST" bash "$remote_stage/v5-monitor-host-install-remote.sh" \
      "$remote_stage" "$V5_MONITOR_ROOT" "$monitor_sha" "$V5_MONITOR_STATE"; then
    rc=0
  else
    rc=$?
    echo "✗ host monitor 原子安装失败" >&2
  fi
  if [[ "$rc" == 86 ]]; then
    echo "FATAL:monitor 安装回滚未完整收敛；保留远端 stage=$remote_stage 与 mutation in-flight marker 供 --recover 裁决" >&2
  else
    ssh "$KL_HOST" "rm -rf -- '$remote_stage'" >/dev/null 2>&1 || true
  fi
  return "$rc"
}

strip_shared_baseline_env_keys() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 原子剥离 V5 shared env 的 baseline DIR/OPTIONAL/remote URL(保 owner/mode+备份)"
    return 0
  fi
  ssh "$KL_HOST" bash -s -- "$V5_ENV" <<'REMOTE'
set -Eeuo pipefail
env_file="$1"
lock=/var/lock/oc-v5-baseline-env.lock
mkdir -p "$(dirname "$lock")"
touch "$lock"; chmod 600 "$lock"
exec 9>"$lock"; flock -x 9
[[ -f "$env_file" && ! -L "$env_file" ]] || {
  echo "FATAL: V5 env missing or symlink: $env_file" >&2; exit 1;
}
forbidden='^[[:space:]]*(OC_V3_CCB_BASELINE_DIR|OC_V3_CCB_BASELINE_OPTIONAL|OPENCLAUDE_MASTER_BASELINE_BASE_URL)='
probe_rc=0
grep -Eq "$forbidden" "$env_file" || probe_rc=$?
if (( probe_rc == 0 )); then
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  backup="${env_file}.bak-baseline-${ts}"
  cp -a -- "$env_file" "$backup"
  tmp="${env_file}.baseline.$$"
  trap 'rm -f -- "$tmp"' EXIT
  filter_rc=0
  grep -Ev "$forbidden" "$env_file" > "$tmp" || filter_rc=$?
  (( filter_rc <= 1 )) || {
    echo "FATAL: failed to filter shared V5 env(rc=$filter_rc); original preserved" >&2
    exit 1
  }
  [[ -s "$tmp" ]] || { echo "FATAL: stripped V5 env would be empty" >&2; exit 1; }
  chown --reference="$env_file" "$tmp"
  chmod --reference="$env_file" "$tmp"
  sync -f "$tmp" 2>/dev/null || sync
  mv -f -- "$tmp" "$env_file"
  sync -f "$(dirname "$env_file")" 2>/dev/null || sync
  trap - EXIT
  echo "  ✓ shared baseline env keys removed(backup=$backup)"
elif (( probe_rc == 1 )); then
  echo "  · shared baseline env keys already absent"
else
  echo "FATAL: failed to inspect shared V5 env(rc=$probe_rc)" >&2
  exit 1
fi
verify_rc=0
grep -Eq "$forbidden" "$env_file" || verify_rc=$?
case "$verify_rc" in
  0) echo "FATAL: shared baseline env keys remain after migration" >&2; exit 1 ;;
  1) : ;;
  *) echo "FATAL: failed to verify migrated V5 env(rc=$verify_rc)" >&2; exit 1 ;;
esac
REMOTE
}

assert_v5_baseline_port_guard() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 18893 必须仅有 systemd loopback 占位，且 wildcard bind 实测 EADDRINUSE"
    return 0
  fi
  ssh "$KL_HOST" bash -s -- "$V5_BASELINE_PORT_GUARD_SOCKET" "$V5_BASELINE_PORT" <<'REMOTE'
set -Eeuo pipefail
unit="$1"; port="$2"
systemctl is-active --quiet "$unit" || {
  echo "FATAL: V5 baseline port guard is not active: $unit" >&2
  exit 1
}
command -v ss >/dev/null
ss_rc=0
listeners="$(ss -ltnH "sport = :$port")" || ss_rc=$?
(( ss_rc == 0 )) || {
  echo "FATAL: cannot inspect V5 baseline guard listener(rc=$ss_rc)" >&2
  exit 1
}
count="$(printf '%s\n' "$listeners" | awk 'NF { n += 1 } END { print n + 0 }')"
address="$(printf '%s\n' "$listeners" | awk 'NF { print $4 }')"
[[ "$count" == 1 && "$address" == "127.0.0.1:$port" ]] || {
  echo "FATAL: expected exactly one loopback V5 baseline guard on 127.0.0.1:$port; listeners=${listeners:-<none>}" >&2
  exit 1
}
# This is the enforcement proof that SocketBindDeny could not provide on the
# production kernel/systemd combination: the legacy wildcard bind must fail
# specifically because the loopback reservation already owns this TCP port.
python3 - "$port" <<'PY'
import errno
import socket
import sys

port = int(sys.argv[1])
probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
try:
    probe.bind(("0.0.0.0", port))
except OSError as exc:
    if exc.errno != errno.EADDRINUSE:
        raise
else:
    raise SystemExit(f"FATAL: wildcard bind unexpectedly succeeded on {port}")
finally:
    probe.close()
PY
REMOTE
}

# One-time-safe and idempotent transition for the historical V5 layout:
# install the loopback-only 18893 reservation + slot-local units first (without
# restarting master), then harden the serving release and remove shared keys.
# Ordering matters: once the previously invalid tree becomes valid, an old
# release would otherwise start its legacy BaselineServer during compensation.
# The occupied loopback port makes its wildcard bind fail while staying remote-inaccessible.
prepare_live_baseline_safety() {
  local live_release
  live_release="$(bg_current_release "$ACTIVE_SRC")"
  [[ "$DRY" == 1 ]] && live_release="${live_release:-$RELEASES_ROOT/rel-active-dry}"
  [[ -n "$live_release" ]] || { echo "✗ 无法解析当前 serving release,拒绝迁移 baseline 配置" >&2; return 1; }
  if [[ "$DRY" != 1 ]]; then
    [[ "$live_release" == "$RELEASES_ROOT"/rel-* ]] \
      || { echo "✗ serving release 不在可信 releases 根:$live_release" >&2; return 1; }
    assert_release_marker "$live_release" \
      || { echo "✗ serving release 完整标记无效:$live_release" >&2; return 1; }
  fi
  echo "── V5 CCB baseline 一次性安全迁移(current=$live_release)──"
  install_v5_slot_units || return 1
  harden_legacy_release_baseline "$live_release" || return 1
  strip_shared_baseline_env_keys || return 1
  assert_legacy_release_baseline_security "$live_release" || return 1
}

assert_live_baseline_security_for_slot() { # <A|B>
  local slot="$1" unit src expected
  unit="$(slot_unit "$slot")"; src="$(slot_src "$slot")"; expected="$(slot_baseline_dir "$slot")"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] $unit /proc env baseline=$expected,OPTIONAL/remote URL absent,tree strict"
    return 0
  fi
  ssh "$KL_HOST" bash -s -- "$unit" "$expected" "$V5_ENV" <<'REMOTE' || return 1
set -Eeuo pipefail
unit="$1"; expected="$2"; env_file="$3"
pid="$(systemctl show -p MainPID --value "$unit")"
[[ "$pid" =~ ^[1-9][0-9]*$ && -r "/proc/$pid/environ" ]] || {
  echo "FATAL: $unit has no readable live process env" >&2; exit 1;
}
mapfile -t dirs < <(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^OC_V3_CCB_BASELINE_DIR=//p')
[[ "${#dirs[@]}" == 1 && "${dirs[0]}" == "$expected" ]] || {
  echo "FATAL: $unit effective baseline path mismatch(expected=$expected count=${#dirs[@]})" >&2; exit 1;
}
if tr '\0' '\n' < "/proc/$pid/environ" | grep -Eqi \
    '^(OC_V3_CCB_BASELINE_OPTIONAL=(1|true|yes)|OPENCLAUDE_MASTER_BASELINE_BASE_URL=)'; then
  echo "FATAL: $unit still has dev-only/remote baseline env" >&2; exit 1
fi
shared_rc=0
grep -Eq '^[[:space:]]*(OC_V3_CCB_BASELINE_DIR|OC_V3_CCB_BASELINE_OPTIONAL|OPENCLAUDE_MASTER_BASELINE_BASE_URL)=' "$env_file" || shared_rc=$?
case "$shared_rc" in
  0) echo "FATAL: shared V5 env still contains slot/dev/remote baseline key" >&2; exit 1 ;;
  1) : ;;
  *) echo "FATAL: cannot inspect shared V5 env(rc=$shared_rc)" >&2; exit 1 ;;
esac
REMOTE
  local live_release
  live_release="$(bg_current_release "$src")"
  [[ -n "$live_release" ]] || { echo "✗ live release 无法解析:$src" >&2; return 1; }
  verify_release_baseline_security "$live_release" || return 1
  # V5 is local-only (deploy/v5/P1-PLAN.md). A loopback-only reservation blocks
  # the old wildcard BaselineServer bind across rollback and A/B canary masters.
  assert_v5_baseline_port_guard || {
    echo "✗ V5 baseline 历史端口未被可信回环守卫占位" >&2; return 1;
  }
  echo "  ✓ $unit baseline 生效路径/结构/fail-closed 配置完整"
}

assert_repo_required_migrations() { assert_required_migrations "$RELEASE_METADATA" local; }
assert_release_required_migrations() { assert_required_migrations "$1/deploy/v5/release-metadata.json" remote; }

# 0151 once got applied as postgres instead of `SET LOCAL ROLE openclaude`, so
# schema_migrations was green while the runtime role could not write either new
# telemetry table. Keep this an explicit application-role capability gate: a
# recorded migration without its effective grants is not deploy/smoke-ready.
assert_0151_runtime_privileges() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 校验 0151 runtime 对象 owner 与应用角色逐项权限"
    return 0
  fi
  if ssh "$KL_HOST" bash -s -- "$V5_ENV" <<'REMOTE'
set -Eeuo pipefail
env_file="$1"
[[ -r "$env_file" ]] || { echo "FATAL: env 不可读:$env_file" >&2; exit 1; }
dburl="$(grep '^DATABASE_URL=' "$env_file" | tail -n 1 | cut -d= -f2-)"
[[ -n "$dburl" ]] || { echo "FATAL: DATABASE_URL missing:$env_file" >&2; exit 1; }
ready="$(psql "$dburl" -X -v ON_ERROR_STOP=1 -tAc "SELECT (
  has_table_privilege(current_user,'public.product_friction_events','SELECT')
  AND has_table_privilege(current_user,'public.product_friction_events','INSERT')
  AND has_table_privilege(current_user,'public.product_friction_events','UPDATE')
  AND has_table_privilege(current_user,'public.product_friction_events','DELETE')
  AND has_table_privilege(current_user,'public.image_generation_attempts','SELECT')
  AND has_table_privilege(current_user,'public.image_generation_attempts','INSERT')
  AND has_table_privilege(current_user,'public.image_generation_attempts','UPDATE')
  AND has_table_privilege(current_user,'public.image_generation_attempts','DELETE')
  AND has_sequence_privilege(current_user,'public.image_generation_attempts_id_seq','SELECT')
  AND has_sequence_privilege(current_user,'public.image_generation_attempts_id_seq','USAGE')
  AND has_function_privilege(current_user,'public.canonicalize_legacy_codex_terminal_snapshot()','EXECUTE')
  AND has_function_privilege(current_user,'public.oc_0151_canonicalize_billing_array(jsonb)','EXECUTE')
  AND has_function_privilege(current_user,'public.canonicalize_legacy_lossless_tape_header()','EXECUTE')
  AND has_function_privilege(current_user,'public.canonicalize_legacy_lossless_agent_group()','EXECUTE')
  AND has_function_privilege(current_user,'public.reject_finalized_lossless_tape_part()','EXECUTE')
  AND has_function_privilege(current_user,'public.capture_legacy_image_attempt_on_terminal()','EXECUTE')
  AND has_function_privilege(current_user,'public.clear_github_workspace_on_session_delete()','EXECUTE')
  AND (SELECT pg_get_userbyid(c.relowner)='openclaude' FROM pg_class c
        WHERE c.oid='public.product_friction_events'::regclass)
  AND (SELECT pg_get_userbyid(c.relowner)='openclaude' FROM pg_class c
        WHERE c.oid='public.image_generation_attempts'::regclass)
  AND (SELECT pg_get_userbyid(c.relowner)='openclaude' FROM pg_class c
        WHERE c.oid='public.image_generation_attempts_id_seq'::regclass)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.canonicalize_legacy_codex_terminal_snapshot()'::regprocedure)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.oc_0151_canonicalize_billing_array(jsonb)'::regprocedure)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.canonicalize_legacy_lossless_tape_header()'::regprocedure)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.canonicalize_legacy_lossless_agent_group()'::regprocedure)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.reject_finalized_lossless_tape_part()'::regprocedure)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.capture_legacy_image_attempt_on_terminal()'::regprocedure)
  AND (SELECT pg_get_userbyid(p.proowner)='openclaude' FROM pg_proc p
        WHERE p.oid='public.clear_github_workspace_on_session_delete()'::regprocedure)
)::text" | tr -d '[:space:]')"
[[ "$ready" == true ]] || { echo "FATAL: 0151 runtime privileges incomplete for DATABASE_URL role" >&2; exit 1; }
REMOTE
  then
    echo "  ✓ 0151 runtime ownership/privileges 完整"
  else
    echo "✗ 0151 runtime ownership/privileges 校验失败（迁移可能由错误 owner apply）" >&2
    return 1
  fi
}

