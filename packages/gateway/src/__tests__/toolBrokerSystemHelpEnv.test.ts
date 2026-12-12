/**
 * ToolBroker `oc_bash` runtime environment propagation & isolation tests:
 *   1. End-to-end real `oc-system.py` execution inside ToolBroker-hosted `oc_bash`
 *      through `/internal/v3/tool-broker/mcp-execute` + `/api/internal/system-help`.
 *   2. Strict isolation across concurrent sessions and consecutive/overlapping turns.
 *   3. Immediate turn-env cleanup on turn/session revocation (no stale context file leakage).
 *   4. Zero secret leakage (`scrubToolBrokerEnv`), strict port/path validation, and
 *      `read_only` / `hermetic_no_tools` mode preservation.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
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
import {
  projectAntigravityTurnHooks,
  resolveActiveAntigravityBrokerHook,
} from '../engine/antigravityBrokerHook.js'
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
import { GatewayToolBrokerRuntime, scrubToolBrokerEnv } from '../toolBrokerRuntime.js'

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
  readonly exitCode: number | null
  readonly text: string
} {
  const result = payload.result as {
    readonly output?: { readonly exitCode?: number | null; readonly text?: string }
  }
  return {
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

test('oc_bash via ToolBroker executes real oc-system CLI against loopback SystemHelpRelay with bound context file and gateway port', async () => {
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
  const contextFile = relay.contextFile(sessionKey)
  const stopAttempt = relay.openAttempt(sessionObj, sessionKey, () => true)

  let boundPort = 0
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
    resolveGatewayPort: () => (boundPort > 0 ? boundPort : undefined),
    resolveSystemHelpContextFile: (sk) => (sk === sessionKey ? contextFile : undefined),
  })
  const srv = await startBrokerAndSystemHelpServer(runtime, relay)
  boundPort = srv.port

  try {
    const binding = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
      systemHelpContextFile: contextFile,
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

    // 3. Env inside oc_bash contains exact context file + port, and zero broker/gateway secrets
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
    assert.ok(envOut.text.includes(`CTX=${contextFile}`), envOut.text)
    assert.ok(envOut.text.includes(`PORT=${srv.port}`), envOut.text)
    assert.ok(envOut.text.includes('BROKER=\n') || envOut.text.includes('BROKER='), envOut.text)
    assert.equal(envOut.text.includes('octm1.'), false)
    assert.ok(envOut.text.includes('GW_TOK=\n') || envOut.text.endsWith('GW_TOK='), envOut.text)

    // 4. After attempt closes, oc-system fails closed inside oc_bash
    stopAttempt()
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
    assert.ok(closedOut.text.includes('CONTEXT_OR_OPERATION_REJECTED'), closedOut.text)

    binding.revoke?.()
  } finally {
    stopAttempt()
    endLogical()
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

    // Run all 4 concurrently (2 different sessions + 3 overlapping turns on sessA)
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
    // Turn 3 had no systemHelpContextFile: variable must be completely UNSET (not empty, not leaking Turn 1/2)
    assert.ok(outA3.text.includes(`SESS=${sessA}|AGENT=alpha|CTX=NONE|HAS_CTX=|PORT=${srv.port}`), outA3.text)

    // Revoking Turn 1 must NOT disturb Turn 2 on the same session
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

test('revoking a turn immediately purges its systemHelpContextFile binding so no stale file is injected on subsequent direct invocations', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-revoke-'))
  const ctxFile = join(workDir, 'turn-ctx.json')
  await writeFile(ctxFile, JSON.stringify({ version: 1, context: 'c', nonce: randomUUID() }), {
    mode: 0o600,
  })

  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    gatewayPort: 18791,
  })

  const sessionKey = 'agent:main:webchat:dm:revoke-cleanup'
  const turnId = 'turn-revoke-check'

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
      systemHelpContextFile: ctxFile,
      gatewayPort: 18795,
    })

    // While turn is active, direct invoke with same turnId sees turn-bound contextFile + port
    const activeRes = await invokeOcBashDirect('direct-active')
    assert.equal(activeRes.status, 200)
    const activeOut = extractBashOutput(activeRes.body)
    assert.equal(activeOut.exitCode, 0, activeOut.text)
    assert.ok(activeOut.text.includes(`HAS_CTX=SET|CTX=${ctxFile}|PORT=18795`), activeOut.text)

    // Revoke turn -> turn binding purged; direct invoke must NOT see stale ctxFile or turn port 18795
    // (only runtime-level valid gatewayPort 18791 remains)
    mcpTok.revoke()
    const revokedRes = await invokeOcBashDirect('direct-after-revoke')
    assert.equal(revokedRes.status, 200)
    const revokedOut = extractBashOutput(revokedRes.body)
    assert.equal(revokedOut.exitCode, 0, revokedOut.text)
    assert.ok(revokedOut.text.includes('HAS_CTX=|CTX=NONE|PORT=18791'), revokedOut.text)
    assert.equal(revokedOut.text.includes(ctxFile), false)
  } finally {
    runtime.dispose()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('scrubToolBrokerEnv, env builders, and mode enforcement preserve zero-secret-leakage and read_only/hermetic invariants', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-tb-syshelp-sec-'))
  const launchHome = join(workDir, 'launch')
  const configDir = join(workDir, 'config')
  const sharedConfigDir = join(workDir, 'shared-config')
  const ensurePrivateDir = (dir: string): string => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }
  await Promise.all([
    mkdir(launchHome, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(sharedConfigDir, { recursive: true }),
    mkdir(join(workDir, 'launch-h'), { recursive: true }),
    mkdir(join(workDir, 'config-h'), { recursive: true }),
    mkdir(join(workDir, 'launch-n'), { recursive: true }),
    mkdir(join(workDir, 'config-n'), { recursive: true }),
  ])
  const ctxFile = join(workDir, 'ctx.json')
  await writeFile(ctxFile, JSON.stringify({ version: 1, context: 'c', nonce: randomUUID() }), {
    mode: 0o600,
  })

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

  // 2. scrubToolBrokerEnv continues stripping every ToolBroker credential/endpoint key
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

  // 3. buildDefaultBrokerToolEnv & buildScrubbedSessionToolEnv never leak ambient context file or invalid port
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

  const sessionEnvNoTurn = buildScrubbedSessionToolEnv(
    {
      ...defaultNoOpts,
      OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: '/tmp/ambient-must-not-leak.json',
      OPENCLAUDE_GATEWAY_PORT: '99999',
      OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: 'octm1.never',
      OC_TOOL_BROKER_HOOK_TOKEN: 'octh1.never',
    },
    'agent:main:webchat:dm:sec-check',
  )
  assert.equal('OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE' in sessionEnvNoTurn, false)
  assert.equal('OPENCLAUDE_GATEWAY_PORT' in sessionEnvNoTurn, false)
  assert.equal('OPENCLAUDE_TOOL_BROKER_MCP_TOKEN' in sessionEnvNoTurn, false)
  assert.equal('OC_TOOL_BROKER_HOOK_TOKEN' in sessionEnvNoTurn, false)

  // 4. projectAntigravityTurnHooks forwards systemHelpContextFile to provider & read_only/hermetic still deny oc_bash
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
    assert.ok(roProj.brokerHook?.mcpTokenFile)
    const roTok = runtime.issueTurnMcpToken({
      sessionKey: 'agent:main:webchat:dm:ro-syshelp',
      mode: 'read_only',
      systemHelpContextFile: ctxFile,
      gatewayPort: srv.port,
    })
    const roRes = await postMcpExecute(srv.baseUrl, roTok.token, {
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
