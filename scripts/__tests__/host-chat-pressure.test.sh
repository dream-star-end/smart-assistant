#!/usr/bin/env bash
# Real gate + real flock + hermetic procfs samples; never stress the live machine.
set -euo pipefail
gate="$(cd "$(dirname "$0")"/.. && pwd)/host/oc-host-cmd-gate.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/pressure" "$root/slots"
export OC_HOST_MEMINFO_FILE="$root/meminfo" OC_HOST_GATE_SLOTS_DIR="$root/slots"
export OC_HOST_SYSTEMD_RUN_BIN=none OC_HOST_SYSTEMCTL_BIN=none OC_HOST_WAIT_TIMEOUT_SEC=0
export OC_HOST_OOM_SCORE_ADJ_FILE="$root/oom" OC_HOST_POLL_INTERVAL_SEC=0.05
unset OC_HOST_GATE_ACTIVE OC_HOST_CMD_SWAP_BREAKER_ENFORCE
sample() {
  printf 'MemAvailable: %s kB\nSwapTotal: 4194304 kB\nSwapFree: %s kB\n' "$(($1 * 1024))" "$(($2 * 1024))" > "$root/meminfo"
  printf 'full avg10=%s avg60=0.0 avg300=0.0 total=1\n' "$3" > "$root/pressure/memory"
  printf 'full avg10=%s avg60=0.0 avg300=0.0 total=1\n' "$4" > "$root/pressure/io"
}
attempt() {
  local expected="$1" class="${2:-heavy}" rc=0
  OC_HOST_CLASS="$class" SSH_ORIGINAL_COMMAND="echo ran" "$gate" > "$root/out" 2>"$root/err" 5>&- 6>&- || rc=$?
  if [[ "$rc" != "$expected" ]]; then cat "$root/err"; echo "expected $expected, got $rc ($class)"; exit 1; fi
  if [[ "$rc" == 0 ]]; then grep -qx ran "$root/out"; else [[ ! -s "$root/out" ]]; fi
}
sample 2711 70 10.53 15.78
attempt 75
grep -q 'reason=pressure' "$root/err"
attempt 75 medium
attempt 0 light
# A hole at slot one must not hide an active high slot when the budget shrinks.
exec 5>"$root/slots/heavy-3.lock"
flock -n 5
sample 3900 2200 0.1 0.1
attempt 75
sample 4900 2200 0.1 0.1
attempt 0
exec 6>"$root/slots/heavy-2.lock"
flock -n 6
attempt 75
sample 8000 2200 0.1 0.1
attempt 0
sample 8000 2200 0.1 13.4
attempt 75
exec 5>&- 6>&-
# A full but cold swap does not permanently disable builds. Active churn does.
sample 7400 80 0.1 0.1
attempt 0
printf 'pswpin 99000\npswpout 82000\n' > "$root/vmstat"
printf '%s 100 0\n' "$(( EPOCHSECONDS - 2 ))" > "$root/slots/heavy.swap"
attempt 75
# Simulate pressure dropping while a real gate is queued, not a new invocation.
sample 3100 90 9.0 15.0
OC_HOST_WAIT_TIMEOUT_SEC=5 OC_HOST_CLASS=heavy SSH_ORIGINAL_COMMAND="echo recovered" "$gate" > "$root/next" 2>"$root/waiterr" &
p=$!
sleep .35
[[ ! -s "$root/next" ]]
sample 8000 2900 0.0 0.0
printf '%s 181000 0\n' "$EPOCHSECONDS" > "$root/slots/heavy.swap"
wait "$p"
grep -qx recovered "$root/next"
echo 'PASS: incident replay, light control, spare high slots, 1/2/3 and pause, swap churn, queue recovery'
