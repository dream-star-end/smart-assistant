import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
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

describe('P2-B commercial dual-slot graceful drain cutover', () => {
  async function startRealOldSlotControlServer(opts: {
    slot?: 'A' | 'B'
    activeBrowserWs?: () => number
    activeTurnDispatches?: () => number
    onDrainWs?: () => number
    onRequest?: (method: string, url: string) => void
  } = {}) {
    const slot = opts.slot ?? 'A'
    const tracker = createCutoverInFlightTracker()
    const deps: CutoverControlDeps = {
      slot,
      secret: 'p2b-test-secret-555',
      verifySecret: (a, b) => a === b,
      getLeadership: () => ({ state: 'standby', slot, generation: 11, leasePid: process.pid }),
      getControlListener: () => ({
        status: () => ({ privateBound: true, vipBound: false, vipDesired: false }),
        isVipOwner: () => false,
      }),
      desiredWatch: {
        current: () => ({
          activeSlot: 'A',
          desiredLeaderSlot: 'B',
          desiredControlSlot: 'B',
          phase: 'finalizing',
          generation: 11,
        }),
        refreshNow: async () => ({
          activeSlot: 'A',
          desiredLeaderSlot: 'B',
          desiredControlSlot: 'B',
          phase: 'finalizing',
          generation: 11,
        }),
      },
      tracker,
      getActiveBrowserWs: opts.activeBrowserWs ?? (() => 0),
      getActiveTurnDispatches: opts.activeTurnDispatches,
      drainBrowserWebSockets: opts.onDrainWs ?? (() => 0),
      getContainerLinkEnabled: () => false,
    }
    const server = createServer((req, res) => {
      opts.onRequest?.(req.method ?? 'GET', req.url ?? '')
      if (!handleCutoverControlRequest(req, res, deps)) {
        res.statusCode = 404
        res.end('{}')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const privPort = (server.address() as AddressInfo).port
    closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    return { tracker, privPort }
  }

  test('zero 503 vacuum: engage_old_slot_cutover_fence -> immediate Caddy step2 while nonSurvivableInFlight > 0 -> desired/4-gates -> graceful_drain_old_slot (no 4509 while inflight>0, idle WS drain after inflight==0, timeout fallback) -> Commit Stable', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-live-drain-'))
    tempDirs.push(dir)
    const envFile = path.join(dir, 'commercial-v5.env')
    const remoteFenceState = path.join(dir, '.cutover-fence.state')
    const traceFile = path.join(dir, 'live.trace')
    const fakeBin = path.join(dir, 'bin')
    const candRelease = path.join(dir, 'rel-cand')
    await mkdir(fakeBin, { recursive: true })
    await mkdir(path.join(candRelease, 'packages/web-react/dist'), { recursive: true })
    await writeFile(envFile, 'OC_EGRESS_SECRET=p2b-test-secret-555\n')
    await writeFile(
      path.join(candRelease, 'packages/web-react/dist/index.html'),
      '<meta name="oc-build" content="abcdef123456">',
    )
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(fakeSsh, 0o755)

    let activeWs = 3
    let readinessPollsWhileInFlight = 0
    let drainWsCalledWhileInFlight = 0
    let drainWsTotalCalls = 0
    const { tracker, privPort } = await startRealOldSlotControlServer({
      activeBrowserWs: () => activeWs,
      onRequest: (method, url) => {
        appendFileSync(traceFile, `HTTP:${method}:${url}\n`)
        if (method === 'GET' && url === '/internal/v5/cutover-readiness') {
          if (tracker.snapshot().nonSurvivableInFlight > 0) {
            readinessPollsWhileInFlight += 1
            // Release in-flight after 2 polls during graceful_drain_old_slot!
            if (readinessPollsWhileInFlight >= 2) {
              releaseFlow()
            }
          }
        }
      },
      onDrainWs: () => {
        drainWsTotalCalls += 1
        if (tracker.snapshot().nonSurvivableInFlight > 0) {
          drainWsCalledWhileInFlight += 1
        }
        const closed = activeWs
        activeWs = 0
        return closed
      },
    })
    const releaseFlow = tracker.begin('flow')

    const res = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-live-1'
OP='op-live-1'; DS_generation=11; DS_transition_step=0
DS_phase=finalizing; DS_active_slot=A; DS_active_release='${dir}/rel-old'
DS_candidate_slot=B; DS_candidate_release='${candRelease}'
KEEP_OLD_STANDBY_SEC=900
OC_V5_CUTOVER_DRAIN_WAIT_SEC=15
OC_V5_CUTOVER_DRAIN_POLL_SEC=1

slot_priv() { echo '${privPort}'; }
slot_port() { [[ "$1" == B ]] && echo 18795 || echo 18790; }
ds_exec() { echo 0; }
assert_mutation_lease_alive() { return 0; }
mutation_lease_live() { return 0; }
verify_slot_running_release() { printf 'VERIFY_REL:%s\n' "$1" >> '${traceFile}'; return 0; }
caddy_render_reload() { printf 'CADDY_RELOAD:override=%s:phase=%s\n' "\${DS_RENDER_STEP_OVERRIDE:-none}" "$DS_phase" >> '${traceFile}'; return 0; }
bash() {
  if [[ "$*" == *"v5-caddy-apply.sh"*"--verify"* ]]; then
    printf 'CADDY_VERIFY:override=%s\n' "\${DS_RENDER_STEP_OVERRIDE:-none}" >> '${traceFile}'
    return 0
  fi
  command bash "$@"
}
slot_refresh_desired() { printf 'REFRESH_DESIRED:%s\n' "$1" >> '${traceFile}'; return 0; }
wait_for_slot_leadership() { printf 'WAIT_LEADER:%s\n' "$1" >> '${traceFile}'; return 0; }
vip_control_gate() { printf 'VIP_GATE:%s\n' "$1" >> '${traceFile}'; return 0; }
egress_gate_conservation() { printf 'EGRESS_CONSERVATION\n' >> '${traceFile}'; return 0; }
smoke() { printf 'PRECOMMIT_SMOKE:%s\n' "$1" >> '${traceFile}'; return 0; }
minimum_functional_core() { printf 'PRECOMMIT_MFC:%s\n' "$1" >> '${traceFile}'; return 0; }
dist_handshake_smoke() { printf 'PRECOMMIT_DIST:%s\n' "$1" >> '${traceFile}'; return 0; }
schedule_old_slot_standby_stop() { printf 'STANDBY_TIMER:%s:%s\n' "$1" "$2" >> '${traceFile}'; return 0; }
_clear_prewarm_only_state() { :; }
mark_gate_waivers_committed() { :; }
ds_cas_or_die() {
  printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${traceFile}'
  if [[ "$1" == *"phase='stable'"* ]]; then DS_phase=stable; DS_transition_step=0; else DS_transition_step="$2"; fi
}
finalize_run_steps B A
printf 'FINAL_OUTCOME=%s\n' "$CUTOVER_DRAIN_OUTCOME"
`)
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.match(res.stdout, /FINAL_OUTCOME=natural_zero/)
    assert.equal(drainWsCalledWhileInFlight, 0, 'MUST NEVER call drain-ws (4509) while nonSurvivableInFlight > 0')
    assert.equal(drainWsTotalCalls, 1, 'MUST call drain-ws exactly once to migrate idle browser WS after inflight==0')
    assert.ok(readinessPollsWhileInFlight >= 2, 'graceful_drain_old_slot must poll until inflight drains naturally')
    assert.equal(tracker.isFencing(), false, 'old slot must be unfenced before entering hot standby')

    const trace = await readFile(traceFile, 'utf8')
    const capProbe = trace.indexOf('HTTP:GET:/internal/v5/cutover-readiness?capabilities=1')
    const engageFence = trace.indexOf('HTTP:POST:/internal/v5/cutover-fence')
    const step2Caddy = trace.indexOf('CADDY_RELOAD:override=2')
    const step4Desired = trace.indexOf('CAS:step=4:desired_leader_slot')
    const step5Gates = trace.indexOf('VIP_GATE:B')
    const precommitDist = trace.indexOf('PRECOMMIT_DIST:18795')
    const firstDrainPoll = trace.indexOf('HTTP:GET:/internal/v5/cutover-readiness\n')
    const idleDrainWs = trace.indexOf('HTTP:POST:/internal/v5/drain-ws')
    const standbyTimer = trace.indexOf('STANDBY_TIMER:A:900')
    const commitStable = trace.indexOf("CAS:step=7:active_slot='B'")
    const finalCaddy = trace.indexOf('CADDY_RELOAD:override=none:phase=stable')
    assert.ok(
      capProbe >= 0 &&
        engageFence > capProbe &&
        step2Caddy > engageFence &&
        step4Desired > step2Caddy &&
        step5Gates > step4Desired &&
        precommitDist > step5Gates &&
        firstDrainPoll > precommitDist &&
        idleDrainWs > firstDrainPoll &&
        standbyTimer > idleDrainWs &&
        commitStable > standbyTimer &&
        finalCaddy > commitStable,
      `expected exact cutover sequence (capabilities -> fence -> immediate step2 Caddy -> desired -> 4-gates -> precommit -> graceful drain -> idle drain-ws -> standby -> commit stable -> seed Caddy), got:\n${trace}`,
    )

    // Also verify zero drain-ws call when activeBrowserWs == 0 and nonSurvivableInFlight == 0
    drainWsTotalCalls = 0
    activeWs = 0
    const zeroWsRes = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-zero-ws'; OP='op-zero-ws'; DS_generation=12
slot_priv() { echo '${privPort}'; }
ds_exec() { echo 0; }
graceful_drain_old_slot A B 5
printf 'OUTCOME=%s\n' "$CUTOVER_DRAIN_OUTCOME"
`)
    assert.equal(zeroWsRes.status, 0, zeroWsRes.stderr || zeroWsRes.stdout)
    assert.match(zeroWsRes.stdout, /OUTCOME=immediate_zero/)
    assert.equal(drainWsTotalCalls, 0, 'MUST NOT call drain-ws when activeBrowserWs == 0 and inflight == 0')

    // C3: nonSurvivableInFlight == 0 + activeBrowserWs > 0, but PG turn_dispatches > 0 -> MUST NOT send 4509!
    //     And finalize_run_steps with KEEP_OLD_STANDBY_SEC=0 auto-promotes to hot standby instead of stopping old slot!
    tracker.reset()
    drainWsTotalCalls = 0
    activeWs = 3
    const activeTurnTrace = path.join(dir, 'active-turns.trace')
    const activeTurnsRes = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-active-turns'; OP='op-active-turns'; DS_generation=14; DS_transition_step=5
DS_phase=finalizing; DS_active_slot=A; DS_active_release='${dir}/rel-old'
DS_candidate_slot=B; DS_candidate_release='${candRelease}'
KEEP_OLD_STANDBY_SEC=0
OC_V5_DEPLOY_KEEP_OLD_STANDBY_SEC=900
OC_V5_CUTOVER_DRAIN_WAIT_SEC=5
slot_priv() { echo '${privPort}'; }
slot_port() { [[ "$1" == B ]] && echo 18795 || echo 18790; }
ds_exec() { echo 2; }
mutation_lease_live() { return 0; }
wait_for_slot_leadership() { return 0; }
vip_control_gate() { return 0; }
egress_gate_conservation() { return 0; }
smoke() { return 0; }
minimum_functional_core() { return 0; }
dist_handshake_smoke() { return 0; }
caddy_render_reload() { return 0; }
schedule_old_slot_standby_stop() { printf 'STANDBY_PROMOTED:%s:%s\n' "$1" "$2" >> '${activeTurnTrace}'; return 0; }
sshk() { printf 'SSHK:%s\n' "$*" >> '${activeTurnTrace}'; return 0; }
_clear_prewarm_only_state() { :; }
mark_gate_waivers_committed() { :; }
ds_cas_or_die() { DS_transition_step="$2"; }
finalize_run_steps B A
printf 'SKIPPED_WS=%s\n' "$CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS"
`)
    assert.equal(activeTurnsRes.status, 0, activeTurnsRes.stderr || activeTurnsRes.stdout)
    assert.equal(drainWsTotalCalls, 0, 'C3: MUST NOT send 4509 drain-ws while PG turn_dispatches > 0')
    assert.match(activeTurnsRes.stdout, /SKIPPED_WS=1/)
    const atTrace = await readFile(activeTurnTrace, 'utf8')
    assert.match(atTrace, /STANDBY_PROMOTED:A:900/, 'C3: must keep old slot in standby instead of stopping when active turns skipped 4509')
    assert.doesNotMatch(atTrace, /systemctl stop/, 'C3: must not immediately stop old slot when active turns exist')

    // C3: readiness reports activeTurnDispatches > 0 -> MUST NOT send 4509 even if PG returns 0
    let rdTurnsDrainCalls = 0
    const { privPort: rdTurnsPort } = await startRealOldSlotControlServer({
      activeBrowserWs: () => 2,
      activeTurnDispatches: () => 1,
      onDrainWs: () => {
        rdTurnsDrainCalls += 1
        return 2
      },
    })
    const rdTurnsRes = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-rd-turns'; OP='op-rd-turns'; DS_generation=15
slot_priv() { echo '${rdTurnsPort}'; }
ds_exec() { echo 0; }
graceful_drain_old_slot A B 5
printf 'RD_SKIPPED=%s\n' "$CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS"
`)
    assert.equal(rdTurnsRes.status, 0, rdTurnsRes.stderr || rdTurnsRes.stdout)
    assert.equal(rdTurnsDrainCalls, 0, 'C3: MUST NOT send 4509 when readiness activeTurnDispatches > 0')
    assert.match(rdTurnsRes.stdout, /RD_SKIPPED=1/)

    // C3: PG query failure in _can_safely_drain_idle_ws -> fail-closed (no 4509!)
    tracker.reset()
    drainWsTotalCalls = 0
    activeWs = 2
    const pgErrRes = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-pg-err'; OP='op-pg-err'; DS_generation=16
slot_priv() { echo '${privPort}'; }
ds_exec() { return 1; }
graceful_drain_old_slot A B 5
printf 'PG_ERR_SKIPPED=%s\n' "$CUTOVER_DRAIN_WS_SKIPPED_ACTIVE_TURNS"
`)
    assert.equal(pgErrRes.status, 0, pgErrRes.stderr || pgErrRes.stdout)
    assert.equal(drainWsTotalCalls, 0, 'C3: MUST fail-closed (0 drain-ws) when PG turn_dispatches query fails')
    assert.match(pgErrRes.stdout, /PG_ERR_SKIPPED=1/)

    // C3: Timeout while nonSurvivableInFlight > 0 -> STRICT fail-closed! MUST NEVER send 4509 even with DRAIN_WS_ON_TIMEOUT=1!
    let timeoutDrainWsCalled = false
    const { tracker: t2, privPort: port2 } = await startRealOldSlotControlServer({
      activeBrowserWs: () => 2,
      onDrainWs: () => {
        timeoutDrainWsCalled = true
        return 2
      },
    })
    const releaseStuck2 = t2.begin('studio')
    try {
      const timeoutFc = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-fc'; OP='op-fc'; DS_generation=17
DRAIN_WS_ON_TIMEOUT=1
OC_V5_CUTOVER_DRAIN_POLL_SEC=1
slot_priv() { echo '${port2}'; }
ds_exec() { echo 0; }
set +e
graceful_drain_old_slot A B 1
rc=$?
set -e
printf 'FC_RC=%s FC_OUTCOME=%s FC_TIMED_OUT=%s DEFAULT_FB=%s\n' "$rc" "$CUTOVER_DRAIN_OUTCOME" "$CUTOVER_DRAIN_TIMED_OUT" "$DRAIN_WS_ON_TIMEOUT"
`)
      assert.equal(timeoutFc.status, 0, timeoutFc.stderr || timeoutFc.stdout)
      assert.equal(timeoutDrainWsCalled, false, 'C3: MUST NEVER call drain-ws (4509) on timeout while nonSurvivableInFlight > 0')
      assert.match(timeoutFc.stdout, /FC_RC=2 FC_OUTCOME=timeout FC_TIMED_OUT=1/)
    } finally {
      releaseStuck2()
    }
  })

  test('Step 2 and Step 5 failures positively unfence old slot and close rollback loop via aborting -> abort_continue', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-rollback-'))
    tempDirs.push(dir)
    const envFile = path.join(dir, 'commercial-v5.env')
    const remoteFenceState = path.join(dir, '.cutover-fence.state')
    const fakeBin = path.join(dir, 'bin')
    const candRelease = path.join(dir, 'rel-cand')
    await mkdir(fakeBin, { recursive: true })
    await mkdir(path.join(candRelease, 'packages/web-react/dist'), { recursive: true })
    await writeFile(envFile, 'OC_EGRESS_SECRET=p2b-test-secret-555\n')
    await writeFile(
      path.join(candRelease, 'packages/web-react/dist/index.html'),
      '<meta name="oc-build" content="abcdef123456">',
    )
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(fakeSsh, 0o755)

    const { tracker, privPort } = await startRealOldSlotControlServer()

    for (const failPoint of ['step2-caddy', 'step5-gates'] as const) {
      tracker.reset()
      const traceFile = path.join(dir, `${failPoint}.trace`)
      const res = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-rb-${failPoint}'
OP='op-rb-${failPoint}'; DS_generation=15; DS_transition_step=0
DS_phase=finalizing; DS_active_slot=A; DS_active_release='${dir}/rel-old'
DS_candidate_slot=B; DS_candidate_release='${candRelease}'
KEEP_OLD_STANDBY_SEC=900

slot_priv() { echo '${privPort}'; }
slot_port() { [[ "$1" == B ]] && echo 18795 || echo 18790; }
ds_exec() { echo 0; }
assert_mutation_lease_alive() { return 0; }
mutation_lease_live() { return 0; }
require_mutation_lease_for_compensation() { printf 'LEASE_CHECK:%s\n' "$1" >> '${traceFile}'; return 0; }
verify_slot_running_release() { return 0; }
sshk() { printf 'SSHK:%s\n' "$*" >> '${traceFile}'; return 0; }
caddy_render_reload() {
  printf 'CADDY_RELOAD:%s\n' "\${DS_RENDER_STEP_OVERRIDE:-none}" >> '${traceFile}'
  [[ '${failPoint}' == 'step2-caddy' ]] && return 1
  return 0
}
bash() {
  if [[ "$*" == *"v5-caddy-apply.sh"*"--verify"* ]]; then return 0; fi
  command bash "$@"
}
slot_refresh_desired() { return 0; }
wait_for_slot_leadership() { return 0; }
vip_control_gate() {
  [[ '${failPoint}' == 'step5-gates' ]] && return 1
  return 0
}
egress_gate_conservation() { return 0; }
ds_cas_or_die() { printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${traceFile}'; DS_transition_step="$2"; }
abort_continue() { printf 'ABORT_CONTINUE:%s:%s\n' "$1" "$2" >> '${traceFile}'; return 0; }
finalize_run_steps B A
`)
      assert.equal(res.status, 1, `${failPoint} must exit 1 after rollback`)
      assert.equal(tracker.isFencing(), false, `${failPoint}: old slot MUST be positively unfenced!`)
      const trace = await readFile(traceFile, 'utf8')
      assert.match(trace, /LEASE_CHECK:/)
      assert.match(trace, /CAS:step=0:phase='aborting', transition_step=0/)
      assert.match(trace, /ABORT_CONTINUE:A:B/)
      assert.doesNotMatch(trace, /phase='aborting'[^\n]*desired_leader_slot/)
    }
  })

  test('ordinary deploy routes to dual-slot graceful drain cutover when eligible, and fails closed to commercial_wait_for_cutover_idle on --single-slot-idle, env=0, missing fence capability, or tuple/layout mismatch', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-deploy-'))
    tempDirs.push(dir)

    // 1) CLI parsing for --single-slot-idle and --keep-old-standby-sec on ordinary deploy
    const cliOk = runBash(`
set -euo pipefail
set -- --with-dist --single-slot-idle --keep-old-standby-sec=300 --no-drain-ws-on-timeout
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s DIST=%s SINGLE=%s STANDBY=%s EXPLICIT=%s FB=%s\n' \
  "$MODE" "$WITH_DIST" "$SINGLE_SLOT_IDLE" "$KEEP_OLD_STANDBY_SEC" "$KEEP_OLD_STANDBY_SEC_EXPLICIT" "$DRAIN_WS_ON_TIMEOUT"
`)
    assert.equal(cliOk.status, 0, cliOk.stderr)
    assert.equal(cliOk.stdout.trim(), 'MODE=deploy DIST=1 SINGLE=1 STANDBY=300 EXPLICIT=1 FB=0')

    const cliBad = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
bash '${deployScript}' --stage=cutover --single-slot-idle
`)
    assert.equal(cliBad.status, 2, '--single-slot-idle must be rejected outside ordinary deploy')

    const commonStubs = `
DRY=0; KL_HOST=fake
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
CAPTURED_EGRESS_PREDECESSOR='${dir}/rel-old'
assert_overrides_no_remove_keys() { :; }
assert_no_rollout_in_progress() { :; }
resolve_active_lane() { ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service; }
assert_bluegreen_layout() { :; }
assert_target_runtime_image_ready() { :; }
bg_current_release() { echo '${dir}/rel-old'; }
egress_running_cwd() { echo '${dir}/rel-old'; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
build_release() { BUILT_RELEASE='${dir}/rel-new'; }
prepare_live_baseline_safety() { :; }
knowledge_planet_plugin_advisory_gate() { KP_PLUGIN_PROMOTE=0; }
weibo_plugin_advisory_gate() { WB_PLUGIN_PROMOTE=0; }
hotcfg_bundle_axis_on() { return 1; }
hotcfg_release_axis_on() { return 1; }
ds_load() { DS_phase=stable; DS_active_slot=A; DS_active_release='${dir}/rel-old'; DS_previous_active_release=''; DS_generation=20; return 0; }
ds_exec() {
  local sql; sql="$(cat)"
  if [[ "$sql" == *"to_regclass('public.flow_media_jobs')"* ]]; then echo 'flow_media_jobs'; else echo 0; fi
}
ssh() { return 0; }
assert_direct_turn_timeline_pair() { return 0; }
assert_web_storage_rollback_transition() { return 0; }
capability_matrix_preflight() { return 0; }
slot_priv_control_call() {
  printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"inFlightTrackerV2":true,"capabilities":{"inFlightTrackerV2":true},"activeFlow":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$1"
}
`

    // 2) Eligible ordinary deploy (without --egress, with inFlightTrackerV2=true & activeFlow=0) -> takes dual-slot graceful drain cutover!
    const dualTrace = path.join(dir, 'dual.trace')
    const dualRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${commonStubs}
deploy_dual_slot_graceful_cutover() {
  printf 'DUAL_SLOT_CUTOVER:target=%s:prev=%s:egress=%s:hc=%s\n' "$1" "$2" "$3" "$4" >> '${dualTrace}'
  return 0
}
commercial_wait_for_cutover_idle() {
  printf 'FORBIDDEN_SINGLE_SLOT_IDLE\n' >> '${dualTrace}'
  return 99
}
deploy
`)
    assert.equal(dualRes.status, 0, dualRes.stderr || dualRes.stdout)
    const dTrace = await readFile(dualTrace, 'utf8')
    assert.match(dTrace, /DUAL_SLOT_CUTOVER:target=.*rel-new:prev=.*rel-old:egress=:hc=0/)
    assert.doesNotMatch(dTrace, /FORBIDDEN_SINGLE_SLOT_IDLE/)

    // Positive controls for C2 (flow_media_jobs table absent) and C4 (capabilities.inFlightTrackerV2 only)
    const capOnlyTrace = path.join(dir, 'cap-only.trace')
    const capOnlyRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${commonStubs}
ds_exec() {
  local sql; sql="$(cat)"
  if [[ "$sql" == *"to_regclass('public.flow_media_jobs')"* ]]; then echo ''; else return 99; fi
}
slot_priv_control_call() {
  printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"capabilities":{"inFlightTrackerV2":true},"activeFlow":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$1"
}
deploy_dual_slot_graceful_cutover() { printf 'DUAL_OK\n' >> '${capOnlyTrace}'; return 0; }
commercial_wait_for_cutover_idle() { return 99; }
deploy
`)
    assert.equal(capOnlyRes.status, 0, capOnlyRes.stderr || capOnlyRes.stdout)
    assert.match(await readFile(capOnlyTrace, 'utf8'), /DUAL_OK/)

    // 3) Fail-closed fallbacks to commercial_wait_for_cutover_idle (including C2, C4, C6):
    const fallbackCases: Array<{ name: string; args: string; extra: string; env?: Record<string, string> }> = [
      { name: 'cli-flag', args: '--with-dist --single-slot-idle', extra: '' },
      {
        name: 'egress-legacy-unit',
        args: '--with-dist --egress',
        extra: `egress_slots_remote() { echo "openclaude-v5-egress.service 12345 ${dir}/rel-old"; }`,
      },
      {
        name: 'egress-cwd-drift',
        args: '--with-dist --egress',
        extra: `egress_slots_remote() { echo "openclaude-v5-egress@A.service 12345 ${dir}/rel-other"; }`,
      },
      {
        name: 'env-disable',
        args: '--with-dist',
        extra: '',
        env: { OC_V5_COMMERCIAL_GRACEFUL_DRAIN_CUTOVER: '0' },
      },
      {
        name: 'no-fence-cap',
        args: '--with-dist',
        extra: `slot_priv_control_call() { printf '{"ok":true,"slot":"%s","fencing":false,"nonSurvivableInFlight":0}\n' "$1"; }`,
      },
      {
        name: 'c4-missing-tracker-v2',
        args: '--with-dist',
        extra: `slot_priv_control_call() { printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"activeFlow":0,"nonSurvivableInFlight":0}\n' "$1"; }`,
      },
      {
        name: 'c4-false-tracker-v2',
        args: '--with-dist',
        extra: `slot_priv_control_call() { printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"inFlightTrackerV2":false,"capabilities":{"inFlightTrackerV2":false},"activeFlow":0,"nonSurvivableInFlight":0}\n' "$1"; }`,
      },
      {
        name: 'c2-readiness-active-flow',
        args: '--with-dist',
        extra: `slot_priv_control_call() { printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"inFlightTrackerV2":true,"activeFlow":1,"nonSurvivableInFlight":1}\n' "$1"; }`,
      },
      {
        name: 'c2-pg-active-flow-jobs',
        args: '--with-dist',
        extra: `ds_exec() { local sql; sql="$(cat)"; if [[ "$sql" == *"to_regclass"* ]]; then echo 'flow_media_jobs'; else echo 2; fi; }`,
      },
      {
        name: 'c2-pg-flow-query-error',
        args: '--with-dist',
        extra: `ds_exec() { return 1; }`,
      },
      {
        name: 'single-slot-no-ds',
        args: '--with-dist',
        extra: 'ds_load() { return 1; }',
      },
      {
        name: 'timeline-upgrade',
        args: '--with-dist',
        extra: 'assert_direct_turn_timeline_pair() { return 1; }',
      },
      {
        name: 'storage-upgrade',
        args: '--with-dist',
        extra: 'assert_web_storage_rollback_transition() { return 1; }',
      },
      {
        name: 'runtime-tuple-changed',
        args: '--with-dist',
        extra: `
hotcfg_release_axis_on() { return 0; }
build_runtime_release() { BUILT_RUNTIME_RELEASE='/opt/openclaude/runtime-releases/rel-new-rt'; RUNTIME_IMAGE_ID='sha256:new'; }
sync_assets_to_pool() { :; }
remote_env_get() {
  case "$1" in
    OC_RUNTIME_RELEASE) echo '/opt/openclaude/runtime-releases/rel-old-rt' ;;
    OC_RUNTIME_IMAGE_ID) echo 'sha256:old' ;;
    *) echo '' ;;
  esac
}
`,
      },
    ]

    for (const tc of fallbackCases) {
      const fbTrace = path.join(dir, `fb-${tc.name}.trace`)
      const fbRes = runBash(
        `
set -euo pipefail
set -- ${tc.args}
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${commonStubs}
${tc.extra}
deploy_dual_slot_graceful_cutover() {
  printf 'UNEXPECTED_DUAL_SLOT\n' >> '${fbTrace}'
  return 98
}
commercial_wait_for_cutover_idle() {
  printf 'FELL_BACK_TO_SINGLE_SLOT_IDLE\n' >> '${fbTrace}'
  return 44
}
deploy
`,
        tc.env ?? {},
      )
      assert.equal(fbRes.status, 44, `${tc.name} expected fallback idle rc=44, got ${fbRes.status}: ${fbRes.stderr}`)
      const trace = await readFile(fbTrace, 'utf8')
      assert.match(trace, /FELL_BACK_TO_SINGLE_SLOT_IDLE/, `${tc.name} must fall back to single-slot idle`)
      assert.doesNotMatch(trace, /UNEXPECTED_DUAL_SLOT/, `${tc.name} must NOT enter dual-slot cutover`)
    }

    // Defensive guard: calling deploy_dual_slot_graceful_cutover directly with RESTART_EGRESS=1 fails closed when egress dual-slot precheck is not satisfied
    const directEgress = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; RESTART_EGRESS=1; ACTIVE_SLOT=A
egress_slots_remote() { echo "openclaude-v5-egress.service 12345 ${dir}/rel-old"; }
deploy_dual_slot_graceful_cutover '${dir}/rel-new' '${dir}/rel-old' '${dir}/rel-old' 0
`)
    assert.notEqual(directEgress.status, 0, 'deploy_dual_slot_graceful_cutover must refuse RESTART_EGRESS=1 on legacy/unverified egress')

    const directEgressNoPrev = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; RESTART_EGRESS=1; ACTIVE_SLOT=A
deploy_dual_slot_graceful_cutover '${dir}/rel-new' '${dir}/rel-old' '' 0
`)
    assert.notEqual(directEgressNoPrev.status, 0, 'deploy_dual_slot_graceful_cutover must refuse RESTART_EGRESS=1 when egress_prev is empty')
  })

  test('C1 + W10: deploy_dual_slot_graceful_cutover runs candidate verification before READY (matching --recover) and refreshes resolve_active_lane cache so no-dist asset verification hits new slot port', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-c1-w10-'))
    tempDirs.push(dir)
    const traceFile = path.join(dir, 'c1-w10.trace')
    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeFile(path.join(fakeBin, 'ssh'), '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(path.join(fakeBin, 'ssh'), 0o755)
    const prewarmState = path.join(dir, '.prewarm-only.state')

    const baseStubs = `
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; WITH_DIST=0; RESTART_EGRESS=0
PREWARM_ONLY_STATE_FILE='${prewarmState}'
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
ACTIVE_STATE_LOADED=1
DS_phase=stable; DS_active_slot=A; DS_active_release='${dir}/rel-old'; DS_previous_active_release=''; DS_generation=30; DS_transition_step=0; DS_lock_version=5
assert_commercial_flavor_on_target() { :; }
assert_release_marker() { :; }
assert_release_required_migrations() { :; }
assert_release_baseline_security() { :; }
assert_release_capability_for_sessions_pg() { :; }
assert_lossless_turn_tape_floor() { :; }
assert_model_authority_floor() { :; }
assert_direct_turn_timeline_pair() { :; }
assert_web_storage_rollback_transition() { :; }
sync_assets_to_pool() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
cancel_slot_standby_stop_timer() { :; }
prepare_idle_candidate_slot_for_release() { :; }
init_candidate_slot() { :; }
start_candidate_unit_and_wait() { :; }
verify_slot_running_release() { :; }
smoke_candidate_healthz() { :; }
capability_matrix_preflight() { :; }
assert_mutation_lease_alive() { return 0; }
mutation_lease_live() { return 0; }
egress_gate_prelude() { return 0; }
weibo_plugin_pre_activation_bracket() { return 0; }
begin_planned_maintenance() { :; }
end_planned_maintenance() { :; }
smoke_sourcemap_sealed() { return 0; }
mark_gate_waivers_committed() { :; }
gc_releases() { :; }
`

    // 1) Positive: C1 verification runs after gen=31 step=4 and BEFORE READY step=10 + finalize_run_steps;
    //    W10 invalidates ACTIVE_STATE_LOADED=1 so load_active_lane_state_strict reloads active_slot=B (port 18795) before verify_public_surface!
    const posRes = runBash(`
set -euo pipefail
${baseStubs}
ds_cas_or_die() {
  printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${traceFile}'
  if [[ "$1" == *"generation=31"* ]]; then DS_generation=31; fi
  DS_transition_step="$2"
}
run_candidate_release_verification() {
  printf 'VERIFY_MATRIX:cand=%s:rel=%s:gen=%s\n' "$1" "$2" "$3" >> '${traceFile}'
  return 0
}
assert_release_verification_evidence() {
  printf 'ASSERT_EVIDENCE:rel=%s:gen=%s\n' "$DS_candidate_release" "$DS_generation" >> '${traceFile}'
  return 0
}
finalize_run_steps() {
  printf 'FINALIZE_STEPS:%s:%s\n' "$1" "$2" >> '${traceFile}'
  # Simulate commit stable in PG deploy_state -> active_slot is now B!
  DS_active_slot=B; DS_phase=stable; DS_active_release='${dir}/rel-new'; DS_candidate_slot=''; DS_candidate_release=''; DS_lock_version=9
}
ds_load() {
  printf 'DS_LOAD_REFRESH:slot=%s\n' "$DS_active_slot" >> '${traceFile}'
  return 0
}
bash() {
  if [[ "$*" == *"v5-caddy-apply.sh"*"--verify"* ]]; then return 0; fi
  command bash "$@"
}
verify_asset_surface() {
  printf 'ASSET_VERIFY_PORT:%s:ACTIVE_SLOT=%s\n' "$1" "$ACTIVE_SLOT" >> '${traceFile}'
  return 0
}
deploy_dual_slot_graceful_cutover '${dir}/rel-new' '${dir}/rel-old' '${dir}/rel-old' 0
`)
    assert.equal(posRes.status, 0, posRes.stderr || posRes.stdout)
    const trace = await readFile(traceFile, 'utf8')
    const step4At = trace.indexOf('CAS:step=4:generation=31')
    const verifyAt = trace.indexOf(`VERIFY_MATRIX:cand=B:rel=${dir}/rel-new:gen=31`)
    const evidenceAt = trace.indexOf(`ASSERT_EVIDENCE:rel=${dir}/rel-new:gen=31`)
    const readyAt = trace.indexOf('CAS:step=10:')
    const finalizeAt = trace.indexOf('FINALIZE_STEPS:B:A')
    const refreshAt = trace.indexOf('DS_LOAD_REFRESH:slot=B')
    const assetAt = trace.indexOf('ASSET_VERIFY_PORT:18795:ACTIVE_SLOT=B')
    assert.ok(
      step4At >= 0 &&
        verifyAt > step4At &&
        evidenceAt > verifyAt &&
        readyAt > evidenceAt &&
        finalizeAt > readyAt &&
        refreshAt > finalizeAt &&
        assetAt > refreshAt,
      `C1+W10 expected exact order (step=4 -> verify -> assert_evidence -> READY -> finalize -> ds_load refresh -> asset verify port 18795), got:\n${trace}`,
    )

    // 2) Negative C1: verification failure closes run, recovers to stable, NEVER writes READY or enters finalize_run_steps!
    const failTrace = path.join(dir, 'c1-fail.trace')
    const failRes = runBash(`
set -euo pipefail
${baseStubs}
ds_cas_or_die() { printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${failTrace}'; if [[ "$1" == *"generation=31"* ]]; then DS_generation=31; fi; }
run_candidate_release_verification() { printf 'VERIFY_FAIL\n' >> '${failTrace}'; return 1; }
close_release_verification_run() { printf 'CLOSE_RUN:%s\n' "$1" >> '${failTrace}'; }
recover_canary_prep() { printf 'RECOVER_PREP:%s\n' "$1" >> '${failTrace}'; CANDIDATE_PREP_RECOVERED=1; }
finalize_run_steps() { printf 'FORBIDDEN_FINALIZE\n' >> '${failTrace}'; return 99; }
deploy_dual_slot_graceful_cutover '${dir}/rel-new' '${dir}/rel-old' '${dir}/rel-old' 0
`)
    assert.equal(failRes.status, 1)
    const fTrace = await readFile(failTrace, 'utf8')
    assert.match(fTrace, /VERIFY_FAIL/)
    assert.match(fTrace, /CLOSE_RUN:failed/)
    assert.match(fTrace, /RECOVER_PREP:B/)
    assert.doesNotMatch(fTrace, /CAS:step=10:/)
    assert.doesNotMatch(fTrace, /FORBIDDEN_FINALIZE/)
  })

  test('C5: Step 2+ abort_continue fences exposed candidate B before reverting Caddy, drains B nonSurvivableInFlight to 0 before systemctl stop, and fails closed on drain timeout', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-c5-abort-'))
    tempDirs.push(dir)
    const envFile = path.join(dir, 'commercial-v5.env')
    const remoteFenceState = path.join(dir, '.cutover-fence.state')
    const traceFile = path.join(dir, 'c5.trace')
    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeFile(envFile, 'OC_EGRESS_SECRET=p2b-test-secret-555\n')
    await writeFile(path.join(fakeBin, 'ssh'), '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(path.join(fakeBin, 'ssh'), 0o755)

    let candPolls = 0
    const { tracker: candTracker, privPort: candPort } = await startRealOldSlotControlServer({
      slot: 'B',
      onRequest: (method, url) => {
        appendFileSync(traceFile, `CAND_HTTP:${method}:${url}\n`)
        if (method === 'GET' && url === '/internal/v5/cutover-readiness') {
          if (candTracker.snapshot().nonSurvivableInFlight > 0) {
            candPolls += 1
            if (candPolls >= 2) {
              releaseCandStream()
            }
          }
        }
      },
    })
    const releaseCandStream = candTracker.begin('externalApi')

    // 1) Positive C5: abort_continue A B 1 -> fences B BEFORE Caddy revert -> drains B -> stops B only after inflight == 0
    const posRes = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-c5-1'; OP='op-c5-1'; DS_generation=21; DS_transition_step=0
DS_phase=aborting; DS_active_slot=A; DS_candidate_slot=B
OC_V5_ABORT_CAND_DRAIN_WAIT_SEC=10; OC_V5_CUTOVER_DRAIN_POLL_SEC=1
slot_priv() { [[ "$1" == B ]] && echo '${candPort}' || echo 18896; }
bg_current_release() { echo '${dir}/rel-old'; }
assert_release_marker() { :; }
assert_release_required_migrations() { :; }
remote_env_get() { echo ''; }
require_mutation_lease_for_compensation() { return 0; }
mutation_lease_live() { return 0; }
cancel_slot_standby_stop_timer() { return 0; }
unfence_cutover_slot_if_needed() { printf 'UNFENCE_OLD:%s\n' "$1" >> '${traceFile}'; return 0; }
assert_web_storage_rollback_transition() { return 0; }
assert_lossless_turn_tape_floor() { return 0; }
assert_lossless_runtime_tuple_floor() { return 0; }
caddy_render_reload() { printf 'CADDY_REVERT_TO_OLD\n' >> '${traceFile}'; return 0; }
ds_cas_or_die() { printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${traceFile}'; DS_transition_step="$2"; }
wait_for_slot_leadership() { printf 'WAIT_OLD_LEADER:%s\n' "$1" >> '${traceFile}'; return 0; }
smoke() { printf 'SMOKE_OLD:%s\n' "$1" >> '${traceFile}'; return 0; }
sshk() { printf 'SSHK:%s\n' "$*" >> '${traceFile}'; return 0; }
rollback_egress_transition_for_generation() { return 0; }
_clear_prewarm_only_state() { :; }
mark_gate_waivers_revoked() { :; }
cleanup_uncommitted_gate_waivers() { :; }
abort_continue A B 1
`)
    assert.equal(posRes.status, 0, posRes.stderr || posRes.stdout)
    assert.ok(candPolls >= 2, 'C5: must poll candidate B readiness until nonSurvivableInFlight reaches 0')
    const trace = await readFile(traceFile, 'utf8')
    const fenceCand = trace.indexOf('CAND_HTTP:POST:/internal/v5/cutover-fence')
    const caddyRevert = trace.indexOf('CADDY_REVERT_TO_OLD')
    const smokeOld = trace.indexOf('SMOKE_OLD:18790')
    const drainPoll = trace.indexOf('CAND_HTTP:GET:/internal/v5/cutover-readiness')
    const stopCand = trace.indexOf('SSHK:systemctl stop openclaude-v5-b.service')
    assert.ok(
      fenceCand >= 0 &&
        caddyRevert > fenceCand &&
        smokeOld > caddyRevert &&
        drainPoll > smokeOld &&
        stopCand > drainPoll,
      `C5 expected order (fence cand B -> revert Caddy -> old leader+smoke -> drain cand B -> stop B), got:\n${trace}`,
    )

    // 2) Negative C5: candidate B stays busy (nonSurvivableInFlight=1) past timeout -> MUST NOT stop B or commit stable!
    const stuckTrace = path.join(dir, 'c5-stuck.trace')
    const releaseStuckB = candTracker.begin('externalApi')
    try {
      const stuckRes = await runBashAsync(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
MUTATION_DEPLOY_ID='dep-c5-2'; OP='op-c5-2'; DS_generation=22; DS_transition_step=0
DS_phase=aborting; DS_active_slot=A; DS_candidate_slot=B
OC_V5_ABORT_CAND_DRAIN_WAIT_SEC=1; OC_V5_CUTOVER_DRAIN_POLL_SEC=1
slot_priv() { [[ "$1" == B ]] && echo '${candPort}' || echo 18896; }
bg_current_release() { echo '${dir}/rel-old'; }
assert_release_marker() { :; }
assert_release_required_migrations() { :; }
remote_env_get() { echo ''; }
require_mutation_lease_for_compensation() { return 0; }
mutation_lease_live() { return 0; }
cancel_slot_standby_stop_timer() { return 0; }
unfence_cutover_slot_if_needed() { return 0; }
assert_web_storage_rollback_transition() { return 0; }
assert_lossless_turn_tape_floor() { return 0; }
assert_lossless_runtime_tuple_floor() { return 0; }
caddy_render_reload() { printf 'CADDY_REVERT_TO_OLD\n' >> '${stuckTrace}'; return 0; }
ds_cas_or_die() { printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${stuckTrace}'; DS_transition_step="$2"; }
wait_for_slot_leadership() { return 0; }
smoke() { return 0; }
sshk() { printf 'SSHK:%s\n' "$*" >> '${stuckTrace}'; return 0; }
abort_continue A B 1
`)
      assert.equal(stuckRes.status, 1, 'C5: abort_continue must exit 1 when candidate B fails to drain')
      const sTrace = await readFile(stuckTrace, 'utf8')
      assert.match(sTrace, /CADDY_REVERT_TO_OLD/, 'C5: Caddy must still have reverted to old A')
      assert.doesNotMatch(sTrace, /systemctl stop openclaude-v5-b\.service/, 'C5: MUST NOT stop busy candidate B')
      assert.doesNotMatch(sTrace, /phase='stable'/, 'C5: MUST NOT commit stable while candidate B is still draining')
    } finally {
      releaseStuckB()
    }

    // 3) abort() captures cand_exposed=1 BEFORE CAS resets transition_step=0 (finalizing step=2)
    const abortCapture = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=1; KL_HOST=fake
DS_phase=finalizing; DS_transition_step=2; DS_active_slot=A; DS_candidate_slot=B; DS_generation=23; DS_cohort_percent=100
ds_snapshot() { :; }
ds_assert_phase() { :; }
require_mutation_lease_for_compensation() { return 0; }
ds_cas_or_die() { DS_phase=aborting; DS_transition_step=0; }
cancel_slot_standby_stop_timer() { return 0; }
sshk() { :; }
run() { :; }
unfence_cutover_slot_if_needed() { return 0; }
abort_continue() { printf 'ABORT_CALL:old=%s:cand=%s:exposed=%s:step=%s\n' "$1" "$2" "$3" "$DS_transition_step"; }
abort
`)
    assert.equal(abortCapture.status, 0, abortCapture.stderr || abortCapture.stdout)
    assert.match(abortCapture.stdout, /ABORT_CALL:old=A:cand=B:exposed=1:step=0/)
  })

  test('dual-slot --egress: routes eligible dual-slot egress deploys, fails closed on busy/missing/dirty preconditions, executes single forward flip + joint verification, and enforces symmetric rollback order', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-egress-dual-'))
    tempDirs.push(dir)
    const relOld = path.join(dir, 'rel-old')
    const relNew = path.join(dir, 'rel-new')
    for (const rel of [relOld, relNew]) {
      const deployDir = path.join(rel, 'deploy', 'v5')
      await mkdir(deployDir, { recursive: true })
      await writeFile(path.join(deployDir, 'openclaude-v5-egress.service'), '[Unit]\n')
      await writeFile(path.join(deployDir, 'openclaude-v5-egress@.service'), '[Unit]\n')
      await writeFile(path.join(deployDir, 'openclaude-v5-egress@.socket'), '[Socket]\n')
      await writeFile(path.join(deployDir, '99-openclaude-v5-egress.sysctl.conf'), 'net.ipv4.tcp_migrate_req=1\n')
    }

    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    // Local ssh shim that preserves stdin for `bash -s -- <b64>` heredocs
    await writeFile(
      path.join(fakeBin, 'ssh'),
      `#!/usr/bin/env bash
set -euo pipefail
shift
exec bash -c "$*"
`,
    )
    await chmod(path.join(fakeBin, 'ssh'), 0o755)
    await writeFile(
      path.join(fakeBin, 'systemctl'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "is-active" ]]; then
  case "\${2:-}" in
    openclaude-v5-egress@B.service) echo "\${FAKE_IDLE_EGRESS_STATE-inactive}" ;;
    openclaude-v5-egress.service) echo "\${FAKE_LEGACY_EGRESS_STATE-inactive}" ;;
    *) echo "inactive" ;;
  esac
  exit 0
fi
exit 0
`,
    )
    await chmod(path.join(fakeBin, 'systemctl'), 0o755)
    await writeFile(
      path.join(fakeBin, 'sysctl'),
      `#!/usr/bin/env bash
set -euo pipefail
echo "\${FAKE_TCP_MIGRATE_REQ:-1}"
`,
    )
    await chmod(path.join(fakeBin, 'sysctl'), 0o755)

    const routingStubs = `
export PATH='${fakeBin}':"$PATH"
DRY=0; KL_HOST=fake
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
CAPTURED_EGRESS_PREDECESSOR='${relOld}'
assert_overrides_no_remove_keys() { :; }
assert_no_rollout_in_progress() { :; }
resolve_active_lane() { ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service; }
assert_bluegreen_layout() { :; }
assert_target_runtime_image_ready() { :; }
bg_current_release() { echo '${relOld}'; }
egress_running_cwd() { echo '${relOld}'; }
egress_slots_remote() { echo "openclaude-v5-egress@A.service 23456 ${relOld}"; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
build_release() { BUILT_RELEASE='${relNew}'; }
prepare_live_baseline_safety() { :; }
knowledge_planet_plugin_advisory_gate() { KP_PLUGIN_PROMOTE=0; }
weibo_plugin_advisory_gate() { WB_PLUGIN_PROMOTE=0; }
hotcfg_bundle_axis_on() { return 1; }
hotcfg_release_axis_on() { return 1; }
ds_load() { DS_phase=stable; DS_active_slot=A; DS_active_release='${relOld}'; DS_previous_active_release=''; DS_generation=40; return 0; }
ds_exec() {
  local sql; sql="$(cat)"
  if [[ "$sql" == *"to_regclass('public.flow_media_jobs')"* ]]; then echo 'flow_media_jobs'
  elif [[ "$sql" == *"to_regclass('public.release_egress_transitions')"* ]]; then echo 'release_egress_transitions'
  elif [[ "$sql" == *"FROM release_egress_transitions"* ]]; then echo "\${FAKE_DIRTY_EGRESS_ROWS:-0}"
  else echo 0
  fi
}
assert_direct_turn_timeline_pair() { return 0; }
assert_web_storage_rollback_transition() { return 0; }
capability_matrix_preflight() { return 0; }
slot_priv_control_call() {
  printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"inFlightTrackerV2":true,"capabilities":{"inFlightTrackerV2":true},"activeFlow":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$1"
}
`

    // 1) Positive routing: --with-dist --egress with healthy dual-slot egress enters deploy_dual_slot_graceful_cutover!
    const routeTrace = path.join(dir, 'route-pos.trace')
    const routePos = runBash(`
set -euo pipefail
set -- --with-dist --egress
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${routingStubs}
deploy_dual_slot_graceful_cutover() {
  printf 'DUAL_EGRESS_CUTOVER:target=%s:prev=%s:egress=%s:cur=%s:idle=%s\n' "$1" "$2" "$3" "$COMMERCIAL_EGRESS_DUAL_SLOT_CUR" "$COMMERCIAL_EGRESS_DUAL_SLOT_IDLE" >> '${routeTrace}'
  return 0
}
commercial_wait_for_cutover_idle() {
  printf 'FORBIDDEN_SINGLE_SLOT\n' >> '${routeTrace}'
  return 99
}
deploy
`)
    assert.equal(routePos.status, 0, routePos.stderr || routePos.stdout)
    const routeOut = await readFile(routeTrace, 'utf8')
    assert.match(routeOut, new RegExp(`DUAL_EGRESS_CUTOVER:target=${relNew}:prev=${relOld}:egress=${relOld}:cur=A:idle=B`))
    assert.doesNotMatch(routeOut, /FORBIDDEN_SINGLE_SLOT/)

    // 2) Negative precheck matrix (real remote probe): idle draining, legacy busy, tcp_migrate_req=0, dirty transition row, missing template -> all fall back to single-slot idle
    const relNoTpl = path.join(dir, 'rel-no-tpl')
    await mkdir(path.join(relNoTpl, 'deploy', 'v5'), { recursive: true })
    await writeFile(path.join(relNoTpl, 'deploy', 'v5', 'openclaude-v5-egress.service'), '[Unit]\n')
    const relPrevNoSysctl = path.join(dir, 'rel-prev-no-sysctl')
    await mkdir(path.join(relPrevNoSysctl, 'deploy', 'v5'), { recursive: true })
    await writeFile(path.join(relPrevNoSysctl, 'deploy', 'v5', 'openclaude-v5-egress.service'), '[Unit]\n')
    await writeFile(path.join(relPrevNoSysctl, 'deploy', 'v5', 'openclaude-v5-egress@.service'), '[Unit]\n')
    await writeFile(path.join(relPrevNoSysctl, 'deploy', 'v5', 'openclaude-v5-egress@.socket'), '[Socket]\n')
    const egressFallbacks: Array<{ name: string; extra: string; env?: Record<string, string> }> = [
      { name: 'idle-slot-draining', extra: '', env: { FAKE_IDLE_EGRESS_STATE: 'deactivating' } },
      { name: 'both-slots-active', extra: '', env: { FAKE_IDLE_EGRESS_STATE: 'active' } },
      { name: 'idle-slot-empty-systemctl-error', extra: '', env: { FAKE_IDLE_EGRESS_STATE: '' } },
      { name: 'legacy-unit-active', extra: '', env: { FAKE_LEGACY_EGRESS_STATE: 'active' } },
      { name: 'tcp-migrate-off', extra: '', env: { FAKE_TCP_MIGRATE_REQ: '0' } },
      { name: 'dirty-transition-row', extra: '', env: { FAKE_DIRTY_EGRESS_ROWS: '1' } },
      { name: 'target-missing-slot-tpl', extra: `build_release() { BUILT_RELEASE='${relNoTpl}'; }` },
      {
        name: 'prev-missing-sysctl',
        extra: `CAPTURED_EGRESS_PREDECESSOR='${relPrevNoSysctl}'; egress_running_cwd() { echo '${relPrevNoSysctl}'; }; egress_slots_remote() { echo "openclaude-v5-egress@A.service 23456 ${relPrevNoSysctl}"; }`,
      },
    ]
    for (const tc of egressFallbacks) {
      const fbTrace = path.join(dir, `egress-fb-${tc.name}.trace`)
      const fbRes = runBash(
        `
set -euo pipefail
set -- --with-dist --egress
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${routingStubs}
${tc.extra}
deploy_dual_slot_graceful_cutover() { printf 'UNEXPECTED_DUAL\n' >> '${fbTrace}'; return 98; }
commercial_wait_for_cutover_idle() { printf 'FELL_BACK\n' >> '${fbTrace}'; return 44; }
deploy
`,
        tc.env ?? {},
      )
      assert.equal(fbRes.status, 44, `${tc.name} expected rc=44, got ${fbRes.status}: ${fbRes.stderr}`)
      const tr = await readFile(fbTrace, 'utf8')
      assert.match(tr, /FELL_BACK/)
      assert.doesNotMatch(tr, /UNEXPECTED_DUAL/)
    }

    // 3) Full end-to-end orchestration for deploy_dual_slot_graceful_cutover with RESTART_EGRESS=1
    const prewarmState = path.join(dir, '.prewarm-only.state')
    const orchStubs = (tracePath: string) => `
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; WITH_DIST=1; RESTART_EGRESS=1
PREWARM_ONLY_STATE_FILE='${prewarmState}'
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
ACTIVE_STATE_LOADED=1
DS_phase=stable; DS_active_slot=A; DS_active_release='${relOld}'; DS_previous_active_release=''; DS_generation=40; DS_transition_step=0; DS_lock_version=5
assert_commercial_flavor_on_target() { :; }
assert_release_marker() { :; }
assert_release_required_migrations() { :; }
assert_release_baseline_security() { :; }
assert_release_capability_for_sessions_pg() { :; }
assert_lossless_turn_tape_floor() { :; }
assert_model_authority_floor() { :; }
assert_direct_turn_timeline_pair() { :; }
assert_web_storage_rollback_transition() { :; }
sync_assets_to_pool() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
cancel_slot_standby_stop_timer() { :; }
prepare_idle_candidate_slot_for_release() { :; }
init_candidate_slot() { :; }
start_candidate_unit_and_wait() { :; }
verify_slot_running_release() { :; }
smoke_candidate_healthz() { :; }
capability_matrix_preflight() { :; }
run_candidate_release_verification() { return 0; }
assert_release_verification_evidence() { return 0; }
egress_slots_remote() { echo "openclaude-v5-egress@A.service 23456 ${relOld}"; }
egress_running_cwd() { echo '${relOld}'; }
egress_gate_prelude() { printf 'EGRESS_GATE_PRELUDE\n' >> '${tracePath}'; return 0; }
weibo_plugin_pre_activation_bracket() { return 0; }
begin_planned_maintenance() { printf 'MAINT_BEGIN:%s:%s\n' "$1" "$2" >> '${tracePath}'; PLANNED_MAINTENANCE_ACTIVE=1; return 0; }
end_planned_maintenance() { printf 'MAINT_END\n' >> '${tracePath}'; PLANNED_MAINTENANCE_ACTIVE=0; return 0; }
assert_mutation_lease_alive() { printf 'LEASE_ALIVE:%s\n' "$1" >> '${tracePath}'; return 0; }
require_mutation_lease_for_compensation() { printf 'LEASE_COMP:%s\n' "$1" >> '${tracePath}'; return 0; }
mutation_lease_live() { return 0; }
ds_cas_or_die() {
  printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${tracePath}'
  if [[ "$1" == *"generation=41"* ]]; then DS_generation=41; fi
  DS_transition_step="$2"
}
ds_exec() {
  local sql; sql="$(cat)"
  if [[ "$sql" == *"to_regclass('public.release_egress_transitions')"* ]]; then echo 'release_egress_transitions'
  elif [[ "$sql" == *"SELECT count(*)::int FROM release_egress_transitions"* ]]; then echo '0'
  elif [[ "$sql" == *"INSERT INTO release_egress_transitions"* ]]; then
    printf 'PG_EGRESS_READY_INSERT:gen=%s\n' "$DS_generation" >> '${tracePath}'
    echo '1'
  elif [[ "$sql" == *"SET status='active'"* ]]; then
    printf 'PG_EGRESS_ACTIVE_CAS:gen=%s\n' "$DS_generation" >> '${tracePath}'
    echo '1'
  elif [[ "$sql" == *"SET status='rolled_back'"* ]]; then
    printf 'PG_EGRESS_ROLLED_BACK:gen=%s\n' "$DS_generation" >> '${tracePath}'
    echo '1'
  else echo '0'
  fi
}
finalize_run_steps() {
  printf 'FINALIZE_STEPS:%s:%s\n' "$1" "$2" >> '${tracePath}'
  DS_active_slot=B; DS_phase=stable; DS_active_release='${relNew}'; DS_previous_active_release='${relOld}'; DS_candidate_slot=''; DS_candidate_release=''; DS_lock_version=9
}
ds_load() { printf 'DS_LOAD_REFRESH:slot=%s\n' "$DS_active_slot" >> '${tracePath}'; return 0; }
activate_egress_release() { printf 'EGRESS_ACTIVATE:%s<-%s\n' "$1" "$2" >> '${tracePath}'; return 0; }
smoke() { printf 'SMOKE:%s\n' "$1" >> '${tracePath}'; return 0; }
minimum_functional_core() { printf 'MIN_FUNC:%s:%s:%s\n' "$1" "$2" "$3" >> '${tracePath}'; return 0; }
verify_public_surface() { printf 'PUBLIC_SURFACE:%s:slot=%s:port=%s\n' "$1" "$ACTIVE_SLOT" "$ACTIVE_PORT" >> '${tracePath}'; return 0; }
rollback() { printf 'ROLLBACK:N=%s\n' "$ROLLBACK_N" >> '${tracePath}'; return 0; }
mark_deploy_recovery_required() { printf 'RECOVERY_REQUIRED:%s\n' "$1" >> '${tracePath}'; return 0; }
smoke_sourcemap_sealed() { return 0; }
mark_gate_waivers_committed() { :; }
gc_releases() { :; }
`

    // 3a) Positive: exact ordering across master finalize -> single forward egress flip -> joint smoke + functional core + public surface -> end maintenance
    const okTrace = path.join(dir, 'orch-ok.trace')
    const okRes = runBash(`
set -euo pipefail
${orchStubs(okTrace)}
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 0
`)
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout)
    const okLog = await readFile(okTrace, 'utf8')
    const order = [
      'EGRESS_GATE_PRELUDE',
      'MAINT_BEGIN:deploy:1',
      'LEASE_ALIVE:deploy-master-flip',
      'PG_EGRESS_READY_INSERT:gen=41',
      'FINALIZE_STEPS:B:A',
      'DS_LOAD_REFRESH:slot=B',
      'LEASE_ALIVE:deploy-dual-slot-egress-flip',
      `EGRESS_ACTIVATE:${relNew}<-${relOld}`,
      'PG_EGRESS_ACTIVE_CAS:gen=41',
      'SMOKE:18795',
      `MIN_FUNC:deploy:${relNew}:18795`,
      'PUBLIC_SURFACE:deploy:slot=B:port=18795',
      'MAINT_END',
    ]
    let cursor = -1
    for (const marker of order) {
      const idx = okLog.indexOf(marker)
      assert.ok(idx > cursor, `Expected '${marker}' after index ${cursor}, full trace:\n${okLog}`)
      cursor = idx
    }
    assert.doesNotMatch(okLog, /ROLLBACK:/)

    // 3b) Negative: post-egress minimum_functional_core fails -> end_planned_maintenance BEFORE rollback, restore old egress BEFORE master rollback, mark rolled_back ONLY AFTER both succeed
    const mfcFailTrace = path.join(dir, 'orch-mfc-fail.trace')
    const mfcFailRes = runBash(`
set -euo pipefail
${orchStubs(mfcFailTrace)}
minimum_functional_core() { printf 'MIN_FUNC_FAIL:%s:%s\n' "$1" "$3" >> '${mfcFailTrace}'; return 1; }
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 0
`)
    assert.equal(mfcFailRes.status, 1)
    const mfcLog = await readFile(mfcFailTrace, 'utf8')
    const mfcOrder = [
      `EGRESS_ACTIVATE:${relNew}<-${relOld}`,
      'PG_EGRESS_ACTIVE_CAS:gen=41',
      'MIN_FUNC_FAIL:deploy:18795',
      'LEASE_COMP:deploy-dual-slot-egress-compensation',
      'MAINT_END',
      `EGRESS_ACTIVATE:${relOld}<-${relNew}`,
      'ROLLBACK:N=1',
      'PG_EGRESS_ROLLED_BACK:gen=41',
    ]
    cursor = -1
    for (const marker of mfcOrder) {
      const idx = mfcLog.indexOf(marker)
      assert.ok(idx > cursor, `Expected '${marker}' after index ${cursor} on post-egress failure, trace:\n${mfcLog}`)
      cursor = idx
    }

    // 3c) Negative: activate_egress_release itself fails (and old egress cwd still confirmed on relOld) -> no second egress flip, end maintenance BEFORE master rollback, mark rolled_back AFTER rollback succeeds
    const egFailTrace = path.join(dir, 'orch-eg-fail.trace')
    const egFailRes = runBash(`
set -euo pipefail
${orchStubs(egFailTrace)}
activate_egress_release() { printf 'EGRESS_ACTIVATE_FAIL:%s<-%s\n' "$1" "$2" >> '${egFailTrace}'; return 1; }
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 0
`)
    assert.equal(egFailRes.status, 1)
    const egLog = await readFile(egFailTrace, 'utf8')
    assert.match(egLog, /EGRESS_ACTIVATE_FAIL/)
    assert.doesNotMatch(egLog, /PG_EGRESS_ACTIVE_CAS/)
    const maintEndIdx = egLog.indexOf('MAINT_END')
    const rollbackIdx = egLog.indexOf('ROLLBACK:N=1')
    const rolledBackIdx = egLog.indexOf('PG_EGRESS_ROLLED_BACK:gen=41')
    assert.ok(
      maintEndIdx >= 0 && rollbackIdx > maintEndIdx && rolledBackIdx > rollbackIdx,
      `Expected MAINT_END -> ROLLBACK:N=1 -> PG_EGRESS_ROLLED_BACK, trace:\n${egLog}`,
    )
    assert.doesNotMatch(egLog, /RECOVERY_REQUIRED:/)

    // 3d) Negative: activate_egress_release fails AND old egress cwd NOT confirmed -> mark_deploy_recovery_required, do NOT blindly mark rolled_back
    const egDirtyTrace = path.join(dir, 'orch-eg-dirty.trace')
    const egDirtyRes = runBash(`
set -euo pipefail
${orchStubs(egDirtyTrace)}
activate_egress_release() { printf 'EGRESS_ACTIVATE_FAIL\n' >> '${egDirtyTrace}'; return 1; }
egress_running_cwd() { echo '/opt/openclaude/unknown'; }
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 0
`)
    assert.equal(egDirtyRes.status, 1)
    const dirtyLog = await readFile(egDirtyTrace, 'utf8')
    assert.match(dirtyLog, /RECOVERY_REQUIRED:/)
    assert.doesNotMatch(dirtyLog, /PG_EGRESS_ROLLED_BACK:/)
    assert.match(dirtyLog, /ROLLBACK:N=1/)

    // 3e) Negative: mutation lease lost right before egress flip -> crash-stop rc=86, preserve ready row for --recover, never touch egress or rollback
    const leaseLossTrace = path.join(dir, 'orch-lease-loss.trace')
    const leaseLossRes = runBash(`
set -euo pipefail
${orchStubs(leaseLossTrace)}
assert_mutation_lease_alive() {
  printf 'LEASE_ALIVE:%s\n' "$1" >> '${leaseLossTrace}'
  [[ "$1" != "deploy-dual-slot-egress-flip" ]]
}
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 0
`)
    assert.equal(leaseLossRes.status, 86, `expected crash-stop rc=86 on lease loss, got ${leaseLossRes.status}`)
    const leaseLog = await readFile(leaseLossTrace, 'utf8')
    assert.match(leaseLog, /PG_EGRESS_READY_INSERT:gen=41/)
    assert.doesNotMatch(leaseLog, /EGRESS_ACTIVATE:/)
    assert.doesNotMatch(leaseLog, /ROLLBACK:/)

    // 3f) Negative: rollback() terminates via internal `exit 1` -> subshell catches it, marks recovery required, and NEVER marks release_egress_transitions rolled_back
    const rbExitTrace = path.join(dir, 'orch-rb-exit.trace')
    const rbExitRes = runBash(`
set -euo pipefail
${orchStubs(rbExitTrace)}
minimum_functional_core() { return 1; }
rollback() { printf 'ROLLBACK_HARD_EXIT:N=%s\n' "$ROLLBACK_N" >> '${rbExitTrace}'; exit 1; }
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 0
`)
    assert.equal(rbExitRes.status, 1)
    const rbExitLog = await readFile(rbExitTrace, 'utf8')
    assert.match(rbExitLog, /ROLLBACK_HARD_EXIT:N=1/)
    assert.match(rbExitLog, /RECOVERY_REQUIRED:.*master rollback failed/)
    assert.doesNotMatch(rbExitLog, /PG_EGRESS_ROLLED_BACK:/)
  })

  test('dual-slot platform bundle (hc_bundle=1): routes standalone & joint --egress bundle deploys, fails closed on precheck violations, enforces exact Step 5 -> hot-refresh -> Step 6 -> joint history -> egress order, and rolls back / reconciles on failure or crash', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-p2b-bundle-dual-'))
    tempDirs.push(dir)
    const oldRev = 'aaaaaaaaaaaa'
    const newRev = 'bbbbbbbbbbbb'
    const platformRoot = path.join(dir, 'platform')
    const oldBundle = path.join(platformRoot, 'bundles', oldRev)
    const newBundle = path.join(platformRoot, 'bundles', newRev)
    await mkdir(oldBundle, { recursive: true })
    await mkdir(newBundle, { recursive: true })
    await writeFile(path.join(oldBundle, 'MANIFEST.json'), JSON.stringify({ schemaVersion: 1, digest: oldRev }) + '\n')
    await writeFile(path.join(newBundle, 'MANIFEST.json'), JSON.stringify({ schemaVersion: 1, digest: newRev }) + '\n')
    await symlink(`bundles/${oldRev}`, path.join(platformRoot, 'current'))

    const relOld = path.join(dir, 'rel-old')
    const relNew = path.join(dir, 'rel-new')
    const relNoRefresh = path.join(dir, 'rel-no-refresh')
    for (const rel of [relOld, relNew, relNoRefresh]) {
      const deployDir = path.join(rel, 'deploy', 'v5')
      await mkdir(deployDir, { recursive: true })
      await writeFile(path.join(deployDir, 'openclaude-v5-egress.service'), '[Unit]\n')
      await writeFile(path.join(deployDir, 'openclaude-v5-egress@.service'), '[Unit]\n')
      await writeFile(path.join(deployDir, 'openclaude-v5-egress@.socket'), '[Socket]\n')
      await writeFile(path.join(deployDir, '99-openclaude-v5-egress.sysctl.conf'), 'net.ipv4.tcp_migrate_req=1\n')
      await mkdir(path.join(rel, 'packages/web-react/dist'), { recursive: true })
      await writeFile(
        path.join(rel, 'packages/web-react/dist/index.html'),
        '<meta name="oc-build" content="abcdef123456">',
      )
      await mkdir(path.join(rel, 'packages/commercial/src/deploy'), { recursive: true })
    }
    await writeFile(
      path.join(relOld, 'packages/commercial/src/deploy/cutoverReadiness.ts'),
      "export const REFRESH_PLATFORM_BUNDLE_PATH = '/internal/v5/refresh-platform-bundle'\n",
    )
    await writeFile(
      path.join(relNew, 'packages/commercial/src/deploy/cutoverReadiness.ts'),
      "export const REFRESH_PLATFORM_BUNDLE_PATH = '/internal/v5/refresh-platform-bundle'\n",
    )
    await writeFile(
      path.join(relNoRefresh, 'packages/commercial/src/deploy/cutoverReadiness.ts'),
      '// legacy cutoverReadiness without bundle refresh endpoint\n',
    )

    const envFile = path.join(dir, 'commercial-v5.env')
    const histFile = path.join(dir, 'runtime-tuple.history')
    const remoteLibFile = path.join(dir, 'v5-runtime-release-lib.sh')
    const transFile = path.join(dir, '.dual-slot-bundle-transition.json')
    const remoteFenceState = path.join(dir, '.cutover-fence.state')
    const prewarmState = path.join(dir, '.prewarm-only.state')
    const writeInitialEnv = async () => {
      await writeFile(
        envFile,
        [
          'OC_EGRESS_SECRET=p2b-test-secret-555',
          'OC_RUNTIME_IMAGE=openclaude/runtime:v5-slim',
          'OC_RUNTIME_IMAGE_ID=sha256:1111222233334444',
          'OC_RUNTIME_RELEASE=/var/lib/openclaude-v5/runtime-releases/rel-rt-keep',
          `OC_PLATFORM_BUNDLE=${oldBundle}`,
          '',
        ].join('\n'),
      )
    }
    await writeInitialEnv()

    const fakeBin = path.join(dir, 'bin')
    await mkdir(fakeBin, { recursive: true })
    await writeFile(
      path.join(fakeBin, 'ssh'),
      '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n',
    )
    await chmod(path.join(fakeBin, 'ssh'), 0o755)
    await writeFile(
      path.join(fakeBin, 'systemctl'),
      '#!/usr/bin/env bash\nset -euo pipefail\nif [[ "${1:-}" == "is-active" ]]; then echo "inactive"; exit 0; fi\nexit 0\n',
    )
    await chmod(path.join(fakeBin, 'systemctl'), 0o755)
    await writeFile(path.join(fakeBin, 'sysctl'), '#!/usr/bin/env bash\necho 1\n')
    await chmod(path.join(fakeBin, 'sysctl'), 0o755)

    // ── 1) Positive routing: hc_bundle=1 bundle changed (standalone & joint --egress) + unchanged resets CHANGE=0 ──
    const routeStubs = `
export PATH='${fakeBin}':"$PATH"
DRY=0; KL_HOST=fake
V5_ENV='${envFile}'; OC_HOTCFG_PLATFORM_ROOT='${platformRoot}'; OC_HOTCFG_HISTORY='${histFile}'; HOTCFG_REMOTE_LIB='${remoteLibFile}'
DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
CAPTURED_EGRESS_PREDECESSOR='${relOld}'
assert_overrides_no_remove_keys() { :; }
assert_no_rollout_in_progress() { :; }
resolve_active_lane() { ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service; }
assert_bluegreen_layout() { :; }
assert_target_runtime_image_ready() { :; }
bg_current_release() { echo '${relOld}'; }
egress_running_cwd() { echo '${relOld}'; }
egress_slots_remote() { echo "openclaude-v5-egress@A.service 23456 ${relOld}"; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
build_release() { BUILT_RELEASE='${relNew}'; }
prepare_live_baseline_safety() { :; }
knowledge_planet_plugin_advisory_gate() { KP_PLUGIN_PROMOTE=0; }
weibo_plugin_advisory_gate() { WB_PLUGIN_PROMOTE=0; }
hotcfg_bundle_axis_on() { return 0; }
hotcfg_release_axis_on() { return 1; }
build_platform_bundle() { BUILT_BUNDLE_REV='${newRev}'; }
sync_assets_to_pool() { :; }
ds_load() { DS_phase=stable; DS_active_slot=A; DS_active_release='${relOld}'; DS_previous_active_release=''; DS_generation=50; return 0; }
ds_exec() {
  local sql; sql="$(cat)"
  if [[ "$sql" == *"to_regclass('public.flow_media_jobs')"* ]]; then echo 'flow_media_jobs'
  elif [[ "$sql" == *"to_regclass('public.release_egress_transitions')"* ]]; then echo 'release_egress_transitions'
  else echo 0
  fi
}
assert_direct_turn_timeline_pair() { return 0; }
assert_web_storage_rollback_transition() { return 0; }
capability_matrix_preflight() { return 0; }
slot_priv_control_call() {
  printf '{"ok":true,"slot":"%s","fencing":false,"fenceOwnerSupported":true,"fenceTtlSupported":true,"inFlightTrackerV2":true,"capabilities":{"inFlightTrackerV2":true,"platformBundleRefreshSupported":true},"activeFlow":0,"nonSurvivableInFlight":0,"activeBrowserWs":0}\n' "$1"
}
`
    for (const cliArgs of ['--with-dist', '--with-dist --egress']) {
      const rTrace = path.join(dir, `bundle-route-${cliArgs.includes('egress') ? 'egress' : 'plain'}.trace`)
      const rRes = runBash(`
set -euo pipefail
set -- ${cliArgs}
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${routeStubs}
deploy_dual_slot_graceful_cutover() {
  printf 'DUAL_BUNDLE:change=%s:old=%s:new=%s:egress=%s:hc=%s\n' \
    "$COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE" "$COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV" "$COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV" "$RESTART_EGRESS" "$4" >> '${rTrace}'
  return 0
}
commercial_wait_for_cutover_idle() { printf 'FORBIDDEN_SINGLE_SLOT\n' >> '${rTrace}'; return 99; }
deploy
`)
      assert.equal(rRes.status, 0, rRes.stderr || rRes.stdout)
      const out = await readFile(rTrace, 'utf8')
      const wantEgress = cliArgs.includes('--egress') ? '1' : '0'
      assert.match(out, new RegExp(`DUAL_BUNDLE:change=1:old=${oldRev}:new=${newRev}:egress=${wantEgress}:hc=1`))
      assert.doesNotMatch(out, /FORBIDDEN_SINGLE_SLOT/)
    }

    // Unchanged bundle with hc_bundle=1 keeps COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=0 and still enters dual-slot
    const unchTrace = path.join(dir, 'bundle-unchanged.trace')
    const unchRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${routeStubs}
build_platform_bundle() { BUILT_BUNDLE_REV='${oldRev}'; }
deploy_dual_slot_graceful_cutover() {
  printf 'UNCHANGED_BUNDLE:change=%s\n' "$COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE" >> '${unchTrace}'
  return 0
}
commercial_wait_for_cutover_idle() { return 99; }
deploy
`)
    assert.equal(unchRes.status, 0, unchRes.stderr || unchRes.stdout)
    assert.match(await readFile(unchTrace, 'utf8'), /UNCHANGED_BUNDLE:change=0/)

    // ── 2) Fail-closed fallbacks to single-slot commercial_wait_for_cutover_idle ──
    const bundleFallbacks: Array<{
      name: string
      setup?: () => Promise<void>
      teardown?: () => Promise<void>
      extra: string
    }> = [
      {
        name: 'target-missing-refresh-endpoint',
        extra: `build_release() { BUILT_RELEASE='${relNoRefresh}'; }`,
      },
      {
        name: 'current-symlink-drift',
        setup: async () => {
          await rm(path.join(platformRoot, 'current'), { force: true })
          await symlink('bundles/cccccccccccc', path.join(platformRoot, 'current'))
        },
        teardown: async () => {
          await rm(path.join(platformRoot, 'current'), { force: true })
          await symlink(`bundles/${oldRev}`, path.join(platformRoot, 'current'))
        },
        extra: '',
      },
      {
        name: 'unresolved-applying-transition',
        setup: async () => {
          await writeFile(transFile, JSON.stringify({ schemaVersion: 1, status: 'applying', generation: 49 }) + '\n')
        },
        teardown: async () => {
          await rm(transFile, { force: true })
        },
        extra: '',
      },
      {
        name: 'unresolved-applied-transition',
        setup: async () => {
          await writeFile(transFile, JSON.stringify({ schemaVersion: 1, status: 'applied', generation: 49 }) + '\n')
        },
        teardown: async () => {
          await rm(transFile, { force: true })
        },
        extra: '',
      },
      {
        name: 'invalid-bundle-rev',
        extra: `build_platform_bundle() { BUILT_BUNDLE_REV='not-12-hex!!'; }`,
      },
      {
        name: 'missing-new-manifest',
        extra: `build_platform_bundle() { BUILT_BUNDLE_REV='dddddddddddd'; }`,
      },
      {
        name: 'hc-release-changed',
        extra: `
hotcfg_release_axis_on() { return 0; }
build_runtime_release() { BUILT_RUNTIME_RELEASE='/var/lib/openclaude-v5/runtime-releases/rel-rt-CHANGED'; RUNTIME_IMAGE_ID='sha256:1111222233334444'; }
`,
      },
    ]

    for (const tc of bundleFallbacks) {
      if (tc.setup) await tc.setup()
      try {
        const fbTrace = path.join(dir, `bundle-fb-${tc.name}.trace`)
        const fbRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
${routeStubs}
${tc.extra}
deploy_dual_slot_graceful_cutover() { printf 'UNEXPECTED_DUAL\n' >> '${fbTrace}'; return 98; }
commercial_wait_for_cutover_idle() { printf 'FELL_BACK:change=%s\n' "$COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE" >> '${fbTrace}'; return 44; }
deploy
`)
        assert.equal(fbRes.status, 44, `${tc.name} expected fallback rc=44, got ${fbRes.status}: ${fbRes.stderr}`)
        const tr = await readFile(fbTrace, 'utf8')
        assert.match(tr, /FELL_BACK:change=0/, `${tc.name} must reset change=0 and fall back to single-slot`)
        assert.doesNotMatch(tr, /UNEXPECTED_DUAL/)
      } finally {
        if (tc.teardown) await tc.teardown()
      }
    }

    // ── 3) Full end-to-end orchestration order (verify -> register -> Step 5 -> apply before smoke/MFC -> Step 7 -> commit history before egress) ──
    const { tracker: oldSlotTracker, privPort: oldPrivPort } = await startRealOldSlotControlServer({
      slot: 'A',
      onRequest: (method, url) => {
        if (activeTraceFile) appendFileSync(activeTraceFile, `OLD_HTTP:${method}:${url}\n`)
      },
    })

    let activeTraceFile = ''
    let candRefreshShouldFail = false
    let candRefreshSupported = true
    let refreshedInMemoryRev = oldRev
    const candTracker = createCutoverInFlightTracker()
    const candServer = createServer((req, res) => {
      const method = req.method ?? 'GET'
      const url = req.url ?? ''
      if (activeTraceFile) appendFileSync(activeTraceFile, `CAND_HTTP:${method}:${url}\n`)
      if (url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            channel: 'v5',
            slot: 'B',
            leadership: { state: 'leader', slot: 'B' },
            vip: 'owner',
          }),
        )
        return
      }
      if (url === '/internal/v5/control-probe') {
        if (req.headers['x-oc-egress-secret'] !== 'p2b-test-secret-555') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, slot: 'B' }))
        return
      }
      if (url.startsWith('/internal/v5/cutover-readiness')) {
        if (req.headers['x-oc-egress-secret'] !== 'p2b-test-secret-555') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            slot: 'B',
            fencing: candTracker.isFencing(),
            fenceOwnerSupported: true,
            fenceTtlSupported: true,
            inFlightTrackerV2: true,
            platformBundleRefreshSupported: candRefreshSupported,
            platformBundleRev: refreshedInMemoryRev,
            capabilities: {
              inFlightTrackerV2: true,
              platformBundleRefreshSupported: candRefreshSupported,
            },
            activeFlow: 0,
            activeTurnDispatches: 0,
            nonSurvivableInFlight: 0,
            activeBrowserWs: 0,
          }),
        )
        return
      }
      if (url === '/internal/v5/cutover-fence' && method === 'POST') {
        let raw = ''
        req.on('data', (c) => {
          raw += String(c)
        })
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}')
          if (parsed.enabled) {
            candTracker.setFencing(true, { ownerId: parsed.ownerId ?? 'abort', ttlMs: parsed.ttlMs ?? 60_000 })
          } else {
            candTracker.reset()
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              slot: 'B',
              fencing: candTracker.isFencing(),
              ownerId: parsed.ownerId ?? '',
              fenceOwnerId: parsed.ownerId ?? '',
            }),
          )
        })
        return
      }
      if (url === '/internal/v5/refresh-platform-bundle' && method === 'POST') {
        if (req.headers['x-oc-egress-secret'] !== 'p2b-test-secret-555') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
          return
        }
        let raw = ''
        req.on('data', (c) => {
          raw += String(c)
        })
        req.on('end', async () => {
          const parsed = JSON.parse(raw || '{}')
          const curTarget = await readlink(path.join(platformRoot, 'current'))
          const envNow = await readFile(envFile, 'utf8')
          if (activeTraceFile) {
            appendFileSync(
              activeTraceFile,
              `REFRESH_HANDLER:bundlePath=${parsed.bundlePath}:current=${curTarget}:envHasNew=${envNow.includes(`OC_PLATFORM_BUNDLE=${newBundle}`)}\n`,
            )
          }
          if (candRefreshShouldFail || curTarget !== `bundles/${newRev}` || parsed.bundlePath !== newBundle) {
            res.writeHead(409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'RuntimeActivationInProgress' }))
            return
          }
          refreshedInMemoryRev = newRev
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              slot: 'B',
              bundlePath: newBundle,
              bundleRev: newRev,
              bootHash: 'boot-hash-new',
            }),
          )
        })
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, slot: 'B' }))
    })
    await new Promise<void>((resolve) => candServer.listen(0, '127.0.0.1', resolve))
    const candPrivPort = (candServer.address() as AddressInfo).port
    closeables.push(() => new Promise<void>((resolve) => candServer.close(() => resolve())))

    const buildFullOrchScript = (tracePath: string, extraOverrides = '') => `
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; WITH_DIST=1; RESTART_EGRESS=1
V5_ENV='${envFile}'; OC_HOTCFG_PLATFORM_ROOT='${platformRoot}'; OC_HOTCFG_HISTORY='${histFile}'; HOTCFG_REMOTE_LIB='${remoteLibFile}'
DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
PREWARM_ONLY_STATE_FILE='${prewarmState}'
MUTATION_DEPLOY_ID='dep-bundle-e2e'; OP='op-bundle-e2e'
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
ACTIVE_STATE_LOADED=1
DS_phase=stable; DS_active_slot=A; DS_active_release='${relOld}'; DS_previous_active_release=''; DS_generation=60; DS_transition_step=0; DS_lock_version=5
KEEP_OLD_STANDBY_SEC=900; OC_V5_CUTOVER_DRAIN_WAIT_SEC=10; OC_V5_CUTOVER_DRAIN_POLL_SEC=1
BUILT_BUNDLE_REV='${newRev}'; RUNTIME_IMAGE_ID='sha256:1111222233334444'

slot_priv() { [[ "$1" == B ]] && echo '${candPrivPort}' || echo '${oldPrivPort}'; }
slot_port() { [[ "$1" == B ]] && echo 18795 || echo 18790; }
bg_current_release() { [[ "$1" == *"v5-b"* ]] && echo '${relNew}' || echo '${relOld}'; }
assert_commercial_flavor_on_target() { :; }
assert_release_marker() { :; }
assert_release_required_migrations() { :; }
assert_release_baseline_security() { :; }
assert_release_capability_for_sessions_pg() { :; }
assert_lossless_turn_tape_floor() { :; }
assert_lossless_runtime_tuple_floor() { :; }
assert_model_authority_floor() { :; }
assert_direct_turn_timeline_pair() { :; }
assert_web_storage_rollback_transition() { :; }
sync_assets_to_pool() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
cancel_slot_standby_stop_timer() { :; }
prepare_idle_candidate_slot_for_release() { :; }
init_candidate_slot() { :; }
start_candidate_unit_and_wait() { printf 'START_CAND:%s\n' "$1" >> '${tracePath}'; return 0; }
verify_slot_running_release() { return 0; }
smoke_candidate_healthz() { printf 'SMOKE_CAND_HZ:%s:%s\n' "$1" "$2" >> '${tracePath}'; return 0; }
capability_matrix_preflight() { return 0; }
hotcfg_rmt() {
  local fn="$1"; shift
  if [[ "$fn" == "oc_hotcfg_canary_boot" ]]; then
    printf 'CANARY_BOOT:img=%s:rev=%s:cur=%s\n' "$1" "$3" "$(readlink '${platformRoot}/current')" >> '${tracePath}'
    return 0
  fi
  export OC_HOTCFG_PLATFORM_ROOT='${platformRoot}' OC_HOTCFG_ENV_FILE='${envFile}' OC_HOTCFG_HISTORY='${histFile}'
  "$fn" "$@"
}
run_candidate_release_verification() {
  printf 'CAND_MATRIX_VERIFY:cur=%s\n' "$(readlink '${platformRoot}/current')" >> '${tracePath}'
  return 0
}
assert_release_verification_evidence() { return 0; }
egress_slots_remote() { echo "openclaude-v5-egress@A.service 23456 ${relOld}"; }
egress_running_cwd() { echo '${relOld}'; }
egress_gate_prelude() { return 0; }
egress_gate_conservation() { return 0; }
wait_for_slot_leadership() { printf 'WAIT_LEADER:%s\n' "$1" >> '${tracePath}'; return 0; }
weibo_plugin_pre_activation_bracket() { return 0; }
begin_planned_maintenance() { PLANNED_MAINTENANCE_ACTIVE=1; return 0; }
end_planned_maintenance() { PLANNED_MAINTENANCE_ACTIVE=0; return 0; }
assert_mutation_lease_alive() { printf 'LEASE_ALIVE:%s\n' "$1" >> '${tracePath}'; return 0; }
require_mutation_lease_for_compensation() { printf 'LEASE_COMP:%s\n' "$1" >> '${tracePath}'; return 0; }
mutation_lease_live() { return 0; }
caddy_render_reload() {
  printf 'CADDY_RENDER:override=%s:phase=%s:cur=%s\n' "\${DS_RENDER_STEP_OVERRIDE:-none}" "$DS_phase" "$(readlink '${platformRoot}/current')" >> '${tracePath}'
  return 0
}
bash() {
  if [[ "$*" == *"v5-caddy-apply.sh"*"--verify"* ]]; then return 0; fi
  command bash "$@"
}
schedule_old_slot_standby_stop() { return 0; }
sshk() {
  if [[ "$*" == *"systemctl start openclaude-v5.service"* ]]; then
    printf 'START_OLD_UNIT:cur=%s:env=%s\n' "$(readlink '${platformRoot}/current')" "$(grep '^OC_PLATFORM_BUNDLE=' '${envFile}' | tail -n1 | cut -d= -f2-)" >> '${tracePath}'
  fi
  printf 'SSHK:%s\n' "$*" >> '${tracePath}'
  return 0
}
ds_cas_or_die() {
  if [[ "$2" == "10" ]]; then
    printf 'CANARY_READY_CAS:transStatus=%s\n' "$(test -f '${transFile}' && jq -r .status '${transFile}' || echo missing)" >> '${tracePath}'
  fi
  printf 'CAS:step=%s:%s\n' "$2" "$1" >> '${tracePath}'
  if [[ "$1" == *"generation=61"* ]]; then DS_generation=61; fi
  if [[ "$1" == *"phase='finalizing'"* ]]; then DS_phase=finalizing; DS_candidate_slot=B; DS_candidate_release='${relNew}'; DS_transition_step=0; return 0; fi
  if [[ "$1" == *"phase='aborting'"* ]]; then DS_phase=aborting; DS_transition_step=0; return 0; fi
  if [[ "$1" == *"active_slot='B'"*"phase='stable'"* ]]; then
    DS_active_slot=B; DS_phase=stable; DS_previous_active_release="$DS_active_release"; DS_active_release='${relNew}'
    DS_candidate_slot=''; DS_candidate_release=''; DS_transition_step=0; return 0
  fi
  if [[ "$1" == *"phase='stable'"* ]]; then
    DS_phase=stable; DS_candidate_slot=''; DS_candidate_release=''; DS_transition_step=0; return 0
  fi
  DS_transition_step="$2"
}
ds_load() { return 0; }
ds_exec() {
  local sql; sql="$(cat)"
  if [[ "$sql" == *"to_regclass('public.release_egress_transitions')"* ]]; then echo 'release_egress_transitions'
  elif [[ "$sql" == *"INSERT INTO release_egress_transitions"* ]]; then
    printf 'PG_EGRESS_READY:transExists=%s\n' "$(test -f '${transFile}' && jq -r .status '${transFile}' || echo missing)" >> '${tracePath}'
    echo '1'
  elif [[ "$sql" == *"SET status='active'"* ]]; then echo '1'
  elif [[ "$sql" == *"SET status='rolled_back'"* ]]; then echo '1'
  else echo '0'
  fi
}
smoke() {
  printf 'SMOKE:port=%s:cur=%s:memRev=%s\n' "$1" "$(readlink '${platformRoot}/current')" "$(grep '^OC_PLATFORM_BUNDLE=' '${envFile}' | tail -n1 | cut -d= -f2-)" >> '${tracePath}'
  return 0
}
minimum_functional_core() {
  printf 'MFC:lane=%s:port=%s:cur=%s\n' "$1" "$3" "$(readlink '${platformRoot}/current')" >> '${tracePath}'
  return 0
}
dist_handshake_smoke() { return 0; }
activate_egress_release() {
  local hist_cnt=0
  [[ -f '${histFile}' ]] && hist_cnt="$(wc -l < '${histFile}' | tr -d '[:space:]')"
  printf 'ACTIVATE_EGRESS:%s<-%s:histLines=%s:transGone=%s\n' "$1" "$2" "$hist_cnt" "$(test ! -e '${transFile}' && echo yes || echo no)" >> '${tracePath}'
  return 0
}
verify_public_surface() { return 0; }
smoke_sourcemap_sealed() { return 0; }
gc_releases() { :; }
gc_runtime_artifacts() { printf 'GC_RUNTIME_ARTIFACTS\n' >> '${tracePath}'; return 0; }
mark_deploy_recovery_required() { printf 'RECOVERY_REQUIRED:%s\n' "$1" >> '${tracePath}'; return 0; }
${extraOverrides}
commercial_assert_bundle_dual_slot_ready '${relNew}' '${oldBundle}' '${newBundle}'
deploy_dual_slot_graceful_cutover '${relNew}' '${relOld}' '${relOld}' 1
`

    activeTraceFile = path.join(dir, 'bundle-e2e-ok.trace')
    const e2eOk = await runBashAsync(buildFullOrchScript(activeTraceFile))
    assert.equal(e2eOk.status, 0, e2eOk.stderr || e2eOk.stdout)
    assert.match(e2eOk.stdout, /bundle=dual-slot, egress=dual-slot/)
    assert.equal(await readlink(path.join(platformRoot, 'current')), `bundles/${newRev}`)
    assert.match(await readFile(envFile, 'utf8'), new RegExp(`^OC_PLATFORM_BUNDLE=${newBundle}$`, 'm'))
    let transStillExists = true
    try {
      await readFile(transFile)
    } catch {
      transStillExists = false
    }
    assert.equal(transStillExists, false, 'transition file MUST be deleted after joint history commit')

    // Verify runtime-tuple.history contains prestate (seq=1, oldBundle, relOld) + joint (seq=2, newBundle, relNew, parent=relOld)
    const histLines = (await readFile(histFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(histLines.length, 2, `expected prestate + joint in history, got ${histLines.length}`)
    assert.equal(histLines[0].transitionKind, 'prestate')
    assert.equal(histLines[0].bundle, oldBundle)
    assert.equal(histLines[0].masterRelease, relOld)
    assert.equal(histLines[1].transitionKind, 'joint')
    assert.equal(histLines[1].bundle, newBundle)
    assert.equal(histLines[1].masterRelease, relNew)
    assert.equal(histLines[1].previousMasterRelease, relOld)

    const e2eLog = await readFile(activeTraceFile, 'utf8')
    const expectedOrder = [
      'SMOKE_CAND_HZ:18795:B',
      'CAND_HTTP:GET:/internal/v5/cutover-readiness?capabilities=1',
      `CANARY_BOOT:img=sha256:1111222233334444:rev=${newRev}:cur=bundles/${oldRev}`,
      `CAND_MATRIX_VERIFY:cur=bundles/${oldRev}`,
      'CANARY_READY_CAS:transStatus=pending',
      'PG_EGRESS_READY:transExists=pending',
      'CAND_HTTP:GET:/internal/v5/control-probe',
      'LEASE_ALIVE:finalize-bundle-flip',
      `REFRESH_HANDLER:bundlePath=${newBundle}:current=bundles/${newRev}:envHasNew=true`,
      `SMOKE:port=18795:cur=bundles/${newRev}:memRev=${newBundle}`,
      `MFC:lane=finalize-precommit:port=18795:cur=bundles/${newRev}`,
      `ACTIVATE_EGRESS:${relNew}<-${relOld}:histLines=2:transGone=yes`,
      'GC_RUNTIME_ARTIFACTS',
    ]
    let posCursor = -1
    for (const marker of expectedOrder) {
      const idx = e2eLog.indexOf(marker)
      assert.ok(idx > posCursor, `Expected '${marker}' after ${posCursor}, full trace:\n${e2eLog}`)
      posCursor = idx
    }

    // ── 4a) Failure compensation: refresh-platform-bundle fails in apply -> immediately restores .env + current and aborts to old slot A ──
    const resetToOldLiveState = async () => {
      await rm(path.join(platformRoot, 'current'), { force: true })
      await symlink(`bundles/${oldRev}`, path.join(platformRoot, 'current'))
      await writeInitialEnv()
      await rm(histFile, { force: true })
      await rm(transFile, { force: true })
      oldSlotTracker.reset()
      candTracker.reset()
      refreshedInMemoryRev = oldRev
    }
    await resetToOldLiveState()
    candRefreshShouldFail = true
    activeTraceFile = path.join(dir, 'bundle-apply-fail.trace')
    const applyFailRes = await runBashAsync(buildFullOrchScript(activeTraceFile))
    candRefreshShouldFail = false
    assert.equal(applyFailRes.status, 1, 'apply failure must abort and exit 1')
    assert.equal(
      await readlink(path.join(platformRoot, 'current')),
      `bundles/${oldRev}`,
      'apply failure MUST restore platform/current to oldRev',
    )
    assert.match(
      await readFile(envFile, 'utf8'),
      new RegExp(`^OC_PLATFORM_BUNDLE=${oldBundle}$`, 'm'),
      'apply failure MUST restore OC_PLATFORM_BUNDLE to oldBundle',
    )
    assert.equal(oldSlotTracker.isFencing(), false, 'old slot A MUST be positively unfenced on apply failure')
    let transAfterApplyFail = true
    try {
      await readFile(transFile)
    } catch {
      transAfterApplyFail = false
    }
    assert.equal(transAfterApplyFail, false, 'abort_continue must clean up transition file after apply failure')

    // ── 4b) Step 6 precommit failure AFTER apply succeeded -> abort_continue restores .env + current BEFORE reverting Caddy to old slot A ──
    await resetToOldLiveState()
    activeTraceFile = path.join(dir, 'bundle-step6-fail.trace')
    const step6FailRes = await runBashAsync(
      buildFullOrchScript(
        activeTraceFile,
        `
minimum_functional_core() {
  printf 'STEP6_MFC_FAIL:cur=%s\n' "$(readlink '${platformRoot}/current')" >> '${activeTraceFile}'
  return 1
}
`,
      ),
    )
    assert.equal(step6FailRes.status, 1, 'Step 6 failure must abort and exit 1')
    assert.equal(
      await readlink(path.join(platformRoot, 'current')),
      `bundles/${oldRev}`,
      'abort_continue MUST restore platform/current to oldRev after Step 6 failure',
    )
    assert.match(
      await readFile(envFile, 'utf8'),
      new RegExp(`^OC_PLATFORM_BUNDLE=${oldBundle}$`, 'm'),
      'abort_continue MUST restore OC_PLATFORM_BUNDLE to oldBundle after Step 6 failure',
    )
    const step6Log = await readFile(activeTraceFile, 'utf8')
    const mfcFailAt = step6Log.indexOf(`STEP6_MFC_FAIL:cur=bundles/${newRev}`)
    const startOldUnitAt = step6Log.indexOf(`START_OLD_UNIT:cur=bundles/${oldRev}:env=${oldBundle}`)
    const abortCaddyRevertAt = step6Log.indexOf(`CADDY_RENDER:override=none:phase=aborting:cur=bundles/${oldRev}`)
    const oldSlotSmokeAt = step6Log.indexOf(`SMOKE:port=18790:cur=bundles/${oldRev}:memRev=${oldBundle}`)
    assert.ok(
      mfcFailAt >= 0 &&
        startOldUnitAt > mfcFailAt &&
        abortCaddyRevertAt > startOldUnitAt &&
        oldSlotSmokeAt > abortCaddyRevertAt,
      `Step 6 compensation MUST restore current/.env to oldRev BEFORE systemctl start old unit AND BEFORE Caddy revert, got:\n${step6Log}`,
    )

    // ── 4c) Canary prep failure & lease loss (rc=86) ──
    await resetToOldLiveState()
    candRefreshSupported = false
    activeTraceFile = path.join(dir, 'bundle-cap-fail.trace')
    const capFailRes = await runBashAsync(buildFullOrchScript(activeTraceFile))
    candRefreshSupported = true
    assert.equal(capFailRes.status, 1, 'candidate missing platformBundleRefreshSupported must fail closed in canary')
    assert.doesNotMatch(
      await readFile(activeTraceFile, 'utf8'),
      /REFRESH_HANDLER:/,
      'must never enter finalizing or flip bundle when candidate lacks capability',
    )

    // Lease loss right before bundle flip exits 86 without touching .env/current or compensating
    await resetToOldLiveState()
    activeTraceFile = path.join(dir, 'bundle-lease-86.trace')
    const lease86Res = await runBashAsync(
      buildFullOrchScript(
        activeTraceFile,
        `
assert_mutation_lease_alive() {
  [[ "$1" != "finalize-bundle-flip" ]]
}
`,
      ),
    )
    assert.equal(lease86Res.status, 86, 'lease loss at finalize-bundle-flip must crash-stop with rc=86')
    assert.equal(await readlink(path.join(platformRoot, 'current')), `bundles/${oldRev}`)
    assert.match(await readFile(envFile, 'utf8'), new RegExp(`^OC_PLATFORM_BUNDLE=${oldBundle}$`, 'm'))

    // ── 4d) --recover on stable: idempotently appends missing joint history, avoids duplicates, cleans stale pending, and fails closed on inconsistent state ──
    await resetToOldLiveState()
    const appliedPayload = {
      schemaVersion: 1,
      status: 'applied',
      generation: 77,
      candidateSlot: 'B',
      oldSlot: 'A',
      candidateRelease: relNew,
      previousRelease: relOld,
      oldBundle,
      oldBundleRev: oldRev,
      newBundle,
      newBundleRev: newRev,
      image: 'openclaude/runtime:v5-slim',
      imageId: 'sha256:1111222233334444',
      runtimeRelease: '/var/lib/openclaude-v5/runtime-releases/rel-rt-keep',
    }
    await writeFile(transFile, JSON.stringify(appliedPayload) + '\n')

    const stableRecoverTrace = path.join(dir, 'stable-recover.trace')
    const runStableRecover = (activeSlot: string, activeRel: string) =>
      runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
V5_ENV='${envFile}'; OC_HOTCFG_PLATFORM_ROOT='${platformRoot}'; OC_HOTCFG_HISTORY='${histFile}'; HOTCFG_REMOTE_LIB='${remoteLibFile}'
DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
DS_phase=stable; DS_transition_step=0; DS_active_slot='${activeSlot}'; DS_active_release='${activeRel}'; DS_candidate_slot=''; DS_generation=77
ds_snapshot() { :; }
finalize_ready_egress_transition() {
  local hcnt=0
  [[ -f '${histFile}' ]] && hcnt="$(wc -l < '${histFile}' | tr -d '[:space:]')"
  printf 'FINALIZE_READY_EGRESS:histLines=%s:transGone=%s\n' "$hcnt" "$(test ! -e '${transFile}' && echo yes || echo no)" >> '${stableRecoverTrace}'
  return 0
}
resolve_active_lane() { ACTIVE_SLOT='${activeSlot}'; ACTIVE_PORT=18795; }
smoke() { return 0; }
clear_deploy_recovery_marker_after_stable_recover() { return 0; }
recover
`)

    // First recover on stable appends 1 joint row BEFORE finalize_ready_egress_transition and deletes transition file
    const rec1 = runStableRecover('B', relNew)
    assert.equal(rec1.status, 0, rec1.stderr || rec1.stdout)
    let recHist = (await readFile(histFile, 'utf8')).trim().split('\n')
    assert.equal(recHist.length, 1)
    assert.equal(JSON.parse(recHist[0]).bundle, newBundle)
    assert.equal(JSON.parse(recHist[0]).masterRelease, relNew)
    assert.match(
      await readFile(stableRecoverTrace, 'utf8'),
      /FINALIZE_READY_EGRESS:histLines=1:transGone=yes/,
      'recover(stable) MUST reconcile bundle history BEFORE finalize_ready_egress_transition',
    )

    // Re-writing the exact same applied transition file and running recover again MUST NOT duplicate the history row!
    await writeFile(transFile, JSON.stringify(appliedPayload) + '\n')
    const rec2 = runStableRecover('B', relNew)
    assert.equal(rec2.status, 0, rec2.stderr || rec2.stdout)
    recHist = (await readFile(histFile, 'utf8')).trim().split('\n')
    assert.equal(recHist.length, 1, 'stable recover must be idempotent and not duplicate joint history entry')

    // Stale pending file (active_release != candidateRelease) is safely cleaned up
    await writeFile(transFile, JSON.stringify({ ...appliedPayload, status: 'pending' }) + '\n')
    const recPending = runStableRecover('A', relOld)
    assert.equal(recPending.status, 0, recPending.stderr || recPending.stdout)

    // Inconsistent applied file when active_slot/release is still old A/relOld MUST fail closed!
    await writeFile(transFile, JSON.stringify(appliedPayload) + '\n')
    const recInconsistent = runStableRecover('A', relOld)
    assert.notEqual(recInconsistent.status, 0, 'stable recover must fail closed when status=applied but active!=candidate')

    // ── 4e) Strict single-SSH tuple validation on pending registration, pre-apply tuple drift guard, & running old-slot rev heal ──
    await resetToOldLiveState()
    // Empty OC_RUNTIME_IMAGE_ID in V5_ENV -> register_dual_slot_pending_bundle_transition fails closed
    await writeFile(
      envFile,
      `OC_EGRESS_SECRET=p2b-test-secret-555\nOC_RUNTIME_IMAGE=openclaude/runtime:v5-slim\nOC_RUNTIME_IMAGE_ID=\nOC_PLATFORM_BUNDLE=${oldBundle}\n`,
    )
    const regMissingId = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'; DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=1
COMMERCIAL_BUNDLE_DUAL_SLOT_OLD='${oldBundle}'; COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV='${oldRev}'
COMMERCIAL_BUNDLE_DUAL_SLOT_NEW='${newBundle}'; COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV='${newRev}'
register_dual_slot_pending_bundle_transition '${relNew}' '${relOld}' 81 B A
`)
    assert.notEqual(regMissingId.status, 0, 'register_dual_slot_pending_bundle_transition must reject empty OC_RUNTIME_IMAGE_ID')

    // hc_release=1 with empty OC_RUNTIME_RELEASE -> register_dual_slot_pending_bundle_transition fails closed
    await writeFile(
      envFile,
      `OC_EGRESS_SECRET=p2b-test-secret-555\nOC_RUNTIME_IMAGE=openclaude/runtime:v5-slim\nOC_RUNTIME_IMAGE_ID=sha256:1111\nOC_RUNTIME_RELEASE=\nOC_PLATFORM_BUNDLE=${oldBundle}\n`,
    )
    const regMissingRt = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'; DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
hc_release=1
COMMERCIAL_BUNDLE_DUAL_SLOT_CHANGE=1
COMMERCIAL_BUNDLE_DUAL_SLOT_OLD='${oldBundle}'; COMMERCIAL_BUNDLE_DUAL_SLOT_OLD_REV='${oldRev}'
COMMERCIAL_BUNDLE_DUAL_SLOT_NEW='${newBundle}'; COMMERCIAL_BUNDLE_DUAL_SLOT_NEW_REV='${newRev}'
register_dual_slot_pending_bundle_transition '${relNew}' '${relOld}' 81 B A
`)
    assert.notEqual(regMissingRt.status, 0, 'register_dual_slot_pending_bundle_transition must reject empty OC_RUNTIME_RELEASE when hc_release=1')

    // Pre-apply tuple drift in V5_ENV -> apply fails closed BEFORE changing status to applying or overwriting drifted V5_ENV
    await resetToOldLiveState()
    await writeFile(
      transFile,
      JSON.stringify({ ...appliedPayload, status: 'pending', generation: 82 }) + '\n',
    )
    await writeFile(
      envFile,
      [
        'OC_EGRESS_SECRET=p2b-test-secret-555',
        'OC_RUNTIME_IMAGE=openclaude/runtime:v5-slim',
        'OC_RUNTIME_IMAGE_ID=sha256:DRIFTED_OUT_OF_BAND_9999',
        'OC_RUNTIME_RELEASE=/var/lib/openclaude-v5/runtime-releases/rel-rt-keep',
        `OC_PLATFORM_BUNDLE=${oldBundle}`,
        '',
      ].join('\n'),
    )
    const driftRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'; OC_HOTCFG_PLATFORM_ROOT='${platformRoot}'; OC_HOTCFG_HISTORY='${histFile}'; HOTCFG_REMOTE_LIB='${remoteLibFile}'
DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
assert_mutation_lease_alive() { return 0; }
slot_priv() { echo '${candPrivPort}'; }
apply_dual_slot_bundle_transition_if_pending B 82
`)
    assert.notEqual(driftRes.status, 0, 'apply must fail closed when live V5_ENV tuple drifted from pending snapshot')
    assert.equal(
      JSON.parse(await readFile(transFile, 'utf8')).status,
      'pending',
      'drift failure must leave transition status=pending so rollback will not clobber drifted env',
    )
    assert.match(await readFile(envFile, 'utf8'), /OC_RUNTIME_IMAGE_ID=sha256:DRIFTED_OUT_OF_BAND_9999/)

    // Running old slot with drifted in-memory platformBundleRev (!= oldRev) is refreshed back to oldBundle (and fails closed if refresh fails)
    await resetToOldLiveState()
    await rm(path.join(platformRoot, 'current'), { force: true })
    await symlink(`bundles/${newRev}`, path.join(platformRoot, 'current'))
    await writeFile(transFile, JSON.stringify({ ...appliedPayload, status: 'applied', generation: 83 }) + '\n')
    const healTrace = path.join(dir, 'old-slot-heal.trace')
    const healOk = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'; OC_HOTCFG_PLATFORM_ROOT='${platformRoot}'; OC_HOTCFG_HISTORY='${histFile}'; HOTCFG_REMOTE_LIB='${remoteLibFile}'
DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
slot_priv_control_call() {
  local slot="$1" method="$2" path="$3" body="\${4:-}"
  printf 'OLD_PRIV:%s:%s:%s:%s\n' "$slot" "$method" "$path" "$body" >> '${healTrace}'
  if [[ "$method" == "GET" ]]; then
    printf '{"ok":true,"slot":"A","fencing":false,"platformBundleRev":"${newRev}"}\n'
  else
    printf '{"ok":true,"slot":"A","bundleRev":"${oldRev}"}\n'
  fi
}
mark_deploy_recovery_required() { printf 'HEAL_RECOVERY_REQ:%s\n' "$1" >> '${healTrace}'; }
rollback_dual_slot_bundle_transition_if_present 83
`)
    assert.equal(healOk.status, 0, healOk.stderr || healOk.stdout)
    const healLog = await readFile(healTrace, 'utf8')
    assert.match(healLog, new RegExp(`OLD_PRIV:A:POST:/internal/v5/refresh-platform-bundle:\\{"bundlePath":"${oldBundle}"\\}`))
    assert.doesNotMatch(healLog, /HEAL_RECOVERY_REQ:/)

    await writeFile(transFile, JSON.stringify({ ...appliedPayload, status: 'applied', generation: 84 }) + '\n')
    const healFail = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'; OC_HOTCFG_PLATFORM_ROOT='${platformRoot}'; OC_HOTCFG_HISTORY='${histFile}'; HOTCFG_REMOTE_LIB='${remoteLibFile}'
DUAL_SLOT_BUNDLE_TRANSITION_FILE='${transFile}'
slot_priv_control_call() {
  local slot="$1" method="$2"
  if [[ "$method" == "GET" ]]; then
    printf '{"ok":true,"slot":"A","fencing":false,"platformBundleRev":"${newRev}"}\n'
  else
    return 1
  fi
}
mark_deploy_recovery_required() { printf 'HEAL_FAIL_RECOVERY:%s\n' "$1" >> '${healTrace}'; }
rollback_dual_slot_bundle_transition_if_present 84
`)
    assert.notEqual(healFail.status, 0, 'rollback must fail closed when drifted running old slot refresh fails')
    assert.match(await readFile(healTrace, 'utf8'), /HEAL_FAIL_RECOVERY:/)
  })

  test('recover_canary_prep rolls candidate slot symlink back to prior valid release without touching active slot', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-cand-symlink-rollback-'))
    tempDirs.push(dir)
    const fakeBin = path.join(dir, 'bin')
    const releasesDir = path.join(dir, 'releases')
    const relOldA = path.join(releasesDir, 'rel-old-valid-a')
    const relActiveB = path.join(releasesDir, 'rel-active-valid-b')
    const relBad1 = path.join(releasesDir, 'rel-cand-bad-1')
    const relBad2 = path.join(releasesDir, 'rel-cand-bad-2')
    const relIncomplete = path.join(releasesDir, 'rel-incomplete')
    const homeRoot = path.join(dir, 'homes')
    const v5Home = path.join(homeRoot, 'v5-main')
    const slotASrc = path.join(dir, 'openclaude-v5')
    const slotBSrc = path.join(dir, 'openclaude-v5-b')
    await Promise.all([
      mkdir(fakeBin, { recursive: true }),
      mkdir(relOldA, { recursive: true }),
      mkdir(relActiveB, { recursive: true }),
      mkdir(relBad1, { recursive: true }),
      mkdir(relBad2, { recursive: true }),
      mkdir(relIncomplete, { recursive: true }),
      mkdir(v5Home, { recursive: true }),
    ])
    for (const rel of [relOldA, relActiveB, relBad1, relBad2]) {
      await writeFile(path.join(rel, '.complete'), '{"sha":"0000000","builtAt":"20261222-000000"}\n')
    }
    await writeFile(path.join(v5Home, 'openclaude.json'), '{"gateway":{"port":18790,"bind":"127.0.0.1"}}\n')
    await symlink(relOldA, slotASrc)
    await symlink(relActiveB, slotBSrc)

    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(fakeSsh, '#!/usr/bin/env bash\nset -euo pipefail\nshift\nexec sh -c "$*"\n')
    await chmod(fakeSsh, 0o755)

    const commonOverrides = `
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; RELEASES_ROOT='${releasesDir}'; V5_HOME='${v5Home}'
MUTATION_LEASE_BYPASSED=1
slot_src() { case "$1" in A) echo '${slotASrc}' ;; B) echo '${slotBSrc}' ;; *) return 1 ;; esac; }
slot_home() { case "$1" in A) echo '${homeRoot}/slot-a' ;; B) echo '${homeRoot}/slot-b' ;; *) return 1 ;; esac; }
assert_release_marker() { return 0; }
run() { :; }
sshk() {
  if [[ "$*" == *"systemctl"* ]]; then return 0; fi
  sh -c "$*"
}
ds_cas_or_die() { :; }
`

    // 1) In-process candidate prep failure after init_candidate_slot flips A -> relBad1: restores A -> relOldA, never touches B
    const inProc = runBash(`
set -euo pipefail
${commonOverrides}
DS_active_slot=B; PREWARM_SKIP_UNIT_STOP=1; CANDIDATE_SYMLINK_FLIPPED=0
init_candidate_slot A '${relBad1}'
test "$(readlink -f '${slotASrc}')" = '${relBad1}'
PREWARM_SKIP_UNIT_STOP=0
recover_canary_prep A
`)
    assert.equal(inProc.status, 0, inProc.stderr || inProc.stdout)
    assert.equal(await readlink(slotASrc), relOldA, 'candidate slot A symlink must roll back to relOldA')
    assert.equal(await readlink(slotBSrc), relActiveB, 'active slot B symlink must never be touched')

    // 2) Out-of-process --recover after crash between init_candidate_slot and READY: restores A -> relOldA via durable .candidate-prevlink-A
    const crashInit = runBash(`
set -euo pipefail
${commonOverrides}
DS_active_slot=B; CANDIDATE_SYMLINK_FLIPPED=0
init_candidate_slot A '${relBad2}'
`)
    assert.equal(crashInit.status, 0, crashInit.stderr || crashInit.stdout)
    assert.equal(await readlink(slotASrc), relBad2)

    const crashRecover = runBash(`
set -euo pipefail
${commonOverrides}
DS_active_slot=B; PREWARM_SKIP_UNIT_STOP=0; CANDIDATE_SYMLINK_FLIPPED=0
recover_canary_prep A
`)
    assert.equal(crashRecover.status, 0, crashRecover.stderr || crashRecover.stdout)
    assert.equal(await readlink(slotASrc), relOldA, 'out-of-process recover_canary_prep must restore relOldA')
    assert.equal(await readlink(slotBSrc), relActiveB)

    // 3) Refuses to touch active slot or invalid slot
    const refuseActive = runBash(`
set -euo pipefail
${commonOverrides}
DS_active_slot=B
recover_canary_prep B
`)
    assert.notEqual(refuseActive.status, 0, 'recover_canary_prep must refuse candidate == DS_active_slot')
    assert.equal(await readlink(slotBSrc), relActiveB)

    // 4) Does not restore if prior candidate symlink pointed to an incomplete release (missing .complete)
    await rm(slotASrc, { force: true })
    await symlink(relIncomplete, slotASrc)
    const incompletePrev = runBash(`
set -euo pipefail
${commonOverrides}
DS_active_slot=B; PREWARM_SKIP_UNIT_STOP=0
init_candidate_slot A '${relBad1}'
recover_canary_prep A
`)
    assert.equal(incompletePrev.status, 0, incompletePrev.stderr || incompletePrev.stdout)
    assert.equal(await readlink(slotASrc), relBad1, 'must not roll back to an incomplete directory')
  })
})
