#!/usr/bin/env bash
# deploy-v5-selfhost.sh — 把 V5 商业版独立部署到本机自用。
#
# 本机即目标机(不走 SSH),与 kl-mirror 生产实例零耦合:
#   - 源码树   /opt/openclaude/openclaude-v5-selfhost (本 worktree,就地使用)
#   - HOME     /root/.openclaude-v5-selfhost
#   - env      /etc/openclaude/commercial-v5-selfhost.env
#   - 端口     master 127.0.0.1:18790 / egress 172.31.0.1:18892
#   - systemd  openclaude-v5-selfhost.service + -egress + -hostnet + -ccb-proxy + -sshgate
#   - PG       openclaude_v5_selfhost / role oc_v5_selfhost
#   - Redis    redis://127.0.0.1:6379/3
#
# 红线:绝不 touch 个人版 openclaude.service / 18789 / openclaude_personal_sessions /
#       Redis db0,也不写生产 commercial-v5.env 或 /opt/openclaude/openclaude-v5。
#
# 用法:
#   scripts/deploy-v5-selfhost.sh --preflight
#   scripts/deploy-v5-selfhost.sh --bootstrap [--force-env]   # 仅首次安装;已有 live 请用 --deploy
#   scripts/deploy-v5-selfhost.sh --deploy
#   scripts/deploy-v5-selfhost.sh --deploy --allow-dirty --platform-from-head
#   scripts/deploy-v5-selfhost.sh --build-master-only [--force-npm-ci]
#   scripts/deploy-v5-selfhost.sh --cutover [--release=/abs/rel-*] [--dry-run]
#   scripts/deploy-v5-selfhost.sh --smoke
#   scripts/deploy-v5-selfhost.sh --status
#   scripts/deploy-v5-selfhost.sh --bootstrap --dry-run
#
# --deploy = 构建不可变 master release + 容器制品,再走与 --cutover 同一套
# 翻转状态机(统一补偿 / 两级回滚 / phase-aware survivor / 候选内 snapshot unit)。
# 不要另写一套并行翻转逻辑。--cutover 仍是「已有 rel-*、只翻转」的手动逃生入口。
#
# 脏工作树三面语义(2026-08-18 根治后):
#   master live     : 永远 git archive HEAD,脏文件不会进线上进程
#   runtime-release : 永远 git archive HEAD,给 agent 容器 bind
#   platform bundle : 默认拷工作树(可能带脏);--platform-from-head 则 archive
# 默认仍拒脏,避免 platform 半成品进全员容器。别人的未提交文件挡路时:
#   --allow-dirty --platform-from-head  (master/runtime/platform 三面都干净)
#
# bootstrap 之后的一次性配套(各自幂等,详见脚本内注释):
#   scripts/selfhost-setup-host-access.sh --uid <admin_uid> --apply   宿主 SSH 通道
#   scripts/selfhost-import-personal-assets.sh --uid <admin_uid> --apply  个人版 skill/memory
#   systemctl enable --now cloudflared-v5-selfhost.service            公网入口(按需)
#   scripts/selfhost-sync-tunnel-url.sh --apply                       同步 COMMERCIAL_BASE_URL
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"; export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$(pwd -P)"
# shellcheck source=scripts/lib/assert-flavor.sh
source "$SCRIPT_DIR/lib/assert-flavor.sh"
if [[ "${1:-}" == "--mint-flavor-manifest" ]]; then
  dest="${2:?usage: --mint-flavor-manifest DIR [flavor] [commit]}"
  flavor="${3:-selfhost}"
  commit="${4:-$(git -c safe.directory='*' -C "$REPO_ROOT" rev-parse HEAD)}"
  write_flavor_manifest "$dest" "$flavor" "$commit"
  exit $?
fi

INSTANCE_ID="v5-selfhost-sg"
V5_HOME="/root/.openclaude-v5-selfhost"
V5_ENV="/etc/openclaude/commercial-v5-selfhost.env"
V5_UNIT="openclaude-v5-selfhost.service"
V5_EGRESS_UNIT="openclaude-v5-selfhost-egress.service"
# 蓝绿双槽 egress(2026-09-05):模板 unit + 每槽私有健康口。legacy 单 unit 仅作
# break-glass / 旧 release 回滚目标保留。
V5_EGRESS_SLOT_SOCKET_TPL="openclaude-v5-selfhost-egress@.socket"
V5_EGRESS_SLOT_SERVICE_TPL="openclaude-v5-selfhost-egress@.service"
V5_EGRESS_SYSCTL_FILE="99-openclaude-v5-selfhost-egress.sysctl.conf"
V5_EGRESS_SLOT_A_PORT="18898"
V5_EGRESS_SLOT_B_PORT="18899"
V5_HOSTNET_UNIT="openclaude-v5-selfhost-hostnet.service"
V5_CCB_PROXY_UNIT="openclaude-v5-selfhost-ccb-proxy.service"
V5_SSHGATE_UNIT="openclaude-v5-selfhost-sshgate.service"
V5_TUNNEL_UNIT="cloudflared-v5-selfhost.service"
V5_PORT="18790"
V5_EGRESS_BIND="172.31.0.1"
V5_EGRESS_PORT="18892"
V5_CONTROL_BIND="127.0.0.1"
V5_CONTROL_PORT="18894"
V5_BASELINE_PORT="18893"
PG_DB="openclaude_v5_selfhost"
PG_ROLE="oc_v5_selfhost"
# catalog mutation 专用低权角色。必须与 PG_ROLE 不同名,否则 master 开 model authority 拒启。
CATALOG_ADMIN_ROLE="${PG_ROLE}_catalog_admin"
# model-authority cutover evidence is deliberately written under a distinct
# NOLOGIN deploy role. The catalog admin role is read-only on deploy_state.
MODEL_AUTHORITY_DEPLOY_ROLE="${PG_ROLE}_model_deploy"
REDIS_URL="redis://127.0.0.1:6379/3"
# Runtime image pin (OCV5-904: loaded from deploy/v5/runtime-image-pin.json via v5-selfhost-train-guards.sh; fallback default).
RUNTIME_IMAGE="openclaude/openclaude-runtime:v5-cli-cc2332-codex01720-grok1092-cur1122-zcode3153-agy1518-chrome-octave-z3-slim"
SECRETS_ENV="/etc/openclaude/secrets.env"
PERSONAL_UNIT="openclaude.service"
PERSONAL_PORT="18789"
SETUP_HOST_NET="$REPO_ROOT/packages/commercial/scripts/setup-host-net.sh"
UNIT_DIR="$REPO_ROOT/deploy/v5-selfhost"
EXCLUDES="$REPO_ROOT/packages/commercial/agent-sandbox/runtime-src-excludes.txt"
SEED_CLI="$REPO_ROOT/packages/commercial/agent-sandbox/platform-runtime/entrypoint/validatePlatformSeedCli.ts"
PLATFORM_SRC="$REPO_ROOT/packages/commercial/agent-sandbox/platform-runtime"

export OC_HOTCFG_PLATFORM_ROOT="${OC_HOTCFG_PLATFORM_ROOT:-/var/lib/openclaude-v5-selfhost/platform}"
export OC_HOTCFG_RELEASES_ROOT="${OC_HOTCFG_RELEASES_ROOT:-/var/lib/openclaude-v5-selfhost/runtime-releases}"
export OC_HOTCFG_ENV_FILE="$V5_ENV"
export OC_HOTCFG_HISTORY="${OC_HOTCFG_HISTORY:-/etc/openclaude/runtime-tuple-selfhost.history}"
export OC_BUN_BIN="${OC_BUN_BIN:-$(command -v bun || echo /usr/local/bin/bun)}"

RUNTIME_LIB="$SCRIPT_DIR/v5-runtime-release-lib.sh"
# shellcheck source=scripts/v5-runtime-release-lib.sh
# shellcheck disable=SC1091
source "$RUNTIME_LIB"
# Explicit per-train policy; legacy invocations keep the original default.
source "$SCRIPT_DIR/lib/v5-selfhost-release-policy.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-host-memory.sh"
MASTER_RELEASE_LIB="$SCRIPT_DIR/v5-selfhost-master-release-lib.sh"

DRY=0
FORCE_ENV=0
ALLOW_DIRTY=0; ALLOW_INFLIGHT=0
PLATFORM_FROM_HEAD=0
FORCE_NPM_CI=0
MODE=""
CUTOVER_RELEASE=""
DEPLOY_BUILT_RELEASE=""
# Internal invocation provenance; never inherit an expected source from the environment.
DEPLOY_BUILT_SOURCE_COMMIT=""
CUTOVER_JOINT=0
CUTOVER_TUPLE_BUNDLE=""
# OCV5-534 --rollback 的已验证身份只由 cmd_rollback 设置;绝不从环境继承(否则 --cutover 可伪造回退身份绕过 HEAD 校验与迁移门)。
CUTOVER_ROLLBACK=0
ROLLBACK_SHA=""
ROLLBACK_FROM=""
ROLLBACK_ORIG_PREV=""
# Lease Center(OCV5-131):worker 发车传 --lease-train/--target-sha;人工直跑登记 manual train。
LEASE_TRAIN_ID=""
LEASE_TARGET_SHA=""
# OCV5-957: Fast / Full 双车道参数（--lane=auto|fast|full 或 OC_V5_SELFHOST_LANE）。
SELFHOST_LANE_ARG=""
SELFHOST_EFFECTIVE_LANE=""
# Internal same-process CI-green provenance (set only by v5_selfhost_verify_ci_green); never inherit from env.
OC_V5_CI_GREEN_SHA=""
RELEASE_POLICY_RESUME=0
RELEASE_POLICY_SAMPLER_RESTORE=0
LEASE_LIB="$SCRIPT_DIR/v5-lease-lib.sh"
# Incident trailer 发布前快检(fail-closed;禁止环境变量跳过,紧急豁免仅限宿主 root break-glass 文件)。
FIX_TRAILER_GATE="$SCRIPT_DIR/check-v5-fix-trailers.sh"
# OCV5-418 门禁失败策略(个人版):rollback(默认)|stay,优先级 env > 策略文件。
SELFHOST_POLICY_FILE="${OC_V5_SELFHOST_POLICY_FILE:-/etc/openclaude/selfhost-deploy-policy.env}"
V5_WATCH_MAINT="${V5_WATCH_MAINT:-/run/openclaude-v5-selfhost/planned-maintenance}"
CUTOVER_GATE_FAILED=""
CUTOVER_LAST_FAIL=""
CUTOVER_KEPT_FAILED_REL=""
CUTOVER_RECOVERY_REQUIRED=0

# 本实例专属发布锁(禁止复用商业版生产锁或 /run/lock;root 专属 /run 目录)。
SELFHOST_DEPLOY_LOCK_DIR="/run/openclaude-v5-selfhost"
SELFHOST_DEPLOY_LOCK="${OC_V5_SELFHOST_DEPLOY_LOCK:-${SELFHOST_DEPLOY_LOCK_DIR}/deploy.lock}"
SELFHOST_DEPLOY_LOCK_WAIT="${OC_V5_SELFHOST_DEPLOY_LOCK_WAIT:-2400}"
SELFHOST_DEPLOY_LOCK_POLL="${OC_V5_SELFHOST_DEPLOY_LOCK_POLL:-15}"
# PG 备份(OCV5-600)持锁等待上限。
SELFHOST_DEPLOY_LOCK_BACKUP_WAIT="${OC_V5_SELFHOST_DEPLOY_LOCK_BACKUP_WAIT:-14400}"
SELFHOST_DEPLOY_LOCK_HOLDER=""
SELFHOST_DEPLOY_LOCK_HOLDER_OWNED=0
PLATFORM_ARCHIVE_TMP=""

die() {
  echo "✗ $*" >&2
  exit 1
}

# shellcheck disable=SC1091
source "$MASTER_RELEASE_LIB"
# OCV5-957: 默认开启双槽优雅排空与旧槽 5 分钟热备（可通过环境变量显式覆盖，如 SELFHOST_GRACEFUL_DRAIN=0）。
export SELFHOST_GRACEFUL_DRAIN="${SELFHOST_GRACEFUL_DRAIN:-1}"
export SELFHOST_GRACEFUL_DRAIN_MAX_SEC="${SELFHOST_GRACEFUL_DRAIN_MAX_SEC:-600}"
export SELFHOST_OLD_SLOT_WARM_SEC="${SELFHOST_OLD_SLOT_WARM_SEC:-300}"
source "$SCRIPT_DIR/v5-selfhost-dual-slot-lib.sh"       # OCV5-854: dual-slot master + tiered idle gate
source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh"    # OCV5-855: blue-green remote-relay
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-prewarm.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-runtime-build.sh"
# shellcheck source=lib/v5-selfhost-env.sh
source "$SCRIPT_DIR/lib/v5-selfhost-env.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-cc5-activation.sh"
# shellcheck source=lib/v5-selfhost-rollback.sh
source "$SCRIPT_DIR/lib/v5-selfhost-rollback.sh"
# shellcheck source=lib/v5-selfhost-train-summary.sh
source "$SCRIPT_DIR/lib/v5-selfhost-train-summary.sh"   # OCV5-539: <trainId>.summary.json, record only
source "$SCRIPT_DIR/lib/v5-selfhost-workspace-links.sh"  # OCV5-549: ws_links_ensure
source "$SCRIPT_DIR/lib/v5-selfhost-prepare.sh"       # P4: lock-free prepare, locked flip
source "$SCRIPT_DIR/lib/v5-selfhost-backup-lock.sh"     # OCV5-600: selfhost_backup_lock_holder
source "$SCRIPT_DIR/lib/v5-selfhost-lane-policy.sh"     # OCV5-957: Fast / Full dual-lane policy
source "$SCRIPT_DIR/lib/v5-selfhost-train-guards.sh"    # OCV5-904: pin/governor/ci-green/retention-rollback
v5_selfhost_wrap_ci_green_for_fast_lane
# P0-Web 前端热切换(OCV5-489):overlay 指针根 + 纯函数库 + --p0-web* 编排。
WEB_OVERLAY_ROOT="${OC_V5_WEB_OVERLAY_ROOT:-/var/lib/openclaude-v5-selfhost/web-overlay}"
# shellcheck source=scripts/v5-web-overlay-lib.sh
source "$SCRIPT_DIR/v5-web-overlay-lib.sh"
# shellcheck source=scripts/v5-selfhost-p0-web-lib.sh
source "$SCRIPT_DIR/v5-selfhost-p0-web-lib.sh"
# /assets 资产池(OCV5-633):spa 模式未命中 webRoot 时回落 <pool>/assets。
WEB_ASSETS_POOL="${OC_V5_WEB_ASSETS_POOL:-/opt/openclaude/openclaude-v5-selfhost-assets}"
# shellcheck source=scripts/v5-web-assets-pool-lib.sh
source "$SCRIPT_DIR/v5-web-assets-pool-lib.sh"
BOOT_SCRIPT_DIR="${BOOT_SCRIPT_DIR:-${BREAKGLASS_ROOT}/boot}"
# 看护 timer 执行的是这个安装目录里的 watch.sh,不是 release(OCV5-404)。
V5_WATCH_DIR="${V5_WATCH_DIR:-/opt/openclaude/v5-selfhost-watch}"
V5_WATCH_RUN_STATUS="${V5_WATCH_RUN_STATUS:-/run/openclaude-v5-selfhost/watch-status}"

log() { echo "$*"; }

run() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] $*"
    return 0
  fi
  # shellcheck disable=SC2294
  eval "$@"
}

own_instance_present() {
  [[ -f "$V5_ENV" ]] || systemctl cat "$V5_UNIT" >/dev/null 2>&1
}

# The async wait lets signal traps run immediately. Drain prewarm before
# recording the first failure or releasing this invocation's resources.
USER_CONTRACT_PREWARM_PID=""
user_contract_prewarm_cleanup() {
  local pid="${USER_CONTRACT_PREWARM_PID:-}"
  [[ -n "$pid" ]] || return 0
  python3 "$SCRIPT_DIR/lib/v5-selfhost-prewarm-process.py" --stop "$pid" "$BASHPID"
  wait "$pid" 2>/dev/null || :
  USER_CONTRACT_PREWARM_PID=""
}

user_contract_prewarm() {
  local rc=0 parent_pid="$BASHPID" entry="${1:-$SCRIPT_DIR/v5-user-contract-prewarm.mjs}" models="${2:-}"
  local -a command=(node "$entry")
  if [[ -n "$models" ]]; then command=(env "V5_CONTRACT_MODELS=$models" node "$entry"); fi
  python3 "$SCRIPT_DIR/lib/v5-selfhost-prewarm-process.py" "$parent_pid" \
    "${command[@]}" &
  USER_CONTRACT_PREWARM_PID=$!
  wait "$USER_CONTRACT_PREWARM_PID" || rc=$?
  USER_CONTRACT_PREWARM_PID=""
  return "$rc"
}

cleanup_selfhost_deploy() {
  local exit_rc=$?
  trap '' HUP INT TERM
  if declare -F user_contract_prewarm_cleanup >/dev/null 2>&1; then
    user_contract_prewarm_cleanup
  fi
  if declare -F selfhost_turn_collect >/dev/null 2>&1; then selfhost_turn_collect || :; fi
  if [[ "${MODE:-}" == prewarm-artifacts ]]; then
    prewarm_cleanup_invocation "$exit_rc" || :
    return "$exit_rc"
  fi
  # P3: no lease/train release or staging cleanup while our C/D workers still run.
  reap_master_build_jobs
  tsum_finish "$exit_rc" 2>/dev/null || :
  # Owner loss forbids successor state/holder writes from this invocation.
  [[ "$exit_rc" == 86 ]] && return 86
  if release_policy_enabled && ! release_policy_require_owner; then
    trap - EXIT
    exit 86
  fi
  # Explicit sampler recovery keeps the existing application intent/phase intact.
  # It must not resolve preparation-abort or restore an application pointer.
  if [[ "$exit_rc" != 0 && "${RELEASE_POLICY_SAMPLER_RESTORE:-0}" != 1 ]]; then release_policy_abort_unexposed || true; fi
  if [[ "$exit_rc" != 0 && "${RELEASE_POLICY_SAMPLER_RESTORE:-0}" != 1 ]] && declare -F rollback_restore_prev_if_unchanged >/dev/null 2>&1; then
    rollback_restore_prev_if_unchanged || true
  fi
  # 后台 runtime release 先收尾再释放锁/train;split prepare 子进程继承 artifact fd 9。
  if declare -F reap_runtime_release_bg >/dev/null 2>&1; then reap_runtime_release_bg || true; fi
  master_gate_load_budget_stop
  # 函数定义在后面;参数校验阶段的 die 也会进这里,此时函数尚不存在。
  if declare -F lease_train_on_exit >/dev/null 2>&1; then lease_train_on_exit "$exit_rc" || true; fi
  if [[ -n "${PLATFORM_ARCHIVE_TMP:-}" && -d "$PLATFORM_ARCHIVE_TMP" ]]; then
    rm -rf "$PLATFORM_ARCHIVE_TMP"
    PLATFORM_ARCHIVE_TMP=""
  fi
  cleanup_master_staging
  cleanup_cutover_unit_snap
  p0web_cleanup_build || true
  if [[ "${SELFHOST_DEPLOY_LOCK_HOLDER_OWNED:-0}" == 1 && -n "${SELFHOST_DEPLOY_LOCK_HOLDER:-}" ]]; then
    rm -f "$SELFHOST_DEPLOY_LOCK_HOLDER"
    SELFHOST_DEPLOY_LOCK_HOLDER_OWNED=0
  fi
}
trap cleanup_selfhost_deploy EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

selfhost_lock_holder_info() {
  local lock="$1" holder_path holder pids
  holder_path="${lock}.holder"
  holder=""
  # 读 holder 也不跟随符号链接:存在即 -L 则当未知,避免把链接目标内容当持锁者。
  if [[ -L "$holder_path" ]]; then
    holder="拒绝读取(holder 是符号链接)"
  elif [[ -f "$holder_path" ]]; then
    holder="$(cat "$holder_path" 2>/dev/null || true)"
  fi
  pids="$(fuser "$lock" 2>/dev/null | tr -s '[:space:]' ' ' | sed 's/^ //;s/ $//' || true)"
  printf 'holder=%s fuser_pids=%s' "${holder:-未知}" "${pids:-?}"
}

# O_NOFOLLOW 打开/创建锁与 holder。环境变量覆盖的路径也走这里,不因来源跳过。
# python 用 O_NOFOLLOW|O_DIRECTORY 打开目录、O_NOFOLLOW 打开文件,避免跟随符号链接截断目标。
selfhost_lock_py() {
  command -v python3 >/dev/null 2>&1 || die "缺少 python3(锁文件必须以 O_NOFOLLOW 打开)。补救: 安装 python3。"
  python3 - "$@" <<'PY'
import errno
import os
import stat
import sys


def die(msg):
    sys.stderr.write("✗ " + msg + "\n")
    sys.exit(1)


def world_writable(st):
    return bool(st.st_mode & stat.S_IWOTH)


def open_dir_nofollow(path):
    try:
        return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as e:
        if e.errno == errno.ELOOP:
            die("路径是符号链接,拒绝: %s。补救: 锁目录必须是普通目录,不能是链接。" % path)
        if e.errno == errno.ENOTDIR:
            die("路径不是目录,拒绝: %s" % path)
        if e.errno == errno.ENOENT:
            die("路径不存在: %s" % path)
        die("无法打开目录 %s: %s" % (path, e))


def validate_dir_fd(fd, path, tighten=False):
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode):
        die("不是目录: %s" % path)
    if st.st_uid != 0:
        die("目录 owner 不是 root: %s (uid=%s)。补救: 锁必须放在 root 所有的目录里。" % (path, st.st_uid))
    if world_writable(st):
        die(
            "目录世界可写,拒绝: %s (mode=%04o)。补救: 不要把锁放到 /tmp 或 /run/lock;默认用 /run/openclaude-v5-selfhost。"
            % (path, st.st_mode & 0o7777)
        )
    if tighten:
        os.fchmod(fd, 0o700)
        st = os.fstat(fd)
        if st.st_uid != 0 or world_writable(st) or (st.st_mode & 0o077):
            die("无法将锁目录收紧为 0700: %s" % path)


def prepare(lock_path, canon_dir):
    if not lock_path.startswith("/") or lock_path != os.path.normpath(lock_path):
        die("锁路径必须是规范化的绝对路径: %s" % lock_path)
    if lock_path.endswith("/"):
        die("锁路径不能是目录: %s" % lock_path)
    parent = os.path.dirname(lock_path)
    if parent in ("/", ""):
        die("拒绝把锁文件放在 / 下: %s" % lock_path)
    gp = os.path.dirname(parent)

    # 先校验祖父目录:必须已存在、不是符号链接、root 所有、非世界可写。
    # 不在世界可写目录里 mkdir,否则非特权用户可抢先建同名条目。
    gp_fd = open_dir_nofollow(gp)
    try:
        validate_dir_fd(gp_fd, gp, tighten=False)
    finally:
        os.close(gp_fd)

    # os.mkdir 不跟随最后一级符号链接:若该名已是链接则 EEXIST,随后 O_NOFOLLOW 打开会 ELOOP。
    try:
        os.mkdir(parent, 0o700)
    except FileExistsError:
        pass
    except OSError as e:
        die("无法创建锁目录 %s: %s" % (parent, e))

    pfd = open_dir_nofollow(parent)
    try:
        validate_dir_fd(pfd, parent, tighten=(parent == canon_dir))
    finally:
        os.close(pfd)

    flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError as e:
        if e.errno == errno.ELOOP:
            die("锁路径是符号链接,拒绝: %s。补救: 删除该链接;锁必须是普通文件。" % lock_path)
        if e.errno == errno.EISDIR:
            die("锁路径是目录,拒绝: %s" % lock_path)
        die("无法打开锁文件 %s: %s" % (lock_path, e))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            die("锁路径不是普通文件,拒绝: %s" % lock_path)
        if st.st_uid != 0:
            die("锁文件 owner 不是 root: %s (uid=%s)。补救: 删除该文件,让脚本以 root 重建。" % (lock_path, st.st_uid))
        os.fchmod(fd, 0o600)
    finally:
        os.close(fd)


def write_holder(path, data):
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    try:
        fd = os.open(path, flags, 0o600)
    except OSError as e:
        if e.errno == errno.ELOOP:
            die("holder 路径是符号链接,拒绝: %s。补救: 删除该链接后再发布。" % path)
        die("无法写入 holder %s: %s" % (path, e))
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            die("holder 不是普通文件,拒绝: %s" % path)
        if st.st_uid != 0:
            die("holder owner 不是 root: %s (uid=%s)" % (path, st.st_uid))
        os.fchmod(fd, 0o600)
        payload = data.encode("utf-8")
        written = 0
        while written < len(payload):
            n = os.write(fd, payload[written:])
            if n <= 0:
                die("写入 holder 不完整: %s" % path)
            written += n
    finally:
        os.close(fd)


cmd = sys.argv[1]
if cmd == "prepare":
    prepare(sys.argv[2], sys.argv[3])
elif cmd == "write-holder":
    write_holder(sys.argv[2], sys.argv[3])
else:
    die("内部错误:未知 lock helper 命令 %s" % cmd)
PY
}

# /proc/<pid>/stat 第 22 字段(starttime)。必须读持锁的 deploy 进程本身($$):
# 以前在 python3 -c 里读 os.getpid(),拿到的是 python 子进程,看护比对永远不匹配,
# 发布锁豁免从未生效(OCV5-418)。comm 可含空格/括号,从最后一个 ) 往后数。
proc_starttime_of() { # <pid>
  python3 -c 'import sys
t=open("/proc/%d/stat"%int(sys.argv[1])).read(); print(t[t.rfind(")")+2:].split()[19])' "$1"
}

# fd 8 排他 flock:进程退出/被杀时内核释放,不手删锁文件。
# OC_V5_SELFHOST_DEPLOY_LOCK_HELD=1 表示本进程链已持锁(内层跳过,防将来 $0 自调用把自己锁死)。
acquire_selfhost_deploy_lock() {
  local lock wait_s interval waited info holder_line starttime backup_waited backup_info backup_wait
  if [[ "${OC_V5_SELFHOST_DEPLOY_LOCK_HELD:-}" == 1 ]]; then
    release_policy_mutation_barrier || exit "$?"
    log "  ↻ 本进程链已持 selfhost 发布锁,跳过加锁(可重入)"
    return 0
  fi
  command -v flock >/dev/null 2>&1 || die "缺少 flock。补救: 安装 util-linux。"
  lock="$SELFHOST_DEPLOY_LOCK"
  wait_s="$SELFHOST_DEPLOY_LOCK_WAIT"
  interval="$SELFHOST_DEPLOY_LOCK_POLL"
  # 十进制、无前导零:bash 算术把 08 当八进制并报错,比较恒假就会永远等(Codex r2)。
  [[ "$wait_s" =~ ^(0|[1-9][0-9]*)$ ]] || die "OC_V5_SELFHOST_DEPLOY_LOCK_WAIT 必须是非负整数秒(当前=$wait_s)"
  [[ "$interval" =~ ^[1-9][0-9]*$ ]] || die "OC_V5_SELFHOST_DEPLOY_LOCK_POLL 必须是正整数秒(当前=$interval)"
  # 非法值会让下面的算术比较恒假,备份持锁时就永远等下去(Codex r1)。
  backup_wait="${SELFHOST_DEPLOY_LOCK_BACKUP_WAIT:-14400}"
  [[ "$backup_wait" =~ ^(0|[1-9][0-9]*)$ ]] \
    || die "OC_V5_SELFHOST_DEPLOY_LOCK_BACKUP_WAIT 必须是非负整数秒(当前=$backup_wait)"
  if (( interval > wait_s && wait_s > 0 )); then
    interval="$wait_s"
  fi
  # 默认路径与 OC_V5_SELFHOST_DEPLOY_LOCK 覆盖都走同一套校验,不跳过。
  selfhost_lock_py prepare "$lock" "$SELFHOST_DEPLOY_LOCK_DIR"
  # bash 再 lstat 一次:python 关 fd 到 exec 之间若被换成链接则中止(0700 目录下仅 root 能换)。
  [[ -L "$lock" ]] && die "锁路径是符号链接,拒绝: $lock"
  [[ -f "$lock" ]] || die "锁路径不是普通文件,拒绝: $lock"
  # <> 不截断已有内容;锁文件本身不承载业务数据,避免 exec 8> 跟随链接截断目标。
  exec 8<>"$lock" || die "无法打开锁文件 $lock"
  if ! flock -n 8; then
    waited=0
    backup_waited=0
    while ! flock -n 8; do
      # 备份占锁:排队等它结束,不计入 wait_s,也不当成超时失败(OCV5-600)。
      if backup_info="$(selfhost_backup_lock_holder "$lock")"; then
        if (( backup_waited >= backup_wait )); then
          echo "✗ 个人版 PG 备份占锁中,已排队 ${backup_waited}s 仍未结束(上限 ${backup_wait}s)。锁=$lock 备份=$backup_info
补救: systemctl status openclaude-v5-selfhost-pg-backup-full.service / openclaude-v5-selfhost-pg-backup.service;备份结束后重发。" >&2
          exit 1
        fi
        if (( backup_waited % 300 == 0 )); then
          log "⏳ 个人版 PG 备份占锁中($backup_info),列车排队等它结束: 已等 ${backup_waited}s / ${backup_wait}s(不计入 ${wait_s}s 超时)"
        fi
        sleep "$interval"
        backup_waited=$((backup_waited + interval))
        continue
      fi
      if (( waited >= wait_s )); then
        info="$(selfhost_lock_holder_info "$lock")"
        echo "✗ 等待 selfhost 发布锁超时(${wait_s}s)。锁=$lock $info
补救: 等对方 --deploy/--bootstrap 结束;若持锁 pid 已死仍超时,查 fuser $lock。不要复用商业版 /var/lock/oc-v5-deploy.lock。" >&2
        exit 1
      fi
      info="$(selfhost_lock_holder_info "$lock")"
      log "⏳ 排队等 selfhost 发布锁: $info 已等 ${waited}s / ${wait_s}s"
      sleep "$interval"
      waited=$((waited + interval))
    done
  fi
  release_policy_mutation_barrier || exit "$?"
  SELFHOST_DEPLOY_LOCK_HOLDER="${lock}.holder"
  starttime="$(proc_starttime_of "$$")" \
    || die "无法读取 /proc/$$/stat starttime(看护靠它防 PID reuse)"
  [[ "$starttime" =~ ^[0-9]+$ ]] || die "starttime 非法: $starttime"
  holder_line="$(printf 'pid=%s user=%s tree=%s started=%s starttime=%s\n' \
    "$$" "$(id -un 2>/dev/null || echo ?)" "${REPO_ROOT:-?}" "$(date -Is)" "$starttime")"
  selfhost_lock_py write-holder "$SELFHOST_DEPLOY_LOCK_HOLDER" "$holder_line"
  SELFHOST_DEPLOY_LOCK_HOLDER_OWNED=1
  export OC_V5_SELFHOST_DEPLOY_LOCK_HELD=1
  log "  ✓ 已取得 selfhost 发布锁 $lock pid=$$"
}

# --status/--smoke/--preflight 与 --dry-run 只读/轻量,不加锁,避免被发布堵住。
# --build-master-only / --cutover 持锁,避免与别人的 --deploy 撞车。
maybe_acquire_selfhost_deploy_lock() {
  case "$MODE" in
    deploy|bootstrap|build-master-only|cutover|rollback)
      [[ "$DRY" == 1 ]] && return 0
      if [[ "$MODE" == deploy && "$PLATFORM_FROM_HEAD" == 1 && "$RELEASE_POLICY_RESUME" == 0 ]]; then
        return 0  # prepare first; selfhost_prepared_enter_flip owns the deploy lock later
      fi
      acquire_selfhost_deploy_lock
      # Sampler-only recovery needs the same official lock/fencing, but never
      # stops artifact prewarm or enters application preparation.
      [[ "${RELEASE_POLICY_SAMPLER_RESTORE:-0}" == 1 ]] && return 0
      prewarm_quiesce "$SELFHOST_DEPLOY_LOCK" || die "预热未停净,拒绝发布"
      case "$MODE" in deploy|bootstrap|build-master-only) selfhost_prepare_lock ;; esac
      ;;
  esac
}
usage() { selfhost_deploy_usage; }
while [[ $# -gt 0 ]]; do
  arg="$1"
  case "$arg" in
    --dry-run) DRY=1; shift ;;
    --force-env) FORCE_ENV=1; shift ;;
    --allow-inflight) ALLOW_INFLIGHT=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --platform-from-head) PLATFORM_FROM_HEAD=1; shift ;;
    --force-npm-ci) FORCE_NPM_CI=1; shift ;;
    --release=*) CUTOVER_RELEASE="${arg#--release=}"; shift ;;
    --lane=*) SELFHOST_LANE_ARG="${arg#--lane=}"; shift ;;
    --lane)
      [[ $# -ge 2 && -n "${2:-}" && "${2:-}" != --* ]] || die "--lane 需要值 (auto|fast|full)"
      SELFHOST_LANE_ARG="$2"; shift 2 ;;
    --resume-release-policy) RELEASE_POLICY_RESUME=1; shift ;;
    --restore-host-memory) RELEASE_POLICY_SAMPLER_RESTORE=1; shift ;;
    --lease-train=*) LEASE_TRAIN_ID="${arg#--lease-train=}"; shift ;;
    --target-sha=*) LEASE_TARGET_SHA="${arg#--target-sha=}"; shift ;;
    --preflight|--bootstrap|--deploy|--prepare|--smoke|--status|--build-master-only|--prewarm-artifacts|--cutover|--rollback|--p0-web|--p0-web-revert|--p0-web-status)
      [[ -z "$MODE" ]] || die "只能指定一个主模式(已有 --$MODE,又收到 $arg)"
      MODE="${arg#--}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "$SELFHOST_LANE_ARG" ]]; then
  SELFHOST_LANE_ARG="$(selfhost_lane_normalize "$SELFHOST_LANE_ARG")" || exit 2
fi

[[ -n "$MODE" ]] || { usage >&2; exit 2; }
if [[ "$RELEASE_POLICY_RESUME" == 1 ]]; then
  [[ "$MODE" == deploy && -n "$LEASE_TRAIN_ID" && -n "$LEASE_TARGET_SHA" && "$DRY" != 1 ]] \
    || die "--resume-release-policy requires --deploy --lease-train=<original> --target-sha=<original>; no dry-run"
fi
if [[ "$RELEASE_POLICY_SAMPLER_RESTORE" == 1 ]]; then
  [[ "$RELEASE_POLICY_RESUME" == 1 ]] \
    || die "--restore-host-memory requires --resume-release-policy and its original train/SHA; no snapshot path"
fi
[[ "$FORCE_ENV" == 1 && "$MODE" != "bootstrap" ]] && die "--force-env 只能与 --bootstrap 同用"
[[ "$ALLOW_DIRTY" == 1 && "$MODE" != "deploy" ]] && die "--allow-dirty 只能与 --deploy 同用"
[[ "$PLATFORM_FROM_HEAD" == 1 && "$MODE" != "deploy" && "$MODE" != "bootstrap" ]] \
  && die "--platform-from-head 只能与 --deploy 或 --bootstrap 同用"
[[ "$FORCE_NPM_CI" == 1 && "$MODE" != "build-master-only" && "$MODE" != "deploy" ]] \
  && die "--force-npm-ci 只能与 --build-master-only 或 --deploy 同用"
[[ -n "$CUTOVER_RELEASE" && "$MODE" != "cutover" ]] \
  && die "--release= 只能与 --cutover 同用"
[[ -n "$LEASE_TRAIN_ID" && "$MODE" != "deploy" ]] \
  && die "--lease-train= 只能与 --deploy 同用"
[[ -n "$LEASE_TARGET_SHA" && "$MODE" != "deploy" && "$MODE" != "prepare" && "$MODE" != "p0-web" && "$MODE" != "prewarm-artifacts" ]] \
  && die "--target-sha= 只能与 --deploy/--prepare/--p0-web/--prewarm-artifacts 同用"
[[ "$DRY" == 1 && "$MODE" == p0-web* ]] && die "--p0-web* 没有 dry-run(构建在锁外、切换可秒级回退)"
[[ -n "$LEASE_TRAIN_ID" && -z "$LEASE_TARGET_SHA" ]] && die "--lease-train= 必须同时给 --target-sha="
[[ -z "$LEASE_TARGET_SHA" || "$LEASE_TARGET_SHA" =~ ^[0-9a-f]{40}$ ]] || die "--target-sha= 必须是 40 位 sha"
[[ -f "$MASTER_RELEASE_LIB" ]] || die "缺 master release lib: $MASTER_RELEASE_LIB"

# 锁自测钩子:只加锁再 sleep,不碰发布路径。给并发/超时验证用,生产勿设。
if [[ -n "${OC_V5_SELFHOST_LOCK_SELFTEST_SLEEP:-}" ]]; then
  [[ "$OC_V5_SELFHOST_LOCK_SELFTEST_SLEEP" =~ ^[0-9]+$ ]] \
    || die "OC_V5_SELFHOST_LOCK_SELFTEST_SLEEP 必须是非负整数秒"
  acquire_selfhost_deploy_lock
  log "selftest: 持锁 pid=$$ sleep=${OC_V5_SELFHOST_LOCK_SELFTEST_SLEEP}s lock=$SELFHOST_DEPLOY_LOCK"
  sleep "$OC_V5_SELFHOST_LOCK_SELFTEST_SLEEP"
  log "selftest: sleep 结束,进程退出后内核释放锁"
  exit 0
fi

[[ "$REPO_ROOT" == /opt/openclaude/openclaude-v5-selfhost ]] \
  || die "必须在 /opt/openclaude/openclaude-v5-selfhost 内执行(当前 REPO_ROOT=$REPO_ROOT)。补救: cd 到该 worktree 再跑。"

# Only forward operations consume the enrolled checkout. Emergency rollback
# must remain possible even if the local cursor is unavailable.
case "$MODE" in
  deploy|prepare|build-master-only|cutover|p0-web)
    v5_selfhost_bind_cursor || die "个人发布游标与单主干绑定不一致，拒绝正向发布" ;;
esac

if [[ "$DRY" != 1 ]]; then
  case "$MODE" in
    deploy|prepare|bootstrap|build-master-only|cutover|rollback|p0-web|p0-web-revert)
      if [[ "$RELEASE_POLICY_RESUME" != 1 && ! ( "$MODE" == rollback && "${OC_V5_RETENTION_INTERNAL_ROLLBACK:-0}" == 1 && "${OC_V5_SELFHOST_DEPLOY_LOCK_HELD:-0}" == 1 ) ]]; then
        release_policy_context_present && { log "unresolved release-policy context blocks mutation"; exit 79; }
      fi ;;
  esac
fi
maybe_acquire_selfhost_deploy_lock

# shellcheck source=scripts/lib/deploy-selfhost/01-preflight-and-bootstrap.sh
source "$SCRIPT_DIR/lib/deploy-selfhost/01-preflight-and-bootstrap.sh"

read_env_db_url() {
  [[ -f "$V5_ENV" ]] || die "缺 env 文件 $V5_ENV。补救: 先 --bootstrap。"
  grep -E '^DATABASE_URL=' "$V5_ENV" | tail -n1 | cut -d= -f2-
}

source_commit() {
  git -c safe.directory='*' -C "$REPO_ROOT" rev-parse HEAD
}

# ── Lease Center train 账本(OCV5-131)────────────────────────────────────────
# 入口要求捕获的 HEAD 与已验证 train target 相同；之后三面传同一 immutable SHA。
# 只有 platform-from-head 路径可跨共享 HEAD 前进继续切流，工作树 platform 仍走旧 strict 门。
lease_train_enabled() { [[ -n "$LEASE_TRAIN_ID" || -f "$LEASE_LIB" ]]; }
lease_train_load_lib() {
  [[ -f "$LEASE_LIB" ]] || return 1
  # shellcheck disable=SC1090
  source "$LEASE_LIB"
}
# 进入 --deploy:worker 列车 → CAS planned/building→building 并记 pid;人工直跑 → 插 manual train(有 open train 则拒)。
lease_train_begin() {
  lease_train_load_lib || { [[ -z "$LEASE_TRAIN_ID" ]] && return 0; die "缺 $LEASE_LIB,无法校验 --lease-train"; }
  [[ "$DRY" == 1 ]] && return 0
  lease_init_db
  local head="${1:-$(source_commit)}"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || die "列车 source 不是 40 位 commit SHA"
  if [[ -n "$LEASE_TRAIN_ID" ]]; then
    lease_valid_train_id "$LEASE_TRAIN_ID" || die "非法 --lease-train=$LEASE_TRAIN_ID"
    [[ "$head" == "$LEASE_TARGET_SHA" ]] \
      || die "工作树 HEAD $head ≠ --target-sha $LEASE_TARGET_SHA。列车只发固定 sha;先把工作树对齐(ff-merge)再发。"
    local st tgt pid
    st="$(train_field "$LEASE_TRAIN_ID" status)"; tgt="$(train_field "$LEASE_TRAIN_ID" target_sha)"; pid="$(train_field "$LEASE_TRAIN_ID" executor_pid)"
    [[ -n "$st" ]] || die "train 不存在:$LEASE_TRAIN_ID"
    [[ "$tgt" == "$LEASE_TARGET_SHA" ]] || die "train $LEASE_TRAIN_ID target_sha=$tgt ≠ --target-sha"
    [[ "$st" == planned || "$st" == building ]] || die "train $LEASE_TRAIN_ID status=$st,不可执行"
    [[ -z "$pid" || "$pid" == 0 || "$pid" == "$$" || "$pid" == "$PPID" ]] || { kill -0 "$pid" 2>/dev/null && die "train $LEASE_TRAIN_ID 已有活执行器 pid=$pid"; }
    lease_tx <<SQL || die "train CAS building 写失败(sqlite),fail-closed"
BEGIN IMMEDIATE;
UPDATE train SET status='building', executor_pid=$$, started_at=COALESCE(started_at,'$(lease_now)'), updated_at='$(lease_now)'
 WHERE id='$LEASE_TRAIN_ID' AND status IN ('planned','building');
$(lease_event_sql "$LEASE_TRAIN_ID" executor-begin "deploy:$$" "head=$head")
COMMIT;
SQL
    LEASE_CAPACITY_OWNER="$(train_field "$LEASE_TRAIN_ID" owner)"
    lease_notice_train_progress "$LEASE_TRAIN_ID" "$head" train-started ||
      log "  ⚠ 发布进度未能写入，执行器状态以列车账本为准"
    log "  🎫 lease train $LEASE_TRAIN_ID building(pid $$,target ${LEASE_TARGET_SHA:0:12})"
  elif [[ "${CUTOVER_ROLLBACK:-0}" == 1 && "${OC_V5_RETENTION_INTERNAL_ROLLBACK:-0}" == 1 && -n "${OC_V5_COMPENSATE_TRAIN_ID:-}" ]] && declare -F v5_selfhost_lease_begin_compensation >/dev/null 2>&1; then v5_selfhost_lease_begin_compensation "$head"; return 0
  else # 人工直跑:登记 manual train。已有 open train(worker 列车在跑)→ 拒,避免双发布线。
    local open
    open="$(lease_sql "SELECT id||'('||status||')' FROM train WHERE resource='deploy:selfhost' AND status NOT IN ('committed','failed') LIMIT 1;")"
    [[ -z "$open" ]] || die "Lease Center 有 open train $open,拒绝并行人工发布。查看:scripts/oc-lease.sh status"
    LEASE_TRAIN_ID="$(lease_new_id tr)"; LEASE_TARGET_SHA="$head"
    lease_tx <<SQL || { log "  ⚠ manual train 登记失败(sqlite),继续发布但 worker 无法对账"; LEASE_TRAIN_ID=""; return 0; }
BEGIN IMMEDIATE;
INSERT INTO train(id,resource,target_sha,status,owner,executor_pid,created_at,started_at,updated_at)
VALUES('$LEASE_TRAIN_ID','deploy:selfhost','$head','building','manual:$$',$$,'$(lease_now)','$(lease_now)','$(lease_now)');
$(lease_event_sql "$LEASE_TRAIN_ID" train-manual "deploy:$$" "head=$head")
COMMIT;
SQL
    log "  ⚠ 人工发布已登记为 manual train $LEASE_TRAIN_ID(worker 据此对账;搭车会话将在 committed 后自动结算)"
  fi
  LEASE_TRAIN_ACTIVE=1
}
build_platform_bundle() {
  local sha="$1" nonce staging rev src
  log "── build platform bundle ──"
  src="$PLATFORM_SRC"
  if [[ "$PLATFORM_FROM_HEAD" == 1 ]]; then
    log "  源: git archive $sha (已提交 platform-runtime;忽略工作树脏文件)"
  else
    log "  源: 工作树 $PLATFORM_SRC"
    [[ -d "$PLATFORM_SRC/prompts" ]] || die "platform-runtime 缺 prompts/"
  fi
  if [[ "$DRY" == 1 ]]; then
    if [[ "$PLATFORM_FROM_HEAD" == 1 ]]; then
      echo "  [dry-run] git archive $sha platform-runtime → tmp; validatePlatformSeedCli; oc_hotcfg_finalize_bundle"
    else
      echo "  [dry-run] cp platform-runtime → bundles/.staging; validatePlatformSeedCli; oc_hotcfg_finalize_bundle"
    fi
    BUILT_BUNDLE_REV="dryrunbundle0"
    return 0
  fi
  if [[ "$PLATFORM_FROM_HEAD" == 1 ]]; then
    PLATFORM_ARCHIVE_TMP="$(mktemp -d -t oc-v5-selfhost-platform.XXXXXX)" \
      || die "mktemp 平台 bundle 临时目录失败"
    git -c safe.directory='*' -C "$REPO_ROOT" archive --format=tar "$sha" -- packages/commercial/agent-sandbox/platform-runtime \
      | tar -x -C "$PLATFORM_ARCHIVE_TMP" \
      || { rm -rf "$PLATFORM_ARCHIVE_TMP"; PLATFORM_ARCHIVE_TMP=""; die "git archive platform-runtime 失败"; }
    src="$PLATFORM_ARCHIVE_TMP/packages/commercial/agent-sandbox/platform-runtime"
  fi
  [[ -d "$src/prompts" ]] || die "platform-runtime 缺 prompts/: $src"
  nonce="$(openssl rand -hex 8)"
  staging="$OC_HOTCFG_PLATFORM_ROOT/bundles/.staging-$nonce"
  mkdir -p "$OC_HOTCFG_PLATFORM_ROOT/bundles"
  rm -rf "$staging"
  mkdir -p "$staging"
  cp -a "$src/." "$staging/"
  # Prepared releases pin the CLI. Resolve its loader from that same release
  # without npx or the shared tsx cache scan. Never retry a failed validation.
  (
    if [[ -n "${BUILT_MASTER_RELEASE:-}" && "$SEED_CLI" == "$BUILT_MASTER_RELEASE/"* ]]; then
      cd "$BUILT_MASTER_RELEASE" && [[ -f node_modules/tsx/package.json ]] &&
        TSX_DISABLE_CACHE=1 node --import tsx "$SEED_CLI" "$staging"
    else
      cd "$REPO_ROOT" && npx --no-install tsx "$SEED_CLI" "$staging"
    fi
  ) || { rm -rf "$staging"; die "seed 语义校验失败"; }
  rev="$(oc_hotcfg_finalize_bundle "$staging" 1 "$sha")" \
    || die "bundle finalize 失败"
  rev="$(printf '%s' "$rev" | tr -d '[:space:]')"
  [[ "$rev" =~ ^[0-9a-f]{12}$ ]] || die "bundle rev 非法: $rev"
  BUILT_BUNDLE_REV="$rev"
  if [[ -n "${PLATFORM_ARCHIVE_TMP:-}" ]]; then
    rm -rf "$PLATFORM_ARCHIVE_TMP"
    PLATFORM_ARCHIVE_TMP=""
  fi
  log "  ✓ platform bundle rev=$BUILT_BUNDLE_REV"
}


# ── runtime release 与 master release 并行构建(2026-10-08 devflow-opt)──
# 两者都只读 pinned SHA 的 git archive,写各自独立的 staging(runtime: $OC_HOTCFG_RELEASES_ROOT,
# master: $MASTER_RELEASES_ROOT),互不依赖;实测串行时 runtime 段约 3.5 分钟。
# 后台段的输出落独立日志,收尾时整段回放,保持 train 日志可读;结果经结果文件回传父 shell。
# 父 shell 无论成功失败退出,EXIT 清理都会先等后台段结束(不留在飞写 runtime-releases 的进程)。
# 父进程被直接杀掉时:后台段继承 artifact fd 9(split)或发布 fd 8(legacy),保护持续到它结束。
# OCV5-648(P2):cmd_deploy 不再自己起后台段,由 build_master_release 在发车准入通过后起(准入不等本列车自己)。
# shellcheck source=scripts/lib/deploy-selfhost/02-egress-and-runtime-bg.sh
source "$SCRIPT_DIR/lib/deploy-selfhost/02-egress-and-runtime-bg.sh"

enable_now_services() {
  log "── enable --now egress + master(egress 先就绪,理由见 egress_then_master_restart_cmd)──"
  if [[ -f "/etc/systemd/system/$V5_EGRESS_SLOT_SERVICE_TPL" ]]; then
    run "systemctl enable '$V5_UNIT'"
    if [[ "$DRY" == 1 ]]; then
      echo "  [dry-run] egress_slot_flip (起槽 A,等私有口 $V5_EGRESS_SLOT_A_PORT 就绪)"
    else
      egress_slot_flip || die "bootstrap: egress 槽启动失败"
    fi
  else
    run "systemctl enable '$V5_EGRESS_UNIT' '$V5_UNIT'"
    run "systemctl start '$V5_EGRESS_UNIT'"
    run "timeout 90 bash -c 'until (exec 3<>/dev/tcp/$V5_EGRESS_BIND/$V5_EGRESS_PORT) 2>/dev/null; do sleep 1; done'"
  fi
  run "systemctl start '$V5_UNIT'"
}

# ── smoke / status ───────────────────────────────────────────────────────

assert_ssh_rule_before_drop() {
  local listing ssh_line drop_line
  listing="$(iptables -L V5_EGRESS_IN -n --line-numbers 2>/dev/null || true)"
  [[ -n "$listing" ]] || die "iptables 链 V5_EGRESS_IN 不存在。补救: 重跑 bootstrap 的 setup-host-net,或确认未用 SETUP_NET_ONLY=1。"
  ssh_line="$(awk '/dpt:22/ && /RETURN/ {print $1; exit}' <<<"$listing")"
  drop_line="$(awk '/DROP/ {print $1; exit}' <<<"$listing")"
  [[ -n "$ssh_line" ]] || die "V5_EGRESS_IN 没有宿主 22 RETURN 规则。补救: systemctl restart $V5_SSHGATE_UNIT(必须在 setup-host-net 之后)。"
  [[ -n "$drop_line" ]] || die "V5_EGRESS_IN 没有 DROP 规则,链形态异常。"
  [[ "$ssh_line" -lt "$drop_line" ]] || die "SSH RETURN 规则(行 $ssh_line)不在 DROP(行 $drop_line)之前。补救: 规则必须 -I V5_EGRESS_IN 1;restart $V5_SSHGATE_UNIT。"
  log "  ✓ V5_EGRESS_IN SSH RETURN 在 DROP 之前 (ssh=$ssh_line drop=$drop_line)"
}

# Fail closed; the caller owns the existing compensation/exit path.
user_contract_node() { # <verified child entry> [legacy matrix]
  if [[ -n "${2:-}" ]]; then V5_CONTRACT_MODELS="$2" node "$1"; else node "$1"; fi
}

user_contract_gate() { # <candidate release> [internal recovery context]
  local rel="${1:-}" context="${2:-forward}" child_dir models model_policy_file
  local password_file=/etc/openclaude/selfhost-canary.password
  [[ -f "$password_file" && -r "$password_file" && -s "$password_file" ]] \
    || { echo "FATAL: user contract canary password missing/unreadable/empty: $password_file" >&2; return 1; }
  tsum_mark F.prewarm 2>/dev/null || :
  # CUTOVER_ROLLBACK is cleared at entry and set only by cmd_rollback after lineage validation.
  if [[ "$context" == forward && "${CUTOVER_ROLLBACK:-0}" == 1 ]]; then context=rollback; fi
  model_policy_select_contract_runner "$rel" "$context" || return $?
  child_dir="$MODEL_POLICY_CONTRACT_DIR"; models="$MODEL_POLICY_CONTRACT_MODELS"; model_policy_file="$MODEL_POLICY_FILE"
  # OCV5-429: the cutover may recycle the canary container onto the new runtime tuple (or it was
  # idle-swept); its cold start outlasts C2's 20s window. Warm it first (same UI login, no message,
  # wait for relay_ready). OCV5-709: a killed Node/browser or incomplete prewarm
  # must fail the gate before any paid contract turn is sent.
  V5_E2E_BASE="http://127.0.0.1:${V5_PORT}" \
    V5_CANARY_EMAIL="${V5_CANARY_EMAIL:-v5-selfhost-canary@claudeai.chat}" \
    V5_CANARY_PASSWORD_FILE="$password_file" V5_SELFHOST_MODEL_POLICY_FILE="$model_policy_file" \
    user_contract_prewarm "$child_dir/v5-user-contract-prewarm.mjs" "$models" || return $?
  tsum_mark F.C1-C3 2>/dev/null || :
  V5_E2E_BASE="http://127.0.0.1:${V5_PORT}" \
    V5_CANARY_EMAIL="${V5_CANARY_EMAIL:-v5-selfhost-canary@claudeai.chat}" \
    V5_CANARY_PASSWORD_FILE="$password_file" V5_CONTRACT_COST=live \
    V5_SELFHOST_MODEL_POLICY_FILE="$model_policy_file" \
    user_contract_node "$child_dir/v5-user-contract-smoke.mjs" "$models" || return 1
  tsum_mark F.G1 2>/dev/null || :
  # OCV5-432: a real multi-turn OpenCode Go chat must read the upstream prompt cache
  # (INC-20261015-GO-CACHE-PREFIX wrote the whole prompt every request and read 0).
  if [[ -n "$rel" ]] && go_cache_user_waiver_matches "$rel"; then
    cutover_clog "  ⚠ G1 Go 缓存实测: 经用户批准跳过，原因是 Go 无额度 (OCV5-496; sourceCommit=$(jq -r '.sourceCommit' "$rel/.complete"))"
  else
    V5_E2E_BASE="http://127.0.0.1:${V5_PORT}" \
      V5_CANARY_EMAIL="${V5_CANARY_EMAIL:-v5-selfhost-canary@claudeai.chat}" \
      V5_CANARY_PASSWORD_FILE="$password_file" \
      node "$SCRIPT_DIR/v5-go-cache-contract.mjs" || return 1
  fi
  tsum_mark F.S1 2>/dev/null || :
  # OCV5-435: a Stop sent while the turn's engine is still starting must stop that turn
  # (INC-20261015-PRESTART-STOP-LOST answered it TURN_NOT_ACTIVE and the turn ran unseen).
  V5_E2E_BASE="http://127.0.0.1:${V5_PORT}" \
    V5_CANARY_EMAIL="${V5_CANARY_EMAIL:-v5-selfhost-canary@claudeai.chat}" \
    V5_CANARY_PASSWORD_FILE="$password_file" \
    node "$SCRIPT_DIR/v5-stop-before-start-contract.mjs"
}

source "$SCRIPT_DIR/lib/v5-selfhost-diagnostics.sh"



# ── bootstrap / deploy / cutover ─────────────────────────────────────────

cmd_bootstrap() {
  log "══ v5 selfhost bootstrap ══"
  if [[ -L "$MASTER_LIVE_LINK" ]] || own_instance_present; then
    die "本实例已经安装(env/unit 或 live symlink 存在)。--bootstrap 只用于首次从零安装。
日常发布请用:
  scripts/deploy-v5-selfhost.sh --deploy
  scripts/deploy-v5-selfhost.sh --deploy --allow-dirty --platform-from-head
手动逃生(已有 rel-* 只翻转):
  scripts/deploy-v5-selfhost.sh --cutover --release=/abs/rel-*
应急把 unit 装回工作树:
  /opt/openclaude/v5-selfhost-breakglass/restore-worktree-units.sh
说明: master 现在跑 /opt/openclaude/openclaude-v5-selfhost-live → 不可变 rel-*;
工作树 $REPO_ROOT 只用来改代码,重启不会再吃未提交 TS。"
  fi
  die "首次安装路径尚未在本轮合入(本机已是 live 实例,不会走到这里)。若你在全新机器上:
1) 确认没有 $V5_ENV / $V5_UNIT / $MASTER_LIVE_LINK
2) 联系维护者跑带 joint 的首次 bootstrap,或先手工写 env/网再 --deploy。"
}


# 发布前 Incident trailer 快检。放在 lease_train_begin 之后、构建之前:
#   · 之后 —— 失败要经 EXIT trap 把本班 train 记 failed(worker 对同 target 不自动重发,
#     不会像 0274 迁移门那样每 15min 烧一班);
#   · 之前 —— 十几分钟的 vite/runtime/platform 构建一下都不跑,几秒内红。
# 只查 HEAD 已提交历史(git show <sha>:path),工作区脏文件与 --allow-dirty 无关。
assert_fix_trailers() {
  local head="$1"
  if declare -F v5_selfhost_trailer_breakglass_check >/dev/null 2>&1; then
    v5_selfhost_trailer_breakglass_check "$head" && return 0
  elif [[ "${OC_V5_SKIP_TRAILER_GATE:-0}" == 1 ]]; then
    die "OC_V5_SKIP_TRAILER_GATE=1 环境变量逃生口已移除，禁止绕过 Incident trailer 门！"
  fi
  [[ -x "$FIX_TRAILER_GATE" ]] || die "缺 $FIX_TRAILER_GATE(或不可执行)。补救: git checkout -- scripts/check-v5-fix-trailers.sh。"
  log "── Incident trailer 门(HEAD=${head:0:12},构建前 fail-closed) ──"
  local rc=0 out
  out="$("$FIX_TRAILER_GATE" --repo "$REPO_ROOT" --head "$head" 2>&1)" || rc=$?
  case "$rc" in
    0) log "  ${out##*$'\n'}" ;;
    2) log "  ⚠ trailer 门不可判(rc=2),放行但请人工核对:"; log "$out" ;;
    *) die "Incident trailer 门拒绝发布(rc=$rc):
$out
补救: 在源提交写 Incident: INC-... 并登记 incidents.json 或 Incident: none (<理由>) + incident-waivers.json；紧急豁免仅限宿主 root break-glass 文件。" ;;
  esac
}

# OCV5-633:切流前把此刻 live 正在 serve 的前端资产(P0-Web 指针 webroot 或 release dist)加法同步进
# 资产池。切流后仍开着旧版的标签页懒加载的正是这一份;新 release 的资产由它自己的 webRoot 提供,
# 下次发版它成为 live 时再被播种。同步失败中止本次发布(live 未动);池所在盘可用 <1GiB 或找不到
# live 资产目录则跳过并告警(只是回到无池现状,不阻断发版)。
seed_web_assets_pool_from_live() {
  local live src avail_kb out
  log "── /assets 资产池播种(live 前端资产 → $WEB_ASSETS_POOL/assets;加法,排除 .map)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 同步 live webroot 的 assets → $WEB_ASSETS_POOL/assets(加法,无删除)"
    return 0
  fi
  live="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  if ! src="$(wap_live_assets_dir "$WEB_OVERLAY_ROOT" "$live" 2>&1)"; then
    log "  ⚠ 找不到 live 前端资产目录($src),跳过播种(旧标签页懒加载仍可能 404)"
    return 0
  fi
  mkdir -p -- "$WEB_ASSETS_POOL" || die "建不了资产池根 $WEB_ASSETS_POOL。live 未动。"
  avail_kb="$(df -Pk -- "$WEB_ASSETS_POOL" 2>/dev/null | awk 'NR==2 {print $4}')"
  if [[ "$avail_kb" =~ ^[0-9]+$ ]] && ((avail_kb < 1048576)); then
    log "  ⚠ 资产池所在盘可用 <1GiB,跳过播种(仅告警)"
    return 0
  fi
  out="$(wap_sync "$WEB_ASSETS_POOL" "$src" 2>&1)" \
    || die "资产池播种失败:$out。live 未动。补救: 检查 $WEB_ASSETS_POOL 的权限与磁盘后重发。"
  log "  ✓ 已播种 $src($out)"
}

# OCV5-633 cutover 收尾(仅告警,不回滚):保护集 = 保留的 rel-*(含新 live)+ .prev-release +
# 各 P0-Web 桶 current 指向的 webroot;只删池内不在保护集且超过 14 天未被播种的文件。
web_assets_pool_gc() {
  local r b prev
  local -a dirs=()
  for r in "$MASTER_RELEASES_ROOT"/rel-*; do
    [[ -d "$r/packages/web-react/dist/assets" ]] && dirs+=("$r/packages/web-react/dist/assets")
  done
  prev="$(cat -- "$MASTER_RELEASES_ROOT/.prev-release" 2>/dev/null || true)"
  [[ "$prev" == /* ]] && dirs+=("$prev/packages/web-react/dist/assets")
  for b in "$WEB_OVERLAY_ROOT"/rel-*; do
    [[ -L "$b/current" ]] && dirs+=("$b/current/assets")
  done
  echo "── /assets 资产池 GC(保护集 ${#dirs[@]} 个目录;只删非保护且 >14 天)──"
  wap_gc "$WEB_ASSETS_POOL" 14 "${dirs[@]}"
}

# Post-commit only: refresh the data visible to already-running containers.
# Snapshot failure must never bounce a serving master or a busy Flow browser.
selfhost_publish_skill_manuals() {
  python3 -I -B "$SCRIPT_DIR/lib/selfhost_skill_manuals.py" "$1" "$OC_HOTCFG_PLATFORM_ROOT" "$MASTER_LIVE_LINK" "$2" "${CUTOVER_ROLLBACK:-0}" \
    || log "  ⚠ 技能手册快照未刷新，请核对已提交版本与只读挂载"
}

cmd_deploy() {
  local sha dirty
  local SELFHOST_SPLIT_PREPARED=0
  if [[ "$RELEASE_POLICY_RESUME" == 1 ]]; then
    local recovery_rc=0
    if [[ "${RELEASE_POLICY_SAMPLER_RESTORE:-0}" == 1 ]]; then
      release_policy_recover_host_memory || recovery_rc=$?
    else
      release_policy_recover_forward || recovery_rc=$?
    fi
    [[ "$recovery_rc" == 0 ]] || exit "$recovery_rc"
    # Resume has no current cutover backup. The fixed index may locate only this
    # same operation's original receipt; closure still verifies real history.
    local CUTOVER_BACKUP=""
    cc5_activation_finalize || { log "CC5 activation receipt unresolved after policy recovery; hold"; return 79; }
    if [[ "${RELEASE_POLICY_SAMPLER_RESTORE:-0}" != 1 ]] && declare -F v5_selfhost_post_committed_sync_referee >/dev/null 2>&1; then v5_selfhost_post_committed_sync_referee "${CUTOVER_REL:-}" "${LEASE_TARGET_SHA:-}" || log "  ⚠ 外置裁判刷新失败(仅告警,不回滚)"; fi
    if [[ "${RELEASE_POLICY_SAMPLER_RESTORE:-0}" != 1 ]]; then
      selfhost_publish_skill_manuals "${CUTOVER_REL:-}" "${LEASE_TARGET_SHA:-}"
    fi
    log "✓ same-operation policy recovery verified; no serving pointer changed"
    return 0
  fi
  tsum_init 2>/dev/null || :
  log "══ v5 selfhost --deploy(不可变 master + 容器制品 + joint 翻转) ══"
  log "流程: 构建 master release(Wave 1/2 治理快门 + staging vite) → runtime-release → platform bundle"
  log "      → 复用 --cutover 同一套状态机翻转(survivor / 两级回滚 / 候选 snapshot unit)"
  log "      前端不再吃工作树;masterRelease/transitionKind 记新 live rel-*"
  sha="$(source_commit)"; if declare -F resolve_selfhost_deploy_lane >/dev/null 2>&1; then resolve_selfhost_deploy_lane "$sha"; fi; if declare -F v5_selfhost_load_runtime_image_pin_for_commit >/dev/null 2>&1; then v5_selfhost_load_runtime_image_pin_for_commit "$sha"; fi; preflight_common
  explain_dirty_semantics
  dirty="$(git -c safe.directory='*' -C "$REPO_ROOT" status --porcelain)"
  if [[ -n "$dirty" && "$ALLOW_DIRTY" != 1 ]]; then
    die "工作区不干净。master/runtime 虽来自 git archive、不受这些脏文件污染,
但默认 platform bundle 仍拷工作树,脏的 platform-runtime 会进全员容器:
$dirty
补救:
  提交后再 --deploy
  或 --deploy --allow-dirty --platform-from-head   # 三面都走已提交树(推荐,别人也在改时)
  或 --deploy --allow-dirty                        # 允许脏 platform(明白风险)"
  fi
  if [[ -n "$dirty" ]]; then
    log "  ⚠ 工作区有未提交改动(--allow-dirty)。它们不会进入 master live / runtime-release。"
    if [[ "$PLATFORM_FROM_HEAD" != 1 ]]; then
      log "  ⚠ platform bundle 将带这些脏文件。建议下次加 --platform-from-head。"
    fi
    log "$dirty"
  fi
  sha="$(source_commit)"
  if [[ "$PLATFORM_FROM_HEAD" == 1 && "$DRY" != 1 ]]; then
    lease_train_begin "$sha"
    if declare -F v5_selfhost_enforce_forward_cutover_guards >/dev/null 2>&1; then v5_selfhost_enforce_forward_cutover_guards "$sha"; fi
    assert_fix_trailers "$sha"
    selfhost_prepare_candidate "$sha"
    selfhost_prepared_enter_flip "$sha"
    preflight_common  # mutable live dependencies may have changed while preparing
  fi
  local policy_bind_rc=0
  release_policy_bind_official_train_request "$sha" || policy_bind_rc=$?
  [[ "$policy_bind_rc" == 0 ]] || exit "$policy_bind_rc"
  cutover_adopt_inflight_request "$sha" || exit "$?"
  [[ -f "$V5_ENV" ]] || die "缺 $V5_ENV,这不是更新路径。补救: 首次安装走 --bootstrap;本机已有实例则检查 env 是否被挪走。"
  docker network inspect openclaude-v5-net >/dev/null 2>&1 \
    || die "openclaude-v5-net 不存在。补救: 不要在 --deploy 里建网;确认 bootstrap 做过或手工恢复该网。"
  [[ -L "$MASTER_LIVE_LINK" ]] \
    || die "缺 live symlink $MASTER_LIVE_LINK。本 --deploy 假定首次翻转已完成。
补救: --cutover --release=<已有 rel-*> 完成首次翻转,或跑应急 restore-worktree-units.sh。"
  if [[ "$SELFHOST_SPLIT_PREPARED" != 1 ]]; then
    selfhost_require_flip_capacity "$sha" || exit "$?"
    ensure_selfhost_env_keys
    seed_web_assets_pool_from_live
    ensure_node_modules
    install_aux_units
    refresh_ccb_proxy_path
    ensure_model_authority
    assert_env_key_drift
  fi
  if [[ "${LEASE_TRAIN_ACTIVE:-0}" != 1 ]]; then
    sha="$(source_commit)"
    lease_train_begin "$sha"
  fi
  # Split prepare already ran L0; its build-space admission is not a flip-space requirement.
  # Live migration/overlay/source checks still run under the flip lock.
  if [[ "$SELFHOST_SPLIT_PREPARED" != 1 ]]; then
    selfhost_release_preflight "${LEASE_TARGET_SHA:-$sha}"
  fi
  if declare -F v5_selfhost_enforce_forward_cutover_guards >/dev/null 2>&1; then v5_selfhost_enforce_forward_cutover_guards "$sha"; fi
  assert_fix_trailers "$sha"
  assert_p0_web_overlay_contained "$sha"
  log "── source=$sha 构建三面制品(失败则 live 不动) ──"
  # P2(OCV5-648):后台 runtime 构建由 build_master_release 在发车准入通过之后起,准入不再等本列车自己的构建。
  if [[ "$SELFHOST_SPLIT_PREPARED" != 1 ]]; then
  MASTER_RUNTIME_BG_AFTER_ADMISSION=1
  build_master_release "$sha"
  [[ -n "$BUILT_MASTER_RELEASE" ]] || die "build_master_release 未设置 BUILT_MASTER_RELEASE"
  if [[ "$DRY" != 1 ]]; then
    [[ -f "$BUILT_MASTER_RELEASE/.complete" ]] || die "缺 .complete: $BUILT_MASTER_RELEASE"
    log "  ✓ master release=$BUILT_MASTER_RELEASE donor 优先 live,不吃工作树/.poisoned"
  fi
  tsum_mark P.runtime-wait 2>/dev/null || :
  collect_runtime_release_bg "$sha"
  tsum_mark P.platform-bundle 2>/dev/null || :
  build_platform_bundle "$sha"
  CUTOVER_TUPLE_BUNDLE="$OC_HOTCFG_PLATFORM_ROOT/bundles/$BUILT_BUNDLE_REV"
  fi
  DEPLOY_BUILT_RELEASE="$BUILT_MASTER_RELEASE"
  DEPLOY_BUILT_SOURCE_COMMIT="$sha"
  CUTOVER_JOINT=1
  log "── 进入 --cutover 翻转窗口(同一套状态机,不是第二份逻辑) release=$DEPLOY_BUILT_RELEASE ──"
  cmd_cutover
  lease_train_finish committed "cutover committed live=$DEPLOY_BUILT_RELEASE"
  # Wake the existing singleton only for official successful trains. A busy
  # oneshot coalesces the request; the ordinary timer remains the fallback.
  if [[ -n "${INVOCATION_ID:-}" && -n "${OC_V5_LEASE_TRAIN_ID:-}" &&
        "${LEASE_TRAIN_ID:-}" == "$OC_V5_LEASE_TRAIN_ID" && "${DRY:-1}" == 0 &&
        "${LEASE_DB:-}" == /var/lib/openclaude-v5-selfhost/lease.db ]]; then
    timeout 3 systemctl --no-block start openclaude-v5-selfhost-lease-worker.service \
      || log "  · lease worker wake deferred to timer"
  fi
  log "✓ --deploy 完成 live → $DEPLOY_BUILT_RELEASE"
}

# shellcheck source=scripts/lib/deploy-selfhost/03-cutover-and-recovery.sh
source "$SCRIPT_DIR/lib/deploy-selfhost/03-cutover-and-recovery.sh"

# Only an internally built, from-head invocation owns a pinned expected source.
# Legacy worktree-platform deploy and standalone cutover keep their current-HEAD gate.
cutover_expected_source_commit() {
  if [[ "${CUTOVER_ROLLBACK:-0}" == 1 ]]; then
    [[ "${ROLLBACK_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die "回退缺已验证的目标 sourceCommit,拒绝切流"
    printf "%s\n" "$ROLLBACK_SHA"
    return 0
  fi
  if [[ -n "${DEPLOY_BUILT_RELEASE:-}" && "${PLATFORM_FROM_HEAD:-0}" == 1 ]]; then
    [[ "${DEPLOY_BUILT_SOURCE_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]] \
      || die "本次构建缺已验证 sourceCommit,拒绝切流"
    printf "%s\n" "$DEPLOY_BUILT_SOURCE_COMMIT"
  else
    source_commit
  fi
}

cmd_cutover() {
  # Check before changing live, runtime configuration or either auxiliary slot.
  # Keep the second check inside master restart for locks created mid-cutover.
  if [[ "$DRY" != 1 && -f "$V5_DUAL_SLOT_RECOVERY_LOCK" ]]; then
    die "双槽 recovery_required 锁仍存在;未切换 live/egress/relay,请先核实双槽恢复状态"
  fi
  local rel head backup prev_val live_now expected_build step unit_snap
  CUTOVER_MUTATED=0
  CUTOVER_PHASE="pre-mutation"
  CUTOVER_BACKUP=""
  CUTOVER_REL=""
  CUTOVER_SURVIVOR_ARMED=0
  backup=""
  unit_snap=""
  mkdir -p /opt/openclaude/tmp
  if [[ "$DRY" == 1 ]]; then
    CUTOVER_LOG="/opt/openclaude/tmp/cutover-dry-run-$(date -u +%Y%m%d-%H%M%S).log"
  else
    CUTOVER_LOG="/opt/openclaude/tmp/cutover-$(date -u +%Y%m%d-%H%M%S).log"
  fi
  : >"$CUTOVER_LOG"
  cutover_clog "══ v5 selfhost --cutover DRY=$DRY JOINT=${CUTOVER_JOINT:-0} lane=${SELFHOST_EFFECTIVE_LANE:-auto} log=$CUTOVER_LOG ══"
  head="$(cutover_expected_source_commit)" || die "无法确定本次切流 sourceCommit"
  if [[ -z "${SELFHOST_EFFECTIVE_LANE:-}" ]] && declare -F resolve_selfhost_deploy_lane >/dev/null 2>&1; then
    resolve_selfhost_deploy_lane "$head"
  fi

  step=1
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "STEP $step [dry-run] 持发布锁 $SELFHOST_DEPLOY_LOCK (dry-run 不加锁,避免堵住别人)"
  else
    cutover_clog "STEP $step 已持发布锁 $SELFHOST_DEPLOY_LOCK pid=$$"
  fi

  step=2
  if [[ -n "${DEPLOY_BUILT_RELEASE:-}" ]]; then
    rel="$DEPLOY_BUILT_RELEASE"
    cutover_clog "STEP $step 候选来自本次 --deploy 刚构建的 master release"
  else
    rel="$(resolve_cutover_release)"
  fi
  CUTOVER_REL="$rel"
  cutover_clog "STEP $step 候选 release=$rel"
  tsum_mark E1 2>/dev/null || :
  cutover_clog "  跑静态门 + digest 复算 + tsx 自检(只读,dry-run 也跑)"
  assert_master_release_static_gate "$rel" "$head"
  if [[ "${CUTOVER_ROLLBACK:-0}" != 1 ]]; then
    model_policy_require_forward_release "$rel" || die "正向发布需要完整 generation 1 model policy。尚未改任何运行面。"
  fi
  assert_master_release_tsx_selfcheck "$rel"
  if declare -F v5_selfhost_enforce_forward_cutover_guards >/dev/null 2>&1; then v5_selfhost_enforce_forward_cutover_guards "$head"; fi
  # After immutable prechecks, before any split setup, migration or flip.
  selfhost_require_flip_capacity "$head" || return "$?"
  # Run the read-only target-image probe during the existing cutover work.
  # Never move the receipt switch, the planner, or a user mount before commit.
  source "$SCRIPT_DIR/lib/v5-selfhost-turn-rollout.sh"
  if [[ "$DRY" != 1 && "${CUTOVER_JOINT:-0}" == 1 && "${CUTOVER_ROLLBACK:-0}" != 1 &&
        -n "${BUILT_RUNTIME_RELEASE:-}" && -n "${CUTOVER_TUPLE_BUNDLE:-}" && -n "${RUNTIME_IMAGE_ID:-}" &&
        "$(oc_hotcfg_env_get "$V5_ENV" OC_SELFHOST_TURN_ROLLOUT)" != 0 ]]; then
    selfhost_turn_warm "$BUILT_RUNTIME_RELEASE" "$CUTOVER_TUPLE_BUNDLE" "$RUNTIME_IMAGE_ID" \
      || cutover_clog "  · 回合制品未提前预热，提交后按原路径复核"
  fi
  if [[ "${SELFHOST_SPLIT_PREPARED:-0}" == 1 ]]; then
    # E1 has verified the sealed candidate before the first live setup write.
    ensure_selfhost_env_keys
    seed_web_assets_pool_from_live
    ensure_node_modules
    install_aux_units
    refresh_ccb_proxy_path
    ensure_model_authority
    assert_env_key_drift
  fi
  cutover_clog "  Box success recovery 已在 build_master_release 封存前执行;已封存 rel 的切流与回退不再依赖该脚本"
  expected_build="$(dist_oc_build "$rel")"
  cutover_clog "  dist oc-build=$expected_build"
  # OCV5-489:master 启动前给候选建 P0-Web overlay 指针(指向它自带 dist,serve 内容不变)。
  # 失败只失去热切换能力:master 找不到指针就回落 release dist。
  if [[ "$DRY" != 1 ]] && ! wo_seed_pointer "$WEB_OVERLAY_ROOT" "$rel" "$head"; then
    cutover_clog "  ⚠ P0-Web overlay 指针未建立(仅失去前端热切换能力)"
  fi
  cutover_clog "  从已过 digest 的候选快照 unit(危险窗口不再读工作树)"
  if [[ "$DRY" == 1 ]]; then
    assert_unit_templates_live_wd "$rel/deploy/v5-selfhost"
    unit_snap="$rel/deploy/v5-selfhost"
    cutover_clog "  [dry-run] 断言候选 $unit_snap WD 以 -live 结尾"
  else
    snapshot_cutover_units_from_release "$rel" unit_snap \
      || die "从候选快照 unit 失败。尚未覆盖 installed unit。"
    cutover_clog "  unit snapshot=$unit_snap"
  fi

  step=3
  tsum_mark E2 2>/dev/null || :
  if [[ "${CUTOVER_ROLLBACK:-0}" == 1 ]]; then
    cutover_clog "STEP $step 回退 schema 门(只读;回退不跑迁移、不回滚 schema)"
    rollback_schema_gate "$rel" "$(readlink -f -- "$MASTER_LIVE_LINK")" \
      || die "回退 schema 门不通过。尚未改任何东西。"
    CUTOVER_HAS_MIGRATION=0
  else
  cutover_clog "STEP $step 迁移门(DB 缺口权威;git diff fail-closed;不用工作树 .complete)"
  gate_cutover_migrations "$rel"
  fi
  if [[ "$CUTOVER_HAS_MIGRATION" == 1 ]]; then
    cutover_clog "  HAS_MIGRATION=1 → apply 与翻转必须同一把锁、同一窗口"
    if [[ "$DRY" == 1 ]]; then
      cutover_clog "  [dry-run] 对着 $rel 跑 migration runner(失败则不翻转,不回滚 schema)"
    fi
  else
    cutover_clog "  HAS_MIGRATION=0,跳过 apply"
  fi

  live_now=""
  if [[ -L "$MASTER_LIVE_LINK" ]]; then
    live_now="$(readlink -f "$MASTER_LIVE_LINK" || true)"
  fi
  if [[ -n "$live_now" ]]; then prev_val="$live_now"; else prev_val="none"; fi
  CUTOVER_PREV_LIVE="$prev_val"

  tsum_mark E3.prep 2>/dev/null || :
  if release_policy_enabled && [[ "$DRY" != 1 ]]; then
    [[ "${CUTOVER_JOINT:-0}" == 1 && "$prev_val" != none ]] || return 2
    release_policy_install_guards "$rel" "$prev_val" || return $?
    release_policy_prepare_candidate "$rel" "$prev_val" || return $?
  fi

  step=4
  cutover_clog "STEP $step 备份当前 master+egress unit"
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] cp /etc/systemd/system/{$V5_UNIT,$V5_EGRESS_UNIT} → $BREAKGLASS_ROOT/unit-backups/pre-cutover-<ts>/"
    if [[ "$prev_val" == "none" ]]; then
      cutover_clog "  [dry-run] 写 .prev-release=none (首次无上一份 release,回滚只能靠恢复 unit)"
    else
      cutover_clog "  [dry-run] 写 .prev-release=$prev_val"
    fi
    cutover_clog "  [dry-run] 第一次覆盖 unit 前武装宿主 survivor(独立 systemd-run,不依赖网关)"
  else
    release_policy_guard_owner || return 86
    backup_installed_units_for_cutover backup \
      || die "备份 installed unit 失败。尚未覆盖 unit,worktree-current 未指向坏备份。"
    CUTOVER_BACKUP="$backup"
    cutover_clog "  backup=$backup"
    release_policy_guard_owner || return 86
    write_prev_release_file "$prev_val" \
      || die "写 .prev-release 失败。尚未覆盖 unit。"
    cutover_clog "  .prev-release=$prev_val"
  fi
  tsum_mark E3.wait-idle 2>/dev/null || :
  if [[ "$DRY" == 1 ]] || ! selfhost_master_dual_slot_active; then if declare -F remote_v4_cutover_drain >/dev/null 2>&1; then remote_v4_cutover_drain || return 1; fi; cutover_wait_for_user_idle || return 1; fi
  # 第一次覆盖 installed unit 之前:明确 phase/mutated,并武装 survivor。
  if [[ "$DRY" != 1 ]]; then
    cutover_persist_phase "pre-install"
    cutover_arm_survivor "$backup" \
      || die "武装 survivor 失败。尚未覆盖 unit。"
    # phase=mutated 必须在覆盖第一个 unit 之前 durable 落盘。
    # 失败则拒绝进入 mutation:survivor 仍为 armed,健康绿不会误回切。
    cutover_persist_phase "mutated" \
      || die "无法持久化 phase=mutated。尚未覆盖 unit。"
    CUTOVER_MUTATED=1
  fi

  step=5
  tsum_mark E3.units 2>/dev/null || :
  cutover_clog "STEP $step 从候选 snapshot 装 live unit + daemon-reload"
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] install $unit_snap/$V5_UNIT → /etc/systemd/system/$V5_UNIT"
    cutover_clog "  [dry-run] install $unit_snap/$V5_EGRESS_UNIT → /etc/systemd/system/$V5_EGRESS_UNIT"
    if [[ -f "$unit_snap/$V5_EGRESS_SLOT_SERVICE_TPL" ]]; then
      cutover_clog "  [dry-run] install $unit_snap/{$V5_EGRESS_SLOT_SOCKET_TPL,$V5_EGRESS_SLOT_SERVICE_TPL} + sysctl tcp_migrate_req=1"
    else
      cutover_clog "  [dry-run] 候选无双槽 egress 模板 → 翻转后走 legacy 单 unit"
    fi
    cutover_clog "  [dry-run] systemctl daemon-reload"
  else
    release_policy_guard_owner || return 86
    if ! install_host_log_policy_from_snapshot "$rel" "$unit_snap"; then
      cutover_compensate "install-host-log-policy"
      return $?
    fi
    release_policy_guard_owner || return 86
    if ! install_unit "$unit_snap/$V5_EGRESS_UNIT"; then
      cutover_compensate "install-egress-unit"
      return $?
    fi
    # 双槽模板(候选自带才装;旧候选无模板 rc=2 → 保留 installed 的旧模板文件不动,
    # egress_slot_flip 会按 live 是否自带模板决定走槽还是 legacy)。
    release_policy_guard_owner || return 86
    install_egress_slot_units_from "$unit_snap"
    case $? in
      0) cutover_clog "  ✓ 双槽 egress 模板 + sysctl 已装" ;;
      2) cutover_clog "  · 候选无双槽 egress 模板,翻转后走 legacy 单 unit" ;;
      *) cutover_compensate "install-egress-slot-units"; return $? ;;
    esac
    if declare -F install_remote_relay_slot_unit_from >/dev/null 2>&1; then
      local rr_rc=0; install_remote_relay_slot_unit_from "$unit_snap" || rr_rc=$?
      case "$rr_rc" in
        0) cutover_clog "  ✓ 双槽 remote-relay 模板已装" ;;
        2)
          if [[ -f "$rel/deploy/v5-selfhost/${V5_REMOTE_RELAY_SLOT_TPL:-openclaude-v5-selfhost-remote-relay@.service}" ]]; then
            cutover_clog "  ✗ 候选源含 remote-relay 模板但快照缺失，拒绝跳过"
            cutover_compensate "missing-remote-relay-unit-in-snap"; return $?
          fi
          cutover_clog "  · 候选无 remote-relay 模板,跳过" ;;
        *) cutover_compensate "install-remote-relay-unit"; return $? ;;
      esac
    fi
    cutover_persist_phase_or_compensate "units-partial" "units-partial" || return $?
    release_policy_guard_owner || return 86
    if ! install_unit "$unit_snap/$V5_UNIT"; then cutover_compensate "install-master-unit"; return $?; fi
    if selfhost_master_dual_slot_active || [[ "${OC_SELFHOST_ENABLE_DUAL_SLOT_MIGRATE:-0}" == "1" ]]; then
      install_selfhost_dual_slot_units /etc/systemd/system || { cutover_compensate "install-dual-slot-units"; return $?; }
    fi
    cutover_persist_phase_or_compensate "units-installed" "units-installed" || return $?
    release_policy_guard_owner || return 86
    if ! systemctl daemon-reload; then
      cutover_compensate "daemon-reload"
      return $?
    fi
    cutover_persist_phase_or_compensate "reloaded" "reloaded" || return $?
  fi

  step=6
  cutover_clog "STEP $step 写 cutover grace 标记 $CUTOVER_GRACE_FILE (until=now+${CUTOVER_GRACE_SEC}s)"
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] printf until=<epoch> > $CUTOVER_GRACE_FILE"
  else
    release_policy_guard_owner || return 86
    if ! write_cutover_grace; then
      cutover_compensate "write-grace"
      return $?
    fi
    cutover_persist_phase_or_compensate "grace" "grace" || return $?
  fi

  if [[ "$CUTOVER_HAS_MIGRATION" == 1 ]]; then
    cutover_clog "STEP 6b 含 migration: 当场 apply(与下一步翻转同一把锁、同一窗口)"
    if [[ "$DRY" == 1 ]]; then
      cutover_clog "  [dry-run] 对着 $rel 跑 migration runner(失败则不翻转,不回滚 schema)"
    else
      release_policy_guard_owner || return 86
      tsum_mark E2.apply 2>/dev/null || :
      if ! run_migrations_from_release "$rel"; then
        cutover_compensate "migration-apply"
        return $?
      fi
      cutover_persist_phase_or_compensate "migrated" "migrated" || return $?
    fi
  fi

  step=7
  tsum_mark E4 2>/dev/null || :
  cutover_clog "STEP $step 原子挂 live symlink $MASTER_LIVE_LINK → $rel"
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] ln -s $rel ${MASTER_LIVE_LINK}.newlink.\$\$ && mv -T ${MASTER_LIVE_LINK}.newlink.\$\$ $MASTER_LIVE_LINK"
  elif [[ "${CUTOVER_JOINT:-0}" == 1 ]]; then
    cutover_clog "  joint: live flip is guarded inside the real saga after prechecks (policy=${RELEASE_POLICY_MODE:-legacy})"
  else
    if ! atomic_flip_live_symlink "$rel"; then
      cutover_compensate "symlink-flip"
      return $?
    fi
    cutover_persist_phase_or_compensate "symlink-flipped" "symlink-flipped" || return $?
  fi

  step=8
  if [[ "${CUTOVER_JOINT:-0}" == 1 ]]; then
    cutover_clog "STEP $step joint: oc_hotcfg_activate_saga 写四元组 + restart + smoke(transitionKind=joint masterRelease=$rel)"
    if [[ "$DRY" == 1 ]]; then
      cutover_clog "  [dry-run] activate_saga joint image=$RUNTIME_IMAGE release=$BUILT_RUNTIME_RELEASE bundle=$CUTOVER_TUPLE_BUNDLE master=$rel prev=$prev_val"
      cutover_clog "  [dry-run] smoke 含 healthz + GET / oc-build == $expected_build + egress-health"
    else
      local joint_rc=0
      HOTCFG_SAGA_ROLLING_BACK=0
      activate_tuple_joint "$rel" "$prev_val" || joint_rc=$?
      if [[ "$joint_rc" != 0 ]]; then
        if release_policy_enabled; then
          case "$joint_rc" in
            86) return 86 ;;
            78|79) release_policy_keep_failed "$rel" joint-activate "$joint_rc"; return $? ;;
            1)
              if [[ "${RELEASE_POLICY_OUTCOME:-}" == COMPENSATE_USER_IMPAIRMENT || "${RELEASE_POLICY_OUTCOME:-}" == PREPARATION_ABORT ]]; then
                release_policy_finish_compensation; return $?
              fi ;;
          esac
        fi
        if [[ "$joint_rc" == 79 || "${CUTOVER_INNER_MANUAL_RECOVERY:-0}" == 1 || "${HOTCFG_SAGA_ROLLBACK_STATE:-}" == "manual_recovery" ]] \
           || [[ -n "${V5_DUAL_SLOT_RECOVERY_LOCK:-}" && ( -f "$V5_DUAL_SLOT_RECOVERY_LOCK" || -L "$V5_DUAL_SLOT_RECOVERY_LOCK" ) ]] \
           || [[ -n "${MASTER_RELEASES_ROOT:-}" && ( -f "$MASTER_RELEASES_ROOT/.manual-recovery-required" || -L "$MASTER_RELEASES_ROOT/.manual-recovery-required" ) ]]; then
          cutover_clog "  ✗ dual-slot/manual recovery_required(rc=79, joint_rc=$joint_rc, state=${HOTCFG_SAGA_ROLLBACK_STATE:-none});禁止外层补偿覆写"
          CUTOVER_RECOVERY_REQUIRED=1
          return 79
        fi
        local comp_rc=0
        cutover_compensate "joint-activate" || comp_rc=$?
        [[ "$comp_rc" == 79 || "${CUTOVER_RECOVERY_REQUIRED:-0}" == 1 ]] && return 79
        return "$comp_rc"
      fi
      if [[ -n "$CUTOVER_GATE_FAILED" ]]; then
        cutover_keep_failed "$rel"
        return 1
      fi
      cutover_persist_phase_or_compensate "restarted" "restarted" || return $?
      cutover_persist_phase_or_compensate "smoked" "smoked" || return $?
    fi
  else
    cutover_clog "STEP $step 按现有顺序重启(先 egress 槽翻转/就绪、等 ${V5_EGRESS_BIND}:${V5_EGRESS_PORT} 可连、再 master)"
    if [[ "$DRY" == 1 ]]; then
      cutover_clog "  [dry-run] $(egress_then_master_restart_cmd) (当前 egress 拓扑: $(egress_describe_topology))"
    else
      local restart_rc=0
      eval "$(egress_then_master_restart_cmd)" || restart_rc=$?
      if [[ "$restart_rc" == 79 ]]; then cutover_clog "  ✗ dual-slot recovery_required(rc=79);禁止外层补偿覆写"; return 79; fi
      if [[ "$restart_rc" != 0 ]]; then cutover_compensate "restart"; return $?; fi
      cutover_persist_phase_or_compensate "restarted" "restarted" || return $?
    fi

    step=9
    cutover_clog "STEP $step smoke: healthz ok+controlPlaneEnabled+leader; GET / oc-build == $expected_build; egress-health"
    if [[ "$DRY" == 1 ]]; then
      cutover_clog "  [dry-run] curl 127.0.0.1:${V5_PORT}/healthz | jq ok+controlPlaneEnabled+leadership=leader"
      cutover_clog "  [dry-run] curl 127.0.0.1:${V5_PORT}/ 比对 oc-build=$expected_build"
      cutover_clog "  [dry-run] curl ${V5_EGRESS_BIND}:${V5_EGRESS_PORT}/internal/v5/egress-health"
    else
      if ! cutover_gate_against_release "$rel"; then
        cutover_compensate "smoke"
        return $?
      fi
      if [[ -n "$CUTOVER_GATE_FAILED" ]]; then
        cutover_keep_failed "$rel"
        return 1
      fi
      cutover_persist_phase_or_compensate "smoked" "smoked" || return $?
    fi
  fi

  step=10
  tsum_mark G 2>/dev/null || :
  cutover_clog "STEP $step 失败则走统一补偿(本步仅在失败路径执行)"
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] 覆盖 unit 前: 武装独立 systemd-run survivor + 先落盘 phase=mutated"
    cutover_clog "  [dry-run] survivor: 未 smoked/committed 的 mutation phase 在 executor 消失时即使健康绿也二级恢复"
    cutover_clog "  [dry-run] 一级: canonicalize prev + 路径在 releases 根 + 复算 digest; restart/smoke 任一失败立刻降二级"
    cutover_clog "  [dry-run] 二级: 应急脚本原子恢复备份 unit + daemon-reload + restart + 复合健康硬门"
    cutover_clog "  [dry-run] 回滚后再失败 → 写 $MASTER_RELEASES_ROOT/.manual-recovery-required 并大声退出"
    cutover_clog "  [dry-run] 门禁失败策略 OC_V5_SELFHOST_ON_GATE_FAIL=$(gate_fail_policy)(stay: restart 后门禁失败不回滚,phase=kept-failed + 维护窗口 $(stay_window_sec)s + 列车 failed + critical 告警)"
    cutover_clog "  [dry-run] 成功路径 --disarm 必须确认 durable committed marker;失败不报告 cutover 成功"
  fi

  if [[ "$DRY" == 1 ]]; then
    cutover_clog "✓ --cutover --dry-run 执行计划结束(未改 unit / 未切 symlink / 未重启 / 未迁库 / 未武装真 survivor)"
    cutover_clog "  log=$CUTOVER_LOG"
    return 0
  fi
  if [[ "${CUTOVER_ROLLBACK:-0}" != 1 ]] && declare -F v5_selfhost_post_cutover_retention_gate >/dev/null 2>&1; then v5_selfhost_post_cutover_retention_gate "$rel" "$head" || return $?; fi
  if release_policy_enabled; then
    local finalize_rc=0
    release_policy_finalize_forward "$rel" || finalize_rc=$?
    if [[ "$finalize_rc" != 0 ]]; then
      [[ "$finalize_rc" == 86 ]] && return 86
      release_policy_keep_failed "$rel" finalization "$finalize_rc"
      return $?
    fi
  else
  cutover_persist_phase "committed" \
    || die "无法持久化 phase=committed。smoke 已通过,拒绝报告成功(survivor 仍可能误恢复)。"
  cutover_disarm_survivor \
    || die "disarm 失败: committed marker 未确认写入。smoke 已通过,拒绝报告成功。"
  clear_stay_maintenance || cutover_clog "  ⚠ 撤销 stay 维护窗口失败(到期后看护自动忽略)"
  persist_selfhost_model_authority_cutover "$rel"
  sync_boot_scripts_from "$rel"
  # Genuine saga/history is committed. Close the selected-key receipt before
  # installing a predecessor watch on an official rollback.
  cc5_activation_finalize || { cutover_clog "CC5 activation receipt unresolved; hold"; return 79; }
  sync_watch_from "$rel" \
    || cutover_clog "  ⚠ 看护同步失败(仅告警,不回滚;--smoke 会因看护漂移失败)"
  fi
  if declare -F sync_declarative_host_units_from >/dev/null 2>&1; then sync_declarative_host_units_from "$rel" || cutover_clog "  ⚠ sync_declarative_host_units_from failed (non-fatal)"; fi
  if [[ "${CUTOVER_ROLLBACK:-0}" != 1 ]] && declare -F v5_selfhost_post_committed_sync_referee >/dev/null 2>&1; then v5_selfhost_post_committed_sync_referee "$rel" "$head" || cutover_clog "  ⚠ 外置裁判刷新失败(仅告警,不回滚)"; fi
  # Keep the approved AppKit usable across busy, ABI-incompatible containers.
  # Publish from the sealed live tree, never from a worktree or a user volume.
  python3 -I -B "$SCRIPT_DIR/lib/selfhost_appkit.py" "$rel" "$OC_HOTCFG_PLATFORM_ROOT" "$MASTER_LIVE_LINK" \
    || cutover_clog "  ⚠ AppKit 技能快照刷新失败，请核对只读挂载与生效版本"
  selfhost_publish_skill_manuals "$rel" "$head"
  # Publish only the committed tuple, including rollback. Missing or incompatible
  # turn code keeps the existing single-writer container on its boot version.
  selfhost_turn_collect
  ( selfhost_turn_publish "$V5_ENV" ) \
    || cutover_clog "  ⚠ 回合代码预热未通过，继续走原有容器排空路径"
  local remote_v4_sync_cfg="${REMOTE_V4_SYNC_CONFIG:-/etc/openclaude/remote-v4-sync-nodes.json}"
  if [[ -f "$rel/scripts/agent-remote/sync-v4-nodes.py" && -f "$remote_v4_sync_cfg" ]]; then
    # The controller and its installer import Python modules from this sealed
    # tree. Do not mutate live with __pycache__ after the artifact check.
    PYTHONDONTWRITEBYTECODE=1 python3 -B "$rel/scripts/agent-remote/sync-v4-nodes.py" --config "$remote_v4_sync_cfg" 2>&1 | sed 's/^/  /' \
      || cutover_clog "  ⚠ remote-v4 节点自动同步失败(仅告警,不回滚)"
  fi
  if [[ -f "$SCRIPT_DIR/lib/selfhost_flow_bridge.py" ]]; then
    local fb_out="" fb_rc=0 fb_line=""
    fb_out="$(python3 -I -B "$SCRIPT_DIR/lib/selfhost_flow_bridge.py" "$rel" "$MASTER_LIVE_LINK" "$V5_ENV" 2>&1)" || fb_rc=$?
    if [[ -n "$fb_out" ]]; then
      while IFS= read -r fb_line; do cutover_clog "  $fb_line"; done <<<"$fb_out"
    fi
    if [[ "$fb_rc" != 0 ]]; then
      cutover_clog "  ⚠ flow-bridge 自动优雅重启未完成(rc=$fb_rc,仅告警,不回滚)"
    fi
  fi
  if [[ "${SELFHOST_SPLIT_PREPARED:-0}" == 1 ]]; then selfhost_prepared_complete "$head" "$rel" || cutover_clog "  ⚠ prepared receipt cleanup deferred"; fi
  # 收尾 GC(仅告警,不回滚):master keep 3(OCV5-376) + runtime/overlay/assets 保护集 GC。
  selfhost_prepared_gc bash "$SCRIPT_DIR/v5-release-gc.sh" \
    "$MASTER_RELEASES_ROOT" 3 \
    "$MASTER_LIVE_LINK" "$MASTER_LIVE_LINK" "$MASTER_LIVE_LINK" \
    "$MASTER_RELEASES_ROOT/.prev-release" \
    "$V5_UNIT" "$(egress_slot_unit A service)" "$(egress_slot_unit B service)" \
    '' '' '' 2>&1 | sed 's/^/  /' \
    || cutover_clog "  ⚠ master release GC 失败/安全跳过(仅告警,不回滚)"
  selfhost_prepared_gc oc_hotcfg_gc "$V5_ENV" "$OC_HOTCFG_HISTORY" 2>&1 | sed 's/^/  /' \
    || cutover_clog "  ⚠ runtime GC 失败(仅告警,不回滚)"
  wo_gc_buckets "$WEB_OVERLAY_ROOT" "$MASTER_RELEASES_ROOT" 2>&1 | sed 's/^/  /' \
    || cutover_clog "  ⚠ P0-Web overlay 桶 GC 失败(仅告警,不回滚)"
  web_assets_pool_gc 2>&1 | sed 's/^/  /' \
    || cutover_clog "  ⚠ /assets 资产池 GC 失败(仅告警,不回滚)"
  cutover_clog "✓ --cutover 完成 live → $rel"
}

case "$MODE" in
  prewarm-artifacts) cmd_prewarm_artifacts ;;
  preflight) cmd_preflight ;;
  bootstrap) cmd_bootstrap ;;
  deploy) cmd_deploy ;;
  prepare) cmd_prepare ;;
  build-master-only) cmd_build_master_only ;;
  cutover) cmd_cutover ;;
  rollback) cmd_rollback ;;
  smoke) cmd_smoke ;;
  status) cmd_status ;;
  p0-web) cmd_p0_web ;;
  p0-web-revert) cmd_p0_web_revert ;;
  p0-web-status) cmd_p0_web_status ;;
  *) die "内部错误:未知 MODE=$MODE" ;;
esac
