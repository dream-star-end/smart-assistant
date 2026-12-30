import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { computeDispatchRequestHash, isClientMessageId } from "@openclaude/protocol";
import { ROUNDTABLE_EXECUTION_PREFIX, ROUNDTABLE_REVIEW_PREFIX } from "@openclaude/protocol/roundtableTypes";
import { ModelSwitchCostError, type ModelSwitchCostService } from "../billing/modelSwitchCost.js";
import { readClientSessionModelId } from "../db/sessions/sqlHelpers.js";
import {
  assessDispatchBilling,
  type BillingAssessment,
} from "../dispatch/turnDispatchReconciler.js";
import { imageTransferHeld } from "../dispatch/imageHandoffGate.js";
import { markContainerStopTainted } from "../dispatch/containerStopFence.js";
import { casToTerminal, type TurnDispatchRow } from "../dispatch/turnDispatchStore.js";
import type { Logger } from "../logging/logger.js";
import type {
  CronOriginExecutor,
  CronOriginExecutorClaimResult,
  CronOriginInjectInput,
  CronOriginInjectResult,
  UserChatBridgeDeps,
} from "./bridge/publicTypes.js";

function mintCronOriginRequestId(): string {
  return randomBytes(16).toString("hex");
}

/** Origin-session cron must reuse the conversation's current model, not the
 *  process default (glm). An empty/missing model keeps the historical
 *  `admitUserTurn({ model: null })` path. */
export function resolveCronOriginAdmitModel(
  sessionModelId: string | null | undefined,
): string | null {
  if (typeof sessionModelId !== "string") return null;
  const trimmed = sessionModelId.trim();
  if (!trimmed) return null;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Cron-origin inject only needs the origin session's `model_id`. Do NOT go
 * through `getClientSession` here: that hydrates every turn tape of the
 * session (hundreds of MB for long-lived parents), routinely trips the 30s
 * `statement_timeout`, and keeps the container's 15s POST waiting past its
 * deadline — the container then retries the same id every minute and the
 * repeated hydrations saturate the master. One indexed row read is enough.
 */
export async function lookupCronOriginSessionModel(
  pool: Pick<Pool, "query">,
  sessionId: string,
  sessionUserId: string,
): Promise<string | null> {
  return readClientSessionModelId(pool, sessionId, sessionUserId);
}

export const CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_REASON =
  "previously_failed_unexecuted";
export const CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_CODE =
  "PREVIOUSLY_FAILED_UNEXECUTED";

/**
 * Authoritative Master billing-safety gate (OCV5-73): a terminal
 * `previously_failed` dispatch row authorizes the container to bump
 * `callback_epoch` (minting a fresh clientMessageId / dispatchId /
 * billingRequestId) ONLY when Master has durable negative proof that the old
 * dispatch never executed, cannot late-converge to `completed`, and carries no
 * billing evidence:
 *  - `status === "terminal"` and `outcome === "not_accepted"` (I2 container
 *    durable rejected tombstone — excludes `executed_error`, `crashed`,
 *    `interrupted`, and provisional recovery sentinels `RESULT_RECOVERY_PENDING`
 *    / `SERVICE_RESTART`).
 *  - `failureCode !== "USER_CANCELLED"` (explicit user cancel is never re-injected).
 *  - `producerFencedAt == null` and `visibleAt == null` (not fenced / never visible).
 *  - Billing assessment (`assessBilling` or `assessDispatchBilling(pgPool, dispatchId)`)
 *    proves `"not_billed"`. Missing oracle or DB failure fails closed (`false`).
 */
export async function isCronOriginPreviouslyFailedSafeToBumpEpoch(opts: {
  dispatch?: Pick<
    TurnDispatchRow,
    "dispatchId" | "status" | "outcome" | "failureCode" | "producerFencedAt" | "visibleAt"
  >;
  pgPool?: UserChatBridgeDeps["pgPool"];
  assessBilling?: (dispatchId: string) => Promise<BillingAssessment>;
  log?: Logger;
}): Promise<boolean> {
  const { dispatch, pgPool, assessBilling, log } = opts;
  if (!dispatch) return false;
  if (dispatch.status !== "terminal") return false;
  if (dispatch.outcome !== "not_accepted") return false;
  if (dispatch.failureCode === "USER_CANCELLED") return false;
  if (dispatch.producerFencedAt != null) return false;
  if (dispatch.visibleAt != null) return false;

  const checkBilling = assessBilling
    ? () => assessBilling(dispatch.dispatchId)
    : pgPool
      ? () => assessDispatchBilling(pgPool, dispatch.dispatchId)
      : null;
  if (!checkBilling) return false;
  try {
    return (await checkBilling()) === "not_billed";
  } catch (err) {
    log?.warn("user-chat-bridge: cron origin billing assessment failed; refusing epoch bump", {
      dispatchId: dispatch.dispatchId,
      err,
    });
    return false;
  }
}

type CronOriginAdmitResult = Awaited<ReturnType<NonNullable<UserChatBridgeDeps["admitUserTurn"]>>>;

async function mapNonAdmittedCronOriginResult(
  admit: Exclude<CronOriginAdmitResult, { kind: "admitted" }>,
  opts: {
    pgPool?: UserChatBridgeDeps["pgPool"];
    assessBilling?: (dispatchId: string) => Promise<BillingAssessment>;
    log?: Logger;
  },
): Promise<CronOriginInjectResult> {
  if (admit.kind === "retiring_container") {
    markContainerStopTainted(admit.containerId);
    return { kind: "no_transport" };
  }
  if (admit.kind === "session_not_found" || admit.kind === "session_deleted") {
    return { kind: "gone" };
  }
  if (admit.kind === "session_busy") return { kind: "in_flight" };
  if (admit.kind === "already_owned") return { kind: "in_flight" };
  if (admit.kind === "deduplicated") return { kind: "injected" };
  if (admit.kind === "in_flight") {
    // accepted is the durable container receipt. rejecting is not success and
    // must stay retryable; never ACK from the Master admission lease alone.
    return admit.dispatch.status === "accepted" ? { kind: "injected" } : { kind: "in_flight" };
  }
  if (admit.kind === "previously_failed") {
    const safeToBump = await isCronOriginPreviouslyFailedSafeToBumpEpoch({
      dispatch: admit.dispatch,
      pgPool: opts.pgPool,
      assessBilling: opts.assessBilling,
      log: opts.log,
    });
    return {
      kind: "failed",
      reason: safeToBump ? CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_REASON : "previously_failed",
    };
  }
  return { kind: "failed", reason: admit.kind };
}

/** Shared origin-session inject path used by the bridge and unit tests. */
export async function executeCronOriginInject(opts: {
  input: CronOriginInjectInput
  pgPool?: UserChatBridgeDeps["pgPool"]
  modelSwitchCost?: ModelSwitchCostService;
  lookupSessionModel?: (
    sessionId: string,
    sessionUserId: string,
  ) => Promise<string | null | undefined>
  assessBilling?: (dispatchId: string) => Promise<BillingAssessment>
  admitUserTurn: NonNullable<UserChatBridgeDeps["admitUserTurn"]>
  /** Resolve transport candidates only after durable admission. A bridge that
   * disappeared during the admission await must never be called as a stale
   * closure. `executor` remains as a focused-test convenience. */
  getExecutors?: () => Iterable<CronOriginExecutor>
  executor?: CronOriginExecutor
  broadcast?: (frame: unknown) => void
  log?: Logger
}): Promise<CronOriginInjectResult> {
  const { input, pgPool, lookupSessionModel, admitUserTurn, getExecutors, executor, broadcast, log, modelSwitchCost } = opts;
  if (!isClientMessageId(input.clientMessageId) || input.sessionId.trim() === "" || input.text.trim() === "") {
    return { kind: "failed", reason: "invalid_payload" };
  }
  const content = { text: input.text };
  const requestHash = computeDispatchRequestHash(content);
  const sessionUserId = "c:" + input.uid.toString();
  let originModel: string | null = null;
  try {
    let raw: string | null | undefined;
    if (lookupSessionModel) {
      raw = await lookupSessionModel(input.sessionId, sessionUserId);
    } else if (pgPool) {
      // Single-row model read; never the tape-hydrating getClientSession.
      raw = await lookupCronOriginSessionModel(pgPool, input.sessionId, sessionUserId);
    }
    originModel = resolveCronOriginAdmitModel(raw);
  } catch (err) {
    log?.warn("user-chat-bridge: cron origin session model lookup failed", {
      uid: input.uid.toString(),
      sessionId: input.sessionId,
      err,
    });
  }
  // This is a continuation of an interactive task, not a model selection.
  // Do not charge a different model or waive any required confirmation.
  const continuation = input.roundtableContinuation;
  const requestedMode = input.clientMessageId.startsWith(ROUNDTABLE_EXECUTION_PREFIX) ? "solo"
    : input.clientMessageId.startsWith(ROUNDTABLE_REVIEW_PREFIX) ? "team" : undefined;
  if (requestedMode !== continuation?.mode ||
      (continuation && (!originModel || originModel !== continuation.expectedModel))) {
    return { kind: "failed", reason: "model_route_rejected" };
  }
  const collaboration = continuation ? {
    collabMode: continuation.mode,
    teamMode: continuation.mode === "team",
    swarmMode: false,
    ...(continuation.effortLevel ? { effortLevel: continuation.effortLevel } : {}),
  } : {};
  if (modelSwitchCost && originModel) {
    try {
      await modelSwitchCost.assertAuthorized(input.uid.toString(), {
        sessionId: input.sessionId,
        requestId: input.clientMessageId,
        targetModel: originModel,
        agentId: input.agentId || "main",
        text: input.text,
        ...collaboration,
      });
    } catch (error) {
      if (
        !continuation && error instanceof ModelSwitchCostError &&
        error.code === "MODEL_SWITCH_CONFIRMATION_REQUIRED"
      ) {
        // Headless system callbacks (_systemCallback: true) reuse the origin session's
        // own model and cannot present an interactive browser consent dialog.
        // assertAuthorized only throws MODEL_SWITCH_CONFIRMATION_REQUIRED after target
        // authorization and balance checks (canConfirm) have already passed.
        log?.info("user-chat-bridge: system callback waived interactive model switch confirmation", {
          uid: input.uid.toString(),
          sessionId: input.sessionId,
          model: originModel,
          clientMessageId: input.clientMessageId,
        });
      } else {
        return {
          kind: "failed",
          reason: error instanceof ModelSwitchCostError ? error.code : "MODEL_SWITCH_UNAVAILABLE",
        };
      }
    }
  }
  const message = {
    id: input.clientMessageId,
    role: "user" as const,
    status: "sent" as const,
    text: input.text,
    ts: Date.now(),
    _systemCallback: true as const,
    _routing: {
      teamMode: false,
      effortLevel: null as string | null,
      ...collaboration,
      ...(originModel ? { model: originModel } : {}),
    },
  };
  const initialCarrier = executor ?? (getExecutors ? [...getExecutors()][0] : undefined);
  // The bridge checked for a carrier before model lookup / authorization.
  // A long turn can finish and retire that generation during either await.
  // Leave the original outbox in charge, never admit an unbound callback.
  if (getExecutors && !initialCarrier) return { kind: "no_transport" };
  // A bridge can still be registered while it is held for replacement.
  // Only durable retryable outboxes may stand down. Never veto a previously
  // admitted claim, interactive input, or an arbitrary system call.
  if (initialCarrier?.runtimeKind === "docker" && initialCarrier.agentContainerId &&
      /^(?:lsc-|cron-origin-)/.test(input.clientMessageId) &&
      imageTransferHeld(initialCarrier.agentContainerId)) return { kind: "no_transport" };
  let admit;
  try {
    admit = await admitUserTurn({
      uid: input.uid,
      sessionUserId,
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      agentId: input.agentId || "main",
      model: originModel,
      requestHash,
      billingRequestId: mintCronOriginRequestId(),
      dispatchId: randomUUID(),
      ownerId: `cron-origin:${input.clientMessageId}`,
      ...(initialCarrier?.agentContainerId !== undefined && initialCarrier.agentContainerId !== null
        ? { agentContainerId: initialCarrier.agentContainerId }
        : {}),
      ...(initialCarrier?.runtimeKind !== undefined && initialCarrier.runtimeKind !== null
        ? { runtimeKind: initialCarrier.runtimeKind }
        : {}),
      exclusiveSession: true,
      message,
    });
  } catch (err) {
    log?.warn("user-chat-bridge: cron origin admit threw", {
      uid: input.uid.toString(),
      sessionId: input.sessionId,
      err,
    });
    return { kind: "failed", reason: "admit_threw" };
  }
  if (admit.kind !== "admitted") {
    return mapNonAdmittedCronOriginResult(admit, opts);
  }
  const d = admit.dispatch;
  if (typeof d.ownerId !== "string" || d.ownerId.length === 0) {
    log?.error("user-chat-bridge: cron origin admitted row missing lease owner", {
      dispatchId: d.dispatchId,
    });
    if (pgPool) {
      await casToTerminal(pgPool, {
        dispatchId: d.dispatchId,
        outcome: "executed_error",
        failureCode: "dispatch_lease_owner_missing",
        clientNotified: false,
        fromStatuses: ["admitted"],
        expectedEpoch: d.leaseEpoch,
      });
    }
    return { kind: "failed", reason: "dispatch_lease_owner_missing" };
  }
  const frame = {
    type: "inbound.message",
    channel: "webchat",
    peer: { kind: "dm", id: input.sessionId },
    agentId: input.agentId || "main",
    clientMessageId: input.clientMessageId,
    idempotencyKey: `cron-origin:${input.clientMessageId}`,
    content,
    ts: message.ts,
    ...collaboration,
    ...(originModel ? { model: originModel } : {}),
  };
  const payload = {
    encoded: Buffer.from(JSON.stringify(frame), "utf8"),
    admitted: {
      clientMessageId: d.clientMessageId,
      sessionId: d.sessionId,
      agentId: d.agentId,
      dispatchId: d.dispatchId,
      billingRequestId: d.billingRequestId,
      attemptNo: d.attemptNo,
      leaseEpoch: d.leaseEpoch,
      leaseOwnerId: d.ownerId,
      anchorSeq: d.anchorSeq,
      requestHash: d.requestHash,
    },
  };
  const candidates = getExecutors
    ? [...getExecutors()]
    : executor
      ? [executor]
      : [];
  if (candidates.length === 0) return { kind: "no_transport" };
  for (const candidate of candidates) {
    let claim: CronOriginExecutorClaimResult;
    try {
      claim = await candidate(payload);
    } catch (err) {
      log?.warn("user-chat-bridge: cron executor delivery became unknown", {
        dispatchId: d.dispatchId,
        err,
      });
      return { kind: "failed", reason: "delivery_unknown" };
    }
    if (claim.kind === "claimed") {
      broadcast?.({
        type: "outbound.ack",
        admitted: true,
        accepted: true,
        peer: { id: input.sessionId, kind: "dm" },
        clientMessageId: input.clientMessageId,
        cronOrigin: {
          text: input.text,
          ts: message.ts,
          agentId: d.agentId,
          ...(originModel ? { model: originModel } : {}),
        },
      });
      return { kind: "injected" };
    }
    if (claim.kind === "rejected") {
      return { kind: "failed", reason: claim.reason ?? "dispatch_rejected" };
    }
    if (claim.kind === "delivery_unknown") {
      return { kind: "failed", reason: "delivery_unknown" };
    }
    // Only a synchronous, explicit not_claimed result may select another
    // bridge. claimed/delivery_unknown can already have bytes in flight.
  }
  return { kind: "no_transport" };
}
