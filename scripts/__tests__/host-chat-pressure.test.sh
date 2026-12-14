#!/usr/bin/env bash
# Real gate + real flock + hermetic procfs samples; never stress the live machine.
set -euo pipefail
gate="$(cd "$(dirname "$0")"/.. && pwd)/host/oc-host-cmd-gate.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/pressure" "$root/slots"
# OCV5-1269: never inherit an actual host ledger or deploy lock.
export OC_HOST_LEASE_DB_PATH="$root/reserve.db" OC_HOST_DEPLOY_LOCK_PATH="$root/deploy.lock"
: > "$OC_HOST_DEPLOY_LOCK_PATH"
sqlite3 "$OC_HOST_LEASE_DB_PATH" 'CREATE TABLE train(resource TEXT,status TEXT); CREATE TABLE lease(resource TEXT,status TEXT);'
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
  OC_HOST_CLASS="$class" SSH_ORIGINAL_COMMAND="echo ran" "$gate" > "$root/out" 2>"$root/err" 3>&- 4>&- 5>&- 6>&- || rc=$?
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

# Split prepare: no process owns deploy.lock for the entire build. The ledger,
# not caller flags, is authoritative. Hold only private fixture paths here.
db="$OC_HOST_LEASE_DB_PATH"
lock="$OC_HOST_DEPLOY_LOCK_PATH"
sql() { sqlite3 -batch -bail -cmd '.timeout 2000' "$db" "$1"; }
sample 8000 2900 0.0 0.0
sql "INSERT INTO train VALUES('deploy:elsewhere','building');
     INSERT INTO lease VALUES('deploy:selfhost','registered');"
attempt 0
for phase in planned building cutover recovery_required; do
  sql "DELETE FROM train; INSERT INTO train VALUES('deploy:selfhost','$phase');"
  attempt 75 heavy
  grep -q reason=train_active "$root/err"
  attempt 75 medium
  attempt 0 light
done
sql "UPDATE train SET status='failed'; UPDATE lease SET status='granted';"
attempt 75
grep -q reason=drive_granted "$root/err"
sql "UPDATE lease SET status='released';"
attempt 0 medium
exec 4<"$lock"
flock -xn 4
attempt 75
grep -q reason=deploy_lock "$root/err"
exec 4<&-
printf 'not sqlite\n' > "$root/bad.db"
OC_HOST_LEASE_DB_PATH="$root/bad.db" attempt 75
grep -q reason=release_unknown "$root/err"
OC_HOST_LEASE_DB_PATH="$root/absent" attempt 75
[[ ! -e "$root/absent" ]]
ln -s "$lock" "$root/alias"
OC_HOST_DEPLOY_LOCK_PATH="$root/alias" attempt 75

# A train starting between the negative read and lock acquisition must win.
# Substitute only the fixture sqlite client; still use real sqlite + flock.
mkdir "$root/racebin"
export TEST_REAL_SQLITE="$(command -v sqlite3)" TEST_RACE_DIR="$root"
cat >"$root/racebin/sqlite3" <<'SH'
#!/bin/bash
set -eu
"$TEST_REAL_SQLITE" "$@"
if mkdir "$TEST_RACE_DIR/first-read" 2>/dev/null; then
  "$TEST_REAL_SQLITE" "$OC_HOST_LEASE_DB_PATH" "UPDATE train SET status='building';"
fi
SH
chmod 700 "$root/racebin/sqlite3"
PATH="$root/racebin:$PATH" attempt 75 heavy
grep -q reason=train_active "$root/err"
[[ -d "$root/first-read" ]]
sql "UPDATE train SET status='committed';"
attempt 0

# Proof of non-preemption and no shared lock held across actual command life.
wait_match() {
  local i
  for ((i=0; i<160; i++)); do
    if "$@"; then return 0; fi
    sleep .05
  done
  echo "fixture timeout: $*" >&2
  return 1
}
tickets() { local files=("$root"/slots/heavy.wait.*); [[ -f "${files[0]}" && "${#files[@]}" == "$1" ]]; }
export OC_HOST_HEAVY_SLOTS=1 OC_HOST_WAIT_TIMEOUT_SEC=18 OC_HOST_DETACH=0
export TEST_DIR="$root"
OC_HOST_CLASS=heavy SSH_ORIGINAL_COMMAND='echo started >"$TEST_DIR/start"; for i in {1..300}; do if [[ -e "$TEST_DIR/go" ]]; then echo finished; exit 0; fi; sleep .05; done;exit 3' \
  "$gate" >"$root/holder" 2>"$root/holdererr" &
holder=$!
wait_match test -e "$root/start"
flock -xn "$lock" true
sql "UPDATE train SET status='building';"
touch "$root/go"
wait "$holder"
grep -qx finished "$root/holder"

# Arrival order is ticket registration, not launch order. Even if the first
# waiter's poll is slower, a later arrival must not seize the empty slot.
OC_HOST_CLASS=heavy OC_HOST_POLL_INTERVAL_SEC=0.5 SSH_ORIGINAL_COMMAND='echo first >>"$TEST_DIR/order"' "$gate" 2>"$root/e1" &
first=$!
wait_match tickets 1
OC_HOST_CLASS=heavy SSH_ORIGINAL_COMMAND='echo second >>"$TEST_DIR/order"' "$gate" 2>"$root/e2" &
second=$!
wait_match tickets 2
[[ ! -e "$root/order" ]]
flock -xn "$lock" true
flock -xn "$root/slots/heavy-1.lock" true
sql "UPDATE train SET status='committed';"
wait "$first"; wait "$second"
[[ "$(tr '\n' ' ' < "$root/order")" == 'first second ' ]]
# An orphan ticket cannot monopolize the head. A broken reservation cannot
# be made idle by injecting paths or fake owner flags in the user payload.
stale="$root/slots/heavy.wait.0000000000000001-g-123-456"
touch "$stale"
attempt 0
[[ ! -e "$stale" ]]
sql "UPDATE train SET status='building';"
rc=0
OC_HOST_WAIT_TIMEOUT_SEC=0 SSH_ORIGINAL_COMMAND='OC_HOST_LEASE_DB_PATH=/dev/null OC_V5_SELFHOST_DEPLOY_LOCK_HELD=1 tsc -b' \
  "$gate" >"$root/injectout" 2>"$root/injecterr" || rc=$?
[[ "$rc" == 75 && ! -s "$root/injectout" ]]
grep -q reason=train_active "$root/injecterr"
# A helper forwarding "$@" once ran a real compiler in a light user
# scope. Prove a build reservation prevents even the harmless marker.
forward='run_job() { shift; "$@"; }; run_job checks touch "$TEST_DIR/forwarded"'
rc=0
OC_HOST_WAIT_TIMEOUT_SEC=0 OC_HOST_CLASS=light SSH_ORIGINAL_COMMAND="$forward" \
  "$gate" >"$root/forwardout" 2>"$root/forwarderr" || rc=$?
[[ "$rc" == 75 && ! -e "$root/forwarded" ]]
grep -q reason=train_active "$root/forwarderr"
! compgen -G "$root/slots/*.wait.*" >/dev/null
echo 'PASS: split prepare, lock, grant, corrupt state, FIFO, abandoned waiter, owner spoof, light path and non-preemption'

sql "UPDATE train SET status='committed';"
# A speculative producer holds the real artifact lock but is NOT a train.
# At 7 credits it can coexist with one heavy + one medium. At 4 it
# cannot admit either pool. No grace or slot leak on local pressure.
(
  export OC_HOST_HEAVY_SLOTS=3 OC_HOST_MEDIUM_SLOTS=2 OC_HOST_WAIT_TIMEOUT_SEC=0
  exec 4>"$root/prepare.lock"
  flock -xn 4
  sample 8000 2900 0.00 0.00
  attempt 0 heavy
  exec 5>"$root/slots/heavy-2.lock"
  flock -xn 5
  attempt 75 heavy
  grep -q 'reason=artifact_budget' "$root/err"
  grep -q 'release_ms=0' "$root/err"
  attempt 0 medium
  # Replay with an actual, harmless executable. The only remaining point
  # fits a medium command but NOT the timed compiler. No caller class hint.
  printf '%s\n' '#!/bin/sh' 'echo ran >>"$TEST_DIR/timed"' >"$root/tsc"
  chmod +x "$root/tsc"
  timed='time -p "$TEST_DIR/tsc" -p project.json'
  if [[ -x /usr/bin/time ]]; then
    timed='/usr/bin/time -f "%e %M" -o "$TEST_DIR/cost" "$TEST_DIR/tsc" -p project.json'
  fi
  rc=0
  SSH_ORIGINAL_COMMAND="$timed" "$gate" 4>&- 5>&- 2>"$root/err" || rc=$?
  if [[ "$rc" != 75 || -e "$root/timed" || -e "$root/cost" ]]; then
    echo "timed compiler escaped artifact budget: rc=$rc" >&2
    exit 1
  fi
  grep -q 'reason=artifact_budget' "$root/err"
  grep -q 'release_ms=0' "$root/err"
  exec 5>&-
  SSH_ORIGINAL_COMMAND="$timed" "$gate" 4>&- 2>"$root/err"
  [[ "$(<"$root/timed")" == ran ]]
  sample 8000 2900 0.00 3.00
  attempt 75 medium
  grep -q 'reason=artifact_budget' "$root/err"
  attempt 0 light
  exec 4>&-
  attempt 0 medium
  ! compgen -G "$root/slots/*.wait.*" >/dev/null
)
echo 'PASS: artifact budget is physical, bounded and not a train'
sample 8000 2900 0 0
# At normal pressure 3 heavy + 1 medium is allowed; 3+2 exceeds 7.
SSH_ORIGINAL_COMMAND="$forward" "$gate"
[[ -e "$root/forwarded" ]]
export OC_HOST_HEAVY_SLOTS=3 OC_HOST_MEDIUM_SLOTS=2 OC_HOST_WAIT_TIMEOUT_SEC=0
sample 9700 2400 0 0
exec 5>"$root/slots/heavy-1.lock" 6>"$root/slots/heavy-2.lock"
flock -n 5; flock -n 6
(
  exec 4>"$root/slots/heavy-3.lock"
  flock -n 4
  attempt 0 medium
  exec 3>"$root/slots/medium-2.lock"
  flock -n 3
  attempt 75 medium
  grep -q reason=joint_budget "$root/err"
  attempt 0 light
)
exec 5>&- 6>&-
sample 4900 2400 0 0
exec 5>"$root/slots/medium-2.lock" 6>"$root/slots/heavy-3.lock"
flock -n 5; flock -n 6
attempt 75 heavy
grep -q reason=joint_budget "$root/err"
attempt 0 medium
exec 5>&- 6>&-
# Detached survivor without an FD, above the current pool size, still counts.
sample 3900 2400 0 0
export OC_HOST_HEAVY_SLOTS=1
sleep 15 &
detached=$!
printf 'child_pid=%s\n' "$detached" > "$root/slots/heavy-3.meta"
attempt 75 medium
grep -q reason=joint_budget "$root/err"
# A downward reconfiguration must also count this survivor in its own
# pool; it must not allocate heavy-1 just because heavy-3 is out of range.
attempt 75 heavy
grep -q reason=slot_busy "$root/err"
kill "$detached"
wait "$detached" || :
attempt 0 heavy
attempt 0 medium
rm "$root/slots/heavy-3.meta"
attempt 0 medium

# A release ends with two runnable FIFO heads. Neither can sleep holding
# the selector, and under pressure the two real children must not overlap.
sql "UPDATE train SET status='building';"
export OC_HOST_WAIT_TIMEOUT_SEC=12
for pool in heavy medium; do
  OC_HOST_CLASS="$pool" POOL_TEST="$pool" SSH_ORIGINAL_COMMAND='
    mkdir "$TEST_DIR/live" || exit 37
    echo "$POOL_TEST" >>"$TEST_DIR/joint-order"
    for i in {1..160}; do
      if [[ -f "$TEST_DIR/finish-joint" ]]; then rmdir "$TEST_DIR/live"; exit 0; fi
      sleep .05
    done; exit 38' "$gate" 2>"$root/$pool.err" &
  if [[ "$pool" == heavy ]]; then hp=$!; else mp=$!; fi
done
wait_match tickets 1
wait_match compgen -G "$root/slots/medium.wait.*" >/dev/null
sql "UPDATE train SET status='committed';"
wait_match test -s "$root/joint-order"
sleep .35
[[ "$(wc -l <"$root/joint-order")" == 1 ]]
# Retry the non-blocking probe on a short scan, but not across either job.
wait_match flock -xn "$root/slots/joint.admission" true
touch "$root/finish-joint"
wait "$hp"; wait "$mp"
[[ "$(sort "$root/joint-order" | tr '\n' ' ')" == 'heavy medium ' ]]
! compgen -G "$root/slots/*.wait.*" >/dev/null
echo 'PASS: shared 7/4/2 decisions, detached peer, simultaneous release, no leaked waiters'

bash "$(dirname "$gate")/../__tests__/fixtures/selfhost-flip-capacity.sh" --budget

# OCV5-1284: one ordinary second cannot cover these two successive reservations.
# Keep one connection, job and FIFO position per caller, including non-heads.
sample 8000 2900 0 0
export OC_HOST_WAIT_TIMEOUT_SEC=1 OC_HOST_RELEASE_GRACE_SEC=8
sql "UPDATE train SET status='building';"
enqueue() {
  OC_HOST_CLASS=heavy QUEUE_KEY="$1" SSH_ORIGINAL_COMMAND='echo "$QUEUE_KEY" >>"$TEST_DIR/served"' \
    "$gate" 2>"$root/$1.err" &
  waiter=$!
}
enqueue head; a=$waiter; wait_match tickets 1
enqueue cancel; b=$waiter; wait_match tickets 2
enqueue last; c=$waiter; wait_match tickets 3
initial=("$root"/slots/heavy.wait.*)
sleep .75
sql "BEGIN; UPDATE train SET status='committed'; UPDATE lease SET status='granted'; COMMIT;"
sleep .75
[[ ! -e "$root/served" && -e "${initial[0]}" && -e "${initial[2]}" ]]
kill -HUP "$b"
rc=0; wait "$b" || rc=$?
[[ "$rc" == 129 ]]
wait_match tickets 2
attempt 0 light
flock -w 1 "$lock" true
flock -w 1 "$root/slots/heavy-1.lock" true
sql "UPDATE lease SET status='released';"
wait "$a"; wait "$c"
[[ "$(cat "$root/served")" == $'head\nlast' ]]
! compgen -G "$root/slots/*.wait.*" >/dev/null
echo 'PASS: FIFO head and follower keep their original tickets across two reservations, HUP cancels'

# A bad ledger and local pressure never buy extra time. An explicit wait limit
# remains strict without a separate opt-in; zero wait stays single-attempt.
OC_HOST_LEASE_DB_PATH="$root/bad.db" attempt 75
grep -q 'reason=release_unknown' "$root/err"
grep -q 'release_ms=0' "$root/err"
sample 2800 100 8 16
sql "UPDATE train SET status='building';"
attempt 75
grep -q 'reason=pressure' "$root/err"
grep -q 'release_ms=0' "$root/err"
sample 8000 2900 0 0
OC_HOST_WAIT_TIMEOUT_SEC=0 attempt 75
grep -q 'release_ms=0' "$root/err"
( unset OC_HOST_RELEASE_GRACE_SEC; attempt 75; grep -q 'release_ms=0' "$root/err" )
OC_HOST_RELEASE_GRACE_SEC=1 attempt 75
grep -q 'timeout=absolute' "$root/err"
grep -q 'release_ms=1000' "$root/err"
! compgen -G "$root/slots/*.wait.*" >/dev/null
echo 'PASS: unverified/local holds excluded; explicit deadlines and cumulative hard stop preserved'

# OCV5-1305: 5/7 in use. At 6/7 a heavy head cannot run; at 5/7
# either pool can claim the last opportunity, but not both. New arrivals
# must not repeatedly win just because an older head is between polls.
sample 9700 2400 0 0
export OC_HOST_HEAVY_SLOTS=3 OC_HOST_MEDIUM_SLOTS=2
export OC_HOST_WAIT_TIMEOUT_SEC=0
exec 3>"$root/slots/heavy-1.lock" 4>"$root/slots/heavy-2.lock" 5>"$root/slots/medium-1.lock"
flock -n 3; flock -n 4; flock -n 5
reserved() {
  local value=""
  read -r value 2>/dev/null < "$1" && [[ "$value" =~ ^[1-9][0-9]*$ ]]
}
for older in heavy medium; do
  younger=medium
  if [[ "$older" == medium ]]; then younger=heavy; fi
  sql "UPDATE train SET status='building';"
  OC_HOST_POLL_INTERVAL_SEC=2 OC_HOST_WAIT_TIMEOUT_SEC=12 OC_HOST_CLASS="$older" \
    SSH_ORIGINAL_COMMAND='echo served' "$gate" 3>&- 4>&- 5>&- >"$root/older" 2>"$root/older.err" &
  pid=$!
  wait_match compgen -G "$root/slots/$older.wait.*" >/dev/null
  wait_match reserved "$root/slots/$older.wait."*
  sql "UPDATE train SET status='committed';"
  sleep .04
  if [[ "$older" == heavy ]]; then
    # 6/7: the older heavy no longer fits. A medium must run immediately.
    exec 5>&- 6>"$root/slots/heavy-3.lock"; flock -n 6
    attempt 0 medium
    exec 6>&- 5>"$root/slots/medium-1.lock"; flock -n 5
  fi
  attempt 75 "$younger"
  grep -q 'reason=older_peer' "$root/err"
  grep -q 'Not started: timeout=admission release_ms=0' "$root/err"
  attempt 0 light
  wait "$pid"
  grep -qx served "$root/older"
  attempt 0 "$younger"
done
# A stopped head with an expired heartbeat cannot reserve capacity.
ghost="$root/slots/heavy.wait.0000000000000001-g-111-222"
exec 6>"$ghost"; flock -n 6
printf '0\n1 2 3\n' >&6
attempt 0 medium
exec 6>&-; rm "$ghost"
! compgen -G "$root/slots/*.wait.*" >/dev/null
exec 3>&- 4>&- 5>&-
echo 'PASS: oldest runnable peer keeps the last weighted opening in both directions'

# OCV5-1315. All executable probes use an absolute private fake: never walk
# the host's real volumes or talk to a Docker socket, even on a regression.
fake="$root/docker"
cat >"$fake" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >>"$TEST_DIR/docker.calls"
EOF
chmod 700 "$fake"
for cmd in 'docker system df' 'set -e; df -h /; docker system df --format "{{.Size}}"' \
  'timeout 10 docker -c default system df -v' 'docker ps -as' 'docker container list --size' \
  'docker container inspect --size abc' 'docker buildx du' 'echo "$(docker system df)"'; do
  [[ "$("$gate" --classify "$cmd")" == heavy ]]
done
for cmd in 'df -h /' 'docker ps --format "{{.Size}}"' 'docker ps --size=false' \
  'docker container inspect abc' 'docker system df --help' 'echo "docker system df"'; do
  [[ "$("$gate" --classify "$cmd")" == light ]]
done
inventory() {
  local rc=0
  OC_HOST_CLASS=light OC_HOST_WAIT_TIMEOUT_SEC=30 SSH_ORIGINAL_COMMAND="$2" \
    "$gate" 3>&- 4>&- 5>&- 6>&- >"$root/scan.out" 2>"$root/scan.err" || rc=$?
  [[ "$rc" == "$1" ]] || { cat "$root/scan.err"; echo "inventory rc=$rc, expected $1"; exit 1; }
  if [[ "$rc" == 75 ]]; then grep -q 'Not started: Docker full inventory' "$root/scan.err"; fi
}
scan="set -e; $fake system df --format '{{.Type}} {{.Size}} {{.Reclaimable}}'"
sql "UPDATE train SET status='building';"
inventory 75 "$scan"
grep -q reason=train_active "$root/scan.err"
inventory 0 "$fake ps"
inventory 0 "$fake inspect abc"
sql "UPDATE train SET status='committed';"
sample 8000 2200 0 4
inventory 75 "bash -c '$fake system df'"
sample 9700 2400 0 0
exec 5>"$root/slots/medium-1.lock"; flock -n 5
inventory 75 "tsc --version; $fake system df"
grep -q reason=inventory_busy "$root/scan.err"
exec 5>&-
peer="$root/slots/medium.wait.0000000000000001-g-123-456"
exec 6>"$peer"; flock -n 6; printf '0\n' >&6
inventory 75 "$scan"
exec 6>&-; rm "$peer"
[[ ! -e "$root/slots/docker-df.last" ]]
[[ "$(cat "$root/docker.calls")" == $'ps\ninspect abc' ]]
inventory 0 "$scan"
inventory 75 "$scan"
grep -q reason=inventory_cooldown "$root/scan.err"
[[ "$(wc -l <"$root/docker.calls")" == 3 ]]
grep -qxF 'system df --format {{.Type}} {{.Size}} {{.Reclaimable}}' "$root/docker.calls"
! compgen -G "$root/slots/*.wait.*" >/dev/null
attempt 0 heavy
echo 'PASS: full Docker inventory yields to releases, pressure, work and waiters; cooldown and lightweight probes'
