import type { Logger } from "../logging/logger.js";
import type { V3SinkPersistOutcome, V3SinkPersistRole } from "../admin/metrics.js";

export type DetachedPermissionStorageResult = {
  applied: boolean;
  reason?: "session_not_found" | "session_deleted" | "already_exists" | "malformed" | "oversized";
};

export type PersistPermissionAuthorityFn = (input: {
  userId: bigint;
  requestId: string;
  sessionId: string;
  clientMessageId: string | null;
  toolUseId: string | null;
  toolName: string;
  input: Record<string, unknown>;
  askPayload: Record<string, unknown> | null;
  expiresAt: Date;
}) => Promise<unknown>;

export type SettlePermissionPromptFn = (input: {
  userId: bigint;
  sessionId: string;
  requestId: string;
  behavior: "allow" | "deny";
  reason: string;
  answers: Record<string, string> | null;
}) => Promise<unknown>;

export interface DetachedPermissionCardInput {
  requestId: string;
  questions: unknown[];
  sessionKey: string;
  expiresAt: number;
  channel?: string;
  peer?: { id: string; kind: "dm" | "group" };
  ts?: number;
}

export interface DetachedPermissionPatchInput {
  requestId: string;
  behavior: "allow" | "deny";
  settledReason: string;
  answers?: Record<string, string>;
}

export async function writeDetachedPermissionCards(args: {
  cards: readonly DetachedPermissionCardInput[];
  sessionId: string;
  userId: string;
  numericUserId: bigint;
  status: "completed" | "interrupted" | "crashed";
  createdAt?: number;
  nowMs: () => number;
  appendMessage: (
    sessId: string,
    userId: string,
    message: Record<string, unknown>,
  ) => Promise<DetachedPermissionStorageResult>;
  persistPermissionAuthority?: PersistPermissionAuthorityFn;
  metric: (outcome: V3SinkPersistOutcome, role?: V3SinkPersistRole) => void;
  userLog: Logger;
}): Promise<{
  hasPermissionCards: boolean;
  permissionResults: (DetachedPermissionStorageResult | null)[];
  permissionThrew: boolean[];
}> {
  const { cards, sessionId, userId, numericUserId, status, createdAt, nowMs } = args;
  const count = cards.length;
  const permissionResults: (DetachedPermissionStorageResult | null)[] = new Array(count).fill(null);
  const permissionThrew: boolean[] = new Array(count).fill(false);
  for (let i = 0; i < count; i++) {
    const card = cards[i]!;
    const input = { questions: card.questions };
    try {
      const msgRes = await args.appendMessage(sessionId, userId, {
        id: card.requestId,
        role: "permission",
        text: "AskUserQuestion",
        ts: card.ts ?? createdAt ?? nowMs(),
        status,
        requestId: card.requestId,
        toolName: "AskUserQuestion",
        inputJson: input,
        inputPreview: JSON.stringify(input).slice(0, 400),
        _resolved: false,
        _detachedAskUser: true,
        _askUserSessionKey: card.sessionKey,
        _askUserExpiresAt: card.expiresAt,
        _askUserUserId: userId,
        _askUserChannel: card.channel ?? "webchat",
        ...(card.peer ? { _askUserPeer: card.peer } : {}),
        _source: "server",
      });
      if ((msgRes.applied || msgRes.reason === "already_exists") && args.persistPermissionAuthority) {
        await args.persistPermissionAuthority({
          userId: numericUserId,
          requestId: card.requestId,
          sessionId,
          clientMessageId: null,
          toolUseId: null,
          toolName: "AskUserQuestion",
          input,
          askPayload: input,
          expiresAt: new Date(card.expiresAt),
        });
      }
      permissionResults[i] = msgRes;
    } catch (err) {
      permissionThrew[i] = true;
      args.userLog.error("permission_card_storage_threw", {
        sessionId,
        requestId: card.requestId,
        err: err as Error,
      });
    }
  }
  recordPermissionResultsMetric(permissionResults, permissionThrew, args.metric, true);
  return { hasPermissionCards: count > 0, permissionResults, permissionThrew };
}

export async function applyDetachedPermissionPatches(args: {
  patches: readonly DetachedPermissionPatchInput[];
  sessionId: string;
  userId: string;
  numericUserId: bigint;
  patchMessage?: (
    sessId: string,
    userId: string,
    msgId: string,
    patch: Record<string, unknown>,
  ) => Promise<
    | { applied: true }
    | { applied: false; reason: "session_not_found" | "session_deleted" | "not_found" }
  >;
  settlePermissionPrompt?: SettlePermissionPromptFn;
  metric: (outcome: V3SinkPersistOutcome, role?: V3SinkPersistRole) => void;
  userLog: Logger;
}): Promise<{
  hasPermissionPatches: boolean;
  patchResults: (DetachedPermissionStorageResult | null)[];
  patchThrew: boolean[];
}> {
  const { patches, sessionId, userId, numericUserId } = args;
  const count = patches.length;
  const patchResults: (DetachedPermissionStorageResult | null)[] = new Array(count).fill(null);
  const patchThrew: boolean[] = new Array(count).fill(false);
  for (let i = 0; i < count; i++) {
    const patch = patches[i]!;
    try {
      if (!args.patchMessage) {
        throw new Error("patchServerAuthoredMessage is unavailable");
      }
      const r = await args.patchMessage(sessionId, userId, patch.requestId, {
        _resolved: true,
        _behavior: patch.behavior,
        _settledReason: patch.settledReason,
        ...(patch.answers ? { _answers: patch.answers } : {}),
      });
      patchResults[i] = r.applied
        ? { applied: true }
        : {
            applied: false,
            reason: r.reason === "not_found" ? "session_not_found" : r.reason,
          };
      if (args.settlePermissionPrompt) {
        await args.settlePermissionPrompt({
          userId: numericUserId,
          sessionId,
          requestId: patch.requestId,
          behavior: patch.behavior,
          reason: patch.settledReason,
          answers: patch.answers ?? null,
        });
      }
    } catch (err) {
      patchThrew[i] = true;
      args.userLog.error("permission_patch_storage_threw", {
        sessionId,
        requestId: patch.requestId,
        err: err as Error,
      });
    }
  }
  recordPermissionResultsMetric(patchResults, patchThrew, args.metric, false);
  return { hasPermissionPatches: count > 0, patchResults, patchThrew };
}

function recordPermissionResultsMetric(
  results: readonly (DetachedPermissionStorageResult | null)[],
  threw: readonly boolean[],
  metric: (outcome: V3SinkPersistOutcome, role?: V3SinkPersistRole) => void,
  allowDedupedAndOversized: boolean,
): void {
  for (let i = 0; i < results.length; i++) {
    if (threw[i]) {
      metric("error", "permission");
      continue;
    }
    const r = results[i];
    if (!r) {
      metric("error", "permission");
      continue;
    }
    if (r.applied) metric("ok", "permission");
    else if (allowDedupedAndOversized && r.reason === "already_exists") metric("deduped", "permission");
    else if (r.reason === "session_not_found") metric("reject_session_missing", "permission");
    else if (r.reason === "session_deleted") metric("reject_session_deleted", "permission");
    else if (allowDedupedAndOversized && r.reason === "oversized") metric("reject_oversized", "permission");
    else metric("error", "permission");
  }
}
