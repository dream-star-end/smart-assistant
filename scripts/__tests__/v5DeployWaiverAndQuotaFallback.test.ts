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

describe('P2-A orphan gate-waiver cleanup and 429 quota fallback (OCV5-963)', () => {
  test('B8: waiver lifecycle preserves preexisting debt verbatim, commits on promote/retained/uncertain exit, defers ci-verification until lease, and cleans only confirmed uncommitted NEW markers', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-waiver-b8-'))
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
if [[ "\${1:-}" == bash && "\${2:-}" == -s ]]; then
  shift 2
  exec bash -s "$@"
else
  exec bash -c "$*"
fi
`,
    )
    await chmod(fakeSsh, 0o755)

    const oldDebtPayload = 'key=smoke-turn\nmode=deploy\nreason=historical-owner-debt\ndeploy_id=old-deploy-111\n'
    await writeFile(path.join(waiverDir, 'smoke-turn'), oldDebtPayload)
    await writeFile(
      path.join(waiverDir, 'finalize-egress-gate'),
      JSON.stringify({ key: 'finalize-egress-gate', deploy_id: 'old-deploy-222' }),
    )

    // 1) Re-declaring an existing key MUST NOT overwrite historical payload, and rollback cleans ONLY new key
    const rollbackRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=deploy
GATE_WAIVER_DIR='${waiverDir}'
MUTATION_DEPLOY_ID='cur-deploy-aaa'
V5_SMOKE_TURN=0
V5_SMOKE_E2E=0
record_declared_gate_waivers
test -f '${waiverDir}/e2e-journey'
grep -qxF 'deploy_id=cur-deploy-aaa' '${waiverDir}/e2e-journey'
cleanup_uncommitted_gate_waivers 1
test ! -e '${waiverDir}/e2e-journey'
test -f '${waiverDir}/smoke-turn'
test -f '${waiverDir}/finalize-egress-gate'
echo 'ROLLBACK_CLEANUP_OK'
`)
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr || rollbackRes.stdout)
    assert.match(rollbackRes.stdout, /ROLLBACK_CLEANUP_OK/)
    assert.equal(
      await readFile(path.join(waiverDir, 'smoke-turn'), 'utf8'),
      oldDebtPayload,
      'preexisting waiver payload MUST NEVER be overwritten!',
    )

    // 2) Uncertain / retained exits (rc=78, 79, 86, 137) MUST preserve newly written waivers!
    for (const rc of [78, 79, 86, 137]) {
      const keepRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=deploy
GATE_WAIVER_DIR='${waiverDir}'
MUTATION_DEPLOY_ID='cur-deploy-rc-${rc}'
V5_SMOKE_E2E=0
record_declared_gate_waivers
cleanup_uncommitted_gate_waivers ${rc}
test -f '${waiverDir}/e2e-journey'
grep -qxF 'deploy_id=cur-deploy-rc-${rc}' '${waiverDir}/e2e-journey'
rm -f '${waiverDir}/e2e-journey'
echo 'PRESERVED_RC_${rc}'
`)
      assert.equal(keepRes.status, 0, keepRes.stderr || keepRes.stdout)
      assert.match(keepRes.stdout, new RegExp(`PRESERVED_RC_${rc}`))
    }

    // 3) promote() commits waivers after CAS so EXIT never deletes them
    const promoteRes = runBash(`
set -euo pipefail
export PATH='${fakeBin}':"$PATH"
set -- --promote=25
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0; MODE=promote; PROMOTE_PCT=25
GATE_WAIVER_DIR='${waiverDir}'
MUTATION_DEPLOY_ID='cur-promote-1'
DS_phase=canary; DS_transition_step=10; DS_active_slot=A; DS_candidate_slot=B; DS_candidate_release=/rel/c1
ds_snapshot() { :; }
ds_assert_phase() { :; }
bg_current_release() { echo /rel/old; }
assert_release_marker() { :; }
assert_mutation_lease_alive() { return 0; }
wait_for_candidate_ready() { return 0; }
smoke_turn_matrix() { return 0; }
ds_cas_or_die() { :; }
V5_CANARY_REQUIRE_COST=0
record_declared_gate_waivers
promote
cleanup_uncommitted_gate_waivers 0
test -f '${waiverDir}/canary-turn-cost'
grep -qxF 'deploy_id=cur-promote-1' '${waiverDir}/canary-turn-cost'
rm -f '${waiverDir}/canary-turn-cost'
echo 'PROMOTE_COMMIT_OK'
`)
    assert.equal(promoteRes.status, 0, promoteRes.stderr || promoteRes.stdout)
    assert.match(promoteRes.stdout, /PROMOTE_COMMIT_OK/)

    // 4) Pre-lease ci-verification waiver defers write until record_declared_gate_waivers after lease
    const fakeGh = path.join(fakeBin, 'gh')
    await writeFile(fakeGh, '#!/usr/bin/env bash\nexit 1\n')
    await chmod(fakeGh, 0o755)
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
cleanup_uncommitted_gate_waivers 1
test ! -e '${waiverDir}/ci-verification'
echo 'CI_DEFER_OK'
`)
    assert.equal(ciDeferRes.status, 0, ciDeferRes.stderr || ciDeferRes.stdout)
    assert.match(ciDeferRes.stdout, /CI_DEFER_OK/)
  })

  test('B10: v5-smoke-turn-canary.mjs requires trusted upstream provenance for exit 4 and rejects local rate_limited / 503 capacity / outer 500 / auth errors', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-smoke-429-b10-'))
    tempDirs.push(dir)
    const pwFile = path.join(dir, 'canary.pw')
    await writeFile(pwFile, 'dummy-password\n')

    const runCanaryWithFrame = async (errorPayload: Record<string, unknown>) => {
      const base = await startMockSmokeTurnServer((ws, frame) => {
        ws.send(
          JSON.stringify({
            type: 'outbound.turn_error',
            peer: frame.peer,
            clientMessageId: frame.clientMessageId,
            ...errorPayload,
          }),
        )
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

    // Trusted upstream quota / 429 frames -> exit 4 + TURN_UPSTREAM_QUOTA_EXHAUSTED
    for (const payload of [
      {
        error: {
          source: 'upstream',
          provider: 'grok',
          upstreamStatus: 429,
          code: 'rate_limit_exceeded',
          message: 'Too many requests',
        },
      },
      {
        error: {
          source: 'provider',
          provider: 'xai',
          code: 'insufficient_quota',
          message: 'Quota exhausted on upstream provider',
        },
      },
      {
        error: {
          code: 'provider_quota_exhausted',
          message: 'Upstream model capacity exceeded',
        },
      },
    ]) {
      const res = await runCanaryWithFrame(payload)
      assert.equal(
        res.status,
        4,
        `expected exit 4 for ${JSON.stringify(payload)}, got ${res.status}: ${res.stderr}`,
      )
      assert.match(res.stderr, /TURN_UPSTREAM_QUOTA_EXHAUSTED/)
    }

    // B10 negative controls: local rate_limited (errorClassify.ts), local 503 capacity, outer 500 with inner quota, auth 401/403, untrusted string -> ALL exit 1!
    for (const payload of [
      // Exact packages/gateway/src/errorClassify.ts local rate limit frame
      { error: { code: 'rate_limited', message: '请求暂时较多，请稍后再试' } },
      // Local 503 capacity
      { status: 503, error: 'local capacity exhausted' },
      // Outer HTTP 500 with nested provider quota must STILL be blocked (not degraded)
      {
        status: 500,
        error: {
          source: 'upstream',
          provider: 'grok',
          code: 'provider_quota_exhausted',
          message: 'Gateway 500 wrapper',
        },
      },
      // Untrusted plain string without structured upstream provenance
      { error: 'upstream model capacity exceeded' },
      // Auth errors
      { error: { status: 401, code: 'invalid_api_key', message: 'Unauthorized' } },
      { error: { status: 403, message: 'Forbidden: authentication_failed' } },
    ]) {
      const res = await runCanaryWithFrame(payload)
      assert.equal(
        res.status,
        1,
        `expected exit 1 for ${JSON.stringify(payload)}, got ${res.status}: ${res.stderr}`,
      )
      assert.match(res.stderr, /TURN_FAILED/)
      assert.doesNotMatch(res.stderr, /TURN_UPSTREAM_QUOTA_EXHAUSTED/)
    }
  })

  test('selectJourneyValidation supports controlled --fallback-model / --fallback-reason and fails closed on invalid combinations', () => {
    const selected = selectJourneyValidation([
      '--fallback-model=deepseek-v4-flash',
      '--fallback-reason=upstream_quota_exhausted',
    ])
    assert.deepEqual(selected, {
      model: 'deepseek-v4-flash',
      scope: null,
      fallback: {
        fromModel: 'grok-build',
        model: 'deepseek-v4-flash',
        reason: 'upstream_quota_exhausted',
      },
    })

    for (const bad of [
      ['--fallback-model=deepseek-v4-flash'],
      ['--fallback-reason=upstream_quota_exhausted'],
      ['--fallback-model=gpt-5', '--fallback-reason=upstream_quota_exhausted'],
      ['--fallback-model=deepseek-v4-flash', '--fallback-reason=manual_skip'],
      ['--fallback-model=', '--fallback-reason=upstream_quota_exhausted'],
    ]) {
      assert.throws(() => selectJourneyValidation(bad), /validation|fallback|arguments/)
    }
  })

  test('B9: v5_channel_source_touched_in_diff refuses HEAD~1 guessing, flags shared routing/authorityCatalog & renames, and avoids SIGPIPE on large diffs', async () => {
    // 1) Multi-commit range: commit 1 touches Grok, commit 2 touches UI only -> base..target MUST return 0 (touched!)
    const multi = await createTempGitRepo([
      { 'packages/web-react/src/App.tsx': 'export const v = 0\n' },
      { 'packages/commercial/src/providers/grokClient.ts': 'export const g = 1\n' },
      { 'packages/web-react/src/App.tsx': 'export const v = 1\n' },
    ])
    const multiRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
REPO_ROOT='${multi.dir}'
OC_V5_DIFF_BASE_COMMIT='${multi.shas[0]}'
OC_V5_DIFF_TARGET_COMMIT='${multi.shas[2]}'
if v5_channel_source_touched_in_diff grok; then echo 'TOUCHED'; else echo 'CLEAN'; fi
`)
    assert.equal(multiRes.status, 0, multiRes.stderr)
    assert.equal(multiRes.stdout.trim(), 'TOUCHED')

    // 2) Missing base/target SHA (NO HEAD~1 fallback!) -> fail-closed TOUCHED (return 0)
    const noBaseRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
REPO_ROOT='${multi.dir}'
unset OC_V5_DIFF_BASE_COMMIT OC_V5_DIFF_TARGET_COMMIT ACTIVE_RELEASE_SOURCE_COMMIT BUILT_RELEASE_SOURCE_COMMIT DS_active_release
if v5_channel_source_touched_in_diff grok; then echo 'FAIL_CLOSED_TOUCHED'; else echo 'BAD_CLEAN'; fi
`)
    assert.equal(noBaseRes.status, 0, noBaseRes.stderr)
    assert.equal(noBaseRes.stdout.trim(), 'FAIL_CLOSED_TOUCHED')

    // 3) Shared authorityCatalog.ts path -> conservatively flagged TOUCHED
    const shared = await createTempGitRepo([
      { 'packages/commercial/src/ws/bridge/authorityCatalog.ts': 'export const a = 1\n' },
      { 'packages/commercial/src/ws/bridge/authorityCatalog.ts': 'export const a = 2\n' },
    ])
    const sharedRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
REPO_ROOT='${shared.dir}'
OC_V5_DIFF_BASE_COMMIT='${shared.shas[0]}'
OC_V5_DIFF_TARGET_COMMIT='${shared.shas[1]}'
if v5_channel_source_touched_in_diff grok; then echo 'SHARED_TOUCHED'; else echo 'SHARED_CLEAN'; fi
`)
    assert.equal(sharedRes.status, 0, sharedRes.stderr)
    assert.equal(sharedRes.stdout.trim(), 'SHARED_TOUCHED')

    // 4) Large diff (2500 files, grok match on line 1) under pipefail -> NO SIGPIPE false negative!
    const bulkFiles: Record<string, string> = {
      'packages/commercial/src/a_grok_first.ts': 'export const g = 2\n',
    }
    for (let i = 0; i < 2500; i++) {
      bulkFiles[`packages/web-react/src/gen/f_${String(i).padStart(4, '0')}.ts`] = `export const x = ${i}\n`
    }
    const large = await createTempGitRepo([
      { 'packages/web-react/src/App.tsx': 'export const v = 0\n' },
      bulkFiles,
    ])
    const largeRes = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
REPO_ROOT='${large.dir}'
OC_V5_DIFF_BASE_COMMIT='${large.shas[0]}'
OC_V5_DIFF_TARGET_COMMIT='${large.shas[1]}'
if v5_channel_source_touched_in_diff grok; then echo 'LARGE_TOUCHED'; else echo 'LARGE_CLEAN'; fi
`)
    assert.equal(largeRes.status, 0, largeRes.stderr)
    assert.equal(largeRes.stdout.trim(), 'LARGE_TOUCHED')
  })

  test('B11: quota fallback ALWAYS requires bound DeepSeek J1-J5 receipt even when initial parallel Grok E2E passed, and rejects waived E2E', async () => {
    const { dir: repoDir, shas } = await createTempGitRepo([
      { 'packages/web-react/src/App.tsx': 'export const v = 1\n' },
      { 'packages/web-react/src/App.tsx': 'export const v = 2\n' },
    ])
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-quota-b11-'))
    tempDirs.push(dir)
    const waiverDir = path.join(dir, '.gate-waivers')
    const journeyLog = path.join(dir, 'journey-args.log')
    await mkdir(path.join(repoDir, 'node_modules/playwright-core'), { recursive: true })

    // Fake journey that SUCCEEDS even WITHOUT fallback flags (simulating initial parallel Grok E2E passing!)
    const fakeJourney = path.join(dir, 'v5-e2e-journey-canary.mjs')
    await writeFile(
      fakeJourney,
      [
        "import { appendFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(journeyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
        "console.log('FAKE_JOURNEY_PASS args=' + process.argv.slice(2).join(' '))",
      ].join('\n'),
    )
    await chmod(fakeJourney, 0o755)

    for (const parallel of ['0', '1']) {
      await writeFile(journeyLog, '')
      const res = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
REPO_ROOT='${repoDir}'
SCRIPT_DIR='${dir}'
GATE_WAIVER_DIR='${waiverDir}'
OC_V5_DIFF_BASE_COMMIT='${shas[0]}'
OC_V5_DIFF_TARGET_COMMIT='${shas[1]}'
OC_V5_SMOKE_PARALLEL=${parallel}
VALIDATION_PROFILE=normal
validation_scope_bind() { :; }
validation_scope_receipt() { :; }
clear_gate_waiver() { echo "CLEAR_WAIVER:$1"; }
record_gate_waiver() { echo "RECORD_WAIVER:$1"; return 99; }
smoke_turn_canary() {
  local model="$3"
  echo "SMOKE_TURN:$model"
  if [[ "$model" == grok-build ]]; then return 4; fi
  return 0
}
minimum_functional_core deploy /rel/cand 18795
`)
      assert.equal(res.status, 0, `parallel=${parallel}: ${res.stderr}\n${res.stdout}`)
      assert.match(res.stdout, /QUOTA_FALLBACK_AUDIT channel=grok from_model=grok-build fallback_model=deepseek-v4-flash reason=upstream_quota_exhausted/)
      assert.match(
        res.stdout,
        /JOURNEY_FALLBACK_RECEIPT release=\/rel\/cand port=18795 model=deepseek-v4-flash reason=upstream_quota_exhausted/,
      )
      assert.doesNotMatch(res.stdout, /RECORD_WAIVER:grok-live-validation/)
      assert.doesNotMatch(res.stdout, /CLEAR_WAIVER:e2e-journey/)
      const journeyCalls = await readFile(journeyLog, 'utf8')
      // Even when initial parallel Grok journey succeeded (rc=0), DeepSeek J1-J5 MUST STILL have been invoked!
      assert.match(
        journeyCalls,
        /"--fallback-model=deepseek-v4-flash","--fallback-reason=upstream_quota_exhausted"/,
        `parallel=${parallel}: DeepSeek J1-J5 fallback MUST run unconditionally, got:\n${journeyCalls}`,
      )
    }

    // Negative control: waived E2E (V5_SMOKE_E2E=0) CANNOT degrade on Grok 429 -> strictly fail-closed!
    const waivedRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
REPO_ROOT='${repoDir}'
SCRIPT_DIR='${dir}'
OC_V5_DIFF_BASE_COMMIT='${shas[0]}'
OC_V5_DIFF_TARGET_COMMIT='${shas[1]}'
V5_SMOKE_E2E=0
VALIDATION_PROFILE=normal
smoke_turn_canary() {
  if [[ "$3" == grok-build ]]; then return 4; fi
  return 0
}
smoke_turn_matrix /rel/cand 18795 deploy
`)
    assert.notEqual(waivedRes.status, 0, 'waived E2E MUST block quota fallback')
    assert.match(waivedRes.stderr, /E2E 旅程门被豁免|严格 fail-closed 阻断/)
  })
})
