/**
 * OCV5-1561 — Per-step Codex inflight cost tracker & balance stop-at-zero helper.
 *
 * Every Codex upstream LLM step (`POST /responses`, including Ultra native subagents
 * and Persistent multi-step runs) passes through `internalCodexRelay`. Between steps,
 * PG ledger has not been debited yet (Codex settles once at turn completion via
 * `codexFinalizer`). This module accumulates per-step cost in shared Redis (so
 * split egress and master processes share one view) and reconciles it upon
 * settlement so:
 *   1. Before each `/responses` step: `spendable - inflight <= 0n` → immediate HTTP 402
 *      (`ERR_INSUFFICIENT_CREDITS`) without forwarding upstream; PG or Redis read
 *      failures fail closed with HTTP 503 (`CODEX_BILLING_UNAVAILABLE`).
 *   2. On each `/responses` SSE terminal event: step usage is priced (preferring
 *      the active turn's frozen journal `derivedPricing` with `agentMul`/context/speed
 *      multipliers, falling back to `PricingCache` + wire `service_tier`) and recorded
 *      in Redis BEFORE releasing the terminal SSE chunk to Codex CLI.
 *   3. Each entry is stored under cluster-safe `{uid}` hash-tag keys with its
 *      recording timestamp `recordedAtMs` as ZSET score and a 24h sliding key TTL
 *      (so multi-hour Persistent runs never drop earlier steps).
 *   4. On turn settlement (`codexFinalizer.commit`/`fail`, `abandon`, or durable
 *      `waive`): `cutoffMs = Date.now()` is captured BEFORE querying PG for other
 *      open journals, then `clearInflightBefore(userId, cutoffMs)` atomically deletes
 *      ONLY entries with `recordedAtMs <= cutoffMs` — eliminating any TOCTOU race
 *      with a concurrent Turn B starting after settlement.
 *
 * Zero DDL migrations.
 */

import type Redis from "ioredis";
import type { Pool } from "pg";
import { createLimitRegistry } from "@openclaude/kernel";
import {
  codexServiceTierBillingMultiplier,
  codexTransportModelId,
  type ServiceTier,
} from "@openclaude/protocol";
import { composeMultiplier } from "./agentMultiplier.js";
import { computeCost } from "./calculator.js";
import { parseBillingPricing } from "./persistedBillingPricing.js";
import type { ModelPricing, PricingCache } from "./pricing.js";

/** Lua & JS shared safe integer bound (2^53 - 1). */
const SAFE_INT_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const SAFE_INT_LUA_STR = "9007199254740991";

const _codexInflightLimits = createLimitRegistry();
_codexInflightLimits.register({
  id: "commercial.codex_inflight_budget.max_ttl_sec",
  domain: "commercial.codex_inflight_budget",
  tier: "L2_budget",
  unit: "seconds",
  rationale: "Sliding retention bound for per-step Codex inflight cost entries (covers 24h Persistent runs)",
  onHit: "fail_loud",
  owner: "commercial-billing",
  value: 86_400,
});

/** 24h sliding TTL refreshed on every recorded step so long Persistent runs never
 *  lose earlier steps before turn settlement; settlement clears immediately. */
export const DEFAULT_CODEX_INFLIGHT_TTL_SEC = _codexInflightLimits.resolve(
  "commercial.codex_inflight_budget.max_ttl_sec",
);
const MAX_CODEX_INFLIGHT_TTL_SEC = DEFAULT_CODEX_INFLIGHT_TTL_SEC;

function uidToStr(uid: bigint | number | string): string {
  return typeof uid === "bigint" ? uid.toString() : String(uid);
}

function assertStepId(stepId: string): void {
  if (typeof stepId !== "string" || stepId.length === 0 || stepId.length > 128) {
    throw new TypeError(`stepId must be 1-128 char string, got length=${String(stepId).length}`);
  }
}

function assertSafeBigInt(name: string, v: bigint): void {
  if (v < 0n) throw new TypeError(`${name} must be non-negative, got ${v}`);
  if (v > SAFE_INT_BIGINT) {
    throw new TypeError(`${name}=${v} exceeds Number.MAX_SAFE_INTEGER (2^53-1)`);
  }
}

function assertTtlSeconds(ttlSeconds: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > MAX_CODEX_INFLIGHT_TTL_SEC) {
    throw new TypeError(
      `ttlSeconds must be (0, ${MAX_CODEX_INFLIGHT_TTL_SEC}], got ${ttlSeconds}`,
    );
  }
  return Math.ceil(ttlSeconds);
}

/** Cluster-safe `{uid}` hash-tag keys so multi-key Lua scripts execute atomically. */
function tsKey(uid: string): string {
  return `codex:inflight:u:{${uid}}:ts`;
}
function stepsKey(uid: string): string {
  return `codex:inflight:u:{${uid}}:steps`;
}

export interface CodexInflightBudgetStore {
  /** Idempotently record one completed step's cost (fen/credits); returns new user total. */
  recordStepCost(input: {
    userId: bigint | number | string;
    stepId: string;
    costCredits: bigint;
    ttlSeconds?: number;
  }): Promise<bigint>;

  /** Read total unsettled inflight Codex step cost (fen/credits) for userId. */
  getInflightCost(userId: bigint | number | string): Promise<bigint>;

  /** Deduct a settled turn's cost FIFO from entries recorded <= upToMs when another
   *  concurrent turn is still active; floors at 0 and returns remaining inflight cost. */
  deductSettledCost(input: {
    userId: bigint | number | string;
    amountCredits: bigint;
    upToMs?: number;
  }): Promise<bigint>;

  /** Atomically clear only entries recorded at or before `upToMs` (prevents TOCTOU
   *  race with a newly admitted turn recording steps after the PG idle check). */
  clearInflightBefore(input: {
    userId: bigint | number | string;
    upToMs: number;
  }): Promise<bigint>;

  /** Clear all inflight step entries for userId unconditionally (tests / admin). */
  clearInflightCost(userId: bigint | number | string): Promise<void>;
}

const SUM_SAFE_LUA = `
local SAFE_MAX = ${SAFE_INT_LUA_STR}
local vals = redis.call('HVALS', KEYS[2])
local total = 0
for i = 1, #vals do
  local v = tonumber(vals[i]) or 0
  if v > 0 then
    if total >= SAFE_MAX - v then
      total = SAFE_MAX
      break
    end
    total = total + v
  end
end
if #vals == 0 then
  redis.call('DEL', KEYS[1], KEYS[2])
end
return string.format('%.0f', total)
`;

/**
 * KEYS[1] = ts zset (score = recordedAtMs), KEYS[2] = steps hash
 * ARGV[1] = stepId, ARGV[2] = costCredits, ARGV[3] = nowMs, ARGV[4] = ttlMs
 *
 * Uses sliding key-level PEXPIRE (refreshed on every step) with NO per-step age
 * eviction, so multi-day Persistent runs retain 100% of earlier steps until turn
 * settlement clears them atomically.
 */
const RECORD_STEP_SCRIPT = `
local stepId = ARGV[1]
local cost = tonumber(ARGV[2]) or 0
local nowMs = tonumber(ARGV[3])
local ttlMs = tonumber(ARGV[4])
if cost > 0 then
  redis.call('HSET', KEYS[2], stepId, string.format('%.0f', cost))
  redis.call('ZADD', KEYS[1], nowMs, stepId)
  local nextTtl = ttlMs + 60000
  redis.call('PEXPIRE', KEYS[1], nextTtl)
  redis.call('PEXPIRE', KEYS[2], nextTtl)
end
${SUM_SAFE_LUA}
`;

/**
 * KEYS[1] = ts zset, KEYS[2] = steps hash
 */
const GET_INFLIGHT_SCRIPT = `
${SUM_SAFE_LUA}
`;

/**
 * KEYS[1] = ts zset, KEYS[2] = steps hash
 * ARGV[1] = amountCredits, ARGV[2] = upToMs
 */
const DEDUCT_SETTLED_SCRIPT = `
local remaining = tonumber(ARGV[1]) or 0
local upToMs = tonumber(ARGV[2])
if remaining > 0 then
  local members = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', upToMs)
  for i = 1, #members do
    if remaining <= 0 then break end
    local id = members[i]
    local val = tonumber(redis.call('HGET', KEYS[2], id)) or 0
    if val <= remaining then
      remaining = remaining - val
      redis.call('ZREM', KEYS[1], id)
      redis.call('HDEL', KEYS[2], id)
    else
      redis.call('HSET', KEYS[2], id, string.format('%.0f', val - remaining))
      remaining = 0
    end
  end
end
${SUM_SAFE_LUA}
`;

/**
 * KEYS[1] = ts zset, KEYS[2] = steps hash
 * ARGV[1] = upToMs
 */
const CLEAR_BEFORE_SCRIPT = `
local upToMs = tonumber(ARGV[1])
local targets = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', upToMs)
if #targets > 0 then
  redis.call('ZREM', KEYS[1], unpack(targets))
  redis.call('HDEL', KEYS[2], unpack(targets))
end
${SUM_SAFE_LUA}
`;

export function wrapIoredisForCodexInflightBudget(client: Redis): CodexInflightBudgetStore {
  return {
    async recordStepCost({ userId, stepId, costCredits, ttlSeconds = DEFAULT_CODEX_INFLIGHT_TTL_SEC }) {
      assertStepId(stepId);
      assertSafeBigInt("costCredits", costCredits);
      const ttlSec = assertTtlSeconds(ttlSeconds);
      const uid = uidToStr(userId);
      const raw = (await client.eval(
        RECORD_STEP_SCRIPT,
        2,
        tsKey(uid),
        stepsKey(uid),
        stepId,
        costCredits.toString(),
        String(Date.now()),
        String(ttlSec * 1000),
      )) as string;
      return BigInt(raw);
    },

    async getInflightCost(userId) {
      const uid = uidToStr(userId);
      const raw = (await client.eval(
        GET_INFLIGHT_SCRIPT,
        2,
        tsKey(uid),
        stepsKey(uid),
      )) as string;
      return BigInt(raw);
    },

    async deductSettledCost({ userId, amountCredits, upToMs }) {
      assertSafeBigInt("amountCredits", amountCredits);
      const uid = uidToStr(userId);
      const cutoff = upToMs ?? Date.now();
      const raw = (await client.eval(
        DEDUCT_SETTLED_SCRIPT,
        2,
        tsKey(uid),
        stepsKey(uid),
        amountCredits.toString(),
        String(cutoff),
      )) as string;
      return BigInt(raw);
    },

    async clearInflightBefore({ userId, upToMs }) {
      const uid = uidToStr(userId);
      const raw = (await client.eval(
        CLEAR_BEFORE_SCRIPT,
        2,
        tsKey(uid),
        stepsKey(uid),
        String(upToMs),
      )) as string;
      return BigInt(raw);
    },

    async clearInflightCost(userId) {
      const uid = uidToStr(userId);
      await client.del(tsKey(uid), stepsKey(uid));
    },
  };
}

interface MemStepEntry {
  cost: bigint;
  recordedAtMs: number;
}

interface MemUserBucket {
  expiresAtMs: number;
  entries: Map<string, MemStepEntry>;
}

export class InMemoryCodexInflightBudgetStore implements CodexInflightBudgetStore {
  private readonly buckets = new Map<string, MemUserBucket>();
  private now: () => number = () => Date.now();

  setNowFn(fn: () => number): void {
    this.now = fn;
  }

  private sweep(uid: string): Map<string, MemStepEntry> | null {
    const bucket = this.buckets.get(uid);
    if (!bucket) return null;
    if (bucket.expiresAtMs <= this.now() || bucket.entries.size === 0) {
      this.buckets.delete(uid);
      return null;
    }
    return bucket.entries;
  }

  private sum(uid: string): bigint {
    const entries = this.sweep(uid);
    if (!entries) return 0n;
    let total = 0n;
    for (const entry of entries.values()) {
      if (total >= SAFE_INT_BIGINT - entry.cost) return SAFE_INT_BIGINT;
      total += entry.cost;
    }
    return total;
  }

  async recordStepCost({
    userId,
    stepId,
    costCredits,
    ttlSeconds = DEFAULT_CODEX_INFLIGHT_TTL_SEC,
  }: {
    userId: bigint | number | string;
    stepId: string;
    costCredits: bigint;
    ttlSeconds?: number;
  }): Promise<bigint> {
    assertStepId(stepId);
    assertSafeBigInt("costCredits", costCredits);
    const ttlSec = assertTtlSeconds(ttlSeconds);
    const uid = uidToStr(userId);
    this.sweep(uid);
    if (costCredits > 0n) {
      const nowMs = this.now();
      let bucket = this.buckets.get(uid);
      if (!bucket) {
        bucket = { expiresAtMs: nowMs + ttlSec * 1000, entries: new Map() };
        this.buckets.set(uid, bucket);
      } else {
        // Sliding key-level TTL matches Redis PEXPIRE on every step.
        bucket.expiresAtMs = nowMs + ttlSec * 1000;
      }
      bucket.entries.set(stepId, {
        cost: costCredits,
        recordedAtMs: nowMs,
      });
    }
    return this.sum(uid);
  }

  async getInflightCost(userId: bigint | number | string): Promise<bigint> {
    return this.sum(uidToStr(userId));
  }

  async deductSettledCost({
    userId,
    amountCredits,
    upToMs,
  }: {
    userId: bigint | number | string;
    amountCredits: bigint;
    upToMs?: number;
  }): Promise<bigint> {
    assertSafeBigInt("amountCredits", amountCredits);
    const uid = uidToStr(userId);
    const entries = this.sweep(uid);
    if (!entries) return 0n;
    const cutoff = upToMs ?? this.now();
    let remaining = amountCredits;
    if (remaining > 0n) {
      const ordered = [...entries.entries()]
        .filter(([, entry]) => entry.recordedAtMs <= cutoff)
        .sort((a, b) => a[1].recordedAtMs - b[1].recordedAtMs);
      for (const [id, entry] of ordered) {
        if (remaining <= 0n) break;
        if (entry.cost <= remaining) {
          remaining -= entry.cost;
          entries.delete(id);
        } else {
          entries.set(id, { ...entry, cost: entry.cost - remaining });
          remaining = 0n;
        }
      }
      if (entries.size === 0) this.buckets.delete(uid);
    }
    return this.sum(uid);
  }

  async clearInflightBefore({
    userId,
    upToMs,
  }: {
    userId: bigint | number | string;
    upToMs: number;
  }): Promise<bigint> {
    const uid = uidToStr(userId);
    const entries = this.sweep(uid);
    if (!entries) return 0n;
    for (const [id, entry] of entries) {
      if (entry.recordedAtMs <= upToMs) entries.delete(id);
    }
    if (entries.size === 0) this.buckets.delete(uid);
    return this.sum(uid);
  }

  async clearInflightCost(userId: bigint | number | string): Promise<void> {
    this.buckets.delete(uidToStr(userId));
  }
}

function normalizeWireServiceTier(raw: string | null | undefined): ServiceTier | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === "priority" || v === "fast") return "fast";
  if (v === "ultrafast") return "ultrafast";
  return null;
}

function safeNonNegInt(value: number | null | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function modelsShareTransport(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  return codexTransportModelId(ta) === codexTransportModelId(tb);
}

function resolvePricingForCodexStep(
  pricing: Pick<PricingCache, "get">,
  modelId: string | null | undefined,
  responseModel: string | null | undefined,
): ModelPricing | null {
  const candidates: string[] = [];
  for (const raw of [modelId, responseModel]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    candidates.push(trimmed);
    const transport = codexTransportModelId(trimmed);
    if (transport && transport !== trimmed) candidates.push(transport);
  }
  for (const id of candidates) {
    const found = pricing.get(id);
    if (found) return found;
  }
  return null;
}

export interface ActiveCodexJournalPricing {
  pricing: ModelPricing;
  serviceTier: ServiceTier | null;
}

/**
 * Load active inflight turns' frozen `billingPricing` snapshots (which already
 * include `agentMul`, context-tier, and admitted speed-tier multipliers) paired
 * with their admitted `serviceTier` so per-step relay pricing matches final
 * settlement 1:1 without cross-tier contamination between concurrent turns.
 *
 * Best-effort: returns an empty array if the table/query is unavailable.
 */
export async function loadActiveCodexJournalPricings(
  pgPool: Pool,
  userId: bigint,
): Promise<ActiveCodexJournalPricing[]> {
  try {
    const res = await pgPool.query<{
      model: string | null;
      service_tier: string | null;
      billing_pricing: unknown;
    }>(
      `SELECT ctx->>'model' AS model,
              ctx->>'serviceTier' AS service_tier,
              ctx->'billingPricing' AS billing_pricing
         FROM request_finalize_journal
        WHERE user_id = $1
          AND state = 'inflight'
          AND ctx ? 'billingPricing'
        ORDER BY created_at DESC
        LIMIT 8`,
      [userId.toString()],
    );
    const out: ActiveCodexJournalPricing[] = [];
    for (const row of res.rows) {
      if (typeof row.model !== "string" || !row.model) continue;
      const parsed = parseBillingPricing(row.billing_pricing, row.model);
      if (parsed) {
        out.push({
          pricing: parsed,
          serviceTier: normalizeWireServiceTier(row.service_tier),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function pickFrozenPricingForStep(
  frozenPricings: readonly ActiveCodexJournalPricing[] | undefined,
  modelId: string | null | undefined,
  responseModel: string | null | undefined,
  wireTier: ServiceTier | null,
): ModelPricing | null {
  if (!frozenPricings || frozenPricings.length === 0) return null;
  const targets = [modelId, responseModel].filter((m): m is string => typeof m === "string" && m.trim().length > 0);
  const tierMatched = frozenPricings.filter((fp) => fp.serviceTier === wireTier);
  const pool = tierMatched.length > 0 ? tierMatched : [];
  if (targets.length === 0) {
    // When request_context was skipped (>2MB) and response omitted model, reuse
    // the sole active frozen pricing snapshot for this tier if unambiguous.
    return pool.length === 1 ? pool[0].pricing : null;
  }
  let best: ModelPricing | null = null;
  for (const fp of pool) {
    if (!targets.some((t) => modelsShareTransport(fp.pricing.model_id, t))) continue;
    if (!best || Number(fp.pricing.multiplier) > Number(best.multiplier)) {
      best = fp.pricing;
    }
  }
  return best;
}

export interface ComputeCodexStepCostResult {
  costCredits: bigint;
  hasTokens: boolean;
  pricingResolved: boolean;
}

/**
 * Compute single-step Codex cost (in fen/credits) from an OpenAI Responses SSE
 * `usage` observation, reporting whether positive tokens were present and
 * whether pricing resolved (so callers can fail-closed if positive tokens are
 * unpriceable).
 *
 * OpenAI Responses API semantics:
 *   - `input_tokens` includes `input_tokens_details.cached_tokens`
 *     → `uncached_input = max(0, input_tokens - cached_tokens)`
 *   - `output_tokens` includes `output_tokens_details.reasoning_tokens`
 *     → `billable_output = max(output_tokens, reasoning_tokens)`
 *   - Prefers matching frozen journal `derivedPricing` filtered by both model
 *     transport AND admitted `serviceTier` (preserving `agentMul` + context tier
 *     without cross-tier leakage); otherwise falls back to `PricingCache` + wire
 *     `service_tier` multiplier (`priority`/`fast` 2×, `ultrafast` 6×).
 */
export function computeCodexStepCostDetailed(input: {
  pricing: Pick<PricingCache, "get">;
  frozenPricings?: readonly ActiveCodexJournalPricing[];
  modelId?: string | null;
  responseModel?: string | null;
  serviceTier?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
}): ComputeCodexStepCostResult {
  const rawInput = safeNonNegInt(input.inputTokens);
  const cachedInput = Math.min(rawInput, safeNonNegInt(input.cachedInputTokens));
  const uncachedInput = rawInput - cachedInput;
  const cacheWrite = safeNonNegInt(input.cacheWriteTokens);
  const output = Math.max(safeNonNegInt(input.outputTokens), safeNonNegInt(input.reasoningTokens));
  const hasTokens = uncachedInput > 0 || cachedInput > 0 || cacheWrite > 0 || output > 0;
  if (!hasTokens) {
    return { costCredits: 0n, hasTokens: false, pricingResolved: true };
  }

  const wireTier = normalizeWireServiceTier(input.serviceTier);
  const frozen = pickFrozenPricingForStep(
    input.frozenPricings,
    input.modelId,
    input.responseModel,
    wireTier,
  );
  let effectivePricing: ModelPricing | null = frozen;
  if (!effectivePricing) {
    const basePricing = resolvePricingForCodexStep(
      input.pricing,
      input.modelId,
      input.responseModel,
    );
    if (!basePricing) {
      return { costCredits: 0n, hasTokens: true, pricingResolved: false };
    }
    effectivePricing = basePricing;
    if (wireTier !== null) {
      const tierMul = codexServiceTierBillingMultiplier(basePricing.model_id, wireTier);
      if (tierMul) {
        effectivePricing = {
          ...basePricing,
          multiplier: composeMultiplier(basePricing.multiplier, tierMul),
        };
      }
    }
  }

  try {
    const costCredits = computeCost(
      {
        input_tokens: BigInt(uncachedInput),
        output_tokens: BigInt(output),
        cache_read_tokens: BigInt(cachedInput),
        cache_write_tokens: BigInt(cacheWrite),
      },
      effectivePricing,
    ).cost_credits;
    return { costCredits, hasTokens: true, pricingResolved: true };
  } catch {
    return { costCredits: 0n, hasTokens: true, pricingResolved: false };
  }
}

export function computeCodexStepCostCredits(
  input: Parameters<typeof computeCodexStepCostDetailed>[0],
): bigint {
  return computeCodexStepCostDetailed(input).costCredits;
}

/**
 * Reconcile the user's Redis inflight Codex cost tracker after a turn settles or
 * aborts. Best-effort: never throws and never blocks financial settlement.
 *
 * Captures `cutoffMs = Date.now()` BEFORE querying PG for other open journals:
 * - When no other open (`inflight` / `finalizing`) journal rows exist for the user,
 *   atomically clears ONLY entries recorded at or before `cutoffMs` (preserving any
 *   concurrent turn that starts after `cutoffMs`).
 * - When another concurrent turn is still active, deducts only the settled turn's
 *   cost FIFO from entries recorded <= `cutoffMs`.
 */
export async function clearOrDeductCodexInflightOnSettle(args: {
  store: CodexInflightBudgetStore;
  pgPool: Pool;
  userId: bigint;
  settledRequestId: string;
  settledCostCredits: bigint;
  nowMs?: () => number;
}): Promise<void> {
  const { store, pgPool, userId, settledRequestId, settledCostCredits } = args;
  const cutoffMs = (args.nowMs ?? Date.now)();
  let hasOtherActiveTurn = false;
  let checkedActive = false;
  try {
    const res = await pgPool.query<{ present: number }>(
      `SELECT 1 AS present
         FROM request_finalize_journal
        WHERE user_id = $1
          AND state IN ('inflight', 'finalizing')
          AND request_id <> $2
        LIMIT 1`,
      [userId.toString(), settledRequestId],
    );
    hasOtherActiveTurn = res.rows.length > 0;
    checkedActive = true;
  } catch {
    // PG check failed transiently; fall back to deducting settledCostCredits.
  }
  try {
    if (checkedActive && !hasOtherActiveTurn) {
      await store.clearInflightBefore({ userId, upToMs: cutoffMs });
    } else if (settledCostCredits > 0n) {
      await store.deductSettledCost({
        userId,
        amountCredits: settledCostCredits,
        upToMs: cutoffMs,
      });
    }
  } catch {
    // Best-effort Redis cleanup; sliding TTL guarantees eventual expiry.
  }
}
