/**
 * OCV5-935 — Infinite-Turn ToolBroker, Sibling Token Sliding, Active-Turn Keepalive,
 * CCB Slot Rotation Race Fix, and `oc_bash` -> `oc-memory` Turn Policy Env Tests.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { TOOL_BROKER_LOCAL_PREFIX } from '@openclaude/protocol/exec-env'
import { paths, type MemoryTurnPolicyDecision, type OpenClaudeConfig } from '@openclaude/storage'
import { resolveActiveEfficiencyBrokerHook } from '../efficiencyHookConfig.js'
import { resolveActiveAntigravityBrokerHook } from '../engine/antigravityBrokerHook.js'
import {
  TOOL_BROKER_HOOK_TOKEN_HEADER,
  TOOL_BROKER_MCP_TOKEN_HEADER,
  handleToolBrokerLocalHttp,
} from '../routes/toolBrokerLocalRoute.js'
import { SubprocessRunner } from '../subprocessRunner.js'
import {
  DEFAULT_TURN_KEEPALIVE_INTERVAL_MS,
  GatewayToolBrokerRuntime,
  buildScrubbedSessionToolEnv,
} from '../toolBrokerRuntime.js'
import { buildDefaultBrokerToolEnv } from '../toolBrokerLocalTools.js'
import {
  DEFAULT_TURN_TOKEN_TTL_MS,
  MAX_ACTIVE_TURN_LIFETIME_MS,
} from '../toolBrokerSessionStore.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

async function startLocalBrokerServer(runtime: GatewayToolBrokerRuntime): Promise<{
  readonly port: number
  readonly baseUrl: string
  readonly close: () => Promise<void>
}> {
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith(`${TOOL_BROKER_LOCAL_PREFIX}/`)) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    await handleToolBrokerLocalHttp({
      req,
      res,
      url,
      runtime,
      readBody: (r) => readBody(r),
      sendJson: (r, code, body) => {
        const raw = JSON.stringify(body)
        r.writeHead(code, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(raw)),
        })
        r.end(raw)
      },
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as AddressInfo).port
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => {
      srv.closeAllConnections?.()
      return new Promise<void>((r, j) => srv.close((err) => (err ? j(err) : r())))
    },
  }
}

function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const payload = JSON.stringify(body)
  return new Promise((resolveRes, rejectRes) => {
    const req = httpRequest(
      url,
      {
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          Connection: 'close',
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed: Record<string, unknown> = {}
          try {
            const val: unknown = JSON.parse(raw)
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              parsed = val as Record<string, unknown>
            }
          } catch (err) {
            void err
          }
          resolveRes({ status: res.statusCode ?? 0, json: parsed })
        })
      },
    )
    req.on('error', rejectRes)
    req.end(payload)
  })
}

async function writeTurnPolicyFile(
  homeDir: string,
  sessionKey: string,
  decision: MemoryTurnPolicyDecision,
  expiresAt: number,
): Promise<string> {
  const dir = join(homeDir, '.memory-turn-policy')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const key = createHash('sha256').update(sessionKey).digest('hex')
  const filePath = join(dir, `${key}.json`)
  await writeFile(
    filePath,
    `${JSON.stringify({ schemaVersion: 1, allowed: decision.allowed, reason: decision.reason, expiresAt })}\n`,
    { mode: 0o600 },
  )
  return filePath
}

test('Infinite turn tokens & ExecEnv leases cross 15m, 12h, and 72h without expiry while idle tokens still expire at 15m+1ms', async () => {
  assert.equal(MAX_ACTIVE_TURN_LIFETIME_MS, Number.MAX_SAFE_INTEGER)
  assert.equal(DEFAULT_TURN_KEEPALIVE_INTERVAL_MS, 5 * 60_000)

  const workDir = await mkdtemp(join(tmpdir(), 'oc-itt-store-72h-'))
  let nowMs = 1_750_000_000_000
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    clock: () => nowMs,
    turnKeepaliveIntervalMs: 0,
  })
  const srv = await startLocalBrokerServer(runtime)
  try {
    const sessActive = 'agent:main:webchat:dm:itt-72h-active'
    const sessIdle = 'agent:main:webchat:dm:itt-72h-idle'
    const scope = { sessionKey: sessActive, turnEpoch: 1, turnId: 'turn_itt_72h' }
    const hookTok = runtime.issueTurnHookToken(scope)
    const mcpTok = runtime.issueTurnMcpToken(scope)
    const idleTok = runtime.issueTurnHookToken({ sessionKey: sessIdle })

    // Advance 72 hours in 10-minute increments using renewActiveTurnToken on hookTok ONLY;
    // verify lease never lags and both hook + mcp remain live past 12h, 24h, 48h, and 72h.
    const totalSteps = (72 * 60) / 10
    for (let step = 1; step <= totalSteps; step++) {
      nowMs += 10 * 60_000
      const nextExp = runtime.renewActiveTurnToken(hookTok.claims.tokenId)
      assert.equal(nextExp, nowMs + DEFAULT_TURN_TOKEN_TTL_MS)
      const lease = runtime.getSessionLease(sessActive)
      assert.ok(lease && lease.state === 'active')
      assert.ok(
        lease.expiresAtMs >= nowMs + DEFAULT_TURN_TOKEN_TTL_MS,
        `step ${step}: lease.expiresAtMs (${lease.expiresAtMs}) lagged behind ${nowMs + DEFAULT_TURN_TOKEN_TTL_MS}`,
      )
    }

    const hookAt72h = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
      { [TOOL_BROKER_HOOK_TOKEN_HEADER]: hookTok.token },
      { toolName: 'read_file', arguments: { path: '/tmp/ok' } },
    )
    assert.equal(hookAt72h.status, 200)
    assert.equal(hookAt72h.json.decision, 'allow')

    const mcpAt72h = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: mcpTok.token },
      { toolName: 'oc_bash', callId: 'call-72h', arguments: { command: '/bin/true' } },
    )
    assert.equal(mcpAt72h.status, 200)
    assert.equal(mcpAt72h.json.ok, true)

    // Unrefreshed idle token MUST still expire at ttlMs + 1ms
    const idleRes = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
      { [TOOL_BROKER_HOOK_TOKEN_HEADER]: idleTok.token },
      { toolName: 'read_file', arguments: {} },
    )
    assert.equal(idleRes.status, 401)
    assert.equal(idleRes.json.code, 'TOOL_BROKER_TURN_TOKEN_EXPIRED')

    const exactIdle = runtime.issueTurnHookToken({ sessionKey: 'agent:main:webchat:dm:itt-exact-idle' })
    nowMs += DEFAULT_TURN_TOKEN_TTL_MS + 1
    const exactIdleRes = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
      { [TOOL_BROKER_HOOK_TOKEN_HEADER]: exactIdle.token },
      { toolName: 'read_file', arguments: {} },
    )
    assert.equal(exactIdleRes.status, 401)
    assert.equal(exactIdleRes.json.code, 'TOOL_BROKER_TURN_TOKEN_EXPIRED')
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('Same-turn sibling sliding: calling only native hook >15m keeps MCP alive (and vice versa) without sliding unrelated turns', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-itt-siblings-'))
  let nowMs = 1_750_100_000_000
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    clock: () => nowMs,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
  })
  const srv = await startLocalBrokerServer(runtime)
  try {
    const sessionKey = 'agent:main:webchat:dm:itt-siblings'
    const binding = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(binding?.mcpToken)
    const otherTurnMcp = runtime.issueTurnMcpToken({
      sessionKey,
      turnEpoch: 99,
      turnId: 'turn_other_unrelated',
    })

    // Phase 1: for 40 minutes, ONLY call native PreToolUse hook (zero MCP calls)
    for (let i = 0; i < 4; i++) {
      nowMs += 10 * 60_000
      const h = await postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
        { [TOOL_BROKER_HOOK_TOKEN_HEADER]: binding.hookToken },
        { toolName: 'read_file', arguments: { path: join(workDir, 'a.txt') } },
      )
      assert.equal(h.status, 200)
      assert.equal(h.json.decision, 'allow')
    }

    // Unrelated turn on the same session WAS NOT slid -> must be expired!
    const otherExpired = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: otherTurnMcp.token },
      { toolName: 'oc_bash', callId: 'other-expired', arguments: { command: '/bin/true' } },
    )
    assert.equal(otherExpired.status, 401)
    assert.equal(otherExpired.json.errorCode, 'TOOL_BROKER_TURN_TOKEN_EXPIRED')

    // Sibling MCP token on the active turn MUST succeed at t=40m!
    const mcpAt40m = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: binding.mcpToken },
      { toolName: 'oc_bash', callId: 'mcp-at-40m', arguments: { command: '/bin/true' } },
    )
    assert.equal(mcpAt40m.status, 200)
    assert.equal(mcpAt40m.json.ok, true)

    // Phase 2: for the next 40 minutes (t=40m..80m), ONLY call MCP (zero hook calls)
    for (let i = 0; i < 4; i++) {
      nowMs += 10 * 60_000
      const m = await postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
        { [TOOL_BROKER_MCP_TOKEN_HEADER]: binding.mcpToken },
        { toolName: 'oc_bash', callId: `mcp-only-${i}`, arguments: { command: '/bin/true' } },
      )
      assert.equal(m.status, 200)
      assert.equal(m.json.ok, true)
    }

    // Sibling hook token on the active turn MUST succeed at t=80m!
    const hookAt80m = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
      { [TOOL_BROKER_HOOK_TOKEN_HEADER]: binding.hookToken },
      { toolName: 'read_file', arguments: { path: join(workDir, 'b.txt') } },
    )
    assert.equal(hookAt80m.status, 200)
    assert.equal(hookAt80m.json.decision, 'allow')

    // Explicit binding.renew() extends both tokens across another 14h jump in 10m steps
    for (let i = 0; i < 84; i++) {
      nowMs += 10 * 60_000
      assert.equal(binding.renew?.(), true)
    }
    const mcpAfterManualRenew = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: binding.mcpToken },
      { toolName: 'oc_bash', callId: 'mcp-after-14h', arguments: { command: '/bin/true' } },
    )
    assert.equal(mcpAfterManualRenew.status, 200)

    binding.revoke?.()
    assert.equal(binding.renew?.(), false)
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('Background unref() keepalive heartbeat renews silent Antigravity & Efficiency turns and cleans up 100% on revoke, turn revocation, and dispose', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-itt-keepalive-'))
  let nowMs = 1_750_200_000_000
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    clock: () => nowMs,
    turnKeepaliveIntervalMs: 20,
    registerAntigravityHook: true,
    registerEfficiencyHook: true,
  })
  const srv = await startLocalBrokerServer(runtime)
  try {
    const agySession = 'agent:main:webchat:dm:itt-ka-agy'
    const effSession = 'agent:main:webchat:dm:itt-ka-eff'
    const cancelSession = 'agent:main:webchat:dm:itt-ka-cancel'
    const disposeSession = 'agent:main:webchat:dm:itt-ka-dispose'

    const agyBinding = resolveActiveAntigravityBrokerHook({
      sessionKey: agySession,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(agyBinding?.mcpToken)
    const effBinding = await resolveActiveEfficiencyBrokerHook({
      protocol: 'ccb',
      sessionKey: effSession,
      gatewayPort: srv.port,
      workspaceCwd: workDir,
    })
    assert.ok(effBinding)
    assert.equal(runtime.activeTurnKeepaliveCount, 2)

    // Simulate a completely silent 60-minute swarm_wait / subagent wait (zero tool calls)
    // while the background 20ms heartbeat ticks between 10-minute clock steps.
    for (let i = 0; i < 6; i++) {
      nowMs += 10 * 60_000
      await new Promise<void>((r) => setTimeout(r, 35))
    }

    const effToken = (await readFile(effBinding.hookTokenFile, 'utf8')).trim()
    const [agyHookRes, agyMcpRes, effHookRes] = await Promise.all([
      postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
        { [TOOL_BROKER_HOOK_TOKEN_HEADER]: agyBinding.hookToken },
        { toolName: 'read_file', arguments: {} },
      ),
      postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
        { [TOOL_BROKER_MCP_TOKEN_HEADER]: agyBinding.mcpToken },
        { toolName: 'oc_bash', callId: 'ka-mcp-60m', arguments: { command: '/bin/true' } },
      ),
      postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
        { [TOOL_BROKER_HOOK_TOKEN_HEADER]: effToken },
        { toolName: 'Bash', command: 'echo ok', arguments: { command: 'echo ok' } },
      ),
    ])
    assert.equal(agyHookRes.status, 200)
    assert.equal(agyHookRes.json.decision, 'allow')
    assert.equal(agyMcpRes.status, 200)
    assert.equal(effHookRes.status, 200)
    assert.equal(effHookRes.json.decision, 'allow')

    // Cleanup path 1: explicit binding.revoke()
    agyBinding.revoke?.()
    assert.equal(runtime.activeTurnKeepaliveCount, 1)
    effBinding.revoke()
    assert.equal(runtime.activeTurnKeepaliveCount, 0)

    // Cleanup path 2: handleTurnTokenRevoked (cancelSessionCalls / revokeTurnScope without binding.revoke)
    const cancelBinding = resolveActiveAntigravityBrokerHook({
      sessionKey: cancelSession,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(cancelBinding?.turnId)
    assert.equal(runtime.activeTurnKeepaliveCount, 1)
    runtime.revokeTurnScope(cancelSession, cancelBinding.turnId)
    assert.equal(runtime.activeTurnKeepaliveCount, 0)

    // Cleanup path 3: runtime.dispose() clears all remaining timers
    const disposeBinding = resolveActiveAntigravityBrokerHook({
      sessionKey: disposeSession,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(disposeBinding)
    assert.equal(runtime.activeTurnKeepaliveCount, 1)
    runtime.dispose()
    assert.equal(runtime.activeTurnKeepaliveCount, 0)
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('CCB SubprocessRunner.refreshTurnBrokerHook rotates shared brokerHookSlotPath without async unlink race deleting new token', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-itt-ccb-slot-'))
  const oldHome = process.env.OPENCLAUDE_HOME
  const oldStorageHome = paths.home
  process.env.OPENCLAUDE_HOME = workDir
  paths.home = workDir

  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 25,
    registerEfficiencyHook: true,
  })
  const srv = await startLocalBrokerServer(runtime)
  const sessionDir = join(workDir, 'ccb-session')
  await mkdir(sessionDir, { recursive: true })

  const minimalConfig = {
    gateway: { host: '127.0.0.1', port: srv.port, accessToken: 'test-tok' },
  } as unknown as OpenClaudeConfig
  const runner = new SubprocessRunner({
    sessionKey: 'agent:main:webchat:dm:itt-ccb-slot',
    agentId: 'main',
    agentBaseDir: workDir,
    config: minimalConfig,
  })

  try {
    const internal = runner as unknown as {
      sessionDir: string | null
      brokerHookSlotPath: string | null
      setupInitialBrokerHookAndSettings(dir: string, cwd: string): Promise<string | undefined>
      refreshTurnBrokerHook(): Promise<void>
      revokeTurnBrokerHook(): void
    }
    internal.sessionDir = sessionDir
    await internal.setupInitialBrokerHookAndSettings(sessionDir, workDir)
    const slotPath = internal.brokerHookSlotPath
    assert.ok(slotPath, 'expected initial brokerHookSlotPath')

    let prevToken = (await readFile(slotPath, 'utf8')).trim()
    assert.ok(prevToken.startsWith('octh1.'))

    // Consume initial turn-fresh flag (Turn 1)
    await internal.refreshTurnBrokerHook()

    // Rotate across 15 consecutive turns reusing the SAME slotPath; verify async unlink NEVER deletes new file!
    for (let turn = 2; turn <= 16; turn++) {
      await internal.refreshTurnBrokerHook()
      await new Promise<void>((r) => setTimeout(r, 10))
      assert.equal(internal.brokerHookSlotPath, slotPath)

      const fileMode: number = (await stat(slotPath)).mode & 0o777
      assert.equal(fileMode, 0o600)
      const nextToken = (await readFile(slotPath, 'utf8')).trim()
      assert.notEqual(nextToken, prevToken)

      // Previous token MUST be revoked while new token in the same slotPath MUST allow!
      const oldRes = await postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
        { [TOOL_BROKER_HOOK_TOKEN_HEADER]: prevToken },
        { toolName: 'Bash', command: 'echo old', arguments: { command: 'echo old' } },
      )
      assert.equal(oldRes.status, 401)
      assert.equal(oldRes.json.code, 'TOOL_BROKER_TURN_TOKEN_REVOKED')

      const newRes = await postJson(
        `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
        { [TOOL_BROKER_HOOK_TOKEN_HEADER]: nextToken },
        { toolName: 'Bash', command: 'echo new', arguments: { command: 'echo new' } },
      )
      assert.equal(newRes.status, 200, `turn ${turn} new token failed: ${JSON.stringify(newRes.json)}`)
      assert.equal(newRes.json.decision, 'allow')
      assert.equal(runtime.activeTurnKeepaliveCount, 1)
      prevToken = nextToken
    }

    internal.revokeTurnBrokerHook()
    assert.equal(runtime.activeTurnKeepaliveCount, 0)
  } finally {
    runner.revokeTurnBrokerHook()
    runtime.dispose()
    await srv.close()
    if (oldHome === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_HOME')
    else process.env.OPENCLAUDE_HOME = oldHome
    paths.home = oldStorageHome
    await rm(workDir, { recursive: true, force: true })
  }
})

test('oc_bash injects session/agent/home env and /run/oc/platform/current/bin PATH so oc-memory core-search works under managed turn policy', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-itt-oc-memory-'))
  const binDir = join(workDir, 'bin')
  await mkdir(binDir, { recursive: true })

  // Verify pure env helpers first (including broker secret scrubbing + explicit agent override)
  const defaultEnv = buildDefaultBrokerToolEnv(workDir)
  assert.ok(defaultEnv.PATH?.startsWith('/run/oc/platform/current/bin:'))
  assert.equal(defaultEnv.OPENCLAUDE_HOME, workDir)
  assert.equal(defaultEnv.OC_MEMORY_POLICY_HOME, workDir)

  const scrubbed = buildScrubbedSessionToolEnv(
    {
      ...defaultEnv,
      OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: 'octm1.secret.sig',
      OC_TOOL_BROKER_SECRET: 'must-strip',
    },
    'agent:researcher:webchat:dm:peer-42',
  )
  assert.equal(scrubbed.OPENCLAUDE_SESSION_KEY, 'agent:researcher:webchat:dm:peer-42')
  assert.equal(scrubbed.OC_SESSION_KEY, 'agent:researcher:webchat:dm:peer-42')
  assert.equal(scrubbed.OPENCLAUDE_AGENT_ID, 'researcher')
  assert.equal(scrubbed.OC_AGENT_ID, 'researcher')
  assert.equal('OPENCLAUDE_TOOL_BROKER_MCP_TOKEN' in scrubbed, false)
  assert.equal('OC_TOOL_BROKER_SECRET' in scrubbed, false)

  const explicitAgentEnv = buildScrubbedSessionToolEnv(
    { ...defaultEnv, OPENCLAUDE_AGENT_ID: 'spoofed-agent', OC_AGENT_ID: 'spoofed-oc' },
    'agent:researcher:webchat:dm:peer-42',
  )
  assert.equal(explicitAgentEnv.OPENCLAUDE_AGENT_ID, 'researcher')
  assert.equal(explicitAgentEnv.OC_AGENT_ID, 'researcher')

  // B5: unresolvable sessionKey must fail closed rather than falling back to ambient agentId env vars.
  assert.throws(
    () =>
      buildScrubbedSessionToolEnv(
        { ...defaultEnv, OPENCLAUDE_AGENT_ID: 'fallback-agent', OC_AGENT_ID: 'fallback-oc' },
        'custom-non-agent-session',
      ),
    (err: unknown) =>
      err instanceof Error &&
      'code' in err &&
      (err as { code?: unknown }).code === 'TOOL_BROKER_IDENTITY_UNRESOLVABLE',
  )

  // Create real wrapper invoking built oc-memory.cjs (or tsx fallback) under OC_MANAGED_AGENT_RUNTIME=1
  const distOcMemory = join(REPO_ROOT, 'packages', 'mcp-memory', 'dist', 'oc-memory.cjs')
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const ocMemoryCli = join(REPO_ROOT, 'packages', 'mcp-memory', 'src', 'ocMemoryCli.ts')
  const wrapperBody = existsSync(distOcMemory)
    ? `#!/usr/bin/env bash\nexec "${process.execPath}" "${distOcMemory}" "$@"\n`
    : `#!/usr/bin/env bash\nexec "${process.execPath}" "${tsxCli}" "${ocMemoryCli}" "$@"\n`
  const wrapperPath = join(binDir, 'oc-memory-test')
  await writeFile(wrapperPath, wrapperBody, { mode: 0o755 })
  await chmod(wrapperPath, 0o755)

  // Seed Core memory for non-main agent `researcher`
  const memDir = join(workDir, 'agents', 'researcher', 'memory')
  await mkdir(memDir, { recursive: true })
  await writeFile(
    join(memDir, 'MEMORY.md'),
    '# Core Memory\n- InfiniteTurnSentinelToken42 verified inside researcher memory.\n',
    'utf8',
  )

  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    turnKeepaliveIntervalMs: 0,
    baseToolEnv: {
      ...defaultEnv,
      PATH: `${binDir}:${defaultEnv.PATH}`,
      OC_MANAGED_AGENT_RUNTIME: '1',
      OPENCLAUDE_TOOL_BROKER_MCP_TOKEN: 'octm1.must-never-leak.sig',
    },
  })
  const srv = await startLocalBrokerServer(runtime)
  try {
    const sessionKey = 'agent:researcher:webchat:dm:peer-42'
    const mcpTok = runtime.issueTurnMcpToken({ sessionKey, workspaceCwd: workDir })

    // 1. Active allowed turn policy in <homeDir>/.memory-turn-policy -> core-search succeeds & hits researcher MEMORY.md
    await writeTurnPolicyFile(workDir, sessionKey, { allowed: true, reason: 'on_demand_session' }, Date.now() + 120_000)
    const okRes = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: mcpTok.token },
      {
        toolName: 'oc_bash',
        callId: 'oc-mem-allowed',
        arguments: { command: 'oc-memory-test core-search InfiniteTurnSentinelToken42' },
      },
    )
    assert.equal(okRes.status, 200, JSON.stringify(okRes.json))
    const okResult = okRes.json.result as { output?: { text?: string; exitCode?: number; isError?: boolean } }
    const combinedAllowed = okResult.output?.text ?? ''
    assert.equal(okResult.output?.exitCode, 0, combinedAllowed)
    assert.equal(combinedAllowed.includes('without an active turn policy'), false, combinedAllowed)
    assert.ok(combinedAllowed.includes('InfiniteTurnSentinelToken42'), `expected hit in output, got: ${combinedAllowed}`)

    // 2. Explicit deny policy in <homeDir>/.memory-turn-policy -> NOT bypassed by HOME/.openclaude path mismatch!
    await writeTurnPolicyFile(workDir, sessionKey, { allowed: false, reason: 'explicit_ignore' }, Date.now() + 120_000)
    const denyRes = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: mcpTok.token },
      {
        toolName: 'oc_bash',
        callId: 'oc-mem-denied',
        arguments: { command: 'oc-memory-test core-search InfiniteTurnSentinelToken42' },
      },
    )
    assert.equal(denyRes.status, 200)
    const denyResult = denyRes.json.result as { output?: { text?: string; exitCode?: number; isError?: boolean } }
    const combinedDenied = denyResult.output?.text ?? ''
    assert.ok(
      combinedDenied.includes('explicit_ignore'),
      `expected explicit_ignore policy enforcement from <homeDir>/.memory-turn-policy, got: ${combinedDenied}`,
    )
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})

test('P1-2: cross-turn reuse with <5m lease remaining extends ExecEnvLease up front so new turn never hits EXEC_LEASE_EXPIRED before first keepalive', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'oc-itt-p12-reuse-'))
  let nowMs = 1_700_000_000_000
  const runtime = new GatewayToolBrokerRuntime({
    homeDir: workDir,
    clock: () => nowMs,
    turnKeepaliveIntervalMs: 0,
    registerAntigravityHook: true,
  })
  const srv = await startLocalBrokerServer(runtime)
  try {
    const sessionKey = 'agent:main:webchat:dm:p12-reuse-3m-left'

    // t = 0: Turn 1 issues binding (ExecEnvLease expires at t + 15m) then immediately revokes.
    const turn1 = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(turn1)
    const turn1LeaseId = turn1.leaseId
    turn1.revoke?.()

    // t = +12m: underlying ExecEnvLease has only 3m left (< 5m keepalive interval!).
    nowMs += 12 * 60_000
    const turn2 = resolveActiveAntigravityBrokerHook({
      sessionKey,
      gatewayPort: srv.port,
      mode: 'normal',
      workspaceCwd: workDir,
    })
    assert.ok(turn2?.mcpToken)
    assert.equal(turn2.leaseId, turn1LeaseId, 'active lease should be reused and extended up front')

    // +4m into Turn 2 (t = 16m, past original 15m lease expiry, BEFORE first 5m keepalive!): MUST succeed!
    nowMs += 4 * 60_000
    const hookAt4m = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/hook-evaluate`,
      { [TOOL_BROKER_HOOK_TOKEN_HEADER]: turn2.hookToken },
      { toolName: 'read_file', arguments: { Path: join(workDir, 'a.txt') } },
    )
    assert.equal(hookAt4m.status, 200, `expected allow at +4m before keepalive, got: ${JSON.stringify(hookAt4m.json)}`)
    assert.equal(hookAt4m.json.decision, 'allow')

    // +6m into Turn 2 (after 5m keepalive renewal) and +20m into Turn 2: both hook and mcp remain 100% valid!
    nowMs += 1 * 60_000 // +5m into Turn 2: simulate 5m keepalive tick
    assert.equal(turn2.renew?.(), true)
    nowMs += 1 * 60_000 // +6m into Turn 2
    const mcpAt6m = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: turn2.mcpToken },
      { toolName: 'oc_bash', callId: 'p12-6m', arguments: { command: 'echo ok6m' } },
    )
    assert.equal(mcpAt6m.status, 200, JSON.stringify(mcpAt6m.json))

    for (let step = 0; step < 3; step++) {
      nowMs += 5 * 60_000
      assert.equal(turn2.renew?.(), true)
    }
    // Now past +20m into Turn 2 (t = 37m total)
    const mcpAt21m = await postJson(
      `${srv.baseUrl}${TOOL_BROKER_LOCAL_PREFIX}/mcp-execute`,
      { [TOOL_BROKER_MCP_TOKEN_HEADER]: turn2.mcpToken },
      { toolName: 'oc_bash', callId: 'p12-21m', arguments: { command: 'echo ok21m' } },
    )
    assert.equal(mcpAt21m.status, 200, JSON.stringify(mcpAt21m.json))
    turn2.revoke?.()
  } finally {
    runtime.dispose()
    await srv.close()
    await rm(workDir, { recursive: true, force: true })
  }
})
