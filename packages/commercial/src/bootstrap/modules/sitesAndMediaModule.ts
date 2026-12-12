/**
 * Bootstrap Module 2: Plugins runtime, legacy agent runtime, account-pool health/scheduler,
 * media/muse/studio/sites/goal services, slot relay, durable engine billing helpers,
 * selfHostUuid, and shared authz/rate-limit dependencies.
 */
import * as fs from "node:fs";
import { isIP } from "node:net";
import type { DurableCodexBilling } from "@openclaude/protocol";
import { appendCostCredits } from "@openclaude/storage";
import Docker from "dockerode";
import { AccountHealthTracker, wrapIoredisForHealth } from "../../account-pool/health.js";
import { AccountScheduler } from "../../account-pool/scheduler.js";
import {
  startLifecycleScheduler,
  type LifecycleLogger,
  type LifecycleScheduler,
} from "../../agent/index.js";
import { makeLoadUserModelAuthz } from "../../auth/userModelAuthz.js";
import {
  isAntigravityDurableBilling,
  settleDurableAntigravityBilling,
} from "../../billing/durableAntigravityBilling.js";
import { settleDurableCodexBilling } from "../../billing/durableCodexBilling.js";
import {
  isCursorDurableBilling,
  settleDurableCursorBilling,
} from "../../billing/durableCursorBilling.js";
import * as computeQueries from "../../compute-pool/queries.js";
import { getPool } from "../../db/index.js";
import { createSlotRelayClient } from "../../deploy/slotRelay.js";
import type { AgentHttpDeps } from "../../http/agent.js";
import { rootLogger } from "../../logging/logger.js";
import { wrapIoredis } from "../../middleware/rateLimit.js";
import { wrapAppendCostCreditsWithSiteReferral } from "../../sites/assemble.js";
import { createPgSitePgQuotaResolver } from "../../sites/db-pool/quotaPolicy.js";
import { createPgSiteDbPoolRepo } from "../../sites/db-pool/repo.js";
import { createSiteDbPoolService } from "../../sites/db-pool/service.js";
import { createSitePayAiReviewer } from "../../site-pay/aiReviewer.js";
import { resolveSitePaymentProvidersFromConfig } from "../../site-pay/providers.js";
import { createSitePayService } from "../../site-pay/service.js";
import { MASTER_USER_PREFIX } from "../../wechat/userIds.js";
import { bootstrapMediaAndGoalServices } from "../imChannelsBootstrap.js";
import type { CommercialBootstrapModule } from "../moduleRegistry.js";
import {
  bootstrapPluginsRuntime,
  createGrokRelayRouteAllocator,
} from "../runtimeSupervisorBootstrap.js";
import type { CommercialBootstrapContext } from "./context.js";

const SAFE_PREVIEW_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SAFE_PREVIEW_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const MAX_SITE_PREVIEW_BYTES = 64 * 1024;
const MAX_SITE_PREVIEW_CHARS = 4000;

function isSafePreviewHostname(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower || lower.length > 253) return false;
  if (isIP(lower)) return false;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".lan")
  ) {
    return false;
  }
  return SAFE_PREVIEW_HOST_RE.test(lower);
}

function createSafeSitePreviewFetcher(
  baseDomain: string,
): (slug: string, _customDomain?: string | null) => Promise<string | null> {
  const cleanBase = baseDomain.trim().toLowerCase();
  return async (slug: string): Promise<string | null> => {
    // OCV5-1172 #06 SSRF guard: NEVER fetch arbitrary user customDomain DNS targets from control plane.
    // Only fetch strictly controlled platform hosted domain `https://<slug>.<sitesBaseDomain>/`.
    const cleanSlug = slug.trim().toLowerCase();
    if (!SAFE_PREVIEW_SLUG_RE.test(cleanSlug)) return null;
    const candidateHost = `${cleanSlug}.${cleanBase}`;
    if (!isSafePreviewHostname(candidateHost)) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    timer.unref?.();
    try {
      const resp = await fetch(`https://${candidateHost}/`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "user-agent": "OpenClaude-SitePay-Reviewer/1.0",
          accept: "text/html, text/plain;q=0.8",
        },
      });
      if (!resp.ok || !resp.body) return null;
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < MAX_SITE_PREVIEW_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const slice =
          total + value.byteLength > MAX_SITE_PREVIEW_BYTES
            ? value.subarray(0, MAX_SITE_PREVIEW_BYTES - total)
            : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (total >= MAX_SITE_PREVIEW_BYTES) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      const rawHtml = Buffer.concat(chunks, total).toString("utf8");
      const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml);
      const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, " ").trim() : "";
      const visible = rawHtml
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const combined = title ? `Title: ${title}\n${visible}` : visible;
      return combined.length > 0 ? combined.slice(0, MAX_SITE_PREVIEW_CHARS) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createSitesAndMediaModule(): CommercialBootstrapModule<CommercialBootstrapContext> {
  return {
    name: "sitesAndMedia",
    async register(ctx) {
      const { cfg, runtimeChannel, flavorIdentity, trackScheduler, unregisterMutator } = ctx;
      const redis = ctx.redis!;
      const preCheckRedis = ctx.preCheckRedis!;
      const pricing = ctx.pricing!;
      const leaderBundle = ctx.leaderBundle!;

      ctx.pluginsRuntime = bootstrapPluginsRuntime({
        cfg,
        runtimeChannel,
        redis,
        knowledgePlanetMediaResolverRef: ctx.knowledgePlanetMediaResolverRef,
      });

      let agentRuntime: AgentHttpDeps | undefined;
      let lifecycleScheduler: LifecycleScheduler | undefined;
      const agentEnvStatus: Record<string, boolean> = {
        AGENT_IMAGE: !!cfg.AGENT_IMAGE,
        AGENT_NETWORK: !!cfg.AGENT_NETWORK,
        AGENT_PROXY_URL: !!cfg.AGENT_PROXY_URL,
        AGENT_SECCOMP_PATH: !!cfg.AGENT_SECCOMP_PATH,
        AGENT_RPC_SOCKET_DIR: !!cfg.AGENT_RPC_SOCKET_DIR,
      };
      const agentReady = Object.values(agentEnvStatus).every(Boolean);
      if (agentReady) {
        try {
          const docker = cfg.AGENT_DOCKER_SOCKET
            ? new Docker({ socketPath: cfg.AGENT_DOCKER_SOCKET })
            : new Docker();
          const seccompProfileJson = fs.readFileSync(cfg.AGENT_SECCOMP_PATH!, "utf8");
          fs.mkdirSync(cfg.AGENT_RPC_SOCKET_DIR!, { recursive: true, mode: 0o700 });

          const agentLogger: LifecycleLogger = {
            info: (m, meta) => {
              // eslint-disable-next-line no-console
              console.log(m, meta ?? {});
            },
            warn: (m, meta) => {
              // eslint-disable-next-line no-console
              console.warn(m, meta ?? {});
            },
            error: (m, meta) => {
              // eslint-disable-next-line no-console
              console.error(m, meta ?? {});
            },
          };

          agentRuntime = {
            docker,
            image: cfg.AGENT_IMAGE!,
            network: cfg.AGENT_NETWORK!,
            proxyUrl: cfg.AGENT_PROXY_URL!,
            seccompProfileJson,
            rpcSocketHostDir: cfg.AGENT_RPC_SOCKET_DIR!,
            limits: {
              memoryMb: cfg.AGENT_MEMORY_MB,
              cpus: cfg.AGENT_CPUS,
              pidsLimit: cfg.AGENT_PIDS_LIMIT,
            },
            priceCredits: cfg.AGENT_PLAN_PRICE_CREDITS,
            durationDays: cfg.AGENT_PLAN_DURATION_DAYS,
            logger: agentLogger,
          };

          lifecycleScheduler = trackScheduler(
            "lifecycle",
            "shared",
            startLifecycleScheduler(docker, {
              intervalMs: cfg.AGENT_LIFECYCLE_TICK_MS,
              volumeGcDays: cfg.AGENT_VOLUME_GC_DAYS,
              logger: agentLogger,
              runOnStart: false,
            }),
          );
          // eslint-disable-next-line no-console
          console.log("[commercial] agent runtime ready", {
            image: cfg.AGENT_IMAGE,
            network: cfg.AGENT_NETWORK,
            rpc_dir: cfg.AGENT_RPC_SOCKET_DIR,
          });
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error("[commercial] agent runtime init failed, disabling:", err);
          agentRuntime = undefined;
          if (lifecycleScheduler) {
            try {
              await lifecycleScheduler.stop();
            } catch {
              /* ignore: best-effort lifecycle scheduler rollback */
            }
          }
          lifecycleScheduler = undefined;
          unregisterMutator("lifecycle");
        }
      } else {
        const missing = Object.entries(agentEnvStatus)
          .filter(([, v]) => !v)
          .map(([k]) => k);
        // eslint-disable-next-line no-console
        console.log(`[commercial] agent runtime disabled; missing env: ${missing.join(", ")}`);
      }
      ctx.agentRuntime = agentRuntime;
      ctx.lifecycleScheduler = lifecycleScheduler;

      const healthRedis = wrapIoredisForHealth(
        redis as unknown as Parameters<typeof wrapIoredisForHealth>[0],
      );
      const healthTracker = new AccountHealthTracker({ redis: healthRedis });
      const scheduler = new AccountScheduler({ health: healthTracker });
      ctx.healthTracker = healthTracker;
      ctx.scheduler = scheduler;

      ctx.egressSplitEnabled = cfg.OC_EGRESS_SPLIT === true;
      ctx.proxyBind = ctx.egressSplitEnabled ? cfg.INTERNAL_CONTROL_BIND : cfg.INTERNAL_PROXY_BIND;
      ctx.proxyPort = ctx.egressSplitEnabled ? cfg.INTERNAL_CONTROL_PORT : cfg.INTERNAL_PROXY_PORT;
      ctx.allocateGrokRelayRoute = createGrokRelayRouteAllocator(scheduler);

      const mediaAndGoal = await bootstrapMediaAndGoalServices({
        cfg,
        runtimeChannel,
        flavorIdentity,
        preCheckRedis,
        leaderBundle,
        bridgeBroadcastRef: ctx.bridgeBroadcastRef,
        goalBroadcastRef: ctx.goalBroadcastRef,
        goalSyncRef: ctx.goalSyncRef,
        goalUsageRefreshRef: ctx.goalUsageRefreshRef,
      });
      ctx.mediaAndGoal = mediaAndGoal;

      // OCV5-1172 #20: Fail-fast at boot if dev_mock site pay is enabled in production.
      if (
        ctx.env.NODE_ENV === "production" &&
        (cfg.SITE_PAY_DEV_MOCK_ENABLED || cfg.SITE_PAY_PROVIDER === "dev_mock")
      ) {
        throw new Error(
          "SITE_PAY_DEV_MOCK_FORBIDDEN_IN_PRODUCTION: SITE_PAY_DEV_MOCK_ENABLED or SITE_PAY_PROVIDER=dev_mock must not be enabled when NODE_ENV=production",
        );
      }

      const publicBaseUrl = (
        ctx.env.COMMERCIAL_BASE_URL ?? `https://${cfg.OC_SITES_BASE_DOMAIN}`
      ).replace(/\/+$/, "");
      const resolvedSitePayProviders = resolveSitePaymentProvidersFromConfig({
        NODE_ENV: ctx.env.NODE_ENV,
        PUBLIC_BASE_URL: publicBaseUrl,
        SITE_PAY_PROVIDER: cfg.SITE_PAY_PROVIDER,
        SITE_PAY_DEV_MOCK_ENABLED: cfg.SITE_PAY_DEV_MOCK_ENABLED,
        SITE_PAY_WECHAT_MCH_ID: cfg.SITE_PAY_WECHAT_MCH_ID,
        SITE_PAY_WECHAT_APP_ID: cfg.SITE_PAY_WECHAT_APP_ID,
        SITE_PAY_WECHAT_SERIAL_NO: cfg.SITE_PAY_WECHAT_SERIAL_NO,
        // HARD ISOLATION: never pass WECHAT_PAY_NOTIFY_URL; site-pay defaults to /api/site-pay/callbacks/wechat.
        SITE_PAY_WECHAT_NOTIFY_URL: cfg.SITE_PAY_WECHAT_NOTIFY_URL,
        SITE_PAY_WECHAT_API_V3_KEY: cfg.SITE_PAY_WECHAT_API_V3_KEY,
        SITE_PAY_WECHAT_PRIVATE_KEY_PEM: cfg.SITE_PAY_WECHAT_PRIVATE_KEY_PEM,
        SITE_PAY_WECHAT_PRIVATE_KEY_PATH: cfg.SITE_PAY_WECHAT_PRIVATE_KEY_PATH,
        SITE_PAY_WECHAT_PUBLIC_KEY_ID: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_ID,
        SITE_PAY_WECHAT_PUBLIC_KEY_PEM: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PEM,
        SITE_PAY_WECHAT_PUBLIC_KEY_PATH: cfg.SITE_PAY_WECHAT_PUBLIC_KEY_PATH,
        WECHAT_PAY_MCH_ID: cfg.WECHAT_PAY_MCH_ID,
        WECHAT_PAY_APP_ID: cfg.WECHAT_PAY_APP_ID,
        WECHAT_PAY_SERIAL_NO: cfg.WECHAT_PAY_SERIAL_NO,
        WECHAT_PAY_API_V3_KEY: cfg.WECHAT_PAY_API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PEM: cfg.WECHAT_PAY_PRIVATE_KEY_PEM,
        WECHAT_PAY_PRIVATE_KEY_PATH: cfg.WECHAT_PAY_PRIVATE_KEY_PATH,
        WECHAT_PAY_PUBLIC_KEY_ID: cfg.WECHAT_PAY_PUBLIC_KEY_ID,
        WECHAT_PAY_PUBLIC_KEY_PEM: cfg.WECHAT_PAY_PUBLIC_KEY_PEM,
        WECHAT_PAY_PUBLIC_KEY_PATH: cfg.WECHAT_PAY_PUBLIC_KEY_PATH,
        WECHAT_PAY_ENDPOINT: cfg.WECHAT_PAY_ENDPOINT,
        SITE_PAY_HUPIJIAO_CALLBACK_URL: cfg.SITE_PAY_HUPIJIAO_CALLBACK_URL,
        HUPIJIAO_APP_ID: cfg.HUPIJIAO_APP_ID,
        HUPIJIAO_APP_SECRET: cfg.HUPIJIAO_APP_SECRET,
        HUPIJIAO_ENDPOINT: cfg.HUPIJIAO_ENDPOINT,
      });
      const sitePayAiReviewer = createSitePayAiReviewer({
        clientSecret: () => cfg.OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? "",
        model: cfg.SITE_PAY_AI_REVIEW_MODEL,
        logger: rootLogger.child({ subsys: "sitePay.aiReviewer" }),
      });
      const sitePayService = createSitePayService({
        pool: getPool(),
        enabled: cfg.SITE_PAY_ENABLED !== false,
        publicBaseUrl,
        sitesBaseDomain: cfg.OC_SITES_BASE_DOMAIN,
        provider: resolvedSitePayProviders.active,
        providers: resolvedSitePayProviders.providers,
        devMockEnabled: resolvedSitePayProviders.devMockEnabled,
        aiReviewer: sitePayAiReviewer,
        fetchSitePreview: createSafeSitePreviewFetcher(cfg.OC_SITES_BASE_DOMAIN),
        logger: rootLogger.child({ subsys: "sitePay" }),
      });
      ctx.sitePayService = sitePayService;
      if (cfg.OC_SITES_EDGE_SECRET) {
        const pgPool = getPool();
        ctx.siteDbPoolService = createSiteDbPoolService({
          repo: createPgSiteDbPoolRepo(pgPool),
          masterSecret: cfg.OC_SITES_EDGE_SECRET,
          resolveUserQuota: createPgSitePgQuotaResolver(pgPool),
        });
      }
      if (mediaAndGoal.sitesService.enabled) {
        // OCV5-1172 #18: ALWAYS wire site-pay delete guard independent of SITE_PAY_ENABLED
        // so turning off new site payments never allows deleting sites with historical orders/refunds.
        mediaAndGoal.sitesService.setSitePayDeleteGuard(async (siteId) => {
          try {
            await sitePayService.assertSiteCanDelete(siteId);
          } catch (err) {
            // Gracefully ignore missing table (42P01) on environments where site-pay migrations have not run yet.
            const pgCode =
              err && typeof err === "object" && "code" in err
                ? String((err as { code?: unknown }).code)
                : "";
            if (pgCode === "42P01") return;
            throw err;
          }
        });
        if (cfg.SITE_PAY_ENABLED !== false) {
          mediaAndGoal.sitesService.setSitePayBeforePublishHook((input) =>
            sitePayService.onSiteBeforePublish(input),
          );
          mediaAndGoal.sitesService.setSitePayPublishHook((input) =>
            sitePayService.onSitePublished(input),
          );
        }
      }

      ctx.slotRelayClient = createSlotRelayClient({
        secret: cfg.OC_EGRESS_SECRET ?? "",
        logger: rootLogger.child({ subsys: "commercial", module: "slotRelay" }),
      });

      const appendCostCreditsForUser = wrapAppendCostCreditsWithSiteReferral(
        mediaAndGoal.sitesService,
        (
          requestId: string,
          rawUserId: string,
          costCredits: string,
          sessionId?: string | null,
          parentSessionId?: string | null,
          delegateAgentId?: string | null,
          turnKey?: string | null,
          parentTurnKey?: string | null,
        ) =>
          appendCostCredits(
            requestId,
            rawUserId.startsWith(MASTER_USER_PREFIX)
              ? rawUserId
              : MASTER_USER_PREFIX + rawUserId,
            costCredits,
            sessionId,
            parentSessionId,
            delegateAgentId,
            turnKey,
            parentTurnKey,
          ),
      );
      ctx.appendCostCreditsForUser = appendCostCreditsForUser;

      const makeDurableEngineBillingDeps = (subsys: string) => ({
        pgPool: getPool(),
        preCheckRedis,
        pricing,
        logger: rootLogger.child({ subsys }),
        appendCostCredits: appendCostCreditsForUser,
        broadcastToUser: (uid: bigint, payload: Record<string, unknown>) =>
          ctx.bridgeBroadcastRef.current(uid, payload),
      });
      ctx.durableCursorBillingDeps = () => makeDurableEngineBillingDeps("durableCursorBilling");
      ctx.durableAntigravityBillingDeps = () =>
        makeDurableEngineBillingDeps("durableAntigravityBilling");
      ctx.settleTapeEngineBilling = async (
        userId: bigint,
        billing: DurableCodexBilling,
      ): Promise<void> => {
        if (isCursorDurableBilling(billing)) {
          return void (await settleDurableCursorBilling(
            ctx.durableCursorBillingDeps!(),
            userId,
            billing,
          ));
        }
        if (isAntigravityDurableBilling(billing)) {
          return void (await settleDurableAntigravityBilling(
            ctx.durableAntigravityBillingDeps!(),
            userId,
            billing,
          ));
        }
        await settleDurableCodexBilling(
          {
            pgPool: getPool(),
            preCheckRedis,
            pricing,
            logger: rootLogger.child({ subsys: "durableCodexBilling" }),
          },
          userId,
          billing,
        );
      };

      try {
        ctx.selfHostUuid = (await computeQueries.getSelfHost()).id;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(
          "[commercial] getSelfHost failed; multi-host routing + internal proxy disabled",
          { err: (err as Error)?.message ?? String(err) },
        );
      }

      ctx.sharedRateLimitRedis = wrapIoredis(redis);
      ctx.loadUserModelAuthz = makeLoadUserModelAuthz();
    },
  };
}
