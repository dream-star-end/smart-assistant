import { withUserError } from '@openclaude/protocol/userErrorCatalog'
/**
 * 通用 HTTP helpers — 无框架依赖,只用 node:http 原生类型。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";

export const REQUEST_ID_HEADER = "x-request-id";

/**
 * Canonical commercial sessionId pattern aligned with protocol/gateway
 * (`sessionBackgroundRoute.ts` / `swarmCommandRoute.ts`): allows `.` and `:`
 * (e.g. `agent:main:web:dm:...`) and lengths 1..128.
 */
export const COMMERCIAL_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function isValidCommercialSessionId(value: unknown): value is string {
  return typeof value === "string" && COMMERCIAL_SESSION_ID_RE.test(value);
}

/**
 * 生成或透传 request id。前端/CDN 传了就用,没传就生成。
 * 16 bytes hex → 32 字符,够了。
 */
export function ensureRequestId(req: IncomingMessage): string {
  const fromHeader = req.headers[REQUEST_ID_HEADER];
  if (typeof fromHeader === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(fromHeader)) {
    return fromHeader;
  }
  return randomBytes(16).toString("hex");
}

export function userAgentOf(req: IncomingMessage): string | null {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua.slice(0, 512) : null;
}

/**
 * 写纯文本响应(虎皮椒回调要求返回 text "success")。
 * 不走 JSON,不走 no-store cache(POST 幂等回调 ok 即可)。
 */
export function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  extraHeaders?: Record<string, string | number>,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, String(v));
    }
  }
  res.end(body);
}

/** 写 JSON 响应 + 标准头。 */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string | number>,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, String(v));
    }
  }
  res.end(JSON.stringify(withUserError(body, status)));
}

/**
 * 标准错误响应 schema(04-API):
 *   { error: { code, message, request_id, issues?, retrySafe?, requiresReauth?,
 *     sideEffect?, nextAction? } }
 *
 * 所有 commercial 接口失败必须走这个。guidance 字段 additive,缺省兼容旧客户端。
 */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    request_id: string;
    issues?: ReadonlyArray<{ path: string; message: string }>;
    retrySafe?: string;
    requiresReauth?: boolean;
    sideEffect?: string;
    nextAction?: string;
  };
}

export type HttpErrorGuidance = {
  retrySafe?: string;
  requiresReauth?: boolean;
  sideEffect?: string;
  nextAction?: string;
};

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
  issues?: ReadonlyArray<{ path: string; message: string }>,
  extraHeaders?: Record<string, string | number>,
  guidance?: HttpErrorGuidance,
): void {
  const body: ErrorBody = {
    error: {
      code,
      message,
      request_id: requestId,
      ...(issues ? { issues } : {}),
      ...(guidance?.retrySafe ? { retrySafe: guidance.retrySafe } : {}),
      ...(guidance?.requiresReauth !== undefined ? { requiresReauth: guidance.requiresReauth } : {}),
      ...(guidance?.sideEffect ? { sideEffect: guidance.sideEffect } : {}),
      ...(guidance?.nextAction ? { nextAction: guidance.nextAction } : {}),
    },
  };
  sendJson(res, status, body, extraHeaders);
}

/**
 * 全局安全 headers(05-SEC §6)。
 *
 * gateway/server.ts 已经设了 X-Content-Type-Options/X-Frame-Options 等,
 * 这里补 HSTS + CSP(JSON API 只需 default-src 'none',彻底杜绝任何嵌入)。
 *
 * 调用顺序:在每次 sendJson/sendError 之前调用一次,或在 router 入口统一打。
 */
export function setSecurityHeaders(res: ServerResponse): void {
  // HSTS:1 年 + includeSubDomains;preload 不开(需要单独提交到 Chrome 列表)
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  // CSP:JSON API 不渲染任何东西,锁死
  res.setHeader("Content-Security-Policy", "default-src 'none'");
  // 重复设以确保(即使外层没设也兜底)
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
}

// ─── 通用类型卫 + 错误摘要 helpers ────────────────────────────────────────
//
// 从 anthropicProxy.ts 物理下沉(Phase 1 — 切分 billing 子模块时为了消除
// anthropicProxy ↔ proxyBilling 双向 value import 形成的 runtime cycle)。
// 行为与原版逐字一致,只是搬家;旧调用方仍可经 util.ts 引用同一实现,自然变成 DAG。

/** type guard:object(非 null)。注意不排除数组,与 anthropicProxy.ts 原始定义一致。 */
export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Error 摘要给 log:Error → { name, message, stack };其他 → { value: String(err) }。 */
export function errSummary(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { value: String(err) };
}

/** 短 Error 文案 ≤500 char,给 scheduler.release 的 result.error 用。 */
export function errMessageShort(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`.slice(0, 500);
  return String(err).slice(0, 500);
}
