/**
 * Skills, memory, marketplace, prompt-queue, audit/telemetry, Auto-Dream internal
 * routes, and background default-connectors seeding.
 */
import { MEMORY_GEMINI_PATH } from "@openclaude/protocol";
import { seedDefaultConnectors } from "../../connectors/declarativeSeed.js";
import { runMemoryRequest } from "../../gemini/memoryRequest.js";
import { approveMarketplaceConnectorVersionWithRunner } from "../../marketplace/connectorReview.js";
import { getPool } from "../../db/index.js";
import {
  isAutoDreamOptimizerInternalPath,
  makeAutoDreamOptimizerHandler,
} from "../../http/internalAutoDreamOptimizer.js";
import {
  AUTO_DREAM_POLICY_PATH,
  makeAutoDreamPolicyHandler,
  type AutoDreamPolicyHandler,
} from "../../http/internalAutoDreamPolicy.js";
import {
  CORE_MEMORY_RANK_PATH,
  makeCoreMemoryRankHandler,
  type CoreMemoryRankHandler,
} from "../../http/internalCoreMemoryRank.js";
import {
  MARKETPLACE_AGENT_PREFIX,
  makeMarketplaceAgentHandler,
  type MarketplaceAgentHandler,
} from "../../http/internalMarketplaceAgent.js";
import {
  MARKETPLACE_SYNC_PATH,
  makeMarketplaceSyncHandler,
  type MarketplaceSyncHandler,
} from "../../http/internalMarketplaceSync.js";
import { MEMORY_USAGE_PATH, makeMemoryUsageHandler } from "../../http/internalMemoryUsage.js";
import { makeMemoryGeminiHandler } from "../../http/internalMemoryGemini.js";
import {
  PROMPT_QUEUE_CLAIM_PATH,
  PROMPT_QUEUE_DETAIL_PATH,
  PROMPT_QUEUE_MUTATION_PATH,
  PROMPT_QUEUE_SNAPSHOT_PATH,
  isPromptQueueV1Enabled,
  makePromptQueueHandler,
  type PromptQueueHandler,
} from "../../http/internalPromptQueue.js";
import {
  SKILL_EMBED_PREFIX,
  makeSkillEmbedHandler,
  type SkillEmbedHandler,
} from "../../http/internalSkillEmbed.js";
import {
  SKILL_FEEDBACK_PATH,
  makeSkillFeedbackHandler,
  type SkillFeedbackHandler,
} from "../../http/internalSkillFeedback.js";
import {
  SKILL_SHADOW_PATH,
  isSkillShadowEnabled,
  makeSkillShadowHandler,
  type SkillShadowHandler,
} from "../../http/internalSkillShadow.js";
import {
  SKILL_USAGE_PATH,
  isSkillUsageEnabled,
  makeSkillUsageHandler,
  type SkillUsageHandler,
} from "../../http/internalSkillUsage.js";
import {
  TOOL_CALL_ROLLUP_PATH,
  TOOL_FAILURE_AUDIT_PATH,
  isToolFailureAuditEnabled,
  makeToolCallRollupHandler,
  makeToolFailureAuditHandler,
  type ToolCallRollupHandler,
  type ToolFailureAuditHandler,
} from "../../http/internalToolFailureAudit.js";
import {
  TURN_LEASE_RENEW_PATH,
  makeTurnLeaseRenewHandler,
  type TurnLeaseRenewHandler,
} from "../../http/internalTurnLeaseRenew.js";
import {
  TURN_OBSERVATION_PATH,
  makeTurnObservationHandler,
} from "../../http/internalTurnObservation.js";
import {
  TURN_WAIVE_PATH,
  makeTurnWaiveHandler,
  type TurnWaiveHandler,
} from "../../http/internalTurnWaive.js";
import { makePgSkillEmbedCache, makePgSkillSearchLogger } from "../../http/skillEmbedCachePg.js";
import { PgPromptQueueStore } from "../../promptQueue/pgPromptQueueStore.js";
import type {
  InternalProxyBootstrapDeps,
  InternalProxySharedAssembly,
  InternalRouteDispatcher,
} from "./types.js";

export interface McpAndSkillHandlersAssembly {
  dispatchPreDelegate: InternalRouteDispatcher;
  dispatchPostDelegate: InternalRouteDispatcher;
  dispatchMarketplaceAgent: InternalRouteDispatcher;
}

export function assembleMcpAndSkillHandlers(
  deps: InternalProxyBootstrapDeps,
  shared: InternalProxySharedAssembly,
): McpAndSkillHandlersAssembly {
  const { identityRepo } = shared;
  const skillEmbedHandler: SkillEmbedHandler = makeSkillEmbedHandler({
    identityRepo,
    cache: makePgSkillEmbedCache(),
    recordSearch: makePgSkillSearchLogger(),
  });
  const coreMemoryRankHandler: CoreMemoryRankHandler = makeCoreMemoryRankHandler({
    identityRepo,
  });
  const memoryGeminiHandler = makeMemoryGeminiHandler({
    runtimeChannel: deps.runtimeChannel,
    flavorIdentity: deps.flavorIdentity,
    identityRepo,
    rateLimitRedis: shared.rateLimitRedis,
    run: runMemoryRequest,
  });
  const marketplaceSyncHandler: MarketplaceSyncHandler = makeMarketplaceSyncHandler({
    identityRepo,
    flavorIdentity: deps.flavorIdentity,
  });
  const turnWaiveHandler: TurnWaiveHandler = makeTurnWaiveHandler({
    identityRepo,
    pgPool: getPool(),
    broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
  });
  const turnLeaseRenewHandler: TurnLeaseRenewHandler = makeTurnLeaseRenewHandler({
    selfhostRemoteScopes: deps.runtimeChannel === "v5" &&
      deps.flavorIdentity.status === "ok" && deps.flavorIdentity.flavor === "selfhost",
    identityRepo,
    pgPool: getPool(),
    getSigner: deps.getModelAuthoritySigner,
  });
  const promptQueueHandler: PromptQueueHandler | null = isPromptQueueV1Enabled()
    ? makePromptQueueHandler({
        identityRepo,
        store: new PgPromptQueueStore(getPool()),
      })
    : null;
  const marketplaceAgentHandler: MarketplaceAgentHandler = makeMarketplaceAgentHandler({
    identityRepo,
    listPublicModels: () => deps.pricing.listPublic(),
  });
  const toolFailureAuditHandler: ToolFailureAuditHandler | null = isToolFailureAuditEnabled()
    ? makeToolFailureAuditHandler({ identityRepo, queryRunner: getPool() })
    : null;
  const toolCallRollupHandler: ToolCallRollupHandler | null = isToolFailureAuditEnabled()
    ? makeToolCallRollupHandler({ identityRepo, queryRunner: getPool() })
    : null;
  const turnObservationHandler = isToolFailureAuditEnabled()
    ? makeTurnObservationHandler({ identityRepo, queryRunner: getPool() })
    : null;
  const memoryUsageHandler = makeMemoryUsageHandler({ identityRepo, queryRunner: getPool() });
  const skillUsageHandler: SkillUsageHandler | null = isSkillUsageEnabled()
    ? makeSkillUsageHandler({ identityRepo, queryRunner: getPool() })
    : null;
  const skillShadowHandler: SkillShadowHandler | null = isSkillShadowEnabled()
    ? makeSkillShadowHandler({ identityRepo, queryRunner: getPool() })
    : null;
  const skillFeedbackHandler: SkillFeedbackHandler = makeSkillFeedbackHandler({
    identityRepo,
    queryRunner: getPool(),
  });
  const autoDreamPolicyHandler: AutoDreamPolicyHandler = makeAutoDreamPolicyHandler({
    identityRepo,
    selfhost: deps.runtimeChannel === "v5" &&
      deps.flavorIdentity.status === "ok" && deps.flavorIdentity.flavor === "selfhost",
  });
  const autoDreamOptimizerHandler = makeAutoDreamOptimizerHandler({
    identityRepo,
    runtimeRef: deps.autoDreamOptimizerRuntimeRef,
  });

  const dispatchPreDelegate: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path === SKILL_EMBED_PREFIX) return skillEmbedHandler(req, res, ctx);
    if (path === CORE_MEMORY_RANK_PATH) return coreMemoryRankHandler(req, res, ctx);
    if (memoryGeminiHandler && path === MEMORY_GEMINI_PATH) return memoryGeminiHandler(req, res, ctx);
    if (path === MARKETPLACE_SYNC_PATH) return marketplaceSyncHandler(req, res, ctx);
    if (path === TURN_WAIVE_PATH) return turnWaiveHandler(req, res, ctx);
    if (path === TURN_LEASE_RENEW_PATH) return turnLeaseRenewHandler(req, res, ctx);
    return undefined;
  };

  const dispatchPostDelegate: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (
      promptQueueHandler &&
      (path === PROMPT_QUEUE_MUTATION_PATH ||
        path === PROMPT_QUEUE_SNAPSHOT_PATH ||
        path === PROMPT_QUEUE_DETAIL_PATH ||
        path === PROMPT_QUEUE_CLAIM_PATH)
    ) {
      return promptQueueHandler(req, res, ctx);
    }
    if (toolFailureAuditHandler && path === TOOL_FAILURE_AUDIT_PATH) {
      return toolFailureAuditHandler(req, res, ctx);
    }
    if (toolCallRollupHandler && path === TOOL_CALL_ROLLUP_PATH) {
      return toolCallRollupHandler(req, res, ctx);
    }
    if (turnObservationHandler && path === TURN_OBSERVATION_PATH) {
      return turnObservationHandler(req, res, ctx);
    }
    if (path === MEMORY_USAGE_PATH) return memoryUsageHandler(req, res, ctx);
    if (skillUsageHandler && path === SKILL_USAGE_PATH) return skillUsageHandler(req, res, ctx);
    if (skillShadowHandler && path === SKILL_SHADOW_PATH) {
      return skillShadowHandler(req, res, ctx);
    }
    if (path === SKILL_FEEDBACK_PATH) return skillFeedbackHandler(req, res, ctx);
    if (path === AUTO_DREAM_POLICY_PATH) return autoDreamPolicyHandler(req, res, ctx);
    if (isAutoDreamOptimizerInternalPath(path)) {
      return autoDreamOptimizerHandler(req, res, ctx, path);
    }
    return undefined;
  };

  const dispatchMarketplaceAgent: InternalRouteDispatcher = (req, res, ctx, path) => {
    if (path.startsWith(MARKETPLACE_AGENT_PREFIX)) {
      return marketplaceAgentHandler(req, res, ctx);
    }
    return undefined;
  };

  return {
    dispatchPreDelegate,
    dispatchPostDelegate,
    dispatchMarketplaceAgent,
  };
}

export function seedDefaultConnectorsInBackground(): void {
  void (async () => {
    try {
      const seeded = await seedDefaultConnectors(getPool(), approveMarketplaceConnectorVersionWithRunner);
      // eslint-disable-next-line no-console
      console.log("[commercial] default connectors seed:", JSON.stringify(seeded));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[commercial] seedDefaultConnectors failed:", err);
    }
  })();
}
