import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { _buildEngineErrorFrame } from '../../packages/gateway/src/turnFrames.ts'
import { selectJourneyValidation } from '../lib/v5-validation-journey.mjs'

const require = createRequire(import.meta.url)
const { WebSocketServer } = require('ws') as typeof import('ws')

const root = fileURLToPath(new URL('../../', import.meta.url))
const deployScript = path.join(root, 'scripts/deploy-v5.sh')
const smokeTurnScript = path.join(root, 'scripts/v5-smoke-turn-canary.mjs')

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

async function startMockSmokeTurnServer(onInbound: (ws: any, frame: any) => void) {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/auth/login') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'mock-token' }))
      return
    }
    if (req.method === 'PUT' && req.url?.startsWith('/api/sessions/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server, path: '/ws/user-chat-bridge' })
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw))
      if (frame.type === 'inbound.message') onInbound(ws, frame)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  closeables.push(
    () =>
      new Promise<void>((resolve) => {
        wss.close(() => server.close(() => resolve()))
      }),
  )
  return `http://127.0.0.1:${port}`
}

async function createTempGitRepo(commits: Array<Record<string, string | null>>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'v5-quota-git-'))
  tempDirs.push(dir)
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`)
    return r.stdout.trim()
  }
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  const shas: string[] = []
  for (let i = 0; i < commits.length; i++) {
    for (const [relPath, content] of Object.entries(commits[i]!)) {
      const abs = path.join(dir, relPath)
      if (content === null) {
        await rm(abs, { force: true })
      } else {
        await mkdir(path.dirname(abs), { recursive: true })
        await writeFile(abs, content)
      }
    }
    git(['add', '-A'])
    git(['commit', '-q', '-m', `commit-${i + 1}`])
    shas.push(git(['rev-parse', 'HEAD']))
  }
  return { dir, shas }
}

async function makeReleaseDir(baseDir: string, name: string, sourceCommit: string) {
  const relDir = path.join(baseDir, name)
  await mkdir(relDir, { recursive: true })
  await writeFile(path.join(relDir, '.complete'), JSON.stringify({ sourceCommit }))
  return relDir
}

describe('P2-A orphan gate-waiver cleanup and 429 quota fallback (OCV5-963)', () => {
  test('B8: 3-state durable waiver lifecycle defaults unknown rc=1 to PRESERVE, cleans ONLY when explicitly revoked, preserves preexisting debt verbatim, and defers ci-verification until lease', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-waiver-b8-r3-'))
    tempDirs.push(dir)
    const waiverDir = path.join(dir, '.gate-waivers')
    const fakeBin = path.join(dir, 'bin')
    await mkdir(waiverDir, { recursive: true })
    await mkdir(fakeBin, { recursive: true })
    const fakeSsh = path.join(fakeBin, 'ssh')
    await writeFile(
      fakeSsh,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "-n" ]]; then shift; fi
shift
exec sh -c "$*"
`,
    )
    await chmod(fakeSsh, 0o755)
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, '#!/usr/bin/env bash\nexit 1\n')
    await chmod(fakeGh, 0o755)

    const oldDebtPayload =
      'key=smoke-turn\nmode=deploy\nreason=historical-owner-debt\ndeploy_id=old-deploy-111\n'
    await writeFile(path.join(waiverDir, 'smoke-turn'), oldDebtPayload)

    // 1) Unknown terminal state (e.g., subshell CAS committed then ds_load failed with plain rc=1, NO mark_gate_waivers_revoked) -> MUST PRESERVE!
    const unknownRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=deploy
GATE_WAIVER_DIR='${waiverDir}'
WAIVER_COMMITTED_FILE='${dir}/w.committed'
WAIVER_REVOKED_FILE='${dir}/w.revoked'
WAIVER_TRACK_FILE='${dir}/w.track'
rm -f "$WAIVER_COMMITTED_FILE" "$WAIVER_REVOKED_FILE" "$WAIVER_TRACK_FILE"
MUTATION_DEPLOY_ID='cur-deploy-unknown'
V5_SMOKE_TURN=0
V5_SMOKE_E2E=0
record_declared_gate_waivers
# Plain rc=1 WITHOUT explicit mark_gate_waivers_revoked -> conservative PRESERVE!
cleanup_uncommitted_gate_waivers 1
test -f '${waiverDir}/e2e-journey'
grep -qxF 'deploy_id=cur-deploy-unknown' '${waiverDir}/e2e-journey'
# Now mark_gate_waivers_revoked (confirmed rollback) -> deletes ONLY current NEW waiver, keeps preexisting smoke-turn verbatim!
mark_gate_waivers_revoked
cleanup_uncommitted_gate_waivers 1
test ! -e '${waiverDir}/e2e-journey'
test -f '${waiverDir}/smoke-turn'
echo 'THREE_STATE_WAIVER_OK'
`)
    assert.equal(unknownRes.status, 0, unknownRes.stderr || unknownRes.stdout)
    assert.match(unknownRes.stdout, /THREE_STATE_WAIVER_OK/)
    assert.equal(
      await readFile(path.join(waiverDir, 'smoke-turn'), 'utf8'),
      oldDebtPayload,
      'preexisting waiver payload MUST NEVER be overwritten!',
    )

    // 2) Pre-lease ci-verification waiver defers write until record_declared_gate_waivers after lease
    const ciDeferRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --with-dist --allow-unverified-ci
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=deploy; ALLOW_UNVERIFIED_CI=1; MUTATION_LEASE_ACTIVE=0
OC_V5_CI_GH_RETRIES=1; OC_V5_CI_GH_RETRY_BASE_SEC=0; OC_V5_CI_GREEN_POLL_SECONDS=0
GATE_WAIVER_DIR='${waiverDir}'
gh() { return 1; }
_ci_gh_api_retry() { return 1; }
_ci_fetch_required_contexts() { return 1; }
assert_ci_green_for_source_commit 1111111111111111111111111111111111111111
test ! -e '${waiverDir}/ci-verification'
test -n "$PENDING_CI_WAIVER_REASON"
MUTATION_LEASE_ACTIVE=1
MUTATION_DEPLOY_ID='real-lease-deploy-99'
record_declared_gate_waivers
test -f '${waiverDir}/ci-verification'
grep -qxF 'deploy_id=real-lease-deploy-99' '${waiverDir}/ci-verification'
mark_gate_waivers_revoked
cleanup_uncommitted_gate_waivers 1
test ! -e '${waiverDir}/ci-verification'
echo 'CI_DEFER_OK'
`)
    assert.equal(ciDeferRes.status, 0, ciDeferRes.stderr || ciDeferRes.stdout)
    assert.match(ciDeferRes.stdout, /CI_DEFER_OK/)
  })

  test('B10: REAL _buildEngineErrorFrame output drives exit 4 ONLY for allowlisted upstream providers, and rejects local rate_limited / unknown providers / 500 / auth', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-smoke-429-b10-r3-'))
    tempDirs.push(dir)
    const pwFile = path.join(dir, 'canary.pw')
    await writeFile(pwFile, 'dummy-password\n')

    const runCanaryWithFrame = async (buildFrame: (frame: any) => Record<string, unknown>) => {
      const base = await startMockSmokeTurnServer((ws, frame) => {
        ws.send(JSON.stringify(buildFrame(frame)))
      })
      return await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [smokeTurnScript], {
            cwd: root,
            env: {
              ...process.env,
              V5_BASE: base,
              V5_CANARY_PASSWORD_FILE: pwFile,
              V5_TURN_MODEL: 'grok-build',
              V5_TURN_ATTEMPTS: '1',
              V5_TURN_SILENCE_MS: '5000',
            },
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (chunk) => {
            stdout += String(chunk)
          })
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk)
          })
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
          }, 60_000)
          child.on('error', (err) => {
            clearTimeout(timer)
            reject(err)
          })
          child.on('close', (status) => {
            clearTimeout(timer)
            resolve({ status, stdout, stderr })
          })
        },
      )
    }

    // 1) REAL production _buildEngineErrorFrame for Grok upstream 429 -> exit 4 + TURN_UPSTREAM_QUOTA_EXHAUSTED
    const grokUpstreamFrame = await runCanaryWithFrame((inFrame) =>
      _buildEngineErrorFrame(
        {
          sessionKey: 'sk-canary',
          channel: 'webchat',
          peer: inFrame.peer,
          clientMessageId: inFrame.clientMessageId,
          traceId: 'trace-grok-429',
        },
        { kind: 'error', error: 'grok upstream HTTP 429 Too Many Requests: insufficient_quota' },
      ),
    )
    assert.equal(grokUpstreamFrame.status, 4, grokUpstreamFrame.stderr)
    assert.match(grokUpstreamFrame.stderr, /TURN_UPSTREAM_QUOTA_EXHAUSTED/)

    // 2) REAL production _buildEngineErrorFrame for local RATE_LIMITED -> exit 1 + TURN_FAILED
    const localRateLimitFrame = await runCanaryWithFrame((inFrame) =>
      _buildEngineErrorFrame(
        {
          sessionKey: 'sk-canary',
          channel: 'webchat',
          peer: inFrame.peer,
          clientMessageId: inFrame.clientMessageId,
          traceId: 'trace-local-rl',
        },
        { kind: 'error', error: 'RATE_LIMITED' },
      ),
    )
    assert.equal(localRateLimitFrame.status, 1, localRateLimitFrame.stderr)
    assert.match(localRateLimitFrame.stderr, /TURN_FAILED/)
    assert.doesNotMatch(localRateLimitFrame.stderr, /TURN_UPSTREAM_QUOTA_EXHAUSTED/)

    // 3) Negative controls: unknown vendor provider, outer 500, local 503 capacity, auth 401 -> ALL exit 1!
    for (const payload of [
      {
        type: 'outbound.turn_error',
        error: {
          source: 'upstream',
          provider: 'mystery-unknown-vendor',
          upstreamStatus: 429,
          code: 'rate_limit_exceeded',
        },
      },
      {
        type: 'outbound.turn_error',
        status: 500,
        error: { source: 'upstream', provider: 'grok', code: 'provider_quota_exhausted' },
      },
      { type: 'outbound.turn_error', status: 503, error: 'local capacity exhausted' },
      { type: 'outbound.turn_error', error: { status: 401, code: 'invalid_api_key' } },
    ]) {
      const res = await runCanaryWithFrame((inFrame) => ({
        peer: inFrame.peer,
        clientMessageId: inFrame.clientMessageId,
        ...payload,
      }))
      assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(payload)}: ${res.stderr}`)
      assert.doesNotMatch(res.stderr, /TURN_UPSTREAM_QUOTA_EXHAUSTED/)
    }
  })

  test('selectJourneyValidation supports controlled --fallback-model / --fallback-reason and fails closed on invalid combinations', () => {
    const selected = selectJourneyValidation([
      '--fallback-model=deepseek-v4-flash',
      '--fallback-reason=upstream_quota_exhausted',
    ])
    assert.equal(selected.model, 'deepseek-v4-flash')
    assert.throws(() => selectJourneyValidation(['--fallback-model=gpt-5', '--fallback-reason=upstream_quota_exhausted']))
  })

  test('B9: ignores env SHA spoofing, enforces strict safe-path allowlist (rejects sessionManager.ts / sessionTurnRunner.ts / localFallbackTransport.ts / authorityCatalog.ts)', async () => {
    const work = await mkdtemp(path.join(tmpdir(), 'v5-b9-releases-'))
    tempDirs.push(work)

    // 1) Shared backend files MUST all be flagged TOUCHED (return 0)
    for (const sharedPath of [
      'packages/gateway/src/sessionManager.ts',
      'packages/gateway/src/sessionTurnRunner.ts',
      'packages/commercial/src/ws/userChatBridgeLocalFallbackTransport.ts',
      'packages/commercial/src/ws/bridge/authorityCatalog.ts',
      'unknown-new-dir/helper.ts',
    ]) {
      const { dir: repoDir, shas } = await createTempGitRepo([
        { [sharedPath]: 'export const x = 1\n' },
        { [sharedPath]: 'export const x = 2\n' },
      ])
      const activeRel = await makeReleaseDir(work, `act-${path.basename(sharedPath)}`, shas[0]!)
      const candRel = await makeReleaseDir(work, `cand-${path.basename(sharedPath)}`, shas[1]!)
      const r = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
REPO_ROOT='${repoDir}'
DS_active_release='${activeRel}'
# Even with spoofed env vars pointing at same SHA, env bypass is deleted so real .complete SHAs win!
OC_V5_DIFF_BASE_COMMIT='${shas[0]}'
OC_V5_DIFF_TARGET_COMMIT='${shas[0]}'
if v5_channel_source_touched_in_diff grok '${candRel}' '${activeRel}'; then echo 'TOUCHED'; else echo 'CLEAN'; fi
`)
      assert.equal(r.status, 0, r.stderr)
      assert.equal(r.stdout.trim(), 'TOUCHED', `shared file ${sharedPath} MUST block quota fallback!`)
    }

    // 2) Pure UI change in packages/web-react/ with authoritative .complete SHAs -> CLEAN (return 1)
    const { dir: uiRepo, shas: uiShas } = await createTempGitRepo([
      { 'packages/web-react/src/App.tsx': 'export const v = 1\n' },
      { 'packages/web-react/src/App.tsx': 'export const v = 2\n' },
    ])
    const uiActive = await makeReleaseDir(work, 'ui-active', uiShas[0]!)
    const uiCand = await makeReleaseDir(work, 'ui-cand', uiShas[1]!)
    const uiRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
REPO_ROOT='${uiRepo}'
DS_active_release='${uiActive}'
if v5_channel_source_touched_in_diff grok '${uiCand}' '${uiActive}'; then echo 'TOUCHED'; else echo 'CLEAN'; fi
`)
    assert.equal(uiRes.status, 0, uiRes.stderr)
    assert.equal(uiRes.stdout.trim(), 'CLEAN')
  })

  test('B11: promote() requires bound DeepSeek J1-J5 receipt when degraded (blocks cohort_percent CAS on failure), and parallel minimum_functional_core fails closed on missing fallback state', async () => {
    const { dir: repoDir, shas } = await createTempGitRepo([
      { 'packages/web-react/src/App.tsx': 'export const v = 1\n' },
      { 'packages/web-react/src/App.tsx': 'export const v = 2\n' },
    ])
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-quota-b11-r3-'))
    tempDirs.push(dir)
    const activeRel = await makeReleaseDir(dir, 'rel-active', shas[0]!)
    const candRel = await makeReleaseDir(dir, 'rel-cand', shas[1]!)
    const casCalled = path.join(dir, 'cas-called')
    await mkdir(path.join(repoDir, 'node_modules/playwright-core'), { recursive: true })

    // 1) promote() when Grok returns rc=4 and DeepSeek fallback journey FAILS -> MUST NOT CAS cohort_percent!
    const promoteFail = runBash(`
set -euo pipefail
set -- --promote=25
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=promote; PROMOTE_PCT=25; VALIDATION_PROFILE=normal; V5_TURN_ENGINE_MATRIX_DEFAULT='grok-build deepseek-v4-flash'
REPO_ROOT='${repoDir}'
DS_phase=canary; DS_transition_step=10; DS_active_slot=A; DS_candidate_slot=B
DS_active_release='${activeRel}'; DS_candidate_release='${candRel}'
ds_snapshot() { :; }
ds_assert_phase() { :; }
bg_current_release() { echo '${activeRel}'; }
assert_release_marker() { :; }
assert_not_prewarm_only_for_promote() { return 0; }
assert_mutation_lease_alive() { return 0; }
wait_for_candidate_ready() { return 0; }
smoke_turn_canary() { if [[ "$3" == grok-build ]]; then return 4; fi; return 0; }
smoke_e2e_journey() { echo "DEEPSEEK_JOURNEY_FAIL"; return 1; }
ds_cas_or_die() { touch '${casCalled}'; }
promote
`)
    assert.notEqual(promoteFail.status, 0, 'promote MUST fail when DeepSeek J1-J5 fallback receipt fails')
    let casHappened = false
    try {
      await readFile(casCalled)
      casHappened = true
    } catch {
      casHappened = false
    }
    assert.equal(casHappened, false, 'cohort_percent CAS MUST NOT run without DeepSeek J1-J5 receipt!')

    // 2) promote() when DeepSeek fallback journey PASSES -> emits receipt & commits cohort_percent
    const promotePass = runBash(`
set -euo pipefail
set -- --promote=25
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=promote; PROMOTE_PCT=25; VALIDATION_PROFILE=normal; V5_TURN_ENGINE_MATRIX_DEFAULT='grok-build deepseek-v4-flash'
REPO_ROOT='${repoDir}'
DS_phase=canary; DS_transition_step=10; DS_active_slot=A; DS_candidate_slot=B
DS_active_release='${activeRel}'; DS_candidate_release='${candRel}'
ds_snapshot() { :; }
ds_assert_phase() { :; }
bg_current_release() { echo '${activeRel}'; }
assert_release_marker() { :; }
assert_not_prewarm_only_for_promote() { return 0; }
assert_mutation_lease_alive() { return 0; }
wait_for_candidate_ready() { return 0; }
smoke_turn_canary() { if [[ "$3" == grok-build ]]; then return 4; fi; return 0; }
smoke_e2e_journey() {
  echo "PROMOTE_FALLBACK_JOURNEY_MODEL=$SMOKE_TURN_QUOTA_FALLBACK_MODEL"
  return 0
}
ds_cas_or_die() { echo "CAS_PROMOTE_OK:$1"; }
promote
`)
    assert.equal(promotePass.status, 0, promotePass.stderr || promotePass.stdout)
    assert.match(promotePass.stdout, /PROMOTE_FALLBACK_JOURNEY_MODEL=deepseek-v4-flash/)
    assert.match(promotePass.stdout, /JOURNEY_FALLBACK_RECEIPT/)
    assert.match(promotePass.stdout, /CAS_PROMOTE_OK:cohort_percent=25/)

    // 3) Parallel minimum_functional_core fails closed if QUOTA_FALLBACK_AUDIT logged but fb_file empty
    const missingFb = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; OC_V5_SMOKE_PARALLEL=1; VALIDATION_PROFILE=normal
validation_scope_bind() { :; }
validation_scope_receipt() { :; }
smoke_turn_matrix() {
  # Simulate silent write drop: logs QUOTA_FALLBACK_AUDIT without populating QUOTA_FALLBACK_STATE_FILE
  echo "  QUOTA_FALLBACK_AUDIT channel=grok from_model=grok-build fallback_model=deepseek-v4-flash reason=upstream_quota_exhausted"
  return 0
}
smoke_e2e_journey() { return 0; }
minimum_functional_core deploy '${candRel}' 18795
`)
    assert.notEqual(missingFb.status, 0, 'parallel mode MUST fail closed when fallback state file is empty despite audit log')
    assert.match(missingFb.stderr, /并行降级状态文件读取失败或缺失/)
  })
})
