import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const root = process.cwd()
const relay = readFileSync(resolve(root, 'packages/gateway/src/engine/cursorSandRelay.ts'), 'utf8')
const inferenceProto = readFileSync(resolve(root, 'packages/gateway/src/engine/cursorSandInference.proto'), 'utf8')
const wrapper = readFileSync(resolve(root, 'packages/commercial/agent-sandbox/platform-runtime/bin/oc-cursor.sh'), 'utf8')
const tests = readFileSync(resolve(root, 'packages/gateway/src/__tests__/cursorSandRelay.test.ts'), 'utf8')
const wrapperTests = readFileSync(resolve(root, 'packages/commercial/src/__tests__/cursorCliWrapper.test.ts'), 'utf8')
const materializer = readFileSync(resolve(root, 'packages/commercial/src/account-pool/cursorMaterializer.ts'), 'utf8')
const quota = readFileSync(resolve(root, 'packages/commercial/src/account-pool/cursorQuota.ts'), 'utf8')
const bridge = readFileSync(resolve(root, 'packages/commercial/src/ws/userChatBridge.ts'), 'utf8')
const frames = readFileSync(resolve(root, 'packages/protocol/src/frames.ts'), 'utf8')
const commercialDeploy = readFileSync(resolve(root, 'scripts/deploy-v5.sh'), 'utf8')
const selfhostRelease = readFileSync(resolve(root, 'scripts/v5-selfhost-master-release-lib.sh'), 'utf8')

assert.match(relay, /\/aiserver\.v1\.InferenceService\/Stream/)
assert.match(relay, /'x-cursor-client-type': 'sand'/)
assert.match(relay, /CURSOR_SAND_DIRECT_CLIENT_VERSION = '3\.21\.12'/)
assert.match(relay, /CURSOR_SAND_DIRECT_CLIENT_SOURCE = 'sand-desktop'/)
assert.match(relay, /this\.directStream \? null : await this\.boxResolver\?\.resolve/)
assert.match(tests, /directStream skips Box and talks to api2 as Cursor 3\.21\.12 sand-desktop/)
assert.doesNotMatch(relay, /agent\.v1\.AgentService\/Run/)
assert.doesNotMatch(relay, /startsWith\('claude-fable-5'\)/)
assert.match(inferenceProto, /Struct parameters = 3;/)
assert.doesNotMatch(inferenceProto, /parameters_json_schema/)
assert.match(relay, /jsonSchema: protoValue\(schema\)/)
assert.match(relay, /rawToolCallArgs: JSON\.stringify/)
assert.match(relay, /toolContent:/)
assert.match(relay, /mergeToolPart\(state\.tools, part\)/)
assert.match(relay, /pipeNativeStreaming\(/)
assert.match(wrapper, /oc-cursor: selected_slot/)
assert.doesNotMatch(wrapper, /set -- -H "x-cursor-client-type: sand"/)
assert.match(tests, /tool recovery accepts XML and bounded compact control but rejects unknown tools/)
assert.match(tests, /downstream abort cancels the Cursor stream and relay close does not hang/)
assert.match(tests, /ordinary tool examples remain text and do not trigger a correction request/)
assert.match(tests, /mixed tool JSON and fabricated result is corrected to structured tool_use without leaking raw text/)
assert.match(tests, /Grok Sand encodes native tool schemas and structured tool-result history/)
assert.match(tests, /Fable Sand encodes native tool schemas and structured tool-result history/)
assert.match(tests, /native Fable forwards thinking before the upstream stream ends/)
assert.match(tests, /every concrete catalog Cursor model maps to its Sand InferenceService id/)
assert.match(wrapper, /\/usr\/bin\/sort -n/)
assert.match(wrapperTests, /ten-key selection stays numeric and resolves billing to the tenth account/)
assert.match(wrapperTests, /an immutable generation keeps a bound Sand account stable after pool compaction/)
assert.match(materializer, /CURSOR_POOL_GENERATIONS_DIR/)
assert.match(materializer, /CURSOR_POOL_IDENTITIES_FILE/)
assert.match(wrapper, /printf 'v2 %s %s %s\\n'/)
assert.match(quota, /planStableCursorQuotaUpdate/)
assert.match(bridge, /stableAccountId: stableIdentityProvided \? cursorAccountId : undefined/)
assert.match(bridge, /stableIdentityProvided && !stableIdentityComplete/)
assert.match(frames, /CursorStablePoolIdentity/)
assert.match(commercialDeploy, /check-v5-cursor-sand-inference\.ts/)
assert.match(selfhostRelease, /check-v5-cursor-sand-inference\.ts/)

// INC-20260904-OFFICIAL-CC-STOP-STALE-PROCESS: official Claude Code answers Stop with an
// `aborted_streaming` result and exits 1 a few seconds later. The runner must retire that
// process generation on the result frame (never keep writing the next user turn into the
// dying CLI, never surface its trailing exit(1) as RUNNER_CRASHED) and log who asked for
// every shutdown so recover-loop triggers are attributable.
const runner = readFileSync(resolve(root, 'packages/gateway/src/subprocessRunner.ts'), 'utf8')
const runnerAbortTests = readFileSync(
  resolve(root, 'packages/gateway/src/__tests__/subprocessRunnerOfficialAbortRecycle.test.ts'),
  'utf8',
)
assert.match(runner, /this\.opts\.harness === 'official-cc' && _isOfficialClaudeAbortResult\(msg\)/)
assert.match(runner, /this\.retireOfficialAbortedProcess\(\)/)
assert.match(runner, /private retireOfficialAbortedProcess\(\): void/)
assert.match(runner, /official-cc abort result observed; retiring process generation/)
assert.match(runner, /official-cc did not exit after abort result; killing process group/)
assert.match(runner, /origin: _shutdownOriginFrames\(new Error\(\)\.stack\)/)
assert.match(runnerAbortTests, /detaches proc, reports not running, and swallows the trailing exit\(1\)/)
assert.match(runnerAbortTests, /retired generation stdout close does not settle a newer generation barrier/)

console.log('[cursor-sand-inference] PASS — Sand keys use InferenceService with native tool schemas; native Cursor stays isolated to native keys and Auto')

// Retired in 2557c291d (Cursor gateway engine & cursorAdapter completely removed in Phase 1 retirement);
// keep incident anchors in comments (same convention as OCV5-1082 ChatGPT proxy retirement):
// INC-20260813-CURSOR-STREAM-JSON / INC-20260814-CURSOR-HOTCFG-WRAPPER / INC-20260903-CURSOR-CLI-ERROR-WASH: retired with cursorAdapter in 2557c291d

// INC-20260909-CURSOR-SAND-BOX-TRANSPORT: execute synthetic loopback contracts,
// not merely their source anchors. This is NOT a live provider/paid CCB smoke.
const sandbox = mkdtempSync(resolve(tmpdir(), 'oc-sand-box-gate-'))
try {
  for (const dir of ['home', 'oc', 'tmp', 'snapshots', 'intents']) mkdirSync(resolve(sandbox, dir))
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, LANG: process.env.LANG, TZ: process.env.TZ,
    HOME: resolve(sandbox, 'home'), OPENCLAUDE_HOME: resolve(sandbox, 'oc'),
    TMPDIR: resolve(sandbox, 'tmp'), NODE_ENV: 'test', OC_MODEL_AUTHORITY: '0',
    OC_DELEGATE_SM: '0', OC_DELEGATE_DURABLE: '0',
    OC_DELEGATE_NOTIFIER: '0', OC_DELEGATE_CUTOVER: '0',
    OPENCLAUDE_DELEGATE_JOBS_DB: resolve(sandbox, 'jobs.db'),
    OPENCLAUDE_DELEGATE_INFLIGHT_DB: resolve(sandbox, 'inflight.db'),
    OPENCLAUDE_DELEGATE_JOB_SNAPSHOT_DIR: resolve(sandbox, 'snapshots'),
    OPENCLAUDE_SEND_TO_AGENT_INTENT_DIR: resolve(sandbox, 'intents'),
  }
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--test', '--test-reporter=tap', '--test-concurrency=1',
    'packages/gateway/src/__tests__/cursorSandBox.test.ts',
    'packages/gateway/src/__tests__/cursorSandRelay.test.ts',
    'scripts/cursor-sand-box-relay/relay.test.cjs',
  ], { cwd: root, env, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024, detached: true })
  // A killed test-runner may leave workers; they share only our detached group.
  if ((result.error || result.signal) && result.pid > 0) {
    try { process.kill(-result.pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  process.stdout.write(result.stdout ?? '')
  process.stderr.write(result.stderr ?? '')
  assert.ifError(result.error)
  assert.equal(result.signal, null, 'Box contract runner terminated by signal')
  assert.equal(result.status, 0, 'Box contract runner failed')
  const tap = result.stdout
  const plans = [...tap.matchAll(/^1\.\.(\d+)$/gm)]
  assert.equal(plans.length, 1, 'missing or ambiguous complete TAP plan')
  const count = Number(plans[0][1])
  assert.ok(count >= 50, `Box contract execution count too low: ${count}`)
  const outcomes = [...tap.matchAll(/^(not )?ok (\d+) - (.+)$/gm)]
  assert.equal(outcomes.length, count, 'incomplete TAP results')
  for (const [index, outcome] of outcomes.entries()) {
    assert.equal(outcome[1], undefined, 'failed TAP result')
    assert.equal(Number(outcome[2]), index + 1, 'noncontiguous TAP results')
    assert.doesNotMatch(outcome[3], /#\s*(SKIP|TODO)\b/i)
  }
  for (const [label, expected] of [['tests', count], ['pass', count], ['fail', 0], ['cancelled', 0], ['skipped', 0], ['todo', 0]] as const) {
    const summaries = [...tap.matchAll(new RegExp(`^# ${label} (\\d+)$`, 'gm'))]
    assert.equal(summaries.length, 1, `missing or ambiguous ${label} summary`)
    assert.equal(Number(summaries[0][1]), expected, `${label} summary mismatch`)
  }
  for (const name of [
    'Box HTTP failures keep no-retry transport scope, descriptor cache, and true account/quota distinctions',
    'Box Connect unauthenticated trailers preserve transport identity in both response modes',
    'terminal Box ticket error never enters tool correction: cursor-fable-5-high',
    'terminal Box ticket error never enters tool correction: cursor-grok-4.6-high',
  ]) assert.ok(outcomes.some((outcome) => outcome[3] === name), `required contract did not execute: ${name}`)
  console.log('[cursor-sand-box] PASS — isolated Box transport, account health, and terminal no-retry contracts executed')

  // INC-20260909-CURSOR-SAND-BOX-NOT-RUNNING: the relay's `400 invalid_request_error
  // CURSOR_SAND_BOX_* [non-retryable]` envelope only stops CCB's in-request loop; the
  // gateway must still classify it as transient infrastructure so the turn enters
  // automatic recovery instead of a "请调整内容后重试" bad_request card. Execute the
  // classifier and the throw/resolved surface matrix, which pins both gateway retry
  // seams to the same taxonomy code for every declared classification.
  const classifyResult = spawnSync(process.execPath, [
    '--import', 'tsx', '--test', '--test-reporter=tap', '--test-concurrency=1',
    'packages/gateway/src/__tests__/errorClassify.test.ts',
    'packages/gateway/src/__tests__/terminalErrorSurfaceMatrix.test.ts',
  ], { cwd: root, env, encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024, detached: true })
  if ((classifyResult.error || classifyResult.signal) && classifyResult.pid > 0) {
    try { process.kill(-classifyResult.pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  process.stdout.write(classifyResult.stdout ?? '')
  process.stderr.write(classifyResult.stderr ?? '')
  assert.ifError(classifyResult.error)
  assert.equal(classifyResult.signal, null, 'Box classification contract runner terminated by signal')
  assert.equal(classifyResult.status, 0, 'Box classification contract runner failed')
  const classifyTap = classifyResult.stdout
  for (const label of ['fail', 'cancelled', 'todo']) assert.match(classifyTap, new RegExp(`^# ${label} 0$`, 'm'))
  const classifyOutcomes = [...classifyTap.matchAll(/^ +ok \d+ - (.+)$/gm)]
    .map((match) => match[1]).filter((name) => !/#\s*(SKIP|TODO)\b/i.test(name))
  for (const name of [
    'Cursor Sand Box transport fault is an upstream outage, not a bad request (INC-20260909-CURSOR-SAND-BOX-NOT-RUNNING)',
    'Cursor Sand Box BUSY is model capacity (retry later or switch), not a bad request',
    'Cursor Sand Box INFERENCE_TICKET_REJECTED keeps its terminal classification (INC-20260909-CURSOR-SAND-BOX-TRANSPORT)',
    'generic 400 invalid request without a Box marker still stays bad_request',
    'upstream_failed: 两种投递形态都恰好 3 次尝试',
    'bad_request: 两种投递形态都恰好 1 次尝试',
  ]) assert.ok(classifyOutcomes.includes(name), `required classification contract did not execute: ${name}`)
  console.log('[cursor-sand-box-classify] PASS — Box transport faults classify as recoverable upstream outage in both gateway retry seams')

  // INC-20260909-CURSOR-EMPTY-POOL-MOUNT: execute the real root-filesystem
  // transitions and production provision path. Docker/PG are substituted here;
  // diagnostics/cursor-auth-mount-smoke.ts separately tests an actual Docker bind.
  // GitHub Actions (and any non-root CI) cannot chown or mkdir /run; skip the
  // mount runner there. selfhost deploy-gate still executes it as root.
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    console.log("[cursor-auth-mount] SKIP — mount contracts need root chown/bind; CI uid is unprivileged")
  } else {
  const mountResult = spawnSync(process.execPath, [
    '--import', 'tsx', '--test', '--test-reporter=tap',
    '--test-name-pattern=resolveV5CursorAuthMount|v5 empty managed Cursor',
    'packages/commercial/src/__tests__/v3Supervisor.test.ts',
  ], { cwd: root, env, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024, detached: true })
  if ((mountResult.error || mountResult.signal) && mountResult.pid > 0) {
    try { process.kill(-mountResult.pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  process.stdout.write(mountResult.stdout ?? '')
  process.stderr.write(mountResult.stderr ?? '')
  assert.ifError(mountResult.error)
  assert.equal(mountResult.signal, null, 'Cursor mount contract runner terminated by signal')
  assert.equal(mountResult.status, 0, 'Cursor mount contract runner failed')
  const mountTap = mountResult.stdout
  assert.match(mountTap, /^# pass 12$/m, 'all twelve selected mount contracts must execute')
  for (const label of ['fail', 'cancelled', 'todo']) assert.match(mountTap, new RegExp(`^# ${label} 0$`, 'm'))
  const mountOutcomes = [...mountTap.matchAll(/^ +ok \d+ - (.+)$/gm)]
    .map((match) => match[1]).filter((name) => !/#\s*(SKIP|TODO)\b/i.test(name))
  for (const name of [
    'empty managed pool keeps the directory mount across 0→1→0→1 atomic publication',
    ...['symlink', 'dangling-symlink', 'directory', 'fifo', 'public', 'non-root', 'wrong-content']
      .map((variant) => `empty managed pool rejects ${variant} ownership marker`),
    'valid managed marker cannot excuse an existing unsafe or dangling key',
    'v5 empty managed Cursor pool provisions the same read-only bind before a key is ready',
  ]) assert.ok(mountOutcomes.includes(name), `required mount contract did not execute: ${name}`)
  console.log('[cursor-auth-mount] PASS — real FS empty-pool transitions and production read-only bind configuration verified (Docker/PG substituted)')
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
