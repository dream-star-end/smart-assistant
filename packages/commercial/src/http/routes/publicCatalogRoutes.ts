import type { IncomingMessage, ServerResponse } from "node:http";
import { findRouteProviderForModel, turnLanePolicy } from "@openclaude/protocol";
import { isLegacyCodexVisionTwin, readRemoteCodexOptions } from "../../account-pool/codexRemoteProfile.js";
import { isCommercialRemotePoolEnabled, resolveRemotePoolV4Gate } from "../../account-pool/remotePool/remotePoolV4Gate.js";
import { getPool } from "../../db/index.js";
import { projectLockedModels, projectPublicModels } from "../../billing/modelPublicProjection.js";
import {
  CatalogUnknownError,
  type ModelCatalogSnapshot,
  type UserModelScope,
} from "../../billing/modelCatalog.js";
import type { PublicModel } from "../../billing/pricing.js";
import { getDegradedProviders } from "../../admin/providerHealthGate.js";
import { verifyCommercialJwtSync, type CommercialJwtClaims } from "../../auth/jwtSync.js";
import { configRegistry } from "../../configRegistry/index.js";
import { rootLogger } from "../../logging/logger.js";
import { getSessionCookieToken } from "../authHelpers.js";
import { HttpError, sendJson } from "../util.js";
import type { CommercialHttpDeps } from "./shared.js";

/** 匿名 /api/public/models 的展示面 fence 微缓存窗口(方案 §1.2:安全/计费面禁缓存,展示面许)。 */
const PUBLIC_MODELS_FENCE_TTL_MS = 2_000;

function extractOptionalPublicModelClaims(
  req: IncomingMessage,
  jwtSecret: string | Uint8Array,
): CommercialJwtClaims | null {
  const authHeader = req.headers.authorization;
  const token = typeof authHeader === "string" ? authHeader.replace(/^Bearer\s+/i, "").trim() : "";
  const bearerClaims = token ? verifyCommercialJwtSync(token, jwtSecret) : null;
  if (bearerClaims) return bearerClaims;
  const cookieToken = getSessionCookieToken(req);
  if (cookieToken && cookieToken !== token) {
    return verifyCommercialJwtSync(cookieToken, jwtSecret);
  }
  return null;
}

function anonymousModelScope(): UserModelScope {
  return {
    uid: 0,
    role: "user",
    grantedModelIds: new Set<string>(),
    userPlanTier: null,
    orgPlanCode: null,
  };
}

async function loadPublicModelScope(
  deps: CommercialHttpDeps,
  claims: CommercialJwtClaims,
  requiredEpoch?: bigint,
): Promise<UserModelScope> {
  if (deps.loadUserModelAuthz) {
    const authz = await deps.loadUserModelAuthz(BigInt(claims.sub), requiredEpoch);
    return {
      uid: claims.sub,
      role: authz.role,
      grantedModelIds: authz.grantedModelIds,
      deniedModelIds: authz.deniedModelIds,
      userPlanTier: authz.userPlanTier ?? null,
      orgPlanCode: authz.orgPlanCode ?? null,
    };
  }
  const { listGrantsForUser } = await import("../../admin/modelGrants.js");
  const grants = await listGrantsForUser(claims.sub);
  return {
    uid: claims.sub,
    role: claims.role,
    grantedModelIds: new Set(grants.map((g) => g.model_id)),
    userPlanTier: null,
    orgPlanCode: null,
  };
}

function annotateDegraded(models: PublicModel[], degraded: ReadonlySet<string>): PublicModel[] {
  if (degraded.size === 0) return models;
  return models.map((m) => {
    const pid = findRouteProviderForModel(m.id)?.id;
    return pid && degraded.has(pid) ? { ...m, degraded: true } : m;
  });
}

/**
 * Local Antigravity turns require the Google OAuth client secret before the
 * master can mint a relay route. The catalog is intentionally independent of
 * process configuration, so without this projection a model remains selectable
 * and fails only after the user presses Send with ANTIGRAVITY_UNAVAILABLE.
 * Remote-pool Antigravity entries are kept usable because they use the remote
 * pool admission path instead of this local OAuth route.
 */
export function annotateUnconfiguredAntigravity<T extends PublicModel>(
  models: T[],
  oauthClientSecret = configRegistry.get<string | undefined>("OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET"),
): T[] {
  if (oauthClientSecret?.trim()) return models;
  return models.map((model) =>
    turnLanePolicy(model.engine).requiresAntigravityOAuth &&
      (model as PublicModel & { placement?: string }).placement !== "remote_pool" &&
      !model.id.endsWith("-remote")
      ? { ...model, degraded: true }
      : model,
  );
}

async function loadFreshCatalogSnapshot(deps: CommercialHttpDeps): Promise<ModelCatalogSnapshot> {
  try {
    return deps.modelCatalog!.assertFreshCached
      ? await deps.modelCatalog!.assertFreshCached(PUBLIC_MODELS_FENCE_TTL_MS)
      : await deps.modelCatalog!.assertFresh();
  } catch (err) {
    const unknown = err instanceof CatalogUnknownError;
    rootLogger.child({ subsys: "publicModels" }).error("catalog_unavailable", {
      unknown,
      err: (err as Error)?.message ?? String(err),
    });
    throw new HttpError(503, "MODEL_CATALOG_UNAVAILABLE", "model catalog unavailable");
  }
}

function parseExecutionEnvQuery(req: IncomingMessage): "desktop" | "cloud" | null {
  try {
    const parsedUrl = new URL(req.url ?? "/", "http://local.invalid");
    const raw = parsedUrl.searchParams.get("execution_env")?.trim().toLowerCase();
    if (raw === "desktop") return "desktop";
    if (raw === "cloud") return "cloud";
    return null;
  } catch {
    return null;
  }
}

/** Call only after user/placement filtering. A picker hint is never a turn grant. */
export async function annotateVerifiedRemoteCodex(
  pool: ReturnType<typeof getPool>, snapshot: ModelCatalogSnapshot,
  twins: ReturnType<typeof projectPublicModels>,
): Promise<void> {
  const vision = new Set<string>();
  const options = await readRemoteCodexOptions(pool, twins.map(m => m.id), id => vision.add(id));
  for (const model of twins) {
    const supported = options.get(model.id);
    if (supported) model.remote_codex_options = supported;
    if (vision.has(model.id) && isLegacyCodexVisionTwin(snapshot.resolve(model.id))) model.supports_vision = true;
  }
}

export async function serveListPublicModels(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CommercialHttpDeps,
  resolveAuthorizedTeamLeaderModel: (isAuthorized: (model: string) => boolean) => string | null,
): Promise<void> {
  if (!deps.pricing && !deps.modelCatalog) {
    throw new HttpError(503, "PRICING_NOT_READY", "pricing cache not initialized");
  }
  const claims = extractOptionalPublicModelClaims(req, deps.jwtSecret);
  const degraded = await getDegradedProviders();
  const executionEnv = parseExecutionEnvQuery(req);
  const desktopOnly = executionEnv === "desktop";

  if (deps.modelCatalog) {
    const snapshot = await loadFreshCatalogSnapshot(deps);
    const effective = claims
      ? await loadPublicModelScope(deps, claims, snapshot.securityEpoch)
      : anonymousModelScope();
    const projectedModels = annotateUnconfiguredAntigravity(projectPublicModels(snapshot, effective, degraded));
    if (claims && !desktopOnly && (deps.isSelfhostV5
      ? resolveRemotePoolV4Gate(true, { uid: claims.sub })
      : isCommercialRemotePoolEnabled(claims.sub))) {
      const twins = projectedModels.filter(m => turnLanePolicy(m.engine).remoteCodexOptions && m.placement === "remote_pool" && !m.degraded);
      if (twins.length) {
        try {
          await annotateVerifiedRemoteCodex(getPool(), snapshot, twins);
        } catch (err) {
          rootLogger.child({ subsys: "publicModels" }).warn("remote_codex_options_unavailable", { err });
        }
      }
    }
    const projectedLocked = projectLockedModels(snapshot, effective);
    const models = desktopOnly
      ? projectedModels.filter((m) => m.placement === "remote_pool")
      : projectedModels;
    const lockedModels = desktopOnly
      ? projectedLocked.filter((m) => m.placement === "remote_pool")
      : projectedLocked;
    const teamLeaderModel = resolveAuthorizedTeamLeaderModel(
      (m) => {
        const canonical = snapshot.aliasToCanonical(m);
        if (desktopOnly && snapshot.resolve(canonical)?.placement !== "remote_pool") {
          return false;
        }
        return Boolean(snapshot.billingPricingFor(m)?.enabled) && snapshot.canUseModel(effective, canonical);
      },
    );
    sendJson(res, 200, {
      models,
      locked_models: lockedModels,
      team_leader_model: teamLeaderModel,
    });
    return;
  }

  const pricing = deps.pricing!;
  const scope = claims ? await loadPublicModelScope(deps, claims) : null;
  const rawModels = scope ? pricing.listForUser(scope) : pricing.listPublic();
  const models = annotateUnconfiguredAntigravity(
    desktopOnly
      ? rawModels.filter(
          (m) =>
            (m as PublicModel & { placement?: string }).placement === "remote_pool" ||
            m.id.endsWith("-remote"),
        )
      : rawModels,
  );
  const visibleIds = new Set(models.map((m) => m.id));
  const teamLeaderModel = resolveAuthorizedTeamLeaderModel((m) => visibleIds.has(m));
  sendJson(res, 200, {
    models: annotateDegraded(models, degraded),
    team_leader_model: teamLeaderModel,
  });
}
