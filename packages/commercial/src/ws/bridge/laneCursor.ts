import type { Pool } from "pg";
import {
  BOX_GPT_WEB_BUSY_MESSAGE,
  isBoxGptWebModel,
  isCc5TestModel,
  isCursorContextTier,
  isCursorEngineModel,
} from "@openclaude/protocol";
import { isBoxGptWebAllowedUser, isCursorCredentialMember } from "../../cursor/access.js";
import { sendErrorFrame } from "../userErrorFrames.js";
import { failDispatchPreForward } from "./connectionDispatch.js";
import {
  bindTurnAuthorityDispatch,
  encodeAndForwardExternalFrame,
  prepareExternalLaneTurn,
  rejectAndSendErrorIfOpen,
  resolveSpendableBalanceOrReject,
  sealLaneAuthorityFields,
  sendErrorIfOpen,
} from "./laneCommon.js";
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
  const reject = (code: string, message: string): false => {
    rejectPromptQueueDispatch(code);
    sendErrorFrame(ctx.userWs, code, message, cursorTurnIdentity);
    return false;
  };
  if (!deps.pgPool || !isCursorEngineModel(modelCapture)) {
    return reject("CURSOR_UNAVAILABLE", "Cursor is unavailable for this account");
  }
  if (isCc5TestModel(modelCapture) || !isCursorCredentialMember(ctx.uid)) {
    return reject("UNAUTHORIZED_MODEL", "Cursor is not enabled for this account");
  }
  if (isBoxGptWebModel(modelCapture) && !isBoxGptWebAllowedUser(ctx.uid)) {
    return reject("UNAUTHORIZED_MODEL", "gpt-6-astra-pro is not enabled for this account");
  }
  if (!(await isCursorContainerOnSelfHost(deps.pgPool, args.cid, ctx.uid, deps.selfHostId))) {
    return reject("CURSOR_UNAVAILABLE", "Cursor requires the account-owned local runtime");
  }
  if (
    isBoxGptWebModel(modelCapture) &&
    (await hasActiveBoxGptWebDispatch(
      deps.pgPool, args, "clientMessageId", cursorTurnIdentity.clientMessageId,
    ))
  ) {
    return reject("CURSOR_UNAVAILABLE", BOX_GPT_WEB_BUSY_MESSAGE);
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
  failDispatchPreForward(args.ctx, dispatchRecord, "box_gpt_web_busy");
  sendErrorIfOpen(args.ctx, "CURSOR_UNAVAILABLE", BOX_GPT_WEB_BUSY_MESSAGE, args.cursorTurnIdentity);
  return true;
}

async function bindAndSealCursorTurn(
  args: CursorLaneArgs,
  enriched: Record<string, unknown>,
  dispatchRecord: AdmittedDispatch | undefined,
  authorityExec: ResolvedTurnExecution | null,
): Promise<{ requestId: string; cursorSpendable: bigint | null; authorityFields: Record<string, unknown> } | null> {
  const { ctx, cursorTurnIdentity, logCapture, rejectPromptQueueDispatch } = args;
  const { deps } = ctx.shared;
  const signer = ctx.authorityDeps?.signer;
  const activeCursorModel = authorityExec?.canonicalModel ?? (args.modelCapture as string);
  const cursorAuthorityTurnId =
    authorityExec === null || !signer ? undefined : signer.mintAuthorityTurnId();
  if (!(await bindTurnAuthorityDispatch({
    ctx, log: logCapture, turnIdentity: cursorTurnIdentity, rejectPromptQueueDispatch,
    authorityExec, enriched, dispatchRecord, authorityTurnId: cursorAuthorityTurnId,
    failureLogMsg: "user-chat-bridge: cursor authority turn dispatch binding failed",
  }))) return null;
  const requestId = dispatchRecord ? dispatchRecord.billingRequestId : ensureRequestIdServerSide();
  let cursorSpendable: bigint | null = null;
  if (!isBoxGptWebModel(activeCursorModel)) {
    cursorSpendable = await resolveSpendableBalanceOrReject({
      lane: args, turnIdentity: cursorTurnIdentity, dispatchRecord,
      lookupFailLogMsg: "user-chat-bridge: cursor spendable lookup failed",
      lookupFailCode: "cursor_spendable_unavailable",
      unavailableCode: "CURSOR_UNAVAILABLE",
      unavailableMessage: "Cursor billing is temporarily unavailable",
      closeOnInsufficientCredits: true,
    });
    if (cursorSpendable === null) return null;
  }
  if (!deps.pgPool) return null;
  if (!isBoxGptWebModel(activeCursorModel)) {
    await deps.pgPool.query(
      `INSERT INTO cursor_external_usage_audit(request_id,user_id,container_id,session_id,model_id,status)
       VALUES($1,$2,$3,$4,$5,'pending') ON CONFLICT (request_id) DO NOTHING`,
      [requestId, ctx.uid, args.cid, args.peerCapture, activeCursorModel],
    );
  }
  const authorityFields = await sealLaneAuthorityFields({
    ctx, authorityExec, billingRequestId: requestId, authorityTurnId: cursorAuthorityTurnId,
    log: logCapture, onReject: rejectPromptQueueDispatch, turn: cursorTurnIdentity,
    dispatchRecord, failCode: "cursor_authority_seal_rejected",
  });
  if (authorityFields === null) return null;
  return { requestId, cursorSpendable, authorityFields };
}

export async function executeCursorTurnLane(args: CursorLaneArgs): Promise<void> {
  const { ctx, cursorTurnIdentity, logCapture, rejectPromptQueueDispatch } = args;
  let dispatchRecord: AdmittedDispatch | undefined;
  try {
    if (!(await preflightCursorGates(args))) return;
    const prepared = await prepareExternalLaneTurn({
      lane: args, turnIdentity: cursorTurnIdentity, expectedEngine: "cursor",
      expectedModelId: args.modelCapture as string, rejectCode: "cursor_authority_rejected",
      onDispatch: (rec) => { dispatchRecord = rec; },
      abortAfterAttach: (rec) => checkBoxGptWebPostAdmitBusy(ctx.shared.deps.pgPool!, args, rec),
      getContextTier: (e) => (isCursorContextTier(e.contextTier) ? e.contextTier : null),
      extraMismatch: (exec) => isBoxGptWebModel(exec.canonicalModel) !== isBoxGptWebModel(args.modelCapture),
    });
    if (prepared === null) return;
    const sealed = await bindAndSealCursorTurn(args, prepared.enriched, dispatchRecord, prepared.authorityExec);
    if (sealed === null) return;
    await encodeAndForwardExternalFrame({
      lane: args, dispatchRecord,
      frame: {
        ...prepared.enriched,
        requestId: sealed.requestId,
        traceId: args.traceCapture,
        _creditBudget: sealed.cursorSpendable === null ? undefined : sealed.cursorSpendable.toString(),
        ...sealed.authorityFields,
      },
    });
  } catch (err) {
    logCapture?.error("user-chat-bridge: Cursor external admission failed", { err });
    failDispatchPreForward(ctx, dispatchRecord, "cursor_external_admission_failed");
    rejectAndSendErrorIfOpen(ctx, rejectPromptQueueDispatch, "CURSOR_UNAVAILABLE", "Cursor is temporarily unavailable", cursorTurnIdentity);
  }
}
