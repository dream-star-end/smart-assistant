#!/usr/bin/env bash
# From a reviewed source checkout on the personal host:
#   scripts/with-production-mutation-lease.sh bash scripts/v5-commercial-remote-stage.sh \
#     "$manifest" "$verified_host_fp" "$commercial_key_id" [--apply]
# First pin the node key independently, provision an additional restricted master
# with its own commercial key and verify both V4 guards. Never re-use a personal
# private key. Inspect the dry-run SKIPs before explicitly requesting --apply.
# Then use v5-remote-driver-commission.ts policy-set (commercial owner, budget +
# --allowed-model for EACH driver), cutover --wait, profile-status one at a time.
# Only verified eligible offers can activate; check visibility and non-admin denial.
set -euo pipefail
[[ $# == 3 || ( $# == 4 && "$4" == --apply ) ]] || { echo 'need manifest host_fp key_id [--apply]' >&2; exit 2; }
[[ ${OC_V5_MANUAL_LEASE_NONCE:-} =~ ^[0-9a-f]{32}$ &&
   ${OC_V5_MUTATION_ADMISSION_NONCE:-} == "$OC_V5_MANUAL_LEASE_NONCE" &&
   ${OC_V5_MANUAL_LEASE_PROOF:-} == /run/openclaude-v5/production-mutation.lock.manual-holder ]] ||
  { echo 'official production mutation lease required' >&2; exit 2; }
[[ -f "$1" && ! -L "$1" && -s "$1" && $(stat -c %s "$1") -le 32768 &&
   "$2" =~ ^SHA256:[A-Za-z0-9+/]{43}=?$ && "$3" =~ ^oc-rpool-prod-[a-z0-9-]{1,32}$ ]]
mode=dry-run
if [[ ${4:-} == --apply ]]; then mode=STAGE; fi
sql="$(dirname "$0")/v5-commercial-remote-stage.sql"
[[ -s "$sql" ]]
# Do not put the lease nonce, manifest or a DSN in an ssh command line.
{
  printf 'nonce=%q\npin=%q\nkey=%q\nmode=%q\n' "$OC_V5_MANUAL_LEASE_NONCE" "$2" "$3" "$mode"
  printf 'encoded=%q\n' "$(base64 -w0 < "$1")"
  cat <<'REMOTE'
set -euo pipefail
[[ $EUID == 0 && $(hostname) =~ ^(ser135234097086|kl-mirror)$ ]]
lock=/run/openclaude-v5/production-mutation.lock
releases=/opt/openclaude/openclaude-v5-releases
fence() {
  [[ $(<"$lock.manual-holder") == "$nonce" && $(<"$lock.admission-nonce") == "$nonce" ]]
  [[ ! -e $releases/.mutation-lane-inflight && ! -e $releases/.manual-recovery-required ]]
  # v5-mutation-admission.sh writes this receipt under the actual exclusive flock.
  [[ $(jq -er '.nonce' "$lock.admission-nonce.db") == "$nonce" ]]
  jq -e '.database == "openclaude_commercial"
    and .inRecovery == false and .expiresAt > (now + 10)' "$lock.admission-nonce.db" >/dev/null
  local pid
  pid=$(jq -er '.holderPid' "$lock.admission-nonce.db")
  [[ $pid =~ ^[1-9][0-9]*$ && /proc/$pid/fd/9 -ef "$lock" ]]
  grep -Eq '^lock:.*FLOCK[[:space:]]+ADVISORY[[:space:]]+WRITE' "/proc/$pid/fdinfo/9"
}
fence
cluster=$(jq -er '.clusterId' "$lock.admission-nonce.db")
manifest=$(printf '%s' "$encoded" | base64 -d)
node=$(jq -er '.node.ssh_host' <<<"$manifest")
[[ $node =~ ^[0-9.]+$ ]]
if [[ $mode == STAGE ]]; then
  dir="/etc/openclaude/remote-pool-keys/$key-exec"
  [[ ! -L $dir && $(stat -c %u:%a "$dir") == 0:700 ]]
  for driver in codex antigravity; do
    file="$dir/v4_${driver}_id_ed25519"
    [[ -s $file && ! -L $file && $(stat -c %u:%a:%h "$file") == 0:600:1 ]]
  done
  [[ -s $dir/known_hosts && ! -L $dir/known_hosts && $(stat -c %u:%a:%h "$dir/known_hosts") =~ ^0:6(00|44):1$ ]]
  [[ $(awk 'NF && $1 !~ /^#/ {print $1}' "$dir/known_hosts") == "$node" ]]
  [[ $(ssh-keygen -lf "$dir/known_hosts" -E sha256 | awk '{print $2}') == "$pin" ]]
fi
# Keep SQL stdin open until PG confirms that all writes, constraints and audit
# succeeded. Revalidate the same holder before delivering the sole commit token.
coproc DB {
  exec runuser -u postgres -- env -i PATH=/usr/bin:/bin LC_ALL=C.UTF-8 \
    stdbuf -oL psql -XqAtw -h /var/run/postgresql -p 5432 -d openclaude_commercial \
    -v ON_ERROR_STOP=1 -v cluster_id="$cluster" -v manifest="$manifest" \
    -v key_id="$key" -v host_fp="$pin" -v apply="$mode" -f -
}
dbpid=$DB_PID
exec 3>&"${DB[1]}" 4<&"${DB[0]}"
cat >&3 <<'STAGE_SQL'
REMOTE
  cat "$sql"
  cat <<'REMOTE'
STAGE_SQL
expected=DRY_RUN_ROLLED_BACK
if [[ $mode == STAGE ]]; then expected=STAGED_PENDING_LEASE_RECHECK; fi
while IFS= read -rt 30 line <&4; do
  if [[ $line == "$expected" ]]; then
    if [[ $mode == STAGE ]]; then
      fence
      printf 'COMMIT;\n' >&3
    fi
    printf '\\q\n' >&3
    wait "$dbpid"
    echo "commercial remote pool: $mode complete"
    exit 0
  fi
  printf '%s\n' "$line"
done
echo 'staging aborted; inspect DB state before retrying' >&2
exit 1
REMOTE
} | ssh -T -o BatchMode=yes kl-mirror 'bash -se'
