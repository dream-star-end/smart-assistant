/**
 * Shared HTTP rate-limit policy defaults & enforcement middleware (`http-middleware`, rank 0).
 */
import { HttpError } from "../http/util.js";
import { rootLogger } from "../logging/logger.js";
import {
  FallbackRateLimiter,
  checkRateLimit,
  recordRateLimitEvent,
  type RateLimitConfig,
  type RateLimitDecision,
  type RateLimitRedis,
} from "./rateLimit.js";

export const DEFAULT_RATE_LIMITS = {
  register: { scope: "register", windowSeconds: 60, max: 5 } satisfies RateLimitConfig,
  login: { scope: "login", windowSeconds: 60, max: 30 } satisfies RateLimitConfig,
  loginIpAccount: { scope: "login_ip_account", windowSeconds: 60, max: 5 } satisfies RateLimitConfig,
  loginEmail: { scope: "login_email", windowSeconds: 1800, max: 20 } satisfies RateLimitConfig,
  requestReset: { scope: "request_reset", windowSeconds: 60, max: 3 } satisfies RateLimitConfig,
  resendVerify: { scope: "resend_verify", windowSeconds: 60, max: 3 } satisfies RateLimitConfig,
  verifyEmail: { scope: "verify_email", windowSeconds: 60, max: 10 } satisfies RateLimitConfig,
  verifyEmailEmail: { scope: "verify_email_email", windowSeconds: 1800, max: 10 } satisfies RateLimitConfig,
  hupiCreate: { scope: "hupi_create", windowSeconds: 3600, max: 10 } satisfies RateLimitConfig,
  refresh: { scope: "refresh", windowSeconds: 60, max: 30 } satisfies RateLimitConfig,
  logout: { scope: "logout", windowSeconds: 60, max: 30 } satisfies RateLimitConfig,
  feedback: { scope: "feedback", windowSeconds: 60, max: 5 } satisfies RateLimitConfig,
  clientErrors: { scope: "client_errors", windowSeconds: 60, max: 30 } satisfies RateLimitConfig,
  responseRating: { scope: "response_rating", windowSeconds: 60, max: 60 } satisfies RateLimitConfig,
};

const _rlFallbacks = new Map<string, FallbackRateLimiter>();
let _lastRlFallbackWarnAt = 0;

function fallbackLimiterFor(cfg: RateLimitConfig): FallbackRateLimiter {
  const key = `${cfg.scope}:${cfg.windowSeconds}:${cfg.max}:${cfg.keyPrefix ?? ""}`;
  let limiter = _rlFallbacks.get(key);
  if (!limiter) {
    const cap = Math.max(1, Math.min(cfg.max, Math.max(2, Math.ceil(cfg.max * 0.6))))
    limiter = new FallbackRateLimiter(cfg.windowSeconds, cap);
    _rlFallbacks.set(key, limiter);
  }
  return limiter;
}

export async function enforceRateLimit(
  deps: { redis: RateLimitRedis },
  cfg: RateLimitConfig,
  identifier: string,
): Promise<void> {
  if (typeof identifier !== "string" || identifier.length === 0 || identifier.length > 256) {
    throw new Error(
      `enforceRateLimit: invalid identifier (length=${typeof identifier === "string" ? identifier.length : "non-string"})`,
    );
  }
  let decision: RateLimitDecision;
  try {
    decision = await checkRateLimit(deps.redis, cfg, identifier);
  } catch (err) {
    const limiter = fallbackLimiterFor(cfg);
    const allowed = limiter.tryAcquire(identifier);
    decision = {
      allowed,
      count: 0,
      limit: limiter.maxPerKey,
      retryAfterSeconds: cfg.windowSeconds,
      key: `fallback:${cfg.scope}`,
    };
    const now = Date.now();
    if (now - _lastRlFallbackWarnAt > 30_000) {
      _lastRlFallbackWarnAt = now;
      rootLogger.warn("rate-limit Redis unavailable; using per-process fallback (degraded, blue-green not aggregated)", {
        scope: cfg.scope,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (!decision.allowed) {
    void recordRateLimitEvent(cfg.scope, identifier, true);
    throw new HttpError(429, "RATE_LIMITED", "too many requests, slow down", {
      extraHeaders: { "Retry-After": decision.retryAfterSeconds },
    });
  }
}
