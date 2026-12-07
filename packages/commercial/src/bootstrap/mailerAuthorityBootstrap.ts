/**
 * Mailer, container bridge secret, media/wechat signing keys, thumbnail disk cache,
 * model authority signer/catalog, and master CAS artifact blob store bootstrap.
 */
import { homedir } from "node:os";
import * as path from "node:path";
import { initMasterArtifactBlobStoreForBootstrap } from "../agent-sandbox/artifactBlobRuntime.js";
import { createResendMailer, stubMailer } from "../auth/mail.js";
import type { ModelCatalogCache } from "../billing/modelCatalog.js";
import { getModelCatalogCache } from "../billing/modelCatalogRuntime.js";
import { DEFAULT_BRIDGE_SECRET_PATH, loadOrCreateBridgeSecret } from "../bridgeSecret.js";
import { getPool } from "../db/index.js";
import { assertModelCatalogAdminPoolConfigured } from "../db/modelCatalogAdmin.js";
import { deriveMediaSignKey } from "../http/mediaSign.js";
import { ThumbnailDiskCache } from "../http/mediaThumbnail.js";
import { rootLogger } from "../logging/logger.js";
import { deriveWechatLiveLinkKey } from "../wechat/liveShare.js";
import { AuthoritySigner } from "../ws/authoritySigner.js";
import { setActiveMasterArtifactBlobStore } from "./casMediaRuntimeBootstrap.js";

async function initOptionalThumbnailCache(
  env: NodeJS.ProcessEnv,
  mediaSignKey: Buffer | undefined,
): Promise<ThumbnailDiskCache | undefined> {
  if (!mediaSignKey) return undefined;
  try {
    const home = env.OPENCLAUDE_HOME ?? path.join(homedir(), ".openclaude");
    const cache = new ThumbnailDiskCache(path.join(home, "media-thumb-cache"));
    await cache.init();
    const stats = cache.stats();
    rootLogger.info("[commercial] media thumbnail cache ready (persistent)", {
      entries: stats.entries,
      totalBytes: stats.totalBytes,
    });
    return cache;
  } catch (err) {
    rootLogger.error("[commercial] thumbnail cache init failed; thumbnails DISABLED", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

export async function bootstrapMailerBridgeAndAuthority(deps: { env: NodeJS.ProcessEnv }) {
  const resendKey = deps.env.RESEND_API_KEY?.trim();
  const mailFrom = deps.env.MAIL_FROM?.trim() || "auth@claudeai.chat";
  const mailer = resendKey ? createResendMailer({ apiKey: resendKey, from: mailFrom }) : stubMailer;
  if (resendKey) console.log(`[commercial] mailer = resend (from=${mailFrom})`);
  else console.log("[commercial] mailer = stub (RESEND_API_KEY 未设置, 验证邮件只打日志)");

  let bridgeSecret: string | undefined;
  try {
    bridgeSecret = loadOrCreateBridgeSecret();
    // eslint-disable-next-line no-console
    console.log("[commercial] v3 bridge secret loaded", { path: DEFAULT_BRIDGE_SECRET_PATH });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[commercial] v3 bridge secret load/create failed; file proxy will be DISABLED", {
      path: DEFAULT_BRIDGE_SECRET_PATH,
      error: (err as Error)?.message ?? String(err),
    });
    bridgeSecret = undefined;
  }

  let mediaSignKey: Buffer | undefined;
  let wechatLiveLinkKey: Buffer | undefined;
  if (bridgeSecret) {
    try {
      mediaSignKey = deriveMediaSignKey(bridgeSecret);
      // eslint-disable-next-line no-console
      console.log("[commercial] v3 media signing key derived");
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[commercial] media sign key derivation failed; signed URL DISABLED", {
        error: (err as Error)?.message ?? String(err),
      });
      mediaSignKey = undefined;
    }
    try {
      wechatLiveLinkKey = deriveWechatLiveLinkKey(bridgeSecret);
      // eslint-disable-next-line no-console
      console.log("[commercial] v3 wechat live link key derived");
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[commercial] wechat live key derivation failed; live links DISABLED", {
        error: (err as Error)?.message ?? String(err),
      });
      wechatLiveLinkKey = undefined;
    }
  }

  const thumbnailCache = await initOptionalThumbnailCache(deps.env, mediaSignKey);
  const modelAuthorityFlag = deps.env.OC_MODEL_AUTHORITY === "1";
  const modelAuthorityProvisionRequired =
    modelAuthorityFlag && deps.env.OC_MODEL_AUTHORITY_PROVISION_REQUIRED !== "0";
  let modelAuthoritySigner: AuthoritySigner | undefined;
  let modelCatalogCache: ModelCatalogCache | undefined;
  if (modelAuthorityFlag) {
    await assertModelCatalogAdminPoolConfigured();
    modelAuthoritySigner = AuthoritySigner.loadOrCreate();
    modelCatalogCache = await getModelCatalogCache();
    // eslint-disable-next-line no-console
    console.log("[commercial] model authority ENABLED", {
      activeKeyId: modelAuthoritySigner.activeKeyId,
      keyIds: modelAuthoritySigner.keyIds.length,
      securityEpoch: modelCatalogCache.current().securityEpoch.toString(),
      executionRevision: modelCatalogCache.current().executionRevision.slice(0, 12),
    });
  }

  const artifactBlobStore = initMasterArtifactBlobStoreForBootstrap({
    openClaudeHome: deps.env.OPENCLAUDE_HOME ?? path.join(homedir(), ".openclaude"),
    casRootDir: deps.env.OC_ARTIFACT_CAS_ROOT,
    pgPool: getPool(),
    bridgeSecret,
    env: deps.env,
  });
  setActiveMasterArtifactBlobStore(artifactBlobStore);

  return {
    mailer,
    bridgeSecret,
    mediaSignKey,
    wechatLiveLinkKey,
    thumbnailCache,
    artifactBlobStore,
    modelAuthorityProvisionRequired,
    modelAuthoritySigner,
    modelCatalogCache,
  };
}
