/** HTTP ingress byte budgets and body readers. All transports throw the same HttpError. */
import type { IncomingMessage } from "node:http";
import { createLimitRegistry } from "@openclaude/kernel";

const limits = createLimitRegistry();
limits.register({
  id: "commercial.http.request_body_bytes",
  value: 64 * 1024,
  domain: "commercial.http",
  owner: "commercial-http",
  unit: "bytes",
  tier: "L2_budget",
  onHit: "fail_loud",
  rationale: "Bound raw form and JSON bodies at ingress; only explicit per-route budgets override it",
});
export const MAX_BODY_BYTES = limits.resolve("commercial.http.request_body_bytes");

/** 路由处理时抛出的错误,会被 router 捕获翻译成标准错误响应。 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: ReadonlyArray<{ path: string; message: string }>;
  readonly extraHeaders?: Record<string, string | number>;
  /** Server-only detail. Never copied onto the public error body. */
  readonly logMessage?: string;
  readonly retrySafe?: string;
  readonly requiresReauth?: boolean;
  readonly sideEffect?: string;
  readonly nextAction?: string;
  constructor(
    status: number,
    code: string,
    message: string,
    options?: {
      issues?: ReadonlyArray<{ path: string; message: string }>;
      extraHeaders?: Record<string, string | number>;
      logMessage?: string;
      retrySafe?: string;
      requiresReauth?: boolean;
      sideEffect?: string;
      nextAction?: string;
    },
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.issues = options?.issues;
    this.extraHeaders = options?.extraHeaders;
    this.logMessage = options?.logMessage;
    this.retrySafe = options?.retrySafe;
    this.requiresReauth = options?.requiresReauth;
    this.sideEffect = options?.sideEffect;
    this.nextAction = options?.nextAction;
  }
}

/** 读 raw body(含大小上限)。JSON / form 两个 helper 共用。 */
async function readRawBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return total === 0 ? "" : Buffer.concat(chunks).toString("utf8");
}

/**
 * 原始字节 body(图片上传等)。Content-Length 声明超限时不读就拒;实际字节超限同样 413。
 * 没有默认上限,调用方必须按路由语义显式给出。
 */
export async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", `request body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/**
 * 安全 JSON body 读取,带大小上限。默认 64KB 挡 DoS;仅确有大载荷语义的路由
 * (目前只有市场发布:正文+bundle)显式传更大的 maxBytes,不放大全局攻击面。
 */
export async function readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  const text = await readRawBody(req, maxBytes);
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "request body is not valid JSON");
  }
}

/**
 * 读 `application/x-www-form-urlencoded` body → 扁平 `{k: string}`。
 *
 * 用于第三方回调(虎皮椒)等非 JSON 场景。同键多值只保留第一个(URLSearchParams 自然行为:
 * `.get()` 取首个;我们这里遍历 `.entries()` 的首次出现)。
 */
export async function readFormBody(req: IncomingMessage): Promise<Record<string, string>> {
  const text = await readRawBody(req);
  const out: Record<string, string> = {};
  if (text.length === 0) return out;
  const sp = new URLSearchParams(text);
  for (const [k, v] of sp.entries()) {
    if (!(k in out)) out[k] = v;
  }
  return out;
}
