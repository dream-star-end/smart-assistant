import assert from "node:assert/strict";
import {
  createCipheriv,
  createSign,
  createVerify,
  generateKeyPairSync,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import {
  ConfigError,
  loadConfig,
  loadPemMaterial,
  normalizePemText,
} from "../../config.js";
import { handleClientBootstrap } from "../../http/clientBootstrap.js";
import { handleWechatCallback } from "../../http/payment.js";
import type { CommercialHttpDeps, RequestContext } from "../../http/routes/shared.js";
import { buildBillingRoutes } from "../../http/routes/tables/billingRouteTable.js";
import {
  resolveSitePaymentProvidersFromConfig,
  WeChatPayV3Provider,
} from "../../site-pay/providers.js";
import {
  createPaymentGatewayFromConfig,
  isAnyMainPaymentConfigured,
  resolvePaymentGatewayFromDeps,
} from "../gateway.js";
import { OrderCallbackTamperedError, type OrderRow } from "../orders.js";
import { reconcileExpiredPendingWechatOrders } from "../pendingOrdersExpirer.js";
import {
  createHttpWechatPayV3Client,
  verifyWeChatPayV3Signature,
  WechatPayV3Error,
} from "../wechat/client.js";

const merchantKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const platformKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const altPlatformKeys = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const API_V3_KEY = "0123456789abcdef0123456789abcdef";
const FIXED_NOW_SEC = 1_765_280_000;
const BASE_VALID_ENV = {
  DATABASE_URL: "postgres://user:pass@localhost:5432/test",
  REDIS_URL: "redis://localhost:6379/0",
};

function signPlatformBody(
  bodyText: string,
  opts?: {
    timestamp?: string;
    nonce?: string;
    serial?: string | null;
    privateKeyPem?: string;
    signatureOverride?: string;
  },
): Record<string, string> {
  const ts = opts?.timestamp ?? String(FIXED_NOW_SEC);
  const nonce = opts?.nonce ?? "wx-nonce-1234567890";
  const sig =
    opts?.signatureOverride ??
    createSign("RSA-SHA256")
      .update(`${ts}\n${nonce}\n${bodyText}\n`, "utf8")
      .sign(opts?.privateKeyPem ?? platformKeys.privateKey, "base64");
  const headers: Record<string, string> = {
    "wechatpay-timestamp": ts,
    "wechatpay-nonce": nonce,
    "wechatpay-signature": sig,
  };
  if (opts?.serial !== null) {
    headers["wechatpay-serial"] = opts?.serial ?? "PUB_KEY_ID_MAIN";
  }
  return headers;
}

function makeSignedResponse(
  bodyObj: Record<string, unknown> | null,
  opts?: {
    status?: number;
    timestamp?: string;
    nonce?: string;
    serial?: string | null;
    signatureOverride?: string;
    unsigned?: boolean;
  },
): Response {
  const status = opts?.status ?? 200;
  if (opts?.unsigned) {
    if (status === 204 && bodyObj === null) {
      return new Response(null, { status: 204 });
    }
    const bodyText = bodyObj === null ? "" : JSON.stringify(bodyObj);
    return new Response(bodyText, {
      status,
      headers: { "content-type": "application/json" },
    });
  }
  const bodyText = bodyObj === null ? "" : JSON.stringify(bodyObj);
  const signedHeaders = signPlatformBody(bodyText, {
    timestamp: opts?.timestamp,
    nonce: opts?.nonce,
    serial: opts?.serial,
    signatureOverride: opts?.signatureOverride,
  });
  if (status === 204 && bodyObj === null) {
    return new Response(null, { status: 204, headers: signedHeaders });
  }
  return new Response(bodyText, {
    status,
    headers: {
      "content-type": "application/json",
      ...signedHeaders,
    },
  });
}

function encryptWeChatCallbackResource(
  plaintextObj: Record<string, unknown>,
  opts?: { apiV3Key?: string; nonce?: string; associatedData?: string },
): {
  algorithm: "AEAD_AES_256_GCM";
  ciphertext: string;
  associated_data: string;
  nonce: string;
} {
  const key = Buffer.from(opts?.apiV3Key ?? API_V3_KEY, "utf8");
  const nonce = opts?.nonce ?? "1234567890ab";
  const associatedData = opts?.associatedData ?? "transaction";
  const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(nonce, "utf8"));
  if (associatedData) cipher.setAAD(Buffer.from(associatedData, "utf8"));
  const plain = Buffer.from(JSON.stringify(plaintextObj), "utf8");
  const enc = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return {
    algorithm: "AEAD_AES_256_GCM",
    ciphertext: enc.toString("base64"),
    associated_data: associatedData,
    nonce,
  };
}

function makeMockWechatRequest(
  bodyText: string,
  headers: Record<string, string>,
): IncomingMessage {
  const stream = Readable.from([Buffer.from(bodyText, "utf8")]) as unknown as IncomingMessage;
  stream.headers = headers;
  stream.method = "POST";
  stream.url = "/api/payment/wechat/callback";
  return stream;
}

function makeMockResponse(): {
  res: ServerResponse;
  result: () => { statusCode: number; bodyText: string; json: Record<string, unknown> };
} {
  const headers = new Map<string, string>();
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    setHeader(name: string, val: string) {
      headers.set(name.toLowerCase(), String(val));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      }
    },
  } as unknown as ServerResponse;
  return {
    res,
    result() {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      return {
        statusCode: res.statusCode,
        bodyText,
        json: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {},
      };
    },
  };
}

function makeStubCtx(): RequestContext {
  const noopLog = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => noopLog,
  };
  return {
    requestId: "req-test-1",
    clientIp: "127.0.0.1",
    authBoundIp: "127.0.0.1",
    userAgent: "test-agent",
    log: noopLog as unknown as RequestContext["log"],
  };
}

describe("config.ts WeChat Pay V3 schema & PEM loading", () => {
  test("accepts full inline PEM (with literal \\n) and *_PATH file configs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "wx-pem-test-"));
    try {
      const privPath = path.join(dir, "apiclient_key.pem");
      const pubPath = path.join(dir, "pub_key.pem");
      writeFileSync(privPath, merchantKeys.privateKey, "utf8");
      writeFileSync(pubPath, platformKeys.publicKey, "utf8");

      const inlineEscaped = merchantKeys.privateKey.replace(/\n/g, "\\n");
      const cfgInline = loadConfig({
        ...BASE_VALID_ENV,
        PAYMENT_PROVIDER: "wechat_v3",
        WECHAT_PAY_MCH_ID: "1900000109",
        WECHAT_PAY_APP_ID: "wx1111111111111111",
        WECHAT_PAY_SERIAL_NO: "SERIAL_MCH_01",
        WECHAT_PAY_API_V3_KEY: API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PEM: inlineEscaped,
        WECHAT_PAY_PUBLIC_KEY_ID: "PUB_KEY_ID_MAIN",
        WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey.replace(/\n/g, "\\n"),
        WECHAT_PAY_NOTIFY_URL: "https://pay.example.com/api/payment/wechat/callback",
      });
      assert.equal(cfgInline.PAYMENT_PROVIDER, "wechat_v3");
      assert.equal(
        normalizePemText(cfgInline.WECHAT_PAY_PRIVATE_KEY_PEM!, "WECHAT_PAY_PRIVATE_KEY"),
        `${merchantKeys.privateKey.trim()}\n`,
      );

      const cfgPath = loadConfig({
        ...BASE_VALID_ENV,
        WECHAT_PAY_MCH_ID: "1900000109",
        WECHAT_PAY_APP_ID: "wx1111111111111111",
        WECHAT_PAY_SERIAL_NO: "SERIAL_MCH_01",
        WECHAT_PAY_API_V3_KEY: API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PATH: privPath,
        WECHAT_PAY_PUBLIC_KEY_ID: "PUB_KEY_ID_MAIN",
        WECHAT_PAY_PUBLIC_KEY_PATH: pubPath,
        SITE_PAY_WECHAT_PRIVATE_KEY_PATH: privPath,
        SITE_PAY_WECHAT_PUBLIC_KEY_ID: "PUB_KEY_ID_SITE",
        SITE_PAY_WECHAT_PUBLIC_KEY_PATH: pubPath,
      });
      assert.equal(
        loadPemMaterial({
          pem: cfgPath.WECHAT_PAY_PRIVATE_KEY_PEM,
          path: cfgPath.WECHAT_PAY_PRIVATE_KEY_PATH,
          label: "WECHAT_PAY_PRIVATE_KEY",
          kind: "private",
        }),
        `${merchantKeys.privateKey.trim()}\n`,
      );
      assert.equal(
        loadPemMaterial({
          pem: cfgPath.WECHAT_PAY_PUBLIC_KEY_PEM,
          path: cfgPath.WECHAT_PAY_PUBLIC_KEY_PATH,
          label: "WECHAT_PAY_PUBLIC_KEY",
          kind: "public",
        }),
        `${platformKeys.publicKey.trim()}\n`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects partial WECHAT_PAY_* config, non-32-byte APIv3 key, invalid PEM, and relative paths", () => {
    assert.throws(
      () =>
        loadConfig({
          ...BASE_VALID_ENV,
          WECHAT_PAY_MCH_ID: "1900000109",
        }),
      ConfigError,
    );

    assert.throws(
      () =>
        loadConfig({
          ...BASE_VALID_ENV,
          WECHAT_PAY_MCH_ID: "1900000109",
          WECHAT_PAY_APP_ID: "wx1111111111111111",
          WECHAT_PAY_SERIAL_NO: "SERIAL_01",
          WECHAT_PAY_API_V3_KEY: "too-short-key",
          WECHAT_PAY_PRIVATE_KEY_PEM: merchantKeys.privateKey,
          WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey,
        }),
      ConfigError,
    );

    // Multi-byte UTF-8 key whose character count is 32 but byte length != 32 must fail
    assert.throws(
      () =>
        loadConfig({
          ...BASE_VALID_ENV,
          WECHAT_PAY_MCH_ID: "1900000109",
          WECHAT_PAY_APP_ID: "wx1111111111111111",
          WECHAT_PAY_SERIAL_NO: "SERIAL_01",
          WECHAT_PAY_API_V3_KEY: `${"a".repeat(31)}中`,
          WECHAT_PAY_PRIVATE_KEY_PEM: merchantKeys.privateKey,
          WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey,
        }),
      ConfigError,
    );

    assert.throws(
      () =>
        loadConfig({
          ...BASE_VALID_ENV,
          WECHAT_PAY_PRIVATE_KEY_PATH: "relative/key.pem",
        }),
      ConfigError,
    );

    assert.throws(
      () => loadPemMaterial({ pem: "not-a-pem-body", label: "TEST_PEM" }),
      /not valid PEM/,
    );
    assert.throws(
      () => loadPemMaterial({ path: "/tmp/../etc/passwd", label: "TEST_PEM" }),
      /absolute path/,
    );

    // P1-3: Non-RSA key (ECDSA), fake PEM body, and path-sanitized errors
    const ecKeys = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    assert.throws(
      () => loadPemMaterial({ pem: ecKeys.privateKey, label: "WECHAT_PAY_PRIVATE_KEY", kind: "private" }),
      /RSA private key/,
    );
    assert.throws(
      () => loadPemMaterial({ pem: ecKeys.publicKey, label: "WECHAT_PAY_PUBLIC_KEY", kind: "public" }),
      /RSA public key/,
    );
    assert.throws(
      () =>
        loadPemMaterial({
          pem: "-----BEGIN PUBLIC KEY-----\nnot-real-der\n-----END PUBLIC KEY-----",
          label: "WECHAT_PAY_PUBLIC_KEY",
          kind: "public",
        }),
      /not a valid RSA public key/,
    );
    assert.throws(
      () =>
        loadPemMaterial({
          pem: merchantKeys.privateKey,
          label: "WECHAT_PAY_PUBLIC_KEY",
          kind: "public",
        }),
      /not a private key/,
    );

    const secretDir = mkdtempSync(path.join(tmpdir(), "wx-secret-path-leak-check-"));
    try {
      const missingPath = path.join(secretDir, "nonexistent-apiclient_key.pem");
      assert.throws(
        () => loadPemMaterial({ path: missingPath, label: "WECHAT_PAY_PRIVATE_KEY", kind: "private" }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /WECHAT_PAY_PRIVATE_KEY/);
          assert.equal(err.message.includes(secretDir), false, "must not leak filesystem path");
          return true;
        },
      );
      const corruptPath = path.join(secretDir, "corrupt-key.pem");
      writeFileSync(corruptPath, "-----BEGIN PRIVATE KEY-----\nbad\n-----END PRIVATE KEY-----\n", "utf8");
      assert.throws(
        () => loadPemMaterial({ path: corruptPath, label: "WECHAT_PAY_PRIVATE_KEY", kind: "private" }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /WECHAT_PAY_PRIVATE_KEY/);
          assert.equal(err.message.includes(secretDir), false, "must not leak filesystem path");
          return true;
        },
      );
    } finally {
      rmSync(secretDir, { recursive: true, force: true });
    }

    // P1-3: Missing WECHAT_PAY_PUBLIC_KEY_ID / SITE_PAY_WECHAT_PUBLIC_KEY_ID must fail config & prod client
    assert.throws(
      () =>
        loadConfig({
          ...BASE_VALID_ENV,
          NODE_ENV: "production",
          WECHAT_PAY_MCH_ID: "1900000109",
          WECHAT_PAY_APP_ID: "wx1111111111111111",
          WECHAT_PAY_SERIAL_NO: "SERIAL_01",
          WECHAT_PAY_API_V3_KEY: API_V3_KEY,
          WECHAT_PAY_PRIVATE_KEY_PEM: merchantKeys.privateKey,
          WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey,
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...BASE_VALID_ENV,
          NODE_ENV: "production",
          SITE_PAY_WECHAT_PUBLIC_KEY_PEM: platformKeys.publicKey,
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        createHttpWechatPayV3Client({
          mchId: "1900000109",
          appId: "wx1111111111111111",
          serialNo: "SERIAL_MCH_01",
          notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
          apiV3Key: API_V3_KEY,
          privateKeyPem: merchantKeys.privateKey,
          publicKeyPem: platformKeys.publicKey,
          nodeEnv: "production",
        }),
      /publicKeyId/,
    );
  });

  test("P1-4: enforces production HTTPS and strict main vs site-pay callback path isolation", () => {
    const validWechatBase = {
      ...BASE_VALID_ENV,
      NODE_ENV: "production",
      WECHAT_PAY_MCH_ID: "1900000109",
      WECHAT_PAY_APP_ID: "wx1111111111111111",
      WECHAT_PAY_SERIAL_NO: "SERIAL_01",
      WECHAT_PAY_API_V3_KEY: API_V3_KEY,
      WECHAT_PAY_PRIVATE_KEY_PEM: merchantKeys.privateKey,
      WECHAT_PAY_PUBLIC_KEY_ID: "PUB_KEY_ID_MAIN",
      WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey,
    };
    const validHupiBase = {
      ...BASE_VALID_ENV,
      NODE_ENV: "production",
      HUPIJIAO_APP_ID: "hupi-id",
      HUPIJIAO_APP_SECRET: "hupi-secret",
    };

    // Valid production HTTPS URLs with isolated paths pass
    assert.doesNotThrow(() =>
      loadConfig({
        ...validWechatBase,
        WECHAT_PAY_NOTIFY_URL: "https://pay.example.com/api/payment/wechat/callback",
        SITE_PAY_WECHAT_NOTIFY_URL: "https://pay.example.com/api/site-pay/callbacks/wechat",
        WECHAT_PAY_ENDPOINT: "https://api.mch.weixin.qq.com",
        HUPIJIAO_APP_ID: "hupi-id",
        HUPIJIAO_APP_SECRET: "hupi-secret",
        HUPIJIAO_CALLBACK_URL: "https://pay.example.com/api/payment/hupi/callback",
        SITE_PAY_HUPIJIAO_CALLBACK_URL: "https://pay.example.com/api/site-pay/callbacks/hupijiao",
      }),
    );

    // Production rejects HTTP for all 5 payment URLs
    assert.throws(
      () =>
        loadConfig({
          ...validWechatBase,
          WECHAT_PAY_NOTIFY_URL: "http://pay.example.com/api/payment/wechat/callback",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validWechatBase,
          SITE_PAY_WECHAT_NOTIFY_URL: "http://pay.example.com/api/site-pay/callbacks/wechat",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validWechatBase,
          WECHAT_PAY_ENDPOINT: "http://api.mch.weixin.qq.com",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validHupiBase,
          HUPIJIAO_CALLBACK_URL: "http://pay.example.com/api/payment/hupi/callback",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validHupiBase,
          HUPIJIAO_CALLBACK_URL: "https://pay.example.com/api/payment/hupi/callback",
          SITE_PAY_HUPIJIAO_CALLBACK_URL: "http://pay.example.com/api/site-pay/callbacks/hupijiao",
        }),
      ConfigError,
    );

    // Cross-wired / swapped / equal callback paths rejected
    assert.throws(
      () =>
        loadConfig({
          ...validWechatBase,
          WECHAT_PAY_NOTIFY_URL: "https://pay.example.com/api/site-pay/callbacks/wechat",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validWechatBase,
          SITE_PAY_WECHAT_NOTIFY_URL: "https://pay.example.com/api/payment/wechat/callback",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validWechatBase,
          WECHAT_PAY_NOTIFY_URL: "https://pay.example.com/api/payment/wechat/callback",
          SITE_PAY_WECHAT_NOTIFY_URL: "https://pay.example.com/api/payment/wechat/callback",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validHupiBase,
          HUPIJIAO_CALLBACK_URL: "https://pay.example.com/api/site-pay/callbacks/hupijiao",
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...validHupiBase,
          HUPIJIAO_CALLBACK_URL: "https://pay.example.com/api/payment/hupi/callback",
          SITE_PAY_HUPIJIAO_CALLBACK_URL: "https://pay.example.com/api/payment/hupi/callback",
        }),
      ConfigError,
    );
  });
});

describe("payment/gateway.ts multi-channel priority, fallback & fail-fast", () => {
  const fullWechatCfg = {
    WECHAT_PAY_MCH_ID: "1900000109",
    WECHAT_PAY_APP_ID: "wx1111111111111111",
    WECHAT_PAY_SERIAL_NO: "SERIAL_MCH_01",
    WECHAT_PAY_API_V3_KEY: API_V3_KEY,
    WECHAT_PAY_PRIVATE_KEY_PEM: merchantKeys.privateKey,
    WECHAT_PAY_PUBLIC_KEY_ID: "PUB_KEY_ID_MAIN",
    WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey,
    PUBLIC_BASE_URL: "https://billing.example.com",
  };
  const fullHupiCfg = {
    HUPIJIAO_APP_ID: "hupi-app-1",
    HUPIJIAO_APP_SECRET: "hupi-secret-1",
    HUPIJIAO_CALLBACK_URL: "https://billing.example.com/api/payment/hupi/callback",
  };

  test("prefers wechat_v3 when both are configured and retains hupijiao for legacy callbacks", () => {
    const gw = createPaymentGatewayFromConfig({ ...fullWechatCfg, ...fullHupiCfg });
    assert.equal(gw.ready, true);
    assert.equal(gw.activeProvider, "wechat_v3");
    assert.ok(gw.wechatPay);
    assert.equal(
      gw.wechatPay.config.notifyUrl,
      "https://billing.example.com/api/payment/wechat/callback",
    );
    assert.ok(gw.hupijiao);
    assert.deepEqual(gw.hupijiaoConfig, {
      appId: "hupi-app-1",
      appSecret: "hupi-secret-1",
    });
  });

  test("falls back to hupijiao when wechat_v3 is not configured", () => {
    const gw = createPaymentGatewayFromConfig({ ...fullHupiCfg });
    assert.equal(gw.ready, true);
    assert.equal(gw.activeProvider, "hupijiao");
    assert.equal(gw.wechatPay, undefined);
    assert.ok(gw.hupijiao);
  });

  test("unconfigured gateway returns ready=false and activeProvider=null", () => {
    const gw = createPaymentGatewayFromConfig({});
    assert.equal(gw.ready, false);
    assert.equal(gw.activeProvider, null);
  });

  test("explicit PAYMENT_PROVIDER fails fast instead of silently falling back", () => {
    assert.throws(
      () =>
        createPaymentGatewayFromConfig({
          PAYMENT_PROVIDER: "wechat_v3",
          ...fullHupiCfg,
        }),
      /PAYMENT_PROVIDER=wechat_v3/,
    );
    assert.throws(
      () =>
        createPaymentGatewayFromConfig({
          PAYMENT_PROVIDER: "hupijiao",
          ...fullWechatCfg,
        }),
      /PAYMENT_PROVIDER=hupijiao/,
    );

    // Explicit hupijiao when both exist locks activeProvider=hupijiao while keeping wechatPay attached
    const lockedHupi = createPaymentGatewayFromConfig({
      PAYMENT_PROVIDER: "hupijiao",
      ...fullWechatCfg,
      ...fullHupiCfg,
    });
    assert.equal(lockedHupi.activeProvider, "hupijiao");
    assert.ok(lockedHupi.wechatPay);
    assert.ok(lockedHupi.hupijiao);
  });

  test("resolvePaymentGatewayFromDeps keeps backward compatibility with legacy deps.hupijiao", async () => {
    const legacyGw = resolvePaymentGatewayFromDeps({
      hupijiao: {
        async createQr(input) {
          return {
            qrcodeUrl: `https://qr.example/${input.orderNo}`,
            mobileUrl: `https://m.example/${input.orderNo}`,
            providerOrder: "hupi-pre-1",
            raw: {},
          };
        },
      },
      hupijiaoConfig: { appId: "a", appSecret: "s" },
    });
    assert.equal(legacyGw.activeProvider, "hupijiao");
    const qr = await legacyGw.createCheckoutQr({
      orderNo: "20261209-deadbeef",
      amountCents: 1000n,
      title: "充值 ¥10",
    });
    assert.equal(qr.provider, "hupijiao");
    assert.equal(qr.qrcodeUrl, "https://qr.example/20261209-deadbeef");
  });
});

describe("payment/wechat/client.ts Native checkout, response verification, query/close & callbacks", () => {
  test("Native checkout signs request, verifies 2xx response, and enforces code_url/signature/serial", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody = "";
    let hasDispatcher = false;
    let mode: "ok" | "bad_sig" | "bad_serial" | "stale_ts" | "bad_code_url" = "ok";

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      const reqHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedAuth = reqHeaders.Authorization ?? "";
      capturedBody = typeof init?.body === "string" ? init.body : "";
      hasDispatcher = Boolean((init as { dispatcher?: unknown } | undefined)?.dispatcher);

      if (mode === "bad_sig") {
        return makeSignedResponse(
          { code_url: "weixin://wxpay/bizpayurl?pr=ok" },
          { signatureOverride: "AAAA" },
        );
      }
      if (mode === "bad_serial") {
        return makeSignedResponse(
          { code_url: "weixin://wxpay/bizpayurl?pr=ok" },
          { serial: "WRONG_SERIAL" },
        );
      }
      if (mode === "stale_ts") {
        return makeSignedResponse(
          { code_url: "weixin://wxpay/bizpayurl?pr=ok" },
          { timestamp: String(FIXED_NOW_SEC - 301) },
        );
      }
      if (mode === "bad_code_url") {
        return makeSignedResponse({ code_url: "https://evil.example/not-weixin" });
      }
      return makeSignedResponse({ code_url: "weixin://wxpay/bizpayurl?pr=valid123" });
    };

    const client = createHttpWechatPayV3Client({
      mchId: "1900000109",
      appId: "wx1111111111111111",
      serialNo: "SERIAL_MCH_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: API_V3_KEY,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: "PUB_KEY_ID_MAIN",
      publicKeyPem: platformKeys.publicKey,
      nowSec: () => FIXED_NOW_SEC,
      fetchImpl: mockFetch,
    });

    const expiresAt = new Date((FIXED_NOW_SEC + 900) * 1000);
    const created = await client.createQr({
      orderNo: "20261209-12345678",
      amountCents: 9900n,
      title: "A".repeat(200),
      attach: "B".repeat(200),
      expiresAt,
    });
    assert.equal(capturedUrl, "https://api.mch.weixin.qq.com/v3/pay/transactions/native");
    assert.equal(hasDispatcher, true);
    assert.equal(created.qrcodeUrl, "weixin://wxpay/bizpayurl?pr=valid123");
    assert.equal(created.mobileUrl, null);
    assert.equal(created.providerOrder, null);

    // Verify outbound request payload constraints
    const sent = JSON.parse(capturedBody) as Record<string, unknown>;
    assert.equal(sent.appid, "wx1111111111111111");
    assert.equal(sent.mchid, "1900000109");
    assert.equal(sent.out_trade_no, "20261209-12345678");
    assert.equal(sent.notify_url, "https://billing.example.com/api/payment/wechat/callback");
    assert.equal((sent.description as string).length, 127);
    assert.equal((sent.attach as string).length, 128);
    assert.deepEqual(sent.amount, { total: 9900, currency: "CNY" });
    assert.equal(sent.time_expire, expiresAt.toISOString().replace(/\.\d{3}Z$/, "Z"));

    // Independently verify outbound RSA-SHA256 Authorization signature
    const m =
      /^WECHATPAY2-SHA256-RSA2048 mchid="([^"]+)",nonce_str="([^"]+)",signature="([^"]+)",timestamp="([^"]+)",serial_no="([^"]+)"$/.exec(
        capturedAuth,
      );
    assert.ok(m, `unexpected Authorization header: ${capturedAuth}`);
    assert.equal(m[1], "1900000109");
    assert.equal(m[5], "SERIAL_MCH_01");
    const sigValid = createVerify("RSA-SHA256")
      .update(`POST\n/v3/pay/transactions/native\n${m[4]}\n${m[2]}\n${capturedBody}\n`, "utf8")
      .verify(merchantKeys.publicKey, m[3]!, "base64");
    assert.equal(sigValid, true);

    mode = "bad_sig";
    await assert.rejects(
      () => client.createQr({ orderNo: "ORD-2", amountCents: 100n, title: "test" }),
      (err: unknown) =>
        err instanceof WechatPayV3Error && err.code === "WECHAT_PAY_RESPONSE_SIGNATURE_INVALID",
    );

    mode = "bad_serial";
    await assert.rejects(
      () => client.createQr({ orderNo: "ORD-3", amountCents: 100n, title: "test" }),
      (err: unknown) =>
        err instanceof WechatPayV3Error && err.code === "WECHAT_PAY_RESPONSE_SERIAL_MISMATCH",
    );

    mode = "stale_ts";
    await assert.rejects(
      () => client.createQr({ orderNo: "ORD-4", amountCents: 100n, title: "test" }),
      (err: unknown) =>
        err instanceof WechatPayV3Error && err.code === "WECHAT_PAY_RESPONSE_TIMESTAMP_EXPIRED",
    );

    mode = "bad_code_url";
    await assert.rejects(
      () => client.createQr({ orderNo: "ORD-5", amountCents: 100n, title: "test" }),
      (err: unknown) =>
        err instanceof WechatPayV3Error && err.code === "WECHAT_PAY_INVALID_CODE_URL",
    );
  });

  test("P0-2 & P1-2: queryOrder strictly binds all receipt fields and closeOrder never trusts unsigned 204 or arbitrary 404", async () => {
    const calls: Array<{ method: string; url: string; body: string }> = [];
    let queryMode:
      | "paid_ok"
      | "missing_mchid"
      | "wrong_appid"
      | "wrong_order_no"
      | "wrong_currency"
      | "missing_txn_id"
      | "closed_signed"
      | "not_found_signed"
      | "not_found_unsigned"
      | "arbitrary_404_signed"
      | "notpay_signed" = "paid_ok";
    let closeMode: "signed_204" | "unsigned_204" | "arbitrary_404" = "signed_204";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ method, url, body });
      if (url.endsWith("/close")) {
        if (closeMode === "signed_204") {
          return makeSignedResponse(null, { status: 204 });
        }
        if (closeMode === "unsigned_204") {
          return makeSignedResponse(null, { status: 204, unsigned: true });
        }
        return makeSignedResponse({ code: "NOT_FOUND" }, { status: 404, unsigned: true });
      }
      if (queryMode === "missing_mchid") {
        return makeSignedResponse({
          appid: "wx1111111111111111",
          out_trade_no: "20261209-aabbccdd",
          transaction_id: "4200002499202612090001",
          trade_state: "SUCCESS",
          amount: { total: 5000, currency: "CNY" },
        });
      }
      if (queryMode === "wrong_appid") {
        return makeSignedResponse({
          appid: "wxOTHER00000000000",
          mchid: "1900000109",
          out_trade_no: "20261209-aabbccdd",
          transaction_id: "4200002499202612090001",
          trade_state: "SUCCESS",
          amount: { total: 5000, currency: "CNY" },
        });
      }
      if (queryMode === "wrong_order_no") {
        return makeSignedResponse({
          appid: "wx1111111111111111",
          mchid: "1900000109",
          out_trade_no: "20261209-OTHERORDER",
          transaction_id: "4200002499202612090001",
          trade_state: "SUCCESS",
          amount: { total: 5000, currency: "CNY" },
        });
      }
      if (queryMode === "wrong_currency") {
        return makeSignedResponse({
          appid: "wx1111111111111111",
          mchid: "1900000109",
          out_trade_no: "20261209-aabbccdd",
          transaction_id: "4200002499202612090001",
          trade_state: "SUCCESS",
          amount: { total: 5000, currency: "USD" },
        });
      }
      if (queryMode === "missing_txn_id") {
        return makeSignedResponse({
          appid: "wx1111111111111111",
          mchid: "1900000109",
          out_trade_no: "20261209-aabbccdd",
          trade_state: "SUCCESS",
          amount: { total: 5000, currency: "CNY" },
        });
      }
      if (queryMode === "closed_signed") {
        return makeSignedResponse({
          appid: "wx1111111111111111",
          mchid: "1900000109",
          out_trade_no: "20261209-aabbccdd",
          trade_state: "CLOSED",
        });
      }
      if (queryMode === "not_found_signed") {
        return makeSignedResponse({ code: "ORDERNOTEXIST", message: "订单不存在" }, { status: 404 });
      }
      if (queryMode === "not_found_unsigned") {
        return makeSignedResponse(
          { code: "ORDERNOTEXIST", message: "订单不存在" },
          { status: 404, unsigned: true },
        );
      }
      if (queryMode === "arbitrary_404_signed") {
        return makeSignedResponse({ code: "NOT_FOUND" }, { status: 404 });
      }
      if (queryMode === "notpay_signed") {
        return makeSignedResponse({
          appid: "wx1111111111111111",
          mchid: "1900000109",
          out_trade_no: "20261209-aabbccdd",
          trade_state: "NOTPAY",
        });
      }
      return makeSignedResponse({
        appid: "wx1111111111111111",
        mchid: "1900000109",
        out_trade_no: "20261209-aabbccdd",
        transaction_id: "4200002499202612090001",
        trade_state: "SUCCESS",
        success_time: "2026-12-09T12:00:00+08:00",
        amount: { total: 5000, currency: "CNY" },
      });
    };

    const client = createHttpWechatPayV3Client({
      mchId: "1900000109",
      appId: "wx1111111111111111",
      serialNo: "SERIAL_MCH_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: API_V3_KEY,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: "PUB_KEY_ID_MAIN",
      publicKeyPem: platformKeys.publicKey,
      nowSec: () => FIXED_NOW_SEC,
      fetchImpl: mockFetch,
    });

    // Valid paid receipt
    const q = await client.queryOrder("20261209-aabbccdd");
    assert.equal(q.status, "paid");
    assert.equal(q.signatureVerified, true);
    assert.equal(q.providerOrder, "4200002499202612090001");
    assert.equal(q.amountCents, 5000n);
    assert.equal(
      calls[0]?.url,
      "https://api.mch.weixin.qq.com/v3/pay/transactions/out-trade-no/20261209-aabbccdd?mchid=1900000109",
    );

    // Every receipt tampering / missing-field vector -> unknown (NEVER paid/closed)
    for (const badMode of [
      "missing_mchid",
      "wrong_appid",
      "wrong_order_no",
      "wrong_currency",
      "missing_txn_id",
      "not_found_unsigned",
      "arbitrary_404_signed",
    ] as const) {
      queryMode = badMode;
      const badQ = await client.queryOrder("20261209-aabbccdd");
      assert.equal(badQ.status, "unknown", `mode ${badMode} must return unknown`);
      assert.ok(badQ.mismatchReason, `mode ${badMode} should carry mismatchReason`);
    }

    // Signed 404 ORDERNOTEXIST -> not_found (NOT blindly closed)
    queryMode = "not_found_signed";
    const nf = await client.queryOrder("20261209-aabbccdd");
    assert.equal(nf.status, "not_found");
    assert.equal(nf.signatureVerified, true);

    // Signed 204 on /close -> closed: true immediately
    closeMode = "signed_204";
    const closedSigned = await client.closeOrder("20261209-aabbccdd");
    assert.equal(closedSigned.closed, true);

    // Unsigned 204 on /close MUST re-query: if still NOTPAY or paid -> closed: false!
    closeMode = "unsigned_204";
    queryMode = "notpay_signed";
    assert.equal((await client.closeOrder("20261209-aabbccdd")).closed, false);
    queryMode = "paid_ok";
    assert.equal((await client.closeOrder("20261209-aabbccdd")).closed, false);

    // Unsigned 204 followed by signed CLOSED or signed ORDERNOTEXIST -> closed: true
    queryMode = "closed_signed";
    assert.equal((await client.closeOrder("20261209-aabbccdd")).closed, true);
    queryMode = "not_found_signed";
    assert.equal((await client.closeOrder("20261209-aabbccdd")).closed, true);

    // Arbitrary unsigned 404 on /close + arbitrary 404 on query -> closed: false
    closeMode = "arbitrary_404";
    queryMode = "arbitrary_404_signed";
    assert.equal((await client.closeOrder("20261209-aabbccdd")).closed, false);
  });

  test("P1-3: verifyWeChatPayV3Signature and verifyCallback verify raw Buffer bytes directly (no UTF-8 replacement drift)", () => {
    const ts = String(FIXED_NOW_SEC);
    const nonce = "raw-buf-nonce";
    // Raw buffer with invalid UTF-8 byte 0xff
    const rawInvalidUtf8 = Buffer.concat([
      Buffer.from('{"bad":', "utf8"),
      Buffer.from([0xff]),
      Buffer.from("}", "utf8"),
    ]);
    // Signature computed over the UTF-8 replacement string (what old string-decoded code accepted!)
    const decodedWithReplacement = rawInvalidUtf8.toString("utf8");
    const sigOverDecoded = createSign("RSA-SHA256")
      .update(`${ts}\n${nonce}\n${decodedWithReplacement}\n`, "utf8")
      .sign(platformKeys.privateKey, "base64");
    // Signature computed over the exact raw bytes
    const sigOverRaw = createSign("RSA-SHA256")
      .update(
        Buffer.concat([
          Buffer.from(`${ts}\n${nonce}\n`, "utf8"),
          rawInvalidUtf8,
          Buffer.from("\n", "utf8"),
        ]),
      )
      .sign(platformKeys.privateKey, "base64");

    assert.equal(
      verifyWeChatPayV3Signature({
        timestamp: ts,
        nonce,
        body: rawInvalidUtf8,
        signatureBase64: sigOverDecoded,
        publicKeyPem: platformKeys.publicKey,
      }),
      false,
      "must reject signature computed over U+FFFD-replaced string when given raw Buffer",
    );
    assert.equal(
      verifyWeChatPayV3Signature({
        timestamp: ts,
        nonce,
        body: rawInvalidUtf8,
        signatureBase64: sigOverRaw,
        publicKeyPem: platformKeys.publicKey,
      }),
      true,
      "must verify exact raw Buffer bytes",
    );

    const client = createHttpWechatPayV3Client({
      mchId: "1900000109",
      appId: "wx1111111111111111",
      serialNo: "SERIAL_MCH_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: API_V3_KEY,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: "PUB_KEY_ID_MAIN",
      publicKeyPem: platformKeys.publicKey,
      nowSec: () => FIXED_NOW_SEC,
    });
    const cbRes = client.verifyCallback(
      {
        headers: {
          "wechatpay-timestamp": ts,
          "wechatpay-nonce": nonce,
          "wechatpay-signature": sigOverDecoded,
          "wechatpay-serial": "PUB_KEY_ID_MAIN",
        },
      },
      rawInvalidUtf8,
    );
    assert.equal(cbRes.ok, false);
    if (!cbRes.ok) assert.equal(cbRes.errorCode, "SIGNATURE_INVALID");
  });

  test("P0-1: reconcileExpiredPendingWechatOrders settles paid, closes pending, expires confirmed closed, and keeps unknown pending", async () => {
    const mkOrder = (orderNo: string, amountCents = 1000n): OrderRow => ({
      id: 1n,
      order_no: orderNo,
      user_id: 10n,
      provider: "wechat_v3",
      provider_order: null,
      amount_cents: amountCents,
      credits: 1000n,
      status: "pending",
      kind: "topup",
      plan_code: null,
      from_plan_code: null,
      org_id: null,
      org_name: null,
      plan_seats: null,
      paid_at: null,
      expires_at: new Date(Date.now() - 60_000),
      ledger_id: null,
      refunded_ledger_id: null,
      created_at: new Date(Date.now() - 1_000_000),
      updated_at: new Date(Date.now() - 1_000_000),
    });

    const orders = [
      mkOrder("ORD-PAID"),
      mkOrder("ORD-CLOSED"),
      mkOrder("ORD-PENDING-CLOSE-OK"),
      mkOrder("ORD-PENDING-CLOSE-FAIL"),
      mkOrder("ORD-UNKNOWN"),
      mkOrder("ORD-AMOUNT-MISMATCH", 9900n),
    ];

    const paidCalls: string[] = [];
    const expiredCalls: string[] = [];
    const errors: unknown[] = [];

    const mockClient = {
      config: Object.freeze({
        mchId: "1900000109",
        appId: "wx1111111111111111",
        notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
        publicKeyId: "PUB_KEY_ID_MAIN",
      }),
      async createQr() {
        throw new Error("unused");
      },
      verifyCallback() {
        throw new Error("unused");
      },
      async queryOrder(orderNo: string) {
        if (orderNo === "ORD-PAID" || orderNo === "ORD-AMOUNT-MISMATCH") {
          return {
            status: "paid" as const,
            providerOrder: `wx_tx_${orderNo}`,
            amountCents: 1000n,
            paidAt: new Date(),
            tradeState: "SUCCESS",
            signatureVerified: true,
            raw: {
              mchid: "1900000109",
              appid: "wx1111111111111111",
              out_trade_no: orderNo,
              transaction_id: `wx_tx_${orderNo}`,
              trade_state: "SUCCESS",
              amount: { total: 1000, currency: "CNY" },
            },
          };
        }
        if (orderNo === "ORD-CLOSED") {
          return {
            status: "closed" as const,
            providerOrder: null,
            amountCents: null,
            paidAt: null,
            tradeState: "CLOSED",
            signatureVerified: true,
            raw: {},
          };
        }
        if (orderNo === "ORD-PENDING-CLOSE-OK" || orderNo === "ORD-PENDING-CLOSE-FAIL") {
          return {
            status: "pending" as const,
            providerOrder: null,
            amountCents: null,
            paidAt: null,
            tradeState: "NOTPAY",
            signatureVerified: true,
            raw: {},
          };
        }
        return {
          status: "unknown" as const,
          providerOrder: null,
          amountCents: null,
          paidAt: null,
          tradeState: null,
          signatureVerified: false,
          raw: {},
        };
      },
      async closeOrder(orderNo: string) {
        return { closed: orderNo === "ORD-PENDING-CLOSE-OK", raw: {} };
      },
    };

    const res = await reconcileExpiredPendingWechatOrders(mockClient, {
      listExpiredWechatOrdersFn: async () => orders,
      markOrderPaidFn: async (input) => {
        paidCalls.push(input.orderNo);
        return { newlyPaid: true, order: mkOrder(input.orderNo), ledgerId: 1n };
      },
      expireOrderByNoIfPendingFn: async (orderNo) => {
        expiredCalls.push(orderNo);
        return true;
      },
      onError: (err) => errors.push(err),
    });

    assert.deepEqual(paidCalls, ["ORD-PAID"]);
    assert.deepEqual(expiredCalls, ["ORD-CLOSED", "ORD-PENDING-CLOSE-OK"]);
    assert.equal(res.settled, 1);
    assert.equal(res.expired, 2);
    assert.equal(res.keptPending, 3);
    assert.equal(errors.length, 1);
  });

  test("verifyCallback decrypts valid TRANSACTION.SUCCESS and rejects every tampering vector", () => {
    const client = createHttpWechatPayV3Client({
      mchId: "1900000109",
      appId: "wx1111111111111111",
      serialNo: "SERIAL_MCH_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: API_V3_KEY,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: "PUB_KEY_ID_MAIN",
      publicKeyPem: platformKeys.publicKey,
      nowSec: () => FIXED_NOW_SEC,
    });

    const basePlain = {
      mchid: "1900000109",
      appid: "wx1111111111111111",
      out_trade_no: "20261209-cafebabe",
      transaction_id: "4200002499202612099999",
      trade_state: "SUCCESS",
      success_time: "2026-12-09T12:34:56+08:00",
      amount: { total: 2900, currency: "CNY" },
    };

    const runCase = (
      plainOverride: Record<string, unknown>,
      opts?: {
        eventType?: string;
        timestamp?: string;
        serial?: string | null;
        signatureOverride?: string;
        privateKeyPem?: string;
        encryptKey?: string;
      },
    ) => {
      const resource = encryptWeChatCallbackResource(
        { ...basePlain, ...plainOverride },
        { apiV3Key: opts?.encryptKey },
      );
      const envelope = {
        id: "EV-20261209-001",
        event_type: opts?.eventType ?? "TRANSACTION.SUCCESS",
        resource_type: "encrypt-resource",
        resource,
      };
      const bodyText = JSON.stringify(envelope);
      const headers = signPlatformBody(bodyText, {
        timestamp: opts?.timestamp,
        serial: opts?.serial,
        signatureOverride: opts?.signatureOverride,
        privateKeyPem: opts?.privateKeyPem,
      });
      return client.verifyCallback({ headers }, Buffer.from(bodyText, "utf8"));
    };

    // Valid callback
    const okRes = runCase({});
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.orderNo, "20261209-cafebabe");
      assert.equal(okRes.providerOrder, "4200002499202612099999");
      assert.equal(okRes.amountCents, 2900n);
      assert.equal(okRes.appId, "wx1111111111111111");
      assert.equal(okRes.mchId, "1900000109");
    }

    // Wrong signature / wrong signing key
    const badSig = runCase({}, { privateKeyPem: altPlatformKeys.privateKey });
    assert.equal(badSig.ok, false);
    if (!badSig.ok) assert.equal(badSig.errorCode, "SIGNATURE_INVALID");

    // Wrong serial
    const badSerial = runCase({}, { serial: "PUB_KEY_ID_OTHER" });
    assert.equal(badSerial.ok, false);
    if (!badSerial.ok) assert.equal(badSerial.errorCode, "SERIAL_MISMATCH");

    // Expired timestamp (> 5 min)
    const expiredTs = runCase({}, { timestamp: String(FIXED_NOW_SEC - 305) });
    assert.equal(expiredTs.ok, false);
    if (!expiredTs.ok) assert.equal(expiredTs.errorCode, "TIMESTAMP_EXPIRED");

    // Wrong event_type
    const badEvent = runCase({}, { eventType: "REFUND.SUCCESS" });
    assert.equal(badEvent.ok, false);
    if (!badEvent.ok) assert.equal(badEvent.errorCode, "UNSUPPORTED_EVENT_TYPE");

    // Wrong AEAD key
    const badDecrypt = runCase({}, { encryptKey: "fedcba9876543210fedcba9876543210" });
    assert.equal(badDecrypt.ok, false);
    if (!badDecrypt.ok) assert.equal(badDecrypt.errorCode, "DECRYPT_FAILED");

    // Wrong mchid
    const badMch = runCase({ mchid: "1999999999" });
    assert.equal(badMch.ok, false);
    if (!badMch.ok) assert.equal(badMch.errorCode, "MCHID_MISMATCH");

    // Wrong appid
    const badApp = runCase({ appid: "wx9999999999999999" });
    assert.equal(badApp.ok, false);
    if (!badApp.ok) assert.equal(badApp.errorCode, "APPID_MISMATCH");

    // Wrong trade_state
    const badState = runCase({ trade_state: "NOTPAY" });
    assert.equal(badState.ok, false);
    if (!badState.ok) assert.equal(badState.errorCode, "TRADE_STATE_NOT_SUCCESS");

    // Wrong currency
    const badCurrency = runCase({ amount: { total: 2900, currency: "USD" } });
    assert.equal(badCurrency.ok, false);
    if (!badCurrency.ok) assert.equal(badCurrency.errorCode, "INVALID_CURRENCY");

    // Missing currency
    const missingCurrency = runCase({ amount: { total: 2900 } });
    assert.equal(missingCurrency.ok, false);
    if (!missingCurrency.ok) assert.equal(missingCurrency.errorCode, "INVALID_CURRENCY");

    // Non-positive / non-integer amount
    const zeroAmt = runCase({ amount: { total: 0, currency: "CNY" } });
    assert.equal(zeroAmt.ok, false);
    if (!zeroAmt.ok) assert.equal(zeroAmt.errorCode, "INVALID_AMOUNT");

    const floatAmt = runCase({ amount: { total: 29.5, currency: "CNY" } });
    assert.equal(floatAmt.ok, false);
    if (!floatAmt.ok) assert.equal(floatAmt.errorCode, "INVALID_AMOUNT");

    // Missing transaction_id
    const noTxn = runCase({ transaction_id: "" });
    assert.equal(noTxn.ok, false);
    if (!noTxn.ok) assert.equal(noTxn.errorCode, "MISSING_PROVIDER_ORDER");

    // Missing out_trade_no
    const noOrder = runCase({ out_trade_no: "   " });
    assert.equal(noOrder.ok, false);
    if (!noOrder.ok) assert.equal(noOrder.errorCode, "MISSING_ORDER_NO");
  });
});

describe("HTTP WeChat callback handler, route table, provider tamper error & bootstrap", () => {
  test("handleWechatCallback returns non-200 { code: FAIL } on unconfigured / bad signature / mchid mismatch", async () => {
    const client = createHttpWechatPayV3Client({
      mchId: "1900000109",
      appId: "wx1111111111111111",
      serialNo: "SERIAL_MCH_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: API_V3_KEY,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyId: "PUB_KEY_ID_MAIN",
      publicKeyPem: platformKeys.publicKey,
      nowSec: () => FIXED_NOW_SEC,
    });

    // 1. Unconfigured wechatPay -> 503 FAIL
    {
      const req = makeMockWechatRequest("{}", {});
      const mockRes = makeMockResponse();
      await handleWechatCallback(req, mockRes.res, makeStubCtx(), {
        jwtSecret: "test-secret",
      } as unknown as CommercialHttpDeps);
      const out = mockRes.result();
      assert.equal(out.statusCode, 503);
      assert.equal(out.json.code, "FAIL");
    }

    // 2. Tampered signature -> 401 FAIL (never 200)
    {
      const bodyText = JSON.stringify({ event_type: "TRANSACTION.SUCCESS", resource: {} });
      const headers = signPlatformBody(bodyText, { signatureOverride: "BADSIG" });
      const req = makeMockWechatRequest(bodyText, headers);
      const mockRes = makeMockResponse();
      await handleWechatCallback(req, mockRes.res, makeStubCtx(), {
        jwtSecret: "test-secret",
        wechatPay: client,
      } as unknown as CommercialHttpDeps);
      const out = mockRes.result();
      assert.equal(out.statusCode, 401);
      assert.equal(out.json.code, "FAIL");
    }

    // 3. Mismatched appid -> 400 FAIL (never 200)
    {
      const resource = encryptWeChatCallbackResource({
        mchid: "1900000109",
        appid: "wxWRONGAPPID000000",
        out_trade_no: "20261209-11111111",
        transaction_id: "420001",
        trade_state: "SUCCESS",
        amount: { total: 1000, currency: "CNY" },
      });
      const bodyText = JSON.stringify({
        event_type: "TRANSACTION.SUCCESS",
        resource,
      });
      const headers = signPlatformBody(bodyText);
      const req = makeMockWechatRequest(bodyText, headers);
      const mockRes = makeMockResponse();
      await handleWechatCallback(req, mockRes.res, makeStubCtx(), {
        jwtSecret: "test-secret",
        wechatPay: client,
      } as unknown as CommercialHttpDeps);
      const out = mockRes.result();
      assert.equal(out.statusCode, 400);
      assert.equal(out.json.code, "FAIL");
    }
  });

  test("OrderCallbackTamperedError supports provider mismatch & billingRouteTable registers new routes", () => {
    const err = new OrderCallbackTamperedError("20261209-abcd", "provider", "hupijiao", "wechat_v3");
    assert.equal(err.code, "PAYMENT_CALLBACK_TAMPERED");
    assert.equal(err.field, "provider");
    assert.equal(err.expected, "hupijiao");
    assert.equal(err.got, "wechat_v3");

    const routes = buildBillingRoutes({
      handleGetPublicConfig: async () => {},
      handleListPublicModels: async () => {},
    });
    assert.ok(routes.some((r) => r.method === "POST" && r.path === "/api/payment/create"));
    assert.ok(routes.some((r) => r.method === "POST" && r.path === "/api/payment/hupi/create"));
    assert.ok(routes.some((r) => r.method === "POST" && r.path === "/api/payment/wechat/callback"));
    assert.ok(routes.some((r) => r.method === "POST" && r.path === "/api/payment/hupi/callback"));
  });

  test("clientBootstrap reports billingEnabled=true when only WeChat Pay V3 is configured", async () => {
    const wechatPay = createHttpWechatPayV3Client({
      mchId: "1900000109",
      appId: "wx1111111111111111",
      serialNo: "SERIAL_MCH_01",
      notifyUrl: "https://billing.example.com/api/payment/wechat/callback",
      apiV3Key: API_V3_KEY,
      privateKeyPem: merchantKeys.privateKey,
      publicKeyPem: platformKeys.publicKey,
    });
    assert.equal(isAnyMainPaymentConfigured({ wechatPay }), true);
    assert.equal(isAnyMainPaymentConfigured({}), false);

    const req = { headers: {}, method: "GET", url: "/api/client/bootstrap" } as IncomingMessage;
    const mockRes = makeMockResponse();
    await handleClientBootstrap(
      req,
      mockRes.res,
      makeStubCtx(),
      {
        jwtSecret: "test-secret",
        redis: { eval: async () => [1, 1, 60] },
        wechatPay,
      } as unknown as CommercialHttpDeps,
      { deployEnv: "prod" },
    );
    const out = mockRes.result();
    assert.equal(out.statusCode, 200);
    assert.equal((out.json.capabilities as Record<string, unknown>).billingEnabled, true);
  });
});

describe("site-pay credential inheritance, strict notifyUrl isolation & explicit provider fail-fast", () => {
  test("inherits WECHAT_PAY_* credentials (incl. *_PATH) while NEVER inheriting WECHAT_PAY_NOTIFY_URL", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "site-pay-pem-test-"));
    try {
      const globalPrivPath = path.join(dir, "global_priv.pem");
      const globalPubPath = path.join(dir, "global_pub.pem");
      writeFileSync(globalPrivPath, merchantKeys.privateKey, "utf8");
      writeFileSync(globalPubPath, platformKeys.publicKey, "utf8");

      const resolved = resolveSitePaymentProvidersFromConfig({
        NODE_ENV: "production",
        PUBLIC_BASE_URL: "https://openclaude.example",
        WECHAT_PAY_MCH_ID: "1900000109",
        WECHAT_PAY_APP_ID: "wxGLOBAL1111111111",
        WECHAT_PAY_SERIAL_NO: "SERIAL_GLOBAL",
        WECHAT_PAY_API_V3_KEY: API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PATH: globalPrivPath,
        WECHAT_PAY_PUBLIC_KEY_ID: "PUB_GLOBAL",
        WECHAT_PAY_PUBLIC_KEY_PATH: globalPubPath,
        // Even if someone accidentally passes main billing notify URL, site-pay MUST ignore it!
        WECHAT_PAY_NOTIFY_URL: "https://openclaude.example/api/payment/wechat/callback",
        HUPIJIAO_APP_ID: "hupi-id",
        HUPIJIAO_APP_SECRET: "hupi-secret",
      });

      assert.equal(resolved.active?.name, "wechat_v3");
      assert.ok(resolved.providers.wechat_v3 instanceof WeChatPayV3Provider);
      assert.ok(resolved.providers.hupijiao);
      assert.equal(resolved.providers.wechat_v3.publicConfig.mchId, "1900000109");
      assert.equal(resolved.providers.wechat_v3.publicConfig.appId, "wxGLOBAL1111111111");
      assert.equal(resolved.providers.wechat_v3.publicConfig.publicKeyId, "PUB_GLOBAL");
      // STRICT ISOLATION CHECK:
      assert.equal(
        resolved.providers.wechat_v3.publicConfig.notifyUrl,
        "https://openclaude.example/api/site-pay/callbacks/wechat",
      );

      // Explicit SITE_PAY_WECHAT_* overrides global WECHAT_PAY_*; in production, overriding public key
      // without SITE_PAY_WECHAT_PUBLIC_KEY_ID MUST fail-fast (P1-3).
      const sitePubPath = path.join(dir, "site_pub.pem");
      writeFileSync(sitePubPath, altPlatformKeys.publicKey, "utf8");
      assert.throws(
        () =>
          resolveSitePaymentProvidersFromConfig({
            NODE_ENV: "production",
            PUBLIC_BASE_URL: "https://openclaude.example",
            WECHAT_PAY_MCH_ID: "1900000109",
            WECHAT_PAY_APP_ID: "wxGLOBAL1111111111",
            WECHAT_PAY_SERIAL_NO: "SERIAL_GLOBAL",
            WECHAT_PAY_API_V3_KEY: API_V3_KEY,
            WECHAT_PAY_PRIVATE_KEY_PATH: globalPrivPath,
            WECHAT_PAY_PUBLIC_KEY_ID: "PUB_GLOBAL",
            WECHAT_PAY_PUBLIC_KEY_PATH: globalPubPath,
            SITE_PAY_WECHAT_APP_ID: "wxSITEPAY222222222",
            SITE_PAY_WECHAT_PUBLIC_KEY_PATH: sitePubPath,
            SITE_PAY_WECHAT_NOTIFY_URL: "https://custom.example/api/site-pay/callbacks/wechat",
          }),
        /publicKeyId/,
      );

      const overridden = resolveSitePaymentProvidersFromConfig({
        NODE_ENV: "production",
        PUBLIC_BASE_URL: "https://openclaude.example",
        WECHAT_PAY_MCH_ID: "1900000109",
        WECHAT_PAY_APP_ID: "wxGLOBAL1111111111",
        WECHAT_PAY_SERIAL_NO: "SERIAL_GLOBAL",
        WECHAT_PAY_API_V3_KEY: API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PATH: globalPrivPath,
        WECHAT_PAY_PUBLIC_KEY_ID: "PUB_GLOBAL",
        WECHAT_PAY_PUBLIC_KEY_PATH: globalPubPath,
        SITE_PAY_WECHAT_APP_ID: "wxSITEPAY222222222",
        SITE_PAY_WECHAT_PUBLIC_KEY_ID: "PUB_SITE_02",
        SITE_PAY_WECHAT_PUBLIC_KEY_PATH: sitePubPath,
        SITE_PAY_WECHAT_NOTIFY_URL: "https://custom.example/api/site-pay/callbacks/wechat",
      });
      assert.ok(overridden.providers.wechat_v3 instanceof WeChatPayV3Provider);
      assert.equal(overridden.providers.wechat_v3.publicConfig.appId, "wxSITEPAY222222222");
      assert.equal(overridden.providers.wechat_v3.publicConfig.publicKeyId, "PUB_SITE_02");
      assert.equal(
        overridden.providers.wechat_v3.publicConfig.notifyUrl,
        "https://custom.example/api/site-pay/callbacks/wechat",
      );

      // In non-production, overriding public key without SITE_PAY_WECHAT_PUBLIC_KEY_ID does NOT inherit PUB_GLOBAL
      const nonProdOverridden = resolveSitePaymentProvidersFromConfig({
        NODE_ENV: "test",
        PUBLIC_BASE_URL: "https://openclaude.example",
        WECHAT_PAY_MCH_ID: "1900000109",
        WECHAT_PAY_APP_ID: "wxGLOBAL1111111111",
        WECHAT_PAY_SERIAL_NO: "SERIAL_GLOBAL",
        WECHAT_PAY_API_V3_KEY: API_V3_KEY,
        WECHAT_PAY_PRIVATE_KEY_PATH: globalPrivPath,
        WECHAT_PAY_PUBLIC_KEY_ID: "PUB_GLOBAL",
        WECHAT_PAY_PUBLIC_KEY_PATH: globalPubPath,
        SITE_PAY_WECHAT_PUBLIC_KEY_PATH: sitePubPath,
      });
      assert.ok(nonProdOverridden.providers.wechat_v3 instanceof WeChatPayV3Provider);
      assert.equal(nonProdOverridden.providers.wechat_v3.publicConfig.publicKeyId, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("explicit SITE_PAY_PROVIDER fails fast when target channel is incomplete; default keeps wechat_v3 -> hupijiao -> dev_mock", () => {
    assert.throws(
      () =>
        resolveSitePaymentProvidersFromConfig({
          NODE_ENV: "production",
          PUBLIC_BASE_URL: "https://openclaude.example",
          SITE_PAY_PROVIDER: "wechat_v3",
          HUPIJIAO_APP_ID: "hupi-id",
          HUPIJIAO_APP_SECRET: "hupi-secret",
        }),
      /SITE_PAY_PROVIDER=wechat_v3/,
    );

    assert.throws(
      () =>
        resolveSitePaymentProvidersFromConfig({
          NODE_ENV: "production",
          PUBLIC_BASE_URL: "https://openclaude.example",
          SITE_PAY_PROVIDER: "hupijiao",
          WECHAT_PAY_MCH_ID: "1900000109",
          WECHAT_PAY_APP_ID: "wxGLOBAL1111111111",
          WECHAT_PAY_SERIAL_NO: "SERIAL_GLOBAL",
          WECHAT_PAY_API_V3_KEY: API_V3_KEY,
          WECHAT_PAY_PRIVATE_KEY_PEM: merchantKeys.privateKey,
          WECHAT_PAY_PUBLIC_KEY_ID: "PUB_GLOBAL",
          WECHAT_PAY_PUBLIC_KEY_PEM: platformKeys.publicKey,
        }),
      /SITE_PAY_PROVIDER=hupijiao/,
    );

    // Without explicit SITE_PAY_PROVIDER: hupijiao fallback works when WeChat absent
    const hupiFallback = resolveSitePaymentProvidersFromConfig({
      NODE_ENV: "test",
      PUBLIC_BASE_URL: "https://openclaude.example",
      SITE_PAY_DEV_MOCK_ENABLED: true,
      HUPIJIAO_APP_ID: "hupi-id",
      HUPIJIAO_APP_SECRET: "hupi-secret",
    });
    assert.equal(hupiFallback.active?.name, "hupijiao");
    assert.equal(hupiFallback.devMockEnabled, true);
  });
});
