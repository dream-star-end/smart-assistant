/**
 * @openclaude/commercial — OpenClaude 商业化模块入口
 *
 * 启用方式:在 Gateway 中通过环境变量 COMMERCIAL_ENABLED=1 启用,
 * 然后在 gateway/src/server.ts 中条件挂载(见 docs/commercial/02-ARCHITECTURE §8)。
 *
 * registerCommercial() 通过 CommercialBootstrapRegistry 按精确依赖顺序装配各领域模块:
 *   1. storageAndBilling — PG sessions 权威、双 master leader、Redis/JWT/Pricing/支付
 *   2. sitesAndMedia — 插件运行时、legacy agent、账号池、媒体/Muse/Studio/Sites/Goal
 *   3. internalProxyAndListeners — 内部代理、控制口、外接 API-Key 代理、外部 mTLS
 *   4. sandboxAndRemotePool — 凭据/模型权威、V3 supervisor、baseline、容器/预览/远程池
 *   5. channelsAndConnectors — HTTP router、预览桥、Codex/WeChat/QQ、UserChatBridge、语音
 *   6. governanceAndOps — 池适配器、后台调度器、leader 收口、内容审核与运行时状态
 */
import { autoMigrateSetting, baselineServerSettings, commercialBootChannel, followerGuardSettings } from "./configRegistry/bootSettings.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isIPv4 } from "node:net";
import {
  ALLOWED_INBOUND_MODELS,
  assertRemoteCcInteractiveRunner,
  loadBoxBridgeMod,
  setContentReviewAlerter,
  setContentReviewPrefilter,
  setHostStaticProviderKeys,
  setLiteratureSkillProvider,
  setModelHintProvider,
} from "@openclaude/gateway";
import { isGrokEngineModel } from "@openclaude/protocol";
import {
  createCodexRouteContextForModel,
  hasActiveOfficialOAuthAccountInGroup,
  listEnabledGroupsForModel,
} from "./account-pool/groups.js";
import { configRegistry } from "./configRegistry/index.js";
import { V3_CONTAINER_PORT } from "./agent-sandbox/v3supervisor.js";
import { verifyHostMoveBeforeStart } from "./agent-sandbox/v3supervisor/hostMoveStartup.js";
import { getPool } from "./db/index.js";
import { cursorExternalApiOutboxDirForFlavor } from "./billing/cursorExternalApiOutbox.js";
import { configureModelAvailability } from "./billing/modelAvailability.js";
import { CommercialBootstrapRegistry } from "./bootstrap/moduleRegistry.js";
import { bindCandidateRuntime } from "./bootstrap/candidateRuntime.js";
import { createChannelsAndConnectorsModule } from "./bootstrap/modules/channelsAndConnectorsModule.js";
import {
  createBootstrapContext,
  type CommercialBootstrapContext,
  type RegisterCommercialOptions,
} from "./bootstrap/modules/context.js";
import {
  buildRegisterCommercialResult,
  createGovernanceAndOpsModule,
  startGithubWorkspaceSweepMember,
  startImageUsageSweepMember,
  startKnowledgePlanetAutomationMember,
} from "./bootstrap/modules/governanceAndOpsModule.js";
import { createInternalProxyModule } from "./bootstrap/modules/internalProxyModule.js";
import {
  createSandboxAndRemotePoolModule,
  startV3BaselineServer,
} from "./bootstrap/modules/sandboxAndRemotePoolModule.js";
import { createSitesAndMediaModule } from "./bootstrap/modules/sitesAndMediaModule.js";
import {
  createStorageAndBillingModule,
  runAutoMigrationsIfEnabled,
  validateV5FollowerGuards,
} from "./bootstrap/modules/storageAndBillingModule.js";
import type { RegisterCommercialResult } from "./commercialRegistrationTypes.js";
import { loadConfig } from "./config.js";
import { createBoxReplayRecoveryWriter } from "./egress/boxReplaySetup.js";
import { assertFlavorIdentity } from "./flavor/assertFlavor.js";
import { makeGrokRelayHandler, makeGrokRelayHealthRecorder } from "./http/internalGrokRelay.js";
import { rootLogger } from "./logging/logger.js";
import { attachLogLevelSyncToRegistry } from "./logging/logLevelSync.js";
import { configurePluginCatalog } from "./plugins/catalogPolicy.js";
import { assertModelAuthorityCutoverFloor } from "./runtimeCapabilities.js";

export type { CommercialRuntimeStatus } from "./runtimeStatus.js";
export type { RegisterCommercialResult } from "./commercialRegistrationTypes.js";

/**
 * 控制面 leader 判定(单一权威,可测)。返回 true = 本实例是控制面 leader
 * (controlPlaneEnabled),运行 shared 域后台 mutator。
 *
 * 判定优先级:
 *   - OC_CONTROL_PLANE_LEADER="1" → leader(true)
 *   - OC_CONTROL_PLANE_LEADER="0" → follower(false,应急 kill-switch)
 *   - 未设 → 回落旧 channel 派生:runtimeChannel==="v5" → follower;其它 channel(v3)→ 默认 leader,
 *     除非 COMMERCIAL_CONTROL_PLANE_DISABLED=1。
 */
export function resolveControlPlaneLeader(
  env: Record<string, string | undefined>,
  runtimeChannel: string,
): boolean {
  const explicit = env.OC_CONTROL_PLANE_LEADER?.trim();
  if (explicit === "1") return true;
  if (explicit === "0") return false;
  if (runtimeChannel === "v5") return false;
  if (env !== process.env) {
    return env.COMMERCIAL_CONTROL_PLANE_DISABLED !== "1";
  }
  return !configRegistry.get<boolean>("commercial_control_plane_disabled");
}

/**
 * T-02: 是否在 registerCommercial 时自动执行 migrations。
 *   - 未设 / "" / "1" → true(默认开)
 *   - "0" → false(关)
 *   - 其他值 → true,但打 warning
 */
function shouldAutoMigrate(
  env: Record<string, string | undefined> | undefined = undefined,
  warn: (msg: string) => void = (m) => {
    // eslint-disable-next-line no-console
    console.warn(m);
  },
): boolean {
  const raw = autoMigrateSetting(env);
  if (raw === undefined || raw === "" || raw === "1") return true;
  if (raw === "0") return false;
  warn(
    `[commercial] COMMERCIAL_AUTO_MIGRATE=${JSON.stringify(raw)} not recognized; ` +
      "auto-migrate remains ON. Use exactly '0' to disable.",
  );
  return true;
}

/**
 * 注册商业化模块。
 *
 * 1. 校验 cutover 地板、flavor 与 env(loadConfig) — 缺失/非法直接抛错
 * 2. 执行 v5 follower 硬护栏与自动 schema migrations(除非 COMMERCIAL_AUTO_MIGRATE=0)
 * 3. 通过 CommercialBootstrapRegistry 按严格依赖顺序注册 6 个领域模块
 * 4. 返回 { handle, handleWsUpgrade, shutdown, ... }
 */
export async function registerCommercial(
  app: unknown,
  options: RegisterCommercialOptions = {},
): Promise<RegisterCommercialResult> {
  void app;

  // 拒启要发生在任何 DB/容器/调度器副作用之前。
  assertModelAuthorityCutoverFloor();
  const flavorIdentity = assertFlavorIdentity();
  configurePluginCatalog(flavorIdentity);
  configureModelAvailability(flavorIdentity);
  const cursorExternalOutboxDir =
    flavorIdentity.status === "ok"
      ? cursorExternalApiOutboxDirForFlavor(flavorIdentity.flavor)
      : null;

  await bindCandidateRuntime(flavorIdentity);
  const cfg = loadConfig();
  const runtimeChannel = commercialBootChannel();
  const controlPlaneEnabled = resolveControlPlaneLeader(process.env, runtimeChannel);

  validateV5FollowerGuards(runtimeChannel, followerGuardSettings());

  if (runtimeChannel === "v5" && flavorIdentity.status === "ok" && flavorIdentity.flavor === "selfhost") {
    await verifyHostMoveBeforeStart(getPool());
  }

  const autoMigrateEffective = await runAutoMigrationsIfEnabled({
    controlPlaneEnabled,
    runtimeChannel,
    shouldAutoMigrate,
  });

  const ctx = createBootstrapContext({
    env: process.env,
    options,
    gatewayHooks: {
      allowedInboundModels: ALLOWED_INBOUND_MODELS,
      assertRemoteCcInteractiveRunner,
      loadBoxBridgeMod,
      setModelHintProvider,
      setHostStaticProviderKeys,
      setLiteratureSkillProvider,
      setContentReviewAlerter,
      setContentReviewPrefilter,
    },
    flavorIdentity,
    cursorExternalOutboxDir,
    cfg,
    runtimeChannel,
    controlPlaneEnabled,
    autoMigrateEffective,
  });

  // Wave 2 (OCV5-1155): 日志级别由 ConfigRegistry + ConfigSyncBus 毫秒级事件驱动，替换旧 5s 轮询。
  ctx.logLevelSync = ctx.trackScheduler("logLevelSync", "local", attachLogLevelSyncToRegistry(configRegistry));

  const { commercialCodexRouteRef } = ctx;
  const createCommercialCodexRoute = async ({
    containerId,
    userId,
    modelId,
    sessionId,
  }: {
    containerId: number;
    userId: bigint;
    modelId: string;
    sessionId?: string;
  }) => {
    if (isGrokEngineModel(modelId)) {
      return ctx.allocateGrokRelayRoute!({ containerId, userId, modelId, sessionId });
    }
    const groups = await listEnabledGroupsForModel({ modelId, provider: "codex" });
    if (groups.length === 0) return null;
    for (const group of groups) {
      if (group.kind === "api_relay") {
        const route = await createCodexRouteContextForModel({
          containerId,
          userId,
          modelId,
          groupId: group.id,
        });
        if (!route) continue;
        return {
          kind: "api_relay" as const,
          engine: "codex" as const,
          token: route.token,
          baseUrl: `http://127.0.0.1:${V3_CONTAINER_PORT}/internal/v3/codex-relay/route/${route.token}`,
          modelProvider: route.credential.model_provider,
          providerName: route.credential.provider_name,
          wireApi: route.credential.wire_api,
          preferredAuthMethod: route.credential.preferred_auth_method,
          disableResponseStorage: route.credential.disable_response_storage,
          groupId: route.group.id.toString(),
          credentialId: route.credential.id.toString(),
        };
      }
      if (group.kind === "official_oauth") {
        const hasAccount = await hasActiveOfficialOAuthAccountInGroup(group.id, "codex");
        if (!hasAccount) continue;
        return { kind: "official_oauth" as const, groupId: group.id.toString() };
      }
    }
    return { kind: "unavailable" as const, reason: "no usable enabled Codex group" };
  };
  commercialCodexRouteRef.current = (args) => createCommercialCodexRoute(args);

  const registry = new CommercialBootstrapRegistry<CommercialBootstrapContext>().addAll([
    createStorageAndBillingModule(),
    createSitesAndMediaModule(),
    createInternalProxyModule({
      createHttpServer,
      createHttpsServer,
      constantTimeEqual: timingSafeEqual,
      isIPv4,
      createGrokRelayHandler: (bootCtx, identityRepo) => {
        const healthTracker = bootCtx.healthTracker!;
        const scheduler = bootCtx.scheduler!;
        return makeGrokRelayHandler({
          identityRepo, scheduler,
          logger: rootLogger.child({ subsys: "grokRelay" }),
          recordStatus: makeGrokRelayHealthRecorder({ health: healthTracker }),
          renewSlot: (accountId, slotId) => {
            if (!scheduler.renewCodexSlot(accountId, slotId)) {
              scheduler.restoreCodexSlot(accountId, slotId);
            }
            return true;
          },
        });
      },
    }),
    createSandboxAndRemotePoolModule({
      maybeStartV3BaselineServer: async (v3Deps, selfHostUuid) => {
        if (v3Deps && selfHostUuid && runtimeChannel !== "v5") {
          return startV3BaselineServer(baselineServerSettings());
        }
        return undefined;
      },
    }),
    createChannelsAndConnectorsModule({
      createCommercialCodexRoute,
      randomBytesHex: (size) => randomBytes(size).toString("hex"),
      hmacSha256Hex: (secret, input) => createHmac("sha256", secret).update(input).digest("hex"),
    }),
    createGovernanceAndOpsModule({
      writeRecoveryMessage: createBoxReplayRecoveryWriter(process.env.OC_PLATFORM_ROOT),
      registerV5OwnedLeaderSchedulers: (bootCtx) => {
        const leaderBundle = bootCtx.leaderBundle!;
        if (
          runtimeChannel === "v5" &&
          !configRegistry.get<boolean>("commercial_image_usage_sweep_disabled")
        ) {
          leaderBundle.add({
            name: "imageUsageSweep",
            domain: "v5-owned",
            start: () => startImageUsageSweepMember(bootCtx),
          });
        }
        if (
          runtimeChannel === "v5" &&
          bootCtx.pluginsRuntime?.knowledgePlanetAutomation &&
          !configRegistry.get<boolean>("knowledge_planet_automation_disabled")
        ) {
          leaderBundle.add({
            name: "knowledgePlanetAutomation",
            domain: "v5-owned",
            start: () => startKnowledgePlanetAutomationMember(bootCtx),
          });
        }
        if (
          runtimeChannel === "v5" &&
          !configRegistry.get<boolean>("github_workspace_sweeper_disabled")
        ) {
          leaderBundle.add({
            name: "githubWorkspaceSweeper",
            domain: "v5-owned",
            start: () => startGithubWorkspaceSweepMember(bootCtx),
          });
        }
      },
    }),
  ]);

  await registry.startAll(ctx);
  return buildRegisterCommercialResult(ctx, registry);
}

export const COMMERCIAL_VERSION = "0.1.0";
// 便于 gateway / 测试单独访问
export { runMigrations } from "./db/migrate.js";
export { shouldAutoMigrate };
export { createCommercialHandler } from "./http/router.js";
export type { CommercialHandler } from "./http/router.js";
export type { CommercialHttpDeps } from "./http/handlers.js";
export { PricingCache, perKtokCredits } from "./billing/pricing.js";
export type { ModelPricing, PublicModel } from "./billing/pricing.js";
export { computeCost } from "./billing/calculator.js";
export type { TokenUsage, PriceSnapshot, CostResult } from "./billing/calculator.js";
export { adminAdjust, listLedger, InsufficientCreditsError, LEDGER_REASONS } from "./billing/ledger.js";
export type { LedgerReason, LedgerRef, DebitResult, AdminAdjustResult, LedgerRow } from "./billing/ledger.js";
export { preCheck, preCheckWithCost, readTotalSpendableBalance, releasePreCheck, estimateMaxCost, InsufficientCreditsError as PreCheckInsufficientCreditsError, InMemoryPreCheckRedis, wrapIoredisForPreCheck } from "./billing/preCheck.js";
export type { PreCheckRedis, PreCheckInput, PreCheckWithCostInput, PreCheckResult, ReservationHandle, AtomicReserveResult } from "./billing/preCheck.js";
export { signHupijiao, verifyHupijiao, buildSignBase } from "./payment/hupijiao/sign.js";
export type { SignParams } from "./payment/hupijiao/sign.js";
export { createHttpHupijiaoClient, HupijiaoError } from "./payment/hupijiao/client.js";
export type { HupijiaoClient, HupijiaoConfig, CreateQrInput, CreateQrResult } from "./payment/hupijiao/client.js";
export { listPlans, getPlanByCode, generateOrderNo, createPendingOrder, getOrderByNo, markOrderPaid, expirePendingOrders, ORDER_STATUSES, PlanNotFoundError, OrderNotFoundError, InvalidOrderStateError } from "./payment/orders.js";
export type { TopupPlan, OrderRow, OrderStatus, CreatePendingOrderInput, MarkOrderPaidInput, MarkOrderPaidResult } from "./payment/orders.js";
export { createAccount, getAccount, listAccounts, getTokenForUse, updateAccount, deleteAccount, ACCOUNT_PLANS, ACCOUNT_STATUSES, AccountNotFoundError } from "./account-pool/store.js";
export type { AccountPlan, AccountStatus, AccountRow, AccountToken, CreateAccountInput, UpdateAccountPatch, ListAccountsOptions } from "./account-pool/store.js";
export { AccountHealthTracker, InMemoryHealthRedis, wrapIoredisForHealth, healthKey, failKey, DEFAULT_FAIL_THRESHOLD, DEFAULT_COOLDOWN_MS, DEFAULT_HEALTH_TTL_SEC, DEFAULT_FAIL_WINDOW_SEC } from "./account-pool/health.js";
export type { AccountHealth, HealthRedis, HealthDeps } from "./account-pool/health.js";
export { AccountScheduler, AccountPoolUnavailableError, AccountPoolBusyError, ERR_ACCOUNT_POOL_UNAVAILABLE, ERR_ACCOUNT_POOL_BUSY, DEFAULT_MAX_CONCURRENT_PER_ACCOUNT, parseMaxConcurrentEnv, pickWRH, computeAccountWeight, defaultHash } from "./account-pool/scheduler.js";
export type { PickInput, PickResult, ReleaseInput, ReleaseResult, SchedulerDeps, CandidateRow } from "./account-pool/scheduler.js";
export { refreshAccountToken, shouldRefresh, defaultHttp, RefreshError, DEFAULT_REFRESH_SKEW_MS, DEFAULT_OAUTH_ENDPOINT, DEFAULT_FALLBACK_EXPIRES_MS } from "./account-pool/refresh.js";
export type { RefreshErrorCode, RefreshHttpClient, RefreshDeps, RefreshedTokens } from "./account-pool/refresh.js";
export { streamClaude, ProxyError, ProxyAuthError, DEFAULT_CLAUDE_ENDPOINT, DEFAULT_ANTHROPIC_VERSION, DEFAULT_MAX_SSE_BUFFER } from "./account-pool/proxy.js";
export type { ProxyEvent, ProxyDeps, StreamClaudeInput } from "./account-pool/proxy.js";
export { ConnectionRegistry, DEFAULT_MAX_PER_USER } from "./ws/connections.js";
export type { Conn, RegisterResult } from "./ws/connections.js";
export { createLogger, rootLogger, parseLevel, SENSITIVE_KEYS } from "./logging/logger.js";
export type { Logger, LogLevel, LoggerOptions } from "./logging/logger.js";
export { verifyContainerIdentity, parseContainerToken, hashSecret, compareHash, createPgIdentityRepo, ContainerIdentityError } from "./auth/containerIdentity.js";
export type { ContainerIdentity, ContainerIdentityRepo } from "./auth/containerIdentity.js";
export { makeContainerIdentityStrategy, IdentityError, AuthzLoadError, AuthzDeniedError } from "./auth/proxyIdentity.js";
export type { IdentityStrategy, ProxyIdentity, ContainerIdentityStrategyDeps } from "./auth/proxyIdentity.js";
export { makeAnthropicProxyHandler, proxyBodySchema, enforceFieldByteBudgets, estimateInputTokens, estimateMaxCostBothSides, buildSafeUpstreamHeaders, ConcurrencyLimiter, pipeStreamWithUsageCapture, DEFAULT_UPSTREAM_ENDPOINT, ANTHROPIC_VERSION, ALLOWED_BETA_VALUES, SIZE_LIMITS, MAX_BODY_BYTES_DEFAULT, MAX_MESSAGES_COUNT, MAX_TOOLS_COUNT, CHARS_PER_TOKEN_ESTIMATE, DEFAULT_PROXY_RATE_LIMIT, DEFAULT_MAX_CONCURRENT_PER_UID } from "./http/anthropicProxy.js";
export type { AnthropicProxyDeps, AnthropicProxyHandler, ProxyBody, UsageObservation, PipeStreamResult } from "./http/anthropicProxy.js";
export { startInflightJournal, makeFinalizer } from "./billing/proxyBilling.js";
export type { FinalizeContext, FinalizeOutcome, FinalizerHandle } from "./billing/proxyBilling.js";
export { runUpstreamRoundTrip } from "./http/proxy/core.js";
export type { RoundTripCtx } from "./http/proxy/core.js";
export { selectUpstreamRoute, validateUpstreamConfig, pickUpstream, releaseUpstreamSession } from "./http/proxy/upstream.js";
export type { UpstreamRoute, ConfigError, PreparedUpstreamSession, PickError, PickUpstreamDeps } from "./http/proxy/upstream.js";
export { createUserChatBridge, ContainerUnreadyError, CLOSE_BRIDGE, BRIDGE_WS_PATH } from "./ws/userChatBridge.js";
export type { UserChatBridgeDeps, UserChatBridgeHandler, ResolveContainerEndpoint, BridgeMetricSink, BridgeCloseCause } from "./ws/userChatBridge.js";
export { openAgentSubscription, getAgentStatus, cancelAgentSubscription, markContainerRunning, markContainerError, markExpiredSubscriptions, markContainerStoppedAfterExpiry, listVolumeGcCandidates, markContainerRemoved, AgentInsufficientCreditsError, AgentAlreadyActiveError, AgentNotSubscribedError, AGENT_PLAN_BASIC, DEFAULT_AGENT_PLAN_PRICE_CREDITS, DEFAULT_AGENT_PLAN_DURATION_DAYS, DEFAULT_AGENT_VOLUME_GC_DAYS, provisionContainer, runLifecycleTick, startLifecycleScheduler } from "./agent/index.js";
export type { AgentPlan, AgentSubscriptionStatus, AgentContainerStatus, OpenAgentSubscriptionInput, OpenAgentSubscriptionResult, AgentStatusView, CancelAgentSubscriptionResult, ExpiredSubscriptionRow, GcCandidateRow, ProvisionContainerOptions, LifecycleTickOptions, LifecycleTickResult, LifecycleLogger, LifecycleScheduler, StartLifecycleSchedulerOptions } from "./agent/index.js";
export type { AgentHttpDeps } from "./http/agent.js";
export { renderPrometheus, incrGatewayRequest, incrBillingDebit, incrClaudeApi, resetMetricsForTest, normalizeRoute, snapshotForAlerts } from "./admin/metrics.js";
export { startAlertScheduler, createTelegramSender, defaultRules, ruleAccountPoolAllDown, ruleNoAccountsConfigured } from "./admin/alerts.js";
export type { AlertScheduler, AlertSchedulerOptions, AlertRule, AlertSender, Snapshot } from "./admin/alerts.js";
export { PgPromptQueueStore, PromptQueueStoreError } from "./promptQueue/pgPromptQueueStore.js";
export type { PromptQueueOwner, PromptQueueDetail, PromptQueueClaimRequest, PromptQueueClaimResult } from "./promptQueue/pgPromptQueueStore.js";
