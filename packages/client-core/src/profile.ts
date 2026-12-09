/**
 * ServerProfile 模型与 (profileId × userId) 双维隔离键（V5 单主干多端统一 §2.3）。
 *
 * 一套客户端可连接多个服务端实例（prod / dogfood / staging / 自定义）。所有本地持久化键名
 * 必须携带 profileId，严禁跨实例混用。本文件只做纯字符串/校验，零 DOM、零 URL 全局。
 *
 * 键格式（与方案 §2.3 一致）：
 *   会话库      ocv5_sessions__${profileId}__${safeUser}
 *   出站日志库  ocv5_dispatches__${profileId}__${safeUser}
 *   refresh     openclaude.rt.${profileId}.${safeUser}
 *   跨标签通道  oc-session-sync:${profileId}:${safeUser}
 *
 * 安全性：
 *  - profileId 白名单 `[A-Za-z0-9][A-Za-z0-9_-]{0,63}` 且禁止 `__`，使 `profileId__user` 可无歧义拆分；
 *  - userId 若已是 `[A-Za-z0-9_-]{1,80}` 原样使用（与历史 `dbNameForUser` 兼容），
 *    否则「清洗前缀 + `~` + 64bit 指纹」——`~` 不在安全字符集，故清洗后的键绝不会与任何
 *    合法原始 id 碰撞，且不同原始 id 不会因清洗归一而互相串号（隐私隔离）。
 */

export type DeployEnv = "prod" | "dogfood" | "staging";

export interface ServerProfile {
  /** "prod" | "dogfood-sg" | 自定义 uuid */
  id: string;
  /** 显示名 */
  name: string;
  /** e.g. "https://claudeai.chat" */
  baseUrl: string;
  /** e.g. "wss://claudeai.chat" */
  wsUrl: string;
  deployEnv: DeployEnv;
  /** Desktop mTLS / 证书钉扎指纹（base64 SHA-256 SPKI） */
  spkiPin?: string;
  isBuiltin: boolean;
  lastBootstrapAt?: number;
}

export class ProfileKeyError extends Error {
  readonly code = "PROFILE_KEY_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "ProfileKeyError";
  }
}

export const DEFAULT_PROFILE_ID = "prod";

export const BUILTIN_PROFILES: readonly ServerProfile[] = Object.freeze([
  Object.freeze({
    id: DEFAULT_PROFILE_ID,
    name: "生产环境",
    baseUrl: "https://claudeai.chat",
    wsUrl: "wss://claudeai.chat",
    deployEnv: "prod" as const,
    isBuiltin: true,
  }),
]);

const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_USER_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SPKI_PIN_RE = /^[A-Za-z0-9+/]{43}=$/;
const ORIGIN_RE = /^(https?|wss?):\/\/((?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/;

export function isValidProfileId(profileId: unknown): profileId is string {
  return typeof profileId === "string" && PROFILE_ID_RE.test(profileId) && !profileId.includes("__");
}

export function assertValidProfileId(profileId: unknown): string {
  if (!isValidProfileId(profileId)) {
    throw new ProfileKeyError(`invalid profileId: ${JSON.stringify(profileId)}`);
  }
  return profileId;
}

/** 64bit（两路 FNV-1a 32）非加密指纹，仅用于清洗后键名的防碰撞后缀。 */
function fingerprint(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 5) | (c >>> 3)), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/** userId → 键安全片段；空值归一为 `anon`。 */
export function safeUserKey(userId: string | null | undefined): string {
  const raw = userId === null || userId === undefined || userId === "" ? "anon" : String(userId);
  if (SAFE_USER_RE.test(raw)) return raw;
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) || "_";
  return `${cleaned}~${fingerprint(raw)}`;
}

export function buildProfileSessionStoreName(profileId: string, userId: string | null | undefined): string {
  return `ocv5_sessions__${assertValidProfileId(profileId)}__${safeUserKey(userId)}`;
}

export function buildProfileDispatchStoreName(profileId: string, userId: string | null | undefined): string {
  return `ocv5_dispatches__${assertValidProfileId(profileId)}__${safeUserKey(userId)}`;
}

export function buildProfileRefreshTokenKey(profileId: string, userId: string | null | undefined): string {
  return `openclaude.rt.${assertValidProfileId(profileId)}.${safeUserKey(userId)}`;
}

export function buildProfileBroadcastChannelName(profileId: string, userId: string | null | undefined): string {
  return `oc-session-sync:${assertValidProfileId(profileId)}:${safeUserKey(userId)}`;
}

interface ParsedOrigin {
  scheme: "http" | "https" | "ws" | "wss";
  host: string;
  port: string | null;
}

function parseOrigin(value: string): ParsedOrigin | null {
  const m = ORIGIN_RE.exec(value);
  if (!m) return null;
  const port = m[3] ?? null;
  if (port !== null && (Number(port) < 1 || Number(port) > 65535)) return null;
  return { scheme: m[1] as ParsedOrigin["scheme"], host: m[2]!.toLowerCase(), port };
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** 仅允许 https/wss，或 loopback 的 http/ws（本地 dev / 隧道）。 */
function isTransportAllowed(o: ParsedOrigin): boolean {
  if (o.scheme === "https" || o.scheme === "wss") return true;
  return isLoopbackHost(o.host);
}

export interface ProfileValidationResult {
  ok: boolean;
  errors: string[];
}

export function validateServerProfile(profile: ServerProfile): ProfileValidationResult {
  const errors: string[] = [];
  if (!isValidProfileId(profile.id)) errors.push("id");
  if (typeof profile.name !== "string" || profile.name.trim().length === 0 || profile.name.length > 80) {
    errors.push("name");
  }
  const base = typeof profile.baseUrl === "string" ? parseOrigin(profile.baseUrl) : null;
  const ws = typeof profile.wsUrl === "string" ? parseOrigin(profile.wsUrl) : null;
  if (!base || (base.scheme !== "https" && base.scheme !== "http") || !isTransportAllowed(base)) {
    errors.push("baseUrl");
  }
  if (!ws || (ws.scheme !== "wss" && ws.scheme !== "ws") || !isTransportAllowed(ws)) {
    errors.push("wsUrl");
  }
  if (base && ws && (base.host !== ws.host || (base.port ?? "") !== (ws.port ?? ""))) {
    errors.push("wsUrl_host_mismatch");
  }
  if (profile.deployEnv !== "prod" && profile.deployEnv !== "dogfood" && profile.deployEnv !== "staging") {
    errors.push("deployEnv");
  }
  if (profile.spkiPin !== undefined && !SPKI_PIN_RE.test(profile.spkiPin)) errors.push("spkiPin");
  if (typeof profile.isBuiltin !== "boolean") errors.push("isBuiltin");
  if (profile.lastBootstrapAt !== undefined && !(Number.isFinite(profile.lastBootstrapAt) && profile.lastBootstrapAt >= 0)) {
    errors.push("lastBootstrapAt");
  }
  return { ok: errors.length === 0, errors };
}

/** 校验失败抛 ProfileKeyError；用户自定义 profile 一律 `isBuiltin=false`（调用方不能自称内置）。 */
export function createCustomProfile(input: Omit<ServerProfile, "isBuiltin">): ServerProfile {
  const profile: ServerProfile = { ...input, isBuiltin: false };
  if (BUILTIN_PROFILES.some((p) => p.id === profile.id)) {
    throw new ProfileKeyError(`profile id collides with builtin: ${profile.id}`);
  }
  const res = validateServerProfile(profile);
  if (!res.ok) throw new ProfileKeyError(`invalid server profile: ${res.errors.join(",")}`);
  return profile;
}

export function findBuiltinProfile(profileId: string): ServerProfile | undefined {
  return BUILTIN_PROFILES.find((p) => p.id === profileId);
}

/** 由 profile 生成 WebSocket 入口（path 以 `/` 开头）。 */
export function buildProfileWsUrl(profile: ServerProfile, path: string): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${profile.wsUrl.replace(/\/+$/, "")}${p}`;
}

/** 由 profile 生成 HTTP API 地址（path 以 `/` 开头）。 */
export function buildProfileApiUrl(profile: ServerProfile, path: string): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${profile.baseUrl.replace(/\/+$/, "")}${p}`;
}
