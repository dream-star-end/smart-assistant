/**
 * Conformance lane lifecycle (`openLane` / `openFaultInjectionLane`),
 * relay/finance wiring, and signed turn dispatch (`OCV5-749`).
 */
import assert from 'node:assert/strict'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { type KeyObject, createHash, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type RemoteReceiptV4,
  type TurnLease,
  authoritySigningInput,
  encodeAuthorityEnvelope,
  encodeTurnLeaseEnvelope,
  remoteCanonicalSha256,
  turnLeaseSigningInput,
} from '@openclaude/protocol'
import type { Pool } from 'pg'
import {
  placeRemoteDriverLane,
  recordRemoteDriverLaneState,
} from '../../../packages/commercial/src/account-pool/remotePool/index.js'
import type {
  ModelCatalogCache,
  ModelCatalogSnapshot,
} from '../../../packages/commercial/src/billing/modelCatalog.js'
import type { wrapIoredisForPreCheck } from '../../../packages/commercial/src/billing/preCheck.js'
import { createRemoteDriverTurnFinance } from '../../../packages/commercial/src/billing/remoteDriverTurnBilling.js'
import type { createLogger } from '../../../packages/commercial/src/logging/logger.js'
import type { TurnParams } from '../../../packages/gateway/src/engine/engineAdapter.js'
import type {
  EngineBillingEvent,
  EngineEvent,
} from '../../../packages/gateway/src/engine/engineEvents.js'
import {
  type DriverWorkerClient,
  RemoteEngineAdapter,
  type RemotePoolFinancePort,
  RemotePoolRelay,
  RemotePoolSshHost,
  remotePoolBackendOf,
  remotePoolControlRequest,
} from '../../../packages/gateway/src/remotePool/index.js'
import { prepareDriverSandbox } from './fixtures.js'
import { type PooledToolHostManager, createLaneToolHostFactory } from './harnessToolHost.js'
import type {
  ConformanceMode,
  DispatchedWirePromptAudit,
  LiveNodeConfig,
  OpenLaneOptions,
  SessionLaneHandle,
  SubmittedTurnHandle,
} from './types.js'

export interface LaneOpenerContext {
  readonly mode: ConformanceMode
  readonly driverId: string
  readonly registryPath?: string
  readonly pool: Pool
  readonly preCheckRedis: ReturnType<typeof wrapIoredisForPreCheck>
  readonly catalog: ModelCatalogSnapshot
  readonly privateKey: KeyObject
  readonly keyId: string
  readonly keys: AuthorityKeyring
  readonly baseCap: {
    readonly supportsVision: boolean
    readonly reasoning: {
      readonly supported: readonly ['low', 'medium', 'high']
      readonly codexModelDefault: 'medium'
    }
    readonly ccb: { readonly capabilityZero: boolean; readonly supportsThinking: boolean }
  }
  readonly silentLog: ReturnType<typeof createLogger>
  readonly uid: string
  readonly sandbox: string
  readonly sharedWorkspaceCwd: string
  readonly evidenceSpoolRoot: string
  readonly canonicalModel: string
  readonly faultCanonicalModel: string
  readonly liveDriverContextBase: Record<string, unknown>
  readonly baseNodeEnv: Record<string, string>
  readonly liveCfg?: LiveNodeConfig
  readonly spawnLiveSsh?: (args: string[]) => ChildProcessWithoutNullStreams
  readonly createdRemoteRoots: Set<string>
  readonly worker: DriverWorkerClient
  readonly pooledHosts: PooledToolHostManager
}

function wrapPoolFailTurnInsertOnce(pool: Pool, failTurnInsertOnce: { active: boolean }): Pool {
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === 'connect') {
        return async () => {
          const c = await target.connect()
          return new Proxy(c, {
            get(t, p) {
              if (p === 'query') {
                return async (...args: any[]) => {
                  if (
                    failTurnInsertOnce.active &&
                    String(args[0]).includes('INSERT INTO remote_native_turns')
                  ) {
                    failTurnInsertOnce.active = false
                    throw new Error('simulated-pg-disconnect-before-receipt-commit')
                  }
                  return (t.query as any)(...args)
                }
              }
              const v = Reflect.get(t, p)
              return typeof v === 'function' ? v.bind(t) : v
            },
          })
        }
      }
      const v = Reflect.get(target, prop)
      return typeof v === 'function' ? v.bind(target) : v
    },
  }) as Pool
}

export function createLaneOpener(ctx: LaneOpenerContext): {
  readonly openLaneInternal: (
    laneOpts?: OpenLaneOptions,
    forceFaultSandbox?: boolean,
  ) => Promise<SessionLaneHandle>
  readonly closeAllLanes: () => Promise<void>
} {
  const {
    mode,
    driverId,
    registryPath,
    pool,
    preCheckRedis,
    catalog,
    privateKey,
    keyId,
    keys,
    baseCap,
    silentLog,
    uid,
    sandbox,
    sharedWorkspaceCwd,
    evidenceSpoolRoot,
    canonicalModel,
    faultCanonicalModel,
    liveDriverContextBase,
    baseNodeEnv,
    liveCfg,
    spawnLiveSsh,
    createdRemoteRoots,
    worker,
    pooledHosts,
  } = ctx

  let laneSeq = 0
  let cooldownChain = Promise.resolve()
  const openLanes = new Set<SessionLaneHandle>()

  const openLaneInternal = async (
    laneOpts: OpenLaneOptions = {},
    forceFaultSandbox = false,
  ): Promise<SessionLaneHandle> => {
    const useFaultSandbox = mode === 'sandbox' || forceFaultSandbox
    if (!useFaultSandbox && liveCfg?.sshConnectCooldownMs && liveCfg.sshConnectCooldownMs > 0) {
      const waitMs = liveCfg.sshConnectCooldownMs
      const next = cooldownChain.then(() => new Promise<void>((r) => setTimeout(r, waitMs)))
      cooldownChain = next.then(
        () => undefined,
        () => undefined,
      )
      await next
    }
    const idx = laneOpts.sessionIndex ?? ++laneSeq
    const sessionPrep = prepareDriverSandbox(driverId, sandbox, idx)
    const activeCanonicalModel = !useFaultSandbox
      ? canonicalModel
      : mode === 'live-node'
        ? faultCanonicalModel
        : canonicalModel
    const mergedDriverCtx = useFaultSandbox
      ? {
          ...sessionPrep.driverContext,
          ...(laneOpts.extraDriverContext ?? {}),
        }
      : {
          ...liveDriverContextBase,
          ...(laneOpts.extraDriverContext ?? {}),
        }
    const sessionKey =
      laneOpts.sessionKey ??
      `agent:main:webchat:dm:cf_${driverId}_${useFaultSandbox ? 'sbx' : 'live'}_${idx}_${randomUUID().slice(0, 6)}`

    if (
      laneOpts.testFaultSandboxMode ||
      laneOpts.faultTransformTerminalReceipt ||
      laneOpts.faultOnAfterTerminalSettled
    ) {
      assert.equal(useFaultSandbox, true, 'Fault injection lane options require useFaultSandbox')
    }

    const placed = await placeRemoteDriverLane(
      {
        uid,
        containerDbId: '7',
        dockerId: 'd'.repeat(64),
        sessionKey,
        canonicalModel: activeCanonicalModel,
        driverId,
        driverContext: mergedDriverCtx,
      },
      useFaultSandbox
        ? {
            pool,
            maxProbeAgeMs: 30 * 60_000,
            registryPath,
            localSandboxDir: sandbox,
            ...(laneOpts.maxSliceMemoryBytes !== undefined
              ? { maxSliceMemoryBytes: laneOpts.maxSliceMemoryBytes }
              : {}),
            ...(laneOpts.testFaultSandboxMode
              ? {
                  allowTestFaultsInSandbox: true,
                  testFaultSandboxMode: laneOpts.testFaultSandboxMode,
                  ...(laneOpts.onAccountMutexBlocked
                    ? { onAccountMutexBlocked: laneOpts.onAccountMutexBlocked }
                    : {}),
                }
              : {}),
          }
        : {
            pool,
            maxProbeAgeMs: 30 * 60_000,
            ...(laneOpts.maxSliceMemoryBytes !== undefined
              ? { maxSliceMemoryBytes: laneOpts.maxSliceMemoryBytes }
              : {}),
          },
    )

    if (!useFaultSandbox) {
      createdRemoteRoots.add(placed.spec.manifest.root)
    }

    const laneNodeEnv: Record<string, string> = {
      ...baseNodeEnv,
      ...(laneOpts.nodeMemoryBudgetBytes !== undefined
        ? { OC_REMOTE_NODE_MEMORY_BUDGET: String(laneOpts.nodeMemoryBudgetBytes) }
        : {}),
      ...(laneOpts.memAvailableBytes !== undefined
        ? { OC_REMOTE_TEST_MEM_AVAILABLE_BYTES: String(laneOpts.memAvailableBytes) }
        : {}),
    }
    const host = useFaultSandbox
      ? RemotePoolSshHost.forLocalSandbox(placed.spec, laneNodeEnv)
      : RemotePoolSshHost.forSshTarget(placed.sshTarget, placed.spec, spawnLiveSsh)

    const effectivePool: Pool = laneOpts.failTurnInsertOnce
      ? wrapPoolFailTurnInsertOnce(pool, laneOpts.failTurnInsertOnce)
      : pool

    const rawFinance = createRemoteDriverTurnFinance({
      pool: effectivePool,
      preCheckRedis,
      catalog: { assertFresh: async () => catalog } as unknown as ModelCatalogCache,
      keyring: keys,
      loadUserModelAuthz: async (userId) => ({
        uid: userId,
        role: 'user',
        grantedModelIds: new Set<string>(),
        deniedModelIds: new Set<string>(),
        userPlanTier: null,
        orgPlanCode: null,
      }),
      log: silentLog,
    })

    const settledReceipts: RemoteReceiptV4[] = []
    const stopNotifications: Array<Record<string, unknown>> = []
    const autoStopState = laneOpts.autoRecordStopState !== false

    const finance: RemotePoolFinancePort = {
      admit: async (admitIn) => {
        const innerTurn = await rawFinance.admit(admitIn)
        return {
          requestId: innerTurn.requestId,
          beforeHostStart: () => innerTurn.beforeHostStart(),
          beforeDispatch: (d) => innerTurn.beforeDispatch(d),
          bindNativeThread: (sid, newly) => innerTurn.bindNativeThread(sid, newly),
          abandonUndispatched: (f) => innerTurn.abandonUndispatched(f),
          terminal: async (receipt) => {
            const effectiveReceipt = laneOpts.faultTransformTerminalReceipt
              ? await laneOpts.faultTransformTerminalReceipt(receipt)
              : receipt
            settledReceipts.push(effectiveReceipt)
            const out = await innerTurn.terminal(effectiveReceipt)
            if (laneOpts.faultOnAfterTerminalSettled) {
              await laneOpts.faultOnAfterTerminalSettled(innerTurn, effectiveReceipt)
            }
            return out
          },
          stop: async (stopInfo) => {
            stopNotifications.push({ ...stopInfo })
            await innerTurn.stop(stopInfo)
            if (autoStopState) {
              await Promise.allSettled([
                recordRemoteDriverLaneState(
                  placed.binding.operationId,
                  placed.generation,
                  stopInfo.remoteStopped ? 'released' : 'unknown',
                  pool,
                ),
              ])
            }
          },
        }
      },
    }

    const defaultAuthTimeoutMs = 15_000
    const journalDir = join(
      evidenceSpoolRoot,
      placed.binding.operationId,
      placed.generation,
      'journal',
    )
    const relay = new RemotePoolRelay({
      binding: placed.binding,
      keys,
      host,
      spec: placed.spec,
      journalDir,
      finance,
      worker,
      onRemoteStart: async () => {
        await recordRemoteDriverLaneState(
          placed.binding.operationId,
          placed.generation,
          'running',
          pool,
        )
      },
      observationOptions: {
        authorizeTimeoutMs: laneOpts.toolAuthorizeTimeoutMs ?? defaultAuthTimeoutMs,
        ...(laneOpts.observationOptions ?? {}),
      },
    })

    const socketPath = join(
      sandbox,
      `rl-${placed.binding.operationId.replace(/-/g, '').slice(0, 12)}-g${placed.generation}.sock`,
    )
    relay.controlServer.listen(socketPath)
    await once(relay.controlServer, 'listening')

    const containerRoot = join(sandbox, `cnt-${idx}-${randomUUID().slice(0, 6)}`)
    const containerCwd =
      laneOpts.cwdOverride ?? join(sharedWorkspaceCwd, `cnt-${idx}-${randomUUID().slice(0, 6)}`)
    const containerHome = join(containerRoot, 'home')
    const containerExecRoot = join(containerRoot, 'exec')
    mkdirSync(containerRoot, { recursive: true, mode: 0o700 })
    mkdirSync(containerCwd, { recursive: true, mode: 0o700 })
    mkdirSync(join(containerHome, '.claude'), { recursive: true, mode: 0o700 })
    mkdirSync(containerExecRoot, { recursive: true, mode: 0o700 })

    const executedCalls: Array<{
      readonly name: string
      readonly args: Record<string, unknown>
      readonly toolUseId: string
    }> = []

    let closed = false

    const hostFactory = createLaneToolHostFactory({
      laneOpts,
      useFaultSandbox,
      containerCwd,
      containerHome,
      pooledHosts,
      executedCalls,
      isClosed: () => closed,
    })

    let dispatchedWirePromptAudit: DispatchedWirePromptAudit | null = null
    const auditedDefaultCall = (p: string, b: Readonly<Record<string, unknown>>) => {
      if (p === '/admit' && typeof b.instructions === 'string') {
        const cat =
          b.catalog && typeof b.catalog === 'object'
            ? (b.catalog as { tools?: unknown[] })
            : { tools: [] }
        dispatchedWirePromptAudit = {
          instructionsSha256: createHash('sha256').update(b.instructions, 'utf8').digest('hex'),
          instructionsBytes: Buffer.byteLength(b.instructions, 'utf8'),
          toolCatalogSha256: remoteCanonicalSha256(cat),
          toolCount: Array.isArray(cat.tools) ? cat.tools.length : 0,
        }
      }
      return remotePoolControlRequest(p, b, socketPath)
    }

    const adapter = new RemoteEngineAdapter(
      {
        peerId: `peer-${idx}`,
        sessionKey,
        executionBackend: remotePoolBackendOf(placed.binding),
        agentId: 'main',
        agentBaseDir: containerCwd,
        model: activeCanonicalModel,
        ...(laneOpts.effortLevel !== undefined ? { effortLevel: laneOpts.effortLevel } : {}),
        config: (laneOpts.adapterConfig ?? {
          auth: {},
          gateway: { port: 18789, accessToken: 'conf-token' },
          mcpServers: [],
        }) as any,
      },
      {
        binding: placed.binding,
        socketPath,
        call: laneOpts.callInterceptor
          ? (p, b) => laneOpts.callInterceptor!(p, b, auditedDefaultCall)
          : auditedDefaultCall,
        keyring: keys,
        executionRoot: containerExecRoot,
        hostFactory,
        ...(laneOpts.useRealPlatformContext
          ? {}
          : {
              toolContextFactory: async () => ({
                profile: {
                  cwd: containerCwd,
                  mcpConfigPath: null,
                  settingsPath: null,
                  disallowedTools: [...(laneOpts.disallowedTools ?? [])],
                },
                env: {
                  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
                  HOME: containerHome,
                  CLAUDE_CONFIG_DIR: join(containerHome, '.claude'),
                  LANG: 'C.UTF-8',
                },
                platformPrompt: '',
                cleanup: () => undefined,
              }),
            }),
        toolAuthorizeTimeoutMs: laneOpts.toolAuthorizeTimeoutMs ?? defaultAuthTimeoutMs,
        ...(laneOpts.containerObservationOptions
          ? { observationOptions: laneOpts.containerObservationOptions }
          : {}),
      },
    )

    const billingEvents: EngineBillingEvent[] = []
    const adapterErrors: string[] = []
    adapter.on('billing', (ev: EngineBillingEvent) => billingEvents.push(ev))
    adapter.on('error', (err: unknown) => {
      adapterErrors.push(err instanceof Error ? err.message : String(err))
    })

    const sessionTotals = { totalCostUSD: 0, turns: 0 }
    const toolUseIdToName = new Map<string, string>()

    const submitTurn = async (
      prompt: string,
      requestIdOverride?: string,
    ): Promise<SubmittedTurnHandle> => {
      const dispatchId = randomUUID()
      const authorityTurnId = randomUUID().replaceAll('-', '')
      const requestId =
        requestIdOverride ?? `req_${driverId}_${randomUUID().replaceAll('-', '').slice(0, 16)}`
      const turnKey = createHash('sha256').update(`${requestId}:turnKey`).digest('hex')

      await pool.query(
        `INSERT INTO turn_dispatches
           (dispatch_id, user_id, session_id, client_message_id, agent_id, model,
            request_hash, billing_request_id, status, agent_container_id)
         VALUES ($1, $2, $3, $4, 'main', $5, $6, $4, 'admitted', 7)`,
        [dispatchId, uid, placed.binding.sessionKey, requestId, activeCanonicalModel, turnKey],
      )
      await pool.query(
        `INSERT INTO authority_turn_dispatches
           (authority_turn_id, user_id, canonical_model, session_id, dispatch_id, attempt_no)
         VALUES ($1, $2, $3, $4, $5, 1)`,
        [authorityTurnId, uid, activeCanonicalModel, placed.binding.sessionKey, dispatchId],
      )

      const now = Date.now()
      const a: ModelAuthorityPayload = {
        v: 1,
        keyId,
        uid: Number(uid),
        containerId: 7,
        authorityTurnId,
        connectionChallenge: 'conf-v4',
        canonicalModel: activeCanonicalModel,
        engine: placed.binding.authorityEngine,
        executionBackend: remotePoolBackendOf(placed.binding),
        executionDescriptor: {
          capabilityProfile: baseCap,
          capabilitySchemaVersion: 1,
          contextWindow: 200_000,
          supportsVision: true,
          supportedEfforts: ['low', 'medium', 'high'],
          ...(placed.binding.authorityEngine === 'codex' ? { codexDefaultEffort: 'medium' } : {}),
        },
        executionRevision: catalog.executionRevision,
        securityEpoch: 7,
        billingRequestId: requestId,
        issuedAt: now,
        expiresAt: now + 300_000,
      }
      const l: TurnLease = {
        v: 1,
        keyId,
        uid: Number(uid),
        containerId: 7,
        authorityTurnId,
        connectionChallenge: 'conf-v4',
        canonicalModel: activeCanonicalModel,
        securityEpoch: 7,
        issuedAt: now,
        expiresAt: now + 600_000,
      }
      const authorityEnvelope = encodeAuthorityEnvelope(
        a,
        sign(null, authoritySigningInput(a), privateKey),
      )
      const leaseEnvelope = encodeTurnLeaseEnvelope(
        l,
        sign(null, turnLeaseSigningInput(l), privateKey),
      )

      const events: EngineEvent[] = []
      let firstContentEventAt: number | null = null
      const params: TurnParams = {
        input: prompt,
        requestId,
        turnKey,
        modelAuthority: {
          authorityEnvelope,
          leaseEnvelope,
          executionDescriptor: {
            executionBackend: remotePoolBackendOf(placed.binding),
            canonicalModel: activeCanonicalModel,
            contextWindow: 200_000,
            capabilityZero: false,
            supportsThinking: true,
            supportsVision: true,
            supportedEfforts: ['low', 'medium', 'high'],
          },
        },
        onEvent: (ev) => {
          if (
            firstContentEventAt === null &&
            (ev.kind === 'block' || ev.kind === 'tool_use_detected')
          ) {
            firstContentEventAt = performance.now()
          }
          events.push(ev)
        },
        sessionTotals,
        toolUseIdToName,
      }
      const run = adapter.submitTurn(params)
      void run.submitted.then(
        () => undefined,
        (err: unknown) => {
          adapterErrors.push(err instanceof Error ? err.message : String(err))
        },
      )
      return {
        requestId,
        authorityTurnId,
        turnKey,
        authorityEnvelope,
        leaseEnvelope,
        events,
        getFirstContentEventAt: () => firstContentEventAt,
        run,
      }
    }

    const getFenceDiag = (): string => {
      const files = existsSync(journalDir)
        ? readdirSync(journalDir).filter((f) => f.endsWith('-fence.json'))
        : []
      const details = files.map((f) => readFileSync(join(journalDir, f), 'utf8')).join(';')
      return `relayFence=${relay.fenceReason ?? 'none'} adapterErrors=${adapterErrors.join('|') || 'none'} journal=${details}`
    }

    const handle: SessionLaneHandle = {
      isFaultSandbox: useFaultSandbox,
      placed,
      sandboxPrep: sessionPrep,
      containerCwd,
      containerHome,
      containerExecRoot,
      journalDir,
      socketPath,
      host,
      relay,
      adapter,
      executedCalls,
      settledReceipts,
      billingEvents,
      stopNotifications,
      getStopEvidence: () => host.verifiedStopEvidence ?? null,
      getDispatchedWirePromptAudit: () => dispatchedWirePromptAudit,
      getFenceDiag,
      submitTurn,
      closeLane: async () => {
        if (closed) return
        closed = true
        openLanes.delete(handle)
        await Promise.allSettled([adapter.shutdown()])
        await Promise.allSettled([relay.stop()])
        relay.controlServer.closeAllConnections()
        await new Promise<void>((res) => relay.controlServer.close(() => res()))
        if (autoStopState) {
          const cur = await pool.query(
            'SELECT state FROM remote_agent_bindings WHERE operation_id = $1',
            [placed.binding.operationId],
          )
          if (cur.rows[0]?.state === 'preparing') {
            await Promise.allSettled([
              recordRemoteDriverLaneState(
                placed.binding.operationId,
                placed.generation,
                'released',
                pool,
              ),
            ])
          }
        }
      },
    }
    openLanes.add(handle)
    return handle
  }

  return {
    openLaneInternal,
    closeAllLanes: async () => {
      for (const lane of [...openLanes]) {
        await Promise.allSettled([lane.closeLane()])
      }
    },
  }
}
