/**
 * Bootstrap Module 3: Internal proxy & control listeners, site visitor AI adapter,
 * external API-key proxy, and external mTLS listener.
 */
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { createPgIdentityRepo } from "../../auth/containerIdentity.js";
import { setRuntimeDeveloperApiFlavor } from "../../auth/developerApiPolicy.js";
import { peekModelCatalogCache } from "../../billing/modelCatalogRuntime.js";
import { getPool } from "../../db/index.js";
import type { GrokRelayHandler } from "../../http/internalGrokRelay.js";
import { wireSiteVisitorAiPort } from "../../http/siteVisitorAiAdapter.js";
import {
  bootstrapExternalApiKeyProxy,
  bootstrapExternalMtlsListener,
  bootstrapInternalProxyAndListeners,
} from "../internalProxyBootstrap.js";
import type { CommercialBootstrapModule } from "../moduleRegistry.js";
import type { CommercialBootstrapContext } from "./context.js";

export function createInternalProxyModule(args: {
  createGrokRelayHandler: (
    ctx: CommercialBootstrapContext,
    identityRepo: ReturnType<typeof createPgIdentityRepo>,
  ) => GrokRelayHandler;
  createHttpServer: (handler: (req: IncomingMessage, res: ServerResponse) => void) => HttpServer;
  createHttpsServer: Parameters<typeof bootstrapExternalMtlsListener>[0]["createHttpsServer"];
  constantTimeEqual: (a: Buffer, b: Buffer) => boolean;
  isIPv4: (input: string) => boolean;
}): CommercialBootstrapModule<CommercialBootstrapContext> {
  return {
    name: "internalProxyAndListeners",
    async register(ctx) {
      const mediaAndGoal = ctx.mediaAndGoal!;
      const proxyResult = await bootstrapInternalProxyAndListeners({
        env: ctx.env,
        cfg: ctx.cfg,
        runtimeChannel: ctx.runtimeChannel,
        ocSlot: ctx.ocSlot!,
        dualMasterEnabled: ctx.dualMasterEnabled,
        egressSplitEnabled: ctx.egressSplitEnabled,
        skipInternalProxy: ctx.options.skipInternalProxy,
        proxyBind: ctx.proxyBind,
        proxyPort: ctx.proxyPort,
        selfHostUuid: ctx.selfHostUuid,
        flavorIdentity: ctx.flavorIdentity,
        jwtSecret: ctx.jwtSecret!,
        redis: ctx.redis!,
        sharedRateLimitRedis: ctx.sharedRateLimitRedis!,
        preCheckRedis: ctx.preCheckRedis!,
        pricing: ctx.pricing!,
        scheduler: ctx.scheduler!,
        healthTracker: ctx.healthTracker!,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        triggerCodexDisableFanout: ctx.triggerCodexDisableFanout,
        appendCostCreditsForUser: ctx.appendCostCreditsForUser!,
        losslessTurnTapeStorage: ctx.losslessTurnTapeStorage,
        dispatchAdmissionBackend: ctx.dispatchAdmissionBackend,
        settleTapeEngineBilling: ctx.settleTapeEngineBilling!,
        pluginFacade: ctx.pluginsRuntime!.pluginFacade,
        mediaGenerationService: mediaAndGoal.mediaGenerationService,
        museHub: mediaAndGoal.museHub,
        flowHub: mediaAndGoal.flowHub,
        sitesService: mediaAndGoal.sitesService,
        siteDbPoolService: ctx.siteDbPoolService,
        studioHttp: mediaAndGoal.studioHttp,
        allocateGrokRelayRoute: ctx.allocateGrokRelayRoute!,
        createGrokRelayHandler: (identityRepo) => args.createGrokRelayHandler(ctx, identityRepo),
        verifyEgressSecret: (presented, expected) => {
          const pBuf = Buffer.from(presented, "utf8");
          const eBuf = Buffer.from(expected, "utf8");
          return pBuf.length === eBuf.length && pBuf.length > 0 && args.constantTimeEqual(pBuf, eBuf);
        },
        createHttpServer: args.createHttpServer,
        deployDesiredWatch: ctx.deployDesiredWatch,
        leaderLease: ctx.leaderLease,
        leaderBundle: ctx.leaderBundle,
        slotRelayClient: ctx.slotRelayClient!,
        slotRelayLocalRef: ctx.slotRelayLocalRef,
        bridgeBroadcastRef: ctx.bridgeBroadcastRef,
        studioPushRef: ctx.studioPushRef,
        tapeSchedulerKickRef: ctx.tapeSchedulerKickRef,
        autoDreamOptimizerRuntimeRef: ctx.autoDreamOptimizerRuntimeRef,
        commercialCodexRouteRef: ctx.commercialCodexRouteRef,
        delegateEngineBillingRuntimeRef: ctx.delegateEngineBillingRuntimeRef,
        cc5RuntimeRef: ctx.cc5RuntimeRef,
        wechatBrokerRef: ctx.wechatBrokerRef,
        wechatProactiveRef: ctx.wechatProactiveRef,
        qqOutboundRef: ctx.qqOutboundRef,
        qqProactiveRef: ctx.qqProactiveRef,
        chatAppsAssistantRef: ctx.chatAppsAssistantRef,
        getModelAuthoritySigner: () => ctx.modelAuthoritySigner,
        getArtifactBlobStore: () => ctx.artifactBlobStore,
        getCronOriginBridge: () => ctx.cronOriginBridgeRef,
        beforeRuntimeVerify: (uid, scope) => ctx.v3Deps?.imageHandoff?.beforeVerify?.(uid, scope) ?? Promise.resolve(false),
        getPendingDecisionsService: () => ctx.pendingDecisionsRuntime?.service,
        getSystemActions: () => ctx.systemActions,
        getRuntimeTuple: () => ctx.v3Deps?.runtimeTuple,
        setDesktopTlsClose: (fn) => {
          ctx.desktopTlsClose = fn;
        },
        setSeedPlatformAgentsForLeadership: (fn) => {
          ctx.seedPlatformAgentsForLeadership = fn;
        },
        setStopStudioOrchestrator: (fn) => {
          ctx.stopStudioOrchestrator = fn;
        },
      });
      ctx.internalProxyServer = proxyResult.internalProxyServer;
      ctx.internalProxyHandler = proxyResult.internalProxyHandler;
      ctx.internalProxyAddress = proxyResult.internalProxyAddress;
      ctx.dispatchInternal = proxyResult.dispatchInternal;
      ctx.controlListener = proxyResult.controlListener;

      wireSiteVisitorAiPort(mediaAndGoal.sitesService, {
        pgPool: getPool(),
        cfg: ctx.cfg,
        pricing: ctx.pricing!,
        preCheckRedis: ctx.preCheckRedis!,
        scheduler: ctx.scheduler!,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        rateLimitRedis: ctx.sharedRateLimitRedis!,
        healthTracker: ctx.healthTracker!,
        triggerCodexDisableFanout: ctx.triggerCodexDisableFanout,
        broadcastToUser: (uid, payload) => ctx.bridgeBroadcastRef.current(uid, payload),
        appendCostCredits: ctx.appendCostCreditsForUser!,
      });

      const isSelfhostV5 =
        ctx.runtimeChannel === "v5" &&
        ctx.flavorIdentity.status === "ok" &&
        ctx.flavorIdentity.flavor === "selfhost";
      setRuntimeDeveloperApiFlavor(isSelfhostV5);

      const externalApi = await bootstrapExternalApiKeyProxy({
        skipInternalProxy: ctx.options.skipInternalProxy,
        cfg: ctx.cfg,
        pricing: ctx.pricing!,
        modelCatalog: peekModelCatalogCache() ?? undefined,
        preCheckRedis: ctx.preCheckRedis!,
        scheduler: ctx.scheduler!,
        healthTracker: ctx.healthTracker!,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        sharedRateLimitRedis: ctx.sharedRateLimitRedis!,
        triggerCodexDisableFanout: ctx.triggerCodexDisableFanout,
        bridgeBroadcastRef: ctx.bridgeBroadcastRef,
        appendCostCreditsForUser: ctx.appendCostCreditsForUser!,
        cursorExternalOutboxDir: ctx.cursorExternalOutboxDir,
      });
      ctx.externalApiKeyProxy = externalApi.externalApiKeyProxy;
      ctx.externalApiKeyModels = externalApi.externalApiKeyModels;
      ctx.externalApiKeyUsage = externalApi.externalApiKeyUsage;
      ctx.externalDeveloperApi = externalApi.externalDeveloperApi;
      ctx.cursorExternalRoute = externalApi.cursorExternalRoute;
      ctx.cursorExternalOutbox = externalApi.cursorExternalOutbox;

      const mtls = await bootstrapExternalMtlsListener({
        cfg: ctx.cfg,
        internalProxyHandler: ctx.internalProxyHandler,
        dispatchInternal: ctx.dispatchInternal,
        createHttpsServer: args.createHttpsServer,
        constantTimeEqual: args.constantTimeEqual,
        isIPv4: args.isIPv4,
      });
      ctx.externalMtlsServer = mtls.externalMtlsServer;
      ctx.externalMtlsAddress = mtls.externalMtlsAddress;
    },
  };
}
