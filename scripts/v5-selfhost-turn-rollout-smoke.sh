#!/usr/bin/env bash
# Run on an isolated, precompiled selfhost worktree: <immutable image ID> <npm node_modules> [--bridge|--port|--workers|--driver].
# Only dist, package metadata, dependency tree and a disposable platform fixture are mounted.
set -euo pipefail
image="${1:?pass a locally cached sha256 image id}"
deps="$(realpath -e "${2:?pass npm node_modules directory}")"
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ && -d "$deps" && "$deps" == */node_modules ]]
root="$(mktemp -d)"
workers=()
cleanup() {
  for nonce in "${workers[@]}"; do
    timeout 6s docker stop -t 2 "oc-v5-turn-plan-$nonce" >/dev/null 2>&1 || :
  done
  find "$root" -depth -delete
}
trap cleanup EXIT
mode="${3:-hot}"
drill="$mode"
if [[ "$drill" == --workers || "$drill" == --driver ]]; then mode=--port; fi
[[ "$mode" == hot || "$mode" == --bridge || "$mode" == --port ]]
fixture="$root/turn-generations"
mkdir -m 0755 "$fixture"
chmod 0755 "$root"
dist=packages/gateway/dist
# Build a *different* candidate from a disposable copy, without changing
# any boot files or trusting a manually assigned ABI. Never mount the copy.
node --input-type=module - "$root/candidate" "$mode" "$drill" <<'BUILD'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as esbuild from 'esbuild'
import { buildTurnGeneration } from './packages/cli/scripts/build-turn-generation.mjs'
const root = process.argv[2]
const driver = process.argv[4] === '--driver'
const port = process.argv[3] === '--port'
const dist = 'packages/gateway/dist'
const packages = ['gateway', 'protocol', 'storage', 'kernel', 'plugin-sdk', 'cli', 'mcp-memory']
for (const file of ['package.json', 'package-lock.json', 'claude-code-best/dist/cli.js',
  ...packages.flatMap(p => ['package.json', 'dist'].map(f => join('packages', p, f)))]) {
  if (!existsSync(file)) continue
  const dest = join(root, file)
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(file, dest, { recursive: true, filter: f => f !== 'packages/cli/dist/.precompiled-ok' })
}
const walk = dir => readdirSync(dir, { withFileTypes: true })
  .flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
const read = (base, name) => readFileSync(join(base, dist, name), 'utf8')
for (const [module, from, to] of [
  ...(driver ? [['session/turnUnits/engineDriver', 'const turn = port.submit();',
    'const turn = port.submit(); if (!turn) throw new Error("missing candidate run");']] : []),
  ['contracts/peekProjection', 'slice(0, 240)', 'slice(0, 239)'],
  ['inbound/appDevelopmentMode', 'scope="current-turn"', 'scope="smoke-turn"'],
  ['inbound/appDevelopmentMode', 'http://localhost:', 'http://127.0.0.1:'],
  ['inbound/buildModeSkills', 'native_preview.py', 'smoke_preview.py'],
  // The B reply arrives only AFTER rollback. A marker in the candidate's
  // actual parser proves which generation consumed it, not just admission.
  ...(port ? [['ccbMessageParser', '? delta.text : JSON.stringify(delta.text)',
    '? decorate(delta.text) : JSON.stringify(delta.text)']] : []),
]) {
  const file = module + '.js'
  const body = read(root, file)
  assert.ok(body.includes(from), module)
  writeFileSync(join(root, dist, file), body.replace(from, to))
}
if (port) {
  const unit = 'session/turnUnits/drill.js'
  assert.ok(!existsSync(join(dist, unit)))
  mkdirSync(dirname(join(root, dist, unit)), { recursive: true })
  writeFileSync(join(root, dist, unit), 'export function decorate(text) { return "candidate:" + text }')
  const parser = join(root, dist, 'ccbMessageParser.js')
  writeFileSync(parser, 'import { decorate } from "./' + unit + '"\n' + readFileSync(parser, 'utf8'))
}
await buildTurnGeneration({ root, esbuild, walk })
assert.equal(read(root, 'turn-core.abi'), read('.', 'turn-core.abi'), 'host ABI changed: check workflow/projection edits and use a clean precompiled worktree, not a finalized release with extra CLI artifacts')
assert.notEqual(read(root, 'turn-core.mjs'), read('.', 'turn-core.mjs'))
if (process.argv[3] === '--bridge' || port) {
  const unrelated = join(root, dist, port ? 'assistant/clusterRuntime.js' : 'routes/workspaceApi.js')
  writeFileSync(unrelated, readFileSync(unrelated, 'utf8') + '\nexport const unrelated = true;\n')
  await buildTurnGeneration({ root, esbuild, walk })
  assert.notEqual(read(root, 'turn-core.abi'), read('.', 'turn-core.abi'))
  if (port) {
    const proof = base => {
      const code = read(base, 'turn-core.mjs')
      const legacy = /^\/\/ oc-turn-execution-v1 ([a-f0-9]{64}) ([a-f0-9]{64})$/m.exec(code)
      const receipt = /^\/\/ oc-turn-port-v1 ([a-f0-9]{64}) ([a-f0-9]{64})$/m.exec(code)
      assert.ok(legacy && receipt, 'both execution receipts are required')
      assert.equal(legacy[1], read(base, 'turn-core.abi').trim())
      assert.equal(receipt[1], legacy[1])
      return { legacy: legacy[2], port: receipt[2] }
    }
    const before = proof('.'), after = proof(root)
    assert.notEqual(before.legacy, after.legacy, 'the legacy bridge must not satisfy this drill')
    assert.equal(before.port, after.port, 'disjoint host edits must preserve the execution port')
    if (driver) {
      // Real adapter drift: the old host may never evaluate this graph.
      const file = join(root, dist, 'engine/codexTurnExecution.js')
      writeFileSync(file, readFileSync(file, 'utf8') + '\nthrow new Error("foreign adapter executed");\n')
      await buildTurnGeneration({ root, esbuild, walk })
      const changed = proof(root)
      assert.notEqual(before.port, changed.port)
      assert.notEqual(before.legacy, changed.legacy)
      const identity = base => read(base, 'turn-core.mjs').match(/\n\/\/ oc-engine-driver-v1 \w+ (\w+) /)[1]
      assert.notEqual(identity('.'), identity(root))
    }
  }
}
BUILD
candidate="$root/candidate/$dist/turn-core.mjs"
abi="$(cat "$root/candidate/$dist/turn-core.abi")"
sha="$(sha256sum "$candidate" | cut -d' ' -f1)"
install -m 0444 "$candidate" "$fixture/$sha.mjs"
printf '{"version":1,"release":"rel-222222222222","image":"%s","boot":"123456789abc","abi":"%s","sha256":"%s","imageReady":true,"bundle":"ab0123456789"}\n' \
  "$image" "$abi" "$sha" >"$fixture/current.json"
chmod 0444 "$fixture/current.json"
# Exercise a real atomic pointer rollback from the host. The gateway keeps a
# read-only bind of the fixture and never sees a writable platform directory.
if [[ "$mode" == --port ]]; then
  base_sha="$(sha256sum "$dist/turn-core.mjs" | cut -d' ' -f1)"
  install -m 0444 "$dist/turn-core.mjs" "$fixture/$base_sha.mjs"
  printf '{"version":1,"release":"rel-111111111111","image":"%s","boot":"123456789abc","abi":"%s","sha256":"%s","imageReady":true,"bundle":"ab0123456789"}\n' \
    "$image" "$(cat "$dist/turn-core.abi")" "$base_sha" >"$root/rollback.json"
  chmod 0444 "$root/rollback.json"
fi
if [[ "$drill" == --workers || "$drill" == --driver ]]; then
  # Two disposable planners, no user volume. Force a boot mismatch as
  # well as a different full ABI, with an identical execution contract.
  source scripts/lib/v5-selfhost-turn-rollout.sh
  mkdir -p "$root/base/$dist"
  cp -r "$dist"/{turn-core.mjs,session,transport} "$root/base/$dist/"
  cp packages/gateway/package.json "$root/base/packages/gateway/"
  new="$(selfhost_turn_plan_start "$fixture" "$image" "$root/candidate" "$sha")"
  workers+=("$new")
  old="$(selfhost_turn_plan_start "$fixture" "$image" "$root/base" "$base_sha")"
  workers+=("$old")
  selfhost_turn_pointer "$fixture" "$(jq -c --arg p "$new" '.planner=$p|.boot="abcdef123456"' "$fixture/current.json")"
  jq -c --arg p "$old" '.planner=$p' "$root/rollback.json" >"$root/revert.json"
  chmod 0444 "$root/revert.json"
  mv -f "$root/revert.json" "$root/rollback.json"
fi
observe_rollout() {
  local line
  while IFS= read -r line; do
    if [[ "$mode" == --port && "$line" == OC_SMOKE_ROLLBACK ]]; then
      mv -Tf "$root/rollback.json" "$fixture/current.json"
    else
      printf '%s\n' "$line"
    fi
  done
}
mounts=(-v "$deps:/opt/openclaude/node_modules:ro" -v "$fixture:/run/oc/platform/turn-generations:ro")
# The private build tree may belong to the container user. Stage a sealed
# boot receipt just as the release packager would; never chown the worktree
# or relax the loader's root/permissions check for the drill.
for name in turn-core.abi turn-core.mjs; do
  [[ -f "$dist/$name" && ! -L "$dist/$name" ]]
  install -m 0444 "$dist/$name" "$root/$name"
  [[ "$(stat -c %u "$root/$name")" == 0 ]]
  mounts+=(-v "$root/$name:/opt/openclaude/$dist/$name:ro")
done
for p in packages/* packages/channels/*; do
  if [[ -f "$p/package.json" && -d "$p/dist" ]]; then
    mounts+=(-v "$PWD/$p/package.json:/opt/openclaude/$p/package.json:ro"
      -v "$PWD/$p/dist:/opt/openclaude/$p/dist:ro")
  fi
done
timeout -k 3s 60s docker run --rm --pull=never --network none --read-only -i \
  --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges \
  --memory 900m --cpus 1 --pids-limit 96 --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  -e HOME=/tmp -e OPENCLAUDE_HOME=/tmp/oc -e "SMOKE_MODE=$drill" \
  -e "OC_TURN_RUNTIME_BASE=rel-111111111111|$image|123456789abc" \
  "${mounts[@]}" --workdir /opt/openclaude --entrypoint /usr/local/bin/node \
  "$image" --conditions=openclaude-precompiled --input-type=module - <<'JS' | observe_rollout
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { SessionManager } from './packages/gateway/dist/sessionManager.js'
import { turnRuntime, isTurnCore } from './packages/gateway/dist/session/turnGeneration.js'
import { EventEmitter } from 'node:events'
import { CcbAdapter } from './packages/gateway/dist/engine/ccbAdapter.js'
import { promptPrivacyFingerprint } from './packages/gateway/dist/promptPrivacyPolicy.js'
import { DEFAULT_PROMPT_PRIVACY } from './packages/protocol/dist/index.js'
import { PLATFORM_ROUTES } from './packages/gateway/dist/routes/platform.js'
import { readFile } from 'node:fs/promises'
setTimeout(() => process.exit(2), 30000).unref()
const pointer = JSON.parse(await readFile('/run/oc/platform/turn-generations/current.json', 'utf8'))
const sm = new SessionManager({version:1, agents:{}, channels:{}, gateway:{}, sessions:{}, auth:{mode:'subscription'}})
const driver = process.env.SMOKE_MODE === "--driver"
const calls = []
const finish = new Map()
const outputs = []
const finals = []
// Real SessionManager, CCB adapter, submit + retry + terminal handling.
// Only the model transport is synthetic and no user volume is present.
class Runner extends EventEmitter {
  isRunning = true
  lastActivityAt = Date.now()
  promptPolicyFingerprint = promptPrivacyFingerprint(DEFAULT_PROMPT_PRIVACY, undefined)
  setPromptPrivacy(p) { this.policy = p }
  clearPromptPrivacy() { this.policy = undefined }
  assertPromptPrivacyStopped() { assert.ok(!this.isRunning) }
  setConsultTurn() {}
  setTraceId() {}
  pinBoxNativeHarness() { return 'ccb' }
  async start() { this.isRunning = true }
  async shutdown() { this.isRunning = false }
  async waitForOutputDrain() {}
  interrupt() { throw new Error('unexpected turn interruption') }
  async submit(input) {
    const key = this.key
    const projection = sm.snapshotPeekProjection()
    const sample = [{role:'assistant', text:'x'.repeat(250)}]
    const newCore = key === 'B' && !driver
    assert.equal(projection.project(sample, 1, false)[0].text.length, newCore ? 239 : 240)
    assert.ok(JSON.stringify(input).includes(newCore ? 'smoke-turn' : 'current-turn'))
    calls.push([key, driver ? !!turnRuntime().pinnedDriver() : !!turnRuntime().pinned()])
    finish.set(key, () => {
      this.emit('message', {type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:key+'-output'}}})
      this.emit('message', {type:'result',total_cost_usd:0,usage:{},is_error:false})
    })
  }
}
const submit = key => {
  const runner = new Runner()
  runner.key = key
  const session = { sessionKey:'agent:main:webchat:dm:'+key, agentId:'main',channel:'webchat',peerId:key,
    title:key, startedAt:Date.now(), runner:new CcbAdapter({},runner), ccbSessionId:'smoke-'+key,
    lock:Promise.resolve(), lastUsedAt:0, totalCostUSD:0, totalInputTokens:0, totalOutputTokens:0,
    totalCacheReadTokens:0, totalCacheCreationTokens:0, turns:0, _lastCcbCumulativeCost:0,
    toolUseIdToName:new Map(), executionTarget:{kind:'local'}, providerTag:'ccb' }
  sm.sessions.set(session.sessionKey,session)
  return sm.submit(session,'Hello '+key, event => {
    if (event.kind === 'block' && event.block.kind === 'text') outputs.push(event.block.text)
    if (event.kind === 'final') finals.push(key)
    if (event.kind === 'error') throw new Error(event.error)
  }, undefined, undefined, undefined, undefined, { buildMode: 'website', readOnly: true })
}
const until = async key => {
  for(let i=0;i<200 && !finish.has(key);i++) await delay(50)
  assert.ok(finish.has(key),'model never called: '+key)
}
const a = submit('A')
await until('A')
const workers = driver || process.env.SMOKE_MODE === '--workers'
const port = process.env.SMOKE_MODE === '--port' || workers
const bridge = process.env.SMOKE_MODE === '--bridge' || port
const selected = () => driver ? turnRuntime()?.health().engineDriver?.target : turnRuntime()?.health().active
for (let i=0; i<200 && selected() !== pointer.release; i++) await delay(50)
const lane = turnRuntime()
assert.equal(sm.getTurnRuntime(), lane)
assert.equal(selected(), pointer.release, JSON.stringify(lane?.health()))
assert.equal(lane.health().state, driver ? 'incompatible' : workers ? 'portable' : bridge ? 'bridged' : 'ready')
assert.equal(lane.health().liveFactories, driver ? undefined : 1)
if (driver) {
  assert.equal(lane.health().active, lane.health().base)
  assert.equal(lane.health().engineDriver.starts, 0)
}
assert.equal(lane.health().imports, 0)
assert.equal(lane.serves(pointer.release), !bridge)
if (!driver) assert.ok(isTurnCore(await import('/run/oc/platform/turn-generations/'+pointer.sha256+'.mjs')))
assert.equal(lane.health().oldCalls, 1)
if (!bridge) {
  const route = PLATFORM_ROUTES.find(r => r.id === 'POST /internal/v3/runtime-recycle-drain')
  const answer = await new Promise(resolve => route.handle({
    sessions: sm,
    checkInboundBypass: () => true,
    sendJson: (_, code, data) => resolve([code,data.reason]),
  }, {headers:{'x-openclaude-turn-target':pointer.release}}, {}, new URL('http://localhost/'), true))
  assert.deepEqual(answer,[409,'turn_runtime_ready'])
}
const b = submit('B')
await until('B')
if (workers) {
  if (driver) {
    assert.equal(lane.health().engineDriver.digest, pointer.sha256)
    assert.equal(lane.health().engineDriver.starts, 1)
    assert.equal(lane.health().engineDriver.requests, 1)
    console.log('driver at submit', lane.health().engineDriver)
  } else assert.equal(lane.health().portableDigest, pointer.sha256)
  assert.ok(lane.health().planner.remote >= 1)
  assert.equal(lane.health().planner.open, 1)
}
if (port) {
  assert.equal(lane.health().pinnedSessions, 2)
  console.log('OC_SMOKE_ROLLBACK')
  for (let i=0; i<200 && lane.health().state !== 'boot'; i++) await delay(50)
  assert.equal(lane.health().state, 'boot')
  assert.equal(lane.health().active, 'rel-111111111111')
  assert.equal(lane.health().oldCalls, 1)
  const c = submit('C')
  await until('C')
  assert.equal(lane.health().pinnedSessions, 3)
  if (workers) {
    assert.ok(lane.health().planner.remote >= 2)
    assert.equal(lane.health().planner.open, 2)
    assert.equal(lane.health().planner.localFallbacks, 0)
    assert.equal(lane.health().liveFactories, driver ? undefined : 1)
  }
  finish.get('C')()
  await c
  assert.equal(lane.health().oldCalls, 1)
}
finish.get('B')()
await b
assert.equal(lane.health().oldCalls, port ? 0 : 1)
finish.get('A')()
await a
await sm.awaitPendingPersistence()
assert.deepEqual(calls,port ? [['A',false],['B',true],['C',false]] : [['A',false],['B',true]])
assert.deepEqual(outputs,port ? ['C-output',driver ? 'B-output' : 'candidate:B-output','A-output'] : ['B-output','A-output'])
assert.deepEqual(finals,port ? ['C','B','A'] : ['B','A'])
assert.equal(lane.health().pinnedSessions, 0)
if (port) assert.equal(lane.health().liveFactories, undefined)
if (workers) assert.equal(lane.health().planner.open, 0)
console.log('PASS: SessionManager.submit A=boot, B=candidate' + (port ? ', C=rollback' : ''), calls, outputs, lane.health())
process.exit(0)
JS
