import { nativeProfileHintBase } from "../../configRegistry/integrationSettings.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { HttpError, readJsonBody, sendJson } from "../util.js";
import { getBearerToken } from "../authHelpers.js";
import { invalidateReposCacheForUser } from "../githubApi.js";
import { getPool } from "../../db/index.js";
import { saveGithubLink } from "../../github/tokenStore.js";
import { contractPayload, enforceRequestContract } from "../contractValidator.js";
import {
  AuthLoginResponseSchema,
  AuthLogoutResponseSchema,
  AuthRefreshResponseSchema,
} from "@openclaude/protocol";
import {
  clearRefreshCookie,
  clearSessionCookie,
  isSecureCookieRequest,
  readRefreshCookie,
  setRefreshCookie,
  setSessionCookie,
} from "../cookies.js";
import { readGithubConfig } from "../../auth/github.js";
import { readLinuxdoConfig } from "../../auth/linuxdo.js";
import { register, RegisterError } from "../../auth/register.js";
import {
  confirmPasswordReset,
  issueVerifiedUserSession,
  requestPasswordReset,
  resendVerification,
  verifyEmail,
  VerifyError,
} from "../../auth/verify.js";
import { login, LoginError, logout, refresh, RefreshError } from "../../auth/login.js";
import { installLoginSubscription } from "../../billing/subscription.js";
import { recordProductFrictionEvent } from "../../productFriction/events.js";
import { query, tx, type QueryRunner } from "../../db/queries.js";
import { refreshTokenHash, signAccess, verifyAccess } from "../../auth/jwt.js";
import {
  NATIVE_AUTH_CODE_TTL_MS,
  NATIVE_CLIENT_MODE_HEADER,
  NATIVE_REDIRECT_URI,
  buildNativeCallbackUrl,
  consumeNativeAuthCode,
  isAllowedNativeRedirectUri,
  isNativeClientMode,
  isNativeState,
  isValidCodeVerifier,
  issueNativeAuthCode,
  profileHintFromConfig,
  readNativeRefreshHeader,
  singleHeader,
  validateNativeStartParams,
  verifyPkceS256,
} from "../../auth/nativeAuth.js";
import { bindNativeDevice, parseNativeDeviceInput } from "../../auth/nativeDeviceBinding.js";
import { verifyCommercialJwtSync } from "../../auth/jwtSync.js";
import { getSystemSetting } from "../../admin/systemSettings.js";
import {
  DEFAULT_RATE_LIMITS,
  assistantModeEnabled,
  enforceRateLimit,
  hashEmailForRateLimit,
  reissueClientIp,
  resolveLaneAndApply,
  type CommercialHttpDeps,
  type RequestContext,
} from "./shared.js";
import type { RateLimitConfig } from "../../middleware/rateLimit.js";

// Routes are also composed without the full master in standalone HTTP applications.
installLoginSubscription();

function parseFunnelUserId(raw: string | bigint | null | undefined): bigint | null {
  if (raw == null) return null;
  if (typeof raw === "bigint") return raw;
  return /^\d+$/.test(raw) ? BigInt(raw) : null;
}

async function emitAuthFunnel(input: {
  correlation: string;
  userId?: string | bigint | null;
  stage: "register" | "verify" | "resend" | "login";
  code: string;
  outcome: "succeeded" | "failed";
}): Promise<void> {
  await recordProductFrictionEvent({
    correlation: input.correlation,
    userId: parseFunnelUserId(input.userId),
    surface: "auth",
    stage: input.stage,
    code: input.code,
    outcome: input.outcome,
  }).catch(() => {});
}

export function mapRegisterFunnelCode(
  code: string,
): "CONFLICT" | "TURNSTILE" | "EMAIL_DOMAIN_BLOCKED" | "IP_REGISTRATION_LIMIT" | null {
  if (code === "TURNSTILE_FAILED") return "TURNSTILE";
  if (code === "CONFLICT" || code === "EMAIL_DOMAIN_BLOCKED" || code === "IP_REGISTRATION_LIMIT") {
    return code;
  }
  return null;
}

async function applyIssuedSessionCookies(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CommercialHttpDeps,
  session: { refresh_token: string; refresh_exp: number; remember: boolean; user: { id: string } },
): Promise<"active" | "candidate"> {
  const ttl = Math.max(0, session.refresh_exp - Math.floor(Date.now() / 1000));
  setRefreshCookie(res, session.refresh_token, ttl, {
    secure: deps.refreshCookieSecure,
    persistent: session.remember,
  });
  return resolveLaneAndApply(req, res, String(session.user.id), deps.refreshCookieSecure);
}

function appendOcSessionCookie(
  req: IncomingMessage,
  res: ServerResponse,
  value: string,
  maxAge: number,
): void {
  setSessionCookie(res, value, maxAge, { secure: isSecureCookieRequest(req) });
}

export async function handleRegister(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const [allowReg, blocklistSetting] = await Promise.all([
    getSystemSetting("allow_registration"),
    getSystemSetting("register_email_domain_blocklist"),
  ]);
  if (allowReg.value !== true) {
    throw new HttpError(403, "REGISTRATION_DISABLED", "已关闭新用户注册");
  }
  const cfg = deps.rateLimits?.register ?? DEFAULT_RATE_LIMITS.register;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const body = await readJsonBody(req);
  try {
    const result = await register(body, {
      mailer: deps.mailer,
      turnstileSecret: deps.turnstileSecret,
      turnstileBypass: deps.turnstileBypass,
      turnstileBypassAccounts: deps.turnstileBypassAccounts,
      turnstileEnforce: deps.turnstileEnforce,
      fetchImpl: deps.fetchImpl,
      remoteIp: ctx.clientIp,
      verifyEmailUrlBase: deps.verifyEmailUrlBase,
      emailDomainBlocklist: blocklistSetting.value,
    });
    await emitAuthFunnel({
      correlation: ctx.requestId,
      userId: result.user_id,
      stage: "register",
      code: "REGISTERED",
      outcome: "succeeded",
    });
    sendJson(res, 201, {
      user_id: result.user_id,
      verify_email_sent: result.verify_email_sent,
    });
  } catch (err) {
    if (err instanceof RegisterError) {
      const funnelCode = mapRegisterFunnelCode(err.code);
      if (funnelCode) {
        await emitAuthFunnel({
          correlation: ctx.requestId,
          stage: "register",
          code: funnelCode,
          outcome: "failed",
        });
      }
      const map: Record<string, { status: number }> = {
        VALIDATION: { status: 400 },
        TURNSTILE_FAILED: { status: 400 },
        CONFLICT: { status: 409 },
        EMAIL_DOMAIN_BLOCKED: { status: 400 },
        IP_REGISTRATION_LIMIT: { status: 403 },
      };
      const m = map[err.code];
      throw new HttpError(m.status, err.code, err.message, { issues: err.issues });
    }
    throw err;
  }
}

export async function handleLogin(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg = deps.rateLimits?.login ?? DEFAULT_RATE_LIMITS.login;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const body = await readJsonBody(req);
  // OCV5-1151: boundary contract check (observe-only unless OC_CONTRACT_STRICT_REQ=1).
  enforceRequestContract("POST /api/auth/login", body, ctx.log);
  // OCV5-1168: native opt-in (header or body.client_mode). Web requests keep the cookie model.
  const native = isNativeClientMode(req, body);
  const nativeDevice = native ? parseNativeDeviceInput(body) : null;
  const loginEmail = (body as { email?: unknown } | null)?.email;
  if (typeof loginEmail === "string" && loginEmail.trim().length > 0) {
    const emailHash = hashEmailForRateLimit(loginEmail);
    const ipAccountCfg = deps.rateLimits?.loginIpAccount ?? DEFAULT_RATE_LIMITS.loginIpAccount;
    await enforceRateLimit(deps, ipAccountCfg, `${ctx.clientIp}:${emailHash}`);
    const emailCfg = deps.rateLimits?.loginEmail ?? DEFAULT_RATE_LIMITS.loginEmail;
    await enforceRateLimit(deps, emailCfg, emailHash);
  }
  try {
    const result = await login(body, {
      jwtSecret: deps.jwtSecret,
      turnstileSecret: deps.turnstileSecret,
      turnstileBypass: deps.turnstileBypass,
      turnstileBypassAccounts: deps.turnstileBypassAccounts,
      turnstileEnforce: deps.turnstileEnforce,
      fetchImpl: deps.fetchImpl,
      remoteIp: ctx.clientIp,
      bindIp: ctx.authBoundIp,
      clientIp: reissueClientIp(req, ctx),
      userAgent: ctx.userAgent ?? undefined,
      requireEmailVerified: deps.requireEmailVerified,
      replaceRefreshToken: native ? readNativeRefreshHeader(req) : readRefreshCookie(req),
    });
    // Native: no oc_rt / oc_session / lane cookies — the refresh token travels in the JSON body.
    const lane = native ? "active" : await applyIssuedSessionCookies(req, res, deps, result);
    if (native && nativeDevice) {
      try {
        await bindNativeDevice({ ...nativeDevice, userId: result.user.id, rawRefreshToken: result.refresh_token });
      } catch (bindErr) {
        await logout(result.refresh_token).catch(() => undefined);
        throw bindErr;
      }
    }
    await emitAuthFunnel({
      correlation: ctx.requestId,
      userId: result.user.id,
      stage: "login",
      code: "email",
      outcome: "succeeded",
    });
    const studioAvailable = deps.studio
      ? deps.studio.access.allows({ id: result.user.id, role: result.user.role })
      : false;
    const assistantModeAvailable = assistantModeEnabled({
      isSelfhost: deps.isSelfhostV5,
      userId: result.user.id,
    });
    const loginPayload = contractPayload(
      AuthLoginResponseSchema,
      {
        user: {
          ...result.user,
          studio_available: studioAvailable,
          assistant_mode_available: assistantModeAvailable,
        },
        access_token: result.access_token,
        access_exp: result.access_exp,
        refresh_exp: result.refresh_exp,
        remember: result.remember,
        lane,
      },
      ctx.log,
      "POST /api/auth/login",
    );
    if (native) {
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, { ...loginPayload, refresh_token: result.refresh_token });
      return;
    }
    sendJson(res, 200, loginPayload);
  } catch (err) {
    if (err instanceof LoginError) {
      const map: Record<string, { status: number }> = {
        VALIDATION: { status: 400 },
        TURNSTILE_FAILED: { status: 400 },
        INVALID_CREDENTIALS: { status: 401 },
        EMAIL_NOT_VERIFIED: { status: 403 },
      };
      const m = map[err.code];
      throw new HttpError(m.status, err.code, err.message, { issues: err.issues });
    }
    throw err;
  }
}

export async function handleResendVerification(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg = deps.rateLimits?.resendVerify ?? DEFAULT_RATE_LIMITS.resendVerify;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const body = (await readJsonBody(req)) as { email?: unknown } | undefined;
  const email =
    body && typeof (body as Record<string, unknown>).email === "string"
      ? (body as { email: string }).email
      : "";
  const r = await resendVerification(email, {
    mailer: deps.mailer,
    verifyEmailUrlBase: deps.verifyEmailUrlBase,
  });
  let resendUserId: string | null = null;
  if (email) {
    const looked = await query<{ id: string }>(
      `SELECT id::text AS id FROM users WHERE email = $1 AND status != 'deleted' LIMIT 1`,
      [email.trim().toLowerCase()],
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    resendUserId = looked.rows[0]?.id ?? null;
  }
  if (resendUserId) {
    await emitAuthFunnel({
      correlation: ctx.requestId,
      userId: resendUserId,
      stage: "resend",
      code: "RESEND",
      outcome: "succeeded",
    });
  }
  sendJson(res, 200, { accepted: r.accepted, email_sent: r.email_sent });
}

export async function handleCheckVerification(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg: RateLimitConfig = { scope: "check_verification", windowSeconds: 60, max: 30 };
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    sendJson(res, 200, { verified: false });
    return;
  }
  const result = await query<{ email_verified: boolean }>(
    "SELECT email_verified FROM users WHERE email = $1",
    [email],
  );
  const verified = result.rows.length > 0 && result.rows[0].email_verified === true;
  sendJson(res, 200, { verified });
}

/**
 * Refresh credential lookup.
 *   native (`X-OpenClaude-Client-Mode: native`): X-OpenClaude-Refresh-Token > body.refresh_token ONLY.
 *     The oc_rt cookie is deliberately NEVER a native credential: otherwise script running on the web
 *     origin could add the native header, let the browser attach the HttpOnly cookie, and read the
 *     rotated refresh token out of the JSON body — defeating HttpOnly.
 *   web (default, unchanged):                      oc_rt cookie > body.refresh_token (legacy migration path)
 * `native` is also true for a body-only `client_mode: "native"` when no cookie was sent (web order
 * never reads the body when a cookie exists, so cookie-bearing web requests are byte-for-byte as before).
 */
export async function readRefreshCredentials(req: IncomingMessage): Promise<{ token: string | null; native: boolean }> {
  const bodyToken = (body: unknown): string | null => {
    if (body && typeof body === "object" && typeof (body as Record<string, unknown>).refresh_token === "string") {
      return (body as { refresh_token: string }).refresh_token;
    }
    return null;
  };
  if (isNativeClientMode(req)) {
    const fromHeader = readNativeRefreshHeader(req);
    if (fromHeader) return { token: fromHeader, native: true };
    const fromBody = bodyToken(await readJsonBody(req));
    return { token: fromBody, native: true };
  }
  const fromCookie = readRefreshCookie(req);
  if (fromCookie) return { token: fromCookie, native: false };
  const body = (await readJsonBody(req)) as { refresh_token?: unknown } | undefined;
  return { token: bodyToken(body), native: isNativeClientMode(req, body) };
}

export async function handleRefresh(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg = deps.rateLimits?.refresh ?? DEFAULT_RATE_LIMITS.refresh;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const { token: rawRefresh, native } = await readRefreshCredentials(req);
  if (!rawRefresh) {
    throw new HttpError(400, "VALIDATION", "refresh_token is required");
  }
  try {
    const r = await refresh(rawRefresh, {
      jwtSecret: deps.jwtSecret,
      remoteIp: ctx.authBoundIp,
      clientIp: reissueClientIp(req, ctx),
      userAgent: ctx.userAgent ?? undefined,
      onReissued: (ev) => {
        ctx.log.info("refresh_reissued", { family_id: ev.family_id, user_id: ev.user_id });
      },
    });
    if (!native) {
      const cookieTtl = Math.max(1, r.refresh_exp - Math.floor(Date.now() / 1000));
      setRefreshCookie(res, r.refresh_token, cookieTtl, {
        secure: deps.refreshCookieSecure,
        persistent: r.remember,
      });
    }
    const lane = native ? "active" : await resolveLaneAndApply(req, res, r.user_id, deps.refreshCookieSecure);
    const refreshPayload = contractPayload(
      AuthRefreshResponseSchema,
      {
        access_token: r.access_token,
        access_exp: r.access_exp,
        remember: r.remember,
        lane,
      },
      ctx.log,
      "POST /api/auth/refresh",
    );
    if (native) {
      // Header/body rotation: new refresh token returned in JSON, never as a cookie.
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, { ...refreshPayload, refresh_token: r.refresh_token, refresh_exp: r.refresh_exp });
      return;
    }
    sendJson(res, 200, refreshPayload);
  } catch (err) {
    if (err instanceof RefreshError) {
      const status = err.code === "VALIDATION" ? 400 : 401;
      if (err.code === "INVALID_REFRESH" && !native) {
        clearRefreshCookie(res, { secure: deps.refreshCookieSecure });
      }
      throw new HttpError(status, err.code, err.message);
    }
    throw err;
  }
}

export interface LogoutOverrides {
  logoutFn?: typeof logout;
}

export async function handleLogout(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: LogoutOverrides = {},
): Promise<void> {
  const cfg = deps.rateLimits?.logout ?? DEFAULT_RATE_LIMITS.logout;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const { token, native } = await readRefreshCredentials(req);
  const r = await (overrides.logoutFn ?? logout)(token ?? "");
  if (!native) {
    clearRefreshCookie(res, { secure: deps.refreshCookieSecure });
    clearSessionCookie(res, { secure: isSecureCookieRequest(req) });
  }
  sendJson(
    res,
    200,
    contractPayload(AuthLogoutResponseSchema, { revoked: r.revoked }, ctx.log, "POST /api/auth/logout"),
  );
}

export async function handleVerifyEmail(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg = deps.rateLimits?.verifyEmail ?? DEFAULT_RATE_LIMITS.verifyEmail;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const body = (await readJsonBody(req)) as { email?: unknown; code?: unknown } | undefined;
  if (
    !body ||
    typeof body !== "object" ||
    typeof (body as Record<string, unknown>).email !== "string" ||
    typeof (body as Record<string, unknown>).code !== "string"
  ) {
    throw new HttpError(400, "VALIDATION", "email and code are required");
  }
  const { email, code } = body as { email: string; code: string };
  const emailCfg = deps.rateLimits?.verifyEmailEmail ?? DEFAULT_RATE_LIMITS.verifyEmailEmail;
  await enforceRateLimit(deps, emailCfg, hashEmailForRateLimit(email));
  const blocklistSetting = await getSystemSetting("register_email_domain_blocklist");
  try {
    const r = await verifyEmail(email, code, {
      emailDomainBlocklist: blocklistSetting.value,
    });
    if (r.newly_verified) {
      deps.prewarmContainer?.(BigInt(r.user_id));
    }
    const session = await issueVerifiedUserSession(r.user_id, {
      jwtSecret: deps.jwtSecret,
      bindIp: ctx.authBoundIp,
      clientIp: reissueClientIp(req, ctx),
      userAgent: ctx.userAgent ?? undefined,
      replaceRefreshToken: readRefreshCookie(req),
    });
    const lane = await applyIssuedSessionCookies(req, res, deps, session);
    await emitAuthFunnel({
      correlation: ctx.requestId,
      userId: r.user_id,
      stage: "verify",
      code: "VERIFIED",
      outcome: "succeeded",
    });
    const studioAvailable = deps.studio
      ? deps.studio.access.allows({ id: session.user.id, role: session.user.role })
      : false;
    const assistantModeAvailable = assistantModeEnabled({
      isSelfhost: deps.isSelfhostV5,
      userId: session.user.id,
    });
    sendJson(res, 200, {
      user_id: r.user_id,
      newly_verified: r.newly_verified,
      user: {
        ...session.user,
        studio_available: studioAvailable,
        assistant_mode_available: assistantModeAvailable,
      },
      access_token: session.access_token,
      access_exp: session.access_exp,
      refresh_exp: session.refresh_exp,
      remember: session.remember,
      lane,
    });
  } catch (err) {
    if (err instanceof VerifyError) {
      await emitAuthFunnel({
        correlation: ctx.requestId,
        stage: "verify",
        code: err.code,
        outcome: "failed",
      });
      const status = err.code === "ACCOUNT_UNAVAILABLE" ? 403 : 400;
      throw new HttpError(status, err.code, err.message);
    }
    throw err;
  }
}

export async function handleRequestPasswordReset(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const cfg = deps.rateLimits?.requestReset ?? DEFAULT_RATE_LIMITS.requestReset;
  await enforceRateLimit(deps, cfg, ctx.clientIp);

  const body = (await readJsonBody(req)) as { email?: unknown; turnstile_token?: unknown } | undefined;
  const email =
    body && typeof (body as Record<string, unknown>).email === "string"
      ? (body as { email: string }).email
      : "";
  const turnstileToken =
    body && typeof (body as Record<string, unknown>).turnstile_token === "string"
      ? (body as { turnstile_token: string }).turnstile_token
      : "";
  try {
    const r = await requestPasswordReset(
      { email, turnstile_token: turnstileToken },
      {
        mailer: deps.mailer,
        resetUrlBase: deps.resetPasswordUrlBase,
        turnstileSecret: deps.turnstileSecret,
        turnstileBypass: deps.turnstileBypass,
        turnstileBypassAccounts: deps.turnstileBypassAccounts,
        turnstileEnforce: deps.turnstileEnforce,
        remoteIp: ctx.clientIp,
        fetchImpl: deps.fetchImpl,
      },
    );
    sendJson(res, 200, { accepted: r.accepted });
  } catch (err) {
    if (err instanceof VerifyError) {
      throw new HttpError(400, err.code, err.message);
    }
    throw err;
  }
}

export async function handleConfirmPasswordReset(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = (await readJsonBody(req)) as { token?: unknown; new_password?: unknown } | undefined;
  if (
    !body ||
    typeof body !== "object" ||
    typeof (body as Record<string, unknown>).token !== "string" ||
    typeof (body as Record<string, unknown>).new_password !== "string"
  ) {
    throw new HttpError(400, "VALIDATION", "token and new_password are required");
  }
  const { token, new_password } = body as { token: string; new_password: string };
  try {
    const r = await confirmPasswordReset(token, new_password);
    sendJson(res, 200, {
      user_id: r.user_id,
      revoked_refresh_tokens: r.revoked_refresh_tokens,
    });
  } catch (err) {
    if (err instanceof VerifyError) {
      throw new HttpError(400, err.code, err.message);
    }
    throw err;
  }
}

export async function handleCreateSession(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const authHeader = req.headers.authorization ?? "";
  const m = authHeader.match(/^Bearer\s+(.+)$/);
  const token = m?.[1]?.trim() ?? "";
  if (!token) {
    throw new HttpError(401, "UNAUTHORIZED", "bearer token required");
  }
  const claims = verifyCommercialJwtSync(token, deps.jwtSecret);
  if (!claims) {
    throw new HttpError(401, "UNAUTHORIZED", "invalid or expired token");
  }
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.min(Math.max(1, claims.exp - now), 30 * 86400);
  appendOcSessionCookie(req, res, token, ttl);
  sendJson(res, 200, { ok: true, maxAge: ttl });
}

export async function handleClearSession(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
): Promise<void> {
  appendOcSessionCookie(req, res, "", 0);
  sendJson(res, 200, { ok: true });
}

// ─── POST /api/auth/oauth/exchange (OCV5-1168 native PKCE) ────────────────────

export interface OAuthExchangeOverrides {
  runner?: QueryRunner;
  poolFactory?: () => Pool;
  key?: Buffer;
  now?: () => number;
}

const OAUTH_EXCHANGE_RATE_LIMIT: RateLimitConfig = { scope: "oauth_exchange", windowSeconds: 60, max: 30 };
const invalidGrant = (): HttpError => new HttpError(400, "INVALID_GRANT", "authorization code is invalid, expired or already used");

/**
 * Exchange the one-time deep-link `code` (+ PKCE `code_verifier`) for a native session or deferred
 * account link. The code is consumed atomically BEFORE the verifier is checked, so a wrong verifier
 * burns it (no online guessing) and replays always fail. No cookie of any kind is written.
 */
export async function handleOAuthExchange(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: OAuthExchangeOverrides = {},
): Promise<void> {
  await enforceRateLimit(deps, OAUTH_EXCHANGE_RATE_LIMIT, ctx.clientIp);
  res.setHeader("Cache-Control", "no-store");
  const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "code and code_verifier are required");
  }
  const { code, code_verifier: codeVerifier, redirect_uri: redirectUri } = body;
  if (typeof code !== "string" || !isValidCodeVerifier(codeVerifier)) {
    throw new HttpError(400, "VALIDATION", "code and code_verifier are required");
  }
  if (redirectUri !== undefined && !isAllowedNativeRedirectUri(redirectUri)) {
    throw new HttpError(400, "VALIDATION", "redirect_uri is not allowed");
  }
  // Validate device input before the code is burned (malformed requests must not consume codes).
  const device = parseNativeDeviceInput(body);

  const grant = await consumeNativeAuthCode(code, { runner: overrides.runner, key: overrides.key });
  // RFC 6749 §4.1.3 strict redirect_uri binding: loopback codes require explicit matching redirect_uri;
  // omitted redirect_uri is only valid when the code was issued for the canonical deep-link target.
  const expectedRedirectUri = redirectUri ?? NATIVE_REDIRECT_URI;
  if (
    !grant ||
    grant.redirectUri !== expectedRedirectUri ||
    !verifyPkceS256(codeVerifier, grant.codeChallenge)
  ) {
    if (grant?.session?.refresh_token) {
      await logout(grant.session.refresh_token).catch(() => undefined);
    }
    throw invalidGrant();
  }

  if (grant.kind === "link") {
    // T2 P0: Persist deferred GitHub link ONLY after PKCE + authenticated initiating caller + active account.
    const bearer = getBearerToken(req);
    if (!bearer) {
      throw new HttpError(401, "UNAUTHORIZED", "missing or malformed authorization header");
    }
    let claims;
    try {
      claims = await verifyAccess(bearer, deps.jwtSecret);
    } catch {
      throw new HttpError(401, "UNAUTHORIZED", "invalid or expired token");
    }
    if (claims.sub !== grant.userId) {
      throw new HttpError(403, "FORBIDDEN", "link grant belongs to a different user");
    }
    const account = await query<{ role: string; status: string }>(
      `SELECT role, status FROM users WHERE id = $1::bigint AND deleted_at IS NULL`,
      [grant.userId],
      overrides.runner,
    );
    const acct = account.rows[0];
    if (!acct || acct.status !== "active" || (acct.role !== "user" && acct.role !== "admin")) {
      throw new HttpError(403, "ACCOUNT_UNAVAILABLE", "account is not available");
    }
    const lp = grant.linkPayload;
    if (
      !lp ||
      typeof lp.githubUserId !== "number" ||
      typeof lp.login !== "string" ||
      typeof lp.scopes !== "string" ||
      typeof lp.accessToken !== "string" ||
      lp.accessToken.length === 0
    ) {
      throw invalidGrant();
    }
    const pool = (overrides.poolFactory ?? getPool)();
    try {
      await saveGithubLink({
        pool,
        userId: Number(grant.userId),
        profile: {
          githubUserId: lp.githubUserId,
          login: lp.login,
          avatarUrl: lp.avatarUrl ?? null,
          scopes: lp.scopes,
        },
        accessToken: lp.accessToken,
      });
    } catch (err) {
      if (err instanceof Error && err.message === "GITHUB_ACCOUNT_ALREADY_LINKED") {
        throw new HttpError(409, "ACCOUNT_ALREADY_LINKED", "GitHub account is already linked");
      }
      throw err;
    }
    invalidateReposCacheForUser(grant.userId);
    sendJson(res, 200, { linked: grant.provider, user: { id: grant.userId } });
    return;
  }

  const session = grant.session;
  if (!session) throw invalidGrant();
  const tokenHash = refreshTokenHash(session.refresh_token);

  const verifyActiveAndBind = async (
    activeRunner: QueryRunner,
  ): Promise<{ role: "user" | "admin"; access: Awaited<ReturnType<typeof signAccess>> }> => {
    // T2 P1/R2: Lock & verify the refresh family is live, optionally bind device, and sign the
    // access JWT ALL inside the same row-locked transaction before commit (no post-commit/pre-sign race).
    const rowRes = await query<{ role: string; status: string; refresh_family_id: string }>(
      `SELECT u.role, u.status, rt.family_id::text AS refresh_family_id
         FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id
        WHERE rt.token_hash = $1 AND rt.user_id = $2::bigint
          AND rt.revoked_at IS NULL AND rt.rotated_to_id IS NULL
          AND rt.expires_at > CURRENT_TIMESTAMP
          AND u.deleted_at IS NULL
        FOR UPDATE OF rt
        LIMIT 1`,
      [tokenHash, grant.userId],
      activeRunner,
    );
    const row = rowRes.rows[0];
    if (!row) {
      throw new HttpError(401, "INVALID_GRANT", "session is no longer valid");
    }
    if (row.status !== "active" || (row.role !== "user" && row.role !== "admin")) {
      throw new HttpError(403, "ACCOUNT_UNAVAILABLE", "account is not available");
    }
    if (device) {
      await bindNativeDevice(
        { ...device, userId: grant.userId, rawRefreshToken: session.refresh_token },
        { runner: activeRunner, key: overrides.key, now: overrides.now },
      );
    }
    const access = await signAccess({ sub: grant.userId, role: row.role }, deps.jwtSecret);
    return { role: row.role, access };
  };

  let verified: { role: "user" | "admin"; access: Awaited<ReturnType<typeof signAccess>> };
  try {
    verified = overrides.runner
      ? await verifyActiveAndBind(overrides.runner)
      : await tx((client) => verifyActiveAndBind(client as unknown as QueryRunner));
  } catch (err) {
    if (err instanceof HttpError && err.status !== 401) {
      await logout(session.refresh_token).catch(() => undefined);
    }
    throw err;
  }

  const studioAvailable = deps.studio
    ? deps.studio.access.allows({ id: grant.userId, role: verified.role })
    : false;
  const assistantModeAvailable = assistantModeEnabled({
    isSelfhost: deps.isSelfhostV5,
    userId: grant.userId,
  });
  sendJson(res, 200, {
    user: {
      ...session.user,
      role: verified.role,
      studio_available: studioAvailable,
      assistant_mode_available: assistantModeAvailable,
    },
    access_token: verified.access.token,
    access_exp: verified.access.exp,
    refresh_token: session.refresh_token,
    refresh_exp: session.refresh_exp,
    remember: session.remember,
    lane: "active",
  });
}

// ─── POST /api/auth/native/web-session (OCV5-1274 Native PKCE → WebView handoff) ─

export interface NativeWebSessionOverrides {
  runner?: QueryRunner;
  issueWebSession?: typeof issueVerifiedUserSession;
}

const NATIVE_WEB_SESSION_RATE_LIMIT: RateLimitConfig = {
  scope: "native_web_session",
  windowSeconds: 60,
  max: 30,
};

/**
 * Mint an independent WebView HttpOnly cookie session (`oc_rt` + `oc_session`)
 * for an authenticated native client WITHOUT consuming or rotating the caller's
 * native refresh token (prevents family collision with DPAPI token rotation).
 */
export async function handleNativeWebSession(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: NativeWebSessionOverrides = {},
): Promise<void> {
  await enforceRateLimit(deps, NATIVE_WEB_SESSION_RATE_LIMIT, ctx.clientIp);
  res.setHeader("Cache-Control", "no-store");

  const modeHeader = singleHeader(req, NATIVE_CLIENT_MODE_HEADER);
  if (!modeHeader || modeHeader.trim().toLowerCase() !== "native") {
    throw new HttpError(401, "UNAUTHORIZED", "native client mode required");
  }

  const bearer = getBearerToken(req);
  if (!bearer) {
    throw new HttpError(401, "UNAUTHORIZED", "bearer token required");
  }
  let claims: Awaited<ReturnType<typeof verifyAccess>>;
  try {
    claims = await verifyAccess(bearer, deps.jwtSecret);
  } catch {
    throw new HttpError(401, "UNAUTHORIZED", "invalid or expired token");
  }

  const nativeRefresh = readNativeRefreshHeader(req);
  if (!nativeRefresh) {
    throw new HttpError(401, "UNAUTHORIZED", "native refresh token required");
  }
  let nativeHash: string;
  try {
    nativeHash = refreshTokenHash(nativeRefresh);
  } catch {
    throw new HttpError(401, "UNAUTHORIZED", "invalid native refresh token");
  }

  // Read-only verification: NEVER consume, rotate, or revoke the native refresh token.
  const verifyRes = await query<{ role: string; status: string }>(
    `SELECT u.role, u.status
       FROM refresh_tokens rt
       JOIN users u ON u.id = rt.user_id
      WHERE rt.token_hash = $1
        AND rt.user_id = $2::bigint
        AND rt.revoked_at IS NULL
        AND rt.rotated_to_id IS NULL
        AND rt.expires_at > CURRENT_TIMESTAMP
        AND u.deleted_at IS NULL
      LIMIT 1`,
    [nativeHash, claims.sub],
    overrides.runner,
  );
  const verified = verifyRes.rows[0];
  if (
    !verified ||
    verified.status !== "active" ||
    (verified.role !== "user" && verified.role !== "admin")
  ) {
    throw new HttpError(401, "UNAUTHORIZED", "native session is invalid or revoked");
  }

  const issueFn = overrides.issueWebSession ?? issueVerifiedUserSession;
  let webSession: Awaited<ReturnType<typeof issueVerifiedUserSession>>;
  try {
    webSession = await issueFn(claims.sub, {
      jwtSecret: deps.jwtSecret,
      bindIp: ctx.authBoundIp,
      clientIp: reissueClientIp(req, ctx),
      userAgent: ctx.userAgent ?? undefined,
      // Only replace any existing WebView oc_rt cookie; NEVER pass nativeRefresh.
      replaceRefreshToken: readRefreshCookie(req),
      remember: true,
    });
  } catch (err) {
    if (err instanceof VerifyError) {
      throw new HttpError(401, "UNAUTHORIZED", "account unavailable");
    }
    throw err;
  }

  await applyIssuedSessionCookies(req, res, deps, webSession);
  const nowSec = Math.floor(Date.now() / 1000);
  const sessionTtl = Math.min(Math.max(1, webSession.access_exp - nowSec), 30 * 86400);
  appendOcSessionCookie(req, res, webSession.access_token, sessionTtl);

  sendJson(res, 200, { ok: true, webSessionReady: true });
}

// ─── POST /api/auth/native/authorize (Generic Browser PKCE Authorization) ─────

export interface NativeAuthorizeOverrides {
  runner?: QueryRunner;
  key?: Buffer;
  now?: () => number;
  issueSession?: typeof issueVerifiedUserSession;
  revokeSession?: typeof logout;
}

const NATIVE_AUTHORIZE_RATE_LIMIT: RateLimitConfig = {
  scope: "native_authorize",
  windowSeconds: 60,
  max: 30,
};

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

/**
 * Derive public server origin for `profile_hint`.
 * 1) Always prefer trusted static server config first (never overridable by spoofed Host/Origin).
 * 2) Only when no static config origin is configured (e.g. minimal custom selfhost without
 *    OAuth/email base URLs), fall back to verified same-origin browser `Origin` whose host matches
 *    `X-Forwarded-Host`/`Host` over https (or local loopback), so `deep_link_url` still carries a
 *    valid `profile_hint`.
 */
function resolveNativeProfileHint(deps: CommercialHttpDeps, req?: IncomingMessage): string {
  const candidates = [
    deps.publicOrigin,
    deps.verifyEmailUrlBase,
    deps.resetPasswordUrlBase,
    nativeProfileHintBase(),
  ];
  for (const candidate of candidates) {
    const origin = profileHintFromConfig(candidate);
    if (origin) return origin;
  }
  try {
    const origin = profileHintFromConfig(readLinuxdoConfig().redirectUri);
    if (origin) return origin;
  } catch {
    /* linuxdo OAuth not configured */
  }
  try {
    const origin = profileHintFromConfig(readGithubConfig().redirectUri);
    if (origin) return origin;
  } catch {
    /* github OAuth not configured */
  }
  const rawOrigin = req ? singleHeader(req, "origin") : null;
  if (rawOrigin) {
    try {
      const parsedOrigin = new URL(rawOrigin);
      const allowedScheme =
        parsedOrigin.protocol === "https:" ||
        (parsedOrigin.protocol === "http:" && isLoopbackHost(parsedOrigin.hostname));
      const rawForwardedHost = typeof req?.headers["x-forwarded-host"] === "string"
        ? req.headers["x-forwarded-host"].split(",")[0]?.trim()
        : "";
      const rawHost = typeof req?.headers.host === "string" ? req.headers.host.trim() : "";
      const requestHost = (rawForwardedHost || rawHost).toLowerCase();
      if (allowedScheme && requestHost && parsedOrigin.host.toLowerCase() === requestHost) {
        return parsedOrigin.origin;
      }
    } catch {
      /* ignore malformed Origin header */
    }
  }
  return "";
}

/**
 * Authorize a native client (e.g. Desktop) from an authenticated browser session using PKCE S256.
 * Issues a brand-new independent refresh session family (never rotates or revokes the browser's
 * current session), seals it behind a 60s single-use AEAD auth_code bound to `code_challenge` and
 * `redirect_uri` (deep-link or strict RFC 8252 loopback), and returns callback + fallback URLs.
 */
export async function handleNativeAuthorize(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  overrides: NativeAuthorizeOverrides = {},
): Promise<void> {
  await enforceRateLimit(deps, NATIVE_AUTHORIZE_RATE_LIMIT, ctx.clientIp);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");

  const bearer = getBearerToken(req);
  if (!bearer) {
    throw new HttpError(401, "UNAUTHORIZED", "missing or malformed authorization header");
  }
  let claims: Awaited<ReturnType<typeof verifyAccess>>;
  try {
    claims = await verifyAccess(bearer, deps.jwtSecret);
  } catch {
    throw new HttpError(401, "UNAUTHORIZED", "invalid or expired token");
  }

  const account = await query<{ role: string; status: string }>(
    `SELECT role, status FROM users WHERE id = $1::bigint AND deleted_at IS NULL`,
    [claims.sub],
    overrides.runner,
  );
  const acct = account.rows[0];
  if (!acct || acct.status !== "active" || (acct.role !== "user" && acct.role !== "admin")) {
    throw new HttpError(403, "ACCOUNT_UNAVAILABLE", "account is not available");
  }

  const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      400,
      "INVALID_NATIVE_START",
      "code_challenge, code_challenge_method, redirect_uri and state are required",
    );
  }

  const validated = validateNativeStartParams({
    code_challenge: body.code_challenge,
    code_challenge_method: body.code_challenge_method,
    redirect_uri: body.redirect_uri,
  });
  const rawState = body.state;
  if (!isNativeState(rawState)) {
    throw new HttpError(400, "INVALID_NATIVE_START", "state must match nat_<32 hex>");
  }

  const issueFn = overrides.issueSession ?? issueVerifiedUserSession;
  let session: Awaited<ReturnType<typeof issueVerifiedUserSession>>;
  try {
    session = await issueFn(claims.sub, {
      jwtSecret: deps.jwtSecret,
      bindIp: ctx.authBoundIp,
      clientIp: reissueClientIp(req, ctx),
      userAgent: ctx.userAgent ?? undefined,
      // Always mint an independent refresh family for the native client; NEVER touch browser oc_rt.
      replaceRefreshToken: null,
      remember: true,
    });
  } catch (err) {
    if (err instanceof VerifyError) {
      throw new HttpError(403, "ACCOUNT_UNAVAILABLE", "account is not available");
    }
    throw err;
  }

  let code: string;
  try {
    code = await issueNativeAuthCode(
      {
        provider: "browser",
        kind: "session",
        userId: claims.sub,
        codeChallenge: validated.codeChallenge,
        redirectUri: validated.redirectUri,
        session: {
          refresh_token: session.refresh_token,
          refresh_exp: session.refresh_exp,
          remember: session.remember,
          user: { ...session.user },
        },
      },
      { runner: overrides.runner, key: overrides.key, now: overrides.now },
    );
  } catch (err) {
    await (overrides.revokeSession ?? logout)(session.refresh_token).catch(() => undefined);
    throw err;
  }

  const profileHint = resolveNativeProfileHint(deps, req);
  const callbackUrl = buildNativeCallbackUrl({
    code,
    state: rawState,
    profileHint,
    redirectUri: validated.redirectUri,
  });
  const deepLinkUrl = buildNativeCallbackUrl({
    code,
    state: rawState,
    profileHint,
    redirectUri: NATIVE_REDIRECT_URI,
  });

  sendJson(res, 200, {
    callback_url: callbackUrl,
    deep_link_url: deepLinkUrl,
    code,
    state: rawState,
    profile_hint: profileHint,
    expires_in: Math.floor(NATIVE_AUTH_CODE_TTL_MS / 1000),
  });
}

