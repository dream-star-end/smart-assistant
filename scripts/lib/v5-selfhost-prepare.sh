# shellcheck shell=bash
# Globals below are consumed by the sourcing deploy script and its build helpers.
# shellcheck disable=SC2034
# P4: preparation never holds deploy.lock. The independent artifact mutex only
# serializes build/cache writers and excludes selfhost GC; it grants no live writes.
SELFHOST_PREPARED_ROOT="${OC_V5_SELFHOST_PREPARED_ROOT:-/var/lib/openclaude-v5-selfhost/prepared}"
SELFHOST_PREPARE_LOCK="${OC_V5_SELFHOST_PREPARE_LOCK:-/run/openclaude-v5-selfhost/prepare.lock}"
SELFHOST_PREPARE_HELD=0
SELFHOST_SPLIT_PREPARED=0
SELFHOST_PREPARED_OPTIONS=""

selfhost_prepare_lock() {
  [[ "$SELFHOST_PREPARE_HELD" == 1 ]] && return 0
  selfhost_lock_py prepare "$SELFHOST_PREPARE_LOCK" "$SELFHOST_DEPLOY_LOCK_DIR"
  exec 9<>"$SELFHOST_PREPARE_LOCK"
  if [[ "${MODE:-}" == deploy && "${LEASE_TRAIN_ACTIVE:-0}" == 1 &&
        "${PLATFORM_FROM_HEAD:-0}" == 1 && "${LEASE_CAPACITY_OWNER:-}" == worker:* ]]; then
    local conflict=0
    flock -w 30 -E 75 9 || conflict=$?
    if [[ "$conflict" == 75 ]] && selfhost_capacity_defer "$LEASE_TARGET_SHA" prepare-lock "$conflict"; then exit 75; fi
    [[ "$conflict" == 0 ]] || die "cannot acquire selfhost artifact lock"
  else
    flock 9 || die "cannot acquire selfhost artifact lock"
  fi
  SELFHOST_PREPARE_HELD=1
}

selfhost_prepare_unlock() {
  exec 9>&-
  SELFHOST_PREPARE_HELD=0
}

selfhost_prepared_state() { # <action> <sha> [identity/paths...]
  python3 "$SCRIPT_DIR/lib/v5-selfhost-prepared.py" "$1" "$SELFHOST_PREPARED_ROOT" "${@:2}"
}

_prepare_git() {
  local -a cmd=(git -c safe.directory='*' -C "$REPO_ROOT" "$@")
  if [[ "$1" == ls-remote ]]; then
    LC_ALL=C GIT_TERMINAL_PROMPT=0 timeout -k 1s 8s "${cmd[@]}"
  else
    "${cmd[@]}"
  fi
}

# One boundary for the worker and every prepare/flip check. Tutorial fixtures
# and synthetic evaluation inputs remain in the pinned tree, gates and receipt.
selfhost_prepare_controller_matches() {
  local -a paths=(
    scripts/deploy-v5-selfhost.sh scripts/v5-selfhost-master-release-lib.sh
    scripts/v5-runtime-release-lib.sh scripts/lib
    ':(exclude,top,literal)scripts/lib/tutorial-media/fixtureData.ts'
    ':(exclude,top,literal)scripts/lib/tutorial-media/fixturesCore.ts'
    ':(exclude,top,literal)scripts/lib/tutorial-media/fixturesDomain.ts'
  )
  local rc=0
  _prepare_git diff --quiet "$1" -- "${paths[@]}" || rc=$?
  (( rc == 1 )) || return "$rc"  # identical or unverifiable

  # #1930: only the standalone synthetic eval runner imports these modules.
  # Admit the split (absent -> complete) or edits to the same regular files,
  # never a directory wildcard, partial set, symlink or dirty checkout.
  local dir=scripts/lib/v5-synthetic-eval expected inventory dirty
  local -a modules=("$dir"/{argsAndInputs,invariantsAndEfficiency,shared,turnVerification,workspaceArtifact}.mjs)
  expected="$(printf '100644 %s\n' "${modules[@]}")"
  inventory="$(_prepare_git ls-tree --format='%(objectmode) %(path)' "$1" -- "$dir/")" || return 1
  [[ "$inventory" == "$expected" ]] || return 1
  inventory="$(_prepare_git ls-tree --format='%(objectmode) %(path)' HEAD -- "$dir/")" || return 1
  [[ -z "$inventory" || "$inventory" == "$expected" ]] || return 1
  dirty="$(_prepare_git --no-optional-locks status --porcelain --untracked-files=normal -- "${paths[@]}")" || return 1
  [[ -z "$dirty" ]] || return 1
  _prepare_git diff --quiet "$1" -- "${paths[@]}" "${modules[@]/#/:(exclude,top,literal)}"
}

# A dropped connection after the build must not force another build. Retry
# only the read, within 30s even at flip. Never use a cached or partial tip.
_prepare_remote_tip() (
  local ref="$1" attempt tip err rc reason
  err="$(mktemp)" || return 1
  trap 'rm -f -- "$err"' EXIT
  for attempt in 1 2 3; do
    if tip="$(_prepare_git ls-remote --exit-code origin "$ref" 2>"$err")"; then
      printf '%s\n' "$tip"
      return 0
    else
      rc=$?
    fi
    if (( rc == 124 )); then
      reason=timeout
    elif (( rc == 128 )) && grep -Eq "^fatal: unable to access .*: (Failed to connect to |Could not resolve host: |Connection timed out|Recv failure: Connection reset by peer)" "$err"; then
      reason=connection
    else
      printf 'selfhost remote tip read refused (git rc=%s)\n' "$rc" >&2
      return "$rc"
    fi
    printf 'selfhost remote tip %s failure (attempt %s/3, rc=%s)\n' "$reason" "$attempt" "$rc" >&2
    (( attempt < 3 )) || return "$rc"
    sleep "$attempt" || return 1
  done
)

_prepare_target_branch() {
  local b="${OC_V5_LEASE_BRANCH:-${LEASE_BRANCH:-}}"
  if [[ -z "$b" ]]; then
    b="$(_prepare_git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  fi
  printf '%s' "${b:-feat/v5-aurora-rewrite}"
}

selfhost_prepare_assert_tip() { # <sha> [exact|allow-ancestor]; no local ref/HEAD/live mutation
  local sha="$1" mode="${2:-exact}" branch tip tip_sha live_root live_sha
  [[ "$mode" == exact || "$mode" == allow-ancestor ]] \
    || die "invalid tip assertion mode: $mode"
  branch="$(_prepare_target_branch)"
  tip="$(_prepare_remote_tip "refs/heads/${branch}")" \
    || die "cannot verify selfhost remote tip; prepared candidate refused"
  tip_sha="${tip%%$'\t'*}"
  [[ "$tip" == "$tip_sha"$'\t'"refs/heads/${branch}" && "$tip_sha" =~ ^[0-9a-fA-F]{40}$ ]] \
    || die "cannot verify selfhost remote tip; prepared candidate refused"
  _prepare_git cat-file -e "$sha^{commit}" \
    || die "prepared source object missing; fetch the selfhost tip first"
  if [[ "$tip_sha" != "$sha" ]]; then
    if [[ "$mode" != allow-ancestor ]]; then
      die "selfhost tip changed; discard prepared $sha and prepare the new tip"
    fi
    if ! _prepare_git cat-file -e "$tip_sha^{commit}" 2>/dev/null; then
      _prepare_git fetch --no-tags --quiet --refmap= origin "refs/heads/${branch}" \
        || die "cannot fetch advanced selfhost tip ($tip_sha); discard prepared $sha"
      _prepare_git cat-file -e "$tip_sha^{commit}" 2>/dev/null \
        || die "advanced selfhost tip object missing after fetch ($tip_sha); discard prepared $sha"
    fi
    _prepare_git merge-base --is-ancestor "$sha" "$tip_sha" \
      || die "selfhost tip diverged or reverted ($sha -> $tip_sha); discard prepared $sha"
    if [[ -n "${MASTER_LIVE_LINK:-}" && ( -L "$MASTER_LIVE_LINK" || -e "$MASTER_LIVE_LINK" ) ]]; then
      live_root="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
      [[ -n "$live_root" && -f "$live_root/.complete" ]] \
        || die "cannot verify current live release (.complete missing); refuse advanced-tip cutover"
      live_sha="$(jq -er '.sourceCommit // empty' "$live_root/.complete" 2>/dev/null || true)"
      [[ "$live_sha" =~ ^[0-9a-fA-F]{40}$ ]] \
        || die "cannot verify current live sourceCommit; refuse advanced-tip cutover"
      [[ "${live_sha,,}" != "${sha,,}" ]] \
        || die "selfhost live ($live_sha) already equals prepared $sha; refuse redundant advanced-tip cutover"
      _prepare_git cat-file -e "$live_sha^{commit}" 2>/dev/null \
        && _prepare_git merge-base --is-ancestor "$live_sha" "$sha" 2>/dev/null \
        || die "cannot prove current live ($live_sha) is a strict ancestor of prepared $sha; refuse potential downgrade/divergence"
    fi
    log "  ⚠ selfhost tip 线性前进 (${sha:0:12} -> ${tip_sha:0:12}); 保留全绿制品先切流推进 live，下一班列车将消化新 tip"
    tsum_note tipAdvancedAncestor "${sha:0:12}->${tip_sha:0:12}" 2>/dev/null || :
  fi
  # Ahead-of-HEAD preparation may use this controller only when its build/guard
  # definitions are byte-identical to the target. Gate scripts themselves execute
  # from the pinned archive. Controller changes require refreshing the checkout.
  selfhost_prepare_controller_matches "$sha" \
    || die "prepared source changes the build controller; refresh canonical before preparing"
}

selfhost_prepare_identity() { # must run with artifact mutex held
  local sha="$1" key bun_version
  if declare -F v5_selfhost_load_runtime_image_pin_for_commit >/dev/null 2>&1; then
    v5_selfhost_load_runtime_image_pin_for_commit "$sha"
  fi
  key="$(master_web_dist_key "$sha")" || die "cannot bind prepared web inputs"
  RUNTIME_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$RUNTIME_IMAGE")" \
    || die "cannot bind prepared runtime image"
  bun_version="$("$OC_BUN_BIN" --version)" || die "cannot bind bun version"
  SELFHOST_PREPARED_OPTIONS="$(printf '%s\n' "$key" "${FORCE_NPM_CI:-0}" \
    "${OC_V5_FORCE_WEB_BUILD:-0}" "${OC_V5_ALLOW_WORKTREE_DONOR:-0}" \
    "${OC_RUNTIME_DISABLE_INPUT_REUSE:-0}" "${OC_V5_FORCE_RUNTIME_REBUILD:-0}" \
    "$bun_version" | sha256sum | cut -d' ' -f1)"
}

selfhost_prepared_receipt() { # <read|write> <sha>
  local action="$1" sha="$2" tree
  tree="$(_prepare_git rev-parse "$sha^{tree}")" || return 1
  local -a args=("$tree" "$SELFHOST_PREPARED_OPTIONS" "$RUNTIME_IMAGE" "$RUNTIME_IMAGE_ID"
    "$MASTER_RELEASES_ROOT" "$OC_HOTCFG_RELEASES_ROOT" "$OC_HOTCFG_PLATFORM_ROOT/bundles")
  if [[ "$action" == write ]]; then
    args+=("$BUILT_MASTER_RELEASE" "$BUILT_RUNTIME_RELEASE" "$CUTOVER_TUPLE_BUNDLE")
  fi
  selfhost_prepared_state "$action" "$sha" "${args[@]}"
}

selfhost_prepared_load() { # <sha>; failures must not leave partially assigned artifact paths
  local doc master runtime bundle
  doc="$(selfhost_prepared_receipt read "$1")" || return 1
  master="$(jq -er '.master.path' <<<"$doc")" || return 1
  runtime="$(jq -er '.runtime.path' <<<"$doc")" || return 1
  bundle="$(jq -er '.bundle.path' <<<"$doc")" || return 1
  python3 "$SCRIPT_DIR/lib/v5-selfhost-digest.py" verify "$runtime" >/dev/null || return 1
  python3 "$SCRIPT_DIR/lib/v5-selfhost-digest.py" verify "$bundle" >/dev/null || return 1
  BUILT_MASTER_RELEASE="$master"
  BUILT_RUNTIME_RELEASE="$runtime"
  CUTOVER_TUPLE_BUNDLE="$bundle"
  BUILT_BUNDLE_REV="${bundle##*/}"
}

selfhost_prepare_candidate() { # <sha>; default deploy and standalone prepare share every gate
  local sha="$1"
  [[ "${OC_V5_SELFHOST_DEPLOY_LOCK_HELD:-0}" != 1 && ! -e /proc/$$/fd/8 ]] \
    || die "prepare refuses an inherited deploy lock/fd"
  [[ "${OC_V5_SKIP_TRAILER_GATE:-0}" != 1 ]] || die "prepare requires the trailer gate"
  selfhost_prepare_lock
  # Between the worker probe and systemd launch an SSH batch may have
  # acquired a slot. Speculation yields before ANY cache/receipt change.
  if [[ "${MODE:-}" == prepare && "${OC_V5_SELFHOST_DRAIN_PREPARE:-0}" == 1 ]] &&
     ! prewarm_host_idle; then
    selfhost_prepare_unlock
    die "drain prepare deferred: host budget in use"
  fi
  selfhost_prepared_state init "$sha" || die "cannot initialize trusted prepared state"
  # Validate after waiting for the artifact lock and before deleting any receipt:
  # a delayed request for an old SHA must not invalidate a newer ready candidate.
  selfhost_prepare_assert_tip "$sha"
  # Never prune in speculative mode. A manual seal after dispatch, a
  # changed/disappeared peer, or any other ambiguous state is a veto.
  if [[ "${MODE:-}" == prepare && "${OC_V5_SELFHOST_DRAIN_PREPARE:-0}" == 1 ]]; then
    local pin="${OC_V5_SELFHOST_DRAIN_PEER:-}" peer
    if [[ -n "$pin" ]] || compgen -G "$SELFHOST_PREPARED_ROOT/*.json" >/dev/null; then
      [[ "$pin" =~ ^[0-9a-f]{64}$ ]] &&
        peer="$(selfhost_prepared_state drain-peer "$sha" "$REPO_ROOT" "${OC_V5_LEASE_DB:-}" \
          "$MASTER_RELEASES_ROOT" "$OC_HOTCFG_RELEASES_ROOT" "$OC_HOTCFG_PLATFORM_ROOT/bundles")" &&
        [[ "$peer" == "$pin" ]] || die "drain prepare deferred: sealed receipt already present or changed"
    fi
  else
    selfhost_prepared_state prune "$sha" || die "cannot invalidate stale prepared receipts"
  fi
  selfhost_prepare_identity "$sha"
  if [[ -e "$SELFHOST_PREPARED_ROOT/$sha.json" ]]; then
    if selfhost_prepared_load "$sha"; then
      log "  ✓ reuse sealed prepared candidate source=$sha"
      selfhost_prepare_unlock
      return 0
    fi
    selfhost_prepared_state remove "$sha" || die "cannot invalidate rejected receipt"
    die "prepared candidate damaged or inputs changed; receipt invalidated, run prepare again"
  fi
  # L0 build-space admission runs only when a build is needed. A valid sealed
  # receipt already passed it; flip does not allocate another candidate tree.
  selfhost_release_preflight "$sha" prepared
  MASTER_RUNTIME_BG_AFTER_ADMISSION=1
  build_master_release "$sha"
  [[ -f "$BUILT_MASTER_RELEASE/.complete" ]] || die "prepared master is not sealed"
  tsum_mark P.runtime-wait 2>/dev/null || :
  collect_runtime_release_bg "$sha"
  tsum_mark P.platform-bundle 2>/dev/null || :
  # Use the validator from this exact sealed source, never a moving worktree.
  local SEED_CLI="$BUILT_MASTER_RELEASE/packages/commercial/agent-sandbox/platform-runtime/entrypoint/validatePlatformSeedCli.ts"
  build_platform_bundle "$sha"
  CUTOVER_TUPLE_BUNDLE="$OC_HOTCFG_PLATFORM_ROOT/bundles/$BUILT_BUNDLE_REV"
  selfhost_prepare_assert_tip "$sha" allow-ancestor
  local seal
  seal="$(selfhost_prepared_receipt write "$sha")" || die "cannot seal prepared receipt"
  # Record only fresh, official publications. Evidence is optional: an
  # absent event disables speculation, never the normal deployment.
  if [[ "${LEASE_TRAIN_ACTIVE:-0}" == 1 && -n "${INVOCATION_ID:-}" &&
        -n "${OC_V5_LEASE_TRAIN_ID:-}" && "${LEASE_TRAIN_ID:-}" == "$OC_V5_LEASE_TRAIN_ID" &&
        "$seal" =~ ^[0-9a-f]{64}$ ]] && declare -F lease_event_sql >/dev/null; then
    lease_tx <<SQL || log "  · prepare provenance unavailable; normal train path only"
.bail on
.timeout 250
BEGIN IMMEDIATE;
$(lease_event_sql "$LEASE_TRAIN_ID" prepare-sealed "deploy:$$" "$seal")
COMMIT;
SQL
  fi
  selfhost_prepare_unlock
}

selfhost_prepared_enter_flip() { # <sha>; no build/resource wait while deploy.lock is held
  local sha="$1" verify_start verify_rc=0
  tsum_mark A.flip-lock-wait 2>/dev/null || :
  acquire_selfhost_deploy_lock
  prewarm_quiesce "$SELFHOST_DEPLOY_LOCK" || die "prewarm did not stop; flip refused"
  selfhost_prepare_assert_tip "$sha" allow-ancestor
  [[ "$(source_commit)" == "$sha" ]] \
    || die "canonical HEAD changed; prepared candidate refused at flip"
  # Never hold deploy.lock waiting behind a long preparation: fail and retry later.
  selfhost_lock_py prepare "$SELFHOST_PREPARE_LOCK" "$SELFHOST_DEPLOY_LOCK_DIR"
  exec 9<>"$SELFHOST_PREPARE_LOCK"
  local conflict=0
  flock -n -E 75 9 || conflict=$?
  if [[ "$conflict" == 75 && "${LEASE_TRAIN_ACTIVE:-0}" == 1 ]] &&
      selfhost_capacity_defer "$sha" flip-lock "$conflict"; then exit 75; fi
  [[ "$conflict" == 0 ]] || die "cannot verify exclusive artifact ownership; flip refused"
  SELFHOST_PREPARE_HELD=1
  selfhost_prepare_identity "$sha"
  verify_start="$EPOCHREALTIME"
  selfhost_prepared_load "$sha" || verify_rc=$?
  tsum_note flip.verifySec "$(awk -v start="$verify_start" -v end="$EPOCHREALTIME" 'BEGIN { printf "%.3f", end-start }')" 2>/dev/null || :
  [[ "$verify_rc" == 0 ]] || die "prepared receipt no longer valid at flip"
  selfhost_prepare_unlock
  SELFHOST_SPLIT_PREPARED=1
  tsum_mark E0.locked-preflight 2>/dev/null || :
}

cmd_prepare() {
  [[ "$DRY" != 1 ]] || { log "[dry-run] prepare pinned artifacts without deploy.lock"; return 0; }
  [[ -n "$LEASE_TARGET_SHA" ]] || die "--prepare requires --target-sha"
  PLATFORM_FROM_HEAD=1
  selfhost_prepare_assert_tip "$LEASE_TARGET_SHA"
  if declare -F resolve_selfhost_deploy_lane >/dev/null 2>&1; then
    resolve_selfhost_deploy_lane "$LEASE_TARGET_SHA"
  fi
  if declare -F v5_selfhost_load_runtime_image_pin_for_commit >/dev/null 2>&1; then
    v5_selfhost_load_runtime_image_pin_for_commit "$LEASE_TARGET_SHA"
  fi
  preflight_common
  assert_fix_trailers "$LEASE_TARGET_SHA"
  selfhost_prepare_candidate "$LEASE_TARGET_SHA"
  log "✓ prepared source=$LEASE_TARGET_SHA; live untouched"
}

# Keep the receipt across a pre-mutation/idle failure, so retry can repeat E1–G.
# A successful flip consumes only its own master candidate, never a newer build.
selfhost_prepared_complete() { # <sha> <master-release>
  (
    selfhost_lock_py prepare "$SELFHOST_PREPARE_LOCK" "$SELFHOST_DEPLOY_LOCK_DIR" || exit 1
    exec 9<>"$SELFHOST_PREPARE_LOCK"
    flock -n 9 || exit 0  # next prepare/GC will prune the stale receipt
    selfhost_prepared_state consume "$1" "$2"
  )
}

selfhost_prepared_gc() { # <command...>; subshell owns the GC artifact lock until command returns
  (
    if [[ "$SELFHOST_PREPARE_HELD" != 1 ]]; then
      selfhost_lock_py prepare "$SELFHOST_PREPARE_LOCK" "$SELFHOST_DEPLOY_LOCK_DIR" || exit 1
      exec 9<>"$SELFHOST_PREPARE_LOCK"
      flock -n 9 || { log "  GC deferred: prepare is running"; exit 0; }
    fi
    if [[ -e "$SELFHOST_PREPARED_ROOT" || -L "$SELFHOST_PREPARED_ROOT" ]]; then
      # A read error also defers GC. No prepared evidence may disappear underneath flip.
      local rc=0 branch tip
      branch="$(_prepare_target_branch)"
      tip="$(_prepare_git ls-remote --exit-code origin "refs/heads/${branch}")" \
        || { log "  GC deferred: remote tip unverifiable"; exit 0; }
      tip="${tip%%$'\t'*}"
      selfhost_prepared_state prune "$tip" \
        || { log "  GC deferred: prepared state unreadable"; exit 0; }
      selfhost_prepared_state pending "$tip" || rc=$?
      [[ "$rc" == 1 ]] || { log "  GC deferred: prepared artifacts await flip"; exit 0; }
    fi
    "$@"
  )
}
