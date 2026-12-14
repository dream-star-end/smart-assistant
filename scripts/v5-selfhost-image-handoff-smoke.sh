#!/usr/bin/env bash
# Two cached images OR two incompatible runtimes on one immutable image.
# NO network, NO user mounts, NO tokens. The master-side
# PG/singleflight/WS path is exercised separately by the commercial tests.
set -euo pipefail
if [[ "${1:-}" == --runtime ]]; then
  old=${2:?immutable image id}
  new=$old
  release=$(realpath -e "${3:?old runtime}")
  next=$(realpath -e "${4:?new runtime}")
  old_abi=$(cat "$release/packages/gateway/dist/turn-core.abi")
  new_abi=$(cat "$next/packages/gateway/dist/turn-core.abi")
  [[ "$old_abi" =~ ^[a-f0-9]{64}$ && "$new_abi" =~ ^[a-f0-9]{64}$ && "$old_abi" != "$new_abi" ]]
else
  old=${1:?old immutable image id}
  new=${2:?new immutable image id}
  release=$(realpath -e "${3:?read-only runtime release}")
  next=$release
  [[ "$old" != "$new" ]]
fi
[[ "$old" =~ ^sha256:[a-f0-9]{64}$ && "$new" =~ ^sha256:[a-f0-9]{64}$ ]]
[[ -f "$release/packages/gateway/dist/runtimeRecycleDrain.js" && -f "$next/packages/gateway/dist/runtimeRecycleDrain.js" ]]
source "$(dirname "$0")/lib/v5-selfhost-turn-rollout.sh"
scratch="$(mktemp -d)"
cid=
cleanup() {
  if [[ "$cid" =~ ^[a-f0-9]{64}$ ]]; then
    docker stop -t 4 "$cid" >/dev/null 2>&1 || :
    docker rm "$cid" >/dev/null 2>&1 || :
  fi
  find "$scratch" -depth -delete
}
trap cleanup EXIT
mkdir "$scratch/db"
chown 1000:1000 "$scratch/db"
chmod 755 "$scratch"
cat > "$scratch/active.mjs" <<'JS'
import { createRequire } from "node:module"
import { createServer } from "node:http"
import { RuntimeRecycleDrainCoordinator } from "/opt/openclaude/packages/gateway/dist/runtimeRecycleDrain.js"
const require = createRequire("/opt/openclaude/packages/gateway/package.json")
const db = new (require("better-sqlite3"))("/fixture/db/test.db")
db.exec("create table results(id text primary key)")
db.exec("begin immediate")
db.prepare("insert into results values (?)").run("old")
let active = 1, gate = 0, session = 0
const drain = new RuntimeRecycleDrainCoordinator({
  now: Date.now, ttlMs: 10000, armGatewayDrain: t => gate = t,
  releaseGatewayDrain: () => gate = 0, isGatewayDrainActive: t => gate > t,
  armSessionDrain: ttl => { session = Date.now() + ttl; return { accepted: !active, activeTurns: active } },
  releaseSessionDrain: () => session = 0, isSessionDrainActive: t => session > t,
  retireSessionDrain: () => { session = Infinity; return { accepted: !active, activeTurns: active } },
  activeIngress: () => 0, countDurableRunning: async () => active
})
const server = createServer(async (req, res) => {
  if (req.url === "/finish" && active === 1) {
    db.exec("commit"); active = 0; return res.end("finished")
  }
  const decision = await drain.attempt({ ownerToken: "isolated-smoke", mode: req.url.slice(1) })
  res.end(decision.retired ? "retired" : decision.supportsRetire ? "prepared" : decision.reason)
})
process.on("SIGTERM", () => { db.close(); process.exit(active ? 1 : 0) })
server.listen(18789, "127.0.0.1", () => console.log("active"))
setTimeout(() => process.exit(3), 60000).unref()
JS
chmod 444 "$scratch/active.mjs"
args=(--pull=never --network none --read-only --user 1000:1000 --cap-drop ALL
  --security-opt no-new-privileges --memory 780m --cpus 1 --pids-limit 96
  --tmpfs /tmp:rw,nosuid,nodev,size=32m -e HOME=/tmp
  -v "$scratch:/fixture:ro" -v "$scratch/db:/fixture/db:rw"
  --workdir /opt/openclaude --entrypoint /usr/local/bin/node)
cid=$(docker run -d "${args[@]}" -v "$release:/opt/openclaude:ro" "$old" /fixture/active.mjs)
[[ $(docker inspect -f '{{.Image}}' "$cid") == "$old" ]]
for _ in {1..50}; do
  [[ $(docker logs "$cid") == active ]] && break
  sleep .1
done
[[ $(docker logs "$cid") == active ]]
call() {
  docker exec "$cid" /usr/local/bin/node --input-type=module -e \
    'console.log(await (await fetch("http://127.0.0.1:18789/" + process.argv[1])).text())' "$1"
}
[[ $(call prepare) == active_turn ]]
selfhost_turn_probe "$new" "$next"
[[ $(call prepare) == active_turn && $(call finish) == finished ]]
[[ $(call prepare) == prepared && $(call retire) == retired ]]
docker stop -t 4 "$cid" >/dev/null
[[ $(docker inspect -f '{{.State.Status}}:{{.State.ExitCode}}' "$cid") == exited:0 ]]
docker rm "$cid" >/dev/null
cid=
docker run --rm "${args[@]}" -v "$next:/opt/openclaude:ro" "$new" --input-type=module -e '
  import assert from "node:assert/strict"
  import {createRequire} from "node:module"
  const require = createRequire("/opt/openclaude/packages/gateway/package.json")
  const db = new (require("better-sqlite3"))("/fixture/db/test.db")
  db.prepare("insert into results values (?)").run("new")
  const rows = db.prepare("select id from results order by rowid").pluck().all()
  assert.deepEqual(rows, ["old", "new"])
  assert.equal(db.pragma("integrity_check", {simple:true}), "ok")
  db.close()
  console.log(JSON.stringify({rows,integrity:"ok"}))
'
echo "PASS: $old@${release##*/} -> $new@${next##*/}; active x2, prepared, retired, exited:0, single writer"
