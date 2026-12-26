/**
 * Main platform billing multi-channel payment gateway (`wechat_v3` primary, `hupijiao` fallback).
 *
 * Routing policy:
 * - Explicit `PAYMENT_PROVIDER`: fail-fast with Error if target provider is not fully configured
 *   (NEVER silently fall back to the other provider).
 * - Unset `PAYMENT_PROVIDER`: prefer `wechat_v3` when fully configured, otherwise fall back to
 *   `hupijiao`, otherwise unconfigured (`activeProvider: null`).
 * - Both `wechatPay` and `hupijiao` clients are instantiated whenever their credentials are
 *   present so callbacks and reconciliation for historical orders continue uninterrupted across
 *   channel switches.
 */

import { paymentRuntime } from "../configRegistry/paymentRuntime.js";
import { loadPemMaterial, validatePaymentCallbackAndEndpointUrls } from "../config.js";
import {
  createHttpHupijiaoClient,
  type CreateQrResult,
  type HupijiaoClient,
  type HupijiaoConfig,
  HupijiaoError,
} from "./hupijiao/client.js";
import {
  createHttpWechatPayV3Client,
  type WechatPayV3Client,
  WechatPayV3Error,
} from "./wechat/client.js";

export const PAYMENT_PROVIDERS = ["wechat_v3", "hupijiao"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export interface CreateCheckoutQrInput {
  orderNo: string;
  amountCents: bigint;
  title: string;
  attach?: string;
  expiresAt?: Date;
  /** Optional explicit override; defaults to `gateway.activeProvider`. */
  provider?: PaymentProvider;
}

export interface CreateCheckoutQrResult extends CreateQrResult {
  provider: PaymentProvider;
}

export interface PaymentGateway {
  readonly activeProvider: PaymentProvider | null;
  readonly ready: boolean;
  readonly wechatPay?: WechatPayV3Client;
  readonly hupijiao?: HupijiaoClient;
  readonly hupijiaoConfig?: Pick<HupijiaoConfig, "appId" | "appSecret">;
  createCheckoutQr(input: CreateCheckoutQrInput): Promise<CreateCheckoutQrResult>;
}

export interface PaymentGatewayConfigInput {
  NODE_ENV?: string;
  PAYMENT_PROVIDER?: PaymentProvider;
  PUBLIC_BASE_URL?: string;
  WECHAT_PAY_MCH_ID?: string;
  WECHAT_PAY_APP_ID?: string;
  WECHAT_PAY_SERIAL_NO?: string;
  WECHAT_PAY_API_V3_KEY?: string;
  WECHAT_PAY_PRIVATE_KEY_PEM?: string;
  WECHAT_PAY_PRIVATE_KEY_PATH?: string;
  WECHAT_PAY_PUBLIC_KEY_ID?: string;
  WECHAT_PAY_PUBLIC_KEY_PEM?: string;
  WECHAT_PAY_PUBLIC_KEY_PATH?: string;
  WECHAT_PAY_NOTIFY_URL?: string;
  WECHAT_PAY_ENDPOINT?: string;
  HUPIJIAO_APP_ID?: string;
  HUPIJIAO_APP_SECRET?: string;
  HUPIJIAO_CALLBACK_URL?: string;
  HUPIJIAO_RETURN_URL?: string;
  HUPIJIAO_ENDPOINT?: string;
}

export interface CreatePaymentGatewayOptions {
  fetchImpl?: typeof fetch;
  nowSec?: () => number;
  maxClockSkewSec?: number;
}

export function isPaymentUpstreamError(err: unknown): err is HupijiaoError | WechatPayV3Error {
  return err instanceof HupijiaoError || err instanceof WechatPayV3Error;
}

export function createPaymentGateway(parts: {
  activeProvider: PaymentProvider | null;
  wechatPay?: WechatPayV3Client;
  hupijiao?: HupijiaoClient;
  hupijiaoConfig?: Pick<HupijiaoConfig, "appId" | "appSecret">;
}): PaymentGateway {
  const { activeProvider, wechatPay, hupijiao, hupijiaoConfig } = parts;
  return {
    activeProvider,
    ready: activeProvider !== null,
    wechatPay,
    hupijiao,
    hupijiaoConfig,
    async createCheckoutQr(input: CreateCheckoutQrInput): Promise<CreateCheckoutQrResult> {
      const target = input.provider ?? activeProvider;
      if (!target) {
        throw new Error("Payment gateway is not configured");
      }
      if (target === "wechat_v3") {
        if (!wechatPay) {
          throw new Error("WeChat Pay V3 client is not configured");
        }
        const res = await wechatPay.createQr({
          orderNo: input.orderNo,
          amountCents: input.amountCents,
          title: input.title,
          attach: input.attach,
          expiresAt: input.expiresAt,
        });
        return { ...res, provider: "wechat_v3" };
      }
      if (!hupijiao) {
        throw new Error("Hupijiao client is not configured");
      }
      const res = await hupijiao.createQr({
        orderNo: input.orderNo,
        amountCents: input.amountCents,
        title: input.title,
        attach: input.attach,
      });
      return { ...res, provider: "hupijiao" };
    },
  };
}

export function createPaymentGatewayFromConfig(
  cfg: PaymentGatewayConfigInput,
  opts: CreatePaymentGatewayOptions = {},
): PaymentGateway {
  const baseUrl = (cfg.PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const requested = cfg.PAYMENT_PROVIDER;
  const { nodeEnv, isProduction: isProd } = paymentRuntime(cfg.NODE_ENV);

  if (requested !== undefined && requested !== "wechat_v3" && requested !== "hupijiao") {
    throw new Error(`Unsupported PAYMENT_PROVIDER="${String(requested)}"`);
  }

  const wechatNotifyUrl =
    cfg.WECHAT_PAY_NOTIFY_URL?.trim() ||
    (baseUrl ? `${baseUrl}/api/payment/wechat/callback` : "");

  const urlIssues = validatePaymentCallbackAndEndpointUrls({
    isProduction: isProd,
    WECHAT_PAY_NOTIFY_URL: cfg.WECHAT_PAY_NOTIFY_URL?.trim() || (wechatNotifyUrl || undefined),
    WECHAT_PAY_ENDPOINT: cfg.WECHAT_PAY_ENDPOINT,
    HUPIJIAO_CALLBACK_URL: cfg.HUPIJIAO_CALLBACK_URL,
  });
  if (urlIssues.length > 0) {
    throw new Error(
      `Invalid payment gateway URL configuration: ${urlIssues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
    );
  }

  let wechatPay: WechatPayV3Client | undefined;
  const privateKeyPem = loadPemMaterial({
    pem: cfg.WECHAT_PAY_PRIVATE_KEY_PEM,
    path: cfg.WECHAT_PAY_PRIVATE_KEY_PATH,
    label: "WECHAT_PAY_PRIVATE_KEY",
    kind: "private",
  });
  const publicKeyPem = loadPemMaterial({
    pem: cfg.WECHAT_PAY_PUBLIC_KEY_PEM,
    path: cfg.WECHAT_PAY_PUBLIC_KEY_PATH,
    label: "WECHAT_PAY_PUBLIC_KEY",
    kind: "public",
  });

  if (
    cfg.WECHAT_PAY_MCH_ID &&
    cfg.WECHAT_PAY_APP_ID &&
    cfg.WECHAT_PAY_SERIAL_NO &&
    cfg.WECHAT_PAY_API_V3_KEY &&
    privateKeyPem &&
    publicKeyPem &&
    wechatNotifyUrl
  ) {
    wechatPay = createHttpWechatPayV3Client({
      mchId: cfg.WECHAT_PAY_MCH_ID,
      appId: cfg.WECHAT_PAY_APP_ID,
      serialNo: cfg.WECHAT_PAY_SERIAL_NO,
      notifyUrl: wechatNotifyUrl,
      apiV3Key: cfg.WECHAT_PAY_API_V3_KEY,
      privateKeyPem,
      publicKeyId: cfg.WECHAT_PAY_PUBLIC_KEY_ID ?? null,
      publicKeyPem,
      endpoint: cfg.WECHAT_PAY_ENDPOINT,
      nodeEnv,
      fetchImpl: opts.fetchImpl,
      nowSec: opts.nowSec,
      maxClockSkewSec: opts.maxClockSkewSec,
    });
  }

  let hupijiao: HupijiaoClient | undefined;
  let hupijiaoConfig: Pick<HupijiaoConfig, "appId" | "appSecret"> | undefined;
  if (cfg.HUPIJIAO_APP_ID && cfg.HUPIJIAO_APP_SECRET && cfg.HUPIJIAO_CALLBACK_URL) {
    const fullCfg: HupijiaoConfig = {
      appId: cfg.HUPIJIAO_APP_ID,
      appSecret: cfg.HUPIJIAO_APP_SECRET,
      notifyUrl: cfg.HUPIJIAO_CALLBACK_URL,
      returnUrl: cfg.HUPIJIAO_RETURN_URL,
      endpoint: cfg.HUPIJIAO_ENDPOINT,
    };
    hupijiao = createHttpHupijiaoClient(fullCfg, opts.fetchImpl);
    hupijiaoConfig = { appId: fullCfg.appId, appSecret: fullCfg.appSecret };
  }

  let activeProvider: PaymentProvider | null = null;
  if (requested === "wechat_v3") {
    if (!wechatPay) {
      const missing: string[] = [];
      if (!cfg.WECHAT_PAY_MCH_ID) missing.push("WECHAT_PAY_MCH_ID");
      if (!cfg.WECHAT_PAY_APP_ID) missing.push("WECHAT_PAY_APP_ID");
      if (!cfg.WECHAT_PAY_SERIAL_NO) missing.push("WECHAT_PAY_SERIAL_NO");
      if (!cfg.WECHAT_PAY_API_V3_KEY) missing.push("WECHAT_PAY_API_V3_KEY");
      if (!privateKeyPem) missing.push("WECHAT_PAY_PRIVATE_KEY_PEM|PATH");
      if (!publicKeyPem) missing.push("WECHAT_PAY_PUBLIC_KEY_PEM|PATH");
      if (!wechatNotifyUrl) missing.push("WECHAT_PAY_NOTIFY_URL (or COMMERCIAL_BASE_URL)");
      throw new Error(
        `PAYMENT_PROVIDER=wechat_v3 is explicitly configured, but WeChat Pay V3 is incomplete (missing: ${missing.join(", ")})`,
      );
    }
    activeProvider = "wechat_v3";
  } else if (requested === "hupijiao") {
    if (!hupijiao) {
      const missing: string[] = [];
      if (!cfg.HUPIJIAO_APP_ID) missing.push("HUPIJIAO_APP_ID");
      if (!cfg.HUPIJIAO_APP_SECRET) missing.push("HUPIJIAO_APP_SECRET");
      if (!cfg.HUPIJIAO_CALLBACK_URL) missing.push("HUPIJIAO_CALLBACK_URL");
      throw new Error(
        `PAYMENT_PROVIDER=hupijiao is explicitly configured, but Hupijiao is incomplete (missing: ${missing.join(", ")})`,
      );
    }
    activeProvider = "hupijiao";
  } else {
    activeProvider = wechatPay ? "wechat_v3" : hupijiao ? "hupijiao" : null;
  }

  return createPaymentGateway({
    activeProvider,
    wechatPay,
    hupijiao,
    hupijiaoConfig,
  });
}

export interface PaymentGatewayDepsLike {
  paymentGateway?: PaymentGateway;
  wechatPay?: WechatPayV3Client;
  hupijiao?: HupijiaoClient;
  hupijiaoConfig?: Pick<HupijiaoConfig, "appId" | "appSecret">;
}

/**
 * Resolves a PaymentGateway from HTTP deps while preserving full backward compatibility
 * for legacy callers/tests that inject only `deps.hupijiao` / `deps.hupijiaoConfig`
 * or only `deps.wechatPay`.
 */
export function resolvePaymentGatewayFromDeps(deps: PaymentGatewayDepsLike): PaymentGateway {
  if (deps.paymentGateway) return deps.paymentGateway;
  const activeProvider: PaymentProvider | null = deps.wechatPay
    ? "wechat_v3"
    : deps.hupijiao
      ? "hupijiao"
      : null;
  return createPaymentGateway({
    activeProvider,
    wechatPay: deps.wechatPay,
    hupijiao: deps.hupijiao,
    hupijiaoConfig: deps.hupijiaoConfig,
  });
}

export function isAnyMainPaymentConfigured(deps: PaymentGatewayDepsLike): boolean {
  return Boolean(
    deps.paymentGateway?.ready ||
      deps.paymentGateway?.wechatPay ||
      deps.paymentGateway?.hupijiao ||
      deps.wechatPay ||
      deps.hupijiao ||
      deps.hupijiaoConfig,
  );
}
