#!/usr/bin/env bash
# From the trusted commercial checkout after a fetch. No arguments. Only
# sanitized plan JSON reaches stdout; acquisition failure = 1, blocked = 2.
set +x
set -euo pipefail
exec 2>/dev/null
stage=checkout
trap 'printf "{\"blocked\":true,\"authorizesDeployment\":false,\"blockers\":[\"snapshot-%s-failed\"]}\n" "$stage"; exit 1' EXIT
[[ $# == 0 && ${ALLOW_ANY_BRANCH:-0} == 0 && ${KL_HOST:-kl-mirror} == kl-mirror && ${DS_MODE:-remote} == remote ]]
export GIT_OPTIONAL_LOCKS=0 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=''
plan="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/v5-commercial-candidate-plan.mjs"
trunk=refs/remotes/origin/feat/v5-aurora-rewrite
target="$(git rev-parse --verify "$trunk")"
[[ "$(git symbolic-ref HEAD)" == refs/heads/feat/v5-aurora-rewrite && "$(git rev-parse HEAD)" == "$target" ]]
# Canonical worktrees may share a branch ref while their index still contains
# a previous deploy. Never source a stale or modified controller as evidence.
git diff --no-ext-diff --quiet HEAD --
git diff --no-ext-diff --cached --quiet HEAD --
[[ -z "$(git ls-files --others --exclude-standard -- scripts/ deploy/v5/)" ]]
# No caller arguments forwarded. Source-only returns before the lock/dispatch.
V5_DEPLOY_SOURCE_ONLY=1 source ./scripts/deploy-v5.sh --env=prod >/dev/null

marker_sha() {
  local rel="$1" proof kind commit
  [[ "$rel" =~ ^/opt/openclaude/openclaude-v5-releases/rel-[a-f0-9]{7,40}-[0-9]{8}-[0-9]{6}(-migrated)?$ ]] || return 1
  proof="$(release_marker_probe "$rel")" || return 1
  IFS=$'\t' read -r kind commit _ <<<"$proof"
  [[ "$kind" == strong && "$commit" =~ ^[a-f0-9]{40}$ ]] || return 1
  assert_release_metadata_matches_commit "$rel" "$commit" || return 1
  printf '%s' "$commit"
}

stage=markers
at="$(date -u +%FT%TZ)"
row="$(ds_read_row)"
IFS='|' read -r generation phase slot candidate live candidate_rel leader control pct salt step operation lock previous <<<"$row"
[[ "$slot" =~ ^[AB]$ && "$generation" =~ ^[0-9]+$ && "$lock" =~ ^[0-9]+$ ]]
[[ "$(bg_current_release "$(slot_src "$slot")")" == "$live" ]]
active="$(marker_sha "$live")"
egress_dir="$(egress_running_cwd)"
if [[ "$egress_dir" == "$live" ]]; then egress="$active"; else egress="$(marker_sha "$egress_dir")"; fi
rollback=""
if [[ -n "$previous" && "$previous" != "$live" ]]; then
  rollback="$(marker_sha "$previous")" || rollback=""
fi

stage=observations
# hotcfg_rmt would install a helper remotely. Stream only the authoritative
# pure Bun resolver over stdin instead. No controller paths or secrets sent.
facts="$({
  declare -f oc_hotcfg__die oc_hotcfg_resolve_bun_bin oc_hotcfg_resolve_bun_version
  cat <<'REMOTE'
set +x
set -euo pipefail
env_file="$1"; live="$2"; alg="$3"
value() { awk -v name="$1" 'index($0,name "=")==1 {v=substr($0,length(name)+2)} END{print v}' "$env_file"; }
rt="$(value OC_RUNTIME_RELEASE)"; bundle="$(value OC_PLATFORM_BUNDLE)"
[[ "$rt" =~ ^/var/lib/openclaude-v5/runtime-releases/rel-[a-f0-9]{12}$ && "$(realpath -e "$rt")" == "$rt" ]]
[[ "$bundle" =~ ^/var/lib/openclaude-v5/platform/bundles/[a-f0-9]{12}$ && "$(realpath -e "$bundle")" == "$bundle" ]]
image="$(value OC_RUNTIME_IMAGE_ID)"
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ && "$(docker image inspect --format '{{.Id}}' "$(value OC_RUNTIME_IMAGE)")" == "$image" ]]
bun="$(oc_hotcfg_resolve_bun_version)"
current="$(jq -er --arg a "$alg" --arg i "$image" '
  select(.inputDigestAlg==$a and .inputDigestProvenance.imageId==$i) | .inputDigest
  | select(type=="string" and test("^[0-9a-f]{64}$"))' "$rt/MANIFEST.json")"
backup="$(jq -c '{result,at,bytes,gdriveFull,r2PgCore,r2Files}' /var/lib/openclaude-v5/pg-r2-backup-status.json)"
# Shared-volume conservative estimate: two complete copies plus the plan's
# next full backup reserve. Do not rely on a future cache hit or hard links.
free="$(df -B1 --output=avail "$live" "$rt" "$bundle" /var/backups/openclaude-v5-pg |
  awk 'NR>1 && (NR==2 || $1<n){n=$1} END {print n}')"
need="$(du -sb --count-links -- "$live" "$rt" "$bundle" | awk '{n+=$1} END{printf "%.0f",2*n}')"
url="$(value DATABASE_URL)"; [[ -n "$url" ]]
ledger="$(PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000' psql "$url" -XwqAt -v ON_ERROR_STOP=1 \
  -c 'SELECT json_agg(version ORDER BY version) FROM public.schema_migrations')"
jq -cn --argjson backup "$backup" --argjson applied "$ledger" --argjson free "$free" --argjson need "$need" \
  --arg current "$current" --arg image "$image" --arg bun "$bun" \
  '{backup:$backup,applied:$applied,disk:{freeBytes:$free,requiredBytes:$need},current:$current,image:$image,bun:$bun}'
REMOTE
} | ssh "$KL_HOST" bash -s -- "$V5_ENV" "$live" "$RUNTIME_INPUT_DIGEST_V4_ALG")"
stage=runtime
base="$(compute_runtime_input_digest "$target" "$(jq -er .image <<<"$facts")")"
wanted="$(commercial_runtime_digest_with_bun "$base" "$(jq -er .bun <<<"$facts")")"
stage=drift
[[ "$(ds_read_row)" == "$row" && "$(egress_running_cwd)" == "$egress_dir" ]]
[[ "$(bg_current_release "$(slot_src "$slot")")" == "$live" && "$(git rev-parse HEAD)" == "$target" ]]
[[ "$(git rev-parse --verify "$trunk")" == "$target" ]]
git diff --no-ext-diff --quiet HEAD --
git diff --no-ext-diff --cached --quiet HEAD --

stage=plan
# A marker verifies artifact identity only, not rollback readiness. Dual-slot
# readiness needs a real prewarm, so this read-only stage always stops short.
snapshot="$(jq -c --arg at "$at" --arg active "$active" --arg egress "$egress" --arg target "$target" \
  --arg phase "$phase" --arg candidate "$candidate$candidate_rel" --arg rollback "$rollback" --arg wanted "$wanted" '
  {at:$at,active:$active,egress:$egress,target:$target,phase:$phase,candidate:(if $candidate=="" then null else "present" end),
   rollback:$rollback,rollbackVerified:($rollback!=""),backup,applied,disk,
   runtime:{currentDigest:.current,targetDigest:$wanted,dualSlot:null}}' <<<"$facts")"
rc=0
report="$(node "$plan" --active "$active" --egress "$egress" --target "$target" --snapshot <<<"$snapshot")" || rc=$?
[[ "$rc" == 2 ]] && jq -e '.blocked==true and .authorizesDeployment==false' <<<"$report" >/dev/null || exit 1
trap - EXIT
printf '%s\n' "$report"
exit 2
