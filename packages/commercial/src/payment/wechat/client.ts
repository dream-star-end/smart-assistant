/**
 * Shared WeChat Pay V3 client & cryptographic primitives (T2 financial-grade).
 *
 * Security invariants:
 * - All outbound HTTP calls use `directEgressDispatcher()` (domestic direct egress).
 * - Requests are signed with `WECHATPAY2-SHA256-RSA2048` (RSA-SHA256).
 * - 2xx API responses are signature-verified (`Wechatpay-Timestamp`/`Nonce`/`Signature`,
 *   5-minute clock skew window, and strict `Wechatpay-Serial === publicKeyId` whenever
 *   `publicKeyId` is configured).
 * - Native checkout strictly validates `code_url.startsWith("weixin://")` and sends
 *   RFC3339 `time_expire` aligned with `order.expires_at`.
 * - Callbacks verify 5-minute replay window, `Wechatpay-Serial === publicKeyId` (when set),
 *   RSA-SHA256 signature over raw bytes, `event_type === "TRANSACTION.SUCCESS"`,
 *   AEAD_AES_256_GCM decryption, `mchid`, `appid`, `trade_state === "SUCCESS"`,
 *   `amount.currency === "CNY"`, safe positive integer `amount.total`, and non-empty
 *   `out_trade_no` & `transaction_id`.
 */

import { paymentRuntime } from "../../configRegistry/paymentRuntime.js";
import {
  createDecipheriv,
  createSign,
  createVerify,
  randomBytes,
} from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Dispatcher } from "undici";
import { directEgressDispatcher } from "../../account-pool/egressDispatcher.js";
import { loadPemMaterial, normalizePemText } from "../../config.js";
import type { CreateQrInput, CreateQrResult } from "../hupijiao/client.js";

export { loadPemMaterial, normalizePemText };

const DEFAULT_WECHAT_PAY_ENDPOINT = "https://api.mch.weixin.qq.com";
const DEFAULT_MAX_CLOCK_SKEW_SEC = 300;
/** Conservative upper bound for a single CNY payment in cents (¥1,000,000 = 1e8 fen, well inside MAX_SAFE_INTEGER). */
const MAX_SINGLE_ORDER_CENTS = 100_000_000n;

export interface WeChatPayV3Config {
  mchId: string;
  appId: string;
  serialNo: string;
  notifyUrl: string;
  apiV3Key: string;
  privateKeyPem: string;
  publicKeyId?: string | null;
  publicKeyPem: string;
  endpoint?: string;
  nodeEnv?: string;
  nowSec?: () => number;
  maxClockSkewSec?: number;
  fetchImpl?: typeof fetch;
}

export interface CreateWechatNativeQrInput extends CreateQrInput {
  /** Aligns WeChat `time_expire` (RFC3339) with local `order.expires_at`. */
  expiresAt?: Date;
}

export interface WechatQueryOrderResult {
  status: "pending" | "paid" | "closed" | "not_found" | "unknown";
  providerOrder: string | null;
  amountCents: bigint | null;
  paidAt: Date | null;
  tradeState: string | null;
  signatureVerified: boolean;
  mismatchReason?: string | null;
  raw: Record<string, unknown>;
}

export interface WechatCloseOrderResult {
  closed: boolean;
  raw: Record<string, unknown>;
}

export type WechatVerifyCallbackResult =
  | {
      ok: true;
      verified: true;
      eventType: "TRANSACTION.SUCCESS";
      orderNo: string;
      providerOrder: string;
      amountCents: bigint;
      mchId: string;
      appId: string;
      tradeState: "SUCCESS";
      paidAt: Date | null;
      raw: Record<string, unknown>;
      envelope: Record<string, unknown>;
    }
  | {
      ok: false;
      verified: false;
      errorCode: string;
      errorMessage: string;
      orderNo?: string;
      raw?: Record<string, unknown>;
    };

export interface WechatPayV3Client {
  readonly config: Readonly<{
    mchId: string;
    appId: string;
    notifyUrl: string;
    publicKeyId: string | null;
  }>;
  createQr(input: CreateWechatNativeQrInput): Promise<CreateQrResult>;
  queryOrder(orderNo: string): Promise<WechatQueryOrderResult>;
  closeOrder(orderNo: string): Promise<WechatCloseOrderResult>;
  verifyCallback(
    req: Pick<IncomingMessage, "headers">,
    rawBody: Buffer,
  ): WechatVerifyCallbackResult;
}

export class WechatPayV3Error extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly raw?: unknown;

  constructor(code: string, message: string, raw?: unknown, httpStatus?: number) {
    super(message);
    this.name = "WechatPayV3Error";
    this.code = code;
    this.raw = raw;
    this.httpStatus = httpStatus;
  }
}

export function formatWeChatRfc3339(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseOptionalIsoDate(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

function readHeaderString(headers: IncomingMessage["headers"], name: string): string {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0].trim();
  return "";
}

export function buildWeChatPayV3Authorization(params: {
  method: string;
  pathWithQuery: string;
  timestamp: string;
  nonceStr: string;
  body: string;
  mchId: string;
  serialNo: string;
  privateKeyPem: string;
}): string {
  const message = `${params.method.toUpperCase()}\n${params.pathWithQuery}\n${params.timestamp}\n${params.nonceStr}\n${params.body}\n`;
  const signature = createSign("RSA-SHA256")
    .update(message, "utf8")
    .sign(params.privateKeyPem, "base64");
  return (
    `WECHATPAY2-SHA256-RSA2048 ` +
    `mchid="${params.mchId}",` +
    `nonce_str="${params.nonceStr}",` +
    `signature="${signature}",` +
    `timestamp="${params.timestamp}",` +
    `serial_no="${params.serialNo}"`
  );
}

export function verifyWeChatPayV3Signature(params: {
  timestamp: string;
  nonce: string;
  body: Buffer | string;
  signatureBase64: string;
  publicKeyPem: string;
}): boolean {
  if (
    !params.timestamp ||
    !params.nonce ||
    !params.signatureBase64 ||
    !params.publicKeyPem
  ) {
    return false;
  }
  try {
    const rawBodyBuf = Buffer.isBuffer(params.body)
      ? params.body
      : Buffer.from(params.body, "utf8");
    const messageBuf = Buffer.concat([
      Buffer.from(`${params.timestamp}\n${params.nonce}\n`, "utf8"),
      rawBodyBuf,
      Buffer.from("\n", "utf8"),
    ]);
    return createVerify("RSA-SHA256")
      .update(messageBuf)
      .verify(params.publicKeyPem, params.signatureBase64, "base64");
  } catch {
    /* invalid key or signature encoding -> fail closed */
    return false;
  }
}

export function decryptWeChatPayV3Resource(params: {
  apiV3Key: string;
  associatedData: string;
  nonce: string;
  ciphertext: string;
}): string {
  const key = Buffer.from(params.apiV3Key, "utf8");
  if (key.length !== 32) {
    throw new Error("WeChat APIv3 key must be 32 bytes");
  }
  const cipherBuf = Buffer.from(params.ciphertext, "base64");
  if (cipherBuf.length <= 16) {
    throw new Error("WeChat AEAD ciphertext too short");
  }
  const authTag = cipherBuf.subarray(cipherBuf.length - 16);
  const encrypted = cipherBuf.subarray(0, cipherBuf.length - 16);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(params.nonce, "utf8"),
  );
  decipher.setAuthTag(authTag);
  if (params.associatedData) {
    decipher.setAAD(Buffer.from(params.associatedData, "utf8"));
  }
  const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return plain.toString("utf8");
}

export function verifyWeChatPayV3SignedHeaders(params: {
  timestamp: string;
  nonce: string;
  signature: string;
  serial: string;
  body?: Buffer | string;
  /** @deprecated pass `body` (Buffer preferred) */
  bodyText?: string;
  publicKeyPem: string;
  publicKeyId?: string | null;
  nowSec: number;
  maxClockSkewSec: number;
}): { ok: true } | { ok: false; code: string; message: string } {
  if (!params.timestamp || !params.nonce || !params.signature) {
    return { ok: false, code: "MISSING_SIGNATURE_HEADERS", message: "缺少微信支付签名头" };
  }
  if (params.publicKeyId) {
    if (!params.serial || params.serial !== params.publicKeyId) {
      return {
        ok: false,
        code: "SERIAL_MISMATCH",
        message: "微信支付平台证书/公钥序列号缺失或不匹配",
      };
    }
  } else if (!params.serial) {
    return {
      ok: false,
      code: "SERIAL_MISMATCH",
      message: "缺少微信支付平台证书/公钥序列号头 Wechatpay-Serial",
    };
  }
  if (!/^\d+$/.test(params.timestamp)) {
    return { ok: false, code: "TIMESTAMP_EXPIRED", message: "微信支付签名时间戳格式非法" };
  }
  const tsNum = Number(params.timestamp);
  if (!Number.isSafeInteger(tsNum) || Math.abs(params.nowSec - tsNum) > params.maxClockSkewSec) {
    return { ok: false, code: "TIMESTAMP_EXPIRED", message: "微信支付签名时间戳超出允许窗口" };
  }
  const rawBody = params.body !== undefined ? params.body : (params.bodyText ?? "");
  const sigOk = verifyWeChatPayV3Signature({
    timestamp: params.timestamp,
    nonce: params.nonce,
    body: rawBody,
    signatureBase64: params.signature,
    publicKeyPem: params.publicKeyPem,
  });
  if (!sigOk) {
    return { ok: false, code: "SIGNATURE_INVALID", message: "微信支付 RSA-SHA256 签名校验失败" };
  }
  return { ok: true };
}

/**
 * WeChat Pay V3 查单回执全交易要素强绑定解析（主计费与 Site-Pay 共享单一权威）：
 * - HTTP 404：仅当通过验签且返回体业务码明确为 `ORDERNOTEXIST`（或 `ORDER_NOT_EXIST`）时
 *   返回 `status: "not_found"`；任何普通/无签名 404 一律归 `unknown`，绝不视为 `closed`。
 * - HTTP 2xx：强制要求响应已通过验签，且 `out_trade_no === expectedOrderNo`、
 *   `mchid === expectedMchId`、`appid === expectedAppId` 全部存在并精确相等；
 *   任一缺失或不匹配一律返回 `{ status: "unknown", mismatchReason }`。
 * - `trade_state === "SUCCESS"`：额外强制要求 `amount.currency === "CNY"`、
 *   `amount.total` 为正安全整数、`transaction_id` 非空，否则一律返回 `unknown`。
 */
export const WECHAT_ORDER_NOT_EXIST_CODES: ReadonlySet<string> = new Set([
  "ORDERNOTEXIST",
  "ORDER_NOT_EXIST",
]);

export function parseStrictWeChatQueryOrderResponse(params: {
  status: number;
  json: Record<string, unknown>;
  signatureVerified: boolean;
  expectedOrderNo: string;
  expectedMchId: string;
  expectedAppId: string;
}): WechatQueryOrderResult {
  const { status, json, signatureVerified, expectedOrderNo, expectedMchId, expectedAppId } = params;
  const code = typeof json.code === "string" ? json.code.trim() : "";

  if (status === 404) {
    if (signatureVerified && WECHAT_ORDER_NOT_EXIST_CODES.has(code)) {
      return {
        status: "not_found",
        providerOrder: null,
        amountCents: null,
        paidAt: null,
        tradeState: code,
        signatureVerified: true,
        mismatchReason: null,
        raw: json,
      };
    }
    return {
      status: "unknown",
      providerOrder: null,
      amountCents: null,
      paidAt: null,
      tradeState: code || null,
      signatureVerified,
      mismatchReason: !signatureVerified
        ? "unverified_404"
        : `unexpected_404_code:${code || "empty"}`,
      raw: json,
    };
  }

  if (status < 200 || status >= 300 || !signatureVerified) {
    return {
      status: "unknown",
      providerOrder: null,
      amountCents: null,
      paidAt: null,
      tradeState: null,
      signatureVerified,
      mismatchReason: !signatureVerified ? "unverified_response" : `http_${status}`,
      raw: json,
    };
  }

  const respMchId = typeof json.mchid === "string" ? json.mchid.trim() : "";
  const respAppId = typeof json.appid === "string" ? json.appid.trim() : "";
  const respOrderNo = typeof json.out_trade_no === "string" ? json.out_trade_no.trim() : "";
  const tradeState = typeof json.trade_state === "string" ? json.trade_state.trim() : null;

  if (respMchId !== expectedMchId) {
    return {
      status: "unknown",
      providerOrder: null,
      amountCents: null,
      paidAt: null,
      tradeState,
      signatureVerified,
      mismatchReason: respMchId ? `mchid_mismatch:${respMchId}` : "missing_mchid",
      raw: json,
    };
  }
  if (respAppId !== expectedAppId) {
    return {
      status: "unknown",
      providerOrder: null,
      amountCents: null,
      paidAt: null,
      tradeState,
      signatureVerified,
      mismatchReason: respAppId ? `appid_mismatch:${respAppId}` : "missing_appid",
      raw: json,
    };
  }
  if (respOrderNo !== expectedOrderNo) {
    return {
      status: "unknown",
      providerOrder: null,
      amountCents: null,
      paidAt: null,
      tradeState,
      signatureVerified,
      mismatchReason: respOrderNo ? `out_trade_no_mismatch:${respOrderNo}` : "missing_out_trade_no",
      raw: json,
    };
  }

  const providerOrder =
    typeof json.transaction_id === "string" && json.transaction_id.trim().length > 0
      ? json.transaction_id.trim()
      : null;
  const amountObj =
    json.amount && typeof json.amount === "object"
      ? (json.amount as Record<string, unknown>)
      : undefined;
  const totalRaw = amountObj?.total;
  const currencyRaw = amountObj?.currency;
  const amountCents =
    typeof totalRaw === "number" && Number.isSafeInteger(totalRaw) && totalRaw > 0
      ? BigInt(totalRaw)
      : null;
  const paidAt = parseOptionalIsoDate(json.success_time);

  if (tradeState === "SUCCESS") {
    if (currencyRaw !== "CNY") {
      return {
        status: "unknown",
        providerOrder: null,
        amountCents: null,
        paidAt: null,
        tradeState,
        signatureVerified,
        mismatchReason:
          currencyRaw === undefined ? "missing_currency" : `invalid_currency:${String(currencyRaw)}`,
        raw: json,
      };
    }
    if (amountCents === null) {
      return {
        status: "unknown",
        providerOrder: null,
        amountCents: null,
        paidAt: null,
        tradeState,
        signatureVerified,
        mismatchReason: "invalid_amount_total",
        raw: json,
      };
    }
    if (!providerOrder) {
      return {
        status: "unknown",
        providerOrder: null,
        amountCents: null,
        paidAt: null,
        tradeState,
        signatureVerified,
        mismatchReason: "missing_transaction_id",
        raw: json,
      };
    }
    return {
      status: "paid",
      providerOrder,
      amountCents,
      paidAt,
      tradeState,
      signatureVerified: true,
      mismatchReason: null,
      raw: json,
    };
  }

  if (tradeState === "CLOSED" || tradeState === "REVOKED") {
    return {
      status: "closed",
      providerOrder,
      amountCents,
      paidAt: null,
      tradeState,
      signatureVerified: true,
      mismatchReason: null,
      raw: json,
    };
  }
  if (tradeState === "NOTPAY" || tradeState === "USERPAYING") {
    return {
      status: "pending",
      providerOrder,
      amountCents,
      paidAt: null,
      tradeState,
      signatureVerified: true,
      mismatchReason: null,
      raw: json,
    };
  }
  return {
    status: "unknown",
    providerOrder: null,
    amountCents: null,
    paidAt: null,
    tradeState,
    signatureVerified,
    mismatchReason: `unsupported_trade_state:${tradeState ?? "empty"}`,
    raw: json,
  };
}

export function createHttpWechatPayV3Client(cfg: WeChatPayV3Config): WechatPayV3Client {
  const mchId = cfg.mchId.trim();
  const appId = cfg.appId.trim();
  const serialNo = cfg.serialNo.trim();
  const notifyUrl = cfg.notifyUrl.trim();
  const apiV3Key = cfg.apiV3Key.trim();
  const publicKeyId = cfg.publicKeyId?.trim() || null;
  const isProd = paymentRuntime(cfg.nodeEnv).isProduction;

  if (!mchId || !appId || !serialNo || !notifyUrl) {
    throw new Error("WeChat Pay V3 config missing required mchId/appId/serialNo/notifyUrl");
  }
  if (isProd && !publicKeyId) {
    throw new Error(
      "WeChat Pay V3 publicKeyId (WECHAT_PAY_PUBLIC_KEY_ID) is required in production",
    );
  }
  if (Buffer.byteLength(apiV3Key, "utf8") !== 32) {
    throw new Error("WeChat Pay V3 apiV3Key must be exactly 32 UTF-8 bytes");
  }
  const privateKeyPem = normalizePemText(cfg.privateKeyPem, "WECHAT_PAY_PRIVATE_KEY", "private");
  const publicKeyPem = normalizePemText(cfg.publicKeyPem, "WECHAT_PAY_PUBLIC_KEY", "public");
  const endpoint = (cfg.endpoint ?? DEFAULT_WECHAT_PAY_ENDPOINT).replace(/\/+$/, "");
  if (isProd) {
    if (!notifyUrl.startsWith("https://")) {
      throw new Error("WeChat Pay V3 notifyUrl must use https:// in production");
    }
    if (!endpoint.startsWith("https://")) {
      throw new Error("WeChat Pay V3 endpoint must use https:// in production");
    }
  }
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const nowSec = cfg.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const maxClockSkewSec = cfg.maxClockSkewSec ?? DEFAULT_MAX_CLOCK_SKEW_SEC;

  async function signedRequest(
    method: "GET" | "POST",
    pathWithQuery: string,
    bodyObj?: Record<string, unknown>,
  ): Promise<{
    status: number;
    bodyText: string;
    json: Record<string, unknown>;
    signatureVerified: boolean;
  }> {
    const bodyText = bodyObj ? JSON.stringify(bodyObj) : "";
    const timestamp = String(nowSec());
    const nonceStr = randomBytes(16).toString("hex");
    const authorization = buildWeChatPayV3Authorization({
      method,
      pathWithQuery,
      timestamp,
      nonceStr,
      body: bodyText,
      mchId,
      serialNo,
      privateKeyPem,
    });

    const headers: Record<string, string> = {
      Authorization: authorization,
      Accept: "application/json",
      "User-Agent": "OpenClaude-Billing/1.0",
    };
    if (bodyObj) {
      headers["Content-Type"] = "application/json";
    }

    const resp = await fetchImpl(`${endpoint}${pathWithQuery}`, {
      method,
      headers,
      ...(bodyObj ? { body: bodyText } : {}),
      dispatcher: directEgressDispatcher(),
    } as RequestInit & { dispatcher: Dispatcher });

    const respBuf = Buffer.from(await resp.arrayBuffer());
    const hasSigHeader = Boolean((resp.headers.get("wechatpay-signature") ?? "").trim());
    let signatureVerified = false;

    if (resp.ok) {
      const shouldVerify = resp.status !== 204 || hasSigHeader;
      if (shouldVerify) {
        const check = verifyWeChatPayV3SignedHeaders({
          timestamp: (resp.headers.get("wechatpay-timestamp") ?? "").trim(),
          nonce: (resp.headers.get("wechatpay-nonce") ?? "").trim(),
          signature: (resp.headers.get("wechatpay-signature") ?? "").trim(),
          serial: (resp.headers.get("wechatpay-serial") ?? "").trim(),
          body: respBuf,
          publicKeyPem,
          publicKeyId,
          nowSec: nowSec(),
          maxClockSkewSec,
        });
        if (!check.ok) {
          throw new WechatPayV3Error(
            `WECHAT_PAY_RESPONSE_${check.code}`,
            `微信支付响应验签失败：${check.message}`,
            undefined,
            502,
          );
        }
        signatureVerified = true;
      }
    } else if (hasSigHeader) {
      const check = verifyWeChatPayV3SignedHeaders({
        timestamp: (resp.headers.get("wechatpay-timestamp") ?? "").trim(),
        nonce: (resp.headers.get("wechatpay-nonce") ?? "").trim(),
        signature: (resp.headers.get("wechatpay-signature") ?? "").trim(),
        serial: (resp.headers.get("wechatpay-serial") ?? "").trim(),
        body: respBuf,
        publicKeyPem,
        publicKeyId,
        nowSec: nowSec(),
        maxClockSkewSec,
      });
      signatureVerified = check.ok;
    }

    const respText = respBuf.toString("utf8");
    let json: Record<string, unknown> = {};
    if (respText.trim()) {
      try {
        json = JSON.parse(respText) as Record<string, unknown>;
      } catch {
        /* non-JSON body handled by caller */
      }
    }

    return { status: resp.status, bodyText: respText, json, signatureVerified };
  }

  const queryOrderImpl = async (orderNo: string): Promise<WechatQueryOrderResult> => {
    const pathWithQuery =
      `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}` +
      `?mchid=${encodeURIComponent(mchId)}`;
    let status: number;
    let json: Record<string, unknown>;
    let signatureVerified: boolean;
    try {
      const res = await signedRequest("GET", pathWithQuery);
      status = res.status;
      json = res.json;
      signatureVerified = res.signatureVerified;
    } catch {
      return {
        status: "unknown",
        providerOrder: null,
        amountCents: null,
        paidAt: null,
        tradeState: null,
        signatureVerified: false,
        mismatchReason: "transport_or_signature_error",
        raw: {},
      };
    }

    return parseStrictWeChatQueryOrderResponse({
      status,
      json,
      signatureVerified,
      expectedOrderNo: orderNo,
      expectedMchId: mchId,
      expectedAppId: appId,
    });
  };

  return {
    config: Object.freeze({ mchId, appId, notifyUrl, publicKeyId }),

    async createQr(input: CreateWechatNativeQrInput): Promise<CreateQrResult> {
      if (input.amountCents <= 0n || input.amountCents > MAX_SINGLE_ORDER_CENTS) {
        throw new WechatPayV3Error(
          "WECHAT_PAY_INVALID_AMOUNT",
          "订单金额超出微信支付单笔安全范围",
        );
      }
      const payload: Record<string, unknown> = {
        appid: appId,
        mchid: mchId,
        description: input.title.slice(0, 127),
        out_trade_no: input.orderNo,
        notify_url: notifyUrl,
        amount: {
          total: Number(input.amountCents),
          currency: "CNY",
        },
      };
      if (input.expiresAt) {
        payload.time_expire = formatWeChatRfc3339(input.expiresAt);
      }
      if (input.attach) {
        payload.attach = input.attach.slice(0, 128);
      }

      const { status, json } = await signedRequest(
        "POST",
        "/v3/pay/transactions/native",
        payload,
      );
      if (status < 200 || status >= 300) {
        const upstreamCode = typeof json.code === "string" ? json.code : `HTTP_${status}`;
        const upstreamMsg =
          typeof json.message === "string" ? json.message : `WeChat Pay HTTP ${status}`;
        throw new WechatPayV3Error(
          `WECHAT_PAY_${upstreamCode}`,
          `微信支付下单失败：${upstreamMsg}`,
          json,
          status,
        );
      }

      const codeUrl = typeof json.code_url === "string" ? json.code_url.trim() : "";
      if (!codeUrl.startsWith("weixin://")) {
        throw new WechatPayV3Error(
          "WECHAT_PAY_INVALID_CODE_URL",
          "微信支付返回的 code_url 格式不合法",
          json,
          502,
        );
      }
      return {
        qrcodeUrl: codeUrl,
        mobileUrl: null,
        providerOrder: null,
        raw: json,
      };
    },

    queryOrder: queryOrderImpl,

    async closeOrder(orderNo: string): Promise<WechatCloseOrderResult> {
      const pathWithQuery = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}/close`;
      try {
        const { status, json, signatureVerified } = await signedRequest("POST", pathWithQuery, {
          mchid: mchId,
        });
        // 仅当 2xx/204 自带有效验签才直接确认已关闭
        if (status >= 200 && status < 300 && signatureVerified) {
          return { closed: true, raw: json };
        }
        // 无签名 204 或 HTTP 404 或 ORDER_CLOSED/ORDER_NOT_EXIST/ORDERNOTEXIST：
        // 绝不直接信任，必须通过已验签查单复核并确认绑定本单为 closed 或官方 not_found！
        const code = typeof json.code === "string" ? json.code.trim() : "";
        const shouldRequery =
          status === 204 ||
          status === 404 ||
          code === "ORDER_CLOSED" ||
          WECHAT_ORDER_NOT_EXIST_CODES.has(code);
        if (shouldRequery) {
          const verify = await queryOrderImpl(orderNo);
          if (verify.signatureVerified && (verify.status === "closed" || verify.status === "not_found")) {
            return { closed: true, raw: { closeResponse: json, verifyQuery: verify.raw } };
          }
          return { closed: false, raw: { closeResponse: json, verifyQuery: verify.raw } };
        }
        return { closed: false, raw: json };
      } catch {
        return { closed: false, raw: {} };
      }
    },

    verifyCallback(
      req: Pick<IncomingMessage, "headers">,
      rawBody: Buffer,
    ): WechatVerifyCallbackResult {
      const sigCheck = verifyWeChatPayV3SignedHeaders({
        timestamp: readHeaderString(req.headers, "wechatpay-timestamp"),
        nonce: readHeaderString(req.headers, "wechatpay-nonce"),
        signature: readHeaderString(req.headers, "wechatpay-signature"),
        serial: readHeaderString(req.headers, "wechatpay-serial"),
        body: rawBody,
        publicKeyPem,
        publicKeyId,
        nowSec: nowSec(),
        maxClockSkewSec,
      });
      if (!sigCheck.ok) {
        return {
          ok: false,
          verified: false,
          errorCode: sigCheck.code,
          errorMessage: sigCheck.message,
        };
      }

      const bodyText = rawBody.toString("utf8");
      let envelope: Record<string, unknown>;
      try {
        envelope = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          verified: false,
          errorCode: "INVALID_JSON",
          errorMessage: "微信支付回调内容不是合法 JSON",
        };
      }

      if (envelope.event_type !== "TRANSACTION.SUCCESS") {
        return {
          ok: false,
          verified: false,
          errorCode: "UNSUPPORTED_EVENT_TYPE",
          errorMessage: `不支持的微信回调事件类型: ${String(envelope.event_type ?? "")}`,
        };
      }

      const resource = envelope.resource as Record<string, unknown> | undefined;
      if (
        !resource ||
        resource.algorithm !== "AEAD_AES_256_GCM" ||
        typeof resource.ciphertext !== "string" ||
        typeof resource.nonce !== "string"
      ) {
        return {
          ok: false,
          verified: false,
          errorCode: "INVALID_RESOURCE",
          errorMessage: "微信支付回调加密资源字段不合法",
        };
      }

      let plainText: string;
      try {
        plainText = decryptWeChatPayV3Resource({
          apiV3Key,
          associatedData:
            typeof resource.associated_data === "string" ? resource.associated_data : "",
          nonce: resource.nonce,
          ciphertext: resource.ciphertext,
        });
      } catch {
        return {
          ok: false,
          verified: false,
          errorCode: "DECRYPT_FAILED",
          errorMessage: "微信支付回调密文解密失败",
        };
      }

      let decrypted: Record<string, unknown>;
      try {
        decrypted = JSON.parse(plainText) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          verified: false,
          errorCode: "DECRYPTED_INVALID_JSON",
          errorMessage: "微信支付回调明文不是合法 JSON",
        };
      }

      const cbMchId = typeof decrypted.mchid === "string" ? decrypted.mchid.trim() : "";
      if (cbMchId !== mchId) {
        return {
          ok: false,
          verified: false,
          errorCode: "MCHID_MISMATCH",
          errorMessage: "微信支付回调商户号不匹配",
          raw: decrypted,
        };
      }

      const cbAppId = typeof decrypted.appid === "string" ? decrypted.appid.trim() : "";
      if (cbAppId !== appId) {
        return {
          ok: false,
          verified: false,
          errorCode: "APPID_MISMATCH",
          errorMessage: "微信支付回调应用 ID 不匹配",
          raw: decrypted,
        };
      }

      const orderNo =
        typeof decrypted.out_trade_no === "string" ? decrypted.out_trade_no.trim() : "";
      if (!orderNo) {
        return {
          ok: false,
          verified: false,
          errorCode: "MISSING_ORDER_NO",
          errorMessage: "微信支付回调缺少商户订单号 out_trade_no",
          raw: decrypted,
        };
      }

      if (decrypted.trade_state !== "SUCCESS") {
        return {
          ok: false,
          verified: false,
          errorCode: "TRADE_STATE_NOT_SUCCESS",
          errorMessage: `微信支付回调交易状态非 SUCCESS: ${String(decrypted.trade_state ?? "")}`,
          orderNo,
          raw: decrypted,
        };
      }

      const providerOrder =
        typeof decrypted.transaction_id === "string" ? decrypted.transaction_id.trim() : "";
      if (!providerOrder) {
        return {
          ok: false,
          verified: false,
          errorCode: "MISSING_PROVIDER_ORDER",
          errorMessage: "微信支付成功回调缺少渠道交易流水号 transaction_id",
          orderNo,
          raw: decrypted,
        };
      }

      const amountObj = decrypted.amount as Record<string, unknown> | undefined;
      if (amountObj?.currency !== "CNY") {
        return {
          ok: false,
          verified: false,
          errorCode: "INVALID_CURRENCY",
          errorMessage: "微信支付回调币种非 CNY",
          orderNo,
          raw: decrypted,
        };
      }
      const totalRaw = amountObj?.total;
      if (typeof totalRaw !== "number" || !Number.isSafeInteger(totalRaw) || totalRaw <= 0) {
        return {
          ok: false,
          verified: false,
          errorCode: "INVALID_AMOUNT",
          errorMessage: "微信支付回调金额字段不合法",
          orderNo,
          raw: decrypted,
        };
      }

      return {
        ok: true,
        verified: true,
        eventType: "TRANSACTION.SUCCESS",
        orderNo,
        providerOrder,
        amountCents: BigInt(totalRaw),
        mchId: cbMchId,
        appId: cbAppId,
        tradeState: "SUCCESS",
        paidAt: parseOptionalIsoDate(decrypted.success_time),
        raw: decrypted,
        envelope,
      };
    },
  };
}
