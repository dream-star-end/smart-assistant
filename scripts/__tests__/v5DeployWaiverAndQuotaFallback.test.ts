import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { selectJourneyValidation } from '../lib/v5-validation-journey.mjs'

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

async function createTempGitRepo(commits: Array<Record<string, string>>) {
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
  for (let i = 0; i < commits.length; i++) {
    for (const [relPath, content] of Object.entries(commits[i]!)) {
      const abs = path.join(dir, relPath)
      await mkdir(path.dirname(abs), { recursive: true })
      await writeFile(abs, content)
    }
    git(['add', '-A'])
    git(['commit', '-q', '-m', `commit-${i + 1}`])
  }
  return dir
}

describe('P2-A orphan gate-waiver cleanup and 429 quota fallback (OCV5-963)', () => {
  test('uncommitted failure/rollback/abort cleans ONLY current MUTATION_DEPLOY_ID waivers and preserves historical debts; committed deploy keeps waivers', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-waiver-life-'))
    tempDirs.push(dir)
    const waiverDir = path.join(dir, '.gate-waivers')
    await mkdir(waiverDir, { recursive: true })

    // Pre-existing historical debt from an older deploy (key=value format) + JSON format debt
    await writeFile(
      path.join(waiverDir, 'smoke-turn'),
      'key=smoke-turn\nmode=deploy\ndeploy_id=old-deploy-111\n',
    )
    await writeFile(
      path.join(waiverDir, 'finalize-egress-gate'),
      JSON.stringify({ key: 'finalize-egress-gate', deploy_id: 'old-deploy-222' }),
    )

    // 1) Uncommitted deploy records e2e-journey for current deploy_id, then rolls back -> cleans e2e-journey ONLY
    const rollbackRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
MODE=deploy
GATE_WAIVER_DIR='${waiverDir}'
MUTATION_DEPLOY_ID='cur-deploy-aaa'
V5_SMOKE_E2E=0
ssh() {
  shift
  if [[ "$1" == bash && "$2" == -s ]]; then
    shift 2
    bash -s "$@"
  else
    bash -c "$*"
  fi
}
record_declared_gate_waivers
test -f '${waiverDir}/e2e-journey'
grep -qxF 'deploy_id=cur-deploy-aaa' '${waiverDir}/e2e-journey'
cleanup_uncommitted_gate_waivers
test ! -e '${waiverDir}/e2e-journey'
test -f '${waiverDir}/smoke-turn'
test -f '${waiverDir}/finalize-egress-gate'
echo 'ROLLBACK_CLEANUP_OK'
`)
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr || rollbackRes.stdout)
    assert.match(rollbackRes.stdout, /ROLLBACK_CLEANUP_OK/)

    // 2) Committed deploy marks WAIVER_COMMITTED=1 -> cleanup_uncommitted_gate_waivers preserves the newly written waiver
    const commitRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
MODE=deploy
GATE_WAIVER_DIR='${waiverDir}'
MUTATION_DEPLOY_ID='cur-deploy-bbb'
V5_SMOKE_E2E=0
ssh() {
  shift
  if [[ "$1" == bash && "$2" == -s ]]; then
    shift 2
    bash -s "$@"
  else
    bash -c "$*"
  fi
}
record_declared_gate_waivers
mark_gate_waivers_committed
cleanup_uncommitted_gate_waivers
test -f '${waiverDir}/e2e-journey'
grep -qxF 'deploy_id=cur-deploy-bbb' '${waiverDir}/e2e-journey'
echo 'COMMIT_PRESERVE_OK'
`)
    assert.equal(commitRes.status, 0, commitRes.stderr || commitRes.stdout)
    assert.match(commitRes.stdout, /COMMIT_PRESERVE_OK/)

    // 3) If another deploy overwrites a key on disk with a different deploy_id, current deploy cleanup MUST NOT delete it
    const mismatchRes = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
MODE=deploy
GATE_WAIVER_DIR='${waiverDir}'
MUTATION_DEPLOY_ID='cur-deploy-ccc'
DECLARED_WAIVER_KEYS=('smoke-turn' 'finalize-egress-gate')
WAIVER_COMMITTED=0
ssh() {
  shift
  if [[ "$1" == bash && "$2" == -s ]]; then
    shift 2
    bash -s "$@"
  else
    bash -c "$*"
  fi
}
cleanup_uncommitted_gate_waivers
test -f '${waiverDir}/smoke-turn'
test -f '${waiverDir}/finalize-egress-gate'
echo 'MISMATCH_PRESERVE_OK'
`)
    assert.equal(mismatchRes.status, 0, mismatchRes.stderr || mismatchRes.stdout)
    assert.match(mismatchRes.stdout, /MISMATCH_PRESERVE_OK/)
  })

  test('v5-smoke-turn-canary.mjs exits 4 with TURN_UPSTREAM_QUOTA_EXHAUSTED on 429/quota errors and exits 1 on gateway 500 or auth errors', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-smoke-429-'))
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

    // Upstream quota / 429 / rate_limit / capacity cases -> exit 4 + TURN_UPSTREAM_QUOTA_EXHAUSTED
    for (const payload of [
      { error: { status: 429, code: 'rate_limit_exceeded', message: 'Too many requests' } },
      { error: { code: 'insufficient_quota', message: 'Quota exhausted on upstream provider' } },
      { error: 'upstream model capacity exceeded' },
    ]) {
      const res = await runCanaryWithFrame(payload)
      assert.equal(res.status, 4, `expected exit 4 for ${JSON.stringify(payload)}, got ${res.status}: ${res.stderr}`)
      assert.match(res.stderr, /TURN_UPSTREAM_QUOTA_EXHAUSTED/)
    }

    // Gateway 500 and auth 401/403 errors MUST NOT be misclassified -> exit 1 + TURN_FAILED
    for (const payload of [
      { error: { status: 500, code: 'internal_server_error', message: 'Gateway crash' } },
      { error: { status: 401, code: 'invalid_api_key', message: 'Unauthorized' } },
      { error: { status: 403, message: 'Forbidden: authentication_failed' } },
    ]) {
      const res = await runCanaryWithFrame(payload)
      assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(payload)}, got ${res.status}: ${res.stderr}`)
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

  test('when diff does NOT touch Grok source, rc=4 softly degrades to deepseek-v4-flash for J1-J5 without writing grok-live-validation waiver', async () => {
    const repoDir = await createTempGitRepo([
      { 'packages/web-react/src/App.tsx': 'export const v = 1\n' },
      { 'packages/web-react/src/App.tsx': 'export const v = 2\n' },
    ])
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-quota-pass-'))
    tempDirs.push(dir)
    const waiverDir = path.join(dir, '.gate-waivers')
    const journeyLog = path.join(dir, 'journey-args.log')
    await mkdir(path.join(repoDir, 'node_modules/playwright-core'), { recursive: true })
    const fakeJourney = path.join(dir, 'v5-e2e-journey-canary.mjs')
    await writeFile(
      fakeJourney,
      [
        "import { appendFileSync } from 'node:fs'",
        `appendFileSync(${JSON.stringify(journeyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
        "if (!process.argv.includes('--fallback-model=deepseek-v4-flash')) { process.exit(1) }",
        "if (!process.argv.includes('--fallback-reason=upstream_quota_exhausted')) { process.exit(1) }",
        "console.log('FAKE_JOURNEY_DEEPSEEK_PASS')",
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
      assert.match(res.stdout, /SMOKE_TURN:grok-build/)
      assert.match(res.stdout, /SMOKE_TURN:deepseek-v4-flash/)
      assert.match(res.stdout, /QUOTA_FALLBACK_AUDIT channel=grok from_model=grok-build fallback_model=deepseek-v4-flash reason=upstream_quota_exhausted/)
      assert.doesNotMatch(res.stdout, /RECORD_WAIVER:grok-live-validation/)
      assert.doesNotMatch(res.stdout, /CLEAR_WAIVER:grok-live-validation/)
      const journeyCalls = await readFile(journeyLog, 'utf8')
      assert.match(
        journeyCalls,
        /"--fallback-model=deepseek-v4-flash","--fallback-reason=upstream_quota_exhausted"/,
      )
    }
  })

  test('when diff TOUCHES Grok channel source, rc=4 remains strictly fail-closed and blocks deployment', async () => {
    const repoDir = await createTempGitRepo([
      { 'packages/commercial/src/providers/grokClient.ts': 'export const grok = 1\n' },
      { 'packages/commercial/src/providers/grokClient.ts': 'export const grok = 2\n' },
    ])

    const res = runBash(`
set -euo pipefail
set -- --with-dist
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
REPO_ROOT='${repoDir}'
VALIDATION_PROFILE=normal
smoke_turn_canary() {
  if [[ "$3" == grok-build ]]; then return 4; fi
  return 0
}
smoke_turn_matrix /rel/cand 18795 deploy
`)
    assert.notEqual(res.status, 0, 'expected fail-closed block when Grok source was modified')
    assert.match(res.stderr, /严格 fail-closed 阻断/)
    assert.doesNotMatch(res.stdout, /QUOTA_FALLBACK_AUDIT/)
  })
})
