#!/usr/bin/env bash
# Self-contained publisher test. Override only the disposable Docker probe.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(mktemp -d)"
trap 'find "$root" -depth -delete' EXIT
export OC_HOTCFG_PLATFORM_ROOT="$root/platform" OC_HOTCFG_RELEASES_ROOT="$root/releases"
source "$here/v5-runtime-release-lib.sh"
source "$here/lib/v5-selfhost-turn-rollout.sh"
dir="$root/platform/turn-generations"
bundle="$root/platform/bundles/abcdef123456"
release="$root/releases/rel-123456789abc"
dist="$release/packages/gateway/dist"
mkdir -p "$bundle" "$dist" "$dir"
ln -s bundles/abcdef123456 "$root/platform/current"
printf '{"bootHash":"123456789abc"}\n' >"$bundle/MANIFEST.json"
printf '%064d\n' 4 >"$dist/turn-core.abi"
echo 'export const test = 1' >"$dist/turn-core.mjs"
printf 'OC_RUNTIME_IMAGE_ID=sha256:%064d\nOC_RUNTIME_RELEASE=%s\nOC_PLATFORM_BUNDLE=%s\n' \
  1 "$release" "$bundle" >"$root/env"
# The real host does not have the container's /opt/openclaude bind.
unset OC_HOTCFG_TURN_BASE_ABI
selfhost_turn_probe() {
  [[ "$2" == "$release" && ! -f "$root/bad" ]] &&
    jq -e --arg abi "$(cat "$dist/turn-core.abi")" --arg image "$1" \
      '.imageReady and .image == $image and .abi == $abi' <<<"$3" >/dev/null
}

# Exercise staging on any developer uid, including CI (the outer publish
# wrapper independently rejects non-root-owned directories on the host).
stage() { selfhost_turn_stage "$dir" "$release" "$bundle" "$(oc_hotcfg_env_get "$root/env" OC_RUNTIME_IMAGE_ID)"; }
stage
jq -e '.imageReady and .bundle == "abcdef123456" and .release == "rel-123456789abc"' "$dir/current.json" >/dev/null
hash="$(jq -r .sha256 "$dir/current.json")"
cmp "$dir/$hash.mjs" "$dist/turn-core.mjs"
test "$(stat -c %a "$dir/$hash.mjs")" = 444
# A valid new ABI must reach the supervisor even when the previous ABI
# differed. No boot writer is allowed to hot-load a mismatched generation.
printf '%064d\n' 5 >"$dist/turn-core.abi"
stage
jq -e --arg abi "$(cat "$dist/turn-core.abi")" '.abi == $abi' "$dir/current.json" >/dev/null
printf '%064d\n' 4 >"$root/host-turn-core.abi"
if OC_HOTCFG_TURN_BASE_ABI="$root/host-turn-core.abi" stage; then exit 1; fi
if OC_HOTCFG_TURN_BASE_ABI="$root/missing" stage; then exit 1; fi
OC_HOTCFG_TURN_BASE_ABI="$dist/turn-core.abi" stage
mv "$dist/turn-core.abi" "$root/saved-abi"
ln -s "$root/saved-abi" "$dist/turn-core.abi"
if stage; then exit 1; fi
unlink "$dist/turn-core.abi"
printf 'invalid\n' >"$dist/turn-core.abi"
if stage; then exit 1; fi
mv "$root/saved-abi" "$dist/turn-core.abi"
touch "$root/bad"
echo 'export const test = 2' >"$dist/turn-core.mjs"
if stage; then exit 1; fi
test "$(jq -r .sha256 "$dir/current.json")" = "$hash"
if [[ "$(id -u)" == 0 ]]; then
  if selfhost_turn_publish "$root/env"; then exit 1; fi
  jq -e .disabled "$dir/current.json" >/dev/null
  rm "$root/bad"
  selfhost_turn_publish "$root/env"
  test "$(jq -r .sha256 "$dir/current.json")" != "$hash"
  echo 'OC_SELFHOST_TURN_ROLLOUT=0' >>"$root/env"
  selfhost_turn_publish "$root/env"
  jq -e .disabled "$dir/current.json" >/dev/null
fi
ln -sfn bundles/other "$root/platform/current"
if stage; then exit 1; fi
echo "PASS: atomic turn-publish + probe failure + negative path"
