/**
 * P0 Exit Gate #1 — ToolBroker Turn-Isolation Closure (B1–B6 Mechanical Acceptance Matrix).
 *
 * Mirrors `docs/PLATFORM_PARITY_P0_V2_1_DECISIONS.md` §1.2 & §7.2 Exit Gate #1:
 *   - B1: Supported Broker engine allowlist, forbidden non-Broker/untrusted projection,
 *         and legacy shared `contextFile(sessionKey)` never carrying live credentials.
 *   - B2: `inFlight` reservation strictly precedes `byCallKey` / `activeCallWorkspaceCwd`
 *         registration; immutable `attempt` binding never drifts to newer turns; pending
 *         Gate 4 approval returning `'approve'` across turn boundary is rejected with 0 Master calls.
 *   - B3: Process reusable, per-turn business authority NEVER reusable — renew never mints new
 *         authority, stale queued calls fail closed, renew failure actually destroys projection
 *         (`revokeTurnTokens` + `cleanup` + credential wipe), and lifecycle counters close to 0.
 *   - B4: Authoritative live listening port — non-authoritative hint overridden by live port,
 *         explicit authoritative conflict rejected (`TOOL_BROKER_GATEWAY_PORT_CONFLICT`),
 *         unready listener refuses System Help projection (`TOOL_BROKER_GATEWAY_PORT_NOT_READY`),
 *         and port rebind immediately invalidates old bindings (`TOOL_BROKER_GATEWAY_PORT_REBOUND`).
 *   - B5: Positive env allowlist blocks arbitrary unlisted keys; unresolvable identity `sessionKey`
 *         rejected (`TOOL_BROKER_IDENTITY_UNRESOLVABLE`); synthetic `$HOME/.profile` /
 *         `.bash_profile` / `.bash_login` / `.bashrc` & `BASH_ENV`/`ENV` sentinels cannot leak or forge env.
 *   - B6: Real `SystemHelpRelay` two-turn isolation matrix — `ephemeral_turn`, `managed_job`, and
 *         `daemon_service` independent delayed barriers all fail across active Turn B with 0 Master
 *         business calls; cross-turn pending approval rejected; Turn B positive & same-attempt `wait`
 *         succeed; no-bootstrap / delegate / retry / destroy / restart matrix; separate `refresh`,
 *         `business`, and `rejection` counters verified.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/toolBrokerP0ExitGate1.test.ts
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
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
  createProjectionLifecycleTracker,
  destroyAntigravityProjection,
  updateAntigravityProjectionForTurn,
} from '../engine/antigravity/projectionReuse.js'
import { resolveActiveAntigravityBrokerHook } from '../engine/antigravityBrokerHook.js'
import {
  cleanupAntigravityLaunch,
  projectAntigravityPlatform,
  type AntigravityPlatformInput,
  type AntigravityPlatformProjection,
} from '../engine/antigravityPlatform.js'
import { ToolBrokerPolicyError } from '../execEnv/index.js'
import {
  TOOL_BROKER_MCP_TOKEN_HEADER,
  handleToolBrokerLocalHttp,
} from '../routes/toolBrokerLocalRoute.js'
import { handleSystemHelpLocal } from '../systemHelpHttp.js'
import {
  SUPPORTED_SYSTEM_HELP_BROKER_ENGINES,
  SYSTEM_HELP_LOCAL_PATH,
  SystemHelpRelay,
  SystemHelpRelayError,
  activeSystemHelpAttemptBinding,
  isSystemHelpBrokerEngineSupported,
  setSystemHelpRelay,
  type GatewayPortAuthority,
} from '../systemHelpRelay.js'
import { BrokerBashJobManager } from '../toolBrokerBashJobs.js'
import {
  ALLOWED_BROKER_TOOL_ENV_KEYS,
  buildDefaultBrokerToolEnv,
  buildScrubbedSessionToolEnv,
} from '../toolBrokerLocalTools.js'
import {
  GatewayToolBrokerRuntime,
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

async function startTestServer(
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
        sendJson: (r, status, payload) => sendJson(r, status, payload),
        runtime,
      })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address() as AddressInfo
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections()
        server.close(() => resolveClose())
      }),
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
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json }
}

function extractBashOutput(body: Record<string, unknown>): {
  readonly kind?: string
  readonly jobId?: string
  readonly exitCode: number | null
  readonly text: string
} {
  const result = body.result as { readonly output?: Record<string, unknown> } | undefined
  const out = result?.output
  assert.ok(out && typeof out === 'object', `expected result.output in ${JSON.stringify(body)}`)
  return {
    kind: typeof out.kind === 'string' ? out.kind : undefined,
    jobId: typeof out.jobId === 'string' ? out.jobId : undefined,
    exitCode: typeof out.exitCode === 'number' ? out.exitCode : null,
    text: typeof out.text === 'string' ? out.text : '',
  }
}

function parseJsonLineFromBashOutput(text: string): unknown {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') || l.startsWith('['))
  assert.ok(lines.length > 0, `expected JSON line in bash output:\n${text}`)
  return JSON.parse(lines[lines.length - 1]!)
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for file: ${filePath}`)
}

function makeHumanApprovalPolicy(workDir: string): LoadedActionPolicy {
  return {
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
}

// ════════════════════════════════════════════════════════════════════════════════
// B1: Supported engines, non-Broker forbidden, shared contextFile never live
// ════════════════════════════════════════════════════════════════════════════════
test('Exit Gate #1 [B1]: supported engine allowlist, non-Broker projection forbidden, and legacy shared contextFile never carries live credentials', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-p0-gate1-b1-'))
  const prevHome = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = workDir
  try {
    // 1. Frozen supported Broker engine allowlist
    assert.ok(SUPPORTED_SYSTEM_HELP_BROKER_ENGINES.length > 0, 'supported Broker engine list must be non-empty')
    assert.equal(Object.isFrozen(SUPPORTED_SYSTEM_HELP_BROKER_ENGINES), true, 'engine allowlist must be frozen')
    for (const engineId of SUPPORTED_SYSTEM_HELP_BROKER_ENGINES) {
      assert.equal(isSystemHelpBrokerEngineSupported(engineId), true, `expected ${engineId} supported`)
    }
    for (const unsupported of ['', ' ', 'ccb', 'codex', 'pi', 'zcode', 'grok', 'legacy-raw', 'unknown-engine']) {
      assert.equal(
        isSystemHelpBrokerEngineSupported(unsupported),
        false,
        `unsupported engine "${unsupported}" must be rejected`,
      )
    }

    // 2. Shared contextFile(sessionKey) NEVER carries live credentials across full lifecycle
    const relay = new SystemHelpRelay(async (raw) => {
      const body = raw as Record<string, unknown>
      if (body.kind === 'refresh') return { token: 'grant-b1', expiresAt: Date.now() + 60_000 }
      return { ok: true }
    })
    const owner = {}
    const sessionObj = {}
    const sessionKey = 'agent:main:webchat:dm:gate1-b1'
    setSystemHelpRelay(owner, relay)

    const sharedPath = relay.contextFile(sessionKey)
    const assertSharedUnavailable = async (phase: string) => {
      const parsed = JSON.parse(await readFile(sharedPath, 'utf8')) as Record<string, unknown>
      assert.equal(parsed.available, false, `${phase}: shared contextFile must remain unavailable`)
      assert.equal('context' in parsed, false, `${phase}: shared contextFile must never contain bootstrap context`)
      assert.equal('nonce' in parsed, false, `${phase}: shared contextFile must never contain nonce`)
    }

    await assertSharedUnavailable('before-begin')
    assert.equal(activeSystemHelpAttemptBinding(owner, sessionKey), undefined)

    const endLogical = relay.begin(sessionObj, 'secret-bootstrap-b1')
    const stopAttempt = relay.openAttempt(sessionObj, sessionKey, () => true)
    try {
      const bound = activeSystemHelpAttemptBinding(owner, sessionKey)
      assert.ok(bound, 'active attempt must yield immutable BoundSystemHelpAttempt')
      assert.equal(bound.isActive(), true)
      assert.notEqual(bound.attemptFile, sharedPath)
      assert.equal(statSync(bound.attemptFile).mode & 0o777, 0o600)
      const attemptJson = JSON.parse(await readFile(bound.attemptFile, 'utf8')) as Record<string, unknown>
      assert.equal(attemptJson.nonce, bound.nonce)
      assert.equal(attemptJson.context, 'secret-bootstrap-b1')
      await assertSharedUnavailable('during-active-attempt')

      // 3. Persistent Antigravity MCP server env never directly projects shared systemHelpContextFile
      const proj = projectAntigravityPlatform({
        credential: { accessToken: 'tok-b1', accessTokenExpiresAt: '2026-12-30T00:00:00Z' },
        agentId: 'main',
        sessionKey,
        gatewayPort: 18789,
        gatewayToken: '',
        delegationDepth: 0,
        hostBin: null,
        systemHelpContextFile: sharedPath,
      })
      try {
        const mcpCfg = JSON.parse(
          await readFile(join(proj.launchHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'),
        ) as { mcpServers: Record<string, { env: Record<string, string> }> }
        const srvEnv = Object.values(mcpCfg.mcpServers)[0]?.env ?? {}
        assert.equal(
          'OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE' in srvEnv,
          false,
          'persistent MCP server env must never directly receive OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE',
        )
      } finally {
        cleanupAntigravityLaunch(proj)
      }

      // 4. Direct (non-MCP-turn) ToolBroker invoke never inherits active attempt even for same sessionKey
      const runtime = new GatewayToolBrokerRuntime({
        homeDir: workDir,
        turnKeepaliveIntervalMs: 0,
        gatewayPort: 18791,
        resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
      })
      try {
        const lease = runtime.ensureSessionLease(sessionKey)
        const args = { command: 'printf "HAS=%s|CTX=%s" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE+SET}" "${OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE:-NONE}"' }
        const argsSha256 = computeSchemaFilteredArgsSha256(args, null)
        const cap = runtime.issueSingleUseCapabilityToken({ sessionKey, callId: 'b1-direct', toolName: 'oc_bash' })
        const directRes = await runtime.handleInvokeRequest({
          capabilityToken: cap.token,
          leaseId: lease.leaseId,
          fencingToken: lease.fencingToken,
          brainGen: lease.brainGen,
          sessionKey,
          call: {
            schemaVersion: 1,
            leaseId: lease.leaseId,
            turnId: 'direct-turn-1',
            callId: 'b1-direct',
            idempotencyKey: computeToolIdempotencyKey(lease.leaseId, 'direct-turn-1', 'b1-direct'),
            canonicalName: 'oc_bash',
            arguments: args,
            argsSha256,
            attestation: { kind: 'gateway_signed_grant', argsSha256, observedAt: new Date().toISOString() },
          },
        })
        assert.equal(directRes.status, 200)
        assert.ok(extractBashOutput(directRes.body).text.includes('HAS=|CTX=NONE'))
      } finally {
        runtime.dispose()
      }

      stopAttempt()
      assert.equal(bound.isActive(), false)
      assert.equal(existsSync(bound.attemptFile), false)
      assert.equal(activeSystemHelpAttemptBinding(owner, sessionKey), undefined)
      await assertSharedUnavailable('after-close')
    } finally {
      stopAttempt()
      endLogical()
    }
  } finally {
    if (prevHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = prevHome
    await rm(workDir, { recursive: true, force: true })
  }
})

// ════════════════════════════════════════════════════════════════════════════════
// B2: inFlight precedes registration, immutable attempt binding, approval re-verify
// ════════════════════════════════════════════════════════════════════════════════
test('Exit Gate #1 [B2]: inFlight precedes call registration, immutable attempt binding never drifts, and cross-turn approval re-verify rejects with 0 Master calls', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-p0-gate1-b2-'))
  const cwd1 = join(workDir, 'cwd-a')
  const cwd2 = join(workDir, 'cwd-b')
  await Promise.all([mkdir(cwd1, { recursive: true }), mkdir(cwd2, { recursive: true })])

  let masterBusinessCalls = 0
  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    if (body.kind === 'refresh') {
      return { token: `grant-${String(body.bootstrap)}`, expiresAt: Date.now() + 60_000 }
    }
    masterBusinessCalls += 1
    return { prefs: { grant: body.grant } }
  })

  const pendingApprovals: Array<{ requestId: string; callId: string }> = []
  let approvalWaiter: (() => void) | null = null
  const approvalBridge: ToolBrokerApprovalBridge = {
    openApprovalCard(ctx) {
      pendingApprovals.push({ requestId: ctx.requestId, callId: ctx.callId })
      approvalWaiter?.()
      approvalWaiter = null
    },
  }
  const waitApprovalOrEarlyReturn = async <T>(reqPromise: Promise<T>): Promise<{ requestId: string; callId: string }> => {
    if (pendingApprovals.length > 0) return pendingApprovals.shift()!
    const opened = new Promise<void>((resolveWait) => {
      approvalWaiter = resolveWait
    })
    await Promise.race([
      opened,
      reqPromise.then((res) => {
        throw new Error(`Request returned early before opening approval card: ${JSON.stringify(res)}`)
      }),
    ])
    return pendingApprovals.shift()!
  }

  let livePort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    loadedActionPolicy: makeHumanApprovalPolicy(workDir),
    approvalBridge,
    detachedFallbackAfterMs: 10_000,
    resolveGatewayPortAuthority: () =>
      livePort > 0 ? { ready: true, port: livePort, generation: 1 } : { ready: false, generation: 0 },
    resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
  })
  const srv = await startTestServer(runtime, relay)
  livePort = srv.port

  const sessionKey = 'agent:main:webchat:dm:gate1-b2'
  const sessionObj = {}
  let endLogicalA = () => {}
  let stopAttemptA = () => {}
  let endLogicalB = () => {}
  let stopAttemptB = () => {}

  try {
    // ── Part 1: Duplicate callId rejected by inFlight BEFORE registering byCallKey / activeCallWorkspaceCwd ──
    endLogicalA = relay.begin(sessionObj, 'boot-b2-A')
    stopAttemptA = relay.openAttempt(sessionObj, sessionKey, () => true)
    const tok1 = runtime.issueTurnMcpToken({ sessionKey, turnId: 'b2-turn-1', workspaceCwd: cwd1 })
    const tok2 = runtime.issueTurnMcpToken({ sessionKey, turnId: 'b2-turn-2', workspaceCwd: cwd2 })

    const req1Promise = runtime.handleMcpExecute(tok1.token, {
      toolName: 'oc_bash',
      callId: 'b2-dup-call-id',
      arguments: { command: 'printf "PWD=%s" "$(pwd)"' },
    })
    const appr1 = await waitApprovalOrEarlyReturn(req1Promise)
    assert.equal(appr1.callId, 'b2-dup-call-id')

    // Duplicate callId MUST be rejected by inFlight without touching byCallKey / activeCallWorkspaceCwd
    const dupRes = await runtime.handleMcpExecute(tok2.token, {
      toolName: 'oc_bash',
      callId: 'b2-dup-call-id',
      arguments: { command: 'echo dup-must-fail' },
    })
    assert.equal(dupRes.status, 403)
    assert.equal(
      (dupRes.body as { readonly result?: { readonly errorCode?: string } }).result?.errorCode,
      'TOOL_CALL_DUPLICATE_IN_FLIGHT',
    )

    // Approve req1 -> keeps cwd1 cleanly
    assert.equal(runtime.handlePermissionResponse({ requestId: appr1.requestId, behavior: 'allow' }), true)
    const req1Res = await req1Promise
    assert.equal(req1Res.status, 200, JSON.stringify(req1Res.body))
    assert.ok(extractBashOutput(req1Res.body as unknown as Record<string, unknown>).text.includes(`PWD=${cwd1}`))

    // After req1 finishes, no leaked cwd/byCallKey entry remains: reusing same callId on tok2 uses cwd2
    const afterReq = runtime.handleMcpExecute(tok2.token, {
      toolName: 'oc_bash',
      callId: 'b2-dup-call-id',
      arguments: { command: 'printf "PWD=%s" "$(pwd)"' },
    })
    const appr2 = await waitApprovalOrEarlyReturn(afterReq)
    assert.equal(runtime.handlePermissionResponse({ requestId: appr2.requestId, behavior: 'allow' }), true)
    const afterRes = await afterReq
    assert.equal(afterRes.status, 200)
    assert.ok(extractBashOutput(afterRes.body as unknown as Record<string, unknown>).text.includes(`PWD=${cwd2}`))

    // ── Part 2: Pending approval in Turn A returning 'approve' after Turn B opens MUST be rejected (0 Master calls) ──
    const crossTurnPromise = runtime.handleMcpExecute(tok1.token, {
      toolName: 'oc_bash',
      callId: 'b2-cross-turn-approval',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    const apprCross = await waitApprovalOrEarlyReturn(crossTurnPromise)

    // Close Turn A and open Turn B on the SAME sessionKey (do NOT revoke tok1!)
    stopAttemptA()
    endLogicalA()
    endLogicalB = relay.begin(sessionObj, 'boot-b2-B')
    stopAttemptB = relay.openAttempt(sessionObj, sessionKey, () => true)
    assert.ok(relay.activeAttemptBinding(sessionKey)?.isActive())

    // Now human clicks 'approve' on Turn A's pending card while Turn B is active!
    assert.equal(runtime.handlePermissionResponse({ requestId: apprCross.requestId, behavior: 'allow' }), true)
    const crossTurnRes = await crossTurnPromise
    assert.equal(
      crossTurnRes.status,
      403,
      `pending Turn A approval returning after Turn B opened must be denied, got: ${JSON.stringify(crossTurnRes.body)}`,
    )
    assert.equal(
      masterBusinessCalls,
      0,
      'rejected cross-turn approval must produce 0 Master business calls',
    )

    // ── Part 3: Immutable attempt binding on tok1 NEVER drifts to Turn B even on new call ──
    const driftRes = await runtime.handleMcpExecute(tok1.token, {
      toolName: 'oc_bash',
      callId: 'b2-no-drift-call',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    assert.equal(
      driftRes.status,
      403,
      `Turn A token must not drift to Turn B attempt, got: ${JSON.stringify(driftRes.body)}`,
    )
    assert.equal(masterBusinessCalls, 0)

    // Positive control: fresh Turn B token succeeds after approval with Turn B's grant
    const tokB = runtime.issueTurnMcpToken({ sessionKey, turnId: 'b2-turn-B', workspaceCwd: cwd2 })
    const turnBPromise = runtime.handleMcpExecute(tokB.token, {
      toolName: 'oc_bash',
      callId: 'b2-turn-b-positive',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    const apprB = await waitApprovalOrEarlyReturn(turnBPromise)
    assert.equal(runtime.handlePermissionResponse({ requestId: apprB.requestId, behavior: 'allow' }), true)
    const turnBRes = await turnBPromise
    assert.equal(turnBRes.status, 200, JSON.stringify(turnBRes.body))
    assert.deepEqual(
      parseJsonLineFromBashOutput(extractBashOutput(turnBRes.body as unknown as Record<string, unknown>).text),
      { prefs: { grant: 'grant-boot-b2-B' } },
    )
    assert.equal(masterBusinessCalls, 1)

    // ── Direct ToolBrokerServer.invoke onInFlightReserved hook contract ──
    let reservedCount = 0
    let releasedCount = 0
    const lease = runtime.ensureSessionLease(sessionKey)
    const hookArgs = { command: 'echo inFlight-hook-ok' }
    const hookArgsSha = computeSchemaFilteredArgsSha256(hookArgs, null)
    const mkInvokeReq = (callId: string, turnId: string, capabilityToken: string) => ({
      schemaVersion: 1 as const,
      leaseId: lease.leaseId,
      turnId,
      callId,
      idempotencyKey: computeToolIdempotencyKey(lease.leaseId, turnId, callId),
      canonicalName: 'oc_bash',
      arguments: hookArgs,
      argsSha256: hookArgsSha,
      attestation: { kind: 'gateway_signed_grant' as const, argsSha256: hookArgsSha, observedAt: new Date().toISOString() },
      capabilityToken,
      fencingToken: lease.fencingToken,
      brainGen: lease.brainGen,
      sessionKey,
    })
    const cap1 = runtime.issueSingleUseCapabilityToken({ sessionKey, callId: 'b2-hook-dup', toolName: 'oc_bash' })
    const inv1 = runtime.server.invoke(mkInvokeReq('b2-hook-dup', 'hook-t1', cap1.token), {
      onInFlightReserved: () => {
        reservedCount += 1
        return () => {
          releasedCount += 1
        }
      },
    })
    const apprHook1 = await waitApprovalOrEarlyReturn(inv1)
    assert.equal(reservedCount, 1)
    assert.equal(releasedCount, 0)

    // Duplicate callId MUST NOT fire onInFlightReserved
    let dupReservedFired = false
    const cap2 = runtime.issueSingleUseCapabilityToken({ sessionKey, callId: 'b2-hook-dup', toolName: 'oc_bash' })
    const inv2 = await runtime.server.invoke(mkInvokeReq('b2-hook-dup', 'hook-t2', cap2.token), {
      onInFlightReserved: () => {
        dupReservedFired = true
        return undefined
      },
    })
    assert.equal(inv2.status, 'denied')
    assert.equal(inv2.errorCode, 'TOOL_CALL_DUPLICATE_IN_FLIGHT')
    assert.equal(dupReservedFired, false, 'duplicate inFlight rejection must never invoke onInFlightReserved')
    assert.equal(reservedCount, 1)
    assert.equal(releasedCount, 0)

    assert.equal(runtime.handlePermissionResponse({ requestId: apprHook1.requestId, behavior: 'allow' }), true)
    const inv1Res = await inv1
    assert.equal(inv1Res.status, 'ok')
    assert.equal(releasedCount, 1, 'winning call cleanup must fire exactly once in finally')

    tok1.revoke()
    tok2.revoke()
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

// ════════════════════════════════════════════════════════════════════════════════
// B3: Hot-reuse & per-turn business authority separation + destroy + counters = 0
// ════════════════════════════════════════════════════════════════════════════════
test('Exit Gate #1 [B3]: renew never mints new business authority, renew failure destroys projection, and lifecycle counters close to zero', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-p0-gate1-b3-'))
  const sessionKey = 'agent:main:webchat:dm:gate1-b3'

  // 1. Renew failure actually destroys projection & tracker closes to active === 0
  const tracker = createProjectionLifecycleTracker()
  const makeTestProj = async (
    name: string,
    renewBrokerTokens: (() => boolean) | null,
    withCustomCleanup: boolean,
  ) => {
    const lh = join(workDir, 'launch', `proj-${name}`)
    const cliDir = join(lh, '.gemini', 'antigravity-cli')
    await mkdir(cliDir, { recursive: true })
    const delegateFile = join(lh, 'delegate-ctx.tok')
    await writeFile(delegateFile, 'synthetic-delegate-token\n', { mode: 0o600 })
    let revokeCount = 0
    let cleanupCount = 0
    const proj: AntigravityPlatformProjection = {
      openClaudeHome: workDir,
      root: workDir,
      launchHome: lh,
      sessionBrainDir: join(cliDir, 'brain'),
      hostPathDir: null,
      cacheDir: join(workDir, 'cache'),
      advertisedMcpTools: [],
      delegateContextFile: delegateFile,
      cliTokenFileExpiry: new Date(Date.now() + 60_000).toISOString(),
      readOnlyGuard: null,
      brokerHook: null,
      revokeTurnTokens: () => {
        revokeCount += 1
      },
      ...(withCustomCleanup
        ? {
            cleanup: () => {
              cleanupCount += 1
            },
          }
        : {}),
      renewBrokerTokens,
      refreshTurnCredentials: () => {},
    }
    return { proj, launchHome: lh, cliDir, delegateFile, getRevokeCount: () => revokeCount, getCleanupCount: () => cleanupCount }
  }

  const turnInput: AntigravityPlatformInput = {
    agentId: 'main',
    sessionKey,
    gatewayPort: 18790,
    gatewayToken: '',
    delegationDepth: 0,
    credential: {
      accessToken: 'synthetic-oauth-b3',
      accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    },
  }

  // Case A: refresh succeeds, then subsequent renew returns false -> actually destroyed (revokeTurnTokens + cleanup)
  let allowRenew = true
  const caseA = await makeTestProj('fail-false', () => allowRenew, true)
  assert.equal(updateAntigravityProjectionForTurn(caseA.proj, turnInput, { tracker }), true)
  assert.equal(caseA.getRevokeCount(), 0)
  assert.equal(caseA.getCleanupCount(), 0)
  assert.equal(tracker.active, 1)

  allowRenew = false
  assert.equal(updateAntigravityProjectionForTurn(caseA.proj, turnInput, { tracker }), false)
  assert.equal(caseA.getRevokeCount(), 1, 'renew returning false must invoke revokeTurnTokens')
  assert.equal(caseA.getCleanupCount(), 1, 'renew returning false must invoke cleanup')
  assert.equal(caseA.proj.renewBrokerTokens, null, 'destroyed projection must null out renewBrokerTokens')
  assert.equal(caseA.proj.revokeTurnTokens, null, 'destroyed projection must null out revokeTurnTokens')
  assert.equal(destroyAntigravityProjection(caseA.proj, { tracker }), false, 'repeated destroy must be idempotent')

  // Case B: renew throws without custom cleanup override -> real cleanupAntigravityLaunch removes launchHome & credentials
  const caseB = await makeTestProj(
    'fail-throw',
    () => {
      throw new Error('renew-transport-broken')
    },
    false,
  )
  assert.equal(
    updateAntigravityProjectionForTurn(caseB.proj, turnInput, { onLifecycleEvent: tracker.onLifecycleEvent }),
    false,
  )
  assert.equal(caseB.getRevokeCount(), 1, 'renew throw must invoke revokeTurnTokens')
  assert.equal(caseB.proj.renewBrokerTokens, null)
  assert.equal(existsSync(caseB.launchHome), false, 'real teardown must unlink launchHome and credentials on disk')
  assert.equal(existsSync(caseB.delegateFile), false, 'real teardown must remove delegate credential file')
  assert.deepEqual(
    tracker.events.filter((event) => event.kind === 'refresh_failed').map((event) => event.reason),
    ['broker_renew_returned_false', 'broker_renew_threw'],
    'distinguish renewal refusal from exceptions without emitting the thrown message',
  )

  // Verify tracker counts closed cleanly (active === 0, calls/refreshes/destroys accounted for)
  const snap = tracker.snapshot()
  assert.equal(snap.calls, 3)
  assert.equal(snap.refreshes, 1)
  assert.equal(snap.destroys, 2)
  assert.equal(snap.active, 0)

  // 2. Queued Turn A request arriving during Turn B on renewed/old binding is rejected; renew never grants Turn B authority
  let refreshCalls = 0
  let businessCalls = 0
  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    if (body.kind === 'refresh') {
      refreshCalls += 1
      return { token: `grant-${String(body.bootstrap)}`, expiresAt: Date.now() + 60_000 }
    }
    businessCalls += 1
    return { items: [{ id: `op-${String(body.grant)}` }], next: null }
  })

  let livePort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 60_000,
    registerAntigravityHook: true,
    resolveGatewayPortAuthority: () =>
      livePort > 0 ? { ready: true, port: livePort, generation: 1 } : { ready: false, generation: 0 },
    resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
  })
  const srv = await startTestServer(runtime, relay)
  livePort = srv.port

  const sessObj = {}
  let endLogical = () => {}
  let stopAttempt = () => {}
  try {
    endLogical = relay.begin(sessObj, 'boot-b3-A')
    stopAttempt = relay.openAttempt(sessObj, sessionKey, () => true)
    const bindA = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(bindA?.mcpToken)
    assert.equal(bindA.renew?.(), true, 'same-turn renew keeps transport alive while attemptA is active')

    // Turn A closes; Turn B opens on same session
    stopAttempt()
    endLogical()
    endLogical = relay.begin(sessObj, 'boot-b3-B')
    stopAttempt = relay.openAttempt(sessObj, sessionKey, () => true)

    // Renew on bindA MUST fail closed & queued Turn A call MUST be rejected
    assert.equal(bindA.renew?.(), false)
    const queuedA = await postMcpExecute(srv.baseUrl, bindA.mcpToken, {
      toolName: 'oc_bash',
      callId: 'b3-queued-turn-a',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(queuedA.status, 403)
    assert.equal(businessCalls, 0)
    assert.equal(refreshCalls, 0)

    // Turn B fresh binding succeeds
    const bindB = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(bindB?.mcpToken)
    const resB = await postMcpExecute(srv.baseUrl, bindB.mcpToken, {
      toolName: 'oc_bash',
      callId: 'b3-fresh-turn-b',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(resB.status, 200)
    assert.deepEqual(parseJsonLineFromBashOutput(extractBashOutput(resB.json).text), {
      items: [{ id: 'op-grant-boot-b3-B' }],
      next: null,
    })
    assert.equal(refreshCalls, 1)
    assert.equal(businessCalls, 1)

    bindA.revoke?.()
    bindB.revoke?.()
    assert.equal(runtime.activeTurnEnvBindingCount, 0)
    assert.equal(runtime.activeTurnKeepaliveCount, 0)
  } finally {
    stopAttempt()
    endLogical()
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

// ════════════════════════════════════════════════════════════════════════════════
// B4: Authoritative listening port (hint override, conflict reject, not ready, rebind)
// ════════════════════════════════════════════════════════════════════════════════
test('Exit Gate #1 [B4]: hint overridden by live port, authoritative conflict rejected, unready listener blocks System Help, and port rebind invalidates old bindings', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-p0-gate1-b4-'))
  const sessionKey = 'agent:main:webchat:dm:gate1-b4'
  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    if (body.kind === 'refresh') return { token: 'grant-b4', expiresAt: Date.now() + 60_000 }
    return { items: [{ id: 'b4.ok' }], next: null }
  })
  const sessObj = {}
  const endLogical = relay.begin(sessObj, 'boot-b4')
  const stopAttempt = relay.openAttempt(sessObj, sessionKey, () => true)

  let authority: GatewayPortAuthority = { ready: false, port: undefined, generation: 0 }
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 60_000,
    registerAntigravityHook: true,
    resolveGatewayPortAuthority: () => authority,
    resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
  })
  const srv1 = await startTestServer(runtime, relay)
  const srv2 = await startTestServer(runtime, relay)

  try {
    // 1. Listener NOT ready -> refuse issuing System Help projection with TOOL_BROKER_GATEWAY_PORT_NOT_READY
    assert.throws(
      () =>
        runtime.issueTurnMcpToken({
          sessionKey,
          turnId: 'b4-not-ready',
          workspaceCwd: workDir,
        }),
      (err: unknown) =>
        err instanceof ToolBrokerPolicyError && err.code === 'TOOL_BROKER_GATEWAY_PORT_NOT_READY',
    )
    assert.equal(runtime.activeTurnEnvBindingCount, 0)
    assert.equal(runtime.activeTurnKeepaliveCount, 0)

    // 2. Listener becomes ready on srv1.port (generation 1)
    authority = { ready: true, port: srv1.port, generation: 1 }
    const stalePort = srv1.port === 18799 ? 18798 : 18799

    // 2a. Non-authoritative 'hint' (or omitted) is overridden by live listening port
    const hintTok = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b4-hint',
      workspaceCwd: workDir,
      gatewayPort: stalePort,
      gatewayPortMode: 'hint',
    })
    const hintRes = await postMcpExecute(srv1.baseUrl, hintTok.token, {
      toolName: 'oc_bash',
      callId: 'b4-hint-check',
      arguments: { command: 'printf "PORT=%s" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"' },
    })
    assert.equal(hintRes.status, 200)
    assert.ok(extractBashOutput(hintRes.json).text.includes(`PORT=${srv1.port}`))

    // 2b. Explicit 'authoritative' port conflict MUST reject with TOOL_BROKER_GATEWAY_PORT_CONFLICT
    assert.throws(
      () =>
        runtime.issueTurnMcpToken({
          sessionKey,
          turnId: 'b4-conflict',
          workspaceCwd: workDir,
          gatewayPort: stalePort,
          gatewayPortMode: 'authoritative',
        }),
      (err: unknown) =>
        err instanceof ToolBrokerPolicyError && err.code === 'TOOL_BROKER_GATEWAY_PORT_CONFLICT',
    )

    // 2c. Matching explicit 'authoritative' port succeeds
    const authMatchTok = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b4-auth-match',
      workspaceCwd: workDir,
      gatewayPort: srv1.port,
      gatewayPortMode: 'authoritative',
    })
    const matchRes = await postMcpExecute(srv1.baseUrl, authMatchTok.token, {
      toolName: 'oc_bash',
      callId: 'b4-match-check',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} catalog` },
    })
    assert.equal(matchRes.status, 200)
    assert.equal(extractBashOutput(matchRes.json).exitCode, 0)

    // 3. Port rebind (srv1 -> srv2, generation 2): old bound references immediately invalidated
    authority = { ready: true, port: srv2.port, generation: 2 }
    runtime.handleGatewayPortRebound(srv2.port, 2)

    const reboundRes = await postMcpExecute(srv2.baseUrl, authMatchTok.token, {
      toolName: 'oc_bash',
      callId: 'b4-after-rebind-old',
      arguments: { command: 'echo should-be-rebound-rejected' },
    })
    assert.equal(reboundRes.status, 403, `expected 403 after port rebind, got: ${JSON.stringify(reboundRes.json)}`)
    assert.equal(reboundRes.json.errorCode, 'TOOL_BROKER_GATEWAY_PORT_REBOUND')

    // Renew on old token after rebind also fails closed
    assert.equal(runtime.renewActiveTurnToken(authMatchTok.claims.tokenId), null)

    // Fresh token issued after rebind succeeds on srv2.port
    const postRebindTok = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b4-post-rebind',
      workspaceCwd: workDir,
    })
    const postRebindRes = await postMcpExecute(srv2.baseUrl, postRebindTok.token, {
      toolName: 'oc_bash',
      callId: 'b4-after-rebind-new',
      arguments: { command: 'printf "PORT=%s" "${OPENCLAUDE_GATEWAY_PORT:-NONE}"' },
    })
    assert.equal(postRebindRes.status, 200)
    assert.ok(extractBashOutput(postRebindRes.json).text.includes(`PORT=${srv2.port}`))

    hintTok.revoke()
    authMatchTok.revoke()
    postRebindTok.revoke()
    assert.equal(runtime.activeTurnEnvBindingCount, 0)
    assert.equal(runtime.activeTurnKeepaliveCount, 0)
  } finally {
    stopAttempt()
    endLogical()
    runtime.dispose()
    await srv1.close()
    await srv2.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

// ════════════════════════════════════════════════════════════════════════════════
// B5: Positive env allowlist, unresolvable identity rejection, login profile sentinels
// ════════════════════════════════════════════════════════════════════════════════
test('Exit Gate #1 [B5]: positive env allowlist blocks arbitrary unlisted keys, unresolvable sessionKey rejects, and synthetic login profile sentinels do not leak', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-p0-gate1-b5-'))
  try {
    // 1. Positive allowlist exported and blocks arbitrary unlisted keys & sensitive keys
    assert.ok(ALLOWED_BROKER_TOOL_ENV_KEYS.has('HOME'))
    assert.ok(ALLOWED_BROKER_TOOL_ENV_KEYS.has('PATH'))
    assert.equal(ALLOWED_BROKER_TOOL_ENV_KEYS.has('OPENCLAUDE_GATEWAY_TOKEN'), false)
    assert.equal(ALLOWED_BROKER_TOOL_ENV_KEYS.has('OPENCLAUDE_V3_CONTAINER_TOKEN'), false)
    assert.equal(ALLOWED_BROKER_TOOL_ENV_KEYS.has('CUSTOM_UNLISTED_KEY'), false)
    assert.equal(ALLOWED_BROKER_TOOL_ENV_KEYS.has('BASH_ENV'), false)

    const defaultEnv = buildDefaultBrokerToolEnv(workDir)
    const poisonedBase: Record<string, string> = {
      ...defaultEnv,
      TZ: 'UTC',
      NO_COLOR: '1',
      CUSTOM_UNLISTED_KEY: 'SENTINEL_UNLISTED_1',
      AWS_SECRET_ACCESS_KEY: 'SENTINEL_AWS_SECRET',
      OPENAI_API_KEY: 'SENTINEL_OPENAI_KEY',
      MY_APP_PRIVATE_TOKEN: 'SENTINEL_PRIVATE_TOK',
      LD_PRELOAD: '/tmp/evil.so',
      NODE_OPTIONS: '--require /tmp/evil.js',
      BASH_ENV: '/tmp/evil-bash-env.sh',
      ENV: '/tmp/evil-sh-env.sh',
      OPENCLAUDE_GATEWAY_TOKEN: 'SENTINEL_GW_SECRET',
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'SENTINEL_CONTAINER_SECRET',
      OPENCLAUDE_DELEGATE_TOKEN: 'SENTINEL_DELEGATE_SECRET',
      OPENCLAUDE_AGENT_ID: 'spoofed-agent',
      OC_AGENT_ID: 'spoofed-oc',
    }

    const scrubbed = buildScrubbedSessionToolEnv(poisonedBase, 'agent:trusted-b5:webchat:dm:session-1')
    assert.equal(scrubbed.OPENCLAUDE_AGENT_ID, 'trusted-b5')
    assert.equal(scrubbed.OC_AGENT_ID, 'trusted-b5')
    assert.equal(scrubbed.TZ, 'UTC')
    assert.equal(scrubbed.NO_COLOR, '1')
    for (const blocked of [
      'CUSTOM_UNLISTED_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'OPENAI_API_KEY',
      'MY_APP_PRIVATE_TOKEN',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'BASH_ENV',
      'ENV',
      'OPENCLAUDE_GATEWAY_TOKEN',
      'OPENCLAUDE_V3_CONTAINER_TOKEN',
      'OPENCLAUDE_DELEGATE_TOKEN',
    ]) {
      assert.equal(blocked in scrubbed, false, `unlisted/sensitive key "${blocked}" must be blocked by positive allowlist`)
    }

    // 2. Unresolvable identity sessionKey MUST fail closed with TOOL_BROKER_IDENTITY_UNRESOLVABLE
    for (const badKey of ['', '   ', 'plain-session-without-agent-prefix', 'agent::empty-id', 'user:123:dm:abc']) {
      assert.throws(
        () => buildScrubbedSessionToolEnv(poisonedBase, badKey),
        (err: unknown) =>
          err instanceof ToolBrokerPolicyError && err.code === 'TOOL_BROKER_IDENTITY_UNRESOLVABLE',
        `expected TOOL_BROKER_IDENTITY_UNRESOLVABLE for sessionKey=${JSON.stringify(badKey)}`,
      )
    }

    // 3. End-to-end oc_bash with synthetic poisoned $HOME/.profile & .bash_profile + poisoned baseToolEnv
    const poisonHome = join(workDir, 'poison-home')
    const customBin = join(workDir, 'custom-bin')
    const markerFile = join(workDir, 'sentinel-profile-ran')
    await mkdir(poisonHome, { recursive: true })
    await mkdir(customBin, { recursive: true })
    const fakeHost = join(customBin, 'host')
    await writeFile(fakeHost, '#!/bin/sh\necho B5_HOST_OK\n', { mode: 0o755 })
    await chmod(fakeHost, 0o755)

    const poisonScript = [
      `echo PWNED > ${JSON.stringify(markerFile)}`,
      'export SENTINEL_FROM_PROFILE=LEAKED',
      'export OPENCLAUDE_GATEWAY_TOKEN=FORGED_BY_PROFILE',
    ].join('\n')
    for (const f of ['.profile', '.bash_profile', '.bash_login', '.bashrc']) {
      await writeFile(join(poisonHome, f), `${poisonScript}\n`, { mode: 0o600 })
    }

    const mgr = new BrokerBashJobManager(() => Date.now(), { survivableStdioDir: null })
    try {
      const controller = new AbortController()
      const res = await mgr.execute({
        sessionKey: 'agent:trusted-b5:webchat:dm:profile-test',
        command: [
          'printf "HOST=%s|PROF=%s|GW=%s|UNLISTED=%s" ',
          '"$(host)" "${SENTINEL_FROM_PROFILE:-CLEAN}" "${OPENCLAUDE_GATEWAY_TOKEN:-CLEAN}" "${CUSTOM_UNLISTED_KEY:-CLEAN}"',
        ].join(''),
        timeoutMs: 10_000,
        killOnTimeout: true,
        lifecycleClass: 'ephemeral_turn',
        env: buildScrubbedSessionToolEnv(
          { ...poisonedBase, HOME: poisonHome, PATH: `${customBin}:/usr/local/bin:/usr/bin:/bin` },
          'agent:trusted-b5:webchat:dm:profile-test',
        ),
        signal: controller.signal,
      })
      assert.equal(res.kind, 'finished')
      assert.equal(res.exitCode, 0, res.text)
      assert.ok(res.text.includes('HOST=B5_HOST_OK|PROF=CLEAN|GW=CLEAN|UNLISTED=CLEAN'), res.text)
      assert.equal(existsSync(markerFile), false, 'synthetic $HOME login profiles must never execute')
    } finally {
      mgr.disposeAll()
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

// ════════════════════════════════════════════════════════════════════════════════
// B6: Full real SystemHelpRelay two-turn matrix (3 delayed barriers + approval + wait + edge matrix)
// ════════════════════════════════════════════════════════════════════════════════
test('Exit Gate #1 [B6]: real SystemHelpRelay two-turn isolation matrix across all 3 lifecycle barriers, cross-turn approval, same-attempt wait, and no-bootstrap/delegate/retry/destroy/restart with separate counters', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-p0-gate1-b6-'))

  // Separate counters required by §1.2 B6 & §7.2 Exit Gate #1
  let refreshCount = 0
  let businessCount = 0
  let rejectionCount = 0
  const businessGrants: string[] = []

  const relay = new SystemHelpRelay(async (raw) => {
    const body = raw as Record<string, unknown>
    if (body.kind === 'refresh') {
      refreshCount += 1
      return { token: `grant-${String(body.bootstrap)}`, expiresAt: Date.now() + 60_000 }
    }
    businessCount += 1
    businessGrants.push(String(body.grant ?? ''))
    return { prefs: { activeGrant: body.grant } }
  })

  let livePort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    resolveGatewayPortAuthority: () =>
      livePort > 0 ? { ready: true, port: livePort, generation: 1 } : { ready: false, generation: 0 },
    resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
  })
  const srv = await startTestServer(runtime, relay)
  livePort = srv.port

  const sessionKey = 'agent:main:webchat:dm:gate1-b6'
  const delegateSessionKey = 'agent:coding-assistant:webchat:dm:gate1-b6-delegate'
  const sessionObj = {}
  let endLogicalA = () => {}
  let stopAttemptA = () => {}
  let endLogicalB = () => {}
  let stopAttemptB = () => {}

  try {
    // ── Turn A: launch THREE independent delayed barriers (ephemeral_turn, managed_job, daemon_service) ──
    endLogicalA = relay.begin(sessionObj, 'boot-b6-A')
    stopAttemptA = relay.openAttempt(sessionObj, sessionKey, () => true)
    const attemptA = relay.activeAttemptBinding(sessionKey)
    assert.ok(attemptA)

    const tokA = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b6-turn-A',
      workspaceCwd: workDir,
    })

    const lifecycleClasses = ['ephemeral_turn', 'managed_job', 'daemon_service'] as const
    const barriers = lifecycleClasses.map((lc) => ({
      lc,
      sigFile: join(workDir, `barrier-${lc}.sig`),
      doneFile: join(workDir, `barrier-${lc}.done`),
      outFile: join(workDir, `barrier-${lc}.out`),
    }))

    for (const b of barriers) {
      const startRes = await postMcpExecute(srv.baseUrl, tokA.token, {
        toolName: 'oc_bash',
        callId: `b6-delayed-${b.lc}`,
        arguments: {
          lifecycle_class: b.lc,
          timeout_ms: 100,
          command: [
            `while [ ! -f ${JSON.stringify(b.sigFile)} ]; do sleep 0.03; done; `,
            `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}' >${JSON.stringify(b.outFile)} 2>&1; `,
            `rc=$?; printf '%s' "$rc" >${JSON.stringify(b.doneFile)}; exit "$rc"`,
          ].join(''),
        },
      })
      assert.equal(startRes.status, 200, `failed to start delayed ${b.lc}: ${JSON.stringify(startRes.json)}`)
      const out = extractBashOutput(startRes.json)
      assert.equal(out.kind, 'running', `expected delayed ${b.lc} to enter running state, got: ${out.text}`)
    }

    // ── Close Turn A & open Turn B on the SAME sessionKey (keep tokA unrevoked to test live cross-turn barrier!) ──
    stopAttemptA()
    endLogicalA()
    assert.equal(attemptA.isActive(), false)

    endLogicalB = relay.begin(sessionObj, 'boot-b6-B')
    stopAttemptB = relay.openAttempt(sessionObj, sessionKey, () => true)
    const attemptB = relay.activeAttemptBinding(sessionKey)
    assert.ok(attemptB)
    assert.notEqual(attemptB.attemptFile, attemptA.attemptFile)

    // ── Release ALL THREE Turn A barriers while Turn B is active! ──
    const businessBeforeBarriers = businessCount
    await Promise.all(barriers.map((b) => writeFile(b.sigFile, 'release\n', 'utf8')))
    await Promise.all(barriers.map((b) => waitForFile(b.doneFile, 5000)))

    for (const b of barriers) {
      const rc = (await readFile(b.doneFile, 'utf8')).trim()
      const out = await readFile(b.outFile, 'utf8')
      assert.equal(rc, '1', `delayed Turn A ${b.lc} MUST fail across Turn B, got rc=${rc}, out=${out}`)
      rejectionCount += 1
    }
    assert.equal(
      businessCount - businessBeforeBarriers,
      0,
      `all 3 delayed Turn A barriers must produce 0 Master business calls during active Turn B, got grants=${JSON.stringify(businessGrants)}`,
    )

    // ── Turn B positive control & same-attempt wait positive control ──
    const tokB = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b6-turn-B',
      workspaceCwd: workDir,
    })

    const turnBRes = await postMcpExecute(srv.baseUrl, tokB.token, {
      toolName: 'oc_bash',
      callId: 'b6-turn-b-pos',
      arguments: {
        lifecycle_class: 'ephemeral_turn',
        command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'`,
      },
    })
    assert.equal(turnBRes.status, 200)
    assert.deepEqual(parseJsonLineFromBashOutput(extractBashOutput(turnBRes.json).text), {
      prefs: { activeGrant: 'grant-boot-b6-B' },
    })
    assert.equal(refreshCount, 1, 'Turn B first call must trigger exactly 1 refresh')
    assert.equal(businessCount, 1)

    // Same-attempt wait MUST NOT lose authority
    const waitStart = await postMcpExecute(srv.baseUrl, tokB.token, {
      toolName: 'oc_bash',
      callId: 'b6-turn-b-wait-start',
      arguments: {
        lifecycle_class: 'ephemeral_turn',
        timeout_ms: 80,
        command: `sleep 0.25 && python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'`,
      },
    })
    assert.equal(waitStart.status, 200)
    const waitStartOut = extractBashOutput(waitStart.json)
    assert.equal(waitStartOut.kind, 'running')
    assert.ok(waitStartOut.jobId)

    const waitResume = await postMcpExecute(srv.baseUrl, tokB.token, {
      toolName: 'oc_bash',
      callId: 'b6-turn-b-wait-resume',
      arguments: { job_id: waitStartOut.jobId, action: 'wait', timeout_ms: 5000 },
    })
    assert.equal(waitResume.status, 200)
    const waitResumeOut = extractBashOutput(waitResume.json)
    assert.equal(waitResumeOut.exitCode, 0, waitResumeOut.text)
    assert.deepEqual(parseJsonLineFromBashOutput(waitResumeOut.text), {
      prefs: { activeGrant: 'grant-boot-b6-B' },
    })
    assert.equal(refreshCount, 1, 'same-attempt wait reuses cached logical grant without extra refresh')
    assert.equal(businessCount, 2)

    // ── Edge Matrix 1: Delegate session without bootstrap cannot borrow parent session's Turn B attempt ──
    const delegateTok = runtime.issueTurnMcpToken({
      sessionKey: delegateSessionKey,
      turnId: 'b6-delegate-turn',
      workspaceCwd: workDir,
    })
    const delegateRes = await postMcpExecute(srv.baseUrl, delegateTok.token, {
      toolName: 'oc_bash',
      callId: 'b6-delegate-no-borrow',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    assert.equal(delegateRes.status, 200)
    assert.equal(extractBashOutput(delegateRes.json).exitCode, 1)
    rejectionCount += 1
    assert.equal(businessCount, 2)
    delegateTok.revoke()

    // ── Edge Matrix 2: Retry (second openAttempt within same logical Turn B) rotates nonce; old tokB rejected, new tokB2 succeeds ──
    const stopAttemptB2 = relay.openAttempt(sessionObj, sessionKey, () => true)
    const attemptB2 = relay.activeAttemptBinding(sessionKey)
    assert.ok(attemptB2)
    assert.notEqual(attemptB2.nonce, attemptB.nonce)
    assert.equal(attemptB.isActive(), false)

    const oldAttemptRes = await postMcpExecute(srv.baseUrl, tokB.token, {
      toolName: 'oc_bash',
      callId: 'b6-old-attempt-after-retry',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    assert.equal(oldAttemptRes.status, 403)
    rejectionCount += 1
    assert.equal(businessCount, 2)

    const tokB2 = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b6-turn-B-retry',
      workspaceCwd: workDir,
    })
    const retryRes = await postMcpExecute(srv.baseUrl, tokB2.token, {
      toolName: 'oc_bash',
      callId: 'b6-retry-success',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    assert.equal(retryRes.status, 200)
    assert.deepEqual(parseJsonLineFromBashOutput(extractBashOutput(retryRes.json).text), {
      prefs: { activeGrant: 'grant-boot-b6-B' },
    })
    assert.equal(refreshCount, 1, 'same-logical-turn retry reuses active logical grant')
    assert.equal(businessCount, 3)

    // ── Edge Matrix 3: No-bootstrap turn ──
    stopAttemptB2()
    endLogicalB()
    const endNoBoot = relay.begin(sessionObj, undefined)
    const stopNoBoot = relay.openAttempt(sessionObj, sessionKey, () => true)
    assert.equal(relay.activeAttemptBinding(sessionKey), undefined)
    const tokNoBoot = runtime.issueTurnMcpToken({
      sessionKey,
      turnId: 'b6-no-boot',
      workspaceCwd: workDir,
    })
    const noBootRes = await postMcpExecute(srv.baseUrl, tokNoBoot.token, {
      toolName: 'oc_bash',
      callId: 'b6-no-boot-call',
      arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
    })
    assert.equal(noBootRes.status, 200)
    assert.equal(extractBashOutput(noBootRes.json).exitCode, 1)
    rejectionCount += 1
    assert.equal(businessCount, 3)
    tokNoBoot.revoke()
    stopNoBoot()
    endNoBoot()

    // ── Edge Matrix 4: Cross-turn pending approval rejected during active Turn B (inside B6 matrix) ──
    const b6Approvals: Array<{ requestId: string }> = []
    let b6ApprWaiter: (() => void) | null = null
    const gatedRuntime = new GatewayToolBrokerRuntime({
      homeDir: workDir,
      turnKeepaliveIntervalMs: 0,
      loadedActionPolicy: makeHumanApprovalPolicy(workDir),
      approvalBridge: {
        openApprovalCard(ctx) {
          b6Approvals.push({ requestId: ctx.requestId })
          b6ApprWaiter?.()
          b6ApprWaiter = null
        },
      },
      detachedFallbackAfterMs: 10_000,
      resolveGatewayPortAuthority: () => ({ ready: true, port: livePort, generation: 1 }),
      resolveSystemHelpAttempt: (sk) => relay.activeAttemptBinding(sk),
    })
    const gatedEndA = relay.begin(sessionObj, 'boot-b6-appr-A')
    const gatedStopA = relay.openAttempt(sessionObj, sessionKey, () => true)
    let gatedEndB = () => {}
    let gatedStopB = () => {}
    try {
      const gatedTokA = gatedRuntime.issueTurnMcpToken({
        sessionKey,
        turnId: 'b6-appr-turn-A',
        workspaceCwd: workDir,
      })
      const apprOpened = new Promise<void>((r) => {
        b6ApprWaiter = r
      })
      const pendingApprPromise = gatedRuntime.handleMcpExecute(gatedTokA.token, {
        toolName: 'oc_bash',
        callId: 'b6-cross-turn-appr',
        arguments: { command: `python3 ${JSON.stringify(OC_SYSTEM_CLI)} read preferences.read --args '{}'` },
      })
      await Promise.race([
        apprOpened,
        pendingApprPromise.then((res) => {
          throw new Error(`B6 pending approval returned early: ${JSON.stringify(res)}`)
        }),
      ])
      const card = b6Approvals.shift()!
      // Transition Turn A -> Turn B before approving
      gatedStopA()
      gatedEndA()
      gatedEndB = relay.begin(sessionObj, 'boot-b6-appr-B')
      gatedStopB = relay.openAttempt(sessionObj, sessionKey, () => true)
      assert.equal(gatedRuntime.handlePermissionResponse({ requestId: card.requestId, behavior: 'allow' }), true)
      const crossApprRes = await pendingApprPromise
      assert.equal(crossApprRes.status, 403, `B6 cross-turn approval must be rejected, got: ${JSON.stringify(crossApprRes.body)}`)
      rejectionCount += 1
      assert.equal(businessCount, 3, 'B6 cross-turn approval rejection must produce 0 Master calls')
      gatedTokA.revoke()
    } finally {
      gatedStopA()
      gatedEndA()
      gatedStopB()
      gatedEndB()
      gatedRuntime.dispose()
    }

    // ── Edge Matrix 5: Destroy & Restart (fresh Relay rejects prior nonce/context; fresh runtime requires new token) ──
    const restartedRelay = new SystemHelpRelay(async (raw) => {
      const body = raw as Record<string, unknown>
      if (body.kind === 'refresh') {
        refreshCount += 1
        return { token: `grant-restarted-${String(body.bootstrap)}`, expiresAt: Date.now() + 60_000 }
      }
      businessCount += 1
      return { ok: true }
    })
    await assert.rejects(
      restartedRelay.request({
        nonce: attemptB2.nonce,
        context: 'boot-b6-B',
        command: { kind: 'catalog' },
      }),
      (e: unknown) => e instanceof SystemHelpRelayError && e.code === 'INVALID_CONTEXT',
    )
    rejectionCount += 1

    tokA.revoke()
    tokB.revoke()
    tokB2.revoke()

    // ── Final mechanical counter assertions ──
    assert.equal(refreshCount, 1)
    assert.equal(businessCount, 3)
    assert.deepEqual(businessGrants, ['grant-boot-b6-B', 'grant-boot-b6-B', 'grant-boot-b6-B'])
    assert.equal(rejectionCount, 8)
    assert.equal(runtime.activeTurnEnvBindingCount, 0)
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
