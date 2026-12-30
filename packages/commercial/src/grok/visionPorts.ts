/** The catalog, executor, request overrides and accounting contracts of the vision adapter.
 * Apart from the accepted image types, these are compile-time only. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import type { Dispatcher } from "undici";
import type { getFreshGrokAccessToken } from "../account-pool/grokOAuth.js";
import type { deriveEngineSessionId } from "../billing/codexFinalizer.js";
import type { settleDurableCodexBilling } from "../billing/durableCodexBilling.js";
import type {
  attributeOpenTurn,
  openTurnDispatchColumns,
  visionOpenTurnCtx,
} from "../billing/openTurnAttribution.js";
import type { ModelCatalogSnapshot } from "../billing/modelCatalog.js";
import type { serializeBillingPricing } from "../billing/persistedBillingPricing.js";
import type { PricingCache } from "../billing/pricing.js";
import type {
  InsufficientCreditsError,
  estimateMaxCost,
  preCheckWithCost,
  releasePreCheck,
  PreCheckRedis,
} from "../billing/preCheck.js";
import type { abortInflightJournal, readJournalForTakeover, startInflightJournal } from "../billing/proxyBilling.js";
import type { StaticProviderId, StaticProviderKeys } from "@openclaude/protocol";
import type { ContainerIdentityRepo } from "../crypto/containerVerifier.js";
import type { UserModelAuthzLoader } from "../types/userModelScope.js";
import type { Logger } from "../logging/logger.js";
import type { ResponsesSource } from "./responsesStream.js";

export const MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type VisionMediaType = (typeof MEDIA_TYPES)[number];

export const DIRECTOR_VIDEO_MEDIA_TYPES = ["video/mp4", "video/webm"] as const;
export type DirectorVideoMediaType = (typeof DIRECTOR_VIDEO_MEDIA_TYPES)[number];
export const DIRECTOR_AUDIO_MEDIA_TYPES = ["audio/wav", "audio/mpeg"] as const;
export type DirectorAudioMediaType = (typeof DIRECTOR_AUDIO_MEDIA_TYPES)[number];
export interface DirectorInlineMedia {
  video?: { mediaType: DirectorVideoMediaType; data: string };
  audio?: { mediaType: DirectorAudioMediaType; data: string };
}

export interface GrokVisionUsage {
  input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

type HandlerCtx = { hostUuid: string; boundIp: string };

type UpstreamResponse = ResponsesSource & {
  statusCode: number;
};

export interface GrokVisionCatalog {
  assertFresh(): Promise<ModelCatalogSnapshot>;
}

// Request overrides are optional, but production services never are. This
// adapter cannot pick a default credential provider or settlement backend.
export interface VisionRunServices {
  readonly getFreshGrokAccessToken: typeof getFreshGrokAccessToken;
  readonly deriveEngineSessionId: typeof deriveEngineSessionId;
  readonly settleDurableCodexBilling: typeof settleDurableCodexBilling;
  readonly attributeOpenTurn: typeof attributeOpenTurn;
  readonly openTurnDispatchColumns: typeof openTurnDispatchColumns;
  readonly visionOpenTurnCtx: typeof visionOpenTurnCtx;
  readonly serializeBillingPricing: typeof serializeBillingPricing;
  readonly InsufficientCreditsError: typeof InsufficientCreditsError;
  readonly estimateMaxCost: typeof estimateMaxCost;
  readonly preCheckWithCost: typeof preCheckWithCost;
  readonly releasePreCheck: typeof releasePreCheck;
  readonly abortInflightJournal: typeof abortInflightJournal;
  readonly readJournalForTakeover: typeof readJournalForTakeover;
  readonly startInflightJournal: typeof startInflightJournal;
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
  media?: DirectorInlineMedia;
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
