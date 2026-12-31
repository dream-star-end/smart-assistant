#!/usr/bin/env bash
# Hermetic admission + actual joint restart path. No service may be touched.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
t="$(mktemp -d)"
trap 'rm -rf -- "$t"' EXIT
V5_SKIP_PROC_ROOT="$t/proc"
V5_ENV="$t/env"
V5_REMOTE_RELAY_STATE_FILE="$t/relay"
V5_REMOTE_RELAY_ACTIVE_SOCK="$t/current"
V5_REMOTE_RELAY_SOCK_PREFIX="$t/remote-relay"
V5_DUAL_SLOT_RECOVERY_LOCK="$t/recovery"
MASTER_LIVE_LINK="$t/live"
source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
SELFHOST_SPLIT_PREPARED=1 LEASE_TRAIN_ACTIVE=1 LEASE_CAPACITY_OWNER=worker:42 CUTOVER_JOINT=1
BUILT_MASTER_RELEASE="$t/target" CUTOVER_REL="$t/target"
RUNTIME_IMAGE=test:latest
RUNTIME_IMAGE_ID="sha256:$(printf 'a%.0s' {1..64})"
mkdir -p "$t/target/deploy/v5-selfhost" "$t/running" "$t/proc/11" "$t/proc/22"
ln -s "$t/target" "$MASTER_LIVE_LINK"
ln -s "$t/running" "$t/proc/11/cwd"
ln -s "$t/running" "$t/proc/22/cwd"
eg=openclaude-v5-selfhost-egress@A.service
rr=openclaude-v5-selfhost-remote-relay@A.service
touch "$t/target/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket" "$t"/remote-relay-{A,B}.sock
ln -s "$t/remote-relay-A.sock" "$V5_REMOTE_RELAY_ACTIVE_SOCK"
echo '{"activeSlot":"A","migrated":true,"instanceId":"accepting"}' >"$V5_REMOTE_RELAY_STATE_FILE"
for name in egress remote-relay; do
  echo UnsetEnvironment=OC_PLATFORM_BUNDLE > "$t/target/deploy/v5-selfhost/openclaude-v5-selfhost-$name@.service"
  printf '%064d\n' 9 >"$t/running/.$name-hash"
  cp "$t/running/.$name-hash" "$t/target/"
done
env_fixture() {
  printf 'OC_RUNTIME_IMAGE=%s\nOC_RUNTIME_IMAGE_ID=%s\nOC_RUNTIME_RELEASE=/var/lib/openclaude-v5-selfhost/runtime-releases/rel-%s\nOC_PLATFORM_BUNDLE=/var/lib/openclaude-v5-selfhost/platform/bundles/%s\nOTHER=private\n' \
    "$RUNTIME_IMAGE" "$RUNTIME_IMAGE_ID" "$1" "$1" > "$V5_ENV"
}
env_fixture 123456789abc
iid="$(printf 'b%.0s' {1..32})"
printf 'INVOCATION_ID=%s\0' "$iid" > "$t/proc/11/environ"
cp "$t/proc/11/environ" "$t/proc/22/environ"
systemctl() {
  local u="$2" s
  if [[ "$1 $2" == 'show -p' ]]; then
    case "$3" in
      UnsetEnvironment) echo OC_PLATFORM_BUNDLE ;;
      MainPID) if [[ "$5" == "$eg" ]]; then echo 11; else echo 22; fi ;;
      InvocationID) echo "$iid" ;;
      *) exit 1 ;;
    esac
    return
  fi
  case "$u" in
    *egress@A.*|*remote-relay@A.service) s=active ;;
    *egress@B.service) s=deactivating ;;
    *egress@B.socket) s="${listener:-inactive}" ;;
    *remote-relay@B.service) s=active ;;
    *egress.service) s=inactive ;;
    *) echo "unexpected unit" >>"$t/unexpected"; return 1 ;;
  esac
  case "$1" in
    show) printf 'LoadState=loaded\nActiveState=%s\nJob=\n' "$s" ;;
    is-active) echo "$s"; [[ "$s" == active ]] || return 3 ;;
    *) echo "mutation" >>"$t/unexpected"; return 1 ;;
  esac
}
curl() {
  local answer=A
  if [[ "${!#}" == */egress-health ]]; then answer="${shared:-A}"; fi
  printf '{"ok":true,"role":"egress","slot":"%s","listenMode":"sd_activation","responseDrain":"selfhost-v1","naturalDrain":%s,"inflight":%s}\n' \
    "$answer" "${natural:-true}" "${streams:-1}"
}
remote_relay_http() {
  [[ "$2 $3" == 'GET /healthz' ]] || { echo mutation >>"$t/unexpected"; return 1; }
  if [[ "$1" == "$V5_REMOTE_RELAY_ACTIVE_SOCK" ]]; then
    printf '200\n{"ok":true,"slot":"A","role":"remote-relay","accepting":true,"remoteRuntimeReady":true,"instanceId":"accepting"}\n'
  else
    printf '200\n{"ok":true,"slot":"B","role":"remote-relay","accepting":%s,"instanceId":"retiring","draining":true,"activeRelayCount":4}\n' "${bad_accept:-false}"
  fi
}
cutover_clog() { :; }
remote_relay_log() { :; }
selfhost_capacity_journal() { return "${journal:-0}"; }
remote_relay_old_master_reports_external() { return 0; }
selfhost_master_dual_slot_active() { return 0; }
remote_relay_probe_old_master_mode() { echo external; }
selfhost_master_restart_or_flip() { echo master >>"$t/actions"; }
egress_slot_flip() { echo egress >>"$t/unexpected"; return 1; }
remote_relay_slot_flip() { echo relay >>"$t/unexpected"; return 1; }
expect() {
  local rc=0 want="$1"; shift
  "$@" || rc=$?
  if [[ "$rc" != "$want" ]]; then echo "wanted $want, got $rc: $*" >&2; exit 1; fi
}
expect 75 selfhost_flip_capacity check-journal
(
  systemctl() {
    local state=active
    [[ "$2" != *egress@B.* ]] || state=inactive
    printf 'LoadState=loaded\nActiveState=%s\nJob=\n' "$state"
  }
  natural=false streams=2 expect 75 selfhost_capacity_egress
  natural=false streams=null expect 79 selfhost_capacity_egress
  natural=false streams=0 expect 0 selfhost_capacity_egress
  natural=true streams=2 expect 0 selfhost_capacity_egress
)
for unit in "$eg" "$rr"; do
  v5_relay_env_proof record "$unit" "$(v5_relay_env_stamp "$unit")"
done
! grep -q private "$t"/relay*env-proof
env_fixture 23456789abcd
# Same inputs: even two draining peers don't hold an unrelated release.
expect 0 selfhost_flip_capacity check-journal
expect 0 selfhost_flip_egress_relay_and_master
[[ "$(cat "$t/actions")" == master && ! -e "$t/unexpected" ]]
# Every other veto, including journal settlement, remains in force.
journal=81 expect 81 selfhost_flip_capacity check-journal
shared=B expect 75 selfhost_flip_capacity
bad_accept=true expect 79 selfhost_flip_capacity
listener=active expect 79 selfhost_flip_capacity
RUNTIME_IMAGE=other expect 75 selfhost_flip_capacity
OC_V5_FORCE_RESTART_RELAY=1 expect 75 selfhost_flip_capacity
OC_V5_FORCE_RESTART_EGRESS=1 expect 75 selfhost_flip_capacity
CUTOVER_ROLLBACK=1 expect 75 selfhost_flip_capacity
SELFHOST_SPLIT_PREPARED=0 expect 75 selfhost_flip_capacity
RELEASE_POLICY_MODE=user-impact-only expect 75 selfhost_flip_capacity
iid=cccccccccccccccccccccccccccccccc expect 75 selfhost_flip_capacity
printf '%064d\n' 8 > "$t/target/.remote-relay-hash"
expect 75 selfhost_flip_capacity
cp "$t/running/.remote-relay-hash" "$t/target/"
printf '%064d\n' 8 > "$t/target/.egress-hash"
expect 75 selfhost_flip_capacity
cp "$t/running/.egress-hash" "$t/target/"
# A proof lost after the precheck cannot fall back to taking a busy slot.
echo 'DRIFT=1' >>"$V5_ENV"
expect 75 selfhost_flip_capacity
expect 79 selfhost_flip_egress_relay_and_master
[[ "$(cat "$t/actions")" == master && ! -e "$t/unexpected" ]]
(
  source "$SCRIPT_DIR/lib/deploy-selfhost/02-egress-and-runtime-bg.sh"
  V5_EGRESS_SLOT_SERVICE_TPL=openclaude-v5-selfhost-egress@.service
  V5_EGRESS_SLOT_SOCKET_TPL=openclaude-v5-selfhost-egress@.socket
  V5_EGRESS_UNIT=openclaude-v5-selfhost-egress.service
  sysctl() { echo 1; }
  tail() { :; }
  egress_wait_slot_ready() { return 1; }
  systemctl() {
    if [[ "$1" == is-active ]]; then
      if [[ "$2" == "$eg" || ( "$2" == *@B.service && "${both:-0}" == 1 ) ]]; then
        echo active
      else
        echo inactive; return 3
      fi
    elif [[ "$1" == show ]]; then return 1
    else echo "$*" >>"$t/startup"; fi
  }
  both=1 expect 79 egress_slot_flip
  [[ ! -e "$t/startup" ]]
  expect 1 egress_slot_flip
  diff -u - "$t/startup" <<'EXPECTED'
start openclaude-v5-selfhost-egress@B.socket
start openclaude-v5-selfhost-egress@B.service
stop --job-mode=ignore-dependencies openclaude-v5-selfhost-egress@B.socket
stop --no-block openclaude-v5-selfhost-egress@B.service
EXPECTED
)
echo 'PASS: unchanged master-only cutover during two independent drains; changed inputs and races fail closed'
