import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

import {
  AUTOMATIC_TURN_RETRY_MAX,
  isClientMessageId,
  LOSSLESS_TURN_TAPE_LEGACY_AGENT_ID,
  losslessBillingAnchorId,
  type DurableCodexBilling,
} from "@openclaude/protocol";
import type { MessageLike } from "@openclaude/storage";
import { configRegistry } from "../../configRegistry/index.js";
import {
  canonicalAgentGroupFingerprint,
  canonicalPublishedAgentGroupRecordFingerprint,
  computeGoalTokensUsed,
  hasLegacyRawBillingReason,
  parseLosslessTurnPayload,
  requiredInt,
  requiredString,
  type LosslessTurnPayload,
  type LosslessTurnRecord,
  type MaterializedLosslessTurn,
} from "./losslessTurnTapeParse.js";

export {
  canonicalAgentGroupFingerprint,
  canonicalPublishedAgentGroupRecordFingerprint,
  computeGoalTokensUsed,
  hasLegacyRawBillingReason,
  parseLosslessTurnPayload,
};
export type { LosslessTurnPayload, LosslessTurnRecord, MaterializedLosslessTurn };

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function record(
  payload: MessageLike & { id: string },
  eventOrdinal?: number,
): LosslessTurnRecord {
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  return {
    id: payload.id,
    role: typeof payload.role === "string" ? payload.role : "unknown",
    ts: typeof payload.ts === "number" ? payload.ts : 0,
    payload,
    payloadBytes,
    payloadSha256: sha256(payloadBytes),
    ...(eventOrdinal !== undefined ? { eventOrdinal } : {}),
  };
}

const RUNTIME_EVENT_BATCH_MIN_RECORDS = 4;
const RUNTIME_EVENT_BATCH_MAX_RECORDS = 128;
const RUNTIME_EVENT_BATCH_MAX_UNCOMPRESSED_BYTES = 512 * 1024;

type RuntimeBatchManifestEntry = {
  id: string;
  eventOrdinal: number;
  ts: number;
  source: "ccb" | "codex-jsonrpc" | "gateway";
  offset: number;
  length: number;
  payloadSha256: string;
};

function isBashTailRuntimeRecord(item: LosslessTurnRecord): boolean {
  if (item.role !== "runtime-event") return false;
  const event = item.payload._runtimeEvent;
  return !!event && typeof event === "object" && !Array.isArray(event) &&
    (event as Record<string, unknown>).type === "system" &&
    (event as Record<string, unknown>).subtype === "bash_output_tail";
}

export function isLosslessRuntimeBatchingEnabled(): boolean {
  return configRegistry.get<boolean>("lossless_turn_tape_runtime_batching");
}

function batchRuntimeEventRecords(
  records: LosslessTurnRecord[],
  prefix: string,
  enabled: boolean,
): {
  records: LosslessTurnRecord[];
  runtimeBatchManifestSha256?: string;
} {
  if (!enabled) return { records };
  const physical: LosslessTurnRecord[] = [];
  const batchDescriptors: Array<{
    batchId: string;
    logicalCount: number;
    manifestSha256: string;
  }> = [];
  let pending: LosslessTurnRecord[] = [];
  let pendingBytes = 0;

  const flush = (): void => {
    if (pending.length < RUNTIME_EVENT_BATCH_MIN_RECORDS) {
      physical.push(...pending);
      pending = [];
      pendingBytes = 0;
      return;
    }
    let offset = 0;
    const manifest: RuntimeBatchManifestEntry[] = pending.map((item) => {
      const source = item.payload._runtimeSource;
      if (source !== "ccb" && source !== "codex-jsonrpc" && source !== "gateway") {
        throw new Error("turn tape runtime event source missing during batching");
      }
      if (item.eventOrdinal === undefined) {
        throw new Error("turn tape runtime event ordinal missing during batching");
      }
      const entry: RuntimeBatchManifestEntry = {
        id: item.id,
        eventOrdinal: item.eventOrdinal,
        ts: item.ts,
        source,
        offset,
        length: item.payloadBytes.length,
        payloadSha256: item.payloadSha256,
      };
      offset += item.payloadBytes.length;
      return entry;
    });
    const manifestSha256 = sha256(Buffer.from(JSON.stringify(manifest), "utf8"));
    const raw = Buffer.concat(pending.map((item) => item.payloadBytes), offset);
    const compressed = gzipSync(raw, { level: 6 });
    const first = pending[0]!;
    const last = pending.at(-1)!;
    const batchId = `${prefix}-runtime-batch-${first.eventOrdinal}-${last.eventOrdinal}-${manifestSha256.slice(0, 12)}`;
    const batch = record({
      id: batchId,
      role: "runtime-event",
      text: "",
      ts: first.ts,
      status: first.payload.status,
      _runtimeEventBatch: {
        version: 1,
        encoding: "gzip+base64",
        logicalCount: manifest.length,
        uncompressedBytes: raw.length,
        compressedBytes: compressed.length,
        manifestSha256,
        manifest,
        data: compressed.toString("base64"),
      },
      _ocEventOrdinal: first.eventOrdinal,
      _hiddenRuntimeEvent: true,
      ...(typeof first.payload._clientMessageId === "string"
        ? { _clientMessageId: first.payload._clientMessageId }
        : {}),
      ...(typeof first.payload._continuationOfTurnKey === "string"
        ? { _continuationOfTurnKey: first.payload._continuationOfTurnKey }
        : {}),
    }, first.eventOrdinal);
    physical.push(batch);
    batchDescriptors.push({ batchId, logicalCount: manifest.length, manifestSha256 });
    pending = [];
    pendingBytes = 0;
  };

  for (const item of records) {
    const eligible = item.role === "runtime-event" && !isBashTailRuntimeRecord(item);
    if (!eligible) {
      flush();
      physical.push(item);
      continue;
    }
    if (
      pending.length >= RUNTIME_EVENT_BATCH_MAX_RECORDS ||
      (pending.length > 0 && pendingBytes + item.payloadBytes.length > RUNTIME_EVENT_BATCH_MAX_UNCOMPRESSED_BYTES)
    ) flush();
    if (item.payloadBytes.length > RUNTIME_EVENT_BATCH_MAX_UNCOMPRESSED_BYTES) {
      physical.push(item);
      continue;
    }
    pending.push(item);
    pendingBytes += item.payloadBytes.length;
  }
  flush();
  return {
    records: physical,
    ...(batchDescriptors.length > 0
      ? {
          runtimeBatchManifestSha256: sha256(
            Buffer.from(JSON.stringify(batchDescriptors), "utf8"),
          ),
        }
      : {}),
  };
}

type TerminalRetryStamp = {
  rootClientMessageId: string;
  attempt: number;
  max: number;
};

function retryFields(
  terminalRetry: TerminalRetryStamp | undefined,
): Record<string, unknown> {
  if (!terminalRetry) return {};
  return {
    _automaticRetryRootClientMessageId: terminalRetry.rootClientMessageId,
    _automaticRetryAttempt: terminalRetry.attempt,
    _automaticRetryMax: terminalRetry.max,
  };
}

function shouldDetachTrailingError(
  body: LosslessTurnPayload,
  visibleWorkRecords: readonly LosslessTurnRecord[],
): boolean {
  const lastSegment = body.assistantSegments?.at(-1);
  const lastOrdinal = lastSegment?.eventOrdinal;
  if (typeof lastOrdinal !== "number") return false;
  const abnormalTerminal =
    body.status === "crashed" ||
    body.status === "interrupted" ||
    Boolean(body.errorCode || body.errorDetail);
  if (!abnormalTerminal) return false;
  return visibleWorkRecords.some(
    (item) => typeof item.eventOrdinal === "number" && item.eventOrdinal > lastOrdinal,
  );
}

function buildLosslessAssistantRecords(
  body: LosslessTurnPayload,
  prefix: string,
  baseTs: number,
  truncatedReason: string | undefined,
  terminalRetry: TerminalRetryStamp | undefined,
  detachTrailingError: boolean,
): LosslessTurnRecord[] {
  if (body.assistantSegments?.length) {
    return body.assistantSegments.map((segment, i, list) => {
      const last = i === list.length - 1;
      const attachTerminal = last && !detachTrailingError;
      return record({
        id: `${prefix}-s${segment.index}`,
        role: "assistant",
        text: segment.text,
        ts: segment.ts,
        status: body.status,
        ...(segment._callUsage ? { _callUsage: segment._callUsage } : {}),
        ...(last ? { _turnKey: body.turnKey } : {}),
        ...(last && body.usage ? { usage: body.usage } : {}),
        ...(attachTerminal && truncatedReason ? { _truncated: truncatedReason } : {}),
        ...(attachTerminal && body.errorCode ? { _errorCode: body.errorCode } : {}),
        ...(attachTerminal && body.errorDetail ? { _errorDetail: body.errorDetail } : {}),
        ...(attachTerminal ? retryFields(terminalRetry) : {}),
      }, segment.eventOrdinal);
    });
  }
  if (body.text.length === 0 && !body.errorDetail && !body.errorCode) return [];
  const visibleText = body.text.length > 0
    ? body.text
    : body.errorDetail ?? body.errorCode ?? "unknown error";
  return [record({
    id: prefix,
    role: "assistant",
    text: visibleText,
    ts: baseTs,
    status: body.status,
    _turnKey: body.turnKey,
    ...(body.text.length === 0 ? { _isError: true } : {}),
    ...(body.usage ? { usage: body.usage } : {}),
    ...(truncatedReason ? { _truncated: truncatedReason } : {}),
    ...(body.errorCode ? { _errorCode: body.errorCode } : {}),
    ...(body.errorDetail ? { _errorDetail: body.errorDetail } : {}),
    ...retryFields(terminalRetry),
  })];
}

function buildTrailingTerminalErrorRecord(
  body: LosslessTurnPayload,
  prefix: string,
  baseTs: number,
  truncatedReason: string | undefined,
  terminalRetry: TerminalRetryStamp | undefined,
  sortedRecords: readonly LosslessTurnRecord[],
): LosslessTurnRecord {
  let maxOrdinal = 0;
  let maxTs = baseTs;
  for (const item of sortedRecords) {
    if (typeof item.eventOrdinal === "number" && item.eventOrdinal > maxOrdinal) {
      maxOrdinal = item.eventOrdinal;
    }
    if (item.ts > maxTs) maxTs = item.ts;
    const completedAt = item.payload.completedAt;
    if (typeof completedAt === "number" && Number.isSafeInteger(completedAt) && completedAt > maxTs) {
      maxTs = completedAt;
    }
  }
  const terminalErrorCode =
    body.errorCode ?? (body.status === "interrupted" ? "USER_CANCELLED" : "ENGINE_ERROR");
  return record({
    id: prefix,
    role: "assistant",
    text: "",
    ts: maxTs,
    status: body.status,
    _turnKey: body.turnKey,
    _isError: true,
    ...(truncatedReason ? { _truncated: truncatedReason } : {}),
    _errorCode: terminalErrorCode,
    ...(body.errorDetail ? { _errorDetail: body.errorDetail } : {}),
    ...retryFields(terminalRetry),
  }, maxOrdinal + 1);
}

/** Converts one complete canonical payload into immutable UI message records. */
export function materializeLosslessTurn(
  raw: unknown,
  options: { runtimeBatching?: boolean } = {},
): MaterializedLosslessTurn {
  const body = parseLosslessTurnPayload(raw);
  const truncatedReason = body.truncatedReason ?? (body.truncated ? "max_tokens" : undefined);
  const baseTs = body.createdAt;
  const tools = body.tools ?? [];
  const idPart = body.agentId === LOSSLESS_TURN_TAPE_LEGACY_AGENT_ID
    ? body.sessionId
    : `${body.sessionId}-${body.agentId}`;
  const prefix = `srv-${idPart}-t${body.turnIndex}`;
  const records: LosslessTurnRecord[] = [];
  let terminalRetry:
    | { rootClientMessageId: string; attempt: number; max: number }
    | undefined;
  for (const event of body.runtimeEvents ?? []) {
    const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? event.payload as Record<string, unknown>
      : null;
    if (
      payload?.type === "retry_status" &&
      isClientMessageId(payload.rootClientMessageId) &&
      payload.max === AUTOMATIC_TURN_RETRY_MAX &&
      typeof payload.attempt === "number" &&
      Number.isSafeInteger(payload.attempt) &&
      payload.attempt >= 1 &&
      payload.attempt <= AUTOMATIC_TURN_RETRY_MAX &&
      (!terminalRetry || payload.attempt > terminalRetry.attempt)
    ) {
      terminalRetry = {
        rootClientMessageId: payload.rootClientMessageId,
        attempt: payload.attempt,
        max: AUTOMATIC_TURN_RETRY_MAX,
      };
    }
  }

  if (
    body.thinkingSegments?.length &&
    body.thinkingSegments.map((segment) => segment.text).join("") !== (body.thinkingText ?? "")
  ) {
    throw new Error("turn tape thinking segments do not reconstruct thinkingText");
  }
  if (
    body.assistantSegments?.length &&
    body.assistantSegments.map((segment) => segment.text).join("") !== body.text
  ) {
    throw new Error("turn tape assistant segments do not reconstruct text");
  }

  if (body.thinkingSegments?.length) {
    for (const segment of body.thinkingSegments) {
      records.push(record({
        id: `${prefix}-thinking-s${segment.index}`,
        role: "thinking",
        text: segment.text,
        ts: segment.ts,
        status: body.status,
        ...(segment._callUsage ? { _callUsage: segment._callUsage } : {}),
      }, segment.eventOrdinal));
    }
  } else if (body.thinkingText) {
    records.push(record({
      id: `${prefix}-thinking`,
      role: "thinking",
      text: body.thinkingText,
      ts: baseTs - tools.length - 1,
      status: body.status,
    }));
  }

  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i]!;
    const blockId = requiredString(tool, "blockId");
    const output = requiredString(tool, "output");
    if (body.status === "completed" && tool.completed === false && output === "") {
      continue;
    }
    const completed = tool.completed === true
      ? true
      : tool.completed === false
        ? false
        : body.status === "completed";
    const arrivedAt = tool.arrivedAt;
    const toolTs = typeof arrivedAt === "number" && Number.isSafeInteger(arrivedAt) && arrivedAt >= 0
      ? arrivedAt
      : baseTs - tools.length + i;
    const toolEventOrdinal = typeof tool.eventOrdinal === "number" && Number.isSafeInteger(tool.eventOrdinal)
      ? tool.eventOrdinal
      : undefined;
    records.push(record({
      ...tool,
      id: `${prefix}-tool-${blockId}`,
      role: "tool",
      text: output,
      ts: toolTs,
      status: body.status,
      toolName: requiredString(tool, "toolName"),
      blockId,
      inputJson: tool.inputJson,
      inputPreview: typeof tool.inputPreview === "string" ? tool.inputPreview : "",
      output,
      error: Boolean(tool.isError),
      durationMs: typeof tool.durationMs === "number" ? tool.durationMs : 0,
      ...(completed && typeof tool.ts === "number" && Number.isSafeInteger(tool.ts) && tool.ts >= toolTs
        ? { completedAt: tool.ts }
        : {}),
      ...(completed ? {} : { partial: true }),
      _completed: completed,
    }, toolEventOrdinal));
  }

  for (const group of body.agentGroups ?? []) {
    const runId = requiredString(group, "runId");
    const goal = requiredString(group, "goal");
    const completedAt = requiredInt(group, "completedAt");
    const groupStatus = group.status;
    if (groupStatus !== "ok" && groupStatus !== "failed" && groupStatus !== "timeout") {
      throw new Error("turn tape agentGroups[].status is invalid");
    }
    const groupEventOrdinal = typeof group._ocEventOrdinal === "number" && Number.isSafeInteger(group._ocEventOrdinal)
      ? group._ocEventOrdinal
      : undefined;
    records.push(record({
      ...group,
      id: `${prefix}-agentgroup-${runId}`,
      role: "agent-group",
      text: goal,
      ts: completedAt,
      status: body.status,
      _delegate: true,
      _delegateRunId: runId,
      _delegateAgentId: requiredString(group, "agentId"),
      _delegateGoal: goal,
      _delegateStatus: groupStatus,
      _isError: groupStatus !== "ok",
      _completed: true,
      completedAt,
      ...(typeof group.resultSummary === "string" ? { _resultPreview: group.resultSummary } : {}),
      ...(group.verdict === "PASS" || group.verdict === "NEEDS_FIX" ? { _reviewVerdict: group.verdict } : {}),
      ...(Array.isArray(group.transcript) ? { childBlocks: group.transcript } : {}),
      ...(body.continuationOfTurnKey
        ? { _continuationOfTurnKey: body.continuationOfTurnKey }
        : {}),
    }, groupEventOrdinal));
  }

  const structuredGroups = new Map<
    string,
    { kind: "plan" | "goal"; blockId: string; events: Array<Record<string, unknown>> }
  >();
  for (let ordinal = 0; ordinal < (body.structuredBlocks ?? []).length; ordinal++) {
    const block = body.structuredBlocks![ordinal]!;
    const kind = block.kind;
    if (kind !== "plan" && kind !== "goal") {
      throw new Error("turn tape structuredBlocks[].kind is invalid");
    }
    const platformGoalId = kind === "goal" && typeof block.platformGoalId === "string" && block.platformGoalId.length > 0
      ? block.platformGoalId
      : null;
    const blockId = platformGoalId
      ? `platform-goal-${platformGoalId}`
      : typeof block.blockId === "string" && block.blockId.length > 0
        ? block.blockId
        : `${kind}-${ordinal}`;
    const key = `${kind}\0${blockId}`;
    const current = structuredGroups.get(key) ?? { kind, blockId, events: [] };
    current.events.push(block);
    structuredGroups.set(key, current);
  }
  for (const [key, group] of structuredGroups) {
    const last = group.events.at(-1)!;
    const observedAt = last._ocObservedAt;
    const ts = typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt > 0
      ? observedAt
      : baseTs;
    const eventHistory = group.events.map((event) => {
      const { _ocObservedAt, _ocEventOrdinal, ...exactBlock } = event;
      return exactBlock;
    });
    const { _ocObservedAt, _ocEventOrdinal, ...lastBlock } = last;
    const identity = sha256(Buffer.from(key, "utf8"));
    if (group.kind === "plan") {
      records.push(record({
        ...lastBlock,
        id: `${prefix}-plan-${identity}`,
        role: "plan",
        blockId: group.blockId,
        text: typeof lastBlock.text === "string" ? lastBlock.text : "",
        ts,
        _partial: lastBlock.partial === true,
        _eventHistory: eventHistory,
        status: body.status,
      }, typeof _ocEventOrdinal === "number" ? _ocEventOrdinal : undefined));
    } else {
      records.push(record({
        ...lastBlock,
        id: `${prefix}-goal-${identity}`,
        role: "goal",
        blockId: group.blockId,
        text: typeof lastBlock.objective === "string" ? lastBlock.objective : "",
        goalStatus: typeof lastBlock.status === "string" ? lastBlock.status : "",
        ts,
        _eventHistory: eventHistory,
        status: body.status,
      }, typeof _ocEventOrdinal === "number" ? _ocEventOrdinal : undefined));
    }
  }

  const detachTrailingError = shouldDetachTrailingError(body, records);
  records.push(
    ...buildLosslessAssistantRecords(
      body,
      prefix,
      baseTs,
      truncatedReason,
      terminalRetry,
      detachTrailingError,
    ),
  );

  for (const event of body.runtimeEvents ?? []) {
    records.push(record({
      id: `${prefix}-runtime-${event.ordinal}`,
      role: "runtime-event",
      text: JSON.stringify(event.payload),
      ts: event.observedAt,
      status: body.status,
      _runtimeSource: event.source,
      _runtimeEvent: event.payload,
      _ocEventOrdinal: event.ordinal,
      _hiddenRuntimeEvent: true,
      ...(body.continuationOfTurnKey
        ? { _continuationOfTurnKey: body.continuationOfTurnKey }
        : {}),
    }, event.ordinal));
  }
  if (records.length === 0) throw new Error("turn tape contains no persistable records");

  records.sort((a, b) => {
    const ao = a.eventOrdinal ?? Number.MAX_SAFE_INTEGER;
    const bo = b.eventOrdinal ?? Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    if (a.ts !== b.ts) return a.ts - b.ts;
    return a.id.localeCompare(b.id);
  });
  if (detachTrailingError) {
    records.push(
      buildTrailingTerminalErrorRecord(
        body,
        prefix,
        baseTs,
        truncatedReason,
        terminalRetry,
        records,
      ),
    );
  }

  if (body.clientMessageId) {
    for (const item of records) {
      item.payload = { ...item.payload, _clientMessageId: body.clientMessageId };
      item.payloadBytes = Buffer.from(JSON.stringify(item.payload), "utf8");
      item.payloadSha256 = sha256(item.payloadBytes);
    }
  }

  const seen = new Set<string>();
  for (const item of records) {
    if (seen.has(item.id)) throw new Error(`turn tape contains duplicate record id ${item.id}`);
    seen.add(item.id);
  }
  const logicalRecordIds = records.map((item) => item.id);
  const logicalRecordCount = records.length;
  const runtimeBatching = options.runtimeBatching ?? isLosslessRuntimeBatchingEnabled();
  const batched = batchRuntimeEventRecords(records, prefix, runtimeBatching);
  const billingAnchorId = losslessBillingAnchorId({
    sessionId: body.sessionId,
    agentId: body.agentId,
    turnIndex: body.turnIndex,
    status: body.status,
    createdAt: body.createdAt,
    clientMessageId: body.clientMessageId,
    continuationOfTurnKey: body.continuationOfTurnKey,
    assistantSegments: body.assistantSegments,
    text: body.text,
    errorCode: body.errorCode,
    thinkingText: body.thinkingText,
    thinkingSegments: body.thinkingSegments,
    tools: body.tools,
    agentGroups: body.agentGroups,
    structuredBlocks: body.structuredBlocks,
    runtimeEvents: body.runtimeEvents,
    runtimeBatching,
  });
  if (!batched.records.some((item) => item.id === billingAnchorId)) {
    throw new Error(`turn tape canonical billing anchor is not physical: ${billingAnchorId}`);
  }
  const engineBillings = [
    ...(body.engineBilling ? [structuredClone(body.engineBilling)] : []),
    ...(body.agentGroups ?? []).flatMap((group) =>
      Array.isArray(group.engineBillings)
        ? (group.engineBillings as DurableCodexBilling[]).map((billing) => structuredClone(billing))
        : []),
  ];
  return {
    payload: body,
    records: batched.records,
    logicalRecordCount,
    logicalRecordIds,
    ...(batched.runtimeBatchManifestSha256
      ? { runtimeBatchManifestSha256: batched.runtimeBatchManifestSha256 }
      : {}),
    billingAnchorId,
    engineBillings,
  };
}

/** Put one late group into the owner root identity so both sides share record shape. */
export function materializeRootDomainAgentGroupRecord(
  group: Record<string, unknown>,
  root: {
    sessionId: string;
    agentId: string;
    turnIndex: number;
    status: "completed" | "interrupted" | "crashed";
    turnKey: string;
    createdAt: number;
    clientMessageId?: string;
  },
): Record<string, unknown> {
  const turn = materializeLosslessTurn({
    sessionId: root.sessionId,
    agentId: root.agentId,
    turnIndex: root.turnIndex,
    status: root.status,
    turnKey: root.turnKey,
    text: "",
    createdAt: root.createdAt,
    ...(root.clientMessageId !== undefined ? { clientMessageId: root.clientMessageId } : {}),
    agentGroups: [group],
  });
  const card = turn.records.find((item) => item.role === "agent-group");
  if (!card || !card.payload || typeof card.payload !== "object" || Array.isArray(card.payload)) {
    throw new Error("turn tape agent-group continuation did not materialize a root-domain record");
  }
  return card.payload as Record<string, unknown>;
}
