/**
 * Non-Grok internal relay handlers (Codex, Zcode, Antigravity) and delegate
 * billing/trace/remote-lane handlers for the internal proxy dispatcher.
 */
import { isPlatformPresetPaused } from "../../marketplace/seedPlatformAgents.js";
import { expireCodexRouteContext } from "../../account-pool/groups.js";
import { V3_CONTAINER_PORT } from "../../agent-sandbox/v3supervisor.js";
import { selectAdvisorCodexAdmitRoute } from "../../billing/advisorCodexAdmitRoute.js";
import { createDelegateEngineBillingRuntime } from "../../billing/delegateEngineBillingRuntime.js";
import { peekModelCatalogCache } from "../../billing/modelCatalogRuntime.js";
import { readTotalSpendableBalance } from "../../billing/preCheck.js";
import { getPool } from "../../db/index.js";
import {
  antigravityRelayConcurrencyFromConfig,
  createAntigravityRouteRuntime,
} from "../../http/antigravityRouteRuntime.js";
import {
  buildCodexRelayHandler,
  buildCodexTokenRefreshHandler,
} from "../../http/codexInternalAssembly.js";
import { ANTIGRAVITY_RELAY_PREFIX } from "../../http/internalAntigravityRelay.js";
import {
  CODEX_RELAY_PREFIX,
  makeDefaultCodexRelayDb,
  type CodexRelayHandler,
} from "../../http/internalCodexRelay.js";
import {
  CODEX_TOKEN_REFRESH_PATH,
  type CodexTokenRefreshHandler,
} from "../../http/internalCodexTokenRefresh.js";
import {
  isDelegateEngineBillingInternalPath,
  makeDelegateEngineBillingHandler,
} from "../../http/internalDelegateEngineBilling.js";
import { makeDelegateRemoteLaneHandler } from "../../http/internalDelegateRemoteLane.js";
import { DELEGATE_TRACE_PATH, makeDelegateTraceHandler } from "../../http/internalDelegateTrace.js";
import {
  ZCODE_RELAY_PREFIX,
  makeZcodeRelayHandler,
  type ZcodeRelayHandler,
} from "../../http/internalZcodeRelay.js";
import { rootLogger } from "../../logging/logger.js";
import type {
  InternalProxyBootstrapDeps,
  InternalProxySharedAssembly,
  InternalRouteDispatcher,
} from "./types.js";

export interface InternalRelayRoutesAssembly {
  antigravityRouteRuntime: ReturnType<typeof createAntigravityRouteRuntime>;
  delegateRemoteLaneHandler: ReturnType<typeof makeDelegateRemoteLaneHandler>;
  dispatchCodexRoutes: InternalRouteDispatcher;
  dispatchPostGrokRelays: InternalRouteDispatcher;
  dispatchDelegateBillingAndTrace: InternalRouteDispatcher;
}

/** Bind the live preset guard and catalog fence once per relay assembly. */
function installDelegateBilling(
  deps: InternalProxyBootstrapDeps,
  modelCatalogForProxy: InternalProxySharedAssembly["modelCatalogForProxy"],
): void {
  const advisorCodexRelayDb = makeDefaultCodexRelayDb();
  deps.delegateEngineBillingRuntimeRef.current = createDelegateEngineBillingRuntime({
    isPlatformPresetPaused,
    getPool,
    preCheckRedis: deps.preCheckRedis,
    pricing: deps.pricing,
    catalog: {
      async assertFresh() {
        const cache = modelCatalogForProxy ?? peekModelCatalogCache();
        if (!cache) throw new Error("DELEGATE_ENGINE_BILLING_CATALOG_UNAVAILABLE");
        return cache.assertFresh();
      },
    },
    loadUserModelAuthz: deps.loadUserModelAuthz,
    createCodexDelegateRoute: async ({ containerId, userId, modelId }) => {
      const createRoute = deps.commercialCodexRouteRef.current;
      if (!createRoute) return { kind: "unavailable" as const, reason: "selector_unwired" };
      return selectAdvisorCodexAdmitRoute({
        containerId,
        userId,
        modelId,
        createRoute,
        readBinding: (id) => advisorCodexRelayDb.readContainerBinding(id),
      });
    },
    expireCodexDelegateRoute: (token) => expireCodexRouteContext(token).then(() => {}),
    broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
    logger: rootLogger.child({ subsys: "openTurnAttribution" }),
  });
}

export function assembleInternalRelayRoutes(
  deps: InternalProxyBootstrapDeps,
  shared: InternalProxySharedAssembly,
): InternalRelayRoutesAssembly {
  const { identityRepo, rateLimitRedis, modelCatalogForProxy } = shared;
  const codexTokenRefreshHandler: CodexTokenRefreshHandler = buildCodexTokenRefreshHandler({
    identityRepo,
    rateLimitRedis,
    healthTracker: deps.healthTracker,
    selfHostId: deps.selfHostUuid!,
    triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
  });
  const codexRelayHandler: CodexRelayHandler = buildCodexRelayHandler({
    flavorIdentity: deps.flavorIdentity,
    identityRepo,
    preCheckRedis: deps.preCheckRedis,
    pgPool: getPool(),
    pricing: deps.pricing,
    healthTracker: deps.healthTracker,
    triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
    onImageCharge: (uid, charge) => {
      deps.bridgeBroadcastRef.current(uid, {
        type: "outbound.cost_charged",
        costCredits: charge.costCredits,
        balanceAfter: charge.balanceAfter,
      });
    },
  });
  const antigravityRouteRuntime = createAntigravityRouteRuntime({
    identityRepo,
    pool: getPool(),
    relayPort: V3_CONTAINER_PORT,
    clientSecret: deps.cfg.OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? "",
    readBalance: readTotalSpendableBalance,
    rootLogger,
    pricing: deps.pricing,
    appendCostCredits: deps.appendCostCreditsForUser,
    ...antigravityRelayConcurrencyFromConfig(deps.cfg, { flavorIdentity: deps.flavorIdentity }),
  });
  const zcodeRelayHandler: ZcodeRelayHandler = makeZcodeRelayHandler({
    identityRepo,
    codingPlanKey: deps.cfg.ZAI_CODING_PLAN_KEY ?? "",
  });
  const antigravityRelayHandler = antigravityRouteRuntime.relayHandler;

  installDelegateBilling(deps, modelCatalogForProxy);
  const delegateTraceHandler = makeDelegateTraceHandler({ pool: getPool(), identityRepo });
  const delegateEngineBillingHandler = makeDelegateEngineBillingHandler({
    identityRepo,
    runtimeRef: deps.delegateEngineBillingRuntimeRef,
  });
  const delegateRemoteLaneHandler = makeDelegateRemoteLaneHandler({
    identityRepo,
    pool: getPool(),
    flavorIdentity: deps.flavorIdentity,
    env: deps.env,
    loadUserModelAuthz: deps.loadUserModelAuthz,
    cc5RuntimeRef: deps.cc5RuntimeRef,
    getModelAuthoritySigner: deps.getModelAuthoritySigner,
    getModelCatalog: () => modelCatalogForProxy ?? peekModelCatalogCache(),
  });

  const dispatchCodexRoutes: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path === CODEX_TOKEN_REFRESH_PATH) return codexTokenRefreshHandler(req, res, ctx);
    if (path === CODEX_RELAY_PREFIX || path.startsWith(`${CODEX_RELAY_PREFIX}/`)) {
      return codexRelayHandler(req, res, ctx);
    }
    return undefined;
  };

  const dispatchPostGrokRelays: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path === ZCODE_RELAY_PREFIX || path.startsWith(`${ZCODE_RELAY_PREFIX}/`)) {
      return zcodeRelayHandler(req, res, ctx);
    }
    if (path === ANTIGRAVITY_RELAY_PREFIX || path.startsWith(`${ANTIGRAVITY_RELAY_PREFIX}/`)) {
      return antigravityRelayHandler(req, res, ctx);
    }
    return undefined;
  };

  const dispatchDelegateBillingAndTrace: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path === DELEGATE_TRACE_PATH) return delegateTraceHandler(req, res, ctx);
    if (isDelegateEngineBillingInternalPath(path)) {
      return delegateEngineBillingHandler(req, res, ctx, path);
    }
    return undefined;
  };

  return {
    antigravityRouteRuntime,
    delegateRemoteLaneHandler,
    dispatchCodexRoutes,
    dispatchPostGrokRelays,
    dispatchDelegateBillingAndTrace,
  };
}
