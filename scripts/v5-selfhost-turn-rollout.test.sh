#!/usr/bin/env bash
# Self-contained publisher test. No Docker daemon or user mounts.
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
(
  # The only transferable proof is a successful wait in this very shell.
  image="$(oc_hotcfg_env_get "$root/env" OC_RUNTIME_IMAGE_ID)"
  selfhost_turn_probe() {
    printf 'probe\n' >>"$root/probes"
    [[ ! -f "$root/fail-probe" ]] || return 3
    jq -e --arg i "$1" --arg a "$(head -1 "$dist/turn-core.abi")" '.abi==$a and .image==$i' <<<"$3" >/dev/null
  }
  ln -sfn bundles/other "$root/platform/current"
  selfhost_turn_warm "$release" "$bundle" "$image"
  [[ -n "$TURN_WARM_PID" && -z "$TURN_WARM_OK" && ! -e "$dir/current.json" ]]
  if selfhost_turn_warm "$release" "$bundle" "$image"; then exit 1; fi
  selfhost_turn_collect
  [[ -n "$TURN_WARM_OK" && -z "$TURN_WARM_PID" && ! -e "$dir/current.json" ]]
  if stage; then exit 1; fi
  ln -sfn bundles/abcdef123456 "$root/platform/current"
  (stage)
  [[ "$(wc -l <"$root/probes")" == 1 ]]
  original="$(<"$dir/current.json")"
  (
    selfhost_turn_warm "$release" "$bundle" "$image"
    [[ -z "$TURN_WARM_PID" && -z "$TURN_WARM_OK" ]]
    stage
  )
  [[ -n "$TURN_WARM_OK" ]]
  [[ "$(wc -l <"$root/probes")" == 1 ]]
  touch "$root/fail-probe"
  if selfhost_turn_stage "$dir" "$release" "$bundle" "sha256:$(printf '%064d' 2)"; then exit 1; fi
  [[ "$(wc -l <"$root/probes")" == 2 ]]
  cp "$dist/turn-core.mjs" "$root/initial"
  echo "changed" >>"$dist/turn-core.mjs"
  if stage; then exit 1; fi
  [[ "$(wc -l <"$root/probes")" == 3 && "$(<"$dir/current.json")" == "$original" ]]
  selfhost_turn_warm "$release" "$bundle" "$image"
  selfhost_turn_collect
  [[ -z "$TURN_WARM_OK" && -n "$TURN_WARM_FAILURE" ]]
  rm -f "$root/fail-probe"
  if stage; then exit 1; fi
  [[ "$(wc -l <"$root/probes")" == 4 && "$(<"$dir/current.json")" == "$original" ]]
  mv "$root/initial" "$dist/turn-core.mjs"
  rm -f "$dir/current.json"
  selfhost_turn_probe() { ln -sfn bundles/other "$root/platform/current"; }
  if stage; then exit 1; fi
  [[ ! -e "$dir/current.json" ]]
  ln -sfn bundles/abcdef123456 "$root/platform/current"
  echo 'PASS: speculative probe cannot publish, escape commit checks, or authorize changed inputs'
)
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
(
  rm -f "$root/bad"
  mkdir "$dist/session"
  touch "$dist/session/turnPlanServer.js"
  export OC_DOCKER_BIN="$root/docker"
  # Permit ordinary test runners that cannot chown to the container uid.
  chown() { [[ "$1" == 1000:1000 && "$2" == "$dir/"* ]]; }
  cat >"$OC_DOCKER_BIN" <<'PY'
#!/usr/bin/env python3
import json, os, pathlib, re, socket, sys
root = pathlib.Path(__file__).parent
args = sys.argv[1:]
if args[0] == "run":
    image, server, nonce, digest = args[-4:]
    assert re.fullmatch("[a-f0-9]{24}", nonce)
    name = "oc-v5-turn-plan-" + nonce
    release = root / "releases/rel-123456789abc"
    receipts = root / "platform/turn-generations"
    ipc = receipts / nonce
    assert ipc.stat().st_mode & 0o777 == 0o700
    assert args[args.index("--name")+1] == name
    assert args[args.index("--entrypoint")+1] == "/usr/local/bin/node"
    assert args[args.index("--user")+1] == "1000:1000"
    assert args[args.index("--cap-drop")+1] == "ALL"
    assert args[args.index("--network")+1] == "none"
    assert all(x in args for x in ("-d", "--rm", "--read-only", "--pull=never", "--memory", "--pids-limit", "--cpus", "no-new-privileges"))
    assert not any(x.startswith(("--privileged", "--env", "--volume", "-v", "-e", "com.openclaude.v3.managed")) for x in args)
    mounts = [(release, "/opt/openclaude", False), (receipts, "/receipts", False), (ipc, "/ipc", True)]
    assert [args[i+1] for i, a in enumerate(args) if a == "--mount"] == [
        f"type=bind,src={src},dst={dest}" + ("" if rw else ",readonly") for src, dest, rw in mounts]
    if (root / "fail").exists():
        sys.exit(1)
    os.chdir(ipc)
    with socket.socket(socket.AF_UNIX) as sock:
        sock.bind("turn.sock")
    (ipc / "ready").write_text("wrong" if (root / "wrong").exists() else nonce)
    (root / name).write_text(json.dumps([{
        "Image": image, "Config": {"Cmd": [server,nonce,digest]}, "State": {"Running": True},
        "Mounts": [{"Source": str(src), "Destination": dest, "RW": rw} for src, dest, rw in mounts],
    }]))
elif args[0] == "inspect":
    state = root / args[1]
    if not state.exists(): sys.exit(1)
    print(state.read_text())
elif args[0] == "ps":
    if (root / "nolist").exists(): sys.exit(1)
    for p in root.glob("oc-v5-turn-plan-*"): print(p.name)
else:
    raise AssertionError(args)
PY
  chmod +x "$OC_DOCKER_BIN"
  planner() { jq -er '.planner | select(test("^[0-9a-f]{24}$"))' "$dir/current.json"; }
  stage
  first="$(planner)"
  stage
  [[ "$(planner)" == "$first" ]]
  # Fixture intentionally leaves a stale socket and ready file after death.
  rm "$root/oc-v5-turn-plan-$first"
  stage
  second="$(planner)"
  [[ "$second" != "$first" ]]
  # Keep an old, still-running worker even after many more releases.
  touch -d '4 days ago' "$dir/$first" "$dir/$second"
  echo 'export const test = 3' >"$dist/turn-core.mjs"
  touch "$root/nolist" "$root/wrong"
  stage
  jq -e '.imageReady and (has("planner") | not)' "$dir/current.json" >/dev/null
  [[ -d "$dir/$first" && -d "$dir/$second" ]]
  rm "$root/nolist" "$root/wrong"
  touch "$root/fail"
  stage
  jq -e '.imageReady and (has("planner") | not)' "$dir/current.json" >/dev/null
  [[ ! -d "$dir/$first" && -d "$dir/$second" ]]
  stage_hash="$(jq -er .sha256 "$dir/current.json")"
  rm "$root/fail"
  stage
  [[ "$(planner)" != "$second" && "$(jq -er .sha256 "$dir/current.json")" == "$stage_hash" ]]
  echo 'PASS: isolated planner mounts, reuse, stale socket, degraded receipt, recovery and conservative GC'
)
ln -sfn bundles/other "$root/platform/current"
if stage; then exit 1; fi
echo "PASS: atomic turn-publish + probe failure + negative path"
