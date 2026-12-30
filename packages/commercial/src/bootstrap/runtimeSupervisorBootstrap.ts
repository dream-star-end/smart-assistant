/** V3 supervisor, Grok relay allocator, and sshMux/media/preheat bootstrap (OCV5-830). */
import Docker from "dockerode";
import { getChatProjectBindBySessionId } from "@openclaude/storage";
import {
  MAX_DELEGATE_GROK_LEASES_PER_CONTAINER,
  createGrokRouteContextForModel,
  expireSettledGrokRouteLeases,
  hasActiveOfficialOAuthAccountInGroup,
  listActiveGrokRouteLeases,
  listEnabledGroupsForModel,
} from "../account-pool/groups.js";
import {
  attachCatalogRebuildBindingsSync,
  syncLogicalModelPoolBindingsFromCatalog,
} from "../account-pool/remotePool/logicalModelBindingsSync.js";
import {
  bootstrapLegacyRetirementGate,
  type LegacyTrackRetirementGate,
} from "../account-pool/remotePool/legacyRetirementRuntime.js";
import {
  AccountPoolBusyError,
  AccountPoolUnavailableError,
  type AccountScheduler,
} from "../account-pool/scheduler.js";
import type { LocalCasArtifactBlobStore } from "../agent-sandbox/artifactBlobStore.js";
import { createMasterCc5Runtime } from "../agent-sandbox/cc5Runtime.js";
import {
  makeDraftPreparation,
  makePreparationReady,
  type DraftPreparationHint,
} from "../agent-sandbox/draftPreparation.js";
import {
  DEFAULT_PLATFORM_ROOT,
  DEFAULT_RUNTIME_RELEASES_ROOT,
  createSyntheticEvalOverlayRuntime,
  makePrewarmContainer,
  makeUidSingleflight,
  makeV3EnsureRunning,
  readSyntheticEvalReleaseSourceCommit,
  resolvePlatformBundleMount,
  resolveRuntimeReleaseMount,
  type V3RuntimeTuple,
  type V3SupervisorDeps,
} from "../agent-sandbox/index.js";
import { V3_CONTAINER_PORT } from "../agent-sandbox/v3supervisor.js";
import { makeImageHandoff } from "../agent-sandbox/v3ImageHandoff.js";
import { makeWorkspacePreparation } from "../agent-sandbox/workspacePreparation.js";
import { checkCommercialAccountActiveDb } from "../auth/activeCommercialUser.js";
import { scopeFromAuthz, type makeLoadUserModelAuthz } from "../auth/userModelAuthz.js";
import { isCommercialRemotePoolEnabled } from "../configRegistry/modelAvailability.js";
import { isModelAvailable } from "../billing/modelAvailability.js";
import { PLATFORM_AUX_MODEL_IDS, type ModelCatalogCache } from "../billing/modelCatalog.js";
import { peekModelCatalogCache } from "../billing/modelCatalogRuntime.js";
import type { PreCheckRedis } from "../billing/preCheck.js";
import { createRemoteNativeTurnFinance } from "../billing/remoteNativeTurnBilling.js";
import {
  deleteRemoteCodexAuthViaServiceableHost,
  putRemoteCodexAuthViaServiceableHost,
} from "../compute-pool/codexContainerFiles.js";
import { createContainerService } from "../compute-pool/containerService.js";
import {
  deleteFile as nodeAgentDeleteFile,
  hostRowToTarget,
  putFile as nodeAgentPutFile,
  startSshControlMaster,
  stopSshControlMaster,
} from "../compute-pool/nodeAgentClient.js";
import * as computeQueries from "../compute-pool/queries.js";
import type { CommercialConfig } from "../config.js";
import { getPool } from "../db/index.js";
import type { DispatchAdmissionBackend } from "../db/pgSessionsBackend.js";
import { tx } from "../db/queries.js";
import { isContainerStopFenced } from "../dispatch/containerStopFence.js";
import { makeEnginePreheatClient } from "../dispatch/enginePreheatClient.js";
import {
  makeDraftEnginePreparation,
  makeEnginePreheatPreparation,
} from "../dispatch/enginePreheatPreparation.js";
import type { assertFlavorIdentity } from "../flavor/assertFlavor.js";
import { HttpError } from "../http/util.js";
import { rootLogger } from "../logging/logger.js";
import { isInMaintenance } from "../middleware/maintenanceMode.js";
import { recordProductFrictionEvent } from "../productFriction/events.js";
import { RemoteHostError } from "../remoteHosts/service.js";
import { setRemoteMuxDeps } from "../remoteHosts/sshMux.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { makeNodeHttpContainerTransport } from "../wechat/nodeHttpContainerTransport.js";
import type { AuthoritySigner } from "../ws/authoritySigner.js";
import type { ContainerPreviewTicketStore } from "../ws/containerPreviewTickets.js";
import type { ResolveContainerEndpoint } from "../ws/userChatBridge.js";
import {
  createCasAwareRemoteHostUploadPusher,
  createCasAwareRemoteMediaPuller,
  createCasAwareUserMediaResolver,
  getActiveMasterArtifactBlobStore,
} from "./casMediaRuntimeBootstrap.js";
import {
  hydrateDurableRetiringContainers,
  logCcbBaselineStatus,
  resolveCcbBaselineReadinessForTuple,
} from "./ccbBaselineBootstrap.js";

export {
  createCasAwareRemoteHostUploadPusher,
  createCasAwareRemoteMediaPuller,
  createCasAwareUserMediaResolver,
  getActiveMasterArtifactBlobStore,
  hydrateDurableRetiringContainers,
};
export { bootstrapMailerBridgeAndAuthority } from "./mailerAuthorityBootstrap.js";
export { bootstrapPluginsRuntime } from "./pluginsRuntimeBootstrap.js";
export {
  claimUnavailableLiveBrowserUpgrade,
  createOptionalContainerPreviewBridge,
  createOptionalDirectContainerPreview,
  createPreviewAndLiveBrowserTickets,
} from "./previewBridgesBootstrap.js";

export function createGrokRelayRouteAllocator(scheduler: AccountScheduler) {
  return async ({
    containerId,
    userId,
    modelId,
    sessionId,
    origin,
  }: {
    containerId: number;
    userId: bigint;
    modelId: string;
    sessionId?: string;
    origin?: "bridge" | "delegate";
  }) => {
    if (!isModelAvailable(modelId)) {
      return { kind: "unavailable" as const, reason: "model temporarily unavailable" };
    }
    await expireSettledGrokRouteLeases();
    for (const lease of await listActiveGrokRouteLeases()) {
      scheduler.restoreCodexSlot(lease.accountId, lease.slotId);
    }
    const groups = await listEnabledGroupsForModel({ modelId, provider: "grok" });
    let busy: AccountPoolBusyError | null = null;
    for (const group of groups) {
      let picked;
      try {
        picked = await scheduler.pick({
          mode: "agent",
          provider: "grok",
          groupId: group.id,
          sessionId: sessionId ?? `container:${containerId}`,
          userId,
        });
      } catch (err) {
        if (err instanceof AccountPoolBusyError) {
          busy = err;
          continue;
        }
        if (err instanceof AccountPoolUnavailableError) continue;
        throw err;
      }
      picked.token.fill(0);
      picked.refresh?.fill(0);
      let route;
      try {
        route = await tx((client) =>
          createGrokRouteContextForModel({
            containerId,
            userId,
            modelId,
            accountId: picked.account_id,
            slotId: picked.slotId,
            groupId: group.id,
            runner: client,
            maxConcurrent: scheduler.maxConcurrent,
            kind: origin ?? "bridge",
            ...(origin === "delegate"
              ? { maxDelegatePerContainer: MAX_DELEGATE_GROK_LEASES_PER_CONTAINER }
              : {}),
          }),
        );
      } catch (err) {
        scheduler.releaseCodexSlot(picked.account_id, picked.slotId);
        throw err;
      }
      if (!route) {
        scheduler.releaseCodexSlot(picked.account_id, picked.slotId);
        continue;
      }
      return {
        kind: "api_relay" as const,
        engine: "grok" as const,
        token: route.token,
        baseUrl: `http://127.0.0.1:${V3_CONTAINER_PORT}/internal/v5/grok-relay/route/${route.token}/v1`,
        modelProvider: "grok",
        providerName: "xAI Grok subscription",
        wireApi: "chat" as const,
        preferredAuthMethod: "apikey" as const,
        disableResponseStorage: true,
        groupId: route.group.id.toString(),
        credentialId: route.accountId.toString(),
        accountId: route.accountId.toString(),
        slotId: picked.slotId,
      };
    }
    if (busy) throw busy;
    return { kind: "unavailable" as const, reason: "no usable Grok subscription account" };
  };
}

function resolveContainerServiceBrokerOpts<T>(
  isSelfhostV5: boolean,
  brokerFrameLinkOpener: T | undefined,
): { readonly brokerFrameLinkOpener: T } | undefined {
  return isSelfhostV5 && brokerFrameLinkOpener ? { brokerFrameLinkOpener } : undefined;
}

export function assembleV3SupervisorCore(deps: {
  env: NodeJS.ProcessEnv;
  cfg: CommercialConfig;
  flavorIdentity: ReturnType<typeof assertFlavorIdentity>;
  bridgeSecret: string | undefined;
  modelAuthoritySigner: AuthoritySigner | undefined;
  modelAuthorityProvisionRequired: boolean;
  modelCatalogCache: ModelCatalogCache | undefined;
  preCheckRedis: PreCheckRedis;
  loadUserModelAuthz: ReturnType<typeof makeLoadUserModelAuthz>;
  selfHostUuid: string | undefined;
  sessionsDeletedRef: { current: (userId: string, sessionIds: readonly string[]) => void };
  brokerFrameLinkOpener?: Parameters<typeof createContainerService>[1] extends {
    readonly brokerFrameLinkOpener?: infer T;
  }
    ? T
    : never;
}): {
  v3Docker: Docker;
  v3Deps: V3SupervisorDeps;
  cc5Runtime: ReturnType<typeof createMasterCc5Runtime>;
  legacyRetirementGate: LegacyTrackRetirementGate;
} {
  const v3Docker = deps.cfg.AGENT_DOCKER_SOCKET
    ? new Docker({ socketPath: deps.cfg.AGENT_DOCKER_SOCKET })
    : new Docker();

  let runtimeTuple: V3RuntimeTuple | undefined;
  if (deps.cfg.OC_RUNTIME_IMAGE_ID || deps.cfg.OC_PLATFORM_BUNDLE || deps.cfg.OC_RUNTIME_RELEASE) {
    const platformRoot = deps.cfg.OC_PLATFORM_ROOT ?? DEFAULT_PLATFORM_ROOT;
    const releasesRoot = deps.cfg.OC_RUNTIME_RELEASES_ROOT ?? DEFAULT_RUNTIME_RELEASES_ROOT;
    const t: V3RuntimeTuple = {
      imageId: deps.cfg.OC_RUNTIME_IMAGE_ID,
      bundlePath: deps.cfg.OC_PLATFORM_BUNDLE,
      releasePath: deps.cfg.OC_RUNTIME_RELEASE,
      platformRoot,
      releasesRoot,
    };
    if (deps.cfg.OC_PLATFORM_BUNDLE) {
      try {
        const resolved = resolvePlatformBundleMount(deps.cfg.OC_PLATFORM_BUNDLE, {
          ancestorRoot: platformRoot,
          platformRoot,
        });
        t.bundleResolvedPath = resolved.resolvedPath;
        t.bundleRev = resolved.bundleRev;
        t.bootHash = resolved.bootHash;
        // eslint-disable-next-line no-console
        console.log("[commercial] v5 platform bundle validated", {
          bundlePath: deps.cfg.OC_PLATFORM_BUNDLE,
          bundleRev: resolved.bundleRev,
          bootHash: resolved.bootHash,
        });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(
          "[commercial] v5 platform bundle validation FAILED — provision will fail-closed (or skip with OC_PLATFORM_BUNDLE_OPTIONAL=1)",
          { bundlePath: deps.cfg.OC_PLATFORM_BUNDLE, error: (err as Error).message },
        );
      }
    }
    if (deps.cfg.OC_RUNTIME_RELEASE) {
      try {
        t.releaseResolvedPath = resolveRuntimeReleaseMount(deps.cfg.OC_RUNTIME_RELEASE, releasesRoot);
        // eslint-disable-next-line no-console
        console.log("[commercial] v5 runtime release validated", {
          releasePath: deps.cfg.OC_RUNTIME_RELEASE,
          resolved: t.releaseResolvedPath,
        });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(
          "[commercial] v5 runtime release validation FAILED — provision will fail-closed",
          { releasePath: deps.cfg.OC_RUNTIME_RELEASE, error: (err as Error).message },
        );
      }
    }
    runtimeTuple = t;
  }

  const { baselineDir, resolved, optionalFlagOn } = resolveCcbBaselineReadinessForTuple(
    deps.env,
    runtimeTuple,
  );

  const isSelfhostV5 =
    getRuntimeChannel() === "v5" &&
    deps.flavorIdentity.status === "ok" &&
    deps.flavorIdentity.flavor === "selfhost";

  if (isSelfhostV5 && deps.modelCatalogCache) {
    const catalogCache = deps.modelCatalogCache;
    void syncLogicalModelPoolBindingsFromCatalog(
      getPool(),
      async () => (await catalogCache.assertFresh()).entries,
      { overwriteAdminOverrides: false },
    )
      .then((stats) => {
        rootLogger.info("[commercial] selfhost logical model pool bindings synced", {
          synced: stats.synced,
          enabled: stats.enabled,
          disabled: stats.disabled,
          skipped: stats.skipped,
        });
      })
      .catch((err: unknown) => {
        rootLogger.warn(
          "[commercial] selfhost logical model pool bindings startup sync failed (fail-open)",
          { error: err instanceof Error ? err.message : String(err) },
        );
      });

    attachCatalogRebuildBindingsSync({
      catalogCache,
      sync: async (entries) => {
        const stats = await syncLogicalModelPoolBindingsFromCatalog(getPool(), entries, {
          overwriteAdminOverrides: false,
        });
        rootLogger.info("[commercial] selfhost logical model pool bindings synced on catalog rebuild", {
          synced: stats.synced,
          enabled: stats.enabled,
          disabled: stats.disabled,
          skipped: stats.skipped,
        });
      },
      onError: (err) => {
        rootLogger.warn(
          "[commercial] selfhost logical model pool bindings catalog-rebuild sync failed (fail-open)",
          { error: err instanceof Error ? err.message : String(err) },
        );
      },
    });
  }

  const legacyRetirementGate = bootstrapLegacyRetirementGate({
    queryable: getPool(),
    rawFlag: deps.env.OC_LEGACY_REMOTE_TRACKS_RETIRED,
    defaultMode: isSelfhostV5 ? "auto" : "force_off",
    log: rootLogger,
  });
  const commercialV4 =
    getRuntimeChannel() === "v5" && deps.flavorIdentity.status === "ok" &&
    deps.flavorIdentity.flavor === "commercial" &&
    (deps.env.OC_SLOT === "A" || deps.env.OC_SLOT === "B") &&
    isCommercialRemotePoolEnabled();
  const cc5Runtime = createMasterCc5Runtime({
    selfhost: isSelfhostV5,
    commercialAccess: commercialV4 && deps.modelCatalogCache
      ? async (uid, model) => {
          if (!await checkCommercialAccountActiveDb(String(uid))) return false;
          const snapshot = await deps.modelCatalogCache!.assertFresh();
          const id = BigInt(uid);
          const authz = await deps.loadUserModelAuthz(id, snapshot.securityEpoch);
          const scope = scopeFromAuthz(id, authz);
          // Creating a socket mount is not a model grant. Check the exact
          // canonical again on each dispatch, including warm and preheat paths.
          if (model === undefined) {
            return scope.role === "admin" ||
              snapshot.listForUser(scope).some(row => row.placement === "remote_pool");
          }
          const entry = snapshot.resolve(model);
          return entry?.placement === "remote_pool" && entry.canonicalModel === model &&
            snapshot.canUseModel(scope, model);
        }
      : undefined,
    authorityReady: Boolean(deps.modelAuthoritySigner) && deps.modelAuthorityProvisionRequired,
    env: deps.env,
    egressSecret: deps.cfg.OC_EGRESS_SECRET,
    legacyRetirementGate,
    ...(deps.modelAuthoritySigner && deps.modelCatalogCache
      ? {
          financeFactory: (_binding, lane) =>
            createRemoteNativeTurnFinance({
              pool: getPool(),
              preCheckRedis: deps.preCheckRedis,
              catalog: deps.modelCatalogCache!,
              keyring: () => deps.modelAuthoritySigner!.publicKeyring(),
              loadUserModelAuthz: deps.loadUserModelAuthz,
              log: rootLogger.child({ subsys: "remoteNativeBilling" }),
              upstreamModel: lane.upstreamModel,
              legacyRetirementGate,
            }),
        }
      : {}),
  });
  if (cc5Runtime) {
    deps.sessionsDeletedRef.current = (userId, sessionIds) => {
      const uid = /^c:(\d+)$/.exec(userId)?.[1];
      if (!uid) return;
      for (const id of sessionIds) {
        cc5Runtime.releaseChat(Number(uid), id).catch((error: unknown) =>
          rootLogger.warn("[selfhost] remote lane release on delete failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    };
  }

  const flowPoolUid = deps.cfg.OC_FLOW_POOL_UID ?? (isSelfhostV5 ? 3 : undefined);

  const v3Deps: V3SupervisorDeps = {
    ...(isSelfhostV5 ? {
      protectLocalAdminChat: true,
      protectLocalVolumes: true,
      localTurnRollout: deps.env.OC_SELFHOST_TURN_ROLLOUT !== "0",
      enableImageHandoff: deps.env.OC_SELFHOST_IMAGE_HANDOFF !== "0",
    } : {}),
    ...(flowPoolUid !== undefined ? { flowPoolUid } : {}),
    ...(cc5Runtime ? { cc5: cc5Runtime } : {}),
    docker: v3Docker,
    pool: getPool(),
    image: deps.cfg.OC_RUNTIME_IMAGE!,
    bridgeSecret: deps.bridgeSecret,
    ...(deps.modelAuthoritySigner
      ? {
          modelAuthority: {
            keyringEnvAssignment: () => deps.modelAuthoritySigner!.publicKeyringEnvAssignment(),
            required: deps.modelAuthorityProvisionRequired,
            auxModels: PLATFORM_AUX_MODEL_IDS,
          },
        }
      : {}),
    ...(runtimeTuple ? { runtimeTuple } : {}),
    ...(getRuntimeChannel() === "v5"
      ? {
          syntheticEvalOverlay: createSyntheticEvalOverlayRuntime({
            expectedBaseCommit: readSyntheticEvalReleaseSourceCommit(
              runtimeTuple?.releaseResolvedPath ? process.cwd() : undefined,
            ),
          }),
        }
      : {}),
    ...(deps.selfHostUuid
      ? {
          containerService: createContainerService(
            v3Docker,
            resolveContainerServiceBrokerOpts(isSelfhostV5, deps.brokerFrameLinkOpener),
          ),
          selfHostId: deps.selfHostUuid,
          putRemoteCodexAuth: putRemoteCodexAuthViaServiceableHost,
          deleteRemoteCodexAuth: deleteRemoteCodexAuthViaServiceableHost,
        }
      : {}),
  };

  // eslint-disable-next-line no-console
  console.log("[commercial] v3 supervisor wired", {
    image: deps.cfg.OC_RUNTIME_IMAGE,
    multiHost: Boolean(deps.selfHostUuid),
    selfHostId: deps.selfHostUuid ?? null,
  });

  logCcbBaselineStatus(baselineDir, resolved, optionalFlagOn);
  void hydrateDurableRetiringContainers(v3Deps.pool);

  return { v3Docker, v3Deps, cc5Runtime, legacyRetirementGate };
}

export function wireRemoteMuxDeps(): void {
  setRemoteMuxDeps({
    async resolvePlacement(userId, hostId) {
      const uidInt = Number.parseInt(userId, 10);
      if (!Number.isFinite(uidInt) || uidInt <= 0 || String(uidInt) !== userId) {
        throw new RemoteHostError(
          "INTERNAL",
          `resolvePlacement: userId not positive integer: ${userId}`,
        );
      }
      const sticky = await computeQueries.findUserStickyHost(uidInt);
      if (!sticky) {
        throw new RemoteHostError(
          "INTERNAL",
          `NO_CONTAINER: user ${userId} has no active container (hostId=${hostId})`,
        );
      }
      const hostRow = await computeQueries.getHostById(sticky.hostUuid);
      if (!hostRow) {
        throw new RemoteHostError(
          "INTERNAL",
          `compute_host ${sticky.hostUuid} not found (userId=${userId} hostId=${hostId})`,
        );
      }
      rootLogger.debug("sshMux resolvePlacement", {
        subsys: "remote-ssh",
        userId,
        hostId,
        resolvedHostUuid: hostRow.id,
        resolvedName: hostRow.name,
      });
      if (hostRow.name === "self") return { kind: "self" };
      if (hostRow.status === "revoked") {
        throw new RemoteHostError(
          "INTERNAL",
          `compute_host ${sticky.hostUuid} revoked (userId=${userId} hostId=${hostId})`,
        );
      }
      const target = hostRowToTarget(hostRow);
      target.requireFingerprint = true;
      return { kind: "remote", target };
    },
    startSshControlMaster,
    stopSshControlMaster,
    putRemoteFile: nodeAgentPutFile,
    deleteRemoteFile: nodeAgentDeleteFile,
  });
  // eslint-disable-next-line no-console
  console.log("[commercial] sshMux remote deps wired");
}

export function buildContainerHelpersAndPreview(deps: {
  env: NodeJS.ProcessEnv;
  runtimeChannel: string;
  v3Deps: V3SupervisorDeps | undefined;
  agentRuntimeDocker: Docker | undefined;
  artifactBlobStore?: LocalCasArtifactBlobStore;
  bridgeSecret: string | undefined;
  loadUserModelAuthz: ReturnType<typeof makeLoadUserModelAuthz>;
  dispatchAdmissionBackend: DispatchAdmissionBackend | undefined;
  modelAuthoritySigner: AuthoritySigner | undefined;
  gatewayPort: number | undefined;
  containerPreviewTickets: ContainerPreviewTicketStore | undefined;
  containerPreviewBaseUrl: string | undefined;
}) {
  const clearResolvedEndpointSecret = (
    endpoint: Awaited<ReturnType<ResolveContainerEndpoint>>,
  ): void => {
    try {
      endpoint.tunnel?.nodeAgent.psk?.fill(0);
    } catch {
      /* best-effort secret cleanup */
    }
  };
  const cloneResolvedEndpoint = (
    endpoint: Awaited<ReturnType<ResolveContainerEndpoint>>,
  ): Awaited<ReturnType<ResolveContainerEndpoint>> => ({
    ...endpoint,
    ...(endpoint.tunnel
      ? {
          tunnel: {
            ...endpoint.tunnel,
            nodeAgent: {
              ...endpoint.tunnel.nodeAgent,
              psk: endpoint.tunnel.nodeAgent.psk
                ? Buffer.from(endpoint.tunnel.nodeAgent.psk)
                : null,
            },
          },
        }
      : {}),
  });
  const sharedEnsureRunning: ResolveContainerEndpoint | undefined = deps.v3Deps
    ? makeUidSingleflight(makeV3EnsureRunning(deps.v3Deps), {
        cloneResult: cloneResolvedEndpoint,
        disposeSharedResult: clearResolvedEndpointSecret,
      })
    : undefined;

  const ensureContainerEndpointReady: ((uid: bigint) => Promise<void>) | undefined =
    sharedEnsureRunning
      ? async (uid) => {
          const endpoint = await sharedEnsureRunning(uid);
          clearResolvedEndpointSecret(endpoint);
        }
      : undefined;

  if (deps.v3Deps?.localTurnRollout && deps.v3Deps.enableImageHandoff && sharedEnsureRunning) {
    deps.v3Deps.imageHandoff = makeImageHandoff(deps.v3Deps, process.cwd(), sharedEnsureRunning);
  }

  // GET/session-open, composer focus and draft must agree on the server-owned
  // workspace before any process is spawned. A draft may not have a row yet.
  const admission = deps.dispatchAdmissionBackend;
  const loadWorkspaceMode = admission
    ? (uid: bigint, sessionId: string) =>
        admission.getClientSessionWorkspaceMode(sessionId, "c:".concat(uid.toString()))
    : undefined;
  const preheatUserContainer = deps.bridgeSecret
    ? makeEnginePreheatClient({
        loadWorkspaceMode,
        transport: makeNodeHttpContainerTransport(),
        bridgeSecret: deps.bridgeSecret,
        resolvePreparation: makeEnginePreheatPreparation({
          loadProjectBinding: getChatProjectBindBySessionId,
          resolveAllowedModel: async (uid, modelId) => {
            const active = (
              await getPool().query<{ status: string }>("SELECT status FROM users WHERE id = $1", [
                uid.toString(),
              ])
            ).rows[0];
            if (active?.status !== "active") return null;
            const cache = peekModelCatalogCache();
            if (!cache) return null;
            const snapshot = await cache.assertFresh();
            const canonical = snapshot.aliasToCanonical(modelId);
            const authz = await deps.loadUserModelAuthz(uid, snapshot.securityEpoch);
            if (!snapshot.canUseModel(scopeFromAuthz(uid, authz), canonical)) return null;
            const descriptor = snapshot.resolve(canonical);
            return descriptor
              ? { engine: descriptor.engine, canonicalModel: descriptor.canonicalModel }
              : null;
          },
          listGroups: (modelId) => listEnabledGroupsForModel({ modelId, provider: "codex" }),
          hasOfficial: (groupId) => hasActiveOfficialOAuthAccountInGroup(groupId, "codex"),
        }),
        resolveRunningEndpoint: async (uid) => {
          const r = await getPool().query<{
            id: string;
            bound_ip: string | null;
            port: number | null;
            host_name: string | null;
          }>(
            `SELECT ac.id::text AS id, host(ac.bound_ip) AS bound_ip, ac.port,
                    ch.name AS host_name
               FROM agent_containers ac
               LEFT JOIN compute_hosts ch ON ch.id = ac.host_uuid
              WHERE ac.user_id = $1 AND ac.state = 'active' AND ac.runtime_channel = $2
                AND ac.runtime_kind = 'docker' AND ac.update_required = false
                AND ac.bound_ip IS NOT NULL AND ac.port IS NOT NULL
              ORDER BY ac.updated_at DESC LIMIT 1`,
            [uid.toString(), getRuntimeChannel()],
          );
          const row = r.rows[0];
          if (!row || !row.bound_ip || row.port === null || isContainerStopFenced(Number(row.id)))
            return null;
          const isRemoteHost = row.host_name !== null && row.host_name !== "self";
          return {
            host: row.bound_ip,
            port: Number(row.port),
            containerId: Number(row.id),
            ...(isRemoteHost ? { tunnel: { kind: "remote-host" as const } } : {}),
          };
        },
      })
    : undefined;

  const authorizePreparation = async (uid: bigint): Promise<void> => {
    const row = (
      await getPool().query<{ status: string; role: string }>(
        "SELECT status, role FROM users WHERE id = $1",
        [uid.toString()],
      )
    ).rows[0];
    if (!row || row.status !== "active")
      throw new HttpError(403, "FORBIDDEN", "account is not active");
    if (row.role !== "admin" && (await isInMaintenance())) {
      throw new HttpError(503, "MAINTENANCE", "service is in maintenance");
    }
    const catalog = peekModelCatalogCache();
    const snapshot = catalog ? await catalog.assertFresh() : null;
    await deps.loadUserModelAuthz(uid, snapshot?.securityEpoch);
  };
  const preparationReady = ensureContainerEndpointReady
    ? makePreparationReady(ensureContainerEndpointReady)
    : undefined;
  const prepareContainer = preparationReady
    ? makeWorkspacePreparation({
        authorize: authorizePreparation,
        ensureReady: preparationReady,
        warn: (fields) => rootLogger.warn("workspace_prepare", fields),
      })
    : undefined;
  const prepareDraft = preparationReady
    ? makeDraftPreparation({
        enabled: () => deps.env.OC_ENGINE_PREHEAT === "1",
        authorize: authorizePreparation,
        ensureReady: preparationReady,
        prepareEngine:
          preheatUserContainer && loadWorkspaceMode
            ? makeDraftEnginePreparation({
                loadWorkspaceMode,
                preheat: preheatUserContainer,
              })
            : async () => {},
        observe: (fields) => rootLogger.info("draft_prepare", fields),
      })
    : undefined;
  const prepareWorkspaceContainer = prepareContainer
    ? (uid: bigint, draft?: DraftPreparationHint) =>
        draft ? prepareDraft!(uid, draft) : prepareContainer(uid)
    : undefined;

  const prewarmContainer: ((uid: bigint) => void) | undefined = sharedEnsureRunning
    ? makePrewarmContainer(
        sharedEnsureRunning,
        rootLogger.child({ subsys: "v3/prewarm" }),
        ({ userId, correlation, latencyMs }) => {
          void recordProductFrictionEvent(
            {
              correlation,
              userId,
              surface: "container",
              stage: "prewarm",
              code: "PREWARM_FAILED",
              outcome: "failed",
              latencyMs,
            },
            getPool(),
          ).catch(() => {
            /* best-effort friction telemetry */
          });
        },
      )
    : undefined;

  const resolveActiveCasStore = () => deps.artifactBlobStore ?? getActiveMasterArtifactBlobStore();
  const mediaResolverDocker = deps.agentRuntimeDocker ?? deps.v3Deps?.docker;
  const userMediaResolver = mediaResolverDocker
    ? createCasAwareUserMediaResolver({
        pool: getPool(),
        docker: mediaResolverDocker,
        getBlobStore: resolveActiveCasStore,
      })
    : undefined;

  const pushRemoteHostUpload = createCasAwareRemoteHostUploadPusher({
    getBlobStore: resolveActiveCasStore,
  });

  return {
    sharedEnsureRunning,
    ensureContainerEndpointReady,
    preheatUserContainer,
    prepareWorkspaceContainer,
    prewarmContainer,
    userMediaResolver,
    pushRemoteHostUpload,
  };
}
