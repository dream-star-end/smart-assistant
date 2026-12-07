/**
 * External API-key proxy assembly and external mTLS listener bootstrap (port 18443).
 */
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Server as HttpsServer } from "node:https";
import { apiKeyPoolConfiguredServices } from "../../account-pool/apiKeyPool.js";
import { listEnabledGroupsForModel } from "../../account-pool/groups.js";
import type { AccountHealthTracker } from "../../account-pool/health.js";
import type { AccountScheduler } from "../../account-pool/scheduler.js";
import { getPhase6AccountUuidEnforce, getSessionPinMode } from "../../admin/runtimeFlags.js";
import { makeApiKeyIdentityStrategy, resolveApiKeyIdentity } from "../../auth/apiKeyIdentity.js";
import { makePgApiKeyRepo } from "../../auth/apiKeyRepo.js";
import type { makeLoadUserModelAuthz } from "../../auth/userModelAuthz.js";
import {
  openCursorExternalApiOutbox,
  type CursorExternalApiOutbox,
} from "../../billing/cursorExternalApiOutbox.js";
import type { PreCheckRedis } from "../../billing/preCheck.js";
import type { PricingCache } from "../../billing/pricing.js";
import {
  ensureCa,
  ensureMasterLeaf,
  extractHostUuidFromSpiffe,
  extractSpiffeUris,
} from "../../compute-pool/certAuthority.js";
import * as computeQueries from "../../compute-pool/queries.js";
import type { CommercialConfig } from "../../config.js";
import { getPool } from "../../db/index.js";
import {
  defaultCutoverInFlightTracker,
  rejectIfCutoverFencing,
} from "../../deploy/cutoverReadiness.js";
import { makeAnthropicProxyHandler, type AnthropicProxyHandler } from "../../http/anthropicProxy.js";
import {
  makeCursorExternalRoute,
  type CursorExternalRoute,
} from "../../http/proxy/cursorExternal.js";
import type { CatalogSource } from "../../http/internalModelCatalog.js";
import {
  makeExternalDeveloperApiHandler,
  type ExternalDeveloperApiHandler,
} from "../../http/proxy/externalGateway/handler.js";
import {
  makeExternalModelsHandler,
  type ExternalModelsHandler,
} from "../../http/proxy/externalModels.js";
import {
  makeExternalUsageHandler,
  type ExternalUsageHandler,
} from "../../http/proxy/externalUsage.js";
import { staticProviderKeysFromConfig } from "../../http/proxy/staticProviderMeta.js";
import { rootLogger } from "../../logging/logger.js";
import type { wrapIoredis } from "../../middleware/rateLimit.js";
import { makePlatformContextLoader } from "../../platform/platformContextLoader.js";
import { makeDefaultVolumeContextReader } from "../../platform/volumeContextReader.js";

export async function bootstrapExternalApiKeyProxy(deps: {
  skipInternalProxy: boolean | undefined;
  cfg: CommercialConfig;
  pricing: PricingCache;
  modelCatalog?: CatalogSource;
  preCheckRedis: PreCheckRedis;
  scheduler: AccountScheduler;
  healthTracker: AccountHealthTracker;
  loadUserModelAuthz: ReturnType<typeof makeLoadUserModelAuthz>;
  sharedRateLimitRedis: ReturnType<typeof wrapIoredis>;
  triggerCodexDisableFanout: (accountId: bigint) => void;
  bridgeBroadcastRef: { current: (uid: bigint, payload: unknown) => void };
  appendCostCreditsForUser: NonNullable<
    Parameters<typeof makeAnthropicProxyHandler>[0]["appendCostCredits"]
  >;
  cursorExternalOutboxDir: string | null;
}): Promise<{
  externalApiKeyProxy: AnthropicProxyHandler | undefined;
  externalApiKeyModels: ExternalModelsHandler | undefined;
  externalApiKeyUsage: ExternalUsageHandler | undefined;
  externalDeveloperApi: ExternalDeveloperApiHandler | undefined;
  cursorExternalRoute: CursorExternalRoute | undefined;
  cursorExternalOutbox: CursorExternalApiOutbox | undefined;
}> {
  let externalApiKeyProxy: AnthropicProxyHandler | undefined;
  let externalApiKeyModels: ExternalModelsHandler | undefined;
  let externalApiKeyUsage: ExternalUsageHandler | undefined;
  let externalDeveloperApi: ExternalDeveloperApiHandler | undefined;
  let cursorExternalRoute: CursorExternalRoute | undefined;
  let cursorExternalOutbox: CursorExternalApiOutbox | undefined;

  if (!deps.skipInternalProxy) {
    try {
      const apiKeyRepo = makePgApiKeyRepo(getPool());
      const apiKeyIdentityDeps = {
        repo: apiKeyRepo,
        pricing: deps.pricing,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        logger: rootLogger.child({ subsys: "apiKeyIdentity" }),
      };
      const apiKeyStrategy = makeApiKeyIdentityStrategy(apiKeyIdentityDeps);
      const isAnthropicApiKeyConfigured = () => apiKeyPoolConfiguredServices().has("anthropic");
      const resolveReadOnlyIdentity = (req: IncomingMessage) =>
        resolveApiKeyIdentity(apiKeyIdentityDeps, req, { enforceUserAgent: false });

      externalApiKeyModels = makeExternalModelsHandler({
        resolveIdentity: resolveReadOnlyIdentity,
        pricing: deps.pricing,
        modelCatalog: deps.modelCatalog,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        ownedBy: "clarvy",
        isAnthropicApiKeyConfigured,
        includeCursor: false,
        logger: rootLogger.child({ subsys: "externalModels" }),
      });
      externalApiKeyUsage = makeExternalUsageHandler({
        resolveIdentity: resolveReadOnlyIdentity,
        repo: apiKeyRepo,
        logger: rootLogger.child({ subsys: "externalUsage" }),
      });

      const rawExternalDeveloperApi = makeExternalDeveloperApiHandler({
        pgPool: getPool(),
        pricing: deps.pricing,
        modelCatalog: deps.modelCatalog,
        loadUserModelAuthz: deps.loadUserModelAuthz,
        resolveIdentity: (req) =>
          apiKeyStrategy.resolve(req, {
            hostUuid: "external-api-key",
            boundIp: "external-api-key",
          }),
        resolveReadOnlyIdentity,
        externalModelsHandler: externalApiKeyModels,
        externalUsageHandler: externalApiKeyUsage,
        staticProviderKeys: staticProviderKeysFromConfig(deps.cfg),
        antigravityClientSecret: () => deps.cfg.OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET ?? "",
        healthTracker: deps.healthTracker,
        broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
        ownedBy: "clarvy",
        isAnthropicApiKeyConfigured,
        logger: rootLogger.child({ subsys: "externalDeveloperApi" }),
      });
      externalDeveloperApi = async (req, res) => {
        if (rejectIfCutoverFencing(res)) return;
        const release = defaultCutoverInFlightTracker.begin("externalApi", res);
        try {
          await rawExternalDeveloperApi(req, res);
        } finally {
          release();
        }
      };
      // eslint-disable-next-line no-console
      console.log(
        "[commercial] unified 3-protocol external Developer API gateway assembled (/api/v1/*, /api/v1beta/*, /api/anthropic/*, /api/gemini/*)",
      );

      if (deps.cfg.PLATFORM_HMAC_SECRET) {
        const platformContextLoader = makePlatformContextLoader({
          reader: makeDefaultVolumeContextReader(),
        });
        if (deps.cursorExternalOutboxDir) {
          try {
            cursorExternalOutbox = await openCursorExternalApiOutbox({
              directory: deps.cursorExternalOutboxDir,
              logger: rootLogger.child({ subsys: "cursorExternalOutbox" }),
            });
            cursorExternalRoute = makeCursorExternalRoute({
              pgPool: getPool(),
              pricing: deps.pricing,
              logger: rootLogger.child({ subsys: "cursorExternal" }),
              outbox: cursorExternalOutbox,
            });
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(
              "[commercial] cursor external API outbox failed; cursor engine models unavailable on api-key proxy:",
              err,
            );
            cursorExternalOutbox = undefined;
            const staleCursor = cursorExternalRoute;
            cursorExternalRoute = undefined;
            void staleCursor?.close().catch(() => undefined);
          }
        } else {
          // eslint-disable-next-line no-console
          console.log(
            "[commercial] cursor external API outbox not configured; cursor engine models unavailable on api-key proxy",
          );
        }
        const rawExternalApiKeyProxy = makeAnthropicProxyHandler({
          pgPool: getPool(),
          pricing: deps.pricing,
          preCheckRedis: deps.preCheckRedis,
          scheduler: deps.scheduler,
          identity: apiKeyStrategy,
          cursorExternal: cursorExternalRoute,
          allowCountTokens: true,
          loadUserModelAuthz: deps.loadUserModelAuthz,
          rateLimitRedis: deps.sharedRateLimitRedis,
          refreshDeps: {
            health: deps.healthTracker,
            triggerCodexDisableFanout: deps.triggerCodexDisableFanout,
          },
          broadcastToUser: (uid, payload) => deps.bridgeBroadcastRef.current(uid, payload),
          appendCostCredits: deps.appendCostCreditsForUser,
          staticProviderKeys: { deepseek: deps.cfg.DEEPSEEK_API_KEY },
          platformContextLoader,
          platformServerSecret: deps.cfg.PLATFORM_HMAC_SECRET,
          getPhase6AccountUuidEnforce,
          getSessionPinMode,
          listEnabledAccountGroupsForModel: listEnabledGroupsForModel,
        });
        externalApiKeyProxy = async (req, res, ctx) => {
          if (rejectIfCutoverFencing(res)) return;
          const release = defaultCutoverInFlightTracker.begin("externalApi", res);
          try {
            await rawExternalApiKeyProxy(req, res, ctx);
          } finally {
            release();
          }
        };
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        "[commercial] external api-key proxy failed to assemble; endpoint will return 503:",
        err,
      );
      externalApiKeyProxy = undefined;
      externalApiKeyModels = undefined;
      externalApiKeyUsage = undefined;
      externalDeveloperApi = undefined;
      const stale = cursorExternalRoute;
      cursorExternalRoute = undefined;
      void stale?.close().catch(() => undefined);
    }
  }

  return {
    externalApiKeyProxy,
    externalApiKeyModels,
    externalApiKeyUsage,
    externalDeveloperApi,
    cursorExternalRoute,
    cursorExternalOutbox,
  };
}

function derToPem(der: Buffer): string {
  const b64 = der.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function sendMtlsError(
  res: ServerResponse,
  status: number,
  code: string,
  extra?: Record<string, unknown>,
): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      /* socket gone */
    }
    return;
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: { code, ...(extra ?? {}) } }));
}

async function handleExternalMtlsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  proxyHandler: AnthropicProxyHandler,
  helpers: {
    constantTimeEqual: (a: Buffer, b: Buffer) => boolean;
    isIPv4: (input: string) => boolean;
  },
): Promise<void> {
  const socket = req.socket as unknown as {
    authorized?: boolean;
    authorizationError?: { message?: string };
    getPeerCertificate?: (detailed: true) => { raw?: Buffer; fingerprint256?: string };
  };
  if (!socket.authorized) {
    sendMtlsError(res, 401, "PEER_UNAUTHORIZED", { reason: socket.authorizationError?.message });
    return;
  }
  const peerCert = socket.getPeerCertificate?.(true);
  if (!peerCert || !peerCert.raw || peerCert.raw.length === 0) {
    sendMtlsError(res, 401, "NO_PEER_CERT");
    return;
  }

  const certPem = derToPem(peerCert.raw);
  let uris: string[];
  try {
    uris = await extractSpiffeUris(certPem);
  } catch {
    sendMtlsError(res, 403, "CERT_PARSE_FAIL");
    return;
  }
  const hostUri = uris.find((u) => u.startsWith("spiffe://openclaude/host/"));
  if (!hostUri) {
    sendMtlsError(res, 403, "NO_HOST_SPIFFE");
    return;
  }
  const hostUuid = extractHostUuidFromSpiffe(hostUri);
  if (!hostUuid) {
    sendMtlsError(res, 403, "BAD_SPIFFE_URI");
    return;
  }

  const row = await computeQueries.getHostById(hostUuid);
  if (!row) {
    sendMtlsError(res, 403, "HOST_NOT_FOUND");
    return;
  }
  if (row.status === "revoked") {
    sendMtlsError(res, 403, "HOST_REVOKED");
    return;
  }
  const expectedFp = row.agent_cert_fingerprint_sha256;
  if (!expectedFp) {
    sendMtlsError(res, 403, "NO_PINNED_FP");
    return;
  }
  if (!peerCert.fingerprint256 || typeof peerCert.fingerprint256 !== "string") {
    sendMtlsError(res, 401, "NO_PEER_FINGERPRINT");
    return;
  }
  const presentedFp = peerCert.fingerprint256.replace(/:/g, "").toLowerCase();
  const pBuf = Buffer.from(presentedFp, "hex");
  const eBuf = Buffer.from(expectedFp.toLowerCase(), "hex");
  if (pBuf.length !== eBuf.length || pBuf.length === 0 || !helpers.constantTimeEqual(pBuf, eBuf)) {
    sendMtlsError(res, 403, "FINGERPRINT_MISMATCH");
    return;
  }

  if (req.method === "GET" && req.url === "/v3/agent-uplink-probe") {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, hostUuid }));
    return;
  }

  if (row.status !== "ready") {
    sendMtlsError(res, 503, "HOST_NOT_READY", { status: row.status });
    return;
  }

  const rawIp = req.headers["x-v3-container-ip"];
  if (Array.isArray(rawIp)) {
    sendMtlsError(res, 400, "IP_HEADER_ARRAY");
    return;
  }
  if (!rawIp || typeof rawIp !== "string") {
    sendMtlsError(res, 400, "IP_HEADER_MISSING");
    return;
  }
  if (rawIp.includes("\r") || rawIp.includes("\n")) {
    sendMtlsError(res, 400, "IP_HEADER_CRLF");
    return;
  }
  if (!helpers.isIPv4(rawIp)) {
    sendMtlsError(res, 400, "IP_HEADER_NOT_IPV4");
    return;
  }

  Reflect.deleteProperty(req.headers, "x-v3-container-ip");
  await proxyHandler(req, res, { hostUuid, boundIp: rawIp });
}

export async function bootstrapExternalMtlsListener(deps: {
  cfg: CommercialConfig;
  internalProxyHandler: AnthropicProxyHandler | undefined;
  dispatchInternal: AnthropicProxyHandler | undefined;
  createHttpsServer: (
    opts: {
      key: string;
      cert: string;
      ca: string;
      requestCert: boolean;
      rejectUnauthorized: boolean;
      minVersion: "TLSv1.3";
    },
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ) => HttpsServer;
  constantTimeEqual: (a: Buffer, b: Buffer) => boolean;
  isIPv4: (input: string) => boolean;
}): Promise<{
  externalMtlsServer: HttpsServer | undefined;
  externalMtlsAddress: { host: string; port: number } | undefined;
}> {
  let externalMtlsServer: HttpsServer | undefined;
  let externalMtlsAddress: { host: string; port: number } | undefined;

  if (
    deps.internalProxyHandler &&
    deps.dispatchInternal &&
    deps.cfg.EXTERNAL_MTLS_ENABLED &&
    deps.cfg.EXTERNAL_MTLS_BIND &&
    deps.cfg.EXTERNAL_MTLS_PORT !== undefined
  ) {
    const mtlsBind = deps.cfg.EXTERNAL_MTLS_BIND;
    const mtlsPort = deps.cfg.EXTERNAL_MTLS_PORT;
    try {
      const caMat = await ensureCa();
      const masterLeaf = await ensureMasterLeaf();
      const caPem = await fs.promises.readFile(caMat.caCertPath, "utf8");
      const masterKey = await fs.promises.readFile(masterLeaf.keyPath, "utf8");
      const capturedHandler = deps.dispatchInternal;
      externalMtlsServer = deps.createHttpsServer(
        {
          key: masterKey,
          cert: masterLeaf.certPem,
          ca: caPem,
          requestCert: true,
          rejectUnauthorized: true,
          minVersion: "TLSv1.3",
        },
        (req, res) => {
          Promise.resolve(
            handleExternalMtlsRequest(req, res, capturedHandler, {
              constantTimeEqual: deps.constantTimeEqual,
              isIPv4: deps.isIPv4,
            }),
          ).catch((err) => {
            // eslint-disable-next-line no-console
            console.error("[commercial] external mTLS handler threw:", err);
            if (!res.headersSent) {
              try {
                res.statusCode = 500;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: { code: "INTERNAL", message: "mtls error" } }));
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
        },
      );
      await new Promise<void>((resolve, reject) => {
        externalMtlsServer!.once("error", reject);
        externalMtlsServer!.listen(mtlsPort, mtlsBind, () => {
          externalMtlsServer!.removeListener("error", reject);
          resolve();
        });
      });
      externalMtlsAddress = { host: mtlsBind, port: mtlsPort };
      // eslint-disable-next-line no-console
      console.log(`[commercial] external mTLS listening on ${mtlsBind}:${mtlsPort}`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[commercial] external mTLS listener failed; disabling:", err);
      try {
        externalMtlsServer?.close();
      } catch {
        /* ignore: best-effort listener cleanup */
      }
      externalMtlsServer = undefined;
      externalMtlsAddress = undefined;
    }
  } else if (deps.internalProxyHandler && !deps.cfg.EXTERNAL_MTLS_ENABLED) {
    // eslint-disable-next-line no-console
    console.log("[commercial] external mTLS listener disabled (EXTERNAL_MTLS_ENABLED != 1)");
  }

  return { externalMtlsServer, externalMtlsAddress };
}
