/**
 * POST /internal/v3/cron-origin-inject
 *
 * 容器 origin-session cron 到点：master 受理原 webchat 会话（user_id=c:{uid}），
 * 再经已 attest 的 container WS 走 durable dispatch，禁止裸 HTTP dispatchInbound。
 *
 * uid 只从 verifyContainerIdentity 推导，body 不得带 userId。
 */

import { CRON_ORIGIN_INJECT_PATH } from "@openclaude/protocol";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { ContainerIdentityError, type ContainerIdentityRepo } from "../auth/containerIdentity.js";
import { admitContainerRequest } from "../middleware/requestAdmission.js";
import { rootLogger, type Logger } from "../logging/logger.js";
import type {
  CronOriginInjectInput,
  CronOriginInjectResult,
} from "../ws/userChatBridge.js";

const CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_CODE = "PREVIOUSLY_FAILED_UNEXECUTED";
const CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_REASON = "previously_failed_unexecuted";
import {
  HttpError,
  REQUEST_ID_HEADER,
  ensureRequestId,
  readJsonBody,
  sendError,
  sendJson,
  setSecurityHeaders,
} from "./util.js";

export { CRON_ORIGIN_INJECT_PATH };

const BodySchema = z
  .object({
    sessionId: z.string().min(1).max(128),
    text: z.string().min(1).max(32_000),
    clientMessageId: z.string().min(1).max(128),
    agentId: z.string().min(1).max(64).default("main"),
    roundtableContinuation: z.object({
      mode: z.enum(["solo", "team"]),
      expectedModel: z.string().min(1).max(64),
      effortLevel: z.string().min(1).max(32).optional(),
    }).strict().optional(),
  })
  .strict();

export type CronOriginInjectBody = z.infer<typeof BodySchema>;

export interface CronOriginInjectHandlerDeps {
  identityRepo: ContainerIdentityRepo;
  inject: (input: CronOriginInjectInput) => Promise<CronOriginInjectResult>;
  logger?: Logger;
}

export interface CronOriginInjectCtx {
  hostUuid: string;
  boundIp: string;
}

export type CronOriginInjectHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: CronOriginInjectCtx,
) => Promise<void>;

export function makeCronOriginInjectHandler(
  deps: CronOriginInjectHandlerDeps,
): CronOriginInjectHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: "internalCronOriginInject" });
  return async function handle(req, res, ctx) {
    setSecurityHeaders(res);
    const requestId = ensureRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    if (req.method !== "POST") {
      sendError(res, 405, "METHOD_NOT_ALLOWED", "POST required", requestId);
      return;
    }

    let identity;
    try {
      identity = await admitContainerRequest(req, ctx, deps.identityRepo);
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        sendError(res, 401, "UNAUTHORIZED", "container identity verification failed", requestId);
        return;
      }
      throw err;
    }

    let body: CronOriginInjectBody;
    try {
      const parsed = BodySchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        sendError(res, 400, "INVALID_BODY", "body schema rejected", requestId);
        return;
      }
      body = parsed.data;
    } catch (err) {
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message, requestId);
        return;
      }
      throw err;
    }

    let result: CronOriginInjectResult;
    try {
      result = await deps.inject({
        uid: BigInt(identity.userId),
        sessionId: body.sessionId,
        text: body.text,
        clientMessageId: body.clientMessageId,
        agentId: body.agentId,
        ...(body.roundtableContinuation ? { roundtableContinuation: body.roundtableContinuation } : {}),
      });
    } catch (err) {
      log.warn("cron-origin-inject failed", {
        uid: identity.userId,
        sessionId: body.sessionId,
        err,
      });
      sendError(res, 503, "INJECT_FAILED", "origin inject failed", requestId);
      return;
    }

    if (result.kind === "injected") {
      sendJson(res, 200, { ok: true, requestId });
      return;
    }
    if (result.kind === "gone") {
      sendError(res, 404, "SESSION_GONE", "origin session missing or deleted", requestId);
      return;
    }
    if (result.kind === "in_flight") {
      sendError(res, 409, "TURN_IN_FLIGHT", "origin session has another open turn", requestId);
      return;
    }
    if (result.kind === "no_transport") {
      sendError(res, 503, "NO_TRANSPORT", "no attested container bridge", requestId);
      return;
    }
    if (result.reason === "model_route_rejected") {
      sendError(res, 422, "SESSION_MODEL_ROUTE_REJECTED", "origin model route rejected before dispatch", requestId);
      return;
    }
    if(result.reason.startsWith('MODEL_SWITCH_')){
      sendError(res,409,result.reason,'origin model switch requires user confirmation',requestId);return;
    }
    if (result.reason === CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_REASON) {
      sendError(
        res,
        503,
        CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_CODE,
        CRON_ORIGIN_PREVIOUSLY_FAILED_UNEXECUTED_REASON,
        requestId,
      );
      return;
    }
    sendError(res, 503, "INJECT_FAILED", result.reason, requestId);
  };
}
