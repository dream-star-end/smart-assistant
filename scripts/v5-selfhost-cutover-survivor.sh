#!/usr/bin/env bash
# 首次 cutover 窗口专用宿主侧 survivor。不依赖 selfhost 网关、不依赖调用连接。
# 由 systemd-run 拉起,与会话/gateway 脱钩。shell trap 挡不住 SIGKILL,这个可以。
# 成功提交后必须 --disarm。长期看护仍保持 dry/disabled,本脚本只覆盖本次窗口。
set -euo pipefail

# Installed recovery paths only observe this carrier. They cannot borrow a dead
# publisher's lock or turn an uncertain env replacement into recovery success.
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

SURVIVOR_STATE="${SURVIVOR_STATE:-/run/openclaude-v5-selfhost/cutover-survivor.state}"
SURVIVOR_COMMITTED="${SURVIVOR_COMMITTED:-/run/openclaude-v5-selfhost/cutover-survivor.committed}"
SURVIVOR_RESTORE="${SURVIVOR_RESTORE:-/opt/openclaude/v5-selfhost-breakglass/restore-worktree-units.sh}"
SURVIVOR_POLL_SEC="${SURVIVOR_POLL_SEC:-2}"
SURVIVOR_MAX_LOOPS="${SURVIVOR_MAX_LOOPS:-900}"
SURVIVOR_HEALTH_CMD="${SURVIVOR_HEALTH_CMD:-}"
SURVIVOR_RESTORE_CMD="${SURVIVOR_RESTORE_CMD:-}"
SURVIVOR_MASTER_URL="${SURVIVOR_MASTER_URL:-http://127.0.0.1:18790/healthz}"
SURVIVOR_EGRESS_URL="${SURVIVOR_EGRESS_URL:-http://172.31.0.1:18892/internal/v5/egress-health}"
SURVIVOR_MASTER_UNIT="${SURVIVOR_MASTER_UNIT:-openclaude-v5-selfhost.service}"
SURVIVOR_MASTER_SLOT_TPL="${SURVIVOR_MASTER_SLOT_TPL:-openclaude-v5-selfhost@.service}"
SURVIVOR_FRONTDOOR_UNIT="${SURVIVOR_FRONTDOOR_UNIT:-openclaude-v5-selfhost-frontdoor.service}"
SURVIVOR_EGRESS_UNIT="${SURVIVOR_EGRESS_UNIT:-openclaude-v5-selfhost-egress.service}"
SURVIVOR_EGRESS_SLOT_TPL="${SURVIVOR_EGRESS_SLOT_TPL:-openclaude-v5-selfhost-egress@.service}"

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


log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) survivor: $*"; }

# 原子落盘:写临时文件 → fsync → rename → fsync 目录。executor 被杀后仍可读。
# 用 python3 -c 而不是 python3 -,这样 stdin 仍可接收要写入的内容。
atomic_write_file() {
  local dest="$1"
  python3 -c '
import os, sys
dest = sys.argv[1]
data = sys.stdin.buffer.read()
if not data:
    raise SystemExit("atomic_write_file: empty")
parent = os.path.dirname(dest) or "."
os.makedirs(parent, exist_ok=True)
tmp = "%s.tmp.%d" % (dest, os.getpid())
flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC
fd = -1
try:
    fd = os.open(tmp, flags, 0o644)
    written = 0
    while written < len(data):
        n = os.write(fd, data[written:])
        if n <= 0:
            raise OSError("short write")
        written += n
    os.fsync(fd)
finally:
    if fd >= 0:
        os.close(fd)
try:
    os.replace(tmp, dest)
except Exception as exc:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise SystemExit("atomic_write_file: %s" % exc)
dirfd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
try:
    os.fsync(dirfd)
finally:
    os.close(dirfd)
' "$dest"
}

phase_is_legal() {
  [[ "$1" =~ ^[a-z0-9-]+$ ]]
}

# 已动过 installed unit、但尚未 smoked / durable committed 的中间态。
# executor 消失时即使旧进程健康绿也必须二级恢复。
phase_is_uncommitted_mutation() {
  case "$1" in
    mutated|units-partial|units-installed|reloaded|grace|migrated|symlink-flipped|restarted|verifying)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# 健康绿可以「不恢复」的 phase:尚未动 unit,或已 smoked/committed。
phase_health_may_skip_restore() {
  case "$1" in
    ''|armed|pre-install|pre-mutation|smoked|committed)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# OCV5-418:门禁失败且策略 stay 时 cutover 落的终态。新版已在跑,只是门禁没过;
# 用户选择留在新版排查,所以健康红也不恢复(维护窗口过期后由看护按自己的规则处理)。
phase_is_kept_failed() {
  [[ "$1" == kept-failed ]]
}

parse_state() {
  local key="$1"
  [[ -f "$SURVIVOR_STATE" && ! -L "$SURVIVOR_STATE" ]] || return 1
  awk -F= -v k="$key" '$1==k {print substr($0, index($0,"=")+1); exit}' "$SURVIVOR_STATE"
}

pid_alive() {
  local pid="$1"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ -d "/proc/${pid}" ]]
}

compound_health_green() {
  if [[ -n "$SURVIVOR_HEALTH_CMD" ]]; then
    # shellcheck disable=SC2086
    eval "$SURVIVOR_HEALTH_CMD"
    return
  fi
  local st
  st="$(systemctl is-active "$SURVIVOR_MASTER_UNIT" 2>/dev/null || true)"
  if [[ "$st" != "active" ]]; then
    # OCV5-854: dual-slot master mode (frontdoor + @A/@B active).
    [[ "$(systemctl is-active "$SURVIVOR_FRONTDOOR_UNIT" 2>/dev/null || true)" == "active" ]] || return 1
    st="$(systemctl is-active "${SURVIVOR_MASTER_SLOT_TPL/@./@A.}" 2>/dev/null || true)"
    [[ "$st" == "active" ]] || st="$(systemctl is-active "${SURVIVOR_MASTER_SLOT_TPL/@./@B.}" 2>/dev/null || true)"
    [[ "$st" == "active" ]] || return 1
  fi
  # egress:legacy 单 unit 或 双槽 egress@A/@B 任一 active(2026-09-05 蓝绿)。
  st="$(systemctl is-active "$SURVIVOR_EGRESS_UNIT" 2>/dev/null || true)"
  if [[ "$st" != "active" ]]; then
    st="$(systemctl is-active "${SURVIVOR_EGRESS_SLOT_TPL/@./@A.}" 2>/dev/null || true)"
    [[ "$st" == "active" ]] || st="$(systemctl is-active "${SURVIVOR_EGRESS_SLOT_TPL/@./@B.}" 2>/dev/null || true)"
    [[ "$st" == "active" ]] || return 1
  fi
  command -v curl >/dev/null 2>&1 || return 1
  command -v jq >/dev/null 2>&1 || return 1
  local hz eg
  hz="$(curl -fsS --max-time 5 "$SURVIVOR_MASTER_URL" 2>/dev/null || true)"
  echo "$hz" | jq -e '.ok==true and .runtime.controlPlaneEnabled==true and .runtime.leadership.state=="leader"' >/dev/null 2>&1 \
    || return 1
  eg="$(curl -fsS --max-time 5 "$SURVIVOR_EGRESS_URL" 2>/dev/null || true)"
  echo "$eg" | jq -e '.ok==true' >/dev/null 2>&1
}

write_state() {
  local pid="$1" backup="$2" phase="${3:-armed}" armed_at="${4:-}"
  phase_is_legal "$phase" || { log "拒绝写入非法 phase=$phase"; return 1; }
  mkdir -p -- "$(dirname -- "$SURVIVOR_STATE")"
  if [[ -z "$armed_at" ]]; then
    armed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  fi
  printf 'phase=%s\nexecutor_pid=%s\nbackup_dir=%s\narmed_at=%s\n' \
    "$phase" "$pid" "$backup" "$armed_at" \
    | atomic_write_file "$SURVIVOR_STATE"
}

set_phase() {
  local phase="$1" pid backup armed_at
  phase_is_legal "$phase" || { log "拒绝写入非法 phase=$phase"; return 1; }
  [[ -f "$SURVIVOR_STATE" && ! -L "$SURVIVOR_STATE" ]] || {
    log "无 state 文件,无法持久化 phase=$phase"
    return 1
  }
  pid="$(parse_state executor_pid || true)"
  backup="$(parse_state backup_dir || true)"
  armed_at="$(parse_state armed_at || true)"
  write_state "$pid" "$backup" "$phase" "$armed_at"
  [[ "$(parse_state phase || true)" == "$phase" ]] || {
    log "phase 落盘后读回不匹配 want=$phase"
    return 1
  }
  log "phase 已落盘 $phase"
}

write_committed_marker() {
  mkdir -p -- "$(dirname -- "$SURVIVOR_COMMITTED")" || return 1
  printf 'committed_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    | atomic_write_file "$SURVIVOR_COMMITTED" || return 1
  [[ -f "$SURVIVOR_COMMITTED" && ! -L "$SURVIVOR_COMMITTED" ]] || return 1
  grep -q '^committed_at=' "$SURVIVOR_COMMITTED" || return 1
}

master_cwd_is_live_rel() {
  if [[ -n "${SURVIVOR_LIVE_WD_CMD:-}" ]]; then
    eval "$SURVIVOR_LIVE_WD_CMD"
    return
  fi
  local pid cwd wd live active_unit="$SURVIVOR_MASTER_UNIT"
  if [[ "$(systemctl is-active "$SURVIVOR_MASTER_UNIT" 2>/dev/null || true)" != "active" ]]; then
    if [[ "$(systemctl is-active "${SURVIVOR_MASTER_SLOT_TPL/@./@A.}" 2>/dev/null || true)" == "active" ]]; then
      active_unit="${SURVIVOR_MASTER_SLOT_TPL/@./@A.}"
    elif [[ "$(systemctl is-active "${SURVIVOR_MASTER_SLOT_TPL/@./@B.}" 2>/dev/null || true)" == "active" ]]; then
      active_unit="${SURVIVOR_MASTER_SLOT_TPL/@./@B.}"
    fi
  fi
  pid="$(systemctl show -p MainPID --value "$active_unit" 2>/dev/null || true)"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
  wd="$(systemctl show -p WorkingDirectory --value "$active_unit" 2>/dev/null || true)"
  live="$(readlink -f /opt/openclaude/openclaude-v5-selfhost-live 2>/dev/null || true)"
  case "$cwd" in
    /opt/openclaude/openclaude-v5-selfhost-releases/rel-*) return 0 ;;
  esac
  [[ -n "$live" && "$cwd" == "$live" ]] && return 0
  case "$wd" in
    /opt/openclaude/openclaude-v5-selfhost-live|/opt/openclaude/openclaude-v5-selfhost-slot-A|/opt/openclaude/openclaude-v5-selfhost-slot-B) ;;
    *) return 1 ;;
  esac
  [[ -n "$live" && "$live" == /opt/openclaude/openclaude-v5-selfhost-releases/rel-* ]]
}

backup_units_are_live_wd() {
  local backup="$1" unit="${SURVIVOR_MASTER_UNIT}"
  [[ -n "$backup" && -d "$backup" && -f "$backup/$unit" ]] || return 1
  grep -q '^WorkingDirectory=/opt/openclaude/openclaude-v5-selfhost-live$' "$backup/$unit"
}

do_restore() {
  local backup rc
  cc5_activation_recovery_safe || { log "CC5 receipt unresolved; no restore or success"; return 75; }
  log "执行首次二级恢复"
  if [[ -n "$SURVIVOR_RESTORE_CMD" ]]; then
    # shellcheck disable=SC2086
    eval "$SURVIVOR_RESTORE_CMD"
    return
  fi
  backup="$(parse_state backup_dir || true)"
  if [[ -z "$backup" ]]; then
    log "FAIL loud: state 无 backup_dir,拒绝默认 restore-worktree-units(会装工作树 unit)"
    return 1
  fi
  if ! backup_units_are_live_wd "$backup"; then
    log "FAIL loud: backup $backup 不是 live WD forensics,拒绝装工作树 unit"
    return 1
  fi
  log "restore --backup-dir=$backup"
  bash "$SURVIVOR_RESTORE" --backup-dir "$backup"
  rc=$?
  if ! compound_health_green; then
    log "FAIL loud: 恢复后 healthz 未绿 backup=$backup rc=$rc"
    return 1
  fi
  log "恢复后 healthz 绿 backup=$backup"
  return 0
}

maybe_restore() {
  cc5_activation_recovery_safe || { log "CC5 receipt unresolved; hold"; return 75; }
  release_policy_context_absent || { log "release-policy hold: no automatic restore or success"; return 75; }
  # The dual-slot controller deliberately left both units up. Reinstalling
  # legacy units here would race the late leader and disconnect live streams.
  local fence="${OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK:-/var/lib/openclaude-v5-selfhost/dual-slot-recovery-required.json}"
  if [[ -e "$fence" || -L "$fence" ]]; then
    log "dual-slot recovery lock: do not restore legacy units or assume success"
    return 75
  fi
  local phase
  if [[ -f "$SURVIVOR_COMMITTED" ]]; then
    log "已 committed,不恢复"
    return 0
  fi
  phase="$(parse_state phase || true)"
  if phase_is_kept_failed "$phase"; then
    log "phase=kept-failed(门禁失败,按策略留在新版),不恢复"
    return 0
  fi
  if [[ "$phase" == "compensate-failed" ]]; then
    log "phase=compensate-failed(人工恢复态),不恢复"
    return 0
  fi
  # 2026-08-29 11:21: timeout 在 phase=symlink-flipped + 人工已恢复 live 健康时
  # 仍「无视健康」装 Aug18 工作树 unit。健康且 WD=live rel → 只报警不动手。
  if compound_health_green && master_cwd_is_live_rel; then
    log "ALARM: executor 已消失 phase=${phase:-none} 但 master 已在 live rel 且健康,只报警不恢复"
    return 0
  fi
  if phase_is_uncommitted_mutation "$phase"; then
    log "phase=${phase} 尚未 smoked/committed 且现场不健康/非 live WD,二级恢复"
    do_restore
    return
  fi
  if ! phase_health_may_skip_restore "$phase"; then
    log "未知 phase=${phase:-none},fail-closed 二级恢复"
    do_restore
    return
  fi
  if compound_health_green; then
    log "phase=${phase:-none} 复合健康绿,不恢复"
    return 0
  fi
  do_restore
}

watch_loop() {
  release_policy_context_absent || { log "release-policy hold: no automatic restore or success"; return 75; }
  local i pid
  for ((i = 0; i < SURVIVOR_MAX_LOOPS; i++)); do
    release_policy_context_absent || { log "release-policy hold: poll exits unresolved"; return 75; }
    if [[ -f "$SURVIVOR_COMMITTED" ]]; then
      cc5_activation_recovery_safe || { log "CC5 receipt unresolved despite marker; hold"; return 75; }
      log "committed,解除监视"
      exit 0
    fi
    pid="$(parse_state executor_pid || true)"
    if pid_alive "$pid"; then
      sleep "$SURVIVOR_POLL_SEC"
      continue
    fi
    log "executor pid=${pid:-?} 已消失"
    maybe_restore
    exit $?
  done
  log "监视超时"
  maybe_restore
}

cleanup_transient_units() {
  local unit deadline load_state
  systemctl stop openclaude-v5-selfhost-cutover-watch.service 2>/dev/null || true
  systemctl stop openclaude-v5-selfhost-cutover-timeout.timer 2>/dev/null || true
  systemctl stop openclaude-v5-selfhost-cutover-timeout.service 2>/dev/null || true
  systemctl reset-failed \
    openclaude-v5-selfhost-cutover-watch.service \
    openclaude-v5-selfhost-cutover-timeout.timer \
    openclaude-v5-selfhost-cutover-timeout.service 2>/dev/null || true
  for unit in \
    openclaude-v5-selfhost-cutover-watch.service \
    openclaude-v5-selfhost-cutover-timeout.timer \
    openclaude-v5-selfhost-cutover-timeout.service; do
    deadline=$((SECONDS + 3))
    while (( SECONDS < deadline )); do
      load_state="$(systemctl show -p LoadState --value "$unit" 2>/dev/null || printf 'not-found')"
      [[ -z "$load_state" || "$load_state" == "not-found" ]] && break
      sleep 0.2
    done
  done
}

arm_via_systemd() { # <executor-pid> <backup-dir>
  local pid="$1" backup="$2" timeout_s="${SURVIVOR_TIMEOUT_SEC:-1200}"
  cleanup_transient_units
  write_state "$pid" "$backup" armed
  rm -f -- "$SURVIVOR_COMMITTED"
  systemd-run --unit=openclaude-v5-selfhost-cutover-watch \
    --collect \
    --property=Description='v5-selfhost cutover window watch survivor' \
    --property=Restart=no \
    --setenv=OC_V5_RELEASE_POLICY_CONTEXT="${OC_V5_RELEASE_POLICY_CONTEXT:-/var/lib/openclaude-v5-selfhost/release-policy/unresolved.json}" \
    --setenv=SURVIVOR_STATE="$SURVIVOR_STATE" \
    --setenv=SURVIVOR_COMMITTED="$SURVIVOR_COMMITTED" \
    --setenv=SURVIVOR_RESTORE="$SURVIVOR_RESTORE" \
    /opt/openclaude/v5-selfhost-breakglass/cutover-survivor.sh --watch
  systemd-run --unit=openclaude-v5-selfhost-cutover-timeout \
    --on-active="${timeout_s}s" \
    --collect \
    --property=Description='v5-selfhost cutover window timeout survivor' \
    --setenv=OC_V5_RELEASE_POLICY_CONTEXT="${OC_V5_RELEASE_POLICY_CONTEXT:-/var/lib/openclaude-v5-selfhost/release-policy/unresolved.json}" \
    --setenv=SURVIVOR_STATE="$SURVIVOR_STATE" \
    --setenv=SURVIVOR_COMMITTED="$SURVIVOR_COMMITTED" \
    --setenv=SURVIVOR_RESTORE="$SURVIVOR_RESTORE" \
    /opt/openclaude/v5-selfhost-breakglass/cutover-survivor.sh --recover
  log "已武装 watch + timeout=${timeout_s}s backup=$backup executor=$pid"
}

disarm() {
  if ! write_committed_marker; then
    log "committed marker 写入失败,拒绝报告已解除武装"
    return 1
  fi
  if [[ -f "$SURVIVOR_STATE" && ! -L "$SURVIVOR_STATE" ]]; then
    set_phase committed || log "committed marker 已写入,phase 更新失败(marker 仍为权威)"
  fi
  systemctl stop openclaude-v5-selfhost-cutover-watch.service 2>/dev/null || true
  systemctl stop openclaude-v5-selfhost-cutover-timeout.timer 2>/dev/null || true
  systemctl stop openclaude-v5-selfhost-cutover-timeout.service 2>/dev/null || true
  log "已解除武装"
}

# 门禁失败留在新版:不写 committed marker(本班没有通过),只停 watch/timeout。
# phase 必须已是 kept-failed;万一 timer 没停住,maybe_restore 也按该 phase 不恢复。
disarm_kept() {
  local phase
  phase="$(parse_state phase || true)"
  if ! phase_is_kept_failed "$phase"; then
    log "phase=${phase:-none} 不是 kept-failed,拒绝 --disarm-kept"
    return 1
  fi
  systemctl stop openclaude-v5-selfhost-cutover-watch.service 2>/dev/null || true
  systemctl stop openclaude-v5-selfhost-cutover-timeout.timer 2>/dev/null || true
  systemctl stop openclaude-v5-selfhost-cutover-timeout.service 2>/dev/null || true
  log "已解除武装(kept-failed,未写 committed marker)"
}

# 后置保留集失败转入同操作官方 --rollback:绝不写 committed marker(本班未通过),
# 仅释放父切流持有的 transient watch/timeout 单元,避免子 --rollback 武装同名单元时报
# "Unit openclaude-v5-selfhost-cutover-watch.service was already loaded or has a fragment file"。
disarm_for_rollback() {
  local phase
  phase="$(parse_state phase || true)"
  if [[ "$phase" != verifying && "$phase" != rolling-back && "$phase" != compensate-failed ]]; then
    log "phase=${phase:-none} 不允许 --disarm-for-rollback"
    return 1
  fi
  cleanup_transient_units
  log "已释放父切流 survivor 单元以交接官方回滚(phase=${phase},未写 committed marker)"
}

# 补偿回滚失败: 绝不写 committed marker,仅停 watch/timeout 单元,保留 phase=compensate-failed 供人工恢复。
disarm_compensate_failed() {
  local phase
  phase="$(parse_state phase || true)"
  if [[ "$phase" != compensate-failed ]]; then
    log "phase=${phase:-none} 不是 compensate-failed,拒绝 --disarm-compensate-failed"
    return 1
  fi
  cleanup_transient_units
  log "已解除武装(compensate-failed,未写 committed marker)"
}

selftest() {
  local base pid watch_pid i rc
  base="$(mktemp -d /tmp/v5-selfhost-survivor-selftest.XXXXXX)"
  echo "SURVIVOR_SELFTEST_DIR=$base"
  export SURVIVOR_STATE="$base/state"
  export SURVIVOR_COMMITTED="$base/committed"
  export OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK="$base/dual-slot-recovery-required.json"
  export SURVIVOR_POLL_SEC=1
  export SURVIVOR_MAX_LOOPS=30
  export SURVIVOR_HEALTH_CMD='false'
  export SURVIVOR_LIVE_WD_CMD='false'
  export SURVIVOR_RESTORE_CMD="printf RESTORED\\\\n >>'$base/restored'"

  write_state 999999999 "$base/backup" symlink-flipped
  printf '{}\n' >"$OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK"
  rc=0; "$0" --recover >"$base/held.log" 2>&1 || rc=$?
  [[ "$rc" == 75 && ! -f "$base/restored" && ! -f "$base/committed" ]] || return 1
  rm -f -- "$OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK"
  echo "PASS dual-slot fence preserves both slots even if old leader is not ready"
  echo "===== survivor 场景: 假 executor 被 kill 且健康未绿 → 必须恢复 ====="
  sleep 120 &
  pid=$!
  write_state "$pid" "$base/backup" armed
  "$0" --watch >"$base/watch.log" 2>&1 &
  watch_pid=$!
  sleep 1
  kill -9 "$pid" || true
  wait "$pid" 2>/dev/null || true
  for i in $(seq 1 20); do
    if [[ -f "$base/restored" ]]; then
      break
    fi
    sleep 1
  done
  wait "$watch_pid" 2>/dev/null || true
  if [[ ! -f "$base/restored" ]]; then
    echo "FAIL survivor 未执行恢复"
    echo "watch.log:"
    cat "$base/watch.log" || true
    return 1
  fi
  grep -q RESTORED "$base/restored"
  echo "PASS survivor: executor 被 SIGKILL 且健康未绿 → 已恢复"
  echo "restored=$(cat "$base/restored")"

  echo "===== survivor 场景: 已 committed 则不恢复 ====="
  rm -f -- "$base/restored" "$base/committed"
  sleep 120 &
  pid=$!
  write_state "$pid" "$base/backup" armed
  printf 'committed_at=test\n' >"$SURVIVOR_COMMITTED"
  kill -9 "$pid" || true
  wait "$pid" 2>/dev/null || true
  "$0" --watch >"$base/watch2.log" 2>&1 || true
  if [[ -f "$base/restored" ]]; then
    echo "FAIL committed 后仍恢复"
    return 1
  fi
  echo "PASS survivor: committed 后不恢复"

  echo "===== survivor 场景: 尚未 mutation 时健康绿 → 不恢复 ====="
  rm -f -- "$base/restored" "$base/committed"
  export SURVIVOR_HEALTH_CMD='true'
  sleep 120 &
  pid=$!
  write_state "$pid" "$base/backup" armed
  kill -9 "$pid" || true
  wait "$pid" 2>/dev/null || true
  "$0" --watch >"$base/watch3.log" 2>&1 || true
  if [[ -f "$base/restored" ]]; then
    echo "FAIL 健康绿仍恢复"
    return 1
  fi
  echo "PASS survivor: 健康绿不恢复"
  echo "PASS survivor: 尚未 mutation 时不恢复"

  echo "===== survivor 场景: 健康绿且已 committed 不恢复 ====="
  rm -f -- "$base/restored"
  printf 'committed_at=test\n' >"$SURVIVOR_COMMITTED"
  write_state 999999999 "$base/backup" smoked
  "$0" --watch >"$base/watch-committed-green.log" 2>&1 || true
  if [[ -f "$base/restored" ]]; then
    echo "FAIL 健康绿且已 committed 仍恢复"
    return 1
  fi
  echo "PASS survivor: 健康绿且已 committed 不恢复"

  echo "===== survivor 场景: phase=smoked + 健康绿 → 不恢复 ====="
  rm -f -- "$base/restored" "$base/committed"
  write_state 999999999 "$base/backup" smoked
  "$0" --watch >"$base/watch-smoked.log" 2>&1 || true
  if [[ -f "$base/restored" ]]; then
    echo "FAIL smoked 后健康绿仍恢复"
    return 1
  fi
  grep -q '不恢复' "$base/watch-smoked.log"
  echo "PASS survivor: smoked 后健康绿不恢复"

  echo "===== survivor 场景: phase=symlink-flipped + 健康绿 + live WD → 只报警不恢复 ====="
  rm -f -- "$base/restored" "$base/committed"
  export SURVIVOR_HEALTH_CMD='true'
  export SURVIVOR_LIVE_WD_CMD='true'
  write_state 999999999 "$base/backup" symlink-flipped
  rc=0
  "$0" --watch >"$base/watch-b2.log" 2>&1 || rc=$?
  echo "B2_REPRO_RC=$rc"
  echo "B2_REPRO_LOG:"
  cat "$base/watch-b2.log"
  if [[ -f "$base/restored" ]]; then
    echo "FAIL symlink-flipped + 健康 live WD 仍恢复"
    return 1
  fi
  grep -q '只报警不恢复' "$base/watch-b2.log"
  echo "PASS survivor: symlink-flipped + 健康绿 + live WD → 不恢复"

  echo "===== survivor 场景: phase=units-installed + 不健康 → 必须恢复 ====="
  rm -f -- "$base/restored" "$base/committed"
  export SURVIVOR_HEALTH_CMD='false'
  export SURVIVOR_LIVE_WD_CMD='false'
  write_state 999999999 "$base/backup" units-installed
  rc=0
  "$0" --watch >"$base/watch-unhealthy.log" 2>&1 || rc=$?
  echo "UNHEALTHY_RC=$rc"
  cat "$base/watch-unhealthy.log"
  if [[ ! -f "$base/restored" ]]; then
    echo "FAIL units-installed + 不健康 未恢复"
    return 1
  fi
  grep -q RESTORED "$base/restored"
  echo "PASS survivor: units-installed + 不健康 → 已恢复"

  echo "===== survivor 场景: --disarm 写 committed marker 失败必须非 0 ====="
  rm -f -- "$base/restored"
  # 把 committed 路径变成目录,atomic write 无法写成普通文件。
  rm -f -- "$base/committed"
  mkdir -p -- "$base/committed"
  rc=0
  "$0" --disarm >"$base/disarm-fail.log" 2>&1 || rc=$?
  echo "DISARM_FAIL_RC=$rc"
  echo "DISARM_FAIL_LOG:"
  cat "$base/disarm-fail.log"
  if [[ "$rc" -eq 0 ]]; then
    echo "FAIL --disarm 在 marker 写失败时仍返回 0"
    return 1
  fi
  grep -q 'committed marker 写入失败' "$base/disarm-fail.log"
  echo "PASS survivor: --disarm 写失败可被 cutover 察觉 rc=$rc"
  rmdir -- "$base/committed" 2>/dev/null || rm -rf -- "$base/committed"

  echo "===== survivor 场景: phase=kept-failed + 不健康 + 非 live WD → 不恢复 ====="
  rm -f -- "$base/restored" "$base/committed"
  export SURVIVOR_HEALTH_CMD='false'
  export SURVIVOR_LIVE_WD_CMD='false'
  write_state 999999999 "$base/backup" kept-failed
  rc=0
  "$0" --watch >"$base/watch-kept.log" 2>&1 || rc=$?
  cat "$base/watch-kept.log"
  if [[ -f "$base/restored" ]]; then
    echo "FAIL kept-failed 仍恢复"
    return 1
  fi
  grep -q 'kept-failed' "$base/watch-kept.log"
  rc=0
  "$0" --recover >"$base/recover-kept.log" 2>&1 || rc=$?
  if [[ -f "$base/restored" || "$rc" -ne 0 ]]; then
    echo "FAIL kept-failed 下 --recover 恢复或非 0 rc=$rc"
    return 1
  fi
  echo "PASS survivor: kept-failed 健康红也不恢复(--watch/--recover)"

  echo "===== survivor 场景: --disarm-kept 只认 kept-failed,且不写 committed marker ====="
  write_state 999999999 "$base/backup" symlink-flipped
  rc=0
  "$0" --disarm-kept >"$base/disarm-kept-refuse.log" 2>&1 || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    echo "FAIL --disarm-kept 在 phase=symlink-flipped 时返回 0"
    return 1
  fi
  write_state 999999999 "$base/backup" kept-failed
  rc=0
  "$0" --disarm-kept >"$base/disarm-kept.log" 2>&1 || rc=$?
  if [[ "$rc" -ne 0 || -e "$base/committed" ]]; then
    echo "FAIL --disarm-kept rc=$rc 或写了 committed marker"
    cat "$base/disarm-kept.log"
    return 1
  fi
  [[ "$(parse_state phase)" == kept-failed ]] || { echo "FAIL --disarm-kept 改写了 phase"; return 1; }
  echo "PASS survivor: --disarm-kept 拒绝非 kept-failed;接受时保留 phase 且不写 marker"

  echo "===== survivor 场景: --disarm-compensate-failed 只认 compensate-failed,且不写 committed marker ====="
  write_state 999999999 "$base/backup" symlink-flipped
  rc=0
  "$0" --disarm-compensate-failed >"$base/disarm-comp-refuse.log" 2>&1 || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    echo "FAIL --disarm-compensate-failed 在 phase=symlink-flipped 时返回 0"
    return 1
  fi
  write_state 999999999 "$base/backup" compensate-failed
  rc=0
  "$0" --disarm-compensate-failed >"$base/disarm-comp.log" 2>&1 || rc=$?
  if [[ "$rc" -ne 0 || -e "$base/committed" ]]; then
    echo "FAIL --disarm-compensate-failed rc=$rc 或写了 committed marker"
    cat "$base/disarm-comp.log"
    return 1
  fi
  [[ "$(parse_state phase)" == compensate-failed ]] || { echo "FAIL --disarm-compensate-failed 改写了 phase"; return 1; }
  echo "PASS survivor: --disarm-compensate-failed 拒绝非 compensate-failed;接受时保留 phase 且不写 marker"

  echo "SURVIVOR_SELFTEST_ALL_PASS"
}

usage() {
  cat <<'EOF'
用法: cutover-survivor.sh --watch|--recover|--arm PID BACKUP|--disarm|--disarm-kept|--disarm-for-rollback|--disarm-compensate-failed|--selftest|--set-phase PHASE
  --watch      监视 executor;消失后按 phase 决定是否二级恢复
  --recover    超时/OnFailure 入口:与 --watch 相同的 phase-aware 恢复判定
  --arm        写 state 并用 systemd-run 武装 watch+timeout(仅 cutover 真窗口)
  --disarm     原子 fsync 写 committed marker;写失败必须非 0
  --disarm-kept  phase=kept-failed(门禁失败留在新版)时停 watch/timeout,不写 committed marker
  --disarm-for-rollback  phase=verifying/rolling-back/compensate-failed 时释放父 watch/timeout 单元交接子回滚,不写 committed marker
  --disarm-compensate-failed  phase=compensate-failed(补偿回滚失败)时停 watch/timeout,绝不写 committed marker
  --set-phase  把已武装 state 的 phase 原子落盘(覆盖第一个 unit 前必须先写 mutated)
  --selftest   假 phase + 故意 kill 模拟 executor,不碰真 unit
EOF
}

case "${1:-}" in
  --watch) watch_loop ;;
  --recover) maybe_restore ;;
  --arm)
    [[ $# -ge 3 ]] || { usage >&2; exit 2; }
    arm_via_systemd "$2" "$3"
    ;;
  --disarm) disarm ;;
  --disarm-kept) disarm_kept ;;
  --disarm-for-rollback) disarm_for_rollback ;;
  --disarm-compensate-failed) disarm_compensate_failed ;;
  --set-phase)
    [[ $# -ge 2 ]] || { usage >&2; exit 2; }
    set_phase "$2"
    ;;
  --selftest) selftest ;;
  -h|--help) usage ;;
  *) usage >&2; exit 2 ;;
esac
