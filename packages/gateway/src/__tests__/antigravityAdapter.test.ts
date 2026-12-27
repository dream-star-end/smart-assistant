/**
 * Antigravity CLI adapter contract without network credentials (OCV5-415).
 *
 * The fake CLI replays NDJSON captured from the real 1.3.4 linux-x64 binary
 * against a loopback Gemini mock (fixtures/antigravity/, see
 * docs/ocv5-415-antigravity-cli.md), and records argv/env/stdin.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/antigravityAdapter.test.ts
 */
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { type OpenClaudeConfig, paths } from '@openclaude/storage'
import {
  ANTIGRAVITY_MAX_PROMPT_BYTES,
  ANTIGRAVITY_RESUMED_PREAMBLE,
  AntigravityAdapter,
  type AntigravityDeliveryDependencies,
  _internals,
  validateAntigravityRoute,
} from '../engine/antigravityAdapter.js'
import { isEngineWaitProtected } from '../engine/engineIdleTimeouts.js'
import { bindDelegateWait, noteDelegatePoll, readTurnWait } from '../engine/turnWait.js'
import type { AgentSession } from '../sessionTypes.js'
import {
  ANTIGRAVITY_COMPACTION_STEP_TYPE,
  buildAntigravityPromptInputsKey,
  decideAntigravityPromptElision,
  getAntigravityConversationDbScanCount,
  readAntigravityPromptState,
  resetAntigravityConversationInspectCache,
  writeAntigravityPromptState,
} from '../engine/antigravityPromptState.js'
import { prepareAntigravityNativeTrajectory } from '../engine/antigravityNativeTrajectory.js'
import { antigravityProductToolInput, antigravityProductToolName } from '../engine/antigravityToolNormalize.js'
import { resetEnvFactsCache } from '../envProbe.js'
import { routeRelayTrace } from '../relayTrace.js'
import { classifyRunError } from '../errorClassify.js'
import { renderHistoricalContextJsonPrompt } from '../historicalContextPrompt.js'
import { buildHistoricalContextPayload } from '../historicalContextPayload.js'
import type { EngineEvent } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import type { TurnSummary } from '../engine/engineEvents.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'antigravity')
const TOKEN = 'a'.repeat(64)
const BASE_URL = `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${TOKEN}`
const LIMITED_TOKEN = 'ya29.limited-openid-userinfo-only-token'
const ROUTE = {
  baseUrl: BASE_URL,
  routeToken: TOKEN,
  accessToken: LIMITED_TOKEN,
  accessTokenExpiresAt: '2026-10-14T06:00:00Z',
  idToken: 'eyJhbGciOi.id-token-payload.sig',
}

const FAKE_CLI = `#!${process.execPath}
const fs = require('node:fs')
let input = ''
let replayed = false
function replay() {
  if (replayed) return
  replayed = true
  fs.writeFileSync(process.env.FAKE_AGY_CAPTURE, JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    stdin: input,
    env: {
      HOME: process.env.HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL,
      CLOUD_CODE_URL: process.env.CLOUD_CODE_URL,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
      OPENCLAUDE_ENGINE: process.env.OPENCLAUDE_ENGINE,
      OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME,
      OPENCLAUDE_SESSION_KEY: process.env.OPENCLAUDE_SESSION_KEY,
      OPENCLAUDE_PROJECT_ID: process.env.OPENCLAUDE_PROJECT_ID,
      OPENCLAUDE_BASELINE_SKILLS_DIR: process.env.OPENCLAUDE_BASELINE_SKILLS_DIR,
      OPENCLAUDE_DELEGATION_DEPTH: process.env.OPENCLAUDE_DELEGATION_DEPTH,
      OPENCLAUDE_SKILL_EVAL_EXCLUDE: process.env.OPENCLAUDE_SKILL_EVAL_EXCLUDE,
      OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: process.env.OPENCLAUDE_SKILL_EVAL_DRAFT_NAME,
      OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: process.env.OPENCLAUDE_SKILL_EVAL_DRAFT_DIR,
      OPENCLAUDE_GATEWAY_TOKEN_FILE: process.env.OPENCLAUDE_GATEWAY_TOKEN_FILE,
      OPENCLAUDE_V3_CONTAINER_TOKEN: process.env.OPENCLAUDE_V3_CONTAINER_TOKEN,
      PATH: process.env.PATH,
    },
    settings: fs.readFileSync(process.env.HOME + '/.gemini/antigravity-cli/settings.json', 'utf8'),
    oauthToken: fs.readFileSync(process.env.HOME + '/.gemini/antigravity-cli/antigravity-oauth-token', 'utf8'),
    oauthTokenMode: fs.statSync(process.env.HOME + '/.gemini/antigravity-cli/antigravity-oauth-token').mode & 0o777,
    mcp: fs.readFileSync(process.env.HOME + '/.gemini/config/mcp_config.json', 'utf8'),
    profile: fs.existsSync(process.env.HOME + '/.profile') ? fs.readFileSync(process.env.HOME + '/.profile', 'utf8') : null,
    hostLink: fs.existsSync(process.env.HOME + '/.oc-host-bin/host') ? fs.readlinkSync(process.env.HOME + '/.oc-host-bin/host') : null,
    conversationsIsLink: fs.lstatSync(process.env.HOME + '/.gemini/antigravity-cli/conversations').isSymbolicLink(),
  }))
  if (process.env.FAKE_AGY_WRITE_SUMMARY_PB) {
    fs.writeFileSync(process.env.HOME + '/.gemini/antigravity-cli/jetbox_summaries_proto.pb', process.env.FAKE_AGY_WRITE_SUMMARY_PB)
  }
  if (process.env.FAKE_AGY_STDERR) process.stderr.write(fs.readFileSync(process.env.FAKE_AGY_STDERR, 'utf8'))
  if (process.env.FAKE_AGY_HANG === '1') { setInterval(() => {}, 1000); return }
  if (process.env.FAKE_AGY_STREAM_FILE) {
    let offset = 0
    setInterval(() => {
      const text = fs.readFileSync(process.env.FAKE_AGY_STREAM_FILE, 'utf8')
      if (text.length > offset) process.stdout.write(text.slice(offset))
      offset = text.length
    }, 10)
    return
  }
  for (const line of fs.readFileSync(process.env.FAKE_AGY_FIXTURE, 'utf8').split('\\n')) {
    if (line.trim()) process.stdout.write(line + '\\n')
  }
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
  if (input.includes('\\n')) replay()
})
process.stdin.on('end', () => setTimeout(() => process.exit(Number(process.env.FAKE_AGY_EXIT_CODE || 0)), Number(process.env.FAKE_AGY_EXIT_DELAY_MS || 0)))
`

function config(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'antigravity-gemini-3.8-flash' },
  } as unknown as OpenClaudeConfig
}

interface Harness {
  dir: string
  capture: string
  adapter: AntigravityAdapter
  restore: () => Promise<void>
}

/** Fake stdout fixtures do not run the CLI store. Seed its otherwise real
 * empty baseline so resume attribution does not depend on missing artifacts. */
async function seedNativeBaseline(dir: string, id: string): Promise<string> {
  const conversations = path.join(dir, 'openclaude-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'conversations')
  await mkdir(conversations, { recursive: true })
  const file = path.join(conversations, `${id}.db`)
  const db = new Database(file)
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
  db.close()
  return file
}

async function harness(opts: Partial<EngineCreateOpts> = {}, deps: AntigravityDeliveryDependencies = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-adapter-'))
  const fake = path.join(dir, 'fake-agy.cjs')
  await writeFile(fake, FAKE_CLI)
  await chmod(fake, 0o755)
  const saved: Record<string, string | undefined> = {}
  const set = (key: string, value: string | undefined): void => {
    if (!(key in saved)) saved[key] = process.env[key]
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  set('OC_ANTIGRAVITY_CLI_BIN', fake)
  set('OC_ANTIGRAVITY_PERSISTENT_PROCESS', 'off')
  set('OPENCLAUDE_HOME', path.join(dir, 'openclaude-home'))
  set('FAKE_AGY_CAPTURE', path.join(dir, 'capture.json'))
  set('OPENCLAUDE_V3_CONTAINER_TOKEN', 'must-not-leak')
  set('GOOGLE_API_KEY', 'must-not-leak-either')
  set('FAKE_AGY_STDERR', undefined)
  set('FAKE_AGY_HANG', undefined)
  set('FAKE_AGY_EXIT_DELAY_MS', undefined)
  set('FAKE_AGY_EXIT_CODE', undefined)
  set('FAKE_AGY_STREAM_FILE', undefined)
  if (opts.resumeSessionId) await seedNativeBaseline(dir, opts.resumeSessionId)
  const adapter = new AntigravityAdapter({
    sessionKey: 'agent:main:webchat:dm:agy-test',
    agentId: 'main',
    agentBaseDir: dir,
    config: config(),
    model: 'antigravity-gemini-3.8-flash',
    effortLevel: 'high',
    ...opts,
  } as EngineCreateOpts, deps)
  adapter.on('error', () => {})
  return {
    dir,
    capture: path.join(dir, 'capture.json'),
    adapter,
    restore: async () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) Reflect.deleteProperty(process.env, key)
        else process.env[key] = value
      }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function runTurn(
  h: Harness,
  fixture: string,  // name under FIXTURES, or an absolute path
  extra: { stderr?: string; input?: Parameters<AntigravityAdapter['submitTurn']>[0]['input']; skipBaseline?: boolean } = {},
): Promise<{ summary: TurnSummary | null; events: EngineEvent[]; sessionIds: string[] }> {
  if (!extra.skipBaseline && h.adapter.nativeSessionId) await seedNativeBaseline(h.dir, h.adapter.nativeSessionId)
  process.env.FAKE_AGY_FIXTURE = path.isAbsolute(fixture) ? fixture : path.join(FIXTURES, fixture)
  if (extra.stderr) {
    const file = path.join(h.dir, 'stderr.txt')
    await writeFile(file, extra.stderr)
    process.env.FAKE_AGY_STDERR = file
  } else {
    Reflect.deleteProperty(process.env, 'FAKE_AGY_STDERR')
  }
  const events: EngineEvent[] = []
  const sessionIds: string[] = []
  const onSession = (id: string): void => { sessionIds.push(id) }
  h.adapter.on('session_id', onSession)
  const run = h.adapter.submitTurn({
    input: extra.input ?? 'run echo',
    requestId: 'b'.repeat(32),
    assistantMessageId: 'asst-1',
    onEvent: (event) => events.push(event),
    sessionTotals: { totalCostUSD: 0, turns: 0 },
    toolUseIdToName: new Map(),
  })
  // Mirror sessionTurnRunner: summary.then(finalizeTurn) calls detach() -> turn.end() in the first microtask.
  const detached = run.summary.then(() => { run.end() })
  await run.submitted.catch(() => {})
  const summary = await run.summary
  await detached
  await h.adapter.waitForOutputDrain()
  h.adapter.off('session_id', onSession)
  return { summary, events, sessionIds }
}

/** A real child process, with its clock controlled by the parent test. */
async function controlledTurn(h: Harness, name: string) {
  const file = path.join(h.dir, `${name}.ndjson`)
  await writeFile(file, '')
  process.env.FAKE_AGY_STREAM_FILE = file
  const events: EngineEvent[] = []
  const run = h.adapter.submitTurn({
    input: 'file operation', requestId: 'c'.repeat(32),
    onEvent: (event) => events.push(event),
    sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
  })
  await run.submitted
  let sequence = 0
  const push = async (...lines: object[]) => {
    const marker = `observed-${name}-${++sequence}`
    await appendFile(file, `${[...lines, {
      event: 'step_update',
      step_update: { step_type: 'agent_response', text_delta: marker },
    }].map((line) => JSON.stringify(line)).join('\n')}\n`)
    for (let i = 0; i < 300; i++) {
      if (events.some((e) => e.kind === 'block' && e.block.kind === 'text' && e.block.text === marker)) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.fail(`fake CLI did not deliver ${marker}`)
  }
  await push({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 10 } })
  return { run, push, file }
}

async function waitForCliState(ready: () => boolean, label: string) {
  // These watchdog tests replace Date.now, so use a monotonic deadline.
  const deadline = performance.now() + 3_000
  while (!ready()) {
    if (performance.now() >= deadline) assert.fail(`fake AGY did not reach: ${label}`)
    await new Promise<void>((done) => setTimeout(done, 10))
  }
}

function fileStep(index: number, state: string, toolName = 'write_to_file') {
  return { event: 'step_update', step_update: {
    step_type: 'tool', step_index: index, state,
    tool_info: { name: toolName, parameters: { TargetFile: '/tmp/generated.txt' } },
  } }
}

describe('INC-20261029-GEMINI-FILE-TIMEOUT native file watchdog', () => {
  test('first ACTIVE bounds file work despite heartbeat, duplicate ACTIVE and unrelated output; DONE/ERROR release it', async () => {
    const realNow = Date.now
    let now = 1_000_000
    Date.now = () => now
    _internals.setTimingTestHooks({ keepaliveMs: 20 })
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const live = await controlledTurn(h, 'clock')
      now += 30 * 60_000
      await waitForCliState(() => h.adapter.lastActivityAt === now, 'heartbeat after clock advance')
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined, 'long high thinking leaves file deadline unarmed')
      assert.equal(h.adapter.idleWatchdogActivityAt ?? h.adapter.lastActivityAt, now, 'long high thinking still uses process liveness')
      now += 463_029
      await waitForCliState(() => h.adapter.lastActivityAt === now, 'heartbeat after clock advance')
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined, 'pre-tool high thinking has no file deadline')
      await live.push(fileStep(1, 'ACTIVE'), fileStep(11, 'DONE'), fileStep(12, 'ACTIVE', 'run_command'))
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined, 'replayed history, DONE-only and non-file work do not arm the clock')
      await live.push(fileStep(13, 'ACTIVE'))
      now += 1_548
      await live.push(fileStep(13, 'DONE'))
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined, 'the incident file finishes in 1548ms')
      await live.push(fileStep(13, 'ACTIVE'))
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined, 'a late duplicate cannot revive a completed tool')

      const older = now
      await live.push(fileStep(14, 'ACTIVE', 'view_file'))
      now += 100
      const younger = now
      await live.push(fileStep(15, 'ACTIVE', 'replace_file_content'))
      now += 15 * 60_000
      await live.push(fileStep(14, 'ACTIVE', 'view_file'))
      await waitForCliState(() => h.adapter.lastActivityAt === now, 'heartbeat after clock advance')
      assert.equal(h.adapter.lastActivityAt, now, 'the process heartbeat remains alive')
      assert.equal(h.adapter.idleWatchdogActivityAt, older, 'heartbeats and repeated ACTIVE cannot renew started work')
      assert.ok(now - h.adapter.idleWatchdogActivityAt! > 15 * 60_000)
      await live.push(fileStep(14, 'DONE', 'view_file'))
      assert.equal(h.adapter.idleWatchdogActivityAt, younger, 'one completion cannot clear another file deadline')
      await live.push(fileStep(15, 'ERROR', 'replace_file_content'))
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined)
      for (const [index, toolName] of ['multi_replace_file_content', 'sed_file'].entries()) {
        await live.push(fileStep(20 + index, 'ACTIVE', toolName))
        const started = now
        now += 100
        await live.push(fileStep(20 + index, 'ACTIVE', toolName))
        assert.equal(h.adapter.idleWatchdogActivityAt, started)
        await live.push(fileStep(20 + index, 'DONE', toolName))
        assert.equal(h.adapter.idleWatchdogActivityAt, undefined)
      }
      await h.adapter.shutdown()
      await live.run.summary
    } finally {
      await h.adapter.shutdown()
      await h.restore()
      _internals.setTimingTestHooks(null)
      Date.now = realNow
    }
  })

  test('a prior turn result and late close cannot retain or clear the new file deadline', async () => {
    const realNow = Date.now
    let now = 2_000_000
    Date.now = () => now
    _internals.setTimingTestHooks({ keepaliveMs: 20, resultSettleMs: 20 })
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      process.env.FAKE_AGY_EXIT_DELAY_MS = '250'
      const previous = await controlledTurn(h, 'old')
      await previous.push(fileStep(11, 'ACTIVE'))
      await appendFile(previous.file, `${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'finished old turn' } })}\n`)
      await previous.run.summary
      const previousClose = h.adapter.waitForOutputDrain()
      now += 1_000
      Reflect.deleteProperty(process.env, 'FAKE_AGY_EXIT_DELAY_MS')
      const current = await controlledTurn(h, 'new')
      await current.push(fileStep(11, 'ACTIVE'))
      const started = now
      now += 16 * 60_000
      await previousClose
      await waitForCliState(() => h.adapter.lastActivityAt === now, 'new turn heartbeat')
      assert.equal(h.adapter.lastActivityAt, now)
      assert.equal(h.adapter.idleWatchdogActivityAt, started)
      await current.push(fileStep(11, 'DONE'))
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined)
      await h.adapter.shutdown()
      await current.run.summary
    } finally {
      await h.adapter.shutdown()
      await h.restore()
      _internals.setTimingTestHooks(null)
      Date.now = realNow
    }
  })

  test('OCV5-1659: Antigravity parent inherits child delegate protected wait unless a bounded file tool is active', async () => {
    const realNow = Date.now
    let now = 3_000_000
    Date.now = () => now
    _internals.setTimingTestHooks({ keepaliveMs: 20 })
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const live = await controlledTurn(h, 'delegate-parent')
      // Non-file pending tool (e.g. delegate/run_command): pendingToolCalls > 0, no bounded file tool active
      await live.push(fileStep(11, 'ACTIVE', 'run_command'))
      assert.equal(h.adapter.pendingToolCalls, 1)
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined)

      const parentTraceId = 'a'.repeat(32)
      const childTraceId = 'b'.repeat(32)
      const parent = {
        sessionKey: 'parent-agy',
        providerTag: 'antigravity',
        _currentTurnTraceId: parentTraceId,
        _persistActiveTurn: async () => {},
        runner: h.adapter,
      } as unknown as AgentSession
      const child = {
        sessionKey: 'child-delegate',
        providerTag: 'ccb',
        _currentTurnTraceId: childTraceId,
        _persistActiveTurn: async () => {},
        runner: { pendingToolCalls: 1, lastActivityAt: now, restingUntil: now + 3_600_000 },
      } as unknown as AgentSession

      const unbind = bindDelegateWait(parent, child, {
        parentTraceId,
        traceId: childTraceId,
        backgroundJobId: 'job-agy-1',
      })
      noteDelegatePoll(parent, parentTraceId, 'job-agy-1', 30_000)

      // Without an active bounded file tool, AGY parent inherits child's protected wait.
      assert.equal(isEngineWaitProtected(readTurnWait(parent, now), now), true)

      // While a bounded file tool is active, AGY's file stall clock remains authoritative.
      const fileStarted = now
      await live.push(fileStep(12, 'ACTIVE', 'view_file'))
      assert.equal(h.adapter.idleWatchdogActivityAt, fileStarted)
      assert.equal(isEngineWaitProtected(readTurnWait(parent, now), now), false)

      // Once the bounded file tool finishes, child protected wait inheritance resumes.
      now += 1_000
      await live.push(fileStep(12, 'DONE', 'view_file'))
      assert.equal(h.adapter.idleWatchdogActivityAt, undefined)
      assert.equal(isEngineWaitProtected(readTurnWait(parent, now), now), true)

      unbind?.()
      await h.adapter.shutdown()
      await live.run.summary
    } finally {
      await h.adapter.shutdown()
      await h.restore()
      _internals.setTimingTestHooks(null)
      Date.now = realNow
    }
  })

  test('the first user or system interrupt keeps its cause through later interrupts', async () => {
    for (const first of ['user', 'system'] as const) {
      const h = await harness()
      try {
        h.adapter.setAntigravityRoute(ROUTE)
        const seen: Record<string, unknown>[] = []
        h.adapter.on('external_billing', (event) => seen.push(event))
        const live = await controlledTurn(h, first)
        await live.push(fileStep(11, 'ACTIVE'))
        assert.equal(h.adapter.interrupt(first), true)
        h.adapter.interrupt(first === 'user' ? 'system' : 'user')
        const summary = await live.run.summary
        await h.adapter.waitForOutputDrain()
        assert.equal(summary?.stopReason, 'interrupted')
        assert.equal(seen.length, 1)
        assert.equal(seen[0]?.status, 'error', 'existing settlement status is unchanged')
        assert.equal(seen[0]?.terminalCode, first === 'user' ? 'USER_CANCELLED' : 'ENGINE_ERROR')
      } finally {
        await h.adapter.shutdown()
        await h.restore()
      }
    }
  })
})

describe('validateAntigravityRoute', () => {
  test('accepts only the token-bound loopback relay prefix', () => {
    assert.doesNotThrow(() => validateAntigravityRoute(ROUTE))
    assert.throws(() => validateAntigravityRoute(null), /ANTIGRAVITY_ROUTE_REQUIRED/)
    assert.throws(() => validateAntigravityRoute({ ...ROUTE, accessToken: '' }), /ANTIGRAVITY_ROUTE_REQUIRED/)
    assert.throws(() => validateAntigravityRoute({ ...ROUTE, routeToken: 'short' }), /ANTIGRAVITY_ROUTE_REQUIRED/)
    for (const bad of [
      `https://127.0.0.1:18789/internal/v5/antigravity-relay/route/${TOKEN}`,
      `http://generativelanguage.googleapis.com/internal/v5/antigravity-relay/route/${TOKEN}`,
      `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${TOKEN}/v1beta`,
      `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${'b'.repeat(64)}`,
      `http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${TOKEN}?x=1`,
      `http://u:p@127.0.0.1:18789/internal/v5/antigravity-relay/route/${TOKEN}`,
    ]) {
      assert.throws(() => validateAntigravityRoute({ ...ROUTE, baseUrl: bad }), /ANTIGRAVITY_ROUTE_INVALID/, bad)
    }
  })
})

describe('AntigravityAdapter', () => {
  test('fails closed without a master relay route and never spawns the CLI', async () => {
    const h = await harness()
    try {
      const { summary } = await runTurn(h, 'tool-success.ndjson')
      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.match(summary.errorDetail ?? '', /ANTIGRAVITY_ROUTE_REQUIRED/)
      assert.equal(existsSync(h.capture), false)
    } finally {
      await h.restore()
    }
  })

  test('rejects canonical ids outside the Antigravity table before spawning', async () => {
    const h = await harness({ model: 'gemini-3.8-flash-high' })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, 'tool-success.ndjson')
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_MODEL_UNSUPPORTED/)
      assert.equal(existsSync(h.capture), false)
    } finally {
      await h.restore()
    }
  })

  test('OCV5-595: the route token names the turn for the relay while its process runs, and nothing after', async () => {
    const h = await harness()
    process.env.FAKE_AGY_EXIT_DELAY_MS = '300'
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      h.adapter.setTraceId('0a1b2c3d4e5f60718293a4b5c6d7e8f9')
      const path = `/internal/v5/antigravity-relay/route/${TOKEN}/v1internal:streamGenerateContent`
      const seen = new Set<string | undefined>()
      let polling = true
      const poll = (async () => {
        while (polling) {
          if (existsSync(h.capture)) seen.add(routeRelayTrace(path))
          await new Promise((r) => setTimeout(r, 2))
        }
      })()
      const { summary } = await runTurn(h, 'tool-success.ndjson')
      await h.adapter.waitForOutputDrain()
      polling = false
      await poll
      assert.ok(summary)
      assert.ok(seen.has('0a1b2c3d4e5f60718293a4b5c6d7e8f9'), 'bound while the CLI ran')
      assert.equal(routeRelayTrace(path), undefined, 'released after the turn')
    } finally {
      await h.restore()
    }
  })

  test('drives the pinned headless contract through an opaque route and maps the captured tool turn', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary, events, sessionIds } = await runTurn(h, 'tool-success.ndjson')
      const cap = JSON.parse(await readFile(h.capture, 'utf8'))

      assert.deepEqual(cap.argv, [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--model', 'gemini-3.8-flash-high',
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
      ])
      // Google-account mode: every Cloud Code call goes through the relay route.
      assert.equal(cap.env.CLOUD_CODE_URL, BASE_URL)
      assert.equal(cap.env.GEMINI_API_KEY, undefined)
      assert.equal(cap.env.GOOGLE_GEMINI_BASE_URL, undefined)
      assert.equal(cap.env.GOOGLE_API_KEY, undefined)
      assert.equal(cap.env.OPENCLAUDE_V3_CONTAINER_TOKEN, undefined)
      assert.equal(cap.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
      assert.equal(cap.env.OPENCLAUDE_ENGINE, 'antigravity')
      const root = path.join(h.dir, 'openclaude-home', 'antigravity-cli')
      assert.ok(cap.env.HOME.startsWith(path.join(root, 'launch') + path.sep))
      assert.equal(cap.env.XDG_CACHE_HOME, path.join(root, 'cache'))
      assert.deepEqual(JSON.parse(cap.settings), {})
      // The CLI only gets the limited token, never a refresh token.
      const oauth = JSON.parse(cap.oauthToken)
      assert.deepEqual({ ...oauth, token: { ...oauth.token, expiry: '<checked below>' } }, {
        token: {
          access_token: LIMITED_TOKEN,
          token_type: 'Bearer',
          refresh_token: '',
          expiry: '<checked below>',
        },
        auth_method: 'consumer',
        id_token: 'eyJhbGciOi.id-token-payload.sig',
      })
      // OCV5-556: without a refresh token Go oauth2 refuses locally once the
      // file's expiry passes, so the file outlives any turn (the relay swaps
      // Authorization; the limited token only passes the start-up userinfo check).
      assert.ok(
        Date.parse(oauth.token.expiry) >= Date.now() + 23 * 60 * 60 * 1000,
        `CLI token file expiry must outlive the turn: ${oauth.token.expiry}`,
      )
      assert.equal(cap.oauthTokenMode, 0o600)
      assert.ok(!cap.stdin.includes(LIMITED_TOKEN), 'limited token must not reach the prompt')
      assert.equal(cap.conversationsIsLink, true)
      assert.ok(!cap.argv.join(' ').includes(TOKEN), 'route token must not be on argv')
      assert.ok(!cap.argv.join(' ').includes(LIMITED_TOKEN), 'limited token must not be on argv')

      const line = JSON.parse(cap.stdin.trim())
      assert.equal(line.event, 'user')
      assert.match(line.message.content, /OpenClaude Platform Context \(Antigravity adapter\)/)
      assert.match(line.message.content, /run echo$/)

      assert.ok(summary)
      assert.equal(summary.isError, false)
      assert.equal(summary.assistantText, 'Done: hi-from-tool\n')
      assert.equal(summary.tools.length, 1)
      assert.equal(summary.tools[0]!.toolName, 'Bash')
      assert.deepEqual(summary.tools[0]!.inputJson, { command: 'echo hi-from-tool' })
      assert.equal(summary.tools[0]!.output, 'hi-from-tool\n')
      assert.equal(summary.tools[0]!.isError, false)
      // Sum of per-step usage (600+300 / 25+7 / 400+900), not result.usage.
      assert.equal(summary.usage.inputTokens, 900)
      assert.equal(summary.usage.outputTokens, 32)
      assert.equal(summary.usage.cacheReadTokens, 1300)
      assert.equal(summary.lastCallContextTokens, 1200, 'last prompt = 300 fresh + 900 cached, not 2200 across both hops')
      assert.deepEqual(sessionIds, ['4187c78c-e96d-4840-8c1c-3de86f92ddd9'])
      assert.equal(h.adapter.nativeSessionId, '4187c78c-e96d-4840-8c1c-3de86f92ddd9')
      assert.ok(events.some((e) => e.kind === 'tool_use_detected'))
      assert.ok(events.some((e) => e.kind === 'tool_result_detected'))
      assert.deepEqual(await readdir(path.join(root, 'launch')), [], 'launch HOME is removed after the turn')
    } finally {
      await h.restore()
    }
  })

  test('puts the selfhost host wrapper on the CLI PATH (OCV5-530)', async () => {
    const h = await harness()
    try {
      const hostDir = path.join(h.dir, '.local', 'bin')
      await mkdir(hostDir, { recursive: true })
      const hostBin = path.join(hostDir, 'host')
      await writeFile(hostBin, '#!/bin/sh\nexit 0\n')
      await chmod(hostBin, 0o755)
      resetEnvFactsCache()
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, 'tool-success.ndjson')
      const cap = JSON.parse(await readFile(h.capture, 'utf8'))
      assert.ok(summary)
      const launchBin = path.join(cap.env.HOME, '.oc-host-bin')
      const pathDirs = cap.env.PATH.split(':')
      assert.equal(pathDirs[0], launchBin, `expected ${launchBin} first on the CLI PATH, got ${cap.env.PATH}`)
      assert.ok(!pathDirs.includes(hostDir), 'user-writable ~/.local/bin must stay off the CLI PATH')
      assert.equal(cap.hostLink, hostBin, 'launch PATH dir links only the probed host wrapper')
      assert.equal(cap.profile, `export PATH='${launchBin}':"$PATH"\n`)
      const prompt = JSON.parse(cap.stdin.trim()).message.content as string
      assert.ok(prompt.includes('host=yes'), 'ENV slot should advertise the host channel')
    } finally {
      resetEnvFactsCache()
      await h.restore()
    }
  })

  test('resumes the committed conversation and ignores cumulative result.usage', async () => {
    const h = await harness({ resumeSessionId: '4187c78c-e96d-4840-8c1c-3de86f92ddd9', effortLevel: 'low' })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, 'resume.ndjson')
      const cap = JSON.parse(await readFile(h.capture, 'utf8'))
      assert.deepEqual(cap.argv.slice(-2), ['--conversation', '4187c78c-e96d-4840-8c1c-3de86f92ddd9'])
      assert.ok(cap.argv.includes('gemini-3.8-flash-low'))
      assert.ok(summary)
      assert.equal(summary.isError, false)
      // resume.ndjson result.usage is 1800/64 (both turns); this turn is 900/32.
      assert.equal(summary.usage.inputTokens, 900)
      assert.equal(summary.usage.outputTokens, 32)
    } finally {
      await h.restore()
    }
  })

  // OCV5-556 (webmvhtasuy8z35hs 2026-10-21 18:35-18:42): four resumed turns
  // whose own relay calls all returned 200 were failed with an earlier launch's
  // `oauth2: token expired` step (old route), which drove three useless
  // automatic recoveries.
  async function resumeFixtureWith(dir: string, extraSteps: object[], status = 'SUCCESS'): Promise<string> {
    const lines = (await readFile(path.join(FIXTURES, 'resume.ndjson'), 'utf8')).trim().split('\n')
    const result = lines.pop()!.replace('"status":"SUCCESS"', `"status":"${status}"`)
    const file = path.join(dir, `resume-extra-${Math.random().toString(16).slice(2)}.ndjson`)
    const extra = extraSteps.map((step) => JSON.stringify({ event: 'step_update', step_update: step }))
    await writeFile(file, `${[...lines, ...extra, result].join('\n')}\n`)
    return file
  }
  const STALE_ERROR = {
    conversation_id: '4187c78c-e96d-4840-8c1c-3de86f92ddd9',
    state: 'DONE',
    step_type: 'error_message',
    error: {
      message: `agent executor error: generating and executing: request failed: Post "http://127.0.0.1:18789/internal/v5/antigravity-relay/route/${'c'.repeat(64)}/v1internal:streamGenerateContent?alt=sse": oauth2: token expired and refresh token is not set`,
    },
  }

  test('ignores an earlier launch error step replayed by a resumed conversation', async () => {
    const h = await harness({ resumeSessionId: '4187c78c-e96d-4840-8c1c-3de86f92ddd9' })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const fixture = await resumeFixtureWith(h.dir, [{ ...STALE_ERROR, step_index: 2 }])
      const { summary, sessionIds } = await runTurn(h, fixture)
      assert.equal(summary?.isError, false, summary?.errorDetail)
      assert.match(summary?.assistantText ?? '', /hi-from-tool/)
      assert.deepEqual(sessionIds, ['4187c78c-e96d-4840-8c1c-3de86f92ddd9'])
    } finally {
      await h.restore()
    }
  })

  test('an error step of this launch still fails the turn as a platform credential error', async () => {
    const h = await harness({ resumeSessionId: '4187c78c-e96d-4840-8c1c-3de86f92ddd9' })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const fixture = await resumeFixtureWith(h.dir, [{ ...STALE_ERROR, step_index: 9 }])
      const { summary, sessionIds } = await runTurn(h, fixture)
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /^ANTIGRAVITY_CREDENTIAL_EXPIRED: .*oauth2: token expired/)
      assert.deepEqual(sessionIds, [])
    } finally {
      await h.restore()
    }
  })

  test('an error step before this launch user_input only counts when the run fails', async () => {
    const h = await harness({ resumeSessionId: '4187c78c-e96d-4840-8c1c-3de86f92ddd9' })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const lines = (await readFile(path.join(FIXTURES, 'resume.ndjson'), 'utf8')).trim().split('\n')
      const prelude = JSON.stringify({ event: 'step_update', step_update: { ...STALE_ERROR, step_index: 3 } })
      const ok = path.join(h.dir, 'prelude-ok.ndjson')
      await writeFile(ok, `${[lines[0], prelude, ...lines.slice(1)].join('\n')}\n`)
      assert.equal((await runTurn(h, ok)).summary?.isError, false)
      // A run that really failed: ERROR and no answer. (ERROR on a run that
      // answered is the CLI repeating an earlier launch's error; see below.)
      const failed = path.join(h.dir, 'prelude-failed.ndjson')
      const failedResult = JSON.parse(lines.at(-1)!)
      failedResult.result.status = 'ERROR'
      failedResult.result.response = ''
      const unanswered = lines.slice(1, -1).filter((line) => !line.includes('"agent_response"'))
      await writeFile(failed, `${[lines[0], prelude, ...unanswered, JSON.stringify(failedResult)].join('\n')}\n`)
      const { summary } = await runTurn(h, failed)
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /^ANTIGRAVITY_CREDENTIAL_EXPIRED: /)
    } finally {
      await h.restore()
    }
  })

  test('streams incremental text_delta as live text blocks', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary, events } = await runTurn(h, 'stream-text.ndjson')
      const texts = events.flatMap((e) => (e.kind === 'block' && e.block.kind === 'text' ? [e.block.text] : []))
      assert.deepEqual(texts, ['Alpha ', 'Beta ', 'Gamma', '.\n'])
      assert.equal(summary?.assistantText, 'Alpha Beta Gamma.\n')
      assert.equal(summary?.assistantSegments.length, 1)
      assert.equal(summary?.thinkingText, '')
    } finally {
      await h.restore()
    }
  })

  test('maps lazy call_mcp_tool to the mcp__server__tool card with inner arguments', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, 'tool-mcp.ndjson')
      assert.equal(summary?.tools[0]?.toolName, 'mcp__openclaude-memory__skill_search')
      assert.deepEqual(summary?.tools[0]?.inputJson, { q: 'deploy' })
      assert.equal(summary?.tools[0]?.output, 'probe-result:{"q": "deploy"}')
    } finally {
      await h.restore()
    }
  })

  test('maps eager mcp_<server>_<tool> wire steps onto identical mcp__server__tool product cards and strips synthetic toolSummary', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const convId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
      const file = path.join(h.dir, 'tool-mcp-eager.ndjson')
      await writeFile(file, `${[
        { event: 'init', conversation_id: convId },
        { event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 0 } },
        {
          event: 'step_update',
          step_update: {
            step_type: 'tool',
            state: 'ACTIVE',
            step_index: 1,
            tool_info: {
              name: 'mcp_openclaude-memory_oc_bash',
              parameters: { command: 'echo eager-ok', timeout_ms: 300_000, toolSummary: 'Echo test' },
            },
          },
        },
        {
          event: 'step_update',
          step_update: {
            step_type: 'tool',
            state: 'DONE',
            step_index: 1,
            tool_info: {
              name: 'mcp_openclaude-memory_oc_bash',
              parameters: { command: 'echo eager-ok', timeout_ms: 300_000, toolSummary: 'Echo test' },
              output: 'exit=0\neager-ok',
            },
          },
        },
        { event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', step_index: 2, text_delta: 'Done.' } },
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
      ].map((line) => JSON.stringify(line)).join('\n')}\n`)
      const { summary, events } = await runTurn(h, file)
      assert.equal(summary?.isError, false)
      assert.equal(summary?.tools.length, 1)
      assert.equal(summary?.tools[0]?.toolName, 'mcp__openclaude-memory__oc_bash')
      assert.deepEqual(summary?.tools[0]?.inputJson, { command: 'echo eager-ok', timeout_ms: 300_000 })
      assert.equal(summary?.tools[0]?.output, 'exit=0\neager-ok')
      const toolUseBlock = events.find((e) => e.kind === 'block' && e.block.kind === 'tool_use')
      assert.ok(toolUseBlock && toolUseBlock.kind === 'block' && toolUseBlock.block.kind === 'tool_use')
      assert.equal(toolUseBlock.block.toolName, 'mcp__openclaude-memory__oc_bash')
    } finally {
      await h.restore()
    }
  })

  test('persists WAL-checkpointed summary cache only on clean turns and seeds isolated copies into subsequent turns', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const stableCliDir = path.join(h.dir, 'openclaude-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli')
      const summaryWriterCli = path.join(h.dir, 'summary-writer-cli.cjs')
      const seededCheckFile = path.join(h.dir, 'seeded-check.json')
      const sqliteModulePath = fileURLToPath(import.meta.resolve('better-sqlite3'))
      await writeFile(summaryWriterCli, `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const Database = require(${JSON.stringify(sqliteModulePath)})
const cliDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli')
const dbPath = path.join(cliDir, 'conversation_summaries.db')
const pbPath = path.join(cliDir, 'jetbox_summaries_proto.pb')
const mode = process.env.SUMMARY_TEST_MODE
let seededIds = []
let seededIno = null
if (fs.existsSync(dbPath)) {
  seededIno = fs.statSync(dbPath).ino
  const rdb = new Database(dbPath, { readonly: true })
  seededIds = rdb.prepare('SELECT id FROM summaries ORDER BY id').all().map((r) => r.id)
  rdb.close()
}
fs.writeFileSync(${JSON.stringify(seededCheckFile)}, JSON.stringify({
  seededIds,
  seededIno,
  hasPb: fs.existsSync(pbPath),
  pbText: fs.existsSync(pbPath) ? fs.readFileSync(pbPath, 'utf8') : null,
}))
const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.exec('CREATE TABLE IF NOT EXISTS summaries (id TEXT PRIMARY KEY)')
const rowId = mode === 'fail' ? 'poisoned-turn' : mode === 'delayed-clean' ? 'clean-turn-2' : 'clean-turn-1'
db.prepare('INSERT OR REPLACE INTO summaries (id) VALUES (?)').run(rowId)
// Intentionally leave WAL uncheckpointed on exit to prove cleanup checkpoints before persisting.
fs.writeFileSync(pbPath, mode === 'fail' ? 'pb-poisoned' : mode === 'delayed-clean' ? 'pb-clean-2' : 'pb-clean-1')
process.stdin.setEncoding('utf8')
let inputBuf = ''
let sent = false
process.stdin.on('data', (chunk) => {
  inputBuf += chunk
  if (sent || !inputBuf.includes('\\n')) return
  sent = true
  const convId = '88888888-9999-4aaa-8bbb-cccccccccccc'
  if (mode === 'fail') {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n')
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'boom' } }) + '\\n')
  } else {
    process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n')
    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 0 } }) + '\\n')
    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', step_index: 1, text_delta: 'ok' } }) + '\\n')
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'ok' } }) + '\\n')
  }
})
process.stdin.on('end', () => {
  if (mode === 'delayed-clean') setTimeout(() => process.exit(0), 80)
  else process.exit(mode === 'fail' ? 1 : 0)
})
`)
      await chmod(summaryWriterCli, 0o755)
      process.env.OC_ANTIGRAVITY_CLI_BIN = summaryWriterCli

      // Turn 1 (clean, close-before-settle): creates WAL-mode summary DB; post-summary detach run.end() must keep deliveredSuccess.
      process.env.SUMMARY_TEST_MODE = 'clean'
      const t1 = await runTurn(h, 'tool-mcp.ndjson')
      assert.equal(t1.summary?.isError, false)
      const stableDbPath = path.join(stableCliDir, 'conversation_summaries.db')
      const stablePbPath = path.join(stableCliDir, 'jetbox_summaries_proto.pb')
      assert.equal(existsSync(stableDbPath), true, 'clean turn persists conversation_summaries.db to stable dir')
      assert.equal(existsSync(`${stableDbPath}-wal`), false, 'stable summary DB is self-contained without -wal sidecar')
      assert.equal((await stat(stableDbPath)).mode & 0o777, 0o600)
      assert.equal((await readFile(stablePbPath, 'utf8')), 'pb-clean-1')
      const stableIno1 = (await stat(stableDbPath)).ino

      // Turn 2 (clean, settle-timer-before-close + post-terminal run.end()): receives seeded DB on private inode and persists updated cache.
      _internals.setTimingTestHooks({ resultSettleMs: 15 })
      process.env.SUMMARY_TEST_MODE = 'delayed-clean'
      const t2 = await runTurn(h, 'tool-mcp.ndjson')
      _internals.setTimingTestHooks(null)
      assert.equal(t2.summary?.isError, false)
      const check2 = JSON.parse(await readFile(seededCheckFile, 'utf8')) as {
        seededIds: string[]; seededIno: number | null; hasPb: boolean; pbText: string | null
      }
      assert.deepEqual(check2.seededIds, ['clean-turn-1'])
      assert.notEqual(check2.seededIno, stableIno1, 'launch HOME gets an isolated copy, never sharing SQLite file locks')
      assert.equal(check2.pbText, 'pb-clean-1')
      assert.equal(await readFile(stablePbPath, 'utf8'), 'pb-clean-2')

      // Turn 3 (failed exit 1): must NOT overwrite stable summary cache with poisoned data.
      process.env.SUMMARY_TEST_MODE = 'fail'
      const t3 = await runTurn(h, 'tool-mcp.ndjson')
      assert.equal(t3.summary?.isError, true)
      const verifyDb = new Database(stableDbPath, { readonly: true })
      const finalRows = verifyDb.prepare('SELECT id FROM summaries ORDER BY id').all() as Array<{ id: string }>
      verifyDb.close()
      assert.deepEqual(finalRows.map((r) => r.id), ['clean-turn-1', 'clean-turn-2'])
      assert.equal(await readFile(stablePbPath, 'utf8'), 'pb-clean-2')

      // Turn 4 (forceEnd via run.end() before exit 0): must NOT overwrite stable summary cache even when child exits 0.
      const forceEndCli = path.join(h.dir, 'force-end-cli.cjs')
      const readyMarker = path.join(h.dir, 'force-end-ready')
      await writeFile(forceEndCli, `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const Database = require(${JSON.stringify(sqliteModulePath)})
const cliDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli')
const db = new Database(path.join(cliDir, 'conversation_summaries.db'))
db.exec('CREATE TABLE IF NOT EXISTS summaries (id TEXT PRIMARY KEY)')
db.prepare('INSERT OR REPLACE INTO summaries (id) VALUES (?)').run('force-ended-turn')
db.close()
fs.writeFileSync(path.join(cliDir, 'jetbox_summaries_proto.pb'), 'pb-force-ended')
fs.writeFileSync(${JSON.stringify(readyMarker)}, '1')
setTimeout(() => process.exit(0), 120)
`)
      await chmod(forceEndCli, 0o755)
      process.env.OC_ANTIGRAVITY_CLI_BIN = forceEndCli
      const run4 = h.adapter.submitTurn({
        input: 'force end check',
        requestId: 'd'.repeat(32),
        assistantMessageId: 'asst-4',
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run4.submitted
      for (let i = 0; i < 100 && !existsSync(readyMarker); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(existsSync(readyMarker), true)
      run4.end()
      assert.equal(await run4.summary, null)
      await h.adapter.waitForOutputDrain()
      const verifyAfterForceEnd = new Database(stableDbPath, { readonly: true })
      const rowsAfterForceEnd = verifyAfterForceEnd.prepare('SELECT id FROM summaries ORDER BY id').all() as Array<{ id: string }>
      verifyAfterForceEnd.close()
      assert.deepEqual(rowsAfterForceEnd.map((r) => r.id), ['clean-turn-1', 'clean-turn-2'])
      assert.equal(await readFile(stablePbPath, 'utf8'), 'pb-clean-2')
    } finally {
      _internals.setTimingTestHooks(null)
      Reflect.deleteProperty(process.env, 'SUMMARY_TEST_MODE')
      await h.restore()
    }
  })

  test('large-history startup observation failure preserves native identity and never re-spawns', async () => {
    const prior = '4187c78c-e96d-4840-8c1c-3de86f92ddd9'
    const h = await harness({ resumeSessionId: prior })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      let spawns = 0
      h.adapter.on('spawn', () => { spawns++ })
      process.env.FAKE_AGY_EXIT_CODE = '1'
      const file = path.join(h.dir, 'startup-observer.ndjson')
      await writeFile(file, `${[
        { event: 'init', conversation_id: prior },
        { event: 'result', result: { conversation_id: prior, status: 'ERROR',
          error: 'timeout waiting for cascade to start running' } },
      ].map((line) => JSON.stringify(line)).join('\n')}\n`)
      const { summary, sessionIds } = await runTurn(h, file)
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /^ANTIGRAVITY_START_OBSERVATION_FAILED:/)
      assert.equal(classifyRunError(summary?.errorDetail).code, 'antigravity_start_observation_failed')
      assert.equal(h.adapter.nativeSessionId, prior)
      assert.deepEqual(sessionIds, [])
      assert.equal(spawns, 1)
      assert.equal(summary?.tools.length, 0, 'absence of observed tools is not proof of no effects')
    } finally {
      await h.restore()
    }
  })

  test('treats a headless soft-deny (exit 0, empty tool output) as a failed turn', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const stderr = await readFile(path.join(FIXTURES, 'tool-softdeny.stderr.txt'), 'utf8')
      const { summary } = await runTurn(h, 'tool-softdeny.ndjson', { stderr })
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_TOOL_DENIED/)
      assert.equal(h.adapter.nativeSessionId, null)
    } finally {
      await h.restore()
    }
  })

  test('soft-deny is detected from result.denied_actions even before stderr arrives', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary, sessionIds } = await runTurn(h, 'tool-softdeny.ndjson')
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_TOOL_DENIED: command/)
      assert.deepEqual(sessionIds, [])
      assert.equal(h.adapter.nativeSessionId, null)
    } finally {
      await h.restore()
    }
  })

  test('a cancelled resumed turn keeps the committed conversation id (matches the resume map)', async () => {
    const prior = '4187c78c-e96d-4840-8c1c-3de86f92ddd9'
    const h = await harness({ resumeSessionId: prior })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const canceled = (await readFile(path.join(FIXTURES, 'resume.ndjson'), 'utf8')).replace('"status":"SUCCESS"', '"status":"CANCELED"')
      const file = path.join(h.dir, 'resume-canceled.ndjson')
      await writeFile(file, canceled)
      const { summary, sessionIds } = await runTurn(h, file)
      assert.equal(summary?.isError, true)
      assert.equal(summary?.stopReason, 'interrupted')
      assert.deepEqual(sessionIds, [])
      assert.equal(h.adapter.nativeSessionId, prior)
    } finally {
      await h.restore()
    }
  })

  test('a late close of the previous turn does not stop the next turn keepalive', async () => {
    _internals.setTimingTestHooks({ keepaliveMs: 20, resultSettleMs: 30 })
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      process.env.FAKE_AGY_EXIT_DELAY_MS = '1200'
      process.env.FAKE_AGY_FIXTURE = path.join(FIXTURES, 'tool-success.ndjson')
      const first = h.adapter.submitTurn({
        input: 'first', onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
      })
      await first.submitted
      assert.equal((await first.summary)?.isError, false)
      // Capture this turn's drain before submitTurn installs the next one.
      const previousClose = h.adapter.waitForOutputDrain()
      // The fake CLI emits stdout but does not maintain its native store.
      await seedNativeBaseline(h.dir, h.adapter.nativeSessionId!)
      Reflect.deleteProperty(process.env, 'FAKE_AGY_EXIT_DELAY_MS')
      process.env.FAKE_AGY_HANG = '1'
      process.env.FAKE_AGY_FIXTURE = path.join(FIXTURES, 'tool-success.ndjson')
      const run = h.adapter.submitTurn({
        input: 'second',
        requestId: 'c'.repeat(32),
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      await previousClose
      let ticks = 0
      const onActivity = (): void => { ticks += 1 }
      h.adapter.on('activity', onActivity)
      try {
        await waitForCliState(() => ticks >= 3, 'turn 2 keepalives after turn 1 exit')
      } finally {
        h.adapter.off('activity', onActivity)
      }
      assert.ok(ticks >= 3, `turn 2 keepalive must survive turn 1 close (ticks=${ticks})`)
      await h.adapter.shutdown()
      await run.summary
    } finally {
      _internals.setTimingTestHooks(null)
      await h.restore()
    }
  })

  test('treats SUCCESS with no output (oversized input in 1.3.4) as a failed turn', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, 'oversize-silent-empty.ndjson')
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_EMPTY_RUN/)
      assert.equal(h.adapter.nativeSessionId, null)
    } finally {
      await h.restore()
    }
  })

  test('surfaces an upstream error result and does not commit the conversation', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary, sessionIds } = await runTurn(h, 'upstream-error.ndjson')
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /Error 404, Message: mock/)
      assert.deepEqual(sessionIds, [])
      assert.equal(h.adapter.nativeSessionId, null)
    } finally {
      await h.restore()
    }
  })

  test('kills the CLI at once when it falls back to the interactive OAuth prompt', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      process.env.FAKE_AGY_HANG = '1'
      const started = Date.now()
      const { summary } = await runTurn(h, 'auth-required.ndjson', {
        stderr: 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?x\n',
      })
      assert.ok(Date.now() - started < 15_000, 'must not wait out the 60 s OAuth prompt')
      assert.equal(summary?.isError, true)
      assert.equal(summary?.errorKind, 'auth')
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_AUTH_REQUIRED/)
    } finally {
      await h.restore()
    }
  })

  test('trims injected history to the stdin envelope instead of refusing the turn', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      // History sized to the builder's budget on its own; quotes double under
      // the stdin JSON encoding and the platform context adds more on top.
      const entry = (i: number) => ({ role: i % 2 ? 'Assistant' : 'User', text: `turn-${i} ${'"'.repeat(250)}${'q'.repeat(250)}` })
      const transcript = Array.from({ length: 300 }, (_, i) => entry(i))
      const input = renderHistoricalContextJsonPrompt(transcript, 'latest question')
      assert.ok(Buffer.byteLength(input, 'utf8') <= ANTIGRAVITY_MAX_PROMPT_BYTES)
      assert.ok(Buffer.byteLength(JSON.stringify(input), 'utf8') > ANTIGRAVITY_MAX_PROMPT_BYTES)
      const { summary, events } = await runTurn(h, 'tool-success.ndjson', { input })
      assert.equal(summary?.isError, false, summary?.errorDetail)
      const compacted = events.find((e) => e.kind === 'context_compacted')
      assert.ok(compacted?.kind === 'context_compacted' && compacted.compaction.strategy === 'history_suffix')
      assert.ok(compacted?.kind === 'context_compacted' && compacted.compaction.droppedEntries > 0)
      const cap = JSON.parse(await readFile(h.capture, 'utf8'))
      assert.ok(Buffer.byteLength(cap.stdin, 'utf8') <= ANTIGRAVITY_MAX_PROMPT_BYTES)
      const prompt = JSON.parse(cap.stdin.trim()).message.content as string
      assert.match(prompt, /latest question/)
      assert.match(prompt, /turn-299 /, 'the newest history is kept')
      assert.doesNotMatch(prompt, /turn-0 /, 'the oldest history is dropped')
    } finally {
      await h.restore()
    }
  })

  test('multimodal switch history fits the actual stdin envelope and retains the current text', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const history = [{ role: 'assistant', text: '"'.repeat(120000) },
        { role: 'assistant', text: 'LATEST_HISTORY' }]
      const input = buildHistoricalContextPayload(history, [
        { type: 'text', text: 'CURRENT_ATTACHMENT_QUESTION' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ], ANTIGRAVITY_MAX_PROMPT_BYTES)
      assert.ok(Array.isArray(input))
      const { summary } = await runTurn(h, 'tool-success.ndjson', { input })
      assert.equal(summary?.isError, false, summary?.errorDetail)
      const cap = JSON.parse(await readFile(h.capture, 'utf8'))
      assert.ok(Buffer.byteLength(cap.stdin, 'utf8') <= ANTIGRAVITY_MAX_PROMPT_BYTES)
      const prompt = JSON.parse(cap.stdin.trim()).message.content as string
      assert.match(prompt, /CURRENT_ATTACHMENT_QUESTION/)
      assert.match(prompt, /LATEST_HISTORY/)
    } finally {
      await h.restore()
    }
  })

  test('spools an oversized current input without losing its history or native continuation', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const current = '最新任务\n"quoted" 😀'.repeat(100_000)
      const input = renderHistoricalContextJsonPrompt([{ role: 'User', text: 'previous decision' }], current)
      const { summary, events } = await runTurn(h, 'tool-success.ndjson', { input })
      assert.equal(summary?.isError, false, summary?.errorDetail)
      const cap = JSON.parse(await readFile(h.capture, 'utf8'))
      assert.ok(Buffer.byteLength(cap.stdin, 'utf8') <= ANTIGRAVITY_MAX_PROMPT_BYTES)
      const prompt = JSON.parse(cap.stdin.trim()).message.content as string
      const fileLine = prompt.split('\n').find((line) => line.startsWith('Input file: '))!
      const file = JSON.parse(fileLine.slice('Input file: '.length)) as string
      assert.ok(file.startsWith(h.dir + path.sep))
      assert.equal(await readFile(file, 'utf8'), input)
      const observations = events.filter((e) => e.kind === 'context_pressure' || e.kind === 'context_compacted')
      assert.equal(observations[0]?.kind, 'context_pressure')
      assert.equal(observations[1]?.kind, 'context_compacted')
      assert.ok(observations[0]?.kind === 'context_pressure' && observations[0].pressure.usedRatio > 1)
      assert.ok(observations[1]?.kind === 'context_compacted' && observations[1].compaction.strategy === 'file_reference')
      assert.ok(observations[1]?.kind === 'context_compacted' && observations[1].compaction.droppedEntries === 0)
      // A later turn retains the same native conversation and sends only its
      // new input. The original file remains readable from native history.
      const resumed = await runTurn(h, 'tool-success.ndjson', { input: 'continue' })
      assert.equal(resumed.summary?.isError, false)
      const next = JSON.parse(await readFile(h.capture, 'utf8'))
      assert.ok(next.argv.includes('--conversation'))
      assert.doesNotMatch(next.stdin, /Input file:/)
      assert.equal(await readFile(file, 'utf8'), input)
    } finally {
      await h.restore()
    }
  })

  test('ending during context preparation never spawns a late CLI', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const events: EngineEvent[] = []
      const run = h.adapter.submitTurn({
        input: 'x'.repeat(2 * ANTIGRAVITY_MAX_PROMPT_BYTES),
        onEvent: (event) => {
          events.push(event)
          if (event.kind === 'context_pressure') run.end()
        },
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      assert.equal(await run.summary, null)
      await h.adapter.waitForOutputDrain()
      assert.equal(existsSync(h.capture), false)
      assert.equal(events.some((e) => e.kind === 'context_compacted'), false)
    } finally {
      await h.restore()
    }
  })

  test('ordinary prompts do not create context artifacts or compaction observations', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary, events } = await runTurn(h, 'tool-success.ndjson', { input: 'hello' })
      assert.equal(summary?.isError, false)
      assert.equal(events.some((e) => e.kind === 'context_compacted' || e.kind === 'context_pressure'), false)
      assert.equal((await readdir(h.dir)).some((name) => name.startsWith('.openclaude-context-')), false)
    } finally {
      await h.restore()
    }
  })

})

describe('antigravity tool normalization', () => {
  test('maps declared native tools and leaves unverified keys untouched', () => {
    assert.equal(antigravityProductToolName('run_command'), 'Bash')
    assert.deepEqual(antigravityProductToolInput('view_file', { AbsolutePath: '/a' }), { file_path: '/a' })
    assert.deepEqual(antigravityProductToolInput('write_to_file', { TargetFile: '/b' }), { file_path: '/b' })
    assert.equal(antigravityProductToolName('grep_search'), 'Grep')
    assert.deepEqual(antigravityProductToolInput('grep_search', { Query: 'x' }), { Query: 'x' })
    assert.equal(antigravityProductToolName('generate_image'), 'generate_image')
    assert.equal(antigravityProductToolName('call_mcp_tool', { ServerName: 'bad name', ToolName: 't' }), 'call_mcp_tool')
  })
})

describe('antigravity external billing sideband', () => {
  async function billingFor(
    fixture: string,
    opts: { stderr?: string; rewrite?: [string, string] } = {},
  ): Promise<Record<string, unknown>[]> {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      let file = fixture
      if (opts.rewrite) {
        file = path.join(h.dir, 'rewritten.ndjson')
        const raw = await readFile(path.join(FIXTURES, fixture), 'utf8')
        await writeFile(file, raw.split(opts.rewrite[0]).join(opts.rewrite[1]))
      }
      const seen: Record<string, unknown>[] = []
      const onBilling = (event: Record<string, unknown>): void => { seen.push(event) }
      h.adapter.on('external_billing', onBilling)
      await runTurn(h, file, opts.stderr ? { stderr: opts.stderr } : {})
      h.adapter.off('external_billing', onBilling)
      return seen
    } finally {
      await h.restore()
    }
  }

  test('a successful turn reports status only (master settles from relay rows)', async () => {
    const seen = await billingFor('tool-success.ndjson')
    assert.equal(seen.length, 1)
    const { durationMs, ...rest } = seen[0]!
    assert.equal(typeof durationMs, 'number')
    assert.deepEqual(rest, { requestId: 'b'.repeat(32), engine: 'antigravity', status: 'success' })
  })

  test('an upstream failure is an engine error (no charge)', async () => {
    const seen = await billingFor('upstream-error.ndjson')
    assert.equal(seen[0]?.status, 'error')
    assert.equal(seen[0]?.terminalCode, 'ENGINE_ERROR')
  })

  test('a relay budget refusal settles the tokens already consumed', async () => {
    const seen = await billingFor('upstream-error.ndjson', {
      rewrite: ['Error 404, Message: mock', 'Error 402, Message: antigravity relay: ANTIGRAVITY_BUDGET_EXHAUSTED'],
    })
    assert.equal(seen[0]?.status, 'success')
    assert.equal(seen[0]?.terminalCode, undefined)
  })

  test('a 429 from the account is reported as quota unavailable', async () => {
    const seen = await billingFor('upstream-error.ndjson', {
      rewrite: ['Error 404, Message: mock', 'Error 429, Message: RESOURCE_EXHAUSTED'],
    })
    assert.equal(seen[0]?.status, 'unavailable')
    assert.equal(seen[0]?.terminalCode, 'QUOTA_UNAVAILABLE')
  })

  test('the OAuth fallback is reported as auth unavailable', async () => {
    const seen = await billingFor('auth-required.ndjson', {
      stderr: 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?x\n',
    })
    assert.equal(seen[0]?.status, 'unavailable')
    assert.equal(seen[0]?.terminalCode, 'AUTH_UNAVAILABLE')
  })
})

// OCV5-556: a relay route that lapsed mid-turn (404 ANTIGRAVITY_ROUTE_EXPIRED,
// 60 minutes into a live turn) was recorded as a successful turn with no reply
// ("本轮未能产出可见回复"). route-expired.ndjson/.stderr.txt are the raw output of
// the real 1.4.0 CLI against a relay answering ROUTE_EXPIRED after one tool:
// its error_message step carries no text at all.
describe('Antigravity route expiry mid-turn (OCV5-556)', () => {
  const ROUTE_EXPIRED_STDERR = path.join(FIXTURES, 'route-expired.stderr.txt')

  async function fixtureWithStatus(dir: string, status: string, extra: object[] = []): Promise<string> {
    const lines = (await readFile(path.join(FIXTURES, 'route-expired.ndjson'), 'utf8')).trim().split('\n')
    const result = JSON.parse(lines.pop()!)
    result.result.status = status
    if (status === 'SUCCESS') result.result.error = ''
    const steps = extra.map((step) => JSON.stringify({ event: 'step_update', step_update: step }))
    const file = path.join(dir, `route-expired-${status}-${extra.length}.ndjson`)
    await writeFile(file, `${[...lines, ...steps, JSON.stringify(result)].join('\n')}\n`)
    return file
  }

  test('raw CLI output: the turn fails as a recoverable upstream failure', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const stderr = await readFile(ROUTE_EXPIRED_STDERR, 'utf8')
      const { summary, sessionIds } = await runTurn(h, 'route-expired.ndjson', { stderr })
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_ROUTE_EXPIRED/)
      assert.equal(classifyRunError(summary?.errorDetail).code, 'upstream_failed')
      assert.deepEqual(sessionIds, [])
    } finally {
      await h.restore()
    }
  })

  test('CLI reporting SUCCESS right after its own error step is still a failure', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const stderr = await readFile(ROUTE_EXPIRED_STDERR, 'utf8')
      const fixture = await fixtureWithStatus(h.dir, 'SUCCESS')
      const { summary, events, sessionIds } = await runTurn(h, fixture, { stderr })
      assert.equal(summary?.isError, true, 'not a successful turn with no reply')
      assert.match(summary?.errorDetail ?? '', /^ANTIGRAVITY_ERROR_STEP: [\s\S]*ANTIGRAVITY_ROUTE_EXPIRED/)
      assert.equal(classifyRunError(summary?.errorDetail).code, 'upstream_failed')
      assert.ok(events.some((e) => e.kind === 'error'))
      assert.deepEqual(sessionIds, [], 'the failed launch does not move the resume id')

      const bare = await fixtureWithStatus(h.dir, 'SUCCESS')
      const quiet = await runTurn(h, bare)
      assert.equal(quiet.summary?.isError, true, 'also without any stderr')
      assert.equal(classifyRunError(quiet.summary?.errorDetail).code, 'upstream_failed')
    } finally {
      await h.restore()
    }
  })

  test('an error step the CLI recovered from (tool and reply after it) is not a failure', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const conversation_id = '90a2f047-c919-49fa-850d-1d1e4c88fe7b'
      const fixture = await fixtureWithStatus(h.dir, 'SUCCESS', [
        { conversation_id, step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'done after retry' },
      ])
      const { summary, sessionIds } = await runTurn(h, fixture)
      assert.equal(summary?.isError, false, summary?.errorDetail)
      assert.match(summary?.assistantText ?? '', /done after retry/)
      assert.deepEqual(sessionIds, [conversation_id])

      // 1.4.0 also repeats a recovered mid-turn attempt-1 error in result.error
      // with status ERROR even when the fresh launch recovered, answered and exited 0.
      const repeatedOnFresh = await fixtureWithStatus(h.dir, 'ERROR', [
        { conversation_id, step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'done after attempt 2' },
      ])
      const freshRecovered = await runTurn(h, repeatedOnFresh)
      assert.equal(freshRecovered.summary?.isError, false, freshRecovered.summary?.errorDetail)
      assert.match(freshRecovered.summary?.assistantText ?? '', /done after attempt 2/)
      assert.deepEqual(freshRecovered.sessionIds, [conversation_id])

      const withStepErrorDetail = await fixtureWithStatus(h.dir, 'ERROR', [
        {
          conversation_id,
          step_index: 4,
          state: 'DONE',
          step_type: 'error_message',
          error: { message: 'API error (attempt 1): request failed: read: connection reset by peer' },
        },
        { conversation_id, step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: 'recovered after step error detail' },
      ])
      const detailRecovered = await runTurn(h, withStepErrorDetail)
      assert.equal(detailRecovered.summary?.isError, false, detailRecovered.summary?.errorDetail)
      assert.match(detailRecovered.summary?.assistantText ?? '', /recovered after step error detail/)
      assert.deepEqual(detailRecovered.sessionIds, [conversation_id])
    } finally {
      await h.restore()
    }
  })
})

// OCV5-556 (live, uid 765): after one launch of a conversation failed on a
// lapsed relay route, every later `--conversation` launch of the real 1.4.0
// CLI ended status ERROR with that old 404 although it answered normally
// (exit 0, empty stderr). The automatic recovery and the next message both
// "failed" until the retry circuit opened. Raw CLI output, offline fake relay:
// resume-route-expired = the failing launch, resume-after-error = the next one.
describe('Antigravity stale result error after a failed launch (OCV5-556)', () => {
  const CONVERSATION = '4de23c8d-7a49-4e45-8244-f9a97d41a8f7'

  test('a resumed launch that answered is a success despite the repeated old error', async () => {
    const h = await harness({ resumeSessionId: CONVERSATION })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary, sessionIds } = await runTurn(h, 'resume-after-error.ndjson')
      assert.equal(summary?.isError, false, summary?.errorDetail)
      assert.match(summary?.assistantText ?? '', /hi there/)
      assert.deepEqual(sessionIds, [CONVERSATION], 'the conversation keeps resuming')
    } finally {
      await h.restore()
    }
  })

  test('the launch that really failed still fails', async () => {
    const h = await harness({ resumeSessionId: CONVERSATION })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const stderr = await readFile(path.join(FIXTURES, 'resume-route-expired.stderr.txt'), 'utf8')
      const { summary, sessionIds } = await runTurn(h, 'resume-route-expired.ndjson', { stderr })
      assert.equal(summary?.isError, true)
      assert.equal(classifyRunError(summary?.errorDetail).code, 'upstream_failed')
      assert.deepEqual(sessionIds, [])
    } finally {
      await h.restore()
    }
  })

  // Codex r1 P1: a partial reply followed by a real failure is not the CLI
  // repeating an old error, whether it shows in stderr or only in the exit code.
  test('a partial reply then a real failure still fails', async () => {
    const h = await harness({ resumeSessionId: CONVERSATION })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const lines = (await readFile(path.join(FIXTURES, 'resume-after-error.ndjson'), 'utf8')).trim().split('\n')
      const result = JSON.parse(lines.pop()!)
      result.result.error = 'request failed (code 503): upstream unavailable'
      const file = path.join(h.dir, 'resume-partial-then-503.ndjson')
      await writeFile(file, `${[...lines, JSON.stringify(result)].join('\n')}\n`)
      const stderr = 'error: request failed (code 503): upstream unavailable\nAGY_ERROR: {"short_error":"request failed (code 503)"}\n'
      const viaStderr = await runTurn(h, file, { stderr })
      assert.equal(viaStderr.summary?.isError, true)
      assert.match(viaStderr.summary?.errorDetail ?? '', /503/)
      assert.deepEqual(viaStderr.sessionIds, [])

      process.env.FAKE_AGY_EXIT_CODE = '3'
      const viaExit = await runTurn(h, file)
      assert.equal(viaExit.summary?.isError, true, 'non-zero exit with no stderr still fails')
    } finally {
      await h.restore()
    }
  })

  // Codex r2 P1: the result timer must not fail the turn before the exit code
  // arrives; a CLI still running past the bounded wait fails.
  test('waits for the exit code when the CLI exits after the result timer', async () => {
    const h = await harness({ resumeSessionId: CONVERSATION })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      _internals.setTimingTestHooks({ resultSettleMs: 50, staleErrorExitWaitMs: 2_000 })
      process.env.FAKE_AGY_EXIT_DELAY_MS = '400'
      const late = await runTurn(h, 'resume-after-error.ndjson')
      assert.equal(late.summary?.isError, false, late.summary?.errorDetail)
      assert.deepEqual(late.sessionIds, [CONVERSATION])

      _internals.setTimingTestHooks({ resultSettleMs: 50, staleErrorExitWaitMs: 200 })
      process.env.FAKE_AGY_EXIT_DELAY_MS = '1500'
      const stuck = await runTurn(h, 'resume-after-error.ndjson')
      assert.equal(stuck.summary?.isError, true, 'no exit code within the bound: not waved through')
    } finally {
      _internals.setTimingTestHooks(null)
      await h.restore()
    }
  })

  test('a fresh (not resumed) launch with an ERROR result and a reply still fails', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, 'resume-after-error.ndjson')
      assert.equal(summary?.isError, true)
    } finally {
      await h.restore()
    }
  })

  test('an ERROR result with no answer from this launch is not waved through', async () => {
    const h = await harness({ resumeSessionId: CONVERSATION })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const lines = (await readFile(path.join(FIXTURES, 'resume-after-error.ndjson'), 'utf8')).trim().split('\n')
      const kept = lines.filter((line) => !line.includes('"agent_response"'))
      const result = JSON.parse(kept.pop()!)
      result.result.response = ''
      const file = path.join(h.dir, 'resume-error-no-answer.ndjson')
      await writeFile(file, `${[...kept, JSON.stringify(result)].join('\n')}\n`)
      const { summary } = await runTurn(h, file)
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /ANTIGRAVITY_ROUTE_EXPIRED/)
    } finally {
      await h.restore()
    }
  })
})

describe('Antigravity terminal answer delivery', () => {
  async function terminalFixture(h: Harness, response: string, deltas: string[] = [], errorStep = false) {
    const id = '63f1f880-9ff7-459a-9585-a40781030fa3'
    const events = [
      { event: 'init', conversation_id: id },
      { event: 'step_update', step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'user_input' } },
      ...deltas.map(text_delta => ({ event: 'step_update', step_update: {
        conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta,
      } })),
      ...(errorStep ? [{ event: 'step_update', step_update: {
        conversation_id: id, step_index: 2, state: 'DONE', step_type: 'error_message', error: { message: 'current request failed' },
      } }] : []),
      { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response } },
    ]
    const file = path.join(h.dir, 'terminal-answer.ndjson')
    await writeFile(file, `${events.map(e => JSON.stringify(e)).join('\n')}\n`)
    return file
  }

  for (const [name, deltas, response, expected] of [
    ['terminal-only', [], 'CURRENT_ANSWER', 'CURRENT_ANSWER'],
    ['partial prefix', ['CURRENT_'], 'CURRENT_ANSWER', 'CURRENT_ANSWER'],
    ['already streamed', ['CURRENT_', 'ANSWER'], 'CURRENT_ANSWER', 'CURRENT_ANSWER'],
    ['unrelated terminal snapshot', ['CURRENT_ANSWER'], 'OLD_ANSWER', 'CURRENT_ANSWER'],
  ] as Array<[string, string[], string, string]>) {
    test(`${name} delivers one answer in blocks and durable summary`, async () => {
      const h = await harness()
      try {
        h.adapter.setAntigravityRoute(ROUTE)
        const billing: any[] = []
        h.adapter.on('external_billing', event => billing.push(event))
        const { summary, events, sessionIds } = await runTurn(h, await terminalFixture(h, response, deltas))
        assert.equal(summary?.isError, false)
        assert.equal(summary?.assistantText, expected)
        assert.equal(summary?.assistantSegments.map(s => s.text).join(''), expected)
        assert.equal(events.filter(e => e.kind === 'block' && e.block.kind === 'text')
          .map(e => e.kind === 'block' && e.block.kind === 'text' ? e.block.text : '').join(''), expected)
        assert.equal(events.filter(e => e.kind === 'final').length, 1)
        assert.equal(billing.length, 1)
        assert.equal(billing[0].status, 'success')
        assert.equal(sessionIds.length, 1)
      } finally { await h.restore() }
    })
  }

  test('terminal-only answer is appended after the binary-input omission notice', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const { summary } = await runTurn(h, await terminalFixture(h, 'CURRENT_ANSWER'), {
        input: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] as any,
      })
      assert.equal(summary?.isError, false)
      assert.ok(summary?.assistantText.endsWith('CURRENT_ANSWER'))
      assert.equal(summary?.assistantText.match(/CURRENT_ANSWER/g)?.length, 1)
    } finally { await h.restore() }
  })

  test('terminal response cannot erase a current error or change failed billing', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const billing: any[] = []
      h.adapter.on('external_billing', event => billing.push(event))
      const { summary, events, sessionIds } = await runTurn(h, await terminalFixture(h, 'STALE_FINAL', [], true))
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /current request failed/)
      assert.equal(summary?.assistantText, '')
      assert.equal(events.filter(e => e.kind === 'block' && e.block.kind === 'text').length, 0)
      assert.deepEqual(sessionIds, [])
      assert.equal(billing.length, 1)
      assert.equal(billing[0].status, 'error')
    } finally { await h.restore() }
  })
})

describe('Antigravity current launch event isolation', () => {
  test('old text and tools cannot wash a current error or add usage', async () => {
    const h = await harness({ resumeSessionId: '4187c78c-e96d-4840-8c1c-3de86f92ddd9' })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const conversation_id = '4187c78c-e96d-4840-8c1c-3de86f92ddd9'
      const file = path.join(h.dir, 'old-step-pollution.ndjson')
      const steps = [
        { step_index: 10, step_type: 'user_input' },
        { step_index: 11, step_type: 'error_message', error: { message: 'CURRENT_FAILURE' } },
        { step_index: 2, step_type: 'agent_response', text_delta: 'OLD_REPLY', usage: { input_tokens: 100, output_tokens: 50 } },
        { step_index: 3, step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'old command' } }, output: 'OLD_TOOL' },
      ]
      await writeFile(file, `${[
        { event: 'init', conversation_id },
        ...steps.map(s => ({ event: 'step_update', step_update: { conversation_id, state: 'DONE', ...s } })),
        { event: 'result', result: { conversation_id, status: 'SUCCESS', response: '' } },
      ].map(s => JSON.stringify(s)).join('\n')}\n`)
      const billing: any[] = []
      h.adapter.on('external_billing', e => billing.push(e))
      const { summary, events, sessionIds } = await runTurn(h, file)
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /CURRENT_FAILURE/)
      assert.equal(summary?.assistantText, '')
      assert.equal(summary?.tools.length, 0)
      assert.equal(summary?.usage.outputTokens, 0)
      assert.equal(events.filter(e => e.kind === 'block').length, 0)
      assert.deepEqual(sessionIds, [])
      assert.equal(billing.length, 1)
      assert.equal(billing[0].status, 'error')
    } finally { await h.restore() }
  })

  test('replayed DONE does not count the same step usage twice', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const original = (await readFile(path.join(FIXTURES, 'stream-text.ndjson'), 'utf8')).trim().split('\n')
      const result = original.pop()!
      const done = JSON.parse(original.at(-1)!)
      done.step_update.text_delta = ''
      const file = path.join(h.dir, 'done-replayed.ndjson')
      await writeFile(file, `${[...original, JSON.stringify(done), result].join('\n')}\n`)
      const { summary, events } = await runTurn(h, file)
      assert.equal(summary?.assistantText, 'Alpha Beta Gamma.\n')
      assert.equal(summary?.usage.inputTokens, 100)
      assert.equal(summary?.usage.outputTokens, 14)
      assert.equal(summary?.lastCallContextTokens, 100)
      assert.equal(events.filter(e => e.kind === 'usage').length, 1)
    } finally { await h.restore() }
  })
})

describe('Antigravity empty-result close barrier', () => {
  async function emptyFixture(h: Harness) {
    const id = '63f1f880-9ff7-459a-9585-a40781030fa3'
    const file = path.join(h.dir, 'empty-delayed.ndjson')
    await writeFile(file, `${[
      { event: 'init', conversation_id: id },
      { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: '' } },
    ].map(e => JSON.stringify(e)).join('\n')}\n`)
    return file
  }

  test('an empty SUCCESS waits for real close instead of failing at the result timer', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      _internals.setTimingTestHooks({ resultSettleMs: 30, staleErrorExitWaitMs: 2000 })
      process.env.FAKE_AGY_EXIT_DELAY_MS = '350'
      let deliveredAt = 0
      h.adapter.on('external_billing', () => { deliveredAt = Date.now() })
      const { summary } = await runTurn(h, await emptyFixture(h))
      assert.equal(summary?.isError, true, 'without verified native evidence still fails closed')
      assert.ok(deliveredAt - (await stat(h.capture)).mtimeMs >= 300, 'must not declare EMPTY_RUN before actual process close')
    } finally { _internals.setTimingTestHooks(null); await h.restore() }
  })

  test('user cancellation remains effective after an empty result while waiting for close', async () => {
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      _internals.setTimingTestHooks({ resultSettleMs: 30, staleErrorExitWaitMs: 2000 })
      process.env.FAKE_AGY_EXIT_DELAY_MS = '600'
      process.env.FAKE_AGY_FIXTURE = await emptyFixture(h)
      const events: EngineEvent[] = []
      const run = h.adapter.submitTurn({
        input: 'cancel pending delivery', requestId: 'd'.repeat(32),
        onEvent: e => events.push(e), sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
      })
      await run.submitted
      await waitForCliState(() => existsSync(h.capture), 'empty-result fixture capture')
      await new Promise(r => setTimeout(r, 100))
      assert.equal(h.adapter.interrupt('user'), true)
      const summary = await run.summary
      await h.adapter.waitForOutputDrain()
      assert.equal(summary?.stopReason, 'interrupted')
      assert.equal(summary?.assistantText, '')
      assert.equal(events.filter(e => e.kind === 'final').length, 1)
    } finally { _internals.setTimingTestHooks(null); await h.adapter.shutdown(); await h.restore() }
  })
})

describe('Antigravity verified recovery lifecycle', () => {
  const id = '63f1f880-9ff7-459a-9585-a40781030fa3'
  async function writeResult(h: Harness, result: Record<string, unknown> = {}) {
    const file = path.join(h.dir, 'native-result.ndjson')
    await writeFile(file, `${[
      { event: 'init', conversation_id: id },
      { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: '', ...result } },
      { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: '' } },
    ].map(e => JSON.stringify(e)).join('\n')}\n`)
    return file
  }
  const recovered = { ok: true as const, text: 'VERIFIED_NATIVE_ANSWER', stepIndex: 3, hash: 'a'.repeat(64) }

  test('recovery waits for close and settles duplicate terminal events once', async () => {
    let calls = 0
    let recoveryAt = 0
    const h = await harness({}, { nativeTrajectory: {
      prepare: prepareAntigravityNativeTrajectory,
      recover: async () => { calls++; recoveryAt = Date.now(); return recovered },
    } })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      _internals.setTimingTestHooks({ resultSettleMs: 30, staleErrorExitWaitMs: 2000 })
      process.env.FAKE_AGY_EXIT_DELAY_MS = '350'
      let spawns = 0
      const billing: any[] = []
      h.adapter.on('spawn', () => { spawns++ })
      h.adapter.on('external_billing', e => billing.push(e))
      const { summary, events } = await runTurn(h, await writeResult(h))
      assert.equal(summary?.assistantText, recovered.text)
      assert.equal(summary?.isError, false)
      assert.ok(recoveryAt - (await stat(h.capture)).mtimeMs >= 300)
      assert.equal(calls, 1)
      assert.equal(spawns, 1)
      assert.equal(events.filter(e => e.kind === 'final').length, 1)
      assert.equal(billing.length, 1)
      assert.equal(billing[0].status, 'success')
    } finally { _internals.setTimingTestHooks(null); await h.restore() }
  })

  for (const retiredBy of ['cancel', 'end'] as const) {
    test(`${retiredBy} during asynchronous native recovery cannot deliver late text`, async () => {
      let entered!: () => void
      let release!: () => void
      const started = new Promise<void>(r => { entered = r })
      const gate = new Promise<void>(r => { release = r })
      const h = await harness({}, { nativeTrajectory: {
        prepare: prepareAntigravityNativeTrajectory,
        recover: async () => { entered(); await gate; return recovered },
      } })
      try {
        h.adapter.setAntigravityRoute(ROUTE)
        process.env.FAKE_AGY_WRITE_SUMMARY_PB = `retired-${retiredBy}`
        process.env.FAKE_AGY_FIXTURE = await writeResult(h)
        const events: EngineEvent[] = []
        const billing: any[] = []
        h.adapter.on('external_billing', e => billing.push(e))
        const run = h.adapter.submitTurn({
          input: 'retire during recovery', requestId: 'e'.repeat(32),
          onEvent: e => events.push(e), sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
        })
        await run.submitted
        await started
        if (retiredBy === 'cancel') assert.equal(h.adapter.interrupt('user'), true)
        else run.end()
        release()
        const summary = await run.summary
        await h.adapter.waitForOutputDrain()
        assert.equal(summary?.assistantText ?? '', '')
        assert.equal(events.filter(e => e.kind === 'block').length, 0)
        const stablePb = path.join(h.dir, 'openclaude-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'jetbox_summaries_proto.pb')
        assert.equal(existsSync(stablePb), false, `${retiredBy} during recovery must not persist summary cache`)
        if (retiredBy === 'cancel') {
          assert.equal(summary?.stopReason, 'interrupted')
          assert.equal(billing.length, 1)
          assert.equal(billing[0].terminalCode, 'USER_CANCELLED')
        } else {
          assert.equal(summary, null)
          assert.equal(billing.length, 0)
        }
      } finally { Reflect.deleteProperty(process.env, 'FAKE_AGY_WRITE_SUMMARY_PB'); release(); await h.adapter.shutdown(); await h.restore() }
    })
  }

  for (const failure of ['nonzero-exit', 'canceled-result', 'soft-denied', 'mismatched-result'] as const) {
    test(`${failure} never consults native recovery`, async () => {
      let calls = 0
      const h = await harness({}, { nativeTrajectory: {
        prepare: prepareAntigravityNativeTrajectory,
        recover: async () => { calls++; return recovered },
      } })
      try {
        h.adapter.setAntigravityRoute(ROUTE)
        if (failure === 'nonzero-exit') process.env.FAKE_AGY_EXIT_CODE = '3'
        const result = failure === 'canceled-result' ? { status: 'CANCELED' }
          : failure === 'soft-denied' ? { denied_actions: ['write'] }
          : failure === 'mismatched-result' ? { conversation_id: '4187c78c-e96d-4840-8c1c-3de86f92ddd9' } : {}
        const { summary, sessionIds } = await runTurn(h, await writeResult(h, result))
        assert.equal(summary?.isError, true)
        assert.equal(calls, 0)
        assert.equal(summary?.assistantText, '')
        assert.deepEqual(sessionIds, [])
      } finally { await h.restore() }
    })
  }

  test('spawn-time DB watermark rejects a replayed first USER_INPUT and its old answer', async () => {
    const h = await harness({ resumeSessionId: id })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const db = new Database(await seedNativeBaseline(h.dir, id))
      db.prepare('INSERT INTO steps (idx) VALUES (?)').run(9)
      db.close()
      const file = path.join(h.dir, 'replayed-first-user.ndjson')
      await writeFile(file, `${[
        { event: 'init', conversation_id: id },
        ...[
          { step_index: 0, step_type: 'user_input' },
          { step_index: 1, step_type: 'agent_response', text_delta: 'OLD_ANSWER' },
          { step_index: 10, step_type: 'user_input' },
          { step_index: 11, step_type: 'error_message', error: { message: 'CURRENT_FAILURE' } },
          { step_index: 2, step_type: 'agent_response', text_delta: 'OLD_ANSWER' },
        ].map(step => ({ event: 'step_update', step_update: { conversation_id: id, state: 'DONE', ...step } })),
        { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: '' } },
      ].map(e => JSON.stringify(e)).join('\n')}\n`)
      const { summary } = await runTurn(h, file)
      assert.equal(summary?.isError, true)
      assert.match(summary?.errorDetail ?? '', /CURRENT_FAILURE/)
      assert.equal(summary?.assistantText, '')
    } finally { await h.restore() }
  })

  test('missing resume DB uses attributed stdout without native recovery', async () => {
    const h = await harness({ resumeSessionId: id })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      assert.equal(h.adapter.needsRestartForConfigChange({
        effortChanged: true, modelChanged: false, toolsetsChanged: false,
      }), false)
      await rm(await seedNativeBaseline(h.dir, id))
      const file = path.join(h.dir, 'stdout-only.ndjson')
      await writeFile(file, (await readFile(path.join(FIXTURES, 'resume.ndjson'), 'utf8'))
        .replaceAll('4187c78c-e96d-4840-8c1c-3de86f92ddd9', id))
      const { summary } = await runTurn(h, file, { skipBaseline: true })
      assert.equal(summary?.isError, false)
      assert.match(summary?.assistantText ?? '', /hi-from-tool/)
    } finally { await h.restore() }
  })
})

describe('Antigravity unindexed resumed errors', () => {
  for (const index of [null, -1, 11]) {
    test(`${index === null ? 'unindexed' : index < 0 ? 'invalid-index' : 'indexed'} error after the current input cannot become a billable terminal-only success`, async () => {
      const id = '63f1f880-9ff7-459a-9585-a40781030fa3'
      const h = await harness({ resumeSessionId: id })
      try {
        h.adapter.setAntigravityRoute(ROUTE)
        const file = path.join(h.dir, 'current-error.ndjson')
        await writeFile(file, `${[
          { event: 'init', conversation_id: id },
          { event: 'step_update', step_update: { conversation_id: id, step_type: 'user_input', step_index: 10, state: 'DONE' } },
          { event: 'step_update', step_update: { conversation_id: id, step_type: 'error_message', state: 'ERROR',
            ...(index === null ? {} : { step_index: index }), error: { message: 'CURRENT_UNINDEXED_FAILURE' } } },
          { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'DO_NOT_DELIVER' } },
        ].map(e => JSON.stringify(e)).join('\n')}\n`)
        const billing: any[] = []
        h.adapter.on('external_billing', e => billing.push(e))
        const { summary, events, sessionIds } = await runTurn(h, file)
        assert.equal(summary?.isError, true)
        assert.match(summary?.errorDetail ?? '', /CURRENT_UNINDEXED_FAILURE/)
        assert.equal(summary?.assistantText, '')
        assert.deepEqual(sessionIds, [])
        assert.equal(events.filter(e => e.kind === 'block').length, 0)
        assert.equal(billing.length, 1)
        assert.equal(billing[0].status, 'error')
      } finally { await h.restore() }
    })
  }
})


describe('Antigravity route lifetime heartbeat', () => {
  test('INC-20261112-AGY-ROUTE-LIFETIME: live silent tool renews exact route and Stop ends heartbeat', async () => {
    const h = await harness()
    let calls = 0
    let active = 0
    let maximum = 0
    _internals.setTimingTestHooks({ keepaliveMs: 10, routeRenewMs: 15,
      renewRoute: async (token) => {
        assert.equal(token, TOKEN)
        calls += 1; active += 1; maximum = Math.max(maximum, active)
        await new Promise((resolve) => setTimeout(resolve, 40))
        active -= 1
        throw new Error('temporary control-plane outage')
      } })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const live = await controlledTurn(h, 'silent-route-lease')
      await live.push(fileStep(30, 'ACTIVE', 'run_command'))
      await waitForCliState(() => calls >= 2, 'two renewals during a silent tool')
      assert.ok(calls >= 2, 'actual adapter heartbeat runs without generation output')
      assert.equal(maximum, 1, 'no overlapping renewals')
      assert.ok(h.adapter.lastActivityAt > 0, 'renewal outage keeps activity alive')
      h.adapter.interrupt('user')
      const stoppedAt = calls
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(calls, stoppedAt, 'Stop suppresses future renewals before process exit')
      await h.adapter.shutdown()
      await live.run.summary
    } finally { await h.adapter.shutdown(); await h.restore(); _internals.setTimingTestHooks(null) }
  })
})

describe('Antigravity resumed platform context deduplication (OCV5-781)', () => {
  const convId = '9c2f4187-e96d-4840-8c1c-3de86f92aa01'
  const sqliteModulePath = fileURLToPath(new URL('../../../../node_modules/better-sqlite3', import.meta.url))

  async function installStatefulCli(h: Harness): Promise<string> {
    const cli = path.join(h.dir, 'stateful-agy.cjs')
    await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const Database = require(${JSON.stringify(sqliteModulePath)})
const convId = ${JSON.stringify(convId)}
let input = ''
let handled = false
function handle() {
  if (handled) return
  handled = true
  fs.writeFileSync(process.env.FAKE_AGY_CAPTURE, JSON.stringify({
    argv: process.argv.slice(2),
    stdin: input,
  }))
  const code = Number(process.env.FAKE_AGY_EXIT_CODE || 0)
  const convDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations')
  fs.mkdirSync(convDir, { recursive: true })
  const dbPath = path.join(convDir, convId + '.db')
  const db = new Database(dbPath)
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
  const maxRow = db.prepare('SELECT MAX(idx) AS m FROM steps').get()
  const base = typeof maxRow?.m === 'number' ? maxRow.m : -1
  if (code !== 0) {
    db.close()
    process.stderr.write('error: simulated cli failure\\n')
    process.exit(code)
  }
  db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 14, 3, ?)').run(base + 1, Buffer.from(input, 'utf8'))
  db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, 15, 3, ?)').run(base + 2, Buffer.from('ok', 'utf8'))
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n')
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: base + 1, step_type: 'user_input', state: 'DONE' },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: base + 2,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: 'ack-' + (base + 2),
      usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: base >= 0 ? 500 : 0 },
    },
  }) + '\\n')
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: { conversation_id: convId, status: 'SUCCESS', response: 'ack-' + (base + 2), num_turns: 1 },
  }) + '\\n')
  db.close()
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  input += chunk
  if (input.includes('\\n')) handle()
})
process.stdin.on('end', () => process.exit(Number(process.env.FAKE_AGY_EXIT_CODE || 0)))
`)
    await chmod(cli, 0o755)
    process.env.OC_ANTIGRAVITY_CLI_BIN = cli
    return cli
  }

  test('elides repeated platform context across adapter restarts, preserves goal, and self-heals after CLI 253k compaction', async () => {
    const personaFile = `PERSONA_UNIQUE_SENTINEL_${'X'.repeat(4096)}`
    const h = await harness()
    try {
      const personaPath = path.join(h.dir, 'persona.md')
      await writeFile(personaPath, personaFile, 'utf8')
      await installStatefulCli(h)

      const makeAdapter = (resumeSessionId?: string) => {
        const a = new AntigravityAdapter({
          sessionKey: 'agent:main:webchat:dm:ocv5-781-test',
          agentId: 'main',
          agentBaseDir: h.dir,
          persona: personaPath,
          config: config(),
          model: 'antigravity-gemini-4-carbon',
          effortLevel: 'medium',
          ...(resumeSessionId ? { resumeSessionId } : {}),
        } as EngineCreateOpts)
        a.on('error', () => {})
        a.setAntigravityRoute(ROUTE)
        return a
      }

      const submit = async (adapter: AntigravityAdapter, text: string) => {
        const run = adapter.submitTurn({
          input: text,
          requestId: 'f'.repeat(32),
          onEvent: () => {},
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })
        const detached = run.summary.then(() => { run.end() })
        await run.submitted.catch(() => {})
        const summary = await run.summary
        await detached
        await adapter.waitForOutputDrain()
        const cap = JSON.parse(await readFile(h.capture, 'utf8')) as { argv: string[]; stdin: string }
        const content = JSON.parse(cap.stdin.trim()).message.content as string
        return { summary, argv: cap.argv, content }
      }

      // Turn 1 (fresh conversation): full Platform Context + persona injected; durable state written on clean exit.
      const adapter1 = makeAdapter()
      const t1 = await submit(adapter1, 'first question')
      assert.equal(t1.summary?.isError, false)
      assert.equal(t1.argv.includes('--conversation'), false)
      assert.match(t1.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
      assert.ok(t1.content.includes(personaFile), 'turn 1 must inject full persona/platform context')
      assert.match(t1.content, /first question$/)

      // Turn 2 (new adapter instance simulating runner/container restart + effort change Medium -> High + active goal):
      // native history already holds turn 1, so full Platform Context is elided while goal and user input remain intact.
      const adapter2 = makeAdapter(convId)
      adapter2.setEffortLevel('high')
      await adapter2.setGoalState({
        status: 'active',
        objective: 'keep cache hit above 95%',
        tokenBudget: null,
        tokensUsed: 0,
        creditBudget: null,
        creditsUsed: 0,
        timeUsedSeconds: 0,
      } as any)
      const t2 = await submit(adapter2, 'second question')
      assert.equal(t2.summary?.isError, false)
      assert.deepEqual(t2.argv.slice(-2), ['--conversation', convId])
      assert.ok(t2.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE), 'resumed turn uses compact preamble')
      assert.equal(t2.content.includes('# OpenClaude Platform Context (Antigravity adapter)'), false)
      assert.equal(t2.content.includes(personaFile), false, 'resumed turn must not duplicate 4 KB+ persona/platform slots')
      assert.ok(t2.content.includes('keep cache hit above 95%'), 'active goal prompt must still be rendered on resumed turn')
      assert.match(t2.content, /second question$/)
      assert.ok(
        Buffer.byteLength(t2.content, 'utf8') < Buffer.byteLength(t1.content, 'utf8') - 4096,
        `expected >4 KB savings, got t1=${Buffer.byteLength(t1.content)} vs t2=${Buffer.byteLength(t2.content)}`,
      )

      // Simulate CLI ~253k auto-compaction (`step_type = 23`) in native SQLite:
      // Turn 3 must detect compaction since baseline -1, re-inject full context, and advance injectedAfterBaseline.
      const convDbPath = path.join(
        h.dir, 'openclaude-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'conversations', `${convId}.db`,
      )
      const db = new Database(convDbPath)
      db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (4, ?, 3, ?)').run(
        ANTIGRAVITY_COMPACTION_STEP_TYPE,
        Buffer.from('summary', 'utf8'),
      )
      db.close()

      const t3 = await submit(adapter2, 'after compaction')
      assert.equal(t3.summary?.isError, false)
      assert.match(t3.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
      assert.ok(t3.content.includes(personaFile), 'compacted history must trigger fresh full platform injection')

      // Turn 4 (after compaction recovery succeeded): elides again because no new step_type=23 occurred after idx 4.
      const t4 = await submit(adapter2, 'post-recovery follow-up')
      assert.equal(t4.summary?.isError, false)
      assert.ok(t4.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE))
      assert.equal(t4.content.includes(personaFile), false)
    } finally {
      await h.restore()
    }
  })

  test('re-injects when explicit prompt inputs change, never commits state on a failed turn, and respects runtime flag + clearSessionId', async () => {
    const h = await harness()
    try {
      const personaPath = path.join(h.dir, 'persona.md')
      await writeFile(personaPath, 'PERSONA_V1', 'utf8')
      await installStatefulCli(h)

      const adapter = new AntigravityAdapter({
        sessionKey: 'agent:main:webchat:dm:ocv5-781-gates',
        agentId: 'main',
        agentBaseDir: h.dir,
        persona: personaPath,
        config: config(),
        model: 'antigravity-gemini-4-carbon',
        effortLevel: 'high',
      } as EngineCreateOpts)
      adapter.on('error', () => {})
      adapter.setAntigravityRoute(ROUTE)

      const submit = async (text: string) => {
        const run = adapter.submitTurn({
          input: text,
          requestId: 'a'.repeat(32),
          onEvent: () => {},
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })
        const detached = run.summary.then(() => { run.end() })
        await run.submitted.catch(() => {})
        const summary = await run.summary
        await detached
        await adapter.waitForOutputDrain()
        const cap = JSON.parse(await readFile(h.capture, 'utf8')) as { stdin: string }
        return { summary, content: JSON.parse(cap.stdin.trim()).message.content as string }
      }

      // 1. Fresh turn commits V1 state; turn 2 elides.
      assert.equal((await submit('t1')).summary?.isError, false)
      const t2 = await submit('t2')
      assert.equal(t2.summary?.isError, false)
      assert.ok(t2.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE))

      // 2. Persona changes to V2, but the next turn fails (exit 1): V2 is sent, yet state must NOT commit V2.
      await writeFile(personaPath, 'PERSONA_V2_UPDATED', 'utf8')
      process.env.FAKE_AGY_EXIT_CODE = '1'
      const failedV2 = await submit('t3-fail')
      assert.equal(failedV2.summary?.isError, true)
      assert.ok(failedV2.content.includes('PERSONA_V2_UPDATED'))
      process.env.FAKE_AGY_EXIT_CODE = '0'

      // 3. Retry with V2 still sees uncommitted V2 vs committed V1 -> sends full V2, then commits V2 so the next turn elides.
      const retryV2 = await submit('t3-retry')
      assert.equal(retryV2.summary?.isError, false)
      assert.ok(retryV2.content.includes('PERSONA_V2_UPDATED'), 'failed turn must not mark V2 as already committed')
      const afterV2 = await submit('t4-elide')
      assert.ok(afterV2.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE))

      // 4. Runtime flag file `off` forces full injection immediately without restart; removing it restores elision.
      const flagDir = path.join(h.dir, 'openclaude-home', 'runtime-flags')
      await mkdir(flagDir, { recursive: true })
      await writeFile(path.join(flagDir, 'antigravity-dedup-context'), 'off\n', 'utf8')
      const flagOff = await submit('t5-flag-off')
      assert.match(flagOff.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
      await writeFile(path.join(flagDir, 'antigravity-dedup-context'), 'on\n', 'utf8')
      const flagOn = await submit('t6-flag-on')
      assert.ok(flagOn.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE))

      // 5. clearSessionId wipes durable prompt state so a reset conversation starts fresh.
      const agyRoot = path.join(h.dir, 'openclaude-home', 'antigravity-cli')
      assert.notEqual(readAntigravityPromptState(agyRoot, 'agent:main:webchat:dm:ocv5-781-gates'), null)
      adapter.clearSessionId()
      assert.equal(readAntigravityPromptState(agyRoot, 'agent:main:webchat:dm:ocv5-781-gates'), null)

      // 6. State-dir write failure (e.g. prompt-state obstructed by regular file -> ENOTDIR on mkdirSync)
      // must NEVER abort closeTurn cleanup, hang waitForOutputDrain, or retain active turn lock.
      await rm(path.join(agyRoot, 'prompt-state'), { recursive: true, force: true })
      await writeFile(path.join(agyRoot, 'prompt-state'), 'not-a-directory', 'utf8')
      const obstructed = await submit('t7-obstructed-state-dir')
      assert.equal(obstructed.summary?.isError, false)
      assert.equal(adapter.isRunning, false, 'active turn lock must be released even when prompt-state write fails')
      assert.deepEqual(await readdir(path.join(agyRoot, 'launch')), [], 'launch HOME must still be cleaned up')
      const nextAfterObstructed = await submit('t8-still-runnable')
      assert.equal(nextAfterObstructed.summary?.isError, false)
      assert.match(nextAfterObstructed.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
    } finally {
      await h.restore()
    }
  })

  test('elides repeated platform context on resumable readOnly turns, isolates readOnly vs rw inputsKey, and skips hermeticNoTools (OCV5-1125)', async () => {
    const personaFile = `RO_PERSONA_SENTINEL_${'R'.repeat(4096)}`
    const h = await harness()
    try {
      const personaPath = path.join(h.dir, 'persona-ro.md')
      await writeFile(personaPath, personaFile, 'utf8')
      await installStatefulCli(h)

      const sessionKey = 'agent:main:delegate:rt-ocv5-1125-architect'
      const agyRoot = path.join(h.dir, 'openclaude-home', 'antigravity-cli')

      const makeAdapter = (opts?: { resumeSessionId?: string; hermeticNoTools?: boolean; sessionKey?: string }) => {
        const a = new AntigravityAdapter({
          sessionKey: opts?.sessionKey ?? sessionKey,
          agentId: 'main',
          agentBaseDir: h.dir,
          persona: personaPath,
          config: config(),
          model: 'antigravity-gemini-4-neon',
          effortLevel: 'medium',
          ...(opts?.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
          ...(opts?.hermeticNoTools ? { hermeticNoTools: true } : {}),
        } as EngineCreateOpts)
        a.on('error', () => {})
        a.setAntigravityRoute(ROUTE)
        return a
      }

      const submit = async (adapter: AntigravityAdapter, text: string, readOnly: boolean) => {
        const run = adapter.submitTurn({
          input: text,
          requestId: 'd'.repeat(32),
          readOnly,
          onEvent: () => {},
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })
        const detached = run.summary.then(() => { run.end() })
        await run.submitted.catch(() => {})
        const summary = await run.summary
        await detached
        await adapter.waitForOutputDrain()
        const cap = JSON.parse(await readFile(h.capture, 'utf8')) as { argv: string[]; stdin: string }
        return { summary, argv: cap.argv, content: JSON.parse(cap.stdin.trim()).message.content as string }
      }

      // 1. Round 1 (readOnly: true, fresh): full platform context injected and prompt state persisted.
      const roAdapter = makeAdapter()
      const r1 = await submit(roAdapter, 'roundtable round 1', true)
      assert.equal(r1.summary?.isError, false)
      assert.match(r1.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
      assert.ok(r1.content.includes(personaFile))
      const roState = readAntigravityPromptState(agyRoot, sessionKey)
      assert.ok(roState, 'clean readOnly turn must persist prompt state for subsequent resumed rounds')

      // 2. Round 2 (readOnly: true, resumed): hits elision and skips ~4KB+ persona/platform envelope.
      const r2 = await submit(roAdapter, 'roundtable round 2', true)
      assert.equal(r2.summary?.isError, false)
      assert.ok(r2.argv.includes('--conversation'))
      assert.ok(r2.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE), 'resumed readOnly turn must elide repeated platform context')
      assert.equal(r2.content.includes(personaFile), false)
      assert.match(r2.content, /roundtable round 2$/)

      // 3. Switching same session to readOnly: false MUST produce a different inputsKey and re-inject full context.
      const rwTurn = await submit(roAdapter, 'switch to rw turn', false)
      assert.equal(rwTurn.summary?.isError, false)
      assert.match(rwTurn.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
      assert.ok(rwTurn.content.includes(personaFile), 'rw turn must not reuse readOnly prompt state')
      const rwState = readAntigravityPromptState(agyRoot, sessionKey)
      assert.ok(rwState)
      assert.notEqual(rwState.inputsKey, roState.inputsKey, 'readOnly and rw inputsKey must be distinct')

      // 4. Subsequent rw turn elides cleanly under the rw inputsKey.
      const rwTurn2 = await submit(roAdapter, 'second rw turn', false)
      assert.equal(rwTurn2.summary?.isError, false)
      assert.ok(rwTurn2.content.startsWith(ANTIGRAVITY_RESUMED_PREAMBLE))

      // 5. hermeticNoTools turns must NEVER persist prompt state or elide.
      const hermeticKey = 'agent:main:delegate:rt-ocv5-1125-hermetic'
      const hermeticAdapter = makeAdapter({ sessionKey: hermeticKey, hermeticNoTools: true })
      const h1 = await submit(hermeticAdapter, 'hermetic 1', true)
      assert.equal(h1.summary?.isError, false)
      assert.equal(readAntigravityPromptState(agyRoot, hermeticKey), null)
      const h2 = await submit(hermeticAdapter, 'hermetic 2', true)
      assert.equal(h2.summary?.isError, false)
      assert.match(h2.content, /^# OpenClaude Platform Context \(Antigravity adapter\)/)
      assert.equal(readAntigravityPromptState(agyRoot, hermeticKey), null)
    } finally {
      await h.restore()
    }
  })
})

describe('Antigravity prompt state hardening (OCV5-781 audit)', () => {
  test('state persistence failure is swallowed so turn teardown can finish', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-state-'))
    try {
      const blocker = path.join(dir, 'not-a-dir')
      await writeFile(blocker, 'x', 'utf8')
      assert.doesNotThrow(() => writeAntigravityPromptState(blocker, {
        v: 1,
        sessionKey: 'agent:main:webchat:dm:state-fail',
        conversationId: '9c2f4187-e96d-4840-8c1c-3de86f92aa01',
        inputsKey: 'a'.repeat(64),
        injectedAfterBaseline: 1,
        updatedAt: Date.now(),
      }))
      assert.equal(readAntigravityPromptState(blocker, 'agent:main:webchat:dm:state-fail'), null)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('inputsKey changes when memory rules change but not when only the memory index churns', () => {
    const base = {
      agentId: 'main',
      cwd: '/w',
      cwdSource: 'default',
      availableMcpTools: ['a'],
      applied: [
        { name: 'MEMORY', bytes: 10, sha256: '1'.repeat(64) },
        { name: 'TOOLS', bytes: 10, sha256: '2'.repeat(64) },
      ],
      memoryInstructionsFingerprint: 'rules-v1',
    }
    const k1 = buildAntigravityPromptInputsKey(base)
    const indexChurn = buildAntigravityPromptInputsKey({
      ...base,
      applied: [{ name: 'MEMORY', bytes: 99, sha256: '9'.repeat(64) }, base.applied[1]],
    })
    assert.equal(indexChurn, k1)
    assert.notEqual(buildAntigravityPromptInputsKey({ ...base, memoryInstructionsFingerprint: 'rules-v2' }), k1)
  })

  test('W3 hot-path: caches conversations/<uuid>.db inspection by (mtimeMs, size) and invalidates on DB mutation', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-cache-'))
    try {
      const openClaudeHome = path.join(dir, 'home')
      const agyRoot = path.join(dir, 'agy')
      const convDir = path.join(dir, 'conversations')
      await mkdir(openClaudeHome, { recursive: true })
      await mkdir(agyRoot, { recursive: true })
      await mkdir(convDir, { recursive: true })

      const convId = '9c2f4187-e96d-4840-8c1c-3de86f92aa99'
      const sessionKey = 'agent:main:webchat:dm:cache-test'
      const inputsKey = 'b'.repeat(64)
      const dbPath = path.join(convDir, `${convId}.db`)

      const db = new Database(dbPath)
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER)')
      db.prepare('INSERT INTO steps (idx, step_type) VALUES (?, ?)').run(0, 1)
      db.prepare('INSERT INTO steps (idx, step_type) VALUES (?, ?)').run(1, 2)
      db.close()

      writeAntigravityPromptState(agyRoot, {
        v: 1,
        sessionKey,
        conversationId: convId,
        inputsKey,
        injectedAfterBaseline: 0,
        updatedAt: Date.now(),
      })

      resetAntigravityConversationInspectCache()
      const decisionArgs = {
        openClaudeHome,
        antigravityRootDir: agyRoot,
        conversationsDir: convDir,
        sessionKey,
        requestedConversationId: convId,
        inputsKey,
        env: {},
      }

      // First check opens SQLite once; repeated checks on unchanged DB hit cache without reopening SQLite
      assert.deepEqual(decideAntigravityPromptElision(decisionArgs), { elide: true, reason: 'elided' })
      assert.equal(getAntigravityConversationDbScanCount(), 1)
      assert.deepEqual(decideAntigravityPromptElision(decisionArgs), { elide: true, reason: 'elided' })
      assert.deepEqual(decideAntigravityPromptElision(decisionArgs), { elide: true, reason: 'elided' })
      assert.equal(getAntigravityConversationDbScanCount(), 1, 'unchanged DB must hit cache and skip SQLite scan')

      // Mutate DB (insert compaction step + bump mtime/size) -> cache invalidates and detects compaction immediately
      const db2 = new Database(dbPath)
      db2.prepare('INSERT INTO steps (idx, step_type) VALUES (?, ?)').run(2, ANTIGRAVITY_COMPACTION_STEP_TYPE)
      db2.close()
      const { utimesSync } = await import('node:fs')
      const futureSec = (Date.now() + 5_000) / 1000
      utimesSync(dbPath, futureSec, futureSec)

      assert.deepEqual(decideAntigravityPromptElision(decisionArgs), {
        elide: false,
        reason: 'compacted_since_injection',
      })
      assert.equal(getAntigravityConversationDbScanCount(), 2, 'mutated DB must invalidate cache and re-scan SQLite')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('slotHashes diff tracks exact changedSlots and falls back to legacy_untracked for legacy state files (OCV5-885)', async () => {
    const {
      buildAntigravityPromptInputsKey,
      buildAntigravitySlotHashes,
      decideAntigravityPromptElision,
      writeAntigravityPromptState,
    } = await import('../engine/antigravityPromptState.js')
    const {
      buildResumedEnvelopeInputsKey,
      buildResumedEnvelopeSlotHashes,
      decideResumedEnvelopeElision,
      writeResumedEnvelopeState,
    } = await import('../engine/resumedEnvelopeDedup.js')
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-slothash-'))
    try {
      const agyRoot = path.join(dir, 'antigravity')
      const convDir = path.join(agyRoot, 'conversations')
      await mkdir(convDir, { recursive: true })
      const convId = '22222222-3333-4444-8555-666666666666'
      const sessionKey = 'agent:main:webchat:dm:slot-diff'

      const baseArgs = {
        agentId: 'main',
        cwd: '/work',
        cwdSource: 'agent_home',
        availableMcpTools: ['tool_a'],
        applied: [
          { name: 'SOUL', bytes: 10, sha256: '1'.repeat(64) },
          { name: 'TOOLS', bytes: 20, sha256: '2'.repeat(64) },
        ],
      }
      const key1 = buildAntigravityPromptInputsKey(baseArgs)
      const hashes1 = buildAntigravitySlotHashes(baseArgs)

      // 1. Legacy state file WITHOUT slotHashes -> inputs_changed returns ['legacy_untracked']
      writeAntigravityPromptState(agyRoot, {
        v: 1,
        sessionKey,
        conversationId: convId,
        inputsKey: key1,
        injectedAfterBaseline: 0,
        updatedAt: Date.now(),
      })
      const changedArgs = {
        ...baseArgs,
        applied: [
          { name: 'SOUL', bytes: 10, sha256: '1'.repeat(64) },
          { name: 'TOOLS', bytes: 25, sha256: '3'.repeat(64) },
          { name: 'PROJECT', bytes: 15, sha256: '4'.repeat(64) },
        ],
      }
      const key2 = buildAntigravityPromptInputsKey(changedArgs)
      const hashes2 = buildAntigravitySlotHashes(changedArgs)
      assert.deepEqual(
        decideAntigravityPromptElision({
          openClaudeHome: dir,
          antigravityRootDir: agyRoot,
          conversationsDir: convDir,
          sessionKey,
          requestedConversationId: convId,
          inputsKey: key2,
          slotHashes: hashes2,
          env: {},
        }),
        { elide: false, reason: 'inputs_changed', changedSlots: ['legacy_untracked'] },
      )

      // 2. State file WITH slotHashes -> exact added/modified slot names
      writeAntigravityPromptState(agyRoot, {
        v: 1,
        sessionKey,
        conversationId: convId,
        inputsKey: key1,
        slotHashes: hashes1,
        injectedAfterBaseline: 0,
        updatedAt: Date.now(),
      })
      assert.deepEqual(
        decideAntigravityPromptElision({
          openClaudeHome: dir,
          antigravityRootDir: agyRoot,
          conversationsDir: convDir,
          sessionKey,
          requestedConversationId: convId,
          inputsKey: key2,
          slotHashes: hashes2,
          env: {},
        }),
        { elide: false, reason: 'inputs_changed', changedSlots: ['PROJECT', 'TOOLS'] },
      )

      // 3. Same backward-compatible + exact diff contract in resumedEnvelopeDedup
      const envArgs1 = {
        engine: 'cursor' as const,
        preamble: 'p',
        agentId: 'main',
        cwd: '/work',
        availableMcpTools: ['a'],
        applied: [
          { name: 'SOUL', bytes: 10, sha256: 'a'.repeat(64) },
          { name: 'USER', bytes: 10, sha256: 'b'.repeat(64) },
        ],
      }
      const envArgs2 = {
        ...envArgs1,
        applied: [
          { name: 'SOUL', bytes: 10, sha256: 'c'.repeat(64) },
        ],
      }
      const envKey1 = buildResumedEnvelopeInputsKey(envArgs1)
      const envKey2 = buildResumedEnvelopeInputsKey(envArgs2)
      const envHashes1 = buildResumedEnvelopeSlotHashes(envArgs1)
      const envHashes2 = buildResumedEnvelopeSlotHashes(envArgs2)
      writeResumedEnvelopeState(dir, {
        v: 1,
        engine: 'cursor',
        sessionKey,
        resumeId: 'res-1',
        inputsKey: envKey1,
        updatedAt: Date.now(),
      })
      assert.deepEqual(
        decideResumedEnvelopeElision({
          openClaudeHome: dir,
          engine: 'cursor',
          sessionKey,
          requestedResumeId: 'res-1',
          inputsKey: envKey2,
          slotHashes: envHashes2,
          env: {},
        }),
        { elide: false, reason: 'inputs_changed', changedSlots: ['legacy_untracked'] },
      )
      writeResumedEnvelopeState(dir, {
        v: 1,
        engine: 'cursor',
        sessionKey,
        resumeId: 'res-1',
        inputsKey: envKey1,
        slotHashes: envHashes1,
        updatedAt: Date.now(),
      })
      assert.deepEqual(
        decideResumedEnvelopeElision({
          openClaudeHome: dir,
          engine: 'cursor',
          sessionKey,
          requestedResumeId: 'res-1',
          inputsKey: envKey2,
          slotHashes: envHashes2,
          env: {},
        }),
        { elide: false, reason: 'inputs_changed', changedSlots: ['SOUL', 'USER'] },
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('antigravityAdapter emits prompt_context_decision and context_compacted into context eval buffer (OCV5-885)', async () => {
    const {
      _peekPendingContextEvalEventsForTests,
      _resetContextEvalBufferForTests,
    } = await import('../v3ToolFailureReporter.js')
    _resetContextEvalBufferForTests()
    const h = await harness()
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      const hugeInput = `oversized-turn-payload-${'x'.repeat(ANTIGRAVITY_MAX_PROMPT_BYTES + 10_000)}`
      await runTurn(h, 'stream-text.ndjson', { input: hugeInput })
      const buffered = _peekPendingContextEvalEventsForTests()
      const decisionEv = buffered.find((e) => e.eventKind === 'prompt_context_decision')
      const compactEv = buffered.find((e) => e.eventKind === 'context_compacted')
      assert.ok(decisionEv, 'must record prompt_context_decision in context eval buffer')
      assert.equal(decisionEv!.decision, 'full_inject')
      assert.equal(decisionEv!.reason, 'fresh_conversation')
      assert.ok(compactEv, 'must record context_compacted when prepareBoundedPrompt compacts input')
      assert.equal(compactEv!.compactionScope, 'launch_prompt')
      assert.equal(compactEv!.compactionStrategy, 'file_reference')
      assert.ok((compactEv!.beforeBytes ?? 0) > (compactEv!.afterBytes ?? 0))
    } finally {
      _resetContextEvalBufferForTests()
      await h.restore()
    }
  })
})

describe('Antigravity pre-spawn interrupt (OCV5-788)', () => {
  test('user interrupt before CLI spawn retires the turn as USER_CANCELLED without spawning or crashing', async () => {
    let enteredPrepare!: () => void
    let releasePrepare!: () => void
    const prepareStarted = new Promise<void>((r) => { enteredPrepare = r })
    const prepareGate = new Promise<void>((r) => { releasePrepare = r })
    let gated = true
    const h = await harness({}, {
      nativeTrajectory: {
        prepare: async (opts) => {
          if (gated) {
            enteredPrepare()
            await prepareGate
          }
          return prepareAntigravityNativeTrajectory(opts)
        },
        recover: async () => ({ ok: false, reason: 'none' }),
      },
    })
    try {
      h.adapter.setAntigravityRoute(ROUTE)
      process.env.FAKE_AGY_FIXTURE = path.join(FIXTURES, 'stream-text.ndjson')
      let spawns = 0
      const events: EngineEvent[] = []
      const billing: Array<{ status: string; terminalCode?: string }> = []
      h.adapter.on('spawn', () => { spawns++ })
      h.adapter.on('external_billing', (e) => billing.push(e))

      const run = h.adapter.submitTurn({
        input: 'hello then stop immediately',
        requestId: 'f'.repeat(32),
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await prepareStarted
      assert.equal(h.adapter.interrupt('user'), true, 'pre-spawn interrupt must claim the preparing turn')
      assert.equal(h.adapter.interrupt('user'), false, 'second interrupt after retirement is a no-op')
      releasePrepare()
      await run.submitted
      const summary = await run.summary
      await h.adapter.waitForOutputDrain()

      assert.equal(spawns, 0, 'cancelled pre-spawn turn must never spawn paid antigravity CLI')
      assert.equal(existsSync(h.capture), false)
      assert.equal(summary?.stopReason, 'interrupted')
      assert.equal(billing.length, 1)
      assert.equal(billing[0]?.terminalCode, 'USER_CANCELLED')
      assert.equal(events.filter((e) => e.kind === 'final').length, 1)

      // Subsequent turn on the same adapter must proceed cleanly without mismatch or poison.
      gated = false
      const next = await runTurn(h, 'stream-text.ndjson')
      assert.equal(next.summary?.isError, false)
      assert.equal(spawns, 1)
    } finally {
      releasePrepare()
      await h.restore()
    }
  })

  test('OCV5-894: forwards resolved OPENCLAUDE_HOME, CLI context & skill-eval arm env to antigravity process while keeping gateway token file out of ambient env', async () => {
    const prevBaseline = process.env.OPENCLAUDE_BASELINE_SKILLS_DIR
    const prevOcHome = process.env.OPENCLAUDE_HOME
    process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = '/tmp/oc-baseline-skills-test'
    const h = await harness({
      projectId: '11111111-2222-4333-8444-555555555555',
      delegationDepth: 0,
      skillEvalExclude: 'excluded-skill',
      skillEvalDraft: { name: 'draft-skill', dir: '/tmp/oc-draft-dir' },
      config: { ...config(), gateway: { ...config().gateway, port: 18789, accessToken: 'tok-test' } },
    })
    try {
      // Unset parent OPENCLAUDE_HOME after harness setup to verify fallback parity with MCP paths.home!
      Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
      const expectedDefaultHome = paths.home
      h.adapter.setAntigravityRoute(ROUTE)
      const res = await runTurn(h, 'stream-text.ndjson')
      assert.equal(res.summary?.isError, false)
      const cap = JSON.parse(await readFile(h.capture, 'utf8')) as {
        env: Record<string, string | undefined>
        mcp: string
      }
      const mcpCfg = JSON.parse(cap.mcp) as { mcpServers?: Record<string, { env?: Record<string, string> }> }
      const mcpHome = mcpCfg.mcpServers?.['openclaude-memory']?.env?.OPENCLAUDE_HOME
      assert.equal(cap.env.OPENCLAUDE_SESSION_KEY, 'agent:main:webchat:dm:agy-test')
      assert.equal(cap.env.OPENCLAUDE_PROJECT_ID, '11111111-2222-4333-8444-555555555555')
      assert.equal(cap.env.OPENCLAUDE_BASELINE_SKILLS_DIR, '/tmp/oc-baseline-skills-test')
      assert.equal(cap.env.OPENCLAUDE_DELEGATION_DEPTH, '0')
      assert.equal(cap.env.OPENCLAUDE_SKILL_EVAL_EXCLUDE, 'excluded-skill')
      assert.equal(cap.env.OPENCLAUDE_SKILL_EVAL_DRAFT_NAME, 'draft-skill')
      assert.equal(cap.env.OPENCLAUDE_SKILL_EVAL_DRAFT_DIR, '/tmp/oc-draft-dir')
      assert.equal(cap.env.OPENCLAUDE_GATEWAY_TOKEN_FILE, undefined, 'gateway token file must remain confined to mcp_config.json')
      // Blocker 7: even when parent OPENCLAUDE_HOME is unset, CLI env gets exact same resolved platform root as MCP, NOT isolated launchHome
      assert.ok(cap.env.OPENCLAUDE_HOME && cap.env.OPENCLAUDE_HOME !== cap.env.HOME)
      assert.equal(cap.env.OPENCLAUDE_HOME, expectedDefaultHome)
      assert.equal(mcpHome, cap.env.OPENCLAUDE_HOME)
    } finally {
      if (prevOcHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
      else process.env.OPENCLAUDE_HOME = prevOcHome
      if (prevBaseline === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_BASELINE_SKILLS_DIR')
      else process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = prevBaseline
      await h.restore()
    }
  })

  test('OCV5-894 Blocker 1: AntigravityAdapter honors OC_MAX_CONCURRENT_LOCAL_SWARMS explicit cap end-to-end without over-granting', async () => {
    const prevCap = process.env.OC_MAX_CONCURRENT_LOCAL_SWARMS
    process.env.OC_MAX_CONCURRENT_LOCAL_SWARMS = '1'
    const h1 = await harness({ sessionKey: 'agent:main:webchat:dm:agy-cap-1' })
    const h2 = await harness({ sessionKey: 'agent:main:webchat:dm:agy-cap-2' })
    try {
      h1.adapter.setAntigravityRoute(ROUTE)
      h2.adapter.setAntigravityRoute(ROUTE)
      process.env.FAKE_AGY_FIXTURE = path.join(FIXTURES, 'stream-text.ndjson')
      process.env.FAKE_AGY_EXIT_DELAY_MS = '250'
      const statuses2: string[] = []
      const t1 = h1.adapter.submitTurn({
        input: 'swarm 1',
        requestId: '1'.repeat(32),
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
        antigravitySwarmCompaction: {
          isAntigravityTurn: true,
          isRemoteAntigravity: false,
          swarmMode: true,
          rawUserText: 'swarm 1',
          appliedMode: 'on_full',
        },
      })
      await t1.submitted
      const t2 = h2.adapter.submitTurn({
        input: 'swarm 2',
        requestId: '2'.repeat(32),
        onEvent: (ev) => {
          if (ev.kind === 'turn_status' && ev.status && typeof ev.status === 'object' && 'detail' in ev.status && ev.status.detail) {
            statuses2.push(ev.status.detail)
          }
        },
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
        antigravitySwarmCompaction: {
          isAntigravityTurn: true,
          isRemoteAntigravity: false,
          swarmMode: true,
          rawUserText: 'swarm 2',
          appliedMode: 'on_full',
        },
      })
      await Promise.all([t1.summary, t2.summary])
      await Promise.all([h1.adapter.waitForOutputDrain(), h2.adapter.waitForOutputDrain()])
      assert.ok(
        statuses2.some((s) => s.includes('运行中 1/1') && s.includes('排队 #1')),
        `expected second local swarm turn to queue under OC_MAX_CONCURRENT_LOCAL_SWARMS=1, got: ${JSON.stringify(statuses2)}`,
      )
    } finally {
      Reflect.deleteProperty(process.env, 'FAKE_AGY_EXIT_DELAY_MS')
      if (prevCap === undefined) Reflect.deleteProperty(process.env, 'OC_MAX_CONCURRENT_LOCAL_SWARMS')
      else process.env.OC_MAX_CONCURRENT_LOCAL_SWARMS = prevCap
      await h1.restore()
      await h2.restore()
    }
  })
})
