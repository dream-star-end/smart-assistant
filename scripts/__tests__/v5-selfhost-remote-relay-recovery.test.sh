#!/usr/bin/env bash
# OCV5-1330: private on-disk state across processes, including an error after rename.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# == 0 ]]; then
  root="$(mktemp -d)"
  trap 'rm -rf -- "$root"' EXIT
  for mode in restore state link identity no-old write-lock both-locks wrong-path single missing empty unknown old-id no-link skip; do
    dir="$root/$mode"; mkdir "$dir"
    bash "$0" "$dir" "$mode" forward
    bash "$0" "$dir" "$mode" restart
    echo "ok - $mode"
  done
  exit 0
fi
dir="$1" mode="$2" step="$3"
export OC_SELFHOST_DUAL_SLOT_RECOVERY_LOCK="$dir/lock"
export V5_REMOTE_RELAY_STATE_FILE="$dir/state" V5_REMOTE_RELAY_SOCK_PREFIX="$dir/remote-relay"
export V5_REMOTE_RELAY_ACTIVE_SOCK="$dir/active" V5_REMOTE_RELAY_LOG="$dir/log"
source scripts/v5-selfhost-dual-slot-lib.sh
remote_relay_live_release_has_unit() { return 0; }
v5_relay_env_stamp() { return 1; }
systemctl() {
  local slot="${2#*@}"; slot="${slot%.service}"
  case "$1" in
    is-active)
      [[ "$mode" != unknown ]] || return 1
      if [[ -f "$dir/$slot" ]]; then echo active; else echo inactive; return 3; fi ;;
    start) touch "$dir/$slot" ;;
    is-enabled) echo enabled ;;
    enable) : ;;
    disable|stop) echo "$1:$slot" >>"$dir/actions"; if [[ "$1" == stop ]]; then rm "$dir/$slot"; fi ;;
    *) return 1 ;;
  esac
}
remote_relay_probe_health() {
  if [[ "$1" == "$V5_REMOTE_RELAY_ACTIVE_SOCK" ]]; then
    if [[ "$2" == B && "$step" == forward && "$mode" != state ]]; then return 1; fi
    if [[ "$mode" == no-old && "$step" == forward ]]; then return 1; fi
    if [[ "$mode" == identity || ( "$mode" == *lock* && "$step" == forward ) ]]; then echo changed; return; fi
  fi
  echo "id-$2"
}
mv() {
  if [[ "$mode" == link && "$*" == *relay.rb.* ]]; then return 1; fi
  if [[ "$mode" == state && "$*" == *state.rb.* ]]; then return 1; fi
  command mv "$@" || return 1
  if [[ "$mode" == state && "${!#}" == "$dir/state" && -f "$dir/B" ]]; then return 1; fi
}
if [[ "$mode" == *lock* ]]; then
  selfhost_write_json_atomic() { return 1; }
  if [[ "$mode" == both-locks ]]; then
    remote_relay_fsync_path() { [[ "$1" != *recovery* ]]; }
  fi
fi
if [[ "$step" == forward ]]; then
  case "$mode" in
    empty|unknown|no-old) ;;
    *)
      touch "$dir/A"; remote_relay_atomic_switch_symlink A
      remote_relay_write_state_atomic A id-A ;;
  esac
  case "$mode" in
    single) remote_relay_atomic_switch_symlink B; exit 0 ;;
    missing) rm "$dir/state"; exit 0 ;;
    old-id) remote_relay_write_state_atomic A old-process; exit 0 ;;
    no-link) rm "$dir/active"; exit 0 ;;
    skip) remote_relay_write_state_atomic B id-B; exit 0 ;;
    wrong-path) ln -sfn "$dir/foreign/remote-relay-A.sock" "$dir/active"; exit 0 ;;
    empty|unknown) exit 0 ;;
  esac
else
  # A fresh interpreter has neither the forward flags nor a cached health proof.
  CUTOVER_COMPENSATING=1
  if [[ "$mode" == single ]]; then touch "$dir/B"; rm "$dir/A"; fi
fi
rc=0
if [[ "$mode" == skip ]]; then
  v5_selfhost_should_skip_egress_flip() { return 0; }
  v5_selfhost_should_skip_remote_relay_flip() { return 0; }
  selfhost_master_dual_slot_active() { return 1; }
  selfhost_master_restart_or_flip() { echo master >>"$dir/actions"; }
  selfhost_flip_egress_relay_and_master || rc=$?
else
  remote_relay_slot_flip || rc=$?
fi
echo "$mode $step rc=$rc"
if [[ "$mode" == restore ]]; then
  [[ "$step:$rc" == forward:1 || "$step:$rc" == restart:0 ]]
  [[ "$(cat "$dir/actions")" == $'disable:B\nstop:B' && ! -e "$dir/lock" ]]
  [[ "$(readlink "$dir/active")" == remote-relay-A.sock && -f "$dir/A" ]]
  exit 0
fi
if [[ "$mode" == empty ]]; then [[ $rc == 0 && ! -e "$dir/actions" ]]; exit 0; fi
[[ $rc == 79 && ! -e "$dir/actions" ]]
case "$mode" in
  write-lock|both-locks)
    [[ ! -f "$dir/lock" && -s "$dir/state.recovery_required" && -f "$dir/B" ]]
    if [[ "$step" == forward ]]; then
      retry=0; CUTOVER_COMPENSATING=1 remote_relay_slot_flip || retry=$?
      [[ $retry == 79 && ! -e "$dir/actions" ]]
    fi ;;
  *) jq -e '.reason|startswith("remote_relay_")' "$dir/lock" >/dev/null ;;
esac
case "$mode" in
  state) [[ "$(jq -r .activeSlot "$dir/state")" == B && -f "$dir/B" ]] ;;
  link) [[ "$(readlink "$dir/active")" == remote-relay-B.sock && -f "$dir/B" ]] ;;
  no-old) [[ -f "$dir/A" && "$(readlink "$dir/active")" == remote-relay-A.sock ]] ;;
esac
