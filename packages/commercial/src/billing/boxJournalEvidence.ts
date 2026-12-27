/** Durable Box record contracts. Decoding is independent of spool/file I/O,
 * upstream transport, and any current tool session. */
import {
  BOX_TOOL_MAX_ROUNDS, BOX_TOOL_MESSAGE_STREAM_MAX_BYTES, BOX_TOOL_SPOOL_MAX_BYTES,
} from "./boxToolLimits.js";

export const BOX_MCP_TOOL_NAME = /^mcp__ocbridge__(?:t[0-9]{1,3}|[A-Za-z0-9_-]{1,48})$/;

export interface BoxToolUseDigest {
  readonly id: string;
  readonly boxName: string;
  readonly clientName: string;
  readonly inputHash: string;
  /** OCV5-509: hash of the CLI's repaired record of the input, when it differs. */
  readonly cliInputHash?: string;
}

export interface BoxUsageEvidence {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Exact wire shape for durable first-round handoff evidence. No raw tool
 * input/result may appear here; every reader shares this validator. */
export interface BoxStoredToolHandoff {
  version: 1;
  roundNo: number;
  messageId: string;
  assistantContentHash: string;
  assistantEchoHash?: string;
  /** Missing on pre-fix journal rows; those remain fail-closed if CCB keeps thinking. */
  assistantNoCallerHash?: string;
  spoolOffset: number;
  detachedRunnerHash: string;
  catalogHash: string;
  toolUses: BoxToolUseDigest[];
  /** OCV5-328: calls of the same message to tools the run does not expose;
   * only present when there are any. The CLI answers them by itself. */
  rejectedToolUses?: { id: string; name: string }[];
  verifiedPendingToolUseIds: string[];
  usage: BoxUsageEvidence;
}
function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function dense(x: unknown[], max: number): boolean {
  return x.length >= 1 && x.length <= max
    && Array.from({ length: x.length }, (_, i) => i).every((i) => Object.hasOwn(x, i));
}

function digest(value: unknown): value is string {
  return typeof value === "string" && SHA.test(value);
}

function toolId(value: unknown): value is string {
  return typeof value === "string" && /^toolu_[A-Za-z0-9_-]{1,120}$/.test(value);
}

function hasHandoffHeader(raw: Record<string, unknown>): boolean {
  return [
      "assistantContentHash,catalogHash,detachedRunnerHash,messageId,roundNo,spoolOffset,toolUses,usage,verifiedPendingToolUseIds,version",
      "assistantContentHash,assistantEchoHash,catalogHash,detachedRunnerHash,messageId,roundNo,spoolOffset,toolUses,usage,verifiedPendingToolUseIds,version",
      "assistantContentHash,assistantNoCallerHash,catalogHash,detachedRunnerHash,messageId,roundNo,spoolOffset,toolUses,usage,verifiedPendingToolUseIds,version",
      "assistantContentHash,assistantEchoHash,assistantNoCallerHash,catalogHash,detachedRunnerHash,messageId,roundNo,spoolOffset,toolUses,usage,verifiedPendingToolUseIds,version",
    ].includes(Object.keys(raw).filter((key) => key !== "rejectedToolUses").sort().join(","))
    && raw.version === 1 && Number.isSafeInteger(raw.roundNo)
    && Number(raw.roundNo) >= 1 && Number(raw.roundNo) <= BOX_TOOL_MAX_ROUNDS
    && typeof raw.messageId === "string" && raw.messageId.length >= 1 && raw.messageId.length <= 128
    && digest(raw.assistantContentHash)
    && (raw.assistantEchoHash === undefined || digest(raw.assistantEchoHash))
    && (raw.assistantNoCallerHash === undefined || digest(raw.assistantNoCallerHash));
}

function hasHandoffStorage(raw: Record<string, unknown>): boolean {
  return Number.isSafeInteger(raw.spoolOffset) && Number(raw.spoolOffset) >= 1
    && Number(raw.spoolOffset) <= BOX_TOOL_SPOOL_MAX_BYTES
    && digest(raw.detachedRunnerHash) && digest(raw.catalogHash);
}

function validToolDigest(item: unknown, ids: ReadonlySet<string>): item is BoxToolUseDigest {
  return record(item) && ["boxName,clientName,id,inputHash", "boxName,cliInputHash,clientName,id,inputHash"]
    .includes(Object.keys(item).sort().join(","))
    && (item.cliInputHash === undefined || (digest(item.cliInputHash) && item.cliInputHash !== item.inputHash))
    && toolId(item.id) && !ids.has(item.id)
    && typeof item.boxName === "string" && BOX_MCP_TOOL_NAME.test(item.boxName)
    && typeof item.clientName === "string" && item.clientName.length >= 1 && item.clientName.length <= 128
    && digest(item.inputHash);
}

function validRejectedTools(rejected: unknown, ids: ReadonlySet<string>, tools: readonly BoxToolUseDigest[]): boolean {
  if (!Array.isArray(rejected) || !dense(rejected, 32)) return false;
  const hidden = new Set<string>();
  for (const item of rejected) {
    if (!record(item) || Object.keys(item).sort().join(",") !== "id,name"
      || !toolId(item.id) || ids.has(item.id) || hidden.has(item.id)
      || typeof item.name !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(item.name)
      || tools.some((use) => use.boxName === item.name)) return false;
    hidden.add(item.id);
  }
  return true;
}

function validPendingIds(values: readonly unknown[], ids: ReadonlySet<string>): boolean {
  const pending = new Set<string>();
  for (const id of values) {
    if (typeof id !== "string" || !ids.has(id) || pending.has(id)) return false;
    pending.add(id);
  }
  return true;
}

function validStoredUsage(usage: Record<string, unknown>): boolean {
  return Object.keys(usage).sort().join(",") === "cacheReadTokens,cacheWriteTokens,inputTokens,outputTokens"
    && [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
      .every((v) => Number.isSafeInteger(v) && Number(v) >= 0);
}

function isStoredHandoff(raw: unknown): raw is BoxStoredToolHandoff {
  if (!record(raw) || !hasHandoffHeader(raw) || !hasHandoffStorage(raw)
    || !Array.isArray(raw.toolUses) || !dense(raw.toolUses, 32)
    || !Array.isArray(raw.verifiedPendingToolUseIds)
    || !dense(raw.verifiedPendingToolUseIds, raw.toolUses.length)
    || !record(raw.usage)) return false;
  const ids = new Set<string>();
  for (const item of raw.toolUses) {
    if (!validToolDigest(item, ids)) return false;
    ids.add(item.id);
  }
  if (Object.hasOwn(raw, "rejectedToolUses") && !validRejectedTools(raw.rejectedToolUses, ids, raw.toolUses)) {
    return false;
  }
  return validPendingIds(raw.verifiedPendingToolUseIds, ids) && validStoredUsage(raw.usage);
}

export function parseBoxStoredToolHandoff(raw: unknown): BoxStoredToolHandoff | null {
  return isStoredHandoff(raw) ? raw : null;
}

/** OCV5-368: whatever the decoder accepted as one message must persist (was 2 MiB). */
const MAX_MESSAGE_BYTES = BOX_TOOL_MESSAGE_STREAM_MAX_BYTES;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX24 = /^[a-f0-9]{24}$/;
const HEX32 = /^[a-f0-9]{32}$/;
const SHA = /^[a-f0-9]{64}$/;

export interface BoxReplayMessagePointer {
  readonly version: 1;
  readonly uid: string;
  readonly requestId: string;
  readonly runNonce: string;
  readonly leaseEpoch: string;
  readonly roundNo: number;
  readonly bytes: number;
  readonly sha256: string;
}

function isReplayPointer(x: unknown): x is BoxReplayMessagePointer {
  return record(x) && Object.keys(x).sort().join(",")
    === "bytes,leaseEpoch,requestId,roundNo,runNonce,sha256,uid,version"
    && x.version === 1 && typeof x.uid === "string"
    && typeof x.requestId === "string" && typeof x.runNonce === "string"
    && typeof x.leaseEpoch === "string" && typeof x.roundNo === "number"
    && validBoxReplayIdentity({
      uid: x.uid, requestId: x.requestId, runNonce: x.runNonce, leaseEpoch: x.leaseEpoch, roundNo: x.roundNo,
    })
    && Number.isSafeInteger(x.bytes) && Number(x.bytes) >= 1
    && Number(x.bytes) <= MAX_MESSAGE_BYTES && digest(x.sha256);
}

export function parseBoxReplayMessagePointer(raw: unknown): BoxReplayMessagePointer | null {
  return isReplayPointer(raw) ? raw : null;
}

export type BoxReplayIdentity = Pick<BoxReplayMessagePointer,
  "uid" | "requestId" | "runNonce" | "leaseEpoch" | "roundNo">;

export function validBoxReplayIdentity(x: BoxReplayIdentity): boolean {
  return /^[1-9][0-9]{0,19}$/.test(x.uid) && ID.test(x.requestId)
    && HEX24.test(x.runNonce) && HEX32.test(x.leaseEpoch)
    && Number.isSafeInteger(x.roundNo) && x.roundNo >= 1
    && x.roundNo <= BOX_TOOL_MAX_ROUNDS;
}
