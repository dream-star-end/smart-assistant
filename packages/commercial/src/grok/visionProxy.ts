// Master-side image understanding on Grok 4.7 (grok-build).
//
// This is the backend of the container's oc-figcheck vision review /
// oc-figcheck tools. The Grok engine itself only takes a text prompt, so the
// image never reaches Grok through an engine turn; here the container hands the
// image and the question to the master, and the master calls the official CLI
// chat proxy's Responses API with one borrowed Grok account. Same shape as
// webSearchProxy.ts: the subscription token stays on the master, the container
// only presents its identity token, and no grok-build slot is taken.
//
// Unlike the search fallback this call is billed. It is the user's own model
// usage, at the grok-build catalog price:
//   admit   catalog + per-user model authorization + frozen price, credit
//           reservation, inflight journal row — all before the upstream call
//   settle  usage reported by the upstream response -> usage_records +
//           credit_ledger + journal committed (settleDurableCodexBilling, the
//           same routine every other Grok settle uses)
//   abandon any failure before a usable answer: journal aborted, reservation
//           released, nothing charged
// The container never gets a relay route or a request id it could settle
// itself, so usage is metered by the master from the upstream's own numbers.

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLimitRegistry } from "@openclaude/kernel";
import {
  ANTIGRAVITY_DEFAULT_STRONG_MODEL,
  antigravityCliModelId,
  DEFAULT_CODEX_ENGINE_MODEL,
  GROK_VISION_PATH,
  findRouteProviderForModel,
  grokExecutionUpstream,
  type StaticKeyProviderSpec,
  type StaticProviderId,
  type StaticProviderKeys,
} from "@openclaude/protocol";
import type { Pool } from "pg";
import type { Dispatcher } from "undici";
import { request as undiciRequest } from "undici";
import { z } from "zod";

import { AUTO_DREAM_GEMINI_TARGETS, PILOT_DECISION_MODEL, PILOT_HELIUM_MODEL } from "../platformDefaults.js";
import { directEgressDispatcher } from "../account-pool/egressDispatcher.js";
import { getFreshGrokAccessToken } from "../account-pool/grokOAuth.js";
import {
  ContainerIdentityError,
  verifyContainerIdentity,
  type ContainerIdentityRepo,
} from "../auth/containerIdentity.js";
import { scopeFromAuthz, type UserModelAuthzLoader } from "../auth/userModelAuthz.js";
import { deriveEngineSessionId } from "../billing/codexFinalizer.js";
import { settleDurableCodexBilling } from "../billing/durableCodexBilling.js";
import {
  attributeOpenTurn,
  openTurnDispatchColumns,
  visionOpenTurnCtx,
} from "../billing/openTurnAttribution.js";
import type { ModelCatalogSnapshot } from "../billing/modelCatalog.js";
import { serializeBillingPricing } from "../billing/persistedBillingPricing.js";
import type { PricingCache } from "../billing/pricing.js";
import {
  InsufficientCreditsError,
  estimateMaxCost,
  preCheckWithCost,
  releasePreCheck,
  type PreCheckRedis,
} from "../billing/preCheck.js";
import { abortInflightJournal, readJournalForTakeover, startInflightJournal } from "../billing/proxyBilling.js";
import { query } from "../db/queries.js";
import { classifyGrokRelayStatus } from "../http/internalGrokRelay.js";
import {
  ensureRequestId,
  HttpError,
  readJsonBody,
  REQUEST_ID_HEADER,
  sendError,
  sendJson,
  setSecurityHeaders,
} from "../http/util.js";
import { rootLogger, type Logger } from "../logging/logger.js";
import { readDirectorMessages, readResponses, ResponsesDeltaError, ResponsesStreamError, type ResponsesSource } from "./responsesStream.js";

export { GROK_VISION_PATH };
export const GROK_VISION_UPSTREAM = "https://cli-chat-proxy.grok.com/v1/responses";
/** Product model the vision backend runs on and is billed as. */
export const GROK_VISION_MODEL = "grok-build";
export const STUDIO_CODEX_DIRECTOR = DEFAULT_CODEX_ENGINE_MODEL;
/**
 * Flagship Antigravity vision models allowed as director/vision models (both explicit selection
 * and primary automatic failover when `grok-build` is unavailable, prioritized before static-key
 * fallbacks). Weak/flash/free models must never be added here.
 */
export const FALLBACK_FLAGSHIP_ANTIGRAVITY_MODELS = [ANTIGRAVITY_DEFAULT_STRONG_MODEL] as const;
/**
 * Flagship static-key vision models allowed as secondary automatic failover when neither
 * `grok-build` nor an Antigravity flagship model is available. Ordered by capability;
 * weak/flash/free models must never be added here.
 */
export const FALLBACK_FLAGSHIP_VISION_MODELS = ["k3.1-pro", "kimi-k3", "k3-256k"] as const;
export const GROK_VISION_JOURNAL_SOURCE = "vision_grok";

// Raw image cap matches the gateway side (5MB default, 6MB hard cap). Base64
// grows it by 4/3, plus the prompt and JSON framing.
export const GROK_VISION_MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_BODY_BYTES = 9 * 1024 * 1024;
const _visionLimits = createLimitRegistry();
_visionLimits.register({
  id: "grok_vision.http_prompt_chars",
  domain: "commercial.grok_vision",
  tier: "L2_budget",
  unit: "chars",
  rationale:
    "Container HTTP vision endpoint (/internal/v3/grok-vision) accepts long figure-audit checklists and specs while staying well within MAX_BODY_BYTES alongside a 6MB base64 image and minimum 128k model context.",
  onHit: "fail_loud",
  owner: "commercial-studio",
  value: 128_000,
});
export const GROK_VISION_HTTP_MAX_PROMPT_CHARS = _visionLimits.resolve(
  "grok_vision.http_prompt_chars",
);
_visionLimits.register({
  id: "grok_runner.master_prompt_chars",
  domain: "commercial.grok_vision",
  tier: "L2_budget",
  unit: "chars",
  rationale:
    "Master-side callers (Media Studio director/orchestrator, Desktop Pilot) bundle system protocol, DAG workspace state, history, and tool traces into one prompt.",
  onHit: "fail_loud",
  owner: "commercial-studio",
  value: 64_000,
});
export const GROK_RUNNER_MAX_PROMPT_CHARS = _visionLimits.resolve("grok_runner.master_prompt_chars");
_visionLimits.register({
  id: "grok_runner.hard_max_prompt_chars",
  domain: "commercial.grok_vision",
  tier: "L0_physical",
  unit: "chars",
  rationale:
    "Physical upper bound preventing unbounded memory amplification on master-side runner prompts before model catalog resolution.",
  onHit: "fail_loud",
  owner: "commercial-studio",
  value: 1_500_000,
});
export const GROK_RUNNER_HARD_MAX_PROMPT_CHARS = _visionLimits.resolve(
  "grok_runner.hard_max_prompt_chars",
);

export function masterMaxPromptCharsForContextWindow(contextWindow?: number | null): number {
  const windowTokens =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.trunc(contextWindow)
      : 128_000;
  const reservedOutput = Math.min(32_000, Math.floor(windowTokens * 0.2));
  const computed = Math.floor(Math.max(8_000, windowTokens - reservedOutput) * 1.6);
  return Math.min(
    GROK_RUNNER_HARD_MAX_PROMPT_CHARS,
    Math.max(GROK_RUNNER_MAX_PROMPT_CHARS, computed),
  );
}
const UPSTREAM_TIMEOUT_MS = 90_000;
// Reasoning tokens count against the output cap, so leave room above the
// 1024-token answer the previous backend allowed.
const MAX_OUTPUT_TOKENS = 2_048;
// Thinking-only flagship static vision models (e.g. k3.1-pro) spend output tokens
// on internal thinking before emitting text blocks; reserve 6144 tokens (still well
// within PRECHECK_TOKEN_ESTIMATE) and pair with low effort when supported.
const ANTHROPIC_VISION_MAX_OUTPUT_TOKENS = 6_144;
// One image is roughly 1.5k input tokens; reserve for the image, the prompt
// and the full output cap at the output price (estimateMaxCost is output-priced).
const PRECHECK_TOKEN_ESTIMATE = 8_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_CONTAINER = 30;
const rateState = new Map<string, { count: number; windowStart: number }>();

const MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
type VisionMediaType = (typeof MEDIA_TYPES)[number];

const VisionRequestSchema = z
  .object({
    image: z
      .object({
        mediaType: z.enum(MEDIA_TYPES),
        data: z.string().min(1).regex(/^[A-Za-z0-9+/]+={0,2}$/),
      })
      .strict(),
    prompt: z.string().min(1).max(GROK_VISION_HTTP_MAX_PROMPT_CHARS),
  })
  .strict();

type HandlerCtx = { hostUuid: string; boundIp: string };

type UpstreamResponse = ResponsesSource & {
  statusCode: number;
};

export interface GrokVisionCatalog {
  assertFresh(): Promise<ModelCatalogSnapshot>;
}

export interface GrokVisionHandlerDeps {
  identityRepo: ContainerIdentityRepo;
  getPool: () => Pool;
  preCheckRedis: PreCheckRedis;
  /** Settle compatibility only; the charged price is the one frozen at admit. */
  pricing: PricingCache;
  catalog: GrokVisionCatalog;
  loadUserModelAuthz: UserModelAuthzLoader;
  logger?: Logger;
  pickAccountId?: () => Promise<bigint | null>;
  freshToken?: (accountId: bigint) => Promise<Buffer>;
  requestFn?: (
    url: string,
    init: {
      method: "POST";
      headers: Record<string, string>;
      body: string;
      dispatcher?: Dispatcher;
      headersTimeout: number;
      bodyTimeout: number;
      signal?: AbortSignal;
    },
  ) => Promise<UpstreamResponse>;
  recordStatus?: (accountId: bigint, statusCode: number) => Promise<void>;
  newRequestId?: () => string;
  now?: () => number;
  preCheckWithCostFn?: typeof preCheckWithCost;
  startInflightJournalFn?: typeof startInflightJournal;
  settleDurableCodexBillingFn?: typeof settleDurableCodexBilling;
  abortInflightJournalFn?: typeof abortInflightJournal;
  releasePreCheckFn?: typeof releasePreCheck;
  readJournalForTakeoverFn?: typeof readJournalForTakeover;
  /** Frozen at admit. A failed lookup returns null and must not be stamped. */
  attributeOpenTurnFn?: typeof attributeOpenTurn;
  /** Live outbound.cost_charged. Absent on replay so a replay cannot push twice. */
  broadcastToUser?: (userId: bigint, payload: Record<string, unknown>) => void;
  /** Configured static-key provider credentials for flagship vision failover (e.g. moonshot). */
  staticProviderKeys?: StaticProviderKeys;
  /** Optional pool-backed key resolver for static vision providers (e.g. pool_api_keys). */
  resolveStaticApiKey?: (providerId: StaticProviderId, userId: bigint) => Promise<string | null>;
  /** Reports whether the provider's API-key pool has any members (disabled/cooling included). */
  apiKeyPoolHasMembers?: (providerId: StaticProviderId) => boolean;
  /** Private master runner only. Never wired into the generic vision HTTP endpoint. */
  desktopPilot?: boolean;
  runCodexDirector?: (input: AntigravityDirectorInput) => Promise<AntigravityDirectorResult>;
  hasCodexDirectorAccount?: (userId: bigint) => Promise<boolean>;
  /** Optional Antigravity director/vision executor (e.g. antigravity-gemini-4-neon). */
  runAntigravityDirector?: (input: AntigravityDirectorInput) => Promise<AntigravityDirectorResult>;
  /** Reports whether at least one selectable Antigravity account/key can serve this model. */
  hasAntigravityDirectorAccount?: (canonicalModel: string) => Promise<boolean>;
}

export interface AntigravityDirectorInput {
  userId: bigint;
  requestId: string;
  canonicalModel: string;
  upstreamModel: string;
  prompt: string;
  system?: string;
  image?: { mediaType: VisionMediaType; data: string };
  onDelta?: (delta: string) => Promise<void>;
  onThinking?: (delta: string) => Promise<void>;
  signal?: AbortSignal;
  logger?: Logger;
}

export interface AntigravityDirectorResult {
  text: string;
  usage: GrokVisionUsage;
}

export type GrokVisionHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: HandlerCtx,
) => Promise<void>;

function allowVision(containerKey: string, now: number): boolean {
  if (rateState.size > 4096) {
    for (const [k, s] of rateState) if (now - s.windowStart >= RATE_WINDOW_MS) rateState.delete(k);
  }
  const s = rateState.get(containerKey);
  if (!s || now - s.windowStart >= RATE_WINDOW_MS) {
    rateState.set(containerKey, { count: 1, windowStart: now });
    return true;
  }
  if (s.count >= RATE_MAX_PER_CONTAINER) return false;
  s.count += 1;
  return true;
}

export function __resetGrokVisionRateState(): void {
  rateState.clear();
}

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

/** The declared media type must be what the bytes are; the master does not
 * forward a mislabeled or non-image payload under a user's identity. */
function sniffMediaType(buf: Buffer): VisionMediaType | null {
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function grokVisionBody(input: {
  upstreamModel: string;
  mediaType: string;
  data: string;
  prompt: string;
  system?: string;
  /** Responses API `text.format` (e.g. a strict json_schema) for callers that need structured output. */
  textFormat?: Record<string, unknown>;
  stream?: boolean;
}): string {
  const instructions = input.system?.trim();
  return JSON.stringify({
    model: input.upstreamModel,
    ...(instructions ? { instructions } : {}),
    input: [
      {
        role: "user",
        content: [
          { type: "input_image", image_url: `data:${input.mediaType};base64,${input.data}` },
          { type: "input_text", text: input.prompt },
        ],
      },
    ],
    reasoning: { effort: "low" },
    max_output_tokens: MAX_OUTPUT_TOKENS,
    store: false,
    ...(input.textFormat ? { text: { format: input.textFormat } } : {}),
    ...(input.stream ? { stream: true } : {}),
  });
}

/** Headers of the official CLI chat proxy call (shared with tutorial image moderation). */
export function grokVisionHeaders(accessToken: Buffer, canonicalModel: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken.toString("utf8")}`,
    "content-type": "application/json",
    accept: "application/json",
    "x-xai-token-auth": "xai-grok-cli",
    "x-authenticateresponse": "authenticate-response",
    "x-grok-model-override": canonicalModel,
    "x-grok-client-mode": "headless",
    "x-grok-client-version": "1.0.106",
    "x-grok-client-identifier": "openclaude-vision",
  };
}

/** Text of the assistant message items of a Responses API result. */
export function textFromGrokVisionResponse(json: unknown): string {
  const output = isObj(json) && Array.isArray(json.output) ? json.output : [];
  let text = "";
  for (const item of output) {
    if (!isObj(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (isObj(block) && block.type === "output_text" && typeof block.text === "string") {
        text += block.text;
      }
    }
  }
  return text.trim();
}

export interface GrokVisionUsage {
  input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/**
 * Responses API usage -> the disjoint counters the billing frame carries.
 * Upstream `input_tokens` includes cached tokens and `output_tokens` includes
 * reasoning tokens; the settle routine prices input / cache-read separately
 * and adds reasoning back onto output, so both are split here. Returns null
 * when the response carries no usable usage object: a call the master cannot
 * meter is not charged from a guess.
 */
export function usageFromGrokVisionResponse(json: unknown): GrokVisionUsage | null {
  if (!isObj(json) || !isObj(json.usage)) return null;
  const usage = json.usage;
  const count = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  if (input === null || output === null) return null;
  const cached = isObj(usage.input_tokens_details)
    ? (count(usage.input_tokens_details.cached_tokens) ?? 0)
    : 0;
  const reasoning = isObj(usage.output_tokens_details)
    ? (count(usage.output_tokens_details.reasoning_tokens) ?? 0)
    : 0;
  const cacheRead = Math.min(cached, input);
  const reasoningOut = Math.min(reasoning, output);
  return {
    input_tokens: input - cacheRead,
    output_tokens: output - reasoningOut,
    reasoning_output_tokens: reasoningOut,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: 0,
  };
}

/** Text of an Anthropic Messages API response (ignores thinking blocks). */
export function textFromAnthropicVisionResponse(json: unknown): string {
  const content = isObj(json) && Array.isArray(json.content) ? json.content : [];
  let text = "";
  for (const block of content) {
    if (isObj(block) && block.type === "text" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text.trim();
}

/** Anthropic Messages API usage -> disjoint billing counters. */
export function usageFromAnthropicVisionResponse(json: unknown): GrokVisionUsage | null {
  if (!isObj(json) || !isObj(json.usage)) return null;
  const usage = json.usage;
  const count = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  if (input === null || output === null) return null;
  const cacheRead = count(usage.cache_read_input_tokens) ?? 0;
  const cacheCreate = count(usage.cache_creation_input_tokens) ?? 0;
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_output_tokens: 0,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreate,
  };
}

function anthropicVisionBody(input: {
  upstreamModel: string;
  spec: StaticKeyProviderSpec;
  prompt: string;
  system?: string;
  image?: { mediaType: VisionMediaType; data: string };
  stream?: boolean;
}): string {
  const content: Array<Record<string, unknown>> = [];
  if (input.image) {
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: input.image.mediaType,
        data: input.image.data,
      },
    });
  }
  content.push({ type: "text", text: input.prompt });
  const effortAllowlist =
    input.spec.modelOutputConfigEfforts?.[input.upstreamModel.toLowerCase()] ??
    input.spec.allowedOutputConfigEfforts;
  const outputConfig =
    effortAllowlist && effortAllowlist.includes("low")
      ? { output_config: { effort: "low" } }
      : {};
  const system = input.system?.trim();
  return JSON.stringify({
    model: input.upstreamModel,
    max_tokens: ANTHROPIC_VISION_MAX_OUTPUT_TOKENS,
    ...(input.stream ? { stream: true } : {}),
    ...(system ? { system } : {}),
    ...outputConfig,
    messages: [{ role: "user", content }],
  });
}

function anthropicVisionHeaders(spec: StaticKeyProviderSpec, apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json",
    "anthropic-version": "2023-06-01",
    ...(spec.authScheme === "x-api-key"
      ? { "x-api-key": apiKey }
      : { authorization: `Bearer ${apiKey}` }),
  };
}

type StaticVisionTarget = {
  canonical: string;
  upstreamModel: string;
  spec: StaticKeyProviderSpec;
  apiKey: string;
};

type AntigravityVisionTarget = {
  canonical: string;
  upstreamModel: string;
};

type StaticVisionCandidateResult =
  | { status: "ok"; target: StaticVisionTarget }
  | { status: "unauthorized" }
  | { status: "unavailable" };

type AntigravityVisionCandidateResult =
  | { status: "ok"; target: AntigravityVisionTarget }
  | { status: "unauthorized" }
  | { status: "unavailable" };

const FLAGSHIP_ANTIGRAVITY_VISION_SET: ReadonlySet<string> = new Set(
  FALLBACK_FLAGSHIP_ANTIGRAVITY_MODELS,
);
const FLAGSHIP_STATIC_VISION_SET: ReadonlySet<string> = new Set(FALLBACK_FLAGSHIP_VISION_MODELS);

type FlagshipFallbackDeps = Pick<
  GrokVisionHandlerDeps,
  | "staticProviderKeys"
  | "resolveStaticApiKey"
  | "apiKeyPoolHasMembers"
  | "runAntigravityDirector"
  | "hasAntigravityDirectorAccount"
  | "desktopPilot"
  | "runCodexDirector"
  | "hasCodexDirectorAccount"
>;

async function studioCodexTarget(
  snapshot: ModelCatalogSnapshot, scope: ReturnType<typeof scopeFromAuthz>,
  userId: bigint, deps: FlagshipFallbackDeps,
): Promise<AntigravityVisionTarget | null> {
  if (!deps.runCodexDirector || !deps.hasCodexDirectorAccount) return null;
  const canonical = STUDIO_CODEX_DIRECTOR;
  const descriptor = snapshot.resolve(canonical);
  if (!descriptor || descriptor.engine !== "codex" ||
      !descriptor.capabilityProfile.supportsVision ||
      !descriptor.capabilityProfile.reasoning.supported.includes(deps.desktopPilot ? "low" : "xhigh") ||
      !snapshot.canUseModel(scope, canonical) || !snapshot.billingPricingFor(canonical) ||
      !(await deps.hasCodexDirectorAccount(userId).catch(() => false))) return null;
  return { canonical, upstreamModel: descriptor.upstreamModelId || canonical };
}

async function resolveAntigravityVisionCandidate(
  snapshot: ModelCatalogSnapshot,
  scope: ReturnType<typeof scopeFromAuthz>,
  billTo: "user" | "platform",
  candidate: string,
  deps: Pick<GrokVisionHandlerDeps, "runAntigravityDirector" | "hasAntigravityDirectorAccount">,
): Promise<AntigravityVisionCandidateResult> {
  if (!deps.runAntigravityDirector) return { status: "unavailable" };
  const canonical = snapshot.aliasToCanonical(candidate);
  let descriptor: ReturnType<ModelCatalogSnapshot["resolve"]>;
  try {
    descriptor = snapshot.resolve(canonical);
  } catch {
    return { status: "unavailable" };
  }
  if (
    !descriptor ||
    descriptor.engine !== "antigravity" ||
    descriptor.capabilityProfile.supportsVision !== true
  ) {
    return { status: "unavailable" };
  }
  if (!snapshot.canUseModel(scope, canonical)) return { status: "unauthorized" };
  if (billTo === "user" && !snapshot.billingPricingFor(canonical)) return { status: "unavailable" };
  if (deps.hasAntigravityDirectorAccount) {
    const hasAccount = await deps.hasAntigravityDirectorAccount(canonical).catch(() => false);
    if (!hasAccount) return { status: "unavailable" };
  }
  return {
    status: "ok",
    target: {
      canonical,
      upstreamModel: descriptor.upstreamModelId || canonical,
    },
  };
}

async function resolveStaticVisionCandidate(
  snapshot: ModelCatalogSnapshot,
  scope: ReturnType<typeof scopeFromAuthz>,
  billTo: "user" | "platform",
  userId: bigint,
  candidate: string,
  deps: Pick<GrokVisionHandlerDeps, "staticProviderKeys" | "resolveStaticApiKey" | "apiKeyPoolHasMembers">,
): Promise<StaticVisionCandidateResult> {
  if (!deps.staticProviderKeys && !deps.resolveStaticApiKey) return { status: "unavailable" };
  const canonical = snapshot.aliasToCanonical(candidate);
  let descriptor: ReturnType<ModelCatalogSnapshot["resolve"]>;
  try {
    descriptor = snapshot.resolve(canonical);
  } catch {
    return { status: "unavailable" };
  }
  if (!descriptor || descriptor.capabilityProfile.supportsVision !== true) {
    return { status: "unavailable" };
  }
  if (!snapshot.canUseModel(scope, canonical)) return { status: "unauthorized" };
  if (billTo === "user" && !snapshot.billingPricingFor(canonical)) return { status: "unavailable" };
  const spec = findRouteProviderForModel(canonical);
  if (!spec || spec.supportsVision !== true) return { status: "unavailable" };
  let apiKey = "";
  if (deps.resolveStaticApiKey) {
    const pooled = await deps.resolveStaticApiKey(spec.id, userId).catch(() => null);
    if (pooled && pooled.trim()) {
      apiKey = pooled.trim();
    } else if (deps.apiKeyPoolHasMembers?.(spec.id) === true) {
      // Pool has members (including any imported env key) but none are usable (disabled/cooling):
      // never fall back to staticProviderKeys, which would bypass admin disable/cooldown policy.
      return { status: "unavailable" };
    }
  }
  if (!apiKey) {
    apiKey = (deps.staticProviderKeys?.[spec.id] ?? "").trim();
  }
  if (!apiKey) return { status: "unavailable" };
  return {
    status: "ok",
    target: {
      canonical,
      upstreamModel: descriptor.upstreamModelId || canonical,
      spec,
      apiKey,
    },
  };
}

type FlagshipFallbackTarget =
  | { kind: "antigravity"; target: AntigravityVisionTarget }
  | { kind: "static"; target: StaticVisionTarget };

async function resolveFlagshipVisionFallback(
  snapshot: ModelCatalogSnapshot,
  scope: ReturnType<typeof scopeFromAuthz>,
  billTo: "user" | "platform",
  userId: bigint,
  deps: FlagshipFallbackDeps,
): Promise<FlagshipFallbackTarget | null> {
  if (deps.runAntigravityDirector) {
    for (const candidate of FALLBACK_FLAGSHIP_ANTIGRAVITY_MODELS) {
      const resolved = await resolveAntigravityVisionCandidate(snapshot, scope, billTo, candidate, deps);
      if (resolved.status === "ok") return { kind: "antigravity", target: resolved.target };
    }
  }
  if (deps.staticProviderKeys || deps.resolveStaticApiKey) {
    for (const candidate of FALLBACK_FLAGSHIP_VISION_MODELS) {
      const resolved = await resolveStaticVisionCandidate(snapshot, scope, billTo, userId, candidate, deps);
      if (resolved.status === "ok") return { kind: "static", target: resolved.target };
    }
  }
  return null;
}

export interface StudioDirectorModelOption {
  id: string;
  label: string;
}

/**
 * Lists director models currently usable by this user (active Grok models, flagship Antigravity
 * models such as Gemini 4 Neon, and available flagship static vision models). Used by
 * /api/studio/providers so the UI mirrors actual runner support.
 */
export async function listAvailableDirectorModels(
  deps: Pick<
    GrokVisionHandlerDeps,
    | "catalog"
    | "loadUserModelAuthz"
    | "staticProviderKeys"
    | "resolveStaticApiKey"
    | "apiKeyPoolHasMembers"
    | "runAntigravityDirector"
    | "hasAntigravityDirectorAccount"
    | "runCodexDirector"
    | "hasCodexDirectorAccount"
  >,
  userId: bigint,
): Promise<StudioDirectorModelOption[]> {
  let snapshot: ModelCatalogSnapshot;
  try {
    snapshot = await deps.catalog.assertFresh();
  } catch {
    return [];
  }
  let scope: ReturnType<typeof scopeFromAuthz>;
  try {
    scope = scopeFromAuthz(userId, await deps.loadUserModelAuthz(userId, snapshot.securityEpoch));
  } catch {
    return [];
  }
  const out: StudioDirectorModelOption[] = [];
  const seen = new Set<string>();
  const astra = await studioCodexTarget(snapshot, scope, userId, deps).catch(() => null);
  if (astra) {
    seen.add(astra.canonical);
    out.push({ id: astra.canonical, label: "GPT-6.3 Astra · xhigh" });
  }
  const userRows = snapshot.listForUser(scope);
  const grokRows = userRows
    .filter((r) => r.engine === "grok")
    .sort((a, b) => (a.modelId === GROK_VISION_MODEL ? -1 : b.modelId === GROK_VISION_MODEL ? 1 : 0));
  for (const row of grokRows) {
    if (seen.has(row.modelId)) continue;
    seen.add(row.modelId);
    out.push({ id: row.modelId, label: row.displayName || row.modelId });
  }
  for (const candidate of FALLBACK_FLAGSHIP_ANTIGRAVITY_MODELS) {
    const resolved = await resolveAntigravityVisionCandidate(snapshot, scope, "user", candidate, deps);
    if (resolved.status !== "ok" || seen.has(resolved.target.canonical)) continue;
    seen.add(resolved.target.canonical);
    const pricing = snapshot.billingPricingFor(resolved.target.canonical);
    out.push({
      id: resolved.target.canonical,
      label: pricing?.display_name || resolved.target.canonical,
    });
  }
  const providerKeyCache = new Map<StaticProviderId, Promise<string | null>>();
  const cachedDeps = {
    ...deps,
    ...(deps.resolveStaticApiKey
      ? {
          resolveStaticApiKey: (providerId: StaticProviderId, uid: bigint) => {
            let p = providerKeyCache.get(providerId);
            if (!p) {
              p = deps.resolveStaticApiKey!(providerId, uid);
              providerKeyCache.set(providerId, p);
            }
            return p;
          },
        }
      : {}),
  };
  for (const candidate of FALLBACK_FLAGSHIP_VISION_MODELS) {
    const resolved = await resolveStaticVisionCandidate(snapshot, scope, "user", userId, candidate, cachedDeps);
    if (resolved.status !== "ok" || seen.has(resolved.target.canonical)) continue;
    seen.add(resolved.target.canonical);
    const pricing = snapshot.billingPricingFor(resolved.target.canonical);
    out.push({
      id: resolved.target.canonical,
      label: pricing?.display_name || resolved.target.canonical,
    });
  }
  return out;
}

async function defaultPickAccountId(): Promise<bigint | null> {
  const result = await query<{ id: string }>(
    `SELECT id::text AS id
       FROM claude_accounts
      WHERE provider = 'grok' AND status = 'active'
      ORDER BY last_used_at ASC NULLS FIRST
      LIMIT 1`,
  );
  const id = result.rows[0]?.id;
  return id ? BigInt(id) : null;
}

async function defaultRecordStatus(accountId: bigint, statusCode: number): Promise<void> {
  const outcome = classifyGrokRelayStatus(statusCode);
  // 5xx is the provider, not this account. Do not bump fail_count for it.
  if (outcome === "client_error" || outcome === "upstream") return;
  if (outcome === "success") {
    await query(
      `UPDATE claude_accounts
          SET success_count = success_count + 1, last_used_at = NOW(), last_error = NULL, updated_at = NOW()
        WHERE id = $1 AND provider = 'grok'`,
      [String(accountId)],
    );
    return;
  }
  await query(
    `UPDATE claude_accounts
        SET fail_count = fail_count + 1, last_used_at = NOW(), last_error = $2, updated_at = NOW()
      WHERE id = $1 AND provider = 'grok'`,
    [String(accountId), `grok_vision_http_${statusCode}`],
  );
}

/** Result of one Grok Responses call made by master on behalf of a user (OCV5-591 A0). */
export interface GrokRunResult {
  text: string;
  model: string;
  usage: GrokVisionUsage;
  requestId: string;
}

export interface GrokRunInput {
  userId: bigint;
  /** null for master-side callers (media studio); the vision HTTP route passes the container. */
  containerId: bigint | null;
  /**
   * Stable billing request id. The vision route mints a fresh one per call; the studio passes its
   * task execution id so a retried step settles idempotently on usage_records (user, request_id).
   */
  requestId: string;
  /**
   * Execution attempt for a stable requestId (studio: the task's claim count). A failed attempt
   * leaves its journal row aborted and that id can never be admitted again, so attempt N ≥ 1
   * bills under `<requestId>~<N>` (Codex code r1 P1). A caller that persisted a result through
   * onResult settles it with resettleGrokRun under the id onResult reported, never by re-running.
   */
  attempt?: number;
  prompt: string;
  system?: string;
  image?: { mediaType: VisionMediaType; data: string };
  /**
   * Director model for plan, interpret, and visual QA. Absent means grok-build.
   * The HTTP vision route does not accept this field; that route stays on grok-build.
   */
  model?: string;
  /**
   * "user" (default): authorized model, precheck, journal, settle at the selected model's price.
   * "platform": platform-paid master step (no precheck/journal/ledger) that still checks the
   * user's permission for the selected model. Only reachable from master code — the HTTP route
   * always uses "user".
   */
  billTo?: "user" | "platform";
  /** Streaming directors can preview text even with image input. Callbacks are awaited in stream order. */
  onDelta?: (delta: string) => Promise<void>;
  onThinking?: (delta: string) => Promise<void>;
  signal?: AbortSignal;
  /**
   * Optional caller-side structural validation run after an upstream answer is received and
   * BEFORE billing settlement (`settleGrokRun`). Throwing here abandons the reservation without
   * charging the user and propagates the thrown error unchanged.
   */
  validateResult?: (result: { text: string; usage: GrokVisionUsage; model: string; requestId: string }) => void | Promise<void>;
  /** Called after a successful upstream answer and before settlement (studio persists it first). */
  onResult?: (result: { text: string; usage: GrokVisionUsage; model: string; requestId: string }) => Promise<void>;
  /** Rate-limit key; defaults to the container id, or `studio:<userId>` without a container. */
  rateKey?: string;
  /** The HTTP route counts the rate limit before reading the body; it sets this to avoid counting twice. */
  skipRateLimit?: boolean;
  logger?: Logger;
}

export class GrokRunError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GrokRunError";
  }
}

export type GrokRunner = (input: GrokRunInput) => Promise<GrokRunResult>;

/**
 * OCV5-591 A2-1b-1: the worst case of one user-billed run (the same estimate its precheck
 * reserves), for the media studio's project budget. null when the catalog cannot price it.
 */
export async function grokRunMaxCost(
  catalog: GrokVisionCatalog,
  model: string = GROK_VISION_MODEL,
): Promise<bigint | null> {
  try {
    const snapshot = await catalog.assertFresh();
    const canonical = snapshot.aliasToCanonical(model);
    const pricing = snapshot.billingPricingFor(canonical);
    if (pricing) return estimateMaxCost(PRECHECK_TOKEN_ESTIMATE, pricing);
    if (canonical === GROK_VISION_MODEL) {
      for (const candidate of [
        ...FALLBACK_FLAGSHIP_ANTIGRAVITY_MODELS,
        ...FALLBACK_FLAGSHIP_VISION_MODELS,
      ]) {
        const fbCanonical = snapshot.aliasToCanonical(candidate);
        let descriptor: ReturnType<ModelCatalogSnapshot["resolve"]>;
        try {
          descriptor = snapshot.resolve(fbCanonical);
        } catch {
          continue;
        }
        if (!descriptor || descriptor.capabilityProfile.supportsVision !== true) continue;
        const fbPricing = snapshot.billingPricingFor(fbCanonical);
        if (fbPricing) return estimateMaxCost(PRECHECK_TOKEN_ESTIMATE, fbPricing);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function targetFromFlagshipFallback(fallback: FlagshipFallbackTarget): {
  canonical: string;
  upstreamModel: string;
  antigravityTarget: AntigravityVisionTarget | null;
  staticFallback: StaticVisionTarget | null;
  prePickedAccountId: bigint | null | undefined;
} {
  if (fallback.kind === "antigravity") {
    return {
      canonical: fallback.target.canonical,
      upstreamModel: fallback.target.upstreamModel,
      antigravityTarget: fallback.target,
      staticFallback: null,
      prePickedAccountId: undefined,
    };
  }
  return {
    canonical: fallback.target.canonical,
    upstreamModel: fallback.target.upstreamModel,
    antigravityTarget: null,
    staticFallback: fallback.target,
    prePickedAccountId: undefined,
  };
}

/** Only accepted by a private master runner; never a caller/HTTP option. */
type DreamRunnerBinding = {
  autoDream?: { userId: bigint; model: string; effort: "medium" | "high"; outputTokens: number };
};

async function resolveRunnerModelTarget(input: {
  snapshot: ModelCatalogSnapshot;
  scope: ReturnType<typeof scopeFromAuthz>;
  requested: string;
  billTo: "user" | "platform";
  userId: bigint;
  pickAccountId: () => Promise<bigint | null>;
  deps: FlagshipFallbackDeps & DreamRunnerBinding;
}): Promise<{
  canonical: string;
  upstreamModel: string;
  antigravityTarget: AntigravityVisionTarget | null;
  staticFallback: StaticVisionTarget | null;
  prePickedAccountId: bigint | null | undefined;
}> {
  const { snapshot, scope, requested, billTo, userId, pickAccountId, deps } = input;
  const canonical = snapshot.aliasToCanonical(requested || GROK_VISION_MODEL);
  const allowDefaultFallback = !requested || canonical === GROK_VISION_MODEL;
  const hasFallbackDeps = Boolean(
    deps.runAntigravityDirector || deps.staticProviderKeys || deps.resolveStaticApiKey,
  );

  const dream = deps.autoDream;
  if (dream) {
    if (deps.desktopPilot || billTo !== "user" || userId !== dream.userId ||
        requested !== canonical || canonical !== dream.model ||
        !Object.values(AUTO_DREAM_GEMINI_TARGETS).some(t => canonical === t.model && dream.effort === t.effort)) {
      throw new GrokRunError(403, "AUTO_DREAM_FORBIDDEN", "invalid Auto-Dream target");
    }
    const descriptor = snapshot.resolve(canonical);
    const upstreamModel = antigravityCliModelId(canonical, dream.effort);
    if (!deps.runAntigravityDirector || !upstreamModel || descriptor?.placement !== "local" ||
        descriptor.canonicalModel !== canonical || descriptor.engine !== "antigravity" ||
        descriptor.providerId !== "antigravity" || !snapshot.billingPricingFor(canonical) ||
        !descriptor.capabilityProfile.reasoning.supported.includes(dream.effort)) {
      throw new GrokRunError(503, "AUTO_DREAM_UNAVAILABLE", "Auto-Dream model unavailable");
    }
    if (!snapshot.canUseModel(scope, canonical)) {
      throw new GrokRunError(403, "AUTO_DREAM_FORBIDDEN", "Auto-Dream model not authorized");
    }
    return targetFromFlagshipFallback({ kind: "antigravity", target: { canonical, upstreamModel } });
  }

  // Personal Pilot requests are explicitly selected, never Studio fallback candidates.
  // Resolve against the *admission* snapshot again before reserving any credits.
  if (deps.desktopPilot) {
    if (billTo !== "user" || requested !== canonical ||
        (requested !== PILOT_DECISION_MODEL && requested !== PILOT_HELIUM_MODEL)) {
      throw new GrokRunError(403, "PILOT_FORBIDDEN", "invalid Pilot model");
    }
    if (canonical === PILOT_HELIUM_MODEL) {
      const descriptor = snapshot.resolve(canonical);
      const upstreamModel = antigravityCliModelId(canonical, "low");
      if (!upstreamModel || descriptor?.placement !== "local" ||
          !descriptor.capabilityProfile.reasoning.supported.includes("low")) {
        throw new GrokRunError(503, "PILOT_UNAVAILABLE", "Pilot model unavailable");
      }
      const resolved = await resolveAntigravityVisionCandidate(snapshot, scope, billTo, canonical, deps);
      if (resolved.status === "unauthorized") {
        throw new GrokRunError(403, "PILOT_FORBIDDEN", "Pilot model not authorized");
      }
      if (resolved.status !== "ok") {
        throw new GrokRunError(503, "PILOT_UNAVAILABLE", "Pilot account unavailable");
      }
      // The catalog default is high. Journal the low wire ID that the driver will use.
      return targetFromFlagshipFallback({ kind: "antigravity", target: { ...resolved.target, upstreamModel } });
    }
  }

  if (canonical === STUDIO_CODEX_DIRECTOR) {
    if (!snapshot.canUseModel(scope, canonical))
      throw new GrokRunError(403, "GROK_VISION_NOT_AUTHORIZED", "director model not authorized");
    const target = await studioCodexTarget(snapshot, scope, userId, deps).catch(() => null);
    if (!target) throw new GrokRunError(503, "GROK_VISION_MODEL_UNAVAILABLE", "studio director unavailable");
    return { ...target, staticFallback: null, antigravityTarget: null, prePickedAccountId: undefined };
  }
  let grokUpstream: string | null = null;
  try {
    const descriptor = snapshot.resolve(canonical);
    if (descriptor && descriptor.engine === "grok") {
      grokUpstream = grokExecutionUpstream(canonical, descriptor.upstreamModelId);
    }
  } catch {
    grokUpstream = null;
  }

  if (grokUpstream !== null) {
    if (!snapshot.canUseModel(scope, canonical)) {
      if (allowDefaultFallback && hasFallbackDeps) {
        const fallback = await resolveFlagshipVisionFallback(snapshot, scope, billTo, userId, deps);
        if (fallback) return targetFromFlagshipFallback(fallback);
      }
      throw new GrokRunError(403, "GROK_VISION_NOT_AUTHORIZED", "this model is not available to this user");
    }
    // Check Grok account availability first so healthy Grok calls never touch fallback pools
    // or pollute pool_user_affinity; only resolve flagship failover when no Grok account exists.
    if (allowDefaultFallback && hasFallbackDeps) {
      const acct = await pickAccountId().catch(() => null);
      if (acct === null) {
        const fallback = await resolveFlagshipVisionFallback(snapshot, scope, billTo, userId, deps);
        if (fallback) return targetFromFlagshipFallback(fallback);
      } else {
        return {
          canonical,
          upstreamModel: grokUpstream,
          antigravityTarget: null,
          staticFallback: null,
          prePickedAccountId: acct,
        };
      }
    }
    return {
      canonical,
      upstreamModel: grokUpstream,
      antigravityTarget: null,
      staticFallback: null,
      prePickedAccountId: undefined,
    };
  }

  if (requested && FLAGSHIP_ANTIGRAVITY_VISION_SET.has(canonical)) {
    const resolved = await resolveAntigravityVisionCandidate(snapshot, scope, billTo, canonical, deps);
    if (resolved.status === "ok") {
      return targetFromFlagshipFallback({ kind: "antigravity", target: resolved.target });
    }
    if (resolved.status === "unauthorized") {
      throw new GrokRunError(403, "GROK_VISION_NOT_AUTHORIZED", "this model is not available to this user");
    }
    throw new GrokRunError(503, "GROK_VISION_MODEL_UNAVAILABLE", "vision model is not available");
  }

  if (requested && FLAGSHIP_STATIC_VISION_SET.has(canonical)) {
    const resolved = await resolveStaticVisionCandidate(snapshot, scope, billTo, userId, canonical, deps);
    if (resolved.status === "ok") {
      return targetFromFlagshipFallback({ kind: "static", target: resolved.target });
    }
    if (resolved.status === "unauthorized") {
      throw new GrokRunError(403, "GROK_VISION_NOT_AUTHORIZED", "this model is not available to this user");
    }
    throw new GrokRunError(503, "GROK_VISION_MODEL_UNAVAILABLE", "vision model is not available");
  }

  if (allowDefaultFallback) {
    const fallback = await resolveFlagshipVisionFallback(snapshot, scope, billTo, userId, deps);
    if (fallback) return targetFromFlagshipFallback(fallback);
  }
  throw new GrokRunError(503, "GROK_VISION_MODEL_UNAVAILABLE", "vision model is not available");
}

async function executeStaticVisionFallback(input: {
  requestFn: NonNullable<GrokVisionHandlerDeps["requestFn"]>;
  target: StaticVisionTarget;
  canonical: string;
  upstreamModel: string;
  prompt: string;
  system?: string;
  image?: { mediaType: VisionMediaType; data: string };
  signal?: AbortSignal;
  onDelta?: GrokRunInput["onDelta"];
  reqLog: Logger;
}): Promise<{ text: string; usage: GrokVisionUsage }> {
  input.signal?.throwIfAborted();
  const upstream = await input.requestFn(input.target.spec.upstreamEndpoint, {
    method: "POST",
    dispatcher: directEgressDispatcher(),
    headersTimeout: UPSTREAM_TIMEOUT_MS,
    bodyTimeout: UPSTREAM_TIMEOUT_MS,
    signal: input.signal,
    headers: {
      ...anthropicVisionHeaders(input.target.spec, input.target.apiKey),
      ...(input.onDelta ? { accept: "text/event-stream" } : {}),
    },
    body: anthropicVisionBody({
      upstreamModel: input.upstreamModel,
      spec: input.target.spec,
      prompt: input.prompt,
      system: input.system,
      image: input.image,
      stream: !!input.onDelta,
    }),
  });
  if (upstream.statusCode >= 400) {
    await upstream.body.text();
    input.reqLog.warn("grok_vision_fallback_upstream_status", {
      model: input.canonical,
      status: upstream.statusCode,
    });
    throw new GrokRunError(502, "GROK_UPSTREAM_ERROR", "vision fallback upstream rejected the request");
  }
  const json = await readDirectorMessages(upstream, input.onDelta, input.signal);
  input.signal?.throwIfAborted();
  const answer = textFromAnthropicVisionResponse(json);
  if (!answer) {
    const rec = isObj(json) ? json : null;
    const contentTypes = Array.isArray(rec?.content)
      ? rec.content
          .map((b) => (isObj(b) && typeof b.type === "string" ? b.type : "unknown"))
          .slice(0, 8)
      : [];
    const stopReason = typeof rec?.stop_reason === "string" ? rec.stop_reason : null;
    const outTokens =
      isObj(rec?.usage) && typeof rec.usage.output_tokens === "number"
        ? rec.usage.output_tokens
        : null;
    input.reqLog.warn("grok_vision_fallback_no_text", {
      model: input.canonical,
      stopReason,
      contentTypes,
      outputTokens: outTokens,
    });
    throw new GrokRunError(502, "GROK_BAD_RESPONSE", "vision fallback returned no text");
  }
  const metered = usageFromAnthropicVisionResponse(json);
  if (!metered) throw new GrokRunError(502, "GROK_BAD_RESPONSE", "vision fallback returned no usage");
  return { text: answer, usage: metered };
}

/**
 * Core of the vision proxy, callable without a container (OCV5-591 A0). Behaviour for the HTTP
 * route is unchanged: same admit → upstream → settle order, same error codes.
 */
export function makeGrokRunner(
  deps: Omit<GrokVisionHandlerDeps, "identityRepo" | "newRequestId"> & DreamRunnerBinding,
): GrokRunner {
  const pickAccountId = deps.pickAccountId ?? defaultPickAccountId;
  const freshToken = deps.freshToken ?? ((id: bigint) => getFreshGrokAccessToken(id));
  const requestFn = deps.requestFn ?? ((url, init) => undiciRequest(url, init));
  const recordStatus = deps.recordStatus ?? defaultRecordStatus;
  const now = deps.now ?? Date.now;
  const runPreCheck = deps.preCheckWithCostFn ?? preCheckWithCost;
  const runStartJournal = deps.startInflightJournalFn ?? startInflightJournal;
  const runReadJournal = deps.readJournalForTakeoverFn ?? readJournalForTakeover;
  const runSettle = deps.settleDurableCodexBillingFn ?? settleDurableCodexBilling;
  const runAbort = deps.abortInflightJournalFn ?? abortInflightJournal;
  const runReleasePreCheck = deps.releasePreCheckFn ?? releasePreCheck;
  const baseLog = (deps.logger ?? rootLogger).child({ subsys: deps.autoDream ? "autoDream" : "grokVisionProxy" });

  return async function run(input: GrokRunInput): Promise<GrokRunResult> {
    input.signal?.throwIfAborted();
    const reqLog = input.logger ?? baseLog;
    const { userId, containerId } = input;
    const billTo = input.billTo ?? "user";
    if (deps.autoDream && (containerId !== null || input.image || input.system || !input.validateResult ||
        !input.signal || input.skipRateLimit || input.onDelta || input.onThinking)) {
      throw new GrokRunError(403, "AUTO_DREAM_FORBIDDEN", "private text-only Auto-Dream request required");
    }
    const rateKey = input.rateKey ?? (containerId !== null ? String(containerId) : `studio:${userId}`);
    if (!input.skipRateLimit && !allowVision(rateKey, now())) {
      reqLog.warn("rate_limited", { rateKey });
      throw new GrokRunError(429, "RATE_LIMITED", "grok vision rate limit exceeded");
    }
    const attempt = input.attempt ?? 0;
    if (!Number.isSafeInteger(attempt) || attempt < 0 || attempt > 9999) {
      throw new GrokRunError(400, "BAD_BODY", "attempt must be an integer in 0..9999");
    }
    const billingRequestId = attempt === 0 ? input.requestId : `${input.requestId}~${attempt}`;
    if (billingRequestId.length < 1 || billingRequestId.length > 128) {
      throw new GrokRunError(400, "BAD_BODY", "request id must be 1..128 chars");
    }
    const totalChars = input.prompt.length + (input.system?.length ?? 0);
    if (containerId !== null) {
      if (input.prompt.length < 1 || totalChars > GROK_VISION_HTTP_MAX_PROMPT_CHARS) {
        throw new GrokRunError(
          400,
          "BAD_BODY",
          `prompt must be 1..${GROK_VISION_HTTP_MAX_PROMPT_CHARS} chars`,
        );
      }
    } else if (input.prompt.length < 1 || totalChars > GROK_RUNNER_HARD_MAX_PROMPT_CHARS) {
      throw new GrokRunError(
        400,
        "BAD_BODY",
        `prompt must be 1..${GROK_RUNNER_HARD_MAX_PROMPT_CHARS} chars`,
      );
    }
    if (input.image) {
      const bytes = Buffer.from(input.image.data, "base64");
      if (bytes.length === 0 || bytes.length > GROK_VISION_MAX_IMAGE_BYTES) {
        throw new GrokRunError(413, "IMAGE_TOO_LARGE", "image exceeds the vision size limit");
      }
      if (sniffMediaType(bytes) !== input.image.mediaType) {
        throw new GrokRunError(400, "BAD_IMAGE", "image bytes do not match the declared media type");
      }
    }

    // ── admit: nothing is sent upstream before the price is frozen, the user
    // is authorized for the model, credits are reserved and the journal row exists.
    let snapshot: ModelCatalogSnapshot;
    try {
      snapshot = await deps.catalog.assertFresh();
    } catch {
      throw new GrokRunError(503, "GROK_VISION_CATALOG_UNAVAILABLE", "model catalog unavailable");
    }
    const requested = typeof input.model === "string" ? input.model.trim() : "";
    if (requested && !/^[A-Za-z0-9._:-]{1,64}$/.test(requested)) {
      throw new GrokRunError(400, "BAD_BODY", "model id is invalid");
    }

    let scope: ReturnType<typeof scopeFromAuthz>;
    try {
      scope = scopeFromAuthz(userId, await deps.loadUserModelAuthz(userId, snapshot.securityEpoch));
    } catch {
      throw new GrokRunError(503, "GROK_VISION_AUTHZ_UNAVAILABLE", "model authorization unavailable");
    }

    const { canonical, upstreamModel, antigravityTarget, staticFallback, prePickedAccountId } =
      await resolveRunnerModelTarget({
        snapshot,
        scope,
        requested,
        billTo,
        userId,
        pickAccountId,
        deps,
      });

    {
      let descriptorContextWindow: number | null | undefined;
      try {
        descriptorContextWindow = snapshot.resolve(canonical)?.contextWindow;
      } catch {
        /* ignore */
      }
      const modelMaxChars = masterMaxPromptCharsForContextWindow(descriptorContextWindow);
      const effectiveMaxChars =
        containerId !== null
          ? Math.min(GROK_VISION_HTTP_MAX_PROMPT_CHARS, modelMaxChars)
          : modelMaxChars;
      if (totalChars > effectiveMaxChars) {
        throw new GrokRunError(400, "BAD_BODY", `prompt must be 1..${effectiveMaxChars} chars`);
      }
    }

    const reservation = { userId: userId.toString(), requestId: billingRequestId };
    const engineSessionId = deriveEngineSessionId(
      deps.autoDream ? `auto-dream:${userId}:${billingRequestId}` :
        containerId !== null ? `vision:${userId}:${containerId}` : deps.desktopPilot ? `pilot:${userId}` : `studio:${userId}`,
    );
    let abandon: (reason: string) => Promise<void> = async () => {};
    if (billTo === "user") {
      const pricing = snapshot.billingPricingFor(canonical);
      if (!pricing) {
        throw new GrokRunError(503, "GROK_VISION_PRICING_UNAVAILABLE", "vision model pricing unavailable");
      }
      let precheck: Awaited<ReturnType<typeof preCheckWithCost>>;
      try {
        precheck = await runPreCheck(deps.preCheckRedis, {
          userId,
          requestId: billingRequestId,
          maxCost: estimateMaxCost(deps.autoDream
            ? Buffer.byteLength(input.prompt, "utf8") + deps.autoDream.outputTokens
            : PRECHECK_TOKEN_ESTIMATE, pricing),
        });
      } catch (err) {
        if (err instanceof InsufficientCreditsError) {
          throw new GrokRunError(402, "INSUFFICIENT_CREDITS", "insufficient credits for image understanding");
        }
        throw err;
      }
      // One open turn on this container owns the charge. Several, none, or a
      // missing turn key stay unattributed. Lookup failure is not a skip stamp.
      const openTurn = containerId === null
        ? null
        : await (deps.attributeOpenTurnFn ?? attributeOpenTurn)(
            deps.getPool(),
            { userId, containerId },
            reqLog,
          );
      let admitted: boolean;
      try {
        admitted = await runStartJournal(deps.getPool(), {
          requestId: billingRequestId,
          userId,
          containerId,
          model: canonical,
          precheckCredits: precheck.maxCost,
          ...(openTurnDispatchColumns(openTurn) ?? {}),
          ctxJson: {
            agentId: deps.autoDream ? "auto-dream" : deps.desktopPilot ? "desktop-pilot" :
              canonical === STUDIO_CODEX_DIRECTOR ? "studio-director" : "vision",
            source: deps.autoDream ? "auto_dream_memory" : GROK_VISION_JOURNAL_SOURCE,
            billingPricing: serializeBillingPricing(pricing),
            // Nested so settle does not treat these as a bridge_signed stamp.
            catalogGeneration: {
              billingRevision: snapshot.billingRevision,
              executionRevision: snapshot.executionRevision,
              securityEpoch: snapshot.securityEpoch.toString(),
            },
            upstreamModelId: upstreamModel,
            engineSessionId,
            // chatSessionId routes the live frame. It is not parentSessionId,
            // so the charge stays mode=chat and lands on this turn key.
            ...visionOpenTurnCtx(openTurn),
          },
        });
      } catch (err) {
        await runReleasePreCheck(deps.preCheckRedis, reservation).catch(() => {});
        throw err;
      }
      if (!admitted) {
        // The request id already has a journal row. Until that row is terminal another call with
        // this id still owns the reservation (inflight, or finalizing before its charge lands),
        // and the precheck above re-wrote that same reservation: releasing it here would drop the
        // running call's hold on the balance (Codex #1130 r1/r2 P1). Release only for a missing
        // or terminal row; any other or unreadable state is left to the running call or the TTL.
        const state = await runReadJournal(deps.getPool(), billingRequestId).then(
          (row) => row?.state ?? null,
          () => "unknown",
        );
        if (state === null || state === "committed" || state === "aborted") {
          await runReleasePreCheck(deps.preCheckRedis, reservation).catch(() => {});
        }
        throw new GrokRunError(409, "GROK_VISION_JOURNAL_CONFLICT", "billing journal conflict");
      }
      abandon = async (reason: string): Promise<void> => {
        await runAbort(deps.getPool(), billingRequestId, reason, "INTERNAL_ERROR").catch((err) => {
          // The row stays inflight; the journal reconciler times it out and
          // releases the reservation. Nothing has been charged.
          reqLog.error("grok_vision_abandon_failed", {
            billingRequestId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
        await runReleasePreCheck(deps.preCheckRedis, reservation).catch(() => {});
      };
    }

    const startedAt = now();
    let answer: string;
    let usage: GrokVisionUsage;
    let accessToken: Buffer | null = null;
    try {
      if (antigravityTarget || canonical === STUDIO_CODEX_DIRECTOR) {
        const runDirector = antigravityTarget ? deps.runAntigravityDirector : deps.runCodexDirector;
        if (!runDirector) throw new GrokRunError(503, "GROK_VISION_MODEL_UNAVAILABLE", "director unavailable");
        const res = await runDirector({
          userId,
          requestId: billingRequestId,
          canonicalModel: canonical,
          upstreamModel,
          prompt: input.prompt,
          system: input.system,
          image: input.image,
          onDelta: input.onDelta,
          onThinking: input.onThinking,
          signal: input.signal,
          logger: reqLog,
        });
        answer = res.text;
        usage = res.usage;
      } else if (staticFallback) {
        const res = await executeStaticVisionFallback({
          requestFn,
          target: staticFallback,
          canonical,
          upstreamModel,
          prompt: input.prompt,
          system: input.system,
          image: input.image,
          onDelta: input.onDelta,
          signal: input.signal,
          reqLog,
        });
        answer = res.text;
        usage = res.usage;
      } else {
        const accountId =
          prePickedAccountId !== undefined ? prePickedAccountId : await pickAccountId().catch(() => null);
        if (accountId === null) {
          throw new GrokRunError(503, "GROK_VISION_NOT_CONFIGURED", "no active grok account");
        }
        accessToken = await freshToken(accountId);
        input.signal?.throwIfAborted();
        const streaming = !!input.onDelta;
        const upstream = await requestFn(GROK_VISION_UPSTREAM, {
          method: "POST",
          dispatcher: directEgressDispatcher(),
          headersTimeout: UPSTREAM_TIMEOUT_MS,
          bodyTimeout: UPSTREAM_TIMEOUT_MS,
          signal: input.signal,
          headers: { ...grokVisionHeaders(accessToken, canonical), ...(streaming ? { accept: "text/event-stream" } : {}) },
          body: input.image
            ? grokVisionBody({ upstreamModel, mediaType: input.image.mediaType, data: input.image.data, prompt: input.prompt, system: input.system, stream: streaming })
            : grokTextBody({ upstreamModel, prompt: input.prompt, system: input.system, stream: streaming }),
        });
        void recordStatus(accountId, upstream.statusCode).catch(() => {});
        if (upstream.statusCode >= 400) {
          await upstream.body.text();
          reqLog.warn("grok_vision_upstream_status", { status: upstream.statusCode });
          throw new GrokRunError(502, "GROK_UPSTREAM_ERROR", "grok vision upstream rejected the request");
        }
        const json = await readResponses(upstream, streaming ? input.onDelta : undefined, input.signal);
        input.signal?.throwIfAborted();
        answer = textFromGrokVisionResponse(json);
        if (!answer) throw new GrokRunError(502, "GROK_BAD_RESPONSE", "grok vision returned no text");
        const metered = usageFromGrokVisionResponse(json);
        if (!metered) throw new GrokRunError(502, "GROK_BAD_RESPONSE", "grok vision returned no usage");
        usage = metered;
      }
    } catch (err) {
      await abandon("grok_vision_upstream_failed");
      if (err instanceof ResponsesDeltaError) throw err.original;
      if (input.signal?.aborted) throw err;
      if (err instanceof ResponsesStreamError) {
        throw new GrokRunError(502, "GROK_BAD_RESPONSE", err.message);
      }
      if (err instanceof GrokRunError) {
        reqLog.warn("grok_vision_failed", { code: err.code, status: err.status });
        throw err;
      }
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "HeadersTimeoutError" || name === "BodyTimeoutError") {
        reqLog.warn("grok_vision_timeout");
        throw new GrokRunError(504, "GROK_UPSTREAM_TIMEOUT", "grok vision timed out");
      }
      reqLog.warn("grok_vision_upstream_error", {
        err: err instanceof Error ? err.message : String(err),
      });
      throw new GrokRunError(502, "GROK_UPSTREAM_ERROR", "grok vision upstream unreachable");
    } finally {
      accessToken?.fill(0);
    }

    if (input.validateResult) {
      try {
        await input.validateResult({ text: answer, usage, model: canonical, requestId: billingRequestId });
      } catch (err) {
        // Structured validation rejected upstream output (e.g. truncated Pilot JSON): do not settle.
        await abandon("grok_run_result_invalid");
        throw err;
      }
    }

    if (input.onResult) {
      try {
        await input.onResult({ text: answer, usage, model: canonical, requestId: billingRequestId });
      } catch (err) {
        // The answer could not be persisted: do not settle a result the caller cannot use.
        await abandon("grok_run_result_persist_failed");
        throw err;
      }
    }

    if (billTo === "user") {
      // ── settle. The answer is only returned once the charge is durably
      // recorded; an unsettled call leaves the journal inflight for the
      // reconciler (reservation released, no usage row) and returns an error.
      await settleGrokRun(deps, runSettle, reqLog, userId, {
        requestId: billingRequestId,
        engineSessionId,
        durationMs: Math.max(0, now() - startedAt),
        usage,
      });
    }
    return { text: answer, model: canonical, usage, requestId: billingRequestId };
  };
}

async function settleGrokRun(
  deps: Pick<GrokVisionHandlerDeps, "getPool" | "preCheckRedis" | "pricing" | "broadcastToUser">,
  runSettle: typeof settleDurableCodexBilling,
  reqLog: Logger,
  userId: bigint,
  frame: { requestId: string; engineSessionId: string; durationMs: number; usage: GrokVisionUsage },
): Promise<void> {
  try {
    const outcome = await runSettle(
      { pgPool: deps.getPool(), preCheckRedis: deps.preCheckRedis, pricing: deps.pricing, logger: reqLog, broadcastToUser: deps.broadcastToUser },
      userId,
      { requestId: frame.requestId, engineSessionId: frame.engineSessionId, status: "success", durationMs: frame.durationMs, usage: frame.usage },
    );
    if (outcome === "waived") throw new Error("settlement waived");
  } catch (err) {
    reqLog.error("grok_vision_settle_failed", {
      billingRequestId: frame.requestId,
      err: err instanceof Error ? err.message : String(err),
    });
    throw new GrokRunError(502, "GROK_VISION_BILLING_FAILED", "image understanding could not be billed");
  }
}

/**
 * Settle a previously persisted Grok step again (studio reclaim after a crash between
 * onResult and settle). Idempotent on usage_records (user, request_id).
 */
export async function resettleGrokRun(
  deps: Pick<GrokVisionHandlerDeps, "getPool" | "preCheckRedis" | "pricing" | "logger" | "settleDurableCodexBillingFn">,
  input: { userId: bigint; containerId: bigint | null; requestId: string; usage: GrokVisionUsage; durationMs: number },
): Promise<void> {
  const log = (deps.logger ?? rootLogger).child({ subsys: "grokVisionProxy" });
  const engineSessionId = deriveEngineSessionId(
    input.containerId !== null ? `vision:${input.userId}:${input.containerId}` : `studio:${input.userId}`,
  );
  await settleGrokRun(deps, deps.settleDurableCodexBillingFn ?? settleDurableCodexBilling, log, input.userId, {
    requestId: input.requestId,
    engineSessionId,
    durationMs: input.durationMs,
    usage: input.usage,
  });
}

/** Text-only Responses body (studio planning / prompt / interpret steps). */
export function grokTextBody(input: {
  upstreamModel: string;
  prompt: string;
  system?: string;
  stream?: boolean;
}): string {
  const instructions = input.system?.trim();
  return JSON.stringify({
    model: input.upstreamModel,
    ...(instructions ? { instructions } : {}),
    input: [{ role: "user", content: [{ type: "input_text", text: input.prompt }] }],
    reasoning: { effort: "low" },
    max_output_tokens: MAX_OUTPUT_TOKENS,
    store: false,
    ...(input.stream ? { stream: true } : {}),
  });
}

export function makeGrokVisionHandler(deps: GrokVisionHandlerDeps): GrokVisionHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: "grokVisionProxy" });
  const newRequestId = deps.newRequestId ?? (() => randomBytes(16).toString("hex"));
  const run = makeGrokRunner(deps);

  return async function handle(req, res, ctx) {
    setSecurityHeaders(res);
    const requestId = ensureRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const reqLog = log.child({ requestId, hostUuid: ctx.hostUuid, boundIp: ctx.boundIp });

    if (req.method !== "POST") {
      sendError(res, 405, "METHOD_NOT_ALLOWED", "POST required", requestId);
      return;
    }

    let verified: Awaited<ReturnType<typeof verifyContainerIdentity>>;
    try {
      verified = await verifyContainerIdentity(deps.identityRepo, ctx, req.headers.authorization);
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        reqLog.warn("identity_failed", { errcode: err.code });
        sendError(res, 401, "UNAUTHORIZED", "container identity verification failed", requestId);
        return;
      }
      throw err;
    }
    const userId = BigInt(verified.userId);
    const containerId = BigInt(verified.containerId);

    let image: { mediaType: VisionMediaType; data: string };
    let prompt: string;
    // Rate limit before reading the body, exactly as before the extraction.
    if (!allowVision(String(verified.containerId), (deps.now ?? Date.now)())) {
      reqLog.warn("rate_limited", { containerId: String(verified.containerId) });
      sendError(res, 429, "RATE_LIMITED", "grok vision rate limit exceeded", requestId);
      return;
    }
    try {
      const raw = await readJsonBody(req, MAX_BODY_BYTES);
      const parsed = VisionRequestSchema.safeParse(raw);
      if (!parsed.success) {
        sendError(res, 400, "BAD_BODY", "invalid request body (expected {image:{mediaType,data},prompt})", requestId);
        return;
      }
      image = parsed.data.image;
      prompt = parsed.data.prompt;
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message, requestId);
        return;
      }
      throw err;
    }
    try {
      const result = await run({
        userId,
        containerId,
        requestId: newRequestId(),
        prompt,
        image,
        billTo: "user",
        rateKey: String(verified.containerId),
        logger: reqLog,
        skipRateLimit: true,
      });
      sendJson(res, 200, { text: result.text, model: result.model });
    } catch (err) {
      if (err instanceof GrokRunError) {
        sendError(res, err.status, err.code, err.message, requestId);
        return;
      }
      throw err;
    }
  };
}
