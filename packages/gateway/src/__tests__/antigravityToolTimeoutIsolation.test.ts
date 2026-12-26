/**
 * OCV5-853 Acceptance Items 2 & 3 — Single-tool timeout isolation, verified
 * child process-group reaping, same-turn continuation in Antigravity,
 * side-effect non-retry fencing, and negative controls (zero paid LLM calls).
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import {
  computeSchemaFilteredArgsSha256,
  computeToolIdempotencyKey,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import { TOOL_BROKER_LOCAL_PREFIX } from '@openclaude/protocol/exec-env'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { ANTIGRAVITY_RELAY_PATH_PREFIX, AntigravityAdapter, _internals } from '../engine/antigravityAdapter.js'
import type { EngineEvent } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { SwarmStallMonitor } from '../engine/swarmStallMonitor.js'
import { ExecEnvLeaseManager, ToolBrokerServer } from '../execEnv/index.js'
import {
  TOOL_BROKER_MCP_TOKEN_HEADER,
  handleToolBrokerLocalHttp,
} from '../routes/toolBrokerLocalRoute.js'
import { GatewayToolBrokerRuntime } from '../toolBrokerRuntime.js'

const ROUTE = {
  baseUrl: `http://127.0.0.1:43123${ANTIGRAVITY_RELAY_PATH_PREFIX}${'a'.repeat(64)}`,
  routeToken: 'a'.repeat(64),
  accessToken: 'ya29.ocv5-853-test-token',
  accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
}

function makeConfig(gatewayPort: number): OpenClaudeConfig {
  return {
    provider: 'antigravity',
    providers: {},
    defaults: { model: 'antigravity-gemini-3.8-flash', maxTurns: 50, timeoutMs: 300_000 },
    gateway: { port: gatewayPort, host: '127.0.0.1', accessToken: 'test-gw-token-853' },
    auth: {},
    channels: {},
    mcpServers: [],
    toolsets: [],
  } as unknown as OpenClaudeConfig
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await new Promise<void>((resolve) => setTimeout(resolve, stepMs))
  }
  return pred()
}

function readReqBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        reject(new Error('Body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startLocalBrokerServer(runtime: GatewayToolBrokerRuntime): Promise<{
  readonly port: number
  readonly baseUrl: string
  readonly close: () => Promise<void>
}> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    void handleToolBrokerLocalHttp({
      req,
      res,
      url,
      readBody: readReqBody,
      sendJson: (r: ServerResponse, code: number, body: unknown) => {
        if (r.headersSent) return
        const payload = JSON.stringify(body)
        r.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
        r.end(payload)
      },
      runtime,
    }).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, errorMessage: String(err) }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('OCV5-853 Antigravity single-tool timeout isolation & same-turn continuation', () => {
  test(
    'real Antigravity turn + live ToolBroker: single hanging tool reaps only its child PGID, returns structured timeout, continues same turn, ignores late duplicate step, and leaves parallel session intact',
    { timeout: 25_000 },
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'oc-853-agy-e2e-'))
      const ocHome = path.join(dir, 'oc-home')
      const workspaceDir = path.join(dir, 'workspace')
      const pidRecordFile = path.join(dir, 'hung-pids.txt')
      const saved = {
        OC_ANTIGRAVITY_CLI_BIN: process.env.OC_ANTIGRAVITY_CLI_BIN,
        OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME,
        OC_ANTIGRAVITY_PERSISTENT_PROCESS: process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS,
      }
      const runtime = new GatewayToolBrokerRuntime({
        homeDir: ocHome,
        registerAntigravityHook: true,
      })
      const srv = await startLocalBrokerServer(runtime)
      const trackedPids: number[] = []
      try {
        await writeFile(path.join(dir, 'placeholder'), 'ok', 'utf8')
        const fakeCli = path.join(dir, 'fake-agy-853.cjs')
        await writeFile(
          fakeCli,
          `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

function postMcpExecute(brokerUrl, token, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const u = new URL(brokerUrl + '${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute')
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          '${TOOL_BROKER_MCP_TOKEN_HEADER}': token,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode || 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

process.stdin.setEncoding('utf8')
let buf = ''
process.stdin.on('data', async (chunk) => {
  buf += chunk
  if (!buf.includes('\\n')) return
  const line = buf.slice(0, buf.indexOf('\\n'))
  buf = ''
  const reqMsg = JSON.parse(line)
  const content = String(reqMsg?.message?.content || '')
  const isParallelSession = content.includes('PARALLEL_SESSION_B')
  const convId = isParallelSession
    ? '22222222-2222-4222-8222-222222222222'
    : '11111111-1111-4111-8111-111111111111'

  const mcpCfgPath = path.join(process.env.HOME, '.gemini', 'config', 'mcp_config.json')
  const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'))
  const memEnv = mcpCfg.mcpServers['openclaude-memory'].env
  const brokerUrl = memEnv.OPENCLAUDE_TOOL_BROKER_URL
  const mcpToken = fs.readFileSync(memEnv.OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE, 'utf8').trim()

  emit({ event: 'init', conversation_id: convId })
  emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: 0, step_type: 'user_input', state: 'DONE' } })

  if (isParallelSession) {
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_info: { name: 'mcp_openclaude-memory_oc_bash', parameters: { command: 'sleep 0.9; echo parallel-session-b-intact' } },
      },
    })
    const resB = await postMcpExecute(brokerUrl, mcpToken, {
      toolName: 'oc_bash',
      callId: 'call-session-b-1',
      arguments: { command: 'sleep 0.9; echo parallel-session-b-intact', timeout_ms: 5000, kill_on_timeout: true },
    })
    const textB = resB.json?.result?.output?.text || ''
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        step_type: 'tool',
        state: 'DONE',
        tool_info: { name: 'mcp_openclaude-memory_oc_bash', output: textB },
      },
    })
    emit({
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: 'SESSION_B_OK:' + textB.trim(),
      },
    })
    emit({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'SESSION_B_OK:' + textB.trim(), num_turns: 1 } })
    process.exit(0)
    return
  }

  // Session A: Step 1 invokes a real blocking subprocess + grandchild that traps SIGTERM.
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_info: { name: 'mcp_openclaude-memory_oc_bash', parameters: { command: 'hang-blocking-child' } },
    },
  })
  const hangCmd = [
    'trap "" TERM',
    'sleep 30 &',
    'child_pid=$!',
    'printf "%s %s\\n" "$$" "$child_pid" > ${JSON.stringify(pidRecordFile)}',
    'wait "$child_pid"',
  ].join('\\n')
  // Initial login can take longer than the deadline under CPU pressure.
  // Yield once, then time the real wait/kill only after both processes exist.
  const start = await postMcpExecute(brokerUrl, mcpToken, {
    toolName: 'oc_bash',
    callId: 'call-session-a-start',
    arguments: { command: hangCmd, timeout_ms: 50 },
  })
  const job = start.json?.result?.output
  if (job?.kind !== 'running' || !job.jobId) throw new Error('blocking command did not yield a job')
  const readyUntil = Date.now() + 4000
  while (!fs.existsSync(${JSON.stringify(pidRecordFile)}) || !fs.statSync(${JSON.stringify(pidRecordFile)}).size) {
    if (Date.now() >= readyUntil) throw new Error('missing shell and grandchild PID pair')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const resHang = await postMcpExecute(brokerUrl, mcpToken, {
    toolName: 'oc_bash',
    callId: 'call-session-a-hang',
    arguments: { job_id: job.jobId, action: 'wait', timeout_ms: 250, kill_on_timeout: true },
  })
  const hangOutput = resHang.json?.result?.output?.text || resHang.json?.result?.errorMessage || ''
  const hangIsError = Boolean(resHang.json?.result?.output?.isError || resHang.json?.result?.status === 'timeout')
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      step_type: 'tool',
      state: hangIsError ? 'ERROR' : 'DONE',
      tool_info: {
        name: 'mcp_openclaude-memory_oc_bash',
        output: hangOutput,
        ...(hangIsError ? { error: { message: hangOutput } } : {}),
      },
    },
  })
  // Late duplicate DONE for the already-settled timed-out tool must NOT produce a duplicate tool_result.
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      step_type: 'tool',
      state: 'DONE',
      tool_info: { name: 'mcp_openclaude-memory_oc_bash', output: 'late-duplicate-should-be-ignored' },
    },
  })

  // Step 2: Same turn continues after structured timeout and runs a healthy follow-up tool.
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      step_type: 'tool',
      state: 'ACTIVE',
      tool_info: { name: 'mcp_openclaude-memory_oc_bash', parameters: { command: 'echo resumed-same-turn-ok' } },
    },
  })
  const resFollowup = await postMcpExecute(brokerUrl, mcpToken, {
    toolName: 'oc_bash',
    callId: 'call-session-a-followup',
    arguments: { command: 'echo resumed-same-turn-ok', timeout_ms: 5000, kill_on_timeout: true },
  })
  const followupText = resFollowup.json?.result?.output?.text || ''
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      step_type: 'tool',
      state: 'DONE',
      tool_info: { name: 'mcp_openclaude-memory_oc_bash', output: followupText },
    },
  })

  const finalAnswer = 'TURN_CONTINUED_AFTER_TIMEOUT:' + followupText.trim()
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 3,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: finalAnswer,
    },
  })
  emit({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: finalAnswer, num_turns: 1 } })
  process.exit(0)
})
`,
        )
        await chmod(fakeCli, 0o755)
        process.env.OC_ANTIGRAVITY_CLI_BIN = fakeCli
        process.env.OPENCLAUDE_HOME = ocHome
        process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS = 'off'
        _internals.setTimingTestHooks({ resultSettleMs: 30 })

        const adapterA = new AntigravityAdapter({
          sessionKey: 'agent:main:webchat:dm:ocv5-853-session-a',
          agentId: 'main',
          agentBaseDir: dir,
          config: makeConfig(srv.port),
          model: 'antigravity-gemini-3.8-flash',
          effortLevel: 'high',
        } as EngineCreateOpts)
        const adapterB = new AntigravityAdapter({
          sessionKey: 'agent:main:webchat:dm:ocv5-853-session-b',
          agentId: 'main',
          agentBaseDir: dir,
          config: makeConfig(srv.port),
          model: 'antigravity-gemini-3.8-flash',
          effortLevel: 'high',
        } as EngineCreateOpts)
        adapterA.on('error', () => {})
        adapterB.on('error', () => {})
        adapterA.setAntigravityRoute(ROUTE)
        adapterB.setAntigravityRoute(ROUTE)

        const eventsA: EngineEvent[] = []
        const eventsB: EngineEvent[] = []
        const runA = adapterA.submitTurn({
          input: 'SESSION_A_TIMEOUT_AND_CONTINUE',
          requestId: 'a'.repeat(32),
          onEvent: (e) => eventsA.push(e),
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })
        const runB = adapterB.submitTurn({
          input: 'PARALLEL_SESSION_B',
          requestId: 'b'.repeat(32),
          onEvent: (e) => eventsB.push(e),
          sessionTotals: { totalCostUSD: 0, turns: 0 },
          toolUseIdToName: new Map(),
        })

        const [summaryA, summaryB] = await Promise.all([
          runA.submitted.then(() => runA.summary),
          runB.submitted.then(() => runB.summary),
        ])
        await Promise.all([adapterA.waitForOutputDrain(), adapterB.waitForOutputDrain()])

        // 1. Both the timed-out shell and its grandchild MUST be reaped.
        assert.equal(existsSync(pidRecordFile), true, 'blocking tool must have recorded its child PIDs')
        const pids = (await readFile(pidRecordFile, 'utf8'))
          .trim()
          .split(/\s+/)
          .map((s) => Number.parseInt(s, 10))
          .filter((n) => Number.isInteger(n) && n > 1)
        trackedPids.push(...pids)
        assert.equal(pids.length, 2, `expected shell + grandchild PID, got ${JSON.stringify(pids)}`)
        for (const pid of pids) {
          const dead = await waitUntil(() => !isPidAlive(pid), 2_000)
          assert.equal(dead, true, `timed-out tool process ${pid} must be reaped`)
        }

        // 2. Session A continued in the SAME turn and completed cleanly.
        assert.equal(summaryA?.isError, false, `expected clean same-turn continuation, got: ${summaryA?.errorDetail}`)
        assert.equal(summaryA?.stopReason, 'end_turn')
        assert.match(summaryA?.assistantText ?? '', /TURN_CONTINUED_AFTER_TIMEOUT:.*resumed-same-turn-ok/s)
        assert.equal(summaryA?.tools.length, 2)
        assert.equal(summaryA?.tools[0]?.isError, true)
        assert.match(summaryA?.tools[0]?.output ?? '', /timed out after 250ms/)
        assert.equal(summaryA?.tools[1]?.isError, false)
        assert.match(summaryA?.tools[1]?.output ?? '', /resumed-same-turn-ok/)

        // 3. Late duplicate DONE for tool step 1 MUST NOT produce a duplicate tool_result event.
        const step1Results = eventsA.filter(
          (e) => e.kind === 'block' && e.block.kind === 'tool_result' && e.block.toolUseBlockId === summaryA?.tools[0]?.toolUseId,
        )
        assert.equal(step1Results.length, 1, 'timed-out tool must settle exactly once despite late duplicate DONE')

        // 4. Parallel Session B completed completely unaffected.
        assert.equal(summaryB?.isError, false, `parallel session B failed: ${summaryB?.errorDetail}`)
        assert.equal(summaryB?.stopReason, 'end_turn')
        assert.match(summaryB?.assistantText ?? '', /SESSION_B_OK:.*parallel-session-b-intact/s)
        assert.equal(runtime.bashJobs.activeRunningCount(), 0)
      } finally {
        for (const pid of trackedPids) {
          if (isPidAlive(pid)) {
            try { process.kill(pid, 'SIGKILL') } catch { /* best-effort test cleanup */ }
          }
        }
        _internals.setTimingTestHooks(null)
        runtime.dispose()
        await srv.close()
        if (saved.OC_ANTIGRAVITY_CLI_BIN === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_CLI_BIN')
        else process.env.OC_ANTIGRAVITY_CLI_BIN = saved.OC_ANTIGRAVITY_CLI_BIN
        if (saved.OPENCLAUDE_HOME === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
        else process.env.OPENCLAUDE_HOME = saved.OPENCLAUDE_HOME
        if (saved.OC_ANTIGRAVITY_PERSISTENT_PROCESS === undefined) Reflect.deleteProperty(process.env, 'OC_ANTIGRAVITY_PERSISTENT_PROCESS')
        else process.env.OC_ANTIGRAVITY_PERSISTENT_PROCESS = saved.OC_ANTIGRAVITY_PERSISTENT_PROCESS
        await rm(dir, { recursive: true, force: true })
        void workspaceDir
      }
    },
  )

  test(
    'ToolBroker outer timeout reaps cooperative oc_bash child PGID, settles unresponsive hung handler once without unhandledRejection, and prevents side-effect replay',
    { timeout: 20_000 },
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'oc-853-broker-'))
      const walDir = path.join(dir, 'wal')
      const markerFile = path.join(dir, 'side-effect.log')
      const pidFile = path.join(dir, 'outer-timeout.pid')
      const runtime = new GatewayToolBrokerRuntime({ homeDir: dir, walDir })
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      const trackedPids: number[] = []
      try {
        const sessionKey = 'agent:main:webchat:dm:ocv5-853-broker-outer'
        const mcpTok = runtime.issueTurnMcpToken({ sessionKey, workspaceCwd: dir })

        // 1. The shell hard deadline must settle before the broker envelope deadline.
        //    and kills ONLY its child PGID while a sibling oc_bash call finishes cleanly.
        const sideEffectCmd = [
          `printf 'side-effect-run\\n' >> ${JSON.stringify(markerFile)}`,
          'sleep 30 &',
          'child_pid=$!',
          `printf '%s %s\\n' "$$" "$child_pid" > ${JSON.stringify(pidFile)}`,
          'wait "$child_pid"',
        ].join('\n')

        const [outerTimeoutRes, siblingRes] = await Promise.all([
          runtime.handleMcpExecute(mcpTok.token, {
            toolName: 'oc_bash',
            callId: 'call-side-effect-1',
            timeoutMs: 600,
            arguments: { command: sideEffectCmd, timeout_ms: 350, kill_on_timeout: true },
          }),
          runtime.handleMcpExecute(mcpTok.token, {
            toolName: 'oc_bash',
            callId: 'call-sibling-ok',
            arguments: { command: 'sleep 0.55; echo sibling-intact-853', timeout_ms: 5_000, kill_on_timeout: true },
          }),
        ])
        assert.equal(siblingRes.status, 200)
        assert.match(String((siblingRes.body as { result?: { output?: { text?: string } } }).result?.output?.text ?? ''), /sibling-intact-853/)

        // Wait for PID file and verify child + grandchild are dead.
        assert.equal(existsSync(pidFile), true)
        const pids = (await readFile(pidFile, 'utf8')).trim().split(/\s+/).map(Number).filter((n) => n > 1)
        assert.equal(pids.length, 2, 'must verify both the shell and its grandchild')
        assert.notEqual(pids[0], pids[1])
        const timedOut = (outerTimeoutRes.body as { result?: { output?: { kind?: string; isError?: boolean } } }).result
        assert.equal(timedOut?.output?.kind, 'hard_timeout')
        assert.equal(timedOut?.output?.isError, true)
        trackedPids.push(...pids)
        for (const pid of pids) {
          assert.equal(await waitUntil(() => !isPidAlive(pid), 2_000), true, `process ${pid} must be reaped`)
        }

        // Replaying the EXACT same side-effecting callId MUST hit WAL cached_receipt and NOT re-run the side effect!
        const replayRes = await runtime.handleMcpExecute(mcpTok.token, {
          toolName: 'oc_bash',
          callId: 'call-side-effect-1',
          timeoutMs: 600,
          arguments: { command: sideEffectCmd, timeout_ms: 350, kill_on_timeout: true },
        })
        const replayEnvelope = (replayRes.body as { result?: { replayStatus?: string } }).result
        assert.equal(replayEnvelope?.replayStatus, 'cached_receipt', 'side-effecting timed-out call must replay cached receipt instead of blindly re-executing')
        const markerLines = (await readFile(markerFile, 'utf8')).trim().split('\n').filter(Boolean)
        assert.equal(markerLines.length, 1, `side-effect command must execute at most once, saw ${markerLines.length} lines`)
        assert.equal(outerTimeoutRes.status, 200)

        // 2. Direct ToolBrokerServer outer call.timeoutMs on a cooperative handler that resolves on abort
        //    AND an unresponsive handler that ignores signal and rejects LATE.
        const leaseManager = new ExecEnvLeaseManager()
        const lease = leaseManager.issueLease({
          execEnvId: 'env-853-test',
          incarnationId: 'inc-853',
          sessionKey: 'sess-853-direct',
          hostKind: 'local-docker',
          brainGen: 1,
        })
        const broker = new ToolBrokerServer({
          leaseManager,
          requireFencingToken: true,
          walDir: path.join(dir, 'direct-wal'),
          abortSettleGraceMs: 80,
        })
        let lateReject!: (err: Error) => void
        let hungCalls = 0
        let enteredCancel: (() => void) | undefined
        broker.registerTool({
          canonicalName: 'hung_ignores_signal',
          readOnly: false,
          handler: async () => {
            hungCalls += 1
            return await new Promise<string>((_resolve, reject) => {
              lateReject = reject
            })
          },
        })
        broker.registerTool({
          canonicalName: 'coop_resolves_on_abort',
          readOnly: false,
          handler: async (_args, ctx) =>
            await new Promise<{ kind: string }>((resolve) => {
              ctx.signal.addEventListener('abort', () => resolve({ kind: 'killed' }), { once: true })
              enteredCancel?.()
            }),
        })
        broker.registerTool({
          canonicalName: 'fast_ok',
          readOnly: true,
          handler: async () => 'healthy-after-timeout',
        })

        const invokeDirect = (canonicalName: string, callId: string, timeoutMs?: number) => {
          const args = {}
          const argsSha256 = computeSchemaFilteredArgsSha256(args, null)
          return broker.invoke({
            schemaVersion: 1,
            leaseId: lease.leaseId,
            turnId: 'turn-853-direct',
            callId,
            idempotencyKey: computeToolIdempotencyKey(lease.leaseId, 'turn-853-direct', callId),
            canonicalName,
            arguments: args,
            argsSha256,
            attestation: { kind: 'gateway_signed_grant', argsSha256, observedAt: new Date().toISOString() },
            fencingToken: lease.fencingToken,
            brainGen: lease.brainGen,
            sessionKey: lease.sessionKey,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          })
        }

        // 2a: Cooperative handler that resolves `{ kind: 'killed' }` on timeout MUST still produce status='timeout' TOOL_CALL_TIMEOUT
        const coopTimeout = await invokeDirect('coop_resolves_on_abort', 'call-coop-timeout', 60)
        assert.equal(coopTimeout.status, 'timeout')
        assert.equal(coopTimeout.errorCode, 'TOOL_CALL_TIMEOUT')
        assert.equal(coopTimeout.isError, true)

        // 2b: Explicit cancel() on cooperative handler MUST produce status='error' TOOL_CALL_CANCELLED (not status='ok')
        const cancelReady = new Promise<void>((resolve) => { enteredCancel = resolve })
        const cancelPromise = invokeDirect('coop_resolves_on_abort', 'call-coop-cancel', 5_000)
        await cancelReady
        await broker.cancel('call-coop-cancel', 'user_cancelled_single_call', lease.leaseId)
        const cancelRes = await cancelPromise
        assert.equal(cancelRes.status, 'error')
        assert.equal(cancelRes.errorCode, 'TOOL_CALL_CANCELLED')
        assert.equal(cancelRes.isError, true)

        // 2c: Unresponsive handler ignoring signal settles ONCE after abortSettleGraceMs,
        //     swallows late rejection, never re-runs on replay, and allows follow-up calls.
        const hungRes = await invokeDirect('hung_ignores_signal', 'call-hung-1', 50)
        assert.equal(hungRes.status, 'timeout')
        assert.equal(hungRes.errorCode, 'TOOL_CALL_TIMEOUT')
        assert.equal(hungRes.isError, true)
        assert.equal(hungCalls, 1)

        // Trigger late rejection AFTER timeout already settled.
        lateReject(new Error('late_handler_crash_after_timeout'))
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(unhandled.length, 0, `late rejection must not escape as unhandledRejection: ${String(unhandled[0])}`)

        // Replay of the hung side-effecting callId MUST return cached timeout without invoking handler again!
        const hungReplay = await invokeDirect('hung_ignores_signal', 'call-hung-1', 50)
        assert.equal(hungReplay.status, 'timeout')
        assert.equal(hungReplay.errorCode, 'TOOL_CALL_TIMEOUT')
        assert.equal(hungReplay.replayStatus, 'cached_receipt')
        assert.equal(hungCalls, 1, 'timed-out side-effecting handler must NEVER be re-executed on replay')

        // Follow-up healthy call on the same broker/lease succeeds immediately.
        const followUp = await invokeDirect('fast_ok', 'call-followup-ok', 5_000)
        assert.equal(followUp.status, 'ok')
        assert.equal(followUp.output, 'healthy-after-timeout')
      } finally {
        process.off('unhandledRejection', onUnhandled)
        for (const pid of trackedPids) {
          if (isPidAlive(pid)) {
            try { process.kill(pid, 'SIGKILL') } catch { /* best-effort cleanup */ }
          }
        }
        runtime.dispose()
        await rm(dir, { recursive: true, force: true })
      }
    },
  )

  test(
    'controls: oc_grep explicit/implicit path, piped & heredoc oc_bash, slow-with-progress long task, oc_grep verified PGID reap on timeout, and swarm_wait zero-inference protection',
    { timeout: 20_000 },
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'oc-853-controls-'))
      const fakeBinDir = path.join(dir, 'fake-bin')
      const rgPidFile = path.join(dir, 'fake-rg.pids')
      const trackedPids: number[] = []
      const runtime = new GatewayToolBrokerRuntime({ homeDir: path.join(dir, 'home') })
      let fakeRgRuntime: GatewayToolBrokerRuntime | null = null
      try {
        const workDir = path.join(dir, 'repo')
        await writeFile(path.join(dir, 'sample.txt'), 'needle-control-853\n', 'utf8')
        const sessionKey = 'agent:main:webchat:dm:ocv5-853-controls'
        const mcpTok = runtime.issueTurnMcpToken({ sessionKey, workspaceCwd: dir })

        // Control 1a: Explicit path oc_grep and implicit-cwd oc_grep both return matches cleanly (no stdin block).
        const grepExplicit = await runtime.handleMcpExecute(mcpTok.token, {
          toolName: 'oc_grep',
          arguments: { pattern: 'needle-control-853', path: path.join(dir, 'sample.txt') },
        })
        assert.equal(grepExplicit.status, 200)
        assert.match(String((grepExplicit.body as { result?: { output?: string } }).result?.output ?? ''), /needle-control-853/)

        const grepImplicit = await runtime.handleMcpExecute(mcpTok.token, {
          toolName: 'oc_grep',
          arguments: { pattern: 'needle-control-853' },
        })
        assert.equal(grepImplicit.status, 200)
        assert.match(String((grepImplicit.body as { result?: { output?: string } }).result?.output ?? ''), /needle-control-853/)

        // Control 1b: Explicit piped & heredoc stdin inside oc_bash works intact.
        const pipedRes = await runtime.handleMcpExecute(mcpTok.token, {
          toolName: 'oc_bash',
          arguments: {
            command: 'printf "p=%s\\n" "$(echo alpha-853 | cat)"\ncat <<\'EOF\'\nbeta-853\nEOF',
            timeout_ms: 5_000,
            kill_on_timeout: true,
          },
        })
        assert.equal(pipedRes.status, 200)
        const pipedText = String((pipedRes.body as { result?: { output?: { text?: string } } }).result?.output?.text ?? '')
        assert.ok(pipedText.includes('p=alpha-853') && pipedText.includes('beta-853'), pipedText)

        // Control 1c: Slow-but-making-progress long task (kill_on_timeout: false) is NOT misclassified as deadlocked;
        //             it soft-yields status=running and finishes cleanly on subsequent wait.
        const slowStart = await runtime.handleMcpExecute(mcpTok.token, {
          toolName: 'oc_bash',
          arguments: {
            command: 'echo step-1; sleep 0.25; echo step-2; sleep 0.25; echo step-3',
            timeout_ms: 150,
            kill_on_timeout: false,
          },
        })
        assert.equal(slowStart.status, 200)
        const slowOut = (slowStart.body as { result?: { output?: { kind?: string; jobId?: string } } }).result?.output
        assert.equal(slowOut?.kind, 'running', 'slow task with progress must soft-yield instead of being killed')
        const slowJobId = slowOut?.jobId
        assert.ok(slowJobId)
        const slowFinish = await runtime.handleMcpExecute(mcpTok.token, {
          toolName: 'oc_bash',
          arguments: { job_id: slowJobId, action: 'wait', timeout_ms: 5_000 },
        })
        assert.equal(slowFinish.status, 200)
        const slowText = String((slowFinish.body as { result?: { output?: { text?: string } } }).result?.output?.text ?? '')
        assert.ok(slowText.includes('step-1') && slowText.includes('step-3'), slowText)

        // Control 1d: Hung oc_grep subprocess (trapping SIGTERM + spawning a child) hits tool timeout,
        //             reaps its verified PGID before returning structured TOOL_CALL_TIMEOUT.
        const { mkdir } = await import('node:fs/promises')
        await mkdir(fakeBinDir, { recursive: true })
        await mkdir(workDir, { recursive: true })
        const fakeRgPath = path.join(fakeBinDir, 'rg')
        await writeFile(
          fakeRgPath,
          `#!/usr/bin/env bash
trap '' TERM
sleep 30 &
child_pid=$!
printf '%s %s\\n' "$$" "$child_pid" > ${JSON.stringify(rgPidFile)}
wait "$child_pid"
`,
        )
        await chmod(fakeRgPath, 0o755)
        fakeRgRuntime = new GatewayToolBrokerRuntime({
          homeDir: path.join(dir, 'home-rg'),
          baseToolEnv: { PATH: `${fakeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
        })
        const rgTok = fakeRgRuntime.issueTurnMcpToken({
          sessionKey: 'agent:main:webchat:dm:ocv5-853-rg-timeout',
          workspaceCwd: workDir,
        })
        const rgTimeoutRes = await fakeRgRuntime.handleMcpExecute(rgTok.token, {
          toolName: 'oc_grep',
          callId: 'call-hung-rg-1',
          timeoutMs: 250,
          arguments: { pattern: 'never-matches' },
        })
        const rgResult = (rgTimeoutRes.body as { result?: { status?: string; errorCode?: string; isError?: boolean } }).result
        assert.equal(rgResult?.status, 'timeout')
        assert.equal(rgResult?.errorCode, 'TOOL_CALL_TIMEOUT')
        assert.equal(rgResult?.isError, true)
        assert.equal(existsSync(rgPidFile), true)
        const rgPids = readFileSync(rgPidFile, 'utf8').trim().split(/\s+/).map(Number).filter((n) => n > 1)
        trackedPids.push(...rgPids)
        assert.equal(rgPids.length, 2)
        for (const pid of rgPids) {
          assert.equal(await waitUntil(() => !isPidAlive(pid), 2_000), true, `hung oc_grep process ${pid} must be reaped`)
        }

        // Control 2 (OCV5-923/932/945 preservation): SwarmStallMonitor never triggers onStallExhausted
        // while one worker makes slow progress and coordinator/sibling is parked in zero-inference swarm_wait.
        let exhaustedCount = 0
        const monitor = new SwarmStallMonitor({
          stallThresholdMs: 60_000,
          workingStallThresholdMs: 120_000,
          retryCooldownMs: 60_000,
          exhaustedGraceMs: 60_000,
          maxAlerts: 2,
          onStallExhausted: () => { exhaustedCount += 1 },
        })
        const makeSwarmSnap = (rev: number, stepCount: number, now: number): SwarmSnapshot => ({
          swarmId: 'swarm-853-ctrl',
          title: 'OCV5-853 control',
          phase: 'running',
          revision: rev,
          updatedAt: now,
          totalPosts: 1,
          posts: [{ seq: 1, agent: 'coordinator', text: '@worker-1 run long build', channel: 'main', mentions: ['worker-1'] }],
          channels: [{ name: 'main', postCount: 1, memberCount: 2 }],
          members: [
            { name: 'coordinator', role: 'coordinator', status: 'waiting', waitingOnBoard: true, activity: '等待讨论板消息', stepCount: 2, unreadCount: 0, lastPostSeq: 1 },
            { name: 'worker-1', role: 'worker', status: 'working', waitingOnBoard: false, activity: '运行命令 · vitest', stepCount, unreadCount: 0, toolCalls: stepCount, lastActiveAt: now },
          ],
        })
        let t = 1_000_000
        assert.equal(monitor.evaluate(makeSwarmSnap(1, 3, t), t), null)
        // Advance 20 minutes with periodic progress steps from worker-1 while coordinator stays in swarm_wait.
        for (let i = 2; i <= 12; i += 1) {
          t += 100_000
          const alert = monitor.evaluate(makeSwarmSnap(i, 2 + i, t), t)
          assert.equal(alert, null, 'progressing worker + coordinator in swarm_wait must not trigger stall alert')
          assert.equal(monitor.isStallSuppressedAllParked(), false)
        }
        assert.equal(exhaustedCount, 0, 'swarm_wait zero-inference wait with active progressing worker must never trigger onStallExhausted')
      } finally {
        for (const pid of trackedPids) {
          if (isPidAlive(pid)) {
            try { process.kill(pid, 'SIGKILL') } catch { /* best-effort cleanup */ }
          }
        }
        fakeRgRuntime?.dispose()
        runtime.dispose()
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})
