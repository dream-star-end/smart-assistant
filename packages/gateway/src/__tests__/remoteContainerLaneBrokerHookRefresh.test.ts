/**
 * OCV5-1391 — Regression suite for RemoteContainerLane ToolBroker hook refresh,
 * promptOnly isolation, error-code observability, and stale turn-creds cleanup.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/remoteContainerLaneBrokerHookRefresh.test.ts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  turnLeaseSigningInput,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type TurnLease,
} from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import '../engine/antigravityAdapter.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import {
  RemoteContainerLane,
  remotePoolBackendOf,
  type LaneToolHost,
  type RemotePoolBinding,
} from '../remotePool/index.js'
import { buildLanePlatformContext } from '../remotePool/remoteToolHostLifecycle.js'
import { pruneStaleTurnCredFiles } from '../toolBrokerOcpWiring.js'
import { GatewayToolBrokerRuntime } from '../toolBrokerRuntime.js'
import type { BoundSystemHelpAttempt } from '../toolBrokerTurnEnv.js'

const SRC_DIR = dirname(fileURLToPath(new URL('../efficiencyHookConfig.ts', import.meta.url)))
const HOOK_RUNNER_PATH = join(SRC_DIR, 'efficiencyHookRunner.cjs')

function extractBrokerTokenFileFromSettings(settingsPath: string): string {
  const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
    hooks?: { PreToolUse?: Array<{ hooks?: Array<{ command?: string }> }> }
  }
  const cmd = raw.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command ?? ''
  const m = cmd.match(/--broker-token-file='([^']+)'/) ?? cmd.match(/--broker-token-file=(\S+)/)
  assert.ok(m?.[1], `settings.json must contain --broker-token-file, got: ${cmd}`)
  return m[1]
}

async function waitForFileRemoved(filePath: string, timeoutMs = 1500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (existsSync(filePath)) {
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 10))
  }
  return true
}

function makeTestConfig(homeDir: string): OpenClaudeConfig {
  return {
    provider: 'claude-subscription',
    gateway: { port: 18789, host: '127.0.0.1', accessToken: 'test-gw-token' },
    auth: { claudeCodePath: process.execPath },
    defaults: { model: 'antigravity-gemini-4-neon-remote' },
    agentsDir: join(homeDir, 'agents'),
  } as unknown as OpenClaudeConfig
}

function createSignedRemoteTurnFixtures(sessionKey: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keyId = 'kid-ocv5-1391'
  const keys: AuthorityKeyring = new Map([
    [keyId, new Uint8Array(Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url'))],
  ])
  const operationId = randomUUID()
  const runId = randomUUID()
  const hex64 = 'd'.repeat(64)
  const binding: RemotePoolBinding = {
    version: 4,
    backendKind: REMOTE_DRIVER_BACKEND,
    operationId,
    runId,
    uid: '3',
    containerDbId: '7760',
    dockerId: 'e'.repeat(64),
    sessionKey,
    canonicalModel: 'antigravity-gemini-4-neon-remote',
    upstreamModel: 'gemini-4-neon-high',
    driverId: 'antigravity',
    engineId: 'antigravity',
    authorityEngine: 'antigravity',
    driverVersion: '1.0.0',
    driverDigest: hex64,
    coreDigest: hex64,
    probeFingerprint: hex64,
    manifestSha256: hex64,
    generation: '1',
    profileId: 'default',
    authEpoch: hex64,
    capability: 'f'.repeat(64),
    expiresAt: Date.now() + 3_600_000,
  }
  const signTurn = (turnIdx: number, readOnly = false) => {
    const authorityTurnId = createHash('md5')
      .update(`ocv5-1391:${operationId}:${turnIdx}`)
      .digest('hex')
    const now = Date.now()
    const payload: ModelAuthorityPayload = {
      v: 1,
      keyId,
      uid: 3,
      containerId: 7760,
      authorityTurnId,
      connectionChallenge: `challenge-1391-${turnIdx}`,
      canonicalModel: binding.canonicalModel,
      engine: 'antigravity',
      executionBackend: remotePoolBackendOf(binding),
      securityEpoch: 1,
      executionRevision: 'rev-1',
      issuedAt: now - 1_000,
      expiresAt: now + 600_000,
      executionDescriptor: {
        capabilityProfile: {},
        capabilitySchemaVersion: 1,
        contextWindow: 200_000,
        supportsVision: true,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
    }
    const authority = encodeAuthorityEnvelope(
      payload,
      sign(null, authoritySigningInput(payload), privateKey),
    )
    const leaseObj: TurnLease = {
      v: 1,
      keyId,
      uid: 3,
      containerId: 7760,
      authorityTurnId,
      connectionChallenge: `challenge-1391-${turnIdx}`,
      canonicalModel: binding.canonicalModel,
      securityEpoch: 1,
      issuedAt: now - 1_000,
      expiresAt: now + 600_000,
    }
    const lease = encodeTurnLeaseEnvelope(
      leaseObj,
      sign(null, turnLeaseSigningInput(leaseObj), privateKey),
    )
    const turnKey = createHash('sha256').update(authorityTurnId).digest('hex')
    return {
      authority,
      lease,
      turnKey,
      payload,
      readOnly,
    }
  }
  return { binding, keys, signTurn }
}

function createInMemoryRelayCall(
  binding: RemotePoolBinding,
  onSubmitHookCheck?: (turnNum: number) => Promise<void> | void,
) {
  let submitCount = 0
  let currentAuthorityTurnId = ''
  let pendingSeq = 0
  let deliveredSeq = 0
  return async (path: string, body: Readonly<Record<string, unknown>>) => {
    if (path === '/admit') {
      return { ready: true, seq: deliveredSeq, nativeSessionId: 'nat-1391', streamSupported: false }
    }
    if (path === '/baseline') {
      return { seq: deliveredSeq, streamSupported: false }
    }
    if (path === '/command') {
      const cmd = body.command as Record<string, unknown> | undefined
      if (cmd?.kind === 'newTurn') {
        submitCount += 1
        const cmdId = typeof cmd.commandId === 'string' ? cmd.commandId : ''
        currentAuthorityTurnId = cmdId.startsWith('turn-') ? cmdId.slice('turn-'.length) : cmdId
        pendingSeq = deliveredSeq + 1
        await onSubmitHookCheck?.(submitCount)
      }
      return { ok: true }
    }
    if (path === '/poll') {
      if (pendingSeq <= deliveredSeq) {
        return { ok: true, frames: [] }
      }
      deliveredSeq = pendingSeq
      return {
        ok: true,
        frames: [
          {
            seq: deliveredSeq,
            frame: {
              kind: 'turn_settled',
              receipt: {
                version: REMOTE_DRIVER_PROTOCOL_VERSION,
                authorityTurnId: currentAuthorityTurnId,
                terminalStatus: 'success',
              },
              outcome: { kind: 'completed', terminalId: `term-${submitCount}` },
            },
          },
        ],
      }
    }
    if (path === '/tool/next') {
      return {}
    }
    if (path === '/stop' || path === '/recycle') {
      return { ok: true, appStopped: true }
    }
    return { ok: true }
  }
}

function makeStubHost(): LaneToolHost {
  return {
    async tools() {
      return [
        {
          name: 'Bash',
          description: 'Execute shell command',
          inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ]
    },
    async execute() {
      return { content: [{ type: 'text', text: 'ok' }], isError: false }
    },
    async close() {},
  }
}

describe('OCV5-1391: RemoteContainerLane ToolBroker hook token refresh & hygiene', () => {
  it('refreshes hook token on warm cc5-toolhost across closed systemHelpAttempt and >15m idle without 401', async (t: TestContext) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'oc-1391-warm-'))
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

    let fakeNow = Date.now()
    let activeAttempt: { attemptFile: string; nonce: string; active: boolean } | undefined
    const sessionKey = `agent:main:webchat:dm:ocv5-1391-warm-${randomUUID().slice(0, 6)}`
    const credDir = join(tmpRoot, 'tool-broker-runtime', 'turn-creds')

    const runtime = new GatewayToolBrokerRuntime({
      homeDir: tmpRoot,
      credDir,
      gatewayPort: 18789,
      clock: () => fakeNow,
      turnKeepaliveIntervalMs: 0,
      registerEfficiencyHook: true,
      registerAntigravityHook: false,
      registerRemoteLaneBroker: false,
      resolveSystemHelpAttempt: (sk): BoundSystemHelpAttempt | undefined => {
        if (sk !== sessionKey || !activeAttempt || !activeAttempt.active) return undefined
        const captured = activeAttempt
        return Object.freeze({
          attemptFile: captured.attemptFile,
          nonce: captured.nonce,
          isActive: () => captured.active,
        })
      },
    })
    t.after(() => runtime.dispose())

    const { binding, keys, signTurn } = createSignedRemoteTurnFixtures(sessionKey)
    let hostFactoryCalls = 0
    let capturedSettingsPath = ''

    const seenTokensByTurn = new Map<number, string>()
    let slotPath = ''

    const lane = new RemoteContainerLane(
      {
        sessionKey,
        agentId: 'main',
        agentBaseDir: tmpRoot,
        model: binding.canonicalModel,
        executionBackend: remotePoolBackendOf(binding),
        config: makeTestConfig(tmpRoot),
      } as EngineCreateOpts,
      {
        executionRoot: join(tmpRoot, 'exec-root'),
        standbyPool: false,
        binding,
        keyring: keys,
        platformPrompt: 'test-prompt',
        hostFactory: (_root, _id, profile) => {
          hostFactoryCalls += 1
          assert.ok(profile.settingsPath, 'cc5-toolhost must receive settingsPath')
          capturedSettingsPath = profile.settingsPath
          return makeStubHost()
        },
        call: createInMemoryRelayCall(binding, async (turnNum) => {
          slotPath = extractBrokerTokenFileFromSettings(capturedSettingsPath)
          const rawToken = readFileSync(slotPath, 'utf8').trim()
          seenTokensByTurn.set(turnNum, rawToken)

          if (turnNum === 3) {
            const evalRead = await runtime.handleHookEvaluate(rawToken, {
              toolName: 'Read',
              arguments: { file_path: join(tmpRoot, 'notes.txt') },
            })
            assert.equal(evalRead.status, 200)
            assert.equal(evalRead.body.decision, 'allow', 'Turn 3 read_only hook must allow Read')

            const evalBash = await runtime.handleHookEvaluate(rawToken, {
              toolName: 'Bash',
              command: 'echo blocked-in-ro',
              arguments: { command: 'echo blocked-in-ro' },
            })
            assert.equal(evalBash.status, 200)
            assert.equal(evalBash.body.decision, 'deny')
            assert.equal(evalBash.body.code, 'EXEC_POLICY_READ_ONLY_DENIED')
            return
          }

          const evalAllow = await runtime.handleHookEvaluate(rawToken, {
            toolName: 'Bash',
            command: 'echo ok',
            arguments: { command: 'echo ok' },
          })
          assert.equal(
            evalAllow.status,
            200,
            `Turn ${turnNum} hook-evaluate must return 200 (got ${evalAllow.status}: ${JSON.stringify(evalAllow.body)})`,
          )
          assert.equal(evalAllow.body.decision, 'allow', `Turn ${turnNum} safe Bash must be allowed`)
        }),
      },
    )
    t.after(() => lane.stopLane().catch(() => {}))

    // Turn 1: open SystemHelp attempt #1, run turn, then close attempt #1 & advance clock by 25m (>15m TTL)
    activeAttempt = {
      attemptFile: join(tmpRoot, 'attempt-1.json'),
      nonce: 'nonce-turn-1',
      active: true,
    }
    const res1 = await lane.executeTurn(
      { ...signTurn(1, false), prompt: 'turn 1', effort: 'high' },
      { onNativeSession: () => {}, onSubmitted: () => {}, onSecurityEvent: () => {}, onPresentationItem: () => {} },
    )
    assert.equal(res1.kind, 'settled')
    assert.equal(hostFactoryCalls, 1)
    assert.ok(slotPath.length > 0)
    // After Turn 1 completes, idle hook token is revoked and unlinked cleanly.
    assert.equal(
      await waitForFileRemoved(slotPath),
      true,
      'hook token file must be unlinked while lane is idle',
    )

    // Simulate Turn 1 SystemHelp attempt closing + 25 min idle gap (previously caused broker_http_401).
    activeAttempt.active = false
    fakeNow += 25 * 60_000

    // Turn 2: open fresh SystemHelp attempt #2 on the SAME warm host.
    activeAttempt = {
      attemptFile: join(tmpRoot, 'attempt-2.json'),
      nonce: 'nonce-turn-2',
      active: true,
    }
    const res2 = await lane.executeTurn(
      { ...signTurn(2, false), prompt: 'turn 2', effort: 'high' },
      { onNativeSession: () => {}, onSubmitted: () => {}, onSecurityEvent: () => {}, onPresentationItem: () => {} },
    )
    assert.equal(res2.kind, 'settled')
    assert.equal(hostFactoryCalls, 1, 'warm cc5-toolhost must be reused without restart')
    assert.notEqual(
      seenTokensByTurn.get(2),
      seenTokensByTurn.get(1),
      'Turn 2 must rotate a fresh octh1.* hook token into the same slotPath',
    )
    assert.equal(
      await waitForFileRemoved(slotPath),
      true,
      'hook token file must be unlinked after Turn 2 ends',
    )

    // Turn 3: readOnly turn on the SAME warm host must switch hook token mode to read_only.
    activeAttempt.active = false
    fakeNow += 20 * 60_000
    activeAttempt = {
      attemptFile: join(tmpRoot, 'attempt-3.json'),
      nonce: 'nonce-turn-3',
      active: true,
    }
    const res3 = await lane.executeTurn(
      { ...signTurn(3, true), prompt: 'turn 3 readOnly', effort: 'high' },
      { onNativeSession: () => {}, onSubmitted: () => {}, onSecurityEvent: () => {}, onPresentationItem: () => {} },
    )
    assert.equal(res3.kind, 'settled')
    assert.equal(hostFactoryCalls, 1, 'readOnly turn still reuses warm host via hook token mode rotation')
    assert.notEqual(seenTokensByTurn.get(3), seenTokensByTurn.get(2))
  })

  it('preheatTools outside a turn revokes idle token and Turn 1 binds fresh token to Turn 1 attempt', async (t: TestContext) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'oc-1391-preheat-'))
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

    let fakeNow = Date.now()
    let activeAttempt: { attemptFile: string; nonce: string; active: boolean } | undefined
    const sessionKey = `agent:main:webchat:dm:ocv5-1391-preheat-${randomUUID().slice(0, 6)}`
    const credDir = join(tmpRoot, 'tool-broker-runtime', 'turn-creds')

    const runtime = new GatewayToolBrokerRuntime({
      homeDir: tmpRoot,
      credDir,
      gatewayPort: 18789,
      clock: () => fakeNow,
      turnKeepaliveIntervalMs: 0,
      registerEfficiencyHook: true,
      registerAntigravityHook: false,
      registerRemoteLaneBroker: false,
      resolveSystemHelpAttempt: (sk): BoundSystemHelpAttempt | undefined => {
        if (sk !== sessionKey || !activeAttempt || !activeAttempt.active) return undefined
        const captured = activeAttempt
        return Object.freeze({
          attemptFile: captured.attemptFile,
          nonce: captured.nonce,
          isActive: () => captured.active,
        })
      },
    })
    t.after(() => runtime.dispose())

    const { binding, keys, signTurn } = createSignedRemoteTurnFixtures(sessionKey)
    let hostFactoryCalls = 0
    let capturedSettingsPath = ''

    const lane = new RemoteContainerLane(
      {
        sessionKey,
        agentId: 'main',
        agentBaseDir: tmpRoot,
        model: binding.canonicalModel,
        executionBackend: remotePoolBackendOf(binding),
        config: makeTestConfig(tmpRoot),
      } as EngineCreateOpts,
      {
        executionRoot: join(tmpRoot, 'exec-root'),
        standbyPool: false,
        binding,
        keyring: keys,
        platformPrompt: 'test-prompt',
        hostFactory: (_root, _id, profile) => {
          hostFactoryCalls += 1
          capturedSettingsPath = profile.settingsPath ?? ''
          return makeStubHost()
        },
        call: createInMemoryRelayCall(binding, async () => {
          const slotPath = extractBrokerTokenFileFromSettings(capturedSettingsPath)
          const rawToken = readFileSync(slotPath, 'utf8').trim()
          const evalRes = await runtime.handleHookEvaluate(rawToken, {
            toolName: 'Bash',
            command: 'echo after-preheat',
            arguments: { command: 'echo after-preheat' },
          })
          assert.equal(evalRes.status, 200)
          assert.equal(evalRes.body.decision, 'allow')
        }),
      },
    )
    t.after(() => lane.stopLane().catch(() => {}))

    // Preheat outside any turn
    const preheated = await lane.preheatTools({ supportsVision: true })
    assert.equal(preheated, true)
    assert.equal(hostFactoryCalls, 1)
    const preheatSlot = extractBrokerTokenFileFromSettings(capturedSettingsPath)
    assert.equal(
      await waitForFileRemoved(preheatSlot),
      true,
      'preheat must not leave an active hook token on disk',
    )

    // 20 minutes pass before Turn 1 starts with an active SystemHelp attempt
    fakeNow += 20 * 60_000
    activeAttempt = {
      attemptFile: join(tmpRoot, 'attempt-post-preheat.json'),
      nonce: 'nonce-post-preheat',
      active: true,
    }
    const res = await lane.executeTurn(
      { ...signTurn(1, false), prompt: 'after preheat', effort: 'high' },
      { onNativeSession: () => {}, onSubmitted: () => {}, onSecurityEvent: () => {}, onPresentationItem: () => {} },
    )
    assert.equal(res.kind, 'settled')
    assert.equal(hostFactoryCalls, 1, 'Turn 1 reuses preheated host without restart')
  })

  it('buildLanePlatformContext({ promptOnly: true }) skips broker hook minting and session lease side-effects', async (t: TestContext) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'oc-1391-promptonly-'))
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

    const sessionKey = `agent:main:webchat:dm:ocv5-1391-promptonly-${randomUUID().slice(0, 6)}`
    const credDir = join(tmpRoot, 'tool-broker-runtime', 'turn-creds')
    const runtime = new GatewayToolBrokerRuntime({
      homeDir: tmpRoot,
      credDir,
      gatewayPort: 18789,
      registerEfficiencyHook: true,
      registerAntigravityHook: false,
      registerRemoteLaneBroker: false,
    })
    t.after(() => runtime.dispose())

    const opts = {
      sessionKey,
      agentId: 'main',
      agentBaseDir: tmpRoot,
      model: 'antigravity-gemini-4-neon-remote',
      config: makeTestConfig(tmpRoot),
    } as EngineCreateOpts

    // Exercise both registered antigravity builder and fallback SubprocessRunner builder
    for (const authorityEngine of ['antigravity', 'unregistered-fallback']) {
      const ctx = await buildLanePlatformContext({
        opts,
        laneOptions: {},
        authorityEngine,
        supportsVision: true,
        frozenPolicy: undefined,
        promptOnly: true,
      })
      ctx.cleanup()
      assert.equal(
        runtime.getSessionLease(sessionKey),
        null,
        `${authorityEngine} promptOnly must not call ensureSessionLease`,
      )
      assert.equal(runtime.activeTurnKeepaliveCount, 0)
      const credFiles = existsSync(credDir) ? readdirSync(credDir) : []
      assert.deepEqual(credFiles, [], `${authorityEngine} promptOnly must not write turn-creds files`)
    }
  })

  it('efficiencyHookRunner.cjs records broker error code on non-200 and pruneStaleTurnCredFiles removes only old .tok files', async (t: TestContext) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'oc-1391-obs-'))
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

    // 1. Start loopback HTTP stub returning 401 with structured error code
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: false,
          decision: 'deny',
          code: 'TOOL_BROKER_TURN_TOKEN_EXPIRED',
          reason: 'Turn token expired',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')

    const tokFile = join(tmpRoot, 'hook_expired_test.tok')
    writeFileSync(tokFile, 'octh1.eyJ0ZXN0IjoxfQ.deadbeef\n', { mode: 0o600 })

    const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            HOOK_RUNNER_PATH,
            '--protocol=ccb',
            '--mode=warn',
            `--broker-url=http://127.0.0.1:${addr.port}`,
            `--broker-token-file=${tokFile}`,
          ],
          { env: { ...process.env, OPENCLAUDE_HOME: tmpRoot } },
        )
        const outChunks: Buffer[] = []
        const errChunks: Buffer[] = []
        child.stdout.on('data', (c: Buffer) => outChunks.push(c))
        child.stderr.on('data', (c: Buffer) => errChunks.push(c))
        child.on('error', reject)
        child.on('close', (code) => {
          resolve({
            status: code,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8'),
          })
        })
        child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hi' } }))
      },
    )
    assert.equal(res.status, 0, `hook runner must exit 0: ${res.stderr}`)
    const out = JSON.parse(res.stdout.trim()) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
    }
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny')
    assert.match(
      out.hookSpecificOutput?.permissionDecisionReason ?? '',
      /broker_http_401:TOOL_BROKER_TURN_TOKEN_EXPIRED/,
    )
    const auditRaw = readFileSync(join(tmpRoot, '.efficiency-guard', 'audit.jsonl'), 'utf8')
    assert.match(auditRaw, /broker_http_401:TOOL_BROKER_TURN_TOKEN_EXPIRED/)

    // 2. pruneStaleTurnCredFiles removes only stale hook_/mcp_ .tok files
    const credDir = join(tmpRoot, 'turn-creds')
    mkdirSync(credDir, { recursive: true })
    const oldHook = join(credDir, 'hook_stale_1234.tok')
    const freshHook = join(credDir, 'hook_fresh_5678.tok')
    const unrelated = join(credDir, 'keep-me.txt')
    writeFileSync(oldHook, 'old\n')
    writeFileSync(freshHook, 'fresh\n')
    writeFileSync(unrelated, 'keep\n')
    const nowMs = Date.now()
    const threeHoursAgo = new Date(nowMs - 3 * 60 * 60_000)
    const fiveMinAgo = new Date(nowMs - 5 * 60_000)
    utimesSync(oldHook, threeHoursAgo, threeHoursAgo)
    utimesSync(freshHook, fiveMinAgo, fiveMinAgo)
    utimesSync(unrelated, threeHoursAgo, threeHoursAgo)

    const removed = await pruneStaleTurnCredFiles(credDir, { maxAgeMs: 2 * 60 * 60_000, nowMs })
    assert.equal(removed, 1)
    assert.equal(existsSync(oldHook), false, 'stale hook_*.tok must be removed')
    assert.equal(existsSync(freshHook), true, 'fresh hook_*.tok must be kept')
    assert.equal(existsSync(unrelated), true, 'non-token file must be untouched')
  })
})
