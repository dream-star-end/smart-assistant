# Ordinary commercial deployment must fence new admissions with an owner+TTL lease on the
# active slot's private control port, renew while taking two idle snapshots, and keep the
# fence held until new service takeover finishes (releasing only its own ownerId on abort).
commercial_cutover_fence_ttl_ms() {
  local ttl="${OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS:-90000}"
  if [[ "$ttl" =~ ^[1-9][0-9]*$ ]] && (( ttl >= 1000 && ttl <= 300000 )); then
    printf '%s\n' "$ttl"
  else
    printf '90000\n'
  fi
}

commercial_cutover_resolve_owner_id() {
  local slot="${1:-${ACTIVE_SLOT:-A}}" owner="${CUTOVER_FENCE_OWNER_ID:-}"
  if [[ -z "$owner" ]]; then
    if declare -F cutover_fence_owner_id >/dev/null 2>&1; then
      owner="$(cutover_fence_owner_id)"
    else
      owner="ordinary-${MUTATION_DEPLOY_ID:-$$}:slot-${slot}"
      owner="$(printf '%s' "$owner" | tr -cd 'A-Za-z0-9._:@/-')"
      owner="${owner:0:128}"
    fi
  fi
  printf '%s\n' "$owner"
}

commercial_release_owned_cutover_fence() { # [slot] [owner_id]
  local slot="${1:-${CUTOVER_FENCED_SLOT:-${ACTIVE_SLOT:-A}}}"
  local owner_id="${2:-${CUTOVER_FENCE_OWNER_ID:-}}"
  if [[ "${DRY:-0}" == 1 ]]; then
    CUTOVER_FENCED_SLOT=""
    CUTOVER_FENCE_OWNER_ID=""
    CUTOVER_FENCE_EPOCH=""
    return 0
  fi
  [[ -n "$slot" && -n "$owner_id" ]] || return 0
  if declare -F unfence_cutover_slot_if_needed >/dev/null 2>&1; then
    unfence_cutover_slot_if_needed "$slot" "$owner_id" 0 || true
  else
    ssh "$KL_HOST" bash -s -- "$BUILT_RELEASE" "$V5_ENV" "$slot" "$owner_id" <<'REMOTE' >/dev/null 2>&1 || true
set -Eeuo pipefail
cd "$1"
set -a
. "$2"
set +a
timeout 15 node --import tsx scripts/lib/commercialCutoverIdle.ts --release-owned-fence "$3" "$4"
REMOTE
    CUTOVER_FENCED_SLOT=""
    CUTOVER_FENCE_OWNER_ID=""
  fi
  CUTOVER_FENCE_EPOCH=""
}

commercial_verify_and_renew_cutover_fence() { # [slot] [owner_id] [expected_epoch]
  if [[ "${DRY:-0}" == 1 ]]; then
    echo '  [dry-run] commercial cutover: verify unbroken ownerId+epoch+TTL fence and zero non-survivable in-flight before flip'
    return 0
  fi
  local slot="${1:-${CUTOVER_FENCED_SLOT:-${ACTIVE_SLOT:-A}}}"
  local owner_id="${2:-${CUTOVER_FENCE_OWNER_ID:-}}"
  local expected_epoch="${3:-${CUTOVER_FENCE_EPOCH:-}}"
  local ttl_ms
  ttl_ms="$(commercial_cutover_fence_ttl_ms)"
  [[ -n "$slot" && -n "$owner_id" ]] || return 1
  if ! ssh "$KL_HOST" bash -s -- "$BUILT_RELEASE" "$V5_ENV" "$slot" "$owner_id" "$ttl_ms" "$expected_epoch" <<'REMOTE'
set -Eeuo pipefail
cd "$1"
set -a
. "$2"
set +a
timeout 15 node --import tsx scripts/lib/commercialCutoverIdle.ts --verify-renew-fence "$3" "$4" "$5" "${6:-}"
REMOTE
  then
    commercial_release_owned_cutover_fence "$slot" "$owner_id" || true
    return 1
  fi
}

commercial_release_owned_cutover_fence_if_active() {
  [[ -n "${CUTOVER_FENCE_OWNER_ID:-}" ]] || return 0
  commercial_release_owned_cutover_fence "${ACTIVE_SLOT:-A}" "$CUTOVER_FENCE_OWNER_ID" || true
}

commercial_verify_and_renew_cutover_fence_if_active() {
  [[ -n "${CUTOVER_FENCE_OWNER_ID:-}" ]] || return 0
  commercial_verify_and_renew_cutover_fence "${ACTIVE_SLOT:-A}" "$CUTOVER_FENCE_OWNER_ID"
}

commercial_wait_for_cutover_idle() { # expected master predecessor
  if [[ "$DRY" == 1 ]]; then
    echo '  [dry-run] commercial cutover: engage owner+TTL fence, two read-only idle snapshots 15s apart with auto-renewal, hold fence until takeover'
    return 0
  fi
  local predecessor="$1" egress slot owner_id ttl_ms rc=0
  assert_mutation_lease_alive 'commercial-idle-before' || return 86
  egress="$(egress_running_cwd)" || return 1
  [[ -n "$egress" ]] || return 1
  slot="${ACTIVE_SLOT:-A}"
  ttl_ms="$(commercial_cutover_fence_ttl_ms)"
  owner_id="$(commercial_cutover_resolve_owner_id "$slot")"
  [[ -n "$owner_id" ]] || return 1
  if declare -F _write_remote_cutover_fence_state >/dev/null 2>&1; then
    _write_remote_cutover_fence_state "$slot" "$owner_id" "$ttl_ms" || return 1
  else
    CUTOVER_FENCED_SLOT="$slot"
    CUTOVER_FENCE_OWNER_ID="$owner_id"
  fi
  echo "── commercial cutover: fencing slot=$slot (owner=$owner_id ttl=${ttl_ms}ms) and waiting for two idle snapshots ──"
  local idle_out="" parsed_epoch=""
  idle_out="$(ssh "$KL_HOST" bash -s -- "$BUILT_RELEASE" "$V5_ENV" "$predecessor" "$egress" "$owner_id" "$ttl_ms" <<'REMOTE'
set -Eeuo pipefail
cd "$1"
set -a
. "$2"
set +a
export OC_V5_CUTOVER_FENCE_OWNER_ID="$5"
export OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS="$6"
timeout 660 node --import tsx scripts/lib/commercialCutoverIdle.ts "$3" "$4" "$5"
REMOTE
)" || rc=$?
  [[ -n "$idle_out" ]] && printf '%s\n' "$idle_out"
  if (( rc != 0 )); then
    commercial_release_owned_cutover_fence "$slot" "$owner_id" || true
    return "$rc"
  fi
  parsed_epoch="$(printf '%s\n' "$idle_out" | sed -n 's/.*"fenceEpoch":\([0-9][0-9]*\).*/\1/p' | tail -n 1)"
  CUTOVER_FENCE_EPOCH="$parsed_epoch"
  if ! assert_mutation_lease_alive 'commercial-idle-after'; then
    commercial_release_owned_cutover_fence "$slot" "$owner_id" || true
    return 86
  fi
}
