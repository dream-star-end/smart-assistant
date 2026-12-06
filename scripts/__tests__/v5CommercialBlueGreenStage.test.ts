import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  type CutoverControlDeps,
  handleCutoverControlRequest,
} from '../../packages/commercial/src/deploy/cutoverReadiness.ts'
import { createCutoverInFlightTracker } from '../../packages/commercial/src/logging/cutoverInFlight.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const deployScript = path.join(root, 'scripts/deploy-v5.sh')
const caddyApplyScript = path.join(root, 'scripts/v5-caddy-apply.sh')
const unitAService = path.join(root, 'deploy/v5/openclaude-v5.service')

const tempDirs: string[] = []
const closeables: Array<() => Promise<void>> = []

afterEach(async () => {
  while (closeables.length > 0) {
    const close = closeables.pop()
    if (close) await close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

function runBash(script: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync('bash', ['-c', script], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      ALLOW_ANY_BRANCH: '1',
      ...extraEnv,
    },
  })
}

function runBashAsync(script: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('bash', ['-c', script], {
      cwd: root,
      env: { ...process.env, ALLOW_ANY_BRANCH: '1', ...extraEnv },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

describe('P2-A commercial blue-green staged cutover (OCV5-963)', () => {
  test('CLI parses --stage=prewarm / --stage=cutover / --keep-old-standby-sec / --help and rejects invalid combos (B2)', () => {
    const help = runBash(`bash '${deployScript}' --help`)
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /--stage=prewarm/)
    assert.match(help.stdout, /--stage=cutover/)
    assert.match(help.stdout, /--keep-old-standby-sec=<N>/)

    const prewarmVars = runBash(`
set -euo pipefail
set -- --stage=prewarm --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s DIST=%s EGRESS=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$WITH_DIST" "$RESTART_EGRESS" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(prewarmVars.status, 0, prewarmVars.stderr)
    assert.equal(prewarmVars.stdout.trim(), 'MODE=canary STAGE=prewarm DIST=1 EGRESS=0 STANDBY=0')

    const cutoverDefault = runBash(`
set -euo pipefail
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(cutoverDefault.status, 0, cutoverDefault.stderr)
    assert.equal(cutoverDefault.stdout.trim(), 'MODE=finalize STAGE=cutover STANDBY=900')

    for (const badArgs of [
      '--stage=bogus',
      '--stage=prewarm --egress',
      '--stage=cutover --keep-old-standby-sec=-1',
      '--stage=cutover --keep-old-standby-sec=abc',
      '--stage=prewarm --keep-old-standby-sec=300',
    ]) {
      const bad = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
bash '${deployScript}' ${badArgs}
`)
      assert.equal(bad.status, 2, `expected exit 2 for ${badArgs}, got ${bad.status}: ${bad.stderr}`)
    }
  })

  test('B1: smoke_candidate_healthz accepts real /healthz payload and rejects wrong slot, enabled agentRuntime, empty, and whitespace-only ("   ") bodies', () => {
    const realHealthyB = JSON.stringify({
      ok: true,
      channel: 'v5',
      slot: 'B',
      deps: { sessionsDb: 'ok' },
      runtime: {
        channel: 'v5',
        controlPlaneEnabled: true,
        autoMigrate: false,
        agentRuntime: 'disabled',
        containerRuntime: 'enabled',
        capabilities: ['sessions-store-pg-v1', 'dual-master-v1'],
        schedulers: [],
        leadership: { state: 'standby', slot: 'B' },
      },
    })

    const okRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
timeout() { shift 2; "$@"; }
ssh() { printf '%s\n' '${realHealthyB}'; }
smoke_candidate_healthz 18795 B
`)
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout)

    const badBodies = [
      '',
      '   ',
      '\t\n  ',
      'null',
      JSON.stringify({ ...JSON.parse(realHealthyB), slot: 'A' }),
      JSON.stringify({
        ...JSON.parse(realHealthyB),
        runtime: { ...JSON.parse(realHealthyB).runtime, agentRuntime: 'enabled' },
      }),
      JSON.stringify({
        ok: true,
        channel: 'v5',
        slot: 'B',
        agentRuntime: 'disabled',
        deps: { sessionsDb: 'ok' },
        runtime: { leadership: { state: 'standby', slot: 'B' } },
      }),
    ]
    for (const raw of badBodies) {
      const badRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
timeout() { shift 2; "$@"; }
ssh() { printf '%s' "$RAW_BODY"; }
smoke_candidate_healthz 18795 B
`, { RAW_BODY: raw })
      assert.notEqual(badRes.status, 0, `expected failure for healthz body ${JSON.stringify(raw)}`)
    }
  })

  test('B2: prewarm reserves g+1 at unroutable step=4 before verification, blocks --promote on prewarm-only READY, and recovers to stable on capability failure', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-prewarm-r3-'))
    tempDirs.push(dir)
    const traceFile = path.join(dir, 'prewarm.trace')
    const prewarmState = path.join(dir, '.prewarm-only.state')
    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(fakeSsh, 0o755)

    // 1) Prewarm reserves generation=8 at step=4 BEFORE running verification matrix (so sponsorship SQL matches!),
    //    NEVER touches Caddy, writes .prewarm-only.state, and promote() refuses it!
    const liveOk = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --stage=prewarm --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; OC_CANARY_INTERNAL_UIDS='42,99'
PREWARM_ONLY_STATE_FILE='${prewarmState}'
DS_phase=stable; DS_active_slot=A; DS_active_release='${dir}'; DS_generation=7; DS_transition_step=0
ACTIVE_SRC=/opt/openclaude/v5-src-a
resolve_active_lane() { :; }
assert_bluegreen_layout() { :; }
bg_current_release() { echo '${dir}'; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
resolve_release_source_commit() { echo 1111111111111111111111111111111111111111; }
assert_p3_preserved_tuple_matches_candidate() { :; }
prepare_live_baseline_safety() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
build_release() { BUILT_RELEASE='${dir}'; }
assert_release_baseline_security() { :; }
knowledge_planet_plugin_assert_release_compatible() { :; }
weibo_plugin_assert_release_compatible() { :; }
bind_emergency_candidate_release() { :; }
assert_release_capability_for_sessions_pg() { :; }
assert_lossless_turn_tape_floor() { :; }
assert_model_authority_floor() { :; }
assert_direct_turn_timeline_pair() { :; }
assert_web_storage_rollback_transition() { :; }
sync_assets_to_pool() { :; }
cancel_slot_standby_stop_timer() { :; }
prepare_idle_candidate_slot_for_release() { :; }
init_candidate_slot() { :; }
start_candidate_unit_and_wait() { :; }
verify_slot_running_release() { :; }
smoke_candidate_healthz() { :; }
capability_matrix_preflight() { :; }
run_candidate_release_verification() { printf 'REGRESSION_GEN:%s:DS_GEN:%s\n' "$3" "$DS_generation" >> '${traceFile}'; }
minimum_functional_core() { printf 'MFC:%s:%s\n' "$1" "$3" >> '${traceFile}'; }
assert_mutation_lease_alive() { return 0; }
mutation_lease_live() { return 0; }
caddy_render_reload() { printf 'FORBIDDEN_CADDY\n' >> '${traceFile}'; return 99; }
ds_cas_or_die() {
  printf 'CAS:%s\n' "$1" >> '${traceFile}'
  if [[ "$1" == *"generation=8"* ]]; then DS_generation=8; fi
  if [[ "$1" == *"transition_step=10"* ]]; then DS_transition_step=10; DS_phase=canary; DS_candidate_slot=B; fi
}
prewarm_candidate_slot
test -f '${prewarmState}'
# Verify promote() refuses prewarm-only READY candidate!
set +e
(
  PROMOTE_PCT=10; MODE=promote; DS_candidate_release='${dir}'
  promote
)
prc=$?
set -e
echo "PROMOTE_PREWARM_RC=$prc"
`)
    assert.equal(liveOk.status, 0, liveOk.stderr || liveOk.stdout)
    assert.match(liveOk.stdout, /PROMOTE_PREWARM_RC=1/)
    const trace = await readFile(traceFile, 'utf8')
    assert.doesNotMatch(trace, /FORBIDDEN_CADDY/)
    assert.match(trace, /CAS:generation=8.*transition_step=4/)
    assert.match(trace, /REGRESSION_GEN:8:DS_GEN:8/)
    assert.ok(
      trace.indexOf('transition_step=4') < trace.indexOf('REGRESSION_GEN:8:DS_GEN:8') &&
        trace.indexOf('REGRESSION_GEN:8:DS_GEN:8') < trace.indexOf('transition_step=10'),
      `expected gen=8 reserved at step=4 -> verification with DS_GEN=8 -> READY step=10, got:\n${trace}`,
    )

    // 2) Capability failure inside assert_release_capability_for_sessions_pg returns non-zero & triggers recover_canary_prep (no stuck canary/step1!)
    const capTrace = path.join(dir, 'cap-fail.trace')
    const capEnvFile = path.join(dir, 'cap-v5.env')
    await writeFile(capEnvFile, 'OC_SESSIONS_STORE=pg\n')
    const capFail = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --stage=prewarm --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${capEnvFile}'
DS_phase=stable; DS_active_slot=A; DS_active_release='${dir}'; DS_generation=7; DS_transition_step=0
ACTIVE_SRC=/opt/openclaude/v5-src-a
resolve_active_lane() { :; }
assert_bluegreen_layout() { :; }
bg_current_release() { echo '${dir}'; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
resolve_release_source_commit() { echo 1111111111111111111111111111111111111111; }
assert_p3_preserved_tuple_matches_candidate() { :; }
prepare_live_baseline_safety() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
build_release() { BUILT_RELEASE='${dir}'; }
assert_release_baseline_security() { :; }
knowledge_planet_plugin_assert_release_compatible() { :; }
weibo_plugin_assert_release_compatible() { :; }
bind_emergency_candidate_release() { :; }
mutation_lease_live() { return 0; }
ds_cas_or_die() { printf 'CAS:%s\n' "$1" >> '${capTrace}'; }
recover_canary_prep() { printf 'RECOVER_AFTER_CAP_FAIL:%s:SKIP_STOP=%s\n' "$1" "$PREWARM_SKIP_UNIT_STOP" >> '${capTrace}'; CANDIDATE_PREP_RECOVERED=1; }
prewarm_candidate_slot
`)
    assert.equal(capFail.status, 1)
    const cTrace = await readFile(capTrace, 'utf8')
    assert.match(cTrace, /RECOVER_AFTER_CAP_FAIL:B:SKIP_STOP=1/)
  })

  test('B3a + B3b: lossless OpenSSH sh -c transport against REAL cutoverReadiness server (capability negotiation, POST ownerId, GET fenceOwnerId, lease-gated force, parent EXIT remote takeover)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-real-fence-'))
    tempDirs.push(dir)
    const envFile = path.join(dir, 'commercial-v5.env')
    const remoteFenceState = path.join(dir, '.cutover-fence.state')
    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeFile(envFile, 'OC_EGRESS_SECRET=real-server-secret-987\n')

    // Fake ssh that faithfully replays OpenSSH's `sh -c "$*"` command-string concatenation!
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(fakeSsh, 0o755)

    // Start REAL handleCutoverControlRequest server!
    const tracker = createCutoverInFlightTracker()
    const deps: CutoverControlDeps = {
      slot: 'A',
      secret: 'real-server-secret-987',
      verifySecret: (a, b) => a === b,
      getLeadership: () => ({ state: 'leader', slot: 'A', generation: 4, leasePid: process.pid }),
      getControlListener: () => ({
        status: () => ({ privateBound: true, vipBound: true, vipDesired: true }),
        isVipOwner: () => true,
      }),
      desiredWatch: {
        current: () => ({
          activeSlot: 'A',
          desiredLeaderSlot: 'A',
          desiredControlSlot: 'A',
          phase: 'finalizing',
          generation: 4,
        }),
        refreshNow: async () => ({
          activeSlot: 'A',
          desiredLeaderSlot: 'A',
          desiredControlSlot: 'A',
          phase: 'finalizing',
          generation: 4,
        }),
      },
      tracker,
      getActiveBrowserWs: () => 0,
      drainBrowserWebSockets: () => 0,
      getContainerLinkEnabled: () => true,
    }
    const server = createServer((req, res) => {
      if (!handleCutoverControlRequest(req, res, deps)) {
        res.statusCode = 404
        res.end('{}')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const privPort = (server.address() as AddressInfo).port
    closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    // 1) Full end-to-end: negotiate capabilities -> enable fence -> drain readiness -> parent EXIT takeover (cleared shell memory!) -> unfence verified!
    const res = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-real-1'
OP='op-real-1'; DS_generation=4
slot_priv() { echo '${privPort}'; }
mutation_lease_live() { return 0; }

assert_slot_owned_fence_capability A
slot_set_cutover_fence A true
test -f '${remoteFenceState}'
wait_for_cutover_readiness_drain A 5 'op-real-1:gen-4'

# Simulate parent EXIT with EMPTY subshell memory variables -> MUST take over from remote .cutover-fence.state!
CUTOVER_FENCED_SLOT=""
CUTOVER_FENCE_OWNER_ID=""
unfence_cutover_slot_if_needed "" "" 0
test ! -e '${remoteFenceState}'
echo 'REAL_SERVER_E2E_OK'
`)
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.match(res.stdout, /REAL_SERVER_E2E_OK/)
    assert.equal(tracker.isFencing(), false)

    // 2) Negative control: unleased process calling force unfence MUST fail closed!
    tracker.setFencing(true, { ownerId: 'active-op:gen-5', ttlMs: 60_000 })
    const unleasedForce = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
slot_priv() { echo '${privPort}'; }
mutation_lease_live() { return 1; }
unfence_cutover_slot_if_needed A "" 1
`)
    assert.notEqual(unleasedForce.status, 0, 'unleased process MUST NOT force-unfence')
    assert.equal(tracker.isFencing(), true, 'active owned fence must remain untouched!')
    tracker.reset()

    // 3) Negative control: legacy server without ?capabilities=1 support -> capability check fails closed before enabling fence!
    const legacyServer = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, slot: 'A', fencing: false, nonSurvivableInFlight: 0 }))
    })
    await new Promise<void>((resolve) => legacyServer.listen(0, '127.0.0.1', resolve))
    const legacyPort = (legacyServer.address() as AddressInfo).port
    closeables.push(() => new Promise<void>((resolve) => legacyServer.close(() => resolve())))

    const legacyProbe = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
slot_priv() { echo '${legacyPort}'; }
assert_slot_owned_fence_capability A
`)
    assert.notEqual(legacyProbe.status, 0, 'legacy slot without owner+TTL support MUST fail closed')
    assert.match(legacyProbe.stderr, /不支持 ownerId\+TTL cutover-fence/)
  })

  test('B4 + B5: busy-slot refusal NEVER triggers stop/disable in compensation; standby guard uses PGPASSFILE (no DSN in argv), fences before stop, and skips on whitespace healthz or inFlight>0', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-b45-r3-'))
    tempDirs.push(dir)
    const fakeBin = path.join(dir, 'bin')
    const stopCalled = path.join(dir, 'unit-stopped')
    const psqlArgvLog = path.join(dir, 'psql-argv.log')
    const curlTrace = path.join(dir, 'curl-trace.log')
    await mkdir(fakeBin, { recursive: true })

    // 1) B5 CRITICAL NEGATIVE CONTROL: prepare_idle_candidate_slot_for_release refuses busy standby -> recover_canary_prep executes ZERO stop/disable!
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(fakeSsh, 0o755)
    const noStopRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --stage=prewarm --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
DS_phase=stable; DS_active_slot=A; DS_active_release='${dir}'; DS_generation=7; DS_transition_step=0
ACTIVE_SRC=/opt/openclaude/v5-src-a
resolve_active_lane() { :; }
assert_bluegreen_layout() { :; }
bg_current_release() { echo '${dir}'; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
resolve_release_source_commit() { echo 1111111111111111111111111111111111111111; }
assert_p3_preserved_tuple_matches_candidate() { :; }
prepare_live_baseline_safety() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
build_release() { BUILT_RELEASE='${dir}'; }
assert_release_baseline_security() { :; }
knowledge_planet_plugin_assert_release_compatible() { :; }
weibo_plugin_assert_release_compatible() { :; }
bind_emergency_candidate_release() { :; }
assert_release_capability_for_sessions_pg() { :; }
assert_lossless_turn_tape_floor() { :; }
assert_model_authority_floor() { :; }
assert_direct_turn_timeline_pair() { :; }
assert_web_storage_rollback_transition() { :; }
sync_assets_to_pool() { :; }
cancel_slot_standby_stop_timer() { return 0; }
prepare_idle_candidate_slot_for_release() { echo "BUSY_SLOT_REFUSED" >&2; return 1; }
mutation_lease_live() { return 0; }
require_mutation_lease_for_compensation() { return 0; }
ds_cas_or_die() { :; }
sshk() {
  if [[ "$*" == *"systemctl"* && ( "$*" == *"stop"* || "$*" == *"disable"* ) ]]; then
    touch '${stopCalled}'
  fi
  return 0
}
prewarm_candidate_slot
`)
    assert.equal(noStopRes.status, 1)
    let wasStopped = false
    try {
      await readFile(stopCalled)
      wasStopped = true
    } catch {
      wasStopped = false
    }
    assert.equal(wasStopped, false, 'recover_canary_prep MUST NEVER stop/disable preexisting busy unit!')

    // 2) B5 cancel_slot_standby_stop_timer fails closed on systemctl show error
    const failSystemctlDir = path.join(dir, 'fail-bin')
    await mkdir(failSystemctlDir, { recursive: true })
    await writeFile(path.join(failSystemctlDir, 'ssh'), '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await writeFile(path.join(failSystemctlDir, 'systemctl'), '#!/usr/bin/env bash\nexit 1\n')
    await chmod(path.join(failSystemctlDir, 'ssh'), 0o755)
    await chmod(path.join(failSystemctlDir, 'systemctl'), 0o755)
    const cancelFail = runBash(`
set -euo pipefail
export PATH='${failSystemctlDir}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
cancel_slot_standby_stop_timer A
`)
    assert.notEqual(cancelFail.status, 0, 'cancel_slot_standby_stop_timer MUST fail closed when systemctl show fails')

    // 3) B4+B5 standby guard script: PGPASSFILE (no password in psql argv!), fences before stop, rejects "   " healthz & inFlight>0
    const lockFile = path.join(dir, 'mutation.lock')
    const envFile = path.join(dir, 'v5.env')
    const relOld = path.join(dir, 'rel-old')
    const stoppedFlag = path.join(dir, 'guard-stopped')
    await mkdir(relOld, { recursive: true })
    await writeFile(envFile, 'DATABASE_URL=postgres://oc_user:TopSecretDbPass99@127.0.0.1:5432/openclaude\nOC_EGRESS_SECRET=sec-b5\n')

    const genRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
build_standby_stop_guard_script A openclaude-v5.service 18896 9 '${relOld}' '${lockFile}' '${envFile}'
`)
    assert.equal(genRes.status, 0, genRes.stderr)
    const guardPath = path.join(dir, 'guard.sh')
    const fakeProc = path.join(dir, 'proc')
    await mkdir(path.join(fakeProc, '4242'), { recursive: true })
    await symlink(relOld, path.join(fakeProc, '4242', 'cwd'))
    await writeFile(guardPath, genRes.stdout.replaceAll('"/proc/$pid/cwd"', `"${fakeProc}/$pid/cwd"`))
    await chmod(guardPath, 0o755)

    await writeFile(
      path.join(fakeBin, 'psql'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${psqlArgvLog}'\nprintf '%s\\n' "\${MOCK_PG_ROW:-9|stable|B||B|B}"\n`,
    )
    await chmod(path.join(fakeBin, 'psql'), 0o755)
    await writeFile(
      path.join(fakeBin, 'systemctl'),
      `#!/usr/bin/env bash\nif [[ "$1" == show ]]; then echo 4242; exit 0; fi\nif [[ "$1" == stop ]]; then touch '${stoppedFlag}'; exit 0; fi\n`,
    )
    await chmod(path.join(fakeBin, 'systemctl'), 0o755)
    await writeFile(
      path.join(fakeBin, 'curl'),
      `#!/usr/bin/env bash
url="\${@: -1}"
printf '%s %s\\n' "$url" "$*" >> '${curlTrace}'
if [[ "$url" == *"/healthz" ]]; then
  printf '%s' "\${MOCK_HZ:-}"
elif [[ "$url" == *"/internal/v5/cutover-fence" ]]; then
  if [[ "$*" == *'"enabled":true'* ]]; then
    printf '{"ok":true,"slot":"A","fencing":true,"ownerId":"standby-timer:gen-9","fenceOwnerId":"standby-timer:gen-9"}\\n'
  else
    printf '{"ok":true,"slot":"A","fencing":false}\\n'
  fi
else
  printf '%s' "\${MOCK_RD:-}"
fi
`,
    )
    await chmod(path.join(fakeBin, 'curl'), 0o755)

    const runGuard = async (env: Record<string, string>) => {
      await rm(stoppedFlag, { force: true })
      const r = runBash(`PATH='${fakeBin}':"$PATH" bash '${guardPath}'`, env)
      let stopped = false
      try {
        await readFile(stoppedFlag)
        stopped = true
      } catch {
        stopped = false
      }
      return { r, stopped }
    }

    const healthyHz = JSON.stringify({
      ok: true,
      channel: 'v5',
      slot: 'A',
      leadership: { state: 'standby' },
      vip: 'released',
    })
    const fencedZeroRd = JSON.stringify({
      ok: true,
      slot: 'A',
      fencing: true,
      fenceOwnerId: 'standby-timer:gen-9',
      nonSurvivableInFlight: 0,
    })

    // Whitespace-only "   " healthz MUST NOT stop!
    assert.equal((await runGuard({ MOCK_HZ: '   ', MOCK_RD: fencedZeroRd })).stopped, false, 'whitespace healthz MUST NOT stop')
    // inFlight > 0 MUST unfence & NOT stop!
    await writeFile(curlTrace, '')
    assert.equal(
      (
        await runGuard({
          MOCK_HZ: healthyHz,
          MOCK_RD: JSON.stringify({
            ok: true,
            slot: 'A',
            fencing: true,
            fenceOwnerId: 'standby-timer:gen-9',
            nonSurvivableInFlight: 1,
          }),
        })
      ).stopped,
      false,
      'inFlight>0 MUST NOT stop',
    )
    assert.match(await readFile(curlTrace, 'utf8'), /"enabled":false/, 'must unfence when skipping stop')

    // Positive: fenced + zero inflight -> stops unit AND psql argv NEVER contains password!
    const pos = await runGuard({ MOCK_HZ: healthyHz, MOCK_RD: fencedZeroRd })
    assert.equal(pos.r.status, 0, pos.r.stderr)
    assert.equal(pos.stopped, true)
    assert.doesNotMatch(
      await readFile(psqlArgvLog, 'utf8'),
      /TopSecretDbPass99/,
      'DB password MUST NEVER appear in psql argv!',
    )
  })

  test('B7: v5-caddy-apply.sh uses immutable generation dir single-symlink switch, op-conditional rollback, and fail-closed SSH preview probe', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-caddy-r3-'))
    tempDirs.push(dir)
    const mainFile = path.join(dir, 'Caddyfile')
    const previewFile = path.join(dir, 'openclaude-v5-preview-host.caddy')
    const metaFile = path.join(dir, 'backup.meta')
    const genRoot = path.join(dir, 'gens')
    const newMainB = path.join(dir, 'new-main-B.caddy')
    const newMainA = path.join(dir, 'new-main-A.caddy')

    await writeFile(mainFile, `http://claudeai.chat {\n\treverse_proxy 127.0.0.1:18790\n}\nimport ${previewFile}\n`)
    await writeFile(previewFile, 'http://preview.claudeai.chat {\n\treverse_proxy localhost:18790 {\n\t\theader_up Host {host}\n\t}\n}\n')
    await writeFile(newMainB, `http://claudeai.chat {\n\treverse_proxy 127.0.0.1:18795\n}\nimport ${previewFile}\n`)
    await writeFile(newMainA, `http://claudeai.chat {\n\treverse_proxy 127.0.0.1:18790\n}\nimport ${previewFile}\n`)

    // 1) Two consecutive applies -> stale op-1 conditional rollback MUST NOT overwrite newer op-2!
    const txRes = runBash(`
set -euo pipefail
source '${caddyApplyScript}'
apply_caddy_pair_local '${mainFile}' '${newMainB}' '${previewFile}' B 'op-1' '${metaFile}' '${genRoot}'
grep -q '18795' '${mainFile}'
grep -q '18795' '${previewFile}'
apply_caddy_pair_local '${mainFile}' '${newMainA}' '${previewFile}' A 'op-2' '${metaFile}' '${genRoot}'
grep -q '18790' '${mainFile}'
grep -q '18790' '${previewFile}'
# Stale rollback for op-1 must be a no-op (preserve op-2!)
rollback_caddy_pair_local '${mainFile}' '${previewFile}' '${metaFile}' 'op-1'
grep -q '18790' '${mainFile}'
# Exact rollback for op-2 restores op-1 (18795)
rollback_caddy_pair_local '${mainFile}' '${previewFile}' '${metaFile}' 'op-2'
grep -q '18795' '${mainFile}'
grep -q '18795' '${previewFile}'
echo 'GEN_SINGLE_SWAP_OK'
`)
    assert.equal(txRes.status, 0, txRes.stderr || txRes.stdout)
    assert.match(txRes.stdout, /GEN_SINGLE_SWAP_OK/)

    // 2) remote_preview_host_present returns 2 (fail-closed) when SSH fails
    const sshFailRes = runBash(`
set -euo pipefail
source '${caddyApplyScript}'
DRY=0; KL_HOST=fake
ssh() { return 255; }
set +e
remote_preview_host_present
rc=$?
set -e
echo "PROBE_RC=$rc"
`)
    assert.equal(sshFailRes.status, 0, sshFailRes.stderr)
    assert.match(sshFailRes.stdout, /PROBE_RC=2/)

    // 3) Default preview verify host regex, 0644 mode for non-root caddy user, self-check & unit A env
    const defaultHostRes = runBash(`
set -euo pipefail
unset PREVIEW_HOST_VERIFY_HOST
source '${caddyApplyScript}'
echo "VERIFY_HOST=\${PREVIEW_HOST_VERIFY_HOST}"
chmod 600 '${newMainB}'
apply_caddy_pair_local '${mainFile}' '${newMainB}' '${previewFile}' B 'op-perm' '${metaFile}' '${genRoot}'
echo "MAIN_MODE=\$(stat -c %a '${genRoot}/op-perm/Caddyfile')"
echo "PREV_MODE=\$(stat -c %a '${genRoot}/op-perm/preview-host.caddy')"
`)
    assert.equal(defaultHostRes.status, 0, defaultHostRes.stderr || defaultHostRes.stdout)
    assert.match(defaultHostRes.stdout, /^VERIFY_HOST=ocp-[0-9a-f]{32}\.claudeai\.chat$/m)
    assert.match(defaultHostRes.stdout, /^MAIN_MODE=644$/m)
    assert.match(defaultHostRes.stdout, /^PREV_MODE=644$/m)
    // Rollback from a pre-existing 0600 current generation must normalize permissions to 0644
    const rbPermRes = runBash(`
set -euo pipefail
source '${caddyApplyScript}'
chmod 600 '${genRoot}/op-perm/Caddyfile' '${genRoot}/op-perm/preview-host.caddy'
apply_caddy_pair_local '${mainFile}' '${newMainA}' '${previewFile}' A 'op-after-600' '${metaFile}' '${genRoot}'
rollback_caddy_pair_local '${mainFile}' '${previewFile}' '${metaFile}' 'op-after-600'
echo "RB_MAIN_MODE=\$(stat -c %a '${genRoot}/op-perm/Caddyfile')"
echo "RB_PREV_MODE=\$(stat -c %a '${genRoot}/op-perm/preview-host.caddy')"
`)
    assert.equal(rbPermRes.status, 0, rbPermRes.stderr || rbPermRes.stdout)
    assert.match(rbPermRes.stdout, /^RB_MAIN_MODE=644$/m)
    assert.match(rbPermRes.stdout, /^RB_PREV_MODE=644$/m)
    const caddyScriptSrc = await readFile(caddyApplyScript, 'utf8')
    assert.match(caddyScriptSrc, /chmod 644 \\\"\\\$gen_dir\/Caddyfile\\\"/)
    assert.match(caddyScriptSrc, /chmod 644 \\\"\\\$gen_dir\/Caddyfile\\\" \\\"\\\$gen_dir\/preview-host\.caddy\\\"/)
    assert.match(caddyScriptSrc, /su -s \/bin\/sh caddy -c/)
    assert.match(caddyScriptSrc, /自动回滚后 systemctl reload caddy 失败/)

    const selfCheck = runBash(`bash '${caddyApplyScript}' --self-check`)
    assert.equal(selfCheck.status, 0, selfCheck.stderr || selfCheck.stdout)
    const unitA = await readFile(unitAService, 'utf8')
    assert.match(unitA, /^Environment="OC_SLOT=A"$/m)
    assert.match(unitA, /^Environment="OC_PRIVATE_CONTROL_PORT=18896"$/m)
  })
})
