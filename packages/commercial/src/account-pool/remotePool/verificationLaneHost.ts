/**
 * Sub-lane lifecycle operations for `remote-driver-v4` verification (`OCV5-749`, R12).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DriverWorkerClient, RemoteObservationGate, RemotePoolRelay } from '@openclaude/gateway/remote-pool'
import { type RemoteReceiptV4, remoteCanonicalSha256 } from '@openclaude/protocol'
import { verificationPort } from './masterPorts.js'
import { bindAuthorityTurnDispatch } from '../../db/bindAuthorityDispatch.js'
import {
  type RemoteDriverVerificationCaseLane,
  verificationTurnRequestId,
} from './driftCoordinator.js'
import {
  placeRemoteDriverLane,
  recordRemoteDriverLaneState,
  recordRemoteDriverNativeSession,
  recordRemoteDriverStartAttempt,
} from './placement.js'
import type { RemoteDriverRegistryEntry } from './registry.js'
import { admitVerificationTurnBudget, type RemoteDriverVerificationPolicy } from './verificationBudget.js'
import type {
  VerificationLaneCloseResult,
  VerificationSubLaneHandle,
  VerificationTurnResult,
} from './verificationCases.js'
import type { VerificationCatalogHandle } from './verificationCatalog.js'
import {
  type VerificationContainerAuditInput,
  type VerificationContainerProofResult,
  proveVerificationRunLocalStopped,
} from './verificationRuntimeProof.js'
import type {
  DriverVerificationExecutorDeps,
  VerificationRunInput,
  VerificationWorkerController,
} from './verificationTypes.js'
import { createDockerWorkerController } from './verificationWorkerClient.js'

function need(condition: unknown, code = 'REMOTE_VERIFICATION_EXECUTOR_FAILED'): asserts condition {
  if (!condition) throw new Error(code)
}

export function resolveVerificationTurnOutcome(
  isError: boolean | undefined,
  requestId: string,
  receipts: ReadonlyArray<
    Pick<RemoteReceiptV4, 'requestId' | 'nativeStatus'> & {
      readonly turnReceiptV5?: { readonly status?: string } | null
    }
  >,
): 'completed' | 'interrupted' | 'executed_error' {
  if (!isError) return 'completed'
  const interrupted = receipts.some(
    (r) =>
      r.requestId === requestId &&
      (r.nativeStatus === 'interrupted' || r.turnReceiptV5?.status === 'interrupted'),
  )
  return interrupted ? 'interrupted' : 'executed_error'
}

/** A verification session owns its worker, per-lane relays and journal directory.
 * Keep Docker orchestration and secret-bearing initialization out of the suite runner.
 * Initialization can fail before any lane exists (e.g. worker startup failure). */
export async function openVerificationWorkerSession(
  deps: Pick<DriverVerificationExecutorDeps, 'registryPath' | 'keyring' | 'fixtures'>,
  runId: string,
  dockerId: string,
) {
  const relays = new Map<string, RemotePoolRelay>()
  const { DriverWorkerClient } = verificationPort.get()
  const sharedWorker = new DriverWorkerClient(
    deps.registryPath ? { registryPath: deps.registryPath } : {},
  )
  let root: string | undefined
  try {
    const journalRoot = await mkdtemp(join(tmpdir(), `oc-v4-verify-journal-${runId.slice(0, 8)}-`))
    root = journalRoot
    const keyringEncoded: ReadonlyArray<readonly [string, string]> = [
      ...deps.keyring().entries(),
    ].map(([id, key]) => [id, Buffer.from(key).toString('base64')])

    const workerCtrl = deps.fixtures?.spawnWorker
      ? await deps.fixtures.spawnWorker({
          dockerId,
          runId,
          keyring: keyringEncoded,
          relays,
          localSandboxDir: deps.fixtures.localSandboxDir,
        })
      : await createDockerWorkerController({
          dockerId,
          runId,
          keyring: keyringEncoded,
          relays,
        })
    return {
      relays, sharedWorker, journalRoot, workerCtrl,
      async close() {
        await workerCtrl.shutdown().catch(() => {})
        await sharedWorker.close().catch(() => {})
        await rm(journalRoot, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await sharedWorker.close().catch(() => {})
    if (root) await rm(root, { recursive: true, force: true })
    throw error
  }
}

// The negative observation control must use a real gate and the lane's exact
// scope. The suite still submits and evaluates the candidate call itself.
function beginUnobservedWriteCheck(
  lane: VerificationSubLaneHandle,
): Pick<RemoteObservationGate, 'authorize'> {
  const { RemoteObservationGate } = verificationPort.get()
  const obsGate = new RemoteObservationGate(
    {
      operationId: lane.binding.operationId,
      generation: lane.binding.generation,
      profileId: lane.binding.profileId,
      authEpoch: lane.binding.authEpoch,
    },
    new Set(['Write']),
    () => {},
    { authorizeTimeoutMs: 80 },
  )
  obsGate.bindSession('s1-unobserved-sess')
  obsGate.beginTurn()
  return obsGate
}

interface VerificationLaneContext {
  readonly deps: DriverVerificationExecutorDeps
  readonly policy: RemoteDriverVerificationPolicy
  readonly run: VerificationRunInput
  readonly reg: RemoteDriverRegistryEntry
  readonly container: { readonly containerDbId: string; readonly dockerId: string }
  readonly canonicalModel: string
  readonly effort: string
  readonly journalRoot: string
  readonly sharedWorker: DriverWorkerClient
  readonly verifyCatalog: VerificationCatalogHandle
  readonly workerCtrl: VerificationWorkerController
  readonly relays: Map<string, RemotePoolRelay>
  readonly openLanes: Set<VerificationSubLaneHandle>
  readonly activeHeartbeats: Set<ReturnType<typeof setInterval>>
  readonly proveContainer: (
    dockerId: string,
    audit: VerificationContainerAuditInput,
  ) => Promise<VerificationContainerProofResult>
  readonly checkCancelled: () => void
}

export function createSubLaneOperations(ctx: VerificationLaneContext) {
  const {
    verificationHost, createRemoteDriverTurnFinance, RemotePoolRelay,
    admitDispatchTx, casToTerminal, heartbeatLease,
  } = verificationPort.get()
  const laneReceipts = new Map<string, RemoteReceiptV4[]>()
  const laneStopProofs = new Map<string, unknown>()

  const closeSubLane = async (
    lane: VerificationSubLaneHandle,
    audit?: {
      readonly expectedFiles?: ReadonlyArray<{ readonly path: string; readonly content: string }>
      readonly absentFiles?: ReadonlyArray<string>
      readonly keepState?: boolean
    },
  ): Promise<VerificationLaneCloseResult> => {
    const laneKey = `${lane.operationId}:${lane.generation}`
    if (lane.closed) {
      return {
        calls: [],
        nativeSessionId: null,
        proofs: [],
        remoteStopProof:
          (lane.host as { verifiedStopEvidence?: unknown }).verifiedStopEvidence ??
          laneStopProofs.get(laneKey),
      }
    }
    lane.closed = true
    ctx.openLanes.delete(lane)
    const workerClosed = await ctx.workerCtrl.closeLane(lane.caseLane)
    await lane.relay.stop().catch(() => {})
    const hostStop = (lane.host as { verifiedStopEvidence?: { remoteStopped?: boolean } })
      .verifiedStopEvidence
    let stopRes: { remoteStopped: true; noHostEffect?: boolean } | undefined
    if (!hostStop) {
      stopRes = await lane.host.stop()
      need(stopRes?.remoteStopped === true, 'REMOTE_VERIFICATION_STOP_NOT_PROVEN')
    }
    if (!audit?.keepState) {
      await recordRemoteDriverLaneState(
        lane.operationId,
        lane.generation,
        'released',
        ctx.deps.pool,
      )
    }
    ctx.relays.delete(lane.caseLane)
    const containerProof = await ctx.proveContainer(ctx.container.dockerId, {
      runId: ctx.run.id,
      laneId: lane.caseLane,
      proofs: workerClosed.proofs.map((p) => ({ root: p.root, lifecycleId: p.lifecycleId })),
      expectedFiles: audit?.expectedFiles,
      absentFiles: audit?.absentFiles,
    })
    const effectiveStopProof =
      (lane.host as { verifiedStopEvidence?: unknown }).verifiedStopEvidence ?? stopRes
    laneStopProofs.set(laneKey, effectiveStopProof)
    return {
      ...workerClosed,
      remoteStopProof: effectiveStopProof,
      containerProof,
    }
  }

  const openSubLane = async (
    caseLane: RemoteDriverVerificationCaseLane,
    opts?: {
      readonly barrierMode?: 'none' | 'hold_until_release'
      readonly maxSliceMemoryBytes?: number
      readonly skipPreflight?: boolean
    },
  ): Promise<VerificationSubLaneHandle> => {
    ctx.checkCancelled()
    const snap = await ctx.verifyCatalog.assertFresh()
    const modelEntry = snap.resolve(ctx.canonicalModel)
    need(modelEntry !== null && modelEntry !== undefined, 'REMOTE_VERIFICATION_MODEL_MISSING')
    const effectiveEffort = modelEntry.capabilityProfile.reasoning.supported.includes(
      ctx.effort as never,
    )
      ? ctx.effort
      : undefined
    const placed = await placeRemoteDriverLane(
      {
        uid: ctx.policy.uid,
        containerDbId: ctx.container.containerDbId,
        dockerId: ctx.container.dockerId,
        canonicalModel: ctx.canonicalModel,
        driverId: ctx.run.driverId,
        verificationRun: {
          runId: ctx.run.id,
          leaseOwner: ctx.run.leaseOwner,
          caseLane,
        },
      },
      {
        pool: ctx.deps.pool,
        registryPath: ctx.deps.registryPath,
        localSandboxDir: ctx.deps.fixtures?.localSandboxDir,
        maxSliceMemoryBytes: opts?.maxSliceMemoryBytes,
      },
    )

    const host = ctx.deps.fixtures?.hostFactory
      ? ctx.deps.fixtures.hostFactory(placed.sshTarget, placed.spec)
      : verificationHost(placed.sshTarget, placed.spec)
    if (!opts?.skipPreflight) {
      const pre = await host.preflight()
      need(pre.memoryOk, pre.code ?? 'REMOTE_NODE_MEMORY_EXHAUSTED')
    }
    await recordRemoteDriverLaneState(
      placed.binding.operationId,
      placed.binding.generation,
      'running',
      ctx.deps.pool,
    )

    const receiptsForLane: RemoteReceiptV4[] = []
    laneReceipts.set(placed.binding.operationId, receiptsForLane)
    const baseFinance = createRemoteDriverTurnFinance(
      {
        pool: ctx.deps.pool,
        preCheckRedis: ctx.deps.preCheckRedis,
        catalog: ctx.verifyCatalog,
        keyring: ctx.deps.keyring,
        loadUserModelAuthz: ctx.deps.loadUserModelAuthz,
        log: ctx.deps.log,
        registryPath: ctx.deps.registryPath,
      },
      ctx.deps.fixtures?.financeFixtures,
    )
    const finance = {
      async admit(admitInput: Parameters<typeof baseFinance.admit>[0]) {
        handle.usagePolicy = admitInput.usagePolicy
        const turn = await baseFinance.admit(admitInput)
        return {
          ...turn,
          beforeHostStart: () => turn.beforeHostStart(),
          beforeDispatch: (d: Parameters<typeof turn.beforeDispatch>[0]) => turn.beforeDispatch(d),
          bindNativeThread: (id: string, created: boolean) => turn.bindNativeThread(id, created),
          abandonUndispatched: (c?: Parameters<typeof turn.abandonUndispatched>[0]) =>
            turn.abandonUndispatched(c),
          stop: (s: Parameters<typeof turn.stop>[0]) => turn.stop(s),
          async terminal(rcpt: RemoteReceiptV4) {
            const out = await turn.terminal(rcpt)
            receiptsForLane.push(rcpt)
            return out
          },
        }
      },
    }

    const relay = new RemotePoolRelay({
      binding: placed.binding,
      keys: ctx.deps.keyring(),
      host,
      spec: placed.spec,
      journalDir: join(ctx.journalRoot, `${caseLane}-g${placed.generation}`),
      finance,
      worker: ctx.sharedWorker,
      onNativeSession: async (nativeId) => {
        await recordRemoteDriverNativeSession(
          placed.binding.operationId,
          placed.binding.generation,
          nativeId,
          ctx.deps.pool,
        )
      },
      onRemoteStart: async () => {
        await recordRemoteDriverStartAttempt(
          placed.binding.operationId,
          placed.binding.generation,
          ctx.deps.pool,
        )
      },
    })
    ctx.relays.set(caseLane, relay)

    let workerOpened: { readonly laneCwd: string }
    try {
      workerOpened = await ctx.workerCtrl.openLane({
        laneId: caseLane,
        binding: placed.binding as unknown as Record<string, unknown>,
        barrierMode: opts?.barrierMode,
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      })
    } catch (err) {
      await relay.stop().catch(() => {})
      const stopRes = await host.stop().catch(() => null)
      if (stopRes?.remoteStopped === true) {
        const proveLocalStopped =
          ctx.deps.fixtures?.proveLocalStopped ?? proveVerificationRunLocalStopped
        await proveLocalStopped(ctx.container.dockerId, ctx.run.id).catch(() => {})
        await recordRemoteDriverLaneState(
          placed.binding.operationId,
          placed.binding.generation,
          'released',
          ctx.deps.pool,
        ).catch(() => {})
      }
      ctx.relays.delete(caseLane)
      throw err
    }

    const handle: VerificationSubLaneHandle = {
      caseLane,
      operationId: placed.binding.operationId,
      generation: placed.binding.generation,
      taskRoot: placed.spec.manifest.root,
      laneCwd: workerOpened.laneCwd,
      binding: placed.binding,
      spec: placed.spec,
      sshTarget: placed.sshTarget,
      relay,
      host,
      receipts: receiptsForLane,
      closed: false,
    }
    ctx.openLanes.add(handle)
    return handle
  }

  const startSubLaneTurn = async (
    lane: VerificationSubLaneHandle,
    turnIndex: number,
    prompt: string,
    opts?: { readonly barrierMode?: 'none' | 'hold_until_release' },
  ) => {
    ctx.checkCancelled()
    const requestId = verificationTurnRequestId(ctx.run.id, lane.caseLane, turnIndex)
    await admitVerificationTurnBudget(ctx.deps.pool, {
      runId: ctx.run.id, requestId, runPolicy: ctx.policy, profileId: ctx.run.profileId,
    })

    const snapshot = await ctx.verifyCatalog.assertFresh()
    const d = snapshot.resolve(ctx.canonicalModel)
    need(d !== null && d !== undefined, 'REMOTE_VERIFICATION_MODEL_MISSING')

    const turnKey = randomBytes(32).toString('hex')
    const dispatchId = randomUUID()
    const admit = await admitDispatchTx(ctx.deps.pool, {
      dispatchId,
      userId: BigInt(ctx.policy.uid),
      sessionId: lane.binding.sessionKey,
      clientMessageId: requestId,
      agentId: 'main',
      model: ctx.canonicalModel,
      requestHash: remoteCanonicalSha256({ prompt, caseLane: lane.caseLane, turnIndex }),
      billingRequestId: requestId,
      ownerId: lane.operationId,
      anchorSeq: null,
      agentContainerId: Number(lane.binding.containerDbId),
      runtimeKind: 'docker',
    })
    need(admit.kind === 'admitted', `REMOTE_VERIFICATION_DISPATCH_CONFLICT:${admit.kind}`)

    const executionBackend = {
      kind: 'remote-driver-v4' as const,
      version: 4 as const,
      driverId: ctx.reg.driverId,
      driverVersion: ctx.reg.driverVersion,
      engineId: ctx.reg.engineId,
      authorityEngine: ctx.reg.authorityEngine,
      operationId: lane.operationId,
      generation: lane.generation,
      sessionKey: lane.binding.sessionKey,
      profileId: lane.binding.profileId,
      authEpoch: lane.binding.authEpoch,
    }

    const signed = ctx.deps.signer.signBundle(
      {
        uid: ctx.policy.uid,
        containerId: Number(lane.binding.containerDbId),
        connectionChallenge: `v4-verify-${ctx.run.id}`,
        canonicalModel: ctx.canonicalModel,
        engine: ctx.reg.authorityEngine as 'codex' | 'ccb',
        auxModels: [],
        executionRevision: snapshot.executionRevision,
        securityEpoch: Number(snapshot.securityEpoch),
        billingRequestId: requestId,
        executionBackend,
        executionDescriptor: {
          capabilityProfile: d.capabilityProfile as never,
          capabilitySchemaVersion: d.capabilitySchemaVersion,
          contextWindow: d.contextWindow,
          supportedEfforts: [...d.capabilityProfile.reasoning.supported],
          ...(d.capabilityProfile.reasoning.codexModelDefault === null
            ? {}
            : { codexDefaultEffort: d.capabilityProfile.reasoning.codexModelDefault }),
          supportsVision: false,
        },
      },
      { leaseTtlMs: 10 * 60_000 },
    )

    await bindAuthorityTurnDispatch(ctx.deps.pool, {
      authorityTurnId: signed.payload.authorityTurnId,
      dispatchId: admit.dispatch.dispatchId,
      userId: BigInt(ctx.policy.uid),
      sessionId: lane.binding.sessionKey,
      dispatchModel: ctx.canonicalModel,
      canonicalModel: ctx.canonicalModel,
      attemptNo: admit.dispatch.attemptNo,
      ownerId: admit.dispatch.ownerId ?? lane.operationId,
      leaseEpoch: admit.dispatch.leaseEpoch,
      agentContainerId: Number(lane.binding.containerDbId),
      runtimeKind: 'docker',
    })

    const hb = setInterval(() => {
      void heartbeatLease(ctx.deps.pool, {
        dispatchId: admit.dispatch.dispatchId,
        ownerId: admit.dispatch.ownerId ?? lane.operationId,
        leaseEpoch: admit.dispatch.leaseEpoch,
      }).catch(() => {})
    }, 25_000)
    hb.unref()
    ctx.activeHeartbeats.add(hb)

    const started = ctx.workerCtrl.startTurn({
      laneId: lane.caseLane,
      prompt,
      requestId,
      turnKey,
      authority: signed.bundle.authority,
      lease: signed.bundle.lease,
      executionDescriptor: {
        executionBackend,
        canonicalModel: ctx.canonicalModel,
        contextWindow: d.contextWindow,
        capabilityZero: d.capabilityProfile.ccb.capabilityZero,
        supportsThinking: d.capabilityProfile.ccb.supportsThinking,
        supportsVision: false,
        supportedEfforts: [...d.capabilityProfile.reasoning.supported],
      },
      barrierMode: opts?.barrierMode,
    })

    return {
      requestId,
      waitSubmitted: started.waitSubmitted,
      waitDone: async (): Promise<VerificationTurnResult> => {
        try {
          const res = await started.waitDone()
          await casToTerminal(ctx.deps.pool, {
            dispatchId: admit.dispatch.dispatchId,
            expectedEpoch: admit.dispatch.leaseEpoch,
            outcome: resolveVerificationTurnOutcome(res.summary?.isError, requestId, lane.receipts),
          }).catch(() => {})
          return { ...res, receipts: lane.receipts.slice() }
        } catch (err) {
          await casToTerminal(ctx.deps.pool, {
            dispatchId: admit.dispatch.dispatchId,
            expectedEpoch: admit.dispatch.leaseEpoch,
            outcome: 'interrupted',
          }).catch(() => {})
          throw err
        } finally {
          clearInterval(hb)
          ctx.activeHeartbeats.delete(hb)
        }
      },
    }
  }

  return { closeSubLane, openSubLane, startSubLaneTurn, beginUnobservedWriteCheck }
}
