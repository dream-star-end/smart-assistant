/**
 * Comprehensive unit & integration tests for OCV5-1133 Antigravity engine acceleration:
 * - Wave 2: composePlatformContent cache hit + invalidation (skills/memory/model/mode/workspace/toolsets)
 *   + Trajectory baseline cache hit, incremental PK advancement, and DB replacement invalidation.
 * - Wave 3: Persistent interactive CLI process / Warm CLI pool (multi-turn reuse without respawn,
 *   MCP handshake reuse, per-turn CLOUD_CODE_URL loopback route switching & oauth credential update,
 *   config/model/session change rebuild, interrupt cleanup, pre-output crash/EOF seamless fallback
 *   to single-turn spawn, idle timeout eviction, env kill switch, and preheat() warm pool).
 * - Wave 3: Thinking stream pass-through (direct stream-json thinking_delta/thought_delta/agent_thought
 *   + real-time SQLite conversations/<uuid>.db protobuf planner_response.thinking sideband watcher,
 *   zero duplication, strict separation from text_delta/tools/usage, multi-segment thinking, and
 *   preservation of ANTIGRAVITY_EMPTY_RUN fail-closed semantics).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/antigravityAcceleration.test.ts
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import http from 'node:http'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import Database from 'better-sqlite3'
import protobuf from 'protobufjs'
import { type OpenClaudeConfig, paths } from '@openclaude/storage'
import {
  AntigravityAdapter,
  _internals,
  type AntigravityRouteOverride,
} from '../engine/antigravityAdapter.js'
import {
  AntigravityComposeCache,
  AntigravityTrajectoryBaselineCache,
  buildComposePlatformFingerprint,
} from '../engine/antigravity/turnPrepCache.js'
import {
  AntigravityThinkingWatcher,
  extractPlannerThinkingFromStepPayload,
} from '../engine/antigravity/thinkingWatcher.js'
import {
  AntigravityLocalRouteProxy,
  resolveAntigravityPersistentMode,
} from '../engine/antigravity/persistentProcess.js'
import { antigravityNativeSchema } from '../engine/antigravityNativeSchema.js'
import type { EngineEvent, TurnSummary } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'

const require = createRequire(import.meta.url)

function makeRoute(port: number, tokenChar: string, accessToken: string): AntigravityRouteOverride {
  const routeToken = tokenChar.repeat(64)
  return {
    baseUrl: `http://127.0.0.1:${port}/internal/v5/antigravity-relay/route/${routeToken}`,
    routeToken,
    accessToken,
    accessTokenExpiresAt: '2027-10-14T06:00:00Z',
  }
}

function makeConfig(port = 0, accessToken = ''): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port, accessToken },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'antigravity-gemini-3.8-flash' },
  } as unknown as OpenClaudeConfig
}

function encodePlannerStepPayload(opts: {
  type?: number
  status?: number
  thinking?: string
  rawThinking?: string
  response?: string
}): Buffer {
  const root = protobuf.Root.fromJSON(antigravityNativeSchema).resolveAll()
  const stepType = root.lookupType('gemini_coder_Step')
  const msg = {
    type: opts.type ?? 15,
    status: opts.status ?? 8,
    planner_response: {
      ...(opts.thinking !== undefined ? { thinking: opts.thinking } : {}),
      ...(opts.rawThinking !== undefined ? { raw_thinking: opts.rawThinking } : {}),
      ...(opts.response !== undefined ? { response: opts.response } : {}),
    },
  }
  return Buffer.from(stepType.encode(msg).finish())
}

/** Multi-turn fake Antigravity CLI supporting persistent stdin NDJSON, route pings, and thinking modes. */
const PERSISTENT_FAKE_CLI = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')

const logPath = process.env.MOCK_AGY_LOG
const convId = (() => {
  const idx = process.argv.indexOf('--conversation')
  return idx >= 0 && process.argv[idx + 1]
    ? process.argv[idx + 1]
    : (process.env.MOCK_AGY_CONV_ID || '11111111-2222-4333-8444-555555555555')
})()

function appendLog(entry) {
  if (!logPath) return
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, home: process.env.HOME, ...entry }) + '\\n')
}

// Simulate one-time MCP handshake on process startup.
const reapTag = process.env.OPENCLAUDE_TURN_REAP_TAG
appendLog({
  event: 'process_start', argv: process.argv.slice(2), cloudCodeUrl: process.env.CLOUD_CODE_URL,
  treeId: reapTag && require('node:crypto').createHash('sha256').update(reapTag).digest('hex'),
})

let buf = ''
let turnCount = 0
let stepIdx = (() => {
  const idx = process.argv.indexOf('--conversation')
  return idx >= 0 ? 10 : 0
})()

function pingCloudCode(turnNum, cb) {
  const urlStr = process.env.CLOUD_CODE_URL
  if (!urlStr || process.env.MOCK_AGY_PING_ROUTE !== '1') return cb(null)
  const req = http.request(urlStr + '/v1internal:streamGenerateContent?turn=' + turnNum, { method: 'POST' }, (res) => {
    let body = ''
    res.setEncoding('utf8')
    res.on('data', (c) => { body += c })
    res.on('end', () => cb({ status: res.statusCode, body }))
  })
  req.on('error', (err) => cb({ error: err.message }))
  req.end(JSON.stringify({ turnNum }))
}

function handleTurn(line) {
  const msg = JSON.parse(line)
  const content = String(msg?.message?.content ?? '')
  turnCount += 1

  const oauthRaw = fs.existsSync(path.join(process.env.HOME, '.gemini/antigravity-cli/antigravity-oauth-token'))
    ? fs.readFileSync(path.join(process.env.HOME, '.gemini/antigravity-cli/antigravity-oauth-token'), 'utf8')
    : ''
  const oauthToken = oauthRaw ? JSON.parse(oauthRaw)?.token?.access_token : null

  appendLog({ event: 'turn_received', turnCount, oauthToken, contentSnippet: content.slice(-80) })

  let previousReply
  if (content.includes('READ_RESUMED_HISTORY')) {
    const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))})
    const file = path.join(process.env.HOME, '.gemini/antigravity-cli/conversations', convId + '.db')
    if (!fs.existsSync(file)) throw new Error('conversation ' + convId + ' not found')
    const db = new Database(file, { readonly: true })
    previousReply = db.prepare('SELECT reply FROM history').pluck().get()
    db.close()
  }

  if (content.includes('CRASH_ON_SECOND_TURN') && turnCount === 2) {
    process.exit(2)
    return
  }
  if (content.includes('HANG_FOR_INTERRUPT')) {
    if (turnCount === 1) {
      process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n')
    }
    stepIdx += 1
    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: stepIdx, step_type: 'user_input', state: 'DONE' } }) + '\\n')
    setInterval(() => {}, 1000)
    return
  }

  pingCloudCode(turnCount, (pingRes) => {
    appendLog({ event: 'route_ping', turnCount, pingRes })

    if (turnCount === 1) {
      process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n')
    }

    const userStep = stepIdx++
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: convId, step_index: userStep, step_type: 'user_input', state: 'DONE' },
    }) + '\\n')

    if (content.includes('DIRECT_THINKING_TURN')) {
      const thinkStep = stepIdx++
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: thinkStep, step_type: 'agent_response', state: 'ACTIVE', thinking_delta: 'Step1 ' },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: thinkStep, step_type: 'agent_response', state: 'ACTIVE', thinking: 'Step1 Step2' },
      }) + '\\n')
      // Duplicate cumulative snapshot on DONE must NOT re-emit.
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: thinkStep, step_type: 'agent_response', state: 'DONE', thinking: 'Step1 Step2', usage: { input_tokens: 40, output_tokens: 10, thinking_tokens: 8, cache_read_tokens: 0 } },
      }) + '\\n')
      const toolStep = stepIdx++
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: toolStep, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo ok' } } },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: toolStep, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo ok' }, output: 'ok' } },
      }) + '\\n')
      const secondThink = stepIdx++
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: secondThink, step_type: 'agent_thought', state: 'DONE', thought_delta: 'Post-tool thought.' },
      }) + '\\n')
      const ansStep = stepIdx++
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: ansStep, step_type: 'agent_response', state: 'DONE', text_delta: 'Final answer.', usage: { input_tokens: 60, output_tokens: 15, thinking_tokens: 4, cache_read_tokens: 20 } },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: { conversation_id: convId, status: 'SUCCESS', response: 'Final answer.', num_turns: turnCount },
      }) + '\\n')
      return
    }

    if (content.includes('THINKING_ONLY_EMPTY_RUN')) {
      const thinkStep = stepIdx++
      process.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: convId, step_index: thinkStep, step_type: 'agent_thought', state: 'DONE', thinking_delta: 'Only thinking, no answer.' },
      }) + '\\n')
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: { conversation_id: convId, status: 'SUCCESS', response: '', num_turns: turnCount },
      }) + '\\n')
      return
    }

    const ansStep = stepIdx++
    const reply = previousReply ?? ('reply-' + turnCount + '-pid-' + process.pid)
    process.stdout.write(JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: ansStep,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: reply,
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 30 },
      },
    }) + '\\n')
    process.stdout.write(JSON.stringify({
      event: 'result',
      result: { conversation_id: convId, status: 'SUCCESS', response: reply, num_turns: turnCount },
    }) + '\\n')
  })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  for (;;) {
    const nl = buf.indexOf('\\n')
    if (nl < 0) break
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (line) handleTurn(line)
  }
})
process.stdin.on('end', () => process.exit(0))
`

async function runAdapterTurn(
  adapter: AntigravityAdapter,
  input: string,
  extra: { readOnly?: boolean; traceId?: string; attemptNo?: number } = {},
): Promise<{ summary: TurnSummary | null; events: EngineEvent[]; elapsedMs: number }> {
  const events: EngineEvent[] = []
  const startedAt = Date.now()
  const run = adapter.submitTurn({
    input,
    readOnly: extra.readOnly,
    traceId: extra.traceId,
    timingDispatch: extra.attemptNo ? { dispatchId: 'agy-trace-dispatch', attemptNo: extra.attemptNo } : undefined,
    engineAttempt: 1,
    requestId: 'd'.repeat(32),
    assistantMessageId: 'asst-msg',
    thinkingMessageId: 'think-msg',
    onEvent: (e) => events.push(e),
    sessionTotals: { totalCostUSD: 0, turns: 0 },
    toolUseIdToName: new Map(),
  })
  await run.submitted
  const summary = await run.summary
  await adapter.waitForOutputDrain()
  return { summary, events, elapsedMs: Date.now() - startedAt }
}

describe('OCV5-1133 Wave 2: Compose & Trajectory Baseline Caches', () => {
  test('compose fingerprint hits cache when unchanged and invalidates on skills, memory, model, mode, workspace, and toolsets changes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-w2-compose-'))
    const savedStorageHome = paths.home
    try {
      paths.home = dir
      const agentId = 'main'
      const skillDir = path.join(paths.agentSkillsDir(agentId), 'demo-skill')
      await mkdir(skillDir, { recursive: true })
      const skillFile = path.join(skillDir, 'SKILL.md')
      await writeFile(skillFile, '---\nname: demo-skill\n---\nbody v1\n')
      await mkdir(paths.agentMemoryDir(agentId), { recursive: true })
      const memFile = paths.agentMemoryMd(agentId)
      await writeFile(memFile, '# Memory v1\n')

      const baseInput = {
        assetPaths: paths,
        openClaudeHome: dir,
        agentId,
        sessionKey: 'agent:main:webchat:dm:w2-cache',
        model: 'antigravity-gemini-3.8-flash',
        effort: 'medium',
        readOnly: false,
        hermeticNoTools: false,
        cwd: dir,
        cwdSource: 'agent_default',
        availableMcpTools: ['oc_bash', 'oc_grep'],
        toolsets: ['default'],
        memoryInstructionsFingerprint: 'mem-fp-1',
      }

      const cache = new AntigravityComposeCache()
      const fp1 = buildComposePlatformFingerprint(baseInput)
      assert.equal(cache.get(fp1), null)
      cache.set(fp1, {
        content: 'platform-v1',
        inputsKey: 'a'.repeat(64),
        slotHashes: { SOUL: '1' },
        contentSha256: 'b'.repeat(64),
        totalBytes: 11,
      })

      // Identical inputs hit cache immediately.
      const fp1Repeat = buildComposePlatformFingerprint(baseInput)
      assert.equal(fp1Repeat, fp1)
      assert.equal(cache.get(fp1Repeat)?.content, 'platform-v1')
      assert.equal(cache.stats().hits, 1)

      // Model change invalidates.
      const fpModel = buildComposePlatformFingerprint({ ...baseInput, model: 'antigravity-gemini-4-carbon' })
      assert.notEqual(fpModel, fp1)
      assert.equal(cache.get(fpModel), null)

      // Read-only mode change invalidates.
      const fpMode = buildComposePlatformFingerprint({ ...baseInput, readOnly: true })
      assert.notEqual(fpMode, fp1)

      // Workspace cwd change invalidates.
      const fpCwd = buildComposePlatformFingerprint({ ...baseInput, cwd: path.join(dir, 'sub') })
      assert.notEqual(fpCwd, fp1)

      // MCP tools / toolsets change invalidates.
      const fpMcp = buildComposePlatformFingerprint({ ...baseInput, availableMcpTools: ['oc_bash'] })
      assert.notEqual(fpMcp, fp1)
      const fpToolset = buildComposePlatformFingerprint({ ...baseInput, toolsets: ['coding'] })
      assert.notEqual(fpToolset, fp1)

      // Skill file edit invalidates.
      await new Promise((r) => setTimeout(r, 15))
      await writeFile(skillFile, '---\nname: demo-skill\n---\nbody v2 updated content!\n')
      const fpSkillEdit = buildComposePlatformFingerprint(baseInput)
      assert.notEqual(fpSkillEdit, fp1, 'editing SKILL.md must invalidate compose cache')

      // Memory file edit invalidates.
      await new Promise((r) => setTimeout(r, 15))
      await writeFile(memFile, '# Memory v2 with new notes\n')
      const fpMemEdit = buildComposePlatformFingerprint(baseInput)
      assert.notEqual(fpMemEdit, fpSkillEdit, 'editing MEMORY.md must invalidate compose cache')
    } finally {
      paths.home = savedStorageHome
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('trajectory baseline cache serves exact hits, advances incrementally on append, and invalidates on DB replacement', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-w2-baseline-'))
    try {
      const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const dbPath = path.join(dir, `${convId}.db`)
      const db = new Database(dbPath)
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 3, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
      db.prepare('INSERT INTO steps (idx, step_type) VALUES (?, ?), (?, ?)').run(0, 14, 1, 15)
      db.close()

      const cache = new AntigravityTrajectoryBaselineCache()
      assert.equal(cache.lookupResumed(dir, convId, '/bin/agy').hit, 'miss')

      cache.recordPrepared(dir, convId, '/bin/agy', Object.freeze({ baseline: 1, binaryVerified: true }))

      // 1. Exact hit when DB unchanged (0 SQLite queries).
      const exact = cache.lookupResumed(dir, convId, '/bin/agy')
      assert.equal(exact.hit, 'exact')
      assert.equal(exact.binding.baseline, 1)
      assert.equal(exact.binding.binaryVerified, true)
      assert.equal(cache.stats().incrementalQueries, 0)

      // 2. Append new steps to same DB inode -> incremental PK-indexed advancement!
      await new Promise((r) => setTimeout(r, 15))
      const db2 = new Database(dbPath)
      db2.prepare('INSERT INTO steps (idx, step_type) VALUES (?, ?), (?, ?), (?, ?)').run(2, 14, 3, 15, 4, 15)
      db2.close()

      const inc = cache.lookupResumed(dir, convId, '/bin/agy')
      assert.equal(inc.hit, 'incremental')
      assert.equal(inc.binding.baseline, 4)
      assert.equal(cache.stats().incrementalQueries, 1)

      // 3. Subsequent lookup with same stamp is exact hit again!
      const exact2 = cache.lookupResumed(dir, convId, '/bin/agy')
      assert.equal(exact2.hit, 'exact')
      assert.equal(exact2.binding.baseline, 4)
      assert.equal(cache.stats().incrementalQueries, 1)

      // 4. Replace DB with a brand-new inode -> fails closed to cache miss!
      await rm(dbPath)
      const db3 = new Database(dbPath)
      db3.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 3, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
      db3.prepare('INSERT INTO steps (idx, step_type) VALUES (?, ?)').run(0, 14)
      db3.close()

      const afterReplace = cache.lookupResumed(dir, convId, '/bin/agy')
      assert.equal(afterReplace.hit, 'miss', 'replaced DB inode must invalidate baseline cache')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('OCV5-1133 Wave 3: Persistent CLI Warm Pool & Preheat', () => {
  async function createPersistentHarness(extraOpts: Partial<EngineCreateOpts> = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-w3-persist-'))
    const cliBin = path.join(dir, 'mock-agy.cjs')
    const logFile = path.join(dir, 'mock-agy.ndjson')
    await writeFile(cliBin, PERSISTENT_FAKE_CLI, 'utf8')
    await chmod(cliBin, 0o755)

    const saved: Record<string, string | undefined> = {}
    const setEnv = (k: string, v: string | undefined): void => {
      if (!(k in saved)) saved[k] = process.env[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    setEnv('OC_ANTIGRAVITY_CLI_BIN', cliBin)
    setEnv('OPENCLAUDE_HOME', path.join(dir, 'oc-home'))
    setEnv('OC_ANTIGRAVITY_PERSISTENT_PROCESS', undefined) // Verify default-on!
    setEnv('OC_ANTIGRAVITY_PERSISTENT_IDLE_MS', undefined)
    setEnv('MOCK_AGY_LOG', logFile)
    setEnv('MOCK_AGY_PING_ROUTE', undefined)
    setEnv('MOCK_AGY_CONV_ID', undefined)
    await mkdir(path.join(dir, 'oc-home'), { recursive: true })

    const adapter = new AntigravityAdapter({
      sessionKey: 'agent:main:webchat:dm:w3-persist',
      agentId: 'main',
      agentBaseDir: dir,
      config: makeConfig(),
      model: 'antigravity-gemini-3.8-flash',
      effortLevel: 'medium',
      ...extraOpts,
    } as EngineCreateOpts)
    adapter.on('error', () => {})

    const readLogs = async () => {
      if (!existsSync(logFile)) return [] as Array<Record<string, unknown>>
      const raw = await readFile(logFile, 'utf8')
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
    }

    return {
      dir,
      cliBin,
      logFile,
      adapter,
      setEnv,
      readLogs,
      cleanup: async () => {
        _internals.setTimingTestHooks(null)
        await adapter.shutdown()
        await _internals.shutdownAllPersistentProcesses()
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
        await rm(dir, { recursive: true, force: true })
      },
    }
  }

  test('default-on persistent CLI reuses ONE child process & launchHome across turns, switches routes per turn, and updates oauth credentials', async () => {
    assert.equal(resolveAntigravityPersistentMode({}), 'on', 'persistent mode must default to on')
    const h = await createPersistentHarness()
    const hitsA: string[] = []
    const hitsB: string[] = []
    const srvA = http.createServer((req, res) => { hitsA.push(req.url ?? ''); res.writeHead(200); res.end('ok-A') })
    const srvB = http.createServer((req, res) => { hitsB.push(req.url ?? ''); res.writeHead(200); res.end('ok-B') })
    await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r))
    await new Promise<void>((r) => srvB.listen(0, '127.0.0.1', r))
    const portA = (srvA.address() as { port: number }).port
    const portB = (srvB.address() as { port: number }).port

    try {
      h.setEnv('MOCK_AGY_PING_ROUTE', '1')
      const convId = '11111111-2222-4333-8444-555555555555'
      // Seed empty conversation DB so resumed turn baseline lookup succeeds.
      const convDir = path.join(h.dir, 'oc-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'conversations')
      await mkdir(convDir, { recursive: true })
      const db = new Database(path.join(convDir, `${convId}.db`))
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 3, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
      db.close()

      let spawnEvents = 0
      h.adapter.on('spawn', () => { spawnEvents += 1 })

      // Turn 1 -> route A, accessToken-1
      h.adapter.setAntigravityRoute(makeRoute(portA, 'a', 'ya29.turn-1-token'))
      const t1 = await runAdapterTurn(h.adapter, 'turn one prompt', { traceId: 'agy-cold', attemptNo: 1 })
      assert.equal(t1.summary?.isError, false, t1.summary?.errorDetail)
      assert.match(t1.summary?.assistantText ?? '', /^reply-1-pid-/)
      const pid1 = h.adapter.persistentProcessPid
      assert.ok(pid1 && pid1 > 0, 'persistent CLI must stay warm after clean turn 1')
      assert.equal(spawnEvents, 1)

      // Turn 2 -> route B, accessToken-2: MUST reuse the EXACT SAME PID without spawning!
      h.adapter.setAntigravityRoute(makeRoute(portB, 'b', 'ya29.turn-2-token'))
      const t2 = await runAdapterTurn(h.adapter, 'turn two prompt', { traceId: 'agy-warm', attemptNo: 2 })
      assert.equal(t2.summary?.isError, false, t2.summary?.errorDetail)
      assert.equal(t2.summary?.assistantText, `reply-2-pid-${pid1}`)
      assert.equal(h.adapter.persistentProcessPid, pid1, 'turn 2 must reuse same persistent PID')
      assert.equal(spawnEvents, 1, 'turn 2 must NOT respawn the CLI process')

      const logs = await h.readLogs()
      const starts = logs.filter((e) => e.event === 'process_start')
      const turns = logs.filter((e) => e.event === 'turn_received')
      assert.equal(starts.length, 1, 'CLI + MCP startup must occur only once across 2 turns')
      assert.equal(turns.length, 2)
      assert.equal(turns[0]!.pid, turns[1]!.pid)
      assert.equal(turns[0]!.home, turns[1]!.home, 'must reuse sticky launchHome across turns')
      assert.equal(turns[0]!.oauthToken, 'ya29.turn-1-token')
      assert.equal(turns[1]!.oauthToken, 'ya29.turn-2-token', 'oauth token file must be refreshed in place for turn 2')
      assert.equal(hitsA.length, 1, 'turn 1 must route via loopback proxy to route A')
      assert.equal(hitsB.length, 1, 'turn 2 must route via loopback proxy to route B')

      // While idle between turns, loopback route proxy must reject stray calls with 503.
      const proxyUrl = String(starts[0]!.cloudCodeUrl)
      const idleStatus = await new Promise<number>((resolve) => {
        http.request(`${proxyUrl}/v1internal:ping`, { method: 'POST' }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        }).on('error', () => resolve(0)).end()
      })
      assert.equal(idleStatus, 503, 'idle route proxy must not forward after turn settlement')
    } finally {
      srvA.close()
      srvB.close()
      await h.cleanup()
    }
  })

  test('rebuilds persistent CLI when model/effort or session changes, and cleans up on idle timeout eviction', async () => {
    const h = await createPersistentHarness()
    try {
      const convId = '11111111-2222-4333-8444-555555555555'
      const convDir = path.join(h.dir, 'oc-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'conversations')
      await mkdir(convDir, { recursive: true })
      const db = new Database(path.join(convDir, `${convId}.db`))
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 3, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
      db.close()

      _internals.setTimingTestHooks({ persistentIdleMs: 180 })
      h.adapter.setAntigravityRoute(makeRoute(18789, 'a', 'ya29.tok'))

      const t1 = await runAdapterTurn(h.adapter, 'first')
      assert.equal(t1.summary?.isError, false)
      const pid1 = h.adapter.persistentProcessPid
      assert.ok(pid1)

      // Effort change changes cliModel -> MUST retire pid1 and spawn new persistent CLI!
      h.adapter.setEffortLevel('high')
      const t2 = await runAdapterTurn(h.adapter, 'after effort change')
      assert.equal(t2.summary?.isError, false)
      const pid2 = h.adapter.persistentProcessPid
      assert.ok(pid2 && pid2 !== pid1, 'effort/model change must rebuild persistent process')

      // Wait past idle timeout (180ms) -> process must be evicted & launch dir cleaned up!
      for (let i = 0; i < 40 && h.adapter.persistentProcessPid !== null; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(h.adapter.persistentProcessPid, null, 'idle timeout must evict persistent CLI')
      const launchDir = path.join(h.dir, 'oc-home', 'antigravity-cli', 'launch')
      for (let i = 0; i < 20 && (await readdir(launchDir)).length > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.deepEqual(await readdir(launchDir), [], 'idle eviction must clean up launchHome')
    } finally {
      await h.cleanup()
    }
  })

  test('pre-output crash on reused persistent CLI transparently falls back to single-turn spawn with zero error', async () => {
    const h = await createPersistentHarness()
    try {
      const convId = '11111111-2222-4333-8444-555555555555'
      const convDir = path.join(h.dir, 'oc-home', 'antigravity-cli', 'home', '.gemini', 'antigravity-cli', 'conversations')
      await mkdir(convDir, { recursive: true })
      const db = new Database(path.join(convDir, `${convId}.db`))
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 3, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
      db.close()

      h.adapter.setAntigravityRoute(makeRoute(18789, 'a', 'ya29.tok'))
      const t1 = await runAdapterTurn(h.adapter, 'turn 1 ok')
      assert.equal(t1.summary?.isError, false)
      const pid1 = h.adapter.persistentProcessPid
      assert.ok(pid1)

      // Turn 2 triggers immediate exit(2) before emitting any stdout on the reused persistent PID!
      // Adapter MUST detect pre-output crash and seamlessly fall back to reliable single-turn spawn.
      const t2 = await runAdapterTurn(h.adapter, 'CRASH_ON_SECOND_TURN fallback test')
      assert.equal(t2.summary?.isError, false, `fallback turn must succeed seamlessly: ${t2.summary?.errorDetail}`)
      assert.match(t2.summary?.assistantText ?? '', /^reply-1-pid-/, 'fallback child runs as fresh single-turn spawn')
      assert.notEqual(t2.summary?.assistantText, `reply-1-pid-${pid1}`)
      assert.equal(h.adapter.persistentProcessPid, null, 'crashed persistent process must be detached')
      const starts = (await h.readLogs()).filter((entry) => entry.event === 'process_start')
      assert.equal(starts.length, 2, 'only one fallback child may start')
      assert.ok(starts[0]!.treeId && starts[1]!.treeId, 'both children must remain reapable')
      assert.notEqual(starts[0]!.treeId, starts[1]!.treeId, 'old reaper must not target the fallback')
      assert.deepEqual((starts[1]!.argv as string[]).slice(-2), ['--conversation', convId])
      assert.equal(h.adapter.nativeSessionId, convId)
    } finally {
      await h.cleanup()
    }
  })

  test('OCV5-1494: failed projection refresh rebuilds HOME and resumes the same history exactly once', async () => {
    const h = await createPersistentHarness()
    try {
      h.adapter.setAntigravityRoute(makeRoute(18789, 'a', 'ya29.first'))
      const first = await runAdapterTurn(h.adapter, 'first')
      const pid = h.adapter.persistentProcessPid
      const id = h.adapter.nativeSessionId
      assert.ok(pid && id && first.summary?.assistantText)
      const cliDir = path.join(String((await h.readLogs())[0]!.home), '.gemini', 'antigravity-cli')
      const db = new Database(path.join(cliDir, 'conversations', `${id}.db`))
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, step_format INTEGER); CREATE TABLE history (reply TEXT)')
      db.prepare('INSERT INTO history VALUES (?)').run(first.summary.assistantText)
      db.close()
      // Remove the warm projection, not the durable DB behind its conversations symlink.
      await rm(cliDir, { recursive: true })
      h.adapter.setAntigravityRoute(makeRoute(18789, 'b', 'ya29.refreshed'))
      const resumed = await runAdapterTurn(h.adapter, 'READ_RESUMED_HISTORY')
      assert.equal(resumed.summary?.isError, false, resumed.summary?.errorDetail)
      assert.equal(resumed.summary?.assistantText, first.summary.assistantText)
      assert.equal(h.adapter.nativeSessionId, id)
      const logs = await h.readLogs()
      const turns = logs.filter((e) => e.event === 'turn_received')
      assert.equal(turns.length, 2)
      assert.notEqual(turns[1]!.pid, pid)
      assert.equal(turns[1]!.oauthToken, 'ya29.refreshed')
      const argv = logs.find((e) => e.event === 'process_start' && e.pid === turns[1]!.pid)!.argv as string[]
      assert.deepEqual(argv.slice(-2), ['--conversation', id])
      assert.equal(h.adapter.persistentProcessPid, null)
      assert.deepEqual(await readdir(path.join(h.dir, 'oc-home', 'antigravity-cli', 'launch')), [])
    } finally {
      await h.cleanup()
    }
  })

  test('interrupting a persistent turn retires the process cleanly and allows next turn to succeed', async () => {
    const h = await createPersistentHarness()
    try {
      h.adapter.setAntigravityRoute(makeRoute(18789, 'a', 'ya29.tok'))
      const events: EngineEvent[] = []
      const run = h.adapter.submitTurn({
        input: 'HANG_FOR_INTERRUPT',
        requestId: 'd'.repeat(32),
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      for (let i = 0; i < 40 && (await h.readLogs()).length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(h.adapter.interrupt('user'), true)
      const summary = await run.summary
      await h.adapter.waitForOutputDrain()
      assert.equal(summary?.stopReason, 'interrupted')
      assert.equal(h.adapter.persistentProcessPid, null, 'interrupted persistent process must be retired')

      // Next turn spawns fresh and succeeds.
      const next = await runAdapterTurn(h.adapter, 'fresh after interrupt')
      assert.equal(next.summary?.isError, false)
      assert.ok(h.adapter.persistentProcessPid && h.adapter.persistentProcessPid > 0)
    } finally {
      await h.cleanup()
    }
  })

  test('preheat() warms caches without route, and pre-spawns warm CLI + MCP when route is provided so turn 1 hits preheated PID', async () => {
    const h = await createPersistentHarness()
    try {
      // 1. Preheat WITHOUT route: must succeed with zero spawns and zero errors.
      await h.adapter.preheat({ reason: 'session_open' })
      assert.equal(h.adapter.persistentProcessPid, null)
      assert.equal((await h.readLogs()).length, 0)

      // 2. Preheat WITH route: spawns warm persistent CLI ahead of turn 1 with zero user turns sent!
      const route = makeRoute(18789, 'c', 'ya29.preheat-tok')
      h.adapter.setAntigravityRoute(route)
      await h.adapter.preheat({ reason: 'composer_focus', route })
      const warmPid = h.adapter.persistentProcessPid
      assert.ok(warmPid && warmPid > 0, 'preheat with route must boot persistent CLI')

      // Idempotent second preheat must NOT spawn another process.
      await h.adapter.preheat({ reason: 'composer_input', route })
      assert.equal(h.adapter.persistentProcessPid, warmPid)

      for (let i = 0; i < 40 && (await h.readLogs()).length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20))
      }
      const logsBeforeTurn = await h.readLogs()
      assert.equal(logsBeforeTurn.filter((e) => e.event === 'process_start').length, 1)
      assert.equal(logsBeforeTurn.filter((e) => e.event === 'turn_received').length, 0, 'preheat must send zero turns')

      // 3. Turn 1 hits the EXACT preheated PID with zero respawn!
      let spawnsAfterPreheat = 0
      h.adapter.on('spawn', () => { spawnsAfterPreheat += 1 })
      const t1 = await runAdapterTurn(h.adapter, 'hello preheated world')
      assert.equal(t1.summary?.isError, false, t1.summary?.errorDetail)
      assert.equal(t1.summary?.assistantText, `reply-1-pid-${warmPid}`, 'turn 1 must reuse preheated CLI process')
      assert.equal(spawnsAfterPreheat, 0, 'turn 1 must not respawn after preheat hit')
    } finally {
      await h.cleanup()
    }
  })

  test('AntigravityLocalRouteProxy enforces loopback-only secret prefix and hot-swaps upstream targets', async () => {
    const hits: string[] = []
    const upstream = http.createServer((req, res) => {
      hits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('proxied-ok')
    })
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r))
    const upPort = (upstream.address() as { port: number }).port
    const proxy = await AntigravityLocalRouteProxy.start(`http://127.0.0.1:${upPort}/route/tok1`)
    try {
      const okRes = await fetch(`${proxy.baseUrl}/v1internal:test?a=1`, { method: 'POST', body: '{}' })
      assert.equal(okRes.status, 200)
      assert.equal(await okRes.text(), 'proxied-ok')
      assert.deepEqual(hits, ['/route/tok1/v1internal:test?a=1'])

      // Bad secret prefix returns 404.
      const parsed = new URL(proxy.baseUrl)
      const badRes = await fetch(`http://127.0.0.1:${parsed.port}/r/${'0'.repeat(32)}/v1internal:test`, { method: 'POST' })
      assert.equal(badRes.status, 404)

      // Clearing target returns 503.
      proxy.setTarget(null)
      const idleRes = await fetch(`${proxy.baseUrl}/v1internal:test`, { method: 'POST' })
      assert.equal(idleRes.status, 503)
    } finally {
      proxy.close()
      upstream.close()
    }
  })
})

describe('OCV5-1133 Wave 3: Thinking Stream Pass-Through (Direct + SQLite Sideband)', () => {
  test('extractPlannerThinkingFromStepPayload decodes field 20 -> thinking/raw_thinking safely', () => {
    const buf1 = encodePlannerStepPayload({ thinking: 'Deep reasoning chunk', response: 'Answer' })
    assert.equal(extractPlannerThinkingFromStepPayload(buf1), 'Deep reasoning chunk')

    const buf2 = encodePlannerStepPayload({ rawThinking: 'Raw reasoning fallback' })
    assert.equal(extractPlannerThinkingFromStepPayload(buf2), 'Raw reasoning fallback')

    assert.equal(extractPlannerThinkingFromStepPayload(Buffer.from([0xff, 0xff, 0xff])), '')
    assert.equal(extractPlannerThinkingFromStepPayload(null), '')
  })

  test('AntigravityThinkingWatcher streams live incremental thinking from SQLite without duplicating stdout thinking', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-w3-thinkwatch-'))
    try {
      const convId = '22222222-3333-4444-8555-666666666666'
      const dbPath = path.join(dir, `${convId}.db`)
      const db = new Database(dbPath)
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
      // Historical step 0 & 1 (before minStepIndex = 2) must be ignored!
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, 0)').run(1, 15, 3, encodePlannerStepPayload({ status: 3, thinking: 'Old history thought' }))
      // Current turn step 3 RUNNING with chunk 1.
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, 0)').run(3, 15, 8, encodePlannerStepPayload({ status: 8, thinking: 'Chunk 1.' }))

      const received: Array<{ step: number; delta: string }> = []
      const watcher = new AntigravityThinkingWatcher({
        conversationsDir: dir,
        conversationId: convId,
        getMinStepIndex: () => 2,
        onThinkingDelta: (step, delta) => received.push({ step, delta }),
        pollMs: 50,
      })

      watcher.pollNow()
      assert.deepEqual(received, [{ step: 3, delta: 'Chunk 1.' }])

      // Polling again without DB change emits nothing.
      watcher.pollNow()
      assert.equal(received.length, 1)

      // Update step 3 with chunk 2 (still RUNNING).
      await new Promise((r) => setTimeout(r, 15))
      db.prepare('UPDATE steps SET step_payload = ? WHERE idx = 3').run(
        encodePlannerStepPayload({ status: 8, thinking: 'Chunk 1. Chunk 2.' }),
      )
      watcher.pollNow()
      assert.deepEqual(received, [
        { step: 3, delta: 'Chunk 1.' },
        { step: 3, delta: ' Chunk 2.' },
      ])

      // Mark step 3 DONE with identical thinking, and add step 5 already emitted via stdout direct path.
      await new Promise((r) => setTimeout(r, 15))
      watcher.recordDirectThinking(5, 'Direct stdout thought'.length)
      db.prepare('UPDATE steps SET status = 3 WHERE idx = 3').run()
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, 0)').run(5, 15, 3, encodePlannerStepPayload({ status: 3, thinking: 'Direct stdout thought' }))
      watcher.pollNow()
      assert.equal(received.length, 2, 'must not duplicate already-emitted direct stdout thinking')

      watcher.stop()
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('streamProtocol maps direct thinking_delta/thought/agent_thought cleanly without duplicating or leaking into text_delta/usage/empty-run', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-w3-stream-think-'))
    const cliBin = path.join(dir, 'mock-think.cjs')
    await writeFile(cliBin, PERSISTENT_FAKE_CLI, 'utf8')
    await chmod(cliBin, 0o755)
    const savedBin = process.env.OC_ANTIGRAVITY_CLI_BIN
    const savedHome = process.env.OPENCLAUDE_HOME
    const savedPersist = process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS
    process.env.OC_ANTIGRAVITY_CLI_BIN = cliBin
    process.env.OPENCLAUDE_HOME = path.join(dir, 'oc-home')
    process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS = 'off'
    await mkdir(path.join(dir, 'oc-home'), { recursive: true })

    const adapter = new AntigravityAdapter({
      sessionKey: 'agent:main:webchat:dm:w3-think-stream',
      agentId: 'main',
      agentBaseDir: dir,
      config: makeConfig(),
      model: 'antigravity-gemini-3.8-flash',
    } as EngineCreateOpts)
    adapter.on('error', () => {})
    adapter.setAntigravityRoute(makeRoute(18789, 'e', 'ya29.think'))

    try {
      // 1. Multi-segment thinking -> tool -> thinking -> answer text
      const { summary, events } = await runAdapterTurn(adapter, 'DIRECT_THINKING_TURN')
      assert.equal(summary?.isError, false, summary?.errorDetail)
      assert.equal(summary?.assistantText, 'Final answer.', 'thinking must NEVER leak into assistantText')
      assert.equal(summary?.thinkingText, 'Step1 Step2Post-tool thought.')
      assert.equal(summary?.thinkingSegments.length, 2, 'tool boundary must split thinking into 2 segments')
      assert.equal(summary?.thinkingSegments[0]?.text, 'Step1 Step2')
      assert.equal(summary?.thinkingSegments[1]?.text, 'Post-tool thought.')

      const thinkingBlocks = events.filter(
        (e): e is Extract<EngineEvent, { kind: 'block' }> => e.kind === 'block' && e.block.kind === 'thinking',
      )
      const textBlocks = events.filter(
        (e): e is Extract<EngineEvent, { kind: 'block' }> => e.kind === 'block' && e.block.kind === 'text',
      )
      assert.deepEqual(
        thinkingBlocks.map((e) => ({ text: e.block.kind === 'thinking' ? e.block.text : '', id: e.block.kind === 'thinking' ? e.block.messageId : '' })),
        [
          { text: 'Step1 ', id: 'think-msg-s0' },
          { text: 'Step2', id: 'think-msg-s0' },
          { text: 'Post-tool thought.', id: 'think-msg-s1' },
        ],
      )
      assert.deepEqual(
        textBlocks.map((e) => (e.block.kind === 'text' ? e.block.text : '')),
        ['Final answer.'],
      )
      assert.equal(summary?.tools.length, 1)
      assert.equal(summary?.usage.inputTokens, 100)
      assert.equal(summary?.usage.outputTokens, 25)

      // 2. Thinking-only turn with empty response must STILL fail closed as ANTIGRAVITY_EMPTY_RUN!
      adapter.clearSessionId()
      const emptyTurn = await runAdapterTurn(adapter, 'THINKING_ONLY_EMPTY_RUN')
      assert.equal(emptyTurn.summary?.isError, true)
      assert.match(emptyTurn.summary?.errorDetail ?? '', /ANTIGRAVITY_EMPTY_RUN/)
      assert.equal(emptyTurn.summary?.thinkingText, 'Only thinking, no answer.')
    } finally {
      await adapter.shutdown()
      if (savedBin === undefined) delete process.env.OC_ANTIGRAVITY_CLI_BIN
      else process.env.OC_ANTIGRAVITY_CLI_BIN = savedBin
      if (savedHome === undefined) delete process.env.OPENCLAUDE_HOME
      else process.env.OPENCLAUDE_HOME = savedHome
      if (savedPersist === undefined) delete process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS
      else process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS = savedPersist
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('E2E live SQLite thinking sideband streams thinking_delta before tool_use and final text_delta', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-agy-w3-e2e-sqlite-think-'))
    const cliBin = path.join(dir, 'sqlite-think-cli.cjs')
    const convId = '33333333-4444-4555-8666-777777777777'
    const dbMod = require.resolve('better-sqlite3')
    const pbMod = require.resolve('protobufjs')
    const schemaPath = path.join(dir, 'schema.json')
    await writeFile(schemaPath, JSON.stringify(antigravityNativeSchema), 'utf8')
    await writeFile(
      cliBin,
      `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const Database = require(${JSON.stringify(dbMod)})
const protobuf = require(${JSON.stringify(pbMod)})
const root = protobuf.Root.fromJSON(JSON.parse(fs.readFileSync(${JSON.stringify(schemaPath)}, 'utf8'))).resolveAll()
const stepType = root.lookupType('gemini_coder_Step')
const convId = ${JSON.stringify(convId)}

function enc(thinking, status) {
  return Buffer.from(stepType.encode({ type: 15, status, planner_response: { thinking } }).finish())
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  if (!buf.includes('\\n')) return
  const convDir = fs.realpathSync(path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations'))
  const dbPath = path.join(convDir, convId + '.db')
  const db = new Database(dbPath)
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0)')
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: convId }) + '\\n')
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 0, step_type: 'user_input', state: 'DONE' } }) + '\\n')

  // Write live RUNNING thinking chunk 1 into SQLite while stdout stays silent (real v1.5.26 behavior).
  setTimeout(() => {
    db.prepare('INSERT OR REPLACE INTO steps VALUES (1, 15, 8, ?, 0)').run(enc('Live thought part A. ', 8))
  }, 25)
  setTimeout(() => {
    db.prepare('INSERT OR REPLACE INTO steps VALUES (1, 15, 8, ?, 0)').run(enc('Live thought part A. Part B.', 8))
  }, 80)
  setTimeout(() => {
    db.prepare('INSERT OR REPLACE INTO steps VALUES (1, 15, 3, ?, 0)').run(enc('Live thought part A. Part B.', 3))
    db.close()
    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'SQLite-sideband answer.', usage: { input_tokens: 50, output_tokens: 15, thinking_tokens: 10, cache_read_tokens: 0 } } }) + '\\n')
    process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'SQLite-sideband answer.', num_turns: 1 } }) + '\\n')
  }, 150)
})
process.stdin.on('end', () => process.exit(0))
`,
      'utf8',
    )
    await chmod(cliBin, 0o755)
    const savedBin = process.env.OC_ANTIGRAVITY_CLI_BIN
    const savedHome = process.env.OPENCLAUDE_HOME
    process.env.OC_ANTIGRAVITY_CLI_BIN = cliBin
    process.env.OPENCLAUDE_HOME = path.join(dir, 'oc-home')
    await mkdir(path.join(dir, 'oc-home'), { recursive: true })
    _internals.setTimingTestHooks({ thinkingPollMs: 20 })

    const adapter = new AntigravityAdapter({
      sessionKey: 'agent:main:webchat:dm:w3-e2e-sqlite',
      agentId: 'main',
      agentBaseDir: dir,
      config: makeConfig(),
      model: 'antigravity-gemini-3.8-flash',
    } as EngineCreateOpts)
    adapter.on('error', () => {})
    adapter.setAntigravityRoute(makeRoute(18789, 'f', 'ya29.sideband'))

    try {
      const { summary, events } = await runAdapterTurn(adapter, 'explain step by step')
      assert.equal(summary?.isError, false, summary?.errorDetail)
      assert.equal(summary?.thinkingText, 'Live thought part A. Part B.')
      assert.equal(summary?.assistantText, 'SQLite-sideband answer.')

      const orderedKinds = events
        .filter((e): e is Extract<EngineEvent, { kind: 'block' }> => e.kind === 'block')
        .map((e) => e.block.kind)
      const firstThinkIdx = orderedKinds.indexOf('thinking')
      const firstTextIdx = orderedKinds.indexOf('text')
      assert.ok(firstThinkIdx >= 0, 'must emit live thinking blocks from SQLite trajectory')
      assert.ok(firstTextIdx > firstThinkIdx, 'thinking blocks must stream BEFORE answer text blocks')
    } finally {
      _internals.setTimingTestHooks(null)
      await adapter.shutdown()
      if (savedBin === undefined) delete process.env.OC_ANTIGRAVITY_CLI_BIN
      else process.env.OC_ANTIGRAVITY_CLI_BIN = savedBin
      if (savedHome === undefined) delete process.env.OPENCLAUDE_HOME
      else process.env.OPENCLAUDE_HOME = savedHome
      await rm(dir, { recursive: true, force: true })
    }
  })
})
