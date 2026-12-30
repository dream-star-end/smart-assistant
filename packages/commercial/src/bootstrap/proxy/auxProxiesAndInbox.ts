/**
 * Auxiliary internal proxies, server-authored/project/media/sites/MCP handlers,
 * inbox/cron handlers, and channel outbound/proactive route dispatchers.
 */
import {
  ARTIFACT_BLOB_INTERNAL_PREFIX,
  AUTHORITY_STATE_INTERNAL_PREFIX,
  RELEASE_BRIDGE_PREFIX,
  SITES_AGENT_INTERNAL_PREFIX,
  STUDIO_AGENT_INTERNAL_PREFIX,
} from "@openclaude/protocol";
import {
  appendServerAuthoredMessage,
  appendServerAuthoredMessageDrainByUser,
  appendServerAuthoredMessageForRequest,
  drainDelegateCostForClientSession,
  getClientSession,
  patchServerAuthoredMessage,
  readArchivedMessages,
} from "@openclaude/storage";
import { directEgressDispatcher } from "../../account-pool/egressDispatcher.js";
import { getProviderRoutingAvailability } from "../../admin/providerHealthGate.js";
import { listAgentCostOverrides } from "../../billing/agentMultiplier.js";
import { checkUserQuotaAnomaly } from "../../billing/quotaAnomaly.js";
import { applyTurnWaiver } from "../../billing/refund.js";
import { makeContainerRequestVerifier } from "../../auth/containerIdentity.js";
import { getDefaultColdVolumeFileRehydrator } from "../../agent-sandbox/coldVolumeFiles.js";
import {
  CONNECTORS_RPC_PREFIX,
  PLUGINS_RPC_PREFIX,
  makeConnectorsRpcHandler,
  type ConnectorsRpcHandler,
} from "../../connectors/rpc.js";
import { makeCcbTranscriptRestoreReader } from "../../db/ccbTranscriptRestoreReader.js";
import { proofSources } from "../../http/mediaProofSource.js";
import { makeMediaProofReader } from "../../db/sessions/pgMediaProof.js";
import { makeSessionProofReader } from "../../db/sessions/pgMemoryProof.js";
import { getPool } from "../../db/index.js";
import { PgSessionAuthorityStateStore } from "../../db/threeLayerStateStore.js";
import { defaultCutoverInFlightTracker } from "../../deploy/cutoverReadiness.js";
import {
  persistPermissionAuthority,
  settlePermissionPromptFromRuntime,
} from "../../dispatch/turnControlStore.js";
import { makeInternalArtifactBlobsHandler } from "../../http/internalArtifactBlobs.js";
import { makeInternalAuthorityStateHandler } from "../../http/internalAuthorityState.js";
import {
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  makeInternalAssistantSessionsHandler,
} from "../../http/internalAssistantSessions.js";
import {
  CCB_TRANSCRIPT_RESTORE_PATH,
  makeCcbTranscriptRestoreHandler,
} from "../../http/internalCcbTranscriptRestore.js";
import {
  CRON_ORIGIN_INJECT_PATH,
  makeCronOriginInjectHandler,
  type CronOriginInjectHandler,
} from "../../http/internalCronOriginInject.js";
import {
  INBOX_ALERT_PATH,
  INBOX_POST_PATH,
  makeInboxPostHandler,
  type InboxPostHandler,
  type InboxPostMessage,
} from "../../http/internalInboxPost.js";
import {
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PATH,
  makeModelCatalogHandler,
  type ModelCatalogHandler,
} from "../../http/internalModelCatalog.js";
import {
  RUNTIME_CONFIG_PATH,
  makeInternalRuntimeConfigHandler,
  type InternalRuntimeConfigHandler,
} from "../../http/internalRuntimeConfig.js";
import {
  PLATFORM_PROMPT_SLOTS_PATH,
  makePlatformPromptSlotsHandler,
  type PlatformPromptSlotsHandler,
} from "../../http/internalPlatformPromptSlots.js";
import {
  PROJECT_ASSETS_REGISTER_PATH,
  makeInternalProjectAssetsHandler,
  type InternalProjectAssetsHandler,
} from "../../http/internalProjectAssets.js";
import {
  PROJECT_CONTEXT_PATH,
  makeInternalProjectContextHandler,
  type InternalProjectContextHandler,
} from "../../http/internalProjectContext.js";
import {
  PROJECT_SEARCH_PATH,
  makeInternalProjectSearchHandler,
  type InternalProjectSearchHandler,
} from "../../http/internalProjectSearch.js";
import { makeInternalReleaseBridgeHandler } from "../../http/internalReleaseBridge.js";
import {
  SERVER_AUTHORED_PATH,
  TURN_TAPE_STATE_PATH,
  makeServerAuthoredHandler,
  makeTurnTapeStateHandler,
  type ServerAuthoredHandler,
} from "../../http/internalServerAuthored.js";
import { prepareSearchEmbedding } from "../../openai/platformSkillEmbedding.js";
import { fetchPlatformFlash } from "../../http/proxy/shared.js";
import { createCronDeliveryInboxMessage, createInboxMessage } from "../../inbox/inbox.js";
import {
  LITERATURE_SEARCH_PATH,
  makeLiteratureProxyHandler,
  type LiteratureProxyHandler,
} from "../../literatureProxy.js";
import { REMOTE_MCP_INTERNAL_PREFIX, makeRemoteMcpInternalHandler } from "../../mcp/http.js";
import {
  MEDIA_GENERATION_INTERNAL_PREFIX,
  makeMediaGenerationInternalHandler,
  type MediaGenerationInternalHandler,
} from "../../media-generation/http.js";
import { mediaProxyKey } from "../../minimax/mediaKey.js";
import {
  MINIMAX_MEDIA_PATH,
  makeMiniMaxMediaHandler,
  type MiniMaxMediaHandler,
} from "../../minimax/mediaProxy.js";
import {
  MINIMAX_WEB_SEARCH_PATH,
  makeMiniMaxWebSearchHandler,
  type MiniMaxWebSearchHandler,
} from "../../minimax/webSearchProxy.js";
import { makeMuseInternalHandler } from "../../muse/internalHttp.js";
import { MUSE_INTERNAL_PREFIX } from "../../muse/protocol.js";
import { makeFlowInternalHandler } from "../../flow/internalHttp.js";
import { FLOW_INTERNAL_PREFIX } from "../../flow/protocol.js";
import { makeStudioInternalHandler } from "../../media-studio/internalHttp.js";
import { OCR_PREFIX, makeOcrProxyHandler, type OcrProxyHandler } from "../../ocr/ocrProxy.js";
import { PgOcrJobStore } from "../../ocr/ocrStore.js";
import { PREFS_PLUGIN_ENABLEMENT } from "../../plugins/enablement.js";
import { recordProductFrictionEvent } from "../../productFriction/events.js";
import { QQ_OUTBOUND_PATH, QQ_PROACTIVE_PATH } from "../../qqbot/receiver.js";
import {
  RESEARCH_PREFIX,
  makeResearchProxyHandler,
  type ResearchProxyHandler,
} from "../../research/researchProxy.js";
import { makeSitesInternalHandler } from "../../sites/internalHttp.js";
import {
  TAVILY_WEB_SEARCH_PATH,
  makeTavilyWebSearchHandler,
  type TavilyWebSearchHandler,
} from "../../tavily/webSearchProxy.js";
import { WECHAT_OUTBOUND_PATH } from "../../wechat/outboundReceiver.js";
import { WECHAT_PROACTIVE_PATH } from "../../wechat/proactiveReceiver.js";
import type {
  InternalProxyBootstrapDeps,
  InternalProxySharedAssembly,
  InternalRouteDispatcher,
} from "./types.js";

export interface AuxAndInboxAssembly {
  serverAuthoredStorage: {
    appendServerAuthoredMessage: typeof appendServerAuthoredMessage;
    appendServerAuthoredMessageForRequest: typeof appendServerAuthoredMessageForRequest;
    appendServerAuthoredMessageDrainByUser: typeof appendServerAuthoredMessageDrainByUser;
    drainDelegateCostForClientSession: typeof drainDelegateCostForClientSession;
    getClientSession: typeof getClientSession;
    readArchivedMessages: typeof readArchivedMessages;
    patchServerAuthoredMessage: typeof patchServerAuthoredMessage;
  };
  modelCatalogHandler: ModelCatalogHandler | null;
  dispatchPreGrok: InternalRouteDispatcher;
  dispatchInboxAndCronOrigin: InternalRouteDispatcher;
  dispatchChannelOutbound: InternalRouteDispatcher;
}

export function assembleAuxAndInboxHandlers(
  deps: InternalProxyBootstrapDeps,
  shared: InternalProxySharedAssembly,
): AuxAndInboxAssembly {
  const { identityRepo, modelCatalogForProxy } = shared;
  const serverAuthoredStorage = {
    appendServerAuthoredMessage,
    appendServerAuthoredMessageForRequest,
    appendServerAuthoredMessageDrainByUser,
    drainDelegateCostForClientSession,
    getClientSession,
    readArchivedMessages,
    patchServerAuthoredMessage,
  };
  const serverAuthoredHandler: ServerAuthoredHandler = makeServerAuthoredHandler({
    identityRepo,
    losslessTurnTapeStorage: deps.losslessTurnTapeStorage,
    settleCodexBilling: deps.settleTapeEngineBilling,
    applyTurnWaiver: (input) => applyTurnWaiver(getPool(), input),
    broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
    onTapeFinalized: () => deps.tapeSchedulerKickRef.current(),
    persistPermissionAuthority: (input) => persistPermissionAuthority(getPool(), input),
    settlePermissionPrompt: (input) => settlePermissionPromptFromRuntime(getPool(), input),
    storage: serverAuthoredStorage,
    recordOversized: ({ userId, requestId, sessionId }) => {
      void recordProductFrictionEvent(
        {
          correlation: requestId,
          userId,
          surface: "session",
          stage: "persist",
          code: "SESSION_OVERSIZED",
          outcome: "failed",
          sessionId,
        },
        getPool(),
      ).catch(() => {
        /* best-effort friction telemetry */
      });
    },
  });
  const ccbTranscriptRestoreHandler = makeCcbTranscriptRestoreHandler({
    identityRepo,
    read: makeCcbTranscriptRestoreReader(getPool()),
  });
  const turnTapeStateHandler: ServerAuthoredHandler = makeTurnTapeStateHandler({
    identityRepo,
    storage: deps.dispatchAdmissionBackend,
  });
  const literatureProxyHandler: LiteratureProxyHandler = makeLiteratureProxyHandler({
    identityRepo,
    redis: deps.redis,
  });
  const connectorsRpcHandler: ConnectorsRpcHandler = makeConnectorsRpcHandler({
    identityRepo,
    redis: deps.redis,
    pluginFacade: deps.pluginFacade,
    pluginEnablement: PREFS_PLUGIN_ENABLEMENT,
  });
  const researchProxyHandler: ResearchProxyHandler = makeResearchProxyHandler({
    scienceEnabled: deps.runtimeChannel === "v5" && deps.flavorIdentity.status === "ok",
    identityRepo,
    redis: deps.redis,
    platformFlashApiKey: deps.cfg.OPENCODE_GO_API_KEY,
    prepareEmbedding: prepareSearchEmbedding,
    platformFlashFetch: fetchPlatformFlash,
    minicheckDispatcher: directEgressDispatcher,
  });
  const ocrProxyHandler: OcrProxyHandler = makeOcrProxyHandler({
    identityRepo,
    store: new PgOcrJobStore(getPool()),
  });
  const platformPromptSlotsHandler: PlatformPromptSlotsHandler = makePlatformPromptSlotsHandler({
    identityRepo,
    pricingCache: deps.pricing,
    catalog: modelCatalogForProxy,
  });
  const projectContextHandler: InternalProjectContextHandler = makeInternalProjectContextHandler({
    identityRepo,
  });
  const projectAssetsHandler: InternalProjectAssetsHandler = makeInternalProjectAssetsHandler({
    identityRepo,
  });
  const projectSearchHandler: InternalProjectSearchHandler = makeInternalProjectSearchHandler({
    identityRepo,
  });
  const minimaxMediaHandler: MiniMaxMediaHandler = makeMiniMaxMediaHandler({
    identityRepo,
    pgPool: getPool(),
    tokenPlanKey: mediaProxyKey(deps.cfg),
    windowCap: deps.cfg.OC_MINIMAX_MEDIA_WINDOW_MAX_CALLS,
  });
  const mediaGenerationInternalHandler: MediaGenerationInternalHandler =
    makeMediaGenerationInternalHandler({
      identityRepo,
      service: deps.mediaGenerationService,
    });
  const museInternalHandler = makeMuseInternalHandler({ identityRepo, hub: deps.museHub });
  const flowInternalHandler = makeFlowInternalHandler({ identityRepo, hub: deps.flowHub });
  const studioInternalHandler = makeStudioInternalHandler({
    identityRepo,
    studio: deps.studioHttp,
    pool: getPool(),
  });
  defaultCutoverInFlightTracker.setMuseJobsGetter(
    () =>
      (deps.museHub?.activeNonDurableJobCount() ?? 0) + (deps.flowHub?.activeJobCount() ?? 0),
  );
  const sitesInternalHandler = makeSitesInternalHandler({
    identityRepo,
    sites: deps.sitesService,
    siteDbPool: deps.siteDbPoolService,
  });
  const remoteMcpInternalHandler = makeRemoteMcpInternalHandler({
    identityRepo,
  });
  const releaseBridgeHandler = makeInternalReleaseBridgeHandler({
    identityRepo,
    env: deps.env,
  });
  const containerRequestVerifier = makeContainerRequestVerifier(identityRepo);
  const authorityStateHandler = makeInternalAuthorityStateHandler({
    verify: containerRequestVerifier,
    store: new PgSessionAuthorityStateStore(getPool()),
    pgPool: getPool(),
  });
  const artifactBlobsHandler = makeInternalArtifactBlobsHandler({
    verify: containerRequestVerifier,
    getStore: () => deps.getArtifactBlobStore?.(),
    ...(deps.runtimeChannel === "v5" && deps.selfHostUuid
      ? { generatedRecall: { hostUuid: deps.selfHostUuid, getReader: getDefaultColdVolumeFileRehydrator } }
      : {}),
  });
  const personalDb = deps.runtimeChannel === "v5" && deps.flavorIdentity.status === "ok" &&
    deps.flavorIdentity.flavor === "selfhost" ? getPool() : undefined;
  const assistantSessionsHandler = makeInternalAssistantSessionsHandler({
    coordinationDb: personalDb,
    readMediaProof: personalDb ? makeMediaProofReader(personalDb, proofSources) : undefined,
    readMemoryProof: personalDb ? makeSessionProofReader(personalDb) : undefined,
    verify: containerRequestVerifier,
    getPendingDecisionsService: deps.getPendingDecisionsService,
    checkQuotaAnomaly: (uid) => checkUserQuotaAnomaly(getPool(), uid),
    onSyncPrefs: (uid, chatAppsSyncEnabled) =>
      deps.chatAppsAssistantRef?.current?.syncPrefs(uid, chatAppsSyncEnabled),
    sendAssistantPush: async (uid, outboundId, text, kind) =>
      (await deps.chatAppsAssistantRef?.current?.sendPush(uid, outboundId, text, kind)) ?? 0,
  });
  const tavilyWebSearchHandler: TavilyWebSearchHandler = makeTavilyWebSearchHandler({
    identityRepo,
    apiKey: deps.cfg.TAVILY_API_KEY,
  });
  const minimaxWebSearchHandler: MiniMaxWebSearchHandler = makeMiniMaxWebSearchHandler({
    identityRepo,
    tokenPlanKey: deps.cfg.MINIMAX_TOKEN_PLAN_KEY,
  });

  const cronOriginInjectHandler: CronOriginInjectHandler = makeCronOriginInjectHandler({
    identityRepo,
    inject: (input) => {
      const bridge = deps.getCronOriginBridge();
      return bridge
        ? bridge.injectCronOriginTurn(input)
        : Promise.resolve({ kind: "no_transport" as const });
    },
  });
  const postInboxToUser = async (uid: number, msg: InboxPostMessage) => {
    const adminRow = await getPool().query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1`,
    );
    const senderId = adminRow.rows[0]?.id;
    if (!senderId) throw new Error("inbox-post: no active admin sender");
    if (msg.deliveryKey) {
      await createCronDeliveryInboxMessage({
        userId: uid,
        title: msg.title,
        bodyMd: msg.bodyMd,
        level: msg.level,
        createdBy: senderId,
        deliveryKey: msg.deliveryKey,
      });
      return;
    }
    await createInboxMessage(senderId, {
      audience: "user",
      user_id: uid,
      title: msg.title,
      body_md: msg.bodyMd,
      level: msg.level,
      category: msg.category ?? "user",
      ...(msg.threadKey ? { thread_key: `${msg.threadKey}:user:${uid}` } : {}),
    });
  };
  const inboxPostHandler: InboxPostHandler = makeInboxPostHandler({
    identityRepo,
    postMessage: postInboxToUser,
  });
  const inboxAlertHandler: InboxPostHandler = makeInboxPostHandler({
    identityRepo,
    postMessage: postInboxToUser,
    allowWarning: true,
  });
  const modelCatalogHandler: ModelCatalogHandler | null = modelCatalogForProxy
    ? makeModelCatalogHandler({
        identityRepo,
        catalog: modelCatalogForProxy,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        loadRoutingAvailability: () =>
          getProviderRoutingAvailability(Date.now(), undefined, undefined, true),
        loadAgentCostOverrides: () => listAgentCostOverrides(getPool()),
      })
    : null;
  const runtimeConfigHandler: InternalRuntimeConfigHandler = makeInternalRuntimeConfigHandler({
    identityRepo,
    loadUserModelAuthz: deps.loadUserModelAuthz,
  });

  const dispatchPreGrok: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (
      modelCatalogHandler &&
      (path === MODEL_CATALOG_PATH || path === MODEL_CATALOG_EPOCH_PATH)
    ) {
      return modelCatalogHandler(req, res, ctx);
    }
    if (path === RUNTIME_CONFIG_PATH) {
      return runtimeConfigHandler(req, res, ctx);
    }
    if (path === SERVER_AUTHORED_PATH) return serverAuthoredHandler(req, res, ctx);
    if (path === CCB_TRANSCRIPT_RESTORE_PATH) return ccbTranscriptRestoreHandler(req, res, ctx);
    if (path === TURN_TAPE_STATE_PATH) return turnTapeStateHandler(req, res, ctx);
    if (path === LITERATURE_SEARCH_PATH) return literatureProxyHandler(req, res, ctx);
    if (path.startsWith(CONNECTORS_RPC_PREFIX) || path.startsWith(PLUGINS_RPC_PREFIX)) {
      return connectorsRpcHandler(req, res, ctx);
    }
    if (path.startsWith(REMOTE_MCP_INTERNAL_PREFIX)) {
      return remoteMcpInternalHandler(req, res, ctx);
    }
    if (path === RELEASE_BRIDGE_PREFIX || path.startsWith(`${RELEASE_BRIDGE_PREFIX}/`)) {
      return releaseBridgeHandler(req, res, ctx);
    }
    if (path.startsWith(RESEARCH_PREFIX)) return researchProxyHandler(req, res, ctx);
    if (path.startsWith(OCR_PREFIX)) return ocrProxyHandler(req, res, ctx);
    if (path === PLATFORM_PROMPT_SLOTS_PATH) return platformPromptSlotsHandler(req, res, ctx);
    if (path === PROJECT_CONTEXT_PATH) return projectContextHandler(req, res, ctx);
    if (path === PROJECT_ASSETS_REGISTER_PATH) return projectAssetsHandler(req, res, ctx);
    if (path === PROJECT_SEARCH_PATH) return projectSearchHandler(req, res, ctx);
    if (path === MINIMAX_MEDIA_PATH) return minimaxMediaHandler(req, res, ctx);
    if (
      path === MEDIA_GENERATION_INTERNAL_PREFIX ||
      path.startsWith(`${MEDIA_GENERATION_INTERNAL_PREFIX}/`)
    ) {
      return mediaGenerationInternalHandler(req, res, ctx);
    }
    if (path === MUSE_INTERNAL_PREFIX || path.startsWith(`${MUSE_INTERNAL_PREFIX}/`)) {
      return museInternalHandler(req, res, ctx);
    }
    if (path === FLOW_INTERNAL_PREFIX || path.startsWith(`${FLOW_INTERNAL_PREFIX}/`)) {
      return flowInternalHandler(req, res, ctx);
    }
    if (
      path === STUDIO_AGENT_INTERNAL_PREFIX ||
      path.startsWith(`${STUDIO_AGENT_INTERNAL_PREFIX}/`)
    ) {
      return studioInternalHandler(req, res, ctx);
    }
    if (path.startsWith(SITES_AGENT_INTERNAL_PREFIX)) {
      return sitesInternalHandler(req, res, ctx);
    }
    if (path.startsWith(AUTHORITY_STATE_INTERNAL_PREFIX)) {
      return authorityStateHandler(req, res, ctx);
    }
    if (path.startsWith(ARTIFACT_BLOB_INTERNAL_PREFIX)) {
      return artifactBlobsHandler(req, res, ctx);
    }
    if (path === ASSISTANT_SESSIONS_INTERNAL_PATH) {
      return assistantSessionsHandler(req, res, ctx);
    }
    if (path === TAVILY_WEB_SEARCH_PATH) return tavilyWebSearchHandler(req, res, ctx);
    if (path === MINIMAX_WEB_SEARCH_PATH) return minimaxWebSearchHandler(req, res, ctx);
    return undefined;
  };

  const dispatchInboxAndCronOrigin: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path === CRON_ORIGIN_INJECT_PATH) return cronOriginInjectHandler(req, res, ctx);
    if (path === INBOX_POST_PATH) return inboxPostHandler(req, res, ctx);
    if (path === INBOX_ALERT_PATH) return inboxAlertHandler(req, res, ctx);
    return undefined;
  };

  const dispatchChannelOutbound: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path === WECHAT_OUTBOUND_PATH) {
      const broker = deps.wechatBrokerRef.current;
      if (!broker) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: {
              code: "WECHAT_BROKER_NOT_ASSEMBLED",
              message: "wechat broker not assembled",
            },
          }),
        );
        return Promise.resolve();
      }
      return broker.outboundHandler(req, res, ctx);
    }
    if (path === WECHAT_PROACTIVE_PATH) {
      const proactive = deps.wechatProactiveRef.current;
      if (!proactive) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: {
              code: "WECHAT_BROKER_NOT_ASSEMBLED",
              message: "wechat broker not assembled",
            },
          }),
        );
        return Promise.resolve();
      }
      return proactive(req, res, ctx);
    }
    if (path === QQ_OUTBOUND_PATH) {
      const receiver = deps.qqOutboundRef.current;
      if (!receiver) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: { code: "QQ_BOT_NOT_ASSEMBLED", message: "QQ Bot not assembled" },
          }),
        );
        return Promise.resolve();
      }
      return receiver(req, res, ctx);
    }
    if (path === QQ_PROACTIVE_PATH) {
      const receiver = deps.qqProactiveRef.current;
      if (!receiver) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: { code: "QQ_BOT_NOT_ASSEMBLED", message: "QQ Bot not assembled" },
          }),
        );
        return Promise.resolve();
      }
      return receiver(req, res, ctx);
    }
    return undefined;
  };

  return {
    serverAuthoredStorage,
    modelCatalogHandler,
    dispatchPreGrok,
    dispatchInboxAndCronOrigin,
    dispatchChannelOutbound,
  };
}
