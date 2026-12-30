/**
 * Leader scheduler for `remote-driver-v4` lease reaping, probe drift checks, and bounded
 * authorized auto-reverification (`OCV5-749`, R12).
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { RemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'
import type { RemotePoolProbeOutput, RemotePoolProbeSpec } from '@openclaude/gateway/remote-pool'
import { type RemoteProbeSnapshot, validateRemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool } from 'pg'
import { isCommercialDeployment, isCommercialRemotePoolEnabled } from '../../configRegistry/modelAvailability.js'
import { configRegistry } from '../../configRegistry/index.js'
import { defaultCutoverInFlightTracker as cutover } from '../../logging/cutoverInFlight.js'
import {
  claimDriverVerificationRun,
  completeProductionDriverVerificationRun,
  extractRemoteProbeErrorCode,
  isRemoteProbeDigestMismatchError,
  reapExpiredDriverVerificationRuns,
  recordProductionDriverProbeFailure,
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
import { loadRemoteDriverRegistry } from './registry.js'
import { verifySandboxRedProofForDriver } from './sandboxRedProof.js'
import {
  assertVerificationRunAuthorized,
  authorizeProfileInVerificationPolicy,
  loadVerificationPolicy,
  type RemoteDriverVerificationPolicy,
} from './verificationBudget.js'
import { syncProfileOffersCatalogState } from './verificationCatalog.js'
import { queueRecoveredRuntimeVerification, type RuntimeRetryTarget } from './verificationRuntimeRetry.js'
import {
  type DriverVerificationExecutorDeps,
  executeDriverVerificationRun,
} from './verificationExecutor.js'

const DEFAULT_INTERVAL_MS = 4 * 60_000
const DEFAULT_INITIAL_DELAY_MS = 30_000
const DEFAULT_DRIFT_CONFIRM_RETRIES = 1
const DEFAULT_BUNDLE_SYNC_COOLDOWN_MS = 10 * 60_000
const DEFAULT_BUNDLE_SYNC_TIMEOUT_MS = 90_000
const DEFAULT_REMOTE_V4_SYNC_CONFIG_PATH = '/etc/openclaude/remote-v4-sync-nodes.json'

const execFileAsync = promisify(execFile)

export type RemoteDriverBundleSyncer = (input: {
  nodeId: string
  nodeLabel: string
  profileId: string
  errorCode: string
}) => Promise<{ synced: boolean; detail?: string }>

function resolveDefaultBundleSyncScriptPath(): string {
  return fileURLToPath(
    new URL('../../../../../scripts/agent-remote/sync-v4-nodes.py', import.meta.url),
  )
}

function createDefaultBundleSyncer(syncScriptPath: string): RemoteDriverBundleSyncer {
  return async ({ nodeLabel }) => {
    const trimmedLabel = nodeLabel.trim()
    if (!trimmedLabel) {
      return { synced: false, detail: 'missing_node_label' }
    }
    if (!existsSync(syncScriptPath)) {
      return { synced: false, detail: `sync_script_not_found:${syncScriptPath}` }
    }
    try {
      const { stdout, stderr } = await execFileAsync(
        'python3',
        [syncScriptPath, '--node', trimmedLabel, '--force', '--json'],
        { timeout: DEFAULT_BUNDLE_SYNC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      )
      const trimmedOut = String(stdout ?? '').trim()
      if (trimmedOut) {
        try {
          const parsed = JSON.parse(trimmedOut) as {
            ok?: boolean
            skipped?: string
            error?: string
            results?: Array<{ label?: string; status?: string; ok?: boolean; error?: string }>
          }
          if (parsed.skipped) {
            return { synced: false, detail: parsed.skipped }
          }
          const results = Array.isArray(parsed.results) ? parsed.results : []
          const matched = results.find(
            (r) =>
              r && r.ok === true && (r.status === 'synced' || r.status === 'skipped_up_to_date'),
          )
          if (parsed.ok === true && matched) {
            return { synced: true, detail: matched.status ?? 'synced' }
          }
          const firstErr = parsed.error ?? results.find((r) => r && r.error)?.error
          return { synced: false, detail: firstErr ?? 'sync_reported_not_synced' }
        } catch {
          return { synced: true, detail: trimmedOut.slice(0, 200) }
        }
      }
      return {
        synced: false,
        detail: String(stderr ?? '').trim().slice(0, 200) || 'empty_sync_output',
      }
    } catch (err: any) {
      const rawStdout = typeof err?.stdout === 'string' ? err.stdout.trim() : ''
      if (rawStdout) {
        try {
          const parsed = JSON.parse(rawStdout) as {
            error?: string
            results?: Array<{ error?: string }>
          }
          const firstErr = parsed.error ?? parsed.results?.find((r) => r?.error)?.error
          if (firstErr) {
            return { synced: false, detail: String(firstErr).slice(0, 300) }
          }
        } catch {
          // fall through to stderr / message
        }
      }
      const detail =
        (typeof err?.stderr === 'string' && err.stderr.trim()) ||
        (err instanceof Error ? err.message : String(err))
      return { synced: false, detail: detail.slice(0, 300) }
    }
  }
}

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

const SHA256_HEX_RE = /^[a-f0-9]{64}$/

interface VerifiedPolicySyncCandidate {
  readonly profileId: string
  readonly driverId: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly policySha256: string
  readonly accountFingerprint: string | null
  readonly observedAuthEpoch: string | null
}

async function syncVerifiedPolicySha256Bindings(input: {
  readonly pool: Pool
  readonly policy: RemoteDriverVerificationPolicy
  readonly candidates: readonly VerifiedPolicySyncCandidate[]
  readonly suiteDigest: string
  readonly proofPath?: string
  readonly verifySandboxRedProof?: typeof verifySandboxRedProofForDriver
  readonly closing: () => boolean
  readonly log?: RemoteDriverDriftSchedulerDeps['log']
}): Promise<RemoteDriverVerificationPolicy> {
  let policy = input.policy
  const verifyProof = input.verifySandboxRedProof ?? verifySandboxRedProofForDriver
  for (const target of input.candidates) {
    if (input.closing()) break
    const bound = policy.authorizedProfiles[target.profileId]
    if (
      !bound ||
      bound.driverId !== target.driverId ||
      bound.accountFingerprint === null ||
      bound.accountFingerprint !== target.accountFingerprint ||
      bound.authEpoch === null ||
      bound.authEpoch !== target.observedAuthEpoch ||
      bound.policySha256 === target.policySha256 ||
      !SHA256_HEX_RE.test(target.policySha256)
    ) {
      continue
    }
    try {
      verifyProof({
        driverId: target.driverId,
        expectedDriverDigest: target.driverDigest,
        expectedCoreDigest: target.coreDigest,
        expectedSuiteDigest: input.suiteDigest,
        expectedPolicySha256: target.policySha256,
        ...(input.proofPath ? { proofPath: input.proofPath } : {}),
      })
    } catch (err) {
      input.log?.warn?.('remoteDriverDrift skipped policySha256 sync: sandbox red proof invalid', {
        profileId: target.profileId,
        driverId: target.driverId,
        error: extractRemoteProbeErrorCode(err),
      })
      continue
    }
    try {
      policy = await authorizeProfileInVerificationPolicy(
        input.pool,
        {
          ...bound,
          policySha256: target.policySha256,
          authorizedAt: new Date().toISOString(),
        },
        async (_tx, current) => {
          const lockedBound = current.authorizedProfiles[target.profileId]
          if (
            !current.autoVerifyEnabled ||
            !lockedBound ||
            lockedBound.driverId !== bound.driverId ||
            lockedBound.accountFingerprint === null ||
            lockedBound.accountFingerprint !== target.accountFingerprint ||
            lockedBound.authEpoch === null ||
            lockedBound.authEpoch !== target.observedAuthEpoch ||
            lockedBound.policySha256 !== bound.policySha256
          ) {
            throw new Error('REMOTE_VERIFICATION_POLICY_BINDING_CHANGED')
          }
        },
      )
      input.log?.info?.('remoteDriverDrift auto-synced verified policySha256 binding', {
        profileId: target.profileId,
        driverId: target.driverId,
        previousPolicySha256: bound.policySha256,
        policySha256: target.policySha256,
      })
    } catch (err) {
      input.log?.warn?.('remoteDriverDrift failed to persist verified policySha256 sync', {
        profileId: target.profileId,
        driverId: target.driverId,
        error: extractRemoteProbeErrorCode(err),
      })
    }
  }
  return policy
}

export interface RemoteDriverDriftSchedulerDeps {
  readonly pool: Pool
  readonly executorDeps?: DriverVerificationExecutorDeps
  readonly probeHostFactory?: (
    target: RemoteCcTarget,
    spec: RemotePoolProbeSpec,
  ) => { probe(context: Record<string, unknown>): Promise<RemotePoolProbeOutput> }
  readonly probeExecutor?: typeof executeLiveRemoteDriverProbe
  readonly bundleSyncer?: RemoteDriverBundleSyncer
  readonly bundleSyncCooldownMs?: number
  readonly nodeRttProbe?: NodeRttProbeFn
  readonly syncSlotCounts?: boolean
  readonly driftConfirmRetries?: number
  readonly keyDir?: string
  readonly registryPath?: string
  readonly suiteDigest?: string
  readonly proofPath?: string
  readonly verifySandboxRedProof?: typeof verifySandboxRedProofForDriver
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
  const bundleSyncCooldownMs = Math.max(
    0,
    Math.floor(deps.bundleSyncCooldownMs ?? DEFAULT_BUNDLE_SYNC_COOLDOWN_MS),
  )
  const lastNodeBundleSyncAt = new Map<string, number>()
  const allowDefaultBundleSyncer =
    !isCommercialDeployment() &&
    deps.bundleSyncer === undefined &&
    deps.probeExecutor === undefined &&
    deps.probeHostFactory === undefined
  const defaultSyncScriptPath = resolveDefaultBundleSyncScriptPath()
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

  // Process-local probes and verifications cannot move to the other leader.
  // Yield at work boundaries, but always finish/clean up an already claimed run.
  const closing = () => stopped || cutover.isFencing()
  const tick = async (): Promise<void> => {
    if (stopped || configRegistry.get<boolean>('remote_driver_drift_disabled')) return
    if (isCommercialDeployment() && !isCommercialRemotePoolEnabled(1)) return
    const suiteDigest = deps.suiteDigest ?? computeProductionConformanceSuiteDigest()

    await reapExpiredDriverVerificationRuns(deps.pool)

    const profiles = (
      await deps.pool.query<{
        id: string
        execution_ready: boolean
        node_id?: string | null
        node_label?: string | null
        driver_id?: string | null
      }>(
        `SELECT p.id, p.execution_ready, p.node_id, n.label AS node_label, p.driver_id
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
    const runtimeRetries: RuntimeRetryTarget[] = []
    const policySyncCandidates: VerifiedPolicySyncCandidate[] = []
    for (const p of profiles) {
      if (closing()) return
      let syncFailureDetail: string | undefined
      try {
        let probed: Awaited<ReturnType<typeof runProbe>>
        try {
          probed = await runProbe(
            deps.pool,
            {
              profileId: p.id,
              keyDir: deps.keyDir,
              registryPath: deps.registryPath,
            },
            { probeHostFactory: deps.probeHostFactory },
          )
        } catch (initialErr) {
          const initialErrorCode = extractRemoteProbeErrorCode(initialErr)
          if (isRemoteProbeDigestMismatchError(initialErr)) {
            const activeBundleSyncer =
              deps.bundleSyncer ??
              (allowDefaultBundleSyncer && existsSync(DEFAULT_REMOTE_V4_SYNC_CONFIG_PATH)
                ? createDefaultBundleSyncer(defaultSyncScriptPath)
                : undefined)
            const nodeId = typeof p.node_id === 'string' ? p.node_id : ''
            const nodeLabel = typeof p.node_label === 'string' ? p.node_label : ''
            const cooldownKey = nodeId || nodeLabel || p.id
            const nowMs = Date.now()
            const lastSyncAt = lastNodeBundleSyncAt.get(cooldownKey)
            const inCooldown =
              lastSyncAt !== undefined && nowMs - lastSyncAt < bundleSyncCooldownMs

            if (!closing() && activeBundleSyncer && !inCooldown && (nodeId || nodeLabel)) {
              lastNodeBundleSyncAt.set(cooldownKey, nowMs)
              let syncRes: { synced: boolean; detail?: string }
              try {
                syncRes = await activeBundleSyncer({
                  nodeId,
                  nodeLabel,
                  profileId: p.id,
                  errorCode: initialErrorCode,
                })
              } catch (syncErr) {
                syncRes = { synced: false, detail: String(syncErr) }
              }

              if (syncRes.synced) {
                deps.log?.info?.('remoteDriverDrift auto-synced remote v4 bundle; retrying probe', {
                  profileId: p.id,
                  nodeId,
                  nodeLabel,
                  errorCode: initialErrorCode,
                  detail: syncRes.detail ?? null,
                })
                try {
                  probed = await runProbe(
                    deps.pool,
                    {
                      profileId: p.id,
                      keyDir: deps.keyDir,
                      registryPath: deps.registryPath,
                    },
                    { probeHostFactory: deps.probeHostFactory },
                  )
                } catch (retryErr) {
                  syncFailureDetail = syncRes.detail
                    ? `auto-sync ok (${syncRes.detail}) but retry failed`
                    : 'auto-sync ok but retry failed'
                  throw retryErr
                }
              } else {
                syncFailureDetail = syncRes.detail ?? 'sync_failed'
                deps.log?.warn?.('remoteDriverDrift auto bundle sync failed', {
                  profileId: p.id,
                  nodeId,
                  nodeLabel,
                  errorCode: initialErrorCode,
                  detail: syncFailureDetail,
                })
                throw initialErr
              }
            } else {
              throw initialErr
            }
          } else {
            throw initialErr
          }
        }

        const prevNonFallback = hasVerifiedNonFallbackSnapshot(probed.profileRow)
        if (p.execution_ready && !probed.matchedVerifiedFingerprint && driftConfirmRetries > 0) {
          // Confirm an unexpected drift on an already-verified profile before flipping
          // `execution_ready = FALSE`, disabling `model_catalog`, and bumping security epoch.
          let confirmedConsistent = true
          for (let attempt = 1; attempt <= driftConfirmRetries; attempt += 1) {
            if (closing()) return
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

        const observedAuthEpoch = probed.profileRow.auth_epoch ?? null
        const recorded = await recordProductionDriverProbeSnapshot(deps.pool, {
          profileId: p.id,
          snapshot: probed.snapshot,
          observedAuthEpoch,
          policySha256: probed.policySha256,
          suiteDigest,
        })
        const probeHealthy =
          probed.snapshot.authPresent &&
          probed.snapshot.accountObserved &&
          probed.snapshot.models.length > 0
        if (probeHealthy && (!recorded.executionReady || recorded.drifted)) {
          policySyncCandidates.push({
            profileId: p.id,
            driverId: probed.driverId,
            driverDigest: probed.driverDigest,
            coreDigest: probed.coreDigest,
            policySha256: probed.policySha256,
            accountFingerprint:
              typeof probed.profileRow.account_fingerprint === 'string' &&
              probed.profileRow.account_fingerprint.length > 0
                ? probed.profileRow.account_fingerprint
                : null,
            observedAuthEpoch:
              observedAuthEpoch !== null && observedAuthEpoch !== undefined
                ? String(observedAuthEpoch)
                : null,
          })
        }
        if (
          probeHealthy && !recorded.executionReady && !recorded.drifted && !recorded.verificationRunId
        ) {
          runtimeRetries.push({ ...recorded, observedAuthEpoch })
        }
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
        // Placement already requires execution_ready AND an exact verified
        // fingerprint. Do not turn a healthy code-only recheck into a global
        // revocation: catalog disable would invalidate every in-flight lease.
        // Real drift (including a second drift during verification), failed
        // or reaped runs and recovery still reconcile the catalog as usual.
        if (!deps.skipCatalogSync && (recorded.bundleReverification || recorded.cliReverification)) {
          const kind = recorded.cliReverification ? 'CLI' : 'bundle'
          deps.log?.info?.(`remoteDriverDrift ${kind} recheck: holding catalog until verification`, {
            profileId: p.id, generation: recorded.readyGeneration, runId: recorded.verificationRunId,
          })
        } else if (!deps.skipCatalogSync && (
          recorded.executionReady !== p.execution_ready || recorded.drifted ||
          (!recorded.executionReady && !recorded.verificationRunId)
        )) {
          await syncProfileOffersCatalogState(deps.pool, p.id)
        }
      } catch (err) {
        const errorCode = extractRemoteProbeErrorCode(err)
        const digestMismatch = isRemoteProbeDigestMismatchError(err)
        const errMsg = err instanceof Error ? err.message : String(err)
        const errorDetail = syncFailureDetail
          ? `${errMsg} (auto-sync: ${syncFailureDetail})`
          : errMsg
        let alertDedupeSuffix: string | undefined
        if (digestMismatch) {
          try {
            const regMap = loadRemoteDriverRegistry(deps.registryPath)
            const reg = p.driver_id ? regMap.get(String(p.driver_id)) : undefined
            if (reg) {
              alertDedupeSuffix =
                errorCode === 'REMOTE_PROBE_CORE_DIGEST_MISMATCH'
                  ? reg.coreDigest
                  : reg.driverDigest
            }
          } catch {
            // Omit expected digest suffix when registry is unavailable
          }
        }
        try {
          const failureRecorded = await recordProductionDriverProbeFailure(deps.pool, {
            profileId: p.id,
            errorCode,
            errorDetail,
            markNotReady: digestMismatch,
            alertDedupeSuffix,
          })
          if ((failureRecorded.executionReadyChanged || digestMismatch) && !deps.skipCatalogSync) {
            await syncProfileOffersCatalogState(deps.pool, p.id)
          }
        } catch (recordErr) {
          deps.log?.warn?.('remoteDriverDrift failed to persist probe failure', {
            profileId: p.id,
            errorCode,
            error: String(recordErr),
          })
        }
        deps.log?.warn?.('remoteDriverDrift probe refresh failed', {
          profileId: p.id,
          errorCode,
          error: String(err),
        })
      }
    }

    if (closing() || !deps.executorDeps) return

    let policy = await loadVerificationPolicy(deps.pool)
    if (closing() || !policy.autoVerifyEnabled) return
    if (policySyncCandidates.length > 0) {
      policy = await syncVerifiedPolicySha256Bindings({
        pool: deps.pool,
        policy,
        candidates: policySyncCandidates,
        suiteDigest,
        proofPath: deps.proofPath,
        verifySandboxRedProof: deps.verifySandboxRedProof,
        closing,
        log: deps.log,
      })
      if (closing()) return
    }
    for (const target of runtimeRetries) {
      try {
        const runId = await queueRecoveredRuntimeVerification(
          deps.pool, deps.executorDeps, policy, target, suiteDigest, closing,
        )
        if (runId) {
          deps.log?.info?.('remoteDriverDrift runtime recovered: queued recheck', {
            profileId: target.profileId, runId,
          })
          break
        }
      } catch (err) {
        deps.log?.warn?.('remoteDriverDrift runtime recovery deferred', {
          profileId: target.profileId, code: extractRemoteProbeErrorCode(err),
        })
      }
    }
    if (closing()) return

    const claimed = await claimDriverVerificationRun(deps.pool, {
      leaseOwner,
      allowManual: false,
      maxAttempts: 2,
    })
    if (!claimed) return
    let authorized = false

    try {
      await assertVerificationRunAuthorized(deps.pool, claimed.id, {
        allowManualUnbound: false,
      })
      authorized = true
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
    } catch (err) {
      // A rejected preflight never enters the executor's failure handler. Settle
      // only definitive denials under the original lease, not ambiguous I/O errors.
      if (!authorized && err instanceof Error && [
        'REMOTE_VERIFICATION_PROFILE_NOT_AUTHORIZED',
        'REMOTE_VERIFICATION_MODEL_NOT_ALLOWED',
        'REMOTE_VERIFICATION_DAILY_RUN_CAP_EXCEEDED',
        'REMOTE_VERIFICATION_POLICY_NOT_AUTHORIZED',
        'REMOTE_VERIFICATION_SPONSOR_DENIED',
      ].includes(err.message)) {
        await completeProductionDriverVerificationRun(deps.pool, {
          runId: claimed.id,
          leaseOwner: claimed.leaseOwner ?? leaseOwner,
          outcome: 'failed',
          errorCode: err.message,
          errorDetail: err.message,
        })
      }
      deps.log?.warn?.('remoteDriverDrift auto-reverify failed', {
        runId: claimed.id,
        error: String(err),
      })
    }
    // The executor persists a failed result and then throws. Reconcile both
    // outcomes now, not on a future successful probe: failed checks must end
    // the catalog hold even if the next probe never reaches the node.
    if (!deps.skipCatalogSync) {
      await syncProfileOffersCatalogState(deps.pool, claimed.profileId)
    }
  }

  const scheduleTick = (): Promise<void> => {
    if (inFlight) return inFlight
    if (closing()) return Promise.resolve()
    // Reserve synchronously before the first await: the fenced second readiness
    // probe must also see a tick admitted between preflight and fence.
    const release = cutover.begin('remoteDriverDrift')
    inFlight = tick()
      .catch((err) => {
        deps.log?.warn?.('remoteDriverDrift tick error', { error: String(err) })
      })
      .finally(() => {
        inFlight = null
        release()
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
