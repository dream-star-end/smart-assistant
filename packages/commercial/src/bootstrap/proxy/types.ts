/**
 * Shared types for internal proxy, control listener, and external API listener bootstrap.
 */
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import type { DurableCodexBilling } from "@openclaude/protocol";
import type IORedis from "ioredis";
import type { AccountHealthTracker } from "../../account-pool/health.js";
import type { AccountScheduler } from "../../account-pool/scheduler.js";
import type { LocalCasArtifactBlobStore } from "../../agent-sandbox/artifactBlobStore.js";
import type { createMasterCc5Runtime } from "../../agent-sandbox/cc5Runtime.js";
import type { V3RuntimeTuple } from "../../agent-sandbox/v3RuntimeTupleTypes.js";
import type { BeforeRuntimeVerify } from "../../agent-sandbox/v3supervisor/types.js";
import type { createPgIdentityRepo } from "../../auth/containerIdentity.js";
import type { makeLoadUserModelAuthz } from "../../auth/userModelAuthz.js";
import type { AdvisorCodexSelectorDecision } from "../../billing/advisorCodexAdmitRoute.js";
import type { getModelCatalogCache } from "../../billing/modelCatalogRuntime.js";
import type { PreCheckRedis } from "../../billing/preCheck.js";
import type { PricingCache } from "../../billing/pricing.js";
import type { CommercialConfig } from "../../config.js";
import type {
  DispatchAdmissionBackend,
  LosslessTurnTapeStorage,
} from "../../db/pgSessionsBackend.js";
import type { ControlListener } from "../../deploy/controlListener.js";
import type { DesiredWatch, Slot } from "../../deploy/deployState.js";
import type { LeaderBundle } from "../../deploy/leaderBundle.js";
import type { LeaderLeaseController } from "../../deploy/leaderLease.js";
import type { createSlotRelayClient, SlotRelayLocal } from "../../deploy/slotRelay.js";
import type { assertFlavorIdentity } from "../../flavor/assertFlavor.js";
import type {
  AnthropicProxyHandler,
  ConcurrencyLimiter,
  FallbackRateLimiter,
  makeAnthropicProxyHandler,
} from "../../http/anthropicProxy.js";
import type { AutoDreamOptimizerRuntime } from "../../http/internalAutoDreamOptimizer.js";
import type { DelegateEngineBillingRuntime } from "../../http/internalDelegateEngineBilling.js";
import type { GrokRelayHandler } from "../../http/internalGrokRelay.js";
import type { MediaGenerationService } from "../../media-generation/service.js";
import type { createStudioFromConfig } from "../../media-studio/assemble.js";
import type { wrapIoredis } from "../../middleware/rateLimit.js";
import type { createMuseFromConfig } from "../../muse/assemble.js";
import type { createFlowFromConfig } from "../../flow/assemble.js";
import type { PluginRuntimeFacade } from "../../plugins/runtime.js";
import type { PendingDecisionsService } from "../../pendingDecisions/index.js";
import type { makeQqOutboundReceiver, makeQqProactiveReceiver } from "../../qqbot/receiver.js";
import type { createSitesFromConfig } from "../../sites/assemble.js";
import type { SiteDbPoolService } from "../../sites/db-pool/service.js";
import type { assembleSystemActions } from "../../system-assistant/assemble.js";
import type { WechatBroker } from "../../wechat/broker.js";
import type { ProactiveReceiverHandler } from "../../wechat/proactiveReceiver.js";
import type { AuthoritySigner } from "../../ws/authoritySigner.js";
import type { UserChatBridgeHandler } from "../../ws/userChatBridge.js";

export interface InternalProxyBootstrapDeps {
  env: NodeJS.ProcessEnv;
  cfg: CommercialConfig;
  runtimeChannel: string;
  ocSlot: Slot;
  dualMasterEnabled: boolean;
  egressSplitEnabled: boolean;
  skipInternalProxy: boolean | undefined;
  proxyBind: string | undefined;
  proxyPort: number | undefined;
  selfHostUuid: string | undefined;
  flavorIdentity: ReturnType<typeof assertFlavorIdentity>;
  jwtSecret: string | Uint8Array;
  redis: IORedis;
  sharedRateLimitRedis: ReturnType<typeof wrapIoredis>;
  preCheckRedis: PreCheckRedis;
  pricing: PricingCache;
  scheduler: AccountScheduler;
  healthTracker: AccountHealthTracker;
  loadUserModelAuthz: ReturnType<typeof makeLoadUserModelAuthz>;
  triggerCodexDisableFanout: (accountId: bigint) => void;
  appendCostCreditsForUser: NonNullable<
    Parameters<typeof makeAnthropicProxyHandler>[0]["appendCostCredits"]
  >;
  losslessTurnTapeStorage: LosslessTurnTapeStorage | undefined;
  dispatchAdmissionBackend: DispatchAdmissionBackend | undefined;
  settleTapeEngineBilling: (userId: bigint, billing: DurableCodexBilling) => Promise<void>;
  pluginFacade: PluginRuntimeFacade;
  mediaGenerationService: MediaGenerationService;
  museHub: Awaited<ReturnType<typeof createMuseFromConfig>>["hub"];
  flowHub?: Awaited<ReturnType<typeof createFlowFromConfig>>["hub"];
  sitesService: ReturnType<typeof createSitesFromConfig>;
  siteDbPoolService?: SiteDbPoolService;
  studioHttp: Awaited<ReturnType<typeof createStudioFromConfig>>;
  allocateGrokRelayRoute: (args: {
    containerId: number;
    userId: bigint;
    modelId: string;
    sessionId?: string;
    origin?: "bridge" | "delegate";
  }) => Promise<any>;
  createGrokRelayHandler: (
    identityRepo: ReturnType<typeof createPgIdentityRepo>,
  ) => GrokRelayHandler;
  verifyEgressSecret: (presented: string, expected: string) => boolean;
  createHttpServer: (handler: (req: IncomingMessage, res: ServerResponse) => void) => HttpServer;
  deployDesiredWatch: DesiredWatch | undefined;
  leaderLease: LeaderLeaseController | undefined;
  leaderBundle?: LeaderBundle;
  slotRelayClient: ReturnType<typeof createSlotRelayClient>;
  slotRelayLocalRef: { current: SlotRelayLocal };
  bridgeBroadcastRef: { current: (uid: bigint, payload: unknown) => void };
  studioPushRef: { current: (uid: bigint, payload: unknown) => void };
  tapeSchedulerKickRef: { current: () => void };
  autoDreamOptimizerRuntimeRef: { current: AutoDreamOptimizerRuntime | null };
  commercialCodexRouteRef: {
    current:
      | ((args: {
          containerId: number;
          userId: bigint;
          modelId: string;
          sessionId?: string;
        }) => Promise<AdvisorCodexSelectorDecision>)
      | null;
  };
  delegateEngineBillingRuntimeRef: { current: DelegateEngineBillingRuntime | null };
  cc5RuntimeRef: { current: ReturnType<typeof createMasterCc5Runtime> };
  wechatBrokerRef: { current: WechatBroker | null };
  wechatProactiveRef: { current: ProactiveReceiverHandler | null };
  qqOutboundRef: { current: ReturnType<typeof makeQqOutboundReceiver> | null };
  qqProactiveRef: { current: ReturnType<typeof makeQqProactiveReceiver> | null };
  chatAppsAssistantRef?: {
    current: {
      syncPrefs: (uid: string, chatAppsSyncEnabled: boolean) => void | Promise<void>;
      sendPush: (
        uid: string,
        outboundId: string,
        text: string,
        kind?: import("../../chatApps/notifications.js").ChatPushKind,
      ) => Promise<number | import("../../chatApps/notifications.js").ChatPushReceipt>;
    } | null;
  };
  getModelAuthoritySigner: () => AuthoritySigner | undefined;
  getArtifactBlobStore?: () => LocalCasArtifactBlobStore | undefined;
  getCronOriginBridge: () => UserChatBridgeHandler | null;
  beforeRuntimeVerify?: BeforeRuntimeVerify;
  getPendingDecisionsService?: () => PendingDecisionsService | undefined;
  getSystemActions: () => ReturnType<typeof assembleSystemActions> | undefined;
  getRuntimeTuple?: () => V3RuntimeTuple | undefined;
  setDesktopTlsClose: (fn: () => Promise<void>) => void;
  setSeedPlatformAgentsForLeadership: (fn: (signal?: AbortSignal) => Promise<void>) => void;
  setStopStudioOrchestrator: (fn: (() => Promise<void>) | undefined) => void;
}

export interface InternalProxyBootstrapResult {
  internalProxyServer: HttpServer | undefined;
  internalProxyHandler: AnthropicProxyHandler | undefined;
  internalProxyAddress: { host: string; port: number } | undefined;
  dispatchInternal: AnthropicProxyHandler | undefined;
  controlListener: ControlListener | undefined;
}

export type InternalRouteDispatchCtx = Parameters<AnthropicProxyHandler>[2];

export type InternalRouteDispatcher = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: InternalRouteDispatchCtx,
  path: string,
) => Promise<void> | undefined;

export interface InternalProxySharedAssembly {
  identityRepo: ReturnType<typeof createPgIdentityRepo>;
  rateLimitRedis: ReturnType<typeof wrapIoredis>;
  modelCatalogForProxy: Awaited<ReturnType<typeof getModelCatalogCache>> | undefined;
  modelAuthorityEnforce: boolean;
  sharedProxyConcurrency: ConcurrencyLimiter;
  sharedProxyFallback: FallbackRateLimiter;
}
