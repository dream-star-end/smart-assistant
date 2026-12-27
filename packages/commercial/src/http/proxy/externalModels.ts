/**
 * Unified model discovery & resolution for the Developer API surface:
 *   - `GET /api/me/api-keys/models` (JWT auth, rich catalog + pricing + endpoint metadata)
 *   - `GET /api/v1/models`, `GET /api/v1/models/:id` (OpenAI + Anthropic dual shape)
 *   - `GET /api/anthropic/v1/models` (Anthropic legacy alias)
 *   - `GET /api/v1beta/models`, `GET /api/v1beta/models/:id` (Gemini shape; + `/api/gemini/v1beta/*`)
 *
 * Dynamically projects from `ModelCatalogSnapshot` (active rows) + `ModelPricing` + `canUseModel`,
 * falling back cleanly to `PricingCache` when `modelCatalog` is not wired (e.g. unit tests).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ANTIGRAVITY_ENGINE_MODELS,
  CODEX_ENGINE_MODEL_IDS,
  CURSOR_ENGINE_MODEL_IDS,
  STATIC_KEY_INBOUND_MODEL_IDS,
  cursorFamilyPublicLabel,
  cursorModelById,
  findRouteProviderForModel,
  isOpenCodeGoChatUpstream,
  isOpenCodeGoResponsesUpstream,
  modelReasoningPolicy,
  publicCursorFamilyModelId,
  staticProviderSupportsVision,
} from "@openclaude/protocol";
import type { Logger } from "../../logging/logger.js";
import { IdentityError } from "../../types/proxyIdentityError.js";
import type { ProxyIdentity } from "../../auth/proxyIdentity.js";
import type { UserModelAuthz, UserModelAuthzLoader } from "../../auth/userModelAuthz.js";
import type { ModelCatalogSnapshot, ModelEngine, UserModelScope } from "../../billing/modelCatalog.js";
import type { ModelPricing, PricingCache } from "../../billing/pricing.js";
import { canUseModel } from "../../billing/authzModels.js";
import type { CatalogSource } from "../internalModelCatalog.js";
import { ensureRequestId, REQUEST_ID_HEADER } from "../util.js";
import { sendJsonError } from "./shared.js";
import { GEMINI_GO_MODEL } from "./geminiGoBridge.js";

export type DeveloperApiModelFamily = "gpt" | "gemini" | "claude" | "other";
export type DeveloperApiNativeProtocol =
  | "openai_chat"
  | "openai_responses"
  | "anthropic"
  | "gemini";

export interface DeveloperApiModelInfo {
  id: string;
  canonical_id: string;
  aliases: string[];
  display_name: string;
  family: DeveloperApiModelFamily;
  native_protocol: DeveloperApiNativeProtocol;
  context_window: number | null;
  supports_vision: boolean;
  supports_thinking: boolean;
  supports_tools: boolean;
  reasoning_levels: string[];
  pricing: {
    input_per_mtok: number;
    output_per_mtok: number;
    cache_read_per_mtok: number;
    cache_write_per_mtok: number;
    multiplier: string;
  };
}

export interface ExternalModelDescriptor {
  info: DeveloperApiModelInfo;
  engine: ModelEngine;
  providerId: string | null;
  upstreamModelId: string;
  defaultEffort: string | null;
  sortOrder: number;
  pricingRow: ModelPricing;
}

export interface ExternalModelsHandlerDeps {
  /** Shared with the gateway strategy so "which key works" never diverges. */
  resolveIdentity: (req: IncomingMessage) => Promise<ProxyIdentity>;
  pricing: PricingCache;
  modelCatalog?: CatalogSource;
  loadUserModelAuthz: UserModelAuthzLoader;
  /** `owned_by` value in the OpenAI-shaped rows (brand, not engine). */
  ownedBy: string;
  /** Whether official `pool_api_keys(service='anthropic')` is configured. */
  isAnthropicApiKeyConfigured?: () => boolean;
  /** Whether legacy Cursor external relay is mounted. */
  includeCursor?: boolean;
  logger?: Logger;
}

export interface ExternalModelEntry {
  id: string;
  /** Anthropic models API discriminator. */
  type: "model";
  /** OpenAI models API discriminator. */
  object: "model";
  display_name: string;
  owned_by: string;
  created: number;
  created_at: string;
}

export interface ExternalModelsResponse {
  object: "list";
  data: ExternalModelEntry[];
  has_more: false;
  first_id: string | null;
  last_id: string | null;
}

export interface GeminiModelEntry {
  name: string;
  baseModelId: string;
  version: string;
  displayName: string;
  description: string;
  inputTokenLimit: number;
  outputTokenLimit: number;
  supportedGenerationMethods: string[];
}

export interface GeminiModelsResponse {
  models: GeminiModelEntry[];
}

export type ExternalModelsHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const CATALOG_EPOCH_ISO = "2026-09-01T00:00:00Z";
const CATALOG_EPOCH_SECONDS = Math.floor(Date.parse(CATALOG_EPOCH_ISO) / 1000);
const DEFAULT_GEMINI_INPUT_LIMIT = 1_048_576;
const DEFAULT_GEMINI_OUTPUT_LIMIT = 65_536;

export interface ProjectDeveloperApiModelsOptions {
  pricing?: PricingCache;
  catalogSnapshot?: ModelCatalogSnapshot | null;
  authz: UserModelAuthz;
  uid?: string | number | bigint | null;
  /** True only when `pool_api_keys(service='anthropic')` is configured. */
  anthropicApiKeyConfigured?: boolean;
  /** Include cursor-engine models (default true for backward compatibility). */
  includeCursor?: boolean;
  /** Optional per-key allowed_models whitelist filter. */
  allowedModels?: readonly string[] | null;
}

export function cleanPublicDisplayName(displayName: string): string {
  return displayName
    .replace(/\s*\(Antigravity\)\s*$/i, "")
    .replace(/\s*\(Remote\)\s*$/i, "")
    .trim();
}

// One external presentation contract for both catalog rows and pricing-only
// discovery. Fallback hints do not override the catalog's explicit capabilities.
type DiscoveryPolicy = {
  driver: "static" | "codex" | "antigravity";
  priority: number;
  publicName: "canonical" | "cursor-family";
  family: DeveloperApiModelFamily | null;
  protocol: DeveloperApiNativeProtocol | "provider";
  exposure: "normal" | "hidden" | "no-orchestrator" | "cursor-opt-out";
  fallbackProvider: string;
  fallbackVision: boolean;
  thinking: "explicit" | "always" | "fallback";
};

const ordinary: DiscoveryPolicy = {
  driver: "static", priority: 9, publicName: "canonical", family: null, protocol: "anthropic", exposure: "normal",
  fallbackProvider: "anthropic", fallbackVision: false, thinking: "explicit",
};
const hidden: DiscoveryPolicy = { ...ordinary, exposure: "hidden" };

// Map compares wire values without string coercion, inherited keys or treating
// an unrecognized engine as CCB (which would apply CCB-only provider rules).
const discoveryPolicies: ReadonlyMap<unknown, DiscoveryPolicy> = new Map(Object.entries({
  ccb: { ...ordinary, priority: 1, protocol: "provider" },
  codex: {
    ...ordinary, driver: "codex", priority: 1, family: "gpt", protocol: "openai_responses",
    fallbackProvider: "codex", fallbackVision: true, thinking: "fallback",
  },
  antigravity: {
    ...ordinary, driver: "antigravity", priority: 1, protocol: "gemini", exposure: "no-orchestrator",
    fallbackProvider: "antigravity", fallbackVision: true, thinking: "always",
  },
  cursor: {
    ...ordinary, priority: 5, publicName: "cursor-family", exposure: "cursor-opt-out",
    fallbackProvider: "cursor", fallbackVision: true,
  },
  zcode: hidden,
  grok: hidden,
  pi: hidden,
} satisfies Record<ModelEngine, DiscoveryPolicy>));

function discoveryPolicy(engine: ModelEngine): DiscoveryPolicy {
  return discoveryPolicies.get(engine) ?? ordinary;
}

/** Driver choice is not the public wire protocol (e.g. OpenCodeGo can expose Gemini). */
export function externalModelDriver(engine: ModelEngine): DiscoveryPolicy["driver"] {
  return discoveryPolicy(engine).driver;
}

type ProviderProjection = {
  excluded: boolean;
  requiresOfficialKey: boolean;
  protocol: (upstream: string) => DeveloperApiNativeProtocol;
};
const standardProvider: ProviderProjection = {
  excluded: false, requiresOfficialKey: false, protocol: () => "anthropic",
};
const providerProjections = new Map<unknown, ProviderProjection>([
  ["box_cli", { ...standardProvider, excluded: true }],
  ["anthropic", { ...standardProvider, requiresOfficialKey: true }],
  ["opencodego", {
    ...standardProvider,
    protocol(upstreamModelId: string): DeveloperApiNativeProtocol {
      if (upstreamModelId.toLowerCase() === GEMINI_GO_MODEL) return "gemini";
      if (isOpenCodeGoResponsesUpstream(upstreamModelId)) return "openai_responses";
      if (isOpenCodeGoChatUpstream(upstreamModelId)) return "openai_chat";
      return "anthropic";
    },
  }],
]);

export function derivePublicModelId(
  canonicalId: string,
  engine: ModelEngine,
): { publicId: string; aliases: string[] } {
  if (discoveryPolicy(engine).publicName === "cursor-family") {
    const publicId = publicCursorFamilyModelId(canonicalId);
    return {
      publicId,
      aliases: publicId === canonicalId ? [] : [canonicalId],
    };
  }
  if (canonicalId.startsWith("antigravity-")) {
    const withoutPrefix = canonicalId.slice("antigravity-".length);
    if (withoutPrefix.endsWith("-remote")) {
      const publicId = withoutPrefix.slice(0, -"-remote".length);
      return { publicId, aliases: [canonicalId, withoutPrefix] };
    }
    return { publicId: withoutPrefix, aliases: [canonicalId] };
  }
  if (canonicalId.endsWith("-remote")) {
    const publicId = canonicalId.slice(0, -"-remote".length);
    return { publicId, aliases: [canonicalId] };
  }
  return { publicId: canonicalId, aliases: [] };
}

export function inferModelFamily(
  publicId: string,
  engine: ModelEngine,
): DeveloperApiModelFamily {
  const family = discoveryPolicy(engine).family;
  if (family) return family;
  const lower = publicId.toLowerCase();
  if (
    lower.startsWith("gpt-") ||
    lower.startsWith("opencode-gpt-") ||
    /^o[134](?:-|$)/.test(lower) ||
    lower.startsWith("codex-")
  ) {
    return "gpt";
  }
  if (lower.includes("gemini")) return "gemini";
  if (
    lower.includes("claude") ||
    lower.includes("sonnet") ||
    lower.includes("opus") ||
    lower.includes("haiku") ||
    lower.includes("fable")
  ) {
    return "claude";
  }
  return "other";
}

export function inferNativeProtocol(
  engine: ModelEngine,
  providerId: string | null,
  upstreamModelId: string,
): DeveloperApiNativeProtocol {
  const protocol = discoveryPolicy(engine).protocol;
  return protocol === "provider"
    ? (providerProjections.get(providerId) ?? standardProvider).protocol(upstreamModelId)
    : protocol;
}

function isExcludedFromDeveloperApi(
  canonicalId: string,
  engine: ModelEngine,
  providerId: string | null,
  opts: { anthropicApiKeyConfigured?: boolean; includeCursor?: boolean },
): boolean {
  const lower = canonicalId.toLowerCase();
  const provider = providerProjections.get(providerId) ?? standardProvider;
  if (provider.excluded || lower.startsWith("box-") || lower.startsWith("cc5-")) return true;
  const policy = discoveryPolicy(engine);
  if (policy.exposure === "hidden") return true;
  if (policy.exposure === "no-orchestrator" && lower.includes("orchestrator")) return true;
  if (policy.exposure === "cursor-opt-out" && opts.includeCursor === false) return true;
  return policy.protocol === "provider" && provider.requiresOfficialKey && opts.anthropicApiKeyConfigured !== true;
}

function enginePriority(engine: ModelEngine, isRemote: boolean): number {
  return discoveryPolicy(engine).priority + (isRemote ? 10 : 0);
}

function pricingToPublicJson(row: ModelPricing): DeveloperApiModelInfo["pricing"] {
  return {
    input_per_mtok: Number(row.input_per_mtok),
    output_per_mtok: Number(row.output_per_mtok),
    cache_read_per_mtok: Number(row.cache_read_per_mtok),
    cache_write_per_mtok: Number(row.cache_write_per_mtok),
    multiplier: row.multiplier,
  };
}

function normalizeModelLookupKey(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
  return stripped.toLowerCase();
}

export function isModelAllowedByKeyWhitelist(
  model: ExternalModelDescriptor,
  allowedModels: readonly string[] | null | undefined,
  requestedModel?: string,
): boolean {
  if (!allowedModels || allowedModels.length === 0) return true;
  const allowSet = new Set(allowedModels.map(normalizeModelLookupKey));
  if (allowSet.has(model.info.id.toLowerCase())) return true;
  if (allowSet.has(model.info.canonical_id.toLowerCase())) return true;
  for (const alias of model.info.aliases) {
    if (allowSet.has(alias.toLowerCase())) return true;
  }
  if (requestedModel && allowSet.has(normalizeModelLookupKey(requestedModel))) return true;
  return false;
}

export function toPublicDeveloperApiModel(desc: ExternalModelDescriptor): DeveloperApiModelInfo {
  const { info } = desc;
  return {
    id: info.id,
    canonical_id: info.canonical_id,
    aliases: [...info.aliases],
    display_name: info.display_name,
    family: info.family,
    native_protocol: info.native_protocol,
    context_window: info.context_window,
    supports_vision: info.supports_vision,
    supports_thinking: info.supports_thinking,
    supports_tools: info.supports_tools,
    reasoning_levels: [...info.reasoning_levels],
    pricing: { ...info.pricing },
  };
}

/**
 * Dynamic projection of all Developer-API-eligible models for a user.
 * Prefers `catalogSnapshot` (active catalog rows + pricing + canUseModel); falls back to
 * `pricing` when `catalogSnapshot` is absent (e.g. isolated unit tests).
 */
export function projectDeveloperApiModels(
  opts: ProjectDeveloperApiModelsOptions,
): ExternalModelDescriptor[] {
  const uid = opts.uid ?? opts.authz.uid ?? 0;
  const scope: UserModelScope = {
    uid,
    role: opts.authz.role,
    grantedModelIds: opts.authz.grantedModelIds,
    deniedModelIds: opts.authz.deniedModelIds,
    userPlanTier: opts.authz.userPlanTier ?? null,
    orgPlanCode: opts.authz.orgPlanCode ?? null,
  };

  const byPublicId = new Map<
    string,
    { desc: ExternalModelDescriptor; priority: number }
  >();

  const registerCandidate = (
    desc: ExternalModelDescriptor,
    isRemote: boolean,
  ): void => {
    const publicId = desc.info.id;
    const prio = enginePriority(desc.engine, isRemote);
    const existing = byPublicId.get(publicId);
    if (!existing) {
      byPublicId.set(publicId, { desc, priority: prio });
      return;
    }
    // Merge aliases & keep lowest sort order.
    const mergedAliases = new Set<string>([
      ...existing.desc.info.aliases,
      ...desc.info.aliases,
    ]);
    if (desc.info.canonical_id !== publicId) {
      mergedAliases.add(desc.info.canonical_id);
    }
    if (existing.desc.info.canonical_id !== publicId) {
      mergedAliases.add(existing.desc.info.canonical_id);
    }
    mergedAliases.delete(publicId);

    const minSort = Math.min(existing.desc.sortOrder, desc.sortOrder);
    if (prio < existing.priority) {
      byPublicId.set(publicId, {
        priority: prio,
        desc: {
          ...desc,
          sortOrder: minSort,
          info: { ...desc.info, aliases: [...mergedAliases].sort() },
        },
      });
    } else {
      existing.desc = {
        ...existing.desc,
        sortOrder: minSort,
        info: { ...existing.desc.info, aliases: [...mergedAliases].sort() },
      };
    }
  };

  if (opts.catalogSnapshot) {
    const snapshot = opts.catalogSnapshot;
    const rows = snapshot.listForUser(scope);
    const reverseAliases = new Map<string, string[]>();
    const userAliases = snapshot.aliasesForUser(scope);
    for (const [alias, canonical] of Object.entries(userAliases)) {
      const list = reverseAliases.get(canonical) ?? [];
      list.push(alias);
      reverseAliases.set(canonical, list);
    }

    for (const row of rows) {
      if (
        isExcludedFromDeveloperApi(row.modelId, row.engine, row.providerId, {
          anthropicApiKeyConfigured: opts.anthropicApiKeyConfigured,
          includeCursor: opts.includeCursor,
        })
      ) {
        continue;
      }
      const pricingRow = snapshot.billingPricingFor(row.modelId);
      if (!pricingRow || !pricingRow.enabled) continue;

      let resolvedExec: ReturnType<ModelCatalogSnapshot["resolve"]> = null;
      try {
        resolvedExec = snapshot.resolve(row.modelId);
      } catch {
        continue;
      }
      if (!resolvedExec) continue;

      const { publicId, aliases: derivedAliases } = derivePublicModelId(
        row.modelId,
        row.engine,
      );
      const aliasSet = new Set<string>(derivedAliases);
      for (const a of reverseAliases.get(row.modelId) ?? []) {
        if (a !== publicId) aliasSet.add(a);
      }
      aliasSet.delete(publicId);

      let displayName = cleanPublicDisplayName(row.displayName);
      if (discoveryPolicy(row.engine).publicName === "cursor-family") {
        const cm = cursorModelById(row.modelId);
        if (cm && cm.effort !== null) {
          displayName = cursorFamilyPublicLabel(cm.family, cm.fast);
        }
      }

      const reasoningLevels = [...row.supportedEfforts];
      const supportsThinking =
        row.supportsThinking || reasoningLevels.length > 0 || discoveryPolicy(row.engine).thinking === "always";

      const desc: ExternalModelDescriptor = {
        engine: row.engine,
        providerId: row.providerId,
        upstreamModelId: resolvedExec.upstreamModelId,
        defaultEffort: row.defaultEffort,
        sortOrder: row.sortOrder,
        pricingRow,
        info: {
          id: publicId,
          canonical_id: row.modelId,
          aliases: [...aliasSet].sort(),
          display_name: displayName,
          family: inferModelFamily(publicId, row.engine),
          native_protocol: inferNativeProtocol(
            row.engine,
            row.providerId,
            resolvedExec.upstreamModelId,
          ),
          context_window: row.contextWindow,
          supports_vision: row.supportsVision,
          supports_thinking: supportsThinking,
          supports_tools: true,
          reasoning_levels: reasoningLevels,
          pricing: pricingToPublicJson(pricingRow),
        },
      };

      registerCandidate(desc, row.modelId.endsWith("-remote") || row.placement === "remote_pool");
    }
  } else if (opts.pricing) {
    const pricing = opts.pricing;
    // Collect known models from pricing cache (fallback path when catalog snapshot is absent).
    const candidateIds = new Set<string>();
    const maybeListAll = (pricing as unknown as { listAll?: () => ModelPricing[] }).listAll;
    if (typeof maybeListAll === "function") {
      for (const r of maybeListAll.call(pricing)) {
        candidateIds.add(r.model_id);
      }
    } else {
      for (const id of CURSOR_ENGINE_MODEL_IDS) candidateIds.add(id);
      for (const id of CODEX_ENGINE_MODEL_IDS) candidateIds.add(id);
      for (const m of ANTIGRAVITY_ENGINE_MODELS) candidateIds.add(m.id);
      for (const id of STATIC_KEY_INBOUND_MODEL_IDS) candidateIds.add(id);
      for (const id of [
        "gpt-5.6-astra",
        "gpt-5.4",
        "gpt-5.3-codex",
        "gpt-5.2-codex",
        "claude-opus-4-7",
        "claude-sonnet-4-6",
      ]) {
        candidateIds.add(id);
      }
    }

    for (const modelId of candidateIds) {
      const row = pricing.get(modelId);
      if (!row || !row.enabled) continue;
      const allowed = canUseModel(
        { pricing },
        {
          uid,
          role: opts.authz.role,
          grantedModelIds: opts.authz.grantedModelIds,
          deniedModelIds: opts.authz.deniedModelIds,
          modelId,
          userPlanTier: opts.authz.userPlanTier ?? null,
          orgPlanCode: opts.authz.orgPlanCode ?? null,
        },
      );
      if (!allowed) continue;

      const staticSpec = findRouteProviderForModel(modelId);
      const isCursor = cursorModelById(modelId) !== undefined;
      const agEntry = ANTIGRAVITY_ENGINE_MODELS.find(
        (m) => m.id === modelId || `${m.id}-remote` === modelId,
      );
      const isAntigravity = agEntry !== undefined || modelId.startsWith("antigravity-");
      const isCodex =
        !staticSpec &&
        !isCursor &&
        !isAntigravity &&
        /^(?:gpt-|o[134]-|codex-)/i.test(modelId);

      const engine: ModelEngine = isCursor
        ? "cursor"
        : isAntigravity
          ? "antigravity"
          : isCodex
            ? "codex"
            : "ccb";
      const policy = discoveryPolicy(engine);
      const providerId: string | null = staticSpec ? staticSpec.id : policy.fallbackProvider;

      if (
        isExcludedFromDeveloperApi(modelId, engine, providerId, {
          anthropicApiKeyConfigured: opts.anthropicApiKeyConfigured,
          includeCursor: opts.includeCursor,
        })
      ) {
        continue;
      }

      const upstreamModelId = staticSpec?.upstreamModelForRequest
        ? staticSpec.upstreamModelForRequest(modelId)
        : modelId;

      const { publicId, aliases } = derivePublicModelId(modelId, engine);
      let displayName = cleanPublicDisplayName(row.display_name);
      if (policy.publicName === "cursor-family") {
        const cm = cursorModelById(modelId);
        if (cm && cm.effort !== null) {
          displayName = cursorFamilyPublicLabel(cm.family, cm.fast);
        }
      }

      const reasoningLevels: string[] = agEntry
        ? [...agEntry.efforts]
        : [...modelReasoningPolicy(modelId).supported];
      const supportsVision = staticSpec
        ? staticProviderSupportsVision(staticSpec, upstreamModelId)
        : policy.fallbackVision;
      const supportsThinking =
        reasoningLevels.length > 0 || policy.thinking !== "explicit";

      const desc: ExternalModelDescriptor = {
        engine,
        providerId,
        upstreamModelId,
        defaultEffort: row.default_effort,
        sortOrder: row.sort_order,
        pricingRow: row,
        info: {
          id: publicId,
          canonical_id: modelId,
          aliases,
          display_name: displayName,
          family: inferModelFamily(publicId, engine),
          native_protocol: inferNativeProtocol(engine, providerId, upstreamModelId),
          context_window: staticSpec?.maxInputTokens ?? null,
          supports_vision: supportsVision,
          supports_thinking: supportsThinking,
          supports_tools: true,
          reasoning_levels: reasoningLevels,
          pricing: pricingToPublicJson(row),
        },
      };

      registerCandidate(desc, modelId.endsWith("-remote"));
    }
  }

  let results = [...byPublicId.values()].map((v) => v.desc);
  if (opts.allowedModels && opts.allowedModels.length > 0) {
    results = results.filter((m) => isModelAllowedByKeyWhitelist(m, opts.allowedModels));
  }
  results.sort(
    (a, b) => a.sortOrder - b.sortOrder || a.info.id.localeCompare(b.info.id),
  );
  return results;
}

export type ResolveExternalModelResult =
  | { ok: true; model: ExternalModelDescriptor }
  | { ok: false; reason: "MODEL_NOT_FOUND" }
  | { ok: false; reason: "MODEL_NOT_ALLOWED_FOR_KEY"; model: ExternalModelDescriptor };

/**
 * Resolve a caller-supplied model ID against the user's authorized Developer API models.
 * Supports:
 *   - short public ID (`gemini-4-neon`, `gpt-6.2-astra`, `MiniMax-M4`)
 *   - full canonical ID (`antigravity-gemini-4-neon`, `gpt-6.2-astra-remote`)
 *   - catalog aliases
 *   - Gemini `models/<id>` prefix
 *   - per-key `allowedModels` whitelist enforcement
 */
export function resolveExternalModel(input: {
  requestedModel: string;
  models: readonly ExternalModelDescriptor[];
  allowedModels?: readonly string[] | null;
}): ResolveExternalModelResult {
  const raw = input.requestedModel.trim();
  if (!raw) return { ok: false, reason: "MODEL_NOT_FOUND" };

  const stripped = raw.startsWith("models/") ? raw.slice("models/".length) : raw;
  const lower = stripped.toLowerCase();

  let matched: ExternalModelDescriptor | undefined;

  // 1. Exact id match (case-sensitive then case-insensitive)
  matched = input.models.find((m) => m.info.id === stripped);
  if (!matched) {
    matched = input.models.find((m) => m.info.id.toLowerCase() === lower);
  }
  // 2. Canonical ID match
  if (!matched) {
    matched = input.models.find(
      (m) => m.info.canonical_id === stripped || m.info.canonical_id.toLowerCase() === lower,
    );
  }
  // 3. Alias match
  if (!matched) {
    matched = input.models.find((m) =>
      m.info.aliases.some((a) => a === stripped || a.toLowerCase() === lower),
    );
  }
  // 4. Cursor effort-suffixed alias match (e.g., fable-5.1-high → fable-5.1)
  if (!matched) {
    const withoutEffort = lower.replace(/-(?:low|medium|high|xhigh|max)(-fast)?$/, "$1");
    if (withoutEffort !== lower) {
      matched = input.models.find(
        (m) => discoveryPolicy(m.engine).publicName === "cursor-family" && m.info.id.toLowerCase() === withoutEffort,
      );
    }
  }

  if (!matched) {
    return { ok: false, reason: "MODEL_NOT_FOUND" };
  }

  if (!isModelAllowedByKeyWhitelist(matched, input.allowedModels, stripped)) {
    return { ok: false, reason: "MODEL_NOT_ALLOWED_FOR_KEY", model: matched };
  }

  return { ok: true, model: matched };
}

export function descriptorToOpenAiEntry(
  desc: ExternalModelDescriptor,
  ownedBy: string,
): ExternalModelEntry {
  return {
    id: desc.info.id,
    type: "model",
    object: "model",
    display_name: desc.info.display_name,
    owned_by: ownedBy,
    created: CATALOG_EPOCH_SECONDS,
    created_at: CATALOG_EPOCH_ISO,
  };
}

export function descriptorToGeminiEntry(desc: ExternalModelDescriptor): GeminiModelEntry {
  return {
    name: `models/${desc.info.id}`,
    baseModelId: desc.info.id,
    version: "1.0",
    displayName: desc.info.display_name,
    description: desc.info.display_name,
    inputTokenLimit: desc.info.context_window ?? DEFAULT_GEMINI_INPUT_LIMIT,
    outputTokenLimit: DEFAULT_GEMINI_OUTPUT_LIMIT,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
  };
}

export function formatOpenAiModelsList(
  models: readonly ExternalModelDescriptor[],
  ownedBy: string,
): ExternalModelsResponse {
  const data = models.map((m) => descriptorToOpenAiEntry(m, ownedBy));
  return {
    object: "list",
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
  };
}

export function formatGeminiModelsList(
  models: readonly ExternalModelDescriptor[],
): GeminiModelsResponse {
  return {
    models: models.map(descriptorToGeminiEntry),
  };
}

/**
 * Pure projection helper (kept backward-compatible for unit tests; now projects all
 * Developer-API-eligible models across catalog/pricing).
 */
export function projectExternalModels(
  pricing: PricingCache,
  authz: Awaited<ReturnType<UserModelAuthzLoader>>,
  ownedBy: string,
  uid?: string | number | bigint | null,
  opts?: {
    catalogSnapshot?: ModelCatalogSnapshot | null;
    anthropicApiKeyConfigured?: boolean;
    includeCursor?: boolean;
    allowedModels?: readonly string[] | null;
  },
): ExternalModelEntry[] {
  const projected = projectDeveloperApiModels({
    pricing,
    catalogSnapshot: opts?.catalogSnapshot,
    authz,
    uid,
    anthropicApiKeyConfigured: opts?.anthropicApiKeyConfigured,
    includeCursor: opts?.includeCursor,
    allowedModels: opts?.allowedModels,
  });
  return projected.map((m) => descriptorToOpenAiEntry(m, ownedBy));
}

function parseModelsPath(pathname: string): {
  isGemini: boolean;
  singleModelId: string | null;
} {
  const geminiPrefix = pathname.startsWith("/api/gemini/v1beta/models")
    ? "/api/gemini/v1beta/models"
    : pathname.startsWith("/api/v1beta/models")
      ? "/api/v1beta/models"
      : null;
  if (geminiPrefix) {
    const rest = pathname.slice(geminiPrefix.length);
    if (rest === "" || rest === "/") {
      return { isGemini: true, singleModelId: null };
    }
    const id = decodeURIComponent(rest.replace(/^\/+/, ""));
    return { isGemini: true, singleModelId: id || null };
  }

  const openaiPrefix = pathname.startsWith("/api/anthropic/v1/models")
    ? "/api/anthropic/v1/models"
    : "/api/v1/models";
  const rest = pathname.startsWith(openaiPrefix) ? pathname.slice(openaiPrefix.length) : "";
  if (rest === "" || rest === "/") {
    return { isGemini: false, singleModelId: null };
  }
  const id = decodeURIComponent(rest.replace(/^\/+/, ""));
  return { isGemini: false, singleModelId: id || null };
}

export function makeExternalModelsHandler(deps: ExternalModelsHandlerDeps): ExternalModelsHandler {
  return async (req, res) => {
    const requestId = ensureRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const log = deps.logger?.child({ requestId, route: "__external_models__" });

    if (req.method !== "GET") {
      sendJsonError(res, 405, "METHOD_NOT_ALLOWED", "use GET", requestId, { allow: "GET" });
      return;
    }

    const parsedUrl = new URL(req.url ?? "/api/v1/models", `http://${req.headers.host ?? "x.invalid"}`);
    const { isGemini, singleModelId } = parseModelsPath(parsedUrl.pathname);

    let identity: ProxyIdentity;
    try {
      identity = await deps.resolveIdentity(req);
    } catch (err) {
      if (err instanceof IdentityError) {
        log?.warn("external_models_identity_failed", { errcode: err.code, detail: err.message });
        if (isGemini) {
          res.statusCode = 401;
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(
            JSON.stringify({
              error: {
                code: 401,
                message: "API key verification failed",
                status: "UNAUTHENTICATED",
              },
            }),
          );
          return;
        }
        sendJsonError(res, 401, "UNAUTHORIZED", "API key verification failed", requestId);
        return;
      }
      throw err;
    }

    let catalogSnapshot: ModelCatalogSnapshot | null = null;
    if (deps.modelCatalog) {
      try {
        catalogSnapshot = deps.modelCatalog.assertFreshCached
          ? await deps.modelCatalog.assertFreshCached(2_000)
          : await deps.modelCatalog.assertFresh();
      } catch (err) {
        log?.warn("external_models_catalog_fallback", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const authz = await deps.loadUserModelAuthz(identity.uid, catalogSnapshot?.securityEpoch);
    const models = projectDeveloperApiModels({
      pricing: deps.pricing,
      catalogSnapshot,
      authz,
      uid: identity.uid,
      anthropicApiKeyConfigured: deps.isAnthropicApiKeyConfigured?.() ?? false,
      includeCursor: deps.includeCursor,
      allowedModels: identity.apiKey?.allowedModels ?? null,
    });

    if (singleModelId !== null) {
      const resolved = resolveExternalModel({
        requestedModel: singleModelId,
        models,
        allowedModels: identity.apiKey?.allowedModels ?? null,
      });
      if (!resolved.ok) {
        res.statusCode = 404;
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "no-store");
        if (isGemini) {
          res.end(
            JSON.stringify({
              error: {
                code: 404,
                message: `Model '${singleModelId}' not found`,
                status: "NOT_FOUND",
              },
            }),
          );
        } else {
          sendJsonError(res, 404, "MODEL_NOT_FOUND", `Model '${singleModelId}' not found`, requestId);
        }
        return;
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(
        JSON.stringify(
          isGemini
            ? descriptorToGeminiEntry(resolved.model)
            : descriptorToOpenAiEntry(resolved.model, deps.ownedBy),
        ),
      );
      return;
    }

    const body = isGemini
      ? formatGeminiModelsList(models)
      : formatOpenAiModelsList(models, deps.ownedBy);

    log?.info("external_models_listed", {
      uid: identity.uid.toString(),
      count: models.length,
      format: isGemini ? "gemini" : "openai",
    });
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(body));
  };
}
