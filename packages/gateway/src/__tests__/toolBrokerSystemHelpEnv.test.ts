/**
 * ToolBroker `oc_bash` / `oc_grep` runtime environment propagation, lifecycle & isolation tests:
 *   1. End-to-end real `oc-system.py` execution inside ToolBroker-hosted `oc_bash`
 *      using attempt-exclusive `activeAttemptContextFile` + loopback `/api/internal/system-help`.
 *   2. B1 real SystemHelpRelay two-turn lifecycle: survivable classes (`managed_job`, `daemon_service`)
 *      never get `OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE`, same-attempt `ephemeral_turn` timeout +
 *      `action="wait"` succeeds, and a delayed Turn A `ephemeral_turn` job released during Turn B
 *      fails with 0 Master business calls while Turn B succeeds.
 *   3. Concurrent sessions and consecutive/overlapping turns isolation.
 *   4. B2: direct invoke never inherits active MCP turn's `systemHelpContextFile`, duplicate `callId`
 *      during Gate 4 approval never clobbers the in-flight call's env or `workspaceCwd`, and same-turn
 *      multi-token isolation holds in both issuance orders.
 *   5. B3: pure fingerprint probe (zero token/keepalive/env leaks), `updateAntigravityProjectionForTurn`
 *      fail-closed on `renewBrokerTokens` false/throw, custom resolver throw atomic rollback, and
 *      hot-reuse Turn A (bootstrap) -> Turn B (no bootstrap) -> Turn C (new bootstrap).
 *   6. B4: live listening port `resolveGatewayPort` overrides stale configured `req.gatewayPort`
 *      for both `brokerUrl` and `oc_bash` `OPENCLAUDE_GATEWAY_PORT`.
 *   7. B5/B6: custom `baseToolEnv` secret scrubbing & authoritative `sessionKey` `agentId` override
 *      across both `oc_bash` and `oc_grep`, plus real `roProj.brokerHook.mcpTokenFile` 403 enforcement.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  computeSchemaFilteredArgsSha256,
  computeToolIdempotencyKey,
} from '@openclaude/protocol'
import { TOOL_BROKER_LOCAL_PREFIX } from '@openclaude/protocol/exec-env'
import type { LoadedActionPolicy } from '../actionPolicyEngine.js'
import {
  buildAntigravityProjectionFingerprint,
  updateAntigravityProjectionForTurn,
} from '../engine/antigravity/projectionReuse.js'
import {
  hasActiveAntigravityBrokerHookProvider,
  projectAntigravityTurnHooks,
  resolveActiveAntigravityBrokerHook,
} from '../engine/antigravityBrokerHook.js'
import type {
  AntigravityPlatformInput,
  AntigravityPlatformProjection,
} from '../engine/antigravityPlatform.js'
import {
  TOOL_BROKER_MCP_TOKEN_HEADER,
  handleToolBrokerLocalHttp,
} from '../routes/toolBrokerLocalRoute.js'
import { handleSystemHelpLocal } from '../systemHelpHttp.js'
import { SYSTEM_HELP_LOCAL_PATH, SystemHelpRelay } from '../systemHelpRelay.js'
import {
  buildDefaultBrokerToolEnv,
  buildScrubbedSessionToolEnv,
  normalizeSafeAbsolutePath,
  normalizeValidGatewayPort,
} from '../toolBrokerLocalTools.js'
import {
  GatewayToolBrokerRuntime,
  scrubToolBrokerEnv,
  type ToolBrokerApprovalBridge,
} from '../toolBrokerRuntime.js'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const OC_SYSTEM_CLI = resolve(
  THIS_DIR,
  '../../../commercial/agent-sandbox/platform-runtime/bin/oc-system.py',
)

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

async function startBrokerAndSystemHelpServer(
  runtime: GatewayToolBrokerRuntime,
  relay?: SystemHelpRelay,
): Promise<{
  readonly port: number
  readonly baseUrl: string
  readonly close: () => Promise<void>
}> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === SYSTEM_HELP_LOCAL_PATH) {
      void handleSystemHelpLocal(req, res, relay)
      return
    }
    if (url.pathname.startsWith(`${TOOL_BROKER_LOCAL_PREFIX}/`)) {
      void handleToolBrokerLocalHttp({
        req,
        res,
        url,
        readBody: (r) => readBody(r),
        sendJson,
        runtime,
      })
      return
    }
    sendJson(res, 404, { ok: false, error: 'not found' })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address() as AddressInfo
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

async function postMcpExecute(
  baseUrl: string,
  mcpToken: string,
  body: Record<string, unknown>,
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [TOOL_BROKER_MCP_TOKEN_HEADER]: mcpToken,
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

function extractBashOutput(payload: Record<string, unknown>): {
  readonly kind?: string
  readonly jobId?: string
  readonly exitCode: number | null
  readonly text: string
} {
  const result = payload.result as {
    readonly output?: {
      readonly kind?: string
      readonly jobId?: string
      readonly exitCode?: number | null
      readonly text?: string
    }
  }
  return {
    kind: result?.output?.kind,
    jobId: result?.output?.jobId,
    exitCode: result?.output?.exitCode ?? null,
    text: result?.output?.text ?? '',
  }
}

function parseJsonLineFromBashOutput(text: string): Record<string, unknown> {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'))
  assert.ok(lines.length > 0, `expected JSON line in bash output, got:\n${text}`)
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for file: ${path}`)
}

test('oc_bash via ToolBroker executes real oc-system CLI against loopback SystemHelpRelay with attempt-exclusive context file and gateway port', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-e2e-'))
  const relayCalls: Record<string, unknown>[] = []
  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    relayCalls.push(body)
    if (body.kind === 'refresh') {
      return { token: 'synthetic-short-grant', expiresAt: Date.now() + 60_000 }
    }
    if (body.kind === 'catalog') {
      return { items: [{ id: 'preferences.read', effect: 'read' }], next: null }
    }
    if (body.kind === 'read' && body.operationId === 'preferences.read') {
      return { prefs: { theme: 'aurora-dark' } }
    }
    return { ok: true }
  })

  const sessionObj = {}
  const sessionKey = 'agent:main:webchat:dm:syshelp-e2e-1'
  const endLogical = relay.begin(sessionObj, 'synthetic-bootstrap-secret-value')
  const sharedContextFile = relay.contextFile(sessionKey)
  const stopAttempt = relay.openAttempt(sessionObj, sessionKey, () => true)
  const attemptFile = relay.activeAttemptContextFile(sessionKey)
  assert.ok(attemptFile, 'expected active attempt context file')
  assert.notEqual(attemptFile, sharedContextFile, 'attempt file must be distinct from shared session file')

  let boundPort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
    resolveGatewayPort: () => (boundPort > 0 ? boundPort : undefined),
    resolveSystemHelpContextFile: (sk) => relay.activeAttemptContextFile(sk),
  })
  const srv = await startBrokerAndSystemHelpServer(runtime, relay)
  boundPort = srv.port

  try {
    const binding = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
      systemHelpContextFile: sharedContextFile,
    })
    assert.ok(binding?.mcpToken, 'expected Antigravity hook provider to issue mcpToken')

    // 1. Real oc-system.py catalog succeeds inside ToolBroker-hosted oc_bash
    const catalogRes = await postMcpExecute(srv.baseUrl, binding.mcpToken, {
      toolName: 'oc_bash',
      callId: 'syshelp-catalog-1',
      arguments: {
        command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog`,
      },
    })
    assert.equal(catalogRes.status, 200, JSON.stringify(catalogRes.json))
    const catalogOut = extractBashOutput(catalogRes.json)
    assert.equal(catalogOut.exitCode, 0, catalogOut.text)
    const catalogJson = parseJsonLineFromBashOutput(catalogOut.text)
    assert.deepEqual(catalogJson, {
      items: [{ id: 'preferences.read', effect: 'read' }],
      next: null,
    })

    // 2. Real oc-system.py read succeeds & never leaks bootstrap or broker secrets
    const readRes = await postMcpExecute(srv.baseUrl, binding.mcpToken, {
      toolName: 'oc_bash',
      callId: 'syshelp-read-1',
      arguments: {
        command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'`,
      },
    })
    assert.equal(readRes.status, 200)
    const readOut = extractBashOutput(readRes.json)
    assert.equal(readOut.exitCode, 0, readOut.text)
    assert.deepEqual(parseJsonLineFromBashOutput(readOut.text), {
      prefs: { theme: 'aurora-dark' },
    })
    assert.equal(readOut.text.includes('synthetic-bootstrap-secret-value'), false)
    assert.equal(readOut.text.includes('synthetic-short-grant'), false)
    assert.ok(relayCalls.some((c) => c.kind === 'catalog'))
    assert.ok(relayCalls.some((c) => c.kind === 'read' && c.operationId === 'preferences.read'))

    // 3. Exact line-by-line env assertion: attempt-exclusive file + port + zero broker/gateway secrets
    const envRes = await postMcpExecute(srv.baseUrl, binding.mcpToken, {
      toolName: 'oc_bash',
      callId: 'syshelp-env-check',
      arguments: {
        command: [
          'printf "CTX=%s\\nPORT=%s\\nBROKER=%s\\nGW_TOK=%s\\n" ',
          '"${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-}" ',
          '"${OPENCLAUDE_GATEWAY_PORT:-}" ',
          '"${OPENCLAUDE_TOOL_BROKER_MCP_TOKEN:-}" ',
          '"${OPENCLAUDE_GATEWAY_TOKEN:-}"',
        ].join(''),
      },
    })
    assert.equal(envRes.status, 200)
    const envOut = extractBashOutput(envRes.json)
    assert.equal(envOut.exitCode, 0, envOut.text)
    const envLines = envOut.text
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => /^(?:CTX|PORT|BROKER|GW_TOK)=/.test(l))
    assert.deepEqual(envLines, [
      `CTX=${attemptFile}`,
      `PORT=${srv.port}`,
      'BROKER=',
      'GW_TOK=',
    ])
    assert.equal(envOut.text.includes('octm1.'), false)

    // 4. After attempt closes, attempt file is deleted & oc-system fails closed inside oc_bash
    stopAttempt()
    assert.equal(existsSync(attemptFile), false, 'attempt file must be removed immediately on close')
    assert.equal(relay.activeAttemptContextFile(sessionKey), undefined)
    const closedRes = await postMcpExecute(srv.baseUrl, binding.mcpToken, {
      toolName: 'oc_bash',
      callId: 'syshelp-after-close',
      arguments: {
        command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog`,
      },
    })
    assert.equal(closedRes.status, 200)
    const closedOut = extractBashOutput(closedRes.json)
    assert.equal(closedOut.exitCode, 1, closedOut.text)
    assert.ok(
      closedOut.text.includes('CONTEXT_OR_OPERATION_UNAVAILABLE') ||
        closedOut.text.includes('CONTEXT_OR_OPERATION_REJECTED'),
      closedOut.text,
    )

    binding.revoke?.()
  } finally {
    stopAttempt()
    endLogical()
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('B1 real Relay two-turn lifecycle: survivable classes never get context file, same-attempt wait succeeds, and delayed Turn A job cannot borrow Turn B auth', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-b1-'))
  let businessCallCount = 0
  const businessCalls: Array<{ readonly kind: string; readonly grant: string }> = []
  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    if (body.kind === 'refresh') {
      const boot = String(body.bootstrap ?? '')
      return { token: `grant-for-${boot}`, expiresAt: Date.now() + 60_000 }
    }
    businessCallCount += 1
    businessCalls.push({ kind: String(body.kind), grant: String(body.grant ?? '') })
    if (body.kind === 'read' && body.operationId === 'preferences.read') {
      return { prefs: { activeGrant: body.grant } }
    }
    return { items: [{ id: 'preferences.read', effect: 'read' }], next: null }
  })

  let boundPort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    resolveGatewayPort: () => (boundPort > 0 ? boundPort : undefined),
    resolveSystemHelpContextFile: (sk) => relay.activeAttemptContextFile(sk),
  })
  const srv = await startBrokerAndSystemHelpServer(runtime, relay)
  boundPort = srv.port

  const sessionObj = {}
  const sessionKey = 'agent:main:webchat:dm:b1-lifecycle'
  let endLogicalA = () => {}
  let stopAttemptA = () => {}
  let endLogicalB = () => {}
  let stopAttemptB = () => {}

  try {
    // ── Turn A ──
    endLogicalA = relay.begin(sessionObj, 'bootstrap-turn-A')
    stopAttemptA = relay.openAttempt(sessionObj, sessionKey, () => true)
    const attemptFileA = relay.activeAttemptContextFile(sessionKey)
    assert.ok(attemptFileA, 'Turn A must produce an attempt-exclusive context file')

    const tokA = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'turn-A',
      workspaceCwd: workDir,
    })

    // 1. managed_job & daemon_service MUST NOT receive OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE
    for (const lifecycleClass of ['managed_job', 'daemon_service'] as const) {
      const envCheck = await postMcpExecute(srv.baseUrl, tokA.token, {
        toolName: 'oc_bash',
        callId: `b1-${lifecycleClass}-env`,
        arguments: {
          lifecycle_class: lifecycleClass,
          command: [
            'printf "LC=%s|HAS_CTX=%s|CTX=%s|PORT=%s\\n" ',
            `${JSON.stringify(lifecycleClass)} `,
            '"${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" ',
            '"${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}" ',
            '"${OPENCLAUDE_GATEWAY_PORT:-NONE}"',
          ].join(''),
        },
      })
      assert.equal(envCheck.status, 200)
      const out = extractBashOutput(envCheck.json)
      assert.equal(out.exitCode, 0, out.text)
      assert.ok(
        out.text.includes(`LC=${lifecycleClass}|HAS_CTX=|CTX=NONE|PORT=${srv.port}`),
        `expected ${lifecycleClass} to have unset context file, got:\n${out.text}`,
      )

      const cliRes = await postMcpExecute(srv.baseUrl, tokA.token, {
        toolName: 'oc_bash',
        callId: `b1-${lifecycleClass}-cli`,
        arguments: {
          lifecycle_class: lifecycleClass,
          command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog`,
        },
      })
      assert.equal(cliRes.status, 200)
      const cliOut = extractBashOutput(cliRes.json)
      assert.equal(cliOut.exitCode, 1, cliOut.text)
    }
    assert.equal(businessCallCount, 0, 'survivable classes must produce 0 Master business calls')

    // 2. Same-attempt ephemeral_turn short timeout -> job_id -> action="wait" succeeds!
    const waitStartRes = await postMcpExecute(srv.baseUrl, tokA.token, {
      toolName: 'oc_bash',
      callId: 'b1-wait-start',
      arguments: {
        lifecycle_class: 'ephemeral_turn',
        timeout_ms: 80,
        command: `sleep 0.25 && python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'`,
      },
    })
    assert.equal(waitStartRes.status, 200)
    const waitStartOut = extractBashOutput(waitStartRes.json)
    assert.equal(waitStartOut.kind, 'running', waitStartOut.text)
    assert.ok(waitStartOut.jobId, 'short-timeout ephemeral_turn must return jobId')

    const waitResumeRes = await postMcpExecute(srv.baseUrl, tokA.token, {
      toolName: 'oc_bash',
      callId: 'b1-wait-resume',
      arguments: {
        job_id: waitStartOut.jobId,
        action: 'wait',
        timeout_ms: 5000,
      },
    })
    assert.equal(waitResumeRes.status, 200)
    const waitResumeOut = extractBashOutput(waitResumeRes.json)
    assert.equal(waitResumeOut.exitCode, 0, waitResumeOut.text)
    assert.deepEqual(parseJsonLineFromBashOutput(waitResumeOut.text), {
      prefs: { activeGrant: 'grant-for-bootstrap-turn-A' },
    })
    assert.equal(businessCallCount, 1)

    // 3. Launch delayed ephemeral_turn process in Turn A (blocks on signalFile before calling oc-system.py)
    const signalFile = join(workDir, 'release-turn-a.sig')
    const turnADoneFile = join(workDir, 'turn-a-delayed.done')
    const turnAOutFile = join(workDir, 'turn-a-delayed.out')
    const delayedStartRes = await postMcpExecute(srv.baseUrl, tokA.token, {
      toolName: 'oc_bash',
      callId: 'b1-delayed-turn-a',
      arguments: {
        lifecycle_class: 'ephemeral_turn',
        timeout_ms: 100,
        command: [
          `while [ ! -f ${JSON.stringify(signalFile)} ]; do sleep 0.03; done; `,
          `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}' >${JSON.stringify(turnAOutFile)} 2>&1; `,
          `rc=$?; printf '%s' "$rc" >${JSON.stringify(turnADoneFile)}; exit "$rc"`,
        ].join(''),
      },
    })
    assert.equal(delayedStartRes.status, 200)
    const delayedStartOut = extractBashOutput(delayedStartRes.json)
    assert.equal(delayedStartOut.kind, 'running', delayedStartOut.text)

    // 4. Close Turn A & open Turn B (do NOT revoke tokA yet so the delayed Turn A process stays alive during Turn B!)
    stopAttemptA()
    endLogicalA()
    assert.equal(existsSync(attemptFileA), false, 'Turn A attempt file must be deleted on close')

    endLogicalB = relay.begin(sessionObj, 'bootstrap-turn-B')
    stopAttemptB = relay.openAttempt(sessionObj, sessionKey, () => true)
    const attemptFileB = relay.activeAttemptContextFile(sessionKey)
    assert.ok(attemptFileB, 'Turn B must produce a new attempt file')
    assert.notEqual(attemptFileB, attemptFileA, 'Turn B must never reuse Turn A attempt file path')

    const countBeforeDelayedRelease = businessCallCount

    // 5. Release delayed Turn A process during active Turn B!
    await writeFile(signalFile, 'go\n', 'utf8')
    await waitForFile(turnADoneFile, 5000)
    const delayedRc = (await readFile(turnADoneFile, 'utf8')).trim()
    const delayedOutput = await readFile(turnAOutFile, 'utf8')
    assert.equal(delayedRc, '1', `delayed Turn A process must fail, got rc=${delayedRc}, out=${delayedOutput}`)
    assert.equal(
      businessCallCount - countBeforeDelayedRelease,
      0,
      `delayed Turn A process must make 0 Master business calls during Turn B, got: ${JSON.stringify(businessCalls)}`,
    )

    // 6. Turn B's own ephemeral_turn oc_bash succeeds with Turn B's grant!
    const tokB = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'turn-B',
      workspaceCwd: workDir,
    })
    const turnBRes = await postMcpExecute(srv.baseUrl, tokB.token, {
      toolName: 'oc_bash',
      callId: 'b1-turn-b-read',
      arguments: {
        lifecycle_class: 'ephemeral_turn',
        command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'`,
      },
    })
    assert.equal(turnBRes.status, 200)
    const turnBOut = extractBashOutput(turnBRes.json)
    assert.equal(turnBOut.exitCode, 0, turnBOut.text)
    assert.deepEqual(parseJsonLineFromBashOutput(turnBOut.text), {
      prefs: { activeGrant: 'grant-for-bootstrap-turn-B' },
    })
    assert.equal(businessCallCount - countBeforeDelayedRelease, 1)

    tokA.revoke()
    tokB.revoke()
  } finally {
    stopAttemptA()
    endLogicalA()
    stopAttemptB()
    endLogicalB()
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('concurrent sessions and consecutive/overlapping turns receive strictly isolated OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE without cross-talk', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-iso-'))
  const ctxA = join(workDir, 'ctx-session-a.json')
  const ctxB = join(workDir, 'ctx-session-b.json')
  const ctxATurn2 = join(workDir, 'ctx-session-a-turn2.json')
  for (const file of [ctxA, ctxB, ctxATurn2]) {
    await writeFile(
      file,
      JSON.stringify({ version: 1, context: `ctx-${file}`, nonce: randomUUID() }),
      { mode: 0o600 },
    )
    await chmod(file, 0o600)
  }

  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
  })
  const srv = await startBrokerAndSystemHelpServer(runtime)

  try {
    const sessA = 'agent:alpha:webchat:dm:iso-a'
    const sessB = 'agent:beta:webchat:dm:iso-b'
    const tokA1 = runtime.issueTurnMcpToken({
      sessionKey: sessA,
      turnId: 'turn-a-1',
      workspaceCwd: workDir,
      systemHelpContextFile: ctxA,
      gatewayPort: srv.port,
    })
    const tokB1 = runtime.issueTurnMcpToken({
      sessionKey: sessB,
      turnId: 'turn-b-1',
      workspaceCwd: workDir,
      systemHelpContextFile: ctxB,
      gatewayPort: srv.port,
    })
    const tokA2 = runtime.issueTurnMcpToken({
      sessionKey: sessA,
      turnId: 'turn-a-2',
      workspaceCwd: workDir,
      systemHelpContextFile: ctxATurn2,
      gatewayPort: srv.port,
    })
    const tokA3NoHelp = runtime.issueTurnMcpToken({
      sessionKey: sessA,
      turnId: 'turn-a-3',
      workspaceCwd: workDir,
      gatewayPort: srv.port,
    })

    const cmd =
      'printf "SESS=%s|AGENT=%s|CTX=%s|HAS_CTX=%s|PORT=%s" "$OPENCLAUDE_SESSION_KEY" "$OPENCLAUDE_AGENT_ID" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"'

    const [resA1, resB1, resA2, resA3] = await Promise.all([
      postMcpExecute(srv.baseUrl, tokA1.token, {
        toolName: 'oc_bash',
        callId: 'iso-a1',
        arguments: { command: cmd },
      }),
      postMcpExecute(srv.baseUrl, tokB1.token, {
        toolName: 'oc_bash',
        callId: 'iso-b1',
        arguments: { command: cmd },
      }),
      postMcpExecute(srv.baseUrl, tokA2.token, {
        toolName: 'oc_bash',
        callId: 'iso-a2',
        arguments: { command: cmd },
      }),
      postMcpExecute(srv.baseUrl, tokA3NoHelp.token, {
        toolName: 'oc_bash',
        callId: 'iso-a3',
        arguments: { command: cmd },
      }),
    ])

    const outA1 = extractBashOutput(resA1.json)
    const outB1 = extractBashOutput(resB1.json)
    const outA2 = extractBashOutput(resA2.json)
    const outA3 = extractBashOutput(resA3.json)

    assert.equal(outA1.exitCode, 0, outA1.text)
    assert.equal(outB1.exitCode, 0, outB1.text)
    assert.equal(outA2.exitCode, 0, outA2.text)
    assert.equal(outA3.exitCode, 0, outA3.text)

    assert.ok(outA1.text.includes(`SESS=${sessA}|AGENT=alpha|CTX=${ctxA}|HAS_CTX=SET|PORT=${srv.port}`), outA1.text)
    assert.ok(outB1.text.includes(`SESS=${sessB}|AGENT=beta|CTX=${ctxB}|HAS_CTX=SET|PORT=${srv.port}`), outB1.text)
    assert.ok(outA2.text.includes(`SESS=${sessA}|AGENT=alpha|CTX=${ctxATurn2}|HAS_CTX=SET|PORT=${srv.port}`), outA2.text)
    assert.ok(outA3.text.includes(`SESS=${sessA}|AGENT=alpha|CTX=NONE|HAS_CTX=|PORT=${srv.port}`), outA3.text)

    tokA1.revoke()
    const afterRevokeA1 = await postMcpExecute(srv.baseUrl, tokA1.token, {
      toolName: 'oc_bash',
      callId: 'iso-a1-revoked',
      arguments: { command: cmd },
    })
    assert.equal(afterRevokeA1.status, 401)
    assert.equal(afterRevokeA1.json.errorCode, 'TOOL_BROKER_TURN_TOKEN_REVOKED')

    const stillActiveA2 = await postMcpExecute(srv.baseUrl, tokA2.token, {
      toolName: 'oc_bash',
      callId: 'iso-a2-still-ok',
      arguments: { command: cmd },
    })
    assert.equal(stillActiveA2.status, 200)
    const stillOutA2 = extractBashOutput(stillActiveA2.json)
    assert.ok(
      stillOutA2.text.includes(`SESS=${sessA}|AGENT=alpha|CTX=${ctxATurn2}|HAS_CTX=SET|PORT=${srv.port}`),
      stillOutA2.text,
    )
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('B2: direct invoke never inherits active MCP turn systemHelpContextFile, duplicate callId preserves suspended call env/cwd, and same-turn multi-token isolation holds in both orders', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-b2-'))
  const cwd1 = join(workDir, 'cwd-one')
  const cwd2 = join(workDir, 'cwd-two')
  await Promise.all([mkdir(cwd1, { recursive: true }), mkdir(cwd2, { recursive: true })])
  const ctxFile1 = join(workDir, 'turn-ctx-1.json')
  const ctxFile2 = join(workDir, 'turn-ctx-2.json')
  for (const file of [ctxFile1, ctxFile2]) {
    await writeFile(file, JSON.stringify({ version: 1, context: 'c', nonce: randomUUID() }), {
      mode: 0o600,
    })
  }

  // ── Part 1: Direct invoke never inherits active MCP turn's systemHelpContextFile ──
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    gatewayPort: 18791,
  })
  const sessionKey = 'agent:main:webchat:dm:b2-direct-iso'
  const turnId = 'turn-b2-direct'

  const invokeOcBashDirect = async (callId: string) => {
    const lease = runtime.ensureSessionLease(sessionKey, { workspaceCwd: workDir })
    const args = {
      command:
        'printf "HAS_CTX=%s|CTX=%s|PORT=%s" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"',
    }
    const argsSha256 = computeSchemaFilteredArgsSha256(args, null)
    const idempotencyKey = computeToolIdempotencyKey(lease.leaseId, turnId, callId)
    const cap = runtime.issueSingleUseCapabilityToken({
      sessionKey,
      callId,
      toolName: 'oc_bash',
    })
    return await runtime.handleInvokeRequest({
      capabilityToken: cap.token,
      leaseId: lease.leaseId,
      fencingToken: lease.fencingToken,
      brainGen: lease.brainGen,
      sessionKey,
      call: {
        schemaVersion: 1,
        leaseId: lease.leaseId,
        turnId,
        callId,
        idempotencyKey,
        canonicalName: 'oc_bash',
        arguments: args,
        argsSha256,
        attestation: {
          kind: 'gateway_signed_grant',
          argsSha256,
          observedAt: new Date().toISOString(),
        },
      },
    })
  }

  try {
    const mcpTok = runtime.issueTurnMcpToken({
      sessionKey,
      turnId,
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile1,
      gatewayPort: 18795,
    })

    // Verified MCP execute DOES get turn context file + port
    const mcpRes = await runtime.handleMcpExecute(mcpTok.token, {
      toolName: 'oc_bash',
      callId: 'b2-mcp-active',
      arguments: {
        command:
          'printf "HAS_CTX=%s|CTX=%s|PORT=%s" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"',
      },
    })
    assert.equal(mcpRes.status, 200)
    const mcpOut = extractBashOutput(mcpRes.body as unknown as Record<string, unknown>)
    assert.ok(mcpOut.text.includes(`HAS_CTX=SET|CTX=${ctxFile1}|PORT=18795`), mcpOut.text)

    // Direct invoke with SAME sessionKey + turnId while MCP turn is ACTIVE must NOT inherit ctxFile1 or turn port 18795
    const directRes = await invokeOcBashDirect('direct-while-mcp-active')
    assert.equal(directRes.status, 200)
    const directOut = extractBashOutput(directRes.body)
    assert.equal(directOut.exitCode, 0, directOut.text)
    assert.ok(directOut.text.includes('HAS_CTX=|CTX=NONE|PORT=18791'), directOut.text)
    assert.equal(directOut.text.includes(ctxFile1), false)

    // ── Part 2: Same-turn multi-token isolation in BOTH issuance orders ──
    const cmd =
      'printf "HAS_CTX=%s|CTX=%s" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}"'

    // Order A: no-help token issued BEFORE with-help token on same turn
    const noHelpFirst = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'turn-order-a',
      workspaceCwd: workDir,
    })
    const withHelpSecond = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'turn-order-a',
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile1,
    })
    const [resNoHelpFirst, resWithHelpSecond] = await Promise.all([
      runtime.handleMcpExecute(noHelpFirst.token, {
        toolName: 'oc_bash',
        callId: 'order-a-no-help',
        arguments: { command: cmd },
      }),
      runtime.handleMcpExecute(withHelpSecond.token, {
        toolName: 'oc_bash',
        callId: 'order-a-with-help',
        arguments: { command: cmd },
      }),
    ])
    assert.ok(
      extractBashOutput(resNoHelpFirst.body as unknown as Record<string, unknown>).text.includes(
        'HAS_CTX=|CTX=NONE',
      ),
    )
    assert.ok(
      extractBashOutput(resWithHelpSecond.body as unknown as Record<string, unknown>).text.includes(
        `HAS_CTX=SET|CTX=${ctxFile1}`,
      ),
    )

    // Order B: with-help token issued BEFORE no-help token on same turn
    const withHelpFirst = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'turn-order-b',
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile2,
    })
    const noHelpSecond = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'turn-order-b',
      workspaceCwd: workDir,
    })
    const [resWithHelpFirst, resNoHelpSecond] = await Promise.all([
      runtime.handleMcpExecute(withHelpFirst.token, {
        toolName: 'oc_bash',
        callId: 'order-b-with-help',
        arguments: { command: cmd },
      }),
      runtime.handleMcpExecute(noHelpSecond.token, {
        toolName: 'oc_bash',
        callId: 'order-b-no-help',
        arguments: { command: cmd },
      }),
    ])
    assert.ok(
      extractBashOutput(resWithHelpFirst.body as unknown as Record<string, unknown>).text.includes(
        `HAS_CTX=SET|CTX=${ctxFile2}`,
      ),
    )
    assert.ok(
      extractBashOutput(resNoHelpSecond.body as unknown as Record<string, unknown>).text.includes(
        'HAS_CTX=|CTX=NONE',
      ),
    )

    mcpTok.revoke()
    noHelpFirst.revoke()
    withHelpSecond.revoke()
    withHelpFirst.revoke()
    noHelpSecond.revoke()
  } finally {
    runtime.dispose()
  }

  // ── Part 3: Duplicate callId while Request 1 is waiting in Gate 4 approval ──
  let pendingRequestId: string | null = null
  let notifyApprovalOpened!: () => void
  const approvalOpened = new Promise<void>((r) => {
    notifyApprovalOpened = r
  })
  const approvalBridge: ToolBrokerApprovalBridge = {
    openApprovalCard(ctx) {
      pendingRequestId = ctx.requestId
      notifyApprovalOpened()
    },
  }
  const approvalPolicy: LoadedActionPolicy = {
    ok: true,
    source: 'file',
    path: join(workDir, 'action-policy.yaml'),
    warnings: [],
    policy: {
      version: 1,
      defaultTier: 'human_approval',
      rules: [],
    },
  }
  const gatedRuntime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    loadedActionPolicy: approvalPolicy,
    approvalBridge,
    detachedFallbackAfterMs: 10_000,
  })
  try {
    const dupSession = 'agent:main:webchat:dm:b2-dup-call'
    const tok1 = gatedRuntime.issueTurnMcpToken({
      sessionKey: dupSession,
      turnId: 'turn-dup-1',
      workspaceCwd: cwd1,
      systemHelpContextFile: ctxFile1,
      gatewayPort: 18791,
    })
    const tok2 = gatedRuntime.issueTurnMcpToken({
      sessionKey: dupSession,
      turnId: 'turn-dup-2',
      workspaceCwd: cwd2,
      systemHelpContextFile: ctxFile2,
      gatewayPort: 18792,
    })

    const req1Promise = gatedRuntime.handleMcpExecute(tok1.token, {
      toolName: 'oc_bash',
      callId: 'dup-call-race-1',
      arguments: {
        command:
          'printf "PWD=%s|CTX=%s|PORT=%s" "$(pwd)" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"',
      },
    })
    await approvalOpened
    assert.ok(pendingRequestId, 'Request 1 should be parked in Gate 4 approval')

    // Duplicate in-flight callId with tok2 must be rejected AND must not overwrite/delete req1's cwd or env
    const req2Res = await gatedRuntime.handleMcpExecute(tok2.token, {
      toolName: 'oc_bash',
      callId: 'dup-call-race-1',
      arguments: { command: 'echo duplicate' },
    })
    assert.equal(req2Res.status, 403)
    const req2Body = req2Res.body as { readonly result?: { readonly errorCode?: string } }
    assert.equal(req2Body.result?.errorCode, 'TOOL_CALL_DUPLICATE_IN_FLIGHT')

    // Approve Request 1 -> must run with cwd1 and ctxFile1 (not clobbered by req2's acquire or finally)
    assert.equal(
      gatedRuntime.handlePermissionResponse({ requestId: pendingRequestId, behavior: 'allow' }),
      true,
    )
    const req1Res = await req1Promise
    assert.equal(req1Res.status, 200, JSON.stringify(req1Res.body))
    const req1Out = extractBashOutput(req1Res.body as unknown as Record<string, unknown>)
    assert.equal(req1Out.exitCode, 0, req1Out.text)
    assert.ok(
      req1Out.text.includes(`PWD=${cwd1}|CTX=${ctxFile1}|PORT=18791`),
      `expected Request 1 to keep cwd1 + ctxFile1 + 18791, got:\n${req1Out.text}`,
    )

    tok1.revoke()
    tok2.revoke()
  } finally {
    gatedRuntime.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('B3: pure fingerprint probe has zero side effects, renew failure fails closed, resolver throw rolls back atomically, and hot-reuse switches Turn A -> B(no bootstrap) -> C(new bootstrap)', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-b3-'))
  const sessionKey = 'agent:main:webchat:dm:b3-checks'

  // ── Part 1: Pure fingerprint probe never triggers hook provider or leaks tokens/keepalives/env ──
  const probeRuntime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 60_000,
    registerAntigravityHook: true,
  })
  try {
    assert.equal(hasActiveAntigravityBrokerHookProvider(), true)
    const fpInput: Omit<AntigravityPlatformInput, 'credential' | 'traceId'> = {
      agentId: 'main',
      sessionKey,
      gatewayPort: 18790,
      gatewayToken: 'synthetic-gw-tok',
      delegationDepth: 0,
      workspaceCwd: workDir,
    }
    const fps = Array.from({ length: 5 }, () => buildAntigravityProjectionFingerprint(fpInput))
    assert.equal(new Set(fps).size, 1, 'repeated fingerprint computations must be identical')
    assert.equal(probeRuntime.activeTurnKeepaliveCount, 0)
    assert.equal(probeRuntime.activeTurnEnvBindingCount, 0)
    assert.equal(probeRuntime.captureActiveTurnIds(sessionKey).length, 0)

    probeRuntime.dispose()
    assert.equal(hasActiveAntigravityBrokerHookProvider(), false)
    const fpWithoutProvider = buildAntigravityProjectionFingerprint(fpInput)
    assert.notEqual(fpWithoutProvider, fps[0], 'fingerprint must reflect provider presence')
  } finally {
    probeRuntime.dispose()
  }

  // ── Part 2: updateAntigravityProjectionForTurn fails closed AND destroys projection when renewBrokerTokens returns false or throws ──
  const makeProjectionForCase = async (
    name: string,
    renewBrokerTokens: (() => boolean) | null,
    onRevoke?: () => void,
  ): Promise<AntigravityPlatformProjection> => {
    const lh = join(workDir, `launch-renew-${name}`)
    const cDir = join(lh, '.gemini', 'antigravity-cli')
    await mkdir(cDir, { recursive: true })
    return {
      openClaudeHome: workDir,
      root: workDir,
      launchHome: lh,
      sessionBrainDir: join(cDir, 'brain'),
      hostPathDir: null,
      cacheDir: join(workDir, 'cache'),
      advertisedMcpTools: [],
      delegateContextFile: null,
      cliTokenFileExpiry: new Date(Date.now() + 60_000).toISOString(),
      readOnlyGuard: null,
      brokerHook: null,
      revokeTurnTokens: onRevoke ?? null,
      renewBrokerTokens,
      refreshTurnCredentials: () => {},
    }
  }
  const turnInput: AntigravityPlatformInput = {
    agentId: 'main',
    sessionKey,
    gatewayPort: 18790,
    gatewayToken: '',
    delegationDepth: 0,
    credential: {
      accessToken: 'synthetic-oauth-token',
      accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    },
  }
  let revokedOnFalse = 0
  const projFalse = await makeProjectionForCase('false', () => false, () => {
    revokedOnFalse += 1
  })
  assert.equal(updateAntigravityProjectionForTurn(projFalse, turnInput), false)
  assert.equal(revokedOnFalse, 1, 'renew returning false must trigger revokeTurnTokens cleanup')
  assert.equal(projFalse.renewBrokerTokens, null, 'destroyed projection must clear renewBrokerTokens')

  let revokedOnThrow = 0
  const projThrow = await makeProjectionForCase(
    'throw',
    () => {
      throw new Error('renew-boom')
    },
    () => {
      revokedOnThrow += 1
    },
  )
  assert.equal(updateAntigravityProjectionForTurn(projThrow, turnInput), false)
  assert.equal(revokedOnThrow, 1, 'renew throwing must trigger revokeTurnTokens cleanup')
  assert.equal(projThrow.renewBrokerTokens, null, 'destroyed projection must clear renewBrokerTokens')

  assert.equal(updateAntigravityProjectionForTurn(await makeProjectionForCase('true', () => true), turnInput), true)
  assert.equal(updateAntigravityProjectionForTurn(await makeProjectionForCase('null', null), turnInput), true)

  // ── Part 3: Custom resolver throw atomically revokes issued token (no leaked token/keepalive/env) ──
  const throwingRuntime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 60_000,
    registerAntigravityHook: true,
    resolveSystemHelpContextFile: () => {
      throw new Error('synthetic-resolver-boom')
    },
  })
  try {
    assert.throws(
      () => throwingRuntime.issueTurnMcpToken({ sessionKey, turnId: 'turn-throw-mcp' }),
      /synthetic-resolver-boom/,
    )
    assert.equal(throwingRuntime.captureActiveTurnIds(sessionKey).length, 0)
    assert.equal(throwingRuntime.activeTurnEnvBindingCount, 0)
    assert.equal(throwingRuntime.activeTurnKeepaliveCount, 0)

    assert.throws(
      () =>
        resolveActiveAntigravityBrokerHook({
          sessionKey,
          gatewayPort: 18790,
          mode: 'normal',
          workspaceCwd: workDir,
        }),
      /synthetic-resolver-boom/,
    )
    assert.equal(throwingRuntime.captureActiveTurnIds(sessionKey).length, 0)
    assert.equal(throwingRuntime.activeTurnEnvBindingCount, 0)
    assert.equal(throwingRuntime.activeTurnKeepaliveCount, 0)
  } finally {
    throwingRuntime.dispose()
  }

  // ── Part 4 (B3 corrected): Process may be hot-reused, per-turn business authority is NEVER reused across turns ──
  let masterBusinessCalls = 0
  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    if (body.kind === 'refresh') {
      return { token: `grant-${String(body.bootstrap)}`, expiresAt: Date.now() + 60_000 }
    }
    masterBusinessCalls += 1
    return { items: [{ id: `op-${String(body.grant)}` }], next: null }
  })
  let boundPort = 0
  const reuseRuntime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
    resolveGatewayPort: () => (boundPort > 0 ? boundPort : undefined),
    resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
  })
  const srv = await startBrokerAndSystemHelpServer(reuseRuntime, relay)
  boundPort = srv.port
  const sessObj = {}
  let endLogical = () => {}
  let stopAttempt = () => {}
  try {
    // Turn A: with bootstrap — bound immutably to attemptA
    endLogical = relay.begin(sessObj, 'boot-hot-A')
    stopAttempt = relay.openAttempt(sessObj, sessionKey, () => true)
    const attemptA = relay.activeAttemptContextFile(sessionKey)
    assert.ok(attemptA)

    const bindingA = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(bindingA?.mcpToken)
    // Same-turn renew while attemptA is still active succeeds (maintains transport only)
    assert.equal(bindingA.renew?.(), true)

    const resA = await postMcpExecute(srv.baseUrl, bindingA.mcpToken, {
      toolName: 'oc_bash',
      callId: 'hot-reuse-a',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(resA.status, 200)
    const outA = extractBashOutput(resA.json)
    assert.equal(outA.exitCode, 0, outA.text)
    assert.deepEqual(parseJsonLineFromBashOutput(outA.text), {
      items: [{ id: 'op-grant-boot-hot-A' }],
      next: null,
    })
    assert.equal(masterBusinessCalls, 1)

    // Close Turn A -> Turn A's binding CANNOT renew across turn boundary or borrow Turn B/C authority
    stopAttempt()
    endLogical()
    assert.equal(
      bindingA.renew?.(),
      false,
      'B3: renewBrokerTokens must fail closed once bound attempt closes (never mints new business authority)',
    )

    // Turn B (NO bootstrap): stale queued Turn A request arriving during Turn B is rejected; Turn B needs its own fresh binding
    endLogical = relay.begin(sessObj, undefined)
    stopAttempt = relay.openAttempt(sessObj, sessionKey, () => true)
    assert.equal(relay.activeAttemptContextFile(sessionKey), undefined)

    const staleInB = await postMcpExecute(srv.baseUrl, bindingA.mcpToken, {
      toolName: 'oc_bash',
      callId: 'hot-reuse-stale-a-in-b',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(staleInB.status, 403, `stale Turn A token must be rejected during Turn B, got: ${JSON.stringify(staleInB.json)}`)
    assert.equal(masterBusinessCalls, 1)

    const bindingB = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(bindingB?.mcpToken)

    const envB = await postMcpExecute(srv.baseUrl, bindingB.mcpToken, {
      toolName: 'oc_bash',
      callId: 'hot-reuse-b-env',
      arguments: {
        command: 'printf "HAS_CTX=%s|CTX=%s" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}"',
      },
    })
    assert.equal(envB.status, 200)
    assert.ok(extractBashOutput(envB.json).text.includes('HAS_CTX=|CTX=NONE'))

    const resB = await postMcpExecute(srv.baseUrl, bindingB.mcpToken, {
      toolName: 'oc_bash',
      callId: 'hot-reuse-b-cli',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(resB.status, 200)
    assert.equal(extractBashOutput(resB.json).exitCode, 1)
    assert.equal(masterBusinessCalls, 1)

    // Close Turn B -> Turn C (NEW bootstrap): Turn A's old binding STILL fails closed & cannot borrow Turn C's grant!
    stopAttempt()
    endLogical()
    endLogical = relay.begin(sessObj, 'boot-hot-C')
    stopAttempt = relay.openAttempt(sessObj, sessionKey, () => true)
    const attemptC = relay.activeAttemptContextFile(sessionKey)
    assert.ok(attemptC)
    assert.notEqual(attemptC, attemptA)

    assert.equal(bindingA.renew?.(), false, 'Turn A binding must still refuse renewal even after Turn C opens')
    const staleInC = await postMcpExecute(srv.baseUrl, bindingA.mcpToken, {
      toolName: 'oc_bash',
      callId: 'hot-reuse-stale-a-in-c',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(staleInC.status, 403, `stale Turn A token must be rejected during Turn C, got: ${JSON.stringify(staleInC.json)}`)
    assert.equal(masterBusinessCalls, 1, 'stale Turn A call during Turn C must produce 0 Master calls')

    // Turn C's own fresh per-turn binding succeeds with Turn C's grant
    const bindingC = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(bindingC?.mcpToken)
    const resC = await postMcpExecute(srv.baseUrl, bindingC.mcpToken, {
      toolName: 'oc_bash',
      callId: 'hot-reuse-c',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(resC.status, 200)
    const outC = extractBashOutput(resC.json)
    assert.equal(outC.exitCode, 0, outC.text)
    assert.deepEqual(parseJsonLineFromBashOutput(outC.text), {
      items: [{ id: 'op-grant-boot-hot-C' }],
      next: null,
    })
    assert.equal(masterBusinessCalls, 2)

    bindingA.revoke?.()
    bindingB.revoke?.()
    bindingC.revoke?.()
    assert.equal(reuseRuntime.activeTurnEnvBindingCount, 0)
    assert.equal(reuseRuntime.activeTurnKeepaliveCount, 0)
  } finally {
    stopAttempt()
    endLogical()
    reuseRuntime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('B4: authoritative live listening port resolveGatewayPort overrides stale req.gatewayPort in brokerUrl and oc_bash', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-b4-'))
  let livePort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
    resolveGatewayPort: () => (livePort > 0 ? livePort : undefined),
  })
  const srv = await startBrokerAndSystemHelpServer(runtime)
  livePort = srv.port
  const staleConfigPort = livePort === 18799 ? 18798 : 18799

  try {
    const binding = resolveActiveAntigravityBrokerHook({
      sessionKey: 'agent:main:webchat:dm:b4-live-port',
      gatewayPort: staleConfigPort,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(binding?.mcpToken)
    assert.equal(
      binding.brokerUrl,
      `http://127.0.0.1:${livePort}`,
      'brokerUrl must use authoritative live listening port instead of stale config port',
    )

    const res = await postMcpExecute(srv.baseUrl, binding.mcpToken, {
      toolName: 'oc_bash',
      callId: 'b4-port-check',
      arguments: {
        command: 'printf "PORT=%s" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"',
      },
    })
    assert.equal(res.status, 200)
    const out = extractBashOutput(res.json)
    assert.equal(out.exitCode, 0, out.text)
    assert.ok(out.text.includes(`PORT=${livePort}`), out.text)
    assert.equal(out.text.includes(`PORT=${staleConfigPort}`), false)

    binding.revoke?.()
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('B5/B6: custom baseToolEnv secret stripping, authoritative agentId override across oc_bash & oc_grep, and read_only/hermetic mode enforcement', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-sec-'))
  const launchHome = join(workDir, 'launch')
  const configDir = join(workDir, 'config')
  const sharedConfigDir = join(workDir, 'shared-config')
  const fakeBinDir = join(workDir, 'fake-bin')
  const rgDumpFile = join(workDir, 'rg-env-dump.txt')
  const ensurePrivateDir = (dir: string): string => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }
  await Promise.all([
    mkdir(launchHome, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(sharedConfigDir, { recursive: true }),
    mkdir(fakeBinDir, { recursive: true }),
    mkdir(join(workDir, 'launch-h'), { recursive: true }),
    mkdir(join(workDir, 'config-h'), { recursive: true }),
    mkdir(join(workDir, 'launch-n'), { recursive: true }),
    mkdir(join(workDir, 'config-n'), { recursive: true }),
  ])
  const ctxFile = join(workDir, 'ctx.json')
  await writeFile(ctxFile, JSON.stringify({ version: 1, context: 'c', nonce: randomUUID() }), {
    mode: 0o600,
  })
  await writeFile(join(workDir, 'needle.txt'), 'hello needle\n', 'utf8')

  // Fake `rg` executable to inspect the exact env passed to `oc_grep`
  const fakeRg = join(fakeBinDir, 'rg')
  await writeFile(
    fakeRg,
    `#!/usr/bin/env bash\nenv | grep -E '^(OPENCLAUDE_|OC_)' | sort > ${JSON.stringify(rgDumpFile)}\necho "needle.txt:1:hello needle"\nexit 0\n`,
    { mode: 0o755 },
  )
  await chmod(fakeRg, 0o755)

  // 1. Strict port & path validation
  assert.equal(normalizeValidGatewayPort(18790), 18790)
  assert.equal(normalizeValidGatewayPort('18795'), 18795)
  assert.equal(normalizeValidGatewayPort(0), undefined)
  assert.equal(normalizeValidGatewayPort(-1), undefined)
  assert.equal(normalizeValidGatewayPort(65536), undefined)
  assert.equal(normalizeValidGatewayPort(18790.5), undefined)
  assert.equal(normalizeValidGatewayPort('018790'), undefined)
  assert.equal(normalizeValidGatewayPort('abc'), undefined)
  assert.equal(normalizeValidGatewayPort(''), undefined)

  assert.equal(normalizeSafeAbsolutePath('/tmp/ctx.json'), '/tmp/ctx.json')
  assert.equal(normalizeSafeAbsolutePath(''), undefined)
  assert.equal(normalizeSafeAbsolutePath('   '), undefined)
  assert.equal(normalizeSafeAbsolutePath('relative/ctx.json'), undefined)
  assert.equal(normalizeSafeAbsolutePath('/tmp/bad\nctx.json'), undefined)
  assert.equal(normalizeSafeAbsolutePath('/tmp/bad\0ctx.json'), undefined)

  // 2. scrubToolBrokerEnv strips every ToolBroker credential/endpoint key
  const scrubbedRaw = scrubToolBrokerEnv({
    PATH: '/usr/bin',
    OPENCLAUDE_GATEWAY_PORT: '18790',
    OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: ctxFile,
    OPENCLAUDE_TOOL_BROKER_URL: 'http://127.0.0.1:18790',
    OPENCLAUDE_TOOL_BROKER_HOOK_TOKEN: 'octh1.secret.sig',
    OPENCLAUDE_TOOL_BROKER_HOOK_TOKEN_FILE: '/tmp/hook.tok',
    OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: 'octm1.secret.sig',
    OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE: '/tmp/mcp.tok',
    OC_TOOL_BROKER_SECRET: 'must-strip',
  })
  assert.equal(scrubbedRaw.OPENCLAUDE_GATEWAY_PORT, '18790')
  assert.equal(scrubbedRaw.OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE, ctxFile)
  assert.equal('OPENCLAUDE_TOOL_BROKER_URL' in scrubbedRaw, false)
  assert.equal('OPENCLAUDE_TOOL_BROKER_HOOK_TOKEN' in scrubbedRaw, false)
  assert.equal('OPENCLAUDE_TOOL_BROKER_HOOK_TOKEN_FILE' in scrubbedRaw, false)
  assert.equal('OPENCLAUDE_TOOL_BROKER_MCP_TOKEN' in scrubbedRaw, false)
  assert.equal('OPENCLAUDE_TOOL_BROKER_MCP_TOKEN_FILE' in scrubbedRaw, false)
  assert.equal('OC_TOOL_BROKER_SECRET' in scrubbedRaw, false)

  // 3. buildDefaultBrokerToolEnv & buildScrubbedSessionToolEnv strip gateway/container/delegate secrets & enforce authoritative agentId
  const defaultWithOpts = buildDefaultBrokerToolEnv(workDir, {
    gatewayPort: 18791,
    baselineSkillsDir: '/run/oc/platform/current/ccb-baseline/skills',
  })
  assert.equal(defaultWithOpts.OPENCLAUDE_GATEWAY_PORT, '18791')
  assert.equal(
    defaultWithOpts.OPENCLAUDE_BASELINE_SKILLS_DIR,
    '/run/oc/platform/current/ccb-baseline/skills',
  )
  const defaultNoOpts = buildDefaultBrokerToolEnv(workDir)
  assert.equal('OPENCLAUDE_GATEWAY_PORT' in defaultNoOpts, false)
  assert.equal('OPENCLAUDE_BASELINE_SKILLS_DIR' in defaultNoOpts, false)

  const poisonedBaseEnv: Record<string, string> = {
    ...defaultNoOpts,
    PATH: `${fakeBinDir}:${defaultNoOpts.PATH}`,
    OPENCLAUDE_AGENT_ID: 'spoofed-evil-agent',
    OC_AGENT_ID: 'spoofed-evil-oc',
    OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: '/tmp/ambient-must-not-leak.json',
    OPENCLAUDE_GATEWAY_PORT: '99999',
    OPENCLAUDE_GATEWAY_TOKEN: 'SENTINEL_GW_TOKEN_SECRET',
    OPENCLAUDE_GATEWAY_TOKEN_FILE: '/tmp/SENTINEL_GW_TOKEN_FILE',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'SENTINEL_CONTAINER_TOKEN_SECRET',
    OPENCLAUDE_V3_CONTAINER_TOKEN_FILE: '/tmp/SENTINEL_CONTAINER_TOKEN_FILE',
    OPENCLAUDE_DELEGATE_TOKEN: 'SENTINEL_DELEGATE_TOKEN_SECRET',
    OPENCLAUDE_DELEGATE_CONTEXT_FILE: '/tmp/SENTINEL_DELEGATE_CTX_FILE',
    OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: 'octm1.never',
    OC_TOOL_BROKER_HOOK_TOKEN: 'octh1.never',
  }

  const sessionEnvNoTurn = buildScrubbedSessionToolEnv(
    poisonedBaseEnv,
    'agent:auth-agent:webchat:dm:sec-check',
  )
  assert.equal(sessionEnvNoTurn.OPENCLAUDE_AGENT_ID, 'auth-agent')
  assert.equal(sessionEnvNoTurn.OC_AGENT_ID, 'auth-agent')
  for (const forbidden of [
    'OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE',
    'OPENCLAUDE_GATEWAY_PORT',
    'OPENCLAUDE_GATEWAY_TOKEN',
    'OPENCLAUDE_GATEWAY_TOKEN_FILE',
    'OPENCLAUDE_V3_CONTAINER_TOKEN',
    'OPENCLAUDE_V3_CONTAINER_TOKEN_FILE',
    'OPENCLAUDE_DELEGATE_TOKEN',
    'OPENCLAUDE_DELEGATE_CONTEXT_FILE',
    'OPENCLAUDE_TOOL_BROKER_MCP_TOKEN',
    'OC_TOOL_BROKER_HOOK_TOKEN',
  ]) {
    assert.equal(forbidden in sessionEnvNoTurn, false, `${forbidden} must be stripped`)
  }

  // 4. Runtime oc_bash AND oc_grep with poisoned baseToolEnv never leak sentinel secrets & enforce authoritative agentId
  const poisonedRuntime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    baseToolEnv: poisonedBaseEnv,
  })
  try {
    const sessKey = 'agent:trusted-worker:webchat:dm:b5-runtime-check'
    const tok = poisonedRuntime.issueTurnMcpToken({
      sessionKey: sessKey,
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile,
      gatewayPort: 18793,
    })

    const bashRes = await poisonedRuntime.handleMcpExecute(tok.token, {
      toolName: 'oc_bash',
      callId: 'b5-bash-scrub',
      arguments: {
        command: [
          'printf "AGENT=%s|OC_AGENT=%s|CTX=%s|PORT=%s|SECRETS=%s%s%s%s%s%s%s" ',
          '"$OPENCLAUDE_AGENT_ID" "$OC_AGENT_ID" ',
          '"${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}" "${OPENCLAUDE_GATEWAY_PORT:-NONE}" ',
          '"${OPENCLAUDE_GATEWAY_TOKEN:-}" "${OPENCLAUDE_GATEWAY_TOKEN_FILE:-}" ',
          '"${OPENCLAUDE_V3_CONTAINER_TOKEN:-}" "${OPENCLAUDE_V3_CONTAINER_TOKEN_FILE:-}" ',
          '"${OPENCLAUDE_DELEGATE_TOKEN:-}" "${OPENCLAUDE_DELEGATE_CONTEXT_FILE:-}" ',
          '"${OPENCLAUDE_TOOL_BROKER_MCP_TOKEN:-}"',
        ].join(''),
      },
    })
    assert.equal(bashRes.status, 200)
    const bashOut = extractBashOutput(bashRes.body as unknown as Record<string, unknown>)
    assert.equal(bashOut.exitCode, 0, bashOut.text)
    assert.ok(
      bashOut.text.includes(`AGENT=trusted-worker|OC_AGENT=trusted-worker|CTX=${ctxFile}|PORT=18793|SECRETS=`),
      bashOut.text,
    )
    assert.equal(bashOut.text.includes('SENTINEL_'), false)
    assert.equal(bashOut.text.includes('spoofed-evil'), false)

    const grepRes = await poisonedRuntime.handleMcpExecute(tok.token, {
      toolName: 'oc_grep',
      callId: 'b5-grep-scrub',
      arguments: { pattern: 'needle' },
    })
    assert.equal(grepRes.status, 200, JSON.stringify(grepRes.body))
    const rgEnvText = await readFile(rgDumpFile, 'utf8')
    assert.ok(rgEnvText.includes('OPENCLAUDE_AGENT_ID=trusted-worker'), rgEnvText)
    assert.ok(rgEnvText.includes('OC_AGENT_ID=trusted-worker'), rgEnvText)
    assert.equal(rgEnvText.includes('SENTINEL_'), false, rgEnvText)
    assert.equal(rgEnvText.includes('spoofed-evil'), false, rgEnvText)
    assert.equal(
      rgEnvText.includes('OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE'),
      false,
      `oc_grep must never receive OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE, got:\n${rgEnvText}`,
    )

    tok.revoke()
  } finally {
    poisonedRuntime.dispose()
  }

  // 5. projectAntigravityTurnHooks forwards systemHelpContextFile & real roProj.brokerHook.mcpTokenFile enforces 403 read_only
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
    baselineSkillsDir: '/run/oc/platform/current/ccb-baseline/skills',
  })
  const srv = await startBrokerAndSystemHelpServer(runtime)
  try {
    const normalProj = projectAntigravityTurnHooks({
      launchHome: join(workDir, 'launch-n'),
      configDir: join(workDir, 'config-n'),
      sharedConfigDir,
      ensurePrivateDir,
      sessionKey: 'agent:main:webchat:dm:normal-proj-syshelp',
      gatewayPort: srv.port,
      readOnly: false,
      hermeticNoTools: false,
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile,
    })
    assert.ok(normalProj.brokerHook?.mcpTokenFile)
    const normalMcpToken = (await readFile(normalProj.brokerHook.mcpTokenFile, 'utf8')).trim()
    const normalRes = await postMcpExecute(srv.baseUrl, normalMcpToken, {
      toolName: 'oc_bash',
      callId: 'normal-proj-env',
      arguments: {
        command:
          'printf "CTX=%s|PORT=%s|SKILLS=%s" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-}" "${OPENCLAUDE_GATEWAY_PORT:-}" "${OPENCLAUDE_BASELINE_SKILLS_DIR:-}"',
      },
    })
    assert.equal(normalRes.status, 200, JSON.stringify(normalRes.json))
    const normalOut = extractBashOutput(normalRes.json)
    assert.equal(normalOut.exitCode, 0, normalOut.text)
    assert.ok(
      normalOut.text.includes(
        `CTX=${ctxFile}|PORT=${srv.port}|SKILLS=/run/oc/platform/current/ccb-baseline/skills`,
      ),
      normalOut.text,
    )

    const roProj = projectAntigravityTurnHooks({
      launchHome,
      configDir,
      sharedConfigDir,
      ensurePrivateDir,
      sessionKey: 'agent:main:webchat:dm:ro-syshelp',
      gatewayPort: srv.port,
      readOnly: true,
      hermeticNoTools: false,
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile,
    })
    assert.ok(roProj.brokerHook?.mcpTokenFile, 'read_only projection must emit mcpTokenFile')
    const projectedRoToken = (await readFile(roProj.brokerHook.mcpTokenFile, 'utf8')).trim()
    const roRes = await postMcpExecute(srv.baseUrl, projectedRoToken, {
      toolName: 'oc_bash',
      callId: 'ro-deny-check',
      arguments: { command: 'echo should-be-denied' },
    })
    assert.equal(roRes.status, 403)
    assert.equal(roRes.json.errorCode, 'EXEC_POLICY_READ_ONLY_DENIED')

    const hermeticProj = projectAntigravityTurnHooks({
      launchHome: join(workDir, 'launch-h'),
      configDir: join(workDir, 'config-h'),
      sharedConfigDir,
      ensurePrivateDir,
      sessionKey: 'agent:main:webchat:dm:hermetic-syshelp',
      gatewayPort: srv.port,
      readOnly: true,
      hermeticNoTools: true,
      workspaceCwd: workDir,
      systemHelpContextFile: ctxFile,
    })
    assert.equal(hermeticProj.brokerHook?.mcpTokenFile, null)

    normalProj.revokeTurnTokens?.()
    roProj.revokeTurnTokens?.()
    hermeticProj.revokeTurnTokens?.()
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})
