import { createHash } from "node:crypto";

import {
  isClientMessageId,
  isNonJournalDurableBillingEngine,
  type CallTokenUsageSnapshot,
  type DurableCodexBilling,
  type TurnWaiveReason,
} from "@openclaude/protocol";
import type { MessageLike } from "@openclaude/storage";

export type LosslessTurnPayload = {
  sessionId: string;
  agentId: string;
  turnIndex: number;
  clientMessageId?: string;
  status: "completed" | "interrupted" | "crashed";
  waiveReason?: TurnWaiveReason;
  turnKey: string;
  continuationOfTurnKey?: string;
  parentTurnKey?: string;
  text: string;
  thinkingText?: string;
  createdAt: number;
  requestId?: string;
  agentSessionId?: string;
  goalId?: string;
  goalStateRevision?: number;
  usage?: Record<string, unknown>;
  truncated?: boolean;
  truncatedReason?: "max_tokens" | "pause_turn";
  errorCode?: string;
  errorDetail?: string;
  tools?: Array<Record<string, unknown>>;
  assistantSegments?: Array<{
    index: number;
    text: string;
    ts: number;
    eventOrdinal?: number;
    _callUsage?: CallTokenUsageSnapshot;
  }>;
  thinkingSegments?: Array<{
    index: number;
    text: string;
    ts: number;
    eventOrdinal?: number;
    _callUsage?: CallTokenUsageSnapshot;
  }>;
  agentGroups?: Array<Record<string, unknown>>;
  structuredBlocks?: Array<Record<string, unknown>>;
  runtimeEvents?: Array<{
    ordinal: number;
    observedAt: number;
    source: "ccb" | "codex-jsonrpc" | "gateway";
    payload: unknown;
  }>;
  engineBilling?: DurableCodexBilling;
};

export type LosslessTurnRecord = {
  id: string;
  role: string;
  ts: number;
  payload: MessageLike & { id: string };
  payloadBytes: Buffer;
  payloadSha256: string;
  eventOrdinal?: number;
};

export type MaterializedLosslessTurn = {
  payload: LosslessTurnPayload;
  /** Physical PostgreSQL rows after optional runtime-event batching. */
  records: LosslessTurnRecord[];
  /** Exact pre-batch record cardinality exposed on the hot anchor. */
  logicalRecordCount: number;
  /** Deterministic digest of every runtime batch manifest, if batching occurred. */
  runtimeBatchManifestSha256?: string;
  /** Logical ids are retained for v1/v2 collision checks even when physically batched. */
  logicalRecordIds: string[];
  billingAnchorId: string;
  /** Root + delegate final billing frames, each validated against the owning
   * tape locator. Master must settle all of them before ACKing finalize. */
  engineBillings: DurableCodexBilling[];
};

const SAFE_AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_TURN_KEY = /^[0-9a-f]{64}$/;
const SAFE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TURN_WAIVE_REASONS = new Set<TurnWaiveReason>([
  "idle_timeout",
  "no_response",
  "platform_authority_expired",
  "turn_limit",
]);
const ALLOWED_GOAL_USAGE_ENGINES = new Set([
  "ccb",
  "codex",
  "grok",
  "cursor",
  "zcode",
  "antigravity",
  "pi",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Detect only the legacy raw billing field at its two sanctioned locations;
 * user/tool text that happens to contain the word `errorReason` is unrelated. */
export function hasLegacyRawBillingReason(raw: unknown): boolean {
  if (!isObject(raw)) return false;
  if (isObject(raw.engineBilling) && Object.prototype.hasOwnProperty.call(raw.engineBilling, "errorReason")) {
    return true;
  }
  if (!Array.isArray(raw.agentGroups)) return false;
  return raw.agentGroups.some((group) =>
    isObject(group) && Array.isArray(group.engineBillings) &&
    group.engineBillings.some((billing) =>
      isObject(billing) && Object.prototype.hasOwnProperty.call(billing, "errorReason")));
}

export function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") throw new Error(`turn tape payload.${key} must be a string`);
  return value;
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`turn tape payload.${key} must be a string`);
  return value;
}

export function requiredInt(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`turn tape payload.${key} must be a non-negative safe integer`);
  }
  return value;
}

function optionalPositiveInt(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`turn tape payload.${key} must be a positive safe integer`);
  }
  return value;
}

function optionalObject(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`turn tape payload.${key} must be an object`);
  return value;
}

function optionalObjectArray(obj: Record<string, unknown>, key: string): Array<Record<string, unknown>> | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => !isObject(entry))) {
    throw new Error(`turn tape payload.${key} must be an object array`);
  }
  return value as Array<Record<string, unknown>>;
}

function parseCallUsage(value: unknown, path: string): CallTokenUsageSnapshot | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`turn tape payload.${path} must be an object`);
  const callId = requiredString(value, "callId");
  if (!callId) throw new Error(`turn tape payload.${path}.callId must not be empty`);
  if (
    !Array.isArray(value.targetIds) ||
    value.targetIds.length === 0 ||
    value.targetIds.some((id) => typeof id !== "string" || !id)
  ) {
    throw new Error(`turn tape payload.${path}.targetIds must be a non-empty string array`);
  }
  const usageValue = value.usage;
  if (!isObject(usageValue)) {
    throw new Error(`turn tape payload.${path}.usage must be an object`);
  }
  const count = (key: string): number | undefined => {
    const raw = usageValue[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`turn tape payload.${path}.usage.${key} must be a non-negative safe integer`);
    }
    return raw;
  };
  const totalTokens = count("totalTokens");
  if (totalTokens === undefined) {
    throw new Error(`turn tape payload.${path}.usage.totalTokens is required`);
  }
  const inputTokens = count("inputTokens");
  const outputTokens = count("outputTokens");
  const cacheReadTokens = count("cacheReadTokens");
  const cacheCreationTokens = count("cacheCreationTokens");
  return {
    callId,
    targetIds: [...value.targetIds] as string[],
    usage: {
      totalTokens,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    },
  };
}

function parseSegments(
  obj: Record<string, unknown>,
  key: "assistantSegments" | "thinkingSegments",
): LosslessTurnPayload[typeof key] {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`turn tape payload.${key} must be an array`);
  return value.map((raw, ordinal) => {
    if (!isObject(raw)) throw new Error(`turn tape payload.${key}[${ordinal}] must be an object`);
    const eventOrdinal = raw.eventOrdinal === undefined ? undefined : requiredInt(raw, "eventOrdinal");
    const callUsage = parseCallUsage(raw._callUsage, `${key}[${ordinal}]._callUsage`);
    return {
      index: requiredInt(raw, "index"),
      text: requiredString(raw, "text"),
      ts: requiredInt(raw, "ts"),
      ...(eventOrdinal !== undefined ? { eventOrdinal } : {}),
      ...(callUsage ? { _callUsage: callUsage } : {}),
    };
  });
}

function parseRuntimeEvents(obj: Record<string, unknown>): LosslessTurnPayload["runtimeEvents"] {
  const value = obj.runtimeEvents;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("turn tape payload.runtimeEvents must be an array");
  return value.map((entry, index) => {
    if (!isObject(entry)) throw new Error(`turn tape payload.runtimeEvents[${index}] must be an object`);
    const source = entry.source;
    if (source !== "ccb" && source !== "codex-jsonrpc" && source !== "gateway") {
      throw new Error(`turn tape payload.runtimeEvents[${index}].source is invalid`);
    }
    return {
      ordinal: requiredInt(entry, "ordinal"),
      observedAt: requiredInt(entry, "observedAt"),
      source,
      payload: entry.payload,
    };
  });
}

function parseEngineBillingValue(value: unknown, path: string): DurableCodexBilling {
  const prefix = `turn tape payload.${path}`;
  if (!isObject(value)) throw new Error(`${prefix} must be an object`);
  const finiteInt = (raw: unknown, field: string): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`${prefix}.${field} is invalid`);
    }
    return raw;
  };
  const requestId = requiredString(value, "requestId");
  const engineSessionId = requiredString(value, "engineSessionId");
  if (!/^[0-9a-f]{32}$/.test(requestId)) throw new Error(`${prefix}.requestId is invalid`);
  if (!/^oceng-[0-9a-f]{48}$/.test(engineSessionId)) {
    throw new Error(`${prefix}.engineSessionId is invalid`);
  }
  if (value.status !== "success" && value.status !== "error") {
    throw new Error(`${prefix}.status is invalid`);
  }
  const rawDisc: unknown = value.engine;
  if (rawDisc !== undefined && !isNonJournalDurableBillingEngine(rawDisc)) {
    throw new Error(`${prefix}.engine is invalid`);
  }
  if (value.terminalCode !== undefined &&
      value.terminalCode !== "USER_CANCELLED" &&
      value.terminalCode !== "CODEX_ERROR" &&
      value.terminalCode !== "AUTH_UNAVAILABLE" &&
      value.terminalCode !== "QUOTA_UNAVAILABLE") {
    throw new Error(`${prefix}.terminalCode is invalid`);
  }
  for (const key of ["turnKey", "parentTurnKey"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || !SAFE_TURN_KEY.test(value[key] as string))) {
      throw new Error(`${prefix}.${key} is invalid`);
    }
  }
  if (value.parentSessionId !== undefined &&
      (typeof value.parentSessionId !== "string" || value.parentSessionId.length < 1 || value.parentSessionId.length > 256)) {
    throw new Error(`${prefix}.parentSessionId is invalid`);
  }
  if (value.delegateAgentId !== undefined &&
      (typeof value.delegateAgentId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.delegateAgentId))) {
    throw new Error(`${prefix}.delegateAgentId is invalid`);
  }
  finiteInt(value.durationMs, "durationMs");
  if (value.errorReason !== undefined && typeof value.errorReason !== "string") {
    throw new Error(`${prefix}.errorReason is invalid`);
  }
  if (value.usage !== undefined) {
    if (!isObject(value.usage)) throw new Error(`${prefix}.usage is invalid`);
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "reasoning_output_tokens",
    ]) finiteInt(value.usage[key], `usage.${key}`);
  }
  if (value.rateLimits !== undefined) {
    if (!isObject(value.rateLimits)) throw new Error(`${prefix}.rateLimits is invalid`);
    for (const key of ["util5h", "util7d"] as const) {
      const raw = value.rateLimits[key];
      if (raw !== undefined && (typeof raw !== "number" || !Number.isFinite(raw))) {
        throw new Error(`${prefix}.rateLimits.${key} is invalid`);
      }
    }
    for (const key of ["reset5h", "reset7d"] as const) {
      const raw = value.rateLimits[key];
      if (raw !== undefined && typeof raw !== "string") {
        throw new Error(`${prefix}.rateLimits.${key} is invalid`);
      }
    }
  }
  const exact = structuredClone(value);
  const legacyReason = exact.errorReason;
  Reflect.deleteProperty(exact, "errorReason");
  if (
    exact.status === "error" &&
    exact.terminalCode !== "USER_CANCELLED" &&
    exact.terminalCode !== "CODEX_ERROR" &&
    exact.terminalCode !== "AUTH_UNAVAILABLE" &&
    exact.terminalCode !== "QUOTA_UNAVAILABLE"
  ) {
    exact.terminalCode = legacyReason === "codex turn interrupted"
      ? "USER_CANCELLED"
      : "CODEX_ERROR";
  }
  return exact as unknown as DurableCodexBilling;
}

function parseEngineBilling(obj: Record<string, unknown>): DurableCodexBilling | undefined {
  const value = obj.engineBilling;
  if (value === undefined) return undefined;
  return parseEngineBillingValue(value, "engineBilling");
}

function parseAgentGroups(obj: Record<string, unknown>): Array<Record<string, unknown>> | undefined {
  const groups = optionalObjectArray(obj, "agentGroups");
  if (groups === undefined) return undefined;
  return groups.map((group, groupIndex) => {
    const exact = structuredClone(group);
    const rawUsage = group.goalUsageRecords;
    if (rawUsage !== undefined) {
      if (!Array.isArray(rawUsage)) {
        throw new Error(`turn tape payload.agentGroups[${groupIndex}].goalUsageRecords must be an array`);
      }
      exact.goalUsageRecords = rawUsage.map((record, recordIndex) => {
        if (!isObject(record)) {
          throw new Error(`turn tape payload.agentGroups[${groupIndex}].goalUsageRecords[${recordIndex}] must be an object`);
        }
        const runId = requiredString(record, "runId");
        const agentId = requiredString(record, "agentId");
        if (!runId || runId.length > 128 || !SAFE_AGENT_ID.test(agentId)) {
          throw new Error(`turn tape payload.agentGroups[${groupIndex}].goalUsageRecords[${recordIndex}] identity is invalid`);
        }
        const rawEngine = record.engine;
        if (typeof rawEngine !== "string" || !ALLOWED_GOAL_USAGE_ENGINES.has(rawEngine)) {
          throw new Error(`turn tape payload.agentGroups[${groupIndex}].goalUsageRecords[${recordIndex}].engine is invalid`);
        }
        return {
          runId,
          agentId,
          engine: rawEngine,
          inputTokens: requiredInt(record, "inputTokens"),
          outputTokens: requiredInt(record, "outputTokens"),
          cacheReadTokens: requiredInt(record, "cacheReadTokens"),
          cacheCreationTokens: requiredInt(record, "cacheCreationTokens"),
        };
      });
    }
    const rawBillings = group.engineBillings;
    if (rawBillings === undefined) return exact;
    if (!Array.isArray(rawBillings)) {
      throw new Error(`turn tape payload.agentGroups[${groupIndex}].engineBillings must be an array`);
    }
    return {
      ...exact,
      engineBillings: rawBillings.map((billing, billingIndex) =>
        parseEngineBillingValue(
          billing,
          `agentGroups[${groupIndex}].engineBillings[${billingIndex}]`,
        )),
    };
  });
}

/** Strictly validates routing/identity fields while leaving generated content unbounded. */
/** Stable fingerprint of one agent-group envelope. Internal ordinals are not content. */
export function canonicalAgentGroupFingerprint(group: Record<string, unknown>): string {
  const json = JSON.stringify(group, (key, current) => {
    if (key === "_ocEventOrdinal") return undefined;
    if (!current || typeof current !== "object" || Array.isArray(current)) return current;
    const sorted: Record<string, unknown> = {};
    for (const next of Object.keys(current as Record<string, unknown>).sort()) {
      sorted[next] = (current as Record<string, unknown>)[next];
    }
    return sorted;
  });
  if (json === undefined) throw new Error("agent group is not JSON serializable");
  return createHash("sha256").update("oc-late-delegate-root-v1\0").update(json).digest("hex");
}

/** Timeline/ordinal wrappers only. Content, _delegateStatus, billings, requestId stay. */
const PUBLISHED_AGENT_GROUP_WRAPPER_KEYS = new Set([
  "_ocEventOrdinal",
  "_recordOrdinal",
  "_turnTapeOrdinal",
  "_turnTapeId",
  "_timelineProcessKey",
  "_timelineIdentity",
  "_timelineLogicalOrdinal",
  "_lifecycle",
  "_lifecycleEpoch",
]);

export function canonicalPublishedAgentGroupRecordFingerprint(record: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (PUBLISHED_AGENT_GROUP_WRAPPER_KEYS.has(key)) continue;
    normalized[key] = record[key];
  }
  return canonicalAgentGroupFingerprint(normalized);
}

export function parseLosslessTurnPayload(raw: unknown): LosslessTurnPayload {
  if (!isObject(raw)) throw new Error("turn tape payload must be an object");
  const sessionId = requiredString(raw, "sessionId");
  const agentId = requiredString(raw, "agentId");
  const turnIndex = requiredInt(raw, "turnIndex");
  const clientMessageId = optionalString(raw, "clientMessageId");
  if (clientMessageId !== undefined && !isClientMessageId(clientMessageId)) {
    throw new Error("turn tape payload.clientMessageId is invalid");
  }
  const status = raw.status;
  const turnKey = requiredString(raw, "turnKey");
  if (sessionId.length < 8 || sessionId.length > 50) throw new Error("turn tape payload.sessionId is invalid");
  if (!SAFE_AGENT_ID.test(agentId)) throw new Error("turn tape payload.agentId is invalid");
  if (status !== "completed" && status !== "interrupted" && status !== "crashed") {
    throw new Error("turn tape payload.status is invalid");
  }
  if (!SAFE_TURN_KEY.test(turnKey)) throw new Error("turn tape payload.turnKey is invalid");
  const waiveReason = optionalString(raw, "waiveReason");
  if (waiveReason !== undefined && !TURN_WAIVE_REASONS.has(waiveReason as TurnWaiveReason)) {
    throw new Error("turn tape payload.waiveReason is invalid");
  }
  const parentTurnKey = optionalString(raw, "parentTurnKey");
  if (parentTurnKey !== undefined && !SAFE_TURN_KEY.test(parentTurnKey)) {
    throw new Error("turn tape payload.parentTurnKey is invalid");
  }
  const continuationOfTurnKey = optionalString(raw, "continuationOfTurnKey");
  if (continuationOfTurnKey !== undefined && !SAFE_TURN_KEY.test(continuationOfTurnKey)) {
    throw new Error("turn tape payload.continuationOfTurnKey is invalid");
  }
  const truncated = raw.truncated;
  if (truncated !== undefined && typeof truncated !== "boolean") {
    throw new Error("turn tape payload.truncated must be boolean");
  }
  const truncatedReason = optionalString(raw, "truncatedReason");
  if (truncatedReason !== undefined && truncatedReason !== "max_tokens" && truncatedReason !== "pause_turn") {
    throw new Error("turn tape payload.truncatedReason is invalid");
  }
  const thinkingText = optionalString(raw, "thinkingText");
  const createdAt = optionalPositiveInt(raw, "createdAt");
  if (createdAt === undefined) throw new Error("turn tape payload.createdAt is required");
  const requestId = optionalString(raw, "requestId");
  const agentSessionId = optionalString(raw, "agentSessionId");
  const goalId = optionalString(raw, "goalId");
  const goalStateRevision = optionalPositiveInt(raw, "goalStateRevision");
  if ((goalId === undefined) !== (goalStateRevision === undefined)) {
    throw new Error("turn tape payload goalId and goalStateRevision must be present together");
  }
  if (goalId !== undefined && !SAFE_UUID.test(goalId)) {
    throw new Error("turn tape payload.goalId is invalid");
  }
  const usage = optionalObject(raw, "usage");
  const errorCode = optionalString(raw, "errorCode");
  const errorDetail = optionalString(raw, "errorDetail");
  const tools = optionalObjectArray(raw, "tools")?.map((tool, index) => {
    const callUsage = parseCallUsage(tool._callUsage, `tools[${index}]._callUsage`);
    return {
      ...tool,
      ...(callUsage ? { _callUsage: callUsage } : {}),
    };
  });
  const assistantSegments = parseSegments(raw, "assistantSegments");
  const thinkingSegments = parseSegments(raw, "thinkingSegments");
  const agentGroups = parseAgentGroups(raw);
  const structuredBlocks = optionalObjectArray(raw, "structuredBlocks")?.map((block, index) => {
    const callUsage = parseCallUsage(block._callUsage, `structuredBlocks[${index}]._callUsage`);
    return {
      ...block,
      ...(callUsage ? { _callUsage: callUsage } : {}),
    };
  });
  const runtimeEvents = parseRuntimeEvents(raw);
  const engineBilling = parseEngineBilling(raw);
  if (engineBilling !== undefined) {
    if (requestId !== engineBilling.requestId) {
      throw new Error("turn tape payload engineBilling.requestId does not match requestId");
    }
    if (engineBilling.turnKey !== turnKey || engineBilling.parentTurnKey !== undefined) {
      throw new Error("turn tape payload root engineBilling turn locator is invalid");
    }
  }
  const seenBillingRequestIds = new Set<string>();
  if (engineBilling) seenBillingRequestIds.add(engineBilling.requestId);
  // OCV5-180 / 189 — root tapes accept same-session, well-formed billing
  // locators from older writers that drained a prior turn's delegate card.
  // This is read compatibility, not a legacy-version gate. New writers keep
  // exact ownership at admission; continuations must still bill their OWNER,
  // never their derived tape key or another turn. Keep billing bytes unchanged.
  const groupBillingOwnerTurnKey = continuationOfTurnKey ?? turnKey;
  for (let groupIndex = 0; groupIndex < (agentGroups ?? []).length; groupIndex++) {
    const group = agentGroups![groupIndex]!;
    const billings = group.engineBillings;
    if (billings === undefined) continue;
    for (let billingIndex = 0; billingIndex < (billings as DurableCodexBilling[]).length; billingIndex++) {
      const billing = (billings as DurableCodexBilling[])[billingIndex]!;
      if (
        typeof billing.parentTurnKey !== "string" ||
        !SAFE_TURN_KEY.test(billing.parentTurnKey) ||
        billing.parentSessionId !== sessionId ||
        (continuationOfTurnKey !== undefined && billing.parentTurnKey !== groupBillingOwnerTurnKey)
      ) {
        throw new Error(
          `turn tape payload.agentGroups[${groupIndex}].engineBillings[${billingIndex}] parent locator is invalid`,
        );
      }
      if (!billing.delegateAgentId) {
        throw new Error(
          `turn tape payload.agentGroups[${groupIndex}].engineBillings[${billingIndex}] delegateAgentId is required`,
        );
      }
      if (seenBillingRequestIds.has(billing.requestId)) {
        throw new Error("turn tape payload contains duplicate engine billing requestId");
      }
      seenBillingRequestIds.add(billing.requestId);
    }
  }
  if (continuationOfTurnKey !== undefined) {
    // Shared continuation invariants: completed, empty text, no second paid
    // turn identity, no error/waiver/dispatch-adjacent fields.
    const continuationBaseInvalid =
      status !== "completed" ||
      requiredString(raw, "text") !== "" ||
      parentTurnKey !== undefined ||
      waiveReason !== undefined ||
      clientMessageId !== undefined ||
      requestId !== undefined ||
      agentSessionId !== undefined ||
      goalId !== undefined ||
      goalStateRevision !== undefined ||
      usage !== undefined ||
      thinkingText !== undefined ||
      truncated !== undefined ||
      truncatedReason !== undefined ||
      errorCode !== undefined ||
      errorDetail !== undefined ||
      tools !== undefined ||
      assistantSegments !== undefined ||
      thinkingSegments !== undefined ||
      structuredBlocks !== undefined ||
      engineBilling !== undefined;
    // OCV5-180 B1 — restricted agent-group continuation: exactly the late
    // delegate team card (text='', completed, owner-scoped billing). The
    // group's own runtimeEvents/transcript ride inside the group envelope;
    // top-level runtimeEvents stay forbidden in this branch.
    if (agentGroups !== undefined) {
      if (continuationBaseInvalid || agentGroups.length === 0 || runtimeEvents?.length) {
        throw new Error("turn tape agent-group continuation must contain only completed agentGroups");
      }
    } else if (continuationBaseInvalid || !runtimeEvents?.length) {
      throw new Error("turn tape continuation must contain only completed runtimeEvents");
    }
  }
  return {
    sessionId,
    agentId,
    turnIndex,
    status,
    turnKey,
    ...(waiveReason !== undefined ? { waiveReason: waiveReason as TurnWaiveReason } : {}),
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(continuationOfTurnKey !== undefined ? { continuationOfTurnKey } : {}),
    ...(parentTurnKey !== undefined ? { parentTurnKey } : {}),
    text: requiredString(raw, "text"),
    ...(thinkingText !== undefined ? { thinkingText } : {}),
    createdAt,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(agentSessionId !== undefined ? { agentSessionId } : {}),
    ...(goalId !== undefined ? { goalId, goalStateRevision: goalStateRevision! } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(truncated === true ? { truncated: true } : {}),
    ...(truncatedReason !== undefined ? { truncatedReason } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(errorDetail !== undefined ? { errorDetail } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(assistantSegments !== undefined ? { assistantSegments } : {}),
    ...(thinkingSegments !== undefined ? { thinkingSegments } : {}),
    ...(agentGroups !== undefined ? { agentGroups } : {}),
    ...(structuredBlocks !== undefined ? { structuredBlocks } : {}),
    ...(runtimeEvents !== undefined ? { runtimeEvents } : {}),
    ...(engineBilling !== undefined ? { engineBilling } : {}),
  };
}

/** Sum the root execution and every delegate execution exactly once. The
 * normalized per-run records remain unaggregated on the tape so nested mixed
 * engine trees can be audited without re-reading billing ledgers. */
export function computeGoalTokensUsed(payload: LosslessTurnPayload): number {
  const seenRunIds = new Set<string>();
  let total = 0;
  const add = (value: unknown, field: string): void => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`turn tape payload ${field} must be a non-negative safe integer`);
    }
    total += value;
    if (!Number.isSafeInteger(total)) throw new Error("turn tape payload goal token total exceeds safe integer range");
  };
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"] as const) {
    add(payload.usage?.[field], `usage.${field}`);
  }
  const rootTotalTokens = payload.usage?.totalTokens;
  if (
    rootTotalTokens !== undefined
    && (
      typeof rootTotalTokens !== "number"
      || !Number.isSafeInteger(rootTotalTokens)
      || rootTotalTokens < 0
    )
  ) {
    throw new Error("turn tape payload usage.totalTokens must be a non-negative safe integer");
  }
  let delegateRecordCount = 0;
  for (let groupIndex = 0; groupIndex < (payload.agentGroups ?? []).length; groupIndex++) {
    const records = payload.agentGroups![groupIndex]!.goalUsageRecords;
    if (records === undefined) continue;
    if (!Array.isArray(records)) throw new Error(`turn tape payload.agentGroups[${groupIndex}].goalUsageRecords must be an array`);
    for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
      const record = records[recordIndex] as Record<string, unknown>;
      const runId = requiredString(record, "runId");
      if (seenRunIds.has(runId)) throw new Error("turn tape payload contains duplicate goal usage runId");
      seenRunIds.add(runId);
      delegateRecordCount += 1;
      for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"] as const) {
        add(record[field], `agentGroups[${groupIndex}].goalUsageRecords[${recordIndex}].${field}`);
      }
    }
  }
  if (!payload.goalId && delegateRecordCount > 0) {
    throw new Error("turn tape payload without goal attribution cannot contain goal usage records");
  }
  return payload.goalId ? total : 0;
}
