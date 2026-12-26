import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths, type OpenClaudeConfig } from '@openclaude/storage'
import { createFailureRecorder } from '../engine/failureEvidence.js'
import { engineFailureJournal, FailureJournal } from '../engine/failureJournal.js'
import { createEngine, registerEngine, registeredEngines, type EngineCreateOpts } from '../engine/registry.js'
import { SessionManager, type AgentSession } from '../sessionManager.js'
import { _runOneTurn, type TurnRunnerHost } from '../sessionTurnRunner.js'
import '../engine/ccbAdapter.js'
import '../engine/codexAdapter.js'
import '../engine/grokAdapter.js'
import '../engine/zcodeAdapter.js'
import '../engine/piAdapter.js'
import '../engine/antigravityAdapter.js'

const traceId = `ee603468${'b'.repeat(24)}`
const dispatchId = randomUUID()
const folder = engineFailureJournal.directory
const secret = 'private-prompt-sk-test-example'
const opts: EngineCreateOpts = {
  sessionKey: `agent:main:webchat:dm:${secret}`, agentId: 'main', agentBaseDir: paths.home,
  config: {
    version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' },
    defaults: { model: 'glm-5.2' },
  } as unknown as OpenClaudeConfig,
}

async function records() {
  await engineFailureJournal.drain()
  const raw = await readFile(join(folder, 'failures.0.jsonl'), 'utf8')
  assert.ok(!raw.includes(secret))
  return raw.trim().split('\n').map(s => JSON.parse(s) as Record<string, unknown>)
}

test('all registered engines and a future factory share the actual session attempt, even on synchronous throw', async () => {
  const engines = registeredEngines()
  for (const name of ['ccb', 'codex', 'grok', 'zcode', 'pi', 'antigravity']) assert.ok(engines.includes(name), name)
  registerEngine('evidence-test', (input) => {
    const adapter = createEngine('ccb', input, { isSelfhost: false })
    Object.defineProperty(adapter, 'engineId', { value: 'evidence-test' })
    return adapter
  })
  const host = new SessionManager(opts.config) as unknown as TurnRunnerHost
  for (const name of [...engines, 'evidence-test']) {
    const runner = createEngine(name, opts, { isSelfhost: false })
    const error = Object.assign(new Error(secret), { code: 'EPIPE', errno: -32 })
    runner.submitTurn = () => { throw error }
    const session = {
      sessionKey: opts.sessionKey, agentId: 'main', channel: 'unit', runner, providerTag: name,
      turns: 0, totalCostUSD: 0, toolUseIdToName: new Map(),
      _currentDispatch: { dispatchId, attemptNo: 7 },
    } as AgentSession
    await assert.rejects(
      _runOneTurn.call(host, session, secret, () => {}, secret, traceId),
      actual => actual === error,
    )
    assert.equal(runner.listenerCount('overflow'), 0)
  }
  const saved = (await records()).filter(row => row.traceId === traceId)
  await assert.rejects(stat(join(paths.logsDir, 'engine-failures')), { code: 'ENOENT' })
  assert.deepEqual(saved.map(row => row.engine), [...engines, 'evidence-test'])
  for (const row of saved) {
    assert.equal(row.stage, 'submit')
    assert.equal(row.engineAttempt, 1)
    assert.equal(row.dispatchAttempt, 7)
    assert.equal(row.dispatchId, dispatchId)
    assert.equal(row.location, 'local')
    assert.equal(row.seq, 1)
    assert.match(JSON.stringify(row.causes), /EPIPE/)
  }
})

test('constructor failures persist and still fail closed with the same exception', async () => {
  const error = new Error('REMOTE_SOCKET_REJECTED_OBSERVE_ERRNO_5')
  registerEngine('broken-test', () => { throw error })
  assert.throws(() => createEngine('broken-test', opts), e => e === error)
  const row = (await records()).find(item => item.engine === 'broken-test')
  assert.equal(row?.stage, 'create')
  assert.match(JSON.stringify(row?.causes), /REMOTE_SOCKET_REJECTED_OBSERVE_ERRNO_5/)
})

test('first cause survives duplicate notifications, parse storms, later exit and retry; no raw error/paths', () => {
  const out: string[] = []
  const store = { append: (line: string) => out.push(line) }
  const ctx = { engineId: 'pi', remote: true, traceId: secret, sessionKey: secret, requestId: secret, turnKey: secret }
  const save = createFailureRecorder({ ...ctx, engineAttempt: 1 }, store)
  const source = Object.assign(new TypeError(secret), { code: 'ECONNRESET', errno: -104 })
  source.stack = `TypeError: ${secret}\n    at send (/home/${secret}/transport.ts:51:4)`
  const err = Object.assign(new Error(`Authorization: Bearer ${secret}`, { cause: source }), {
    code: 'REMOTE_API_KEY_SECRET', argv: [secret], toolResult: secret,
  })
  source.cause = err
  save({ stage: 'runner', error: err })
  save({ stage: 'runner', error: err })
  for (let i = 1; i <= 1000; i++) save({ stage: 'parse', bytes: i, error: new SyntaxError(secret) })
  save({ stage: 'exit', exitCode: 137, signal: 'SIGKILL' })
  const next = createFailureRecorder({ ...ctx, engineAttempt: 2 }, store)
  next({ stage: 'summary', code: 'upstream_timeout', error: secret })
  const rows = out.map(s => JSON.parse(s))
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 1])
  assert.equal(rows[0].location, 'remote')
  assert.equal(rows[0].attemptId, rows[2].attemptId)
  assert.notEqual(rows[0].attemptId, rows[3].attemptId)
  assert.equal(rows[0].causes.length, 2)
  assert.equal(rows[0].causes[1].code, 'ECONNRESET')
  assert.equal(rows[0].causes[1].errno, -104)
  assert.deepEqual(rows[0].causes[1].frames, ['transport.ts:51:4'])
  assert.equal(rows[2].signal, 'SIGKILL')
  assert.equal(rows[3].code, 'upstream_timeout')
  assert.ok(!out.join('').includes(secret))
  assert.doesNotMatch(out.join(''), /REMOTE_API_KEY_SECRET|Authorization|\/home\//)
})

test('expected stops are quiet; diagnostic getters and failed sinks cannot escape', () => {
  const out: string[] = []
  const ctx = { engineId: 'grok', remote: false }
  const store = { append: (line: string) => out.push(line) }
  const save = createFailureRecorder(ctx, store)
  for (const code of ['user_cancelled', 'SYSTEM_INTERRUPT', 'SERVICE_RESTART']) save({ stage: 'terminal', code })
  createFailureRecorder({ ...ctx, expectedStop: () => true }, store)({ stage: 'exit', signal: 'SIGKILL' })
  assert.equal(out.length, 0)
  save({ stage: 'runner', error: { get message() { throw new Error(secret) } } })
  assert.match(out[0], /unreadable/)
  assert.doesNotThrow(() => createFailureRecorder(ctx, { append: () => { throw new Error(secret) } })({ stage: 'create' }))
})

test('private JSONL remains readable after reopening, rotates at four generations and refuses symlink targets', async () => {
  const dir = join(paths.home, 'rotate')
  let journal = new FailureJournal(dir, 64)
  const emit = (i: number) => journal.append(`${JSON.stringify({ i, padding: 'a'.repeat(24) })}\n`)
  for (let i = 0; i < 5; i++) emit(i)
  await journal.drain()
  journal = new FailureJournal(dir, 64)
  emit(5)
  await journal.drain()
  const files = (await readdir(dir)).sort()
  assert.equal(files.length, 4)
  assert.equal((await stat(dir)).mode & 0o777, 0o700)
  for (const [index, file] of files.entries()) {
    const path = join(dir, file)
    const st = await stat(path)
    assert.equal(st.mode & 0o777, 0o600)
    assert.ok(st.size <= 64)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).i, 5 - index)
  }
  const bad = join(paths.home, 'bad')
  const victim = join(paths.home, 'untouched')
  await mkdir(bad, { mode: 0o700 })
  await writeFile(victim, 'unchanged', { mode: 0o600 })
  await symlink(victim, join(bad, 'failures.0.jsonl'))
  journal = new FailureJournal(bad)
  emit(6)
  await journal.drain()
  assert.equal(await readFile(victim, 'utf8'), 'unchanged')
})

test('string errors extract deterministic structured codes/signatures without leaking secrets or collapsing to string/other', () => {
  const out: string[] = []
  const store = { append: (line: string) => out.push(line) }
  const ctx = { engineId: 'codex', remote: false }
  const cases: Array<{
    error: string
    code?: string
    secondaryCode?: string
    expectCode: string
    expectHttpStatus?: number
    expectExitCode?: number
    expectSignal?: string
  }> = [
    {
      error: 'unexpected status 503 Service Unavailable: bound codex account is not active',
      secondaryCode: 'other',
      expectCode: 'CODEX_ACCOUNT_NOT_ACTIVE',
      expectHttpStatus: 503,
    },
    {
      error: 'codex app-server exited (exit=1)',
      secondaryCode: 'other',
      expectCode: 'EXIT_1',
      expectExitCode: 1,
    },
    {
      error: 'REMOTE_LEASE_EXPIRED: lease expired on worker',
      secondaryCode: 'other',
      expectCode: 'REMOTE_LEASE_EXPIRED',
    },
    {
      error: 'ANTIGRAVITY_NO_ACCOUNT: no active account available',
      secondaryCode: 'other',
      expectCode: 'ANTIGRAVITY_NO_ACCOUNT',
    },
    {
      error: 'HTTP 429 Too Many Requests',
      secondaryCode: 'other',
      expectCode: 'HTTP_429',
      expectHttpStatus: 429,
    },
    {
      error: 'connect ETIMEDOUT 10.20.30.40:443',
      secondaryCode: 'other',
      expectCode: 'ETIMEDOUT',
    },
    {
      error: 'conversation 12345678-1234-1234-1234-123456789abc not found',
      secondaryCode: 'other',
      expectCode: 'STALE_RESUME_ID',
    },
    {
      error: '子进程被信号 SIGKILL 终止',
      code: 'RUNNER_CRASHED',
      expectCode: 'RUNNER_CRASHED',
      expectSignal: 'SIGKILL',
    },
  ]

  for (const [idx, c] of cases.entries()) {
    const save = createFailureRecorder({ ...ctx, engineAttempt: idx + 1 }, store)
    save({ stage: 'summary', code: c.code, secondaryCode: c.secondaryCode, error: c.error })
  }

  // Privacy: Bearer token, filesystem path, and secret-like token must never leak while HTTP 503 is still captured.
  const secretSave = createFailureRecorder({ ...ctx, engineAttempt: 99 }, store)
  secretSave({
    stage: 'summary',
    secondaryCode: 'other',
    error: `unexpected status 503 Authorization: Bearer ${secret} /home/${secret}/key.pem REMOTE_API_KEY_SECRET`,
  })

  const rows = out.map((s) => JSON.parse(s) as Record<string, any>)
  assert.equal(rows.length, cases.length + 1)

  for (const [idx, c] of cases.entries()) {
    const row = rows[idx]!
    assert.equal(row.code, c.expectCode, `case ${idx}: top-level code`)
    assert.notEqual(row.secondaryCode, 'other', `case ${idx}: secondaryCode must not stay 'other'`)
    assert.equal(row.causes[0].name, 'StringError', `case ${idx}: cause name`)
    assert.ok(row.causes[0].code, `case ${idx}: cause code present`)
    assert.ok(row.causes[0].signature, `case ${idx}: cause signature present`)
    if (c.expectHttpStatus !== undefined) {
      assert.equal(row.causes[0].httpStatus, c.expectHttpStatus, `case ${idx}: httpStatus`)
    }
    if (c.expectExitCode !== undefined) {
      assert.equal(row.exitCode, c.expectExitCode, `case ${idx}: exitCode`)
      assert.equal(row.causes[0].exitCode, c.expectExitCode, `case ${idx}: cause exitCode`)
    }
    if (c.expectSignal !== undefined) {
      assert.equal(row.signal, c.expectSignal, `case ${idx}: signal`)
      assert.equal(row.causes[0].signal, c.expectSignal, `case ${idx}: cause signal`)
    }
  }

  const secretRow = rows.at(-1)!
  assert.equal(secretRow.code, 'HTTP_503')
  assert.equal(secretRow.causes[0].httpStatus, 503)
  assert.ok(!out.join('').includes(secret))
  assert.doesNotMatch(out.join(''), /Authorization|Bearer|\/home\/|REMOTE_API_KEY_SECRET/)
})
