#!/usr/bin/env bash
# OCV5-1380: the post-boot relay is repaired only by the double-locked worker.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
t="$(mktemp -d)"
trap 'rm -r -- "$t"' EXIT
export V5_REMOTE_RELAY_SOCK_PREFIX="$t/remote-relay"
V5_REMOTE_RELAY_ACTIVE_SOCK="$t/active.sock"
export V5_REMOTE_RELAY_STATE_FILE="$t/state"
export V5_DUAL_SLOT_RECOVERY_LOCK="$t/recovery"
MASTER_LIVE_LINK="$t/live"
WORKER_LOCK="$t/worker.lock"
LEASE_DEPLOY_LOCK="$t/deploy.lock"
export DRY=0
unset OC_SELFHOST_REMOTE_RELAY_HTTP_CMD
source "$SCRIPT_DIR/v5-selfhost-remote-relay-lib.sh"
source "$SCRIPT_DIR/lib/v5-selfhost-flip-capacity.sh"
mkdir -p "$MASTER_LIVE_LINK/deploy/v5-selfhost"
touch "$MASTER_LIVE_LINK/deploy/v5-selfhost/$V5_REMOTE_RELAY_SLOT_TPL"
cd "$MASTER_LIVE_LINK"
owner_pid=$$
now=22222222222222222222222222222222
epoch=$(( $(date +%s) + 60 ))
remote_relay_boot_epoch() { echo "$epoch"; }
remote_relay_read_egress_secret() { echo test; }
python3 - "$t/remote-relay-B.sock" <<'PY'
import socket, sys
with socket.socket(socket.AF_UNIX) as sock:
    sock.bind(sys.argv[1])
PY
ln -s remote-relay-B.sock "$V5_REMOTE_RELAY_ACTIVE_SOCK"
echo '{"version":1,"migrated":true,"activeSlot":"B","instanceId":"11111111111111111111111111111111","switchedAt":"2026-01-01T00:00:00Z"}' >"$t/state"
initial="$(sha256sum "$t/state")"
systemctl() {
  [[ "$1" == show ]] || { echo unexpected >>"$t/bad"; return 1; }
  printf 'Id=%s\nLoadState=loaded\nJob=%s\n' "$2" "${JOB:-}"
  case "$2" in
    *@B.service) printf 'ActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=%s\nInvocationID=%s\n' "$owner_pid" "${INV:-$now}" ;;
    *@A.service) printf 'ActiveState=%s\nSubState=dead\nUnitFileState=%s\nMainPID=0\nInvocationID=\n' "${PEER:-inactive}" "${ENABLED:-disabled}" ;;
    *) return 1 ;;
  esac
}
remote_relay_http() {
  [[ "$2 $3" == 'GET /healthz' ]] || { echo unexpected >>"$t/bad"; return 1; }
  local id="$now"
  [[ "$1" == "$V5_REMOTE_RELAY_ACTIVE_SOCK" ]] || id="${DIRECT:-$now}"
  printf '200\n{"ok":true,"slot":"B","role":"remote-relay","runtimeState":"ready","remoteRuntimeReady":true,"accepting":true,"draining":%s,"instanceId":"%s","pid":%s}\n' "${DRAIN:-false}" "$id" "${PID_HEALTH:-$owner_pid}"
}
denied() {
  local rc=0
  remote_relay_reconcile_boot_identity || rc=$?
  [[ "$rc" == 79 && "$(sha256sum "$V5_REMOTE_RELAY_STATE_FILE")" == "$initial" ]] || { echo "unsafe repair: $*" >&2; exit 1; }
}
exec 212>"$WORKER_LOCK" 8>"$LEASE_DEPLOY_LOCK"
denied unlocked
flock -n 212
denied missing-deploy-flock
flock -n 8
rc=0
selfhost_capacity_relay || rc=$?
[[ "$rc" == 79 && "$(sha256sum "$V5_REMOTE_RELAY_STATE_FILE")" == "$initial" ]]
epoch=1 denied same-boot
(
  jq --arg boot "$(< /proc/sys/kernel/random/boot_id)" '.bootId=$boot' "$t/state" >"$t/current"
  initial="$(sha256sum "$t/current")"
  V5_REMOTE_RELAY_STATE_FILE="$t/current"
  denied current-boot-id
)
DRY=1 denied dry
touch "$t/recovery"
denied recovery-lock
rm "$t/recovery"
PEER=active denied both-active
ENABLED=enabled denied both-enabled
JOB=restart denied pending-job
INV=33333333333333333333333333333333 denied systemd-disagreement
DIRECT=11111111111111111111111111111111 denied socket-disagreement
PID_HEALTH=0 denied stale-pid
DRAIN=true denied draining
# An identical rewrite between proof and rename still changes inode identity.
(
  remote_relay_fsync_path() { cp "$t/state" "$t/race"; mv -Tf "$t/race" "$t/state"; }
  denied competing-writer
)
remote_relay_reconcile_boot_identity
selfhost_capacity_relay
jq -e --arg i "$now" --arg boot "$(< /proc/sys/kernel/random/boot_id)" \
  '.activeSlot=="B" and .instanceId==$i and .bootId==$boot' "$t/state" >/dev/null
[[ ! -e "$t/bad" && "$(readlink "$t/active.sock")" == remote-relay-B.sock ]]
echo 'relay: preboot identity reconciled under both locks; drift, races and ambiguous topology rejected'
