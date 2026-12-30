/**
 * Desktop TLS background listener and P3 internal control/proxy HTTP listener setup.
 */
import { publishVerifiedPlatformBundle } from "../../configRegistry/releaseRuntime.js";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { listEnabledGroupsForModel } from "../../account-pool/groups.js";
import { getPhase6AccountUuidEnforce, getSessionPinMode } from "../../admin/runtimeFlags.js";
import {
  probeMasterCc5RemoteRelayReadiness,
  resolveCc5BaseRoot,
} from "../../agent-sandbox/cc5Runtime.js";
import {
  assertCurrentMatches,
  resolvePlatformBundleMount,
} from "../../agent-sandbox/platformBundle.js";
import { SupervisorError } from "../../agent-sandbox/types.js";
import type { V3RuntimeTuple } from "../../agent-sandbox/v3RuntimeTupleTypes.js";
import { makeDesktopIdentityStrategy } from "../../auth/desktopIdentity.js";
import { stubMailer } from "../../auth/mail.js";
import { authorityKeyringProvider, peekModelCatalogCache } from "../../billing/modelCatalogRuntime.js";
import { getPool } from "../../db/index.js";
import { readReleaseStarted } from "../../db/sessions/releaseVerifyLoad.js";
import { makeReleaseDelivery } from "../../http/releaseNotices.js";
import type { CronOriginInjectInput } from "../../ws/userChatBridge.js";
import { lookupLeaseCallbackSession } from "../../db/pgSessionsBackend.js";
import {
  createControlListener,
  privatePortForSlot,
  type ControlListener,
} from "../../deploy/controlListener.js";
import {
  handleCutoverControlRequest,
  type PlatformBundleRefreshResult,
  type PlatformBundleSnapshot,
} from "../../deploy/cutoverReadiness.js";
import type { LeadershipStatus } from "../../deploy/leaderLease.js";
import { handleSlotRelayRequest } from "../../deploy/slotRelay.js";
import { getDesktopFlagSnapshot } from "../../desktop/flags.js";
import { extractDesktopTlsContext } from "../../desktop/tlsContext.js";
import {
  persistPermissionAuthority,
  settlePermissionPromptFromRuntime,
} from "../../dispatch/turnControlStore.js";
import { makeAnthropicProxyHandler, type AnthropicProxyHandler } from "../../http/anthropicProxy.js";
import { handleDesktopRuntimeManifest } from "../../http/desktopBootstrap.js";
import {
  createPgDesktopIdentityRepo,
  desktopTokenRequestContext,
  handleDesktopTokenMint,
  handleDesktopTokenRefresh,
} from "../../http/desktopEnroll.js";
import {
  type DesktopTlsListener,
  makeDesktopRequestVerifier,
  startDesktopTlsListener,
} from "../../http/desktopTlsListener.js";
import { makeDesktopRemoteRelayHandlers } from "../../http/desktopRemoteRelayProxy.js";
import type { CommercialHttpDeps } from "../../http/handlers.js";
import {
  LEASE_CALLBACK_PATH,
  LEASE_CALLBACK_VALIDATE_PATH,
  makeLeaseCallbackHandler,
} from "../../http/internalLeaseCallback.js";
import { makeDelegateRemoteLaneHandler } from "../../http/internalDelegateRemoteLane.js";
import { makeMarketplaceSyncHandler } from "../../http/internalMarketplaceSync.js";
import {
  makeModelCatalogHandler,
  type ModelCatalogHandler,
} from "../../http/internalModelCatalog.js";
import { makePlatformPromptSlotsHandler } from "../../http/internalPlatformPromptSlots.js";
import {
  makeServerAuthoredHandler,
  makeTurnTapeStateHandler,
} from "../../http/internalServerAuthored.js";
import {
  makeTurnLeaseRenewHandler,
  type TurnLeaseRenewHandler,
  type TurnLeaseRenewHandlerDeps,
} from "../../http/internalTurnLeaseRenew.js";
import { rootLogger } from "../../logging/logger.js";
import { wrapIoredis } from "../../middleware/rateLimit.js";
import { getDesktopTunnelRegistry } from "../../desktop/tunnelDirectory.js";
import type { AuxAndInboxAssembly } from "./auxProxiesAndInbox.js";
import type { InternalProxyBootstrapDeps, InternalProxySharedAssembly } from "./types.js";

export function createDesktopTurnLeaseRenewHandler(args: {
  deps: Pick<
    InternalProxyBootstrapDeps,
    "runtimeChannel" | "flavorIdentity" | "getModelAuthoritySigner"
  >;
  identityRepo: TurnLeaseRenewHandlerDeps["identityRepo"];
  pgPool: TurnLeaseRenewHandlerDeps["pgPool"];
  verify: NonNullable<TurnLeaseRenewHandlerDeps["verify"]>;
  now?: TurnLeaseRenewHandlerDeps["now"];
}): TurnLeaseRenewHandler {
  return makeTurnLeaseRenewHandler({
    selfhostRemoteScopes:
      args.deps.runtimeChannel === "v5" &&
      args.deps.flavorIdentity.status === "ok" &&
      args.deps.flavorIdentity.flavor === "selfhost",
    identityRepo: args.identityRepo,
    pgPool: args.pgPool,
    getSigner: args.deps.getModelAuthoritySigner,
    verify: args.verify,
    ...(args.now ? { now: args.now } : {}),
  });
}

export function startDesktopTlsListenerInBackground(args: {
  deps: InternalProxyBootstrapDeps;
  shared: InternalProxySharedAssembly;
  serverAuthoredStorage: AuxAndInboxAssembly["serverAuthoredStorage"];
  modelCatalogHandler: ModelCatalogHandler | null;
}): void {
  const { deps, shared, serverAuthoredStorage, modelCatalogHandler } = args;
  const {
    identityRepo,
    rateLimitRedis,
    modelCatalogForProxy,
    modelAuthorityEnforce,
    sharedProxyConcurrency,
    sharedProxyFallback,
  } = shared;

  const desktopTlsAbort = new AbortController();
  let desktopTlsListener: DesktopTlsListener | null = null;
  deps.setDesktopTlsClose(async () => {
    desktopTlsAbort.abort();
    const active = desktopTlsListener;
    desktopTlsListener = null;
    if (active) await active.close();
  });

  void (async () => {
    const deskFlags = await getDesktopFlagSnapshot();
    if (!deskFlags.assembled || desktopTlsAbort.signal.aborted) return;
    const deskRepo = createPgDesktopIdentityRepo();
    const deskVerify = makeDesktopRequestVerifier(deskRepo);
    const deskIdentity = makeDesktopIdentityStrategy({
      repo: deskRepo,
      tlsFromReq: (req) => extractDesktopTlsContext(req),
      pricing: deps.pricing,
      loadUserModelAuthz: deps.loadUserModelAuthz,
    });
    const deskMessages = makeAnthropicProxyHandler({
      pgPool: getPool(),
      pricing: deps.pricing,
      preCheckRedis: deps.preCheckRedis,
      scheduler: deps.scheduler,
      identity: deskIdentity,
      loadUserModelAuthz: deps.loadUserModelAuthz,
      rateLimitRedis,
      runtimeKind: "desktop",
      modelCatalog: modelCatalogForProxy,
      modelAuthorityEnforce,
      authorityKeyring: authorityKeyringProvider(),
      refreshDeps: {
        health: deps.healthTracker,
        triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
      },
      broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
      appendCostCredits: deps.appendCostCreditsForUser,
      getPhase6AccountUuidEnforce,
      getSessionPinMode,
      listEnabledAccountGroupsForModel: listEnabledGroupsForModel,
      concurrencyLimiter: sharedProxyConcurrency,
      fallbackLimiter: sharedProxyFallback,
    });
    const deskHttpDeps = {
      jwtSecret: deps.jwtSecret,
      mailer: stubMailer,
      redis: wrapIoredis(deps.redis),
      desktopTunnelRegistry: getDesktopTunnelRegistry(),
    } as CommercialHttpDeps;
    const deskRemoteRelay = makeDesktopRemoteRelayHandlers({
      baseRoot: resolveCc5BaseRoot(deps.env),
      getAuthorityKeyring: () => {
        const signer = deps.getModelAuthoritySigner?.();
        if (!signer) return null;
        const keyring = signer.publicKeyringEnv();
        return keyring ? { version: 1, keyring } : null;
      },
    });
    const listener = await startDesktopTlsListener({
      role: "master",
      allowRegister: true,
      retryOnBusy: true,
      signal: desktopTlsAbort.signal,
      handlers: {
        messages: deskMessages,
        tokenMint: (req, res) =>
          handleDesktopTokenMint(req, res, desktopTokenRequestContext(req), deskHttpDeps),
        tokenRefresh: (req, res) =>
          handleDesktopTokenRefresh(req, res, desktopTokenRequestContext(req), deskHttpDeps),
        runtimeManifest: (req, res) =>
          handleDesktopRuntimeManifest(req, res, desktopTokenRequestContext(req), deskHttpDeps),
        remoteRelayBinding: deskRemoteRelay.binding,
        remoteRelayRpc: deskRemoteRelay.rpc,
        marketplaceSync: makeMarketplaceSyncHandler({
          identityRepo,
          verify: deskVerify,
          flavorIdentity: deps.flavorIdentity,
        }),
        platformPromptSlots: makePlatformPromptSlotsHandler({
          identityRepo,
          verify: deskVerify,
          pricingCache: deps.pricing,
          catalog: modelCatalogForProxy,
        }),
        delegateRemoteLane: makeDelegateRemoteLaneHandler({
          identityRepo,
          verify: deskVerify,
          runtimeKind: "desktop",
          pool: getPool(),
          flavorIdentity: deps.flavorIdentity,
          env: deps.env,
          loadUserModelAuthz: deps.loadUserModelAuthz,
          cc5RuntimeRef: deps.cc5RuntimeRef,
          getModelAuthoritySigner: deps.getModelAuthoritySigner,
          getModelCatalog: () => modelCatalogForProxy ?? peekModelCatalogCache(),
        }),
        serverAuthored: makeServerAuthoredHandler({
          identityRepo,
          verify: deskVerify,
          losslessTurnTapeStorage: deps.losslessTurnTapeStorage,
          persistPermissionAuthority: (input) => persistPermissionAuthority(getPool(), input),
          settlePermissionPrompt: (input) => settlePermissionPromptFromRuntime(getPool(), input),
          storage: serverAuthoredStorage,
        }),
        turnTape: makeTurnTapeStateHandler({
          identityRepo,
          verify: deskVerify,
          storage: deps.dispatchAdmissionBackend,
        }),
        turnLease: createDesktopTurnLeaseRenewHandler({
          deps,
          identityRepo,
          pgPool: getPool(),
          verify: deskVerify,
        }),
        catalog: modelCatalogHandler
          ? makeModelCatalogHandler({
              identityRepo,
              verify: deskVerify,
              catalog: modelCatalogForProxy!,
              loadUserModelAuthz: deps.loadUserModelAuthz,
            })
          : async (_req, res) => {
              res.statusCode = 503;
              res.end();
            },
      },
      identityRepo: deskRepo,
    });
    if (listener) {
      if (desktopTlsAbort.signal.aborted) {
        await listener.close();
        return;
      }
      desktopTlsListener = listener;
    }
  })().catch((err) => {
    rootLogger.warn("[commercial] desktop TLS listener not started", {
      err: (err as Error)?.message,
    });
  });
}

// Only advertise what the supervisor actually resolved, never the desired env.
function runtimeMountProof(tuple?: V3RuntimeTuple) {
  if (!tuple?.releaseResolvedPath || !tuple.imageId || tuple.releaseResolvedPath !== tuple.releasePath) return {};
  return { runtimeRelease: tuple.releaseResolvedPath, runtimeImageId: tuple.imageId };
}

export function createPlatformBundleControlHooks(args: {
  getRuntimeTuple?: () => V3RuntimeTuple | undefined;
  env?: NodeJS.ProcessEnv;
}): {
  getPlatformBundleSnapshot: () => PlatformBundleSnapshot;
  refreshPlatformBundle: (bundlePath: string) => PlatformBundleRefreshResult;
} {
  return {
    getPlatformBundleSnapshot: (): PlatformBundleSnapshot => {
      const tuple = args.getRuntimeTuple?.();
      return {
        bundlePath: tuple?.bundlePath ?? null,
        bundleResolvedPath: tuple?.bundleResolvedPath ?? null,
        bundleRev: tuple?.bundleRev ?? null,
        bootHash: tuple?.bootHash ?? null,
        ...runtimeMountProof(tuple),
      };
    },
    refreshPlatformBundle: (bundlePath: string): PlatformBundleRefreshResult => {
      const tuple = args.getRuntimeTuple?.();
      const platformRoot = tuple?.platformRoot?.trim();
      const existingBundlePath = tuple?.bundlePath?.trim();
      if (!tuple || !platformRoot || !existingBundlePath) {
        throw new SupervisorError(
          "PlatformBundleInvalid",
          "platform bundle hot-refresh requires an active runtimeTuple with bundle axis and platformRoot configured",
        );
      }
      const resolved = resolvePlatformBundleMount(bundlePath, {
        ancestorRoot: platformRoot,
        platformRoot,
      });
      assertCurrentMatches(platformRoot, bundlePath);

      const previousBundleRev = tuple.bundleRev ?? null;
      tuple.bundlePath = bundlePath;
      tuple.bundleResolvedPath = resolved.resolvedPath;
      tuple.bundleRev = resolved.bundleRev;
      tuple.bootHash = resolved.bootHash;
      publishVerifiedPlatformBundle(bundlePath, args.env);
      // eslint-disable-next-line no-console
      console.log("[commercial] v5 platform bundle hot-refreshed", {
        bundlePath,
        bundleResolvedPath: resolved.resolvedPath,
        bundleRev: resolved.bundleRev,
        bootHash: resolved.bootHash,
        previousBundleRev,
      });
      return {
        bundlePath,
        bundleResolvedPath: resolved.resolvedPath,
        bundleRev: resolved.bundleRev,
        bootHash: resolved.bootHash,
        previousBundleRev,
        ...runtimeMountProof(tuple),
      };
    },
  };
}

export async function startInternalControlAndProxyListener(args: {
  deps: InternalProxyBootstrapDeps;
  internalProxyHandler: AnthropicProxyHandler;
  dispatchInternal: AnthropicProxyHandler;
  onControlListenerCreated: (listener: ControlListener) => void;
}): Promise<{
  controlListener: ControlListener | undefined;
  internalProxyServer: HttpServer | undefined;
  internalProxyAddress: { host: string; port: number };
}> {
  const { deps, internalProxyHandler, dispatchInternal, onControlListenerCreated } = args;
  let controlListener: ControlListener | undefined;
  const platformBundleHooks = createPlatformBundleControlHooks({
    getRuntimeTuple: deps.getRuntimeTuple,
    env: deps.env,
  });

  const currentLeadership = (): LeadershipStatus =>
    deps.leaderLease
      ? deps.leaderLease.status()
      : { state: "ineligible", slot: deps.ocSlot, generation: null, leasePid: null };
  const respondControlHealthz = (res: ServerResponse): void => {
    const vip = controlListener?.status().vipBound ? "owner" : "released";
    const body = {
      ok: true,
      channel: deps.runtimeChannel,
      slot: deps.ocSlot,
      leadership: currentLeadership(),
      vip,
    };
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
  };
  const respondControlProbe = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const reply = (code: number, obj: Record<string, unknown>): void => {
      res.statusCode = code;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(obj));
    };
    const secret = deps.cfg.OC_EGRESS_SECRET;
    if (!secret) return reply(503, { ok: false, error: "EGRESS_SECRET_UNSET" });
    const presented = req.headers["x-oc-egress-secret"];
    const okSecret = typeof presented === "string" && deps.verifyEgressSecret(presented, secret);
    if (!okSecret) return reply(401, { ok: false, error: "UNAUTHORIZED" });
    const routeTable =
      typeof dispatchInternal === "function" && typeof internalProxyHandler === "function";
    let pgOk = false;
    try {
      await getPool().query("SELECT 1");
      pgOk = true;
    } catch {
      pgOk = false;
    }
    const vipOwner = controlListener?.status().vipBound === true;
    return reply(200, {
      ok: routeTable && pgOk && vipOwner,
      routeTable,
      pg: pgOk ? "ok" : "error",
      vipOwner,
      slot: deps.ocSlot,
      leadership: currentLeadership(),
    });
  };
  const inject = (input: CronOriginInjectInput) => {
    const bridge = deps.getCronOriginBridge();
    return bridge ? bridge.injectCronOriginTurn(input) : Promise.resolve({ kind: "no_transport" as const });
  };
  const leaseCallbackHandler = makeLeaseCallbackHandler({
    secret: deps.cfg.OC_LEASE_CALLBACK_SECRET,
    lookupSession: (uid, sid) => lookupLeaseCallbackSession(getPool(), uid, sid),
    inject,
    delivery: deps.runtimeChannel === "v5" && deps.flavorIdentity.status === "ok" && deps.flavorIdentity.flavor === "selfhost"
      ? makeReleaseDelivery(() => currentLeadership().state === "leader" && controlListener?.status().vipBound === true,
          inject, input => readReleaseStarted(getPool(), input), undefined, undefined, deps.beforeRuntimeVerify)
      : undefined,
  });
  const internalRequestHandler = (req: IncomingMessage, res: ServerResponse): void => {
    const urlPath = (req.url ?? "").split("?")[0];
    if (urlPath === LEASE_CALLBACK_PATH || urlPath === LEASE_CALLBACK_VALIDATE_PATH) {
      void leaseCallbackHandler(req, res, urlPath === LEASE_CALLBACK_VALIDATE_PATH).catch(() => {
        if (!res.headersSent) res.statusCode = 503;
        res.end();
      });
      return;
    }
    if (req.method === "GET" && urlPath === "/healthz") {
      try {
        respondControlHealthz(res);
      } catch {
        /* socket gone */
      }
      return;
    }
    if (req.method === "GET" && urlPath === "/internal/v5/control-probe") {
      void respondControlProbe(req, res).catch((err) => {
        // eslint-disable-next-line no-console
        console.error("[commercial] control-probe handler threw:", err);
        if (!res.headersSent) {
          try {
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error: "PROBE_INTERNAL" }));
          } catch {
            /* socket gone */
          }
        }
      });
      return;
    }
    if (
      req.socket.localPort === privatePortForSlot(deps.ocSlot) &&
      handleCutoverControlRequest(req, res, {
        slot: deps.ocSlot,
        secret: deps.cfg.OC_EGRESS_SECRET,
        verifySecret: deps.verifyEgressSecret,
        getLeadership: currentLeadership,
        getControlListener: () => controlListener,
        desiredWatch: deps.deployDesiredWatch,
        getActiveBrowserWs: () => deps.getCronOriginBridge()?.registry.total() ?? 0,
        drainBrowserWebSockets: () => deps.getCronOriginBridge()?.drainBrowserWebSockets?.() ?? 0,
        getContainerLinkEnabled: () => deps.getCronOriginBridge()?.containerLinkEnabled === true,
        probeRemoteRelayReadiness: () =>
          probeMasterCc5RemoteRelayReadiness(deps.cc5RuntimeRef.current),
        getPlatformBundleSnapshot: platformBundleHooks.getPlatformBundleSnapshot,
        refreshPlatformBundle: platformBundleHooks.refreshPlatformBundle,
      })
    ) {
      return;
    }
    if (
      deps.dualMasterEnabled &&
      req.socket.localPort === privatePortForSlot(deps.ocSlot) &&
      handleSlotRelayRequest(req, res, {
        secret: deps.cfg.OC_EGRESS_SECRET ?? "",
        local: {
          onlineUserSubset: (uids) => deps.slotRelayLocalRef.current.onlineUserSubset(uids),
          broadcastToUsers: (uids, payload) =>
            deps.slotRelayLocalRef.current.broadcastToUsers(uids, payload),
        },
        logger: rootLogger.child({ subsys: "commercial", module: "slotRelayServer" }),
      })
    ) {
      return;
    }
    const fwdPeer = deps.egressSplitEnabled ? req.headers["x-v5-egress-peer-ip"] : undefined;
    const peerIp =
      (typeof fwdPeer === "string" && fwdPeer.trim()) || req.socket.remoteAddress || "";
    Promise.resolve(
      dispatchInternal(req, res, { hostUuid: deps.selfHostUuid!, boundIp: peerIp }),
    ).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("[commercial] internal listener handler threw:", err);
      if (!res.headersSent) {
        try {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({ error: { code: "INTERNAL", message: "internal listener error" } }),
          );
        } catch {
          /* socket gone */
        }
      } else {
        try {
          res.end();
        } catch {
          /* ignore: socket already closed */
        }
      }
    });
  };

  if (deps.dualMasterEnabled && deps.egressSplitEnabled && deps.deployDesiredWatch) {
    controlListener = createControlListener({
      slot: deps.ocSlot,
      desiredWatch: deps.deployDesiredWatch,
      handler: internalRequestHandler,
      vip: { host: deps.proxyBind!, port: deps.proxyPort! },
      logger: {
        info: (m, meta) => rootLogger.info(m, { subsys: "controlListener", meta }),
        warn: (m, meta) => rootLogger.warn(m, { subsys: "controlListener", meta }),
        error: (m, meta) => rootLogger.error(m, { subsys: "controlListener", meta }),
      },
    });
    onControlListenerCreated(controlListener);
    try {
      await deps.deployDesiredWatch.refreshNow();
    } catch {
      /* retry via watch */
    }
    await controlListener.start();
    const internalProxyAddress = { host: deps.proxyBind!, port: deps.proxyPort! };
    // eslint-disable-next-line no-console
    console.log(
      `[commercial] P3 控制口 VIP+私有双 listener 就绪 (slot=${deps.ocSlot}, vip=${deps.proxyBind}:${deps.proxyPort})`,
    );
    return { controlListener, internalProxyServer: undefined, internalProxyAddress };
  }

  const internalProxyServer = deps.createHttpServer(internalRequestHandler);
  await new Promise<void>((resolve, reject) => {
    internalProxyServer.once("error", reject);
    internalProxyServer.listen(deps.proxyPort, deps.proxyBind, () => {
      internalProxyServer.removeListener("error", reject);
      resolve();
    });
  });
  const internalProxyAddress = { host: deps.proxyBind!, port: deps.proxyPort! };
  // eslint-disable-next-line no-console
  console.log(
    `[commercial] internal anthropic proxy listening on ${deps.proxyBind}:${deps.proxyPort}`,
  );
  return { controlListener: undefined, internalProxyServer, internalProxyAddress };
}
