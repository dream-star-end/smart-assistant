import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveSelfhostLogicalModelPoolTarget } from '../../../account-pool/remotePool/logicalModelBindingsSync.js'
import {
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
  ModelCatalogSnapshot,
} from '../../../billing/modelCatalog.js'
import { PgLogicalModelBindingStore, type PgQueryResult } from '../../../db/threeLayerStateStore.js'
import type { Logger } from '../../../logging/logger.js'
import { resolveAuthorityExecOrReject } from '../connectionAuthority.js'
import { authorityLanePolicy } from '../enginePolicy.js'
import type { BridgeConnectionCtx, EnrichmentDispatchState } from '../types.js'
import { executeAdmittedTurn } from '../turnExecution.js'
import { beginCronOriginClaim } from '../connectionDispatch.js'

it('keeps tier attestation, local persistent placement and coordinated dispatch independent', () => {
  for (const placement of ['local', 'remote_pool'] as const) {
    for (const engine of ['codex', 'ccb', 'antigravity', 'grok', 'cursor', 'pi', 'zcode'] as const) {
      assert.deepEqual(authorityLanePolicy({ engine, placement }), {
        checkCodexContextTier: engine === 'codex' && placement !== 'remote_pool',
        permitsPersistentPlacement: engine === 'codex' && placement === 'local',
        antigravityLane: engine === 'antigravity',
        remoteNative: placement === 'remote_pool',
      })
    }
  }
})

function makeEntry(
  over: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, 'entryId' | 'modelId'>,
): ModelCatalogEntry {
  return {
    engine: 'antigravity',
    providerId: 'antigravity',
    upstreamModelId: 'gemini-4-neon-high',
    contextWindow: 1_048_576,
    capabilityProfile: {
      supportsVision: true,
      reasoning: { supported: ['low', 'medium', 'high'], codexModelDefault: 'high' },
      ccb: { capabilityZero: false, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: 'active',
    lockVersion: 1,
    placement: 'remote_pool',
    ...over,
  }
}

function makePricing(modelId: string): ModelCatalogPricing {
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
  }
}

interface CapturedLog {
  readonly level: 'info' | 'warn' | 'error'
  readonly msg: string
  readonly fields?: Record<string, unknown>
}

function createCaptureLogger(out: CapturedLog[]): Logger {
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

function createMockCtx(input: {
  snapshot: ModelCatalogSnapshot
  resolveLogicalModelPoolTarget?: BridgeConnectionCtx['shared']['deps']['resolveLogicalModelPoolTarget']
}): BridgeConnectionCtx {
  const catalog = {
    peek: () => input.snapshot,
    current: () => input.snapshot,
    assertFresh: async () => input.snapshot,
  } as unknown as ModelCatalogCache
  return {
    uid: 42n,
    userRole: 'user',
    cleaned: false,
    userWs: { readyState: 3, send() {} },
    endpoint: {},
    bridgeLog: null,
    modelCheckerHandle: null,
    authorityDeps: {
      catalog,
    },
    shared: {
      deps: {
        ...(input.resolveLogicalModelPoolTarget
          ? { resolveLogicalModelPoolTarget: input.resolveLogicalModelPoolTarget }
          : {}),
      },
    },
  } as unknown as BridgeConnectionCtx
}

describe('OCV5-1006 — connectionAuthority structured rejection diagnostic logs', () => {
  it('emits full structured diagnostic fields on MODEL_POOL_BINDING_DISABLED (admin_disabled vs catalog_not_active)', async () => {
    const logs: CapturedLog[] = []
    const logger = createCaptureLogger(logs)
    const snapshot = new ModelCatalogSnapshot({
      entries: [
        makeEntry({ entryId: 1, modelId: 'antigravity-gemini-4-neon-remote', state: 'active' }),
        makeEntry({ entryId: 2, modelId: 'antigravity-gemini-4-carbon-remote', state: 'disabled' }),
      ],
      aliases: new Map(),
      pricing: new Map([
        ['antigravity-gemini-4-neon-remote', makePricing('antigravity-gemini-4-neon-remote')],
        ['antigravity-gemini-4-carbon-remote', makePricing('antigravity-gemini-4-carbon-remote')],
      ]),
      securityEpoch: 7n,
    })

    const rows = [
      {
        logical_model_id: 'antigravity-gemini-4-neon',
        pool_kind: 'remote_pool',
        driver_id: 'antigravity',
        canonical_model_id: 'antigravity-gemini-4-neon-remote',
        priority: 100,
        capabilities_json: {},
        enabled: false,
        binding_enabled: true,
        admin_disabled: true,
        catalog_state: 'active',
      },
      {
        logical_model_id: 'antigravity-gemini-4-carbon',
        pool_kind: 'remote_pool',
        driver_id: 'antigravity',
        canonical_model_id: 'antigravity-gemini-4-carbon-remote',
        priority: 100,
        capabilities_json: {},
        enabled: false,
        binding_enabled: true,
        admin_disabled: false,
        catalog_state: 'disabled',
      },
    ]
    const bindingStore = new PgLogicalModelBindingStore({
      async query<R extends Record<string, unknown> = Record<string, unknown>>(
        _sql: string,
        params: unknown[] = [],
      ): Promise<PgQueryResult<R>> {
        const matched = rows.filter((r) => r.logical_model_id === params[0])
        return { rows: matched as unknown as R[], rowCount: matched.length }
      },
    })

    const ctx = createMockCtx({
      snapshot,
      resolveLogicalModelPoolTarget: (args) =>
        resolveSelfhostLogicalModelPoolTarget({
          rawModelId: args.rawModelId,
          bindingStore,
          catalogSnapshot: args.catalogSnapshot,
        }),
    })

    const rejectedCodes: string[] = []
    const rAdmin = await resolveAuthorityExecOrReject(ctx, {
      model: 'antigravity-gemini-4-neon-remote',
      classifiedCodex: true,
      log: logger,
      onReject: (c) => rejectedCodes.push(c),
      turn: { peerId: null, clientMessageId: 'req-admin-1', sessionKey: 'sess-1' },
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
    })
    assert.equal(rAdmin, null)
    assert.deepEqual(rejectedCodes, ['MODEL_NOT_AVAILABLE'])
    assert.equal(logs.length, 1)
    assert.equal(logs[0]!.level, 'warn')
    assert.equal(logs[0]!.msg, 'user-chat-bridge: model pool binding rejected')
    assert.equal(logs[0]!.fields?.modelId, 'antigravity-gemini-4-neon-remote')
    assert.equal(logs[0]!.fields?.catalogState, 'active')
    assert.equal(logs[0]!.fields?.bindingEnabled, true)
    assert.equal(logs[0]!.fields?.adminDisabled, true)
    assert.equal(logs[0]!.fields?.poolKind, 'remote_pool')
    assert.equal(logs[0]!.fields?.reason, 'admin_disabled')
    assert.equal(logs[0]!.fields?.requestId, 'req-admin-1')
    assert.equal(logs[0]!.fields?.userId, '42')

    const rCat = await resolveAuthorityExecOrReject(ctx, {
      model: 'antigravity-gemini-4-carbon-remote',
      classifiedCodex: true,
      log: logger,
      onReject: (c) => rejectedCodes.push(c),
      turn: { peerId: null, clientMessageId: 'req-cat-2', sessionKey: 'sess-2' },
      allowRemotePlacement: true,
      classifiedRemoteNative: true,
    })
    assert.equal(rCat, null)
    assert.equal(logs.length, 2)
    assert.equal(logs[1]!.level, 'warn')
    assert.equal(logs[1]!.fields?.modelId, 'antigravity-gemini-4-carbon-remote')
    assert.equal(logs[1]!.fields?.catalogState, 'disabled')
    assert.equal(logs[1]!.fields?.bindingEnabled, true)
    assert.equal(logs[1]!.fields?.adminDisabled, false)
    assert.equal(logs[1]!.fields?.poolKind, 'remote_pool')
    assert.equal(logs[1]!.fields?.reason, 'catalog_not_active')
    assert.equal(logs[1]!.fields?.requestId, 'req-cat-2')
    assert.equal(logs[1]!.fields?.userId, '42')
  })

  it('emits full structured diagnostic fields on model_not_available (catalog disabled, missing, and binding read failure)', async () => {
    const logs: CapturedLog[] = []
    const logger = createCaptureLogger(logs)
    const snapshot = new ModelCatalogSnapshot({
      entries: [
        makeEntry({
          entryId: 10,
          modelId: 'deepseek-v4-flash',
          engine: 'ccb',
          providerId: 'deepseek',
          placement: 'local',
          state: 'disabled',
        }),
      ],
      aliases: new Map(),
      pricing: new Map([['deepseek-v4-flash', makePricing('deepseek-v4-flash')]]),
      securityEpoch: 9n,
    })

    const ctx = createMockCtx({ snapshot })
    const rejected: string[] = []

    // 1) Disabled in catalog -> catalogState='disabled', reason='catalog_state_not_active'
    const rDisabled = await resolveAuthorityExecOrReject(ctx, {
      model: 'deepseek-v4-flash',
      classifiedCodex: false,
      log: logger,
      onReject: (c) => rejected.push(c),
      turn: { peerId: null, clientMessageId: 'req-dis-1', sessionKey: 'sess-a' },
    })
    assert.equal(rDisabled, null)
    assert.equal(rejected[0], 'MODEL_NOT_AVAILABLE')
    assert.equal(logs[0]!.level, 'warn')
    assert.equal(logs[0]!.msg, 'user-chat-bridge: model not available')
    assert.equal(logs[0]!.fields?.modelId, 'deepseek-v4-flash')
    assert.equal(logs[0]!.fields?.catalogState, 'disabled')
    assert.equal(logs[0]!.fields?.poolKind, 'local_pool')
    assert.equal(logs[0]!.fields?.reason, 'catalog_state_not_active')
    assert.equal(logs[0]!.fields?.requestId, 'req-dis-1')
    assert.equal(logs[0]!.fields?.userId, '42')

    // 2) Missing from catalog -> catalogState='missing', reason='model_not_in_catalog'
    const rMissing = await resolveAuthorityExecOrReject(ctx, {
      model: 'unknown-future-model-remote',
      classifiedCodex: false,
      log: logger,
      onReject: (c) => rejected.push(c),
      turn: { peerId: null, clientMessageId: 'req-miss-2', sessionKey: 'sess-b' },
    })
    assert.equal(rMissing, null)
    assert.equal(logs[1]!.fields?.modelId, 'unknown-future-model-remote')
    assert.equal(logs[1]!.fields?.catalogState, 'missing')
    assert.equal(logs[1]!.fields?.poolKind, 'remote_pool')
    assert.equal(logs[1]!.fields?.reason, 'model_not_in_catalog')
    assert.equal(logs[1]!.fields?.requestId, 'req-miss-2')
    assert.equal(logs[1]!.fields?.userId, '42')

    // 3) Binding read failure -> error log + MODEL_AUTHORITY_UNAVAILABLE
    const ctxReadErr = createMockCtx({
      snapshot,
      resolveLogicalModelPoolTarget: async () => ({
        ok: false as const,
        code: 'MODEL_POOL_BINDING_READ_FAILED',
      }),
    })
    const rErr = await resolveAuthorityExecOrReject(ctxReadErr, {
      model: 'deepseek-v4-flash',
      classifiedCodex: false,
      log: logger,
      onReject: (c) => rejected.push(c),
      turn: { peerId: null, clientMessageId: 'req-err-3', sessionKey: 'sess-c' },
    })
    assert.equal(rErr, null)
    assert.equal(rejected[2], 'MODEL_AUTHORITY_UNAVAILABLE')
    assert.equal(logs[2]!.level, 'error')
    assert.equal(logs[2]!.fields?.modelId, 'deepseek-v4-flash')
    assert.equal(logs[2]!.fields?.reason, 'MODEL_POOL_BINDING_READ_FAILED')
    assert.equal(logs[2]!.fields?.requestId, 'req-err-3')
    assert.equal(logs[2]!.fields?.userId, '42')
  })
})

describe('OCV5-1314 — same-session coordination placement', () => {
  const local = 'antigravity-gemini-4-neon'
  const remote = `${local}-remote`
  const clientMessageId = 'sta-cb-as-0123456789abcdef0123456789abcdef'
  const frame = Buffer.from(JSON.stringify({
    type: 'inbound.message', channel: 'webchat', peer: { kind: 'dm', id: 'web-other' },
    agentId: 'main', model: local, clientMessageId, content: { text: 'resume' },
  }))

  async function run(peek: string, resolved: string, mode = 'normal') {
    const snapshot = new ModelCatalogSnapshot({
      entries: [makeEntry({ entryId: 1, modelId: local, placement: 'local' }),
        makeEntry({ entryId: 2, modelId: remote, state: mode === 'disabled' ? 'disabled' : 'active' })],
      aliases: new Map(), pricing: new Map([[local, makePricing(local)], [remote, makePricing(remote)]]),
      securityEpoch: 7n,
    })
    const state = { phase: 'enriching', timer: null, record: {
      clientMessageId, sessionId: 'web-other', dispatchId: 'd1', leaseEpoch: 1, agentId: 'main',
    } } as unknown as EnrichmentDispatchState
    const resolvedFor: unknown[] = []
    const ctx = createMockCtx({ snapshot, resolveLogicalModelPoolTarget: async args => {
      resolvedFor.push([args.uid, args.sessionKey, args.rawModelId])
      if (mode === 'lost') state.phase = 'terminalizing'
      return { ok: true, canonicalModelId: resolved }
    } })
    const lanes: string[] = []
    const work: Promise<void>[] = []
    Object.assign(ctx, {
      containerId: 778899, authorityOn: true, attestState: 'ok', agentModelResolverHandle: null,
      identityPreparations: new Map(), identityPreparationBytes: 0, firstUserFrameAtMs: null,
      responseMilestoneTracker: { begin() {} }, admittedDispatches: new Map([[clientMessageId, state.record]]),
      cronOriginClaimWaiters: new Map(), enrichmentDispatches: new Map([[clientMessageId, state]]),
      enrichmentDeadlineChecks: new Set(), checkDrainComplete() {},
      modelCheckerHandle: { epoch: () => 7n, isAllowed: (id: string) => mode !== 'revoked' || id !== remote },
    })
    Object.assign(ctx.shared, {
      config: { maxBufferedBytes: 65536, maxFrameBytes: 65536 },
      adapters: {
        inboundSessionKey: () => 'agent:main:webchat:dm:web-other',
        runTrackedPreparation(_ctx: unknown, item: { lane: string; work?: Promise<void> }) {
          if (item.work) work.push(item.work)
          else lanes.push(item.lane)
        },
      },
    })
    Object.assign(ctx.shared.deps, {
      peekLogicalModelPoolTarget: () => peek,
      pgPool: { query: async (sql: string) => ({
        rows: sql.includes("SET status = 'terminal'") && mode !== 'miss'
          ? [{ user_id: '42', anchor_seq: null, lease_epoch: '1', dispatch_id: 'd1', status: 'terminal' }] : [],
      }) },
    })
    const receipt = ['revoked', 'disabled', 'miss'].includes(mode) ? beginCronOriginClaim(ctx, 'd1') : null
    executeAdmittedTurn(ctx, frame, false, 'cron_origin', undefined, undefined, Date.now(), state)
    await Promise.all(work)
    return { lanes, resolvedFor, receipt }
  }

  it('uses the original peer and authoritative placement in both directions, exactly one lane', async () => {
    const a = await run(local, remote)
    assert.deepEqual(a.lanes, ['ccb'])
    assert.deepEqual(a.resolvedFor, [[42, 'agent:main:webchat:dm:web-other', local]])
    assert.deepEqual((await run(remote, local)).lanes, ['antigravityLane'])
  })
  it('does not forward a cancelled preparation', async () => {
    assert.deepEqual((await run(local, remote, 'lost')).lanes, [])
  })
  it('rejects revoked/disabled targets and only confirms rejection after a successful terminal CAS', async () => {
    for (const mode of ['revoked', 'disabled', 'miss']) {
      const result = await run(local, mode === 'miss' ? 'unlisted' : remote, mode)
      assert.deepEqual(result.lanes, [])
      assert.deepEqual(await result.receipt, mode === 'miss'
        ? { kind: 'delivery_unknown' } : { kind: 'rejected', reason: 'model_route_rejected' })
    }
  })
})
