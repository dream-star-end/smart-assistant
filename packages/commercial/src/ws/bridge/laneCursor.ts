import type { Pool } from "pg";
import {
  BOX_GPT_WEB_BUSY_MESSAGE,
  isBoxGptWebModel,
  isCc5TestModel,
  isCursorContextTier,
  isCursorEngineModel,
} from "@openclaude/protocol";
import { readTotalSpendableBalance } from "../../billing/preCheck.js";
import { bindAuthorityTurnDispatch } from "../../billing/verificationSponsorship.js";
import { isBoxGptWebAllowedUser, isCursorCredentialMember } from "../../cursor/access.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import {
  resolveAuthorityExecOrReject,
  sealAuthorityFieldsOrReject,
} from "./connectionAuthority.js";
import {
  failDispatchPreForward as failDispatchPreForwardImpl,
  lookupAdmittedDispatch,
} from "./connectionDispatch.js";
import { CLOSE_BRIDGE } from "./constants.js";
import { matchesAuthorityEngine } from "./enginePolicy.js";
import {
  buildAuthorityTurnDispatchArgs,
  encodeAndForwardExternalFrame,
  rejectAndSendErrorIfOpen,
  sendErrorIfOpen,
} from "./laneCommon.js";
import { attachMasterTurnState } from "./masterTurnState.js";
import type {
  AdmittedDispatch,
  ExternalEngineLaneBaseArgs,
  InboundTurnIdentity,
  ResolvedTurnExecution,
} from "./types.js";
import { ensureRequestIdServerSide, isCursorContainerOnSelfHost } from "./wireHelpers.js";

export interface CursorLaneArgs extends ExternalEngineLaneBaseArgs {
  cursorTurnIdentity: InboundTurnIdentity;
}

const ACTIVE_BOX_GPT_WEB_DISPATCH_BY_CLIENT_MSG_SQL = `SELECT dispatch_id
       FROM turn_dispatches
      WHERE (model = $1 OR ($3::text IS NOT NULL AND model = $3))
        AND status IN ('admitted', 'accepted')
        AND (lease_until IS NULL OR lease_until > NOW())
        AND ($2::text IS NULL OR client_message_id <> $2)
      LIMIT 1`;

const ACTIVE_BOX_GPT_WEB_DISPATCH_BY_DISPATCH_ID_SQL = `SELECT dispatch_id
       FROM turn_dispatches
      WHERE (model = $1 OR ($3::text IS NOT NULL AND model = $3))
        AND status IN ('admitted', 'accepted')
        AND (lease_until IS NULL OR lease_until > NOW())
        AND dispatch_id <> $2
      LIMIT 1`;

async function hasActiveBoxGptWebDispatch(
  pool: Pool,
  args: CursorLaneArgs,
  excludeBy: "clientMessageId" | "dispatchId",
  excludeParam: string | null,
): Promise<boolean> {
  const sql =
    excludeBy === "clientMessageId"
      ? ACTIVE_BOX_GPT_WEB_DISPATCH_BY_CLIENT_MSG_SQL
      : ACTIVE_BOX_GPT_WEB_DISPATCH_BY_DISPATCH_ID_SQL;
  const res = await pool.query<{ dispatch_id: string }>(sql, [
    args.modelCapture,
    excludeParam,
    args.authorityModelCapture,
  ]);
  return res.rows.length > 0;
}

async function preflightCursorGates(args: CursorLaneArgs): Promise<boolean> {
  const { ctx, modelCapture, cursorTurnIdentity, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  const userWs = ctx.userWs;
  const uid = ctx.uid;
  if (!deps.pgPool || !isCursorEngineModel(modelCapture)) {
    rejectPromptQueueDispatch("CURSOR_UNAVAILABLE");
    sendErrorFrame(userWs, "CURSOR_UNAVAILABLE", "Cursor is unavailable for this account", cursorTurnIdentity);
    return false;
  }
  if (isCc5TestModel(modelCapture) || !isCursorCredentialMember(uid)) {
    rejectPromptQueueDispatch("UNAUTHORIZED_MODEL");
    sendErrorFrame(userWs, 'UNAUTHORIZED_MODEL', 'Cursor is not enabled for this account', cursorTurnIdentity);
    return false;
  }
  if (isBoxGptWebModel(modelCapture) && !isBoxGptWebAllowedUser(uid)) {
    rejectPromptQueueDispatch("UNAUTHORIZED_MODEL");
    sendErrorFrame(userWs, "UNAUTHORIZED_MODEL", "gpt-6-astra-pro is not enabled for this account", cursorTurnIdentity);
    return false;
  }
  if (!(await isCursorContainerOnSelfHost(deps.pgPool, args.cid, uid, deps.selfHostId))) {
    rejectPromptQueueDispatch("CURSOR_UNAVAILABLE");
    sendErrorFrame(userWs, 'CURSOR_UNAVAILABLE', 'Cursor requires the account-owned local runtime', cursorTurnIdentity);
    return false;
  }
  if (
    isBoxGptWebModel(modelCapture) &&
    (await hasActiveBoxGptWebDispatch(
      deps.pgPool, args, "clientMessageId", cursorTurnIdentity.clientMessageId,
    ))
  ) {
    rejectPromptQueueDispatch("CURSOR_UNAVAILABLE");
    sendErrorFrame(userWs, "CURSOR_UNAVAILABLE", BOX_GPT_WEB_BUSY_MESSAGE, cursorTurnIdentity);
    return false;
  }
  return true;
}

async function checkBoxGptWebPostAdmitBusy(
  pool: Pool,
  args: CursorLaneArgs,
  dispatchRecord: AdmittedDispatch | undefined,
): Promise<boolean> {
  if (!isBoxGptWebModel(args.modelCapture) || dispatchRecord === undefined) return false;
  if (!(await hasActiveBoxGptWebDispatch(pool, args, "dispatchId", dispatchRecord.dispatchId))) {
    return false;
  }
  args.rejectPromptQueueDispatch("CURSOR_UNAVAILABLE");
  failDispatchPreForwardImpl(args.ctx, dispatchRecord, "box_gpt_web_busy");
  sendErrorIfOpen(args.ctx, "CURSOR_UNAVAILABLE", BOX_GPT_WEB_BUSY_MESSAGE, args.cursorTurnIdentity);
  return true;
}

function isCursorAuthorityMismatch(
  args: CursorLaneArgs,
  authorityExec: ResolvedTurnExecution | null,
): boolean {
  const { ctx, modelCapture } = args;
  if (!ctx.authorityOn) return false;
  if (authorityExec === null || !matchesAuthorityEngine(authorityExec.engine, "cursor")) return true;
  if (authorityExec.canonicalModel !== modelCapture) {
    return (
      !ctx.shared.deps.resolveLogicalModelPoolTarget ||
      isBoxGptWebModel(authorityExec.canonicalModel) !== isBoxGptWebModel(modelCapture)
    );
  }
  return false;
}

async function bindAndSealCursorTurn(
  args: CursorLaneArgs,
  enriched: Record<string, unknown>,
  dispatchRecord: AdmittedDispatch | undefined,
  authorityExec: ResolvedTurnExecution | null,
): Promise<{ requestId: string; cursorSpendable: bigint | null; authorityFields: Record<string, unknown> } | null> {
  const { ctx, cid, peerCapture, cursorTurnIdentity, logCapture, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  const uid = ctx.uid;
  const signer = ctx.authorityDeps?.signer;
  const failDispatchPreForward = (rec: AdmittedDispatch | undefined, code: string) =>
    failDispatchPreForwardImpl(ctx, rec, code);
  if (isCursorAuthorityMismatch(args, authorityExec)) {
    failDispatchPreForward(dispatchRecord, 'cursor_authority_rejected');
    return null;
  }
  const activeCursorModel = authorityExec?.canonicalModel ?? (args.modelCapture as string);
  const cursorAuthorityTurnId =
    authorityExec === null || !signer ? undefined : signer.mintAuthorityTurnId();
  if (cursorAuthorityTurnId !== undefined && dispatchRecord !== undefined && authorityExec !== null) {
    try {
      await bindAuthorityTurnDispatch(
        deps.pgPool!,
        buildAuthorityTurnDispatchArgs({
          ctx, authorityTurnId: cursorAuthorityTurnId, authorityExec, enriched, dispatchRecord,
        }),
      );
    } catch (err) {
      logCapture?.error("user-chat-bridge: cursor authority turn dispatch binding failed", {
        err, dispatchId: dispatchRecord.dispatchId,
      });
      rejectPromptQueueDispatch('DURABLE_DISPATCH_UNAVAILABLE');
      failDispatchPreForward(dispatchRecord, "authority_turn_dispatch_unavailable");
      sendErrorIfOpen(
        ctx, "DURABLE_DISPATCH_UNAVAILABLE",
        "durable dispatch attribution unavailable, retry this turn shortly", cursorTurnIdentity,
      );
      return null;
    }
  }
  const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
  let cursorSpendable: bigint | null = null;
  const cursorBilled = !isBoxGptWebModel(activeCursorModel);
  try {
    if (cursorBilled) cursorSpendable = await readTotalSpendableBalance(uid);
  } catch (err) {
    logCapture?.error("user-chat-bridge: cursor spendable lookup failed", { err });
    rejectPromptQueueDispatch("CURSOR_UNAVAILABLE");
    failDispatchPreForward(dispatchRecord, "cursor_spendable_unavailable");
    sendErrorIfOpen(ctx, "CURSOR_UNAVAILABLE", "Cursor billing is temporarily unavailable", cursorTurnIdentity);
    return null;
  }
  if (cursorSpendable !== null && cursorSpendable <= 0n) {
    rejectPromptQueueDispatch("ERR_INSUFFICIENT_CREDITS");
    failDispatchPreForward(dispatchRecord, "insufficient_credits");
    sendErrorIfOpen(
      ctx, "ERR_INSUFFICIENT_CREDITS",
      `insufficient credits: balance=${cursorSpendable} required=1`, cursorTurnIdentity,
      { code: CLOSE_BRIDGE.BILLING_POLICY, reason: "insufficient_credits" },
    );
    return null;
  }
  if (!deps.pgPool) return null;
  if (!isBoxGptWebModel(activeCursorModel)) {
    await deps.pgPool.query(
      `INSERT INTO cursor_external_usage_audit(request_id,user_id,container_id,session_id,model_id,status)
       VALUES($1,$2,$3,$4,$5,'pending') ON CONFLICT (request_id) DO NOTHING`,
      [requestId, uid, cid, peerCapture, activeCursorModel],
    );
  }
  let authorityFields: Record<string, unknown> = {};
  if (authorityExec !== null) {
    const sealed = await sealAuthorityFieldsOrReject(ctx, {
      exec: authorityExec,
      billingRequestId: requestId,
      ...(cursorAuthorityTurnId === undefined ? {} : { authorityTurnId: cursorAuthorityTurnId }),
      log: logCapture,
      onReject: rejectPromptQueueDispatch,
      turn: cursorTurnIdentity,
    });
    if (sealed === null) {
      failDispatchPreForward(dispatchRecord, "cursor_authority_seal_rejected");
      return null;
    }
    authorityFields = sealed;
  }
  return { requestId, cursorSpendable, authorityFields };
}

export async function executeCursorTurnLane(args: CursorLaneArgs): Promise<void> {
  const { ctx, cursorTurnIdentity, logCapture, rejectPromptQueueDispatch } = args;
  let dispatchRecord: AdmittedDispatch | undefined;
  try {
    if (!(await preflightCursorGates(args))) return;
    const enriched = await attachMasterTurnState(
      ctx, args.parsedCapture, logCapture, args.traceCapture, args.persistUserRow,
      rejectPromptQueueDispatch, args.authorityModelCapture, args.recoveryJob, args.pretrackedEnrichment,
    );
    if (enriched === null) return;
    dispatchRecord = lookupAdmittedDispatch(ctx, enriched);
    if (await checkBoxGptWebPostAdmitBusy(ctx.shared.deps.pgPool!, args, dispatchRecord)) return;
    let authorityExec: ResolvedTurnExecution | null = null;
    if (ctx.authorityOn) {
      authorityExec = await resolveAuthorityExecOrReject(ctx, {
        model: args.authorityModelCapture,
        classifiedCodex: true,
        log: logCapture,
        onReject: rejectPromptQueueDispatch,
        turn: cursorTurnIdentity,
        contextTier: isCursorContextTier(enriched.contextTier) ? enriched.contextTier : null,
      });
      if (authorityExec === null) {
        failDispatchPreForwardImpl(ctx, dispatchRecord, "cursor_authority_rejected");
        return;
      }
    }
    const sealed = await bindAndSealCursorTurn(args, enriched, dispatchRecord, authorityExec);
    if (sealed === null) return;
    const { requestId, cursorSpendable, authorityFields } = sealed;
    await encodeAndForwardExternalFrame({
      lane: args, dispatchRecord,
      frame: {
        ...enriched,
        requestId,
        traceId: args.traceCapture,
        _creditBudget: cursorSpendable === null ? undefined : cursorSpendable.toString(),
        ...authorityFields,
      },
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: Cursor external admission failed", { err });
    failDispatchPreForwardImpl(ctx, dispatchRecord, "cursor_external_admission_failed");
    rejectAndSendErrorIfOpen(ctx, rejectPromptQueueDispatch, "CURSOR_UNAVAILABLE", "Cursor is temporarily unavailable", cursorTurnIdentity);
  }
}
