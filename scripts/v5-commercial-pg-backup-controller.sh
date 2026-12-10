#!/usr/bin/env bash
# Runs on v5-dev. The existing official lease owns the entire foreground remote job.
# Exit codes:
#   0   backup succeeded
#   2   usage error
#   75  verified busy/high-load skip before touching backup state (SuccessExitStatus=75)
#   1+  infrastructure/queue/JSON/lease/SSH/remote backup failure (alerts via OnFailure)
set -euo pipefail
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SELF="$SELF_DIR/$(basename "${BASH_SOURCE[0]}")"
LEASE="${V5CB_CONTROLLER_LEASE:-$SELF_DIR/with-production-mutation-lease.sh}"
SSH="${V5CB_CONTROLLER_SSH:-ssh}"
HOST="${V5CB_CONTROLLER_HOST:-kl-mirror}"
REMOTE="${V5CB_CONTROLLER_REMOTE:-/opt/openclaude/pg-r2-backup/current/scripts/v5-commercial-pg-backup.sh}"
SSH_ALIVE_MAX="${V5CB_SSH_ALIVE_MAX:-6}"
CONTROLLER_STATUS="${V5CB_CONTROLLER_STATUS:-}"
EXIT_BUSY_SKIP=75

record_and_exit() {
  local rc="$1" result="$2" code="$3" msg="$4" payload
  payload=$(python3 -c 'import datetime,json,sys; print(json.dumps({"schemaVersion":1,"result":sys.argv[1],"reasonCode":sys.argv[2],"reason":sys.argv[3],"exitCode":int(sys.argv[4]),"at":datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}, sort_keys=True))' "$result" "$code" "$msg" "$rc")
  echo "$msg" >&2
  echo "$payload" >&2
  if [[ -n "$CONTROLLER_STATUS" ]]; then
    mkdir -p "$(dirname -- "$CONTROLLER_STATUS")" 2>/dev/null || true
    printf '%s\n' "$payload" >"$CONTROLLER_STATUS" 2>/dev/null || true
  fi
  exit "$rc"
}

skip_busy_with_reason() {
  record_and_exit "$EXIT_BUSY_SKIP" "skipped" "$1" "$2"
}

fail_with_reason() {
  record_and_exit 1 "failed" "$1" "$2"
}

case "${1:-run}" in
  run)
    queue=$("${V5CB_CONTROLLER_QUEUE:-/opt/openclaude/openclaude-v5-aurora/scripts/v5-release-queue.sh}" status --json) \
      || fail_with_reason "release_queue_unreadable" "commercial release queue unreadable"
    qrc=0
    python3 -c '
import json, sys
try:
    rows = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if not isinstance(rows, list):
    sys.exit(1)
busy = False
for r in rows:
    if not isinstance(r, dict) or not isinstance(r.get("status"), str):
        sys.exit(1)
    if r["status"] in ("active", "queued"):
        busy = True
sys.exit(75 if busy else 0)
' <<<"$queue" || qrc=$?
    if (( qrc == EXIT_BUSY_SKIP )); then
      skip_busy_with_reason "release_queue_busy" "commercial release queue busy"
    elif (( qrc != 0 )); then
      fail_with_reason "release_queue_malformed" "commercial release queue JSON malformed"
    fi

    loadavg_path="${V5CB_CONTROLLER_LOADAVG:-/proc/loadavg}"
    [[ -r "$loadavg_path" ]] || fail_with_reason "host_load_unreadable" "cannot read $loadavg_path"
    lrc=0
    awk '
      NR == 1 && $1 ~ /^[0-9]+(\.[0-9]+)?$/ { exit ($1 < 6 ? 0 : 75) }
      { exit 1 }
      END { if (NR == 0) exit 1 }
    ' "$loadavg_path" || lrc=$?
    if (( lrc == EXIT_BUSY_SKIP )); then
      skip_busy_with_reason "host_load_high" "v5-dev load >= 6"
    elif (( lrc != 0 )); then
      fail_with_reason "host_load_unreadable" "malformed loadavg in $loadavg_path"
    fi

    free=$(df -PB1 / | awk 'NR==2 {print $4}') || free=""
    [[ "$free" =~ ^[0-9]+$ ]] \
      || fail_with_reason "host_disk_unreadable" "cannot read v5-dev root filesystem free bytes"
    (( free >= 8589934592 )) \
      || fail_with_reason "host_disk_low" "v5-dev disk below 8 GiB"

    exec "$LEASE" "$SELF" __leased
    ;;
  __leased)
    [[ "${OC_V5_MANUAL_LEASE_NONCE:-}" =~ ^[0-9a-f]{32}$ ]] \
      || fail_with_reason "lease_nonce_missing" "official lease nonce missing"
    # Construct this only inside the wrapped child. The wrapper logs fixed argv, never proof values.
    printf -v command 'exec nice -n 15 ionice -c 3 env OC_V5_MANUAL_LEASE_NONCE=%q bash %q run' "$OC_V5_MANUAL_LEASE_NONCE" "$REMOTE"
    exec "$SSH" -tt -o BatchMode=yes -o ConnectTimeout=15 -o LogLevel=ERROR -o ServerAliveInterval=15 -o "ServerAliveCountMax=$SSH_ALIVE_MAX" "$HOST" "$command" </dev/null
    ;;
  *) echo 'usage: v5-commercial-pg-backup-controller.sh run' >&2; exit 2 ;;
esac
