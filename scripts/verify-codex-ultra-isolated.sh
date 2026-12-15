#!/usr/bin/env bash
# OCV5-1297. Offline qualification only. No daemon, deployment, model key,
# user home, writable volume, or connection to the running gateway.
# Inputs: an immutable *personal* runtime, its local image digest, and the
# directory containing same-revision commercial/{src,scripts} JS outputs.
# Candidate gateway/dist and protocol/dist must be built from this checkout.
set -euo pipefail
[[ $# == 3 || ( $# == 4 && ( $4 == browser || $4 == chain ) ) ]] || { echo 'usage: verify-codex-ultra-isolated.sh RUNTIME sha256:IMAGE RELAY_BUILD [browser|chain]' >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd -P)
runtime=$(realpath -e "$1")
image=$2
relay=$(realpath -e "$3")
[[ $runtime =~ ^/var/lib/openclaude-v5-selfhost/runtime-releases/rel-[a-f0-9]+$ ]]
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]]
[[ $relay == */workspace/ocv5-1297-checks/* ]]
[[ $root == */workspace/* ]]
test -f "$relay/scripts/codex-native-receipts.js"
test -f "$relay/src/http/internalCodexRelay.js"
test -f "$root/packages/gateway/dist/engine/codexManagedUltra.js"
test -f "$root/packages/protocol/dist/index.js"
test -f "$root/packages/cli/dist/.precompiled-ok"
fixture=$root/packages/gateway/src/__tests__
entry=codexManagedRunner.probe.mjs
base=/opt/openclaude/packages/gateway
args=(--pull never --rm --network none --read-only --cap-drop ALL
  --security-opt no-new-privileges --user 1000:1000 --pids-limit 384
  --memory 1g --cpus 2 --tmpfs /tmp:rw,exec,nosuid,size=512m,mode=1777
  --entrypoint /usr/bin/env
  --mount "type=bind,src=$runtime,dst=/opt/openclaude,readonly"
  --mount "type=bind,src=$root/packages/gateway/dist,dst=$base/dist,readonly"
  --mount "type=bind,src=$root/packages/protocol/dist,dst=/opt/openclaude/packages/protocol/dist,readonly"
  --mount "type=bind,src=$fixture/$entry,dst=$base/src/__tests__/$entry,readonly")
run() {
  local mode=$1
  shift
  local -a mounts=()
  if [[ $mode != missing ]]; then
    mounts+=(--mount "type=bind,src=$fixture/fixtures/codexBroker.requirements.toml,dst=/etc/codex/requirements.toml,readonly")
  fi
  if [[ $mode == chain ]]; then
    mounts+=(--mount "type=bind,src=$root/scripts/verify-codex-ultra-chain.mjs,dst=/opt/chain.mjs,readonly"
      --mount "type=bind,src=$relay/scripts/codex-native-receipts.js,dst=/opt/meter.mjs,readonly"
      --mount "type=bind,src=$relay/src,dst=/opt/relay-dist,readonly")
  fi
  # Each child app-server uses a disposable home. No environment from the host.
  docker run "${args[@]}" "${mounts[@]}" "$image" -i PATH=/usr/local/bin:/usr/bin:/bin \
    HOME=/tmp OPENCLAUDE_HOME=/tmp/probe OC_SELFHOST_ENGINE_LOCAL_TURNS=1 \
    node --conditions=openclaude-precompiled "$@"
}
if [[ ${4:-} == browser ]]; then
  args+=(-i)
  run browser "$base/src/__tests__/$entry" --ultra --browser
  exit 0
fi
if [[ ${4:-} != chain ]]; then
  run missing "$base/src/__tests__/$entry" --ultra --missing
  run ultra "$base/src/__tests__/$entry" --ultra
fi
run chain /opt/chain.mjs --chain --ultra
