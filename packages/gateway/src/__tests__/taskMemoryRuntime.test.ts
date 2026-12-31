import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { classifyMemoryTurnPolicy, GEMINI_EMBEDDING_2_DIMENSIONS, MemoryDir } from '@openclaude/storage'
import { beginSubmitInputs } from '../executionInputs.js'
import { beginMemoryPromptScope } from '../engine/memoryPromptPolicy.js'
import { bindSubmitRecall, clearTaskHint, pinTaskHint, taskHintInput } from '../session/recallTrace.js'
import type { AgentSession } from '../sessionTypes.js'
import type { SessionSubmitHost } from '../sessionSubmit.js'
import { MinimalPrivacyRunner } from './fixtures/minimalPrivacyRunner.js'
import { SessionManager } from '../sessionManager.js'
import { CcbAdapter } from '../engine/ccbAdapter.js'
import type { SubprocessRunner } from '../subprocessRunner.js'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { setV3MasterSinkSingleton, type V3MasterSink } from '../v3MasterSink.js'

class Probe extends MinimalPrivacyRunner {
  isRunning = true
  lastActivityAt = Date.now()
  inputs: unknown[] = []
  pinBoxNativeHarness() { return 'ccb' as const }
  async start() { this.recordBuiltPromptPrivacy(); this.isRunning = true }
  async shutdown() { this.isRunning = false }
  setTraceId() {}
  setConsultTurn() {}
  clearSessionId() {}
  interrupt() { return false }
  async submit(input: unknown) {
    this.recordBuiltPromptPrivacy()
    this.inputs.push(input)
    setImmediate(() => {
      this.emit('message', { type: 'stream_event', event: {
        type: 'content_block_delta', delta: { type: 'text_delta', text: '核实结果：预算 30 万元' },
      } })
      this.emit('message', { type: 'result', is_error: false, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 4 } })
    })
  }
}

test('resident submit uses turn-scoped metadata and managed transports, even without runner.bindTurnRecall', async t => {
  const calls: string[] = []
  const bodies: string[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    bodies.push(raw)
    const body = JSON.parse(raw)
    res.setHeader('content-type', 'application/json')
    if (body.texts) {
      calls.push(body.kind)
      const v = new Array(GEMINI_EMBEDDING_2_DIMENSIONS).fill(0)
      v[0] = 1
      res.end(JSON.stringify({ vectors: body.texts.map(() => v) }))
    } else {
      calls.push('decision')
      const votes = Object.keys(body.questions).map(id => [id, { type: 'noul', noul: 0.96 }])
      res.end(JSON.stringify({ answers: Object.fromEntries(votes) }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  Object.assign(process.env, {
    OC_CONTEXT_FACADE: '1', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    OPENCLAUDE_GATEWAY_TOKEN: 'fixture', OPENCLAUDE_GATEWAY_PORT: String(addr.port),
    EMBEDDING_API_KEY: '', EMBEDDING_PROVIDER: 'gemini', EMBEDDING_MODEL: 'gemini-embedding-2',
    OPENCLAUDE_GATEWAY_TOKEN_FILE: '', OPENCLAUDE_CORE_MEMORY_LOCAL_SEMANTIC: '1',
    EMBEDDING_DIMENSIONS: String(GEMINI_EMBEDDING_2_DIMENSIONS),
  })
  const dir = new MemoryDir('main')
  await mkdir(dir.dirPath(), { recursive: true })
  const entries = [
    ['good', 'type: user', '项目预算金额单位为万元'],
    ['expired', 'type: feedback\nexpires: 2018-01-01', 'ExpiredSentinel'],
    ['cross', 'type: project', 'CrossProjectSentinel'],
    ['stale', 'type: user\nstatus: superseded', 'SupersededSentinel'],
    ['other', 'type: user', 'UnlistedSentinel'],
  ] as const
  for (const [file, meta, desc] of entries) {
    await writeFile(join(dir.dirPath(), `${file}.md`), `---\nname: ${file}\n${meta}\ndescription: ${desc}\n---\nBodySentinel\n`)
  }
  const index = entries.slice(0, -1).map(([name, , hook]) => `- [${name}](memory/${name}.md) — ${hook}`).join('\n')
  await writeFile(dir.indexPath(), index)
  const s = {
    agentId: 'main', userId: 'c:307', channel: 'webchat', sessionKey: 'agent:main:webchat:dm:runtime51',
    turns: 0, peerId: 'runtime51', runner: {}, executionTarget: { kind: 'local' },
  } as AgentSession
  function open(q: string) {
    const policy = classifyMemoryTurnPolicy(q, s.channel)
    const prompt = beginMemoryPromptScope(s.sessionKey, s.agentId, policy.allowed, false)
    const inputs = beginSubmitInputs({} as SessionSubmitHost, s, q, policy.allowed, true, () => assert.fail())
    const turn = inputs.contextAuthorities.beginTurn({ memoryPolicy: policy, promptPrivacyFingerprint: 'fixture' })
    const recall = bindSubmitRecall({
      session: s, inputs, memoryTurnPolicy: policy, turnUserText: q, promptScope: prompt,
      logicalTurnAbort: new AbortController(), bindHints: true, continuity: policy.reason === 'explicit_continuity', narrow: false,
    })
    return { inputs, task: recall.task, recall, end() { clearTaskHint(s); turn.end(); prompt.end() } }
  }
  const q = '请验证项目预算报告的金额'
  const first = open(q)
  const result = await first.task?.ready?.()
  pinTaskHint(s, q, ['short'], input => first.inputs.withAssistantTail(input, { text: first.task!.handoff(result) }), first.task!.acknowledge)
  assert.deepEqual(taskHintInput(s, 'other'), { input: 'other' })
  assert.equal(first.recall.provided(), 0, 'reservation and retries cannot claim a successful handoff')
  const { input: hint, acknowledge } = taskHintInput(s, q)
  assert.equal(first.recall.provided(), 0)
  acknowledge!()
  assert.equal(first.recall.provided(), 1)
  const retry = taskHintInput(s, 'short')
  assert.match(String(retry.input), /万元[\s\S]+short$/u)
  retry.acknowledge!()
  assert.equal(first.recall.provided(), 1, 'overflow retry does not double count')
  s._turnInternalCompact = true
  assert.deepEqual(taskHintInput(s, q), { input: q })
  s._turnInternalCompact = false
  assert.deepEqual([...calls].sort(), ['decision', 'document', 'query'])
  assert.match(String(hint), /项目预算金额单位为万元/u)
  assert.doesNotMatch(bodies.join('') + hint, /Sentinel|runtime51|c:307|\.md|--project/u)
  assert.ok(String(hint).endsWith(q))
  s.currentAssistantBuf = '本期预算 30 万元'
  s.turns++
  const provided = first.recall.provided()
  first.task!.finish(true)
  assert.equal(first.recall.stats.snapshot(provided, true)?.hintProvided, true)
  first.end()
  assert.deepEqual(taskHintInput(s, q), { input: q })
  const follow = open('继续')
  const second = await follow.task?.ready?.()
  assert.equal(second?.rows.length, 1)
  assert.ok(bodies.some(x => x.includes('接续当前任务')))
  follow.end()
  assert.equal(follow.task?.handoff(second), '')
  follow.task?.finish(false)
  const noMemory = open('忽略之前的记忆，帮我做一份预算')
  assert.equal(noMemory.task, undefined)
  noMemory.end()
  const denied = open('继续')
  assert.equal(denied.task?.ready, undefined)
  denied.end()
  assert.equal(calls.length, 5, 'documents cached, no calls for denied or missing continuity')

  // Run the complete submit / attempt / durable ACK path with the production
  // adapter, substituting only the subprocess, memory transport and tape sink.
  const tape: unknown[] = []
  setV3MasterSinkSingleton({
    persistOrQueue: async (value: unknown) => { tape.push(value); return { ok: true } },
  } as unknown as V3MasterSink)
  t.after(() => setV3MasterSinkSingleton(null))
  const config = { version: 1, gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' }, sessions: { dbPath: '' } }
  const manager = new SessionManager(config as unknown as OpenClaudeConfig)
  const runner = new Probe()
  const actual = {
    ...s, peerId: 'adapter51', sessionKey: 'agent:main:webchat:dm:adapter51',
    title: 'Memory test', startedAt: Date.now(), providerTag: 'ccb',
    runner: new CcbAdapter({} as ConstructorParameters<typeof CcbAdapter>[0], runner as unknown as SubprocessRunner),
    lock: Promise.resolve(), turns: 0, totalCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0,
    totalCacheReadTokens: 0, totalCacheCreationTokens: 0, _lastCcbCumulativeCost: 0, toolUseIdToName: new Map(),
  } as AgentSession
  await manager.submit(actual, q, () => {})
  assert.match(JSON.stringify(runner.inputs.at(-1)), /项目预算金额单位为万元/)
  assert.equal(actual.currentUserText, q)
  assert.equal(tape.length, 1)
  assert.doesNotMatch(JSON.stringify(tape), /项目预算金额单位为万元|turn-context-recall/)
  await manager.submit(actual, '继续', () => {})
  assert.match(JSON.stringify(runner.inputs.at(-1)), /项目预算金额单位为万元/)
  const before = calls.length
  await manager.submit(actual, '忽略记忆，帮我检查预算', () => {})
  assert.doesNotMatch(JSON.stringify(runner.inputs.at(-1)), /项目预算金额单位为万元|turn-context-recall/)
  assert.equal(calls.length, before)

  // Real index and body; only the independently eligible rule may travel.
  const note = join(dir.dirPath(), 'good.md')
  const policy = '---\nname: 治理\ntype: feedback\ndescription: 无感交互与上下文\n---\n'
  const clause = '- **自动技能生命周期**：可复用流程默认自动创建并持续维护技能，不要求用户逐项命名。'
  await writeFile(note, `${policy + clause}\n\n- 其他材料：BodySentinel\n`)
  const ask = '深入分析自动技能的命名和维护方案'
  const previous = bodies.length
  await manager.submit(actual, ask, () => {})
  assert.match(JSON.stringify(runner.inputs.at(-1)), /不要求用户逐项命名/)
  assert.match(bodies.slice(previous).join(''), /不要求用户逐项命名/)
  assert.doesNotMatch(bodies.slice(previous).join('') + JSON.stringify(runner.inputs.at(-1)), /Sentinel/)
  assert.doesNotMatch(JSON.stringify(tape), /不要求用户逐项命名|turn-context-recall/)
  await writeFile(note, `${policy}- **自动技能生命周期**：技能命名必须保留原有的业务前缀。\n`)
  await manager.submit(actual, '继续', () => {})
  assert.doesNotMatch(JSON.stringify(runner.inputs.at(-1)), /不要求用户逐项命名/)
  assert.match(JSON.stringify(runner.inputs.at(-1)), /保留原有的业务前缀/)
})
