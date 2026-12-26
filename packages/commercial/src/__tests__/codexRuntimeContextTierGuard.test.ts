/**
 * OCV5-1347 — Control-plane compatibility guard for Codex context-tier aliases
 * (e.g. `gpt-6.3-astra-400k` and future local catalog aliases) on older container
 * runtimes that have not advertised `CODEX_CONTEXT_TIER_CAPABILITY` (`codex-context-tiers-v1`).
 *
 * Pure in-memory WS bridge + unit tests (no PG required).
 */
import assert from 'node:assert/strict'
import * as http from 'node:http'
import { describe, test } from 'node:test'
import { ModelAuthorityConsumer, buildContainerAttestFrame } from '@openclaude/gateway'
import {
  CODEX_ASTRA_400K_ID,
  CODEX_CONTEXT_TIER_CAPABILITY,
  CODEX_PERSISTENT_CAPABILITY,
  CODEX_SPEED_TIERS_CAPABILITY,
  MODEL_AUTHORITY_FIELD,
  getUserError,
  isDisplayableServerMessage,
  normalizeTurnErrorCode,
  turnErrorSemantics,
  verifyAuthority,
} from '@openclaude/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import { signAccess } from '../auth/jwt.js'
import {
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
  ModelCatalogSnapshot,
} from '../billing/modelCatalog.js'
import type { Logger } from '../logging/logger.js'
import { AuthorityKeyCensus } from '../ws/authorityKeyCensus.js'
import { AuthoritySigner } from '../ws/authoritySigner.js'
import { resolveAuthorityExecOrReject } from '../ws/bridge/connectionAuthority.js'
import type { BridgeConnectionCtx } from '../ws/bridge/types.js'
import {
  BRIDGE_WS_PATH,
  CONTAINER_ATTEST_FRAME_TYPE,
  type UserChatBridgeHandler,
  createUserChatBridge,
} from '../ws/userChatBridge.js'

const JWT_SECRET = 'z'.repeat(32)
const UID = 9347
const CONTAINER_ID = 1347

interface CapturedLog {
  readonly level: 'info' | 'warn' | 'error'
  readonly msg: string
  readonly fields?: Record<string, unknown>
}

function makeCaptureLogger(out: CapturedLog[]): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info(msg, fields) {
      out.push({ level: 'info', msg, fields })
    },
    warn(msg, fields) {
      out.push({ level: 'warn', msg, fields })
    },
    error(msg, fields) {
      out.push({ level: 'error', msg, fields })
    },
    child() {
      return logger
    },
  }
  return logger
}

function makeCodexEntry(
  over: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, 'entryId' | 'modelId'>,
): ModelCatalogEntry {
  return {
    engine: 'codex',
    providerId: 'codex',
    upstreamModelId: null,
    contextWindow: 272_000,
    capabilityProfile: {
      supportsVision: true,
      reasoning: {
        supported: ['low', 'medium', 'high', 'xhigh', 'max'],
        codexModelDefault: 'xhigh',
      },
      ccb: { capabilityZero: false, supportsThinking: false },
    },
    capabilitySchemaVersion: 1,
    state: 'active',
    lockVersion: 1,
    placement: 'local',
    ...over,
  }
}

function makePricing(modelId: string, displayName: string): ModelCatalogPricing {
  return {
    modelId,
    displayName,
    inputPerMtok: 100n,
    outputPerMtok: 200n,
    cacheReadPerMtok: 10n,
    cacheWritePerMtok: 20n,
    multiplier: '1.000',
    visibility: 'public',
    sortOrder: 10,
    defaultEffort: 'xhigh',
  }
}

function buildTestSnapshot(): ModelCatalogSnapshot {
  const entries: ModelCatalogEntry[] = [
    makeCodexEntry({
      entryId: 1,
      modelId: 'gpt-6.3-astra',
      upstreamModelId: null,
      contextWindow: 272_000,
    }),
    makeCodexEntry({
      entryId: 2,
      modelId: CODEX_ASTRA_400K_ID,
      upstreamModelId: 'gpt-6.3-astra',
      contextWindow: 400_000,
    }),
    makeCodexEntry({
      entryId: 3,
      modelId: 'gpt-6.3-astra-1m',
      upstreamModelId: 'gpt-6.3-astra',
      contextWindow: 1_000_000,
    }),
    makeCodexEntry({
      entryId: 4,
      modelId: 'gpt-6.4-astra',
      upstreamModelId: null,
      contextWindow: 272_000,
    }),
    makeCodexEntry({
      entryId: 5,
      modelId: 'gpt-6.4-astra-400k',
      upstreamModelId: 'gpt-6.4-astra',
      contextWindow: 400_000,
    }),
    makeCodexEntry({
      entryId: 6,
      modelId: 'gpt-6.4-astra-400k-remote',
      upstreamModelId: 'gpt-6.4-astra',
      contextWindow: 400_000,
      placement: 'remote_pool',
    }),
  ]
  const pricing = new Map<string, ModelCatalogPricing>([
    ['gpt-6.3-astra', makePricing('gpt-6.3-astra', 'GPT-6.3-Astra')],
    [CODEX_ASTRA_400K_ID, makePricing(CODEX_ASTRA_400K_ID, 'GPT-6.3-Astra 400K')],
    ['gpt-6.3-astra-1m', makePricing('gpt-6.3-astra-1m', 'GPT-6.3-Astra')],
    ['gpt-6.4-astra', makePricing('gpt-6.4-astra', 'GPT-6.4-Astra')],
    ['gpt-6.4-astra-400k', makePricing('gpt-6.4-astra-400k', 'GPT-6.4-Astra 400K')],
    ['gpt-6.4-astra-400k-remote', makePricing('gpt-6.4-astra-400k-remote', 'GPT-6.4-Astra 400K')],
  ])
  return new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing,
    securityEpoch: 21n,
  })
}

function makeFakeCatalog(snapshot: ModelCatalogSnapshot): ModelCatalogCache {
  return {
    peek: () => snapshot,
    current: () => snapshot,
    assertFresh: async () => snapshot,
  } as unknown as ModelCatalogCache
}

interface GuardRig {
  gateway: http.Server
  bridge: UserChatBridgeHandler
  port: number
  containerWss: WebSocketServer
  containerSeen: string[]
  signer: AuthoritySigner
  logs: CapturedLog[]
  handshakes: () => number
  acquireCalls: () => number
}

async function startGuardRig(opts: {
  authorityOn: boolean
  persistentEnabled?: boolean
  attestMode: 'old-container' | 'new-container' | 'no-attest'
}): Promise<GuardRig> {
  const containerSeen: string[] = []
  const logs: CapturedLog[] = []
  const logger = makeCaptureLogger(logs)
  const signer = AuthoritySigner.createEphemeral()
  const snapshot = buildTestSnapshot()
  let acquireCount = 0
  let handshakes = 0

  const containerWss = new WebSocketServer({ port: 0 })
  await new Promise<void>((resolve) => containerWss.once('listening', resolve))
  const containerPort = (containerWss.address() as { port: number }).port

  containerWss.on('connection', (ws) => {
    ws.on('message', (data) => {
      containerSeen.push(data.toString())
    })
    // pong confirms the bridge has received all preceding frames on this connection.
    const confirm = () => {
      ws.once('pong', () => { handshakes++ })
      ws.ping()
    }
    if (opts.attestMode === 'no-attest') return confirm()
    if (opts.authorityOn) {
      const consumer = new ModelAuthorityConsumer({
        keyring: signer.publicKeyring(),
        containerId: CONTAINER_ID,
        uid: UID,
        required: true,
      })
      const frame = buildContainerAttestFrame(consumer, consumer.newConnection(), CONTAINER_ID)
      frame.capabilities = [
        ...frame.capabilities.filter((cap) => cap !== CODEX_PERSISTENT_CAPABILITY),
        ...(opts.attestMode === 'new-container' ? [CODEX_PERSISTENT_CAPABILITY] : []),
        CODEX_SPEED_TIERS_CAPABILITY,
        ...(opts.attestMode === 'new-container' ? [CODEX_CONTEXT_TIER_CAPABILITY] : []),
      ]
      ws.send(JSON.stringify(frame))
    } else {
      ws.send(
        JSON.stringify({
          type: CONTAINER_ATTEST_FRAME_TYPE,
          capabilities: [
            CODEX_SPEED_TIERS_CAPABILITY,
            ...(opts.attestMode === 'new-container' ? [CODEX_CONTEXT_TIER_CAPABILITY] : []),
          ],
        }),
      )
      confirm()
    }
  })

  const bridge = createUserChatBridge({
    jwtSecret: JWT_SECRET,
    codexPersistentEnabled: opts.persistentEnabled,
    logger,
    createCodexRoute: async () => {
      acquireCount += 1
      return {
        kind: 'api_relay',
        engine: 'codex',
        token: 'tok-guard-test',
        baseUrl: 'http://127.0.0.1:18894/codex',
        modelProvider: 'openai',
        groupId: 'grp-guard-test',
        credentialId: 'cred-guard-test',
      }
    },
    resolveContainerEndpoint: async () => ({
      host: '127.0.0.1',
      port: containerPort,
      containerId: CONTAINER_ID,
      runtimeRelease:
        opts.attestMode === 'old-container' ? 'rel-98b48cafed82' : 'rel-new-context-tier',
    }),
    ...(opts.authorityOn
      ? {
          modelAuthority: {
            catalog: makeFakeCatalog(snapshot),
            signer,
            census: new AuthorityKeyCensus(),
            readSecurityEpoch: async () => snapshot.securityEpoch,
          },
        }
      : {}),
  })

  const gateway = http.createServer((_req, res) => {
    res.statusCode = 404
    res.end()
  })
  gateway.on('upgrade', (req, socket, head) => {
    if ((req.url ?? '').startsWith(BRIDGE_WS_PATH)) {
      bridge.handleUpgrade(req, socket, head)
    } else {
      socket.destroy()
    }
  })
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  const port = (gateway.address() as { port: number }).port

  return {
    gateway,
    bridge,
    port,
    containerWss,
    containerSeen,
    signer,
    logs,
    handshakes: () => handshakes,
    acquireCalls: () => acquireCount,
  }
}

async function stopGuardRig(rig: GuardRig): Promise<void> {
  await rig.bridge.shutdown()
  await new Promise<void>((resolve) => rig.gateway.close(() => resolve()))
  for (const client of rig.containerWss.clients) client.terminate()
  await new Promise<void>((resolve) => rig.containerWss.close(() => resolve()))
}

async function openClient(port: number): Promise<WebSocket> {
  const { token } = await signAccess({ sub: String(UID), role: 'user' }, JWT_SECRET)
  const ws = new WebSocket(`ws://127.0.0.1:${port}${BRIDGE_WS_PATH}`, ['bearer', token])
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

function makeFrameCollector(ws: WebSocket) {
  const queue: Array<Record<string, unknown>> = []
  const waiters: Array<(frame: Record<string, unknown>) => void> = []
  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString()) as Record<string, unknown>
    if (typeof parsed.type === 'string' && parsed.type.startsWith('sys.')) return
    const waiter = waiters.shift()
    if (waiter) waiter(parsed)
    else queue.push(parsed)
  })
  return {
    async next(timeoutMs = 3000): Promise<Record<string, unknown>> {
      const queued = queue.shift()
      if (queued) return queued
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timeout waiting for client frame')),
          timeoutMs,
        )
        waiters.push((frame) => {
          clearTimeout(timer)
          resolve(frame)
        })
      })
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('waitFor timeout')
}

function inboundFrame(model: string, clientMessageId: string): string {
  return JSON.stringify({
    type: 'inbound.message',
    channel: 'webchat',
    peer: { id: 'sess-1347', kind: 'dm' },
    clientMessageId,
    model,
    content: { text: 'hello' },
  })
}

function assertContainerOutdatedFrame(
  frame: Record<string, unknown>,
  expected: { modelLabel: string; baseLabel: string; clientMessageId: string },
): void {
  assert.equal(frame.type, 'error')
  assert.equal(frame.code, 'CONTAINER_OUTDATED')
  assert.equal(normalizeTurnErrorCode(frame.code), 'container_outdated')
  assert.deepEqual(frame.peer, { id: 'sess-1347', kind: 'dm' })
  assert.equal(frame.clientMessageId, expected.clientMessageId)

  const semantics = turnErrorSemantics(normalizeTurnErrorCode(frame.code))
  assert.equal(semantics.retryable, false)
  assert.equal(semantics.cta, 'refresh')
  assert.equal(semantics.allowPublicServerMessage, true)

  const message = frame.message
  assert.equal(typeof message, 'string')
  assert.equal(isDisplayableServerMessage(message), true)
  assert.equal(
    message,
    `当前运行环境尚未升级，暂不支持 ${expected.modelLabel}；请先切换至 ${expected.baseLabel}，或等其他运行中的会话结束自动升级后再试。`,
  )

  const userError = frame.userError as Record<string, unknown> | undefined
  assert.ok(userError, 'withUserError envelope must be attached')
  assert.equal(userError.code, 'container_outdated')
  assert.equal(userError.retryable, false)
  assert.deepEqual(getUserError(frame.code).code, 'container_outdated')
}

describe('OCV5-1347 — Codex context-tier runtime capability guard (authorityOn)', () => {
  test('old container without codex-context-tiers-v1 rejects gpt-6.3-astra-400k fail-fast and never forwards', async () => {
    const rig = await startGuardRig({ authorityOn: true, attestMode: 'old-container' })
    try {
      const ws = await openClient(rig.port)
      const frames = makeFrameCollector(ws)
      ws.send(inboundFrame(CODEX_ASTRA_400K_ID, 'cm-old-400k'))

      const err = await frames.next()
      assertContainerOutdatedFrame(err, {
        modelLabel: 'GPT-6.3-Astra 400K',
        baseLabel: 'GPT-6.3-Astra',
        clientMessageId: 'cm-old-400k',
      })

      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(
        rig.containerSeen.some((s) => s.includes('inbound.message')),
        false,
      )
      assert.equal(
        rig.acquireCalls(),
        0,
        'must not acquire Codex account slot when rejected fail-fast',
      )
      const warn = rig.logs.find(
        (l) =>
          l.level === 'warn' &&
          l.msg === 'user-chat-bridge: container missing codex context-tier capability',
      )
      assert.ok(warn, 'expected structured warn log')
      assert.equal(warn.fields?.model, CODEX_ASTRA_400K_ID)
      assert.equal(warn.fields?.upstreamModelId, 'gpt-6.3-astra')
      assert.equal(warn.fields?.requiredCapability, CODEX_CONTEXT_TIER_CAPABILITY)
      assert.equal(warn.fields?.containerId, CONTAINER_ID)
      ws.close()
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('new container advertising codex-context-tiers-v1 allows gpt-6.3-astra-400k and forwards signed frame', async () => {
    const rig = await startGuardRig({ authorityOn: true, attestMode: 'new-container' })
    try {
      const ws = await openClient(rig.port)
      ws.send(inboundFrame(CODEX_ASTRA_400K_ID, 'cm-new-400k'))

      await waitFor(() => rig.containerSeen.some((s) => s.includes('cm-new-400k')))
      const forwarded = JSON.parse(
        rig.containerSeen.find((s) => s.includes('cm-new-400k'))!,
      ) as Record<string, unknown>
      const bundle = forwarded[MODEL_AUTHORITY_FIELD] as { authority: string }
      assert.ok(bundle?.authority)
      const verified = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now())
      assert.equal(verified.canonicalModel, CODEX_ASTRA_400K_ID)
      assert.equal(rig.acquireCalls(), 1)
      ws.close()
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('old container still allows base gpt-6.3-astra and legacy gpt-6.3-astra-1m with zero regression', async () => {
    const rig = await startGuardRig({ authorityOn: true, attestMode: 'old-container' })
    try {
      for (const [model, cmid] of [
        ['gpt-6.3-astra', 'cm-base-ok'],
        ['gpt-6.3-astra-1m', 'cm-legacy-1m-ok'],
      ] as const) {
        const ws = await openClient(rig.port)
        ws.send(inboundFrame(model, cmid))
        await waitFor(() => rig.containerSeen.some((s) => s.includes(cmid)))
        const forwarded = JSON.parse(rig.containerSeen.find((s) => s.includes(cmid))!) as Record<
          string,
          unknown
        >
        const bundle = forwarded[MODEL_AUTHORITY_FIELD] as { authority: string }
        const verified = verifyAuthority(bundle.authority, rig.signer.publicKeyring(), Date.now())
        assert.equal(verified.canonicalModel, model)
        ws.close()
      }
      assert.equal(rig.acquireCalls(), 2)
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('old container rejects future local Codex catalog alias (gpt-6.4-astra-400k -> gpt-6.4-astra) fail-fast; new container allows it', async () => {
    const oldRig = await startGuardRig({ authorityOn: true, attestMode: 'old-container' })
    try {
      const ws = await openClient(oldRig.port)
      const frames = makeFrameCollector(ws)
      ws.send(inboundFrame('gpt-6.4-astra-400k', 'cm-future-old'))

      const err = await frames.next()
      assertContainerOutdatedFrame(err, {
        modelLabel: 'GPT-6.4-Astra 400K',
        baseLabel: 'GPT-6.4-Astra',
        clientMessageId: 'cm-future-old',
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(
        oldRig.containerSeen.some((s) => s.includes('inbound.message')),
        false,
      )
      assert.equal(oldRig.acquireCalls(), 0)
      ws.close()
    } finally {
      await stopGuardRig(oldRig)
    }

    const newRig = await startGuardRig({ authorityOn: true, attestMode: 'new-container' })
    try {
      const ws = await openClient(newRig.port)
      ws.send(inboundFrame('gpt-6.4-astra-400k', 'cm-future-new'))
      await waitFor(() => newRig.containerSeen.some((s) => s.includes('cm-future-new')))
      const forwarded = JSON.parse(
        newRig.containerSeen.find((s) => s.includes('cm-future-new'))!,
      ) as Record<string, unknown>
      const bundle = forwarded[MODEL_AUTHORITY_FIELD] as { authority: string }
      const verified = verifyAuthority(bundle.authority, newRig.signer.publicKeyring(), Date.now())
      assert.equal(verified.canonicalModel, 'gpt-6.4-astra-400k')
      ws.close()
    } finally {
      await stopGuardRig(newRig)
    }
  })

  test('remote_pool Codex alias is exempt from local container runtime context-tier guard', async () => {
    const snapshot = buildTestSnapshot()
    const sent: string[] = []
    const ctx = {
      uid: BigInt(UID),
      userRole: 'user',
      cleaned: false,
      containerId: CONTAINER_ID,
      containerHasCodexContextTiers: false,
      codexContextTierAttestSeen: true,
      userWs: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(s) },
      endpoint: {},
      bridgeLog: null,
      modelCheckerHandle: null,
      authorityDeps: { catalog: makeFakeCatalog(snapshot) },
      shared: { deps: {} },
    } as unknown as BridgeConnectionCtx

    const exec = await resolveAuthorityExecOrReject(ctx, {
      model: 'gpt-6.4-astra-400k-remote',
      classifiedCodex: true,
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
      log: null,
    })
    assert.ok(exec, 'remote_pool alias must not be blocked by local container capability guard')
    assert.equal(exec.placement, 'remote_pool')
    assert.equal(exec.canonicalModel, 'gpt-6.4-astra-400k-remote')
    assert.equal(sent.length, 0)
  })
})

describe('OCV5-1347 — Codex context-tier runtime capability guard (legacy !authorityOn laneCodex)', () => {
  test('attested old container without codex-context-tiers-v1 rejects gpt-6.3-astra-400k fail-fast', async () => {
    const rig = await startGuardRig({ authorityOn: false, attestMode: 'old-container' })
    try {
      const ws = await openClient(rig.port)
      const frames = makeFrameCollector(ws)
      await waitFor(() => rig.handshakes() === 1)
      ws.send(inboundFrame(CODEX_ASTRA_400K_ID, 'cm-legacy-old-400k'))

      const err = await frames.next()
      assertContainerOutdatedFrame(err, {
        modelLabel: 'GPT-6.3-Astra 400K',
        baseLabel: 'GPT-6.3-Astra',
        clientMessageId: 'cm-legacy-old-400k',
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(
        rig.containerSeen.some((s) => s.includes('inbound.message')),
        false,
      )
      assert.equal(rig.acquireCalls(), 0)
      const warn = rig.logs.find(
        (l) =>
          l.level === 'warn' &&
          l.msg ===
            'user-chat-bridge: container missing codex context-tier capability (legacy lane)',
      )
      assert.ok(warn, 'expected structured warn log on legacy lane')
      assert.equal(warn.fields?.model, CODEX_ASTRA_400K_ID)
      assert.equal(warn.fields?.requiredCapability, CODEX_CONTEXT_TIER_CAPABILITY)
      ws.close()
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('attested new container with codex-context-tiers-v1 allows gpt-6.3-astra-400k', async () => {
    const rig = await startGuardRig({ authorityOn: false, attestMode: 'new-container' })
    try {
      const ws = await openClient(rig.port)
      await waitFor(() => rig.handshakes() === 1)
      ws.send(inboundFrame(CODEX_ASTRA_400K_ID, 'cm-legacy-new-400k'))
      await waitFor(() => rig.containerSeen.some((s) => s.includes('cm-legacy-new-400k')))
      assert.equal(rig.acquireCalls(), 1)
      ws.close()
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('unattested legacy mock container (no container_attest frame) stays compatible', async () => {
    const rig = await startGuardRig({ authorityOn: false, attestMode: 'no-attest' })
    try {
      const ws = await openClient(rig.port)
      await waitFor(() => rig.handshakes() === 1)
      ws.send(inboundFrame(CODEX_ASTRA_400K_ID, 'cm-legacy-no-attest'))
      await waitFor(() => rig.containerSeen.some((s) => s.includes('cm-legacy-no-attest')))
      assert.equal(rig.acquireCalls(), 1)
      ws.close()
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('attested old container still allows base gpt-6.3-astra and legacy gpt-6.3-astra-1m', async () => {
    const rig = await startGuardRig({ authorityOn: false, attestMode: 'old-container' })
    try {
      for (const [model, cmid] of [
        ['gpt-6.3-astra', 'cm-legacy-base-ok'],
        ['gpt-6.3-astra-1m', 'cm-legacy-1m-pass'],
      ] as const) {
        const before = rig.handshakes()
        const ws = await openClient(rig.port)
        await waitFor(() => rig.handshakes() > before)
        ws.send(inboundFrame(model, cmid))
        await waitFor(() => rig.containerSeen.some((s) => s.includes(cmid)))
        ws.close()
      }
      assert.equal(rig.acquireCalls(), 2)
    } finally {
      await stopGuardRig(rig)
    }
  })
})

describe('OCV5-1368 / OCV5-1396 — one-turn Persistent admission without limits', () => {
  const limits = { minutes: 37, tokens: 284_000 }
  const frame = {
    ...JSON.parse(inboundFrame('gpt-6.3-astra', 'cm-persistent')),
    effortLevel: 'persistent', collabMode: 'solo',
  }

  test('unsupported deployment, old gateway, invalid persistentLimits and incompatible modes fail before acquiring a route', async () => {
    for (const persistentEnabled of [false, true]) {
      const rig = await startGuardRig({ authorityOn: true, persistentEnabled, attestMode: persistentEnabled ? 'old-container' : 'new-container' })
      try {
        const ws = await openClient(rig.port)
        const frames = makeFrameCollector(ws)
        ws.send(JSON.stringify(frame))
        const error = await frames.next()
        assert.equal(error.code, persistentEnabled ? 'CONTAINER_OUTDATED' : 'INVALID_REQUEST')
        assert.equal(error.retryable, false)
        assert.equal(rig.acquireCalls(), 0)
        assert.ok(!rig.containerSeen.some((s) => s.includes('cm-persistent')))
        ws.close()
      } finally {
        await stopGuardRig(rig)
      }
    }
    const rig = await startGuardRig({ authorityOn: true, persistentEnabled: true, attestMode: 'new-container' })
    try {
      const ws = await openClient(rig.port)
      const frames = makeFrameCollector(ws)
      ws.send(Buffer.from(JSON.stringify(frame)), { binary: true })
      assert.equal((await frames.next()).code, 'INVALID_REQUEST')
      for (const invalid of [
        { persistentLimits: null }, { persistentLimits: { ...limits, minutes: 0 } },
        { effortLevel: 'max', persistentLimits: limits }, { model: 'gpt-6.2-sol' }, { model: 'gpt-6.3-astra-remote' },
        { collabMode: 'advisor' }, { conversationMode: 'plan' }, { serviceTier: 'fast' },
        { content: { text: 'replay', recovery: { automatic: true } } },
      ]) {
        ws.send(JSON.stringify({ ...frame, ...invalid }))
        const errFrame = await frames.next()
        assert.equal(errFrame.code, 'INVALID_REQUEST', JSON.stringify(invalid))
        assert.ok(!String(errFrame.message ?? '').includes('预算'), String(errFrame.message))
      }
      assert.equal(rig.acquireCalls(), 0)
      assert.ok(!rig.containerSeen.some((s) => s.includes('cm-persistent')))
      ws.close()
    } finally {
      await stopGuardRig(rig)
    }
  })

  test('eligible local Astra variants pass without limits and strip valid legacy persistentLimits', async () => {
    const rig = await startGuardRig({ authorityOn: true, persistentEnabled: true, attestMode: 'new-container' })
    try {
      for (const [model, collabMode, extra] of [
        ['gpt-6.3-astra', 'solo', {}],
        [CODEX_ASTRA_400K_ID, 'team', {}],
        ['gpt-6.3-astra-1m', 'swarm', { persistentLimits: limits }],
      ] as const) {
        const ws = await openClient(rig.port)
        const clientMessageId = `cm-persistent-${collabMode}`
        ws.send(JSON.stringify({ ...frame, ...extra, model, clientMessageId, collabMode }))
        await waitFor(() => rig.containerSeen.some((s) => s.includes(clientMessageId)))
        const forwarded = JSON.parse(rig.containerSeen.find((s) => s.includes(clientMessageId))!)
        const verified = verifyAuthority(forwarded[MODEL_AUTHORITY_FIELD].authority, rig.signer.publicKeyring(), Date.now())
        assert.equal(verified.canonicalModel, model)
        assert.equal(forwarded.effortLevel, 'persistent')
        assert.equal(forwarded.persistentLimits, undefined)
        assert.equal(forwarded.serviceTier, undefined)
        ws.close()
      }
      assert.equal(rig.acquireCalls(), 3)
    } finally {
      await stopGuardRig(rig)
    }
  })
})
