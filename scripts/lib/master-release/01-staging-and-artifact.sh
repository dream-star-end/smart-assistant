# shellcheck shell=bash
# Sourced by scripts/v5-selfhost-master-release-lib.sh (01-staging-and-artifact.sh); do not execute directly.

# 只允许删除「本进程创建、仍是同一 inode」的 ${MASTER_RELEASES_ROOT}/.staging-*。
# 任何规范化失败 / 越界 / inode 漂移 → 拒绝 rm。
cleanup_master_staging() {
  local candidate canon root_canon parent parent_dev root_dev st_dev st_ino
  local live_canon worktree_canon
  reap_master_build_jobs
  # 门的临时测试库、临时目录跟 staging 同生命周期:所有失败路径(含 EXIT trap)都经过这里。
  # 测试库要用 staging 里的 node_modules/pg 删,所以排在删 staging 之前。
  master_gate_db_drop
  cleanup_master_gate_tmpdir
  candidate="${MASTER_STAGING:-}"
  MASTER_STAGING=""
  if [[ -z "$candidate" ]]; then
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  if [[ ! -d "$candidate" ]]; then
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  canon="$(readlink -f -- "$candidate" 2>/dev/null || true)"
  root_canon="$(readlink -f -- "$MASTER_RELEASES_ROOT" 2>/dev/null || true)"
  if [[ -z "$canon" || -z "$root_canon" || ! -d "$canon" || ! -d "$root_canon" ]]; then
    mlog "cleanup: 无法规范化 staging/releases root,拒绝 rm candidate=$candidate"
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  case "$canon" in
    "${root_canon}"/.staging-*) ;;
    *)
      mlog "cleanup: 拒绝 rm 非 ${root_canon}/.staging-* 路径: $canon"
      MASTER_STAGING_DEV=""
      MASTER_STAGING_INO=""
      return 0
      ;;
  esac
  if [[ "$canon" == "$root_canon" ]]; then
    mlog "cleanup: 拒绝 rm releases root"
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  live_canon="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  worktree_canon="$(readlink -f -- "${REPO_ROOT:-}" 2>/dev/null || true)"
  if [[ -n "$live_canon" && "$canon" == "$live_canon" ]]; then
    mlog "cleanup: 拒绝 rm live 目标 $canon"
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  if [[ -n "$worktree_canon" && "$canon" == "$worktree_canon" ]]; then
    mlog "cleanup: 拒绝 rm 工作树 $canon"
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  parent="$(dirname -- "$canon")"
  if [[ "$parent" != "$root_canon" ]]; then
    mlog "cleanup: parent=$parent 不是 releases root,拒绝 rm"
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  parent_dev="$(stat -c '%d' -- "$parent" 2>/dev/null || true)"
  root_dev="$(stat -c '%d' -- "$root_canon" 2>/dev/null || true)"
  if [[ -z "$parent_dev" || "$parent_dev" != "$root_dev" ]]; then
    mlog "cleanup: parent/dev 与 releases root 不一致,拒绝 rm"
    MASTER_STAGING_DEV=""
    MASTER_STAGING_INO=""
    return 0
  fi
  st_dev="$(stat -c '%d' -- "$canon" 2>/dev/null || true)"
  st_ino="$(stat -c '%i' -- "$canon" 2>/dev/null || true)"
  if [[ -n "${MASTER_STAGING_DEV:-}" && -n "${MASTER_STAGING_INO:-}" ]]; then
    if [[ "$st_dev" != "$MASTER_STAGING_DEV" || "$st_ino" != "$MASTER_STAGING_INO" ]]; then
      mlog "cleanup: inode/dev 与创建时不一致,拒绝 rm (now=$st_dev:$st_ino want=$MASTER_STAGING_DEV:$MASTER_STAGING_INO)"
      MASTER_STAGING_DEV=""
      MASTER_STAGING_INO=""
      return 0
    fi
  fi
  mlog "  清理未完成的 staging: $canon"
  rm -rf -- "$canon"
  MASTER_STAGING_DEV=""
  MASTER_STAGING_INO=""
}

# ── 发布门 tsx 编译缓存按次隔离(OCV5-357)──────────────────────────────
# tsx 把编译结果缓存在 os.tmpdir()/tsx-<euid>,键里含源文件绝对路径,所以每个
# .staging-* 都会写一整份副本;tsx 自己只删 8 天前的条目,而且每次查找都线性扫描
# 整个目录清单。release 8(2026-10-09)时 /tmp/tsx-0 有 2.5GB / 12.8 万个文件,
# 冷编译从 12s 拖到 34s,OCV5-187 callback payload hash WS 证明的 30s 上限被打穿。
# 做法:staging 里的门全部用本次构建私有的 TMPDIR,构建结束(成功或失败)就删;
# 进程被 kill -9 留下的目录由下一次构建按 pid 清掉。门本身和超时都不改。
create_master_gate_tmpdir() {
  sweep_stale_master_gate_tmpdirs
  MASTER_GATE_TMPDIR="$(mktemp -d "${MASTER_GATE_TMP_PREFIX}.$$.XXXXXX")" || {
    MASTER_GATE_TMPDIR=""
    return 1
  }
  chmod 0700 -- "$MASTER_GATE_TMPDIR"
}

# 只删本进程(名字里的 pid == $$)建的、不是符号链接的目录。
cleanup_master_gate_tmpdir() {
  local d="${MASTER_GATE_TMPDIR:-}"
  MASTER_GATE_TMPDIR=""
  [[ -n "$d" ]] || return 0
  case "$d" in
    "${MASTER_GATE_TMP_PREFIX}.$$."*) ;;
    *)
      mlog "cleanup: 拒绝 rm 非本次构建的门临时目录: $d"
      return 0
      ;;
  esac
  [[ -d "$d" && ! -L "$d" ]] || return 0
  rm -rf -- "$d"
}

# 上一次构建被 kill -9 时 EXIT trap 不会跑。pid 还在(/proc/<pid> 存在)的一律不碰。
sweep_stale_master_gate_tmpdirs() {
  local d pid uid
  uid="$(id -u)"
  for d in "${MASTER_GATE_TMP_PREFIX}".*; do
    [[ -d "$d" && ! -L "$d" ]] || continue
    [[ "$(stat -c '%u' -- "$d" 2>/dev/null || true)" == "$uid" ]] || continue
    pid="${d#"${MASTER_GATE_TMP_PREFIX}".}"
    pid="${pid%%.*}"
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    [[ "$pid" != "$$" && ! -e "/proc/$pid" ]] || continue
    mlog "  清理残留的门临时目录(pid $pid 已退出): $d"
    rm -rf -- "$d"
  done
}

# ── Box 门假失败治理(OCV5-557)──────────────────────────────────────────
# FINDINGS-20261021:7 天 16 次 Box 相关门失败,没有一次是真缺陷。根因两类:门里的绝对时间窗口
# 在负载 20–45 时越界;门共用的 openclaude_test 被别的会话的 integ 测试重建、加锁。这里只管调度和记录:
#   - Box 门前先等后台 runtime 构建收尾(不并行),再等主机空闲(load1<8、没有别的会话在跑全量测试),有上限;
#   - 每班列车一个临时测试库,门跑完即删;共享测试库只用来连到同一实例,绝不重置或删除;
#   - 每次跑门前按负载算等待倍数 clamp(load1/8, 1, 3) 传给门,写进 summary;
#   - 门失败时只看门自己打印的 [gate-failure] 行:全部在白名单里才重跑一次,两次日志都留,重跑写进 summary。
# 门的断言、计数都不在这里;倍数只放大门里的等待预算,上限 3 倍。
MASTER_BOX_GATE_LOAD_MAX=8          # 16 核的一半(用户 2026-10-21 定),不读环境变量
MASTER_GATE_LOAD_SCALE_MAX=3        # 同上
MASTER_GATE_IDLE_TIMEOUT_S="${MASTER_GATE_IDLE_TIMEOUT_S:-900}"
MASTER_GATE_IDLE_POLL_S="${MASTER_GATE_IDLE_POLL_S:-15}"
MASTER_GATE_LOADAVG="${MASTER_GATE_LOADAVG:-/proc/loadavg}"
MASTER_GATE_TEST_LOCK_DIR="${MASTER_GATE_TEST_LOCK_DIR:-/var/lock}"
MASTER_GATE_PROC_ROOT="${MASTER_GATE_PROC_ROOT:-/proc}"
MASTER_GATE_ATTEMPT_DIR="${MASTER_GATE_ATTEMPT_DIR:-}"
MASTER_GATE_LOAD_SCALE=1
# 门打印的 [gate-failure] 行(去掉前缀后)整行匹配其一才算已知假失败。
MASTER_GATE_FLAKY_SIGNATURES=(
  'Query read timeout'
  'relation "agent_containers" does not exist'
  'BOX_SUCCESS_GATE_DEADLINE'
  '\[box-incident-proofs\] LARGE_LINE_CLOSE_still-running'
  '\[box-incident-proofs\] LARGE_LINE_REFUSED_HOST_LEFT_RUNNING'
  # 一次 stop 都没收到(calls 里只有 idle-proof);收到两次 stop 是真失败,不在这里
  '\[box-incident-proofs\] CONFIG_PARKED_TURN_NOT_STOPPED_(/internal/box/idle-proof(,/internal/box/idle-proof)*)?'
  'SEARCH_CLI_PROCESS_FAILED exit=null'
)
# success recovery 的 supervisor 在 worker 失败时报这一行;它本身不是原因,原因看 worker 的那行。
MASTER_GATE_FLAKY_WRAPPER='BOX_SUCCESS_GATE_WORKER code=1 signal=none'
# 临时测试库(本进程建,只有 gateTestDb.mjs 认得的登记才能删)。
MASTER_GATE_DB_URL=""
MASTER_GATE_DB_NAME=""
MASTER_GATE_DB_STAGING=""

master_gate_base_dsn() {
  printf '%s' "${OC_V5_PROOF_TEST_DATABASE_URL:-postgres://test:test@127.0.0.1:55432/openclaude_test}"
}

master_gate_load1() {
  local a="" rest=""
  read -r a rest <"$MASTER_GATE_LOADAVG" 2>/dev/null || a=""
  if [[ "$a" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    if [[ "${MASTER_GATE_ADMISSION_BUDGET:-0}" == 1 && -n "${MASTER_GATE_LOAD_BUDGET_DIR:-}" ]]; then
      master_gate_admission_load1 "$a"
    else
      printf '%s' "$a"
    fi
  fi
  return 0
}

# 等待倍数 = clamp(load1/8, 1, 3),两位小数;读不到负载按 1。
master_gate_load_scale() {
  local l MASTER_GATE_ADMISSION_BUDGET=0
  l="$(master_gate_load1)"
  if [[ -z "$l" ]]; then printf '1.00'; return 0; fi
  awk -v l="$l" -v d="$MASTER_BOX_GATE_LOAD_MAX" -v m="$MASTER_GATE_LOAD_SCALE_MAX" \
    'BEGIN { s = l / d; if (s < 1) s = 1; if (s > m) s = m; printf "%.2f", s }'
}

# 主机不空闲的原因(空闲时什么都不打印):负载、被持有的 test-mutex 锁、npm test 类进程。
# 锁只用 flock -n 试探后立即放开,不新建锁文件;进程只读 /proc/<pid>/cmdline,不 pgrep/pkill。
master_gate_busy_reason() {
  local l f name rc pid cmd reasons=() args=()
  l="$(master_gate_load1)"
  if [[ -z "$l" ]]; then
    reasons+=("load1=unreadable")
  elif awk -v l="$l" -v m="$MASTER_BOX_GATE_LOAD_MAX" 'BEGIN { exit !(l >= m) }'; then
    reasons+=("load1=$l>=$MASTER_BOX_GATE_LOAD_MAX")
  fi
  for f in "$MASTER_GATE_TEST_LOCK_DIR"/oc-test-*.lock; do
    [[ -f "$f" && ! -L "$f" ]] || continue
    rc=0
    { flock -n -E 75 7 7<"$f"; } 2>/dev/null || rc=$?
    [[ "$rc" == 75 ]] || continue
    name="${f##*/oc-test-}"
    reasons+=("test-mutex:${name%.lock}")
  done
  for f in "$MASTER_GATE_PROC_ROOT"/[0-9]*/cmdline; do
    pid="${f%/cmdline}"
    pid="${pid##*/}"
    [[ "$pid" != "$$" && "$pid" != "${BASHPID:-}" ]] || continue
    args=()
    { mapfile -d '' -t args <"$f"; } 2>/dev/null || continue
    (( ${#args[@]} > 0 )) || continue
    # An idle host can have a long-lived bash -c script *mentioning* npm
    # tests (e.g. "... && (npm run check:v5:incidents) ..."). Only the npm
    # process itself, including npm's rewritten argv[0], is a busy signal.
    cmd=" ${args[*]} "
    if [[ "${args[0]##*/}" == node || "${args[0]##*/}" == nodejs ]]; then
      local i=1
      while [[ "${args[i]:-}" == --* && "${args[i]}" != --eval && "${args[i]}" != --print ]]; do
        i=$((i + 1))
      done
      cmd=" ${args[*]:i} "
    fi
    if [[ "$cmd" =~ ^[[:space:]]([^[:space:]]*/)?npm(-cli\.js)?[[:space:]]+(test|run[[:space:]]+(test|check:v5)[^[:space:]]*)[[:space:]] ]]; then
      reasons+=("pid$pid:${BASH_REMATCH[0]//[[:space:]]/ }")
    fi
  done
  (( ${#reasons[@]} == 0 )) || printf '%s' "${reasons[*]:0:6}"
  return 0
}

master_gate_wait_host_idle() { # <why> [pinned SHA only at a clean admission boundary]
  local why="$1" t0 now reason="" MASTER_GATE_ADMISSION_BUDGET=1
  local limit="$MASTER_GATE_IDLE_TIMEOUT_S"
  # A worker has already sampled the host. Yield a lost cold-admission race
  # quickly instead of reserving the machine for 15 minutes. Never shorten
  # the post-build wait (discarding work) or a rerun after a failed gate.
  if [[ "$why" == admission && "${2:-}" == "${LEASE_TARGET_SHA:-}" && -n "${2:-}" &&
        "${LEASE_CAPACITY_OWNER:-}" == worker:* && "${MODE:-}" == deploy &&
        "${PLATFORM_FROM_HEAD:-0}" == 1 && "$limit" -gt 30 ]]; then limit=30; fi
  t0="$(date +%s)"
  while :; do
    reason="$(master_gate_busy_reason)" || return 1
    [[ -n "$reason" ]] || break
    now="$(date +%s)"
    if (( now - t0 >= limit )); then
      tsum_note "hostIdle.$why.timeout" "$reason" 2>/dev/null || :
      if [[ -n "${2:-}" && ( "$why" == admission || "$why" == box-gates ) &&
            "$reason" =~ ^(load1=[0-9]+([.][0-9]+)?\>=[0-9]+|test-mutex:.+|pid[0-9]+:) ]] &&
         selfhost_capacity_defer "$2" host-idle; then
        mlog "  宿主仍忙，$why 已保票延期:$reason"
        exit 75
      fi
      mlog "✗ 主机持续繁忙 $((now - t0))s(上限 ${limit}s),$why 不发车:$reason"
      return 1
    fi
    mlog "  ⏳ 主机繁忙,$why 暂不发车(已等 $((now - t0))s):$reason"
    sleep "$MASTER_GATE_IDLE_POLL_S"
  done
  now="$(date +%s)"
  tsum_note "hostIdle.$why.waitSec" "$((now - t0))" 2>/dev/null || :
  tsum_note "hostIdle.$why.load1" "$(master_gate_load1)" 2>/dev/null || :
  mlog "  主机空闲(load1=$(master_gate_load1) < $MASTER_BOX_GATE_LOAD_MAX,没有别的会话在跑全量测试),$why 等了 $((now - t0))s"
  return 0
}

master_gate_db_create() { # <staging>
  local staging="$1" url
  ( cd "$staging" && OC_V5_GATE_BASE_DSN="$(master_gate_base_dsn)" node scripts/lib/gateTestDb.mjs sweep ) \
    || mlog "  (清扫残留的门测试库失败,不影响本次)"
  url="$(cd "$staging" && OC_V5_GATE_BASE_DSN="$(master_gate_base_dsn)" node scripts/lib/gateTestDb.mjs create "$$")" || return 1
  [[ "$url" =~ /(ocv5_gate_[0-9]+_[0-9a-f]{12}_test)$ ]] || return 1
  MASTER_GATE_DB_URL="$url"
  MASTER_GATE_DB_NAME="${BASH_REMATCH[1]}"
  MASTER_GATE_DB_STAGING="$staging"
  tsum_note gateDb "$MASTER_GATE_DB_NAME" 2>/dev/null || :
  mlog "  本班列车独立测试库 $MASTER_GATE_DB_NAME(Box 门跑完即删;共享测试库不再给 Box 门用)"
}

# 失败路径也走这里(cleanup_master_staging 在删 staging 之前调用)。删不掉只告警:下一班按登记清扫。
master_gate_db_drop() {
  local name="$MASTER_GATE_DB_NAME" staging="$MASTER_GATE_DB_STAGING"
  MASTER_GATE_DB_URL=""
  MASTER_GATE_DB_NAME=""
  MASTER_GATE_DB_STAGING=""
  [[ -n "$name" ]] || return 0
  if [[ -d "$staging" ]] && ( cd "$staging" && OC_V5_GATE_BASE_DSN="$(master_gate_base_dsn)" \
      node scripts/lib/gateTestDb.mjs drop "$name" ); then
    mlog "  已删除本班列车测试库 $name"
  else
    mlog "  ⚠ 删除测试库 $name 失败;下一班列车会按登记清扫"
  fi
  return 0
}

master_gate_attempt_log() { # <gate> <attempt>
  local gate="$1" n="$2" dir tid=""
  if declare -F tsum_train_id >/dev/null; then tid="$(tsum_train_id)"; fi
  if [[ -n "$MASTER_GATE_ATTEMPT_DIR" ]]; then
    dir="$MASTER_GATE_ATTEMPT_DIR"
  elif [[ -n "$tid" ]]; then
    dir="${OC_V5_TRAIN_SUMMARY_DIR:-${OC_V5_LEASE_LOG_DIR:-/opt/openclaude/tmp/lease-trains}}"
  else
    dir=/opt/openclaude/tmp/box-gate-attempts
  fi
  mkdir -p -- "$dir" || return 1
  printf '%s/%s.%s.attempt%s.log' "$dir" "${tid:-manual-$$-$(date -u +%Y%m%dT%H%M%SZ)}" "$gate" "$n"
}

# 已知假失败:门打印了至少一条 [gate-failure],每条都在白名单里(或是 success recovery 包装行),
# 且至少一条在白名单里。打印第一条白名单签名。别的失败(断言、清理、超总时限、被信号杀)一律不重试。
master_gate_flaky_signature() { # <attempt-log>
  local line re sig="" known
  local -a lines=()
  mapfile -t lines < <(sed -n 's/^\[gate-failure\] //p' "$1" 2>/dev/null)
  (( ${#lines[@]} > 0 )) || return 1
  for line in "${lines[@]}"; do
    known=0
    for re in "${MASTER_GATE_FLAKY_SIGNATURES[@]}"; do
      if [[ "$line" =~ ^(${re})$ ]]; then
        known=1
        [[ -n "$sig" ]] || sig="$line"
        break
      fi
    done
    [[ "$known" == 1 || "$line" == "$MASTER_GATE_FLAKY_WRAPPER" ]] || return 1
  done
  [[ -n "$sig" ]] || return 1
  printf '%s' "$sig"
}

# 失败尝试的首错签名(第一条 [gate-failure] 行;没有就记退出码),写进 train summary 时首跑与重跑分开(OCV5-583)。
master_gate_first_failure() { # <attempt-log> <rc>
  local line=""
  line="$(sed -n '/^\[gate-failure\] /{s/^\[gate-failure\] //p;q;}' "$1" 2>/dev/null)" || line=""
  [[ -n "$line" ]] || line="rc=$2 (no [gate-failure] line)"
  printf '%s' "${line:0:200}"
}

# 跑一道可重跑的门:最多两次,第二次只在第一次是已知假失败时才跑。rc 0 = 某一次通过。
master_gate_retryable() { # <gate> <command...>
  local gate="$1" n log first="" rcf rc sig
  shift
  for n in 1 2; do
    MASTER_GATE_LOAD_SCALE="$(master_gate_load_scale)"
    if [[ "$n" == 1 ]]; then
      tsum_note "loadScale.$gate" "$MASTER_GATE_LOAD_SCALE" 2>/dev/null || :
    else
      tsum_note "loadScale.$gate.retry" "$MASTER_GATE_LOAD_SCALE" 2>/dev/null || :
    fi
    log="$(master_gate_attempt_log "$gate" "$n")" || { mlog "✗ [$gate] 建不了尝试日志目录"; return 1; }
    [[ "$n" == 2 && -n "$first" ]] && log="${first%.attempt1.log}.attempt2.log"
    [[ "$n" == 1 ]] && first="$log"
    rcf="$(mktemp "${MASTER_GATE_TMPDIR:-/tmp}/gate-rc.XXXXXX")" || return 1
    mlog "  [$gate] 第 $n 次,等待倍数 ×$MASTER_GATE_LOAD_SCALE(load1=$(master_gate_load1)),日志 $log"
    { rc=0; "$@" 2>&1 || rc=$?; printf '%s\n' "$rc" >"$rcf"; } | tee -- "$log" >&2
    rc="$(cat -- "$rcf" 2>/dev/null)"
    rm -f -- "$rcf"
    [[ "$rc" =~ ^[0-9]+$ ]] || rc=1
    [[ "$rc" == 0 ]] || tsum_note "gateFailure.$gate.attempt$n" "$(master_gate_first_failure "$log" "$rc")" 2>/dev/null || :
    if [[ "$rc" == 0 ]]; then
      if [[ "$n" == 2 ]]; then
        tsum_note "retry.$gate.result" passed 2>/dev/null || :
        mlog "  [$gate] 重跑通过(第 1 次的已知假失败见 $first)"
      fi
      return 0
    fi
    if [[ "$n" == 2 ]]; then
      tsum_note "retry.$gate.result" failed 2>/dev/null || :
      mlog "✗ [$gate] 重跑仍失败,按硬失败处理"
      return 1
    fi
    if ! sig="$(master_gate_flaky_signature "$log")"; then
      mlog "  [$gate] 失败原因不在已知假失败白名单里 → 不重跑"
      return 1
    fi
    tsum_note "retry.$gate" "$sig" 2>/dev/null || :
    tsum_note "retry.$gate.attempt1Log" "$log" 2>/dev/null || :
    mlog "  ⟳ [$gate] 已知假失败「$sig」→ 等主机空闲后重跑一次(第 1 次日志保留在 $log)"
    master_gate_wait_host_idle "retry.$gate" || return 1
  done
}

# 商业版 release_artifact_digest 的本地化抄本(无 SSH)。.complete 不计入。
# OCV5-775: 保持 openclaude-release-artifact-v2\0 字节级输出与前后双快照/fstat 校验完全不变,
# 用有界单读线程预取 + 2MiB 批量喂入 GIL-free SHA256_Update 重叠 VFS 读取与哈希计算。
release_artifact_digest() { # <absolute-release-root>
  local root="$1"
  [[ -d "$root" && ! -L "$root" ]] || {
    echo "FATAL: release artifact root 非真实目录:$root" >&2
    return 1
  }
  python3 - "$root" <<'PY'
import hashlib
import os
import queue
import stat
import sys
import threading

root = os.fsencode(os.path.abspath(sys.argv[1]))
if not os.path.isdir(root) or os.path.islink(root):
    raise SystemExit("FATAL: release artifact root is not a real directory")

def identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid,
            st.st_size, st.st_mtime_ns, st.st_ctime_ns)

def snapshot_tree():
    root_stat = os.lstat(root)
    if not stat.S_ISDIR(root_stat.st_mode):
        raise RuntimeError("release artifact root changed type")
    rows = []

    def collect(directory, prefix=b""):
        with os.scandir(directory) as scan:
            for entry in scan:
                name = entry.name
                rel = name if not prefix else prefix + b"/" + name
                if rel == b".complete":
                    continue
                st = entry.stat(follow_symlinks=False)
                mode = st.st_mode
                if not (stat.S_ISREG(mode) or stat.S_ISDIR(mode) or stat.S_ISLNK(mode)):
                    raise RuntimeError(f"non-regular release entry: {os.fsdecode(rel)!r}")
                rows.append((rel, entry.path, identity(st)))
                if stat.S_ISDIR(mode):
                    collect(entry.path, rel)

    collect(root)
    rows.sort(key=lambda item: item[0])
    return identity(root_stat), rows

def append_field(buf, value):
    if isinstance(value, str):
        value = value.encode("ascii")
    buf += len(value).to_bytes(8, "big")
    buf += value

root_before, entries = snapshot_tree()
digest = hashlib.sha256(b"openclaude-release-artifact-v2\0")

root_stat = os.lstat(root)
if identity(root_stat) != root_before:
    raise RuntimeError("release artifact root changed before digest")
hdr = bytearray()
append_field(hdr, b"D")
append_field(hdr, b"")
append_field(hdr, str(stat.S_IMODE(root_stat.st_mode)))
append_field(hdr, str(root_stat.st_uid))
append_field(hdr, str(root_stat.st_gid))
digest.update(hdr)

q = queue.Queue(maxsize=16)
stop_ev = threading.Event()
O_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
BATCH_BYTES = 2 * 1024 * 1024

def put_q(item):
    while not stop_ev.is_set():
        try:
            q.put(item, timeout=0.2)
            return True
        except queue.Full:
            continue
    return False

def reader():
    try:
        buf = bytearray()
        for rel, absolute, before in entries:
            if stop_ev.is_set():
                return
            st = os.lstat(absolute)
            if identity(st) != before:
                raise RuntimeError(f"release entry changed during digest: {os.fsdecode(rel)!r}")
            mode = st.st_mode
            mode_s = str(stat.S_IMODE(mode))
            uid_s = str(st.st_uid)
            gid_s = str(st.st_gid)
            if stat.S_ISREG(mode):
                append_field(buf, b"F")
                append_field(buf, rel)
                append_field(buf, mode_s)
                append_field(buf, uid_s)
                append_field(buf, gid_s)
                append_field(buf, str(st.st_size))
                fd = os.open(absolute, O_FLAGS)
                closed = False
                try:
                    if identity(os.fstat(fd)) != before:
                        raise RuntimeError(f"release file changed before open: {os.fsdecode(rel)!r}")
                    while chunk := os.read(fd, 1048576):
                        buf += chunk
                        if len(buf) >= BATCH_BYTES:
                            if not put_q(("DATA", buf)):
                                return
                            buf = bytearray()
                    if identity(os.fstat(fd)) != before:
                        raise RuntimeError(f"release file changed while open: {os.fsdecode(rel)!r}")
                    os.close(fd)
                    closed = True
                    if identity(os.lstat(absolute)) != before:
                        raise RuntimeError(f"release entry changed while hashing: {os.fsdecode(rel)!r}")
                finally:
                    if not closed:
                        os.close(fd)
            elif stat.S_ISDIR(mode):
                append_field(buf, b"D")
                append_field(buf, rel)
                append_field(buf, mode_s)
                append_field(buf, uid_s)
                append_field(buf, gid_s)
                if identity(os.lstat(absolute)) != before:
                    raise RuntimeError(f"release entry changed while hashing: {os.fsdecode(rel)!r}")
            elif stat.S_ISLNK(mode):
                target = os.readlink(absolute)
                if identity(os.lstat(absolute)) != before:
                    raise RuntimeError(f"release entry changed while hashing: {os.fsdecode(rel)!r}")
                append_field(buf, b"L")
                append_field(buf, rel)
                append_field(buf, mode_s)
                append_field(buf, uid_s)
                append_field(buf, gid_s)
                append_field(buf, target)
            else:
                raise RuntimeError(f"non-regular release entry: {os.fsdecode(rel)!r}")
            if len(buf) >= BATCH_BYTES:
                if not put_q(("DATA", buf)):
                    return
                buf = bytearray()
        if buf and not put_q(("DATA", buf)):
            return
        put_q(("DONE",))
    except BaseException as exc:
        put_q(("ERR", exc))

worker = threading.Thread(target=reader, daemon=True)
worker.start()
try:
    while True:
        msg = q.get()
        tag = msg[0]
        if tag == "DATA":
            digest.update(msg[1])
        elif tag == "DONE":
            break
        elif tag == "ERR":
            raise msg[1]
finally:
    stop_ev.set()
    worker.join(timeout=5)

root_after, entries_after = snapshot_tree()
before_signature = [(rel, before) for rel, _absolute, before in entries]
after_signature = [(rel, after) for rel, _absolute, after in entries_after]
if root_after != root_before or after_signature != before_signature:
    raise RuntimeError("release tree changed during digest")

print(digest.hexdigest())
PY
}

# 只收紧 nlink==1 的文件 + 子目录。禁止改共享 inode(会污染 donor / 工作树)。
# tsx 缓存写在 /tmp/tsx-${euid},不写 node_modules,0444 不会让 tsx 起不来。
# 保留原可执行位:nlink==1 且已有 +x 的文件用 0555,否则后续从该 rel 硬链 donor 时
# staging 内 tsc/vite 会 Permission denied。
harden_unique_release_tree() { # <staging-root>
  local root="$1"
  [[ -d "$root" && ! -L "$root" ]] || return 1
  chown 0:0 -- "$root" || return 1
  # 根目录先保持可写,以便随后落 .complete;子目录与独立 inode 单遍 scandir 收紧。
  python3 - "$root" <<'PY'
import os
import stat
import sys

root = os.fsencode(os.path.abspath(sys.argv[1]))
if not os.path.isdir(root) or os.path.islink(root):
    raise SystemExit(1)

def walk(directory):
    with os.scandir(directory) as scan:
        for entry in scan:
            st = entry.stat(follow_symlinks=False)
            mode = st.st_mode
            if stat.S_ISLNK(mode):
                continue
            if stat.S_ISDIR(mode):
                walk(entry.path)
                if stat.S_IMODE(mode) != 0o555:
                    os.chmod(entry.path, 0o555)
            elif stat.S_ISREG(mode) and st.st_nlink == 1:
                target = 0o555 if (mode & 0o111) else 0o444
                if stat.S_IMODE(mode) != target:
                    os.chmod(entry.path, target)

walk(root)
PY
}

# 硬链复用 donor 的根 node_modules 以及所有工作区嵌套 node_modules(packages/*/node_modules、
# packages/channels/*/node_modules)。仅复制真实目录(拒绝 symlink)，且要求目标父目录存在于 staging。
copy_master_donor_node_modules() { # <donor> <staging>
  local donor="$1" staging="$2" src_nm rel_nm dst_nm dst_parent nullglob_was=0
  [[ -d "$donor/node_modules" && ! -L "$donor/node_modules" ]] || return 1
  cp -al -- "$donor/node_modules" "$staging/node_modules" || return 1
  shopt -q nullglob && nullglob_was=1
  shopt -s nullglob
  for src_nm in "$donor"/packages/*/node_modules "$donor"/packages/channels/*/node_modules; do
    [[ -d "$src_nm" && ! -L "$src_nm" ]] || continue
    rel_nm="${src_nm#"$donor"/}"
    dst_nm="$staging/$rel_nm"
    dst_parent="$(dirname "$dst_nm")"
    [[ -d "$dst_parent" && ! -e "$dst_nm" && ! -L "$dst_nm" ]] || continue
    if ! cp -al -- "$src_nm" "$dst_nm"; then
      (( nullglob_was )) || shopt -u nullglob
      return 1
    fi
  done
  (( nullglob_was )) || shopt -u nullglob
  # Check the actual copied layout too: a matching source cannot prove that
  # the staging loop copied every workspace dependency.
  if [[ -f "$staging/packages/web-react/package.json" ]]; then
    master_web_donor_matches "$staging/package-lock.json" "$staging" || return 1
  fi
  return 0
}

# 从已 harden 的 donor 硬链过来后,tsc/vite 可能是 0444。不能 chmod 共享 inode。
# 把不可执行的工具链文件拆成 staging 私有副本再 +x,donor 不变。
break_hardlink_restore_exec() { # <staging>
  local staging="$1"
  python3 - "$staging" <<'PY'
import os
import shutil
import stat
import sys

root = os.path.abspath(sys.argv[1])
broken = 0
scan_roots = [os.path.join(root, "node_modules")]
for pkg_parent in (os.path.join(root, "packages"), os.path.join(root, "packages", "channels")):
    if os.path.isdir(pkg_parent):
        for name in os.listdir(pkg_parent):
            cand = os.path.join(pkg_parent, name, "node_modules")
            if os.path.isdir(cand) and not os.path.islink(cand):
                scan_roots.append(cand)
bin_dirs = []
for start in scan_roots:
    for dirpath, dirnames, _filenames in os.walk(start, followlinks=False):
        if os.path.basename(dirpath) == ".bin":
            bin_dirs.append(dirpath)
            dirnames[:] = []
for bdir in bin_dirs:
    try:
        names = os.listdir(bdir)
    except OSError:
        continue
    for name in names:
        path = os.path.join(bdir, name)
        try:
            real = os.path.realpath(path)
            st = os.stat(real)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        if st.st_mode & 0o111:
            continue
        tmp = real + ".exectmp.%d" % os.getpid()
        shutil.copy2(real, tmp)
        os.chmod(tmp, 0o0555)
        os.replace(tmp, real)
        broken += 1
sys.stderr.write("broke-hardlink-exec=%d bin_dirs=%d\n" % (broken, len(bin_dirs)))
PY
}

write_strong_release_marker_local() { # <release-root> <full-sha> <short-sha> <builtAt> <schema>
  local root="$1" full_sha="$2" short_sha="$3" built_at="$4" schema="$5"
  local metadata_sha artifact_sha marker_tmp root_uid root_gid root_mode marker_uid marker_gid marker_mode
  [[ "$full_sha" =~ ^[0-9a-f]{40}$ && "$short_sha" =~ ^[0-9a-f]{7,40}$ \
    && "$full_sha" == "$short_sha"* && "$built_at" =~ ^[0-9]{8}-[0-9]{6}$ \
    && "$schema" =~ ^[1-9][0-9]*$ ]] || {
    echo 'FATAL: strong release identity 参数非法' >&2
    return 1
  }
  [[ -d "$root" && ! -L "$root" ]] || {
    echo 'FATAL: strong release root 非法' >&2
    return 1
  }
  host_log_policy_require_bundle "$root" || return $?
  model_policy_require_bundle "$root" || return $?
  chown 0:0 -- "$root" || return 1
  chmod go-w -- "$root" || return 1
  read -r root_uid root_gid root_mode < <(stat -Lc '%u %g %a' -- "$root")
  [[ "$root_uid" == 0 && "$root_gid" == 0 && $((8#$root_mode & 8#22)) -eq 0 ]] || {
    echo "FATAL: strong release root ownership/mode 不可信:$root" >&2
    return 1
  }
  test -f "$root/package.json"
  test -d "$root/node_modules"
  test -d "$root/node_modules/tsx"
  test -f "$root/VERSION.json"
  test -f "$root/packages/web-react/dist/index.html"
  test -f "$root/deploy/v5/release-metadata.json"
  grep -q 'name="oc-build"' "$root/packages/web-react/dist/index.html" \
    || { echo 'FATAL: dist/index.html 缺 oc-build meta' >&2; return 1; }
  [[ "$(jq -er '.commit | select(type == "string")' "$root/VERSION.json")" == "$short_sha" ]] || {
    echo 'FATAL: VERSION.commit 与 pinned source short SHA 不一致' >&2
    return 1
  }
  metadata_sha="$(sha256sum -- "$root/deploy/v5/release-metadata.json" | cut -d' ' -f1)"
  artifact_sha="$(release_artifact_digest "$root")"
  [[ "$metadata_sha" =~ ^[0-9a-f]{64}$ && "$artifact_sha" =~ ^[0-9a-f]{64}$ ]] || return 1
  marker_tmp="${root}.complete.$$"
  if ! jq -n \
    --argjson schemaVersion "$schema" \
    --arg sourceCommit "$full_sha" \
    --arg builtAt "$built_at" \
    --arg metadataSha256 "$metadata_sha" \
    --arg artifactSha256 "$artifact_sha" \
    '{schemaVersion:$schemaVersion,sourceCommit:$sourceCommit,builtAt:$builtAt,
      metadataSha256:$metadataSha256,artifactSha256:$artifactSha256,
      flavorGuardGeneration:1,hostLogPolicyGeneration:1,modelAvailabilityPolicyGeneration:1}' >"$marker_tmp"; then
    rm -f -- "$marker_tmp"
    return 1
  fi
  chmod 0644 "$marker_tmp" || { rm -f -- "$marker_tmp"; return 1; }
  chown 0:0 "$marker_tmp" || { rm -f -- "$marker_tmp"; return 1; }
  mv -f -- "$marker_tmp" "$root/.complete" || { rm -f -- "$marker_tmp"; return 1; }
  read -r marker_uid marker_gid marker_mode < <(stat -Lc '%u %g %a' -- "$root/.complete")
  [[ "$marker_uid" == 0 && "$marker_gid" == 0 && "$marker_mode" == 644 ]] || {
    echo "FATAL: strong release marker ownership/mode 不可信:$root/.complete" >&2
    return 1
  }
  [[ "$(release_artifact_digest "$root")" == "$artifact_sha" ]] || {
    echo "FATAL: strong release tree changed while publishing marker:$root" >&2
    return 1
  }
  BUILT_MASTER_RELEASE_DIR="$root"
  BUILT_MASTER_RELEASE_ARTIFACT_SHA256="$artifact_sha"
}

release_dir_is_poisoned() { # <dir>
  local cand="$1"
  case "$cand" in
    *.poisoned) return 0 ;;
  esac
  [[ -e "$cand/.poisoned" || -e "${cand}.poisoned" ]]
}

# A matching lock alone does not mean a prior release copied its nested
# dependencies. Reject incomplete Web donors before building, allowing the
# existing donor search / clean npm ci path to recover without a failed train.
master_web_donor_matches() { # <staging lock> <candidate>
  cmp -s "$1" "$2/package-lock.json" || return 1
  python3 -I -B - "$1" "$2" <<'PY'
import json, re, sys
from pathlib import Path

lock, candidate = map(Path, sys.argv[1:])
try:
    packages = json.loads(lock.read_bytes())["packages"]
    web = packages["packages/web-react"]
    for name in sorted(set(web.get("dependencies", {})) | set(web.get("devDependencies", {}))):
        key = f"packages/web-react/node_modules/{name}"
        dep = packages.get(key)
        if not dep or dep.get("optional") or dep.get("link"):
            continue
        if not re.fullmatch(r"(?:@[\w.-]+/)?[\w-][\w.-]*", name):
            sys.exit(1)
        manifest = candidate / key / "package.json"
        if (manifest.resolve() != manifest.absolute() or not manifest.is_file() or
                json.loads(manifest.read_bytes()).get("version") != dep["version"]):
            print(f"  donor 缺少可信嵌套依赖 {key}，拒绝复用 {candidate}", file=sys.stderr)
            sys.exit(1)
except (KeyError, OSError, RuntimeError, ValueError, TypeError, AttributeError):
    sys.exit(1)
PY
}

# stdout 只打印 donor 绝对路径;找不到则 rc=1。日志走 stderr。
# 禁止用工作树当默认 donor(阶段 1 有毒 rel 就是这样来的);禁止 *.poisoned。
find_master_release_donor() { # <staging-lock>
  local staging_lock="$1" cand pinned
  [[ -f "$staging_lock" ]] || return 1
  if [[ "${FORCE_NPM_CI:-0}" == 1 ]]; then
    mlog "  --force-npm-ci:跳过硬链 donor"
    return 1
  fi
  pinned="${OC_V5_MASTER_DONOR:-}"
  if [[ -n "$pinned" ]]; then
    if release_dir_is_poisoned "$pinned"; then
      mlog "  拒绝有毒 donor pin: $pinned"
      return 1
    fi
    [[ -f "$pinned/.complete" && ! -L "$pinned/.complete" ]] || return 1
    [[ -d "$pinned/node_modules" && ! -L "$pinned/node_modules" ]] || return 1
    [[ -f "$pinned/package-lock.json" ]] || return 1
    if master_web_donor_matches "$staging_lock" "$pinned"; then
      mlog "  donor=OC_V5_MASTER_DONOR $pinned"
      printf '%s\n' "$pinned"
      return 0
    fi
    mlog "  OC_V5_MASTER_DONOR lock 或嵌套依赖不匹配,忽略 $pinned"
  fi
  # 优先上一份合法 live(绝不用工作树、绝不用 .poisoned)。
  if [[ -L "$MASTER_LIVE_LINK" ]]; then
    cand="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
    if [[ -n "$cand" ]] && ! release_dir_is_poisoned "$cand" \
      && [[ -f "$cand/.complete" && ! -L "$cand/.complete" ]] \
      && [[ -d "$cand/node_modules" && ! -L "$cand/node_modules" ]] \
      && [[ -f "$cand/package-lock.json" ]] \
      && master_web_donor_matches "$staging_lock" "$cand"; then
      mlog "  donor=live $cand"
      printf '%s\n' "$cand"
      return 0
    fi
    if [[ -n "$cand" ]]; then
      mlog "  live donor 不可用(缺 .complete / lock 不匹配 / poisoned),继续找其它完整 release"
    fi
  fi
  if [[ -d "$MASTER_RELEASES_ROOT" ]]; then
    while IFS= read -r cand; do
      [[ -n "$cand" ]] || continue
      if release_dir_is_poisoned "$cand"; then
        continue
      fi
      [[ -f "$cand/.complete" && ! -L "$cand/.complete" ]] || continue
      [[ -d "$cand/node_modules" && ! -L "$cand/node_modules" ]] || continue
      [[ -f "$cand/package-lock.json" ]] || continue
      if master_web_donor_matches "$staging_lock" "$cand"; then
        mlog "  donor=已有 release $cand"
        printf '%s\n' "$cand"
        return 0
      fi
    done < <(find "$MASTER_RELEASES_ROOT" -mindepth 1 -maxdepth 1 -type d \
      -name 'rel-*' ! -name '*.poisoned' -printf '%T@\t%p\n' \
      | sort -nr | cut -f2-)
  fi
  if [[ "${OC_V5_ALLOW_WORKTREE_DONOR:-0}" == 1 ]] \
    && [[ -d "${REPO_ROOT:-}/node_modules" && -f "${REPO_ROOT:-}/package-lock.json" ]] \
    && master_web_donor_matches "$staging_lock" "$REPO_ROOT"; then
    mlog "  donor=工作树 $REPO_ROOT (OC_V5_ALLOW_WORKTREE_DONOR=1;绝不 chmod 其共享 inode)"
    printf '%s\n' "$REPO_ROOT"
    return 0
  fi
  return 1
}
