#!/usr/bin/env bash
# OCV5-1329. One short, negative-only admission hint per host. Only
# dispatch_train after eligibility can renew it, never speculative probes.
# Called with joint.admission. No cross-tick file descriptor or wall clock.
selfhost_turn_clock() {
  local up
  read -r up _ </proc/uptime || return 1
  printf '%s\n' "${up%.*}"
}

# Keep the v1 first line for rolling upgrades. A heavy holder IS development
# in progress. Near minute 15 do not refill its free siblings while it drains.
# Each real observation buys only one heartbeat; pressure at handoff may
# bridge one more planner tick, never a new 15-minute reservation.
selfhost_offer_turn() {
  local file="$1/plan.turn" seq="$2" heavy="${3:-0}" now started beat prior
  local tail="" end suffix="" residual="${4:-0}" spent=""
  [[ "$seq" =~ ^[1-9][0-9]{0,17}$ ]] || return 0
  now="$(selfhost_turn_clock)" || return 1
  if [[ -e "$file" || -L "$file" ]]; then
    [[ -f "$file" && ! -L "$file" ]] || return 1
    if { read -r prior started beat && { read -r tail || tail=""; } && { read -r spent || spent=""; }; } <"$file" &&
       [[ "$started:$beat" =~ ^[0-9]{1,12}:[0-9]{1,12}$ ]] &&
       (( 10#$started <= 10#$beat && 10#$beat <= now )); then
      end=$((10#$started + 900))
      if [[ "$tail" == heavy-drain-v1 ]] && (( 10#$beat + 75 > end )); then
        end=$((10#$beat + 75))
        # OCV5-1493: even a stuck holder or changes of tip/ride cannot
        # slide the 35-minute stop. Leave a full 90s for development after
        # *either* the last heartbeat expiring or the hard stop.
        (( end <= 10#$started + 2100 )) || end=$((10#$started + 2100))
      fi
      if (( now >= end + 90 )); then
        started="$now"
      elif (( now >= end )); then
        return 0
      elif (( now >= 10#$started + 900 )) && [[ "$heavy" != 1 ]]; then
        # OCV5-1633: a single residual medium can fail the pressure
        # probe just after heavy exit. Bridge exactly one more tick for
        # the same live tail; never revive a stale hint or slide the cap.
        [[ "$residual" == 1 && "$prior" == "$seq" && "$tail" == heavy-drain-v1 &&
           -z "$spent" ]] && (( now > 10#$beat && now < 10#$beat + 75 )) || return 0
        # Existing gates read only the first two lines.
        suffix=$'\nheavy-drain-v1\nresidual-spent-v1'
      fi
    else
      started="$now"
    fi
  else
    started="$now"
  fi
  if [[ "$heavy" == 1 ]] && (( now + 75 > 10#$started + 900 )); then
    suffix=$'\nheavy-drain-v1'
  fi
  (umask 077; printf '%s %s %s%s\n' "$seq" "$started" "$now" "$suffix" >"$file")
}

# A detached command can outlive its gate flock. Never source slot metadata
# or infer ownership from a PID alone. A live process can only defer work.
selfhost_detached_busy() {
  local pid="$1" ticks="$2" group="$3" scope="$4" stat dir first fields
  if [[ "$scope" =~ ^oc-host-cmd-(heavy|medium)-[0-9]+-[0-9]+$ ]]; then
    for dir in /sys/fs/cgroup/{,oc.slice/oc-host.slice/}oc-host-cmd.slice; do
      if read -r first 2>/dev/null <"$dir/$scope.scope/cgroup.procs" && [[ "$first" =~ ^[0-9]+$ ]]; then return 0; fi
    done
  fi
  if [[ "$pid:$ticks" =~ ^[1-9][0-9]{0,8}:[0-9]+$ ]] &&
     read -r stat 2>/dev/null <"/proc/$pid/stat"; then
    read -ra fields <<<"${stat##*) }"
    [[ "${fields[19]:-}" == "$ticks" ]] && return 0
    [[ "$pid" != "$group" ]] || return 1
  fi
  [[ "$group" =~ ^[1-9][0-9]{1,8}$ ]] && kill -0 -- "-$group" 2>/dev/null
}

# Reserve six of seven normal credits for the release (parallel master,
# runtime and I/O). One medium holder can fit only in the normal band;
# do not wait for an unrelated idle host if there are no competing jobs.
selfhost_residual_medium() {
  local mem="${OC_HOST_MEMINFO_FILE:-/proc/meminfo}" key n rest avail=0 total=0 free=0 max=3 seen file
  while read -r key n rest; do
    case "$key" in
      MemAvailable:) avail="$n" ;;
      SwapTotal:) total="$n" ;;
      SwapFree:) free="$n" ;;
    esac
  done <"$mem" || return 1
  [[ "$avail:$total:$free" =~ ^[0-9]+:[0-9]+:[0-9]+$ ]] || return 1
  (( avail >= 6144*1024 && (total == 0 || (total-free)*100 < total*85) )) || return 1
  for file in "${mem%/*}"/pressure/{io,memory}; do
    seen=0
    while read -r key n rest; do
      [[ "$key" == full ]] || continue
      [[ "$n" =~ ^avg10=([0-9]{1,3})[.][0-9]{2}$ ]] && (( 10#${BASH_REMATCH[1]} < max )) || return 1
      seen=1
    done <"$file" || return 1
    (( seen )) || return 1
    max=1
  done
}

# OCV5-1324. The SSH selector owns joint.admission until it has a pool
# flock AND a release decision. Take the same short lock in the same order.
# Never grab deploy.lock first: even a momentary EX lock can fail an admitted
# parent's later test-mutex. Only fd 8 (opened by the worker) survives success.
# 1 = deploy busy, 76 = active batch, 80 = budget, 79 = ambiguous; close 8 on any error.
selfhost_try_planning_lock() (
  local slots="${OC_HOST_GATE_SLOTS_DIR:-/run/oc-host-cmd/slots}"
  local busy=0 heavy=0 medium=0 batch=0 pid ticks group scope res_ok=na hold_rc=80 residual=0
  local joint="$slots/joint.admission" file meta rc kind key value
  if [[ ! -e "$joint" && ! -L "$joint" ]]; then
    # Before the first SSH job there may be no selector yet. If it
    # appeared while locking, close fd 8 and try the normal path next tick.
    [[ ! -L "$slots" && ( ! -e "$slots" || ( -d "$slots" && -r "$slots" && -x "$slots" ) ) ]] || return 79
    flock -n 8 || return 1
    [[ ! -e "$joint" && ! -L "$joint" ]] || return 79
    for file in "$slots"/{heavy,medium}-*.lock; do
      [[ ! -e "$file" && ! -L "$file" ]] || return 79
    done
    return 0
  fi
  [[ -d "$slots" && ! -L "$slots" && -r "$slots" && -x "$slots" &&
     -f "$joint" && ! -L "$joint" ]] || return 79
  exec 7<"$joint" || return 79
  flock -w 0.25 7 || return 79
  [[ "$joint" -ef /proc/self/fd/7 ]] || return 79
  for file in "$slots"/{heavy,medium}-*.lock; do
    [[ -e "$file" || -L "$file" ]] || continue
    [[ -f "$file" && ! -L "$file" ]] || return 79
    rc=0
    { flock -n -E 75 6 6<"$file"; } 2>/dev/null || rc=$?
    (( rc == 0 || rc == 75 )) || return 79
    # The slot may be between selection and atomic metadata publication.
    # Neither this gap nor concurrent cleanup proves idle. Never source
    # metadata. A category can only defer, not grant test/owner permission.
    meta="${file%.lock}.meta"
    if [[ ! -f "$meta" || -L "$meta" ]]; then
      (( rc == 0 )) && continue
      return 79
    fi
    kind="" pid="" ticks="" group="" scope=""
    while IFS='=' read -r key value; do
      case "$key" in
        cmd_kind) kind="$value" ;;
        child_pid) pid="$value" ;;
        child_start_ticks) ticks="$value" ;;
        child_pgid) group="$value" ;;
        scope_unit) scope="$value" ;;
      esac
    done <"$meta" || return 79
    if (( rc == 0 )) && ! selfhost_detached_busy "$pid" "$ticks" "$group" "$scope"; then continue; fi
    if [[ "$file" == "$slots"/heavy-* ]]; then heavy=1; else medium=$((medium+1)); fi
    case "$kind" in
      '') return 79 ;;
      npm:test|npm:run:test*|npm:run-script:test*|npm:run:check:v5*|npm:run-script:check:v5*) batch=1 ;;
    esac
  done
  if (( medium == 1 )); then
    if selfhost_residual_medium; then res_ok=1; else res_ok=0; fi
  else
    res_ok=na
  fi
  if (( medium > 1 )) || [[ "$res_ok" == 0 ]]; then busy=1; fi
  if (( batch || heavy || busy )); then
    if (( !heavy && !batch && medium == 1 )) && [[ "$res_ok" == 0 ]]; then residual=1; fi
    selfhost_offer_turn "$slots" "${1:-}" "$heavy" "$residual" || return 79
    (( batch == 0 )) || hold_rc=76
    printf 'selfhost-batch-admission: hold rc=%d heavy=%d medium=%d batch=%d residual_ok=%s\n' \
      "$hold_rc" "$heavy" "$medium" "$batch" "$res_ok" >&2
    return "$hold_rc"
  fi
  # Once this succeeds an SSH contender must observe deploy.lock or the
  # planned train. Keep no queue/slot descriptors while probing capacity.
  # Do not clear plan.turn here: early retreats (confirm-coordinator,
  # flip-capacity, build-space, prewarm_quiesce) must keep the queue turn
  # until INSERT INTO train commits and calls selfhost_clear_plan_turn.
  flock -n 8 || return 1
  return 0
)

# OCV5-1408: release plan.turn only after train commit or when no eligible
# dispatch candidate remains, never prematurely on planning lock acquisition.
selfhost_clear_plan_turn() {
  local slots="${1:-${OC_HOST_GATE_SLOTS_DIR:-/run/oc-host-cmd/slots}}"
  local file="$slots/plan.turn"
  if [[ -f "$file" && ! -L "$file" ]]; then
    rm -f -- "$file" || return 1
  fi
  return 0
}
