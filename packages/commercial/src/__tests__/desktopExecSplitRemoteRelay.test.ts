import assert from 'node:assert/strict'
import './helpers/selfhostRemoteModels.js'
import { configRegistry } from '../configRegistry/index.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import {
  type IncomingMessage,
  type ServerResponse,
  createServer as createHttpServer,
} from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import type { RemoteLaneRuntimePort } from '@openclaude/gateway/cc5-container-runtime'
import { desktopSyntheticDockerId, selectMasterCc5Backend } from '../agent-sandbox/cc5Runtime.js'
import { hashSecret } from '../auth/containerIdentity.js'
import type { DesktopIdentityRepo } from '../auth/desktopIdentity.js'
import {
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
  ModelCatalogSnapshot,
  PLATFORM_AUX_MODEL_IDS,
} from '../billing/modelCatalog.js'
import { ensureDesktopOriginCert, issueDeviceCertificate } from '../desktop/deviceCa.js'
import { resetDesktopFlagCache, setDesktopSettingsLoader } from '../desktop/flags.js'
import { makeDesktopRemoteRelayHandlers } from '../http/desktopRemoteRelayProxy.js'
import { type DesktopTlsHandlers, startDesktopTlsListener } from '../http/desktopTlsListener.js'
import type { CommercialHttpDeps } from '../http/handlers.js'
import { serveListPublicModels } from '../http/routes/publicCatalogRoutes.js'
import { resolveAuthorityExecOrReject } from '../ws/bridge/connectionAuthority.js'
import type { BridgeConnectionCtx } from '../ws/bridge/types.js'
import {
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL,
  DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE,
} from '../ws/containerTransportKind.js'
import { createMemoryDesktopTunnelOwnerStore } from '../ws/desktopTunnelOwnerStore.js'
import { resetDesktopTunnelRegistryForTest } from '../ws/desktopTunnelRegistry.js'

// These transport fixtures intentionally offer both local and remote Claude.
configRegistry.applyDbSnapshot(new Map([
  ['local_cc_disabled', { value: false, updatedBy: null, updatedAt: new Date(0).toISOString() }],
]), 1n)

function makeEntry(
  over: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, 'entryId' | 'modelId'>,
): ModelCatalogEntry {
  return {
    engine: 'ccb',
    providerId: 'anthropic',
    upstreamModelId: null,
    contextWindow: 1_000_000,
    capabilityProfile: {
      supportsVision: true,
      reasoning: { supported: ['low', 'medium', 'high'], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: 'active',
    lockVersion: 1,
    placement: 'local',
    ...over,
  }
}

function makePricing(
  modelId: string,
  over: Partial<ModelCatalogPricing> = {},
): ModelCatalogPricing {
  return {
    modelId,
    displayName: modelId,
    inputPerMtok: 100n,
    outputPerMtok: 200n,
    cacheReadPerMtok: 10n,
    cacheWritePerMtok: 20n,
    multiplier: '1.000',
    visibility: 'public',
    sortOrder: 10,
    defaultEffort: 'high',
    ...over,
  }
}

function createCatalogSnapshot(): ModelCatalogSnapshot {
  const auxEntries: ModelCatalogEntry[] = []
  const auxPricing: Array<[string, ModelCatalogPricing]> = []
  let nextAuxId = 100
  for (const auxId of PLATFORM_AUX_MODEL_IDS) {
    auxEntries.push(
      makeEntry({
        entryId: nextAuxId++,
        modelId: auxId,
        engine: 'ccb',
        providerId: 'anthropic',
        placement: 'local',
      }),
    )
    auxPricing.push([auxId, makePricing(auxId, { visibility: 'admin', sortOrder: 999 })])
  }
  return new ModelCatalogSnapshot({
    entries: [
      makeEntry({
        entryId: 1,
        modelId: 'claude-opus-5-5-remote',
        engine: 'ccb',
        providerId: 'anthropic',
        placement: 'remote_pool',
      }),
      makeEntry({
        entryId: 2,
        modelId: 'gpt-6.2-sol-remote',
        engine: 'codex',
        providerId: 'codex',
        placement: 'remote_pool',
      }),
      makeEntry({
        entryId: 3,
        modelId: 'antigravity-gemini-4-neon-remote',
        engine: 'antigravity',
        providerId: 'antigravity',
        placement: 'remote_pool',
      }),
      makeEntry({
        entryId: 4,
        modelId: 'claude-sonnet-4-5',
        engine: 'ccb',
        providerId: 'anthropic',
        placement: 'local',
      }),
      makeEntry({
        entryId: 5,
        modelId: 'gpt-6.2-sol',
        engine: 'codex',
        providerId: 'codex',
        placement: 'local',
      }),
      makeEntry({
        entryId: 6,
        modelId: 'antigravity-gemini-4-neon',
        engine: 'antigravity',
        providerId: 'antigravity',
        placement: 'local',
      }),
      makeEntry({
        entryId: 7,
        modelId: 'cursor-composer-1',
        engine: 'cursor',
        providerId: 'cursor',
        placement: 'local',
      }),
      ...auxEntries,
    ],
    aliases: new Map(),
    pricing: new Map([
      ['claude-opus-5-5-remote', makePricing('claude-opus-5-5-remote', { sortOrder: 10 })],
      ['gpt-6.2-sol-remote', makePricing('gpt-6.2-sol-remote', { sortOrder: 20 })],
      [
        'antigravity-gemini-4-neon-remote',
        makePricing('antigravity-gemini-4-neon-remote', { sortOrder: 30 }),
      ],
      ['claude-sonnet-4-5', makePricing('claude-sonnet-4-5', { sortOrder: 40 })],
      ['gpt-6.2-sol', makePricing('gpt-6.2-sol', { sortOrder: 50 })],
      ['antigravity-gemini-4-neon', makePricing('antigravity-gemini-4-neon', { sortOrder: 60 })],
      ['cursor-composer-1', makePricing('cursor-composer-1', { sortOrder: 70 })],
      ...auxPricing,
    ]),
    securityEpoch: 7n,
  })
}

function createBridgeCtx(snapshot: ModelCatalogSnapshot, desktop: boolean) {
  const sentFrames: Array<Record<string, unknown>> = []
  const catalog = {
    peek: () => snapshot,
    current: () => snapshot,
    assertFresh: async () => snapshot,
  } as unknown as ModelCatalogCache
  const ctx = {
    uid: 42n,
    userRole: 'user',
    cleaned: false,
    userWs: {
      readyState: 1,
      send(payload: string) {
        sentFrames.push(JSON.parse(payload) as Record<string, unknown>)
      },
    },
    endpoint: desktop ? { desktop: { containerId: 501 } } : {},
    bridgeLog: null,
    modelCheckerHandle: null,
    authorityDeps: { catalog },
    shared: { deps: {} },
  } as unknown as BridgeConnectionCtx
  return { ctx, sentFrames }
}

describe('desktop execution environment model admission', () => {
  test('desktop allows remote_pool models across ccb, codex, and antigravity', async () => {
    const snapshot = createCatalogSnapshot()
    const { ctx, sentFrames } = createBridgeCtx(snapshot, true)

    const ccb = await resolveAuthorityExecOrReject(ctx, {
      model: 'claude-opus-5-5-remote',
      classifiedCodex: false,
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
      log: null,
    })
    assert.ok(ccb)
    assert.equal(ccb.engine, 'ccb')
    assert.equal(ccb.placement, 'remote_pool')

    const codex = await resolveAuthorityExecOrReject(ctx, {
      model: 'gpt-6.2-sol-remote',
      classifiedCodex: true,
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
      log: null,
    })
    assert.ok(codex)
    assert.equal(codex.engine, 'codex')
    assert.equal(codex.placement, 'remote_pool')

    const agy = await resolveAuthorityExecOrReject(ctx, {
      model: 'antigravity-gemini-4-neon-remote',
      classifiedCodex: true,
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
      log: null,
    })
    assert.ok(agy)
    assert.equal(agy.engine, 'antigravity')
    assert.equal(agy.placement, 'remote_pool')
    assert.equal(sentFrames.length, 0)
  })

  test('desktop rejects all non-remote_pool models with DESKTOP_REQUIRES_REMOTE_POOL_MODEL', async () => {
    const snapshot = createCatalogSnapshot()
    const cases = [
      { model: 'claude-sonnet-4-5', classifiedCodex: false },
      { model: 'gpt-6.2-sol', classifiedCodex: true },
      { model: 'antigravity-gemini-4-neon', classifiedCodex: true },
      { model: 'cursor-composer-1', classifiedCodex: true },
    ]
    for (const c of cases) {
      const { ctx, sentFrames } = createBridgeCtx(snapshot, true)
      const rejectedCodes: string[] = []
      const res = await resolveAuthorityExecOrReject(ctx, {
        model: c.model,
        classifiedCodex: c.classifiedCodex,
        allowRemotePlacement: true,
        classifiedRemoteNative: false,
        log: null,
        onReject: (code) => rejectedCodes.push(code),
      })
      assert.equal(res, null, `desktop must reject local model ${c.model}`)
      assert.deepEqual(rejectedCodes, [DESKTOP_REQUIRES_REMOTE_POOL_MODEL])
      assert.equal(sentFrames.length, 1)
      const errFrame = sentFrames[0]!
      assert.equal(errFrame.code, DESKTOP_REQUIRES_REMOTE_POOL_MODEL)
      assert.equal(errFrame.message, DESKTOP_REQUIRES_REMOTE_POOL_MODEL_MESSAGE)
    }
  })

  test('cloud container allows both local and remote_pool models', async () => {
    const snapshot = createCatalogSnapshot()
    const { ctx, sentFrames } = createBridgeCtx(snapshot, false)

    const localCcb = await resolveAuthorityExecOrReject(ctx, {
      model: 'claude-sonnet-4-5',
      classifiedCodex: false,
      allowRemotePlacement: true,
      classifiedRemoteNative: false,
      log: null,
    })
    assert.ok(localCcb)
    assert.equal(localCcb.placement, 'local')

    const localCodex = await resolveAuthorityExecOrReject(ctx, {
      model: 'gpt-6.2-sol',
      classifiedCodex: true,
      allowRemotePlacement: false,
      classifiedRemoteNative: false,
      log: null,
    })
    assert.ok(localCodex)
    assert.equal(localCodex.placement, 'local')

    const remoteAgy = await resolveAuthorityExecOrReject(ctx, {
      model: 'antigravity-gemini-4-neon-remote',
      classifiedCodex: true,
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
      log: null,
    })
    assert.ok(remoteAgy)
    assert.equal(remoteAgy.placement, 'remote_pool')
    assert.equal(sentFrames.length, 0)
  })

  test('selectMasterCc5Backend lazily prepares, binds, and activates desktop container when needed', async () => {
    const events: string[] = []
    let activated = false
    const expectedDockerId = desktopSyntheticDockerId(501)
    const sessionKey = 'agent:main:webchat:dm:desktop_remote_1'
    const expectedBackend = {
      kind: 'remote-driver-v4' as const,
      version: 4 as const,
      driverId: 'antigravity',
      driverVersion: '4.0.0',
      engineId: 'antigravity',
      authorityEngine: 'antigravity' as const,
      sessionKey,
      operationId: '11111111-2222-4333-8444-555555555555',
      generation: '1',
      profileId: 'default',
      authEpoch: 'epoch-1',
    }

    const runtime = {
      async prepare(input: {
        uid: number
        containerDbId: string
        local: boolean
        publicKeyring: string
      }) {
        events.push(`prepare:${input.uid}:${input.containerDbId}:${input.publicKeyring}`)
        return { mountSource: '/tmp/view', containerDbId: input.containerDbId }
      },
      async bindCreated(_handle: unknown, dockerId: string) {
        assert.equal(dockerId, expectedDockerId)
        events.push('bindCreated')
      },
      async activate(_handle: unknown, dockerId: string) {
        assert.equal(dockerId, expectedDockerId)
        activated = true
        events.push('activate')
      },
      async ensureLane() {
        events.push(`ensureLane:${activated}`)
        if (!activated) throw new Error('REMOTE_LANE_UNAVAILABLE')
        return expectedBackend
      },
    } as unknown as RemoteLaneRuntimePort

    const backend = await selectMasterCc5Backend(
      runtime,
      {
        uid: 42,
        containerId: 501,
        sessionKey,
        canonicalModel: 'antigravity-gemini-4-neon-remote',
        engine: 'antigravity',
        placement: 'remote_pool',
        isDesktop: true,
        publicKeyring: 'k1:pubkeybase64',
      },
      true,
      { OC_SELFHOST_CC5_T1555U_ENABLED: '1', OC_SELFHOST_CC5_T1555U_TEST_UID: '42' },
    )

    assert.deepEqual(backend, expectedBackend)
    assert.deepEqual(events, [
      'ensureLane:false',
      'prepare:42:501:k1:pubkeybase64',
      'bindCreated',
      'activate',
      'ensureLane:true',
    ])
  })
})

describe('GET /api/public/models?execution_env=desktop|cloud', () => {
  function runModelsReq(url: string, snapshot: ModelCatalogSnapshot) {
    let statusCode = 0
    let body = ''
    const req = { url, headers: {} } as IncomingMessage
    const res = {
      get statusCode() {
        return statusCode
      },
      set statusCode(code: number) {
        statusCode = code
      },
      setHeader() {},
      writeHead(code: number) {
        statusCode = code
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
      },
    } as unknown as ServerResponse
    const deps = {
      jwtSecret: 'test-secret-32-bytes-minimum-len!',
      modelCatalog: {
        assertFresh: async () => snapshot,
        assertFreshCached: async () => snapshot,
      },
    } as unknown as CommercialHttpDeps
    return serveListPublicModels(req, res, deps, (ok) =>
      ok('claude-sonnet-4-5')
        ? 'claude-sonnet-4-5'
        : ok('claude-opus-5-5-remote')
          ? 'claude-opus-5-5-remote'
          : null,
    ).then(() => ({ statusCode, json: JSON.parse(body) as Record<string, unknown> }))
  }

  test('execution_env=desktop returns only remote_pool models; cloud and omitted return all models', async () => {
    const snapshot = createCatalogSnapshot()

    const desk = await runModelsReq('/api/public/models?execution_env=desktop', snapshot)
    assert.equal(desk.statusCode, 200)
    const deskIds = (desk.json.models as Array<{ id: string; placement?: string }>).map((m) => m.id)
    assert.deepEqual(deskIds, [
      'claude-opus-5-5-remote',
      'gpt-6.2-sol-remote',
      'antigravity-gemini-4-neon-remote',
    ])
    assert.equal(desk.json.team_leader_model, 'claude-opus-5-5-remote')

    const cloud = await runModelsReq('/api/public/models?execution_env=cloud', snapshot)
    assert.equal(cloud.statusCode, 200)
    const cloudIds = (cloud.json.models as Array<{ id: string }>).map((m) => m.id)
    assert.ok(cloudIds.includes('claude-opus-5-5-remote'))
    assert.ok(cloudIds.includes('gpt-6.2-sol-remote'))
    assert.ok(cloudIds.includes('antigravity-gemini-4-neon-remote'))
    assert.ok(cloudIds.includes('claude-sonnet-4-5'))
    assert.ok(cloudIds.includes('gpt-6.2-sol'))
    assert.ok(cloudIds.includes('antigravity-gemini-4-neon'))
    assert.equal(cloud.json.team_leader_model, 'claude-sonnet-4-5')

    const omitted = await runModelsReq('/api/public/models', snapshot)
    assert.equal(omitted.statusCode, 200)
    assert.deepEqual(
      (omitted.json.models as Array<{ id: string }>).map((m) => m.id),
      cloudIds,
    )
    assert.equal(omitted.json.team_leader_model, 'claude-sonnet-4-5')
  })
})

function httpsRequestRaw(
  opts: https.RequestOptions,
  body?: string,
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

describe('Master 18445 desktop remote-relay mTLS proxy bridge', () => {
  test('verifies mTLS + ownership (200/403/404), egress 404, JSON proxy, and unbuffered SSE streaming + abort', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oc-desk-relay-'))
    const caDir = path.join(tmpDir, 'ca')
    const baseRoot = path.join(tmpDir, 'cc5')
    const containerHex = randomBytes(12).toString('hex')
    const opOwned = randomUUID()
    const opOther = randomUUID()
    const opMissing = randomUUID()

    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = '1'
    resetDesktopFlagCache()
    setDesktopSettingsLoader(async () => ({ settingsOn: true, killSwitch: false, allowlist: [42] }))
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() })

    let relayServer: ReturnType<typeof createHttpServer> | null = null
    let masterListener: Awaited<ReturnType<typeof startDesktopTlsListener>> = null
    let egressListener: Awaited<ReturnType<typeof startDesktopTlsListener>> = null

    try {
      await mkdir(caDir, { recursive: true })
      const viewDir = path.join(baseRoot, containerHex, 'view')
      const ownedLaneDir = path.join(viewDir, opOwned)
      const otherLaneDir = path.join(baseRoot, opOther)
      await mkdir(ownedLaneDir, { recursive: true })
      await mkdir(otherLaneDir, { recursive: true })

      const ownedBinding = {
        version: 4,
        backendKind: 'remote-driver-v4',
        operationId: opOwned,
        uid: '42',
        containerDbId: '501',
        capability: 'cap-secret-lane-token',
        sessionKey: 'agent:main:webchat:dm:desk_test',
      }
      await writeFile(path.join(ownedLaneDir, 'binding.json'), JSON.stringify(ownedBinding))
      await writeFile(
        path.join(viewDir, 'authority-public.json'),
        JSON.stringify({ version: 1, keyring: 'kid1:ed25519pub' }),
      )
      await writeFile(
        path.join(otherLaneDir, 'binding.json'),
        JSON.stringify({
          version: 4,
          backendKind: 'remote-driver-v4',
          operationId: opOther,
          uid: '99',
          containerDbId: '999',
          capability: 'other-cap',
        }),
      )

      let releaseSecondSseChunk: (() => void) | null = null
      let upstreamStreamClosed = false
      let upstreamSawTransferEncoding: string | undefined
      let upstreamSawContentLength: string | undefined

      relayServer = createHttpServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          upstreamSawTransferEncoding = req.headers['transfer-encoding']
          upstreamSawContentLength = req.headers['content-length']
          const payload = Buffer.concat(chunks).toString('utf8')
          if (req.url === '/admit') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, echoed: JSON.parse(payload) }))
            return
          }
          if (req.url === '/stream') {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
            })
            res.write('event: frame\ndata: {"seq":1,"frame":{"kind":"delta","text":"first"}}\n\n')
            const timer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) {
                res.write('event: heartbeat\ndata: {"seq":1}\n\n')
              }
            }, 30_000)
            timer.unref()
            releaseSecondSseChunk = () => {
              clearTimeout(timer)
              if (!res.destroyed && !res.writableEnded) {
                res.write('event: end\ndata: {"seq":2}\n\n')
                res.end()
              }
            }
            res.on('close', () => {
              clearTimeout(timer)
              upstreamStreamClosed = true
            })
            return
          }
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'UNKNOWN' }))
        })
      })
      await new Promise<void>((resolve, reject) => {
        relayServer!.once('error', reject)
        relayServer!.listen(path.join(ownedLaneDir, 'relay.sock'), () => resolve())
      })

      const origin = await ensureDesktopOriginCert()
      const deviceId = randomUUID()
      const issued = await issueDeviceCertificate(deviceId)
      const deviceCertFp = issued.tlsClientFp
      const rawSecret = randomBytes(32).toString('hex')
      const authHeader = `Bearer oc-v3.501.${rawSecret}`

      const identityRepo: DesktopIdentityRepo = {
        async findActiveDesktopById(id: number) {
          if (id !== 501) return null
          return {
            id: 501,
            user_id: 42,
            secret_hash: hashSecret(rawSecret),
            session_secret_expires_at: new Date(Date.now() + 3_600_000),
            session_secret_generation: 1,
            issued_by_host_uuid: null,
            update_required: false,
            runtime_kind: 'desktop',
            state: 'active',
          }
        },
        async findLiveDeviceByContainerId(containerId: number) {
          if (containerId !== 501) return null
          return {
            id: deviceId,
            user_id: 42,
            container_id: 501,
            tls_client_fp: deviceCertFp,
            revoked_at: null,
          }
        },
      }

      const relayHandlers = makeDesktopRemoteRelayHandlers({ baseRoot })
      const noop = async (_req: IncomingMessage, res: ServerResponse) => {
        res.statusCode = 204
        res.end()
      }
      const baseHandlers: DesktopTlsHandlers = {
        messages: noop,
        serverAuthored: noop,
        turnTape: noop,
        turnLease: noop,
        catalog: noop,
      }

      masterListener = await startDesktopTlsListener({
        role: 'master',
        allowRegister: true,
        bind: '127.0.0.1',
        port: 0,
        identityRepo,
        handlers: {
          ...baseHandlers,
          remoteRelayBinding: relayHandlers.binding,
          remoteRelayRpc: relayHandlers.rpc,
        },
      })
      egressListener = await startDesktopTlsListener({
        role: 'egress',
        allowRegister: false,
        bind: '127.0.0.1',
        port: 0,
        identityRepo,
        handlers: baseHandlers,
      })
      assert.ok(masterListener && egressListener)

      const tlsBase = {
        hostname: '127.0.0.1',
        rejectUnauthorized: true,
        ca: origin.caCertPem,
        cert: issued.certPem,
        key: issued.keyPem,
        minVersion: 'TLSv1.3' as const,
        headers: { authorization: authHeader },
      }

      // 1. Egress 18446 strictly 404 on both binding & RPC paths
      const egressBinding = await httpsRequestRaw({
        ...tlsBase,
        port: egressListener.address.port,
        method: 'GET',
        path: `/internal/v3/remote-relay/lanes/${opOwned}/binding`,
      })
      assert.equal(egressBinding.status, 404)

      const egressRpc = await httpsRequestRaw(
        {
          ...tlsBase,
          port: egressListener.address.port,
          method: 'POST',
          path: `/internal/v3/remote-relay/lanes/${opOwned}/admit`,
        },
        '{}',
      )
      assert.equal(egressRpc.status, 404)

      // 2. Master binding: matching identity -> 200 with binding + public authorityKeyring
      const okBinding = await httpsRequestRaw({
        ...tlsBase,
        port: masterListener.address.port,
        method: 'GET',
        path: `/internal/v3/remote-relay/lanes/${opOwned}/binding`,
      })
      assert.equal(okBinding.status, 200)
      const parsedBinding = JSON.parse(okBinding.body) as {
        ok: boolean
        binding: Record<string, unknown>
        authorityKeyring: { version: number; keyring: string }
      }
      assert.equal(parsedBinding.ok, true)
      assert.equal(parsedBinding.binding.operationId, opOwned)
      assert.equal(parsedBinding.binding.uid, '42')
      assert.deepEqual(parsedBinding.authorityKeyring, {
        version: 1,
        keyring: 'kid1:ed25519pub',
      })

      // 3. Cross-user / cross-container ownership mismatch -> 403
      const forbiddenBinding = await httpsRequestRaw({
        ...tlsBase,
        port: masterListener.address.port,
        method: 'GET',
        path: `/internal/v3/remote-relay/lanes/${opOther}/binding`,
      })
      assert.equal(forbiddenBinding.status, 403)

      const forbiddenRpc = await httpsRequestRaw(
        {
          ...tlsBase,
          port: masterListener.address.port,
          method: 'POST',
          path: `/internal/v3/remote-relay/lanes/${opOther}/admit`,
        },
        '{}',
      )
      assert.equal(forbiddenRpc.status, 403)

      // 4. Missing lane -> 404; invalid UUID / non-allowlisted path -> 404
      const missingBinding = await httpsRequestRaw({
        ...tlsBase,
        port: masterListener.address.port,
        method: 'GET',
        path: `/internal/v3/remote-relay/lanes/${opMissing}/binding`,
      })
      assert.equal(missingBinding.status, 404)

      const badPath = await httpsRequestRaw(
        {
          ...tlsBase,
          port: masterListener.address.port,
          method: 'POST',
          path: `/internal/v3/remote-relay/lanes/${opOwned}/not-allowed`,
        },
        '{}',
      )
      assert.equal(badPath.status, 404)

      // 5. Missing/invalid Bearer token -> 401
      const unauth = await httpsRequestRaw({
        ...tlsBase,
        headers: { authorization: 'Bearer oc-v3.501.bad' },
        port: masterListener.address.port,
        method: 'GET',
        path: `/internal/v3/remote-relay/lanes/${opOwned}/binding`,
      })
      assert.equal(unauth.status, 401)

      // 6. POST /admit JSON proxy -> 200 with explicit content-length and NO transfer-encoding
      const admitBody = JSON.stringify({ operationId: opOwned, turnKey: 't1' })
      const admitRes = await httpsRequestRaw(
        {
          ...tlsBase,
          port: masterListener.address.port,
          method: 'POST',
          path: `/internal/v3/remote-relay/lanes/${opOwned}/admit`,
          headers: {
            authorization: authHeader,
            'content-type': 'application/json',
          },
        },
        admitBody,
      )
      assert.equal(admitRes.status, 200)
      assert.equal(upstreamSawTransferEncoding, undefined)
      assert.equal(upstreamSawContentLength, String(Buffer.byteLength(admitBody)))
      assert.deepEqual(JSON.parse(admitRes.body), {
        ok: true,
        echoed: { operationId: opOwned, turnKey: 't1' },
      })

      // 7. POST /stream unbuffered SSE streaming (chunk 1 arrives BEFORE chunk 2 is emitted)
      await new Promise<void>((resolve, reject) => {
        const req = https.request(
          {
            ...tlsBase,
            port: masterListener!.address.port,
            method: 'POST',
            path: `/internal/v3/remote-relay/lanes/${opOwned}/stream`,
            headers: {
              authorization: authHeader,
              'content-type': 'application/json',
            },
          },
          (res) => {
            assert.equal(res.statusCode, 200)
            assert.match(String(res.headers['content-type'] ?? ''), /text\/event-stream/i)
            let received = ''
            let releasedSecond = false
            res.on('data', (chunk: Buffer) => {
              received += chunk.toString('utf8')
              if (!releasedSecond && received.includes('"text":"first"')) {
                releasedSecond = true
                // Proves SSE is unbuffered: we received chunk 1 while upstream hasn't written chunk 2 yet!
                releaseSecondSseChunk?.()
              }
            })
            res.on('end', () => {
              assert.ok(releasedSecond, 'must receive first SSE event before stream ends')
              assert.match(received, /event: end/)
              resolve()
            })
            res.on('error', reject)
          },
        )
        req.on('error', reject)
        req.end(JSON.stringify({ afterSeq: 0 }))
      })

      // 8. Client disconnect aborts upstream SSE stream on relay.sock
      upstreamStreamClosed = false
      await new Promise<void>((resolve, reject) => {
        const req = https.request(
          {
            ...tlsBase,
            port: masterListener!.address.port,
            method: 'POST',
            path: `/internal/v3/remote-relay/lanes/${opOwned}/stream`,
            headers: {
              authorization: authHeader,
              'content-type': 'application/json',
            },
          },
          (res) => {
            res.once('data', () => {
              req.destroy()
              setTimeout(resolve, 80)
            })
          },
        )
        req.on('error', () => {
          /* expected on destroy */
        })
        req.end(JSON.stringify({ afterSeq: 0 }))
        setTimeout(() => reject(new Error('timed out waiting for SSE abort')), 3_000).unref()
      })
      assert.equal(
        upstreamStreamClosed,
        true,
        'client disconnect must abort upstream relay.sock stream',
      )
    } finally {
      await masterListener?.close()
      await egressListener?.close()
      if (relayServer) {
        await new Promise<void>((r) => relayServer!.close(() => r()))
      }
      if (prevCa === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_DEVICE_CA_DIR')
      else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa
      if (prevFlag === undefined)
        Reflect.deleteProperty(process.env, 'OC_DESKTOP_VIRTUAL_CONTAINER')
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag
      setDesktopSettingsLoader(null)
      resetDesktopFlagCache()
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})
