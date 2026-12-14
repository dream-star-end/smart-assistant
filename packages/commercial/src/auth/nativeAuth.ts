/**
 * Native (Desktop / Mobile) unified auth channel — OCV5-1168 / V5 single-trunk Phase 5B.
 *
 * Opt-in only: a request is "native" iff it carries `X-OpenClaude-Client-Mode: native`
 * (or an explicit `client_mode: "native"` JSON body field / start query param). Everything
 * else keeps the Web security model byte-for-byte (HttpOnly oc_rt / oc_session cookies,
 * oc_oauth_*_state double-factor CSRF cookies, browser-confirmation gate).
 *
 * This module owns:
 *   - native detection + header helpers
 *   - OAuth2 PKCE (S256) + Deep Link start-parameter validation
 *   - one-time `auth_code` issue/consume (32 random bytes, 60s TTL, only sha256 at rest,
 *     bound to code_challenge + userId + redirectUri + provider)
 *   - PKCE verifier check (constant-time)
 */
import type { IncomingMessage } from "node:http";
import { constantTimeEqualUtf8, randomBase64Url, sha256Base64Url } from "../crypto/deviceSignature.js";
import { HttpError } from "../http/util.js";
import {
  consumeNativeRecord,
  putNativeRecord,
  type OAuthProvider,
} from "./oauthPendingStore.js";
import type { QueryRunner } from "../db/queries.js";

export const NATIVE_CLIENT_MODE_HEADER = "x-openclaude-client-mode";
export const NATIVE_REFRESH_HEADER = "x-openclaude-refresh-token";
export const NATIVE_REAUTH_PROOF_HEADER = "x-openclaude-reauth-proof";
/** The canonical Deep Link callback target. Exact string match — no prefix / normalization tricks. */
export const NATIVE_REDIRECT_URI = "openclaude://auth/callback";
/** RFC 8252 strict IPv4 loopback callback: http://127.0.0.1:<1024..65535>/auth/callback */
const NATIVE_LOOPBACK_REDIRECT_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/auth\/callback$/;
/** Native OAuth states carry this prefix so callbacks route without a pending peek. */
export const NATIVE_STATE_PREFIX = "nat_";
export const NATIVE_AUTH_CODE_TTL_MS = 60_000;

/**
 * Strict allowlist for native PKCE callback URIs:
 *   1. Exact Deep Link `openclaude://auth/callback`
 *   2. RFC 8252 strict loopback `http://127.0.0.1:<port>/auth/callback` where port is an integer
 *      in 1024..65535, no userinfo/query/hash, exact `/auth/callback` path, and hostname === `127.0.0.1`
 *      (rejects `localhost`, `0.0.0.0`, IPv6, `https:`, non-standard paths, and normalization tricks).
 */
export function isAllowedNativeRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string") return false;
  if (uri === NATIVE_REDIRECT_URI) return true;
  const m = NATIVE_LOOPBACK_REDIRECT_RE.exec(uri);
  if (!m) return false;
  const port = Number(m[1]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
  try {
    const parsed = new URL(uri);
    return (
      parsed.protocol === "http:" &&
      parsed.hostname === "127.0.0.1" &&
      parsed.port === String(port) &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/auth/callback" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.href === uri
    );
  } catch {
    return false;
  }
}

/** RFC 7636 S256: SHA-256 is 32 bytes → canonical unpadded base64url is ALWAYS 43 chars. */
const CODE_CHALLENGE_S256_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const AUTH_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REFRESH_TOKEN_CHARS = 2048;

/** Exactly one occurrence of `name` in the raw header list (rejects smuggled duplicates). */
export function singleHeader(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (typeof value !== "string") return null;
  // Node joins duplicate singleton headers; rawHeaders is the authority on how many were sent.
  if (Array.isArray(req.rawHeaders)) {
    let count = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i]?.toLowerCase() === name) count++;
    if (count !== 1) return null;
  }
  return value;
}

/** `X-OpenClaude-Client-Mode: native` or `body.client_mode === "native"`. Web requests → false. */
export function isNativeClientMode(req: IncomingMessage, body?: unknown): boolean {
  const header = req.headers[NATIVE_CLIENT_MODE_HEADER];
  if (typeof header === "string" && header.trim().toLowerCase() === "native") return true;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return (body as Record<string, unknown>).client_mode === "native";
  }
  return false;
}

/** Refresh token from `X-OpenClaude-Refresh-Token` (native only; null when absent / malformed). */
export function readNativeRefreshHeader(req: IncomingMessage): string | null {
  const value = singleHeader(req, NATIVE_REFRESH_HEADER);
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REFRESH_TOKEN_CHARS) return null;
  return trimmed;
}

/** Canonical 43-char base64url SHA-256 digest (rejects wrong length AND illegal trailing bits). */
export function isValidCodeChallenge(v: unknown): v is string {
  if (typeof v !== "string" || !CODE_CHALLENGE_S256_RE.test(v)) return false;
  const decoded = Buffer.from(v, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === v;
}
export function isValidCodeVerifier(v: unknown): v is string {
  return typeof v === "string" && CODE_VERIFIER_RE.test(v);
}
export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

export interface NativeStartParams {
  codeChallenge: string;
  redirectUri: string;
}

/** Strict start-parameter validation; any deviation → 400 (never redirects anywhere else). */
export function validateNativeStartParams(input: {
  code_challenge?: unknown;
  code_challenge_method?: unknown;
  redirect_uri?: unknown;
}): NativeStartParams {
  if (input.code_challenge_method !== "S256") {
    throw new HttpError(400, "INVALID_NATIVE_START", "code_challenge_method must be S256");
  }
  if (!isValidCodeChallenge(input.code_challenge)) {
    throw new HttpError(400, "INVALID_NATIVE_START", "code_challenge must be a canonical 43-char base64url SHA-256 digest");
  }
  if (!isAllowedNativeRedirectUri(input.redirect_uri)) {
    throw new HttpError(400, "INVALID_NATIVE_START", "redirect_uri is not allowed");
  }
  return { codeChallenge: input.code_challenge, redirectUri: input.redirect_uri };
}

/** Read the native start parameters from a URLSearchParams (GET start). */
export function nativeStartParamsFromQuery(q: URLSearchParams): NativeStartParams {
  const one = (k: string): string | null => {
    const all = q.getAll(k);
    return all.length === 1 ? (all[0] ?? null) : null; // duplicate params are ambiguous → reject
  };
  return validateNativeStartParams({
    code_challenge: one("code_challenge") ?? undefined,
    code_challenge_method: one("code_challenge_method") ?? undefined,
    redirect_uri: one("redirect_uri") ?? undefined,
  });
}

const NATIVE_STATE_RE = /^nat_[0-9a-f]{32}$/;
export function isNativeState(state: unknown): state is string {
  return typeof state === "string" && NATIVE_STATE_RE.test(state);
}

/** Server public origin for `profile_hint`: derived from configured redirect URI, never from Host. */
export function profileHintFromConfig(configuredCallbackUrl: string | undefined): string {
  if (!configuredCallbackUrl) return "";
  try {
    const u = new URL(configuredCallbackUrl);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : "";
  } catch {
    return "";
  }
}

export interface NativeCodeSession {
  refresh_token: string;
  refresh_exp: number;
  remember: boolean;
  user: Record<string, unknown>;
}

/** Deferred GitHub link payload: stored AEAD-encrypted behind the 60s auth_code until PKCE exchange. */
export interface NativeGithubLinkPayload {
  githubUserId: number;
  login: string;
  avatarUrl: string | null;
  scopes: string;
  accessToken: string;
}

export interface NativeAuthCodePayload {
  provider: OAuthProvider;
  /** "session" → exchange issues tokens; "link" → exchange verifies PKCE + caller then persists link. */
  kind: "session" | "link";
  userId: string;
  codeChallenge: string;
  redirectUri: string;
  session?: NativeCodeSession;
  linkPayload?: NativeGithubLinkPayload;
}

export interface NativeCodeStoreOpts {
  runner?: QueryRunner;
  key?: Buffer;
  now?: () => number;
}

/** Issue a one-time auth_code. Only sha256(namespace:code) is stored; payload is AEAD-encrypted. */
export async function issueNativeAuthCode(payload: NativeAuthCodePayload, opts: NativeCodeStoreOpts = {}): Promise<string> {
  const code = randomBase64Url(32);
  await putNativeRecord({
    namespace: "native_code",
    id: code,
    payload: payload as unknown as Record<string, unknown>,
    ttlMs: NATIVE_AUTH_CODE_TTL_MS,
    runner: opts.runner,
    key: opts.key,
    now: opts.now,
  });
  return code;
}

/** Atomically consume an auth_code (replay / expiry / malformed → null). */
export async function consumeNativeAuthCode(code: unknown, opts: NativeCodeStoreOpts = {}): Promise<NativeAuthCodePayload | null> {
  if (typeof code !== "string" || !AUTH_CODE_RE.test(code)) return null;
  const raw = await consumeNativeRecord({ namespace: "native_code", id: code, runner: opts.runner, key: opts.key });
  if (!raw) return null;
  const p = raw as Partial<NativeAuthCodePayload>;
  if (
    typeof p.provider !== "string" || !/^[a-z]{1,16}$/.test(p.provider) ||
    (p.kind !== "session" && p.kind !== "link") ||
    typeof p.userId !== "string" ||
    !isValidCodeChallenge(p.codeChallenge) ||
    !isAllowedNativeRedirectUri(p.redirectUri)
  ) {
    return null;
  }
  return p as NativeAuthCodePayload;
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) === challenge, compared in constant time. */
export function verifyPkceS256(codeVerifier: unknown, codeChallenge: string): boolean {
  if (!isValidCodeVerifier(codeVerifier)) return false;
  return constantTimeEqualUtf8(sha256Base64Url(codeVerifier), codeChallenge);
}

/** Callback success URL (deep-link or validated RFC 8252 loopback). */
export function buildNativeCallbackUrl(params: {
  code: string;
  state: string;
  profileHint: string;
  redirectUri?: string;
}): string {
  const base = params.redirectUri ?? NATIVE_REDIRECT_URI;
  if (!isAllowedNativeRedirectUri(base)) {
    throw new HttpError(400, "INVALID_NATIVE_START", "redirect_uri is not allowed");
  }
  const q = new URLSearchParams({ code: params.code, state: params.state });
  if (params.profileHint) q.set("profile_hint", params.profileHint);
  return `${base}?${q.toString()}`;
}

/** Callback failure URL (no secrets; `error` is a short code from a fixed set). */
export function buildNativeErrorUrl(params: {
  error: string;
  state: string;
  profileHint?: string;
  redirectUri?: string;
}): string {
  const base = params.redirectUri ?? NATIVE_REDIRECT_URI;
  if (!isAllowedNativeRedirectUri(base)) {
    throw new HttpError(400, "INVALID_NATIVE_START", "redirect_uri is not allowed");
  }
  const q = new URLSearchParams({ error: params.error, state: params.state });
  if (params.profileHint) q.set("profile_hint", params.profileHint);
  return `${base}?${q.toString()}`;
}
