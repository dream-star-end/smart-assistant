/**
 * Internal proxy, internal container route dispatcher, control listener (healthz /
 * control-probe / VIP), external API-key proxy, and external mTLS listener bootstrap.
 *
 * Orchestrates domain sub-assemblers in `./proxy/*` while preserving Grok startup
 * wiring and exact route/listener initialization ordering.
 */
import { grokRunMaxCost, makeGrokRunner, makeGrokVisionHandler, resettleGrokRun, makeGrokWebSearchHandler } from '../grok/application.js'
import type { Server as HttpServer } from "node:http";
import {
  apiKeyPoolConfiguredServices,
  apiKeyPoolHasMembers,
  importEnvApiKeys,
  primeApiKeyPool,
  selectApiKey,
  startApiKeyPoolCache,
} from "../account-pool/apiKeyPool.js";
import {
  expireGrokRouteContextByLease,
  listEnabledGroupsForModel,
  resolveGrokRouteContext,
} from "../account-pool/groups.js";
import { getResearchConfigPublic } from "../admin/researchConfig.js";
import { getPhase6AccountUuidEnforce, getSessionPinMode } from "../admin/runtimeFlags.js";
import type { CronWakeRunner } from "../agent-sandbox/cronWake.js";
import { createPgIdentityRepo } from "../auth/containerIdentity.js";
import { makeContainerIdentityStrategy } from "../auth/proxyIdentity.js";
import {
  authorityKeyringProvider,
  getModelCatalogCache,
  isModelAuthorityEnforced,
  peekModelCatalogCache,
} from "../billing/modelCatalogRuntime.js";
import { getPool } from "../db/index.js";
import type { ControlListener } from "../deploy/controlListener.js";
import {
  GROK_VISION_PATH,
  listAvailableDirectorModels,
  type GrokVisionHandler,
} from "../grok/visionProxy.js";
import {
  GROK_WEB_SEARCH_PATH,
  type GrokWebSearchHandler,
} from "../grok/webSearchProxy.js";
import {
  ConcurrencyLimiter,
  DEFAULT_MAX_CONCURRENT_PER_UID,
  DEFAULT_PROXY_RATE_LIMIT,
  FallbackRateLimiter,
  makeAnthropicProxyHandler,
  type AnthropicProxyHandler,
} from "../http/anthropicProxy.js";
import { COST_EVENT_PATH, makeCostEventHandler, type CostEventHandler } from "../http/internalCostEvent.js";
import { CRON_INDEX_PATH, makeCronIndexHandler, type CronIndexHandler } from "../http/internalCronIndex.js";
import { isDelegateAntigravityRoutePath } from "../http/internalDelegateAntigravityRoute.js";
import {
  isDelegateGrokRoutePath,
  makeDelegateGrokRouteHandler,
  type DelegateGrokRouteHandler,
} from "../http/internalDelegateGrokRoute.js";
import { isDelegateRemoteLaneInternalPath } from "../http/internalDelegateRemoteLane.js";
import { GROK_RELAY_PREFIX, makeGrokRelayHealthRecorder } from "../http/internalGrokRelay.js";
import { assertSeedModelsActive } from "../http/internalModelCatalog.js";
import {
  assertPlatformDefaultModelConfigured,
  staticProviderKeysFromConfig,
} from "../http/proxy/staticProviderMeta.js";
import {
  createAntigravityDirectorAdapter,
  type AntigravityDirectorAdapter,
} from "../http/proxy/antigravityDirectorAdapter.js";
import { sendJson } from "../http/util.js";
import { rootLogger } from "../logging/logger.js";
import {
  seedPlatformGeneralAgents,
  seedPlatformResearchAgents,
} from "../marketplace/seedPlatformAgentsRunner.js";
import { seedPlatformSkills } from "../marketplace/seedPlatformSkills.js";
import { startStudioOrchestrator } from "../media-studio/orchestrator/assemble.js";
import { INTERNAL_SYSTEM_ACTIONS_PATH } from "../system-assistant/internalHttp.js";
import { assembleAuxAndInboxHandlers } from "./proxy/auxProxiesAndInbox.js";
import {
  startDesktopTlsListenerInBackground,
  startInternalControlAndProxyListener,
} from "./proxy/controlAndDesktopListeners.js";
import { createStudioDirector } from "../http/proxy/studioDirectorAdapter.js";
import { assembleInternalRelayRoutes } from "./proxy/internalRelayRoutes.js";
import {
  assembleMcpAndSkillHandlers,
  seedDefaultConnectorsInBackground,
} from "./proxy/mcpAndSkillSeeds.js";
import type {
  InternalProxyBootstrapDeps,
  InternalProxyBootstrapResult,
  InternalProxySharedAssembly,
} from "./proxy/types.js";

export type { InternalProxyBootstrapDeps, InternalProxyBootstrapResult } from "./proxy/types.js";
export {
  bootstrapExternalApiKeyProxy,
  bootstrapExternalMtlsListener,
} from "./proxy/externalApiListeners.js";

function wireStudioOrchestrator(
  deps: InternalProxyBootstrapDeps,
  modelCatalogForProxy: ReturnType<typeof peekModelCatalogCache> | undefined,
  visionStaticProviderKeys: ReturnType<typeof staticProviderKeysFromConfig>,
  antigravityDirector: AntigravityDirectorAdapter,
): void {
  if (!deps.studioHttp) return;
  const studioGrokCatalog = {
    async assertFresh() {
      const cache = modelCatalogForProxy ?? peekModelCatalogCache();
      if (!cache) throw new Error("GROK_VISION_CATALOG_UNAVAILABLE");
      return cache.assertFresh();
    },
  };
  const resolveStaticApiKey = async (
    providerId: Parameters<typeof selectApiKey>[0],
    userId: bigint,
  ) => {
    const picked = await selectApiKey(providerId, `studio:u:${userId.toString()}`, undefined, {
      userId,
    });
    return picked?.apiKey ?? null;
  };
  const studioDirectorDeps = {
    ...createStudioDirector({ healthTracker: deps.healthTracker }),
    staticProviderKeys: visionStaticProviderKeys,
    resolveStaticApiKey,
    apiKeyPoolHasMembers: (providerId: Parameters<typeof apiKeyPoolHasMembers>[0]) =>
      apiKeyPoolHasMembers(providerId),
    ...antigravityDirector,
  };
  deps.studioHttp.catalog = studioGrokCatalog;
  deps.studioHttp.directorModels = (user) =>
    listAvailableDirectorModels(
      {
        catalog: studioGrokCatalog,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        ...studioDirectorDeps,
      },
      BigInt(user.id),
    );
  deps.setStopStudioOrchestrator(
    startStudioOrchestrator({
      cfg: deps.cfg,
      pool: getPool(),
      studio: deps.studioHttp,
      museHub: deps.museHub,
      push: (uid, frame) => deps.studioPushRef.current(uid, frame),
      grok: makeGrokRunner({
        getPool,
        preCheckRedis: deps.preCheckRedis,
        pricing: deps.pricing,
        catalog: studioGrokCatalog,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        recordStatus: makeGrokRelayHealthRecorder({ health: deps.healthTracker }),
        ...studioDirectorDeps,
      }),
      grokMaxCost: (model) => grokRunMaxCost(studioGrokCatalog, model),
      grokResettle: (i) =>
        resettleGrokRun(
          { getPool, preCheckRedis: deps.preCheckRedis, pricing: deps.pricing },
          { ...i, containerId: null, durationMs: 0 },
        ),
      leaderBundle: deps.leaderBundle,
    })?.stop,
  );
}

export async function bootstrapInternalProxyAndListeners(
  deps: InternalProxyBootstrapDeps,
): Promise<InternalProxyBootstrapResult> {
  let internalProxyServer: HttpServer | undefined;
  let internalProxyHandler: AnthropicProxyHandler | undefined;
  let internalProxyAddress: { host: string; port: number } | undefined;
  let dispatchInternal: AnthropicProxyHandler | undefined;
  let controlListener: ControlListener | undefined;

  if (
    !deps.skipInternalProxy &&
    deps.proxyBind &&
    deps.proxyPort !== undefined &&
    deps.selfHostUuid
  ) {
    await importEnvApiKeys({ ...staticProviderKeysFromConfig(deps.cfg), zcode: deps.cfg.ZAI_CODING_PLAN_KEY }).catch((err) =>
      console.warn("[commercial] api-key pool env import failed:", (err as Error)?.message ?? err),
    );
    await primeApiKeyPool().catch(() => {
      /* best-effort cache prime */
    });
    startApiKeyPoolCache();
    assertPlatformDefaultModelConfigured(deps.cfg, {
      apiKeyPoolConfigured: (service) => apiKeyPoolConfiguredServices().has(service),
    });
    try {
      const identityRepo = createPgIdentityRepo();
      const rateLimitRedis = deps.sharedRateLimitRedis;
      const identityStrategy = makeContainerIdentityStrategy({
        repo: identityRepo,
        pricing: deps.pricing,
        loadUserModelAuthz: deps.loadUserModelAuthz,
      });
      const modelAuthorityEnforce = isModelAuthorityEnforced();
      let modelCatalogForProxy: Awaited<ReturnType<typeof getModelCatalogCache>> | undefined;
      try {
        modelCatalogForProxy = await getModelCatalogCache();
      } catch (err) {
        if (modelAuthorityEnforce) throw err;
        console.error(
          "[commercial] model catalog load failed (shadow mode → legacy 判定继续):",
          err,
        );
      }
      const sharedProxyConcurrency = new ConcurrencyLimiter(DEFAULT_MAX_CONCURRENT_PER_UID);
      const sharedProxyFallback = new FallbackRateLimiter(
        DEFAULT_PROXY_RATE_LIMIT.windowSeconds,
        Math.max(1, Math.floor(DEFAULT_PROXY_RATE_LIMIT.max / 3)),
      );
      internalProxyHandler = makeAnthropicProxyHandler({
        pgPool: getPool(),
        pricing: deps.pricing,
        preCheckRedis: deps.preCheckRedis,
        scheduler: deps.scheduler,
        modelCatalog: modelCatalogForProxy,
        modelAuthorityEnforce,
        authorityKeyring: authorityKeyringProvider(),
        identity: identityStrategy,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        rateLimitRedis,
        concurrencyLimiter: sharedProxyConcurrency,
        fallbackLimiter: sharedProxyFallback,
        refreshDeps: {
          health: deps.healthTracker,
          triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
        },
        broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
        appendCostCredits: deps.appendCostCreditsForUser,
        staticProviderKeys: staticProviderKeysFromConfig(deps.cfg),
        apiKeyPoolEnabled: true,
        getPhase6AccountUuidEnforce,
        getSessionPinMode,
        listEnabledAccountGroupsForModel: listEnabledGroupsForModel,
      });

      const shared: InternalProxySharedAssembly = {
        identityRepo,
        rateLimitRedis,
        modelCatalogForProxy,
        modelAuthorityEnforce,
        sharedProxyConcurrency,
        sharedProxyFallback,
      };
      const auxHandlers = assembleAuxAndInboxHandlers(deps, shared);

      const grokWebSearchHandler: GrokWebSearchHandler = makeGrokWebSearchHandler({ identityRepo });
      const visionStaticProviderKeys = staticProviderKeysFromConfig(deps.cfg);
      const antigravityDirector = createAntigravityDirectorAdapter({
        clientSecret: () => deps.cfg.OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? "",
      });
      const grokVisionHandler: GrokVisionHandler = makeGrokVisionHandler({
        identityRepo,
        getPool,
        preCheckRedis: deps.preCheckRedis,
        pricing: deps.pricing,
        catalog: {
          async assertFresh() {
            const cache = modelCatalogForProxy ?? peekModelCatalogCache();
            if (!cache) throw new Error("GROK_VISION_CATALOG_UNAVAILABLE");
            return cache.assertFresh();
          },
        },
        loadUserModelAuthz: deps.loadUserModelAuthz,
        recordStatus: makeGrokRelayHealthRecorder({ health: deps.healthTracker }),
        broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
        staticProviderKeys: visionStaticProviderKeys,
        resolveStaticApiKey: async (providerId, userId) => {
          const picked = await selectApiKey(providerId, `vision:u:${userId.toString()}`, undefined, {
            userId,
          });
          return picked?.apiKey ?? null;
        },
        apiKeyPoolHasMembers: (providerId) => apiKeyPoolHasMembers(providerId),
        ...antigravityDirector,
      });
      wireStudioOrchestrator(deps, modelCatalogForProxy, visionStaticProviderKeys, antigravityDirector);

      const relayRoutes = assembleInternalRelayRoutes(deps, shared);
      const grokRelayHandler = deps.createGrokRelayHandler(identityRepo);
      const delegateGrokRouteHandler: DelegateGrokRouteHandler = makeDelegateGrokRouteHandler({
        identityRepo,
        allocate: (input) => deps.allocateGrokRelayRoute({ ...input, origin: "delegate" }),
        release: async ({ routeToken, containerId, userId }) => {
          const context = await resolveGrokRouteContext({ token: routeToken, containerId, userId });
          if (!context) return false;
          await expireGrokRouteContextByLease(context.accountId, context.slotId, undefined, (id, slot) => deps.scheduler.releaseCodexSlot(id, slot));
          deps.scheduler.releaseCodexSlot(context.accountId, context.slotId);
          return true;
        },
        renew: async ({ routeToken, containerId, userId }) => {
          const context = await resolveGrokRouteContext({ token: routeToken, containerId, userId });
          if (!context) return false;
          if (!deps.scheduler.renewCodexSlot(context.accountId, context.slotId)) {
            deps.scheduler.restoreCodexSlot(context.accountId, context.slotId);
          }
          return true;
        },
        logger: rootLogger.child({ subsys: "delegateGrokRoute" }),
      });
      // OCV5-897: Mount mint/renew/release unconditionally across selfhost and commercial;
      // authorization is enforced by container identity + owned inflight delegate_antigravity journal.
      const delegateAntigravityRouteHandler =
        relayRoutes.antigravityRouteRuntime.makeDelegateHandler();

      const mcpSkillHandlers = assembleMcpAndSkillHandlers(deps, shared);
      if (deps.runtimeChannel === "v5") {
        deps.setSeedPlatformAgentsForLeadership(async (signal) => {
          try {
            const rc = await getResearchConfigPublic();
            if (signal?.aborted) return;
            if (rc.enabled) {
              const seeded = await seedPlatformResearchAgents({
                signal,
                listPublicModels: () => deps.pricing.listPublic(),
              });
              console.log("[commercial] platform research agents seed:", JSON.stringify(seeded));
            }
          } catch (err) {
            if (signal?.aborted && err === signal.reason) return;
            console.error("[commercial] seedPlatformResearchAgents failed:", err);
          }
          if (signal?.aborted) return;
          try {
            const seeded = await seedPlatformGeneralAgents({
              signal,
              listPublicModels: () => deps.pricing.listPublic(),
            });
            console.log("[commercial] platform general agents seed:", JSON.stringify(seeded));
          } catch (err) {
            if (signal?.aborted && err === signal.reason) return;
            console.error("[commercial] seedPlatformGeneralAgents failed:", err);
          }
          if (signal?.aborted) return;
          try {
            const seeded = await seedPlatformSkills({ signal });
            console.log("[commercial] platform skills seed:", JSON.stringify(seeded));
          } catch (err) {
            if (signal?.aborted && err === signal.reason) return;
            console.error("[commercial] seedPlatformSkills failed:", err);
          }
        });
      }
      seedDefaultConnectorsInBackground();

      const costEventHandler: CostEventHandler = makeCostEventHandler({
        secret: deps.cfg.OC_EGRESS_SECRET,
        appendCostCredits: deps.appendCostCreditsForUser,
        broadcastToUser: async (uid, payload) => {
          if (deps.dualMasterEnabled) {
            await deps.slotRelayClient.broadcastToUsers([uid.toString()], payload);
            return;
          }
          deps.bridgeBroadcastRef.current(uid, payload);
        },
      });
      const cronIndexHandler: CronIndexHandler = makeCronIndexHandler({
        identityRepo,
        runner: getPool() as unknown as CronWakeRunner,
      });

      startDesktopTlsListenerInBackground({
        deps,
        shared,
        serverAuthoredStorage: auxHandlers.serverAuthoredStorage,
        modelCatalogHandler: auxHandlers.modelCatalogHandler,
      });

      if (modelCatalogForProxy) {
        try {
          assertSeedModelsActive(modelCatalogForProxy.current());
        } catch (err) {
          if (modelAuthorityEnforce) throw err;
          console.error("[commercial] seed model catalog check failed (shadow):", err);
        }
      }

      dispatchInternal = (req, res, ctx) => {
        const path = (req.url ?? "/").split("?")[0];
        if (path === INTERNAL_SYSTEM_ACTIONS_PATH) {
          const sa = deps.getSystemActions();
          if (!sa) {
            sendJson(res, 503, { error: { code: "UNAVAILABLE", message: "系统操作尚未就绪。" } });
            return Promise.resolve();
          }
          return sa.handleInternal(req, res, ctx);
        }
        if (deps.egressSplitEnabled && path === COST_EVENT_PATH) {
          return costEventHandler(req, res);
        }
        const auxPreGrok = auxHandlers.dispatchPreGrok(req, res, ctx, path);
        if (auxPreGrok) return auxPreGrok;
        if (path === GROK_WEB_SEARCH_PATH) return grokWebSearchHandler(req, res, ctx);
        if (path === GROK_VISION_PATH) return grokVisionHandler(req, res, ctx);
        const codexRoute = relayRoutes.dispatchCodexRoutes(req, res, ctx, path);
        if (codexRoute) return codexRoute;
        if (path === GROK_RELAY_PREFIX || path.startsWith(`${GROK_RELAY_PREFIX}/`)) {
          return grokRelayHandler(req, res, ctx);
        }
        const postGrokRelay = relayRoutes.dispatchPostGrokRelays(req, res, ctx, path);
        if (postGrokRelay) return postGrokRelay;
        const preDelegate = mcpSkillHandlers.dispatchPreDelegate(req, res, ctx, path);
        if (preDelegate) return preDelegate;
        if (delegateGrokRouteHandler && isDelegateGrokRoutePath(path)) {
          return delegateGrokRouteHandler(req, res, ctx);
        }
        if (delegateAntigravityRouteHandler && isDelegateAntigravityRoutePath(path)) {
          return delegateAntigravityRouteHandler(req, res, ctx);
        }
        const postDelegate = mcpSkillHandlers.dispatchPostDelegate(req, res, ctx, path);
        if (postDelegate) return postDelegate;
        const delegateBilling = relayRoutes.dispatchDelegateBillingAndTrace(req, res, ctx, path);
        if (delegateBilling) return delegateBilling;
        if (isDelegateRemoteLaneInternalPath(path)) {
          return relayRoutes.delegateRemoteLaneHandler(req, res, ctx, path);
        }
        if (path === CRON_INDEX_PATH) return cronIndexHandler(req, res, ctx);
        const inboxCron = auxHandlers.dispatchInboxAndCronOrigin(req, res, ctx, path);
        if (inboxCron) return inboxCron;
        const marketplaceAgent = mcpSkillHandlers.dispatchMarketplaceAgent(req, res, ctx, path);
        if (marketplaceAgent) return marketplaceAgent;
        const channelOutbound = auxHandlers.dispatchChannelOutbound(req, res, ctx, path);
        if (channelOutbound) return channelOutbound;
        return internalProxyHandler!(req, res, ctx);
      };

      // ── P3 控制口只读端点 ────────────────────────────────────────────────
      const started = await startInternalControlAndProxyListener({
        deps,
        internalProxyHandler,
        dispatchInternal,
        onControlListenerCreated: (listener) => {
          controlListener = listener;
        },
      });
      controlListener = started.controlListener;
      internalProxyServer = started.internalProxyServer;
      internalProxyAddress = started.internalProxyAddress;
    } catch (err) {
      if (deps.dualMasterEnabled && deps.egressSplitEnabled) {
        try {
          await controlListener?.close();
        } catch {
          /* ignore: best-effort control listener cleanup */
        }
        controlListener = undefined;
        throw err;
      }
      // eslint-disable-next-line no-console
      console.error("[commercial] internal proxy listener failed; disabling:", err);
      try {
        internalProxyServer?.close();
      } catch {
        /* ignore: best-effort proxy listener cleanup */
      }
      internalProxyServer = undefined;
      internalProxyHandler = undefined;
      internalProxyAddress = undefined;
      dispatchInternal = undefined;
    }
  } else if (!deps.skipInternalProxy) {
    // eslint-disable-next-line no-console
    console.log(
      "[commercial] internal anthropic proxy disabled; missing INTERNAL_PROXY_BIND / INTERNAL_PROXY_PORT",
    );
  }

  return {
    internalProxyServer,
    internalProxyHandler,
    internalProxyAddress,
    dispatchInternal,
    controlListener,
  };
}
