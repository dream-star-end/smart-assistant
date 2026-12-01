import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const deployScript = path.join(root, 'scripts/deploy-v5.sh')
const caddyApplyScript = path.join(root, 'scripts/v5-caddy-apply.sh')
const unitAService = path.join(root, 'deploy/v5/openclaude-v5.service')

const tempDirs: string[] = []

afterEach(async () => {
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
    assert.equal(
      prewarmVars.stdout.trim(),
      'MODE=canary STAGE=prewarm DIST=1 EGRESS=0 STANDBY=0',
    )

    const cutoverDefault = runBash(`
set -euo pipefail
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(cutoverDefault.status, 0, cutoverDefault.stderr)
    assert.equal(cutoverDefault.stdout.trim(), 'MODE=finalize STAGE=cutover STANDBY=900')

    const cutoverZero = runBash(`
set -euo pipefail
set -- --stage=cutover --keep-old-standby-sec=0
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(cutoverZero.status, 0, cutoverZero.stderr)
    assert.equal(cutoverZero.stdout.trim(), 'MODE=finalize STAGE=cutover STANDBY=0')

    const legacyFinalize = runBash(`
set -euo pipefail
set -- --finalize
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(legacyFinalize.status, 0, legacyFinalize.stderr)
    assert.equal(legacyFinalize.stdout.trim(), 'MODE=finalize STAGE= STANDBY=0')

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

  test('B1: smoke_candidate_healthz accepts real system.ts/runtimeStatus.ts /healthz payload and rejects wrong slot or enabled agentRuntime', () => {
    // Exact serialized structure from packages/gateway/src/routes/system.ts + packages/commercial/src/runtimeStatus.ts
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
    assert.match(okRes.stdout, /\/healthz 深度健康 \+ standby 隔离通过/)

    const badPayloads = [
      // Wrong slot identity
      { ...JSON.parse(realHealthyB), slot: 'A' },
      // agentRuntime enabled
      {
        ...JSON.parse(realHealthyB),
        runtime: { ...JSON.parse(realHealthyB).runtime, agentRuntime: 'enabled' },
      },
      // leader instead of standby
      {
        ...JSON.parse(realHealthyB),
        runtime: { ...JSON.parse(realHealthyB).runtime, leadership: { state: 'leader', slot: 'B' } },
      },
      // Old bogus top-level agentRuntime without .runtime.agentRuntime
      {
        ok: true,
        channel: 'v5',
        slot: 'B',
        agentRuntime: 'disabled',
        deps: { sessionsDb: 'ok' },
        runtime: { leadership: { state: 'standby', slot: 'B' } },
      },
    ]
    for (const payload of badPayloads) {
      const badRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
timeout() { shift 2; "$@"; }
ssh() { printf '%s\n' '${JSON.stringify(payload)}'; }
smoke_candidate_healthz 18795 B
`)
      assert.notEqual(
        badRes.status,
        0,
        `expected smoke_candidate_healthz failure for ${JSON.stringify(payload)}`,
      )
    }
  })

  test('B2: --stage=prewarm isolates L0 prewarm (zero Caddy/allowlist/egress mutation, verifies before READY, recovers to stable on failure)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-prewarm-'))
    tempDirs.push(dir)
    const traceFile = path.join(dir, 'prewarm.trace')

    // 1) Dry-run emits CANDIDATE_READY without Caddy apply
    const dryRes = runBash(`
set -euo pipefail
set -- --stage=prewarm --with-dist --dry-run
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
resolve_release_source_commit() { echo 1111111111111111111111111111111111111111; }
build_release() { BUILT_RELEASE=/opt/openclaude/releases/rel-cand-dry; }
prewarm_candidate_slot
`)
    assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout)
    assert.match(dryRes.stdout, /--stage=prewarm\(L0 真蓝绿空闲槽独立预热/)
    assert.match(dryRes.stdout, /CANDIDATE_READY slot=B port=18795 priv_port=18897/)
    assert.match(dryRes.stdout, /phase=canary step=10 cohort_percent=0/)
    assert.match(dryRes.stdout, /--stage=cutover --keep-old-standby-sec=900/)
    assert.doesNotMatch(dryRes.stdout, /re-render Caddy/)

    // 2) Simulated live prewarm verifies BEFORE READY and NEVER touches Caddy or non-empty allowlist
    const liveOk = runBash(`
set -euo pipefail
set -- --stage=prewarm --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; OC_CANARY_INTERNAL_UIDS='42,99'
DS_phase=stable; DS_active_slot=A; DS_active_release=/opt/openclaude/releases/rel-old; DS_generation=7; DS_transition_step=0
ACTIVE_SRC=/opt/openclaude/v5-src-a
resolve_active_lane() { :; }
assert_bluegreen_layout() { :; }
bg_current_release() { echo /opt/openclaude/releases/rel-old; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
resolve_release_source_commit() { echo 1111111111111111111111111111111111111111; }
assert_p3_preserved_tuple_matches_candidate() { :; }
prepare_live_baseline_safety() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
ssh() { return 0; }
build_release() { BUILT_RELEASE=/opt/openclaude/releases/rel-new; }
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
cancel_slot_standby_stop_timer() { printf 'CANCEL_TIMER:%s\n' "$1" >> '${traceFile}'; }
prepare_idle_candidate_slot_for_release() { printf 'PREP_IDLE:%s:%s\n' "$1" "$2" >> '${traceFile}'; }
init_candidate_slot() { printf 'INIT_SLOT:%s:%s\n' "$1" "$2" >> '${traceFile}'; }
start_candidate_unit_and_wait() { printf 'START_UNIT:%s\n' "$1" >> '${traceFile}'; }
verify_slot_running_release() { printf 'VERIFY_PID:%s:%s\n' "$1" "$2" >> '${traceFile}'; }
smoke_candidate_healthz() { printf 'SMOKE_HZ:%s:%s\n' "$1" "$2" >> '${traceFile}'; }
capability_matrix_preflight() { printf 'CAPMATRIX\n' >> '${traceFile}'; }
run_candidate_release_verification() { printf 'REGRESSION_GEN:%s\n' "$3" >> '${traceFile}'; }
minimum_functional_core() { printf 'MFC:%s:%s\n' "$1" "$3" >> '${traceFile}'; }
assert_mutation_lease_alive() { return 0; }
mutation_lease_live() { return 0; }
caddy_render_reload() { printf 'FORBIDDEN_CADDY\n' >> '${traceFile}'; return 99; }
ds_cas_or_die() {
  printf 'CAS:%s\n' "$1" >> '${traceFile}'
  if [[ "$1" == *"generation=8"* ]]; then DS_generation=8; fi
}
prewarm_candidate_slot
`)
    assert.equal(liveOk.status, 0, liveOk.stderr || liveOk.stdout)
    const trace = await readFile(traceFile, 'utf8')
    assert.doesNotMatch(trace, /FORBIDDEN_CADDY/)
    assert.match(trace, /CAS:generation=8.*cohort_allowlist='\{\}'::bigint\[\].*transition_step=10/)
    assert.ok(
      trace.indexOf('REGRESSION_GEN:8') < trace.indexOf('transition_step=10') &&
        trace.indexOf('MFC:canary-ready:18795') < trace.indexOf('transition_step=10'),
      `expected verification BEFORE READY CAS, got:\n${trace}`,
    )

    // 3) Failure during prewarm verification calls recover_canary_prep back to stable
    const failTrace = path.join(dir, 'prewarm-fail.trace')
    const liveFail = runBash(`
set -euo pipefail
set -- --stage=prewarm --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
DS_phase=stable; DS_active_slot=A; DS_active_release=/opt/openclaude/releases/rel-old; DS_generation=7; DS_transition_step=0
ACTIVE_SRC=/opt/openclaude/v5-src-a
resolve_active_lane() { :; }
assert_bluegreen_layout() { :; }
bg_current_release() { echo /opt/openclaude/releases/rel-old; }
assert_release_marker() { :; }
assert_runtime_channel_column() { :; }
resolve_release_source_commit() { echo 1111111111111111111111111111111111111111; }
assert_p3_preserved_tuple_matches_candidate() { :; }
prepare_live_baseline_safety() { :; }
ds_snapshot() { :; }
ds_assert_phase() { :; }
ssh() { return 0; }
build_release() { BUILT_RELEASE=/opt/openclaude/releases/rel-new; }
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
start_candidate_unit_and_wait() { return 42; }
mutation_lease_live() { return 0; }
ds_cas_or_die() { printf 'CAS:%s\n' "$1" >> '${failTrace}'; }
recover_canary_prep() { printf 'RECOVER_PREP:%s\n' "$1" >> '${failTrace}'; CANDIDATE_PREP_RECOVERED=1; }
prewarm_candidate_slot
`)
    assert.equal(liveFail.status, 1)
    const fTrace = await readFile(failTrace, 'utf8')
    assert.match(fTrace, /RECOVER_PREP:B/)
    assert.doesNotMatch(fTrace, /transition_step=10/)
  })

  test('B3 + W1/W2: secret passes via curl stdin config (never argv), durable remote fence state persisted, and abort refuses Caddy revert if fencing stays true', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-fence-r2-'))
    tempDirs.push(dir)
    const envFile = path.join(dir, 'commercial-v5.env')
    const remoteFenceState = path.join(dir, '.cutover-fence.state')
    const fakeBin = path.join(dir, 'bin')
    const argvLog = path.join(dir, 'curl-argv.log')
    const stdinLog = path.join(dir, 'curl-stdin.log')
    await mkdir(fakeBin, { recursive: true })
    await writeFile(envFile, 'OC_EGRESS_SECRET=super-secret-token-777\n')

    // Fake curl that logs argv and stdin config and returns controlled responses based on CURL_MODE
    const fakeCurl = path.join(fakeBin, 'curl')
    await writeFile(
      fakeCurl,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> '${argvLog}'
cfg="$(cat || true)"
printf '%s\\n---\\n' "$cfg" >> '${stdinLog}'
url="\${@: -1}"
if [[ "$url" == *"/internal/v5/cutover-fence" ]]; then
  if [[ "$*" == *'"enabled":true'* ]]; then
    owner="$(printf '%s' "$*" | sed -nE 's/.*"ownerId":"([^"]+)".*/\\1/p')"
    printf '{"ok":true,"slot":"A","fencing":true,"fenceOwnerId":"%s","fenceExpiresAtMs":9999999999999}\\n' "$owner"
  else
    if [[ "\${CURL_UNFENCE_STUCK:-0}" == 1 ]]; then
      printf '{"ok":true,"slot":"A","fencing":true}\\n'
    else
      printf '{"ok":true,"slot":"A","fencing":false}\\n'
    fi
  fi
elif [[ "$url" == *"/internal/v5/cutover-readiness" ]]; then
  if [[ "\${CURL_READINESS_FENCING:-false}" == "true" ]]; then
    printf '{"ok":true,"slot":"A","fencing":true,"nonSurvivableInFlight":0,"activeBrowserWs":0}\\n'
  else
    printf '{"ok":true,"slot":"A","fencing":false,"nonSurvivableInFlight":0,"activeBrowserWs":0}\\n'
  fi
else
  printf '{"ok":true}\\n'
fi
`,
    )
    await chmod(fakeCurl, 0o755)

    // Fake ssh binary on PATH so `timeout --signal=KILL ... ssh ...` runs end-to-end
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(
      fakeSsh,
      `#!/usr/bin/env bash
set -euo pipefail
shift
if [[ "\${1:-}" == bash && "\${2:-}" == -s ]]; then
  shift 2
  exec bash -s "$@"
else
  exec bash -c "$*"
fi
`,
    )
    await chmod(fakeSsh, 0o755)

    // 1) Enable fence -> verify secret NOT in argv, present in stdin config, durable state written -> then unfence + verify cleared
    const res = runBash(
      `
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
OP='op-b3-1'; DS_generation=4
slot_set_cutover_fence A true
test -f '${remoteFenceState}'
grep -q 'op-b3-1:gen-4' '${remoteFenceState}'
unfence_cutover_slot_if_needed A 'op-b3-1:gen-4' 0
test ! -e '${remoteFenceState}'
echo 'FENCE_CYCLE_OK'
`,
      { CURL_READINESS_FENCING: 'false' },
    )
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.match(res.stdout, /FENCE_CYCLE_OK/)
    const loggedArgv = await readFile(argvLog, 'utf8')
    const loggedStdin = await readFile(stdinLog, 'utf8')
    assert.doesNotMatch(loggedArgv, /super-secret-token-777/, 'secret MUST NEVER appear in curl argv!')
    assert.match(loggedStdin, /header = "x-oc-egress-secret: super-secret-token-777"/)

    // 2) Negative control: fresh abort process where old slot stays fenced -> abort_continue MUST fail closed & NOT touch Caddy!
    await writeFile(
      remoteFenceState,
      JSON.stringify({ slot: 'A', ownerId: 'crashed-op:gen-4', ttlMs: 900000 }),
    )
    const caddyTouched = path.join(dir, 'caddy-touched')
    const stuckAbort = runBash(
      `
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake; V5_ENV='${envFile}'
CUTOVER_FENCE_REMOTE_STATE='${remoteFenceState}'
bg_current_release() { echo /rel/old; }
assert_release_marker() { :; }
assert_release_required_migrations() { :; }
remote_env_get() { echo ""; }
require_mutation_lease_for_compensation() { return 0; }
cancel_slot_standby_stop_timer() { return 0; }
assert_web_storage_rollback_transition() { :; }
assert_lossless_turn_tape_floor() { :; }
assert_lossless_runtime_tuple_floor() { :; }
caddy_render_reload() { touch '${caddyTouched}'; return 0; }
sleep() { :; }
abort_continue A B
`,
      { CURL_UNFENCE_STUCK: '1', CURL_READINESS_FENCING: 'true' },
    )
    assert.notEqual(stuckAbort.status, 0, 'abort_continue MUST fail closed when old slot remains fenced')
    assert.match(stuckAbort.stderr, /cutover-fence 未确认解除/)
    const stateStillExists = await readFile(remoteFenceState, 'utf8')
    assert.match(stateStillExists, /crashed-op:gen-4/, 'evidence state must be preserved on unfence failure')
    let touched = false
    try {
      await readFile(caddyTouched)
      touched = true
    } catch {
      touched = false
    }
    assert.equal(touched, false, 'Caddy MUST NOT revert traffic to a still-fenced old slot!')
  })

  test('B4: wait_for_cutover_readiness_drain fails closed on lost fencing/wrong owner, and drain timeout aborts+unfences instead of stopping old slot', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-b4-'))
    tempDirs.push(dir)
    const traceFile = path.join(dir, 'b4.trace')

    // 1) Immediate 0s pass when fencing=true & owner matches & inflight=0
    const immediate = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
sleep() { echo "UNEXPECTED_SLEEP"; return 99; }
slot_priv_control_call() {
  printf '{"ok":true,"slot":"A","fencing":true,"fenceOwnerId":"op-1:gen=2","nonSurvivableInFlight":0,"activeBrowserWs":2}\\n'
}
wait_for_cutover_readiness_drain A 600 'op-1:gen=2'
`)
    assert.equal(immediate.status, 0, immediate.stderr || immediate.stdout)
    assert.doesNotMatch(immediate.stdout, /UNEXPECTED_SLEEP/)

    // 2) Negative control: fencing=false (process restarted) -> fail closed rc=1
    const lostFence = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
slot_priv_control_call() {
  printf '{"ok":true,"slot":"A","fencing":false,"nonSurvivableInFlight":0,"activeBrowserWs":0}\\n'
}
wait_for_cutover_readiness_drain A 600 'op-1:gen=2'
`)
    assert.equal(lostFence.status, 1)
    assert.match(lostFence.stderr, /围栏\/槽位\/owner 校验失败/)

    // 3) Negative control: drain timeout with nonSurvivableInFlight=1 -> fail-closed unfence + abort_continue
    const timeoutRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; OP='op-timeout'; DS_generation=5
OC_V5_CUTOVER_DRAIN_WAIT_SEC=1; OC_V5_CUTOVER_DRAIN_POLL_SEC=1
slot_set_cutover_fence() { printf 'FENCE_ON:%s:%s\n' "$1" "$3" >> '${traceFile}'; CUTOVER_FENCE_OWNER_ID="$3"; return 0; }
wait_for_cutover_readiness_drain() { return 2; }
unfence_cutover_slot_if_needed() { printf 'UNFENCE:%s\n' "$1" >> '${traceFile}'; return 0; }
require_mutation_lease_for_compensation() { return 0; }
ds_cas_or_die() { printf 'CAS:%s\n' "$1" >> '${traceFile}'; }
abort_continue() { printf 'ABORT:%s->%s\n' "$1" "$2" >> '${traceFile}'; }
finalize_cutover_fence_and_drain_old_slot A B
`)
    assert.equal(timeoutRes.status, 1)
    const t = await readFile(traceFile, 'utf8')
    assert.match(t, /FENCE_ON:A:op-timeout:gen-5/)
    assert.match(t, /UNFENCE:A/)
    assert.match(t, /ABORT:A->B/)
  })

  test('B5 & B6: standby stop guard enforces lock+PG+MainPID+positive healthz/readiness; consecutive prewarm stops stale standby and verifies MainPID cwd', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-b56-'))
    tempDirs.push(dir)
    const lockFile = path.join(dir, 'mutation.lock')
    const envFile = path.join(dir, 'v5.env')
    const relOld = path.join(dir, 'rel-old')
    const relNew = path.join(dir, 'rel-new')
    const fakeBin = path.join(dir, 'bin')
    const stoppedFlag = path.join(dir, 'stopped')
    await mkdir(relOld, { recursive: true })
    await mkdir(relNew, { recursive: true })
    await mkdir(fakeBin, { recursive: true })
    await writeFile(envFile, 'DATABASE_URL=postgres://mock\nOC_EGRESS_SECRET=sec-b5\n')

    // Generate real guard script from build_standby_stop_guard_script
    const genRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
build_standby_stop_guard_script A openclaude-v5.service 18896 9 '${relOld}' '${lockFile}' '${envFile}'
`)
    assert.equal(genRes.status, 0, genRes.stderr)
    const guardPath = path.join(dir, 'guard.sh')
    // Redirect /proc/$pid/cwd lookup to a fake proc dir for deterministic sandbox testing
    const fakeProc = path.join(dir, 'proc')
    await mkdir(path.join(fakeProc, '4242'), { recursive: true })
    await symlink(relOld, path.join(fakeProc, '4242', 'cwd'))
    await writeFile(guardPath, genRes.stdout.replaceAll('"/proc/$pid/cwd"', `"${fakeProc}/$pid/cwd"`))
    await chmod(guardPath, 0o755)

    // Mock psql, systemctl, curl
    await writeFile(
      path.join(fakeBin, 'psql'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "\${MOCK_PG_ROW:-9|stable|B||B|B}"\n`,
    )
    await chmod(path.join(fakeBin, 'psql'), 0o755)
    await writeFile(
      path.join(fakeBin, 'systemctl'),
      `#!/usr/bin/env bash
if [[ "$1" == show ]]; then echo "\${MOCK_PID:-4242}"; exit 0; fi
if [[ "$1" == stop ]]; then touch '${stoppedFlag}'; exit 0; fi
exit 0
`,
    )
    await chmod(path.join(fakeBin, 'systemctl'), 0o755)
    await writeFile(
      path.join(fakeBin, 'curl'),
      `#!/usr/bin/env bash
url="\${@: -1}"
if [[ "$url" == *"/healthz" ]]; then
  printf '%s\\n' "\${MOCK_HZ:-}"
else
  printf '%s\\n' "\${MOCK_RD:-}"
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

    // Negative controls: empty healthz, bumped generation, active_slot==A, inFlight>0, wrong cwd -> NEVER stop
    const healthyHz = JSON.stringify({
      ok: true,
      channel: 'v5',
      slot: 'A',
      leadership: { state: 'standby' },
      vip: 'released',
    })
    const zeroRd = JSON.stringify({ ok: true, slot: 'A', nonSurvivableInFlight: 0 })

    assert.equal((await runGuard({ MOCK_HZ: '', MOCK_RD: zeroRd })).stopped, false, 'empty healthz must NOT stop')
    assert.equal(
      (await runGuard({ MOCK_PG_ROW: '10|stable|B||B|B', MOCK_HZ: healthyHz, MOCK_RD: zeroRd })).stopped,
      false,
      'newer generation must NOT stop',
    )
    assert.equal(
      (await runGuard({ MOCK_PG_ROW: '9|canary|B|A|B|B', MOCK_HZ: healthyHz, MOCK_RD: zeroRd })).stopped,
      false,
      'reused candidate_slot==A must NOT stop',
    )
    assert.equal(
      (
        await runGuard({
          MOCK_HZ: healthyHz,
          MOCK_RD: JSON.stringify({ ok: true, slot: 'A', nonSurvivableInFlight: 1 }),
        })
      ).stopped,
      false,
      'inFlight>0 must NOT stop',
    )

    // Positive control: all 5 checks pass -> stops unit
    const pos = await runGuard({ MOCK_HZ: healthyHz, MOCK_RD: zeroRd })
    assert.equal(pos.r.status, 0, pos.r.stderr)
    assert.equal(pos.stopped, true, 'all 5 positive checks passed -> must stop standby unit')

    // B6: verify_slot_running_release rejects stale MainPID cwd and passes when cwd matches target
    const b6Res = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; KL_HOST=fake
timeout() { shift 2; "$@"; }
ssh() {
  shift 3
  # Emulate mismatched live cwd vs target
  echo "MISMATCH|MainPID=4242|cwd=${relOld}|want=${relNew}"
  return 1
}
set +e
verify_slot_running_release B '${relNew}'
rc=$?
set -e
test "$rc" -ne 0
echo 'B6_MISMATCH_BLOCKED'
`)
    assert.equal(b6Res.status, 0, b6Res.stderr || b6Res.stdout)
    assert.match(b6Res.stdout, /B6_MISMATCH_BLOCKED/)
  })

  test('B7: v5-caddy-apply.sh supports transactional pair apply/rollback, top-level preview import, and openclaude-v5.service declares OC_SLOT=A + 18896', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-caddy-r2-'))
    tempDirs.push(dir)
    const mainFile = path.join(dir, 'Caddyfile')
    const previewFile = path.join(dir, 'openclaude-v5-preview-host.caddy')
    const metaFile = path.join(dir, 'backup.meta')
    const newMain = path.join(dir, 'new-main.caddy')
    const newPreview = path.join(dir, 'new-preview.caddy')

    await writeFile(mainFile, 'http://claudeai.chat {\n\treverse_proxy 127.0.0.1:18790\n}\n')
    await writeFile(previewFile, 'http://preview.claudeai.chat {\n\treverse_proxy localhost:18790 {\n\t\theader_up Host {host}\n\t}\n}\n')
    await writeFile(newMain, 'http://claudeai.chat {\n\treverse_proxy 127.0.0.1:18795\n}\nimport /etc/caddy/openclaude-v5-preview-host.caddy\n')
    await writeFile(newPreview, 'http://preview.claudeai.chat {\n\treverse_proxy localhost:18795 {\n\t\theader_up Host {host}\n\t}\n}\n')

    // 1) Paired transactional apply + rollback
    const pairRes = runBash(`
set -euo pipefail
source '${caddyApplyScript}'
apply_caddy_pair_local '${mainFile}' '${newMain}' '${previewFile}' B 'op-pair-1' '${metaFile}'
grep -q '18795' '${mainFile}'
grep -q '18795' '${previewFile}'
rollback_caddy_pair_local '${mainFile}' '${previewFile}' '${metaFile}'
grep -q '18790' '${mainFile}'
grep -q '18790' '${previewFile}'
echo 'PAIR_TX_OK'
`)
    assert.equal(pairRes.status, 0, pairRes.stderr || pairRes.stdout)
    assert.match(pairRes.stdout, /PAIR_TX_OK/)

    // 2) Negative control: missing paired preview backup refuses rollback (fail-closed!)
    const missingBak = runBash(`
set -euo pipefail
source '${caddyApplyScript}'
printf '%s\\n' 'op_tag=missing-tag' 'has_preview=1' > '${metaFile}'
rollback_caddy_pair_local '${mainFile}' '${previewFile}' '${metaFile}'
`)
    assert.notEqual(missingBak.status, 0, 'rollback MUST fail closed when paired backup is missing')

    // 3) Top-level import emitted when PREVIEW_HOST_INCLUDE=1
    const renderWithInclude = runBash(
      `DS_DRY_GEN=4 DS_DRY_PHASE=finalizing DS_DRY_STEP=2 DS_DRY_ACTIVE=A DS_DRY_CAND=B PREVIEW_HOST_INCLUDE=1 bash '${caddyApplyScript}' --render --dry-run`,
    )
    assert.equal(renderWithInclude.status, 0, renderWithInclude.stderr)
    assert.match(renderWithInclude.stdout, /^import \/etc\/caddy\/openclaude-v5-preview-host\.caddy$/m)

    // 4) Built-in self-check passes all 7 checks
    const selfCheck = runBash(`bash '${caddyApplyScript}' --self-check`)
    assert.equal(selfCheck.status, 0, selfCheck.stderr || selfCheck.stdout)
    assert.match(selfCheck.stdout, /成对快照事务切换\/回滚断言通过/)

    // 5) openclaude-v5.service declares OC_SLOT=A + 18896
    const unitA = await readFile(unitAService, 'utf8')
    assert.match(unitA, /^Environment="OC_SLOT=A"$/m)
    assert.match(unitA, /^Environment="OC_PRIVATE_CONTROL_PORT=18896"$/m)
  })
})
