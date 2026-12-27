/**
 * /api/response-rating —— v5-only 每条响应满意度评分(用户侧)。
 *
 *   POST /api/response-rating          → upsert 一条评分(👍/👎 + 可选标签 + 可选评论)
 *   GET  /api/response-rating?sessionId → 回读该用户在该会话下所有评分(前端"已评状态"恢复)
 *
 * 设计:
 *   - **必须登录**(与 feedback / client-errors 的"匿名也收"不同):评分要按 user 去重
 *     (UNIQUE(user_id, message_id))且要能回读用户自己的已评状态,匿名无 upsert 主体。
 *     故走 requireAuth —— 未登录 / token 失效直接 401。
 *   - 限流:responseRating(60/min/user)。比 feedback(5/min)宽 —— 评分是逐条响应的高频
 *     信号,用户可能快速给多条打分或反复 toggle;按 user 维度(非 IP)精确到人。
 *   - 所有字符串字段硬上限截断(语义无损),不因超长而拒;唯 messageId 非空、rating 白名单
 *     才硬拒(它们是 upsert 主键 / 业务必填)。comment **无最小长度**(轻量信号)。
 *
 * 语义边界:这不是 feedback(自由文本问题上报);详见迁移 0121 头注释。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./util.js";
import { admitRequest } from "../middleware/requestAdmission.js";
import {
  DEFAULT_RATE_LIMITS,
  enforceRateLimit,
  type CommercialHttpDeps,
  type RequestContext,
} from "./handlers.js";
import {
  isImplicitRating,
  listSessionRatings,
  listSessionRatingNudges,
  upsertResponseRating,
  upsertResponseRatingNudge,
} from "../responseRatings.js";
import { RESPONSE_RATING_LIMIT_IDS, responseRatingLimits } from "./responseRatingsLimits.js";

const RATING_VALUES = new Set(["up", "down"]);

/** 截断而不抛错:超长语义无损,截断后照常入库。空串 / 非字符串 → null。 */
function clampStr(v: unknown, max: number, limitId?: string): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  if (t.length <= max) return t;
  if (limitId) responseRatingLimits.enforce(limitId, t.length);
  return t.slice(0, max);
}

/** 归一化 tags:去空、去重、逐个截断 ≤32 字符、最多 8 个。非数组 → 空数组。 */
function normalizeTags(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const maxTags = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxTags);
  const maxTagLen = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxTagLen);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (typeof raw !== "string") continue;
    const t = raw.trim();
    if (!t) continue;
    if (t.length > maxTagLen) responseRatingLimits.enforce(RESPONSE_RATING_LIMIT_IDS.maxTagLen, t.length);
    const clamped = t.length <= maxTagLen ? t : t.slice(0, maxTagLen);
    if (seen.has(clamped)) continue;
    seen.add(clamped);
    out.push(clamped);
    if (out.length >= maxTags) {
      if (v.length > maxTags) responseRatingLimits.enforce(RESPONSE_RATING_LIMIT_IDS.maxTags, v.length);
      break;
    }
  }
  return out;
}

export function normalizeResponseRatingReason(
  rating: "up" | "down",
  rawTags: unknown,
  rawComment: unknown,
): { tags: string[]; comment: string | null } {
  const tags = normalizeTags(rawTags);
  const comment = clampStr(
    rawComment,
    responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxComment),
    RESPONSE_RATING_LIMIT_IDS.maxComment,
  );
  if (rating === "down" && tags.length === 0 && comment === null) tags.push("未说明原因");
  return { tags, comment };
}

// ─── POST /api/response-rating ──────────────────────────────────────

export async function handlePostResponseRating(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  // 未登录 / token 失效 → 401(requireAuth 内抛)。
  const user = await admitRequest("signed-in", req, deps);

  const cfg = deps.rateLimits?.responseRating ?? DEFAULT_RATE_LIMITS.responseRating;
  await enforceRateLimit(deps, cfg, `u:${user.id}`);

  const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object") {
    throw new HttpError(400, "VALIDATION", "invalid body");
  }

  const maxMessageId = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxMessageId);
  const maxSessionId = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxSessionId);
  const maxTraceId = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxTraceId);
  const maxModel = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxModel);

  const nudgeAction = body.nudgeAction;
  if (nudgeAction === "expose" || nudgeAction === "dismiss") {
    const messageId = clampStr(body.messageId, maxMessageId, RESPONSE_RATING_LIMIT_IDS.maxMessageId);
    const sampleBucket = Number(body.sampleBucket);
    if (!messageId || !Number.isInteger(sampleBucket) || sampleBucket < 0 || sampleBucket > 9) {
      throw new HttpError(400, "VALIDATION", "invalid rating nudge body");
    }
    const nudge = await upsertResponseRatingNudge({
      userId: user.id,
      messageId,
      sessionId: clampStr(body.sessionId, maxSessionId, RESPONSE_RATING_LIMIT_IDS.maxSessionId),
      traceId: clampStr(body.traceId, maxTraceId, RESPONSE_RATING_LIMIT_IDS.maxTraceId),
      clientBuild: clampStr(body.clientBuild, 64),
      sampleBucket,
      action: nudgeAction,
    });
    sendJson(res, 200, { ok: true, ...nudge });
    return;
  }

  const rating = typeof body.rating === "string" ? body.rating : "";
  if (!RATING_VALUES.has(rating)) {
    throw new HttpError(400, "VALIDATION", "rating must be 'up' or 'down'", {
      issues: [{ path: "rating", message: String(body.rating) }],
    });
  }

  const messageIdRaw = typeof body.messageId === "string" ? body.messageId.trim() : "";
  if (!messageIdRaw) {
    throw new HttpError(400, "VALIDATION", "messageId is required", {
      issues: [{ path: "messageId", message: "empty" }],
    });
  }
  if (messageIdRaw.length > maxMessageId) {
    responseRatingLimits.enforce(RESPONSE_RATING_LIMIT_IDS.maxMessageId, messageIdRaw.length);
  }
  const messageId = messageIdRaw.slice(0, maxMessageId);

  const { tags, comment } = normalizeResponseRatingReason(
    rating as "up" | "down", body.tags, body.comment,
  );

  // 隐式弱信号(方案 b)只有"弱差评"一种语义:implicit + up 无意义,硬拒防误用。
  if (isImplicitRating(tags) && rating !== "down") {
    throw new HttpError(400, "VALIDATION", "implicit rating must be 'down'", {
      issues: [{ path: "tags", message: "implicit tag requires rating=down" }],
    });
  }

  const safeModel = clampStr(body.model, maxModel, RESPONSE_RATING_LIMIT_IDS.maxModel);
  await upsertResponseRating({
    userId: user.id,
    sessionId: clampStr(body.sessionId, maxSessionId, RESPONSE_RATING_LIMIT_IDS.maxSessionId),
    messageId,
    traceId: clampStr(body.traceId, maxTraceId, RESPONSE_RATING_LIMIT_IDS.maxTraceId),
    model: safeModel,
    rating: rating as "up" | "down",
    tags,
    comment,
  });

  // 不记 comment(可能含敏感上下文);仅关联 user + rating + model + 标签数量。
  ctx.log.info("response_rating_submitted", {
    user_id: user.id,
    rating,
    model: safeModel,
  });
  sendJson(res, 200, { ok: true });
}

// ─── GET /api/response-rating?sessionId=XXX ─────────────────────────

export async function handleGetResponseRatings(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const sessionIdRaw = url.searchParams.get("sessionId");
  const sessionId = sessionIdRaw ? sessionIdRaw.trim() : "";
  // 无 sessionId(会话尚未物化)→ 返回空表,前端无已评状态可恢复,不视作错误。
  if (!sessionId) {
    sendJson(res, 200, { ratings: {}, nudges: {} });
    return;
  }

  const maxSessionId = responseRatingLimits.resolve(RESPONSE_RATING_LIMIT_IDS.maxSessionId);
  if (sessionId.length > maxSessionId) {
    responseRatingLimits.enforce(RESPONSE_RATING_LIMIT_IDS.maxSessionId, sessionId.length);
  }
  const safeSessionId = sessionId.slice(0, maxSessionId);
  const [ratings, nudges] = await Promise.all([
    listSessionRatings(user.id, safeSessionId),
    listSessionRatingNudges(user.id, safeSessionId),
  ]);
  sendJson(res, 200, { ratings, nudges });
}
