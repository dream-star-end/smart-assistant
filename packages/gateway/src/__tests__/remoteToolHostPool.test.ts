import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { RemoteToolHost, computeStandbyEnvOverrides } from '../execEnv/remoteToolHost.js'
import {
  StandbyRemoteToolHostPool,
  buildStandbyBaseEnv,
} from '../execEnv/remoteToolHostPool.js'
import { fetchPlatformSlotsFromMasterDetailed } from '../promptSlots.js'
import { RemotePoolRelayClient } from '../remotePool/containerLane.js'
import type { RemotePoolBinding } from '../remotePool/types.js'

/**
 * Real Python mock supervisor implementing the exact 4-arg supervisor contract
 * (`node`, `stopped.json`, `lifecycleId`, `host-profile.json | --standby`),
 * writing `0600` `stopped.json` proof on SIGTERM, and running a tiny real Node
 * stdio MCP process that speaks `openclaude/standby_ready`, `openclaude/bind_profile`,
 * `initialize`, `tools/list`, and `tools/call`.
 */
async function createMockSupervisorScript(
  dir: string,
  opts: {
    readonly stopDelayMs?: number
    readonly wrongLifecycle?: boolean
    readonly abnormalExit?: boolean
    readonly standbyDelayMs?: number
    readonly failStandbyBind?: boolean
  } = {},
): Promise<string> {
  const workerPath = join(dir, 'mock-toolhost.mjs')
  const supervisorPath = join(dir, 'mock-supervisor.py')
  const standbyDelayMs = opts.standbyDelayMs ?? 0
  const failStandbyBind = opts.failStandbyBind === true

  await writeFile(
    workerPath,
    `
import { readFileSync } from 'node:fs'
import readline from 'node:readline'

const args = process.argv.slice(2)
const isStandby = args.includes('--standby')
let bound = !isStandby
let boundProfile = null
let boundOverrides = null

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'openclaude/bind_profile') {
    if (bound || ${failStandbyBind ? 'true' : 'false'}) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'REJECTED' } })
      return
    }
    boundProfile = JSON.parse(readFileSync(msg.params.profilePath, 'utf8'))
    boundOverrides = msg.params.envOverrides || {}
    bound = true
    send({ jsonrpc: '2.0', id: msg.id, result: { bound: true } })
    return
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } })
    return
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'Echo',
            description: 'Synthetic test tool',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
        ],
      },
    })
    return
  }
  if (msg.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              standby: isStandby,
              cwd: boundProfile?.cwd ?? null,
              sessionKey: boundOverrides?.OC_SESSION_KEY ?? process.env.OC_SESSION_KEY ?? null,
              arg: msg.params?.arguments ?? null,
            }),
          },
        ],
      },
    })
  }
})

process.on('SIGTERM', () => process.exit(0))
if (isStandby) {
  setTimeout(() => {
    send({ jsonrpc: '2.0', method: 'openclaude/standby_ready' })
  }, ${standbyDelayMs})
}
`,
    'utf8',
  )

  await writeFile(
    supervisorPath,
    `#!/usr/bin/env python3
import json, os, signal, subprocess, sys, time
from pathlib import Path

node, proof_path, lifecycle_id, target = sys.argv[1:]
child = subprocess.Popen([node, ${JSON.stringify(workerPath)}, target], start_new_session=True)
stopping = False
def on_stop(_sig, _frame):
    global stopping
    stopping = True
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, on_stop)
while not stopping:
    if child.poll() is not None:
        break
    time.sleep(0.01)
if child.poll() is None:
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=2)
time.sleep(${opts.stopDelayMs ?? 0} / 1000)
if ${opts.wrongLifecycle ? 'True' : 'False'}:
    lifecycle_id = 'unrelated-supervisor'
proof = {'version': 1, 'lifecycleId': lifecycle_id, 'supervisorPid': os.getpid(), 'localStopped': True}
fd = os.open(proof_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, 'w') as f:
    json.dump(proof, f, separators=(',', ':'))
sys.exit(${opts.abnormalExit ? 125 : 0})
`,
    'utf8',
  )

  return supervisorPath
}

describe('StandbyRemoteToolHostPool', () => {
  it('OCV5-1287: even a matching file without private witness cannot rescue an abnormal exit', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'oc-no-witness-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const supervisorPath = await createMockSupervisorScript(root, { abnormalExit: true })
    const host = new RemoteToolHost(root, '11111111-1111-4111-8111-111111111111', {
      cwd: root, settingsPath: null, mcpConfigPath: null, disallowedTools: [],
    }, undefined, { PATH: '/usr/bin:/bin', HOME: root }, { supervisorPath })
    await host.tools()
    await assert.rejects(host.close(), /CC5_TOOLHOST_STOP_UNKNOWN/)
    assert.ok((await stat(join(root, 'stopped.json'))).isFile())
    await assert.rejects(host.close(), /CC5_TOOLHOST_STOP_UNKNOWN/)
    assert.equal(host.closed, true)
  })

  it('OCV5-1264: slow supervisor exit joins one verified close without reopening tools', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'oc-late-proof-'))
    const supervisorPath = await createMockSupervisorScript(root, { stopDelayMs: 4250 })
    const host = new RemoteToolHost(root, '11111111-1111-4111-8111-111111111111', {
      cwd: root, settingsPath: null, mcpConfigPath: null, disallowedTools: [],
    }, undefined, { PATH: '/usr/bin:/bin', HOME: root }, { supervisorPath })
    t.after(async () => {
      await host.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    })
    assert.equal((await host.tools()).length, 1)
    const closing = host.close()
    assert.equal(host.close(), closing)
    await closing
    assert.ok((await stat(join(root, 'stopped.json'))).isFile())
    await assert.rejects(host.execute('Echo', {}, {
      toolUseId: 'no-replay', turnKey: 'a'.repeat(64), nativeSessionId: 'closed',
    }), /CLOSED/)
  })

  it('OCV5-1264: a clean exit cannot substitute for matching lifecycle proof', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'oc-wrong-proof-'))
    const supervisorPath = await createMockSupervisorScript(root, { wrongLifecycle: true })
    const host = new RemoteToolHost(root, '11111111-1111-4111-8111-111111111111', {
      cwd: root, settingsPath: null, mcpConfigPath: null, disallowedTools: [],
    }, undefined, { PATH: '/usr/bin:/bin', HOME: root }, { supervisorPath })
    t.after(() => rm(root, { recursive: true, force: true }))
    await host.tools()
    await assert.rejects(host.close(), /CC5_TOOLHOST_STOP_UNKNOWN/)
    await assert.rejects(host.close(), /CC5_TOOLHOST_STOP_UNKNOWN/)
  })

  it('buildStandbyBaseEnv scrubs credentials and enforces safety invariants', () => {
    const env = buildStandbyBaseEnv(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/home/agent',
        OPENCLAUDE_HOME: '/home/agent/.openclaude',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-openai-secret',
        OPENCLAUDE_V3_CONTAINER_TOKEN: 'oc-v3.1.secret',
        OPENCLAUDE_TOOL_BROKER_TOKEN: 'broker-secret',
        OC_TOOL_BROKER_SOCKET: '/tmp/broker.sock',
        NODE_OPTIONS: '--require /tmp/evil.js',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
      },
      { maxInputBytes: 4 * 1024 * 1024, maxResultBytes: 4 * 1024 * 1024 },
    )
    assert.equal(env.HOME, '/home/agent')
    assert.equal(env.OPENCLAUDE_HOME, '/home/agent/.openclaude')
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.OPENAI_API_KEY, undefined)
    assert.equal(env.OPENCLAUDE_V3_CONTAINER_TOKEN, undefined)
    assert.equal(env.OPENCLAUDE_TOOL_BROKER_TOKEN, undefined)
    assert.equal(env.OC_TOOL_BROKER_SOCKET, undefined)
    assert.equal(env.NODE_OPTIONS, undefined)
    assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1')
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
    assert.equal(env.IS_SANDBOX, '1')
    assert.equal(env.CLAUDE_CODE_DISABLE_CRON, '1')
    assert.equal(env.OC_CC5_TOOL_INPUT_MAX_BYTES, String(4 * 1024 * 1024))
    assert.equal(env.OC_CC5_TOOL_RESULT_MAX_BYTES, String(4 * 1024 * 1024))
  })

  it('computeStandbyEnvOverrides emits only changed non-blocked keys', () => {
    const overrides = computeStandbyEnvOverrides(
      { PATH: '/usr/bin', HOME: '/home/agent', KEEP: 'same' },
      {
        PATH: '/usr/bin',
        HOME: '/home/agent',
        KEEP: 'same',
        OC_SESSION_KEY: 'agent:main:webchat:dm:s1',
        NODE_OPTIONS: '--inspect',
        LD_PRELOAD: '/tmp/bad.so',
      },
    )
    assert.deepEqual(overrides, { OC_SESSION_KEY: 'agent:main:webchat:dm:s1' })
  })

  it('prewarms, claims standby with bind_profile + tools/call, replenishes, and disposes cleanly', async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), 'oc-standby-pool-'))
    const execRoot = join(sandbox, 'exec')
    const supervisorPath = await createMockSupervisorScript(sandbox)
    const pool = new StandbyRemoteToolHostPool({
      supervisorPath,
      readyTimeoutMs: 10_000,
      claimWaitMs: 5_000,
    })
    t.after(async () => {
      await pool.dispose()
      await rm(sandbox, { recursive: true, force: true })
    })

    const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox }
    const ready = await pool.prewarm(execRoot, baseEnv)
    assert.equal(ready, true)
    assert.equal(pool.hasReadyStandby(), true)

    const claimed = await pool.claim({
      executionRoot: execRoot,
      driverId: 'antigravity-test',
      profile: {
        cwd: sandbox,
        mcpConfigPath: null,
        settingsPath: null,
        disallowedTools: [],
      },
      env: { ...baseEnv, OC_SESSION_KEY: 'agent:main:webchat:dm:claim-1' },
      baseEnvForReplenish: baseEnv,
    })
    assert.equal(claimed.fromStandby, true)
    assert.ok(claimed.root.includes(`remotev4-standby-${claimed.lifecycleId}`))

    const tools = await claimed.host.tools()
    assert.equal(tools.length, 1)
    assert.equal(tools[0]!.name, 'Echo')

    const res = await claimed.host.execute(
      'Echo',
      { text: 'hello' },
      {
        nativeSessionId: '11111111-1111-4111-8111-111111111111',
        turnKey: 'turn-1',
        toolUseId: 'tu-1',
      },
    )
    assert.equal(res.isError, false)
    const payload = JSON.parse(String(res.content[0]!.text)) as Record<string, unknown>
    assert.equal(payload.standby, true)
    assert.equal(payload.cwd, sandbox)
    assert.equal(payload.sessionKey, 'agent:main:webchat:dm:claim-1')

    await claimed.host.close()

    // Background replenishment should warm a fresh standby slot automatically.
    const deadline = Date.now() + 5_000
    while (!pool.hasReadyStandby() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(pool.hasReadyStandby(), true, 'pool should replenish standby asynchronously')

    await pool.dispose()
    assert.equal(pool.getState(), 'disposed')
  })

  it('awaits an in-progress warming standby during claim', async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), 'oc-standby-warm-'))
    const execRoot = join(sandbox, 'exec')
    const supervisorPath = await createMockSupervisorScript(sandbox, { standbyDelayMs: 120 })
    const pool = new StandbyRemoteToolHostPool({
      supervisorPath,
      readyTimeoutMs: 10_000,
      claimWaitMs: 5_000,
    })
    t.after(async () => {
      await pool.dispose()
      await rm(sandbox, { recursive: true, force: true })
    })

    const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox }
    void pool.prewarm(execRoot, baseEnv)
    assert.equal(pool.getState(), 'warming')

    const claimed = await pool.claim({
      executionRoot: execRoot,
      driverId: 'antigravity-warm',
      profile: { cwd: sandbox, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      env: baseEnv,
      baseEnvForReplenish: baseEnv,
    })
    assert.equal(claimed.fromStandby, true)
    assert.equal((await claimed.host.tools()).length, 1)
    await claimed.host.close()
  })

  it('falls back seamlessly to cold start when standby bind fails or pool is disabled', async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), 'oc-standby-fallback-'))
    const execRoot = join(sandbox, 'exec')
    const supervisorPath = await createMockSupervisorScript(sandbox, { failStandbyBind: true })
    const pool = new StandbyRemoteToolHostPool({
      supervisorPath,
      readyTimeoutMs: 10_000,
      claimWaitMs: 5_000,
    })
    const disabledPool = new StandbyRemoteToolHostPool({
      disabled: true,
      supervisorPath,
    })
    t.after(async () => {
      await pool.dispose()
      await disabledPool.dispose()
      await rm(sandbox, { recursive: true, force: true })
    })

    const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox }
    assert.equal(await pool.prewarm(execRoot, baseEnv), true)

    const fallback = await pool.claim({
      executionRoot: execRoot,
      driverId: 'antigravity-fb',
      profile: { cwd: sandbox, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      env: baseEnv,
      baseEnvForReplenish: baseEnv,
    })
    assert.equal(fallback.fromStandby, false)
    assert.equal((await fallback.host.tools()).length, 1)
    await fallback.host.close()

    assert.equal(await disabledPool.prewarm(execRoot, baseEnv), false)
    const cold = await disabledPool.claim({
      executionRoot: execRoot,
      driverId: 'antigravity-cold',
      profile: { cwd: sandbox, mcpConfigPath: null, settingsPath: null, disallowedTools: [] },
      env: baseEnv,
    })
    assert.equal(cold.fromStandby, false)
    assert.equal((await cold.host.tools()).length, 1)
    await cold.host.close()
  })

  it('dispose removes unclaimed standby directory cleanly', async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), 'oc-standby-dispose-'))
    const execRoot = join(sandbox, 'exec')
    const supervisorPath = await createMockSupervisorScript(sandbox)
    const pool = new StandbyRemoteToolHostPool({ supervisorPath })
    t.after(async () => {
      await pool.dispose()
      await rm(sandbox, { recursive: true, force: true })
    })

    const baseEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox }
    assert.equal(await pool.prewarm(execRoot, baseEnv), true)
    await pool.dispose()
    // Ensure no further prewarm occurs after dispose
    assert.equal(await pool.prewarm(execRoot, baseEnv), false)
    const execStat = await stat(execRoot)
    assert.equal(execStat.isDirectory(), true)
  })
})

describe('RemotePoolRelayClient.admit effort passthrough (P0-1)', () => {
  const hex64 = 'a'.repeat(64)
  const binding: RemotePoolBinding = {
    version: 4,
    backendKind: 'remote-driver-v4',
    operationId: '11111111-1111-4111-8111-111111111111',
    runId: 'run-1',
    uid: '3',
    containerDbId: '7',
    dockerId: 'docker-7',
    sessionKey: 'agent:main:webchat:dm:effort-test',
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'antigravity-gemini-4-neon',
    driverId: 'antigravity-neon',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: hex64,
    coreDigest: hex64,
    probeFingerprint: hex64,
    manifestSha256: hex64,
    generation: '1',
    profileId: 'prof-1',
    authEpoch: '1',
    capability: hex64,
    expiresAt: Date.now() + 60_000,
  }

  it('includes effort in POST /admit only when non-empty', async () => {
    const payloads: Array<{ path: string; body: Record<string, unknown> }> = []
    const client = new RemotePoolRelayClient(
      binding,
      async (path, body) => {
        payloads.push({ path, body: { ...body } })
        return { ready: true, seq: 0, nativeSessionId: 'native-1' }
      },
      () => binding,
    )

    await client.admit({
      authority: 'auth-1',
      lease: 'lease-1',
      turnKey: 'turn-1',
      catalog: { tools: [] },
      instructions: 'hi',
      effort: 'xhigh',
    })
    assert.equal(payloads[0]!.path, '/admit')
    assert.equal(payloads[0]!.body.effort, 'xhigh')

    await client.admit({
      authority: 'auth-2',
      lease: 'lease-2',
      turnKey: 'turn-2',
      catalog: { tools: [] },
      instructions: 'hi',
    })
    assert.equal(payloads[1]!.path, '/admit')
    assert.equal('effort' in payloads[1]!.body, false)
  })
})

describe('fetchPlatformSlotsFromMasterDetailed in-flight coalescing', () => {
  it('coalesces simultaneous identical requests while keeping sequential turns fresh', async (t) => {
    let hits = 0
    let version = 1
    const server = createServer((_req, res) => {
      hits += 1
      const currentVersion = version
      setTimeout(() => {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            slots: [{ name: 'SKILLS_LITERATURE', content: `lit-v${currentVersion}` }],
          }),
        )
      }, 40)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const port = (server.address() as AddressInfo).port
    const env = {
      OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${port}`,
      OPENCLAUDE_V3_CONTAINER_TOKEN: 'synthetic-coalesce-token',
    }

    const [a, b] = await Promise.all([
      fetchPlatformSlotsFromMasterDetailed({ agentId: 'main', model: 'm1', sessionId: 's1' }, { env }),
      fetchPlatformSlotsFromMasterDetailed({ agentId: 'main', model: 'm1', sessionId: 's1' }, { env }),
    ])
    assert.equal(hits, 1, 'concurrent identical calls must coalesce into 1 HTTP request')
    assert.equal(a?.slots[0]?.content, 'lit-v1')
    assert.equal(b?.slots[0]?.content, 'lit-v1')
    assert.notEqual(a, b, 'callers receive independent cloned objects')

    // Sequential call after settlement must still fetch fresh (no TTL cache!)
    version = 2
    const c = await fetchPlatformSlotsFromMasterDetailed(
      { agentId: 'main', model: 'm1', sessionId: 's1' },
      { env },
    )
    assert.equal(hits, 2)
    assert.equal(c?.slots[0]?.content, 'lit-v2')
  })
})
