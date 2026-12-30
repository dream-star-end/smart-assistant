/**
 * Shared mutable bootstrap context passed sequentially across CommercialBootstrapModule
 * registrations inside registerCommercial().
 */
import type { Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import type { DurableCodexBilling } from "@openclaude/protocol";
import type IORedis from "ioredis";
import type { AccountHealthTracker } from "../../account-pool/health.js";
import type { CodexCommissioning } from "../../account-pool/codexCommissioning.js";
import type { CodexDriftReconcilerHandle } from "../../account-pool/codexDisableFanout.js";
import type { RemoteDriverV4CommissioningService } from "../../account-pool/remotePool/index.js";
import type { AccountScheduler } from "../../account-pool/scheduler.js";
import type { LifecycleScheduler } from "../../agent/index.js";
import type { LocalCasArtifactBlobStore } from "../../agent-sandbox/artifactBlobStore.js";
import type { createMasterCc5Runtime } from "../../agent-sandbox/cc5Runtime.js";
import type { UserMediaLocation, V3SupervisorDeps } from "../../agent-sandbox/index.js";
import type { makeLoadUserModelAuthz } from "../../auth/userModelAuthz.js";
import type { AdvisorCodexSelectorDecision } from "../../billing/advisorCodexAdmitRoute.js";
import type { CursorExternalApiOutbox } from "../../billing/cursorExternalApiOutbox.js";
import type { ModelCatalogCache } from "../../billing/modelCatalog.js";
import type { makeModelSwitchCostService } from "../../billing/modelSwitchCostTarget.js";
import type { PreCheckRedis } from "../../billing/preCheck.js";
import type { PricingCache } from "../../billing/pricing.js";
import type { BaselineServer } from "../../compute-pool/baselineServer.js";
import type { RemoteHostChunkHooks } from "../../compute-pool/remoteHostChunkHooks.js";
import type { CommercialConfig } from "../../config.js";
import type { ConfigSyncBus } from "../../admin/configSyncBus.js";
import type {
  AutomaticRecoveryDecision,
  DispatchAdmissionBackend,
  LosslessTurnTapeStorage,
} from "../../db/pgSessionsBackend.js";
import type { ControlListener } from "../../deploy/controlListener.js";
import type { DesiredWatch, Slot } from "../../deploy/deployState.js";
import type { LeaderBundle } from "../../deploy/leaderBundle.js";
import type { LeaderLeaseController } from "../../deploy/leaderLease.js";
import type { createSlotRelayClient, SlotRelayLocal } from "../../deploy/slotRelay.js";
import type { assertFlavorIdentity } from "../../flavor/assertFlavor.js";
import type { AgentHttpDeps } from "../../http/agent.js";
import type { AnthropicProxyHandler, makeAnthropicProxyHandler } from "../../http/anthropicProxy.js";
import type { AutoDreamOptimizerRuntime } from "../../http/internalAutoDreamOptimizer.js";
import type { DelegateEngineBillingRuntime } from "../../http/internalDelegateEngineBilling.js";
import type { CursorExternalRoute } from "../../http/proxy/cursorExternal.js";
import type { ExternalDeveloperApiHandler } from "../../http/proxy/externalGateway/handler.js";
import type { ExternalModelsHandler } from "../../http/proxy/externalModels.js";
import type { ExternalUsageHandler } from "../../http/proxy/externalUsage.js";
import type { CommercialHandler } from "../../http/router.js";
import type { wrapIoredis } from "../../middleware/rateLimit.js";
import type { PaymentGateway } from "../../payment/gateway.js";
import type { HupijiaoClient, HupijiaoConfig } from "../../payment/hupijiao/client.js";
import type { WechatPayV3Client } from "../../payment/wechat/client.js";
import type { makeQqOutboundReceiver, makeQqProactiveReceiver } from "../../qqbot/receiver.js";
import type { QqBotService } from "../../qqbot/service.js";
import type { CommercialRuntimeStatus } from "../../runtimeStatus.js";
import type { SiteDbPoolService } from "../../sites/db-pool/service.js";
import type { SitePayService } from "../../site-pay/service.js";
import type {
  assembleSystemActions,
  SystemSessionReadBackend,
} from "../../system-assistant/assemble.js";
import type { makePromptPrivacySupportResolver } from "../../user/promptPrivacySupport.js";
import type { WechatBroker } from "../../wechat/broker.js";
import type { ProactiveReceiverHandler } from "../../wechat/proactiveReceiver.js";
import type { AuthoritySigner } from "../../ws/authoritySigner.js";
import type { ContainerPreviewBridgeHandler } from "../../ws/containerPreviewBridge.js";
import type { DirectContainerPreviewService } from "../../ws/directContainerPreview.js";
import type {
  ResolveContainerEndpoint,
  UserChatBridgeHandler,
} from "../../ws/userChatBridge.js";
import type { VoiceTranscribeHandler } from "../../ws/voiceTranscribe.js";
import type { createCommercialUserChatBridge } from "../chatBridgeBootstrap.js";
import type {
  bootstrapMediaAndGoalServices,
  startEagerDomainSchedulers,
} from "../imChannelsBootstrap.js";
import type {
  MutatorDomain,
  SchedulerRegistryEntry,
  TrackSchedulerFn,
} from "../leaderBundleBootstrap.js";
import type { createCommercialPendingDecisionsRuntime } from "../pendingDecisionsBootstrap.js";
import type {
  assembleV3SupervisorCore,
  bootstrapMailerBridgeAndAuthority,
  bootstrapPluginsRuntime,
  buildContainerHelpersAndPreview,
  createGrokRelayRouteAllocator,
  createPreviewAndLiveBrowserTickets,
} from "../runtimeSupervisorBootstrap.js";

export interface RegisterCommercialOptions {
  /** 测试可注入 jwt secret 而非从 env 读 */
  jwtSecret?: string | Uint8Array;
  /**
   * V3 Phase 2 Task 2H:用户 WS 桥接的容器端点解析器。
   * 默认实现 throw ContainerUnreadyError(retryAfterSec=5, "supervisor_not_wired")。
   */
  resolveContainerEndpoint?: ResolveContainerEndpoint;
  /** V3 Phase 2 Task 2H:跳过启动内部 anthropic 代理 listener(测试默认 true 避免抢端口)。 */
  skipInternalProxy?: boolean;
  /** 版本握手(v5 spa):静态前端 dist 目录。 */
  webDistDir?: string;
  /** 当前 gateway 实际监听端口;Quick Tunnel 必须回源到本 slot。 */
  gatewayPort?: number;
}

export type CommercialCodexRouteFn = NonNullable<
  Parameters<typeof createCommercialUserChatBridge>[0]["createCommercialCodexRoute"]
>;

export interface GatewayBootstrapHooks {
  readonly allowedInboundModels: ReadonlySet<string>;
  readonly assertRemoteCcInteractiveRunner: typeof import("@openclaude/gateway").assertRemoteCcInteractiveRunner;
  readonly loadBoxBridgeMod: typeof import("@openclaude/gateway").loadBoxBridgeMod;
  readonly setModelHintProvider: typeof import("@openclaude/gateway").setModelHintProvider;
  readonly setHostStaticProviderKeys: typeof import("@openclaude/gateway").setHostStaticProviderKeys;
  readonly setLiteratureSkillProvider: typeof import("@openclaude/gateway").setLiteratureSkillProvider;
  readonly setContentReviewAlerter: typeof import("@openclaude/gateway").setContentReviewAlerter;
  readonly setContentReviewPrefilter: typeof import("@openclaude/gateway").setContentReviewPrefilter;
}

export interface CommercialBootstrapContext {
  readonly env: NodeJS.ProcessEnv;
  readonly options: RegisterCommercialOptions;
  readonly gatewayHooks: GatewayBootstrapHooks;
  readonly flavorIdentity: ReturnType<typeof assertFlavorIdentity>;
  readonly cursorExternalOutboxDir: string | null;
  readonly cfg: CommercialConfig;
  readonly runtimeChannel: string;
  readonly controlPlaneEnabled: boolean;
  readonly autoMigrateEffective: boolean;
  readonly schedulerRegistry: SchedulerRegistryEntry[];
  readonly unregisterMutator: (name: string) => void;
  readonly trackScheduler: TrackSchedulerFn;

  // Forward-ref handles initialized up front so cross-domain closures stay stable
  readonly goalUsageRefreshRef: {
    current: (userId: string, sessionId: string) => void | Promise<void>;
  };
  readonly sessionsDeletedRef: {
    current: (userId: string, sessionIds: readonly string[]) => void;
  };
  readonly recoveryDecisionBroadcastRef: {
    current: (userId: string, sessionId: string, decision: AutomaticRecoveryDecision) => void;
  };
  readonly tapeSchedulerKickRef: { current: () => void };
  readonly knowledgePlanetMediaResolverRef: {
    current: ((userId: string) => Promise<UserMediaLocation>) | undefined;
  };
  readonly bridgeBroadcastRef: { current: (uid: bigint, payload: unknown) => void };
  readonly studioPushRef: { current: (uid: bigint, payload: unknown) => void };
  readonly goalBroadcastRef: { current: (uid: bigint, payload: unknown) => void };
  readonly goalSyncRef: { current: (uid: bigint, payload: unknown) => void };
  readonly slotRelayLocalRef: { current: SlotRelayLocal };
  readonly wechatBrokerRef: { current: WechatBroker | null };
  readonly autoDreamOptimizerRuntimeRef: { current: AutoDreamOptimizerRuntime | null };
  readonly commercialCodexRouteRef: {
    current:
      | ((args: {
          containerId: number;
          userId: bigint;
          modelId: string;
          sessionId?: string;
        }) => Promise<AdvisorCodexSelectorDecision>)
      | null;
  };
  readonly delegateEngineBillingRuntimeRef: { current: DelegateEngineBillingRuntime | null };
  readonly cc5RuntimeRef: { current: ReturnType<typeof createMasterCc5Runtime> };
  readonly wechatProactiveRef: { current: ProactiveReceiverHandler | null };
  readonly qqOutboundRef: { current: ReturnType<typeof makeQqOutboundReceiver> | null };
  readonly qqProactiveRef: { current: ReturnType<typeof makeQqProactiveReceiver> | null };
  readonly chatAppsAssistantRef: {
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
  readonly triggerCodexDisableFanoutRef: { current: (accountId: bigint) => void };
  readonly triggerCodexDisableFanout: (accountId: bigint) => void;
  readonly qqBotServiceRef: { current: QqBotService | undefined };

  // Prelude / Module 1: storageAndBilling
  configSyncBus?: ConfigSyncBus;
  configSyncEpochUnsub?: () => void;
  logLevelSync?: { stop: () => void };
  sessionsGcSweeper: { stop: () => Promise<void> } | null;
  turnDispatchShutdownHandoff?: () => Promise<unknown>;
  losslessTurnTapeStorage?: LosslessTurnTapeStorage;
  systemSessionReadBackend?: SystemSessionReadBackend;
  dispatchAdmissionBackend?: DispatchAdmissionBackend;
  sessionsStoreGeneration: number;
  seedPlatformAgentsForLeadership: (signal?: AbortSignal) => Promise<void>;
  cronOriginBridgeRef: UserChatBridgeHandler | null;
  ocSlot?: Slot;
  dualMasterEnabled: boolean;
  leaderBundle?: LeaderBundle;
  deployDesiredWatch?: DesiredWatch;
  leaderLease?: LeaderLeaseController;
  jwtSecret?: string | Uint8Array;
  redis?: IORedis;
  pricing?: PricingCache;
  paymentGateway?: PaymentGateway;
  wechatPay?: WechatPayV3Client;
  hupijiao?: HupijiaoClient;
  hupijiaoConfig?: Pick<HupijiaoConfig, "appId" | "appSecret">;
  preCheckRedis?: PreCheckRedis;

  // Module 2: sitesAndMedia
  pluginsRuntime?: ReturnType<typeof bootstrapPluginsRuntime>;
  agentRuntime?: AgentHttpDeps;
  lifecycleScheduler?: LifecycleScheduler;
  healthTracker?: AccountHealthTracker;
  scheduler?: AccountScheduler;
  egressSplitEnabled: boolean;
  proxyBind?: string;
  proxyPort?: number;
  allocateGrokRelayRoute?: ReturnType<typeof createGrokRelayRouteAllocator>;
  stopStudioOrchestrator?: () => Promise<void>;
  mediaAndGoal?: Awaited<ReturnType<typeof bootstrapMediaAndGoalServices>>;
  siteDbPoolService?: SiteDbPoolService;
  sitePayService?: SitePayService;
  slotRelayClient?: ReturnType<typeof createSlotRelayClient>;
  appendCostCreditsForUser?: NonNullable<
    Parameters<typeof makeAnthropicProxyHandler>[0]["appendCostCredits"]
  >;
  durableCursorBillingDeps?: () => {
    pgPool: ReturnType<typeof import("../../db/index.js").getPool>;
    preCheckRedis: PreCheckRedis;
    pricing: PricingCache;
    logger: ReturnType<typeof import("../../logging/logger.js").rootLogger.child>;
    appendCostCredits: NonNullable<
      Parameters<typeof makeAnthropicProxyHandler>[0]["appendCostCredits"]
    >;
    broadcastToUser: (uid: bigint, payload: Record<string, unknown>) => void;
  };
  durableAntigravityBillingDeps?: () => {
    pgPool: ReturnType<typeof import("../../db/index.js").getPool>;
    preCheckRedis: PreCheckRedis;
    pricing: PricingCache;
    logger: ReturnType<typeof import("../../logging/logger.js").rootLogger.child>;
    appendCostCredits: NonNullable<
      Parameters<typeof makeAnthropicProxyHandler>[0]["appendCostCredits"]
    >;
    broadcastToUser: (uid: bigint, payload: Record<string, unknown>) => void;
  };
  settleTapeEngineBilling?: (userId: bigint, billing: DurableCodexBilling) => Promise<void>;
  selfHostUuid?: string;
  sharedRateLimitRedis?: ReturnType<typeof wrapIoredis>;
  loadUserModelAuthz?: ReturnType<typeof makeLoadUserModelAuthz>;

  // Module 3: internalProxy
  internalProxyServer?: HttpServer;
  internalProxyHandler?: AnthropicProxyHandler;
  internalProxyAddress?: { host: string; port: number };
  dispatchInternal?: AnthropicProxyHandler;
  controlListener?: ControlListener;
  externalMtlsServer?: HttpsServer;
  externalMtlsAddress?: { host: string; port: number };
  desktopTlsClose?: () => Promise<void>;
  externalApiKeyProxy?: AnthropicProxyHandler;
  externalApiKeyModels?: ExternalModelsHandler;
  externalApiKeyUsage?: ExternalUsageHandler;
  externalDeveloperApi?: ExternalDeveloperApiHandler;
  cursorExternalRoute?: CursorExternalRoute;
  cursorExternalOutbox?: CursorExternalApiOutbox;

  // Module 4: sandboxAndRemotePool
  mailerBridgeAuthority?: Awaited<ReturnType<typeof bootstrapMailerBridgeAndAuthority>>;
  artifactBlobStore?: LocalCasArtifactBlobStore;
  modelAuthoritySigner?: AuthoritySigner;
  modelCatalogCache?: ModelCatalogCache;
  v3Deps?: V3SupervisorDeps;
  cc5Runtime?: ReturnType<typeof createMasterCc5Runtime>;
  legacyRetirementGate?: ReturnType<typeof assembleV3SupervisorCore>["legacyRetirementGate"];
  codexDriftReconciler?: CodexDriftReconcilerHandle;
  baselineSrv?: BaselineServer;
  containerPreviewBaseUrl?: string;
  previewTickets?: ReturnType<typeof createPreviewAndLiveBrowserTickets>;
  containerHelpers?: ReturnType<typeof buildContainerHelpersAndPreview>;
  ensureContainerReady?: (uid: bigint) => Promise<void>;
  chunkHooks?: RemoteHostChunkHooks;
  dockerEnsureRunning?: ResolveContainerEndpoint;
  resolveContainerEndpoint?: ResolveContainerEndpoint;
  directContainerPreview?: DirectContainerPreviewService;
  resolvePromptPrivacySupport?: ReturnType<typeof makePromptPrivacySupportResolver>;
  modelSwitchCost?: ReturnType<typeof makeModelSwitchCostService>;
  systemActions?: ReturnType<typeof assembleSystemActions>;
  codexCommissioning?: CodexCommissioning;
  v4ExecutorDeps?: ConstructorParameters<typeof RemoteDriverV4CommissioningService>[0]["executorDeps"];
  remoteDriverV4?: RemoteDriverV4CommissioningService;
  pendingDecisionsRuntime?: ReturnType<typeof createCommercialPendingDecisionsRuntime>;

  // Module 5: channelsAndConnectors
  handler?: CommercialHandler;
  containerPreviewBridge?: ContainerPreviewBridgeHandler;
  wechatBroker?: WechatBroker;
  userChatBridge?: UserChatBridgeHandler;
  voiceTranscribeHandler?: VoiceTranscribeHandler;

  // Module 6: governanceAndOps
  eagerSchedulers?: ReturnType<typeof startEagerDomainSchedulers>;
  runtimeStatus?: CommercialRuntimeStatus;
  stopLogTiming?: () => void;
}

export function createBootstrapContext(args: {
  env: NodeJS.ProcessEnv;
  options: RegisterCommercialOptions;
  gatewayHooks: GatewayBootstrapHooks;
  flavorIdentity: ReturnType<typeof assertFlavorIdentity>;
  cursorExternalOutboxDir: string | null;
  cfg: CommercialConfig;
  runtimeChannel: string;
  controlPlaneEnabled: boolean;
  autoMigrateEffective: boolean;
}): CommercialBootstrapContext {
  const schedulerRegistry: SchedulerRegistryEntry[] = [];
  const unregisterMutator = (name: string): void => {
    const i = schedulerRegistry.findIndex((s) => s.name === name);
    if (i >= 0) schedulerRegistry.splice(i, 1);
  };
  const trackScheduler: TrackSchedulerFn = <T>(
    name: string,
    domain: MutatorDomain,
    handle: T,
  ): T => {
    if (handle && !schedulerRegistry.some((s) => s.name === name)) {
      schedulerRegistry.push({ name, domain });
    }
    return handle;
  };
  const triggerCodexDisableFanoutRef: { current: (accountId: bigint) => void } = {
    current: () => {
      /* fanoutDeps not wired yet; discard silently */
    },
  };
  return {
    ...args,
    schedulerRegistry,
    unregisterMutator,
    trackScheduler,
    goalUsageRefreshRef: {
      current: () => {
        /* GoalState service is assembled below. */
      },
    },
    sessionsDeletedRef: {
      current: () => {
        /* remote lane runtime is assembled below. */
      },
    },
    recoveryDecisionBroadcastRef: {
      current: () => {
        /* bridge not assembled yet — browser converges via ack/history */
      },
    },
    tapeSchedulerKickRef: {
      current: () => {
        /* no scheduler here */
      },
    },
    knowledgePlanetMediaResolverRef: { current: undefined },
    bridgeBroadcastRef: {
      current: () => {
        /* bridge not assembled yet; discard silently */
      },
    },
    studioPushRef: {
      current: () => {
        /* bridge not assembled yet */
      },
    },
    goalBroadcastRef: {
      current: () => {
        /* bridge not assembled yet */
      },
    },
    goalSyncRef: {
      current: () => {
        /* bridge not assembled yet */
      },
    },
    slotRelayLocalRef: {
      current: { onlineUserSubset: () => [], broadcastToUsers: () => 0 },
    },
    wechatBrokerRef: { current: null },
    autoDreamOptimizerRuntimeRef: { current: null },
    commercialCodexRouteRef: { current: null },
    delegateEngineBillingRuntimeRef: { current: null },
    cc5RuntimeRef: { current: undefined },
    wechatProactiveRef: { current: null },
    qqOutboundRef: { current: null },
    qqProactiveRef: { current: null },
    chatAppsAssistantRef: { current: null },
    triggerCodexDisableFanoutRef,
    triggerCodexDisableFanout: (accountId: bigint) =>
      triggerCodexDisableFanoutRef.current(accountId),
    qqBotServiceRef: { current: undefined },
    sessionsGcSweeper: null,
    sessionsStoreGeneration: 0,
    seedPlatformAgentsForLeadership: async () => {},
    cronOriginBridgeRef: null,
    dualMasterEnabled: false,
    egressSplitEnabled: false,
  };
}
