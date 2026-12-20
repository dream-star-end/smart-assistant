import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const scripts = fileURLToPath(new URL('../', import.meta.url))
const source = 'a'.repeat(40)
const imageId = 'sha256:' + 'b'.repeat(64)
const inputDigest = 'c'.repeat(64)
const read = path => readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const register = 'register_dual_slot_pending_bundle_transition "$NEXT" "$PREV" 81 B A 1'
const apply = 'apply_dual_slot_bundle_transition_if_pending B 81'
const commit = 'commit_dual_slot_bundle_transition_history "$NEXT" "$PREV" 81'
const rollback = 'rollback_dual_slot_bundle_transition_if_present 81'

// Launch a new process for each step. Only the real files can carry state
// across a restart: no simulated history, symlink flip or tuple writer.
function fixture(t, version = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-handoff-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prev = join(dir, 'rel-111111111-20261213-043121')
  const next = join(dir, 'rel-aaaaaaaaa-20261220-043121')
  const oldRT = join(dir, 'runtime/rel-333333333333')
  const newRT = version === 1 ? oldRT : join(dir, 'runtime/rel-444444444444')
  const oldBundle = join(dir, 'platform/bundles/555555555555')
  const newBundle = join(dir, 'platform/bundles/666666666666')
  const envFile = join(dir, 'fixture.env')
  const state = join(dir, 'pending.json')
  const current = join(dir, 'platform/current')
  const hist = join(dir, 'runtime-tuple.history')
  const refresh = join(dir, 'refresh')
  for (const path of [prev, next, oldRT, newRT, oldBundle, newBundle]) mkdirSync(path, { recursive: true })
  const save = (path, data) => writeFileSync(path, JSON.stringify(data) + '\n', { mode: 0o600 })
  save(join(next, '.complete'), { sourceCommit: source })
  save(join(prev, '.complete'), { sourceCommit: '1'.repeat(40) })
  for (const path of [oldRT, newRT, oldBundle, newBundle]) {
    save(join(path, 'MANIFEST.json'), {
      digest: path.slice(-12), inputDigest, sourceCommit: source, inputDigestProvenance: { imageId },
    })
  }
  symlinkSync('bundles/555555555555', current)
  writeFileSync(envFile, [
    'OC_RUNTIME_IMAGE=fixture.invalid/runtime:v5', 'OC_RUNTIME_IMAGE_ID=' + imageId,
    'OC_RUNTIME_RELEASE=' + oldRT, 'OC_PLATFORM_BUNDLE=' + oldBundle,
    'OC_EGRESS_SECRET=local-test-placeholder', 'UNRELATED=preserved', '',
  ].join('\n'), { mode: 0o600 })

  // Do not run any remote command or even contact a loopback listener. Decode
  // the exact production heredoc transport and execute it in this fixture.
  writeFileSync(join(dir, 'ssh'), `#!/bin/bash
set -euo pipefail
[[ $# == 2 && $1 == isolated && "$2" =~ ^bash[[:space:]]-s[[:space:]]--[[:space:]]([a-zA-Z0-9+/=]+)$ ]] || exit 101
exec /bin/bash -s -- "\${BASH_REMATCH[1]}"
`, { mode: 0o700 })
  writeFileSync(join(dir, 'curl'), `#!/bin/bash
set -euo pipefail
[[ "\${!#}" == http://127.0.0.1:18795/internal/v5/refresh-platform-bundle ]] || exit 102
while [[ $# -gt 0 && "$1" != --data-binary ]]; do shift; done
jq -e --arg bundle "$NEW_BUNDLE" '.bundlePath == $bundle' <<<"$2" >/dev/null
grep -Fqx "OC_RUNTIME_RELEASE=$NEW_RT" "$V5_ENV"
grep -Fqx "OC_PLATFORM_BUNDLE=$NEW_BUNDLE" "$V5_ENV"
[[ "$(readlink "$OC_HOTCFG_PLATFORM_ROOT/current")" == bundles/666666666666 ]]
echo refreshed >> "$ROOT/refresh"
reply="$NEW_RT"
if [[ -f "$ROOT/reject" ]]; then reply="$OLD_RT"; fi
jq -cn --arg rt "$reply" --arg image "$RUNTIME_IMAGE_ID" --argjson ver "$VER" '
  {ok:true,slot:"B",bundleRev:"666666666666"} +
  (if $ver == 2 then {runtimeRelease:$rt,runtimeImageId:$image} else {} end)'
`, { mode: 0o700 })

  function run(cmd, { fail = false, registering = false } = {}) {
    const result = spawnSync('/bin/bash', ['-c', `
set -euo pipefail
source "$SCRIPTS/lib/v5-commercial-bluegreen-stage.sh"
source "$RUNTIME_LIB"
DRY=0; KL_HOST=isolated; RELEASES_ROOT="$ROOT"
DS_phase=stable; DS_transition_step=0; DS_generation=81
DS_active_slot=B; DS_active_release="$NEXT"; DS_candidate_slot=""
HOTCFG_REMOTE_LIB="$RUNTIME_LIB"
hotcfg_ship_lib() { test -r "$RUNTIME_LIB"; }
assert_mutation_lease_alive() { [[ "$1" == finalize-bundle-flip ]]; }
slot_priv() { echo 18795; }
remote_env_get() { oc_hotcfg_env_get "$V5_ENV" "$1"; }
mark_deploy_recovery_required() { echo "$*" >&2; }
slot_priv_control_call() {
  [[ "$2" == GET && "$3" == /internal/v5/cutover-readiness* ]] || return 1
  local rt="$NEW_RT" rev=666666666666
  if [[ "$1" == A ]]; then rt="$OLD_RT"; rev=555555555555; fi
  jq -cn --arg slot "$1" --arg rt "$rt" --arg rev "$rev" --arg image "$RUNTIME_IMAGE_ID" '
    {ok:true,slot:$slot,platformBundleRev:$rev,runtimeRelease:$rt,runtimeImageId:$image,
     capabilities:{platformBundleRefreshSupported:true}}'
}
if [[ "$REGISTER" == 1 ]]; then
  COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=1
  COMMERCIAL_BUNDLE_DUAL_SLOT_OLD="$OLD_BUNDLE"; COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV=555555555555
  COMMERCIAL_BUNDLE_DUAL_SLOT_NEW="$NEW_BUNDLE"; COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV=666666666666
  BUILT_RUNTIME_RELEASE="$NEW_RT"
  if [[ "$VER" == 2 ]]; then
    COMMERCIAL_RUNTIME_DUAL_SLOT_CHANGE=1
    COMMERCIAL_RUNTIME_DUAL_SLOT_OLD="$OLD_RT"; COMMERCIAL_RUNTIME_DUAL_SLOT_NEW="$NEW_RT"
    COMMERCIAL_RUNTIME_DUAL_SLOT_SOURCE="$SOURCE"; COMMERCIAL_RUNTIME_DUAL_SLOT_DIGEST="$DIGEST"
  fi
fi
${cmd}
`], {
      cwd: dir, encoding: 'utf8', timeout: 45_000,
      env: {
        PATH: dir + ':/usr/bin:/bin', HOME: dir, ROOT: dir, SCRIPTS: scripts, VER: String(version),
        REGISTER: registering ? '1' : '0', SOURCE: source, DIGEST: inputDigest, RUNTIME_IMAGE_ID: imageId,
        V5_ENV: envFile, PREV: prev, NEXT: next, OLD_RT: oldRT, NEW_RT: newRT,
        OLD_BUNDLE: oldBundle, NEW_BUNDLE: newBundle, DUAL_SLOT_BUNDLE_TRANSITION_FILE: state,
        OC_HOTCFG_PLATFORM_ROOT: join(dir, 'platform'), OC_HOTCFG_RELEASES_ROOT: join(dir, 'runtime'),
        OC_HOTCFG_HISTORY: hist, RUNTIME_LIB: join(scripts, 'v5-runtime-release-lib.sh'),
      },
    })
    assert.ifError(result.error)
    assert.notEqual(result.status, null)
    if (fail) assert.notEqual(result.status, 0, cmd + ' must fail closed')
    else assert.equal(result.status, 0, cmd + '\n' + result.stdout + result.stderr)
    return result.stdout
  }
  function assertLive(changed) {
    const bundle = changed ? newBundle : oldBundle
    const lines = read(envFile).trim().split('\n')
    assert.equal(readlinkSync(current), 'bundles/' + bundle.slice(-12))
    assert.ok(lines.includes('UNRELATED=preserved'))
    assert.ok(lines.includes('OC_RUNTIME_IMAGE_ID=' + imageId))
    assert.deepEqual(lines.filter(s => s.startsWith('OC_PLATFORM_BUNDLE=')), ['OC_PLATFORM_BUNDLE=' + bundle])
    assert.deepEqual(lines.filter(s => s.startsWith('OC_RUNTIME_RELEASE=')), ['OC_RUNTIME_RELEASE=' + (changed ? newRT : oldRT)])
  }
  function begin() {
    run(register, { registering: true })
    const doc = json(state)
    assert.equal(doc.schemaVersion, version)
    assert.equal(doc.status, 'pending')
    assert.equal(doc.runtimeRelease, oldRT)
    if (version === 2) {
      assert.equal(doc.newRuntimeRelease, newRT)
      assert.equal(doc.candidateSourceCommit, source)
      assert.equal(doc.runtimeInputDigest, inputDigest)
    }
    assertLive(false)
    assert.equal(existsSync(hist), false)
  }
  function assertHistory() {
    const lines = read(hist).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.length, 2)
    const [before, after] = lines
    assert.deepEqual([before.transitionKind, before.release, before.bundle, before.masterRelease],
      ['prestate', oldRT, oldBundle, prev])
    assert.deepEqual([after.transitionKind, after.release, after.bundle, after.masterRelease, after.previousMasterRelease],
      ['joint', newRT, newBundle, next, prev])
    const checked = run('oc_hotcfg_history_last_committed "$OC_HOTCFG_HISTORY"')
    assert.equal(JSON.parse(checked).checksum, after.checksum)
    assert.equal(existsSync(state), false)
  }
  return { dir, run, begin, state, save, hist, refresh, newRT, assertLive, assertHistory }
}

for (const version of [1, 2]) {
  test('v' + version + ' joint commit persists one matching runtime and bundle', t => {
    const f = fixture(t, version)
    f.begin()
    f.run(apply)
    f.assertLive(true)
    assert.equal(json(f.state).status, 'applied')
    assert.equal(read(f.refresh).trim(), 'refreshed')
    f.run(commit)
    f.assertHistory()
  })
}

test('v2 stale runtime acknowledgement compensates before returning and preserves rollback evidence', t => {
  const f = fixture(t)
  f.begin()
  writeFileSync(join(f.dir, 'reject'), '')
  f.run(apply, { fail: true })
  assert.equal(read(f.refresh).trim(), 'refreshed')
  f.assertLive(false)
  assert.equal(json(f.state).status, 'applying')
  f.run(rollback)
  f.assertLive(false)
  assert.equal(existsSync(f.state), false)
  assert.equal(json(f.hist).transitionKind, 'prestate')
})

test('v2 explicit abort restores the old tuple even after successful apply', t => {
  const f = fixture(t)
  f.begin()
  f.run(apply)
  f.assertLive(true)
  f.run(rollback)
  f.assertLive(false)
  assert.equal(existsSync(f.state), false)
  assert.equal(json(f.hist).transitionKind, 'prestate')
})

test('v2 process restart and lost cleanup acknowledgement replay without duplicate history', t => {
  const f = fixture(t)
  f.begin()
  f.run(apply)
  const applied = json(f.state)
  f.save(f.state, { ...applied, status: 'applying' })
  f.run(apply)
  f.run(apply)
  f.assertLive(true)
  f.run('reconcile_dual_slot_bundle_transition_on_stable')
  f.assertHistory()
  f.save(f.state, applied)
  f.run('reconcile_dual_slot_bundle_transition_on_stable')
  f.assertHistory()
})

test('v2 rejects post-registration input digest drift before flipping', t => {
  const f = fixture(t)
  f.begin()
  const manifest = join(f.newRT, 'MANIFEST.json')
  f.save(manifest, { ...json(manifest), inputDigest: '0'.repeat(64) })
  f.run(apply, { fail: true })
  f.assertLive(false)
  assert.equal(existsSync(f.refresh), false)
  assert.equal(json(f.state).status, 'pending')
})

test('v2 finalize resume rejects a lost or downgraded journal even after earlier bundle apply', t => {
  const f = fixture(t)
  const operation = 'DS_operation_id=p3-deploy-bg-rt-20261220T043121Z-999'
  f.begin()
  f.run(`${operation}; verify_pending_runtime_candidate B 81 "$NEXT"; ${apply}`)
  const applied = json(f.state)
  assert.equal(applied.status, 'applied')
  const downgraded = { ...applied, schemaVersion: 1 }
  for (const key of ['newRuntimeRelease', 'candidateSourceCommit', 'runtimeInputDigest']) delete downgraded[key]
  rmSync(f.state)
  for (const replacement of [null, downgraded]) {
    if (replacement) f.save(f.state, replacement)
    // Only the durable operation ID survives. The checkpoint must reject
    // before resuming Step 6, not rely on a later bundle or history failure.
    f.run(`
source "$SCRIPTS/lib/deploy-v5/12-p3-cohort-lanes.sh"
${operation}
DS_phase=finalizing; DS_transition_step=6
DS_active_slot=A; DS_active_release="$PREV"; DS_candidate_slot=B; DS_candidate_release="$NEXT"
ssh() { [[ "$1" == isolated && "$2" == *oc-build* ]] && echo 'aaaaaaaaa' || command ssh "$@"; }
mark_deploy_recovery_required() { echo "$1" >> "$ROOT/recovery"; }
ds_cas_or_die() { touch "$ROOT/cas"; exit 90; }
finalize_run_steps B A
`, { fail: true })
    const marker = join(f.dir, 'recovery')
    assert.match(read(marker), /finalize cannot verify isolated runtime/)
    rmSync(marker)
    assert.equal(existsSync(join(f.dir, 'cas')), false)
    assert.equal(read(f.refresh).trim(), 'refreshed')
    assert.equal(json(f.hist).transitionKind, 'prestate')
    assert.deepEqual(existsSync(f.state) ? json(f.state) : null, replacement)
    f.assertLive(true)
  }
})
