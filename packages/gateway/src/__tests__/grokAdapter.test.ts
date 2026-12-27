/**
 * Official Grok headless adapter contract without network credentials.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/grokAdapter.test.ts
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { describe, test } from 'node:test'

import { classifyToolFailure, synthesizeEmptyFailedToolPreview } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { GrokAdapter, readLatestGrokNativeHandoff, _internals } from '../engine/grokAdapter.js'
import type { EngineBillingEvent, EngineEvent } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'

const TOKEN = 'a'.repeat(64)
const REQUEST_ID = 'b'.repeat(32)
const TURN_KEY = 'c'.repeat(64)

function config(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
    defaults: { model: 'grok-build' },
  } as unknown as OpenClaudeConfig
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = value
}

function createOpts(cwd: string): EngineCreateOpts {
  return {
    sessionKey: 'agent:main:webchat:dm:grok-test',
    agentId: 'main',
    agentBaseDir: cwd,
    config: config(),
    model: 'grok-build',
    effortLevel: 'high',
    resumeSessionId: 'prior-session',
  } as EngineCreateOpts
}

describe('GrokAdapter', () => {
  test('allows three minutes for cold first stdout before a resume fallback', () => {
    assert.equal(_internals.FIRST_STDOUT_DEFAULT_MS, 180_000)
  })

  test('runs official grok-build headless stream through an opaque route and reports exact cumulative usage', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-adapter-'))
    const fake = path.join(dir, 'fake-grok.cjs')
    const capture = path.join(dir, 'capture.json')
    await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const promptFile = argv[argv.indexOf('--prompt-file') + 1]
const prompt = fs.readFileSync(promptFile, 'utf8')
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ argv, promptFile, promptMode: fs.statSync(promptFile).mode & 0o777, prompt, env: {
  XAI_API_KEY: process.env.XAI_API_KEY,
  GROK_XAI_API_BASE_URL: process.env.GROK_XAI_API_BASE_URL,
  GROK_CLI_CHAT_PROXY_BASE_URL: process.env.GROK_CLI_CHAT_PROXY_BASE_URL,
  GROK_MODELS_BASE_URL: process.env.GROK_MODELS_BASE_URL,
  GROK_MODELS_LIST_URL: process.env.GROK_MODELS_LIST_URL,
  GROK_HOME: process.env.GROK_HOME,
  OPENCLAUDE_ENGINE: process.env.OPENCLAUDE_ENGINE,
  PATH: process.env.PATH,
  OPENCLAUDE_V3_CONTAINER_TOKEN: process.env.OPENCLAUDE_V3_CONTAINER_TOKEN,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  OPENCLAUDE_GATEWAY_TOKEN: process.env.OPENCLAUDE_GATEWAY_TOKEN,
} }))
for (const event of [
  { type: 'thought', data: 'checking' },
  { type: 'text', data: 'before ' },
  { type: 'tool_call', toolCallId: 'tool-1', toolName: 'read_file', status: 'in_progress', rawInput: { path: 'a.ts' } },
  { type: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: { lines: 42 } },
  { type: 'text', data: 'done' },
  { type: 'usage', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 1 } },
  { type: 'end', stopReason: 'end_turn', sessionId: 'next-session', num_turns: 2, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 2, reasoning_tokens: 3, total_tokens: 37 } },
]) console.log(JSON.stringify(event))
`)
    await chmod(fake, 0o755)

    const previousBin = process.env.OC_GROK_CLI_BIN
    const previousHome = process.env.OPENCLAUDE_HOME
    const previousCapture = process.env.FAKE_GROK_CAPTURE
    const previousContainerToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
    process.env.OC_GROK_CLI_BIN = fake
    process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
    process.env.FAKE_GROK_CAPTURE = capture
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'must-not-leak'
    try {
      const adapter = new GrokAdapter(createOpts(dir))
      const baseUrl = `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`
      adapter.setGrokRoute({ baseUrl, routeToken: TOKEN })
      const events: EngineEvent[] = []
      const billings: EngineBillingEvent[] = []
      adapter.on('billing', (event: EngineBillingEvent) => billings.push(event))
      adapter.on('error', () => {})
      const totals = { totalCostUSD: 0, turns: 0 }
      const run = adapter.submitTurn({
        input: 'fix it',
        requestId: REQUEST_ID,
        turnKey: TURN_KEY,
        assistantMessageId: 'asst-1',
        thinkingMessageId: 'think-1',
        onEvent: (event) => events.push(event),
        sessionTotals: totals,
        toolUseIdToName: new Map(),
      })
      await run.submitted
      const summary = await run.summary
      await adapter.waitForOutputDrain()

      assert.ok(summary)
      assert.equal(summary.assistantText, 'before done')
      assert.equal(summary.thinkingText, 'checking')
      assert.deepEqual(summary.assistantSegments.map((segment) => segment.text), ['before ', 'done'])
      const textIds = events
        .filter((event) => event.kind === 'block' && event.block.kind === 'text')
        .map((event) => (event.kind === 'block' && event.block.kind === 'text' ? event.block.messageId : undefined))
      const thinkIds = events
        .filter((event) => event.kind === 'block' && event.block.kind === 'thinking')
        .map((event) => (event.kind === 'block' && event.block.kind === 'thinking' ? event.block.messageId : undefined))
      assert.deepEqual(textIds, ['asst-1-s0', 'asst-1-s1'])
      assert.deepEqual(thinkIds, ['think-1-s0'])
      assert.equal(summary.numTurns, 2)
      assert.deepEqual(summary.usage, {
        cost: 0,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 20,
        cacheCreationTokens: 2,
        totalTokens: 37,
      })
      assert.equal(summary.tools[0]?.toolName, 'Read')
      assert.equal(summary.tools[0]?.output, '{"lines":42}')
      assert.equal(summary.tools[0]?.completed, true)
      assert.equal(
        (summary.tools[0]?.inputJson as { file_path?: string } | null)?.file_path,
        'a.ts',
      )
      assert.equal(adapter.nativeSessionId, 'next-session')
      assert.equal(totals.turns, 1)
      assert.ok(events.some((event) => event.kind === 'final' && event.meta?.cacheCreationTokens === 2))
      assert.deepEqual(billings.map((event) => ({ requestId: event.requestId, turnKey: event.turnKey, status: event.status, usage: event.usage })), [{
        requestId: REQUEST_ID,
        turnKey: TURN_KEY,
        status: 'success',
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 2,
          reasoning_output_tokens: 3,
        },
      }])

      const captured = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[]; promptFile: string; promptMode: number; prompt: string; env: Record<string, string> }
      assert.deepEqual(captured.argv.slice(0, 4), ['--agent', 'grok-build', '--model', 'grok-4.7'])
      assert.match(captured.prompt, /OpenClaude Platform Context \(Grok adapter\)/)
      assert.match(captured.prompt, /fix it/)
      assert.equal(captured.promptMode, 0o600)
      assert.equal(captured.argv.includes('-p'), false)
      assert.equal(captured.argv.includes('--prompt-file'), true)
      await assert.rejects(readFile(captured.promptFile), /ENOENT/)
      assert.ok(captured.argv.includes('--resume'))
      assert.equal(captured.argv[captured.argv.indexOf('--resume') + 1], 'prior-session')
      assert.equal(captured.argv[captured.argv.indexOf('--reasoning-effort') + 1], 'high')
      assert.equal(captured.env.XAI_API_KEY, TOKEN)
      assert.equal(captured.env.GROK_XAI_API_BASE_URL, baseUrl)
      assert.equal(captured.env.GROK_CLI_CHAT_PROXY_BASE_URL, baseUrl)
      assert.equal(captured.env.GROK_MODELS_BASE_URL, baseUrl)
      assert.equal(captured.env.GROK_MODELS_LIST_URL, `${baseUrl}/models`)
      assert.match(captured.env.GROK_HOME, /grok-build\/caller\/[0-9a-f]{16}$/)
      assert.equal(
        await realpath(path.join(captured.env.GROK_HOME, 'sessions')),
        path.join(process.env.OPENCLAUDE_HOME!, 'grok-build', 'sessions'),
      )
      assert.equal(captured.env.OPENCLAUDE_ENGINE, 'grok')
      assert.equal(captured.env.PATH, '/run/oc/platform/current/bin:/usr/local/bin:/usr/bin:/bin')
      assert.equal(captured.env.OPENCLAUDE_V3_CONTAINER_TOKEN, undefined)
      assert.equal(captured.env.HTTPS_PROXY, undefined)
      adapter.clearSessionId()
      assert.equal(adapter.nativeSessionId, null)
      const fresh = adapter.submitTurn({
        input: 'continue fresh',
        requestId: 'd'.repeat(32),
        turnKey: 'e'.repeat(64),
        assistantMessageId: 'asst-2',
        thinkingMessageId: 'think-2',
        onEvent: () => {},
        sessionTotals: totals,
        toolUseIdToName: new Map(),
      })
      await fresh.submitted
      await fresh.summary
      await adapter.waitForOutputDrain()
      const freshCapture = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[] }
      assert.equal(freshCapture.argv.includes('--resume'), false)
      const managedConfig = await readFile(path.join(captured.env.GROK_HOME, 'config.toml'), 'utf8')
      assert.match(managedConfig, /\[shell_environment_policy\]/)
      assert.match(managedConfig, /exclude = \["XAI_\*", "GROK_\*"\]/)
      assert.equal(managedConfig.includes('mcp_servers'), false)
    } finally {
      if (previousBin === undefined) delete process.env.OC_GROK_CLI_BIN; else process.env.OC_GROK_CLI_BIN = previousBin
      if (previousHome === undefined) delete process.env.OPENCLAUDE_HOME; else process.env.OPENCLAUDE_HOME = previousHome
      if (previousCapture === undefined) delete process.env.FAKE_GROK_CAPTURE; else process.env.FAKE_GROK_CAPTURE = previousCapture
      if (previousContainerToken === undefined) delete process.env.OPENCLAUDE_V3_CONTAINER_TOKEN; else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = previousContainerToken
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('passes prompts larger than Linux MAX_ARG_STRLEN through a protected file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-large-prompt-'))
    const fake = path.join(dir, 'fake-grok.cjs')
    const capture = path.join(dir, 'capture.json')
    await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const promptFile = argv[argv.indexOf('--prompt-file') + 1]
const prompt = fs.readFileSync(promptFile, 'utf8')
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ argv, promptFile, promptBytes: Buffer.byteLength(prompt) }))
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', usage: { input_tokens: 1, output_tokens: 1 } }))
`)
    await chmod(fake, 0o755)
    const previousBin = process.env.OC_GROK_CLI_BIN
    const previousCapture = process.env.FAKE_GROK_CAPTURE
    process.env.OC_GROK_CLI_BIN = fake
    process.env.FAKE_GROK_CAPTURE = capture
    try {
      const adapter = new GrokAdapter(createOpts(dir))
      adapter.setGrokRoute({
        baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
        routeToken: TOKEN,
      })
      adapter.on('error', () => {})
      const largeInput = `large-prompt-sentinel:${'x'.repeat(256 * 1024)}`
      const run = adapter.submitTurn({
        input: largeInput,
        requestId: REQUEST_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      assert.ok(await run.summary)
      await adapter.waitForOutputDrain()
      const captured = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[]; promptFile: string; promptBytes: number }
      assert.ok(captured.promptBytes > 256 * 1024)
      assert.equal(JSON.stringify(captured.argv).includes('large-prompt-sentinel'), false)
      await assert.rejects(readFile(captured.promptFile), /ENOENT/)
    } finally {
      restoreEnv('OC_GROK_CLI_BIN', previousBin)
      restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('OCV5-460: the whole request reaches Grok inline as one user_query and the CLI is told not to offload it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-inline-prompt-'))
    const fake = path.join(dir, 'fake-grok.cjs')
    const capture = path.join(dir, 'capture.json')
    await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const prompt = fs.readFileSync(argv[argv.indexOf('--prompt-file') + 1], 'utf8')
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ argv, prompt }))
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', usage: { input_tokens: 1, output_tokens: 1 } }))
`)
    await chmod(fake, 0o755)
    const previousBin = process.env.OC_GROK_CLI_BIN
    const previousCapture = process.env.FAKE_GROK_CAPTURE
    process.env.OC_GROK_CLI_BIN = fake
    process.env.FAKE_GROK_CAPTURE = capture
    try {
      const adapter = new GrokAdapter(createOpts(dir))
      adapter.setGrokRoute({
        baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
        routeToken: TOKEN,
      })
      adapter.on('error', () => {})
      // Past the CLI's ~20 KB inline limit, with the user's words at the very end.
      const userText = `${'平台说明之后的用户原话。'.repeat(2_000)}inline-request-sentinel`
      const run = adapter.submitTurn({
        input: userText,
        requestId: REQUEST_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      assert.ok(await run.summary)
      await adapter.waitForOutputDrain()
      const captured = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[]; prompt: string }
      assert.ok(captured.argv.includes('--verbatim'))
      assert.equal(captured.argv[captured.argv.indexOf('--verbatim') - 2], '--prompt-file')
      assert.ok(Buffer.byteLength(captured.prompt) > 20 * 1024)
      assert.ok(captured.prompt.startsWith('<user_query>\n# OpenClaude Platform Context (Grok adapter)'))
      assert.ok(captured.prompt.endsWith(`${userText}\n</user_query>`))
      assert.equal(captured.prompt.split('<user_query>').length, 2)
    } finally {
      restoreEnv('OC_GROK_CLI_BIN', previousBin)
      restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('fails closed before spawn when the master-owned route is missing', async () => {
    const adapter = new GrokAdapter(createOpts(tmpdir()))
    adapter.on('error', () => {})
    const run = adapter.submitTurn({
      input: 'must not run',
      requestId: REQUEST_ID,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await assert.rejects(run.submitted, /GROK_ROUTE_REQUIRED/)
    assert.equal(await run.summary, null)
  })

  test('normalizes the official cancelled end event into an interrupted error billing result', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-cancel-'))
    const fake = path.join(dir, 'fake-grok-cancel.cjs')
    const ready = path.join(dir, 'ready')
    await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const hold = setInterval(() => {}, 1000)
process.on('SIGINT', () => {
  fs.writeSync(1, JSON.stringify({ type: 'end', stopReason: 'cancelled', sessionId: 'cancelled-session', num_turns: 1, usage: { input_tokens: 9, output_tokens: 1 } }) + '\\n')
  clearInterval(hold)
})
fs.writeFileSync(process.env.FAKE_GROK_READY, 'ready')
`)
    await chmod(fake, 0o755)
    const previousBin = process.env.OC_GROK_CLI_BIN
    const previousReady = process.env.FAKE_GROK_READY
    process.env.OC_GROK_CLI_BIN = fake
    process.env.FAKE_GROK_READY = ready
    try {
      const adapter = new GrokAdapter(createOpts(dir))
      adapter.setGrokRoute({
        baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
        routeToken: TOKEN,
      })
      const billings: EngineBillingEvent[] = []
      adapter.on('billing', (event: EngineBillingEvent) => billings.push(event))
      adapter.on('error', () => {})
      const run = adapter.submitTurn({
        input: 'stop me',
        requestId: REQUEST_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      try {
        await waitUntil(() => existsSync(ready), 3_000, 'Grok SIGINT handler installed')
      } catch (error) {
        await adapter.shutdown()
        throw error
      }
      assert.equal(adapter.interrupt(), true)
      const summary = await run.summary
      await adapter.waitForOutputDrain()
      assert.equal(summary?.stopReason, 'interrupted')
      assert.equal(summary?.isError, true)
      assert.equal(summary?.errorDetail, 'Grok turn cancelled')
      const billing = billings[0]
      assert.ok(billing)
      assert.equal(billing.status, 'error')
      assert.equal(billing.terminalCode, 'USER_CANCELLED')
      assert.equal(billing.usage?.input_tokens, 9)
    } finally {
      if (previousBin === undefined) delete process.env.OC_GROK_CLI_BIN; else process.env.OC_GROK_CLI_BIN = previousBin
      if (previousReady === undefined) delete process.env.FAKE_GROK_READY; else process.env.FAKE_GROK_READY = previousReady
      await rm(dir, { recursive: true, force: true })
    }
  })

  // A tool child that escapes the CLI's process group keeps this turn's stdout
  // open, so 'close' never fires. Shutdown used to await that barrier forever,
  // leaving the turn without a terminal state and the client stuck in
  // "stopping".
  test('shutdown gives up on a descendant that keeps stdout open', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-escaped-'))
    const fake = path.join(dir, 'fake-grok-escaped.cjs')
    const escapedPidFile = path.join(dir, 'escaped.pid')
    await writeFile(fake, `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const escaped = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
  { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
escaped.unref()
fs.writeFileSync(process.env.FAKE_GROK_ESCAPED_PID, String(escaped.pid))
setInterval(() => {}, 1000)
`)
    await chmod(fake, 0o755)
    const previousBin = process.env.OC_GROK_CLI_BIN
    const previousPidFile = process.env.FAKE_GROK_ESCAPED_PID
    const previousGrace = process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS
    const previousFinal = process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS
    process.env.OC_GROK_CLI_BIN = fake
    process.env.FAKE_GROK_ESCAPED_PID = escapedPidFile
    process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS = '150'
    process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS = '150'
    let escapedPid: number | undefined
    try {
      const adapter = new GrokAdapter(createOpts(dir))
      adapter.setGrokRoute({
        baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
        routeToken: TOKEN,
      })
      adapter.on('error', () => {})
      const run = adapter.submitTurn({
        input: 'turn that escapes its process group',
        requestId: REQUEST_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await run.submitted
      for (let i = 0; i < 200 && escapedPid === undefined; i += 1) {
        try {
          escapedPid = Number.parseInt(await readFile(escapedPidFile, 'utf8'), 10)
        } catch {
          await new Promise<void>((ready) => setTimeout(ready, 25))
        }
      }
      assert.ok(escapedPid, 'the fake CLI never spawned its escaped descendant')

      adapter.interrupt()
      const started = Date.now()
      await adapter.shutdown()
      await adapter.waitForOutputDrain()
      const elapsed = Date.now() - started
      assert.ok(elapsed < 10_000, `shutdown must be bounded, took ${elapsed}ms`)
      assert.equal(adapter.isRunning, false)
      assert.equal(process.kill(escapedPid, 0), true)
    } finally {
      if (escapedPid) {
        try { process.kill(escapedPid, 'SIGKILL') } catch { /* already reaped */ }
      }
      restoreEnv('OC_GROK_CLI_BIN', previousBin)
      restoreEnv('FAKE_GROK_ESCAPED_PID', previousPidFile)
      restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS', previousGrace)
      restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS', previousFinal)
      await rm(dir, { recursive: true, force: true })
    }
  })

  // Giving up on a process hands it to the OS but keeps the adapter alive for
  // the next turn. The abandoned turn's 'close' can then fire hours later,
  // when the barrier it would resolve and the `active` context it would clear
  // belong to a live turn — freezing that turn's transcript mid-stream.
  test('a late close from an abandoned turn cannot settle the next one', { timeout: 20_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-late-close-'))
    const escaping = path.join(dir, 'fake-grok-escaping.cjs')
    const surviving = path.join(dir, 'fake-grok-surviving.cjs')
    const escapedPidFile = path.join(dir, 'escaped.pid')
    await writeFile(escaping, `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const escaped = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
  { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
escaped.unref()
fs.writeFileSync(process.env.FAKE_GROK_ESCAPED_PID, String(escaped.pid))
setInterval(() => {}, 1000)
`)
    await writeFile(surviving, `#!/usr/bin/env node
setInterval(() => {}, 1000)
`)
    await chmod(escaping, 0o755)
    await chmod(surviving, 0o755)
    const previousBin = process.env.OC_GROK_CLI_BIN
    const previousPidFile = process.env.FAKE_GROK_ESCAPED_PID
    const previousGrace = process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS
    const previousFinal = process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS
    process.env.FAKE_GROK_ESCAPED_PID = escapedPidFile
    process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS = '150'
    process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS = '150'
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    let escapedPid: number | undefined
    try {
      process.env.OC_GROK_CLI_BIN = escaping
      const abandoned = adapter.submitTurn({
        input: 'turn whose descendant never lets go of stdout',
        requestId: REQUEST_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await abandoned.submitted
      for (let i = 0; i < 200 && escapedPid === undefined; i += 1) {
        try {
          escapedPid = Number.parseInt(await readFile(escapedPidFile, 'utf8'), 10)
        } catch {
          await new Promise<void>((ready) => setTimeout(ready, 25))
        }
      }
      assert.ok(escapedPid, 'the fake CLI never spawned its escaped descendant')
      adapter.interrupt()
      await adapter.shutdown()

      process.env.OC_GROK_CLI_BIN = surviving
      const live = adapter.submitTurn({
        input: 'the turn that must not be settled by its predecessor',
        requestId: REQUEST_ID,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await live.submitted

      // Whatever the abandoned CLI was still holding is released now.
      process.kill(escapedPid, 'SIGKILL')
      escapedPid = undefined

      const stillOpen = Symbol('still-open')
      const settled: unknown = await Promise.race([
        adapter.waitForOutputDrain().then(() => 'drained'),
        new Promise((late) => setTimeout(() => late(stillOpen), 500)),
      ])
      assert.equal(settled, stillOpen, 'the abandoned turn resolved the live turn\'s close barrier')
      assert.equal(adapter.isRunning, true)
      assert.equal(live.finalized, false)
      live.end()
    } finally {
      if (escapedPid) {
        try { process.kill(escapedPid, 'SIGKILL') } catch { /* already reaped */ }
      }
      await adapter.shutdown().catch(() => {})
      restoreEnv('OC_GROK_CLI_BIN', previousBin)
      restoreEnv('FAKE_GROK_ESCAPED_PID', previousPidFile)
      restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS', previousGrace)
      restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS', previousFinal)
      await rm(dir, { recursive: true, force: true })
    }
  })
})


test('grok-build-fast uses its own GROK_HOME and does not resume a standard session', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-fast-home-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  const capture = path.join(dir, 'capture.json')
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ argv, home: process.env.GROK_HOME }))
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 } }))
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousCapture = process.env.FAKE_GROK_CAPTURE
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  process.env.FAKE_GROK_CAPTURE = capture
  const baseHome = path.join(process.env.OPENCLAUDE_HOME, 'grok-build')
  await mkdir(baseHome, { recursive: true })
  await writeFile(path.join(baseHome, 'models_cache.json'), JSON.stringify({
    fetched_at: '2026-09-22T00:00:00Z',
    origin: 'http://old.example/models',
    models: {
      'grok-4.7-build-fast': { info: { id: 'grok-4.7-build-fast', base_url: 'http://old.example' }, api_key: 'nope' },
    },
  }))
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    adapter.setResumeSessionId('prior-session')
    adapter.setModel('grok-build-fast')
    const run = adapter.submitTurn({
      input: 'fast',
      requestId: REQUEST_ID,
      turnKey: TURN_KEY,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    await run.summary
    const captured = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[]; home: string }
    assert.equal(captured.argv[captured.argv.indexOf('--model') + 1], 'grok-4.7-build-fast')
    assert.equal(captured.argv.includes('--resume'), false)
    assert.match(captured.home, /grok-build\/caller\/[0-9a-f]{16}\/fast$/)
    assert.equal(
      await realpath(path.join(captured.home, 'sessions')),
      path.join(baseHome, 'fast', 'sessions'),
    )
    const seeded = JSON.parse(await readFile(path.join(captured.home, 'models_cache.json'), 'utf8')) as {
      models: Record<string, { api_key: string | null }>
    }
    assert.ok(seeded.models['grok-4.7-build-fast'])
    assert.equal(seeded.models['grok-4.7-build-fast']?.api_key, null)
    assert.equal((seeded as { origin?: string }).origin, `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1/models`)
  } finally {
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
    await rm(dir, { recursive: true, force: true })
  }
})

test('projects openclaude-memory into GROK_HOME when a gateway token is present', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-mcp-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  const capture = path.join(dir, 'capture.json')
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const promptFile = argv[argv.indexOf('--prompt-file') + 1]
const prompt = fs.readFileSync(promptFile, 'utf8')
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ argv, prompt, home: process.env.GROK_HOME }))
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 } }))
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousCapture = process.env.FAKE_GROK_CAPTURE
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  process.env.FAKE_GROK_CAPTURE = capture
  try {
    const opts = createOpts(dir)
    opts.config = {
      ...opts.config,
      gateway: { ...opts.config.gateway, port: 18790, accessToken: 'bearer-must-not-enter-argv' },
    }
    const adapter = new GrokAdapter(opts)
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18790/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    const run = adapter.submitTurn({
      input: 'use memory',
      requestId: REQUEST_ID,
      turnKey: TURN_KEY,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    await run.summary
    const captured = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[]; prompt: string; home: string }
    assert.match(captured.prompt, /use memory/)
    assert.equal(captured.prompt.includes('bearer-must-not-enter-argv'), false)
    assert.equal(JSON.stringify(captured.argv).includes('bearer-must-not-enter-argv'), false)
    assert.match(captured.home, /grok-build\/caller\/[0-9a-f]{16}$/)
    const managedConfig = await readFile(path.join(captured.home, 'config.toml'), 'utf8')
    assert.match(managedConfig, /\[mcp_servers\."openclaude-memory"\]/)
    assert.equal(managedConfig.includes('bearer-must-not-enter-argv'), false)
    const tokenPath = managedConfig.match(/OPENCLAUDE_GATEWAY_TOKEN_FILE = "([^"]+)"/)?.[1]
    assert.ok(tokenPath)
    assert.equal(await readFile(tokenPath!, 'utf8'), 'bearer-must-not-enter-argv')
  } finally {
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
    await rm(dir, { recursive: true, force: true })
  }
})

async function waitUntil(pred: () => boolean, ms: number, label: string): Promise<void> {
  const started = Date.now()
  while (!pred()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('does not keepalive-refresh activity before the first stdout byte', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-keepalive-pre-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  await writeFile(fake, `#!/usr/bin/env node
setTimeout(() => {
  console.log(JSON.stringify({
    type: 'end',
    stopReason: 'end_turn',
    sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },
  }))
}, 400)
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  _internals.setProcessKeepaliveTestHooks({ intervalMs: 40 })
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    const activity = { count: 0 }
    adapter.on('activity', () => { activity.count += 1 })
    adapter.on('error', () => {})
    const run = adapter.submitTurn({
      input: 'think silently',
      requestId: REQUEST_ID,
      turnKey: TURN_KEY,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    await waitUntil(() => adapter.isRunning, 3_000, 'grok process running')
    const countAfterStart = activity.count
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(
      activity.count,
      countAfterStart,
      `keepalive must not emit before first stdout, got ${activity.count - countAfterStart} extra`,
    )
    const summary = await run.summary
    await adapter.waitForOutputDrain()
    assert.ok(summary)
  } finally {
    _internals.setProcessKeepaliveTestHooks(null)
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    await rm(dir, { recursive: true, force: true })
  }
})

test('refreshes lastActivityAt after first stdout while the Grok CLI pid is alive', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-keepalive-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  await writeFile(fake, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'thought', data: 'holding' }))
setTimeout(() => {
  console.log(JSON.stringify({
    type: 'end',
    stopReason: 'end_turn',
    sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },
  }))
}, 900)
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  _internals.setProcessKeepaliveTestHooks({ intervalMs: 40 })
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    const activity = { count: 0 }
    adapter.on('activity', () => { activity.count += 1 })
    adapter.on('error', () => {})
    const run = adapter.submitTurn({
      input: 'think silently',
      requestId: REQUEST_ID,
      turnKey: TURN_KEY,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    await waitUntil(() => adapter.isRunning, 3_000, 'grok process running')
    await waitUntil(() => activity.count >= 1, 3_000, 'first stdout activity')
    const activityAt = adapter.lastActivityAt
    const countAfterStart = activity.count
    await waitUntil(() => activity.count - countAfterStart >= 2, 3_000, 'two real keepalives')
    assert.ok(
      activity.count - countAfterStart >= 2,
      `expected periodic keepalive activity, got ${activity.count - countAfterStart} extra emits`,
    )
    assert.ok(adapter.lastActivityAt > activityAt, 'keepalive must refresh lastActivityAt')
    const summary = await run.summary
    await adapter.waitForOutputDrain()
    assert.ok(summary)
    const countAfterClose = activity.count
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(activity.count, countAfterClose, 'keepalive must stop after the CLI exits')
  } finally {
    _internals.setProcessKeepaliveTestHooks(null)
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    await rm(dir, { recursive: true, force: true })
  }
})

test('late close of an abandoned Grok turn does not stop the next turn keepalive', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-keepalive-late-'))
  const hanging = path.join(dir, 'fake-grok-hanging.cjs')
  await writeFile(hanging, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'thought', data: 'live' }))
setInterval(() => {}, 1000)
`)
  await chmod(hanging, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousGrace = process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS
  const previousFinal = process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS
  process.env.OC_GROK_CLI_BIN = hanging
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS = '80'
  process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS = '80'
  _internals.setProcessKeepaliveTestHooks({ intervalMs: 40 })
  const adapter = new GrokAdapter(createOpts(dir))
  adapter.setGrokRoute({
    baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
    routeToken: TOKEN,
  })
  adapter.on('error', () => {})
  try {
    const abandoned = adapter.submitTurn({
      input: 'abandoned hang',
      requestId: REQUEST_ID,
      turnKey: TURN_KEY,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await abandoned.submitted
    await waitUntil(() => adapter.isRunning, 3_000, 'first grok running')
    adapter.interrupt()
    await adapter.shutdown()

    const live = adapter.submitTurn({
      input: 'live hang',
      requestId: REQUEST_ID,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    const activity = { count: 0 }
    adapter.on('activity', () => { activity.count += 1 })
    await live.submitted
    await waitUntil(() => adapter.isRunning, 3_000, 'second grok running')
    await waitUntil(() => activity.count >= 1, 3_000, 'live stdout activity')
    const activityAt = adapter.lastActivityAt
    const countAfterStdout = activity.count
    await waitUntil(() => activity.count - countAfterStdout >= 2, 3_000, 'two real keepalives')
    assert.ok(adapter.lastActivityAt > activityAt, 'live turn keepalive must keep ticking after abandoned close')
    assert.ok(activity.count - countAfterStdout >= 2, `expected live keepalive emits, got ${activity.count - countAfterStdout}`)
    live.end()
    await adapter.shutdown()
  } finally {
    _internals.setProcessKeepaliveTestHooks(null)
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS', previousGrace)
    restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS', previousFinal)
    await rm(dir, { recursive: true, force: true })
  }
})

test('interrupt without end drops nativeId so the next turn does not --resume', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-interrupt-resume-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  const capture = path.join(dir, 'capture.json')
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ argv }))
if (process.env.FAKE_GROK_HANG === '1') {
  setInterval(() => {}, 1000)
  return
}
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'fresh-after-stop', usage: { input_tokens: 1, output_tokens: 1 } }))
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousCapture = process.env.FAKE_GROK_CAPTURE
  const previousHang = process.env.FAKE_GROK_HANG
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  process.env.FAKE_GROK_CAPTURE = capture
  process.env.FAKE_GROK_HANG = '1'
  const previousGrace = process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS
  const previousFinal = process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS
  process.env.OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS = '80'
  process.env.OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS = '80'
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    const first = adapter.submitTurn({
      input: 'hang then stop',
      requestId: REQUEST_ID,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await first.submitted
    await waitUntil(() => adapter.isRunning, 3_000, 'first grok running')
    assert.equal(adapter.interrupt(), true)
    await adapter.shutdown()
    await first.summary
    assert.equal(adapter.nativeSessionId, null)
    process.env.FAKE_GROK_HANG = '0'
    const second = adapter.submitTurn({
      input: 'continue',
      requestId: 'd'.repeat(32),
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await second.submitted
    await second.summary
    await adapter.waitForOutputDrain()
    const captured = JSON.parse(await readFile(capture, 'utf8')) as { argv: string[] }
    assert.equal(captured.argv.includes('--resume'), false)
  } finally {
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
    restoreEnv('FAKE_GROK_HANG', previousHang)
    restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS', previousGrace)
    restoreEnv('OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS', previousFinal)
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume with no stdout retries the same turn without --resume', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-resume-watchdog-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  const capture = path.join(dir, 'capture.json')
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const capturePath = process.env.FAKE_GROK_CAPTURE
fs.appendFileSync(capturePath, JSON.stringify(argv) + '\\n')
try { fs.fsyncSync(fs.openSync(capturePath, 'r+')) } catch {}
if (argv.includes('--resume')) {
  setInterval(() => {}, 1000)
  return
}
console.log(JSON.stringify({ type: 'text', data: 'cold start' }))
console.log(JSON.stringify({
  type: 'end',
  stopReason: 'end_turn',
  sessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },
}))
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousCapture = process.env.FAKE_GROK_CAPTURE
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  process.env.FAKE_GROK_CAPTURE = capture
  _internals.setProcessKeepaliveTestHooks({ intervalMs: 40, firstStdoutMs: 80 })
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    const spawns: Array<{ resumed?: boolean; argv?: string[] }> = []
    const sessionIds: string[] = []
    adapter.on('spawn', (info: { resumed?: boolean; argv?: string[] }) => { spawns.push(info) })
    adapter.on('session_id', (id: string) => { sessionIds.push(id) })
    const run = adapter.submitTurn({
      input: 'resume then hang',
      requestId: REQUEST_ID,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    const summary = await run.summary
    await adapter.waitForOutputDrain()
    assert.ok(summary)
    assert.equal(summary.isError, false)
    assert.equal(summary.staleResumeId, false)
    // Cold-start prompt skipped PG tape. Do not pin later turns to the empty
    // native session the retry minted.
    assert.equal(adapter.nativeSessionId, null)
    assert.deepEqual(sessionIds, [])
    assert.ok(spawns.length >= 2, `expected resume then cold spawn, got ${JSON.stringify(spawns)}`)
    assert.equal(spawns[0]?.resumed, true)
    assert.equal(spawns.at(-1)?.resumed, false)
    assert.equal(spawns[0]?.argv?.includes('--resume'), true)
    assert.equal(spawns.at(-1)?.argv?.includes('--resume'), false)
  } finally {
    _internals.setProcessKeepaliveTestHooks(null)
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
    await rm(dir, { recursive: true, force: true })
  }
})

test('crash without end does not flag staleResumeId and drops nativeId', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-crash-no-end-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  await writeFile(fake, `#!/usr/bin/env node
process.exit(1)
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    const run = adapter.submitTurn({
      input: 'crash',
      requestId: REQUEST_ID,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    const summary = await run.summary
    await adapter.waitForOutputDrain()
    assert.ok(summary)
    assert.equal(summary.isError, true)
    assert.equal(summary.staleResumeId, false)
    assert.equal(summary.stopReason !== 'interrupted', true)
    assert.equal(adapter.nativeSessionId, null)
  } finally {
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    await rm(dir, { recursive: true, force: true })
  }
})

// ── P0-2:图片等 base64 二进制 block 绝不 stringify 进纯文本 prompt ──
test('promptText replaces image blocks with a placeholder and never leaks base64', () => {
  const base64 = 'aVZCT1J3MEtHZ29BQUFBTlNVaEVVZw=='.repeat(64)
  const prompt = _internals.promptText([
    { type: 'text', text: 'describe this image' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
    { type: 'tool_result', content: 'structured-passthrough' },
  ])
  assert.ok(prompt.includes('describe this image'))
  assert.ok(prompt.includes('图片附件已省略'), '占位提示必须出现在 prompt 里')
  assert.ok(!prompt.includes(base64.slice(0, 48)), 'base64 数据绝不进 prompt')
  assert.ok(prompt.includes('structured-passthrough'), '非二进制结构化 block 维持 stringify')
})

// ── P0-2 全链路:占位进 prompt + 用户可见提示先于模型输出 ──
test('omits image blocks from the spawned prompt and surfaces a visible user notice', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-grok-image-'))
  const fake = path.join(dir, 'fake-grok.cjs')
  const capture = path.join(dir, 'capture.json')
  await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const promptFile = argv[argv.indexOf('--prompt-file') + 1]
fs.writeFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify({ prompt: fs.readFileSync(promptFile, 'utf8') }))
console.log(JSON.stringify({ type: 'text', data: 'model reply' }))
console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 } }))
`)
  await chmod(fake, 0o755)
  const previousBin = process.env.OC_GROK_CLI_BIN
  const previousHome = process.env.OPENCLAUDE_HOME
  const previousCapture = process.env.FAKE_GROK_CAPTURE
  process.env.OC_GROK_CLI_BIN = fake
  process.env.OPENCLAUDE_HOME = path.join(dir, 'openclaude-home')
  process.env.FAKE_GROK_CAPTURE = capture
  try {
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.setGrokRoute({
      baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`,
      routeToken: TOKEN,
    })
    adapter.on('error', () => {})
    const events: EngineEvent[] = []
    const base64 = 'aVZCT1J3MEtHZ29BQUFBTlNVaEVVZw=='.repeat(64)
    const run = adapter.submitTurn({
      input: [
        { type: 'text', text: 'describe this image' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } },
      ],
      requestId: REQUEST_ID,
      turnKey: TURN_KEY,
      assistantMessageId: 'asst-img',
      onEvent: (event) => events.push(event),
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    })
    await run.submitted
    const summary = await run.summary
    await adapter.waitForOutputDrain()

    const captured = JSON.parse(await readFile(capture, 'utf8')) as { prompt: string }
    assert.ok(!captured.prompt.includes(base64.slice(0, 48)), 'base64 数据绝不进 prompt')
    assert.ok(captured.prompt.includes('图片附件已省略'), 'prompt 含占位提示')
    assert.ok(captured.prompt.includes('describe this image'))

    const textBlocks = events.filter(
      (event) => event.kind === 'block' && event.block.kind === 'text',
    )
    assert.ok(textBlocks.length >= 2, '提示 block + 模型输出 block')
    const first = textBlocks[0]!
    assert.ok(first.kind === 'block' && first.block.kind === 'text')
    assert.ok(first.block.text.includes('图片附件已省略'), '用户可见提示先于模型输出')
    assert.equal(first.block.messageId, 'asst-img-s0')

    assert.ok(summary)
    assert.ok(summary.assistantText.includes('图片附件已省略'), '提示进入持久化 assistantText')
    assert.ok(summary.assistantText.includes('model reply'))
    assert.equal(summary.assistantSegments.length, 2, '提示独占 s0,模型输出另起 s1')
  } finally {
    restoreEnv('OC_GROK_CLI_BIN', previousBin)
    restoreEnv('OPENCLAUDE_HOME', previousHome)
    restoreEnv('FAKE_GROK_CAPTURE', previousCapture)
    await rm(dir, { recursive: true, force: true })
  }
})

test('reads the cleaned native Grok summary carrier from the new checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'grok-handoff-'))
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const dir = join(root, 'sessions', 'workspace', sessionId, 'compaction_checkpoints')
  await mkdir(dir, { recursive: true })
  const started = Date.now()
  await writeFile(join(dir, 'checkpoint.json'), JSON.stringify({
    schema_version: 1,
    compacted_history: [
      { type: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary: stale' }] },
      { type: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary: native grok' }], synthetic_reason: 'compaction_meta' },
    ],
  }))
  try {
    assert.deepEqual(await readLatestGrokNativeHandoff(root, sessionId, started), {
      summaryText: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary: native grok',
      source: 'grok',
      compactStartedAt: started,
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('TaskOutput empty failed output is empty_output, not task_dead', () => {
  const preview = synthesizeEmptyFailedToolPreview({
    toolName: 'TaskOutput',
    engine: 'grok',
    taskId: 'abc',
    status: 'failed',
  })
  assert.ok(preview.startsWith('TaskOutput: empty failed output'))
  assert.equal(preview.includes('no structured terminal'), false)
  assert.equal(preview.includes('not across turns'), false)
  assert.equal(classifyToolFailure({ outputPreview: preview }).errorClass, 'empty_output')
  assert.equal(
    classifyToolFailure({ outputPreview: 'No task found with ID: abc' }).errorClass,
    'task_not_found',
  )
})


describe('V5 trusted Grok execution admission', () => {
  test('rejects missing, wrong-request, wrong-route and wrong-version descriptors before any spawn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-grok-reject-'))
    const prev = process.env.OC_CONTAINER_ID
    process.env.OC_CONTAINER_ID = '7'
    try {
      const adapter = new GrokAdapter(createOpts(dir))
      adapter.setGrokRoute({ baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`, routeToken: TOKEN })
      let spawns = 0; adapter.on('spawn', () => spawns++)
      const params = { input: 'rejected', requestId: REQUEST_ID, onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map() }
      const descriptor = { canonicalModel: 'grok-build', upstreamModelId: 'grok-4.7',
        billingRequestId: REQUEST_ID, executionRevision: 'revision-1' }
      assert.throws(() => adapter.submitTurn(params), /DESCRIPTOR_REQUIRED/)
      for (const patch of [ { billingRequestId: 'd'.repeat(32) }, { canonicalModel: 'grok-build-fast' },
        { upstreamModelId: 'grok-4.7-build-fast' }, { routeTokenHash: '0'.repeat(64) } ]) {
        assert.throws(() => adapter.submitTurn({ ...params, grokExecutionDescriptor: { ...descriptor, ...patch } }), /DESCRIPTOR_INVALID/)
      }
      assert.equal(spawns, 0)
    } finally { restoreEnv('OC_CONTAINER_ID', prev); await rm(dir, { recursive: true, force: true }) }
  })

  test('real child argv freezes 4.6 through resume retry, then accepts 4.7 on next turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'oc-grok-freeze-'))
    const fake = join(dir, 'fake-grok.cjs'); const capture = join(dir, 'argv.jsonl')
    await writeFile(fake, `#!/usr/bin/env node
const fs = require('node:fs'); const argv = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_GROK_CAPTURE, JSON.stringify(argv)+'\\n')
if (argv.includes('--resume')) setInterval(() => {}, 1000)
else {
  console.log(JSON.stringify({ type: 'text', data: 'frozen version ran' }))
  console.log(JSON.stringify({ type: 'end', stopReason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1 } }))
}
`)
    await chmod(fake, 0o755)
    const keys = ['OC_CONTAINER_ID', 'OC_GROK_CLI_BIN', 'FAKE_GROK_CAPTURE', 'OPENCLAUDE_HOME']
    const previous = keys.map(k => process.env[k])
    process.env.OC_CONTAINER_ID = '7'; process.env.OC_GROK_CLI_BIN = fake
    process.env.FAKE_GROK_CAPTURE = capture; process.env.OPENCLAUDE_HOME = join(dir, 'home')
    _internals.setProcessKeepaliveTestHooks({ firstStdoutMs: 2000 })
    const adapter = new GrokAdapter(createOpts(dir))
    adapter.on('error', () => {})
    try {
      adapter.setGrokRoute({ baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${TOKEN}/v1`, routeToken: TOKEN })
      const descriptor = { canonicalModel: 'grok-build', upstreamModelId: 'grok-4.6',
        billingRequestId: REQUEST_ID, executionRevision: 'old-generation' }
      const params = { input: 'run', requestId: REQUEST_ID, onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map() }
      const run = adapter.submitTurn({ ...params, grokExecutionDescriptor: descriptor })
      descriptor.upstreamModelId = 'grok-4.7'
      await run.submitted
      // Wait for the real resumed CLI to enter its silent loop before mutating
      // adapter state. A spawn event alone is not proof the child has run.
      const readyDeadline = Date.now() + 1800
      for (;;) {
        try { if ((await readFile(capture, 'utf8')).trim()) break } catch {}
        assert.ok(Date.now() < readyDeadline, 'resumed CLI did not reach capture handshake')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      adapter.setModel('grok-build-fast')
      assert.equal((await run.summary)?.assistantText, 'frozen version ran')
      await adapter.waitForOutputDrain()
      const attempts = (await readFile(capture, 'utf8')).trim().split('\n').map(x => JSON.parse(x) as string[])
      assert.equal(attempts.length, 2, 'must really spawn resume and clean retry')
      assert.ok(attempts[0].includes('--resume')); assert.ok(!attempts[1].includes('--resume'))
      assert.deepEqual(attempts.map(a => a[a.indexOf('--model') + 1]), ['grok-4.6', 'grok-4.6'])
      adapter.setModel('grok-build'); adapter.setResumeSessionId('')
      const next = adapter.submitTurn({ ...params, grokExecutionDescriptor: { ...descriptor, executionRevision: 'new-generation' } })
      await next.submitted; assert.equal((await next.summary)?.assistantText, 'frozen version ran')
      await adapter.waitForOutputDrain()
      const all = (await readFile(capture, 'utf8')).trim().split('\n').map(x => JSON.parse(x) as string[])
      assert.equal(all.length, 3); assert.equal(all[2][all[2].indexOf('--model') + 1], 'grok-4.7')
    } finally {
      await adapter.shutdown(); _internals.setProcessKeepaliveTestHooks(null)
      keys.forEach((k, i) => restoreEnv(k, previous[i])); await rm(dir, { recursive: true, force: true })
    }
  })
})
