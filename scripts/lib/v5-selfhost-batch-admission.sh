#!/usr/bin/env bash
# OCV5-1324. The SSH selector owns joint.admission until it has a pool
# flock AND a release decision. Take the same short lock in the same order.
# Never grab deploy.lock first: even a momentary EX lock can fail an admitted
# parent's later test-mutex. Only fd 8 (opened by the worker) survives success.
# 1 = deploy busy, 76 = active batch, 79 = ambiguous; close 8 on any error.
selfhost_try_planning_lock() (
  local slots="${OC_HOST_GATE_SLOTS_DIR:-/run/oc-host-cmd/slots}"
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
    (( rc != 0 )) || continue  # no holder; stale .meta is not evidence
    (( rc == 75 )) || return 79
    # The slot may be between selection and atomic metadata publication.
    # Neither this gap nor concurrent cleanup proves idle. Never source
    # metadata. A category can only defer, not grant test/owner permission.
    meta="${file%.lock}.meta"
    [[ -f "$meta" && ! -L "$meta" ]] || return 79
    kind=""
    while IFS='=' read -r key value; do
      if [[ "$key" == cmd_kind ]]; then kind="$value"; fi
    done <"$meta" || return 79
    case "$kind" in
      '') return 79 ;;
      npm:test|npm:run:test*|npm:run-script:test*|npm:run:check:v5*|npm:run-script:check:v5*) return 76 ;;
    esac
  done
  # Once this succeeds an SSH contender must observe deploy.lock or the
  # planned train. Keep no queue/slot descriptors while probing capacity.
  flock -n 8 || return 1
)
