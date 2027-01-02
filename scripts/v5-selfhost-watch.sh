#!/usr/bin/env bash
# OpenClaude V5 selfhost 看护。纯 bash+curl+jq(+python3 算 digest),禁止 npx/tsx。
# 脚本必须放在 /opt/openclaude/v5-selfhost-watch/,不随 git 工作树改动。
# 豁免用 cutover-grace-until 的绝对到期时间,不用 ActiveEnterTimestamp
# (Type=simple + RestartSec=5 的 crash loop 会不断刷新 ActiveEnter,导致看护永不动作)。
set -euo pipefail

WATCH_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${WATCH_SCRIPT_DIR}/watch.env" ]]; then
  # shellcheck disable=SC1091
  source "${WATCH_SCRIPT_DIR}/watch.env"
fi

WATCH_DRY="${WATCH_DRY:-1}"
WATCH_FAIL_THRESHOLD="${WATCH_FAIL_THRESHOLD:-5}"
WATCH_DEPS_PG_FAIL_THRESHOLD="${WATCH_DEPS_PG_FAIL_THRESHOLD:-3}"
WATCH_DEPS_PG_FAIL_COUNT="${WATCH_DEPS_PG_FAIL_COUNT:-}"
WATCH_POST_RESTART_WAIT_SEC="${WATCH_POST_RESTART_WAIT_SEC:-}"
WATCH_ONCE_POST_RESTART_WAIT_SEC="${WATCH_ONCE_POST_RESTART_WAIT_SEC:-60}"
WATCH_ONCE_BUDGET_SEC="${WATCH_ONCE_BUDGET_SEC:-95}"
WATCH_POST_RESTART_POLL_SEC="${WATCH_POST_RESTART_POLL_SEC:-3}"
WATCH_TIER_PENDING="${WATCH_TIER_PENDING:-}"
WATCH_SYSTEMD_DIR="${WATCH_SYSTEMD_DIR:-/etc/systemd/system}"
WATCH_LOCK_TTL_SEC="${WATCH_LOCK_TTL_SEC:-3600}"
WATCH_MASTER_URL="${WATCH_MASTER_URL:-http://127.0.0.1:18790/healthz}"
WATCH_EGRESS_URL="${WATCH_EGRESS_URL:-http://172.31.0.1:18892/internal/v5/egress-health}"
WATCH_MASTER_UNIT="${WATCH_MASTER_UNIT:-openclaude-v5-selfhost.service}"
WATCH_MASTER_SLOT_TPL="${WATCH_MASTER_SLOT_TPL:-openclaude-v5-selfhost@.service}"; WATCH_FRONTDOOR_UNIT="${WATCH_FRONTDOOR_UNIT:-openclaude-v5-selfhost-frontdoor.service}"
WATCH_EGRESS_UNIT="${WATCH_EGRESS_UNIT:-openclaude-v5-selfhost-egress.service}"
WATCH_EGRESS_SLOT_TPL="${WATCH_EGRESS_SLOT_TPL:-openclaude-v5-selfhost-egress@.service}"
WATCH_LIVE="${WATCH_LIVE:-/opt/openclaude/openclaude-v5-selfhost-live}"
WATCH_RELEASES_ROOT="${WATCH_RELEASES_ROOT:-/opt/openclaude/openclaude-v5-selfhost-releases}"
WATCH_LOCK="${WATCH_LOCK:-/run/openclaude-v5-selfhost/deploy.lock}"
WATCH_MAINT="${WATCH_MAINT:-/run/openclaude-v5-selfhost/planned-maintenance}"
WATCH_GRACE="${WATCH_GRACE:-/run/openclaude-v5-selfhost/cutover-grace-until}"
WATCH_FAIL_COUNT="${WATCH_FAIL_COUNT:-/run/openclaude-v5-selfhost/health-fail-count}"
WATCH_RUN_DIR="${WATCH_RUN_DIR:-/run/openclaude-v5-selfhost}"
WATCH_DISARM="${WATCH_DISARM:-/opt/openclaude/v5-selfhost-watch/watch-disarmed}"
WATCH_LOG="${WATCH_LOG:-/var/log/openclaude-v5-selfhost-watch.log}"
WATCH_RESTORE="${WATCH_RESTORE:-/opt/openclaude/v5-selfhost-breakglass/restore-worktree-units.sh}"
WATCH_BACKUP_CURRENT="${WATCH_BACKUP_CURRENT:-/opt/openclaude/v5-selfhost-breakglass/unit-backups/worktree-current}"
# OCV5-818: 独立 live-WD unit 备份指针(由 backup_installed_units_for_cutover 更新);
# 留空时在调用期派生为 $(dirname "$WATCH_BACKUP_CURRENT")/live-current,避免测试误读宿主目录。
WATCH_LIVE_BACKUP_CURRENT="${WATCH_LIVE_BACKUP_CURRENT:-}"
WATCH_MANUAL_RECOVERY="${WATCH_MANUAL_RECOVERY:-/opt/openclaude/openclaude-v5-selfhost-releases/.manual-recovery-required}"
WATCH_NOW_OVERRIDE="${WATCH_NOW_OVERRIDE:-}"
WATCH_STUB_MASTER="${WATCH_STUB_MASTER:-}"
WATCH_STUB_EGRESS="${WATCH_STUB_EGRESS:-}"
WATCH_STUB_MASTER_BODY="${WATCH_STUB_MASTER_BODY:-}"
WATCH_STUB_UNIT_MASTER="${WATCH_STUB_UNIT_MASTER:-}"
WATCH_STUB_UNIT_EGRESS="${WATCH_STUB_UNIT_EGRESS:-}"
WATCH_STUB_PG="${WATCH_STUB_PG:-}"
WATCH_STUB_REDIS="${WATCH_STUB_REDIS:-}"
WATCH_STUB_DOCKER="${WATCH_STUB_DOCKER:-}"
WATCH_SKIP_ACTIONS="${WATCH_SKIP_ACTIONS:-0}"
# 空字符串表示调用时再落到 $WATCH_RUN_DIR，避免 source 阶段绑死宿主 /run。
WATCH_STATUS="${WATCH_STATUS:-}"
WATCH_NOTIFY_STATE="${WATCH_NOTIFY_STATE:-}"
WATCH_NOTIFY_COOLDOWN_SEC="${WATCH_NOTIFY_COOLDOWN_SEC:-21600}"
WATCH_INSTALLED_BIN="${WATCH_INSTALLED_BIN:-/opt/openclaude/v5-selfhost-watch/watch.sh}"
WATCH_REARM_CHECKS="${WATCH_REARM_CHECKS:-3}"
WATCH_REARM_INTERVAL_SEC="${WATCH_REARM_INTERVAL_SEC:-5}"
# OCV5-410:告警脚本。显式 WATCH_ALERT_BIN,或安装目录里有可执行 alert.sh 才调用;
# 仓库里跑的看护测试没有 alert.sh,不会去写宿主状态目录。
WATCH_ALERT_BIN="${WATCH_ALERT_BIN:-}"
# OCV5-444/OCV5-823:宿主卫生检查(根盘剩余空间、PG 核心/全备新鲜度与 over_cap 探针)。只告警,不改健康判定、失败计数或退出码。
WATCH_DISK_PATH="${WATCH_DISK_PATH:-/}"; WATCH_DISK_HYSTERESIS_GIB="${WATCH_DISK_HYSTERESIS_GIB:-2}"
WATCH_DISK_WARN_GIB="${WATCH_DISK_WARN_GIB:-15}"
WATCH_DISK_CRIT_GIB="${WATCH_DISK_CRIT_GIB:-10}"
WATCH_PG_BACKUP_PROBE_ENABLED="${WATCH_PG_BACKUP_PROBE_ENABLED:-1}"
WATCH_PG_BACKUP_STATUS="${WATCH_PG_BACKUP_STATUS:-/var/lib/openclaude-v5-selfhost/pg-backup-status.json}"
WATCH_PG_BACKUP_MAX_AGE_SEC="${WATCH_PG_BACKUP_MAX_AGE_SEC:-129600}"
WATCH_PG_OFFSITE_BACKUP_MAX_AGE_SEC="${WATCH_PG_OFFSITE_BACKUP_MAX_AGE_SEC:-129600}"
WATCH_PG_FULL_BACKUP_MAX_AGE_SEC="${WATCH_PG_FULL_BACKUP_MAX_AGE_SEC:-691200}"
WATCH_PG_BACKUP_ALERT_OVER_CAP="${WATCH_PG_BACKUP_ALERT_OVER_CAP:-1}"
WATCH_AUTOSAVE_STATUS="${WATCH_AUTOSAVE_STATUS:-/var/lib/openclaude-v5-selfhost/harness-autosave-status.json}"
WATCH_AUTOSAVE_MAX_STALE_SEC="${WATCH_AUTOSAVE_MAX_STALE_SEC:-7200}"
WATCH_STUB_DISK_AVAIL_BYTES="${WATCH_STUB_DISK_AVAIL_BYTES:-}"

# Reliable absence only; installed recovery scripts do not import a helper.
release_policy_context_absent() {
  python3 - "${OC_V5_RELEASE_POLICY_CONTEXT:-/var/lib/openclaude-v5-selfhost/release-policy/unresolved.json}" <<'POLICY_PRESENCE'
import os,sys,pathlib
q=pathlib.PurePath(sys.argv[1])
if not q.is_absolute() or ".." in q.parts:sys.exit(2)
try:os.lstat(q)
except FileNotFoundError:sys.exit(0)
except OSError:sys.exit(2)
sys.exit(1)
POLICY_PRESENCE
}


# CC5 activation mutation guard v1
cc5_activation_recovery_safe() {
  local index=/opt/openclaude/cc5-t1555u/activation-index.json
  local helper=/opt/openclaude/v5-selfhost-breakglass/cc5-activation.py
  if [[ -f "$helper" && ! -L "$helper" ]]; then
    python3 "$helper" guard
    return "$?"
  fi
  # An old/unconfigured installation may have no helper. Only proven absence
  # is safe; inaccessible or symlinked parents cannot masquerade as absence.
  python3 - "$index" <<'CC5_ABSENCE'
import os,pathlib,stat,sys
p=pathlib.Path(sys.argv[1])
try:
    for parent in reversed(p.parents):
        try: info=parent.lstat()
        except FileNotFoundError: sys.exit(0)
        if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid!=0 or info.st_mode&0o022: sys.exit(75)
    try: p.lstat()
    except FileNotFoundError: sys.exit(0)
except OSError: sys.exit(75)
sys.exit(75)
CC5_ABSENCE
}


wlog() {
  local msg
  msg="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  mkdir -p "$(dirname -- "$WATCH_LOG")" 2>/dev/null || true
  echo "$msg" | tee -a "$WATCH_LOG" >/dev/null
  echo "$msg"
}

watch_now() {
  if [[ -n "$WATCH_NOW_OVERRIDE" ]]; then
    printf '%s\n' "$WATCH_NOW_OVERRIDE"
  else
    date +%s
  fi
}

is_true_dry() {
  [[ "$WATCH_DRY" == "1" || "$WATCH_DRY" == "true" || "$WATCH_DRY" == "yes" ]]
}

pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -d "/proc/${pid}" ]]
}

# /proc/<pid>/stat 第 22 字段(starttime,时钟滴答)。comm 可含空格/括号,必须从最后一个 ) 往后数。
proc_starttime() {
  local pid="$1"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -r "/proc/${pid}/stat" ]] || return 1
  python3 -c 'import sys
p="/proc/%s/stat"%sys.argv[1]
t=open(p).read(); rest=t[t.rfind(")")+2:].split()
if len(rest)<20:
    raise SystemExit(1)
print(rest[19])' "$pid"
}


parse_kv_file() {
  local file="$1" key="$2" line
  [[ -f "$file" && ! -L "$file" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      "${key}="*)
        printf '%s\n' "${line#${key}=}"
        return 0
        ;;
    esac
  done <"$file"
  return 1
}

# 活且未过期的发布锁才豁免。死 pid / 过期 started / 无 holder / PID reuse → 不当豁免。
# 必须同时满足: holder pid 仍活、/proc/pid/stat starttime 与 holder 记录一致、未超 TTL。
# 不再单靠 fuser pid 存活(PID 号复用会误豁免)。
# 无 holder 的空 flock = 没人在部署:不当豁免,但不打 WARN(避免 30s 噪音)。
# 真有 holder 但 pid 死 / starttime 不匹配 / 过期才 WARN。
lock_is_live_exemption() {
  local lock="$WATCH_LOCK" holder pid started starttime started_epoch now age cur_st
  [[ -f "$lock" && ! -L "$lock" ]] || return 1
  holder="${lock}.holder"
  pid=""
  started=""
  starttime=""
  if [[ -f "$holder" && ! -L "$holder" ]]; then
    pid="$(sed -n 's/^pid=\([0-9][0-9]*\).*/\1/p' "$holder" | head -n1 || true)"
    started="$(sed -n 's/.*started=\([^[:space:]]*\).*/\1/p' "$holder" | head -n1 || true)"
    starttime="$(sed -n 's/.*starttime=\([0-9][0-9]*\).*/\1/p' "$holder" | head -n1 || true)"
  fi
  if [[ -z "$pid" ]]; then
    return 1
  fi
  now="$(watch_now)"
  if [[ -n "$started" ]]; then
    started_epoch="$(date -d "$started" +%s 2>/dev/null || echo "")"
  else
    started_epoch="$(stat -c '%Y' "$lock" 2>/dev/null || echo "")"
  fi
  if [[ -z "$started_epoch" || ! "$started_epoch" =~ ^[0-9]+$ ]]; then
    wlog "WARN lock 时间戳不可解析,不当豁免 lock=$lock"
    return 1
  fi
  age=$((now - started_epoch))
  if (( age < 0 )); then
    age=0
  fi
  if (( age > WATCH_LOCK_TTL_SEC )); then
    wlog "WARN lock 过期 age=${age}s ttl=${WATCH_LOCK_TTL_SEC}s 不当豁免"
    return 1
  fi
  if ! pid_alive "$pid"; then
    wlog "WARN lock 无活 holder pid 不当豁免 holder_pid=$pid"
    return 1
  fi
  if [[ -z "$starttime" ]]; then
    wlog "WARN lock holder 无 starttime,不当豁免(防 PID reuse)"
    return 1
  fi
  cur_st="$(proc_starttime "$pid" || true)"
  if [[ -z "$cur_st" || "$cur_st" != "$starttime" ]]; then
    wlog "WARN lock PID reuse: holder_pid=$pid holder_starttime=$starttime proc_starttime=${cur_st:-none} 不当豁免"
    return 1
  fi
  return 0
}

maint_is_live_exemption() {
  local until_ts owner now
  [[ -f "$WATCH_MAINT" && ! -L "$WATCH_MAINT" ]] || return 1
  until_ts="$(parse_kv_file "$WATCH_MAINT" until || true)"
  owner="$(parse_kv_file "$WATCH_MAINT" owner || true)"
  now="$(watch_now)"
  if [[ ! "$until_ts" =~ ^[0-9]+$ ]] || (( now >= until_ts )); then
    wlog "WARN 维护标记过期或无 until=,忽略 $WATCH_MAINT"
    if is_true_dry; then
      wlog "[dry] 不删除过期维护标记"
    elif [[ "$WATCH_SKIP_ACTIONS" != 1 ]]; then
      rm -f -- "$WATCH_MAINT"
    fi
    return 1
  fi
  if [[ -n "$owner" ]] && ! pid_alive "$owner"; then
    wlog "WARN 维护标记 owner=$owner 已死,忽略"
    if is_true_dry; then
      wlog "[dry] 不删除死 owner 维护标记"
    elif [[ "$WATCH_SKIP_ACTIONS" != 1 ]]; then
      rm -f -- "$WATCH_MAINT"
    fi
    return 1
  fi
  return 0
}

in_cutover_grace() {
  local until_ts now
  [[ -f "$WATCH_GRACE" && ! -L "$WATCH_GRACE" ]] || return 1
  until_ts="$(parse_kv_file "$WATCH_GRACE" until || true)"
  [[ "$until_ts" =~ ^[0-9]+$ ]] || return 1
  now="$(watch_now)"
  (( now < until_ts ))
}

read_fail_count() {
  local n
  n="$(cat "$WATCH_FAIL_COUNT" 2>/dev/null || echo 0)"
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  printf '%s\n' "$n"
}

write_fail_count() {
  local n="$1" dir
  if is_true_dry; then
    wlog "[dry] 不写 fail-count would=$n"
    return 0
  fi
  dir="$(dirname -- "$WATCH_FAIL_COUNT")"
  mkdir -p -- "$dir"
  printf '%s\n' "$n" >"$WATCH_FAIL_COUNT"
}

deps_pg_fail_count_path() {
  if [[ -n "${WATCH_DEPS_PG_FAIL_COUNT:-}" ]]; then
    printf '%s\n' "$WATCH_DEPS_PG_FAIL_COUNT"
  else
    printf '%s\n' "${WATCH_RUN_DIR}/deps-pg-fail-count"
  fi
}

read_deps_pg_fail_count() {
  local p n
  p="$(deps_pg_fail_count_path)"
  n="$(cat "$p" 2>/dev/null || echo 0)"
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  printf '%s\n' "$n"
}

write_deps_pg_fail_count() {
  local n="$1" p dir
  if is_true_dry; then
    wlog "[dry] 不写 deps-pg-fail-count would=$n"
    return 0
  fi
  p="$(deps_pg_fail_count_path)"
  dir="$(dirname -- "$p")"
  mkdir -p -- "$dir"
  printf '%s\n' "$n" >"$p"
}

unit_is_active() {
  local unit="$1" stub st
  case "$unit" in
    "$WATCH_MASTER_UNIT") stub="$WATCH_STUB_UNIT_MASTER" ;;
    "$WATCH_EGRESS_UNIT") stub="$WATCH_STUB_UNIT_EGRESS" ;;
    *) stub="" ;;
  esac
  if [[ -n "$stub" ]]; then
    [[ "$stub" == "active" ]]
    return
  fi
  st="$(systemctl is-active "$unit" 2>/dev/null || true)"
  [[ "$st" == "active" ]] && return 0
  # 蓝绿双槽:master(frontdoor+@A/@B)与 egress(@A/@B)任一活槽即视为 unit 在。
  if [[ "$unit" == "$WATCH_MASTER_UNIT" && "$(systemctl is-active "$WATCH_FRONTDOOR_UNIT" 2>/dev/null || true)" == "active" ]]; then
    local ms; for ms in A B; do [[ "$(systemctl is-active "${WATCH_MASTER_SLOT_TPL/@./@$ms.}" 2>/dev/null || true)" == "active" ]] && return 0; done
  fi
  if [[ "$unit" == "$WATCH_EGRESS_UNIT" ]]; then
    local s; for s in A B; do [[ "$(systemctl is-active "${WATCH_EGRESS_SLOT_TPL/@./@$s.}" 2>/dev/null || true)" == "active" ]] && return 0; done
  fi
  return 1
}

probe_master() {
  local body
  if [[ -n "$WATCH_STUB_MASTER" ]]; then
    [[ "$WATCH_STUB_MASTER" == "ok" ]] || return 1
    return 0
  fi
  body="$(curl -fsS --max-time 5 "$WATCH_MASTER_URL" 2>/dev/null || true)"
  WATCH_LAST_MASTER_BODY="$body"
  echo "$body" | jq -e '.ok==true' >/dev/null 2>&1
}

probe_egress() {
  local body
  if [[ -n "$WATCH_STUB_EGRESS" ]]; then
    [[ "$WATCH_STUB_EGRESS" == "ok" ]] || return 1
    return 0
  fi
  body="$(curl -fsS --max-time 5 "$WATCH_EGRESS_URL" 2>/dev/null || true)"
  echo "$body" | jq -e '.ok==true' >/dev/null 2>&1
}

dep_is_active() {
  local name="$1" stub="$2" st
  if [[ -n "$stub" ]]; then
    [[ "$stub" == "ok" || "$stub" == "active" ]]
    return
  fi
  st="$(systemctl is-active "$name" 2>/dev/null || true)"
  [[ "$st" == "active" ]]
}

# schema/env/外部依赖 → fail-loud,禁止自动回切。
# HTTP body 为空(进程在监听前 crash)时,改扫 journal + 日志尾,避免把 schema/env
# 事故误判成「普通 release 故障」而回切。
classify_fail_loud() {
  local body="${WATCH_LAST_MASTER_BODY:-${WATCH_STUB_MASTER_BODY:-}}"
  local haystack journal logfile_tail
  if ! dep_is_active postgresql.service "$WATCH_STUB_PG"; then
    printf '%s\n' "external-pg"
    return 0
  fi
  if ! dep_is_active redis-server.service "$WATCH_STUB_REDIS"; then
    printf '%s\n' "external-redis"
    return 0
  fi
  if ! dep_is_active docker.service "$WATCH_STUB_DOCKER"; then
    printf '%s\n' "external-docker"
    return 0
  fi
  haystack="$body"
  if [[ -z "$body" ]]; then
    journal="${WATCH_STUB_JOURNAL:-}"
    logfile_tail="${WATCH_STUB_LOGTAIL:-}"
    if [[ -z "${WATCH_STUB_MASTER:-}" && -z "${WATCH_STUB_JOURNAL:-}" ]]; then
      journal="$(journalctl -u "$WATCH_MASTER_UNIT" -n 80 --no-pager -o cat 2>/dev/null || true)"
      logfile_tail="$(tail -n 80 /var/log/openclaude-v5-selfhost.log 2>/dev/null || true)"
    fi
    haystack="${journal}"$'\n'"${logfile_tail}"
  fi
  if [[ -n "$body" ]]; then
    if echo "$body" | jq -e '.deps.pg? | tostring | test("ok"; "i") | not' >/dev/null 2>&1; then
      if echo "$body" | jq -e 'has("deps")' >/dev/null 2>&1; then
        local pg
        pg="$(echo "$body" | jq -er '.deps.pg // empty' 2>/dev/null || true)"
        if [[ -n "$pg" && "$pg" != "ok" ]]; then
          printf '%s\n' "deps-pg"
          return 0
        fi
      fi
    fi
  fi
  if [[ -n "$haystack" ]]; then
    if echo "$haystack" | grep -Eiq 'schema_migrations|cannot find type|column .* does not exist|relation .* does not exist|migration'; then
      printf '%s\n' "schema"
      return 0
    fi
    if echo "$haystack" | grep -Eiq 'DATABASE_URL|JWT_SECRET|OPENCLAUDE_KMS|env .* missing|EACCES.*commercial-v5-selfhost.env'; then
      printf '%s\n' "env"
      return 0
    fi
  fi
  if [[ "${WATCH_STUB_FAIL_LOUD:-}" != "" ]]; then
    printf '%s\n' "$WATCH_STUB_FAIL_LOUD"
    return 0
  fi
  return 1
}

write_manual_recovery() {
  local reason="$1"
  if is_true_dry; then
    wlog "[dry] 不写 manual-recovery reason=$reason"
    return 0
  fi
  mkdir -p -- "$(dirname -- "$WATCH_MANUAL_RECOVERY")"
  printf 'until=%s\nreason=%s\nwritten=%s\n' "$(watch_now)" "$reason" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    >"$WATCH_MANUAL_RECOVERY"
  wlog "FAIL-LOUD 已写 $WATCH_MANUAL_RECOVERY reason=$reason"
}

write_disarm() {
  local reason="$1"
  if is_true_dry; then
    wlog "[dry] 不写 disarm reason=$reason"
    return 0
  fi
  mkdir -p -- "$(dirname -- "$WATCH_DISARM")"
  printf 'reason=%s\n' "$reason" >"$WATCH_DISARM"
}

release_artifact_digest_watch() {
  local root="$1"
  python3 - "$root" <<'PY'
import hashlib
import os
import stat
import sys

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
                    raise RuntimeError("non-regular release entry: %s" % os.fsdecode(rel))
                rows.append((rel, entry.path, identity(st)))
                if stat.S_ISDIR(mode):
                    collect(entry.path, rel)

    collect(root)
    rows.sort(key=lambda item: item[0])
    return identity(root_stat), rows

root_before, entries = snapshot_tree()
digest = hashlib.sha256(b"openclaude-release-artifact-v2\0")

def field(value):
    if isinstance(value, str):
        value = value.encode("ascii")
    digest.update(len(value).to_bytes(8, "big"))
    digest.update(value)

root_stat = os.lstat(root)
if identity(root_stat) != root_before:
    raise RuntimeError("release artifact root changed before digest")
field(b"D")
field(b"")
field(str(stat.S_IMODE(root_stat.st_mode)))
field(str(root_stat.st_uid))
field(str(root_stat.st_gid))

for rel, absolute, before in entries:
    st = os.lstat(absolute)
    if identity(st) != before:
        raise RuntimeError("release entry changed during digest: %s" % os.fsdecode(rel))
    mode = st.st_mode
    kind = b"F" if stat.S_ISREG(mode) else b"D" if stat.S_ISDIR(mode) else b"L"
    field(kind)
    field(rel)
    field(str(stat.S_IMODE(mode)))
    field(str(st.st_uid))
    field(str(st.st_gid))
    if kind == b"F":
        field(str(st.st_size))
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(absolute, flags)
        if identity(os.fstat(fd)) != before:
            os.close(fd)
            raise RuntimeError("release file changed before open: %s" % os.fsdecode(rel))
        with os.fdopen(fd, "rb", buffering=1024 * 1024) as fh:
            while chunk := fh.read(1024 * 1024):
                digest.update(chunk)
            if identity(os.fstat(fh.fileno())) != before:
                raise RuntimeError("release file changed while open: %s" % os.fsdecode(rel))
    elif kind == b"L":
        field(os.readlink(absolute))
    if identity(os.lstat(absolute)) != before:
        raise RuntimeError("release entry changed while hashing: %s" % os.fsdecode(rel))

root_after, entries_after = snapshot_tree()
before_signature = [(rel, before) for rel, _absolute, before in entries]
after_signature = [(rel, after) for rel, _absolute, after in entries_after]
if root_after != root_before or after_signature != before_signature:
    raise RuntimeError("release tree changed during digest")
print(digest.hexdigest())
PY
}

prev_release_is_valid() {
  local prev marker expected got root
  [[ -f "${WATCH_RELEASES_ROOT}/.prev-release" && ! -L "${WATCH_RELEASES_ROOT}/.prev-release" ]] || return 1
  prev="$(tr -d '[:space:]' <"${WATCH_RELEASES_ROOT}/.prev-release" 2>/dev/null || true)"
  [[ -n "$prev" && "$prev" != "none" && "$prev" != "NONE" ]] || return 1
  case "$prev" in
    "${WATCH_RELEASES_ROOT}"/rel-*) ;;
    *)
      wlog "WARN .prev-release 不在 releases 根下: $prev"
      return 1
      ;;
  esac
  [[ "$prev" != *.poisoned ]] || return 1
  [[ -d "$prev" && ! -L "$prev" ]] || return 1
  marker="$prev/.complete"
  [[ -f "$marker" && ! -L "$marker" ]] || return 1
  expected="$(jq -er '.artifactSha256' "$marker" 2>/dev/null || true)"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || return 1
  root="$prev"
  got="$(release_artifact_digest_watch "$root")"
  [[ "$got" == "$expected" ]]
}

atomic_flip_live() {
  local target="$1" tmp
  tmp="${WATCH_LIVE}.watchlink.$$"
  rm -f -- "$tmp"
  ln -s -- "$target" "$tmp"
  mv -T -- "$tmp" "$WATCH_LIVE"
}

write_grace() {
  local until_ts
  until_ts=$(( $(watch_now) + ${WATCH_GRACE_SEC:-90} ))
  mkdir -p -- "$(dirname -- "$WATCH_GRACE")"
  printf 'until=%s\n' "$until_ts" >"$WATCH_GRACE"
}

tier_pending_path() {
  if [[ -n "${WATCH_TIER_PENDING:-}" ]]; then
    printf '%s\n' "$WATCH_TIER_PENDING"
  else
    printf '%s\n' "${WATCH_RUN_DIR}/watch-tier-pending"
  fi
}

write_tier_pending() { # <tier1|tier2> <deadline_epoch> [stage=ready] [cur] [target]
  local tier="$1" deadline="$2" stage="${3:-ready}" cur="${4:-}" target="${5:-}" p dir tmp
  if is_true_dry; then
    wlog "[dry] 不写 tier-pending tier=$tier stage=$stage deadline=$deadline"
    return 0
  fi
  p="$(tier_pending_path)"
  dir="$(dirname -- "$p")"
  mkdir -p -- "$dir"
  tmp="$(mktemp "${dir}/.watch-tier-pending.XXXXXX")" || return 1
  if printf 'tier=%s\nstage=%s\ncur=%s\ntarget=%s\ndeadline=%s\n' \
    "$tier" "$stage" "$cur" "$target" "$deadline" >"$tmp" && mv -T -- "$tmp" "$p"; then
    return 0
  fi
  rm -f -- "$tmp"
  return 1
}

clear_tier_pending() {
  local p
  if is_true_dry; then
    return 0
  fi
  p="$(tier_pending_path)"
  rm -f -- "$p"
}

watch_egress_wait_timeout() { # [default_cap=90]
  local cap="${1:-90}" rem
  [[ "$cap" =~ ^[1-9][0-9]*$ ]] || cap=90
  if [[ -n "${WATCH_TICK_DEADLINE:-}" && "$WATCH_TICK_DEADLINE" =~ ^[0-9]+$ ]]; then
    # 留 10s 给 master restart 与收尾写状态,确保整拍在 TimeoutStartSec=120 内收敛
    rem=$(( WATCH_TICK_DEADLINE - SECONDS - 10 ))
    (( rem < 1 )) && rem=1
    (( rem < cap )) && cap="$rem"
  fi
  printf '%s\n' "$cap"
}

tier1_rollback_legacy() {
  local prev eg_wait eg_rc=0
  WATCH_DEFERRED_STAGE="" WATCH_DEFERRED_CUR="" WATCH_DEFERRED_TARGET=""
  prev="$(tr -d '[:space:]' <"${WATCH_RELEASES_ROOT}/.prev-release" 2>/dev/null || true)"
  if ! prev_release_is_valid; then
    wlog "tier1 无合法 prev release"
    return 1
  fi
  wlog "tier1 准备切 live -> $prev dry=$WATCH_DRY"
  if is_true_dry || [[ "$WATCH_SKIP_ACTIONS" == 1 ]]; then
    wlog "[dry] 不执行 ln/mv/restart"
    return 0
  fi
  write_grace
  atomic_flip_live "$prev"
  restart_egress_for_live || eg_rc=$?
  (( eg_rc == 0 )) || return "$eg_rc"
  eg_wait="$(watch_egress_wait_timeout 90)"
  timeout "$eg_wait" bash -c 'until (exec 3<>/dev/tcp/172.31.0.1/18892) 2>/dev/null; do sleep 1; done' || true
  restart_master_for_live
}

# OCV5-854 (B13): dual-slot recovery even when both @A/@B are dead while frontdoor is active.
restart_master_for_live() {
  local live target="" u sa sb pport hz phz i wait_s="${WATCH_MASTER_READY_TIMEOUT_SEC:-45}" st_file="${WATCH_FRONTDOOR_STATE_FILE:-/var/lib/openclaude-v5-selfhost/frontdoor-state.json}" slot_pfx="${WATCH_SLOT_LINK_PREFIX:-/opt/openclaude/openclaude-v5-selfhost-slot}"
  live="$(readlink -f -- "$WATCH_LIVE" 2>/dev/null || true)"; sa="${WATCH_MASTER_SLOT_TPL/@./@A.}"; sb="${WATCH_MASTER_SLOT_TPL/@./@B.}"
  if [[ "$(systemctl is-active "$WATCH_FRONTDOOR_UNIT" 2>/dev/null || true)" == "active" || "$(systemctl is-active "$sa" 2>/dev/null || true)" == "active" || "$(systemctl is-active "$sb" 2>/dev/null || true)" == "active" ]]; then
    if [[ "$(systemctl is-active "$sa" 2>/dev/null || true)" == "active" && "$(systemctl is-active "$sb" 2>/dev/null || true)" != "active" ]]; then target=A
    elif [[ "$(systemctl is-active "$sb" 2>/dev/null || true)" == "active" && "$(systemctl is-active "$sa" 2>/dev/null || true)" != "active" ]]; then target=B
    else
      [[ -r "$st_file" ]] && target="$(jq -r '.slot // empty' "$st_file" 2>/dev/null || true)"
      if [[ "$target" != "A" && "$target" != "B" ]]; then
        if [[ -n "${WATCH_DEPLOY_STATE_SLOT_CMD:-}" ]]; then target="$("$WATCH_DEPLOY_STATE_SLOT_CMD" 2>/dev/null || true)"; else target="$(su - postgres -c "psql -X -qAt -d openclaude_v5_selfhost -c 'SELECT active_slot FROM deploy_state WHERE singleton=true;'" 2>/dev/null || true)"; fi
      fi
      [[ "$target" == "A" || "$target" == "B" ]] || target=A
    fi
    u="${WATCH_MASTER_SLOT_TPL/@./@$target.}"; [[ -n "$live" && -d "$live" ]] && ln -sfn -- "$live" "${slot_pfx}-${target}"
    systemctl restart "$u" || { wlog "restart_master_for_live: restart $u failed"; return 1; }
    systemctl start "$WATCH_FRONTDOOR_UNIT" || { wlog "restart_master_for_live: start $WATCH_FRONTDOOR_UNIT failed"; return 1; }
    [[ "$target" == A ]] && pport="${WATCH_PRIV_PORT_A:-18896}" || pport="${WATCH_PRIV_PORT_B:-18897}"
    for (( i = 1; i <= wait_s; i++ )); do
      if [[ -n "${WATCH_MASTER_VERIFY_CMD:-}" ]]; then "$WATCH_MASTER_VERIFY_CMD" "$target" && return 0
      elif phz="$(curl -fsS --max-time 3 "http://127.0.0.1:${pport}/healthz" 2>/dev/null)" && [[ -n "$phz" ]] && printf '%s\n' "$phz" | jq -e '.ok==true and .leadership.state=="leader" and .vip=="owner"' >/dev/null 2>&1 \
        && hz="$(curl -fsS --max-time 3 "$WATCH_MASTER_URL" 2>/dev/null)" && [[ -n "$hz" ]] && printf '%s\n' "$hz" | jq -e '.ok==true' >/dev/null 2>&1; then return 0; fi
      sleep 1
    done
    wlog "restart_master_for_live: slot $target ($u) failed priv+18790 health check"; return 1
  fi
  systemctl restart "$WATCH_MASTER_UNIT"
}

# egress 重启:live 自带双槽模板 → 蓝绿翻槽(OCV5-818);否则 legacy 单 unit。
restart_egress_for_live() {
  local live sa sb cur target s
  live="$(readlink -f -- "$WATCH_LIVE" 2>/dev/null || true)"
  sa="${WATCH_EGRESS_SLOT_TPL/@./@A.}"; sb="${WATCH_EGRESS_SLOT_TPL/@./@B.}"
  if [[ -n "$live" && -f "$live/deploy/v5-selfhost/$WATCH_EGRESS_SLOT_TPL" ]]; then
    if [[ "$(systemctl is-active "$sa" 2>/dev/null)" == active ]]; then cur=A; target=B
    elif [[ "$(systemctl is-active "$sb" 2>/dev/null)" == active ]]; then cur=B; target=A
    else cur=""; target=A; fi
    if [[ "$(systemctl is-active "$WATCH_EGRESS_UNIT" 2>/dev/null)" == active ]]; then
      local stop_wait=90 stop_rem
      if [[ -n "${WATCH_TICK_DEADLINE:-}" && "$WATCH_TICK_DEADLINE" =~ ^[0-9]+$ ]]; then
        stop_rem=$(( WATCH_TICK_DEADLINE - SECONDS - 10 ))
        if (( stop_rem < 1 )); then
          wlog "tier1: 本拍剩余预算不足以阻塞停 legacy egress,延至下一拍"
          WATCH_DEFERRED_STAGE="legacy-egress-stop"
          WATCH_DEFERRED_CUR=""
          WATCH_DEFERRED_TARGET="$target"
          return 76
        fi
        (( stop_rem < stop_wait )) && stop_wait="$stop_rem"
      fi
      wlog "tier1: legacy egress 仍 active,限时 ${stop_wait}s 阻塞 stop(防 1860s drain 超出看护超时)"
      if ! timeout "$stop_wait" systemctl stop "$WATCH_EGRESS_UNIT"; then
        if [[ -n "${WATCH_TICK_DEADLINE:-}" && "$WATCH_TICK_DEADLINE" =~ ^[0-9]+$ ]]; then
          WATCH_DEFERRED_STAGE="legacy-egress-stop"
          WATCH_DEFERRED_CUR=""
          WATCH_DEFERRED_TARGET="$target"
          return 76
        fi
        return 1
      fi
    fi
    wlog "tier1: egress 槽翻转 ${cur:-none} -> $target"
    systemctl start "${WATCH_EGRESS_SLOT_TPL/@.service/@$target.socket}" "${WATCH_EGRESS_SLOT_TPL/@./@$target.}" || true
    local port slot_wait=90 rem
    [[ "$target" == A ]] && port=18898 || port=18899
    if [[ -n "${WATCH_TICK_DEADLINE:-}" && "$WATCH_TICK_DEADLINE" =~ ^[0-9]+$ ]]; then
      rem=$(( WATCH_TICK_DEADLINE - SECONDS - 10 ))
      (( rem < 1 )) && rem=1
      (( rem < slot_wait )) && slot_wait="$rem"
    fi
    if ! timeout "$slot_wait" bash -c "until curl -fsS --max-time 2 http://127.0.0.1:$port/internal/v5/egress-slot-health >/dev/null 2>&1; do sleep 1; done"; then
      wlog "tier1: egress 新槽 $target 在 ${slot_wait}s 内未就绪,保留旧槽 ${cur:-none} 不停机"
      if [[ -n "${WATCH_TICK_DEADLINE:-}" && "$WATCH_TICK_DEADLINE" =~ ^[0-9]+$ && "$slot_wait" -lt 90 ]]; then
        WATCH_DEFERRED_STAGE="egress-flip"
        WATCH_DEFERRED_CUR="$cur"
        WATCH_DEFERRED_TARGET="$target"
        return 76
      fi
      return 1
    fi
    if [[ -n "$cur" ]]; then
      # 先阻塞关旧 .socket(ignore-dependencies),再 --no-block 停 service,防 reuseport 黑洞。
      systemctl stop --job-mode=ignore-dependencies "${WATCH_EGRESS_SLOT_TPL/@.service/@$cur.socket}" || return 1
      systemctl stop --no-block "${WATCH_EGRESS_SLOT_TPL/@./@$cur.}" || true
    fi
  else
    for s in A B; do systemctl stop "${WATCH_EGRESS_SLOT_TPL/@.service/@$s.socket}" "${WATCH_EGRESS_SLOT_TPL/@./@$s.}" 2>/dev/null || true; done
    systemctl restart "$WATCH_EGRESS_UNIT"
  fi
}

complete_deferred_egress_flip_legacy() {
  local cur="${WATCH_RESUME_CUR:-}" target="${WATCH_RESUME_TARGET:-A}" eg_wait
  if [[ -n "$cur" ]]; then
    systemctl stop --job-mode=ignore-dependencies "${WATCH_EGRESS_SLOT_TPL/@.service/@$cur.socket}" || return 1
    systemctl stop --no-block "${WATCH_EGRESS_SLOT_TPL/@./@$cur.}" || true
  fi
  eg_wait="$(watch_egress_wait_timeout 90)"
  timeout "$eg_wait" bash -c 'until (exec 3<>/dev/tcp/172.31.0.1/18892) 2>/dev/null; do sleep 1; done' || true
  restart_master_for_live
}

complete_deferred_legacy_egress_legacy() {
  local eg_rc=0 eg_wait
  WATCH_DEFERRED_STAGE="" WATCH_DEFERRED_CUR="" WATCH_DEFERRED_TARGET=""
  restart_egress_for_live || eg_rc=$?
  (( eg_rc == 0 )) || return "$eg_rc"
  eg_wait="$(watch_egress_wait_timeout 90)"
  timeout "$eg_wait" bash -c 'until (exec 3<>/dev/tcp/172.31.0.1/18892) 2>/dev/null; do sleep 1; done' || true
  restart_master_for_live
}

# OCV5-818: fail-closed 校验 release 目录与 .complete(root:0/go-w/非空 JSON 40 位 sourceCommit)。
watch_release_complete_valid() { # <wd>
  local wd="$1"
  command -v python3 >/dev/null 2>&1 || return 1
  python3 - "$wd" <<'PY'
import json, os, re, stat, sys
wd = sys.argv[1]
if not os.path.isabs(wd):
    sys.exit(1)
real_wd = os.path.realpath(wd)
try:
    st_dir = os.lstat(real_wd)
except OSError:
    sys.exit(1)
if not stat.S_ISDIR(st_dir.st_mode) or stat.S_ISLNK(st_dir.st_mode):
    sys.exit(1)
if st_dir.st_uid != 0 or (st_dir.st_mode & 0o022) != 0:
    sys.exit(1)
marker = os.path.join(real_wd, ".complete")
try:
    st_m = os.lstat(marker)
except OSError:
    sys.exit(1)
if not stat.S_ISREG(st_m.st_mode) or stat.S_ISLNK(st_m.st_mode):
    sys.exit(1)
if st_m.st_uid != 0 or (st_m.st_mode & 0o022) != 0:
    sys.exit(1)
try:
    def _reject_constant(tok):
        raise ValueError(f"non-standard JSON constant: {tok}")
    with open(marker, "r", encoding="utf-8") as fh:
        raw = fh.read()
    data = json.loads(raw, parse_constant=_reject_constant)
except Exception:
    sys.exit(1)
if not isinstance(data, dict):
    sys.exit(1)
sc = data.get("sourceCommit")
if not isinstance(sc, str) or not re.fullmatch(r"[0-9a-f]{40}", sc):
    sys.exit(1)
PY
}

tier2_backup_unit_incompatible() { # <unit-file> → 0 需拒绝, 1 兼容或无该文件
  local unit_file="$1" wd
  [[ -f "$unit_file" || -L "$unit_file" ]] || return 1
  if [[ -L "$unit_file" ]]; then
    wlog "tier2 拒绝: 备份 unit 是符号链接 $unit_file"
    return 0
  fi
  wd="$(awk -F= '/^WorkingDirectory=/{print $2; exit}' "$unit_file" | tr -d '[:space:]')"
  if [[ -z "$wd" ]]; then
    wlog "tier2 拒绝: 备份 unit 缺 WorkingDirectory ($unit_file)"
    return 0
  fi
  # OCV5-818: 禁止回装工作树 WD unit。V5+runtimeTuple 启动期强制校验 <cwd>/.complete,
  # 工作树目录无 .complete 会导致约 60s ENOENT 崩溃循环,且会破坏 live release 与双槽语义。
  if [[ "$wd" != "$WATCH_LIVE" && "$wd" != *-live ]]; then
    wlog "tier2 拒绝恢复非 live 工作树备份 unit: $unit_file WorkingDirectory=$wd (期望 $WATCH_LIVE)"
    return 0
  fi
  if ! watch_release_complete_valid "$wd"; then
    wlog "tier2 拒绝: live WorkingDirectory=$wd 未通过 .complete 运行时安全契约(需 root:0/go-w/非空 JSON 40 位 sourceCommit)"
    return 0
  fi
  return 1
}

# OCV5-818: 自动 tier2 的合法 live-WD unit 恢复执行路径(与人工 worktree breakglass 分离)。
# 把已预检的备份目录中 live-WD unit 原子安装到 WATCH_SYSTEMD_DIR,reload 并按现网双槽/单槽语义重启。
tier2_restore_live_units_from_backup() { # <prechecked-backup-dir>
  local backup_real="$1" eg_wait
  command -v python3 >/dev/null 2>&1 || { wlog "tier2 失败: 缺 python3 无法原子安装 live unit"; return 1; }
  local -a units=("$WATCH_MASTER_UNIT")
  [[ -f "$backup_real/$WATCH_EGRESS_UNIT" && ! -L "$backup_real/$WATCH_EGRESS_UNIT" ]] && units+=("$WATCH_EGRESS_UNIT")
  local tpl_svc="$WATCH_EGRESS_SLOT_TPL"
  local tpl_sock="${WATCH_EGRESS_SLOT_TPL/@.service/@.socket}"
  [[ -f "$backup_real/$tpl_svc" && ! -L "$backup_real/$tpl_svc" ]] && units+=("$tpl_svc")
  [[ -f "$backup_real/$tpl_sock" && ! -L "$backup_real/$tpl_sock" ]] && units+=("$tpl_sock")
  if ! python3 - "$backup_real" "$WATCH_SYSTEMD_DIR" "${units[@]}" <<'PY'
import os, sys
src_dir, dst_dir, *names = sys.argv[1:]
os.makedirs(dst_dir, exist_ok=True)
tmps = []
try:
    for name in names:
        src = os.path.join(src_dir, name)
        dst = os.path.join(dst_dir, name)
        with open(src, "rb") as fh:
            data = fh.read()
        if not data:
            raise RuntimeError(f"empty unit: {src}")
        tmp = f"{dst}.v5watch-t2.{os.getpid()}"
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC, 0o644)
        try:
            written = 0
            while written < len(data):
                n = os.write(fd, data[written:])
                if n <= 0:
                    raise OSError("short write")
                written += n
            os.fsync(fd)
        finally:
            os.close(fd)
        tmps.append((tmp, dst))
    for tmp, dst in tmps:
        os.replace(tmp, dst)
    dfd = os.open(dst_dir, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)
except Exception:
    for tmp, _ in tmps:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    raise
PY
  then
    wlog "tier2 原子安装 live unit 失败 backup=$backup_real dst=$WATCH_SYSTEMD_DIR"
    return 1
  fi
  wlog "tier2 已从合法 live 备份原子安装 unit (${units[*]}) ← $backup_real → $WATCH_SYSTEMD_DIR"
  systemctl daemon-reload || return 1
  local eg_rc=0
  WATCH_DEFERRED_STAGE="" WATCH_DEFERRED_CUR="" WATCH_DEFERRED_TARGET=""
  restart_egress_for_live || eg_rc=$?
  (( eg_rc == 0 )) || return "$eg_rc"
  eg_wait="$(watch_egress_wait_timeout 90)"
  timeout "$eg_wait" bash -c 'until (exec 3<>/dev/tcp/172.31.0.1/18892) 2>/dev/null; do sleep 1; done' || true
  restart_master_for_live
}

live_backup_current_path() {
  if [[ -n "${WATCH_LIVE_BACKUP_CURRENT:-}" ]]; then
    printf '%s\n' "$WATCH_LIVE_BACKUP_CURRENT"
  else
    printf '%s/live-current\n' "$(dirname -- "$WATCH_BACKUP_CURRENT")"
  fi
}

tier2_restore_units_legacy() {
  local live_ptr backup_cand backup_real
  live_ptr="$(live_backup_current_path)"
  if [[ -d "$live_ptr" && -f "$live_ptr/$WATCH_MASTER_UNIT" ]]; then
    backup_cand="$live_ptr"
  else
    backup_cand="$WATCH_BACKUP_CURRENT"
  fi
  wlog "tier2 准备恢复备份 unit ← $backup_cand dry=$WATCH_DRY"
  if [[ ! -d "$backup_cand" ]]; then
    wlog "tier2 备份目录不存在"
    return 1
  fi
  backup_real="$(readlink -f -- "$backup_cand" 2>/dev/null || printf '%s' "$backup_cand")"
  if tier2_backup_unit_incompatible "$backup_real/$WATCH_MASTER_UNIT" \
    || tier2_backup_unit_incompatible "$backup_real/$WATCH_EGRESS_UNIT"; then
    return 1
  fi
  if is_true_dry || [[ "$WATCH_SKIP_ACTIONS" == 1 ]]; then
    wlog "[dry] 不执行 tier2 unit 恢复"
    return 0
  fi
  write_grace
  if [[ -f "$backup_real/$WATCH_MASTER_UNIT" && ! -L "$backup_real/$WATCH_MASTER_UNIT" ]]; then
    tier2_restore_live_units_from_backup "$backup_real"
  else
    bash "$WATCH_RESTORE" --backup-dir "$backup_real"
  fi
}

compound_green() {
  unit_is_active "$WATCH_MASTER_UNIT" \
    && unit_is_active "$WATCH_EGRESS_UNIT" \
    && probe_master \
    && probe_egress
}

# 告警(OCV5-410):永远 best-effort、永远 return 0,不能让告警问题改变看护的判定或退出码。
watch_alert_bin() {
  if [[ -n "${WATCH_ALERT_BIN:-}" ]]; then
    printf '%s\n' "$WATCH_ALERT_BIN"
  elif [[ -x "${WATCH_SCRIPT_DIR}/alert.sh" ]]; then
    printf '%s\n' "${WATCH_SCRIPT_DIR}/alert.sh"
  fi
  return 0
}

watch_alert() { # <critical|warning|info> <event> <message>
  local bin
  bin="$(watch_alert_bin)"
  [[ -n "$bin" && -x "$bin" ]] || return 0
  # 只入队(写 spool / 演练记录,毫秒级、不连网);投递在本拍结束的 watch_alert_flush。
  if ! WATCH_LOG="$WATCH_LOG" WATCH_LIVE="$WATCH_LIVE" timeout 10 "$bin" \
    --event "$2" --severity "$1" --message "$3" >/dev/null 2>&1; then
    wlog "WARN 告警脚本返回非 0 event=$2" || true
  fi
  return 0
}

watch_alert_flush() {
  local bin
  bin="$(watch_alert_bin)"
  [[ -n "$bin" && -x "$bin" ]] || return 0
  # alert.sh 自己有 20s 总预算与逐通道超时;这里的 timeout 只兜底。
  if ! WATCH_LOG="$WATCH_LOG" WATCH_LIVE="$WATCH_LIVE" timeout 30 "$bin" --flush >/dev/null 2>&1; then
    wlog "WARN 告警补投失败" || true
  fi
  return 0
}

# 状态文件与通知只描述许可、是否真的探针、健康三件事。禁止写成 healthy。
status_path() {
  if [[ -n "${WATCH_STATUS:-}" ]]; then
    printf '%s\n' "$WATCH_STATUS"
  else
    printf '%s\n' "${WATCH_RUN_DIR}/watch-status"
  fi
}

notify_state_path() {
  if [[ -n "${WATCH_NOTIFY_STATE:-}" ]]; then
    printf '%s\n' "$WATCH_NOTIFY_STATE"
  else
    printf '%s\n' "${WATCH_RUN_DIR}/watch-notify-state"
  fi
}

sanitize_status_token() {
  local s="$1"
  # 连字符放在字符类末尾，避免 tr 把 +- 当成区间吃掉 deps-pg。
  s="$(printf '%s' "$s" | tr -cd 'A-Za-z0-9._:,+-')"
  printf '%s' "${s:0:160}"
}

recovery_marker_present() {
  [[ -e "$WATCH_DISARM" ]]
}

manual_recovery_present() {
  [[ -e "$WATCH_MANUAL_RECOVERY" ]]
}

suppression_reason_from_files() {
  local out="" raw
  if recovery_marker_present; then
    raw=""
    if [[ -f "$WATCH_DISARM" && ! -L "$WATCH_DISARM" ]]; then
      raw="$(parse_kv_file "$WATCH_DISARM" reason || true)"
    fi
    raw="$(sanitize_status_token "${raw:-present}")"
    out="marker:${raw:-present}"
  fi
  if manual_recovery_present; then
    raw=""
    if [[ -f "$WATCH_MANUAL_RECOVERY" && ! -L "$WATCH_MANUAL_RECOVERY" ]]; then
      raw="$(parse_kv_file "$WATCH_MANUAL_RECOVERY" reason || true)"
    fi
    raw="$(sanitize_status_token "${raw:-present}")"
    if [[ -n "$out" ]]; then
      out="${out},manual:${raw:-present}"
    else
      out="manual:${raw:-present}"
    fi
  fi
  printf '%s\n' "$out"
}

write_watch_status() {
  local armed="$1" suppression="$2" observed="$3" health="$4"
  local path dir lock tmp now
  case "$armed" in
    true|false) ;;
    *) return 1 ;;
  esac
  case "$observed" in
    true|false) ;;
    *) return 1 ;;
  esac
  case "$health" in
    green|red|unobserved) ;;
    *) return 1 ;;
  esac
  suppression="$(sanitize_status_token "$suppression")"
  path="$(status_path)"
  dir="$(dirname -- "$path")"
  mkdir -p -- "$dir" || return 1
  lock="${dir}/.watch-status.lock"
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  (
    flock -w 5 9 || exit 1
    tmp="$(mktemp "${dir}/.watch-status.XXXXXX")" || exit 1
    trap 'rm -f -- "$tmp"' EXIT
    {
      printf 'recovery_armed=%s\n' "$armed"
      printf 'suppression_reason=%s\n' "$suppression"
      printf 'observation_executed=%s\n' "$observed"
      printf 'health=%s\n' "$health"
      printf 'checked_at=%s\n' "$now"
    } >"$tmp" || exit 1
    grep -q '^recovery_armed=' "$tmp" \
      && grep -q '^suppression_reason=' "$tmp" \
      && grep -q '^observation_executed=' "$tmp" \
      && grep -q '^health=' "$tmp" \
      && grep -q '^checked_at=' "$tmp" \
      && ! grep -q 'healthy' "$tmp" \
      || { rm -f -- "$tmp"; exit 1; }
    chmod 0640 "$tmp" || exit 1
    mv -T -- "$tmp" "$path" || exit 1
  ) 9>"$lock"
}

notify_watch_state() {
  local armed="$1" suppression="$2" observed="$3" health="$4"
  local path dir lock fp now last_fp last_at cooldown age should tmp
  suppression="$(sanitize_status_token "$suppression")"
  fp="${armed}|${suppression}|${observed}|${health}"
  now="$(watch_now)"
  cooldown="${WATCH_NOTIFY_COOLDOWN_SEC:-21600}"
  [[ "$cooldown" =~ ^[0-9]+$ ]] || cooldown=21600
  path="$(notify_state_path)"
  dir="$(dirname -- "$path")"
  mkdir -p -- "$dir" || return 1
  lock="${dir}/.watch-notify.lock"
  (
    flock -w 5 9 || exit 1
    last_fp=""
    last_at=0
    if [[ -f "$path" && ! -L "$path" ]]; then
      last_fp="$(parse_kv_file "$path" fingerprint || true)"
      last_at="$(parse_kv_file "$path" notified_at || true)"
    fi
    should=0
    if [[ "$fp" != "$last_fp" ]]; then
      should=1
    elif [[ "$last_at" =~ ^[0-9]+$ ]]; then
      age=$(( now - last_at ))
      if (( age >= cooldown )); then
        should=1
      fi
    else
      should=1
    fi
    if (( should == 0 )); then
      exit 0
    fi
    wlog "watch-status recovery_armed=${armed} suppression_reason=${suppression:-none} observation_executed=${observed} health=${health}" || exit 1
    # 本拍刚由 FAIL-LOUD / 两级兜底失败转为停用:已有专门告警,这里不重复报。
    if [[ "$armed" == false && "$observed" == true && "$health" == red && "${WATCH_DISARM_ALERTED:-0}" != 1 ]]; then
      watch_alert warning disarmed_red "自动回滚处于停用（${suppression:-none}），只读巡检发现复合健康红。自动回滚不会动作，需要人工处理。下一步：查 healthz 与 journalctl -u ${WATCH_MASTER_UNIT}；恢复后 watch.sh --rearm。"
    elif [[ "$health" == green && "$last_fp" == *"|red" ]]; then
      watch_alert info recovered "复合健康已恢复为绿（recovery_armed=${armed}）。"
    fi
    tmp="$(mktemp "${dir}/.watch-notify.XXXXXX")" || exit 1
    trap 'rm -f -- "$tmp"' EXIT
    {
      printf 'fingerprint=%s\n' "$fp"
      printf 'notified_at=%s\n' "$now"
    } >"$tmp" || exit 1
    mv -T -- "$tmp" "$path" || exit 1
  ) 9>"$lock"
}

emit_watch_status() {
  write_watch_status "$1" "$2" "$3" "$4" || return 1
  notify_watch_state "$1" "$2" "$3" "$4"
}

# 标记或人工恢复文件存在：只读探针，不累计失败，不清理标记，不进入 tier。
# 正常写完状态后返回 0。disabled 不是 healthy，健康只出现在 health= 字段。
observe_while_suppressed() {
  local health=red suppression
  if compound_green; then
    health=green
  fi
  suppression="$(suppression_reason_from_files)"
  emit_watch_status false "$suppression" true "$health"
}

watch_once() {
  if ! release_policy_context_absent; then
    local policy_health=red
    if compound_green; then policy_health=green; fi
    wlog "release-policy hold: observe only, retain operation and markers"
    emit_watch_status false release-policy-hold true "$policy_health" || true
    return 0
  fi
  local count reason loud once_budget skip_tier1=0
  once_budget="${WATCH_ONCE_BUDGET_SEC:-95}"
  [[ "$once_budget" =~ ^[1-9][0-9]*$ ]] || once_budget=95
  local WATCH_TICK_DEADLINE=$(( SECONDS + once_budget ))
  WATCH_LAST_MASTER_BODY=""

  if recovery_marker_present || manual_recovery_present; then
    observe_while_suppressed
    return
  fi
  if lock_is_live_exemption; then
    wlog "发布锁活且未过期,退出"
    emit_watch_status true deploy-lock false unobserved || true
    return 0
  fi
  if maint_is_live_exemption; then
    wlog "维护窗口未到期,退出"
    emit_watch_status true maint false unobserved || true
    return 0
  fi

  local post_wait budget_rem wait_now shortfall
  post_wait="${WATCH_POST_RESTART_WAIT_SEC:-${WATCH_ONCE_POST_RESTART_WAIT_SEC:-60}}"
  [[ "$post_wait" =~ ^[0-9]+$ ]] || post_wait=60

  # OCV5-818: 上一拍因整拍预算不足将 tier1/tier2 就绪复查或 egress 槽翻转延至本拍,在 cutover-grace 之前处理
  local pending_file pending_tier pending_stage pending_cur pending_target pending_deadline now_ts
  pending_file="$(tier_pending_path)"
  if [[ -f "$pending_file" && ! -L "$pending_file" ]]; then
    pending_tier="$(parse_kv_file "$pending_file" tier || true)"
    pending_stage="$(parse_kv_file "$pending_file" stage || true)"
    pending_stage="${pending_stage:-ready}"
    pending_cur="$(parse_kv_file "$pending_file" cur || true)"
    pending_target="$(parse_kv_file "$pending_file" target || true)"
    pending_deadline="$(parse_kv_file "$pending_file" deadline || true)"
    if [[ ( "$pending_tier" == tier1 || "$pending_tier" == tier2 ) && "$pending_deadline" =~ ^[0-9]+$ ]]; then
      now_ts="$(watch_now)"
      if [[ "$pending_stage" == egress-flip ]]; then
        local slot_port=18898 flip_rc=0
        [[ "$pending_target" == B ]] && slot_port=18899
        if curl -fsS --max-time 2 "http://127.0.0.1:${slot_port}/internal/v5/egress-slot-health" >/dev/null 2>&1; then
          wlog "${pending_tier} 待续 egress 新槽 ${pending_target} 已就绪,执行停旧槽 ${pending_cur:-none} 并重启 master"
          WATCH_RESUME_CUR="$pending_cur" WATCH_RESUME_TARGET="$pending_target" \
            watch_policy_mutation complete_deferred_egress_flip_legacy || flip_rc=$?
          if [[ "$flip_rc" == 75 ]]; then
            wlog "恢复锁忙或 policy hold,本拍保留待续 egress 翻转"
            emit_watch_status false recovery-wait true red || true
            return 0
          fi
          if [[ "$flip_rc" == 0 ]]; then
            budget_rem=$(( WATCH_TICK_DEADLINE - SECONDS ))
            (( budget_rem < 0 )) && budget_rem=0
            wait_now="$post_wait"
            (( budget_rem < wait_now )) && wait_now="$budget_rem"
            if watch_wait_ready_stable 0 "$wait_now"; then
              clear_tier_pending
              write_fail_count 0
              write_deps_pg_fail_count 0
              wlog "${pending_tier} 待续 egress 翻转后转绿,冻结计数"
              if [[ "$pending_tier" == tier1 ]]; then
                watch_alert critical tier1_rolled_back "tier1 已回切到上一份 release 并恢复复合健康绿。当前 live=$(readlink -f "$WATCH_LIVE" 2>/dev/null || echo unknown)。下一步：查出问题的那次发布。"
              else
                watch_alert critical tier2_restored "tier2 已恢复 unit 并转绿。下一步：确认 live 指向与 unit 来源，排查原因。"
              fi
              emit_watch_status true "" true green || true
              return 0
            fi
            if (( wait_now < post_wait )); then
              shortfall=$(( post_wait - wait_now ))
              write_tier_pending "$pending_tier" "$(( $(watch_now) + shortfall ))" ready || true
              emit_watch_status true "${pending_tier}-verify-pending" true red || true
              return 0
            fi
          fi
          clear_tier_pending
          if [[ "$pending_tier" == tier1 ]]; then
            wlog "tier1 待续 egress 翻转后仍红,进入 tier2"
            watch_alert critical tier1_still_red "tier1 回切后复合健康仍红，进入 tier2（恢复 unit）。"
            skip_tier1=1
          else
            write_manual_recovery "tier1+tier2-failed"
            write_disarm "tier1+tier2-failed"
            WATCH_DISARM_ALERTED=1
            watch_alert critical rollback_failed "两级兜底后仍红，已停用本看护的自动回滚（watch-disarmed + manual-recovery）。lease worker 的 autorecover 接管：退避重试两级兜底，稳定绿后自动归档标记；仍失败自动开工单派给 AI。"
            emit_watch_status false "$(suppression_reason_from_files)" true red || true
            return 1
          fi
        elif (( now_ts < pending_deadline )); then
          wlog "${pending_tier} 待续 egress 新槽 ${pending_target} 仍未就绪,保留旧槽 ${pending_cur:-none}(剩余 $((pending_deadline - now_ts))s)"
          emit_watch_status true "${pending_tier}-egress-pending" true red || true
          return 0
        else
          clear_tier_pending
          wlog "${pending_tier} 待续 egress 新槽 ${pending_target} 超时未就绪,保留旧槽 ${pending_cur:-none}"
          if [[ "$pending_tier" == tier1 ]]; then
            watch_alert critical tier1_still_red "tier1 egress 新槽超时未就绪，保留旧槽并进入 tier2（恢复 unit）。"
            skip_tier1=1
          else
            write_manual_recovery "tier1+tier2-failed"
            write_disarm "tier1+tier2-failed"
            WATCH_DISARM_ALERTED=1
            watch_alert critical rollback_failed "两级兜底后仍红，已停用本看护的自动回滚（watch-disarmed + manual-recovery）。lease worker 的 autorecover 接管：退避重试两级兜底，稳定绿后自动归档标记；仍失败自动开工单派给 AI。"
            emit_watch_status false "$(suppression_reason_from_files)" true red || true
            return 1
          fi
        fi
      elif [[ "$pending_stage" == legacy-egress-stop ]]; then
        local leg_rc=0
        watch_policy_mutation complete_deferred_legacy_egress_legacy || leg_rc=$?
        if [[ "$leg_rc" == 75 ]]; then
          emit_watch_status false recovery-wait true red || true
          return 0
        fi
        if [[ "$leg_rc" == 76 ]]; then
          if (( now_ts < pending_deadline )); then
            write_tier_pending "$pending_tier" "$pending_deadline" "${WATCH_DEFERRED_STAGE:-legacy-egress-stop}" "${WATCH_DEFERRED_CUR:-}" "${WATCH_DEFERRED_TARGET:-}" || true
            emit_watch_status true "${pending_tier}-egress-pending" true red || true
            return 0
          fi
          leg_rc=1
        fi
        if [[ "$leg_rc" == 0 ]]; then
          budget_rem=$(( WATCH_TICK_DEADLINE - SECONDS ))
          (( budget_rem < 0 )) && budget_rem=0
          wait_now="$post_wait"
          (( budget_rem < wait_now )) && wait_now="$budget_rem"
          if watch_wait_ready_stable 0 "$wait_now"; then
            clear_tier_pending
            write_fail_count 0
            write_deps_pg_fail_count 0
            emit_watch_status true "" true green || true
            return 0
          fi
          if (( wait_now < post_wait )); then
            shortfall=$(( post_wait - wait_now ))
            write_tier_pending "$pending_tier" "$(( $(watch_now) + shortfall ))" ready || true
            emit_watch_status true "${pending_tier}-verify-pending" true red || true
            return 0
          fi
        fi
        clear_tier_pending
        if [[ "$pending_tier" == tier1 ]]; then
          skip_tier1=1
        else
          write_manual_recovery "tier1+tier2-failed"
          write_disarm "tier1+tier2-failed"
          WATCH_DISARM_ALERTED=1
          emit_watch_status false "$(suppression_reason_from_files)" true red || true
          return 1
        fi
      else
        if compound_green; then
          clear_tier_pending
          write_fail_count 0
          write_deps_pg_fail_count 0
          wlog "${pending_tier} 待复查转绿,冻结计数"
          if [[ "$pending_tier" == tier1 ]]; then
            watch_alert critical tier1_rolled_back "tier1 已回切到上一份 release 并恢复复合健康绿。当前 live=$(readlink -f "$WATCH_LIVE" 2>/dev/null || echo unknown)。下一步：查出问题的那次发布。"
          else
            watch_alert critical tier2_restored "tier2 已恢复 unit 并转绿。下一步：确认 live 指向与 unit 来源，排查原因。"
          fi
          emit_watch_status true "" true green || true
          return 0
        fi
        if (( now_ts < pending_deadline )); then
          wlog "${pending_tier} 待复查中,等待网关就绪(剩余 $((pending_deadline - now_ts))s)"
          emit_watch_status true "${pending_tier}-verify-pending" true red || true
          return 0
        fi
        clear_tier_pending
        if [[ "$pending_tier" == tier1 ]]; then
          wlog "tier1 待复查超时仍红,进入 tier2"
          watch_alert critical tier1_still_red "tier1 回切后复合健康仍红，进入 tier2（恢复 unit）。"
          skip_tier1=1
        else
          wlog "tier2 待复查超时仍红,进入 disarm"
          write_manual_recovery "tier1+tier2-failed"
          write_disarm "tier1+tier2-failed"
          WATCH_DISARM_ALERTED=1
          watch_alert critical rollback_failed "两级兜底后仍红，已停用本看护的自动回滚（watch-disarmed + manual-recovery）。lease worker 的 autorecover 接管：退避重试两级兜底，稳定绿后自动归档标记；仍失败自动开工单派给 AI。"
          emit_watch_status false "$(suppression_reason_from_files)" true red || true
          return 1
        fi
      fi
    else
      clear_tier_pending
    fi
  fi

  if (( skip_tier1 == 0 )); then
    if in_cutover_grace; then
      wlog "cutover grace 未到期(绝对 until,不看 ActiveEnterTimestamp),退出"
      emit_watch_status true grace false unobserved || true
      return 0
    fi

    if compound_green; then
      write_fail_count 0
      write_deps_pg_fail_count 0
      wlog "复合健康绿,清失败计数"
      emit_watch_status true "" true green || true
      return 0
    fi

    if loud="$(classify_fail_loud)"; then
      if [[ "$loud" == "deps-pg" ]]; then
        local pg_count pg_thresh
        pg_thresh="${WATCH_DEPS_PG_FAIL_THRESHOLD:-3}"
        [[ "$pg_thresh" =~ ^[1-9][0-9]*$ ]] || pg_thresh=3
        pg_count="$(read_deps_pg_fail_count)"
        pg_count=$((pg_count + 1))
        write_deps_pg_fail_count "$pg_count"
        if (( pg_count < pg_thresh )); then
          wlog "WARN deps-pg 瞬态探测异常 count=${pg_count}/${pg_thresh},未达 FAIL-LOUD 阈值,不回切也不停用"
          emit_watch_status true "" true red || true
          return 0
        fi
        wlog "FAIL-LOUD class=$loud 连续 ${pg_count}/${pg_thresh} 次,不自动回切"
      else
        write_deps_pg_fail_count 0
        wlog "FAIL-LOUD class=$loud 不自动回切"
      fi
      write_manual_recovery "$loud"
      write_disarm "$loud"
      WATCH_DISARM_ALERTED=1
      emit_watch_status false "$(suppression_reason_from_files)" true red || true
      watch_alert critical fail_loud "FAIL-LOUD class=${loud}：不自动回切，已写停用标记与 manual-recovery。lease worker 的 autorecover 接管：依赖/现场恢复后稳定绿即自动归档标记并恢复保护；超时自动开工单派给 AI。"
      return 0
    fi

    write_deps_pg_fail_count 0
    count="$(read_fail_count)"
    count=$((count + 1))
    write_fail_count "$count"
    wlog "复合健康红 count=$count/$WATCH_FAIL_THRESHOLD master_unit=$(unit_is_active "$WATCH_MASTER_UNIT" && echo active || echo down) egress_unit=$(unit_is_active "$WATCH_EGRESS_UNIT" && echo active || echo down)"

    if (( count < WATCH_FAIL_THRESHOLD )); then
      emit_watch_status true "" true red || true
      return 0
    fi

    wlog "达到阈值,进入两级兜底"
    watch_alert critical rollback_start "复合健康连续红 ${count}/${WATCH_FAIL_THRESHOLD}，开始两级兜底（tier1 回切上一份 release → tier2 恢复 unit）$(is_true_dry && echo '（WATCH_DRY 演练）')。"
  fi

  if (( skip_tier1 == 0 )); then
    if prev_release_is_valid; then
      local policy_tier_rc=0
      tier1_rollback || policy_tier_rc=$?
      if [[ "$policy_tier_rc" == 75 ]]; then
        wlog "恢复锁忙或 policy hold,本拍等待"
        emit_watch_status false recovery-wait true red || true
        return 0
      fi
      if [[ "$policy_tier_rc" == 76 ]]; then
        write_tier_pending tier1 "$(( $(watch_now) + 90 ))" "${WATCH_DEFERRED_STAGE:-egress-flip}" "${WATCH_DEFERRED_CUR:-}" "${WATCH_DEFERRED_TARGET:-}" || true
        wlog "tier1 egress 步骤因本拍预算不足延至下一拍(stage=${WATCH_DEFERRED_STAGE:-egress-flip},保留旧槽 ${WATCH_DEFERRED_CUR:-none})"
        emit_watch_status true tier1-egress-pending true red || true
        return 0
      fi
      if [[ "$policy_tier_rc" == 0 ]]; then
        if is_true_dry || [[ "$WATCH_SKIP_ACTIONS" == 1 ]]; then
          wlog "tier1 dry 不计为转绿,不冻结(避免把演练当恢复)"
          emit_watch_status true "" true red || true
          return 0
        fi
        budget_rem=$(( WATCH_TICK_DEADLINE - SECONDS ))
        (( budget_rem < 0 )) && budget_rem=0
        wait_now="$post_wait"
        (( budget_rem < wait_now )) && wait_now="$budget_rem"
        if watch_wait_ready_stable 0 "$wait_now"; then
          clear_tier_pending
          write_fail_count 0
          write_deps_pg_fail_count 0
          wlog "tier1 成功且转绿,冻结计数"
          watch_alert critical tier1_rolled_back "tier1 已回切到上一份 release 并恢复复合健康绿。当前 live=$(readlink -f "$WATCH_LIVE" 2>/dev/null || echo unknown)。下一步：查出问题的那次发布。"
          emit_watch_status true "" true green || true
          return 0
        fi
        if (( wait_now < post_wait )); then
          shortfall=$(( post_wait - wait_now ))
          write_tier_pending tier1 "$(( $(watch_now) + shortfall ))" ready || true
          wlog "tier1 本拍预算耗尽(已等 ${wait_now}s/${post_wait}s),持久化待复查交下一拍"
          emit_watch_status true tier1-verify-pending true red || true
          return 0
        fi
        wlog "tier1 回切后在启动等待窗口(${post_wait}s)内仍红,进入 tier2"
        watch_alert critical tier1_still_red "tier1 回切后复合健康仍红，进入 tier2（恢复 unit）。"
      fi
    else
      wlog "无上一份合法 release,跳过 tier1 直接 tier2"
      watch_alert warning tier1_skipped "没有上一份合法 release，跳过 tier1，直接 tier2。"
    fi
  fi

  local policy_tier2_rc=0
  tier2_restore_units || policy_tier2_rc=$?
  if [[ "$policy_tier2_rc" == 75 ]]; then
    wlog "恢复锁忙或 policy hold,本拍等待"
    emit_watch_status false recovery-wait true red || true
    return 0
  fi
  if [[ "$policy_tier2_rc" == 76 ]]; then
    write_tier_pending tier2 "$(( $(watch_now) + 90 ))" "${WATCH_DEFERRED_STAGE:-egress-flip}" "${WATCH_DEFERRED_CUR:-}" "${WATCH_DEFERRED_TARGET:-}" || true
    wlog "tier2 egress 步骤因本拍预算不足延至下一拍(stage=${WATCH_DEFERRED_STAGE:-egress-flip},保留旧槽 ${WATCH_DEFERRED_CUR:-none})"
    emit_watch_status true tier2-egress-pending true red || true
    return 0
  fi
  if [[ "$policy_tier2_rc" == 0 ]]; then
    if [[ "$WATCH_SKIP_ACTIONS" == 1 ]] || is_true_dry; then
      wlog "tier2 dry 完成"
      emit_watch_status true "" true red || true
      return 0
    fi
    budget_rem=$(( WATCH_TICK_DEADLINE - SECONDS ))
    (( budget_rem < 0 )) && budget_rem=0
    wait_now="$post_wait"
    (( budget_rem < wait_now )) && wait_now="$budget_rem"
    if watch_wait_ready_stable 0 "$wait_now"; then
      clear_tier_pending
      write_fail_count 0
      write_deps_pg_fail_count 0
      wlog "tier2 成功且转绿,冻结计数"
      watch_alert critical tier2_restored "tier2 已恢复 unit 并转绿。下一步：确认 live 指向与 unit 来源，排查原因。"
      emit_watch_status true "" true green || true
      return 0
    fi
    if (( wait_now < post_wait )); then
      shortfall=$(( post_wait - wait_now ))
      write_tier_pending tier2 "$(( $(watch_now) + shortfall ))" ready || true
      wlog "tier2 本拍预算耗尽(已等 ${wait_now}s/${post_wait}s),持久化待复查交下一拍"
      emit_watch_status true tier2-verify-pending true red || true
      return 0
    fi
  fi

  clear_tier_pending
  write_manual_recovery "tier1+tier2-failed"
  write_disarm "tier1+tier2-failed"
  wlog "两级兜底仍红,已 disarm。autorecover 接管(退避重试兜底,仍失败自动开工单派给 AI)。"
  WATCH_DISARM_ALERTED=1
  watch_alert critical rollback_failed "两级兜底后仍红，已停用本看护的自动回滚（watch-disarmed + manual-recovery）。lease worker 的 autorecover 接管：退避重试两级兜底，稳定绿后自动归档标记；仍失败自动开工单派给 AI。"
  emit_watch_status false "$(suppression_reason_from_files)" true red || true
  return 1
}

# OCV5-404:人工显式重新武装。只把停用标记改名归档(留证据),不删、不重启、不回切。
# 整个检查与归档都持有 selfhost 发布锁(deploy.lock 的 flock):期间不会有 --deploy 开始,
# 也不会有第二个 --rearm。任一条件不满足就拒绝,停用标记与失败计数都不动。
rearm_refuse() {
  wlog "rearm 拒绝: $*"
  printf 'REARM_REFUSED %s\n' "$*" >&2
  watch_alert warning rearm_refused "watch.sh --rearm 被拒绝：$*"
}

# 08-18 停用的原因就是 deps-pg:healthz 必须明确给出 deps.pg=ok,缺字段也算没确认。
master_deps_pg_ok() {
  local body="${WATCH_LAST_MASTER_BODY:-${WATCH_STUB_MASTER_BODY:-}}" pg
  [[ -n "$body" ]] || return 1
  pg="$(echo "$body" | jq -er '.deps.pg // empty' 2>/dev/null || true)"
  [[ "$pg" == "ok" ]]
}

rearm_preconditions() {
  local i checks="$WATCH_REARM_CHECKS" interval="$WATCH_REARM_INTERVAL_SEC" self_sha inst_sha
  [[ "$checks" =~ ^[1-9][0-9]*$ ]] || checks=3
  [[ "$interval" =~ ^[0-9]+$ ]] || interval=5
  if is_true_dry; then
    rearm_refuse "WATCH_DRY=1,重新武装不会恢复自动回滚"; return 1
  fi
  if [[ ! -f "$WATCH_INSTALLED_BIN" ]]; then
    rearm_refuse "缺已安装副本 $WATCH_INSTALLED_BIN"; return 1
  fi
  self_sha="$(sha256sum <"${BASH_SOURCE[0]}")"
  inst_sha="$(sha256sum <"$WATCH_INSTALLED_BIN")"
  if [[ "$self_sha" != "$inst_sha" ]]; then
    rearm_refuse "已安装副本与本脚本不一致,先安装再武装"; return 1
  fi
  for ((i = 1; i <= checks; i++)); do
    if [[ ! -f "$WATCH_DISARM" || -L "$WATCH_DISARM" ]]; then
      rearm_refuse "停用标记不是普通文件: $WATCH_DISARM"; return 1
    fi
    if manual_recovery_present; then rearm_refuse "manual-recovery 存在,先走应急恢复"; return 1; fi
    if lock_is_live_exemption; then rearm_refuse "发布锁活"; return 1; fi
    if maint_is_live_exemption; then rearm_refuse "维护窗口未到期"; return 1; fi
    if in_cutover_grace; then rearm_refuse "cutover grace 未到期"; return 1; fi
    WATCH_LAST_MASTER_BODY=""
    if ! compound_green; then rearm_refuse "复合健康红(第 $i/$checks 次)"; return 1; fi
    if ! master_deps_pg_ok; then rearm_refuse "healthz 未确认 deps.pg=ok(第 $i/$checks 次)"; return 1; fi
    if (( i < checks && interval > 0 )); then sleep "$interval"; fi
  done
  # 最后一次探针之后、归档之前再看一遍人为标记。
  if [[ ! -f "$WATCH_DISARM" || -L "$WATCH_DISARM" ]]; then
    rearm_refuse "停用标记不是普通文件: $WATCH_DISARM"; return 1
  fi
  if manual_recovery_present; then rearm_refuse "manual-recovery 存在,先走应急恢复"; return 1; fi
  if maint_is_live_exemption; then rearm_refuse "维护窗口未到期"; return 1; fi
  if in_cutover_grace; then rearm_refuse "cutover grace 未到期"; return 1; fi
}

watch_rearm() {
  release_policy_context_absent || { rearm_refuse "release-policy operation unresolved"; return 75; }
  local old_count dst
  if [[ ! -e "$WATCH_DISARM" && ! -L "$WATCH_DISARM" ]]; then
    wlog "rearm: 无停用标记,看护已武装"
    echo "REARM_NOOP"
    return 0
  fi
  mkdir -p -- "$(dirname -- "$WATCH_LOCK")"
  if [[ ! -e "$WATCH_LOCK" && ! -L "$WATCH_LOCK" ]]; then
    # 与 deploy 的锁准备一致:root 0600 普通文件。已存在则不动(noclobber)。
    ( umask 077; set -C; : >"$WATCH_LOCK" ) 2>/dev/null || true
  fi
  if [[ ! -f "$WATCH_LOCK" || -L "$WATCH_LOCK" ]]; then
    rearm_refuse "发布锁文件不是普通文件: $WATCH_LOCK"; return 1
  fi
  # <> 不截断;锁文件不承载数据。deploy 拿不到锁会每 POLL 秒重试,不会失败。
  exec 8<>"$WATCH_LOCK" || { rearm_refuse "无法打开发布锁 $WATCH_LOCK"; return 1; }
  if ! flock -n 8; then
    exec 8<&-
    rearm_refuse "发布锁被占用(有 --deploy 或另一个 --rearm 在跑)"; return 1
  fi
  if ! release_policy_context_absent; then
    exec 8<&-
    rearm_refuse "release-policy operation unresolved"
    return 75
  fi
  if ! rearm_preconditions; then
    exec 8<&-
    return 1
  fi
  # 计数在锁内、全部检查通过之后才清;归档失败就恢复原值,拒绝时计数不变。
  old_count="$(read_fail_count)"
  local old_pg_count
  old_pg_count="$(read_deps_pg_fail_count)"
  dst="${WATCH_DISARM}.rearmed-$(date -u +%Y%m%dT%H%M%SZ)"
  if [[ -e "$dst" || -L "$dst" ]]; then
    exec 8<&-
    rearm_refuse "归档目标已存在: $dst"; return 1
  fi
  write_fail_count 0
  write_deps_pg_fail_count 0
  clear_tier_pending
  if ! mv -T -- "$WATCH_DISARM" "$dst" || [[ -e "$WATCH_DISARM" || ! -f "$dst" ]]; then
    write_fail_count "$old_count"
    write_deps_pg_fail_count "$old_pg_count"
    exec 8<&-
    rearm_refuse "归档停用标记失败,失败计数已恢复为 $old_count"; return 1
  fi
  emit_watch_status true "" true green || wlog "WARN rearm 后状态文件写入失败"
  wlog "rearm: 已重新武装,停用标记归档到 $dst"
  watch_alert info rearmed "已重新武装自动回滚，停用标记归档到 ${dst}。"
  exec 8<&-
  echo "REARM_OK archived=$dst"
}

# OCV5-420:纯 AI 项目,没人会来跑 --rearm 或应急恢复。lease worker 的 autorecover 调本模式:
# 持发布锁;连续 WATCH_REARM_CHECKS 次复合健康绿且 deps.pg=ok → 归档 manual-recovery 与停用标记
# (看护恢复全部保护);仍红 → 外部依赖 / schema / env 类不回切(回切救不了,等依赖或修代码),
# 其余走与阈值路径相同的两级兜底(tier1 回上一份 release → tier2 恢复备份 unit)。
# --probe-only 只探测、只在绿时清标记,不动现场(兜底次数用完后的周期探测)。
# 退出码:0 绿(标记已清);1 仍红;3 外部依赖/需修代码类,未回切;75 现在不能动(锁/窗口/演练模式)。
watch_autoclear_markers() { # <how>
  release_policy_context_absent || return 75
  local how="$1" ts dst cleared=""
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  if [[ -f "$WATCH_MANUAL_RECOVERY" && ! -L "$WATCH_MANUAL_RECOVERY" ]]; then
    dst="${WATCH_MANUAL_RECOVERY}.autocleared-$ts"
    if mv -T -- "$WATCH_MANUAL_RECOVERY" "$dst"; then cleared="$cleared manual-recovery"; fi
  fi
  if [[ -f "$WATCH_DISARM" && ! -L "$WATCH_DISARM" ]]; then
    write_fail_count 0
    write_deps_pg_fail_count 0
    clear_tier_pending
    dst="${WATCH_DISARM}.autorearmed-$ts"
    if mv -T -- "$WATCH_DISARM" "$dst"; then cleared="$cleared disarm"; fi
  fi
  if manual_recovery_present || recovery_marker_present; then
    wlog "autorecover: 标记未能全部归档(可能是符号链接)"
    return 1
  fi
  emit_watch_status true "" true green || true
  if [[ -n "$cleared" ]]; then
    wlog "autorecover: $how,已归档:$cleared"
    watch_alert info autorecovered "自动恢复：${how}，已归档${cleared}，看护恢复自动回滚保护。live=$(readlink -f "$WATCH_LIVE" 2>/dev/null || echo unknown)"
  fi
  return 0
}

watch_stable_green() {
  local i checks="$WATCH_REARM_CHECKS" interval="$WATCH_REARM_INTERVAL_SEC"
  [[ "$checks" =~ ^[1-9][0-9]*$ ]] || checks=3
  [[ "$interval" =~ ^[0-9]+$ ]] || interval=5
  for ((i = 1; i <= checks; i++)); do
    WATCH_LAST_MASTER_BODY=""
    compound_green || return 1
    master_deps_pg_ok || return 1
    if (( i < checks && interval > 0 )); then sleep "$interval"; fi
  done
}

# OCV5-818: Type=simple 网关在 systemctl restart 返回后需 ~20-45s 完成加载与监听;
# 在启动宽限窗口内轮询等待就绪再判成败,避免 tier1 在未 ready 时误判失败直接跌入 tier2。
watch_wait_ready_stable() { # <require_deps_pg: 0|1> [wait_sec]
  local require_pg="${1:-1}"
  local wait_sec="${2:-${WATCH_POST_RESTART_WAIT_SEC:-${WATCH_GRACE_SEC:-90}}}"
  local poll_sec="${WATCH_POST_RESTART_POLL_SEC:-3}"
  local deadline rem sl
  [[ "$wait_sec" =~ ^[0-9]+$ ]] || wait_sec=90
  [[ "$poll_sec" =~ ^[0-9]+$ ]] || poll_sec=3
  deadline=$(( SECONDS + wait_sec ))
  while true; do
    WATCH_LAST_MASTER_BODY=""
    if compound_green && { [[ "$require_pg" != 1 ]] || master_deps_pg_ok; }; then
      if [[ "$require_pg" == 1 ]]; then
        if watch_stable_green; then
          return 0
        fi
      else
        return 0
      fi
    fi
    if (( SECONDS >= deadline )); then
      return 1
    fi
    rem=$(( deadline - SECONDS ))
    sl="$poll_sec"
    (( sl <= 0 )) && sl=1
    (( sl > rem )) && sl="$rem"
    sleep "$sl"
  done
}

watch_auto_recover() { # [--probe-only]
  release_policy_context_absent || { echo "AUTORECOVER_WAIT release-policy-hold"; return 75; }
  local probe_only=0 loud tier="" post_wait
  post_wait="${WATCH_POST_RESTART_WAIT_SEC:-${WATCH_GRACE_SEC:-90}}"
  [[ "${1:-}" == --probe-only ]] && probe_only=1
  if is_true_dry; then echo "AUTORECOVER_SKIP dry"; return 75; fi
  if [[ "$WATCH_SKIP_ACTIONS" == 1 ]]; then echo "AUTORECOVER_SKIP skip-actions"; return 75; fi
  mkdir -p -- "$(dirname -- "$WATCH_LOCK")"
  if [[ ! -e "$WATCH_LOCK" && ! -L "$WATCH_LOCK" ]]; then
    ( umask 077; set -C; : >"$WATCH_LOCK" ) 2>/dev/null || true
  fi
  [[ -f "$WATCH_LOCK" && ! -L "$WATCH_LOCK" ]] || { echo "AUTORECOVER_SKIP lockfile"; return 75; }
  exec 8<>"$WATCH_LOCK" || { echo "AUTORECOVER_SKIP lockfile"; return 75; }
  if ! flock -n 8; then exec 8<&-; echo "AUTORECOVER_SKIP lock"; return 75; fi
  if ! release_policy_context_absent; then exec 8<&-; echo "AUTORECOVER_WAIT release-policy-hold"; return 75; fi
  if maint_is_live_exemption || in_cutover_grace; then
    exec 8<&-; echo "AUTORECOVER_SKIP window"; return 75
  fi
  if watch_stable_green; then
    watch_autoclear_markers "复合健康稳定绿" || { exec 8<&-; echo "AUTORECOVER_STILL_RED markers"; return 1; }
    exec 8<&-; echo "AUTORECOVER_GREEN"; return 0
  fi
  if loud="$(classify_fail_loud)"; then
    wlog "autorecover: 红但属 $loud,回切救不了,不动现场"
    exec 8<&-; echo "AUTORECOVER_WAIT class=$loud"; return 3
  fi
  if [[ "$probe_only" == 1 ]]; then
    exec 8<&-; echo "AUTORECOVER_STILL_RED probe-only"; return 1
  fi
  wlog "autorecover: 复合健康红,执行两级兜底"
  if prev_release_is_valid && tier1_rollback; then
    watch_wait_ready_stable 1 "$post_wait" && tier=tier1
  fi
  if [[ -z "$tier" ]] && tier2_restore_units; then
    watch_wait_ready_stable 1 "$post_wait" && tier=tier2
  fi
  if [[ -n "$tier" ]]; then
    watch_autoclear_markers "$tier 恢复后稳定绿" || { exec 8<&-; echo "AUTORECOVER_STILL_RED markers"; return 1; }
    exec 8<&-; echo "AUTORECOVER_RESTORED $tier"; return 0
  fi
  emit_watch_status false "$(suppression_reason_from_files)" true red || true
  exec 8<&-; echo "AUTORECOVER_STILL_RED"; return 1
}

watch_selftest() {
  local base
  base="$(mktemp -d /tmp/v5-selfhost-watch-selftest.XXXXXX)"
  echo "SELFTEST_DIR=$base"
  # dry 不再写 fail-count/disarm;selftest 用假目录 + SKIP_ACTIONS,允许写状态。
  export WATCH_DRY=0
  export WATCH_SKIP_ACTIONS=1
  export WATCH_LOG="$base/watch.log"
  export WATCH_STATUS="$base/run/watch-status"
  export WATCH_NOTIFY_STATE="$base/run/watch-notify-state"
  export WATCH_NOTIFY_COOLDOWN_SEC=21600
  export WATCH_RUN_DIR="$base/run"
  export WATCH_LOCK="$base/run/deploy.lock"
  export WATCH_MAINT="$base/run/planned-maintenance"
  export WATCH_GRACE="$base/run/cutover-grace-until"
  export WATCH_FAIL_COUNT="$base/run/health-fail-count"
  export WATCH_DISARM="$base/watch-disarmed"
  export WATCH_MANUAL_RECOVERY="$base/releases/.manual-recovery-required"
  export WATCH_RELEASES_ROOT="$base/releases"
  export WATCH_LIVE="$base/live"
  export WATCH_BACKUP_CURRENT="$base/backup"
  export WATCH_RESTORE="/bin/true"
  mkdir -p -- "$WATCH_RUN_DIR" "$WATCH_RELEASES_ROOT" "$WATCH_BACKUP_CURRENT"
  export WATCH_STUB_PG=ok WATCH_STUB_REDIS=ok WATCH_STUB_DOCKER=ok
  export WATCH_STUB_UNIT_MASTER=active WATCH_STUB_UNIT_EGRESS=active
  export WATCH_NOW_OVERRIDE=1000000000
  : >"$WATCH_LOCK"

  echo "===== 场景1: crash loop 刷 ActiveEnter 但 grace 已过期 → 必须计数 ====="
  # grace 到期;不写 ActiveEnter(看护本来就不读它)。master 红。
  printf 'until=999999990\n' >"$WATCH_GRACE"
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=ok
  write_fail_count 0
  rm -f -- "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  watch_once || true
  echo "fail_count=$(read_fail_count) (期望>=1)"
  [[ "$(read_fail_count)" -ge 1 ]] || { echo "FAIL 场景1 未计数"; return 1; }
  echo "PASS 场景1: grace 绝对到期后 crash loop 不能挡住看护"

  echo "===== 场景2: 锁过期不当豁免 ====="
  printf 'until=1\n' >"$WATCH_GRACE"
  printf 'pid=1 user=root tree=/x started=2000-01-01T00:00:00+00:00\n' >"${WATCH_LOCK}.holder"
  export WATCH_STUB_MASTER=fail
  write_fail_count 0
  watch_once || true
  echo "fail_count=$(read_fail_count) (期望>=1,锁过期仍探测)"
  [[ "$(read_fail_count)" -ge 1 ]] || { echo "FAIL 场景2"; return 1; }
  echo "PASS 场景2: 过期锁不当豁免"

  echo "===== 场景3: 活锁未过期 → 退出不清健康 ====="
  printf 'pid=%s user=root tree=/x started=%s starttime=%s\n' "$$" "$(date -Is)" "$(proc_starttime "$$")" >"${WATCH_LOCK}.holder"
  export WATCH_NOW_OVERRIDE=""
  write_fail_count 0
  watch_once
  echo "fail_count=$(read_fail_count) (期望0,不应探测)"
  [[ "$(read_fail_count)" == 0 ]] || { echo "FAIL 场景3"; return 1; }
  echo "PASS 场景3: 活锁豁免"
  export WATCH_NOW_OVERRIDE=1000000000
  rm -f -- "${WATCH_LOCK}.holder"

  echo "===== 场景4: egress 挂 master 活 → 计失败 ====="
  printf 'until=1\n' >"$WATCH_GRACE"
  export WATCH_STUB_MASTER=ok WATCH_STUB_EGRESS=fail
  write_fail_count 0
  watch_once || true
  echo "fail_count=$(read_fail_count) (期望>=1)"
  [[ "$(read_fail_count)" -ge 1 ]] || { echo "FAIL 场景4"; return 1; }
  echo "PASS 场景4: egress-only 下线会被发现"

  echo "===== 场景5: 无上一份 release 走二级 ====="
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=fail
  write_fail_count 4
  rm -f -- "${WATCH_RELEASES_ROOT}/.prev-release"
  watch_once || true
  grep -F "跳过 tier1 直接 tier2" "$WATCH_LOG" >/dev/null
  grep -F "tier2" "$WATCH_LOG" >/dev/null
  echo "PASS 场景5: 无 prev → tier2"
  echo "相关日志:"
  grep -E 'tier1|tier2|无上一份' "$WATCH_LOG" | tail -n 8

  echo "===== 场景6: schema fail-loud 不回切 ====="
  write_fail_count 0
  rm -f -- "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=ok
  export WATCH_STUB_FAIL_LOUD=schema
  watch_once || true
  [[ -f "$WATCH_MANUAL_RECOVERY" ]] || { echo "FAIL 场景6 未写 manual-recovery"; return 1; }
  [[ -f "$WATCH_DISARM" ]] || { echo "FAIL 场景6 未 disarm"; return 1; }
  echo "PASS 场景6: schema fail-loud"
  unset WATCH_STUB_FAIL_LOUD

  echo "===== 场景7: 活的 cutover grace 豁免(即使服务红) ====="
  rm -f -- "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  write_fail_count 0
  printf 'until=1000000900\n' >"$WATCH_GRACE"
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=fail
  watch_once
  [[ "$(read_fail_count)" == 0 ]] || { echo "FAIL 场景7"; return 1; }
  echo "PASS 场景7: grace until 绝对时间生效"

  echo "===== 场景8: 空 body + journal schema 关键字 → fail-loud 不回切 ====="
  printf 'until=1\n' >"$WATCH_GRACE"
  write_fail_count 0
  rm -f -- "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=ok
  export WATCH_STUB_MASTER_BODY=""
  export WATCH_STUB_JOURNAL="error: relation users does not exist"
  unset WATCH_STUB_FAIL_LOUD
  watch_once || true
  [[ -f "$WATCH_MANUAL_RECOVERY" ]] || { echo "FAIL 场景8 未写 manual-recovery"; return 1; }
  grep -q 'schema' "$WATCH_MANUAL_RECOVERY" || { echo "FAIL 场景8 reason 不是 schema"; return 1; }
  echo "PASS 场景8: 空 body 扫 journal 识别 schema"
  unset WATCH_STUB_JOURNAL WATCH_STUB_MASTER_BODY

  echo "===== 场景9: PID reuse(活 pid + 错误 starttime)不当豁免 ====="
  write_fail_count 0
  rm -f -- "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  printf 'pid=1 user=root tree=/x started=%s starttime=1\n' "$(date -Is)" >"${WATCH_LOCK}.holder"
  export WATCH_NOW_OVERRIDE=""
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=ok
  watch_once || true
  echo "fail_count=$(read_fail_count) (期望>=1,init pid 复用不豁免)"
  [[ "$(read_fail_count)" -ge 1 ]] || { echo "FAIL 场景9"; return 1; }
  echo "PASS 场景9: PID reuse 不当豁免"
  export WATCH_NOW_OVERRIDE=1000000000
  rm -f -- "${WATCH_LOCK}.holder"

  echo "===== 场景10: dry 模式不写 fail-count ====="
  export WATCH_DRY=1
  write_fail_count 0
  printf 'until=1\n' >"$WATCH_GRACE"
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=fail
  rm -f -- "$WATCH_FAIL_COUNT" "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  watch_once || true
  if [[ -f "$WATCH_FAIL_COUNT" ]]; then
    echo "FAIL 场景10 dry 仍写了 fail-count"
    return 1
  fi
  if [[ -f "$WATCH_DISARM" || -f "$WATCH_MANUAL_RECOVERY" ]]; then
    echo "FAIL 场景10 dry 仍写了 disarm/manual"
    return 1
  fi
  echo "PASS 场景10: dry 不写 fail-count/disarm/manual"
  export WATCH_DRY=0

  echo "===== 场景11: 空 flock 无 holder → 不当豁免且不打 WARN ====="
  rm -f -- "${WATCH_LOCK}.holder"
  : >"$WATCH_LOCK"
  write_fail_count 0
  rm -f -- "$WATCH_DISARM" "$WATCH_MANUAL_RECOVERY"
  printf 'until=1\n' >"$WATCH_GRACE"
  export WATCH_STUB_MASTER=fail WATCH_STUB_EGRESS=ok
  export WATCH_NOW_OVERRIDE=""
  log_before="$(wc -l <"$WATCH_LOG" | tr -d '[:space:]')"
  watch_once || true
  echo "fail_count=$(read_fail_count) (期望>=1,空锁不当豁免)"
  [[ "$(read_fail_count)" -ge 1 ]] || { echo "FAIL 场景11 空锁被豁免"; return 1; }
  if tail -n +"$((log_before + 1))" "$WATCH_LOG" | grep -q "WARN lock"; then
    echo "FAIL 场景11 空锁仍打 WARN"
    tail -n +"$((log_before + 1))" "$WATCH_LOG"
    return 1
  fi
  echo "PASS 场景11: 空锁无 holder 不打 WARN"

  echo "SELFTEST_ALL_PASS"
  echo "log=$WATCH_LOG"
  return 0
}

# ── 宿主卫生(OCV5-444)────────────────────────────────────────────────────────
# 2026-10-16 v5-dev 根盘 93%,运行期没有任何磁盘告警,10-06~16 有 5 趟列车死于 8 GiB 磁盘门;
# OCV5-443 的 PG 备份也需要“多久没成功”的监控。这里每拍只读检查并按“级别变化或冷却到期”告警。
# 永远 best-effort:不写失败计数、不碰标记、不影响 watch_once 的判定与退出码。
host_notify() { # <key> <ok|warning|critical|stale> <severity> <event> <message>
  local key="$1" level="$2" sev="$3" event="$4" msg="$5"
  local path last_level last_at now cooldown tmp
  path="${WATCH_RUN_DIR}/watch-host-${key}"
  now="$(watch_now)"
  cooldown="${WATCH_NOTIFY_COOLDOWN_SEC:-21600}"
  [[ "$cooldown" =~ ^[0-9]+$ ]] || cooldown=21600
  mkdir -p -- "$WATCH_RUN_DIR" || return 0
  last_level="$(parse_kv_file "$path" level || true)"
  last_at="$(parse_kv_file "$path" notified_at || true)"
  if [[ "$level" == ok ]]; then
    [[ "$last_level" == ok ]] && return 0
    if [[ -n "$last_level" ]]; then
      wlog "host ${key} 恢复 ok(之前 ${last_level}) ${msg}" || true
      watch_alert info "${event}_recovered" "$msg"
    fi
  else
    if [[ "$level" == "$last_level" && "$last_at" =~ ^[0-9]+$ ]] && (( now - last_at < cooldown )); then
      return 0
    fi
    wlog "host ${key} level=${level} ${msg}" || true
    watch_alert "$sev" "$event" "$msg"
  fi
  tmp="$(mktemp "${WATCH_RUN_DIR}/.watch-host-${key}.XXXXXX")" || return 0
  if printf 'level=%s\nnotified_at=%s\n' "$level" "$now" >"$tmp" && mv -T -- "$tmp" "$path"; then
    return 0
  fi
  rm -f -- "$tmp"
  return 0
}

host_disk_avail_bytes() {
  if [[ -n "$WATCH_STUB_DISK_AVAIL_BYTES" ]]; then
    printf '%s\n' "$WATCH_STUB_DISK_AVAIL_BYTES"
  else
    df -PB1 -- "$WATCH_DISK_PATH" 2>/dev/null | awk 'NR==2 {print $4}'
  fi
}

# 输出:空 = 备份未安装(无状态文件,不检查);never = 装了但从未成功;否则距上次成功的秒数。
host_backup_age() {
  local f="$WATCH_PG_BACKUP_STATUS" at epoch
  [[ -f "$f" && ! -L "$f" ]] || return 0
  at="$(jq -r '.core.lastOkAt // empty' "$f" 2>/dev/null || true)"
  epoch=""
  [[ -n "$at" ]] && epoch="$(date -u -d "$at" +%s 2>/dev/null || true)"
  if [[ "$epoch" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$(( $(watch_now) - epoch ))"
  else
    printf 'never\n'
  fi
}

# OCV5-751: harness autosave 状态只读检查（warn-only，不影响健康判定或退出码）。
host_autosave_check() {
  local f="$WATCH_AUTOSAVE_STATUS"
  [[ -f "$f" && ! -L "$f" ]] || return 0
  local now max_stale non_agent=0 dirty_count=0 dirty_since="" last_ok_at="" consec_fail=0 last_err=""
  local last_ok_epoch="" dirty_since_epoch="" last_ok_stale=0 dirty_stale=0 level=ok
  local reasons=() msg=""

  now="$(watch_now)"
  max_stale="$WATCH_AUTOSAVE_MAX_STALE_SEC"
  [[ "$max_stale" =~ ^[0-9]+$ ]] || max_stale=7200

  if jq -e 'type == "object"' "$f" >/dev/null 2>&1; then
    non_agent="$(jq -r '(.nonAgentGitEntries // 0) | if type == "number" then floor else 0 end' "$f" 2>/dev/null || echo 0)"
    dirty_count="$(jq -r '(.dirtyCount // 0) | if type == "number" then floor else 0 end' "$f" 2>/dev/null || echo 0)"
    dirty_since="$(jq -r '.dirtySince // empty' "$f" 2>/dev/null || true)"
    last_ok_at="$(jq -r '.lastOkAt // empty' "$f" 2>/dev/null || true)"
    consec_fail="$(jq -r '(.consecutiveFailures // 0) | if type == "number" then floor else 0 end' "$f" 2>/dev/null || echo 0)"
    last_err="$(jq -r '.lastError // empty' "$f" 2>/dev/null | tr '\r\n\t' '   ' | cut -c1-120 || true)"
  else
    reasons+=("状态文件不可解析")
  fi
  [[ "$non_agent" =~ ^[0-9]+$ ]] || non_agent=0
  [[ "$dirty_count" =~ ^[0-9]+$ ]] || dirty_count=0
  [[ "$consec_fail" =~ ^[0-9]+$ ]] || consec_fail=0

  if [[ -n "$last_ok_at" ]]; then
    last_ok_epoch="$(date -u -d "$last_ok_at" +%s 2>/dev/null || true)"
  fi
  if [[ ! "$last_ok_epoch" =~ ^[0-9]+$ ]] || (( now - last_ok_epoch > max_stale )); then
    last_ok_stale=1
  fi

  if [[ -n "$dirty_since" ]]; then
    dirty_since_epoch="$(date -u -d "$dirty_since" +%s 2>/dev/null || true)"
  fi
  if (( dirty_count > 0 )) && [[ "$dirty_since_epoch" =~ ^[0-9]+$ ]] && (( now - dirty_since_epoch > max_stale )); then
    dirty_stale=1
  fi

  if (( non_agent > 0 )); then
    level=unhealthy
    reasons+=("nonAgentGitEntries=${non_agent}")
  fi
  if (( dirty_count > 0 && (dirty_stale || last_ok_stale) )); then
    level=unhealthy
    reasons+=("dirtyCount=${dirty_count}(dirtySince=${dirty_since:-unknown})")
  fi
  if (( last_ok_stale )); then
    level=unhealthy
    reasons+=("lastOkAt=${last_ok_at:-missing}(超过${max_stale}s)")
  fi

  if [[ "$level" == ok ]]; then
    msg="harness autosave 状态正常（lastOkAt=${last_ok_at}，dirtyCount=${dirty_count}）。"
  else
    local reason_str="${reasons[*]}"
    msg="harness autosave 异常：${reason_str}，consecutiveFailures=${consec_fail}${last_err:+，lastError=${last_err}}。下一步：scripts/v5-selfhost-harness-autosave.sh --status；journalctl -t oc-autosave-fail。"
  fi
  host_notify harness_autosave "$level" warning harness_autosave_unhealthy "$msg"
}

# 拒绝 date -d 也会接受的相对时间（如 now）与无时区时间；备份写入 UTC ISO 秒。
host_backup_epoch() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$ ]] || return 1
  date -u -d "$1" +%s 2>/dev/null
}

# OCV5-823/1381: 新鲜度默认与 host-move/inspect_source.py 一致（36h / 36h / 192h，含边界）。
# 纯只读告警，绝不改健康判定、失败计数或 watch 退出码。可通过 WATCH_PG_BACKUP_PROBE_ENABLED=0 关闭。
host_pg_backup_check() {
  case "${WATCH_PG_BACKUP_PROBE_ENABLED:-1}" in
    0|false|no|off) return 0 ;;
  esac
  local f="$WATCH_PG_BACKUP_STATUS"
  [[ -f "$f" && ! -L "$f" ]] || return 0

  # 从同一次读取取出两层异地状态，避免恰逢原子换代时混读 at 和 lastOkAt。
  local tiers full_result full_last_ok full_at full_compress offsite_result offsite_last_ok offsite_at
  if ! tiers="$(jq -er '
    def tier: if type == "object" then . else {result:"missing"} end;
    select(type == "object") | (.full | tier) as $full | (.coreOffsite | tier) as $off |
    [$full.result, $full.lastOkAt, $full.at, $full.compress, $off.result, $off.lastOkAt, $off.at]
    | map(if type == "string" then gsub("[|[:cntrl:]]"; "?") else "" end) | join("|")
  ' "$f" 2>/dev/null)"; then
    host_notify pg_backup stale warning pg_backup_stale \
      "个人版 PG 备份状态文件不可解析（${f}）。下一步：/opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-selfhost-pg-backup.sh status；journalctl -u openclaude-v5-selfhost-pg-backup.service。"
    return 0
  fi

  IFS='|' read -r full_result full_last_ok full_at full_compress offsite_result offsite_last_ok offsite_at <<<"$tiers"
  local now max_core_age max_offsite_age max_full_age alert_over_cap=1
  now="$(watch_now)"
  max_core_age="${WATCH_PG_BACKUP_MAX_AGE_SEC:-129600}"
  [[ "$max_core_age" =~ ^[0-9]+$ ]] || max_core_age=129600
  max_offsite_age="$WATCH_PG_OFFSITE_BACKUP_MAX_AGE_SEC"
  [[ "$max_offsite_age" =~ ^(0|[1-9][0-9]*)$ ]] || max_offsite_age=129600
  max_full_age="$WATCH_PG_FULL_BACKUP_MAX_AGE_SEC"
  [[ "$max_full_age" =~ ^(0|[1-9][0-9]*)$ ]] || max_full_age=691200
  case "${WATCH_PG_BACKUP_ALERT_OVER_CAP:-1}" in
    0|false|no|off) alert_over_cap=0 ;;
  esac

  # 1) core 层新鲜度 + 异常
  local age core_result core_level core_sev core_event desc
  core_result="$(jq -r '.core.result // empty' "$f" 2>/dev/null || true)"
  age="$(host_backup_age || true)"
  if [[ -n "$age" ]]; then
    core_level=ok
    core_sev=warning
    core_event=pg_backup_stale
    if [[ "$age" == never ]]; then
      core_level=stale
      desc="从未成功"
    else
      (( age < 0 )) && age=0
      desc="$(( age / 3600 )) 小时前"
      (( age > max_core_age )) && core_level=stale
    fi
    if (( alert_over_cap )) && [[ "$core_result" == skipped_over_cap || "$core_result" == aborted_over_cap ]]; then
      if [[ "$core_level" == stale ]]; then
        core_level=over_cap_stale
        core_sev=critical
      else
        core_level=over_cap
        core_sev=warning
      fi
      core_event=pg_backup_over_cap
    fi
    host_notify pg_backup "$core_level" "$core_sev" "$core_event" \
      "个人版 PG 备份 core 层最近成功：${desc}（result=${core_result:-unknown}，上限 $(( max_core_age / 3600 )) 小时）。下一步：/opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-selfhost-pg-backup.sh status；journalctl -u openclaude-v5-selfhost-pg-backup.service。"
  fi

  # 2) full 全备层新鲜度 + skipped_over_cap / aborted_over_cap 异常（只有从未配置且无历史的 full 才静默）
  if [[ "$full_result" != missing ]]; then
    local full_epoch full_age=0 full_stale=0 full_over_cap=0
    local full_level=ok full_sev=info full_event=pg_backup_full full_desc="" full_msg=""
    if [[ "$full_result" != unconfigured || -n "$full_last_ok" || -f "$WATCH_RUN_DIR/watch-host-pg_backup_full" ]]; then
      full_epoch="$(host_backup_epoch "$full_last_ok" || true)"
      if [[ "$full_epoch" =~ ^[0-9]+$ ]] && (( full_epoch <= now )); then
        full_age=$(( now - full_epoch ))
        full_desc="$(( full_age / 86400 )) 天前（$(( full_age / 3600 )) 小时）"
        if (( full_age > max_full_age )); then
          full_stale=1
          full_desc="已超时，${full_desc}"
        fi
      else
        full_stale=1
        full_desc="从未成功或 lastOkAt 无效"
      fi
      if (( alert_over_cap )) && [[ "$full_result" == skipped_over_cap || "$full_result" == aborted_over_cap ]]; then
        full_over_cap=1
      fi
      if (( full_over_cap && full_stale )); then
        full_level=over_cap_stale
        full_sev=critical
        full_event=pg_backup_full_over_cap
      elif (( full_over_cap )); then
        full_level=over_cap
        full_sev=warning
        full_event=pg_backup_full_over_cap
      elif (( full_stale )); then
        full_level=stale
        full_sev=warning
        full_event=pg_backup_full_stale
      elif [[ "$full_result" == failed || "$full_result" == sink_missing || "$full_result" == skipped_deploy_busy ||
              "$full_result" == unconfigured || ( "$full_result" == ok && -n "$full_at" && "$full_at" != "$full_last_ok" ) ]]; then
        full_level=failed
        full_sev=warning
        full_event=pg_backup_full_failed
      elif (( max_full_age > 86400 && full_age >= max_full_age - 86400 )); then
        full_level=expiring
        full_sev=warning
        full_event=pg_backup_full_expiring
        full_desc="即将超时，${full_desc}"
      fi
      full_msg="个人版 PG 全备 full 层状态：result=${full_result:-unknown}，最近成功：${full_desc}（上限 $(( max_full_age / 86400 )) 天 / $(( max_full_age / 3600 )) 小时${full_at:+，最近尝试=${full_at}}${full_compress:+，compress=${full_compress}}）。下一步：/opt/openclaude/openclaude-v5-selfhost-live/scripts/v5-selfhost-pg-backup.sh status；核对全备实际目的地、配额、部署互斥和 V5SB_FULL_COMPRESS；勿先删除旧副本。"
      host_notify pg_backup_full "$full_level" "$full_sev" "$full_event" "$full_msg"
    fi
  elif [[ -f "$WATCH_RUN_DIR/watch-host-pg_backup_full" ]]; then
    host_notify pg_backup_full stale warning pg_backup_full_stale \
      "个人版 PG 全备 full 层状态缺失。下一步：核对全备定时器和异地目标。"
  fi

  # 3) 即使外送已停，旧的 ok 也会到期。结果与时效分别判断，容量静音不能吞掉超时。
  local offsite_epoch offsite_age
  local offsite_level=stale offsite_event=pg_backup_offsite_stale offsite_sev=warning
  local offsite_desc offsite_reason="时效异常"
  offsite_epoch="$(host_backup_epoch "$offsite_last_ok" || true)"
  if [[ "$offsite_result" == missing ]]; then
    offsite_desc="状态缺失"
  elif [[ -z "$offsite_last_ok" ]]; then
    offsite_desc="从未成功（lastOkAt 缺失）"
  elif [[ ! "$offsite_epoch" =~ ^[0-9]+$ ]]; then
    offsite_desc="lastOkAt 无效"
  elif (( offsite_epoch > now )); then
    offsite_desc="lastOkAt 在未来"
  else
    offsite_age=$(( now - offsite_epoch ))
    offsite_desc="最近成功 $(( offsite_age / 3600 )) 小时前，lastOkAt=${offsite_last_ok}"
    if (( offsite_age > max_offsite_age )); then
      offsite_desc="超时，${offsite_desc}"
    else
      offsite_level=ok
    fi
  fi
  if [[ "$offsite_result" == skipped_over_cap || "$offsite_result" == aborted_over_cap ]]; then
    if (( alert_over_cap )); then
      offsite_reason="触发容量上限"
      offsite_event=pg_backup_offsite_over_cap
      if [[ "$offsite_level" == stale ]]; then
        offsite_level=over_cap_stale
        offsite_sev=critical
      else
        offsite_level=over_cap
      fi
    elif [[ "$offsite_level" == ok ]]; then
      return 0  # 静音不等于恢复
    fi
  elif [[ "$offsite_result" == failed ]]; then
    offsite_reason="上传失败"
    offsite_event=pg_backup_offsite_failed
    if [[ "$offsite_level" == stale ]]; then offsite_level=failed_stale; else offsite_level=failed; fi
  elif [[ "$offsite_level" == ok ]]; then
    if [[ "$offsite_result" == ok_usage_warn ||
          ( "$offsite_result" == ok && ( -z "$offsite_at" || "$offsite_at" == "$offsite_last_ok" ) ) ]]; then
      host_notify pg_backup_offsite ok info pg_backup_offsite \
        "个人版 PG 备份 coreOffsite 状态正常（result=${offsite_result}，${offsite_desc}）。"
      return 0
    fi
    offsite_level=failed
    offsite_event=pg_backup_offsite_failed
    offsite_reason="最近一次外送未确认成功"
  fi
  host_notify pg_backup_offsite "$offsite_level" "$offsite_sev" "$offsite_event" \
    "个人版 PG 备份 coreOffsite ${offsite_reason}：${offsite_desc}（result=${offsite_result:-unknown}，上限 $(( max_offsite_age / 3600 )) 小时）。下一步：核对异地目标、配额及外送配置；journalctl -u openclaude-v5-selfhost-pg-backup.service。"
  return 0
}

host_checks() {
  local gib=1073741824 avail level=ok sev=info prev="" h="${WATCH_DISK_HYSTERESIS_GIB:-2}" cg wg
  [[ "$h" =~ ^[0-9]+$ ]] || h=2; avail="$(host_disk_avail_bytes || true)"
  if [[ "$avail" =~ ^[0-9]+$ ]]; then
    prev="$(parse_kv_file "${WATCH_RUN_DIR}/watch-host-disk" level || true)"; cg="$WATCH_DISK_CRIT_GIB"; wg="$WATCH_DISK_WARN_GIB"
    if [[ "$prev" == critical ]]; then cg=$(( cg + h )); fi; if [[ "$prev" == critical || "$prev" == warning ]]; then wg=$(( wg + h )); fi
    if (( avail < cg * gib )); then level=critical; sev=critical; elif (( avail < wg * gib )); then level=warning; sev=warning; fi
    host_notify disk "$level" "$sev" disk_low "根盘 ${WATCH_DISK_PATH} 剩余 $(( avail / gib )) GiB（warning <${WATCH_DISK_WARN_GIB}/恢复 >=$(( WATCH_DISK_WARN_GIB + h ))、critical <${WATCH_DISK_CRIT_GIB}/恢复 >=$(( WATCH_DISK_CRIT_GIB + h )) GiB；发布门要 8 GiB）。下一步：du -xsh /opt/openclaude/tmp /var/lib/docker/volumes/* /var/backups/* 找增长源；只清自己建的 worktree 与临时文件。"
  fi; host_pg_backup_check || true; host_autosave_check || true; return 0
}

usage_watch() {
  cat <<'EOF'
用法: watch.sh [--once|--selftest|--rearm|--auto-recover [--probe-only]]
  默认同 --once。WATCH_DRY=1(watch.env)时只记日志不真回切。
  切到真模式: 把 /opt/openclaude/v5-selfhost-watch/watch.env 里 WATCH_DRY=1 改成 0
  然后: systemctl daemon-reload && systemctl enable --now openclaude-v5-selfhost-watch.timer
  停用标记或 manual-recovery 存在时仍做只读探针并以 0 退出。
  状态文件分开写 recovery_armed、suppression_reason、observation_executed、health、checked_at。
  recovery_armed=false 不是 healthy。安装须同目录临时文件校验后 mv -T，见
  scripts/v5-selfhost-watch-install.md。禁止删除 watch-disarmed。
  重新武装只用 --rearm(OCV5-404):在已安装副本上执行,要求无活锁/维护/grace、无 manual-recovery、
  连续 WATCH_REARM_CHECKS 次复合健康绿且 deps.pg=ok;通过后把标记改名归档,不删除。
  --auto-recover(OCV5-420)由 lease worker 的 autorecover 调用:稳定绿则归档 manual-recovery 与
  停用标记;红则(非外部依赖/schema/env 类)走两级兜底。退出 0 绿 / 1 仍红 / 3 不回切类 / 75 现在不能动。
EOF
}

watch_policy_mutation() { # trusted local function
  local callback="$1" rc=0 policy_fd="" existing=0
  release_policy_context_absent || return 75
  cc5_activation_recovery_safe || return 75
  if is_true_dry || [[ "$WATCH_SKIP_ACTIONS" == 1 ]]; then "$callback"; return $?; fi
  # Auto-recovery already owns fd8. Verify that exact open-file lock instead
  # of acquiring a different fd and deadlocking against the same invocation.
  if python3 - "$$" "$WATCH_LOCK" <<'WATCH_OWNED'
import os,re,sys
try:
 a=os.stat('/proc/'+sys.argv[1]+'/fd/8');b=os.stat(sys.argv[2],follow_symlinks=False)
 assert (a.st_dev,a.st_ino)==(b.st_dev,b.st_ino)
 assert re.search(r'^lock:\s+.*\bFLOCK\s+ADVISORY\s+WRITE\s+',open('/proc/'+sys.argv[1]+'/fdinfo/8').read(),re.M)
except (OSError,AssertionError):sys.exit(1)
WATCH_OWNED
  then existing=1; fi
  if [[ "$existing" == 0 ]]; then
    mkdir -p -- "$(dirname -- "$WATCH_LOCK")" || return 75
    if [[ ! -e "$WATCH_LOCK" && ! -L "$WATCH_LOCK" ]]; then
      ( umask 077; set -C; : >"$WATCH_LOCK" ) 2>/dev/null || return 75
    fi
    [[ -f "$WATCH_LOCK" && ! -L "$WATCH_LOCK" ]] || return 75
    exec {policy_fd}<>"$WATCH_LOCK" || return 75
    if ! flock -n "$policy_fd"; then exec {policy_fd}>&-; return 75; fi
  fi
  if release_policy_context_absent && cc5_activation_recovery_safe; then "$callback" || rc=$?; else rc=75; fi
  if [[ -n "$policy_fd" ]]; then exec {policy_fd}>&-; fi
  return "$rc"
}
tier1_rollback() { watch_policy_mutation tier1_rollback_legacy; }
tier2_restore_units() { watch_policy_mutation tier2_restore_units_legacy; }

watch_release_policy_probe() {
  local context="${OC_V5_RELEASE_POLICY_CONTEXT:-/var/lib/openclaude-v5-selfhost/release-policy/unresolved.json}"
  if release_policy_context_absent; then printf 'release-policy-probe-v1 absent %s\n' "$context"; return 0; fi
  printf 'release-policy-probe-v1 hold %s\n' "$context"; return 75
}

main() {
  case "${1:-}" in
    --release-policy-probe) watch_release_policy_probe ;;
    -h|--help) usage_watch; exit 0 ;;
    --selftest) watch_selftest ;;
    --once|"") trap 'watch_exit_rc=$?; watch_alert_flush; exit "$watch_exit_rc"' EXIT; host_checks || true; watch_once ;;
    --rearm) trap 'watch_exit_rc=$?; watch_alert_flush; exit "$watch_exit_rc"' EXIT; watch_rearm ;;
    --auto-recover) trap 'watch_exit_rc=$?; watch_alert_flush; exit "$watch_exit_rc"' EXIT; watch_auto_recover "${2:-}" ;;
    *) echo "未知参数: $1" >&2; usage_watch >&2; exit 2 ;;
  esac
}
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "${1:-}" "${2:-}"; fi
