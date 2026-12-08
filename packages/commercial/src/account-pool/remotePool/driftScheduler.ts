/**
 * Leader scheduler for `remote-driver-v4` lease reaping, probe drift checks, and bounded
 * authorized auto-reverification (`OCV5-749`, R12).
 */
import type { RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import type { RemotePoolProbeOutput, RemotePoolProbeSpec } from '@openclaude/gateway/remote-pool'
import { type RemoteProbeSnapshot, validateRemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { configRegistry } from '../../configRegistry/index.js'
import {
  claimDriverVerificationRun,
  reapExpiredDriverVerificationRuns,
  recordProductionDriverProbeSnapshot,
} from './driftCoordinator.js'
import { executeLiveRemoteDriverProbe } from './liveProbe.js'
import {
  type NodeRttProbeFn,
  measureNodeTransportRtt,
  reconcileRemoteProfileSlotCounts,
  recordNodeTransportRtt,
} from './nodeRttProbe.js'
import { computeProductionConformanceSuiteDigest } from './profileCutover.js'
import { assertVerificationRunAuthorized, loadVerificationPolicy } from './verificationBudget.js'
import { syncProfileOffersCatalogState } from './verificationCatalog.js'
import {
  type DriverVerificationExecutorDeps,
  executeDriverVerificationRun,
} from './verificationExecutor.js'

const DEFAULT_INTERVAL_MS = 4 * 60_000
const DEFAULT_INITIAL_DELAY_MS = 30_000
const DEFAULT_DRIFT_CONFIRM_RETRIES = 1

const ANTIGRAVITY_SYNTHETIC_FALLBACK_MODEL_IDS: readonly string[] = [
  'gemini-4-carbon',
  'gemini-4-carbon-high',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-hydrogen',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-xhigh',
]

/**
 * Detects the synthetic 2-model fallback (`gemini-4-carbon`, `gemini-4-hydrogen` expanded via
 * `BASE_TO_VARIANTS`) emitted by `antigravity_probe.py` when `agy models` transiently fails or
 * returns empty output while `agy --version` succeeds.
 */
export function isAntigravitySyntheticFallbackSnapshot(
  snapshot: RemoteProbeSnapshot,
): boolean {
  if (snapshot.driverId !== 'antigravity') return false
  if (snapshot.models.length !== ANTIGRAVITY_SYNTHETIC_FALLBACK_MODEL_IDS.length) {
    return false
  }
  const sortedIds = snapshot.models.map((m) => m.upstreamModelId).sort()
  for (let i = 0; i < ANTIGRAVITY_SYNTHETIC_FALLBACK_MODEL_IDS.length; i += 1) {
    if (sortedIds[i] !== ANTIGRAVITY_SYNTHETIC_FALLBACK_MODEL_IDS[i]) {
      return false
    }
  }
  return true
}

function hasVerifiedNonFallbackSnapshot(profileRow: Record<string, unknown> | undefined): boolean {
  if (!profileRow || !profileRow.probe_snapshot || typeof profileRow.probe_snapshot !== 'object') {
    return false
  }
  try {
    const prev = validateRemoteProbeSnapshot(profileRow.probe_snapshot)
    return prev.models.length > 0 && !isAntigravitySyntheticFallbackSnapshot(prev)
  } catch {
    return false
  }
}

export interface RemoteDriverDriftSchedulerDeps {
  readonly pool: Pool
  readonly executorDeps?: DriverVerificationExecutorDeps
  readonly probeHostFactory?: (
    target: RemoteCcTarget,
    spec: RemotePoolProbeSpec,
  ) => { probe(context: Record<string, unknown>): Promise<RemotePoolProbeOutput> }
  readonly probeExecutor?: typeof executeLiveRemoteDriverProbe
  readonly nodeRttProbe?: NodeRttProbeFn
  readonly syncSlotCounts?: boolean
  readonly driftConfirmRetries?: number
  readonly keyDir?: string
  readonly registryPath?: string
  readonly suiteDigest?: string
  readonly intervalMs?: number
  readonly initialDelayMs?: number
  readonly leaseOwner?: string
  readonly skipCatalogSync?: boolean
  readonly log?: {
    info?: (msg: string, fields?: Record<string, unknown>) => void
    warn?: (msg: string, fields?: Record<string, unknown>) => void
  }
}

export interface RemoteDriverDriftSchedulerHandle {
  stop(): Promise<void>
  runOnce(): Promise<void>
}

export function startRemoteDriverDriftScheduler(
  deps: RemoteDriverDriftSchedulerDeps,
): RemoteDriverDriftSchedulerHandle {
  if (configRegistry.get<boolean>('remote_driver_drift_disabled')) {
    return {
      stop: async () => {},
      runOnce: async () => {},
    }
  }

  let stopped = false
  let inFlight: Promise<void> | null = null
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
  const initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
  const leaseOwner = deps.leaseOwner ?? `drift-scheduler-${process.pid}`
  const runProbe = deps.probeExecutor ?? executeLiveRemoteDriverProbe
  const shouldRefreshNodeRtt =
    deps.nodeRttProbe !== undefined ||
    (deps.probeExecutor === undefined && deps.probeHostFactory === undefined)
  const measureNodeRtt: NodeRttProbeFn = deps.nodeRttProbe ?? measureNodeTransportRtt
  const shouldSyncSlotCounts =
    deps.syncSlotCounts === true ||
    (deps.syncSlotCounts !== false &&
      deps.probeExecutor === undefined &&
      deps.probeHostFactory === undefined)
  const driftConfirmRetries = Math.max(
    0,
    Math.min(3, Math.floor(deps.driftConfirmRetries ?? DEFAULT_DRIFT_CONFIRM_RETRIES)),
  )

  const tick = async (): Promise<void> => {
    if (stopped || configRegistry.get<boolean>('remote_driver_drift_disabled')) return
    const suiteDigest = deps.suiteDigest ?? computeProductionConformanceSuiteDigest()

    await reapExpiredDriverVerificationRuns(deps.pool)

    const profiles = (
      await deps.pool.query<{ id: string; execution_ready: boolean }>(
        `SELECT p.id, p.execution_ready
           FROM remote_agent_profiles p
           JOIN remote_agent_nodes n ON n.id = p.node_id
          WHERE p.driver_id IS NOT NULL
            AND p.status IN ('active', 'degraded')
            AND p.disabled_by IS DISTINCT FROM 'admin'
            AND n.disabled_by IS DISTINCT FROM 'admin'
          ORDER BY p.last_probe_ok_at NULLS FIRST, p.updated_at ASC
          LIMIT 16`,
      )
    ).rows

    const refreshedNodes = new Set<string>()
    for (const p of profiles) {
      if (stopped) return
      try {
        let probed = await runProbe(
          deps.pool,
          {
            profileId: p.id,
            keyDir: deps.keyDir,
            registryPath: deps.registryPath,
          },
          { probeHostFactory: deps.probeHostFactory },
        )

        const prevNonFallback = hasVerifiedNonFallbackSnapshot(probed.profileRow)
        if (p.execution_ready && !probed.matchedVerifiedFingerprint && driftConfirmRetries > 0) {
          // Confirm an unexpected drift on an already-verified profile before flipping
          // `execution_ready = FALSE`, disabling `model_catalog`, and bumping security epoch.
          let confirmedConsistent = true
          for (let attempt = 1; attempt <= driftConfirmRetries; attempt += 1) {
            if (stopped) return
            const retryProbed = await runProbe(
              deps.pool,
              {
                profileId: p.id,
                keyDir: deps.keyDir,
                registryPath: deps.registryPath,
              },
              { probeHostFactory: deps.probeHostFactory },
            )
            if (retryProbed.matchedVerifiedFingerprint) {
              deps.log?.warn?.(
                'remoteDriverDrift transient probe mismatch recovered on confirmation retry',
                {
                  profileId: p.id,
                  attempt,
                  firstFingerprint: probed.probeFingerprint,
                  recoveredFingerprint: retryProbed.probeFingerprint,
                },
              )
              probed = retryProbed
              confirmedConsistent = true
              break
            }
            if (retryProbed.probeFingerprint !== probed.probeFingerprint) {
              deps.log?.warn?.(
                'remoteDriverDrift ignored unstable non-verified probe fingerprint',
                {
                  profileId: p.id,
                  attempt,
                  firstFingerprint: probed.probeFingerprint,
                  retryFingerprint: retryProbed.probeFingerprint,
                },
              )
              confirmedConsistent = false
              break
            }
            probed = retryProbed
          }
          if (!confirmedConsistent) {
            continue
          }
        }

        if (
          !probed.matchedVerifiedFingerprint &&
          prevNonFallback &&
          isAntigravitySyntheticFallbackSnapshot(probed.snapshot)
        ) {
          deps.log?.warn?.('remoteDriverDrift ignored synthetic antigravity fallback probe', {
            profileId: p.id,
            fingerprint: probed.probeFingerprint,
            verifiedFingerprint: probed.profileRow.verified_fingerprint ?? null,
          })
          continue
        }

        const recorded = await recordProductionDriverProbeSnapshot(deps.pool, {
          profileId: p.id,
          snapshot: probed.snapshot,
          policySha256: probed.policySha256,
          suiteDigest,
        })
        if (shouldRefreshNodeRtt && probed.nodeId && !refreshedNodes.has(probed.nodeId)) {
          refreshedNodes.add(probed.nodeId)
          const sshHost =
            typeof probed.profileRow?.ssh_host === 'string' ? probed.profileRow.ssh_host : ''
          const sshPort = Number(probed.profileRow?.ssh_port ?? 22)
          const rtt = sshHost
            ? await measureNodeRtt({ sshHost, sshPort }).catch(() => null)
            : null
          await recordNodeTransportRtt(deps.pool, {
            nodeId: probed.nodeId,
            rttMsP50: rtt?.rttMsP50 ?? null,
            rttMsP95: rtt?.rttMsP95 ?? null,
          }).catch(() => {})
        }
        if (shouldSyncSlotCounts) {
          await reconcileRemoteProfileSlotCounts(deps.pool, p.id).catch(() => {})
        }
        if (!deps.skipCatalogSync && recorded.executionReady !== p.execution_ready) {
          await syncProfileOffersCatalogState(deps.pool, p.id)
        }
      } catch (err) {
        deps.log?.warn?.('remoteDriverDrift probe refresh failed', {
          profileId: p.id,
          error: String(err),
        })
      }
    }

    if (stopped || !deps.executorDeps) return

    const policy = await loadVerificationPolicy(deps.pool)
    if (!policy.autoVerifyEnabled) return

    const claimed = await claimDriverVerificationRun(deps.pool, {
      leaseOwner,
      allowManual: false,
      maxAttempts: 2,
    })
    if (!claimed) return

    try {
      await assertVerificationRunAuthorized(deps.pool, claimed.id, {
        allowManualUnbound: false,
      })
      await executeDriverVerificationRun(deps.executorDeps, {
        id: claimed.id,
        nodeId: claimed.nodeId,
        profileId: claimed.profileId,
        driverId: claimed.driverId,
        engineId: claimed.engineId,
        targetFingerprint: claimed.targetFingerprint,
        driverDigest: claimed.driverDigest,
        coreDigest: claimed.coreDigest,
        suiteDigest: claimed.suiteDigest ?? suiteDigest,
        readyGeneration: claimed.readyGeneration,
        leaseOwner: claimed.leaseOwner ?? leaseOwner,
      })
      if (!deps.skipCatalogSync) {
        await syncProfileOffersCatalogState(deps.pool, claimed.profileId)
      }
    } catch (err) {
      deps.log?.warn?.('remoteDriverDrift auto-reverify failed', {
        runId: claimed.id,
        error: String(err),
      })
    }
  }

  const scheduleTick = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inFlight) return inFlight
    inFlight = tick()
      .catch((err) => {
        deps.log?.warn?.('remoteDriverDrift tick error', { error: String(err) })
      })
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }

  let intervalTimer: ReturnType<typeof setInterval> | undefined
  const initialTimer = setTimeout(() => {
    if (stopped) return
    void scheduleTick()
    intervalTimer = setInterval(() => {
      void scheduleTick()
    }, intervalMs)
    intervalTimer.unref()
  }, initialDelayMs)
  initialTimer.unref()

  return {
    runOnce: () => scheduleTick(),
    stop: async () => {
      stopped = true
      clearTimeout(initialTimer)
      if (intervalTimer) clearInterval(intervalTimer)
      if (inFlight) await inFlight
    },
  }
}
