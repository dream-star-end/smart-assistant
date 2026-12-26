import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PiAdapter } from '../sessionManager.js'
import { PI_MCP_TOOL_TIMEOUT_SEC } from '../engine/piPlatform.js'
import type { EngineCreateOpts } from '../engine/registry.js'

const START = Date.UTC(2026, 11, 27)
const MAX_MS = PI_MCP_TOOL_TIMEOUT_SEC * 1000
const DELEGATE = 'mcp__openclaude_memory__delegate_task'

async function harness(t: TestContext, gatewayToken = 'fixture', denylist?: string) {
  t.mock.timers.enable({ apis: ['Date'], now: START })
  const home = mkdtempSync(join(tmpdir(), 'oc-pi-wait-'))
  const previous = process.env.OPENCLAUDE_HOME
  const disabled = process.env.OPENCLAUDE_MCP_MEMORY_DISABLE
  process.env.OPENCLAUDE_HOME = home
  if (denylist === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_MCP_MEMORY_DISABLE')
  else process.env.OPENCLAUDE_MCP_MEMORY_DISABLE = denylist
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = previous
    if (disabled === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_MCP_MEMORY_DISABLE')
    else process.env.OPENCLAUDE_MCP_MEMORY_DISABLE = disabled
    rmSync(home, { recursive: true, force: true })
  })
  const runner = new PiAdapter({
    model: 'pi-gemini-4-neon', sessionKey: 'agent:main:webchat:dm:pi-wait',
    agentId: 'main', agentBaseDir: home,
    config: { gateway: { port: 0, accessToken: gatewayToken } },
    agentMcpServers: [
      { id: 'build-host', command: 'node', tools: ['long-run', 'collide-a', 'collide_a'] },
      { id: 'api', type: 'http', url: 'https://example.invalid', tools: ['long-run'] },
    ],
  } as EngineCreateOpts, { skipAuthPrecheck: true })
  // Stub only the child, keeping launch projection, RPC parsing and turn settlement.
  const child = { killed: false, exitCode: null, stdin: { writable: false } }
  const { rpc } = runner as unknown as { rpc: {
    proc: typeof child
    start(): Promise<{ sessionId: null }>
    sendCommand(): Promise<{ success: true }>
    handleJsonLine(line: string): void
  } }
  rpc.start = async () => { rpc.proc = child; return { sessionId: null } }
  rpc.sendCommand = async () => ({ success: true })
  const run = runner.submitTurn({
    input: 'fixture', sessionTotals: { totalCostUSD: 0, turns: 0 },
    toolUseIdToName: new Map(), onEvent: () => {},
  })
  t.after(() => { run.end() })
  await run.submitted
  assert.ok(runner.isRunning)
  const feed = (type: string, data: object = {}) => rpc.handleJsonLine(JSON.stringify({ type, ...data }))
  const start = (toolCallId: string, toolName: string, args: object = {}) =>
    feed('tool_execution_start', { toolCallId, toolName, args })
  const end = (toolCallId: string, isError = false) =>
    feed('tool_execution_end', { toolCallId, isError, result: { content: [] } })
  return { runner, run, feed, start, end, child }
}

test('OCV5-1648: Pi tracks concurrent execution deadlines, never a proposal, update or replay', async t => {
  const { runner, feed, start, end } = await harness(t)
  feed('message_end', { message: {
    role: 'assistant', stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'd', name: DELEGATE, arguments: { goal: 'fixture' } }],
  } })
  assert.equal(runner.pendingToolCalls, 1)
  assert.equal(runner.toolWaitUntil, undefined)
  start('d', DELEGATE, { goal: 'fixture' })
  assert.equal(runner.toolWaitUntil, START + MAX_MS)
  t.mock.timers.tick(60_000)
  feed('tool_execution_update', { toolCallId: 'd' })
  start('d', DELEGATE)
  start('b', 'bash', { command: 'build', timeout: 1200 })
  end('unrelated')
  assert.equal(runner.toolWaitUntil, START + MAX_MS)
  end('d', true)
  start('d', DELEGATE)
  assert.equal(runner.toolWaitUntil, START + 1_260_000)
  t.mock.timers.tick(MAX_MS)
  assert.equal(runner.toolWaitUntil, START + 1_260_000, 'the watchdog owns reply grace after expiry')
  end('b')
  assert.equal(runner.toolWaitUntil, undefined)
  start('review', 'mcp__openclaude_memory__consult_advisor')
  assert.equal(runner.toolWaitUntil, Date.now() + 600_000)
  feed('auto_retry_start')
  assert.equal(runner.toolWaitUntil, undefined)
  feed('turn_start')
  start('review', 'mcp__openclaude_memory__consult_advisor')
  assert.equal(runner.toolWaitUntil, undefined)
  start('build', 'mcp__build_host__long_run')
  assert.equal(runner.toolWaitUntil, Date.now() + MAX_MS)
  feed('agent_end')
  start('late', DELEGATE)
  assert.equal(runner.toolWaitUntil, undefined)
  feed('agent_settled')
  assert.equal(runner.isRunning, false)
})

test('Pi only trusts mounted, unambiguous stdio tool names and a bounded native bash timeout', async t => {
  const { runner, start, child } = await harness(t, '')
  for (const name of [
    DELEGATE, 'delegate_task', 'mcp__api__long_run', 'mcp__build_host__unknown',
    'mcp__build_host__collide_a', 'read', 'bash_other',
  ]) start(name, name, { command: 'build', timeout: 3600 })
  for (const timeout of ['1200', 0, -1, 2_147_484, undefined]) {
    start(String(timeout), 'bash', { command: 'sleep 3600', timeout })
  }
  start('missing-command', 'bash', { timeout: 3600 })
  start(' ', 'bash', { command: 'build', timeout: 3600 })
  assert.equal(runner.toolWaitUntil, undefined)
  start('real', 'bash', { command: 'build', timeout: 7200 })
  assert.equal(runner.toolWaitUntil, START + MAX_MS)
  child.killed = true
  assert.equal(runner.toolWaitUntil, undefined)
})

test('disabled memory tools never buy a wait, even when the bridge is mounted', async t => {
  const { runner, start } = await harness(t, 'fixture', ' other, delegate_task , ')
  start('disabled', DELEGATE)
  assert.equal(runner.toolWaitUntil, undefined)
  start('enabled', 'mcp__openclaude_memory__delegate_tasks')
  assert.equal(runner.toolWaitUntil, START + MAX_MS)
})

test('Pi cancels the wait immediately on user stop, without waiting for RPC abort acknowledgement', async t => {
  const { runner, start } = await harness(t)
  start('d', DELEGATE)
  assert.equal(runner.toolWaitUntil, START + MAX_MS)
  assert.ok(runner.interrupt('user'))
  assert.equal(runner.toolWaitUntil, undefined)
})

test('Pi RPC noise, duplicate starts and completed calls cannot refresh either clock', async t => {
  const { runner, feed, start, end } = await harness(t)
  let pulses = 0
  runner.on('activity', () => { pulses++ })
  start('bound', DELEGATE)
  t.mock.timers.tick(900_000)
  start('bound', DELEGATE)
  feed('response', { id: 'not-pending' })
  feed('unknown')
  feed('tool_execution_update', { toolCallId: 'absent' })
  assert.equal(pulses, 1)
  assert.equal(runner.lastActivityAt, START)
  feed('tool_execution_update', { toolCallId: 'bound', partialResult: { content: ['progress'] } })
  end('bound')
  t.mock.timers.tick(600_000)
  end('bound')
  start('bound', DELEGATE)
  assert.equal(pulses, 3)
  assert.equal(runner.lastActivityAt, START + 900_000)
  assert.equal(runner.toolWaitUntil, undefined)
})
