/**
 * Bootstrap Module 2: Plugins runtime, legacy agent runtime, account-pool health/scheduler,
 * media/muse/studio/sites/goal services, slot relay, durable engine billing helpers,
 * selfHostUuid, and shared authz/rate-limit dependencies.
 */
import * as fs from "node:fs";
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
import { MASTER_USER_PREFIX } from "../../wechat/userIds.js";
import { bootstrapMediaAndGoalServices } from "../imChannelsBootstrap.js";
import type { CommercialBootstrapModule } from "../moduleRegistry.js";
import {
  bootstrapPluginsRuntime,
  createGrokRelayRouteAllocator,
} from "../runtimeSupervisorBootstrap.js";
import type { CommercialBootstrapContext } from "./context.js";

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
