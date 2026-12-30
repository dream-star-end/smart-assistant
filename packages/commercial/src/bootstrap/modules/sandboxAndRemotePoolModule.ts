/**
 * Bootstrap Module 4: Mailer/bridge secret/model authority, V3 supervisor core,
 * compute pool preheat & imagePromote, Codex drift reconciler, V3 baseline server,
 * sshMux remote deps, container helpers/preview, systemActions, commissioning,
 * remoteDriverV4, and pendingDecisions runtime.
 */
import { installMasterRemotePoolPorts } from "../remotePoolBindings.js";
import { defaultRemoteCcTarget } from "@openclaude/gateway/cc5-container-runtime";
import { CodexCommissioning } from "../../account-pool/codexCommissioning.js";
import { makeAdminCommissionContainerSource } from "../../agent-sandbox/commissionContainer.js";
import { configureRemoteCcGatewayPort } from "../../account-pool/remoteBrainPool.js";
import { RemoteDriverV4CommissioningService } from "../../account-pool/remotePool/index.js";
import { getDegradedProviders } from "../../admin/providerHealthGate.js";
import { createCasMediaChunkMirrorCallbacks } from "../../agent-sandbox/artifactBlobRuntime.js";
import {
  DEFAULT_V3_CCB_BASELINE_DIR,
  makeDesktopOrDockerResolver,
  makeInboundChannelResolver,
  preheatV3Image,
  type V3SupervisorDeps,
} from "../../agent-sandbox/index.js";
import { getV3ContainerStatus, resolveCcbBaselineMounts } from "../../agent-sandbox/v3supervisor.js";
import { createPgIdentityRepo } from "../../auth/containerIdentity.js";
import { peekModelCatalogCache } from "../../billing/modelCatalogRuntime.js";
import { makeModelSwitchCostService } from "../../billing/modelSwitchCostTarget.js";
import { getBaselineServer, type BaselineServer } from "../../compute-pool/baselineServer.js";
import { getImagePromoteScheduler } from "../../compute-pool/imagePromote.js";
import { initComputePool } from "../../compute-pool/poolInit.js";
import { createRemoteHostChunkHooks } from "../../compute-pool/remoteHostChunkHooks.js";
import { isCommercialRemotePoolEnabled } from "../../configRegistry/modelAvailability.js";
import { isSystemActionsEnabled } from "../../configRegistry/workerRuntime.js";
import { getPool } from "../../db/index.js";
import { readPgChatProject } from "../../db/pgSessionsBackend.js";
import { type FlavorIdentity, isDogfoodEnv, isProdEnv } from "../../flavor/assertFlavor.js";
import { rootLogger } from "../../logging/logger.js";
import { assembleSystemActions } from "../../system-assistant/assemble.js";
import { makeSystemRuntimeStatusRead } from "../../system-assistant/runtimeStatusRead.js";
import { makePromptPrivacySupportResolver } from "../../user/promptPrivacySupport.js";
import { startCodexFanoutAndDriftReconciler } from "../imChannelsBootstrap.js";
import type { CommercialBootstrapModule } from "../moduleRegistry.js";
import { createCommercialPendingDecisionsRuntime } from "../pendingDecisionsBootstrap.js";
import {
  assembleV3SupervisorCore,
  bootstrapMailerBridgeAndAuthority,
  buildContainerHelpersAndPreview,
  createOptionalDirectContainerPreview,
  createPreviewAndLiveBrowserTickets,
  wireRemoteMuxDeps,
} from "../runtimeSupervisorBootstrap.js";
import type { CommercialBootstrapContext } from "./context.js";

export async function startV3BaselineServer(
  env: NodeJS.ProcessEnv,
): Promise<BaselineServer | undefined> {
  try {
    const baselineDir = env.OC_V3_CCB_BASELINE_DIR?.trim() || DEFAULT_V3_CCB_BASELINE_DIR;
    const baselineSrv = getBaselineServer({
      baselineDir,
      resolveCcbBaselineMounts,
      bind: "0.0.0.0",
      port: 18792,
    });
    await baselineSrv.start();
    // eslint-disable-next-line no-console
    console.log("[commercial] baseline server started", {
      bind: "0.0.0.0",
      port: 18792,
      baselineDir,
    });
    return baselineSrv;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[commercial] baseline server start failed", {
      err: (err as Error)?.message ?? String(err),
    });
    return undefined;
  }
}

export function resolveSystemActionsStateParent(args: {
  runtimeChannel: string;
  flavorIdentity: FlavorIdentity;
  hasV3Deps: boolean;
  env: NodeJS.ProcessEnv;
}): string {
  if (
    args.runtimeChannel !== "v5" ||
    (!isDogfoodEnv(args.flavorIdentity) && !isProdEnv(args.flavorIdentity)) ||
    !args.hasV3Deps
  ) {
    throw new Error("System actions require a verified V5 Docker deployment");
  }
  return (
    args.env.OC_SYSTEM_ACTIONS_STATE_PARENT?.trim() ||
    (isDogfoodEnv(args.flavorIdentity)
      ? "/var/lib/openclaude-v5-selfhost"
      : "/var/lib/openclaude-v5")
  );
}

function bindRemotePoolPorts(hooks: CommercialBootstrapContext["gatewayHooks"]): void {
  installMasterRemotePoolPorts();
  configureRemoteCcGatewayPort({
    assertRemoteCcInteractiveRunner: hooks.assertRemoteCcInteractiveRunner,
    loadBoxBridgeMod: hooks.loadBoxBridgeMod,
    defaultRemoteCcTarget,
  });
}

export function createSandboxAndRemotePoolModule(args: {
  maybeStartV3BaselineServer: (
    v3Deps: V3SupervisorDeps | undefined,
    selfHostUuid: string | undefined,
  ) => Promise<BaselineServer | undefined>;
}): CommercialBootstrapModule<CommercialBootstrapContext> {
  return {
    name: "sandboxAndRemotePool",
    async register(ctx) {
      const { env, cfg, runtimeChannel, controlPlaneEnabled, flavorIdentity, trackScheduler } = ctx;

      bindRemotePoolPorts(ctx.gatewayHooks);

      const authority = await bootstrapMailerBridgeAndAuthority({ env });
      ctx.mailerBridgeAuthority = authority;
      ctx.artifactBlobStore = authority.artifactBlobStore;
      ctx.modelAuthoritySigner = authority.modelAuthoritySigner;
      ctx.modelCatalogCache = authority.modelCatalogCache;

      if (cfg.OC_RUNTIME_IMAGE) {
        const assembled = assembleV3SupervisorCore({
          env,
          cfg,
          flavorIdentity,
          bridgeSecret: authority.bridgeSecret,
          modelAuthoritySigner: authority.modelAuthoritySigner,
          modelAuthorityProvisionRequired: authority.modelAuthorityProvisionRequired,
          modelCatalogCache: authority.modelCatalogCache,
          preCheckRedis: ctx.preCheckRedis!,
          loadUserModelAuthz: ctx.loadUserModelAuthz!,
          selfHostUuid: ctx.selfHostUuid,
          sessionsDeletedRef: ctx.sessionsDeletedRef,
        });
        const v3Docker = assembled.v3Docker;
        ctx.v3Deps = assembled.v3Deps;
        ctx.cc5Runtime = assembled.cc5Runtime;
        ctx.legacyRetirementGate = assembled.legacyRetirementGate;
        ctx.cc5RuntimeRef.current = assembled.cc5Runtime;

        if (ctx.dualMasterEnabled && controlPlaneEnabled) {
          const preheatOn = env.OC_PREHEAT_DISABLED !== "1";
          const distributeOn = env.OC_IMAGE_DISTRIBUTE_DISABLED !== "1";
          if (preheatOn || distributeOn) {
            throw new Error(
              "[commercial] v5 双 master:compute-pool 三件套(preheat/initComputePool/imagePromote)未纳入 " +
                "LeaderBundle,eager 跑会在两 slot 双写 v3 compute_hosts 且违反 shared 单跑不变量。须在 v5 " +
                "drop-in 显式关闭:OC_PREHEAT_DISABLED=1 且 OC_IMAGE_DISTRIBUTE_DISABLED=1(v3 已下线、v5 镜像本机常驻)。拒起。",
            );
          }
        }

        if (controlPlaneEnabled && env.OC_PREHEAT_DISABLED !== "1") {
          void preheatV3Image(v3Docker, cfg.OC_RUNTIME_IMAGE, {
            info: (m, meta) => {
              // eslint-disable-next-line no-console
              console.log(m, meta ?? {});
            },
            warn: (m, meta) => {
              // eslint-disable-next-line no-console
              console.warn(m, meta ?? {});
            },
          }).catch((err: unknown) => {
            // eslint-disable-next-line no-console
            console.warn("[commercial] v3 preheat unexpectedly threw", {
              error: (err as Error)?.message ?? String(err),
            });
          });

          if (env.OC_IMAGE_DISTRIBUTE_DISABLED !== "1") {
            trackScheduler("imagePromote", "shared", true);
            void initComputePool({ imageTag: cfg.OC_RUNTIME_IMAGE })
              .then((r) => {
                // eslint-disable-next-line no-console
                console.log("[commercial] compute pool init done", {
                  desiredImageId: r.desiredImageId,
                  selfSynced: r.selfSynced,
                  backfillHosts: r.backfillHosts,
                  backfillSucceeded: r.backfillSucceeded,
                  backfillSkipped: r.backfillSkipped,
                  backfillTimedOut: r.backfillTimedOut,
                  promoteRan: r.promoteRan,
                });
                trackScheduler(
                  "imagePromote",
                  "shared",
                  getImagePromoteScheduler({ imageTag: cfg.OC_RUNTIME_IMAGE }),
                ).start();
              })
              .catch((err: unknown) => {
                // eslint-disable-next-line no-console
                console.warn("[commercial] compute pool init unexpectedly threw", {
                  error: (err as Error)?.message ?? String(err),
                });
              });
          }
        }
      } else {
        // eslint-disable-next-line no-console
        console.log("[commercial] v3 supervisor disabled; missing env: OC_RUNTIME_IMAGE");
      }

      ctx.codexDriftReconciler = startCodexFanoutAndDriftReconciler({
        env,
        controlPlaneEnabled,
        runtimeChannel,
        v3Deps: ctx.v3Deps,
        triggerCodexDisableFanoutRef: ctx.triggerCodexDisableFanoutRef,
        trackScheduler,
      });

      ctx.baselineSrv = await args.maybeStartV3BaselineServer(ctx.v3Deps, ctx.selfHostUuid);

      wireRemoteMuxDeps();

      const containerPreviewBaseUrl = env.COMMERCIAL_BASE_URL?.trim();
      ctx.containerPreviewBaseUrl = containerPreviewBaseUrl;
      const previewTickets = createPreviewAndLiveBrowserTickets({
        runtimeChannel,
        modelAuthoritySigner: ctx.modelAuthoritySigner,
        v3Deps: ctx.v3Deps,
        baseUrl: containerPreviewBaseUrl,
      });
      ctx.previewTickets = previewTickets;

      const containerHelpers = buildContainerHelpersAndPreview({
        env,
        runtimeChannel,
        v3Deps: ctx.v3Deps,
        agentRuntimeDocker: ctx.agentRuntime?.docker,
        bridgeSecret: authority.bridgeSecret,
        loadUserModelAuthz: ctx.loadUserModelAuthz!,
        dispatchAdmissionBackend: ctx.dispatchAdmissionBackend,
        modelAuthoritySigner: ctx.modelAuthoritySigner,
        gatewayPort: ctx.options.gatewayPort,
        containerPreviewTickets: previewTickets.containerPreviewTickets,
        containerPreviewBaseUrl,
      });
      ctx.containerHelpers = containerHelpers;
      ctx.ensureContainerReady = containerHelpers.ensureContainerEndpointReady;
      ctx.mediaAndGoal!.museDeliveryRefs.resolveMedia = containerHelpers.userMediaResolver;
      ctx.knowledgePlanetMediaResolverRef.current = containerHelpers.userMediaResolver;
      ctx.mediaAndGoal!.museDeliveryRefs.pushRemote = containerHelpers.pushRemoteHostUpload;

      ctx.chunkHooks = createRemoteHostChunkHooks(
        createCasMediaChunkMirrorCallbacks(() => ctx.artifactBlobStore),
      );
      const dockerEnsureRunning = makeInboundChannelResolver(containerHelpers.sharedEnsureRunning);
      ctx.dockerEnsureRunning = dockerEnsureRunning;
      ctx.resolveContainerEndpoint =
        ctx.options.resolveContainerEndpoint ??
        makeDesktopOrDockerResolver(containerHelpers.sharedEnsureRunning);
      ctx.directContainerPreview = createOptionalDirectContainerPreview({
        env,
        holdLocalGeneration: !!ctx.v3Deps?.imageHandoff,
        containerPreviewTickets: previewTickets.containerPreviewTickets,
        modelAuthoritySigner: ctx.modelAuthoritySigner,
        containerPreviewBaseUrl,
        dockerEnsureRunning,
        gatewayPort: ctx.options.gatewayPort,
      });

      const resolvePromptPrivacySupport = makePromptPrivacySupportResolver({
        inspect: async (userId) => (ctx.v3Deps ? getV3ContainerStatus(ctx.v3Deps, userId) : null),
        validatedReleasePath: ctx.v3Deps?.runtimeTuple?.releaseResolvedPath,
      });
      ctx.resolvePromptPrivacySupport = resolvePromptPrivacySupport;
      ctx.modelSwitchCost = makeModelSwitchCostService(
        { pool: getPool(), pricing: ctx.pricing!, secret: ctx.jwtSecret! },
        ctx.loadUserModelAuthz!,
      );

      const systemActionsEnabled = isSystemActionsEnabled(env);
      if (systemActionsEnabled) {
        const stateParent = resolveSystemActionsStateParent({
          runtimeChannel,
          flavorIdentity,
          hasV3Deps: Boolean(ctx.v3Deps),
          env,
        });
        ctx.systemActions = assembleSystemActions({
          flowHub: ctx.mediaAndGoal?.flowHub,
          // The signed V4 commissioner is assembled just below, before serving requests.
          remoteDriverV4: () => ctx.remoteDriverV4,
          stateParent,
          jwtSecret: ctx.jwtSecret!,
          firstPartyOrigin: env.COMMERCIAL_BASE_URL ?? "",
          runner: getPool(),
          identityRepo: createPgIdentityRepo(),
          privacySupported: async (userId) =>
            (await resolvePromptPrivacySupport(userId)).state === "ready",
          modelReads: {
            catalog: peekModelCatalogCache() ?? undefined,
            loadUserModelAuthz: ctx.loadUserModelAuthz!,
            getDegradedProviders,
          },
          stateReads: {
            sessions: ctx.systemSessionReadBackend,
            readProject: (uid, id) => readPgChatProject(getPool(), uid, id),
            readRuntimeStatus: makeSystemRuntimeStatusRead(ctx.v3Deps),
          },
          pluginRuntime: ctx.pluginsRuntime?.pluginFacade,
          isSelfhost: isDogfoodEnv(flavorIdentity),
          onSessionsDeleted: (owner, ids) => ctx.sessionsDeletedRef.current(owner, ids),
        });
      }

      const authorityReady =
        runtimeChannel === "v5" &&
        ctx.modelAuthoritySigner &&
        authority.modelAuthorityProvisionRequired &&
        ctx.modelCatalogCache &&
        ctx.v3Deps;
      ctx.codexCommissioning = authorityReady && isDogfoodEnv(flavorIdentity)
        ? new CodexCommissioning({
            pool: getPool(),
            preCheckRedis: ctx.preCheckRedis!,
            catalog: ctx.modelCatalogCache!,
            keyring: () => ctx.modelAuthoritySigner!.publicKeyring(),
            signer: ctx.modelAuthoritySigner!,
            loadUserModelAuthz: ctx.loadUserModelAuthz!,
            log: rootLogger.child({ subsys: "codexCommissioning" }),
            containerSource: makeAdminCommissionContainerSource(ctx.v3Deps!, 3),
            legacyRetirementGate: ctx.legacyRetirementGate,
          })
        : undefined;
      const commercialV4 = isProdEnv(flavorIdentity) && !!ctx.cc5Runtime && isCommercialRemotePoolEnabled(1);
      const v4ExecutorDeps = authorityReady && (isDogfoodEnv(flavorIdentity) || commercialV4)
        ? {
            pool: getPool(),
            preCheckRedis: ctx.preCheckRedis!,
            catalog: ctx.modelCatalogCache!,
            keyring: () => ctx.modelAuthoritySigner!.publicKeyring(),
            signer: ctx.modelAuthoritySigner!,
            loadUserModelAuthz: ctx.loadUserModelAuthz!,
            log: rootLogger.child({ subsys: "remoteDriverV4" }),
            containerSource: makeAdminCommissionContainerSource(ctx.v3Deps!, commercialV4 ? 1 : 3),
          }
        : undefined;
      ctx.v4ExecutorDeps = v4ExecutorDeps;
      ctx.remoteDriverV4 = v4ExecutorDeps
        ? new RemoteDriverV4CommissioningService({
            executorDeps: v4ExecutorDeps,
            legacyRetirementGate: ctx.legacyRetirementGate,
          })
        : undefined;

      ctx.pendingDecisionsRuntime = createCommercialPendingDecisionsRuntime({
        pool: getPool(),
        v3Supervisor: ctx.v3Deps,
        bridgeSecret: authority.bridgeSecret,
        onControlAdmitted: (uid) =>
          ctx.cronOriginBridgeRef?.drainControlsForUser?.(uid) ?? Promise.resolve(),
        pushToWechat: (item) =>
          ctx.wechatBrokerRef.current?.pushPendingDecision(item) ?? Promise.resolve(),
        pushToQq: (item) =>
          ctx.qqBotServiceRef.current?.pushPendingDecision(item) ?? Promise.resolve(),
      });
    },
  };
}
