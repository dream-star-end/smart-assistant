# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (13-mutation-supervisor.sh); do not execute directly.

close_mutation_lane_inherited_locks() {
  exec 8>&- 9>&-
  if [[ -n "${OC_V5_DEPLOY_LOCK_FD:-}" && "${OC_V5_DEPLOY_LOCK_FD}" =~ ^[0-9]+$ ]]; then
    eval "exec ${OC_V5_DEPLOY_LOCK_FD}>&-"
  fi
}

hard_stop_mutation_lane_group() { # lease is lost/unknown: no TERM grace
  local i signalled=0
  if [[ -n "$MUTATION_LANE_PGID" ]] && {
      same_process_identity "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
        || same_process_identity "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START"
    }; then
    kill -KILL -- "-$MUTATION_LANE_PGID" 2>/dev/null || true
    signalled=1
  elif [[ -n "$MUTATION_LANE_PID" ]] \
      && same_process_identity "$MUTATION_LANE_PID" "$MUTATION_LANE_START"; then
    kill -KILL "$MUTATION_LANE_PID" 2>/dev/null || true
    signalled=1
  else
    echo "FATAL:mutation lane leader identity 已消失；拒绝向可能复用的 PGID=$MUTATION_LANE_PGID 发信号" >&2
  fi
  if [[ "$signalled" == 1 ]]; then
    for i in $(seq 1 20); do
      process_group_has_live_members "$MUTATION_LANE_PGID" || break
      sleep 0.05
    done
  fi
  if [[ -n "$MUTATION_LANE_PID" ]] \
      && ! same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START"; then
    # Zombie/gone leaders are safe to reap without blocking. A KILL-pending
    # D-state leader must never wedge the supervisor in wait(2); outer exit will
    # reparent it and the durable in-flight marker remains.
    wait "$MUTATION_LANE_PID" 2>/dev/null || true
  fi
  # KILL-pending D-state tasks cannot return to userspace to mutate; keep the marker.
  [[ "$signalled" == 1 ]] && process_group_has_live_members "$MUTATION_LANE_PGID" \
    && echo "FATAL:mutation lane PGID=$MUTATION_LANE_PGID 仍有 KILL-pending 进程；保留 in-flight marker" >&2
  return 0
}

stop_mutation_lane_watchdog() {
  local i incomplete=0
  if [[ -n "$MUTATION_LANE_WATCH_PID" && -n "$MUTATION_LANE_WATCH_START" ]] \
      && same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START"; then
    if [[ "$MUTATION_LANE_WATCH_PGID" == "$MUTATION_LANE_WATCH_PID" ]]; then
      kill -TERM -- "-$MUTATION_LANE_WATCH_PGID" 2>/dev/null || true
      for i in $(seq 1 20); do
        process_group_has_live_members "$MUTATION_LANE_WATCH_PGID" || break
        sleep 0.05
      done
      process_group_has_live_members "$MUTATION_LANE_WATCH_PGID" \
        && kill -KILL -- "-$MUTATION_LANE_WATCH_PGID" 2>/dev/null || true
    else
      terminate_exact_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START"
    fi
  fi
  if [[ -n "$MUTATION_LANE_WATCH_PGID" ]] \
      && process_group_has_live_members "$MUTATION_LANE_WATCH_PGID"; then
    incomplete=1
  fi
  if [[ -n "$MUTATION_LANE_WATCH_PID" ]]; then
    if same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START"; then
      incomplete=1
    else
      wait "$MUTATION_LANE_WATCH_PID" 2>/dev/null || true
    fi
  fi
  if [[ "$incomplete" == 1 ]]; then
    echo "FATAL:mutation watchdog 仍为 KILL-pending；不阻塞 wait，保留 identity/state" >&2
    return 1
  fi
  MUTATION_LANE_WATCH_PID=""; MUTATION_LANE_WATCH_START=""; MUTATION_LANE_WATCH_PGID=""
  return 0
}

reset_mutation_lane_runtime() {
  stop_mutation_lane_watchdog || return 86
  [[ -n "$MUTATION_LANE_STATE_DIR" ]] && rm -rf -- "$MUTATION_LANE_STATE_DIR"
  MUTATION_LANE_PID=""; MUTATION_LANE_START=""; MUTATION_LANE_PGID=""
  MUTATION_LANE_ANCHOR_PID=""; MUTATION_LANE_ANCHOR_START=""; MUTATION_LANE_STATE_DIR=""
  return 0
}

BUILD_RELEASE_ACTIVE_TMPDIR=""
BUILD_RELEASE_ACTIVE_BOX_CAND=""
BUILD_RELEASE_ACTIVE_PIDS=()

mutation_lane_payload_cleanup() {
  local rc=$?
  trap - EXIT INT TERM HUP
  set +e
  # Reap controller-local build_release scratch work (never touches remote/production paths).
  commercial_cleanup_build_locals
  # Payload owns PLANNED_MAINTENANCE_* state. Signal/crash/lease-loss exits skip
  # all mutation cleanup. Controlled exits may clear only that exact nonce while
  # the parent concurrently supervises the lease. The durable in-flight marker
  # is intentionally left for the two-phase parent/leader handshake below.
  if (( rc < 128 )) && [[ "$rc" != 86 ]] && mutation_lease_live; then
    if [[ "$PLANNED_MAINTENANCE_ACTIVE" == 1 ]]; then
      end_planned_maintenance || rc=1
    fi
    mutation_lease_live || rc=86
  else
    echo "FATAL:mutation payload 非受控退出/lease loss(rc=$rc)；跳过 planned-maintenance cleanup" >&2
    rc=86
  fi
  exit "$rc"
}

run_mutation_lane_supervised() { # <function> [args...]
  local lane_fn="$1" outer_pid="$$" outer_start monitor_was_on=0
  local gate ready done authorize anchor_ready anchor_release anchor_wait watch_wait parent_wait parent_wait_fd="" completed="" event_rc=0 lane_rc=0 i
  shift
  if [[ "$DRY" == 1 || "$MUTATION_LEASE_BYPASSED" == 1 ]]; then
    "$lane_fn" "$@"
    return $?
  fi
  mutation_lease_live || { echo "FATAL:mutation lane 启动前 lease 已失活" >&2; return 86; }
  arm_mutation_lane_inflight || return 3
  mutation_lease_live || { echo "FATAL:预置 in-flight marker 后 lease 已失活；拒绝启动 lane" >&2; return 86; }
  outer_start="$(process_start_time "$outer_pid")" || return 86
  MUTATION_LANE_STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oc-v5-mutation-lane.XXXXXX")" || return 86
  gate="$MUTATION_LANE_STATE_DIR/go"
  ready="$MUTATION_LANE_STATE_DIR/watchdog-ready"
  done="$MUTATION_LANE_STATE_DIR/payload-done"
  authorize="$MUTATION_LANE_STATE_DIR/authorize-clear"
  anchor_ready="$MUTATION_LANE_STATE_DIR/anchor-ready"
  anchor_release="$MUTATION_LANE_STATE_DIR/anchor-release"
  anchor_wait="$MUTATION_LANE_STATE_DIR/anchor-wait"
  watch_wait="$MUTATION_LANE_STATE_DIR/watch-wait"
  parent_wait="$MUTATION_LANE_STATE_DIR/parent-wait"
  MUTATION_LANE_ANCHOR_PID=""; MUTATION_LANE_ANCHOR_START=""
  if ! mkfifo -m 600 "$anchor_wait" "$watch_wait" "$parent_wait"; then
    echo "FATAL:无法创建 mutation lane wait FIFO；保留 in-flight marker" >&2
    reset_mutation_lane_runtime || true
    return 86
  fi

  [[ $- == *m* ]] && monitor_was_on=1
  set -m
  (
    trap - EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    set +m
    # 独立 sentinel 与 payload leader 同 PGID，但不执行 mutation。它在 phase1
    # 持续锚定 PGID：即使 Bash 抢先 reap leader，parent/watchdog 仍可证明该
    # numeric PGID 未复用并安全 KILL 整组。watchdog ready 前它自行监 outer/lease，
    # 且关闭继承锁，避免极早期 outer SIGKILL 留下锁泄漏。
    (
      trap - EXIT
      trap 'exit 0' INT TERM HUP
      close_mutation_lane_inherited_locks
      exec 7<>"$anchor_wait" || exit 86
      while [[ ! -e "$anchor_release" ]]; do
        if [[ ! -e "$ready" ]]; then
          same_live_process "$outer_pid" "$outer_start" || exit 137
          mutation_lease_live || exit 86
          # Bash builtin timed read: unlike external sleep, this creates no
          # same-PGID child that could pollute the phase1 descendant census.
          read -r -t 0.02 -u 7 _ || true
        else
          read -r -t 0.1 -u 7 _ || true
        fi
      done
    ) &
    anchor_pid=$!
    anchor_start="$(process_start_time "$anchor_pid")" || {
      kill -KILL "$anchor_pid" 2>/dev/null || true
      exit 86
    }
    printf '%s %s\n' "$anchor_pid" "$anchor_start" >"${anchor_ready}.tmp.$BASHPID"
    mv -f "${anchor_ready}.tmp.$BASHPID" "$anchor_ready"
    while [[ ! -e "$gate" ]]; do
      same_live_process "$outer_pid" "$outer_start" || exit 137
      mutation_lease_live || exit 86
      sleep 0.02
    done
    # Never call the payload in an if/|| context: Bash propagates conditional
    # errexit suppression into functions. This nested, non-conditional subshell
    # explicitly restores -Eeuo so a naked failure cannot run later mutations.
    set +e
    (
      trap mutation_lane_payload_cleanup EXIT
      trap 'exit 130' INT
      trap 'exit 143' TERM
      trap 'exit 129' HUP
      set -Eeuo pipefail
      "$lane_fn" "$@"
    )
    lane_rc=$?
    set -e
    if [[ "$lane_rc" == 86 || "$lane_rc" -ge 128 ]]; then exit 86; fi
    printf '%s\n' "$lane_rc" >"${done}.tmp.$BASHPID"
    mv -f "${done}.tmp.$BASHPID" "$done"
    while [[ ! -e "$authorize" ]]; do
      same_live_process "$outer_pid" "$outer_start" || exit 86
      mutation_lease_live || exit 86
      sleep 0.02
    done
    same_live_process "$outer_pid" "$outer_start" || exit 86
    mutation_lease_live || exit 86
    same_live_process "$anchor_pid" "$anchor_start" || exit 86
    clear_mutation_lane_inflight_exact || exit 1
    # The sentinel must outlive every child-spawning mutation. In particular,
    # clear_mutation_lane_inflight_exact uses ssh; releasing the PGID anchor
    # before that child returns would let a killed/reaped leader strand an
    # unfenced clear process. These are the final local actions before exit.
    : >"$anchor_release" || exit 86
    anchor_released=0
    for i in $(seq 1 100); do
      if ! same_live_process "$anchor_pid" "$anchor_start"; then
        anchor_released=1
        break
      fi
      same_live_process "$outer_pid" "$outer_start" || exit 86
      mutation_lease_live || exit 86
      sleep 0.02
    done
    [[ "$anchor_released" == 1 ]] || exit 86
    wait "$anchor_pid" 2>/dev/null || true
    exit "$lane_rc"
  ) &
  MUTATION_LANE_PID=$!
  MUTATION_LANE_START="$(process_start_time "$MUTATION_LANE_PID")" || {
    kill -KILL "$MUTATION_LANE_PID" 2>/dev/null || true
    MUTATION_LANE_PID=""
    [[ "$monitor_was_on" == 1 ]] || set +m
    reset_mutation_lane_runtime || true
    return 86
  }
  MUTATION_LANE_PGID="$(ps -o pgid= -p "$MUTATION_LANE_PID" 2>/dev/null | tr -d '[:space:]')"
  if [[ "$MUTATION_LANE_PGID" != "$MUTATION_LANE_PID" ]]; then
    echo "FATAL:mutation lane 未隔离为独立 PGID(pid=$MUTATION_LANE_PID pgid=${MUTATION_LANE_PGID:-missing})" >&2
    hard_stop_mutation_lane_group
    [[ "$monitor_was_on" == 1 ]] || set +m
    reset_mutation_lane_runtime || true
    return 86
  fi
  for i in $(seq 1 100); do
    [[ -e "$anchor_ready" ]] && break
    same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START" || break
    sleep 0.02
  done
  read -r MUTATION_LANE_ANCHOR_PID MUTATION_LANE_ANCHOR_START <"$anchor_ready" 2>/dev/null || true
  if ! { [[ "$MUTATION_LANE_ANCHOR_PID" =~ ^[1-9][0-9]*$ \
        && "$MUTATION_LANE_ANCHOR_START" =~ ^[1-9][0-9]*$ ]] \
      && same_process_identity "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START" \
      && [[ "$(ps -o pgid= -p "$MUTATION_LANE_ANCHOR_PID" 2>/dev/null | tr -d '[:space:]')" == "$MUTATION_LANE_PGID" ]]; }; then
    echo "FATAL:mutation lane PGID sentinel 未就绪/身份不匹配；拒绝开放 gate" >&2
    hard_stop_mutation_lane_group
    [[ "$monitor_was_on" == 1 ]] || set +m
    reset_mutation_lane_runtime || true
    return 86
  fi

  # Independent-PGID sibling survives outer process-group SIGKILL and a stopped
  # outer supervisor. Gate is opened only after this watcher has closed inherited
  # lock FDs and published readiness. Any exact outer/holder/local-TTL loss KILLs
  # the entire lane group first, then terminates remaining lease identities; no
  # cleanup/rollback runs without lease and the pre-armed marker remains.
  (
    trap - EXIT
    trap 'exit 0' INT TERM HUP
    set +m
    close_mutation_lane_inherited_locks
    exec 7<>"$watch_wait" || exit 86
    : >"$ready"
    while mutation_process_live outer supervised "$outer_pid" "$outer_start" \
        && mutation_process_live lease-ssh supervised "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START" \
        && mutation_process_live lease-ttl supervised "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START" \
        && mutation_process_live anchor supervised "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START" "$anchor_release"; do
      # Sentinel first, release file second. The sentinel exits only after the
      # leader has written the release file, so a sentinel seen gone here with
      # the file present is the controlled end. The other order could read "no
      # file", then miss a sentinel that was released and exited in between,
      # and KILL the leader after its marker clear (deploy rc=86 with rc=137).
      # Pure Bash builtin timed read on persistent FIFO (0 fork / 0 execve).
      read -r -t 0.1 -u 7 _ || true
    done
    exec 7>&- 7<&- || true
    if same_process_identity "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
        || same_process_identity "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START"; then
      kill -KILL -- "-$MUTATION_LANE_PGID" 2>/dev/null || true
    fi
    for i in $(seq 1 20); do
      process_group_has_live_members "$MUTATION_LANE_PGID" || break
      sleep 0.05
    done
    terminate_exact_process "$MUTATION_LEASE_PID" "$MUTATION_LEASE_START"
    terminate_exact_process "$MUTATION_LEASE_TTL_PID" "$MUTATION_LEASE_TTL_START"
    rm -rf -- "$MUTATION_LANE_STATE_DIR"
  ) &
  MUTATION_LANE_WATCH_PID=$!
  MUTATION_LANE_WATCH_START="$(process_start_time "$MUTATION_LANE_WATCH_PID")" || {
    kill -KILL "$MUTATION_LANE_WATCH_PID" 2>/dev/null || true
    MUTATION_LANE_WATCH_PID=""
    [[ "$monitor_was_on" == 1 ]] || set +m
    hard_stop_mutation_lane_group; reset_mutation_lane_runtime || true; return 86
  }
  MUTATION_LANE_WATCH_PGID="$(ps -o pgid= -p "$MUTATION_LANE_WATCH_PID" 2>/dev/null | tr -d '[:space:]')"
  if [[ "$MUTATION_LANE_WATCH_PGID" != "$MUTATION_LANE_WATCH_PID" ]]; then
    echo "FATAL:mutation watchdog 未隔离为独立 PGID(pid=$MUTATION_LANE_WATCH_PID pgid=${MUTATION_LANE_WATCH_PGID:-missing})" >&2
    terminate_exact_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START"
    [[ "$monitor_was_on" == 1 ]] || set +m
    hard_stop_mutation_lane_group; reset_mutation_lane_runtime || true; return 86
  fi
  [[ "$monitor_was_on" == 1 ]] || set +m
  for i in $(seq 1 100); do
    [[ -e "$ready" ]] && break
    same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START" || break
    sleep 0.02
  done
  if [[ ! -e "$ready" ]] || ! same_live_process "$outer_pid" "$outer_start" \
      || ! same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START" \
      || ! mutation_lease_live; then
    echo "FATAL:mutation lane gate 前 supervisor/lease 不完整；crash-stop" >&2
    hard_stop_mutation_lane_group
    reset_mutation_lane_runtime || true
    return 86
  fi
  : >"$gate"

  # Phase 1: payload finishes but the lane leader waits for a plain authorize file.
  # Parent can now prove there are no live descendants while the durable marker
  # still exists. Any holder/TTL/watchdog/leader loss before authorization is a
  # crash-stop and therefore cannot create a marker-clear gap.
  exec {parent_wait_fd}<>"$parent_wait" || {
    echo "FATAL:无法打开 mutation lane parent wait FIFO；fail-closed" >&2
    hard_stop_mutation_lane_group
    reset_mutation_lane_runtime || true
    return 86
  }
  while [[ ! -e "$done" ]]; do
    if ! mutation_lease_live; then
      exec {parent_wait_fd}>&- || true
      echo "FATAL:production-mutation lease/本地 TTL 在 payload 期间失活；立即 KILL lane PGID" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    fi
    if ! same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START"; then
      exec {parent_wait_fd}>&- || true
      echo "FATAL:mutation lane parent watchdog 在 payload 期间退出；fail-closed" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    fi
    if [[ -e "$anchor_release" ]] \
        || ! same_live_process "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START"; then
      exec {parent_wait_fd}>&- || true
      echo "FATAL:mutation lane PGID sentinel 在 payload 期间提前释放/退出；fail-closed" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    fi
    if ! same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START"; then
      exec {parent_wait_fd}>&- || true
      # Keep the recorded PGID occupied until hard_stop signals/reaps it; waiting
      # first would create an avoidable PID/PGID reuse window.
      echo "FATAL:mutation lane leader 在 payload-done 前退出；保留 in-flight marker" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    fi
    read -r -t 0.1 -u "$parent_wait_fd" _ || true
  done
  exec {parent_wait_fd}>&- || true
  lane_rc="$(cat "$done" 2>/dev/null || true)"
  [[ "$lane_rc" =~ ^[0-9]+$ && "$lane_rc" -lt 128 && "$lane_rc" != 86 ]] || {
    echo "FATAL:payload completion rc 非法:$lane_rc" >&2
    hard_stop_mutation_lane_group
    reset_mutation_lane_runtime || true
    return 86
  }
  # Freeze the exact leader before proving its group empty. This lets its current
  # 20ms polling sleep drain, while persistent payload descendants remain visible.
  # A plain file authorization is nonblocking, so leader death can never wedge the
  # parent in a FIFO open while lease supervision is paused.
  same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
    && kill -STOP "$MUTATION_LANE_PID" 2>/dev/null || {
      echo "FATAL:payload-done 后无法 STOP exact lane leader" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    }
  local group_quiet=0
  for i in $(seq 1 100); do
    if ! mutation_lease_live \
        || ! same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START" \
        || ! same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
        || ! same_live_process "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START" \
        || [[ -e "$anchor_release" ]]; then
      break
    fi
    if ! process_group_has_live_members_except_two "$MUTATION_LANE_PGID" \
        "$MUTATION_LANE_PID" "$MUTATION_LANE_ANCHOR_PID"; then
      group_quiet=1
      break
    fi
    sleep 0.02
  done
  if [[ "$group_quiet" != 1 ]]; then
    echo "FATAL:payload 返回后 lane PGID 仍有 descendants；KILL 并保留 in-flight marker" >&2
    hard_stop_mutation_lane_group
    reset_mutation_lane_runtime || true
    return 86
  fi
  if ! mutation_lease_live \
      || ! same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START" \
      || ! same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
      || ! same_live_process "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START" \
      || [[ -e "$anchor_release" ]]; then
    echo "FATAL:marker-clear 授权前 lease/watchdog/sentinel 条件失活；保留 in-flight marker" >&2
    hard_stop_mutation_lane_group
    reset_mutation_lane_runtime || true
    return 86
  fi
  : >"$authorize"
  same_live_process "$MUTATION_LANE_PID" "$MUTATION_LANE_START" \
    && kill -CONT "$MUTATION_LANE_PID" 2>/dev/null || {
      echo "FATAL:marker-clear authorize 后 exact lane leader 已失活" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    }

  # Phase 2: leader performs exact marker clear while the non-mutating sentinel
  # continues to anchor this PGID. Only after the clear ssh child has returned
  # does the leader release/reap the sentinel and exit. Continue racing both
  # identities against ssh/TTL/outer-watchdog.
  if wait -n -p completed "$MUTATION_LANE_PID" "$MUTATION_LEASE_PID" \
      "$MUTATION_LEASE_TTL_PID" "$MUTATION_LANE_WATCH_PID"; then
    event_rc=0
  else
    event_rc=$?
  fi
  if [[ "$completed" == "$MUTATION_LANE_PID" ]]; then
    lane_rc="$event_rc"
    if same_process_identity "$MUTATION_LANE_ANCHOR_PID" "$MUTATION_LANE_ANCHOR_START"; then
      echo "FATAL:lane leader 已退出但 PGID sentinel 未受控回收；crash-stop 并保留 in-flight marker" >&2
      hard_stop_mutation_lane_group
      reset_mutation_lane_runtime || true
      return 86
    fi
    # wait-n 已回收 exact leader；立即丢弃 raw PID/PGID，确保后续任一
    # reset/EXIT 失败路径都不可能向复用后的无关进程组发信号。
    MUTATION_LANE_PID=""; MUTATION_LANE_START=""; MUTATION_LANE_PGID=""
    MUTATION_LANE_ANCHOR_PID=""; MUTATION_LANE_ANCHOR_START=""
    if ! mutation_lease_live \
        || ! same_live_process "$MUTATION_LANE_WATCH_PID" "$MUTATION_LANE_WATCH_START"; then
      echo "FATAL:lane 与 lease/watchdog 同时退出；按 lease loss 裁决" >&2
      # wait-n 已回收 lane leader；授权前已证明无 descendants，禁止再向旧
      # numeric PGID 发信号（可能已被无关进程组复用）。
      reset_mutation_lane_runtime || true
      return 86
    fi
    # wait -n 已回收 leader，旧 numeric PGID 此刻不再是可安全发信号的
    # identity。授权前已证明 group 只剩 leader；授权后固定代码仅同步 clear
    # marker，不会留下后台 descendant，因此这里禁止再 probe/kill 旧 PGID。
    if [[ "$lane_rc" == 86 || "$lane_rc" -ge 128 ]]; then
      echo "FATAL:mutation lane crash-stop rc=$lane_rc；保留 in-flight marker" >&2
      reset_mutation_lane_runtime || true
      return 86
    fi
    if ! mutation_lane_inflight_absent; then
      echo "FATAL:受控 lane 退出但 exact in-flight clear 未确认；保留标记" >&2
      reset_mutation_lane_runtime || return 86
      return 1
    fi
    MUTATION_LANE_INFLIGHT_ACTIVE=0; MUTATION_LANE_INFLIGHT_NONCE=""
    reset_mutation_lane_runtime || return 86
    return "$lane_rc"
  fi

  if [[ "$completed" == "$MUTATION_LEASE_PID" ]]; then
    echo "FATAL:production-mutation ssh holder 先退出；立即 KILL lane PGID，禁止补偿" >&2
  elif [[ "$completed" == "$MUTATION_LEASE_TTL_PID" ]]; then
    echo "FATAL:production-mutation 本地安全 TTL 到点；立即 KILL lane PGID" >&2
  elif [[ "$completed" == "$MUTATION_LANE_WATCH_PID" ]]; then
    echo "FATAL:mutation lane parent watchdog 意外退出；fail-closed KILL lane PGID" >&2
  else
    echo "FATAL:mutation lane supervisor 无法裁决首退进程；fail-closed" >&2
  fi
  hard_stop_mutation_lane_group
  reset_mutation_lane_runtime || true
  return 86
}

# Approval checks only read pinned Git objects and the owner's board. Nothing
# from the working tree, queue --actor, or a candidate slot is a publish signal.
changelog_preflight() {
  CHANGELOG_BATCH_ID=""
  CHANGELOG_TARGET=""
  [[ "$DRY" != 1 ]] || return 0
  case "$MODE" in deploy|dist|canary|finalize) ;; *) return 0 ;; esac
  local base="${CAPTURED_RELEASE_SOURCE:-}" target checked
  [[ "$base" =~ ^[a-f0-9]{40}$ ]] || return 1
  target="$(resolve_release_source_commit)" || return 1
  [[ "$target" =~ ^[a-f0-9]{40}$ ]] || return 1
  if git -C "$REPO_ROOT" diff --quiet "$base" "$target" -- changelog.json; then return 0; fi
  checked="$(cd "$SCRIPT_DIR/.." && node --import tsx "$SCRIPT_DIR/lib/v5-changelog.ts" \
    --verify --root "$REPO_ROOT" --base "$base" --sha "$target")" || return 1
  [[ "$checked" != '-' ]] || return 0
  [[ "$checked" =~ ^[0-9a-f]{64}$ ]] || return 1
  CHANGELOG_BATCH_ID="$checked"
  CHANGELOG_TARGET="$target"
}

# Never infer publication from pin, finish, the first traffic flip, or a
# successful candidate smoke. Only the successful, stable lane gets here.
changelog_after_success() {
  local lane="$1" sha="${CHANGELOG_TARGET:-}" id="${CHANGELOG_BATCH_ID:-}" active slot
  [[ "$DRY" != 1 ]] || return 0
  if [[ "$lane" == rollback ]]; then
    [[ "${CAPTURED_RELEASE_SOURCE:-}" =~ ^[a-f0-9]{40}$ ]] || return 0
    git -C "$REPO_ROOT" grep -q '"publication"' "$CAPTURED_RELEASE_SOURCE" -- changelog.json || return 0
    id=-
  else
    [[ -n "$id" ]] || return 0
    [[ "$id" =~ ^[a-f0-9]{64}$ && "$sha" =~ ^[a-f0-9]{40}$ ]] || return 1
    [[ "$(resolve_release_source_commit)" == "$sha" ]] || return 1
  fi
  assert_mutation_lease_alive changelog-publication || return 86
  ds_load || return 1
  active="${DS_active_release:-}"; slot="${DS_active_slot:-}"
  [[ "$DS_phase" == stable && "$slot" =~ ^[AB]$ && -z "${DS_candidate_release:-}" \
    && "$active" == "$RELEASES_ROOT"/rel-* && "${active##*/}" =~ ^rel-[a-f0-9]{7,40}-[0-9]{8}-[0-9]{6}(-migrated)?$ \
    && "${active%/*}" == "$RELEASES_ROOT" && "$(bg_current_release "$(slot_src "$slot")")" == "$active" ]] || return 1
  if [[ "$id" == - ]]; then
    sha="$(ssh "$KL_HOST" "jq -er .sourceCommit '$active/.complete'")" || return 1
    [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || return 1
  fi
  # Reuse the mutation owner's exact remote fd/nonce/TTL verification.
  {
    sed '/^if __name__ ==/,$d' "$SCRIPT_DIR/lib/v5-validation-receipt.py"
    cat "$SCRIPT_DIR/lib/v5-changelog-receipt.py"
  } | ssh "$KL_HOST" python3 - "$RELEASES_ROOT" "$active" "$MUTATION_DEPLOY_ID" \
    "$PRODUCTION_MUTATION_LOCK" "$MUTATION_ADMISSION_NONCE" "$sha" "$id" || {
      echo "✗ 服务已切换，更新日志回执未确认；核对稳定版本和回执，勿盲目重发。" >&2
      return 1
    }
  assert_mutation_lease_alive changelog-publication || return 86
}

run_selected_mode() { # [mode]
  local selected_mode="${1:-$MODE}"
  case "$selected_mode" in
    bootstrap) bootstrap ;;
    migrate-bluegreen) migrate_to_bluegreen ;;
    smoke)     resolve_active_lane; smoke "$ACTIVE_PORT" ;;
    knowledge-planet-verify) knowledge_planet_plugin_verify_user ;;
    baseline-census) run_ccb_baseline_remount census ;;
    baseline-remount) run_ccb_baseline_remount remount ;;
    install-monitor) install_v5_host_monitor ;;
    deploy)    deploy; changelog_after_success deploy ;;
    dist)      deploy_dist; changelog_after_success dist ;;
    model-authority-preflight) model_authority_preflight ;;
    enable-model-authority)    enable_model_authority ;;
    disable-model-authority)   disable_model_authority ;;
    model-authority-observation-status) model_authority_observation_status ;;
    enable-seed-authority-by-rev) enable_seed_authority_by_rev ;;
    record-model-authority-emergency-drill) record_model_authority_emergency_drill ;;
    model-authority-cutover)   model_authority_cutover ;;
    enable-runtime-tape-batching) enable_runtime_tape_batching ;;
    emergency-tuple) emergency_tuple ;;
    activate-emergency-tuple) activate_emergency_tuple ;;
    prepare-offline-cutover) assert_not_bluegreen_for_cutover; prepare_offline_cutover ;;
    offline-recycle) assert_not_bluegreen_for_cutover; offline_recycle ;;
    stage)     assert_not_bluegreen_for_cutover; stage ;;
    activate-staged) assert_not_bluegreen_for_cutover; activate_staged ;;
    rollback)
      if commercial_policy_enabled; then commercial_policy_rollback; else rollback; fi
      changelog_after_success rollback ;;
    reclaim-mutation-lease) reclaim_production_mutation_lease ;;
    reclaim-mutation-inflight) reclaim_mutation_lane_inflight ;;
    canary)    if [[ "$DEPLOY_STAGE" == "prewarm" ]]; then prewarm_candidate_slot; else canary; fi ;;
    promote)   promote ;;
    finalize)  finalize; changelog_after_success finalize ;;
    abort)     abort ;;
    recover)   recover ;;
    authorize-emergency) record_emergency_authorization ;;
    close-emergency-debt) close_emergency_debt ;;
    publish-luna) set_luna_visibility public ;;
    hide-luna) set_luna_visibility hidden ;;
    *) echo "✗ 未知 mode:$selected_mode" >&2; return 2 ;;
  esac
}

# 开发发布队列是生命周期锁；本地 deploy flock 是单条命令锁。除只读、恢复/回退和
# emergency 授权关账外，所有当前及未来写 mode 默认 fail-closed 要求 active+pinned 队列项。
release_queue_required_for_mode() { # <mode>; 0=required, 1=exempt
  case "$1" in
    smoke|baseline-census|model-authority-preflight|model-authority-observation-status)
      return 1 ;;
    abort|rollback|recover|reclaim-mutation-lease|reclaim-mutation-inflight|hide-luna)
      return 1 ;;
    authorize-emergency|close-emergency-debt)
      return 1 ;;
    *)
      return 0 ;;
  esac
}

assert_selfheal_release_identity() {
  local rrid="${OC_V5_SELFHEAL_RELEASE_REQUEST_ID:-}"
  local db="${OC_V5_SELFHEAL_DB:-/root/.openclaude/selfheal.db}"
  local cgroup_file="${OC_V5_SELFHEAL_CGROUP_FILE:-/proc/self/cgroup}"
  local row status approved_sha scope_unit current_head
  [[ -n "$rrid" && "$rrid" =~ ^[A-Za-z0-9._:@+-]+$ ]] || {
    echo "✗ 继承部署锁缺少合法 OC_V5_SELFHEAL_RELEASE_REQUEST_ID；禁止旁路开发发布队列" >&2
    return 1
  }
  [[ -r "$db" ]] || {
    echo "✗ selfheal release ledger 不可读:$db" >&2
    return 1
  }
  row="$(sqlite3 -noheader "$db" \
    "SELECT status || '|' || approved_sha || '|' || coalesce(scope_unit,'')
       FROM selfheal_release_jobs
      WHERE release_request_id='${rrid//\'/\'\'}'
      LIMIT 1;" 2>/dev/null || true)"
  IFS='|' read -r status approved_sha scope_unit <<<"$row"
  current_head="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  [[ "$status" == deploying && "$approved_sha" =~ ^[0-9a-f]{40}$ \
      && "$approved_sha" == "$current_head" && -n "$scope_unit" ]] || {
    echo "✗ selfheal release identity 与 deploying ledger/canonical HEAD 不一致(rrid=$rrid status=${status:-missing} approved=${approved_sha:-missing} head=${current_head:-missing} scope=${scope_unit:-missing})" >&2
    return 1
  }
  [[ -r "$cgroup_file" ]] || {
    echo "✗ 无法读取当前 selfheal scope cgroup:$cgroup_file" >&2
    return 1
  }
  grep -Fq "/${scope_unit}.scope" "$cgroup_file" || {
    echo "✗ 当前进程不属于 ledger 钉死的 selfheal scope:${scope_unit}.scope" >&2
    return 1
  }
  echo "  ✓ selfheal release identity 已由 ledger+canonical SHA+cgroup scope 证明(rrid=$rrid)"
}

assert_development_release_queue() {
  [[ "$DRY" == 1 ]] && return 0
  release_queue_required_for_mode "$MODE" || return 0
  if [[ -n "${OC_V5_DEPLOY_LOCK_FD:-}" ]]; then
    # 继承 fd 只用于 selfheal release lane。上方真锁 fdinfo 验证通过后，还必须把
    # durable rrid、approved SHA 与当前 systemd scope 三面钉死，不能用布尔 env 伪造旁路。
    assert_selfheal_release_identity
    return
  fi
  "$RELEASE_QUEUE_SCRIPT" assert --id "${OC_V5_RELEASE_QUEUE_ID:-}"
}


deploy_v5_main() {
# 锁文件路径:生产恒为全局 /var/lock/oc-v5-deploy.lock(env 不设 → 与旧行为逐字节一致)。
# OC_V5_DEPLOY_LOCK_FILE 仅供**本地 hermetic 测试**注入独立锁文件(与 v5-runtime-release-lib.sh
# 的 OC_HOTCFG_* 根路径同款"自测可覆盖"约定),避免测试去抢真实部署锁而挂死 900s。
DEPLOY_LOCK="${OC_V5_DEPLOY_LOCK_FILE:-/var/lock/oc-v5-deploy.lock}"
KNOWLEDGE_PLANET_VERIFY_LOCK="${OC_V5_KP_VERIFY_LOCK_FILE:-/var/lock/oc-v5-knowledge-planet-verify.lock}"
trap cleanup_deploy_process EXIT
deploy_ssh_mux_init
# One verifier at a time. It also takes the global deploy lock below because
# build_release writes the shared immutable-release namespace; the human wait
# therefore cannot race deploy/GC, while ordinary deploy never launches QR.
if [[ "$DRY" != 1 && "$MODE" == "knowledge-planet-verify" ]]; then
  exec 9>"$KNOWLEDGE_PLANET_VERIFY_LOCK"
  if ! flock -n 9; then
    echo "⏳ Knowledge Planet 验证锁被占:$(cat "${KNOWLEDGE_PLANET_VERIFY_LOCK}.holder" 2>/dev/null || echo '持有者未知')"
    flock -w 900 9 || { echo "✗ 900s 未取得 Knowledge Planet 验证锁" >&2; exit 3; }
  fi
  printf 'pid=%s user=%s tree=%s started=%s\n' \
    "$$" "$KNOWLEDGE_PLANET_VERIFY_USER" "$REPO_ROOT" "$(date -Is)" \
    > "${KNOWLEDGE_PLANET_VERIFY_LOCK}.holder"
  KNOWLEDGE_PLANET_VERIFY_HOLDER_OWNED=1
fi
if [[ "$DRY" != 1 && "$MODE" != "smoke" && "$MODE" != "baseline-census" && "$MODE" != "model-authority-preflight" && "$MODE" != "model-authority-observation-status" && "$MODE" != "reclaim-mutation-lease" && "$MODE" != "reclaim-mutation-inflight" ]]; then
  # reclaim 是"陈旧锁被同一残留焊死"时的救援入口:必须**不**抢本地 deploy lock(否则会被残留 fd 8 阻塞 900s)。
  if [[ -n "${OC_V5_DEPLOY_LOCK_FD:-}" ]]; then
    # ── 继承锁 FD(RFC-v5-selfheal-batch1b §4.1 锁交接协议 · probe-then-relock)──
    # 自愈 release lane 在任何 canonical mutation 前先 `exec 200>$DEPLOY_LOCK; flock 200` 抢全局锁,
    # 再 `OC_V5_DEPLOY_LOCK_FD=200 bash deploy-v5.sh …` spawn 本脚本。本脚本若自行 `exec 8>` 重开同
    # 一 lock file 会去等**自己已持有**的锁 → 900s 超时假死。故继承路径严格校验后跳过自抢:
    #   ① fd 是整数且 /proc/self/fd/<fd> 已打开;② 与 $DEPLOY_LOCK 同 dev:inode;
    #   ③ **probe-then-relock**:另开一把独立 OFD 的 probe fd 抢 flock -n —— **必须失败**
    #      (失败=确有人/父进程经另一 OFD 持锁);若 probe 竟**成功**=锁本空闲=调用方谎称已持锁 → exit 3;
    #   ④ probe 冲突失败(正常)→ 关闭 probe;⑤ 最后对继承 lock_fd `flock -n`(与父同 OFD,重入幂等)必须成功。
    # 关键 flock 语义:锁绑定在 open file description(OFD)。父经 fd 继承(fork/exec)传下的 lock_fd
    # 与父**共享同一 OFD** → 重入 flock 幂等成功;而 probe 由 `exec {probe_fd}>` 新开=**独立 OFD** →
    # 父确实持锁时 probe 的 flock -n 必冲突失败(即便同进程,独立 OFD 也互斥,见 flock(2))。这正是
    # 用来区分"真持锁 vs 谎称持锁"。旧实现只 `flock -n <lock_fd>`:调用方只 open 未 flock(谎称)时
    # 会**当场取锁成功**而误判继承有效,绕过"必须已持锁"不变量(F6)。
    # **禁任何可伪造布尔 env 旁路(如 LOCK_HELD=1)**——只认真锁事实。
    lock_fd="$OC_V5_DEPLOY_LOCK_FD"
    [[ "$lock_fd" =~ ^[0-9]+$ ]] || { echo "✗ OC_V5_DEPLOY_LOCK_FD 不是整数 fd:'$lock_fd'" >&2; exit 3; }
    [[ -e "/proc/self/fd/$lock_fd" ]] || { echo "✗ 继承锁 fd $lock_fd 未打开(/proc/self/fd/$lock_fd 不存在)" >&2; exit 3; }
    inh_id="$(stat -L -c '%d:%i' "/proc/self/fd/$lock_fd" 2>/dev/null || true)"
    lock_id="$(stat -L -c '%d:%i' "$DEPLOY_LOCK" 2>/dev/null || true)"
    [[ -n "$inh_id" && -n "$lock_id" && "$inh_id" == "$lock_id" ]] || {
      echo "✗ 继承锁 fd $lock_fd 与部署锁 $DEPLOY_LOCK 非同一 inode(fd=[$inh_id] lock=[$lock_id]);拒绝继承" >&2; exit 3; }
    # ③ probe:独立 OFD 抢锁,**必须失败**(证明确有另一 OFD——即父进程——持锁)。
    exec {probe_fd}>"$DEPLOY_LOCK" || { echo "✗ 无法开 probe fd 复核继承锁($DEPLOY_LOCK)" >&2; exit 3; }
    if flock -n "$probe_fd"; then
      # probe 竟当场取到锁 = 锁本空闲 = 调用方只 open 未 flock,谎称已持锁 → 释放 probe 后拒绝。
      flock -u "$probe_fd" 2>/dev/null || true
      exec {probe_fd}>&-
      echo "✗ 继承锁 fd $lock_fd 未真正持有部署锁(独立 probe OFD 当场抢到锁=锁本空闲=调用方谎称已持锁;须在**抢到锁后**再 spawn 本脚本)" >&2
      exit 3
    fi
    # ④ probe 冲突失败(正常路径)→ 关闭 probe fd(确有他人持锁)。
    exec {probe_fd}>&-
    # ⑤ 继承 fd 归属证明(R2-5:消 probe→relock 残留 TOCTOU · per-fd FLOCK 事实)。
    #   残留 TOCTOU:probe 只证明"锁被某 OFD 持有";若真持有者恰在 probe 与下方 relock 之间释放,relock 的
    #   flock -n 会**当场取得空闲锁**而误判继承有效(caller 此前并未持锁,其 canonical mutation 有一段未受锁
    #   保护)。根治=在 relock **之前**直接读**继承 fd 自身**的 FLOCK 事实:/proc/self/fdinfo/<fd> 的 `lock:`
    #   行当且仅当该 fd 的 OFD 持有 flock 时出现(纯状态读,无 acquire → 无 TOCTOU)。要求存在一条
    #   inode==$DEPLOY_LOCK 的 FLOCK ADVISORY WRITE lock 行,证明继承 fd 确已持锁;缺失/不符/异常 → fail-closed exit 3。
    #   [偏离原议见 R2-5 报告] 原议"/proc/locks 取持有 pid + PPid 祖先链"对 flock(1) 不可行:/proc/locks
    #   记录的是**临时 flock(1) 命令进程**的 pid(检时已被 reap,fd-继承协议下既非 $$ 亦非 $$ 祖先),且
    #   /proc/locks 为 inode 全局态、无法回答"哪个 fd/OFD 持锁";fdinfo 为 per-fd,直证继承 fd 持锁,是同一
    #   意图(证明调用方真持锁而非谎称、非 relock 当场取得)的正确且更强(零 TOCTOU)实现,祖先链因此无需。
    lock_inode="${lock_id##*:}"
    if ! grep -Eq "^lock:[[:space:]]+[0-9]+:[[:space:]]+FLOCK[[:space:]]+ADVISORY[[:space:]]+WRITE[[:space:]]+[0-9]+[[:space:]]+[0-9a-f]+:[0-9a-f]+:${lock_inode}[[:space:]]" "/proc/self/fdinfo/$lock_fd" 2>/dev/null; then
      echo "✗ 继承锁归属证明失败:/proc/self/fdinfo/$lock_fd 无 inode=$lock_inode 的 FLOCK ADVISORY WRITE lock 行 —— 继承 fd 并未持有部署锁(调用方谎称已持锁,或真持有者已于 probe 与 relock 之间释放);fail-closed 拒绝继承(须在**已 flock 的 fd** 上再 spawn 本脚本)" >&2
      exit 3
    fi
    # ⑥ 与父同 OFD 重入取锁,幂等应成功(归属已由 fdinfo 证明);不成则继承 fd 已非持锁态,拒绝。
    if ! flock -n "$lock_fd"; then
      echo "✗ 继承锁 fd $lock_fd 重入 flock -n 失败(与父同 OFD 本应幂等成功;继承 fd 已非持锁态)" >&2; exit 3; fi
    echo "  ✓ 继承部署锁 fd=$lock_fd(dev:inode=$inh_id 与 $DEPLOY_LOCK 一致;probe 独立 OFD 冲突失败 + fdinfo per-fd FLOCK 归属证明=继承 fd 确已持锁)"
    printf 'pid=%s mode=%s tree=%s started=%s inherited_fd=%s\n' "$$" "$MODE" "$REPO_ROOT" "$(date -Is)" "$lock_fd" > "${DEPLOY_LOCK}.holder"
    DEPLOY_HOLDER_OWNED=1
  else
    exec 8>"$DEPLOY_LOCK"
    if ! flock -n 8; then
      echo "⏳ 部署锁被占:$(cat "${DEPLOY_LOCK}.holder" 2>/dev/null || echo '持有者未知')"
      echo "   等待释放(≤900s;另一会话部署完成后自动继续)..."
      flock -w 900 8 || { echo "✗ 900s 未取得部署锁 —— 另一会话的部署可能挂死,人工核查 ${DEPLOY_LOCK}.holder 后处置" >&2; exit 3; }
    fi
    printf 'pid=%s mode=%s tree=%s started=%s\n' "$$" "$MODE" "$REPO_ROOT" "$(date -Is)" > "${DEPLOY_LOCK}.holder"
    DEPLOY_HOLDER_OWNED=1
  fi
fi

# 必须在本地 deploy flock 已真实取得/复核之后、migration/marker/远端 lease/任何远端副作用之前
# 执行。这样 normal 开发发布无法跨队，selfheal 也只能凭 durable identity 使用继承锁旁路。
assert_development_release_queue || exit 3

# bootstrap 必须先生成/保留 V5_ENV，故在 bootstrap() 的 4.5 步单独执行；其余所有写 lane
# 在任何 release/symlink/unit/Caddy/状态机副作用前统一 fail-closed。
# reclaim 是纯远端 lease 救援(不建 release、不写 DB),且必须能在有 recovery marker / 迁移未就绪时照跑,
# 故一并跳过下面三道写前门。
# Recovery/compensation must not depend on forward migrations declared only by
# today's checkout. Those lanes validate the immutable target release instead
# (abort/rollback/recover), execute a self-contained transaction against their
# already-established schema (hide-luna/close-emergency-debt), or do not write
# production state (smoke/reclaim). This keeps recovery and evidence closure
# available when canonical moves ahead of the currently deployed schema.
case "$MODE" in
  smoke|bootstrap|reclaim-mutation-lease|reclaim-mutation-inflight|abort|rollback|recover|hide-luna|close-emergency-debt) ;;
  deploy)
    if [[ "${STUDIO_FLOW_ROLLOUT:-0}" == 1 ]]; then
      # Only the named online expansion may be pending during offline construction.
      # The full original gates run against both trees before any slot is prepared.
      studio_flow_assert_scope || exit 1
      v5_image_migration_preflight || exit 1
    else
      assert_repo_required_migrations || exit 1
    fi ;;
  *) assert_repo_required_migrations || exit 1 ;;
esac
# Smoke 也必须验证应用角色真能使用已记账的 0151 对象；bootstrap 在 env 建好后
# 于 4.5 步单独执行。其余模式在任何远端状态副作用前统一 fail-closed。
if [[ "$MODE" != "bootstrap" && "$MODE" != "reclaim-mutation-lease" && "$MODE" != "reclaim-mutation-inflight" ]]; then
  assert_0151_runtime_privileges || exit 1
fi

# 任一历史部署若留下 state/runtime 无法裁决的持久标记，所有后续写 lane 必须停住，避免用新
# 发布覆盖现场证据。只读 smoke 仍允许，供人工诊断；dry-run 不访问远端。
# reclaim 必须在 marker 存在时照样能跑(它正是清理陈旧锁的救援手段)。
if [[ "$DRY" != 1 && "$MODE" != "smoke" && "$MODE" != "baseline-census" && "$MODE" != "reclaim-mutation-lease" && "$MODE" != "reclaim-mutation-inflight" && "$MODE" != "hide-luna" ]]; then
  assert_no_deploy_recovery_marker || exit 1
fi

# ── 远端 production-mutation lease(RFC-v5-selfheal-batch1b §1.2)──
# 锁序:本地 deploy lock(上文,fd 8/继承 fd)→ 远端 lease(此处),固定先本地后远端防死锁。
# 单点 gate:每个写 lane 在进入任何 lane 逻辑(含各自 build_release / 首次远端写)之前统一取得,
# 持有到 cleanup 释放。分散逐 lane 挂载易漏(新增写 lane 忘记挂=整类回归),故收口于此。
# B1:会 build_release 的 lane 先在 lease 外跑完 CI 绿门(含轮询),再取全局写锁。
# rollback/recover/canary-reuse 等不建 release,绝不能被绿门拖住。
maybe_run_ci_green_gate_for_mode || exit 1
# egress surface gate 同样在 lease 外、只读:egress 面有变更却没带 --egress 直接拒,别等构建完才发现。
assert_egress_surface_covered || exit 1
if [[ -n "${RESUME_BUILT_RELEASE:-}" ]]; then prebuilt_resume_prepare || exit 1; fi
v5_host_admission_for_mode || exit 1

# 只读 lane(smoke/baseline-census/两个 model-authority 只读态)不取;dry-run 只打印意图。
case "$MODE" in
  smoke|baseline-census|model-authority-preflight|model-authority-observation-status) ;;
  # reclaim = 陈旧 lease 救援,自身绝不能去取全局 lease(否则被残留焊死时自我阻塞)。
  reclaim-mutation-lease|reclaim-mutation-inflight) ;;
  # knowledge-planet-verify:人工扫码轮询窗(~4min)不持全局 lease,避免饿死紧急自愈 host-action(C7);
  # 全局 lease 仅在函数内围绕 build_release(唯一共享命名空间写)窄取窄放。
  knowledge-planet-verify) ;;
  *) acquire_production_mutation_lease || exit 3 ;;
esac

# B1 持锁后廉价复核:pinned SHA 未漂 + 本进程绿门结论仍在。
maybe_recheck_ci_green_after_lease || exit 1

# Host apt/needrestart mutex (OCV5-117): fail-closed if apt/dpkg/needrestart is
# running; stop apt-daily timers for the write-lane lifetime; restore on EXIT.
# Readonly / reclaim lanes skip (reclaim must not block on a 6h timer lease).
case "$MODE" in
  smoke|baseline-census|model-authority-preflight|model-authority-observation-status|reclaim-mutation-lease|reclaim-mutation-inflight) ;;
  *)
    if [[ "$DRY" != 1 ]]; then
      host_maint_precheck || exit 1
      HOST_MAINT_DEPLOY_ID="${MUTATION_DEPLOY_ID:-}"
      if [[ -z "$HOST_MAINT_DEPLOY_ID" ]]; then
        HOST_MAINT_DEPLOY_ID="$(openssl rand -hex 12 2>/dev/null || printf 'pid%s-%s' "$$" "$(date +%s)")"
      fi
      host_maint_begin "$HOST_MAINT_DEPLOY_ID" || exit 1
    else
      echo "  [dry-run] skip host-maint precheck/suspend (apt-daily timers untouched)"
    fi
    ;;
esac

# Durable containment debt is checked only after the real mutation lease has been acquired.
# Recovery/rollback/abort and Luna-hide compensation remain available; every other write lane
# is fenced until the exact protected merge + Codex/tests/CI evidence closes the debt.
case "$MODE" in
  smoke|baseline-census|model-authority-preflight|model-authority-observation-status|reclaim-mutation-lease|reclaim-mutation-inflight|knowledge-planet-verify) ;;
  *) assert_emergency_debt_gate || exit 1 ;;
esac

# 门禁豁免债务闸(2026-07-26):与 emergency debt 同一挂载点、同一放行集合语义。
# 恢复/回退 lane 与 dx-declared containment lane 永不被阻断(回退优先于任何新门)。
case "$MODE" in
  smoke|baseline-census|model-authority-preflight|model-authority-observation-status|reclaim-mutation-lease|reclaim-mutation-inflight|knowledge-planet-verify) ;;
  abort|rollback|recover|hide-luna|authorize-emergency|close-emergency-debt) ;;
  # 逃生/回滚/观测 lane 同样永不被阻断(2026-07-26 主控复核补齐):
  #   · emergency-tuple / activate-emergency-tuple = 逃生镜像的登记与激活(R2-M1/R3-B1)。
  #     它们**无法**用 --emergency-containment 旁路(EMERGENCY_INCIDENT 只接受
  #     --authorize-emergency / --canary / --finalize,见入参校验),所以不在这里显式放行
  #     就等于「有未偿门禁债时逃生通道被自我否决」—— 与 smoke_turn_canary_advisory
  #     恒返回 0 的设计意图直接冲突。
  #   · disable-model-authority = 步骤 4 的显式回滚(关 flag),回退性质。
  #   · install-monitor = 纯 host 观测面安装,不碰用户流量;有未偿债务时更需要监控在线。
  emergency-tuple|activate-emergency-tuple|disable-model-authority|install-monitor) ;;
  *)
    if [[ -n "$EMERGENCY_INCIDENT" ]]; then
      echo "  · dx-declared emergency containment lane:跳过门禁豁免债务闸(止血优先;debt 仍在,普通发布仍被阻断)"
    else
      assert_no_open_gate_waivers || exit 1
    fi
    # 记账在闸之后:闸负责「上一次的债还没还清就别发」,记账负责「这一次声明的豁免必须留痕」。
    # 顺序反了会把本次刚写的 marker 当成上次的旧债自我阻塞。
    if [[ "$DRY" != 1 ]]; then
      WAIVER_COMMITTED_FILE="$(mktemp "${TMPDIR:-/tmp}/oc-v5-waiver-committed.XXXXXX")" && rm -f "$WAIVER_COMMITTED_FILE"
      WAIVER_REVOKED_FILE="$(mktemp "${TMPDIR:-/tmp}/oc-v5-waiver-revoked.XXXXXX")" && rm -f "$WAIVER_REVOKED_FILE"
      WAIVER_TRACK_FILE="$(mktemp "${TMPDIR:-/tmp}/oc-v5-waiver-track.XXXXXX")"
      CUTOVER_FENCE_STATE_FILE="$(mktemp "${TMPDIR:-/tmp}/oc-v5-cutover-fence.XXXXXX")" && rm -f "$CUTOVER_FENCE_STATE_FILE"
    fi
    record_declared_gate_waivers || exit 1
    ;;
esac

# Legacy marker 兼容权只在会 build/flip/放量 master release 的 invocation 建立：此刻本地
# deploy lock 与远端 mutation lease 均已持有，而 run_mutation_lane_supervised 尚未 arm
# in-flight marker，故这是任何 release/state/unit 写入前的唯一可信捕获点。
case "$MODE" in
  deploy)
    capture_trusted_release_predecessor || exit 1
    [[ "$RESTART_EGRESS" != 1 ]] || capture_trusted_egress_predecessor || exit 1
    ;;
  canary)
    capture_trusted_release_predecessor || exit 1
    [[ "$RESTART_EGRESS" != 1 ]] || capture_trusted_egress_predecessor || exit 1
    ;;
  dist|rollback|promote|finalize|abort|recover)
    capture_trusted_release_predecessor || exit 1 ;;
  migrate-bluegreen)
    # 首次实目录迁移没有 predecessor marker；已是 symlink 的幂等重跑则必须也在
    # supervisor arm 首写前捕获 exact target，函数内只消费这份已锁定身份。
    migrate_predecessor="$(bg_current_release "$REMOTE_SRC")"
    [[ -z "$migrate_predecessor" ]] \
      || capture_trusted_release_predecessor "$migrate_predecessor" || exit 1 ;;
esac

changelog_preflight || { echo "✗ 正式公告未通过本批次核验，未开始切换。" >&2; exit 1; }
case "$MODE" in
  smoke|baseline-census|model-authority-preflight|model-authority-observation-status|reclaim-mutation-lease|reclaim-mutation-inflight|knowledge-planet-verify)
    run_selected_mode "$MODE" ;;
  *)
    run_mutation_lane_supervised run_selected_mode "$MODE" ;;
esac
}
