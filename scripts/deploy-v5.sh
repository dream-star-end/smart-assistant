#!/usr/bin/env bash
# deploy-v5.sh — v5 Aurora 灰度实例的专属部署 lane(与 deploy-v3.sh 完全分离)。
#
# v5 = 同机(kl-mirror)第二 gateway 实例,与现网 v3 完全隔离:
#   - 源码树   /opt/openclaude/openclaude-v5      (本脚本 rsync 的单一权威)
#   - HOME     /root/.openclaude-v5               (会话 SQLite/uploads,独立)
#   - env      /etc/openclaude/commercial-v5.env  (从 v3 env 派生 + 覆盖键)
#   - 端口     127.0.0.1:18790                    (openclaude.json gateway.port)
#   - systemd  openclaude-v5.service
#   - 日志     /var/log/openclaude-v5.log
#   - 共享     PG / Redis(身份·计费·账号池权威),但控制面静默(channel=v5)
#
# 红线:本脚本【绝不】 touch v3 的 openclaude.service / commercial.env /
#       /opt/openclaude/openclaude / /root/.openclaude / Caddy。Caddy 标签分流由
#       独立步骤(scripts/v5-caddy-*.sh,人工 + 加法式 + 备份 + reload)处理。
#
# 用法:
#   scripts/deploy-v5.sh --bootstrap   # 首次:建源码树/HOME/openclaude.json/env/unit + 拷依赖 + 起服务
#   scripts/deploy-v5.sh               # 增量部署:快照 + rsync 源码 + restart v5 + smoke
#   scripts/deploy-v5.sh --with-dist   # 代码+前端两生效面、【单次】重启(首选;两段式成对重启会二次掐断在途 turn)
#   scripts/deploy-v5.sh --runtime-image=REF --runtime-image-id=sha256:...
#                                  # 在线切换已构建 slim image；完整 tuple 由 hotcfg joint saga 原子提交
#   scripts/deploy-v5.sh --with-dist --defer-knowledge-planet-upgrade
#                                  # 一次性先上线知识星球扫码 UI；保留旧 v1.0 执行 pin，扫码后再走正常升级
#   scripts/deploy-v5.sh --smoke       # 仅跑 v5 健康/隔离断言
#   scripts/deploy-v5.sh --hot-config  # 安全带:打印 v5-change-route 后拒绝部署(allow 为空,走写 lane=绿灯空发布)
#   scripts/v5-change-route.sh         # 改动路由顾问:输入变更集,输出该走哪条 lane
#                                  # 只接受 catalog/env/文案;TS/JS/schema/迁移直接拒绝。绕过必须
#                                  # --hot-config-force + OC_V5_HOT_CONFIG_FORCE_REASON(写审计日志)。
#   scripts/deploy-v5.sh --dist        # 仅前端生效面:vite build + 竞态安全 rsync + 资产GC + restart + 版本握手 smoke
#   scripts/deploy-v5.sh --census-ccb-baseline  # 只读统计缺 baseline mount 的 V5 容器
#   scripts/deploy-v5.sh --remount-ccb-baseline # 持部署锁，逐个 drain/reprovision 后复验
#
# 并发:所有写模式过 /var/lock/oc-v5-deploy.lock 全局互斥(多会话并行开发硬保证),
#       持有者信息在 .holder;等待 900s 超时 fail-loud。开发发布还必须先进入
#       scripts/v5-release-queue.sh 的持久 FIFO；一个 active 项覆盖 merge→finalize 全周期。
#   scripts/deploy-v5.sh --prepare-offline-cutover --target-image=TAG
#                                  # 服务在线健康时生成一次性离线切换清单/完整恢复包
#   scripts/deploy-v5.sh --offline-recycle --cutover-nonce=NONCE
#   scripts/deploy-v5.sh --stage --cutover-nonce=NONCE
#   scripts/deploy-v5.sh --activate-staged --cutover-nonce=NONCE
#   scripts/deploy-v5.sh --rollback    # 恢复 .prev.1 + restart(收尾追加一次非阻断 real-turn canary)
#   scripts/deploy-v5.sh --rollback=N  # 恢复 .prev.N(N=1..5)+ restart
#   scripts/deploy-v5.sh --allow-legacy-manifest-missing
#                                  # 缺 .baseline-manifest.json 时走旧 legacy 基线校验；
#                                  # 新 release（有 manifest）仍按自身清单 + MIN_SECURITY_POLICY。
#   scripts/deploy-v5.sh --install-monitor # 原子安装独立于 A/B slot 的 host monitor bundle
#   scripts/deploy-v5.sh --reclaim-mutation-lease
#                                  # 回收陈旧的 kl-mirror production-mutation lease:读远端 fencing meta →
#                                  # kill -0 校验 holder → 仅当陈旧(holder 不存在 / 超 TTL)才清锁,否则拒绝并打印持有者。
#                                  # 明知部署已死时可 OC_V5_RECLAIM_FORCE=1 强制(runbook 记载的紧急旁路)。
#   scripts/deploy-v5.sh --reclaim-mutation-inflight
#                                  # 官方回收残留 .mutation-lane-inflight:deploy_state 已 stable 且 candidate 空、
#                                  # lease 无 holder、无 detached deploy unit、nonce 无活进程、marker 年龄≥阈值
#                                  # (默认 1800s,OC_V5_INFLIGHT_RECLAIM_MIN_AGE_SECONDS)才清。只清 marker,
#                                  # 不碰 .manual-recovery-required。任一证据不足 fail-closed。
#   scripts/deploy-v5.sh --stage=prewarm [--with-dist] [--egress]
#                                  # L0 真蓝绿预热:构建 + 空闲槽启动 + /healthz + 最小功能核(在线槽零中断)
#                                  # 停在 phase=canary,step=10(READY),cohort_percent=0 并输出 CANDIDATE_READY
#   scripts/deploy-v5.sh --stage=cutover [--keep-old-standby-sec=900] [--drain-ws]
#                                  # L1 一键切流:旧槽 cutover-fence + cutover-readiness 优雅排空 +
#                                  # Caddy 原子切流(含 preview-host 端口同步) + refresh-desired + 四门槛 + 热备收口
#   scripts/deploy-v5.sh --env=dogfood ...  # 分派到 scripts/deploy-v5-selfhost.sh(v3-dev-sg dogfood 轨;不碰 KL_HOST/Caddy)
#   scripts/deploy-v5.sh --env=prod ...     # 显式 prod(= 缺省,kl-mirror 商业生产轨,零变更)
#   scripts/deploy-v5.sh --help    # 打印命令行参数说明
#   scripts/deploy-v5.sh --dry-run     # 只打印将执行的动作
#
# runtime hotcfg(§5,两轴独立开关):
#   --enable-runtime-release / --enable-platform-bundle    # 首次启用该轴(随本次 deploy 激活)
#   --disable-runtime-release / --disable-platform-bundle  # 禁用该轴:本次激活把 env 键写**空值**
#                                                          # (R2-B1 三态写),走完整 saga+smoke
#   --emergency-tuple [--image=REF --image-id=ID --bundle=DIR]
#       # 登记逃生 tuple。缺省取当前 env 四键;显式候选(R2-M1)供瘦身稳态直接登记内嵌镜像逃生点,
#       # 不必先把现网翻到空 release。硬验含 immutable ID 钉死(inspect .Id == image_id)。
#
# 模型权威(docs/V5_MODEL_AUTHORITY_PLAN.md §7 六步上线;四面 = DB/master/egress/容器 runtime):
#   --model-authority-preflight   # 只读:四面活体 capability 逐面结论(不抢部署锁)
#   --enable-model-authority      # 步骤 4:四面全绿 → OC_MODEL_AUTHORITY=1 → 重启 master+egress → smoke
#   --disable-model-authority     # 步骤 4 回滚:关 flag(**cutover 后拒绝执行**)
#   --model-authority-observation-status # 只读:观察窗/请求/长 turn/canary/seed/emergency 证据
#   --enable-seed-authority-by-rev # 全 fleet(含 stopped)bundle census 后开启 seed 阶段 B
#   --record-model-authority-emergency-drill # emergency 激活+恢复后核验 history 并登记证据
#   --model-authority-cutover     # 步骤 5:置位不可逆兼容地板 marker(DB 单行 + env 键)
#                                 # 置位后:deploy/rollback 拒绝激活缺 capability 的 release/tuple;
#                                 #        master/egress 在 flag 关闭态拒启;admin catalog 状态机开放。
#   --enable-runtime-tape-batching # 显式开启 format-3 runtime-event 物理批存储；要求当前及
#                                  # previous rollback release 都具备 reader capability。
set -euo pipefail

# ── --env=dogfood|prod 统一入口(OCV5-1165,物理隔离) ──
# 必须在加载任何 KL_HOST / Caddy / kl-mirror 逻辑之前分派:
#   --env=dogfood → 立即 exec scripts/deploy-v5-selfhost.sh(透传其余参数;不碰 KL_HOST/Caddy)
#   --env=prod 或缺省 → 原 kl-mirror 商业生产逻辑(零变更;--env=prod 仅被消费,不下传)
_oc_deploy_env="prod"
_oc_deploy_env_seen=0
_oc_passthru=()
for _oc_a in "$@"; do
  case "$_oc_a" in
    --env=*)
      if [[ "$_oc_deploy_env_seen" == "1" ]]; then
        echo "FATAL: --env 只能指定一次" >&2
        exit 2
      fi
      _oc_deploy_env_seen=1
      _oc_deploy_env="${_oc_a#--env=}"
      ;;
    *) _oc_passthru+=("$_oc_a") ;;
  esac
done
case "$_oc_deploy_env" in
  prod) set -- ${_oc_passthru[@]+"${_oc_passthru[@]}"} ;;
  dogfood)
    _oc_dogfood_script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy-v5-selfhost.sh"
    [[ -f "$_oc_dogfood_script" ]] || {
      echo "FATAL: 缺 dogfood 部署脚本: $_oc_dogfood_script" >&2
      exit 1
    }
    exec bash "$_oc_dogfood_script" ${_oc_passthru[@]+"${_oc_passthru[@]}"}
    ;;
  *)
    echo "FATAL: --env 只接受 dogfood|prod,got: ${_oc_deploy_env}" >&2
    exit 2
    ;;
esac
unset _oc_deploy_env _oc_deploy_env_seen _oc_passthru _oc_a _oc_dogfood_script

KL_HOST="${KL_HOST:-kl-mirror}"
REMOTE_SRC="/opt/openclaude/openclaude-v5"
REMOTE_V3_SRC="/opt/openclaude/openclaude"
V5_HOME="/root/.openclaude-v5"
V5_ENV="/etc/openclaude/commercial-v5.env"
V3_ENV="/etc/openclaude/commercial.env"
V5_UNIT="openclaude-v5.service"
V5_BASELINE_PORT="18893"
V5_BASELINE_PORT_GUARD_SOCKET="openclaude-v5-baseline-port-guard.socket"
V5_BASELINE_PORT_GUARD_SERVICE="openclaude-v5-baseline-port-guard.service"
# egress split 独立进程 unit(容器 LLM 出站面 172.31.0.1:18892)。bootstrap 必装:
# overrides 无条件 OC_EGRESS_SPLIT=1,unit 缺失 → master 以 split 模式起但 18892
# 无人监听,容器 LLM 流量全挂(新机 bootstrap 曾踩此雷)。
V5_EGRESS_UNIT="openclaude-v5-egress.service"
# OCV5-391: egress blue-green slots (openclaude-v5-egress@{A,B}.socket/.service, one shared
# SO_REUSEPORT listener). scripts/v5-egress-slots.sh runs the flip on the production host.
V5_EGRESS_SLOT_SERVICE_TPL="openclaude-v5-egress@.service"
EGRESS_SLOT_PREDRAIN_SEC="${EGRESS_SLOT_PREDRAIN_SEC:-600}"
# 全局 egress 独立 release 指针。它不能跟随 A/B candidate 自动切换；只有显式
# --egress 才原子翻转到本次 release，避免 P3 stable=B 时仍从 slot A 跑旧代码。
V5_EGRESS_SRC="/opt/openclaude/openclaude-v5-egress"
V5_PORT="18790"
# Caddy 对外 HTTP 监听端口。生产固定默认 80；仅隔离预发在宿主 80 被占用时覆盖。
# 在线 deploy 的 planned-maintenance public probe 与 P3 Caddy apply/verify 必须共用此值。
CADDY_HTTP_PORT="${CADDY_HTTP_PORT:-80}"
# ── P3 双 master slot 静态映射(RFC-v5-dual-master-cohort §3)──
# A={openclaude-v5.service, 18790, 私有 18896, HOME /root/.openclaude-v5, 源码 /opt/openclaude/openclaude-v5}
# B={openclaude-v5-b.service, 18795, 私有 18897, HOME /root/.openclaude-v5-b, 源码 /opt/openclaude/openclaude-v5-b}
# leader/VIP(18894)归属由 deploy_state.desired_* 运行时决定,不由 slot 静态映射决定(见 D3/D4)。
slot_port() { case "$1" in A) echo 18790 ;; B) echo 18795 ;; *) return 1 ;; esac; }
slot_priv() { case "$1" in A) echo 18896 ;; B) echo 18897 ;; *) return 1 ;; esac; }
slot_home() { case "$1" in A) echo /root/.openclaude-v5 ;; B) echo /root/.openclaude-v5-b ;; *) return 1 ;; esac; }
slot_unit() { case "$1" in A) echo openclaude-v5.service ;; B) echo openclaude-v5-b.service ;; *) return 1 ;; esac; }
slot_src()  { case "$1" in A) echo /opt/openclaude/openclaude-v5 ;; B) echo /opt/openclaude/openclaude-v5-b ;; *) return 1 ;; esac; }
slot_other() { case "$1" in A) echo B ;; B) echo A ;; *) return 1 ;; esac; }
V5_VIP_PORT="18894"     # egress 唯一目标(desired_control_slot 匹配的实例 bind)
# 共享 union 资产池(Caddy /assets 直服目标;各 release dist/assets 加法式 rsync 进 <pool>/assets/)
V5_ASSETS_POOL="/opt/openclaude/openclaude-v5-assets"
CUTOVER_ROOT="/var/lib/openclaude-v5/cutovers"
CUTOVER_LOCK="/var/lib/openclaude-v5/cutover.lock"
MAINTENANCE_MARKER="/run/openclaude-v5/planned-maintenance.json"
MAINTENANCE_LOCK="/run/openclaude-v5/planned-maintenance.lock"
V5_MONITOR_ROOT="/opt/openclaude/v5-monitor"
V5_MONITOR_STATE="/var/lib/openclaude-v5/monitor-state.json"
# kl-mirror production-mutation lease(RFC-v5-selfheal-batch1b §1.2)。独立于 planned-maintenance
# marker 的一把远端 flock:每个写 lane 在进入任何 lane 逻辑前统一取得,持有到收尾。自愈
# host-action wrapper 用 flock -n 竞同一把锁,拿不到即让路(exit 66)——消除 marker 的
# TTL(180s)/SKIPPED/check→action TOCTOU 三缺陷,把互斥正确性从 marker 移交给真锁。
# OC_V5_PRODUCTION_MUTATION_LOCK 仅供本地 hermetic 测试注入独立锁文件(与 OC_V5_DEPLOY_LOCK_FILE
# 同款"自测可覆盖"约定),线上恒用默认路径。
PRODUCTION_MUTATION_LOCK="${OC_V5_PRODUCTION_MUTATION_LOCK:-/run/openclaude-v5/production-mutation.lock}"
# 远端 holder 硬 TTL(秒):即便本地部署进程被 SIGKILL 绕过 trap、残活的后台 ssh 被 init 收养
# 使远端 sshd 父进程不变(PPid 检测因此不触发),holder 也会在 TTL 到点后自 exit 释放 flock,
# 消除"生产变更被永久焊死、无自动过期"的死锁(C1)。非法/0 → 回退 7200(2h)。
MUTATION_LEASE_TTL_SECONDS="${OC_V5_MUTATION_LEASE_TTL_SECONDS:-7200}"
[[ "$MUTATION_LEASE_TTL_SECONDS" =~ ^[1-9][0-9]*$ ]] || MUTATION_LEASE_TTL_SECONDS=7200
(( MUTATION_LEASE_TTL_SECONDS >= 2 )) || MUTATION_LEASE_TTL_SECONDS=7200
# holder fencing 元数据(reclaim 读它裁决陈旧):{remote_pid,started_at,ttl,deploy_id,holder_host,mode}。
PRODUCTION_MUTATION_LEASE_META="${PRODUCTION_MUTATION_LOCK}.meta"
BASELINE_REMOUNT_TIMEOUT_SECONDS="${OC_V5_BASELINE_REMOUNT_TIMEOUT_SECONDS:-2700}"

# ── 定位 worktree 根 ──
_oc_deploy_v5_source="${BASH_SOURCE[0]}"
while [[ -L "$_oc_deploy_v5_source" ]]; do
  _oc_deploy_v5_dir="$(cd -P "$(dirname "$_oc_deploy_v5_source")" && pwd)"
  _oc_deploy_v5_source="$(readlink "$_oc_deploy_v5_source")"
  [[ "$_oc_deploy_v5_source" == /* ]] || _oc_deploy_v5_source="$_oc_deploy_v5_dir/$_oc_deploy_v5_source"
done
SCRIPT_DIR="$(cd -P "$(dirname "$_oc_deploy_v5_source")" && pwd)"
unset _oc_deploy_v5_source _oc_deploy_v5_dir
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RELEASE_METADATA="$REPO_ROOT/deploy/v5/release-metadata.json"
BASELINE_GUARD_SCRIPT="$SCRIPT_DIR/v5-baseline-security.sh"
[ -x "$BASELINE_GUARD_SCRIPT" ] || {
  echo "FATAL: 缺或不可执行的 V5 baseline guard: $BASELINE_GUARD_SCRIPT" >&2
  exit 1
}
# First sourceCommit whose builds write .baseline-manifest.json. Empty until
# this feature's merge SHA is filled in; empty = no automatic
# --allow-legacy-manifest-missing from ancestry.
LEGACY_MANIFEST_CUTOFF_COMMIT="a43ead9e5ec963785ad33d68ec418984aa5c361e"
# One-cycle fallback: missing-manifest + allow still uses
# check-release-legacy-cursor / serving_release_uses_legacy_baseline.
# Delete when every live/rollback target has a manifest and cutoff is set.
OC_V5_LEGACY_BASELINE_FALLBACK="${OC_V5_LEGACY_BASELINE_FALLBACK:-1}"
ALLOW_LEGACY_MANIFEST_MISSING=0
RELEASE_GC_SCRIPT="$SCRIPT_DIR/v5-release-gc.sh"
[ -x "$RELEASE_GC_SCRIPT" ] || {
  echo "FATAL: 缺或不可执行的 V5 release GC guard: $RELEASE_GC_SCRIPT" >&2
  exit 1
}
cd "$REPO_ROOT"

# ── runtime tuple / platform bundle 纯函数库(宿主本地实现;真实部署 ship 到 kl-mirror 后跑)──
# 设计 docs/V5_RUNTIME_HOTCFG_PLAN.md §1.1/1.2/1.5/3.1。本文件 source 它取 bundle/release/saga/GC
# 的算法核心;deploy 面只做"组装 staging(git archive/cp)+ ship lib + 远端 invoke"的编排。
RUNTIME_LIB="$SCRIPT_DIR/v5-runtime-release-lib.sh"
[ -f "$RUNTIME_LIB" ] || { echo "FATAL: 缺 runtime release lib: $RUNTIME_LIB" >&2; exit 1; }
# shellcheck source=scripts/v5-runtime-release-lib.sh
source "$RUNTIME_LIB"
source "$SCRIPT_DIR/lib/v5-commercial-release-policy.sh"
source "$SCRIPT_DIR/lib/v5-host-admission.sh"
source "$SCRIPT_DIR/lib/v5-commercial-cutover-idle.sh"
source "$SCRIPT_DIR/lib/v5-commercial-bluegreen-stage.sh"
FLAVOR_LIB="$SCRIPT_DIR/lib/assert-flavor.sh"
if [[ -f "$FLAVOR_LIB" ]]; then
  # shellcheck source=scripts/lib/assert-flavor.sh
  source "$FLAVOR_LIB"
fi
# Official builder-scoped wrapper so modularized scripts/lib/deploy-v5/*.sh callers
# still pass assert-flavor.sh's BASH_SOURCE official-builder check under both direct
# execution and V5_DEPLOY_SOURCE_ONLY=1 test sourcing (without weakening assert-flavor.sh).
_deploy_v5_write_flavor_manifest() {
  write_flavor_manifest "$@"
}
if [[ "${1:-}" == "--mint-flavor-manifest" ]]; then
  dest="${2:?usage: --mint-flavor-manifest DIR [flavor] [commit]}"
  flavor="${3:-commercial}"
  commit="${4:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"
  write_flavor_manifest "$dest" "$flavor" "$commit"
  exit $?
fi
RELEASE_QUEUE_SCRIPT="$SCRIPT_DIR/v5-release-queue.sh"
[ -x "$RELEASE_QUEUE_SCRIPT" ] || {
  echo "FATAL: 缺或不可执行的 V5 release queue: $RELEASE_QUEUE_SCRIPT" >&2
  exit 1
}
HOT_CONFIG_LIB="$SCRIPT_DIR/v5-hot-config-lib.sh"
[ -f "$HOT_CONFIG_LIB" ] || { echo "FATAL: 缺 hot-config lib: $HOT_CONFIG_LIB" >&2; exit 1; }
# shellcheck source=scripts/v5-hot-config-lib.sh
source "$HOT_CONFIG_LIB"
# shellcheck source=scripts/lib/v5-prebuilt-resume.sh
source "$SCRIPT_DIR/lib/v5-prebuilt-resume.sh"
HOST_MAINT_LIB="$SCRIPT_DIR/v5-host-maint-lib.sh"
[ -f "$HOST_MAINT_LIB" ] || { echo "FATAL: 缺 host maint lib: $HOST_MAINT_LIB" >&2; exit 1; }
# shellcheck source=scripts/v5-host-maint-lib.sh
source "$HOST_MAINT_LIB"
DEPLOY_SURFACE_CHECK="$SCRIPT_DIR/v5-deploy-surface-check.mjs"
[ -x "$DEPLOY_SURFACE_CHECK" ] || {
  echo "FATAL: 缺或不可执行的 V5 deploy surface check: $DEPLOY_SURFACE_CHECK" >&2
  exit 1
}
TURN_WAIVER_SQL_GATE="$SCRIPT_DIR/v5-turn-waiver-sql-gate.sh"
BRANCH_POLICY_SCRIPT="$SCRIPT_DIR/v5-branch-policy.sh"
[ -f "$BRANCH_POLICY_SCRIPT" ] || {
  echo "FATAL: 缺 V5 branch policy: $BRANCH_POLICY_SCRIPT" >&2
  exit 1
}
# shellcheck source=scripts/v5-branch-policy.sh
source "$BRANCH_POLICY_SCRIPT"
# deploy_state 单一权威访问层(P3;与 v5-caddy-apply.sh 共用 CAS/read/journal/lane_hash 同源)。
DEPLOY_STATE_LIB="$SCRIPT_DIR/v5-deploy-state-lib.sh"
[ -f "$DEPLOY_STATE_LIB" ] || { echo "FATAL: 缺 deploy_state lib: $DEPLOY_STATE_LIB" >&2; exit 1; }
# shellcheck source=scripts/v5-deploy-state-lib.sh
source "$DEPLOY_STATE_LIB"
DS_MODE="${DS_MODE:-remote}"   # remote:ssh→source V5_ENV→psql(生产);local:直连 DS_DATABASE_URL(冒烟)
# hotcfg 制品根(契约固定;env 覆盖仅供本地自测)。history 落 /etc/openclaude(与 env 同域)。
OC_HOTCFG_PLATFORM_ROOT="${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5/platform}"
OC_HOTCFG_RELEASES_ROOT="${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5/runtime-releases}"
OC_HOTCFG_HISTORY="/etc/openclaude/runtime-tuple.history"
HOTCFG_REMOTE_LIB="/var/lib/openclaude-v5/.deploy-lib/v5-runtime-release-lib.sh"

# Sanity:服务端部署只能来自 V5 server 分支；独立 Windows app 分支永远 fail-closed。
BR="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"
if ! assert_v5_deploy_branch_allowed "$BR" "${ALLOW_ANY_BRANCH:-0}"; then
  exit 1
fi

# v3 env 与 v5 覆盖键不可继承的键(端口冲突 / 容器运行时 / 不需要副作用)。
REMOVE_KEYS=(
  AGENT_IMAGE AGENT_NETWORK AGENT_PROXY_URL AGENT_RPC_SOCKET_DIR AGENT_SECCOMP_PATH
  OC_RUNTIME_IMAGE
  EXTERNAL_MTLS_ENABLED EXTERNAL_MTLS_BIND EXTERNAL_MTLS_PORT
  INTERNAL_PROXY_BIND INTERNAL_PROXY_PORT
  FILE_PROXY_ENABLED
  # OC_CODEX_* 六键自 feat/v5-codex-oauth-egress 起重新剥除:v5 codex 只走
  # official_oauth(容器 loopback relay → egress 账号代理 → chatgpt backend,
  # 上游常量在代码内),不再依赖任何 OC_CODEX_* env;防 bootstrap 从 v3 env 回灌。
  OC_CODEX_BASE_URL OC_CODEX_DISABLE_RESPONSE_STORAGE OC_CODEX_MODEL_PROVIDER
  OC_CODEX_PREFERRED_AUTH_METHOD OC_CODEX_PROVIDER_NAME OC_CODEX_WIRE_API
  # v5-owned codex 刷新 actor / drift reconciler 必须自己跑,禁止从 v3 env 继承禁用旗标
  COMMERCIAL_CODEX_REFRESH_ACTOR_DISABLED COMMERCIAL_CODEX_DRIFT_RECONCILER_DISABLED
  # CCB baseline 是 slot-local release 内容。共享 env 里的固定 A 路径会让 B slot
  # 挂错 release；OPTIONAL 是 dev-only fail-open；V5 local-only 不跑远程 baseline server。
  OC_V3_CCB_BASELINE_DIR OC_V3_CCB_BASELINE_OPTIONAL OPENCLAUDE_MASTER_BASELINE_BASE_URL
)

# REMOVE_KEYS 有两类:①"剥 v3 值 → overrides 设 v5 专属值"(AGENT_*/OC_RUNTIME_IMAGE/
# INTERNAL_PROXY_*/EXTERNAL_MTLS_* 等,overrides 里合法出现);②"必须绝不出现"——从 v3
# 继承会重新禁掉 v5-owned 职能的禁用旗标。守卫只拦第②类。
# 第②类:v5-owned codex 刷新 actor / drift reconciler 必须自己跑,overrides 里出现其
# *_DISABLED=1 会在"删 REMOVE_KEYS 再追加 overrides"时复活 → 重 bootstrap/DR 后 v5 codex
# token 无人续期,静默烂池。让这类矛盾在部署时爆而非 DR 时爆。
FORBIDDEN_IN_OVERRIDES=(
  COMMERCIAL_CODEX_REFRESH_ACTOR_DISABLED COMMERCIAL_CODEX_DRIFT_RECONCILER_DISABLED
  OC_V3_CCB_BASELINE_DIR OC_V3_CCB_BASELINE_OPTIONAL OPENCLAUDE_MASTER_BASELINE_BASE_URL
)
assert_overrides_no_remove_keys() {
  local ov="$REPO_ROOT/deploy/v5/commercial-v5.env.overrides" k bad=0
  [ -f "$ov" ] || { echo "FATAL: overrides 文件缺失: $ov" >&2; exit 1; }
  for k in "${FORBIDDEN_IN_OVERRIDES[@]}"; do
    if grep -Eq "^[[:space:]]*${k}=" "$ov"; then
      echo "FATAL: overrides 含禁用旗标 '${k}' —— 会覆盖 REMOVE_KEYS 的剥离让 v5-owned 职能被禁,禁止。删掉该行。" >&2
      bad=1
    fi
  done
  [ "$bad" = 0 ] || exit 1
}

# ── Modularized deploy-v5 libraries (sourced in deterministic definition order) ──
# shellcheck source=scripts/lib/deploy-v5/01-cli-and-transport.sh
source "$SCRIPT_DIR/lib/deploy-v5/01-cli-and-transport.sh"
# shellcheck source=scripts/lib/deploy-v5/02-lease-and-maintenance.sh
source "$SCRIPT_DIR/lib/deploy-v5/02-lease-and-maintenance.sh"
# shellcheck source=scripts/lib/deploy-v5/03-cutover-and-waivers.sh
source "$SCRIPT_DIR/lib/deploy-v5/03-cutover-and-waivers.sh"

source "$SCRIPT_DIR/lib/v5-release-artifacts.sh"
source "$SCRIPT_DIR/lib/v5-commercial-gate-cache.sh"

# shellcheck source=scripts/lib/deploy-v5/04-ci-and-reuse.sh
source "$SCRIPT_DIR/lib/deploy-v5/04-ci-and-reuse.sh"

run_ccb_baseline_remount() {
  local action="$1"
  [[ "$action" == census || "$action" == remount ]] \
    || { echo "✗ baseline remount action 非法:$action" >&2; return 2; }
  assert_no_rollout_in_progress
  resolve_active_lane
  assert_bluegreen_layout "$ACTIVE_SRC"
  assert_live_baseline_security_for_slot "$ACTIVE_SLOT" || return 1
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] $action CCB baseline containers(slot=$ACTIVE_SLOT timeout=${BASELINE_REMOUNT_TIMEOUT_SECONDS}s)"
    return 0
  fi
  # remount 只能从本脚本正式模式进入：调用进程在整个远端命令期间持有
  # /var/lock/oc-v5-deploy.lock；独立 TS 工具拒绝无锁的破坏性直跑。
  ssh "$KL_HOST" bash -s -- \
    "$ACTIVE_UNIT" "$ACTIVE_SRC" "$V5_ENV" "$action" "$BASELINE_REMOUNT_TIMEOUT_SECONDS" <<'REMOTE'
set -Eeuo pipefail
unit="$1"; active_src="$2"; env_file="$3"; action="$4"; timeout="$5"
pid="$(systemctl show -p MainPID --value "$unit")"
[[ "$pid" =~ ^[1-9][0-9]*$ && -r "/proc/$pid/environ" ]] || {
  echo "FATAL: active V5 unit has no readable process env" >&2; exit 1;
}
live_cwd="$(readlink -f "/proc/$pid/cwd")"
expected_cwd="$(readlink -f "$active_src")"
[[ "$live_cwd" == "$expected_cwd" ]] || {
  echo "FATAL: active V5 process cwd does not match active slot" >&2; exit 1;
}
mapfile -t baseline_dirs < <(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^OC_V3_CCB_BASELINE_DIR=//p')
[[ "${#baseline_dirs[@]}" == 1 ]] || {
  echo "FATAL: active V5 process must expose exactly one baseline dir" >&2; exit 1;
}
set -a
. "$env_file"
set +a
export OC_V3_CCB_BASELINE_DIR="${baseline_dirs[0]}"
cd "$live_cwd"
if [[ "$action" == census ]]; then
  exec npx --no-install tsx scripts/v5-remount-ccb-baseline.ts --dry-run
fi
export OC_V5_DEPLOY_LOCK_HELD=1
exec npx --no-install tsx scripts/v5-remount-ccb-baseline.ts --timeout-seconds "$timeout"
REMOTE
}

# 发布元数据是所有写/激活 lane 的统一数据库前置。AUTO_MIGRATE=0，因此部署脚本只读
# schema_migrations 并 fail-closed，绝不替操作者偷偷迁库。既校验当前 checkout，也可校验
# rollback/canary 的远端 release，避免“当前库够新”被误当成“目标 release 依赖已满足”。
required_migrations_csv() { # <metadata-path> <local|remote>
  local metadata="$1" location="$2"
  # Validate metadata against the migration files in THIS target release. Never
  # use the current checkout to judge an older rollback archive: migrations that
  # did not exist in that immutable release are not its dependencies. Exact
  # array equality also rejects duplicates, omissions and hand-reordering.
  case "$location" in
    local)
      node - "$metadata" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const metadata = process.argv[2]
const suffix = path.join('deploy', 'v5', 'release-metadata.json')
if (!metadata.endsWith(suffix)) throw new Error(`unexpected metadata path: ${metadata}`)
const root = metadata.slice(0, -suffix.length).replace(/[\\/]$/, '')
const doc = JSON.parse(fs.readFileSync(metadata, 'utf8'))
const min = doc.minimumRequiredMigration
if (typeof min !== 'string' || !/^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$/.test(min))
  throw new Error('invalid minimumRequiredMigration')
const dir = path.join(root, 'packages', 'commercial', 'src', 'db', 'migrations')
const expected = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))
  .map((f) => f.slice(0, -4)).filter((v) => v >= min).sort()
const actual = doc.requiredMigrations
if (!Array.isArray(actual) || actual.length === 0 ||
    actual.some((v) => typeof v !== 'string' || !/^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$/.test(v)) ||
    JSON.stringify(actual) !== JSON.stringify(expected)) {
  throw new Error(`requiredMigrations mismatch; expected=${expected.join(',')} actual=${Array.isArray(actual) ? actual.join(',') : '<invalid>'}`)
}
process.stdout.write(actual.join(','))
NODE
      ;;
    remote)
      ssh "$KL_HOST" node - "$metadata" "$RELEASES_ROOT" "${TRUSTED_LEGACY_PREDECESSOR:-}" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const metadata = process.argv[2]
const releasesRoot = process.argv[3]
const trustedLegacyPredecessor = process.argv[4]
const suffix = path.join('deploy', 'v5', 'release-metadata.json')
if (!metadata.endsWith(suffix)) throw new Error(`unexpected metadata path: ${metadata}`)
const root = metadata.slice(0, -suffix.length).replace(/[\\/]$/, '')
const doc = JSON.parse(fs.readFileSync(metadata, 'utf8'))
const min = doc.minimumRequiredMigration
const dir = path.join(root, 'packages', 'commercial', 'src', 'db', 'migrations')
const actual = doc.requiredMigrations

// Releases built after this gate must carry an exact floor-derived manifest.
// Immutable pre-floor archives cannot be rewritten, though, and their curated
// lists were not globally sorted. Permit that historical shape only for a real
// completed rel-* archive which explicitly lacks the history-revision capability.
// Once the capability is adopted, the separate capability floor forbids falling
// back to these archives; a capable or local candidate can never use this escape.
if (min === undefined) {
  const resolvedRoot = path.resolve(root)
  const resolvedReleasesRoot = path.resolve(releasesRoot)
  const capabilities = doc.capabilities
  const immutableLegacyRelease =
    path.dirname(resolvedRoot) === resolvedReleasesRoot &&
    path.basename(resolvedRoot).startsWith('rel-') &&
    resolvedRoot === trustedLegacyPredecessor &&
    fs.lstatSync(resolvedRoot).isDirectory() &&
    fs.realpathSync(resolvedRoot) === resolvedRoot &&
    fs.lstatSync(path.join(resolvedRoot, '.complete')).isFile() &&
    path.resolve(metadata) === path.join(resolvedRoot, suffix)
  const validCapabilities =
    Array.isArray(capabilities) &&
    capabilities.every((v) => typeof v === 'string') &&
    new Set(capabilities).size === capabilities.length
  const validLegacyMigrations =
    Array.isArray(actual) && actual.length > 0 &&
    actual.every((v) => typeof v === 'string' && /^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$/.test(v)) &&
    new Set(actual).size === actual.length &&
    actual.every((v) => fs.statSync(path.join(dir, `${v}.sql`)).isFile())
  if (!immutableLegacyRelease) throw new Error('legacy migration manifest requires the exact captured predecessor')
  if (!validCapabilities) throw new Error('invalid legacy capabilities')
  if (capabilities.includes('history-projection-revision-v1') || capabilities.includes('direct-turn-timeline-v1'))
    throw new Error('legacy migration manifest cannot declare a post-floor history capability')
  if (!validLegacyMigrations) throw new Error('invalid legacy requiredMigrations')
} else {
  if (typeof min !== 'string' || !/^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$/.test(min))
    throw new Error('invalid minimumRequiredMigration')
  const expected = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))
    .map((f) => f.slice(0, -4)).filter((v) => v >= min).sort()
  if (!Array.isArray(actual) || actual.length === 0 ||
      actual.some((v) => typeof v !== 'string' || !/^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$/.test(v)) ||
      JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`requiredMigrations mismatch; expected=${expected.join(',')} actual=${Array.isArray(actual) ? actual.join(',') : '<invalid>'}`)
  }
}
process.stdout.write(actual.join(','))
NODE
      ;;
    *) echo "✗ required_migrations_csv location 非法:$location" >&2; return 2 ;;
  esac
}

source "$SCRIPT_DIR/lib/v5-desktop-fleet-bridge.sh"

assert_required_migrations() { # <metadata-path> <local|remote>
  local metadata="$1" location="$2" required_csv status
  if [[ "$DRY" == 1 && "$location" == remote ]]; then
    echo "  [dry-run] 校验远端 release metadata=$metadata 的 requiredMigrations 已全部记录"
    return 0
  fi
  if ! required_csv="$(required_migrations_csv "$metadata" "$location")"; then
    echo "✗ release metadata 缺失/损坏或 requiredMigrations 非法:$metadata($location)" >&2
    return 1
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 校验 requiredMigrations 已全部记录:$required_csv"
    return 0
  fi
  if ssh "$KL_HOST" bash -s -- "$V5_ENV" "$required_csv" <<'REMOTE'
set -Eeuo pipefail
env_file="$1"; required_csv="$2"
[[ -r "$env_file" ]] || { echo "FATAL: env 不可读:$env_file" >&2; exit 1; }
dburl="$(grep '^DATABASE_URL=' "$env_file" | tail -n 1 | cut -d= -f2-)"
[[ -n "$dburl" ]] || { echo "FATAL: DATABASE_URL missing:$env_file" >&2; exit 1; }
IFS=',' read -ra required <<<"$required_csv"
(( ${#required[@]} > 0 )) || { echo "FATAL: required_csv empty" >&2; exit 1; }
sql_values=""
for migration in "${required[@]}"; do
  [[ "$migration" =~ ^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$ ]] || { echo "FATAL: invalid migration id:$migration" >&2; exit 1; }
  [[ -n "$sql_values" ]] && sql_values+=","
  sql_values+="('${migration}')"
done
floor=""
if [[ ",$required_csv," != *,20261215070000_desktop_fleet_expand,* ]]; then
  # No rollback to an old Docker UPSERT once either singleton has retired.
  floor=" UNION ALL SELECT 'incompatible_pre_expand_target' WHERE
    EXISTS (SELECT FROM public.schema_migrations WHERE version='20261215095530_desktop_fleet_contract')
    OR (SELECT count(*) FROM pg_index WHERE indisvalid AND indisready AND indislive AND indisunique
        AND indexrelid IN ('public.uniq_ac_user_channel_kind_active'::regclass,
                           'public.desktop_devices_one_live_per_user'::regclass)) <> 2"
fi
missing="$(psql "$dburl" -X -v ON_ERROR_STOP=1 -tAc "WITH req(version) AS (VALUES ${sql_values}), counts AS (SELECT r.version, count(s.version) AS cnt FROM req r LEFT JOIN schema_migrations s ON s.version = r.version GROUP BY r.version) SELECT version FROM counts WHERE cnt <> 1 ${floor} ORDER BY version;")"
if [[ "$missing" == 20261215095530_desktop_fleet_contract ]]; then
  # Signal a second, independent proof, not success. Normal success remains
  # exit 0 with no stdout; an SSH failure (255) or psql error is never retried.
  exit 47
elif [[ -n "$missing" ]]; then
  echo "FATAL: required migration not applied (or duplicate): $(printf '%s' "$missing" | tr '\n' ',')" >&2
  exit 1
fi
REMOTE
  then
    echo "  ✓ requiredMigrations 已应用:$required_csv"
    return 0
  else
    status=$?
  fi
  if [[ "$status" == 47 ]] && assert_desktop_fleet_bridge "$metadata" "$location" "$required_csv"; then
    return 0
  fi
  echo "✗ requiredMigrations 远端校验失败(status=$status):$required_csv" >&2
  return 1
}

assert_p3_preserved_tuple_matches_candidate() { # <target full commit>
  local target="$1" runtime_base platform_base runtime_plan platform_plan
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] P3 生效面门:对 active runtime release/platform bundle sourceCommit..$target 严格分类；tuple surface 漂移即拒"
    return 0
  fi
  [[ "$target" =~ ^[0-9a-f]{40}$ ]] \
    && git -C "$REPO_ROOT" cat-file -e "${target}^{commit}" 2>/dev/null || {
    echo "✗ P3 candidate source commit 非法/不可达:$target" >&2
    return 1
  }
  runtime_base="$(p3_tuple_axis_source_commit runtime-source)" || return 1
  platform_base="$(p3_tuple_axis_source_commit platform-runtime)" || return 1
  runtime_plan="$(p3_surface_plan_or_die "$runtime_base" "$target" runtime-source)" || return 1
  if jq -e '.surfaces | index("runtime-source") != null' >/dev/null <<<"$runtime_plan"; then
    echo "✗ P3 会保留 OC_RUNTIME_RELEASE，但 candidate 含未生效的 runtime-source 改动:" >&2
    jq -r '.matches["runtime-source"][] | "   · \(.)"' <<<"$runtime_plan" >&2
    echo "  改走官方 ordinary deploy --with-dist，让 runtime release 与 master/web 由 joint saga 原子激活。" >&2
    return 1
  fi
  platform_plan="$(p3_surface_plan_or_die "$platform_base" "$target" platform-runtime)" || return 1
  if jq -e '.surfaces | index("platform-runtime") != null' >/dev/null <<<"$platform_plan"; then
    echo "✗ P3 会保留 OC_PLATFORM_BUNDLE，但 candidate 含未生效的 platform-runtime 改动:" >&2
    jq -r '.matches["platform-runtime"][] | "   · \(.)"' <<<"$platform_plan" >&2
    echo "  改走官方 ordinary deploy --with-dist，让 platform bundle 与 master/web 由 joint saga 原子激活。" >&2
    return 1
  fi
  echo "  ✓ P3 preserved tuple 生效面与 candidate 一致(runtime_base=$runtime_base platform_base=$platform_base)"
}

# B4:with-dist 在 pinned SHA 相对当前 active sourceCommit 的 web 输入面无差异时 cp -al 复用。
# 输入面 = web-react 的 @openclaude/* workspace 闭包(递归) + 根 lock/构建配置。
# 禁止手写包名单;解析失败 fail-closed 回退全量构建。
# VITE_TASKBOARD_ENABLED 硬编码 1;oc-build 是 index.html 内容哈希,不含 per-release env。
DIST_REUSE_FROM=""; DIST_REUSE_OLD_SHA=""; DIST_REUSE_PATHS=""
WEB_DIST_REUSE_ROOT_PATHS="package-lock.json package.json packages/web-react/vite.config.ts packages/web-react/tsconfig.json tsconfig.json tsconfig.base.json"

# 从 pinned SHA 的 packages/web-react/package.json 递归解析 @openclaude/* 闭包。
# stdout:换行分隔的 diff-tree 路径;解析失败返回非 0。
build_release() {
  BUILT_RELEASE=""; BUILT_RELEASE_SOURCE_COMMIT=""; DIST_BUILD_ID=""
  local full_sha short_sha ts staging reldir cur
  full_sha="$(resolve_release_source_commit)" || return 1
  [[ -n "$full_sha" ]] || { echo "✗ 无法解析发布源 commit(空值)" >&2; return 1; }
  BUILT_RELEASE_SOURCE_COMMIT="$full_sha"
  # B1:完整绿门(含轮询)已在 acquire_production_mutation_lease 之前跑完。
  # 此处只做廉价断言:本进程已通过且 SHA 一致——直接调 build_release 的入口不得绕过绿门。
  assert_ci_green_process_local "$full_sha" "build_release" || return 1
  [ -x "$TURN_WAIVER_SQL_GATE" ] || {
    echo "✗ 缺或不可执行的 turn waiver SQL gate: $TURN_WAIVER_SQL_GATE" >&2
    return 1
  }
  if [[ "$DRY" == 1 ]]; then
    OC_V5_TURN_WAIVER_SOURCE_COMMIT="$full_sha" "$TURN_WAIVER_SQL_GATE" --source-only || return 1
  else
    OC_V5_TURN_WAIVER_SOURCE_COMMIT="$full_sha" "$TURN_WAIVER_SQL_GATE" || return 1
  fi
  short_sha="$(git -C "$REPO_ROOT" rev-parse --short "$full_sha")"   # 从 full_sha 派生,不二次读 HEAD(R2#2:消两读竞态)
  ts="$(date -u +%Y%m%d-%H%M%S)"
  cur="$(bg_current_release)"
  staging="$RELEASES_ROOT/.staging-$short_sha-$$-$ts"
  reldir="$RELEASES_ROOT/rel-$short_sha-$ts"
  echo "── 建 release(staging→原子改名):$reldir(pinned $short_sha)──" >&2
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] build→$staging(archive+node_modules+dist+固定 revision/SHA Core q8 模型+离线真实推理+VERSION+.complete)→ mv -T→$reldir" >&2
    BUILT_RELEASE="$reldir"; return 0
  fi
  [[ -n "$cur" && "$cur" == "$CAPTURED_RELEASE_PREDECESSOR" ]] || {
    echo "✗ build_release 前 serving predecessor 未在持锁后精确捕获/已漂移(captured=${CAPTURED_RELEASE_PREDECESSOR:-<none>} current=${cur:-<none>})" >&2
    return 1
  }
  # 工作树非干净只是提示(archive 用 full_sha 已 pin,uncommitted 被忽略;避免"以为部署了未提交改动")
  assert_clean_source_tree
  # 远端建到 staging;任一步失败 → 清 staging + return 1(半成品不落 rel-*)
  ssh "$KL_HOST" "mkdir -p '$staging'" || { echo "✗ mkdir staging 失败" >&2; return 1; }
  # Compression is negotiated at connection setup: an existing multiplexed
  # control connection cannot enable it for just this archive.
  if ! git -c tar.umask=0022 -C "$REPO_ROOT" archive --format=tar "$full_sha" | ssh -C -o ControlMaster=no -o ControlPath=none "$KL_HOST" "( umask 022 && tar --no-same-permissions --no-same-owner -x -C '$staging' )"; then
    echo "✗ git archive/解包失败" >&2; ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null; return 1; fi
  flavor_tmpd="$(mktemp -d)"
  if ! write_flavor_manifest "$flavor_tmpd" commercial "$full_sha"; then
    rm -rf "$flavor_tmpd"
    echo "✗ write commercial flavor.manifest.json failed" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  if ! scp -q "$flavor_tmpd/flavor.manifest.json" "$KL_HOST:$staging/flavor.manifest.json"; then
    rm -rf "$flavor_tmpd"
    echo "✗ scp flavor.manifest.json failed" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  rm -rf "$flavor_tmpd"
  # node_modules:lock 未变且当前有(cur 已由 capture_trusted_release_predecessor 全树验签) → 硬链复用;
  # 否则按 mtime 倒序扫描最近 6 个匹配 package-lock.json 的历史 release，
  # 必须在硬链前通过真实无缓存 release_marker_probe (strong .complete 全树 artifactSha256 验真)，
  # 全部未通过则回退空目录 npm ci(不碰旧 release 硬链)。
  local nm_ready=0 nm_cands="" nm_cand="" nm_probe="" nm_kind=""
  local nm_trust_uid="${OC_V5_NM_DONOR_TRUST_UID:-0}" nm_trust_gid="${OC_V5_NM_DONOR_TRUST_GID:-0}"
  _commercial_reuse_donor_node_modules() {
    local donor="$1" target_staging="$2" t_uid="$3" t_gid="$4" label="$5"
    [[ -n "$donor" && -n "$target_staging" ]] || return 1
    if ! ssh "$KL_HOST" bash -s -- "$donor" "$target_staging" "$t_uid" "$t_gid" <<'REMOTE'
set -Eeuo pipefail
donor="$1"; staging="$2"; trust_uid="$3"; trust_gid="$4"
[[ -d "$donor/node_modules" && ! -L "$donor/node_modules" ]] || exit 10
cmp -s "$staging/package-lock.json" "$donor/package-lock.json" 2>/dev/null || exit 10

  _verify_nested_nm() {
    local lock="$1" target="$2" check_trust="$3"
    python3 -I -B - "$lock" "$target" "$check_trust" "$trust_uid" "$trust_gid" <<'PY'
import json, os, re, stat, sys
from pathlib import Path

lock = Path(sys.argv[1])
target = Path(sys.argv[2]).resolve()
check_trust = sys.argv[3] == "1"
trust_uid, trust_gid = int(sys.argv[4]), int(sys.argv[5])
nested_re = re.compile(r"^(packages/(?:channels/)?[^/]+/node_modules)/((?:@[\w.-]+/)?[\w-][\w.-]*)$")
try:
    raw = json.loads(lock.read_bytes())
    packages = raw.get("packages") if isinstance(raw, dict) else None
    if packages is None:
        sys.exit(0)
    if not isinstance(packages, dict):
        sys.exit(1)
    checked_roots = set()
    for key in sorted(packages):
        m = nested_re.fullmatch(key)
        if not m:
            continue
        dep = packages[key]
        if not isinstance(dep, dict) or dep.get("optional") or dep.get("link"):
            continue
        version = dep.get("version")
        if not isinstance(version, str) or not version:
            continue
        nm_root = target / m.group(1)
        if m.group(1) not in checked_roots:
            try:
                st = os.lstat(nm_root)
            except FileNotFoundError:
                print(f"  donor 缺少可信嵌套依赖目录 {m.group(1)}，拒绝复用 {target}", file=sys.stderr)
                sys.exit(1)
            if not stat.S_ISDIR(st.st_mode):
                print(f"  donor 缺少可信嵌套依赖目录 {m.group(1)}，拒绝复用 {target}", file=sys.stderr)
                sys.exit(1)
            if check_trust and (st.st_uid != trust_uid or st.st_gid != trust_gid or (st.st_mode & 0o022) != 0):
                print(f"  donor 嵌套依赖目录权限/归属不可信 {m.group(1)}，拒绝复用 {target}", file=sys.stderr)
                sys.exit(1)
            checked_roots.add(m.group(1))
        manifest = target / key / "package.json"
        if (manifest.resolve() != manifest or not manifest.is_file() or
                json.loads(manifest.read_bytes()).get("version") != version):
            print(f"  donor 缺少可信嵌套依赖 {key}，拒绝复用 {target}", file=sys.stderr)
            sys.exit(1)
except (KeyError, OSError, RuntimeError, ValueError, TypeError, AttributeError):
    sys.exit(1)
PY
  }

  _cleanup_staging_nm() {
    rm -rf -- "$staging/node_modules" "$staging"/.node_modules.donor.*
    local d
    shopt -s nullglob
    for d in "$staging"/packages/*/node_modules "$staging"/packages/*/.node_modules.donor.* \
             "$staging"/packages/channels/*/node_modules "$staging"/packages/channels/*/.node_modules.donor.*; do
      rm -rf -- "$d"
    done
    shopt -u nullglob
  }

_verify_nested_nm "$staging/package-lock.json" "$donor" 1 || exit 10

_cleanup_staging_nm
tmp_nm="$staging/.node_modules.donor.$$"
if ! cp -al -- "$donor/node_modules" "$tmp_nm" || ! mv -T -- "$tmp_nm" "$staging/node_modules"; then
  _cleanup_staging_nm
  exit 1
fi

shopt -s nullglob
for src_nm in "$donor"/packages/*/node_modules "$donor"/packages/channels/*/node_modules; do
  [[ -d "$src_nm" && ! -L "$src_nm" ]] || continue
  read -r suid sgid smode < <(stat -Lc '%u %g %a' -- "$src_nm" 2>/dev/null || echo "-1 -1 777")
  if [[ "$suid" != "$trust_uid" || "$sgid" != "$trust_gid" || $((8#$smode & 8#22)) -ne 0 ]]; then
    shopt -u nullglob
    _cleanup_staging_nm
    exit 10
  fi
  rel_nm="${src_nm#"$donor"/}"
  dst_nm="$staging/$rel_nm"
  dst_parent="$(dirname -- "$dst_nm")"
  [[ -d "$dst_parent" && ! -L "$dst_parent" ]] || continue
  tmp_nested="$dst_parent/.node_modules.donor.$$"
  rm -rf -- "$tmp_nested" "$dst_nm"
  if ! cp -al -- "$src_nm" "$tmp_nested" || ! mv -T -- "$tmp_nested" "$dst_nm"; then
    shopt -u nullglob
    _cleanup_staging_nm
    exit 1
  fi
done
shopt -u nullglob

if ! _verify_nested_nm "$staging/package-lock.json" "$staging" 0; then
  _cleanup_staging_nm
  exit 1
fi
REMOTE
    then
      return 1
    fi
    echo "  $label" >&2
  }
  if [[ -n "$cur" ]] && _commercial_reuse_donor_node_modules "$cur" "$staging" "$nm_trust_uid" "$nm_trust_gid" "lock 未变 → 硬链复用 node_modules"; then
    nm_ready=1
  else
    nm_cands="$(ssh "$KL_HOST" bash -s -- "$staging" "$cur" "$RELEASES_ROOT" "${RELEASE_COMPLETE_SCHEMA_VERSION:-2}" "${OC_V5_NM_DONOR_SCAN_LIMIT:-6}" "$nm_trust_uid" "$nm_trust_gid" <<'REMOTE' || true
set -Eeuo pipefail
staging="$1"; cur="$2"; releases_root="$3"; schema="$4"; scan_limit="$5"; trust_uid="$6"; trust_gid="$7"
[[ "$scan_limit" =~ ^[1-9][0-9]*$ ]] || scan_limit=6
root_real="$(readlink -f -- "$releases_root" 2>/dev/null || true)"
[[ -n "$root_real" && -d "$root_real" ]] || exit 0
checked=0
while IFS= read -r cand; do
  [[ -n "$cand" ]] || continue
  [[ "$cand" != "$cur" ]] || continue
  [[ -d "$cand" && ! -L "$cand" ]] || continue
  cand_real="$(readlink -f -- "$cand" 2>/dev/null || true)"
  [[ -n "$cand_real" && "$cand_real" == "$cand" && "$(dirname -- "$cand_real")" == "$root_real" ]] || continue
  [[ -d "$cand/node_modules" && ! -L "$cand/node_modules" ]] || continue
  [[ -f "$cand/package-lock.json" && ! -L "$cand/package-lock.json" ]] || continue
  [[ -f "$cand/.complete" && ! -L "$cand/.complete" ]] || continue
  read -r ruid rgid rmode < <(stat -Lc '%u %g %a' -- "$cand" 2>/dev/null || echo "-1 -1 777")
  [[ "$ruid" == "$trust_uid" && "$rgid" == "$trust_gid" && $((8#$rmode & 8#22)) -eq 0 ]] || continue
  read -r nuid ngid nmode < <(stat -Lc '%u %g %a' -- "$cand/node_modules" 2>/dev/null || echo "-1 -1 777")
  [[ "$nuid" == "$trust_uid" && "$ngid" == "$trust_gid" && $((8#$nmode & 8#22)) -eq 0 ]] || continue
  read -r luid lgid lmode < <(stat -Lc '%u %g %a' -- "$cand/package-lock.json" 2>/dev/null || echo "-1 -1 777")
  [[ "$luid" == "$trust_uid" && "$lgid" == "$trust_gid" && $((8#$lmode & 8#22)) -eq 0 ]] || continue
  read -r muid mgid mmode < <(stat -Lc '%u %g %a' -- "$cand/.complete" 2>/dev/null || echo "-1 -1 777")
  [[ "$muid" == "$trust_uid" && "$mgid" == "$trust_gid" && ( "$mmode" == 644 || "$mmode" == 444 ) ]] || continue
  jq -e --argjson schema "$schema" '
    .schemaVersion == $schema
    and (.sourceCommit | type == "string" and test("^[0-9a-f]{40}$"))
    and (.artifactSha256 | type == "string" and test("^[0-9a-f]{64}$"))
    and (.metadataSha256 | type == "string" and test("^[0-9a-f]{64}$"))
  ' "$cand/.complete" >/dev/null 2>&1 || continue
  checked=$((checked + 1))
  if cmp -s "$staging/package-lock.json" "$cand/package-lock.json" 2>/dev/null; then
    printf '%s\n' "$cand"
  fi
  (( checked >= scan_limit )) && break
done < <(ls -1dt -- "$root_real"/rel-* 2>/dev/null || true)
REMOTE
)"
    while IFS= read -r nm_cand; do
      [[ -n "$nm_cand" ]] || continue
      if nm_probe="$(release_marker_probe "$nm_cand" 2>/dev/null)"; then
        IFS=$'\t' read -r nm_kind _ <<<"$nm_probe"
        if [[ "$nm_kind" == "strong" ]]; then
          if _commercial_reuse_donor_node_modules "$nm_cand" "$staging" "$nm_trust_uid" "$nm_trust_gid" "lock 命中已全树验签的历史强封签 release (${nm_cand##*/}) → 硬链复用 node_modules"; then
            nm_ready=1
            break
          fi
        fi
      else
        echo "  ⚠ 历史 donor (${nm_cand##*/}) 全树 artifactSha256 验签失败，拒绝复用" >&2
      fi
    done <<<"$nm_cands"
  fi
  if [[ "$nm_ready" != 1 ]]; then
    if ! ssh "$KL_HOST" bash -s -- "$staging" <<'REMOTE'
set -Eeuo pipefail
staging="$1"
rm -rf -- "$staging/node_modules" "$staging"/.node_modules.donor.*
shopt -s nullglob
for d in "$staging"/packages/*/node_modules "$staging"/packages/*/.node_modules.donor.* \
         "$staging"/packages/channels/*/node_modules "$staging"/packages/channels/*/.node_modules.donor.*; do
  rm -rf -- "$d"
done
shopt -u nullglob
echo '  lock 变化/无已验签基线 → npm ci' >&2
cd "$staging" && npm ci --no-audit --no-fund >/dev/null 2>&1
REMOTE
    then
      echo "✗ node_modules 准备失败" >&2; ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null; return 1
    fi
  fi
  # OCV5-121 / OCV5-380 / OCV5-376 / OCV5-763 / Box / Remote staging gates + Web official build.
  # OCV5-808: keep every single pinned proof intact (fail-closed) while eliminating the 32-min
  # serial bottleneck via:
  #   1) host-local input-digest gate receipts (v5-commercial-local-gate-cache.py, fail-open to run);
  #   2) per-build isolated TMPDIR on both controller & KL_HOST (eliminates bloated /tmp/tsx-0 scans);
  #   3) cross-host & bounded local concurrency:
  #      - Lane A (KL_HOST): web official build (with warm .tsbuildinfo seed/save) or dist reuse;
  #      - Lane B (KL_HOST): 11 remote staging proofs (bounded 3-way parallel);
  #      - Lane C (controller): 5 local no-DB proofs (bounded 3-way parallel);
  #      - Lane D (controller): box_cand git archive + npm ci (only when any box gate misses) +
  #                             4 no-DB box/codex/grok proofs (2-way parallel);
  #      - Lane E (controller): DB-backed proofs serialized (queued-consumer -> master-incident-proofs
  #                             -> wait box_prep -> box-success-recovery -> box-incident-proofs -> box-longtask).
  # Every background job is reaped before any cleanup or final release publication.
  if [[ "$(git -C "$REPO_ROOT" rev-parse HEAD)" != "$full_sha" ]]; then
    echo "✗ pinned queued-consumer proof: REPO_ROOT HEAD != pinned $full_sha" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  # Unconditionally verify pinned @openclaude/* workspace realpaths on both controller
  # and remote staging (~50ms) before any receipt hit can skip behavioral proofs, and
  # tighten newly extracted staging dirs (git archive may unpack 0775) so root
  # tsbuildinfo seeding/saving passes strict non-group-writable ancestor checks.
  if ! commercial_verify_pinned_workspaces_local "$REPO_ROOT"; then
    echo "✗ pinned controller workspace identity check failed" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  if ! commercial_verify_pinned_workspaces_remote "$staging"; then
    echo "✗ pinned remote staging workspace identity check failed" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  ssh "$KL_HOST" "chmod go-w '$staging' '$staging/packages' '$staging/packages/web-react' 2>/dev/null || true"

  local build_gates_t0 build_tmp="" remote_tmp="" remote_node_ver="" box_cand=""
  local -a bg_pids=() bg_names=() bg_logs=()
  local lane_failed=0 bg_i bg_pid bg_rc
  build_gates_t0="$(date +%s)"
  build_tmp="$(mktemp -d /tmp/ocv5-build-gates.XXXXXX)" || {
    echo "✗ 无法创建本地构建门临时目录" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  }
  chmod 0700 "$build_tmp"
  BUILD_RELEASE_ACTIVE_TMPDIR="$build_tmp"
  BUILD_RELEASE_ACTIVE_BOX_CAND=""
  BUILD_RELEASE_ACTIVE_PIDS=()
  remote_tmp="$(ssh "$KL_HOST" "d=\$(mktemp -d /tmp/ocv5-remote-gates.XXXXXX) && chmod 0700 \"\$d\" && printf '%s' \"\$d\"")" || {
    echo "✗ 无法创建远端构建门临时目录" >&2
    rm -rf "$build_tmp"
    BUILD_RELEASE_ACTIVE_TMPDIR=""
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  }
  remote_node_ver="$(ssh "$KL_HOST" "node --version 2>/dev/null || true" | tr -d '[:space:]')"
  commercial_gate_cache_prepare "$full_sha" "$build_tmp" "$remote_node_ver"

  _build_cleanup() {
    local rm_staging="${1:-0}" p
    if (( ${#bg_pids[@]} > 0 )); then
      commercial_kill_pid_tree "${bg_pids[@]}"
    fi
    for p in "${bg_pids[@]}"; do
      wait "$p" 2>/dev/null || true
    done
    bg_pids=(); bg_names=(); bg_logs=()
    BUILD_RELEASE_ACTIVE_PIDS=()
    [[ -n "$box_cand" && -d "$box_cand" ]] && rm -rf "$box_cand"
    BUILD_RELEASE_ACTIVE_BOX_CAND=""
    [[ -n "$build_tmp" && -d "$build_tmp" ]] && rm -rf "$build_tmp"
    BUILD_RELEASE_ACTIVE_TMPDIR=""
    [[ -n "$remote_tmp" ]] && ssh "$KL_HOST" "rm -rf '$remote_tmp'" 2>/dev/null || true
    if [[ "$rm_staging" == 1 ]]; then
      ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null || true
    fi
  }

  # Pre-check cache hits in parent shell so background lanes never race plan reads.
  local -A gate_hit=()
  local g_id hit_count=0 total_gates=0
  for g_id in \
    queued-consumer master-incident-proofs \
    ocv5-376-platform-tool-proofs system-approval-fencing prompt-privacy-lifecycle \
    system-executor-fencing upload-retention-http \
    lossless-anchor-contract visible-orphan-liveness cursor-sand-inference \
    ccb-mcp-availability delegate-billing-requestid callback-payload-hash \
    cron-submit-boundary session-unavailable-rootfix taskboard-commercial-gate \
    codex-chatgpt-ws advisor-1m-dup-picker \
    box-success-recovery box-continuation codex-late-stop-closure \
    box-incident-proofs box-terminal-unproven grok-cli-compatibility box-longtask; do
    total_gates=$((total_gates + 1))
    if commercial_gate_cache_has "$g_id" "$full_sha"; then
      gate_hit["$g_id"]=1
      hit_count=$((hit_count + 1))
    else
      gate_hit["$g_id"]=0
    fi
  done

  local need_box_cand=0 need_box_db=0
  for g_id in box-success-recovery box-continuation codex-late-stop-closure \
    box-incident-proofs box-terminal-unproven grok-cli-compatibility box-longtask; do
    [[ "${gate_hit[$g_id]}" == 0 ]] && need_box_cand=1
  done
  for g_id in box-success-recovery box-incident-proofs box-longtask; do
    [[ "${gate_hit[$g_id]}" == 0 ]] && need_box_db=1
  done

  # KL has no 127.0.0.1:55432. Do not ssh this probe and do not read
  # DATABASE_URL. Commercial does not assume the controller fixture.
  # The candidate is a git archive of full_sha; the gate hashes that tree.
  # Do not write flavor.manifest.json and do not borrow checkout/donor deps.
  local box_dsn="${OC_V5_PROOF_TEST_DATABASE_URL:-${TEST_DATABASE_URL:-}}"
  if [[ "$need_box_db" == 1 && -z "$box_dsn" ]]; then
    echo "✗ box success recovery: explicit test DSN required (OC_V5_PROOF_TEST_DATABASE_URL or TEST_DATABASE_URL); no commercial default fixture" >&2
    _build_cleanup 1
    return 1
  fi

  # Decide web dist reuse in parent shell so DIST_REUSE_* globals stay populated here.
  DIST_REUSE_FROM=""; DIST_REUSE_OLD_SHA=""; DIST_REUSE_PATHS=""
  local web_needs_build=0
  if [[ "$WITH_DIST" == 1 ]]; then
    echo "── web official build @ staging(pinned $short_sha,不读共用工作树)──" >&2
    if try_reuse_web_dist "$staging" "$cur" "$full_sha"; then
      echo "  ✓ with-dist 复用旧 dist(证据:git diff-tree 无差异 + .complete + dist 存在;来自 $DIST_REUSE_FROM)" >&2
    else
      commercial_seed_remote_frontend_buildinfo "$staging" "$cur"
      web_needs_build=1
    fi
  else
    if ! ssh "$KL_HOST" "set -e
        [ -n '$cur' ] && [ -d '$cur/packages/web-react/dist' ] || { echo '✗ 当前 release 无 dist 可继承' >&2; exit 1; }
        mkdir -p '$staging/packages/web-react'; rm -rf '$staging/packages/web-react/dist'; cp -al '$cur/packages/web-react/dist' '$staging/packages/web-react/dist'"; then
      echo "✗ dist 继承失败" >&2
      _build_cleanup 1
      return 1
    fi
    commercial_propagate_inherited_web_dist_provenance "$cur" "$staging"
  fi

  local proof_parallel="${OC_V5_BUILD_GATES_PARALLEL:-1}"
  mkdir -p "$build_tmp/passed" "$build_tmp/failed"

  # Prepare box_cand path in parent so _build_cleanup always knows its path.
  if [[ "$need_box_cand" == 1 ]]; then
    box_cand="$(mktemp -d /tmp/ocv5-box-success-cand.XXXXXX)" || {
      echo "✗ box success recovery: mktemp failed" >&2
      _build_cleanup 1
      return 1
    }
    BUILD_RELEASE_ACTIVE_BOX_CAND="$box_cand"
  fi

  _run_lane_web_build() {
    if [[ "$web_needs_build" == 1 ]]; then
      local web_out=""
      if ! web_out="$(ssh "$KL_HOST" "set -e; cd '$staging' && VITE_TASKBOARD_ENABLED=1 npm run build --workspace packages/web-react" 2>&1)"; then
        echo "✗ staging web official build 失败" >&2
        if [[ -n "$web_out" ]]; then
          printf '%s\n' "$web_out" | tail -n 40 >&2
        fi
        : > "$build_tmp/failed/web-build"; return 1
      fi
      commercial_record_web_dist_provenance "$staging" "$full_sha" built || { echo "✗ staging web dist provenance 记录失败" >&2; : > "$build_tmp/failed/web-build"; return 1; }
      commercial_save_remote_frontend_buildinfo "$staging"
    fi
  }

  _run_lane_remote_proofs() {
    local -a rpids=() rnames=() rlogs=()
    local max_jobs=3 rfail=0 idx rp rrc
    [[ "$proof_parallel" == 1 ]] || max_jobs=1
    [[ "$proof_parallel" == 1 ]] && trap '(( ${#rpids[@]} > 0 )) && commercial_kill_pid_tree "${rpids[@]}"; wait; exit 143' TERM INT
    _wait_slot_remote() {
      while (( ${#rpids[@]} >= max_jobs )); do
        if ! wait "${rpids[0]}"; then rfail=1; fi
        cat -- "${rlogs[0]}" >&2 || true
        rpids=("${rpids[@]:1}"); rnames=("${rnames[@]:1}"); rlogs=("${rlogs[@]:1}")
      done
    }
    _spawn_remote() {
      local gid="$1" err_msg="$2" cmd="$3"
      local lfile="$build_tmp/remote.${gid}.log"
      [[ "${gate_hit[$gid]}" == 0 ]] || return 0
      _wait_slot_remote
      [[ "$rfail" == 0 ]] || return 1
      (
        set -e
        if ssh "$KL_HOST" "set -e; export TMPDIR='$remote_tmp/$gid'; mkdir -p \"\$TMPDIR\"; $cmd"; then
          : > "$build_tmp/passed/$gid"
        else
          echo "$err_msg" >&2
          : > "$build_tmp/failed/$gid"
          exit 1
        fi
      ) >"$lfile" 2>&1 &
      rpids+=("$!"); rnames+=("$gid"); rlogs+=("$lfile")
    }
    # Phase A writer / Phase B reader must choose the same physical billing anchor across
    # format-2/3 and rolling batching-flag skew. Keep exact literal command for safety tests.
    _spawn_remote "lossless-anchor-contract" \
      "✗ pinned lossless anchor contract gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-lossless-anchor-contract.ts" || rfail=1
    _spawn_remote "visible-orphan-liveness" \
      "✗ pinned visible-orphan liveness gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-visible-orphan-liveness.ts" || rfail=1
    _spawn_remote "cursor-sand-inference" \
      "✗ pinned Cursor Sand InferenceService contract gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-cursor-sand-inference.ts" || rfail=1
    _spawn_remote "ccb-mcp-availability" \
      "✗ pinned CCB MCP availability contract gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-ccb-mcp-availability.ts" || rfail=1
    _spawn_remote "delegate-billing-requestid" \
      "✗ pinned delegate engine billing requestId contract gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-delegate-billing-requestid.ts" || rfail=1
    _spawn_remote "callback-payload-hash" \
      "✗ pinned callback payload hash WS proof failed" \
      "cd '$staging' && node scripts/check-v5-callback-payload-hash.mjs" || rfail=1
    _spawn_remote "cron-submit-boundary" \
      "✗ pinned cron submit durability boundary gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-cron-submit-boundary.ts" || rfail=1
    _spawn_remote "session-unavailable-rootfix" \
      "✗ pinned session-unavailable rootfix contract gate failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-session-unavailable-rootfix.ts" || rfail=1
    _spawn_remote "taskboard-commercial-gate" \
      "✗ pinned taskboard commercial gate (OC_TASKBOARD_ENABLED=0 / empty-board digest) failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-taskboard-commercial-gate.ts" || rfail=1
    _spawn_remote "codex-chatgpt-ws" \
      "✗ pinned Codex ChatGPT websocket hang gate (INC-20260915-CODEX-CHATGPT-WS) failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-codex-chatgpt-ws.ts" || rfail=1
    _spawn_remote "advisor-1m-dup-picker" \
      "✗ pinned advisor 1M twin picker gate (INC-20260915-ADVISOR-1M-DUP-PICKER) failed" \
      "cd '$staging' && npx --no-install tsx scripts/check-v5-advisor-1m-dup-picker.ts" || rfail=1
    for idx in "${!rpids[@]}"; do
      rrc=0; wait "${rpids[$idx]}" || rrc=$?
      cat -- "${rlogs[$idx]}" >&2 || true
      [[ "$rrc" == 0 ]] || rfail=1
    done
    return "$rfail"
  }

  _run_lane_local_nodb() {
    local -a lpids=() llogs=()
    local max_jobs=3 lfail=0 idx lrc
    [[ "$proof_parallel" == 1 ]] || max_jobs=1
    [[ "$proof_parallel" == 1 ]] && trap '(( ${#lpids[@]} > 0 )) && commercial_kill_pid_tree "${lpids[@]}"; wait; exit 143' TERM INT
    _wait_slot_local() {
      while (( ${#lpids[@]} >= max_jobs )); do
        if ! wait "${lpids[0]}"; then lfail=1; fi
        cat -- "${llogs[0]}" >&2 || true
        lpids=("${lpids[@]:1}"); llogs=("${llogs[@]:1}")
      done
    }
    _spawn_local() {
      local gid="$1" err_msg="$2" script_rel="$3"
      local lfile="$build_tmp/local.${gid}.log" ltmp="$build_tmp/tmp.${gid}"
      [[ "${gate_hit[$gid]}" == 0 ]] || return 0
      _wait_slot_local
      [[ "$lfail" == 0 ]] || return 1
      mkdir -p "$ltmp"
      (
        set -e
        if (cd "$REPO_ROOT" && TMPDIR="$ltmp" npx --no-install tsx "$script_rel"); then
          : > "$build_tmp/passed/$gid"
        else
          echo "$err_msg" >&2
          : > "$build_tmp/failed/$gid"
          exit 1
        fi
      ) >"$lfile" 2>&1 &
      lpids+=("$!"); llogs+=("$lfile")
    }
    _spawn_local "ocv5-376-platform-tool-proofs" \
      "✗ pinned OCV5-376 platform/tool proofs failed" \
      "scripts/check-v5-ocv5-376-platform-tool-proofs.ts" || lfail=1
    _spawn_local "system-approval-fencing" \
      "✗ pinned system-approval-proofs failed" \
      "scripts/check-v5-system-approval-proofs.ts" || lfail=1
    _spawn_local "prompt-privacy-lifecycle" \
      "✗ pinned prompt-privacy-proofs failed" \
      "scripts/check-v5-prompt-privacy-proofs.ts" || lfail=1
    _spawn_local "system-executor-fencing" \
      "✗ pinned system-executor-proofs failed" \
      "scripts/check-v5-system-executor-proofs.ts" || lfail=1
    _spawn_local "upload-retention-http" \
      "✗ pinned upload-retention-proof failed" \
      "scripts/check-v5-upload-retention-proof.ts" || lfail=1
    for idx in "${!lpids[@]}"; do
      lrc=0; wait "${lpids[$idx]}" || lrc=$?
      cat -- "${llogs[$idx]}" >&2 || true
      [[ "$lrc" == 0 ]] || lfail=1
    done
    return "$lfail"
  }

  _run_box_prep() {
    [[ "$need_box_cand" == 1 ]] || return 0
    if [[ -n "${PRIVATE_BOX_WORK:-}" ]]; then
      consume_private_box_preparation "$full_sha" "$box_cand" || {
        : > "$build_tmp/failed/box-prep"
        return 1
      }
    elif ! prepare_frozen_box_tree "$full_sha" "$box_cand"; then
      : > "$build_tmp/failed/box-prep"
      return 1
    fi
    : > "$build_tmp/box-prep.ok"
  }

  _run_lane_box_nodb() {
    [[ "$need_box_cand" == 1 ]] || return 0
    # Wait for box_prep signal file written after box_prep completes.
    local waited=0
    while [[ ! -f "$build_tmp/box-prep.ok" && ! -f "$build_tmp/box-prep.fail" ]]; do
      sleep 1
      waited=$((waited + 1))
      if (( waited > 960 )); then
        echo "✗ box_cand preparation wait timed out" >&2
        return 1
      fi
    done
    [[ -f "$build_tmp/box-prep.ok" ]] || return 1
    local -a bpids=() blogs=()
    local max_jobs=2 bfail=0 idx brc
    [[ "$proof_parallel" == 1 ]] || max_jobs=1
    [[ "$proof_parallel" == 1 ]] && trap '(( ${#bpids[@]} > 0 )) && commercial_kill_pid_tree "${bpids[@]}"; wait; exit 143' TERM INT
    _wait_slot_box() {
      while (( ${#bpids[@]} >= max_jobs )); do
        if ! wait "${bpids[0]}"; then bfail=1; fi
        cat -- "${blogs[0]}" >&2 || true
        bpids=("${bpids[@]:1}"); blogs=("${blogs[@]:1}")
      done
    }
    _spawn_box() {
      local gid="$1" err_msg="$2"; shift 2
      local lfile="$build_tmp/box.${gid}.log" btmp="$build_tmp/tmp.${gid}"
      [[ "${gate_hit[$gid]}" == 0 ]] || return 0
      _wait_slot_box
      [[ "$bfail" == 0 ]] || return 1
      mkdir -p "$btmp"
      (
        set -e
        if (cd "$box_cand" && TMPDIR="$btmp" "$@"); then
          : > "$build_tmp/passed/$gid"
        else
          echo "$err_msg" >&2
          : > "$build_tmp/failed/$gid"
          exit 1
        fi
      ) >"$lfile" 2>&1 &
      bpids+=("$!"); blogs+=("$lfile")
    }
    _spawn_box "box-continuation" \
      "✗ pinned box multitool continuation gate failed" \
      env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL \
      npx --no-install tsx scripts/check-v5-box-continuation.ts --expect-sha "$full_sha" || bfail=1
    # Real remote relay + UID-local ToolHost, rebuilt only from this pinned archive.
    _spawn_box "codex-late-stop-closure" \
      "✗ pinned Codex late-stop closure proof failed" \
      bash scripts/check-v5-codex-late-stop-proof.sh || bfail=1
    _spawn_box "box-terminal-unproven" \
      "✗ pinned box terminal-unproven liveness probe failed" \
      env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL \
      npx --no-install tsx scripts/check-v5-box-terminal-unproven-probe.ts || bfail=1
    _spawn_box "grok-cli-compatibility" \
      "✗ pinned Grok CLI compatibility gate (INC-20261001-GROK-CLI-426) failed" \
      timeout 126 env -u NODE_OPTIONS -u NODE_PATH -u DATABASE_URL -u TEST_DATABASE_URL \
      -u OC_V5_PROOF_TEST_DATABASE_URL \
      npx --no-install tsx scripts/check-v5-grok-cli-compatibility.ts --candidate-sha "$full_sha" || bfail=1
    for idx in "${!bpids[@]}"; do
      brc=0; wait "${bpids[$idx]}" || brc=$?
      cat -- "${blogs[$idx]}" >&2 || true
      [[ "$brc" == 0 ]] || bfail=1
    done
    return "$bfail"
  }

  _run_lane_db_serial() {
    local dtmp dlog drc
    if [[ "${gate_hit[queued-consumer]}" == 0 ]]; then
      dtmp="$build_tmp/tmp.queued-consumer"; dlog="$build_tmp/db.queued-consumer.log"; mkdir -p "$dtmp"
      drc=0
      (cd "$REPO_ROOT" && TMPDIR="$dtmp" TEST_DATABASE_URL="${OC_V5_PROOF_TEST_DATABASE_URL:-postgres://test:test@127.0.0.1:55432/openclaude_test}" \
            npx --no-install tsx scripts/check-v5-queued-consumer.ts) >"$dlog" 2>&1 || drc=$?
      [[ -s "$dlog" ]] && cat -- "$dlog" >&2 || true
      if [[ "$drc" != 0 ]]; then
        echo "✗ pinned queued-consumer hermetic proof failed" >&2
        : > "$build_tmp/failed/queued-consumer"
        return 1
      fi
      : > "$build_tmp/passed/queued-consumer"
    fi
    if [[ "${gate_hit[master-incident-proofs]}" == 0 ]]; then
      dlog="$build_tmp/db.master-incident-proofs.log"
      drc=0
      (cd "$REPO_ROOT" && TEST_DATABASE_URL="${OC_V5_PROOF_TEST_DATABASE_URL:-postgres://test:test@127.0.0.1:55432/openclaude_test}" \
            npx --no-install tsx scripts/check-v5-master-incident-proofs.ts) >"$dlog" 2>&1 || drc=$?
      [[ -s "$dlog" ]] && cat -- "$dlog" >&2 || true
      if [[ "$drc" != 0 ]]; then
        echo "✗ pinned master incident proofs failed" >&2
        : > "$build_tmp/failed/master-incident-proofs"
        return 1
      fi
      : > "$build_tmp/passed/master-incident-proofs"
    fi
    if [[ "$need_box_db" == 1 ]]; then
      local waited=0
      while [[ ! -f "$build_tmp/box-prep.ok" && ! -f "$build_tmp/box-prep.fail" ]]; do
        sleep 1
        waited=$((waited + 1))
        if (( waited > 960 )); then
          echo "✗ box_cand preparation wait timed out (DB lane)" >&2
          : > "$build_tmp/failed/box-prep"
          return 1
        fi
      done
      [[ -f "$build_tmp/box-prep.ok" ]] || return 1
      if [[ "${gate_hit[box-success-recovery]}" == 0 ]]; then
        dtmp="$build_tmp/tmp.box-success-recovery"; dlog="$build_tmp/db.box-success-recovery.log"; mkdir -p "$dtmp"
        drc=0
        (cd "$box_cand" && TMPDIR="$dtmp" env -u NODE_OPTIONS -u NODE_PATH \
            TEST_DATABASE_URL="$box_dsn" \
            npx --no-install tsx scripts/check-v5-box-success-recovery.ts --candidate-sha "$full_sha") >"$dlog" 2>&1 || drc=$?
        [[ -s "$dlog" ]] && cat -- "$dlog" >&2 || true
        if [[ "$drc" != 0 ]]; then
          echo "✗ pinned box success recovery behavioral gate failed" >&2
          : > "$build_tmp/failed/box-success-recovery"
          return 1
        fi
        : > "$build_tmp/passed/box-success-recovery"
      fi
      # check-v5-box-incident-proofs.ts stays named here so the deploy-gate ledger
      # still sees it. The runner transpiles that file once before main()'s 120s
      # deadline. Do not switch this back to npx tsx and do not raise LIMIT_MS.
      if [[ "${gate_hit[box-incident-proofs]}" == 0 ]]; then
        dtmp="$build_tmp/tmp.box-incident-proofs"; dlog="$build_tmp/db.box-incident-proofs.log"; mkdir -p "$dtmp"
        drc=0
        (cd "$box_cand" && TMPDIR="$dtmp" env -u NODE_OPTIONS -u NODE_PATH \
            TEST_DATABASE_URL="$box_dsn" \
            node scripts/run-v5-box-incident-proofs.mjs --expect-sha "$full_sha") >"$dlog" 2>&1 || drc=$?
        [[ -s "$dlog" ]] && cat -- "$dlog" >&2 || true
        if [[ "$drc" != 0 ]]; then
          echo "✗ pinned box incident proofs gate failed" >&2
          : > "$build_tmp/failed/box-incident-proofs"
          return 1
        fi
        : > "$build_tmp/passed/box-incident-proofs"
      fi
      if [[ "${gate_hit[box-longtask]}" == 0 ]]; then
        dtmp="$build_tmp/tmp.box-longtask"; dlog="$build_tmp/db.box-longtask.log"; mkdir -p "$dtmp"
        drc=0
        (cd "$box_cand" && TMPDIR="$dtmp" env -u NODE_OPTIONS -u NODE_PATH -u OC_V5_PROOF_TEST_DATABASE_URL -u OCV5_289_JOURNAL_TEST_DATABASE_URL \
            TEST_DATABASE_URL="$box_dsn" \
            npx --no-install tsx scripts/check-v5-box-longtask.ts --expect-sha "$full_sha") >"$dlog" 2>&1 || drc=$?
        [[ -s "$dlog" ]] && cat -- "$dlog" >&2 || true
        if [[ "$drc" != 0 ]]; then
          echo "✗ pinned box long-task generations gate failed" >&2
          : > "$build_tmp/failed/box-longtask"
          return 1
        fi
        : > "$build_tmp/passed/box-longtask"
      fi
    fi
  }

  if [[ "$proof_parallel" == 1 ]]; then
    echo "── 并行执行发布门与前端构建(hits=$hit_count/$total_gates, box_cand=$need_box_cand, web_build=$web_needs_build)──" >&2
    if [[ "$need_box_cand" == 1 ]]; then
      ( if ! _run_box_prep; then : > "$build_tmp/box-prep.fail"; exit 1; fi ) >"$build_tmp/lane.box-prep.log" 2>&1 &
      bg_pids+=("$!"); bg_names+=("box-prep"); bg_logs+=("$build_tmp/lane.box-prep.log")
      BUILD_RELEASE_ACTIVE_PIDS+=("$!")
    fi
    if [[ "$web_needs_build" == 1 ]]; then
      ( _run_lane_web_build ) >"$build_tmp/lane.web-build.log" 2>&1 &
      bg_pids+=("$!"); bg_names+=("web-build"); bg_logs+=("$build_tmp/lane.web-build.log")
      BUILD_RELEASE_ACTIVE_PIDS+=("$!")
    fi
    ( _run_lane_remote_proofs ) >"$build_tmp/lane.remote-proofs.log" 2>&1 &
    bg_pids+=("$!"); bg_names+=("remote-proofs"); bg_logs+=("$build_tmp/lane.remote-proofs.log")
    BUILD_RELEASE_ACTIVE_PIDS+=("$!")
    ( _run_lane_local_nodb ) >"$build_tmp/lane.local-nodb.log" 2>&1 &
    bg_pids+=("$!"); bg_names+=("local-nodb"); bg_logs+=("$build_tmp/lane.local-nodb.log")
    BUILD_RELEASE_ACTIVE_PIDS+=("$!")
    if [[ "$need_box_cand" == 1 ]]; then
      ( _run_lane_box_nodb ) >"$build_tmp/lane.box-nodb.log" 2>&1 &
      bg_pids+=("$!"); bg_names+=("box-nodb"); bg_logs+=("$build_tmp/lane.box-nodb.log")
      BUILD_RELEASE_ACTIVE_PIDS+=("$!")
    fi
    if ! _run_lane_db_serial; then
      lane_failed=1
    fi
    for bg_i in "${!bg_pids[@]}"; do
      bg_pid="${bg_pids[$bg_i]}"
      bg_rc=0; wait "$bg_pid" || bg_rc=$?
      if [[ -s "${bg_logs[$bg_i]}" ]]; then
        cat -- "${bg_logs[$bg_i]}" >&2 || true
      fi
      if [[ "$bg_rc" != 0 ]]; then
        echo "✗ 并行发布轨道失败: ${bg_names[$bg_i]} (rc=$bg_rc)" >&2
        lane_failed=1
      fi
    done
    bg_pids=(); bg_names=(); bg_logs=()
    BUILD_RELEASE_ACTIVE_PIDS=()
  else
    if ! _run_box_prep; then : > "$build_tmp/box-prep.fail"; lane_failed=1; fi
    [[ "$lane_failed" == 0 ]] && { _run_lane_db_serial || lane_failed=1; }
    [[ "$lane_failed" == 0 ]] && { _run_lane_local_nodb || lane_failed=1; }
    [[ "$lane_failed" == 0 ]] && { _run_lane_remote_proofs || lane_failed=1; }
    [[ "$lane_failed" == 0 ]] && { _run_lane_box_nodb || lane_failed=1; }
    [[ "$lane_failed" == 0 ]] && { _run_lane_web_build || lane_failed=1; }
  fi

  # P0-2: Persist receipts for every individually passed gate in parent shell
  # even when another gate/lane failed (never discarding already-proven gates,
  # and never recording any gate that failed).
  local passed_file passed_gid recorded_count=0
  for passed_file in "$build_tmp"/passed/*; do
    [[ -f "$passed_file" ]] || continue
    passed_gid="$(basename -- "$passed_file")"
    [[ ! -f "$build_tmp/failed/$passed_gid" ]] || continue
    commercial_gate_cache_record "$passed_gid" "$full_sha" || true
    recorded_count=$((recorded_count + 1))
  done

  if [[ "$lane_failed" != 0 ]]; then
    echo "══════════════════════════════════════════════════════════════" >&2
    echo "✗ 发布门失败汇总 (elapsed=$(( $(date +%s) - build_gates_t0 ))s, cache_hits=$hit_count/$total_gates, newly_recorded=$recorded_count)" >&2
    local fail_file fail_gid fail_log cand_log fail_tail fail_count=0
    for fail_file in "$build_tmp"/failed/*; do
      [[ -f "$fail_file" ]] || continue
      fail_count=$((fail_count + 1))
      fail_gid="$(basename -- "$fail_file")"
      fail_log=""
      for cand_log in \
        "$build_tmp/db.${fail_gid}.log" \
        "$build_tmp/local.${fail_gid}.log" \
        "$build_tmp/remote.${fail_gid}.log" \
        "$build_tmp/box.${fail_gid}.log" \
        "$build_tmp/lane.${fail_gid}.log"; do
        if [[ -s "$cand_log" ]]; then
          fail_log="$cand_log"
          break
        fi
      done
      echo "  [FAILED GATE] $fail_gid" >&2
      if [[ -n "$fail_log" ]]; then
        fail_tail="$(grep -Ev '^[[:space:]]*$' "$fail_log" | grep -E 'Error|ERROR|FATAL|✗|FAIL|AssertionError|does not exist|timed out|refused' | tail -n 3 || true)"
        if [[ -z "$fail_tail" ]]; then
          fail_tail="$(grep -Ev '^[[:space:]]*$' "$fail_log" | tail -n 3 || true)"
        fi
        if [[ -n "$fail_tail" ]]; then
          sed 's/^/    | /' <<<"$fail_tail" >&2
        fi
      fi
    done
    if [[ "$fail_count" == 0 ]]; then
      echo "  [FAILED GATE] unknown-lane (check lane output above)" >&2
    fi
    echo "══════════════════════════════════════════════════════════════" >&2
    _build_cleanup 1
    return 1
  fi
  echo "  ✓ 发布门与前端构建完成(elapsed=$(( $(date +%s) - build_gates_t0 ))s, cache_hits=$hit_count/$total_gates, executed=$recorded_count)" >&2
  _build_cleanup 0
  DIST_BUILD_ID="$(ssh "$KL_HOST" "grep -o 'name=\"oc-build\" content=\"[0-9a-f]\\{8,32\\}\"' '$staging/packages/web-react/dist/index.html' 2>/dev/null | grep -o '[0-9a-f]\\{8,32\\}' | head -1" 2>/dev/null || true)"
  [[ -n "$DIST_BUILD_ID" ]] || { echo "✗ staging dist 缺 oc-build meta" >&2; ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null; return 1; }
  # Core semantic recall runs in the master host process, not in a user
  # container. Materialize the pinned q8 assets inside this master staging tree,
  # verify every SHA, disable remote model access, then execute real inference
  # before VERSION/.complete. The model therefore switches and rolls back
  # atomically with the master release. Current release reuse is checksum-gated.
  if ! ssh "$KL_HOST" bash -s -- "$staging" "$cur" <<'REMOTE'
set -Eeuo pipefail
staging="$1"
current="$2"
target="$staging/.models/core-memory/multilingual-e5-small"
args=(--target "$target")
if [[ -n "$current" ]]; then
  args+=(--reuse "$current/.models/core-memory/multilingual-e5-small")
fi
cd "$staging"
node scripts/materialize-core-memory-model.mjs "${args[@]}"
npx --no-install tsx scripts/core-memory-local-ranker-smoke.ts --model-dir "$target"
REMOTE
  then
    echo "✗ staging Core memory q8 模型物化/离线真实推理失败" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  # VERSION(钉死 short_sha)；所有 npm/vite/dist 步骤完成后才收紧 baseline，随后用
  # 当前 checkout 的可信 guard 做最终只读复验。guard 失败时 staging 必须清掉，绝不能
  # 写 .complete 或进入 rel-* 命名空间。
  if ! write_version "$staging" "$short_sha" >&2; then ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null; return 1; fi
  if ! harden_release_baseline "$staging"; then
    echo "✗ staging CCB baseline hardening/validation 失败" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  # Bake the checkout's expectedSkills into the immutable release before the
  # tree digest. .complete.baselineManifestSha256 is filled by the marker writer.
  if ! write_release_baseline_manifest "$staging" "$full_sha"; then
    echo "✗ staging .baseline-manifest.json 写入失败" >&2
    ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null
    return 1
  fi
  # 完整性校验 + strong .complete(full source/metadata/tree digests) + 原子改名。
  if ! publish_strong_release "$staging" "$reldir" "$full_sha" "$short_sha" "$ts"; then
    echo "✗ 完整性校验/原子改名失败" >&2; ssh "$KL_HOST" "rm -rf '$staging'" 2>/dev/null; return 1; fi
  if [[ -n "$DIST_REUSE_FROM" ]]; then
    record_dist_reuse_in_complete "$reldir" || {
      echo "✗ dist 复用 provenance 写入 .complete 失败" >&2
      ssh "$KL_HOST" "rm -rf '$reldir'" 2>/dev/null
      return 1
    }
  fi
  BUILT_RELEASE="$reldir"
  echo "  ✓ release 就绪(带 .complete):$reldir" >&2
}

# ── Modularized deploy-v5 libraries (post-build phases in original order) ──
# shellcheck source=scripts/lib/deploy-v5/05-release-capabilities.sh
source "$SCRIPT_DIR/lib/deploy-v5/05-release-capabilities.sh"
# shellcheck source=scripts/lib/deploy-v5/06-model-authority.sh
source "$SCRIPT_DIR/lib/deploy-v5/06-model-authority.sh"
# shellcheck source=scripts/lib/deploy-v5/07-activation-and-runtime.sh
source "$SCRIPT_DIR/lib/deploy-v5/07-activation-and-runtime.sh"
# shellcheck source=scripts/lib/deploy-v5/08-bootstrap-and-smoke.sh
source "$SCRIPT_DIR/lib/deploy-v5/08-bootstrap-and-smoke.sh"
# shellcheck source=scripts/lib/deploy-v5/09-plugins-and-egress.sh
source "$SCRIPT_DIR/lib/deploy-v5/09-plugins-and-egress.sh"
# shellcheck source=scripts/lib/deploy-v5/10-deploy-and-rollback.sh
source "$SCRIPT_DIR/lib/deploy-v5/10-deploy-and-rollback.sh"
# shellcheck source=scripts/lib/deploy-v5/11-p3-cohort-helpers.sh
source "$SCRIPT_DIR/lib/deploy-v5/11-p3-cohort-helpers.sh"
# shellcheck source=scripts/lib/deploy-v5/12-p3-cohort-lanes.sh
source "$SCRIPT_DIR/lib/deploy-v5/12-p3-cohort-lanes.sh"
# shellcheck source=scripts/lib/deploy-v5/13-mutation-supervisor.sh
source "$SCRIPT_DIR/lib/deploy-v5/13-mutation-supervisor.sh"

smoke() {
  # V5_PORT/smoke 参数化(RFC D5;$1=探测端口,默认 A 的 18790)。finalize 后 candidate 已成 leader,
  # 用其端口跑本 smoke 即验证"新 active 完整健康+leader 形态"。
  local sport="${1:-$V5_PORT}"
  echo "── v5 smoke(健康 + 隔离断言;port=$sport)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] /healthz 深度健康、leadership、调度器/环境/端口/隔离断言"
    return 0
  fi
  local hz=""; local i
  for i in $(seq 1 10); do
    hz="$(ssh "$KL_HOST" "curl -fsS http://127.0.0.1:${sport}/healthz" 2>/dev/null || true)"
    if [[ -n "$hz" ]] && echo "$hz" | jq -e '.ok == true and .runtime.leadership.state == "leader"' >/dev/null 2>&1; then
      break
    fi
    echo "  /healthz/leadership 未就绪,重试 $i/10..."; sleep 2
  done
  echo "  /healthz: $hz"
  [[ -z "$hz" ]] && { echo "✗ v5 /healthz 无响应(10 次重试后)" >&2; return 1; }
  # 深度健康断言(fail-closed):ok=true 含 sessions.db 探活。2026-07-06 存量库
  # schema 事故教训:进程活着但 sessions API 全 500,当时 smoke 只看有响应就放行。
  echo "$hz" | grep -q '"ok":true' || { echo "✗ /healthz ok != true(sessions.db 探活失败?deps 见上方输出)" >&2; return 1; }
  echo "$hz" | grep -q '"sessionsDb":"ok"' || { echo "✗ /healthz deps.sessionsDb != ok(master 形态必须带深度探活字段)" >&2; return 1; }
  # 断言 channel=v5、shared 域 mutator 静默、legacy agentRuntime disabled。
  # 注:P1+ 后 v5 跑真实 on-demand 容器(v3supervisor),containerRuntime=enabled 为正确态。
  # mutator 归属矩阵(commit c79d083e)后,v5 合法运行 v5-owned/local 域 scheduler:
  #   subscriptionRollover(0096 订阅域,v3 树无代码,v5 不跑则全网真空)
  #   accountSlotReaper(纯进程内 slot 租约自愈)
  #   researchJobs(claim/recoverStale 均按 channel 过滤,只动 v5 行)
  #   codexRefresh / codexDriftReconciler(codex OAuth 重接入后 v5-owned:账号池查询
  #     按 runtime_channel 圈定只动 v5 codex 行;v5 不跑则 v5 codex token 无人续期、
  #     禁用账号绑定漂移无人对账。feat/v5-codex-oauth-egress 删两个 DISABLED 旗标后启用)
  #   providerHealth(P3.2:egress 写 provider_health_samples,master 判定写 provider_ops
  #     健康列,均 v5 引入表 / v3 树无代码;仅 health_mode='auto' 自动转移)
  #   wecomAlert(企业微信告警投递:iLink/Telegram 投递寄生 shared 域 startAlertScheduler
  #     v5 controlPlane 关 → 只入库不推送;本 dispatcher 独立 gate 在 channel=v5,claim 按
  #     channel_type='wecom_bot' 过滤,推 admin_alert_outbox 的 wecom 行到企微 webhook。
  #     v3 不认 wecom_bot(else→markFailed,不发)→ 无双发。关停:OC_WECOM_ALERT_DISABLED=1)
  # 隔离不变量升级为**白名单**:schedulers 出现任何名单外条目 = shared 域泄漏,FAIL。
  # (服务端 index.ts 有同语义的 fail-closed 拒启断言,本处是部署面第二道防线。)
  echo "$hz" | grep -q '"channel":"v5"' || { echo "✗ channel != v5" >&2; return 1; }
  # 双 master 下两槽 env 都是 eligibility=1，静态 OC_CONTROL_PLANE_LEADER 已不能代表此刻
  # 的单 leader。以 healthz.runtime.leadership.state 为唯一实时判据；follower 只允许
  # local/v5-owned eager 项，LeaderBundle 成员只能出现在 state=leader 的实例。
  local leadership
  leadership="$(jq -r '.runtime.leadership.state // empty' <<<"$hz" 2>/dev/null || true)"
  [[ "$leadership" =~ ^(leader|standby|ineligible|acquiring|fenced)$ ]] || {
    echo "✗ healthz.runtime.leadership.state 缺失/非法:${leadership:-<empty>}" >&2; return 1; }
  [[ "$leadership" == leader ]] || {
    echo "✗ stable active leadership=$leadership(必须为 leader；candidate standby 使用 candidate_self_check)" >&2
    return 1
  }
  local scheds allowed bad
  scheds="$(echo "$hz" | grep -o '"schedulers":\[[^]]*\]' | sed 's/.*\[//;s/\]//;s/"//g')"
  #   cronWake(cron 触发权威上移,dae6d97d:cron_wake_index 为 v5 引入表(0119)且按
  #     runtime_channel 行级隔离;只唤醒容器不做执行/送达。关停:COMMERCIAL_CRON_WAKE_DISABLED=1)
  #   connectorSweeper(应用连接器,0130 三表均 v5 引入/v3 无代码:stale executing→unknown、
  #     确认过期销毁 params、OAuth pending 过期清理、ledger retention。关停:OC_CONNECTOR_SWEEPER_DISABLED=1)
  #   knowledgePlanetAutomation(知识星球无人值守回复,只写 0168 的 v5 专属表；用户开关
  #     默认关闭,且挂 LeaderBundle 单 leader。关停:OC_KNOWLEDGE_PLANET_AUTOMATION_DISABLED=1)
  #   imageUsageSweep / githubWorkspaceSweeper 均由 index.ts 明确登记为 v5-owned，
  #     分别收敛生图旅程与临时 GitHub workspace；只允许 v5 leader 启动。
  #   sessionsGcSweep(P2 会话权威迁 PG:usage 聚合 pending/map 老化 GC,advisory lease fencing,
  #     仅 OC_SESSIONS_STORE=pg 时启动——白名单允许≠必然存在。RFC-v5-sessions-pg D3)
  #   cursorAuditReconciler(2026-09-02 selfhost 3598fcc3d 正向同步 PR #521 引入:兜底
  #     cursor_external_usage_audit(0208,v5 引入表/v3 无代码)里 settle 失败的 pending 行,
  #     从已 finalized 的 client_session_turn_tapes 重建 usage 走 durable cursor settle;
  #     只 UPDATE 该 audit 表。index.ts 门在 runtimeChannel=v5 且挂 LeaderBundle 单 leader。
  #     首发 b34e7e925 因本白名单漏登被 smoke 拒、对称补偿回滚——名单与 trackScheduler
  #     登记必须同批更新。关停:COMMERCIAL_CURSOR_AUDIT_RECONCILER_DISABLED=1)
  #   cursorUsageSweep(2026-09-05 selfhost 7ef53b33b 正向同步引入:index.ts
  #     leaderBundle.add({name:"cursorUsageSweep",domain:"v5-owned"...}),只写 0262
  #     引入的 cursor sand usage 列;关停 COMMERCIAL_CURSOR_USAGE_SWEEP_DISABLED=1)
  #   grokUsageSweep(2026-09-06:index.ts leaderBundle.add({name:"grokUsageSweep",
  #     domain:"v5-owned"...}),只写 0276 引入的 grok_* usage 列;关停
  #     COMMERCIAL_GROK_USAGE_SWEEP_DISABLED=1。名单与 trackScheduler 必须同批,
  #     漏登会被 healthz.schedulers 子集门打红。)
  #   desktopEnrollSweep(2026-09-05 selfhost P1 桌面底座引入:index.ts domain:"shared",
  #     清扫 0264 引入表 desktop_enrollments 过期行,旗 OC_DESKTOP_VIRTUAL_CONTAINER
  #     默认关;关停 OC_DESKTOP_ENROLL_SWEEP_DISABLED=1。shared 域条目进本名单是既有
  #     先例,idleSweep/alert/refreshEventsSweep 等同列;smoke 校验 healthz.schedulers
  #     必须是本名单子集,加白名单即可,不改 domain)
  #   cursorExternalApiOutbox(2026-09-08 f8bb83471 引入:index.ts leaderBundle.add(
  #     {name:"cursorExternalApiOutbox",domain:"v5-owned"}),扫 Cursor external API 计费 FS outbox
  #     做 durable 结算;仅 flavor 身份 ok 时挂上。当时漏登本名单,test:v5:ops 一直红(OCV5-438))
  #   logLevelSync(2026-10-22 selfhost OCV5-559 第三阶段 P1:index.ts trackScheduler("logLevelSync","local"),
  #     每 5 秒读 system_settings.log_level 一行并调整本进程日志级别;纯进程内、不写库。名单与
  #     trackScheduler 同批更新)
  #   remoteDriverDrift(OCV5-749:index.ts leaderBundle.add({name:"remoteDriverDrift",domain:"v5-owned"})
  #     + trackScheduler("remoteDriverDrift","v5-owned"),selfhost 条件启用;与 smoke allowlist 对齐)
  #   antigravityTurnReconciler(2026-11-25 selfhost OCV5-887/OCV5-888 正向同步 PR #1417 引入:
  #     兜底 Antigravity 持久结算与迟到补账,与 cursorAuditReconciler 同级,index.ts 门在
  #     runtimeChannel=v5 且挂 LeaderBundle 单 leader。关停:COMMERCIAL_ANTIGRAVITY_RECONCILER_DISABLED=1)
  allowed="subscriptionRollover accountSlotReaper researchJobs codexRefresh codexDriftReconciler marketplaceAiReview tutorialModeration providerHealth sessionsGcSweep incidentSnapshot cursorAuthSync"
  allowed="$allowed idleSweep volumeGc orphanReconcile migrationReconcile healthPoller containerEvents alert refreshEventsSweep auditRetentionSweep imageUsageSweep cooldownRecovery pendingOrdersExpirer finalizeReconciler liveFrameMaintenance tapeJobScheduler tapeColdArchiver turnDispatchReconciler onboarding inboxEmail cronWake incidentReconciler incidentSweeper connectorSweeper knowledgePlanetAutomation githubWorkspaceSweeper wecomAlert userNoticeApproval mediaGeneration cursorAuditReconciler antigravityTurnReconciler cursorUsageSweep grokUsageSweep desktopEnrollSweep cursorExternalApiOutbox logLevelSync remoteDriverDrift siteCron sitePaySweeper"
  bad=""
  IFS=',' read -ra _sarr <<<"$scheds"
  for s in "${_sarr[@]}"; do
    [[ -z "$s" ]] && continue
    grep -qw "$s" <<<"$allowed" || bad="$bad $s"
  done
  [[ -n "$bad" ]] && { echo "✗ shared 域 scheduler 泄漏到 v5:$bad" >&2; return 1; }
  echo "$hz" | grep -q '"controlPlaneEnabled":true' || { echo "✗ 双 master eligibility(controlPlaneEnabled)非 true" >&2; return 1; }
  echo "$hz" | grep -q '"agentRuntime":"disabled"' || { echo "✗ agentRuntime 非 disabled(不应起 legacy agent 运行时)" >&2; return 1; }
  local ver; ver="$(ssh "$KL_HOST" "curl -fsS http://127.0.0.1:${sport}/version" 2>/dev/null || true)"
  echo "  /version: $ver"
  # 现网 v3 零影响断言:v3 服务仍在跑才断言;已退役停服(inactive)则跳过。
  local v3active
  v3active="$(ssh "$KL_HOST" "systemctl is-active openclaude-v3 2>/dev/null" || true)"
  if [[ "$v3active" == "active" ]]; then
    local v3hz; v3hz="$(ssh "$KL_HOST" "curl -fsS http://127.0.0.1:18789/healthz" 2>/dev/null || true)"
    echo "  v3 /healthz(应不受影响): $v3hz"
    [[ -z "$v3hz" ]] && { echo "✗ v3 /healthz 异常 —— 现网受影响!" >&2; return 1; }
  else
    echo "  v3 已停服(退役,is-active=$v3active),跳过 v3 零影响断言"
  fi
  # egress split:V5_ENV 声明 OC_EGRESS_SPLIT=1 → 【无条件】断言 egress active + 健康。
  # 旧写法"is-enabled 才查"会在 unit 未安装的坏实例上静默跳过 —— 恰是最该 fail 的场景
  # (master 以 split 模式起,容器 LLM 流量 18892 无人监听、聊天全挂),绿灯放行坏实例。
  # fail-closed:V5_ENV 缺失/ssh 异常 → smoke fail,而非静默按"非 split"跳过断言。
  local split
  split="$(ssh "$KL_HOST" "test -r '$V5_ENV' && grep -E '^OC_EGRESS_SPLIT=' '$V5_ENV' | tail -n 1 | cut -d= -f2-")" \
    || { echo "✗ 读取 $V5_ENV 的 OC_EGRESS_SPLIT 失败(env 文件缺失或 ssh 异常)" >&2; return 1; }
  if [[ "$split" == "1" ]]; then
    egress_serving_unit_active \
      || { echo "✗ OC_EGRESS_SPLIT=1 但 openclaude-v5-egress 及 @A/@B 槽均非 active —— 容器 LLM 流量无人监听" >&2; return 1; }
    local eg; eg="$(ssh "$KL_HOST" "curl -fsS --max-time 5 http://172.31.0.1:18892/internal/v5/egress-health" 2>/dev/null || true)"
    echo "  egress-health: $eg"
    echo "$eg" | grep -q '"role":"egress"' || { echo "✗ egress 进程不健康(18892 无响应或非 egress)" >&2; return 1; }
    EGRESS_HEALTH_JSON="$eg"
  fi
  # 模型权威(flag 开启后):master 与 egress 两个**活体进程**都必须广播 capability。
  # 制品面(release metadata / MANIFEST / 镜像 label)由激活期地板守卫;这里补的是"进程真的
  # 换上了新代码"——egress 默认不随 deploy 重启,最容易出现"master 新 / egress 旧"的错配
  # (R4-m6:master 新 + egress 旧必拒)。flag 未开 → 影子期,不断言(旧 egress 合法存活)。
  local ma_flag
  ma_flag="$(ssh "$KL_HOST" "test -r '$V5_ENV' && grep -E '^OC_MODEL_AUTHORITY=' '$V5_ENV' | tail -n 1 | cut -d= -f2-" 2>/dev/null || true)"
  if [[ "$ma_flag" == "1" ]]; then
    local mcaps
    mcaps="$(printf '%s' "$hz" | jq -r '(.runtime.capabilities // []) | join(" ")' 2>/dev/null || true)"
    caps_contain "$mcaps" "$MODEL_AUTHORITY_CAP" \
      || { echo "✗ OC_MODEL_AUTHORITY=1 但 master /healthz 未广播 '$MODEL_AUTHORITY_CAP'(caps=[${mcaps:-<none>}])—— 旧 master 版本" >&2; return 1; }
    [[ "$split" == "1" ]] \
      || { echo "✗ OC_MODEL_AUTHORITY=1 但 OC_EGRESS_SPLIT≠1 —— /v1/messages 的 epoch fence 面无法证明" >&2; return 1; }
    local ecaps
    ecaps="$(printf '%s' "${EGRESS_HEALTH_JSON:-}" | jq -r '(.capabilities // []) | join(" ")' 2>/dev/null || true)"
    caps_contain "$ecaps" "$MODEL_AUTHORITY_EGRESS_CAP" \
      || { echo "✗ OC_MODEL_AUTHORITY=1 但 egress 未广播 '$MODEL_AUTHORITY_EGRESS_CAP'(caps=[${ecaps:-<none>}])—— 旧 egress 进程无每请求 epoch fence;修法:deploy-v5.sh --egress" >&2; return 1; }
    echo "  ✓ 模型权威:master=[$mcaps] egress=[$ecaps](flag=1,两进程活体 capability 齐)"
  fi
  local baseline_slot
  case "$sport" in
    18790) baseline_slot=A ;;
    18795) baseline_slot=B ;;
    *) echo "✗ 无法由 smoke port=$sport 判定 slot baseline 路径" >&2; return 1 ;;
  esac
  assert_live_baseline_security_for_slot "$baseline_slot" || return 1
  echo "✓ v5 smoke 通过:隔离空壳健康、控制面静默、v3 未受影响"
}

# ───────────────────────── bootstrap:首次建立 v5 ─────────────────────────
smoke_turn_canary() { # <pinned master release> [port] [model] [cost-evidence-mode]
  local release="$1" port="${2:-$ACTIVE_PORT}" model="${3:-${V5_TURN_MODEL:-}}"
  local cost_evidence_mode="${4:-live}" output rc proof session_id proof_model
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] real-turn canary(model=${model:-<script default>},cost=$cost_evidence_mode)@ $release port=$port"
    return 0
  fi
  [[ "$cost_evidence_mode" == live || "$cost_evidence_mode" == candidate-ledger ]] || {
    echo "✗ 未知真 turn cost evidence mode:$cost_evidence_mode" >&2
    return 1
  }
  echo "── smoke:canary 真 turn(model=${model:-<script default>},port=$port,cost=$cost_evidence_mode)──"
  if [[ "$cost_evidence_mode" == candidate-ledger ]]; then
    [[ "$model" == deepseek-v4-flash ]] || {
      echo "✗ candidate-ledger 只允许精确模型 deepseek-v4-flash" >&2
      return 1
    }
    if output="$(ssh "$KL_HOST" "cd '$release' && V5_BASE='http://127.0.0.1:${port}' V5_TURN_MODEL='$model' V5_CANARY_ALLOW_LEDGER_COST_EVIDENCE=1 timeout 300 node scripts/v5-smoke-turn-canary.mjs" 2>&1)"; then
      printf '%s\n' "$output"
      return 0
    else
      rc=$?
    fi
    printf '%s\n' "$output"
    [[ "$rc" == 3 ]] || return "$rc"
    mapfile -t proof < <(
      printf '%s\n' "$output" |
        sed -nE 's/^turn-canary: TURN_LEDGER_PROOF_REQUIRED session=(smoketurn[a-z0-9]+) model=([a-z0-9.-]+)$/\1|\2/p'
    )
    [[ "${#proof[@]}" == 1 ]] || {
      echo "✗ candidate CCB ledger proof 行缺失或不唯一" >&2
      return 1
    }
    session_id="${proof[0]%%|*}"
    proof_model="${proof[0]#*|}"
    [[ "$proof_model" == "$model" ]] || {
      echo "✗ candidate CCB ledger proof model 不匹配:$proof_model != $model" >&2
      return 1
    }
    verify_candidate_ccb_ledger_cost "$session_id" "$proof_model"
    return $?
  fi
  ssh "$KL_HOST" "cd '$release' && V5_BASE='http://127.0.0.1:${port}' ${model:+V5_TURN_MODEL='$model'} timeout 300 node scripts/v5-smoke-turn-canary.mjs"
}

# ══════════ 双引擎真 turn 矩阵(2026-07-26;审计 13)══════════
# 2026-07-18 附件事故门禁补强:E2E 用户旅程门(真浏览器)。背景:「点击添加附件无反应」
# 回归上线 ~20h 才被用户报障 —— turn canary 只覆盖 WS 契约,健康端点不点 UI,前端交互
# 层此前没有任何门。本门在**部署发起机本机**用真 Chromium(受信事件)走核心旅程:
# UI 登录 → 附件全链(filechooser 弹出+真实上传)→ 目标入口 → 带附件发送上屏。
# 脚本自建 ssh 隧道访问 $ACTIVE_PORT(kl-mirror 无浏览器;隧道由 node 进程管理,
# libuv spawn 不继承部署锁 fd,不会占住 /var/lock/oc-v5-deploy.lock)。
# 失败语义(2026-07-26 升级,第一期裁定到期):第一期(2026-07-18)约定「fail-loud 但不进
# validation 自动回滚链,连续两周零假阳性后升级」。到 2026-07-26 已满 8 天且零假阳性记录,
# 且第一期形态被审计判定为无效门 —— 四个调用点全在 end_planned_maintenance **之后**,
# 新版本已经 live 且失败只 `|| exit 1`,坏版本照样在线服务真实用户,把「20 小时才被报障」
# 缩短成「脚本 4 分钟后打印红字」而已。现升级为:与 full smoke / 真 turn 同级的强校验,
# 进 validation_failure 对称补偿链(deploy/dist),或走官方 abort 路径(canary/finalize)。
# 假阳性逃生口 = V5_SMOKE_E2E=0,但它现在会登记 durable debt 并阻断下一次普通发布。
# V5_E2E_REMOTE_PORT 目标端口参数化:candidate lane 对 candidate 私有端口跑,切流前发现问题。
smoke_e2e_journey() { # [port]
  local port="${1:-$ACTIVE_PORT}"
  if [[ "${V5_SMOKE_E2E:-1}" != 1 ]]; then
    if [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]]; then
      echo "✗ 外部渠道配额耗尽软降级禁止豁免 E2E 旅程门(V5_SMOKE_E2E!=1)，必须取得 DeepSeek 完整 J1-J5 收据。" >&2
      return 1
    fi
    record_gate_waiver e2e-journey "V5_SMOKE_E2E=0 关闭了真浏览器 J1-J5 旅程门(mode=$MODE)" || return 1
    echo "  · E2E 旅程门已显式豁免(V5_SMOKE_E2E=0;已登记 durable debt,下次普通发布必须真跑)"
    return 0
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] E2E journey canary(真浏览器用户旅程,port=$port)"
    return 0
  fi
  # 依赖活体探测:部署树 node_modules 必须已含 playwright-core(合并本批后需 npm install)。
  # 缺失 = fail-loud 指引,绝不静默跳过(浏览器缺失→跳过 = fail-open,正是本门要消灭的洞)。
  if [[ ! -d "$REPO_ROOT/node_modules/playwright-core" ]]; then
    echo "✗✗ E2E 旅程门依赖缺失:$REPO_ROOT/node_modules/playwright-core 不存在。" >&2
    echo "   在部署树执行 npm install 后重试;紧急豁免用 V5_SMOKE_E2E=0(会登记 durable debt)。" >&2
    return 1
  fi
  echo "── smoke:E2E 旅程门(真浏览器·登录/附件/目标/发送,remote port=$port)──"
  # 外层只作最终失控保护；脚本内 J1-J4 总预算 240s、J5 独立 180s，另留 30s 清理余量。
  local -a journey_args=()
  if [[ "$VALIDATION_PROFILE" == skip-grok ]]; then
    journey_args+=("--validation-scope=$(printf '%s' "$VALIDATION_SCOPE_JSON" | base64 -w0)")
    echo '  · Grok journey SKIPPED; full DeepSeek J1–J5 required by recorded batch scope'
  elif [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" && -n "${SMOKE_TURN_QUOTA_FALLBACK_REASON:-}" ]]; then
    journey_args+=(
      "--fallback-model=$SMOKE_TURN_QUOTA_FALLBACK_MODEL"
      "--fallback-reason=$SMOKE_TURN_QUOTA_FALLBACK_REASON"
    )
    echo "  · 外部渠道配额耗尽软降级:使用 --fallback-model=$SMOKE_TURN_QUOTA_FALLBACK_MODEL --fallback-reason=$SMOKE_TURN_QUOTA_FALLBACK_REASON 跑完完整 J1-J5"
  fi
  if ! V5_E2E_REMOTE_PORT="$port" timeout 510 node "$SCRIPT_DIR/v5-e2e-journey-canary.mjs" "${journey_args[@]}"; then
    echo "✗✗ E2E 旅程门失败:用户可感知路径疑似回归(登录/附件/目标/发送其一)。" >&2
    echo "   核查失败截图(/tmp/e2e-journey-fail-*.png);本门已进补偿链,调用方会走对称回滚/abort。" >&2
    echo "   确认假阳性则修 journey 脚本断言并登记;紧急放行用 V5_SMOKE_E2E=0(会登记 durable debt)。" >&2
    return 1
  fi
  if [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]]; then
    echo "  JOURNEY_FALLBACK_RECEIPT port=$port model=$SMOKE_TURN_QUOTA_FALLBACK_MODEL reason=$SMOKE_TURN_QUOTA_FALLBACK_REASON"
  else
    [[ "$VALIDATION_PROFILE" != normal ]] || clear_gate_waiver e2e-journey   # Full original gate only
  fi
}

weibo_plugin_seed() { # <active master release>
  local release="$1"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] official Weibo seed/migration @ $release"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$release'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts --seed-only"
}

run_candidate_release_verification() {
  local cand="$1" release="$2" generation="$3" incident_sha result_sha
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] fixed Luna/DeepSeek live E2E + zero-skip evidence"; return 0; }
  npm run check:v5:incidents || return 1
  echo "── candidate Cursor authority ticket consume gate(exact immutable release)──"
  ssh "$KL_HOST" "cd '$release' && npx --no-install tsx --test \
    --test-name-pattern='Cursor authority|Cursor billingRequestId' \
    packages/gateway/src/__tests__/modelAuthorityConsume.test.ts" || return 1
  echo "── candidate engine Stop terminal-deadline gate(exact immutable release)──"
  ssh "$KL_HOST" "cd '$release' && npx --no-install tsx --test \
    packages/gateway/src/__tests__/grokAdapter.test.ts \
    packages/gateway/src/__tests__/terminalOutputDrainDeadline.test.ts" || return 1
  npx --no-install tsx "$REPO_ROOT/scripts/v5-auto-dream-collector-smoke.ts" || return 1
  create_release_verification_run "$release" "$generation" || return 1
  rm -rf "$REPO_ROOT/e2e/session-display/reports" "$REPO_ROOT/e2e/session-display/test-results"
  if [[ ! -x "$REPO_ROOT/e2e/session-display/node_modules/.bin/playwright" ]]; then
    echo "── 安装隔离 Playwright gate 依赖(浏览器下载禁用)──"
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --prefix "$REPO_ROOT/e2e/session-display" || return 1
  fi
  echo "── candidate 固定 live matrix:Luna/Codex + DeepSeek V4 Flash/CCB ──"
  if ! timeout 1800 env \
      OC_E2E_SSH_HOST="$KL_HOST" OC_E2E_PW_HOST="$KL_HOST" \
      OC_E2E_REMOTE_PORT="$(slot_port "$cand")" \
      OC_E2E_REMOTE_ENV="$V5_ENV" \
      OC_E2E_SESSION_PREFIX="$VERIFICATION_SESSION_PREFIX" \
      OC_E2E_RETRIES=0 \
      "$REPO_ROOT/e2e/session-display/run.sh"; then
    return 1
  fi
  incident_sha="$(sha256sum "$REPO_ROOT/e2e/session-display/incidents.json" | awk '{print $1}')"
  result_sha="$(find "$REPO_ROOT/e2e/session-display/reports" -type f -print0 \
    | sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')"
  ds_exec <<SQL >/dev/null
UPDATE verification_runs SET status='closed',closed_at=NOW()
 WHERE id='$VERIFICATION_RUN_ID' AND status='active';
INSERT INTO release_verification_evidence(
  release_id,generation,run_id,model_matrix,incident_manifest_sha256,result_sha256
) SELECT '$(ds_lit "$release")',$generation,'$VERIFICATION_RUN_ID',
         ARRAY['deepseek-v4-flash','gpt-6-luna']::text[],'$incident_sha','$result_sha'
 WHERE EXISTS (SELECT 1 FROM verification_runs WHERE id='$VERIFICATION_RUN_ID' AND status='closed');
SQL
  local evidence
  evidence="$(ds_exec <<SQL
SELECT count(*) FROM release_verification_evidence
 WHERE release_id='$(ds_lit "$release")' AND generation=$generation AND run_id='$VERIFICATION_RUN_ID';
SQL
)"
  [[ "$evidence" == 1 ]] || { echo "✗ verification evidence 未持久化" >&2; return 1; }
  echo "  ✓ candidate evidence persisted release=$release generation=$generation run=$VERIFICATION_RUN_ID"
}

commercial_cleanup_build_locals() {
  local p
  if (( ${#BUILD_RELEASE_ACTIVE_PIDS[@]} > 0 )); then
    commercial_kill_pid_tree "${BUILD_RELEASE_ACTIVE_PIDS[@]}"
  fi
  for p in "${BUILD_RELEASE_ACTIVE_PIDS[@]}"; do
    wait "$p" 2>/dev/null || true
  done
  BUILD_RELEASE_ACTIVE_PIDS=()
  if [[ -n "${BUILD_RELEASE_ACTIVE_BOX_CAND:-}" && -d "$BUILD_RELEASE_ACTIVE_BOX_CAND" && "$BUILD_RELEASE_ACTIVE_BOX_CAND" == /tmp/ocv5-box-success-cand.* ]]; then
    rm -rf -- "$BUILD_RELEASE_ACTIVE_BOX_CAND" 2>/dev/null || true
  fi
  BUILD_RELEASE_ACTIVE_BOX_CAND=""
  if [[ -n "${BUILD_RELEASE_ACTIVE_TMPDIR:-}" && -d "$BUILD_RELEASE_ACTIVE_TMPDIR" && "$BUILD_RELEASE_ACTIVE_TMPDIR" == /tmp/ocv5-build-gates.* ]]; then
    rm -rf -- "$BUILD_RELEASE_ACTIVE_TMPDIR" 2>/dev/null || true
  fi
  BUILD_RELEASE_ACTIVE_TMPDIR=""
}

# ── 全局部署互斥(硬机制,2026-07-10 boss 指令:多会话并发改 v5 不靠记忆自觉)──
# 同机所有 deploy-v5.sh 写模式实例串行:并发 rsync/restart 交错会产生半新半旧源码树
# 与连环重启。锁文件记录持有者(pid/mode/tree/时刻)供另一会话诊断;等待 ≤900s 后
# fail-loud。只读模式(--dry-run / --smoke)不抢锁。cutover 自有的 CUTOVER_LOCK 是
# 远端状态机锁,与本地这把互斥锁正交,两把都要。
# 测试 harness 可 source 本文件复用真实编排函数，但必须在任何锁/dispatch 前退出。
if [[ "${V5_DEPLOY_SOURCE_ONLY:-0}" == 1 ]]; then
  if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; else exit 0; fi
fi

deploy_v5_main
