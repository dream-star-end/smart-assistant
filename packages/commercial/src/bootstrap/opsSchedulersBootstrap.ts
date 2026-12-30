import type { DurableCodexBilling } from '@openclaude/protocol'
import { startCursorAuthSyncActor } from '../account-pool/cursorMaterializer.js'
import { startCursorSandPreparationActor } from '../account-pool/cursorSandActor.js'
import { startCursorUsageSweeper } from '../account-pool/cursorUsageSweeper.js'
import { startGrokUsageSweeper } from '../account-pool/grokUsageSweeper.js'
import { startPoolRecoveryActor } from '../account-pool/policy/registry.js'
import { startRefreshEventsSweeper } from '../account-pool/refreshEventsSweeper.js'
import { startRemoteDriverDriftScheduler } from '../account-pool/remotePool/index.js'
import { startAlertScheduler } from '../admin/application/alerts.js'
import { startAuditRetentionSweeper } from '../admin/auditRetention.js'
import { LocalCasArtifactBlobStore } from '../agent-sandbox/artifactBlobStore.js'
import {
  createColdVolumeFileBlobStoreFromEnv,
  createColdVolumeFileRehydrator,
  registerDefaultColdVolumeFileRehydrator,
} from '../agent-sandbox/coldVolumeFiles.js'
import { startCronWakeScheduler } from '../agent-sandbox/cronWake.js'
import { personalGeneratedDrive } from '../agent-sandbox/selfhostGeneratedDrive.js'
import { commercialGeneratedGcs } from '../agent-sandbox/commercialGeneratedGcs.js'
import type { Mailer } from '../auth/mail.js'
import { reconcileBoxBillingBatch } from '../billing/boxBillingRecovery.js'
import {
  parseZeroChargeCutoff,
  startCursorAuditReconciler,
} from '../billing/cursorAuditReconciler.js'
import { startAntigravityTurnReconciler } from '../billing/durableAntigravityBilling.js'
import {
  DEFAULT_RECONCILE_INTERVAL_MS,
  MIN_INTERVAL_MS as FINALIZE_RECONCILER_MIN_INTERVAL_MS,
  resolveDurableWaiverAgeMs,
  resolveStuckThresholdMs,
  startFinalizeJournalReconciler,
} from '../billing/finalizeJournalReconciler.js'
import type { PreCheckRedis } from '../billing/preCheck.js'
import { recoverRemoteNativeTurnBilling } from '../billing/remoteNativeTurnBilling.js'
import { reclaimVanishedContainerOrphans } from '../billing/remoteOrphanReclaimer.js'
import type { CommercialConfig } from '../config.js'
import { isCommercialRemotePoolEnabled } from '../configRegistry/modelAvailability.js'
import { shouldStartConfiguredScheduler } from '../configRegistry/schedulerGate.js'
import { startConnectorSweeper } from '../connectors/sweeper.js'
import { getPool } from '../db/index.js'
import {
  resolveLegacyRetiredRetentionDays,
  resolveLiveFrameMaintenanceDisabled,
  resolveLiveFrameMaintenanceIntervalMs,
  resolveLiveFrameVacuumWatermarkRows,
  resolvePruneMaxBatches,
  resolveRetireMinAgeMs,
  resolveRetiredRetentionDays,
  startLiveFrameMaintenanceScheduler,
} from '../db/liveFrameMaintenanceScheduler.js'
import type {
  AutomaticRecoveryDecision,
  DispatchAdmissionBackend,
} from '../db/pgSessionsBackend.js'
import { closeRefusedRecoveryChains } from '../db/refusedRecoveryCards.js'
import {
  type R2CasBlobStoreOptions,
  createR2CasBlobStoreFromEnv,
} from '../db/sessions/r2CasBlobStore.js'
import {
  resolveTapeColdArchiveBatchTapes,
  resolveTapeColdArchiveEnabled,
  resolveTapeColdArchiveIntervalMs,
  resolveTapeColdArchiveOlderThanDays,
  resolveTapeColdVacuumWatermarkRows,
  startTapeColdArchiver,
} from '../db/sessions/tapeColdArchiver.js'
import { startTapeJobScheduler } from '../db/tapeJobScheduler.js'
import {
  type TapeColdBlobStore,
  readLocalCasObjectBySha256,
  registerDefaultTapeColdBlobStore,
} from '../db/tapePayloadCodec.js'
import type { LeaderBundle } from '../deploy/leaderBundle.js'
import {
  DEFAULT_SHUTDOWN_HANDOFF_BUDGET_MS,
  runShutdownDispatchHandoff,
  startTurnDispatchReconciler,
} from '../dispatch/turnDispatchReconciler.js'
import type { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import { startDesktopEnrollmentSweep } from '../http/desktopEnroll.js'
import type { BoxRemoteCleanupWorker } from '../http/proxy/boxRemoteCleanupWorker.js'
import { startInboxEmailScheduler } from '../inbox/email.js'
import { startOnboardingScheduler } from '../inbox/onboarding.js'
import { rootLogger } from '../logging/logger.js'
import { startPendingOrdersExpirer } from '../payment/pendingOrdersExpirer.js'
import type { WechatPayV3Client } from '../payment/wechat/client.js'
import type { SitePayService } from '../site-pay/service.js'
import { startSitePaySweeper } from '../site-pay/sweeper.js'
import {
  type IncidentReconcilerHandle,
  type IncidentSweeperHandle,
  assertSelfhealConfig,
  selfhealTickMs,
  startIncidentReconciler,
  startIncidentSweeper,
} from '../selfheal/index.js'
import type { UserChatBridgeHandler } from '../ws/userChatBridge.js'
import {
  type TrackSchedulerFn,
  parseSchedulerIntervalMs as parseInterval,
} from './leaderBundleBootstrap.js'
import {
  buildCronWakeSchedulerOptions,
  buildTapeJobSchedulerSetup,
  buildTurnDispatchReconcilerConfig,
  resolveConfirmedContainerRebuildAutoResumeEnabled,
  wireTapeSchedulerKick,
} from './v5WorkersBootstrap.js'

function registerAlertAndAuditMembers(args: {
  env: NodeJS.ProcessEnv
  leaderBundle: LeaderBundle
  trackScheduler: TrackSchedulerFn
  mailer: Mailer
}): void {
  const { env, leaderBundle, trackScheduler, mailer } = args
  if (env.COMMERCIAL_ALERTS_DISABLED !== '1') {
    leaderBundle.add({
      name: 'alert',
      domain: 'shared',
      start: () => {
        const tickMs = parseInterval(env.COMMERCIAL_ALERT_TICK_MS, 1000, 60_000)
        const h = trackScheduler(
          'alert',
          'shared',
          startAlertScheduler({ intervalMs: tickMs, runOnStart: false }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.COMMERCIAL_REFRESH_EVENTS_SWEEP_DISABLED !== '1') {
    leaderBundle.add({
      name: 'refreshEventsSweep',
      domain: 'shared',
      start: () => {
        const h = trackScheduler('refreshEventsSweep', 'shared', startRefreshEventsSweeper())
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.OC_DESKTOP_ENROLL_SWEEP_DISABLED !== '1') {
    leaderBundle.add({
      name: 'desktopEnrollSweep',
      domain: 'shared',
      start: () => {
        const h = trackScheduler('desktopEnrollSweep', 'shared', startDesktopEnrollmentSweep())
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.COMMERCIAL_AUDIT_RETENTION_SWEEP_DISABLED !== '1') {
    leaderBundle.add({
      name: 'auditRetentionSweep',
      domain: 'shared',
      start: () => {
        const h = trackScheduler(
          'auditRetentionSweep',
          'shared',
          startAuditRetentionSweeper({ runOnStart: true }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.COMMERCIAL_ONBOARDING_DISABLED !== '1') {
    leaderBundle.add({
      name: 'onboarding',
      domain: 'shared',
      start: () => {
        const intervalMs = parseInterval(env.COMMERCIAL_ONBOARDING_INTERVAL_MS, 5000, 60_000)
        const h = trackScheduler('onboarding', 'shared', startOnboardingScheduler({ intervalMs }))
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.COMMERCIAL_INBOX_EMAIL_DISABLED !== '1') {
    leaderBundle.add({
      name: 'inboxEmail',
      domain: 'shared',
      start: () => {
        const intervalMs = parseInterval(env.COMMERCIAL_INBOX_EMAIL_INTERVAL_MS, 5000, 30_000)
        const h = trackScheduler(
          'inboxEmail',
          'shared',
          startInboxEmailScheduler({ mailer, intervalMs }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
}

function registerPoolAndOrdersMembers(args: {
  env: NodeJS.ProcessEnv
  cfg: CommercialConfig
  runtimeChannel: string
  flavorIdentity: ReturnType<typeof assertFlavorIdentity>
  paymentEnabled: boolean
  wechatPay?: WechatPayV3Client
  sitePayService?: SitePayService
  leaderBundle: LeaderBundle
  trackScheduler: TrackSchedulerFn
}): void {
  const {
    env,
    cfg,
    runtimeChannel,
    flavorIdentity,
    paymentEnabled,
    wechatPay,
    sitePayService,
    leaderBundle,
    trackScheduler,
  } = args
  if (env.COMMERCIAL_COOLDOWN_RECOVERY_DISABLED !== '1') {
    leaderBundle.add({
      name: 'cooldownRecovery',
      domain: 'shared',
      start: () => {
        const intervalMs = parseInterval(env.COMMERCIAL_COOLDOWN_RECOVERY_INTERVAL_MS, 1000, 60_000)
        const h = trackScheduler(
          'cooldownRecovery',
          'shared',
          startPoolRecoveryActor({ intervalMs }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.COMMERCIAL_CURSOR_AUTH_SYNC_DISABLED !== '1') {
    leaderBundle.add({
      name: 'cursorAuthSync',
      domain: 'v5-owned',
      start: () => {
        const intervalMs = parseInterval(env.COMMERCIAL_CURSOR_AUTH_SYNC_INTERVAL_MS, 1000, 60_000)
        const preparation = trackScheduler(
          'cursorAuthSync',
          'v5-owned',
          startCursorSandPreparationActor(),
        )
        const h = trackScheduler(
          'cursorAuthSync',
          'v5-owned',
          startCursorAuthSyncActor({ intervalMs }),
        )
        return {
          stop: async () => {
            await Promise.all([h.stop(), preparation.stop()])
          },
        }
      },
    })
  }
  if (env.COMMERCIAL_CURSOR_USAGE_SWEEP_DISABLED !== '1') {
    leaderBundle.add({
      name: 'cursorUsageSweep',
      domain: 'v5-owned',
      start: () => {
        const intervalMs = parseInterval(
          env.COMMERCIAL_CURSOR_USAGE_SWEEP_INTERVAL_MS,
          60_000,
          60 * 60_000,
        )
        const h = trackScheduler(
          'cursorUsageSweep',
          'v5-owned',
          startCursorUsageSweeper({ intervalMs }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (env.COMMERCIAL_GROK_USAGE_SWEEP_DISABLED !== '1') {
    leaderBundle.add({
      name: 'grokUsageSweep',
      domain: 'v5-owned',
      start: () => {
        const intervalMs = parseInterval(
          env.COMMERCIAL_GROK_USAGE_SWEEP_INTERVAL_MS,
          60_000,
          60 * 60_000,
        )
        const h = trackScheduler(
          'grokUsageSweep',
          'v5-owned',
          startGrokUsageSweeper({ intervalMs }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (
    shouldStartConfiguredScheduler('pendingOrdersExpirer', {
      flavorIdentity,
      runtimeChannel,
      paymentEnabled,
    })
  ) {
    leaderBundle.add({
      name: 'pendingOrdersExpirer',
      domain: 'shared',
      start: () => {
        const intervalMs = parseInterval(
          env.COMMERCIAL_PENDING_ORDERS_EXPIRER_INTERVAL_MS,
          1000,
          60_000,
        )
        const h = trackScheduler(
          'pendingOrdersExpirer',
          'shared',
          startPendingOrdersExpirer({ intervalMs, wechatPay }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (
    sitePayService &&
    cfg.SITE_PAY_ENABLED !== false &&
    shouldStartConfiguredScheduler('sitePaySweeper', {
      flavorIdentity,
      runtimeChannel,
      paymentEnabled: paymentEnabled || Boolean(cfg.SITE_PAY_ENABLED),
    })
  ) {
    leaderBundle.add({
      name: 'sitePaySweeper',
      domain: 'shared',
      start: () => {
        const intervalMs =
          typeof cfg.SITE_PAY_SWEEPER_INTERVAL_MS === 'number' &&
          cfg.SITE_PAY_SWEEPER_INTERVAL_MS >= 5_000
            ? cfg.SITE_PAY_SWEEPER_INTERVAL_MS
            : 60_000
        const h = trackScheduler(
          'sitePaySweeper',
          'shared',
          startSitePaySweeper(sitePayService, {
            intervalMs,
            onError: (err) =>
              rootLogger.warn('[sitePaySweeper] tick failed', {
                err: err instanceof Error ? err.message : String(err),
              }),
          }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
}

export interface CoreOpsLeaderMembersDeps {
  env: NodeJS.ProcessEnv
  cfg: CommercialConfig
  runtimeChannel: string
  flavorIdentity: ReturnType<typeof assertFlavorIdentity>
  paymentEnabled: boolean
  wechatPay?: WechatPayV3Client
  sitePayService?: SitePayService
  leaderBundle: LeaderBundle
  trackScheduler: TrackSchedulerFn
  mailer: Mailer
  preCheckRedis: PreCheckRedis
  boxRemoteCleanup?: BoxRemoteCleanupWorker
  sessionsStoreGeneration: number
  recoveryDecisionBroadcastRef: {
    current: (userId: string, sessionId: string, decision: AutomaticRecoveryDecision) => void
  }
  tapeSchedulerKickRef: { current: () => void }
  settleTapeEngineBilling: (userId: bigint, billing: DurableCodexBilling) => Promise<void>
  bridgeSecret: string | undefined
  dispatchAdmissionBackend: DispatchAdmissionBackend | undefined
  containerLinkOn: boolean
  userChatBridge: UserChatBridgeHandler
  setTurnDispatchShutdownHandoff: (fn: (() => Promise<unknown>) | undefined) => void
  durableCursorBillingDeps: () => Parameters<typeof startCursorAuditReconciler>[0] extends infer T
    ? Omit<T, 'pool' | 'zeroChargeBefore' | 'intervalMs' | 'runOnStart'>
    : never
  durableAntigravityBillingDeps: () => Parameters<
    typeof startAntigravityTurnReconciler
  >[0] extends infer T
    ? Omit<T, 'intervalMs' | 'runOnStart'>
    : never
  ensureContainerReady: ((uid: bigint) => Promise<void>) | undefined
  v4ExecutorDeps: Parameters<typeof startRemoteDriverDriftScheduler>[0]['executorDeps'] | undefined
}

function registerFinalizeAndLiveFrameMembers(deps: CoreOpsLeaderMembersDeps): void {
  const { env, runtimeChannel, leaderBundle, trackScheduler, preCheckRedis, boxRemoteCleanup } =
    deps
  if (boxRemoteCleanup) {
    // Proof-based recovery must survive flag rollback: never mark a live
    // v4 binding released solely because the local container disappeared.
    const protectRemoteV4 = runtimeChannel === 'v5' && deps.flavorIdentity.status === 'ok'
    leaderBundle.add({
      name: 'finalizeReconciler',
      domain: 'shared',
      start: () => {
        const intervalMs = parseInterval(
          env.COMMERCIAL_FINALIZE_RECONCILER_INTERVAL_MS,
          FINALIZE_RECONCILER_MIN_INTERVAL_MS,
          DEFAULT_RECONCILE_INTERVAL_MS,
        )
        const rawCodexMax = Number(env.CODEX_SESSION_MAX_MS)
        const thresholdMs = resolveStuckThresholdMs(
          env.COMMERCIAL_FINALIZE_RECONCILER_THRESHOLD_MS,
          Number.isFinite(rawCodexMax) ? rawCodexMax : undefined,
        )
        const durableWaiverAgeMs = resolveDurableWaiverAgeMs(
          env.COMMERCIAL_FINALIZE_DURABLE_WAIVER_AGE_MS,
          thresholdMs,
        )
        const h = trackScheduler(
          'finalizeReconciler',
          'shared',
          startFinalizeJournalReconciler({
            intervalMs,
            thresholdMs,
            durableWaiverAgeMs,
            protectFencedManual: protectRemoteV4,
            boxRecoveryFn: async () => {
              const results = await Promise.allSettled([
                reconcileBoxBillingBatch(getPool(), 20, preCheckRedis),
                boxRemoteCleanup.reconcileBatch(10),
                recoverRemoteNativeTurnBilling(
                  {
                    pool: getPool(),
                    preCheckRedis,
                    log: rootLogger.child({ subsys: 'remoteNativeBillingRecovery' }),
                  },
                  { limit: 20 },
                ),
                reclaimVanishedContainerOrphans({
                  selfhostV5: protectRemoteV4,
                  pool: getPool(),
                  log: rootLogger.child({ subsys: 'remoteOrphanReclaimer' }),
                }),
              ])
              if (results.some((result) => result.status === 'rejected')) {
                throw new Error('BOX_RECOVERY_PARTIAL_FAILURE')
              }
            },
          }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (
    runtimeChannel === 'v5' &&
    !resolveLiveFrameMaintenanceDisabled(env.COMMERCIAL_LIVE_FRAME_MAINTENANCE_DISABLED)
  ) {
    leaderBundle.add({
      name: 'liveFrameMaintenance',
      domain: 'shared',
      start: () => {
        const h = trackScheduler(
          'liveFrameMaintenance',
          'shared',
          startLiveFrameMaintenanceScheduler({
            pool: getPool(),
            intervalMs: resolveLiveFrameMaintenanceIntervalMs(
              env.COMMERCIAL_LIVE_FRAME_MAINTENANCE_INTERVAL_MS ??
                env.COMMERCIAL_LIVE_FRAME_INTERVAL_MS,
            ),
            pruneMaxBatches: resolvePruneMaxBatches(env.COMMERCIAL_LIVE_FRAME_PRUNE_MAX_BATCHES),
            retireMinAgeMs: resolveRetireMinAgeMs(env.COMMERCIAL_LIVE_FRAME_RETIRE_MIN_AGE_MS),
            retiredRetentionDays: resolveRetiredRetentionDays(
              env.COMMERCIAL_LIVE_FRAME_RETIRED_RETENTION_DAYS,
            ),
            legacyRetiredRetentionDays: resolveLegacyRetiredRetentionDays(
              env.COMMERCIAL_LIVE_FRAME_LEGACY_RETENTION_DAYS,
            ),
            vacuumWatermarkRows: resolveLiveFrameVacuumWatermarkRows(
              env.COMMERCIAL_LIVE_FRAME_VACUUM_WATERMARK_ROWS,
            ),
            runOnStart: true,
            onError: (err) =>
              rootLogger.warn('[liveFrameMaintenance] tick failed', {
                err: (err as Error)?.message ?? String(err),
              }),
          }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
}

function registerEngineAuditReconcilers(deps: CoreOpsLeaderMembersDeps): void {
  const { env, cfg, leaderBundle, trackScheduler } = deps
  if (env.COMMERCIAL_CURSOR_AUDIT_RECONCILER_DISABLED !== '1') {
    leaderBundle.add({
      name: 'cursorAuditReconciler',
      domain: 'shared',
      start: () => {
        const intervalMs = parseInterval(
          env.COMMERCIAL_CURSOR_AUDIT_RECONCILER_INTERVAL_MS,
          5000,
          60_000,
        )
        const zeroChargeBefore =
          parseZeroChargeCutoff(env.COMMERCIAL_CURSOR_AUDIT_BACKFILL_ZERO_CHARGE_BEFORE) ??
          new Date()
        const h = trackScheduler(
          'cursorAuditReconciler',
          'shared',
          startCursorAuditReconciler({
            ...deps.durableCursorBillingDeps(),
            pool: getPool(),
            zeroChargeBefore,
            intervalMs,
            runOnStart: true,
          }),
        )
        rootLogger.info('cursorAuditReconciler started', {
          intervalMs,
          zeroChargeBefore: zeroChargeBefore.toISOString(),
        })
        return { stop: () => h.stop() }
      },
    })
  }
  if (!cfg.COMMERCIAL_ANTIGRAVITY_RECONCILER_DISABLED) {
    leaderBundle.add({
      name: 'antigravityTurnReconciler',
      domain: 'shared',
      start: () => {
        const rawInterval = cfg.COMMERCIAL_ANTIGRAVITY_RECONCILER_INTERVAL_MS
        const intervalMs =
          typeof rawInterval === 'number' && rawInterval >= 5000 ? rawInterval : 60_000
        const h = trackScheduler(
          'antigravityTurnReconciler',
          'shared',
          startAntigravityTurnReconciler({
            ...deps.durableAntigravityBillingDeps(),
            intervalMs,
            runOnStart: true,
          }),
        )
        rootLogger.info('antigravityTurnReconciler started', { intervalMs })
        return { stop: () => h.stop() }
      },
    })
  }
}

export function resolveConfiguredTapeColdBlobStores(
  env: NodeJS.ProcessEnv,
  overrides?: Pick<
    R2CasBlobStoreOptions,
    'fetchFn' | 'now' | 'maxBlobBytes' | 'localFallbackDir' | 'localFallbackReader'
  >,
): { readerStore: TapeColdBlobStore; archiverStore: TapeColdBlobStore } | null {
  const coldCasDir = env.COMMERCIAL_TAPE_COLD_CAS_DIR?.trim()
  const casStore = coldCasDir ? new LocalCasArtifactBlobStore({ rootDir: coldCasDir }) : null
  const r2Store = createR2CasBlobStoreFromEnv(env, {
    ...(coldCasDir
      ? {
          localFallbackDir: coldCasDir,
          localFallbackReader: async (sha256: string) =>
            readLocalCasObjectBySha256(coldCasDir, sha256),
        }
      : {}),
    ...overrides,
  })
  if (r2Store) {
    return {
      readerStore: r2Store,
      archiverStore: r2Store.createWriteOnlyVerifyAdapter(),
    }
  }
  if (!coldCasDir || !casStore) return null
  const localOnlyStore: TapeColdBlobStore = {
    storePhysicalObject: (bytes) => casStore.storePhysicalObject(bytes),
    readPhysicalObject: async (sha256) => readLocalCasObjectBySha256(coldCasDir, sha256),
  }
  return { readerStore: localOnlyStore, archiverStore: localOnlyStore }
}

export function resolveConfiguredTapeColdBlobStore(
  env: NodeJS.ProcessEnv,
  overrides?: Pick<
    R2CasBlobStoreOptions,
    'fetchFn' | 'now' | 'maxBlobBytes' | 'localFallbackDir' | 'localFallbackReader'
  >,
): TapeColdBlobStore | null {
  return resolveConfiguredTapeColdBlobStores(env, overrides)?.readerStore ?? null
}

function registerTapeDispatchAndEngineReconcilers(deps: CoreOpsLeaderMembersDeps): void {
  const { env, runtimeChannel, leaderBundle, trackScheduler, preCheckRedis } = deps
  if (runtimeChannel !== 'v5') return
  if (env.COMMERCIAL_TAPE_MATERIALIZATION_DISABLED !== '1') {
    leaderBundle.add({
      name: 'tapeJobScheduler',
      domain: 'shared',
      start: () => {
        const { materializePool, schedulerOpts } = buildTapeJobSchedulerSetup({
          env,
          sessionsStoreGeneration: deps.sessionsStoreGeneration,
          allowConfirmedContainerRebuildAutoResume:
            resolveConfirmedContainerRebuildAutoResumeEnabled(
              deps.flavorIdentity,
              runtimeChannel,
              env,
            ),
          recoveryDecisionBroadcastRef: deps.recoveryDecisionBroadcastRef,
          settleTapeEngineBilling: deps.settleTapeEngineBilling,
        })
        const h = trackScheduler('tapeJobScheduler', 'shared', startTapeJobScheduler(schedulerOpts))
        wireTapeSchedulerKick(deps.tapeSchedulerKickRef, () => h.runNow())
        return {
          stop: async () => {
            deps.tapeSchedulerKickRef.current = () => {
              /* scheduler stopped */
            }
            await h.stop()
            await materializePool.end()
          },
        }
      },
    })
  }
  const coldBlobStores = resolveConfiguredTapeColdBlobStores(env)
  if (coldBlobStores) {
    registerDefaultTapeColdBlobStore(coldBlobStores.readerStore)
    if (resolveTapeColdArchiveEnabled(env.COMMERCIAL_TAPE_COLD_ARCHIVE_ENABLED)) {
      leaderBundle.add({
        name: 'tapeColdArchiver',
        domain: 'shared',
        start: () => {
          const h = trackScheduler(
            'tapeColdArchiver',
            'shared',
            startTapeColdArchiver({
              pool: getPool(),
              store: coldBlobStores.archiverStore,
              enabled: true,
              intervalMs: resolveTapeColdArchiveIntervalMs(
                env.COMMERCIAL_TAPE_COLD_ARCHIVE_INTERVAL_MS,
              ),
              olderThanDays: resolveTapeColdArchiveOlderThanDays(
                env.COMMERCIAL_TAPE_COLD_ARCHIVE_OLDER_THAN_DAYS,
              ),
              batchTapes: resolveTapeColdArchiveBatchTapes(
                env.COMMERCIAL_TAPE_COLD_ARCHIVE_BATCH_TAPES,
              ),
              vacuumWatermarkRows: resolveTapeColdVacuumWatermarkRows(
                env.COMMERCIAL_TAPE_COLD_VACUUM_WATERMARK_ROWS,
              ),
              runOnStart: false,
              onError: (err) =>
                rootLogger.warn('[tapeColdArchiver] tick failed', {
                  err: (err as Error)?.message ?? String(err),
                }),
            }),
          )
          return { stop: () => h.stop() }
        },
      })
    }
  }
  const gcsStore = commercialGeneratedGcs(env.COMMERCIAL_FILE_COLD_GCS_BUCKET, 'read')
  if (env.COMMERCIAL_FILE_COLD_GCS_BUCKET && !gcsStore)
    rootLogger.warn('[coldVolumeFiles] commercial GCS reader not enabled: invalid target')
  const coldFileBlobStore = createColdVolumeFileBlobStoreFromEnv(env) ?? personalGeneratedDrive() ?? gcsStore
  if (coldFileBlobStore) {
    registerDefaultColdVolumeFileRehydrator(
      createColdVolumeFileRehydrator({
        pool: getPool(),
        store: coldFileBlobStore,
        gcsStore,
      }),
    )
    rootLogger.info('[coldVolumeFiles] on-demand 404 rehydrator registered')
  }
  if (env.COMMERCIAL_TURN_DISPATCH_RECONCILER_DISABLED !== '1') {
    leaderBundle.add({
      name: 'turnDispatchReconciler',
      domain: 'shared',
      start: () => {
        const { intervalMs, reconcilerDeps } = buildTurnDispatchReconcilerConfig({
          env,
          bridgeSecret: deps.bridgeSecret,
          dispatchAdmissionBackend: deps.dispatchAdmissionBackend,
          containerLinkOn: deps.containerLinkOn,
          preCheckRedis,
          userChatBridge: deps.userChatBridge,
        })
        const h = trackScheduler(
          'turnDispatchReconciler',
          'shared',
          startTurnDispatchReconciler({
            ...reconcilerDeps,
            closeRefusedRecoveryChains,
            intervalMs,
            runOnStart: true,
          }),
        )
        deps.setTurnDispatchShutdownHandoff(() =>
          runShutdownDispatchHandoff({
            ...reconcilerDeps,
            budgetMs: DEFAULT_SHUTDOWN_HANDOFF_BUDGET_MS,
            limit: 8,
          }),
        )
        return {
          stop: async () => {
            deps.setTurnDispatchShutdownHandoff(undefined)
            await h.stop()
          },
        }
      },
    })
  }
  registerEngineAuditReconcilers(deps)
}

function registerCronSelfhealAndDriftMembers(deps: CoreOpsLeaderMembersDeps): void {
  const { env, runtimeChannel, flavorIdentity, leaderBundle, trackScheduler } = deps
  if (env.COMMERCIAL_CRON_WAKE_DISABLED !== '1' && deps.ensureContainerReady) {
    const wakeFn = deps.ensureContainerReady
    leaderBundle.add({
      name: 'cronWake',
      domain: 'v5-owned',
      start: () => {
        const h = trackScheduler(
          'cronWake',
          'v5-owned',
          startCronWakeScheduler(buildCronWakeSchedulerOptions({ env, wakeFn })),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (runtimeChannel === 'v5' && env.OC_SELFHEAL_DISABLED !== '1') {
    assertSelfhealConfig()
    leaderBundle.add({
      name: 'incidentReconciler',
      domain: 'v5-owned',
      start: () => {
        const h: IncidentReconcilerHandle = trackScheduler(
          'incidentReconciler',
          'v5-owned',
          startIncidentReconciler({ intervalMs: selfhealTickMs() }),
        )
        return { stop: () => h.stop() }
      },
    })
    leaderBundle.add({
      name: 'incidentSweeper',
      domain: 'v5-owned',
      start: () => {
        const h: IncidentSweeperHandle = trackScheduler(
          'incidentSweeper',
          'v5-owned',
          startIncidentSweeper({ intervalMs: selfhealTickMs() }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (runtimeChannel === 'v5' && env.OC_CONNECTOR_SWEEPER_DISABLED !== '1') {
    leaderBundle.add({
      name: 'connectorSweeper',
      domain: 'v5-owned',
      start: async () => {
        const intervalMs = parseInterval(env.OC_CONNECTOR_SWEEPER_INTERVAL_MS, 5_000, 60_000)
        const h = trackScheduler(
          'connectorSweeper',
          'v5-owned',
          startConnectorSweeper({ intervalMs }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
  if (
    runtimeChannel === 'v5' &&
    flavorIdentity.status === 'ok' &&
    (flavorIdentity.flavor === 'selfhost' || isCommercialRemotePoolEnabled(1)) &&
    deps.v4ExecutorDeps &&
    env.OC_REMOTE_DRIVER_DRIFT_DISABLED !== '1'
  ) {
    const executorDeps = deps.v4ExecutorDeps
    leaderBundle.add({
      name: 'remoteDriverDrift',
      domain: 'v5-owned',
      start: () => {
        const h = trackScheduler(
          'remoteDriverDrift',
          'v5-owned',
          startRemoteDriverDriftScheduler({
            pool: getPool(),
            executorDeps,
            log: rootLogger.child({ subsys: 'remoteDriverDrift' }),
          }),
        )
        return { stop: () => h.stop() }
      },
    })
  }
}

export function registerCoreOpsLeaderMembers(deps: CoreOpsLeaderMembersDeps): void {
  registerAlertAndAuditMembers({
    env: deps.env,
    leaderBundle: deps.leaderBundle,
    trackScheduler: deps.trackScheduler,
    mailer: deps.mailer,
  })
  registerPoolAndOrdersMembers({
    env: deps.env,
    cfg: deps.cfg,
    runtimeChannel: deps.runtimeChannel,
    flavorIdentity: deps.flavorIdentity,
    paymentEnabled: deps.paymentEnabled,
    wechatPay: deps.wechatPay,
    sitePayService: deps.sitePayService,
    leaderBundle: deps.leaderBundle,
    trackScheduler: deps.trackScheduler,
  })
  registerFinalizeAndLiveFrameMembers(deps)
  registerTapeDispatchAndEngineReconcilers(deps)
  registerCronSelfhealAndDriftMembers(deps)
}
