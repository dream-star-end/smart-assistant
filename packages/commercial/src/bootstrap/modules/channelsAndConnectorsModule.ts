/**
 * Bootstrap Module 5: Commercial HTTP handler assembly, container-plane leader
 * members, preview bridge, Codex/WeChat turns, Auto-Dream optimizer, QQ/WeChat
 * channels, UserChatBridge WS, and voice transcribe handler.
 */
import { makeEnhancedConsolidation, dreamAdmission } from "../../autoDream/enhancedConsolidation.js";
import { directEgressDispatcher } from "../../account-pool/egressDispatcher.js";
import { createPgIdentityRepo } from "../../auth/containerIdentity.js";
import { getPool } from "../../db/index.js";
import { fetchPlatformFlash } from "../../http/proxy/shared.js";
import { makeQqProactiveReceiver } from "../../qqbot/receiver.js";
import { readChatDelivery } from "../chatDeliveryLink.js";
import { personalChatApps } from "../personalChatApps.js";
import { peekModelCatalogCache } from "../../billing/modelCatalogRuntime.js";
import { createCommercialHandler } from "../../http/router.js";
import { wrapIoredis } from "../../middleware/rateLimit.js";
import { containerLinkEnabled } from "../../ws/containerLinkPolicy.js";
import type { CodexBindingHandle } from "../../ws/userChatBridge.js";
import {
  createAutoDreamOptimizerRuntime,
  createCommercialCodexAndWechatTurns,
  sharedQqPushEnabled,
} from "../channelsAndAutoDreamBootstrap.js";
import {
  createCodexBindingHandle,
  createCommercialUserChatBridge,
} from "../chatBridgeBootstrap.js";
import {
  bootstrapQqAndWechatChannels,
  createCommercialVoiceTranscribe,
} from "../imChannelsBootstrap.js";
import { registerContainerPlaneLeaderMembers } from "../leaderBundleBootstrap.js";
import type { CommercialBootstrapModule } from "../moduleRegistry.js";
import { createOptionalContainerPreviewBridge } from "../runtimeSupervisorBootstrap.js";
import { createOptionalSelfhostGovernance } from "../selfhostGovernanceBootstrap.js";
import type { CommercialBootstrapContext, CommercialCodexRouteFn } from "./context.js";

function bindPersonalQqReminders(
  ctx: CommercialBootstrapContext,
  chatApps: Pick<NonNullable<ReturnType<typeof personalChatApps>>, "sendQqReminder">,
) {
  return makeQqProactiveReceiver({
    sharedPushEnabled: sharedQqPushEnabled,
    pool: getPool(),
    identityRepo: createPgIdentityRepo(),
    personal: {
      sharedEnabled: !!ctx.qqBotServiceRef.current,
      send: chatApps.sendQqReminder.bind(chatApps),
    },
    onQueued: () => ctx.qqBotServiceRef.current?.kickOutbox(),
  });
}

export function createChannelsAndConnectorsModule(args: {
  createCommercialCodexRoute: CommercialCodexRouteFn;
  randomBytesHex: (size: number) => string;
  hmacSha256Hex: (secret: string | Uint8Array, input: string) => string;
}): CommercialBootstrapModule<CommercialBootstrapContext> {
  return {
    name: "channelsAndConnectors",
    register(ctx) {
      const { env, cfg, runtimeChannel, controlPlaneEnabled, flavorIdentity, trackScheduler } = ctx;
      const redis = ctx.redis!;
      const pricing = ctx.pricing!;
      const preCheckRedis = ctx.preCheckRedis!;
      const jwtSecret = ctx.jwtSecret!;
      const mediaAndGoal = ctx.mediaAndGoal!;
      const pluginsRuntime = ctx.pluginsRuntime!;
      const authority = ctx.mailerBridgeAuthority!;
      const previewTickets = ctx.previewTickets!;
      const containerHelpers = ctx.containerHelpers!;
      const pendingDecisionsRuntime = ctx.pendingDecisionsRuntime!;

      const chatApps = personalChatApps(ctx);
      ctx.handler = createCommercialHandler({
        chatApps,
        readChatDelivery: (uid, id) => readChatDelivery(redis, uid, id),
        codexCommissioning: ctx.codexCommissioning,
        remoteDriverV4: ctx.remoteDriverV4,
        selfhostGovernance: createOptionalSelfhostGovernance(runtimeChannel, flavorIdentity),
        modelSwitchCost: ctx.modelSwitchCost,
        jwtSecret,
        ...ctx.systemActions?.http,
        mediaGeneration: mediaAndGoal.mediaGenerationService,
        sites: mediaAndGoal.sitesService,
        siteDbPoolService: ctx.siteDbPoolService,
        sitePayService: ctx.sitePayService,
        siteEdgeSecret: cfg.OC_SITES_EDGE_SECRET,
        museBridgeHttp: mediaAndGoal.museBridgeHttp,
        museHub: mediaAndGoal.museHub,
        flowBridgeHttp: mediaAndGoal.flowBridgeHttp,
        flowHub: mediaAndGoal.flowHub,
        studio: mediaAndGoal.studioHttp,
        goalStateService: mediaAndGoal.goalStateService,
        pendingDecisionsService: pendingDecisionsRuntime.service,
        researchLibraryRouteDeps: {
          verifyClaimDeps: {
            minicheckDeps: {
              platformFlashApiKey: cfg.OPENCODE_GO_API_KEY,
              platformFlashFetch: fetchPlatformFlash,
              makeDispatcher: directEgressDispatcher,
            },
          },
        },
        containerPreviewTickets: previewTickets.containerPreviewTickets,
        containerPreviewAvailable: () => ctx.containerPreviewBridge !== undefined,
        liveBrowserTickets: previewTickets.liveBrowserTickets,
        liveBrowserStreamAvailable: () => ctx.containerPreviewBridge !== undefined,
        directContainerPreview: ctx.directContainerPreview,
        isSelfhostV5:
          runtimeChannel === "v5" &&
          flavorIdentity.status === "ok" &&
          flavorIdentity.flavor === "selfhost",
        scienceComputeEnabled:
          runtimeChannel === "v5" && flavorIdentity.status === "ok",
        pluginRuntime: pluginsRuntime.pluginFacade,
        knowledgePlanetSetup: pluginsRuntime.knowledgePlanetSetup,
        weiboSetup: pluginsRuntime.weiboSetup,
        literatureSetup: pluginsRuntime.literatureSetup,
        literatureArtifacts: pluginsRuntime.literatureArtifacts,
        zhihuSetup: pluginsRuntime.zhihuSetup,
        biliAccountSetup: pluginsRuntime.biliAccountSetup,
        douyinSetup: pluginsRuntime.douyinSetup,
        knowledgePlanetAutomation: pluginsRuntime.knowledgePlanetAutomation,
        mailer: authority.mailer,
        redis: wrapIoredis(redis),
        literatureDailyUsage: async (key) => {
          const value = await redis.get(key);
          return value === null ? 0 : Number(value);
        },
        turnstileSecret: cfg.TURNSTILE_SECRET,
        turnstileBypass: cfg.TURNSTILE_TEST_BYPASS,
        turnstileBypassAccounts: cfg.TURNSTILE_BYPASS_ACCOUNTS,
        turnstileEnforce: cfg.TURNSTILE_ENFORCE,
        turnstileSiteKey: cfg.TURNSTILE_SITE_KEY,
        requireEmailVerified: cfg.REQUIRE_EMAIL_VERIFIED,
        refreshCookieSecure: env.COMMERCIAL_INSECURE_COOKIE !== "1",
        verifyEmailUrlBase: env.COMMERCIAL_BASE_URL,
        resetPasswordUrlBase: env.COMMERCIAL_BASE_URL,
        pricing,
        modelCatalog: peekModelCatalogCache() ?? undefined,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        preCheckRedis,
        accountHealth: ctx.healthTracker!,
        paymentGateway: ctx.paymentGateway,
        wechatPay: ctx.wechatPay,
        hupijiao: ctx.hupijiao,
        hupijiaoConfig: ctx.hupijiaoConfig,
        agentRuntime: ctx.agentRuntime,
        containerRuntimeReady: Boolean(ctx.v3Deps),
        v3Supervisor: ctx.v3Deps,
        resolvePromptPrivacySupport: ctx.resolvePromptPrivacySupport,
        prewarmContainer: containerHelpers.prewarmContainer,
        preheatUserContainer: containerHelpers.preheatUserContainer,
        prepareWorkspaceContainer: containerHelpers.prepareWorkspaceContainer,
        ensureContainerReady: ctx.ensureContainerReady,
        bridgeSecret: authority.bridgeSecret,
        fileProxyEnabled: cfg.FILE_PROXY_ENABLED,
        mediaSignKey: authority.mediaSignKey,
        thumbnailCache: authority.thumbnailCache,
        wechatLiveLinkKey: authority.wechatLiveLinkKey,
        triggerCodexDisableFanout: ctx.triggerCodexDisableFanout,
        externalApiKeyProxy: ctx.externalApiKeyProxy,
        externalApiKeyModels: ctx.externalApiKeyModels,
        externalApiKeyUsage: ctx.externalApiKeyUsage,
        externalDeveloperApi: ctx.externalDeveloperApi,
      });

      registerContainerPlaneLeaderMembers({
        env,
        leaderBundle: ctx.leaderBundle!,
        trackScheduler,
        pricing,
        v3Deps: ctx.v3Deps,
        cursorExternalOutbox: ctx.cursorExternalOutbox,
      });

      ctx.containerPreviewBridge = createOptionalContainerPreviewBridge({
        env,
        holdLocalGeneration: !!ctx.v3Deps?.imageHandoff,
        containerPreviewTickets: previewTickets.containerPreviewTickets,
        liveBrowserTickets: previewTickets.liveBrowserTickets,
        modelAuthoritySigner: ctx.modelAuthoritySigner,
        containerPreviewBaseUrl: ctx.containerPreviewBaseUrl,
        dockerEnsureRunning: ctx.dockerEnsureRunning!,
      });

      const codexTurns = createCommercialCodexAndWechatTurns({
        env,
        pricing,
        preCheckRedis,
        randomBytesHex: args.randomBytesHex,
      });
      const { readCodexSessionMaxMs, newCodexRequestId, expireCodexRouteToken } = codexTurns;

      const enhanced = runtimeChannel === "v5" && flavorIdentity.status === "ok" &&
        flavorIdentity.flavor === "selfhost" && ctx.loadUserModelAuthz
        ? makeEnhancedConsolidation({
            policy: async uid => (await import("../../autoDream/entitlementRuntime.js")).getAutoDreamPolicy(uid),
            idFor: (uid, id) => args.hmacSha256Hex(jwtSecret, "memory:v3:" + uid + ":" + id).slice(0, 32),
            reserve: dreamAdmission(redis),
            run: async input => {
              const catalog = peekModelCatalogCache();
              if (!catalog || !ctx.loadUserModelAuthz) throw new Error("AUTO_DREAM_INVALID_CATALOG");
              const { runDreamGemini } = await import("../../autoDream/geminiExecutor.js");
              return runDreamGemini({
                pricing, preCheckRedis, catalog, loadUserModelAuthz: ctx.loadUserModelAuthz,
                clientSecret: () => cfg.OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? "",
              }, input);
            },
          })
        : undefined;
      ctx.autoDreamOptimizerRuntimeRef.current = createAutoDreamOptimizerRuntime({
        consolidate: enhanced,
        pricing,
        preCheckRedis,
        createCommercialCodexRoute: args.createCommercialCodexRoute,
        expireCodexRouteToken,
        newCodexRequestId,
        readCodexSessionMaxMs,
        hmacSha256Hex: (input) => args.hmacSha256Hex(jwtSecret, input),
      });

      const { wechatBroker } = bootstrapQqAndWechatChannels({
        env,
        cfg,
        controlPlaneEnabled,
        bridgeSecret: authority.bridgeSecret,
        redis,
        dockerEnsureRunning: ctx.dockerEnsureRunning!,
        pricing,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        allowedInboundModels: ctx.gatewayHooks.allowedInboundModels,
        codexTurns,
        userMediaResolver: containerHelpers.userMediaResolver,
        ensureContainerEndpointReady: containerHelpers.ensureContainerEndpointReady,
        pushRemoteHostUpload: containerHelpers.pushRemoteHostUpload,
        wechatLiveLinkKey: authority.wechatLiveLinkKey,
        pendingDecisionsRuntime,
        leaderBundle: ctx.leaderBundle!,
        trackScheduler,
        qqBotServiceRef: ctx.qqBotServiceRef,
        qqOutboundRef: ctx.qqOutboundRef,
        qqProactiveRef: ctx.qqProactiveRef,
        wechatProactiveRef: ctx.wechatProactiveRef,
        wechatBrokerRef: ctx.wechatBrokerRef,
      });
      ctx.wechatBroker = wechatBroker;
      if (chatApps) {
        ctx.qqProactiveRef.current = bindPersonalQqReminders(ctx, chatApps);
      }

      const codexBinding: CodexBindingHandle | undefined = createCodexBindingHandle({
        env,
        v3Deps: ctx.v3Deps,
        scheduler: ctx.scheduler!,
      });

      const containerLinkOn = containerLinkEnabled(
        flavorIdentity.status === "ok" ? flavorIdentity.flavor : undefined,
      );
      const { userChatBridge, recoveryDecisionBroadcast } = createCommercialUserChatBridge({
        channelStates: chatApps?.channelStates.bind(chatApps),
        channelHealth: chatApps?.channelHealth.bind(chatApps),
        onTaskFinal: chatApps?.onTaskFinal.bind(chatApps),
        env,
        cfg,
        runtimeChannel,
        dualMasterEnabled: ctx.dualMasterEnabled,
        flavorIdentity,
        v3Deps: ctx.v3Deps,
        cc5Runtime: ctx.cc5Runtime,
        containerLinkOn,
        modelSwitchCost: ctx.modelSwitchCost!,
        jwtSecret,
        systemActions: ctx.systemActions,
        resolveContainerEndpoint: ctx.resolveContainerEndpoint!,
        modelAuthoritySigner: ctx.modelAuthoritySigner,
        modelCatalogCache: ctx.modelCatalogCache,
        webDistDir: ctx.options.webDistDir,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        pricing,
        goalStateService: mediaAndGoal.goalStateService,
        dispatchAdmissionBackend: ctx.dispatchAdmissionBackend,
        codexBinding,
        createCommercialCodexRoute: args.createCommercialCodexRoute,
        scheduler: ctx.scheduler!,
        healthTracker: ctx.healthTracker,
        triggerCodexDisableFanout: ctx.triggerCodexDisableFanout,
        redis,
        preCheckRedis,
        selfHostUuid: ctx.selfHostUuid,
        appendCostCreditsForUser: ctx.appendCostCreditsForUser!,
        slotRelayClient: ctx.slotRelayClient!,
      });
      ctx.userChatBridge = userChatBridge;
      ctx.cronOriginBridgeRef = userChatBridge;
      ctx.bridgeBroadcastRef.current = (uid, payload) => {
        userChatBridge.broadcastToUser(uid, payload);
      };
      ctx.recoveryDecisionBroadcastRef.current = recoveryDecisionBroadcast;
      ctx.goalBroadcastRef.current = (uid, payload) => {
        userChatBridge.broadcastToUser(uid, payload);
      };
      ctx.studioPushRef.current = (uid, payload) => {
        userChatBridge.broadcastToUser(uid, payload);
      };
      ctx.goalSyncRef.current = (uid, payload) => {
        userChatBridge.syncGoalToContainers(uid, payload);
      };
      ctx.slotRelayLocalRef.current = {
        onlineUserSubset: (uids) => userChatBridge.onlineUserSubset(uids),
        broadcastToUsers: (uids, payload) => userChatBridge.broadcastToUsers(uids, payload),
      };

      ctx.voiceTranscribeHandler = createCommercialVoiceTranscribe({ jwtSecret, cfg });
    },
  };
}
