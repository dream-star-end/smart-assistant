/**
 * Bootstrap Module 1: V5 startup guards, PG migrations, PG sessions authority,
 * dual-master leadership, Redis/JWT/Pricing/Hupijiao/PreCheck wiring.
 */
import { setClawhubRegistryResolver, setClientSessionsBackend } from "@openclaude/storage";
import { RUNTIME_CONFIG_INVALIDATE_PATH } from "@openclaude/protocol";
import { randomBytes } from "node:crypto";
import IORedis from "ioredis";
import {
  ConfigSyncBus,
  setConfigSyncBus,
} from "../../admin/configSyncBus.js";
import { computeInboundNonce } from "../../bridgeSecret.js";
import { configRegistry } from "../../configRegistry/index.js";
import { makeNodeHttpContainerTransport } from "../../wechat/nodeHttpContainerTransport.js";
import {
  ocGatewayIpForChannel,
  ocInternalProxyPortForChannel,
} from "../../agent-sandbox/v3supervisor.js";
import { warmupLoginDummyHash } from "../../auth/login.js";
import { installAutoDreamSelection } from "../../billing/autoDreamModels.js";
import { installLoginSubscription } from "../../billing/subscription.js";
import { installOrgLedgerPort } from "../../billing/orgLedger.js";
import { releasePreCheck, wrapIoredisForPreCheck } from "../../billing/preCheck.js";
import { createModelHintProvider, PricingCache } from "../../billing/pricing.js";
import { configureZcodeRelayKv, createIoredisZcodeRelayKv } from "../../billing/zcodeRouteContext.js";
import { getPool } from "../../db/index.js";
import { runMigrations } from "../../db/migrate.js";
import { createPgSessionsBackend, startSessionsGcSweeper } from "../../db/pgSessionsBackend.js";
import { resolveSessionsStoreAuthority } from "../../db/sessionsStoreAuthority.js";
import { configureAntigravityRouteStores } from "../../http/antigravityRouteRuntime.js";
import { setPlatformFlashFallbackKey } from "../../http/proxy/shared.js";
import { staticProviderKeysFromConfig } from "../../http/proxy/staticProviderMeta.js";
import { literatureSkillSlotProvider } from "../../literatureSkill.js";
import { rootLogger } from "../../logging/logger.js";
import { createPaymentGatewayFromConfig } from "../../payment/gateway.js";
import { createDualMasterLeadership } from "../leaderBundleBootstrap.js";
import { isSelfhostFlavor } from "../../flavor/commercialSchedulerPolicy.js";
import type { CommercialBootstrapModule } from "../moduleRegistry.js";
import { installMasterProviderOperations } from "../providerOperations.js";
import { installPgSessionsRuntimeDeps } from "../pgSessionsRuntimeDeps.js";
import {
  recordRecoveryJobTerminalFriction,
  resolveConfirmedContainerRebuildAutoResumeEnabled,
} from "../v5WorkersBootstrap.js";
import type { CommercialBootstrapContext } from "./context.js";

export function validateV5FollowerGuards(
  runtimeChannel: string,
  env: NodeJS.ProcessEnv,
): void {
  if (runtimeChannel !== "v5") return;
  const offenders: string[] = [];
  if (env.AGENT_IMAGE) offenders.push("AGENT_IMAGE");
  if (env.WECHAT_BROKER_ENABLED === "1") offenders.push("WECHAT_BROKER_ENABLED=1");
  if (offenders.length > 0) {
    throw new Error(
      `[commercial] v5 follower 禁止 legacy/渠道副作用(写共享现网),检测到危险 env=[${offenders.join(
        ",",
      )}],拒启。`,
    );
  }
  const expectBind = ocGatewayIpForChannel(); // v5 → 172.31.0.1
  const expectPort = ocInternalProxyPortForChannel(); // v5 → 18892
  const actualBind = env.INTERNAL_PROXY_BIND?.trim();
  const actualPort = Number(env.INTERNAL_PROXY_PORT?.trim());
  if (env.OC_EGRESS_SPLIT === "1") {
    const cb = env.INTERNAL_CONTROL_BIND?.trim();
    const cp = env.INTERNAL_CONTROL_PORT?.trim();
    if (!cb || !cp || !env.OC_EGRESS_SECRET) {
      throw new Error(
        "[commercial] OC_EGRESS_SPLIT=1 但 INTERNAL_CONTROL_BIND/PORT/OC_EGRESS_SECRET 未配齐,拒启。",
      );
    }
  } else if (actualBind !== expectBind || actualPort !== expectPort) {
    throw new Error(
      `[commercial] v5 内部代理 env 与 channel 期望不符:INTERNAL_PROXY_BIND=${actualBind ?? "(unset)"} (期望 ${expectBind}),INTERNAL_PROXY_PORT=${env.INTERNAL_PROXY_PORT ?? "(unset)"} (期望 ${expectPort})。容器 egress 与 listener bind 须一致,拒启。`,
    );
  }
}

export async function runAutoMigrationsIfEnabled(args: {
  controlPlaneEnabled: boolean;
  runtimeChannel: string;
  shouldAutoMigrate: () => boolean;
}): Promise<boolean> {
  const autoMigrateEffective = args.controlPlaneEnabled && args.shouldAutoMigrate();
  if (autoMigrateEffective) {
    // eslint-disable-next-line no-console
    console.log("[commercial] auto-migrate: running...");
    let r;
    try {
      r = await runMigrations({
        // eslint-disable-next-line no-console
        onApply: (v) => console.log(`[commercial] auto-migrate applied ${v}`),
      });
    } catch (err) {
      const { formatMigrationFailureForLog } = await import("../../db/migrationErrorFormat.js");
      throw new Error(`[commercial] auto-migrate failed: ${formatMigrationFailureForLog(err)}`);
    }
    // eslint-disable-next-line no-console
    console.log(
      `[commercial] auto-migrate done. applied=${r.applied.length} skipped=${r.skipped.length}`,
    );
  } else {
    // eslint-disable-next-line no-console
    console.log(
      `[commercial] auto-migrate disabled (controlPlaneEnabled=${args.controlPlaneEnabled} channel=${args.runtimeChannel})`,
    );
  }
  return autoMigrateEffective;
}

function installMasterStoragePorts(): void {
  installLoginSubscription();
  installAutoDreamSelection();
  installOrgLedgerPort();
  installPgSessionsRuntimeDeps();
  installMasterProviderOperations();
}

export function createStorageAndBillingModule(): CommercialBootstrapModule<CommercialBootstrapContext> {
  return {
    name: "storageAndBilling",
    async register(ctx) {
      const { cfg, env, runtimeChannel, flavorIdentity, trackScheduler } = ctx;
      installMasterStoragePorts();

      if (runtimeChannel === "v5") {
        const decision = await resolveSessionsStoreAuthority({ pool: getPool() });
        if (decision.store === "pg") {
          ctx.sessionsStoreGeneration = decision.generation;
          const pgSessionsBackend = createPgSessionsBackend(getPool(), {
            expectedGeneration: decision.generation,
            allowConfirmedContainerRebuildAutoResume:
              resolveConfirmedContainerRebuildAutoResumeEnabled(
                flavorIdentity,
                runtimeChannel,
                env,
              ),
            admissionRestartRecovery: {
              releaseReservation: (ref) => releasePreCheck(ctx.preCheckRedis!, ref).then(() => {}),
            },
            onGoalUsageChanged: (userId, sessionId) =>
              ctx.goalUsageRefreshRef.current(userId, sessionId),
            onAutomaticRecoveryDecision: (userId, sessionId, verdict) =>
              ctx.recoveryDecisionBroadcastRef.current(userId, sessionId, verdict),
            onRecoveryJobTerminal: (userId, sessionId, info) =>
              recordRecoveryJobTerminalFriction(userId, sessionId, info),
            onClientSessionsDeleted: (userId, sessionIds) =>
              ctx.sessionsDeletedRef.current(userId, sessionIds),
          });
          setClientSessionsBackend(pgSessionsBackend);
          ctx.systemSessionReadBackend = pgSessionsBackend;
          ctx.losslessTurnTapeStorage = pgSessionsBackend;
          ctx.dispatchAdmissionBackend = pgSessionsBackend;
          ctx.sessionsGcSweeper = trackScheduler(
            "sessionsGcSweep",
            "v5-owned",
            startSessionsGcSweeper({
              pool: getPool(),
              onGoalUsageChanged: (userId, sessionId) =>
                ctx.goalUsageRefreshRef.current(userId, sessionId),
              onStats: (s) => {
                if (s.pendingFolded || s.pendingUnreachableExpired || s.tapePartsPurged) {
                  rootLogger.info("[sessionsGcSweep] lossless 收尾 GC", {
                    pendingFolded: s.pendingFolded,
                    pendingUnreachableExpired: s.pendingUnreachableExpired,
                    tapePartsPurged: s.tapePartsPurged,
                  });
                }
                if (s.pendingFoldAnomaly) {
                  rootLogger.warn(
                    "[sessionsGcSweep] pending 折叠异常(component 坐标不符,行已保留)",
                    { pendingFoldAnomaly: s.pendingFoldAnomaly },
                  );
                }
              },
            }),
          );
          // eslint-disable-next-line no-console
          console.log(`[commercial] sessions store authority = PG (generation=${decision.generation})`);
        } else {
          // eslint-disable-next-line no-console
          console.log("[commercial] sessions store authority = SQLite(未割接 / 基建先行期)");
        }
      }

      const leadership = createDualMasterLeadership({
        env,
        runtimeChannel,
        selfhost: isSelfhostFlavor(flavorIdentity),
        unregisterMutator: ctx.unregisterMutator,
        getSeedPlatformAgentsForLeadership: () => ctx.seedPlatformAgentsForLeadership,
        getCronOriginBridge: () => ctx.cronOriginBridgeRef,
        onFatalExit: () => {
          // eslint-disable-next-line no-process-exit
          process.exit(1);
        },
      });
      ctx.ocSlot = leadership.ocSlot;
      ctx.dualMasterEnabled = leadership.dualMasterEnabled;
      ctx.leaderBundle = leadership.leaderBundle;
      ctx.deployDesiredWatch = leadership.deployDesiredWatch;
      ctx.leaderLease = leadership.leaderLease;

      const jwtSecret =
        ctx.options.jwtSecret ?? env.COMMERCIAL_JWT_SECRET ?? env.JWT_SECRET ?? "";
      if (typeof jwtSecret === "string" && jwtSecret.length === 0) {
        throw new Error(
          "[commercial] COMMERCIAL_JWT_SECRET (or JWT_SECRET) must be set when COMMERCIAL_ENABLED=1",
        );
      }
      ctx.jwtSecret = jwtSecret;

      const redis = new IORedis(cfg.REDIS_URL, {
        lazyConnect: false,
        maxRetriesPerRequest: 3,
        enableReadyCheck: true,
      });
      ctx.redis = redis;
      configureZcodeRelayKv(createIoredisZcodeRelayKv(redis));
      configureAntigravityRouteStores({ redis, pool: getPool() });

      await warmupLoginDummyHash();

      const pricing = new PricingCache();
      try {
        await pricing.load();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[commercial] pricing initial load failed:", err);
      }
      try {
        await pricing.startListener(cfg.DATABASE_URL);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("[commercial] pricing LISTEN setup failed:", err);
      }
      ctx.pricing = pricing;

      // OCV5-1155 Wave 2/3: Unified L1/L2 ConfigSyncBus (epoch + PG LISTEN/NOTIFY).
      setClawhubRegistryResolver(() => configRegistry.get<string>("clawhub_registry"));
      const configSyncBus = new ConfigSyncBus({
        target: configRegistry,
        pool: getPool(),
        connectionString: cfg.DATABASE_URL,
        validateRow: (key, value) => {
          const spec = configRegistry.getSpecBySettingKey(key);
          if (!spec) return true;
          return spec.schema.safeParse(value).success;
        },
        onError: (err, context) => {
          rootLogger.warn("config_sync_bus_error", {
            subsys: "configSyncBus",
            context,
            err: err instanceof Error ? err.message : String(err),
          });
        },
        onWarn: (message, details) => {
          rootLogger.warn(message, { subsys: "configSyncBus", ...details });
        },
      });
      setConfigSyncBus(configSyncBus);
      ctx.configSyncBus = configSyncBus;
      try {
        await configSyncBus.start();
      } catch (err) {
        rootLogger.warn("config_sync_bus_start_failed", {
          subsys: "configSyncBus",
          err: err instanceof Error ? err.message : String(err),
        });
      }

      // Wave 3 optional acceleration: best-effort fire-and-forget invalidation push to online
      // local containers whenever an L2 key changes (15s polling remains authoritative fallback).
      const invalidateTransport = makeNodeHttpContainerTransport();
      ctx.configSyncEpochUnsub = configSyncBus.onEpochAdvanced(async (ev) => {
        const l2ChangedKeys = ev.changedKeys.filter(
          (k) => configRegistry.getSpecBySettingKey(k)?.tier === "L2",
        );
        if (l2ChangedKeys.length === 0) return;
        const bridgeSecret = ctx.mailerBridgeAuthority?.bridgeSecret;
        if (!bridgeSecret) return;
        try {
          const rows = (
            await getPool().query<{ id: string; bound_ip: string; port: number }>(
              `SELECT ac.id::text AS id, host(ac.bound_ip) AS bound_ip, ac.port
                 FROM agent_containers ac
                 LEFT JOIN compute_hosts ch ON ch.id = ac.host_uuid
                WHERE ac.state = 'active'
                  AND ac.runtime_channel = $1
                  AND ac.runtime_kind = 'docker'
                  AND ac.bound_ip IS NOT NULL
                  AND ac.port IS NOT NULL
                  AND (ch.name IS NULL OR ch.name = 'self')
                LIMIT 256`,
              [runtimeChannel],
            )
          ).rows;
          if (rows.length === 0) return;
          const bodyJson = JSON.stringify({
            epoch: ev.epoch.toString(),
            changed_keys: l2ChangedKeys,
          });
          await Promise.allSettled(
            rows.map((row) =>
              invalidateTransport.post(
                { host: row.bound_ip, port: Number(row.port) },
                RUNTIME_CONFIG_INVALIDATE_PATH,
                {
                  "content-type": "application/json",
                  "x-openclaude-container-id": row.id,
                  "x-openclaude-inbound-nonce": computeInboundNonce(bridgeSecret, row.id),
                  "x-request-id": `cfg-inv-${randomBytes(6).toString("hex")}`,
                },
                bodyJson,
                1_500,
              ),
            ),
          );
        } catch {
          // Best-effort acceleration only; containers converge via 15s polling fallback.
        }
      });

      ctx.gatewayHooks.setModelHintProvider(createModelHintProvider(pricing));
      ctx.gatewayHooks.setHostStaticProviderKeys(staticProviderKeysFromConfig(cfg));
      setPlatformFlashFallbackKey(cfg.DEEPSEEK_API_KEY);
      ctx.gatewayHooks.setLiteratureSkillProvider(literatureSkillSlotProvider);

      const paymentGateway = createPaymentGatewayFromConfig({
        NODE_ENV: env.NODE_ENV,
        PAYMENT_PROVIDER: cfg.PAYMENT_PROVIDER,
        PUBLIC_BASE_URL: env.COMMERCIAL_BASE_URL,
        WECHAT_PAY_MCH_ID: cfg.WECHAT_PAY_MCH_ID,
        WECHAT_PAY_APP_ID: cfg.WECHAT_PAY_APP_ID,
        WECHAT_PAY_SERIAL_NO: cfg.WECHAT_PAY_SERIAL_NO,
        WECHAT_PAY_API_V3_KEY: cfg.WECHAT_PAY_API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PEM: cfg.WECHAT_PAY_PRIVATE_KEY_PEM,
        WECHAT_PAY_PRIVATE_KEY_PATH: cfg.WECHAT_PAY_PRIVATE_KEY_PATH,
        WECHAT_PAY_PUBLIC_KEY_ID: cfg.WECHAT_PAY_PUBLIC_KEY_ID,
        WECHAT_PAY_PUBLIC_KEY_PEM: cfg.WECHAT_PAY_PUBLIC_KEY_PEM,
        WECHAT_PAY_PUBLIC_KEY_PATH: cfg.WECHAT_PAY_PUBLIC_KEY_PATH,
        WECHAT_PAY_NOTIFY_URL: cfg.WECHAT_PAY_NOTIFY_URL,
        WECHAT_PAY_ENDPOINT: cfg.WECHAT_PAY_ENDPOINT,
        HUPIJIAO_APP_ID: cfg.HUPIJIAO_APP_ID,
        HUPIJIAO_APP_SECRET: cfg.HUPIJIAO_APP_SECRET,
        HUPIJIAO_CALLBACK_URL: cfg.HUPIJIAO_CALLBACK_URL,
        HUPIJIAO_RETURN_URL: cfg.HUPIJIAO_RETURN_URL,
        HUPIJIAO_ENDPOINT: cfg.HUPIJIAO_ENDPOINT,
      });
      ctx.paymentGateway = paymentGateway;
      ctx.wechatPay = paymentGateway.wechatPay;
      ctx.hupijiao = paymentGateway.hupijiao;
      ctx.hupijiaoConfig = paymentGateway.hupijiaoConfig;
      ctx.preCheckRedis = wrapIoredisForPreCheck(redis);
    },
    dispose(ctx) {
      try {
        ctx.gatewayHooks.setModelHintProvider(null);
      } catch {
        /* ignore: best-effort gateway provider cleanup */
      }
      try {
        ctx.gatewayHooks.setHostStaticProviderKeys(null);
      } catch {
        /* ignore: best-effort gateway provider cleanup */
      }
      try {
        setClawhubRegistryResolver(null);
      } catch {
        /* ignore */
      }
      try {
        ctx.configSyncEpochUnsub?.();
      } catch {
        /* ignore */
      }
      try {
        ctx.gatewayHooks.setLiteratureSkillProvider(null);
      } catch {
        /* ignore: best-effort gateway provider cleanup */
      }
    },
  };
}
