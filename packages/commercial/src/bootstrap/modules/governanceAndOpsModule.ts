/**
 * Bootstrap Module 6: Pool adapters, eager domain schedulers, Box remote cleanup,
 * core ops leader members, v5-owned leader schedulers, leadership finalization,
 * content review hooks, log timing reporter, and RegisterCommercialResult assembly.
 */
import { classifyClientSessions } from "@openclaude/storage";
import { EVENTS as ALERT_EVENTS } from "../../admin/alertEvents.js";
import { safeEnqueueAlert } from "../../admin/alertOutbox.js";
import { registerAuditWriteFailureAlerter } from "../../admin/audit.js";
import { alertContentReview } from "../../admin/contentReviewAlert.js";
import { isUserVolumeMediaPath } from "../../agent-sandbox/index.js";
import { secretToKey } from "../../auth/jwt.js";
import { startImageUsageSweeper } from "../../billing/imageBilling.js";
import type { RegisterCommercialResult } from "../../commercialRegistrationTypes.js";
import { getPool } from "../../db/index.js";
import { shouldStartConfiguredScheduler } from "../../configRegistry/schedulerGate.js";
import { startGithubWorkspaceSweeper } from "../../github/sessionWorkspaces.js";
import { createProductionBoxAccountResolver } from "../../http/proxy/boxAccountResolver.js";
import { BoxDurableJournal } from "../../http/proxy/boxDurableJournal.js";
import { createBoxFailureDiagnostics } from "../../http/proxy/boxFailureDiagnostic.js";
import { BoxHoldRelease } from "../../http/proxy/boxHoldRelease.js";
import { BoxRemoteCleanupWorker } from "../../http/proxy/boxRemoteCleanupWorker.js";
import { rootLogger } from "../../logging/logger.js";
import { startLogTimingReporter } from "../../logging/logTimingReporter.js";
import { omniHardHit } from "../../openai/omniModeration.js";
import { selectOpenAiPlatformKey } from "../../openai/openAiPlatformKey.js";
import { computeCost } from "../../billing/calculator.js";
import { estimateMaxCost, preCheckWithCost, releasePreCheck } from "../../billing/preCheck.js";
import { settleUsageAndLedger } from "../../billing/proxyBilling.js";
import { startKnowledgePlanetAutomationScheduler } from "../../plugins/knowledgePlanetAutomationScheduler.js";
import { startSiteCronScheduler } from "../../sites/assemble.js";
import { startTutorialModerationScheduler } from "../../tutorials/tutorialModeration.js";
import { getAutoDreamFeature } from "../../autoDream/entitlementRuntime.js";
import { registerAutoDreamFeatureResolver } from "../../user/autoDreamPreferenceCodec.js";
import { containerLinkEnabled } from "../../ws/containerLinkPolicy.js";
import { ContainerUnreadyError } from "../../ws/userChatBridge.js";
import {
  registerAllPoolAdapters,
  registerWecomAlertLeaderMember,
  startEagerDomainSchedulers,
} from "../imChannelsBootstrap.js";
import { finalizeLeadershipAndRuntimeStatus } from "../leaderBundleBootstrap.js";
import type {
  CommercialBootstrapModule,
  CommercialBootstrapRegistry,
} from "../moduleRegistry.js";
import { registerCoreOpsLeaderMembers } from "../opsSchedulersBootstrap.js";
import {
  claimUnavailableLiveBrowserUpgrade,
  createCasAwareRemoteMediaPuller,
} from "../runtimeSupervisorBootstrap.js";
import { createCommercialProbeDeps, createCommercialShutdown } from "../shutdownBootstrap.js";
import type { CommercialBootstrapContext } from "./context.js";

export function startImageUsageSweepMember(ctx: CommercialBootstrapContext): { stop: () => void } {
  const h = ctx.trackScheduler(
    "imageUsageSweep",
    "v5-owned",
    startImageUsageSweeper({
      pool: getPool(),
      onError: (error) =>
        rootLogger.warn("image usage sweep failed", {
          errorClass: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
  );
  return { stop: () => h.stop() };
}

export function startKnowledgePlanetAutomationMember(
  ctx: CommercialBootstrapContext,
): { stop: () => void } {
  const raw = Number(ctx.env.OC_KNOWLEDGE_PLANET_AUTOMATION_INTERVAL_MS);
  const intervalMs = Number.isFinite(raw) && raw >= 60_000 ? raw : 5 * 60_000;
  const kpScheduler = ctx.trackScheduler(
    "knowledgePlanetAutomation",
    "v5-owned",
    startKnowledgePlanetAutomationScheduler({
      replyBilling: { estimateMaxCost, preCheckWithCost, releasePreCheck, computeCost, settleUsageAndLedger },
      runtime: ctx.pluginsRuntime!.pluginFacade,
      preCheckRedis: ctx.preCheckRedis!,
      pricing: ctx.pricing!,
      apiKey: ctx.cfg.OPENCODE_GO_API_KEY,
      intervalMs,
      onError: (duty, error) =>
        rootLogger.warn("[knowledgePlanetAutomation] scheduler duty failed", {
          duty,
          error: error instanceof Error ? error.message : String(error),
        }),
    }),
  );
  return { stop: () => kpScheduler.stop() };
}

export function startGithubWorkspaceSweepMember(
  ctx: CommercialBootstrapContext,
): { stop: () => void } {
  const h = ctx.trackScheduler(
    "githubWorkspaceSweeper",
    "v5-owned",
    startGithubWorkspaceSweeper(getPool(), classifyClientSessions),
  );
  return { stop: () => h.stop() };
}

export function createGovernanceAndOpsModule(args: {
  writeRecoveryMessage: ConstructorParameters<typeof BoxRemoteCleanupWorker>[0]["writeRecoveryMessage"];
  registerV5OwnedLeaderSchedulers: (ctx: CommercialBootstrapContext) => void;
}): CommercialBootstrapModule<CommercialBootstrapContext> {
  return {
    name: "governanceAndOps",
    async register(ctx) {
      const { env, cfg, runtimeChannel, controlPlaneEnabled, flavorIdentity, trackScheduler } = ctx;
      registerAuditWriteFailureAlerter(safeEnqueueAlert);
      registerAutoDreamFeatureResolver(getAutoDreamFeature);
      const leaderBundle = ctx.leaderBundle!;
      const containerLinkOn = containerLinkEnabled(
        flavorIdentity.status === "ok" ? flavorIdentity.flavor : undefined,
      );

      registerAllPoolAdapters({
        env,
        flavorIdentity,
        healthTracker: ctx.healthTracker!,
        triggerCodexDisableFanout: ctx.triggerCodexDisableFanout,
      });

      ctx.eagerSchedulers = startEagerDomainSchedulers({
        scienceBroadcast: (uid, payload) => ctx.bridgeBroadcastRef.current(uid, payload),
        env,
        cfg,
        controlPlaneEnabled,
        runtimeChannel,
        flavorIdentity,
        v3Deps: ctx.v3Deps,
        scheduler: ctx.scheduler!,
        trackScheduler,
      });

      let boxRemoteCleanup: BoxRemoteCleanupWorker | undefined;
      if (env.COMMERCIAL_FINALIZE_RECONCILER_DISABLED !== "1") {
        const boxFailureDiagnostics = createBoxFailureDiagnostics(env.OC_PLATFORM_ROOT);
        boxRemoteCleanup = new BoxRemoteCleanupWorker({
          beforeCleanup: boxFailureDiagnostics?.beforeCleanup,
          sweepDiagnostics: boxFailureDiagnostics ? () => boxFailureDiagnostics.sweep() : undefined,
          journal: new BoxDurableJournal(getPool()),
          resolver: createProductionBoxAccountResolver(),
          writeRecoveryMessage: args.writeRecoveryMessage,
          holds: new BoxHoldRelease(getPool()),
          onProcessAbsentClosed: (closed) =>
            safeEnqueueAlert({
              event_type: ALERT_EVENTS.OPS_BOX_HOLD_RELEASED,
              severity: "info",
              title: `Box 占位已自动释放(账号 ${closed.accountId})`,
              body:
                `运行 ${closed.requestId.slice(0, 12)} 在 Box 上已无进程` +
                `${closed.rebooted ? "(Box 重启过)" : "(两次确认)"},按 ${closed.shape} 收口,金额未变。`,
              payload: {
                requestId: closed.requestId,
                accountId: closed.accountId.toString(),
                shape: closed.shape,
                rebooted: closed.rebooted,
              },
              dedupe_key: `${ALERT_EVENTS.OPS_BOX_HOLD_RELEASED}:${closed.requestId}`,
            }),
        });
      }

      registerCoreOpsLeaderMembers({
        env,
        cfg,
        runtimeChannel,
        flavorIdentity,
        paymentEnabled: Boolean(ctx.paymentGateway?.ready || ctx.wechatPay || ctx.hupijiao),
        wechatPay: ctx.wechatPay,
        sitePayService: ctx.sitePayService,
        leaderBundle,
        trackScheduler,
        mailer: ctx.mailerBridgeAuthority!.mailer,
        preCheckRedis: ctx.preCheckRedis!,
        boxRemoteCleanup,
        sessionsStoreGeneration: ctx.sessionsStoreGeneration,
        recoveryDecisionBroadcastRef: ctx.recoveryDecisionBroadcastRef,
        tapeSchedulerKickRef: ctx.tapeSchedulerKickRef,
        settleTapeEngineBilling: ctx.settleTapeEngineBilling!,
        bridgeSecret: ctx.mailerBridgeAuthority!.bridgeSecret,
        dispatchAdmissionBackend: ctx.dispatchAdmissionBackend,
        containerLinkOn,
        userChatBridge: ctx.userChatBridge!,
        setTurnDispatchShutdownHandoff: (fn) => {
          ctx.turnDispatchShutdownHandoff = fn;
        },
        durableCursorBillingDeps: ctx.durableCursorBillingDeps!,
        durableAntigravityBillingDeps: ctx.durableAntigravityBillingDeps!,
        ensureContainerReady: ctx.ensureContainerReady,
        v4ExecutorDeps: ctx.v4ExecutorDeps,
      });

      args.registerV5OwnedLeaderSchedulers(ctx);

      if (shouldStartConfiguredScheduler("tutorialModeration", { flavorIdentity, runtimeChannel })) {
        trackScheduler(
          "tutorialModeration",
          "v5-owned",
          startTutorialModerationScheduler({ apiKey: cfg.OPENCODE_GO_API_KEY, logger: rootLogger }),
        );
      }

      const sitesService = ctx.mediaAndGoal!.sitesService;
      if (runtimeChannel === "v5" && sitesService.enabled) {
        leaderBundle.add({
          name: "siteCron",
          domain: "v5-owned",
          start: () => {
            const h = trackScheduler("siteCron", "v5-owned", startSiteCronScheduler(sitesService));
            return { stop: () => h.stop() };
          },
        });
      }

      registerWecomAlertLeaderMember({
        env,
        runtimeChannel,
        leaderBundle,
        trackScheduler,
        unregisterMutator: ctx.unregisterMutator,
        slotRelayClient: ctx.slotRelayClient!,
      });

      ctx.runtimeStatus = await finalizeLeadershipAndRuntimeStatus({
        runtimeChannel,
        controlPlaneEnabled,
        autoMigrateEffective: ctx.autoMigrateEffective,
        ocSlot: ctx.ocSlot!,
        dualMasterEnabled: ctx.dualMasterEnabled,
        agentRuntimeEnabled: Boolean(ctx.agentRuntime),
        containerRuntimeEnabled: Boolean(ctx.v3Deps),
        schedulerRegistry: ctx.schedulerRegistry,
        leaderLease: ctx.leaderLease,
        leaderBundle,
        seedPlatformAgentsForLeadership: ctx.seedPlatformAgentsForLeadership,
      });

      ctx.gatewayHooks.setContentReviewAlerter((event) => {
        void alertContentReview(event);
      });
      ctx.gatewayHooks.setContentReviewPrefilter(async (text) => {
        try {
          const key = await selectOpenAiPlatformKey("omni-moderate");
          const result = await omniHardHit({ apiKey: key, text, timeoutMs: 2_000 });
          return result.hit;
        } catch {
          return false;
        }
      });

      if (!ctx.dualMasterEnabled) void ctx.userChatBridge!.rebuildContainerLinks?.();
      ctx.stopLogTiming = startLogTimingReporter(rootLogger);
    },
  };
}

export function buildRegisterCommercialResult(
  ctx: CommercialBootstrapContext,
  registry: CommercialBootstrapRegistry<CommercialBootstrapContext>,
): RegisterCommercialResult {
  const pluginsRuntime = ctx.pluginsRuntime!;
  const mediaAndGoal = ctx.mediaAndGoal!;
  const eager = ctx.eagerSchedulers!;
  const containerHelpers = ctx.containerHelpers!;
  const ensureContainerEndpointReady = containerHelpers.ensureContainerEndpointReady;
  const coreShutdown = createCommercialShutdown({
    stopLogTiming: ctx.stopLogTiming!,
    closeSystemActionsAdmission: ctx.systemActions
      ? () => ctx.systemActions!.runtime.closeAdmission()
      : undefined,
    sessionsGcSweeper: ctx.sessionsGcSweeper,
    wechatBroker: ctx.wechatBroker,
    getContainerPreviewBridge: () => ctx.containerPreviewBridge,
    clearContainerPreviewBridge: () => {
      ctx.containerPreviewBridge = undefined;
    },
    getDirectContainerPreview: () => ctx.directContainerPreview,
    clearDirectContainerPreview: () => {
      ctx.directContainerPreview = undefined;
    },
    closeMusePublic: mediaAndGoal.closeMusePublic,
    stopStudioOrchestrator: ctx.stopStudioOrchestrator,
    museHub: mediaAndGoal.museHub,
    flowHub: mediaAndGoal.flowHub,
    voiceTranscribeHandler: ctx.voiceTranscribeHandler!,
    userChatBridge: ctx.userChatBridge!,
    cursorExternalRoute: ctx.cursorExternalRoute,
    drainManagedWorkers: () => [
      ctx.systemActions?.runtime.closeAndDrain(),
      pluginsRuntime.knowledgePlanetSetup?.closeAndDrain(),
      pluginsRuntime.weiboSetup?.closeAndDrain(),
      pluginsRuntime.literatureSetup.close(),
      Promise.resolve().then(() => pluginsRuntime.literatureArtifacts?.close()),
      pluginsRuntime.zhihuSetup?.closeAndDrain(),
      pluginsRuntime.biliAccountSetup?.closeAndDrain(),
      pluginsRuntime.douyinSetup?.closeAndDrain(),
    ],
    leaderLease: ctx.leaderLease,
    leaderBundle: ctx.leaderBundle!,
    getTurnDispatchShutdownHandoff: () => ctx.turnDispatchShutdownHandoff,
    controlListener: ctx.controlListener,
    deployDesiredWatch: ctx.deployDesiredWatch,
    lifecycleScheduler: ctx.lifecycleScheduler,
    codexRefreshActor: eager.codexRefreshActor,
    subscriptionRolloverSweeper: eager.subscriptionRolloverSweeper,
    accountSlotReaper: eager.accountSlotReaper,
    configSyncBus: ctx.configSyncBus,
    logLevelSync: ctx.logLevelSync!,
    codexDriftReconciler: ctx.codexDriftReconciler,
    researchJobScheduler: eager.researchJobScheduler,
    marketplaceAiReviewScheduler: eager.marketplaceAiReviewScheduler,
    providerHealthScheduler: eager.providerHealthScheduler,
    baselineSrv: ctx.baselineSrv,
    internalProxyServer: ctx.internalProxyServer,
    externalMtlsServer: ctx.externalMtlsServer,
    getDesktopTlsClose: () => ctx.desktopTlsClose,
    disposePendingDecisions: () => ctx.pendingDecisionsRuntime?.dispose(),
    clearGatewayProviders: () => {
      try {
        ctx.gatewayHooks.setModelHintProvider(null);
      } catch {
        /* ignore */
      }
      try {
        ctx.gatewayHooks.setHostStaticProviderKeys(null);
      } catch {
        /* ignore */
      }
      try {
        ctx.gatewayHooks.setLiteratureSkillProvider(null);
      } catch {
        /* ignore */
      }
    },
    pricing: ctx.pricing!,
    redis: ctx.redis!,
  });

  return {
    handle: async (req, res) => {
      if (ctx.directContainerPreview && (await ctx.directContainerPreview.handleHttp(req, res))) {
        return true;
      }
      return await ctx.handler!(req, res);
    },
    runtimeStatus: ctx.runtimeStatus,
    handleWsUpgrade: (req, socket, head) => {
      if (ctx.directContainerPreview?.handleUpgrade(req, socket, head)) return true;
      if (ctx.containerPreviewBridge?.handleUpgrade(req, socket, head)) return true;
      if (claimUnavailableLiveBrowserUpgrade(req, socket)) return true;
      if (ctx.voiceTranscribeHandler!.handleUpgrade(req, socket, head)) return true;
      if (ctx.userChatBridge!.handleUpgrade(req, socket, head)) return true;
      return false;
    },
    shutdown: async () => {
      await coreShutdown();
      await registry.disposeAll(ctx);
    },
    internalProxyAddress: ctx.internalProxyAddress,
    externalMtlsAddress: ctx.externalMtlsAddress,
    jwtSecret: secretToKey(ctx.jwtSecret!),
    resolveUserMediaDirs: containerHelpers.userMediaResolver,
    isUserVolumeMediaPath,
    ensureContainerReady: ensureContainerEndpointReady
      ? async (uid) => {
          try {
            await ensureContainerEndpointReady(uid);
            return { ok: true as const };
          } catch (err) {
            if (err instanceof ContainerUnreadyError) {
              return {
                ok: false as const,
                retryAfterSec: err.retryAfterSec,
                reason: err.reason,
              };
            }
            throw err;
          }
        }
      : undefined,
    preheatUserContainer: containerHelpers.preheatUserContainer,
    pushRemoteHostUpload: containerHelpers.pushRemoteHostUpload,
    pullRemoteHostMedia: createCasAwareRemoteMediaPuller(() => ctx.artifactBlobStore),
    ...ctx.chunkHooks!,
    probeDeps: createCommercialProbeDeps(ctx.redis!),
    wechatBroker: ctx.wechatBroker
      ? {
          onInbound: (evt) => ctx.wechatBroker!.onInbound(evt),
          cleanupBinding: (bindingUserId) => ctx.wechatBroker!.cleanupBinding(bindingUserId),
        }
      : undefined,
  };
}
