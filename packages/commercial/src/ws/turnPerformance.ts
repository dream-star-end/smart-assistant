import type { Pool } from "pg";

import { controlPlaneIdentity } from "../admin/observabilityIdentity.js";
import type { QueryRunner } from "../db/queries.js";
import { recordProductFrictionEvent } from "../productFriction/events.js";

export type FirstVisibleKind = "thinking" | "text" | "tool" | "agent" | "other";
export type ResponseMilestoneKind = "thinking" | "text";

export type TelemetryBrowserFamily =
  | "edge"
  | "firefox"
  | "chrome_ios"
  | "chrome"
  | "safari"
  | "other";

export type TelemetryDeviceClass = "desktop" | "mobile" | "tablet" | "unknown";

export type TelemetryClientDeviceClass = "desktop" | "tablet" | "mobile";

export type TelemetryVisibilityBucket = "foreground" | "background_tainted";

export type ClientTelemetryContext = {
  browserFamily: TelemetryBrowserFamily | null;
  deviceClass: TelemetryDeviceClass | null;
  clientDeviceClass?: TelemetryClientDeviceClass | null;
};

const MAX_USER_AGENT_PARSE_CHARS = 512;
const DEFAULT_MILESTONE_MAX_ENTRIES = 2048;
const MILESTONE_REDIS_KEY_PREFIX = "oc:turn:milestone:";
const MILESTONE_CLIENT_DC_REDIS_PREFIX = "oc:turn:milestone:client_dc:";
const MILESTONE_REDIS_TTL_SEC = 1800;
const MILESTONE_REDIS_TIMEOUT_MS = 50;

const TELEMETRY_BROWSER_FAMILIES: ReadonlySet<string> = new Set<TelemetryBrowserFamily>([
  "edge",
  "firefox",
  "chrome_ios",
  "chrome",
  "safari",
  "other",
]);

const TELEMETRY_CLIENT_DEVICE_CLASSES: ReadonlySet<string> = new Set<TelemetryClientDeviceClass>([
  "desktop",
  "tablet",
  "mobile",
]);

const TELEMETRY_DEVICE_CLASSES: ReadonlySet<string> = new Set<TelemetryDeviceClass>([
  "desktop",
  "mobile",
  "tablet",
  "unknown",
]);

function sanitizeBrowserFamily(value: unknown): TelemetryBrowserFamily | null {
  return typeof value === "string" && TELEMETRY_BROWSER_FAMILIES.has(value)
    ? value as TelemetryBrowserFamily
    : null;
}

/** Strict allowlist for client-provided `clientDeviceClass` (`desktop | tablet | mobile`). */
export function sanitizeDeviceClass(raw: unknown): TelemetryClientDeviceClass | null {
  return typeof raw === "string" && TELEMETRY_CLIENT_DEVICE_CLASSES.has(raw)
    ? raw as TelemetryClientDeviceClass
    : null;
}

function sanitizeStoredDeviceClass(value: unknown): TelemetryDeviceClass | null {
  return typeof value === "string" && TELEMETRY_DEVICE_CLASSES.has(value)
    ? value as TelemetryDeviceClass
    : null;
}

export function sanitizeVisibilityBucket(raw: unknown): TelemetryVisibilityBucket | null {
  return raw === "foreground" || raw === "background_tainted" ? raw : null;
}

export function resolveTurnVisibilityBucket(input: {
  visibilityBucket?: unknown;
  code?: unknown;
  path?: unknown;
  reason?: unknown;
  wasHidden?: unknown;
  backgroundAtFrame?: unknown;
  backgroundTainted?: unknown;
}): TelemetryVisibilityBucket {
  const explicit = sanitizeVisibilityBucket(input.visibilityBucket);
  if (explicit) return explicit;
  if (
    input.backgroundTainted === true ||
    input.wasHidden === true ||
    input.backgroundAtFrame === true ||
    input.code === "FIRST_TEXT_PAINT_AFTER_BACKGROUND"
  ) {
    return "background_tainted";
  }
  if (
    typeof input.path === "string" &&
    (input.path === "background_tainted" || input.path.startsWith("hidden_"))
  ) {
    return "background_tainted";
  }
  if (
    typeof input.reason === "string" &&
    input.reason.startsWith("hidden_") &&
    input.reason !== "hidden_0s"
  ) {
    return "background_tainted";
  }
  return "foreground";
}

export type CorrelatedFirstTextPaintTelemetry = {
  traceId: string;
  sessionId: string;
  visibilityBucket: TelemetryVisibilityBucket;
  includeInForegroundPercentiles: boolean;
  firstTextFrameMs: number | null;
  firstTextPaintMs: number;
  pureForegroundPaintMs: number | null;
  frameToPaintOverheadMs: number | null;
  deviceClass: TelemetryDeviceClass | null;
  browserFamily: TelemetryBrowserFamily | null;
};

export function correlateFirstTextFrameAndPaint(input: {
  traceId: string;
  sessionId: string;
  paintLatencyMs: number;
  frameLatencyMs?: number | null;
  frameVisibilityBucket?: TelemetryVisibilityBucket | null;
  paintVisibilityBucket?: TelemetryVisibilityBucket | null;
  paintCode?: string | null;
  paintPath?: string | null;
  paintReason?: string | null;
  wasHidden?: boolean | null;
  deviceClass?: TelemetryDeviceClass | null;
  browserFamily?: TelemetryBrowserFamily | null;
}): CorrelatedFirstTextPaintTelemetry {
  const safePaintMs = Math.max(0, Math.trunc(input.paintLatencyMs));
  const safeFrameMs =
    typeof input.frameLatencyMs === "number" && Number.isFinite(input.frameLatencyMs)
      ? Math.max(0, Math.trunc(input.frameLatencyMs))
      : null;
  const paintBucket = resolveTurnVisibilityBucket({
    visibilityBucket: input.paintVisibilityBucket,
    code: input.paintCode,
    path: input.paintPath,
    reason: input.paintReason,
    wasHidden: input.wasHidden,
  });
  const tainted =
    input.frameVisibilityBucket === "background_tainted" || paintBucket === "background_tainted";
  const visibilityBucket: TelemetryVisibilityBucket = tainted ? "background_tainted" : "foreground";
  return {
    traceId: input.traceId,
    sessionId: input.sessionId,
    visibilityBucket,
    includeInForegroundPercentiles: !tainted,
    firstTextFrameMs: safeFrameMs,
    firstTextPaintMs: safePaintMs,
    pureForegroundPaintMs: tainted ? null : safePaintMs,
    frameToPaintOverheadMs: safeFrameMs !== null ? Math.max(0, safePaintMs - safeFrameMs) : null,
    deviceClass: sanitizeStoredDeviceClass(input.deviceClass),
    browserFamily: sanitizeBrowserFamily(input.browserFamily),
  };
}

/**
 * Reduce an HTTP User-Agent header to the closed browser_family / device_class
 * allowlists used by product_friction_events (OCV5-40).
 *
 * Bounded to MAX_USER_AGENT_PARSE_CHARS before inspection and never returns
 * raw header substrings so no PII or version fingerprints can leak into storage.
 * Absent/empty headers yield null/null to preserve backward compatibility.
 */
export function parseClientTelemetryFromUserAgent(userAgent: unknown): ClientTelemetryContext {
  const raw = typeof userAgent === "string"
    ? userAgent
    : Array.isArray(userAgent) && typeof userAgent[0] === "string"
      ? userAgent[0]
      : "";
  const bounded = raw.slice(0, MAX_USER_AGENT_PARSE_CHARS).trim();
  if (bounded.length === 0) {
    return { browserFamily: null, deviceClass: null };
  }

  // Keep browser_family classification identical to packages/web-react/src/lib/clientFriction.ts
  // (`browserFamily()`) so server FIRST_TEXT_FRAME/FIRST_THINKING_FRAME and client
  // FIRST_TEXT_PAINT bucket every User-Agent identically.
  // Note: server device_class is UA-derived because the WS HTTP upgrade has no
  // viewport width, whereas client FIRST_TEXT_PAINT derives device_class via matchMedia.
  let browserFamily: TelemetryBrowserFamily = "other";
  if (/Edg\//.test(bounded)) browserFamily = "edge";
  else if (/Firefox\//.test(bounded)) browserFamily = "firefox";
  else if (/CriOS\//.test(bounded)) browserFamily = "chrome_ios";
  else if (/Chrome\//.test(bounded)) browserFamily = "chrome";
  else if (/Safari\//.test(bounded)) browserFamily = "safari";

  let deviceClass: TelemetryDeviceClass = "unknown";
  if (
    /\biPad\b|\bTablet\b|\bPlayBook\b|\bSilk\b/i.test(bounded) ||
    (/\bAndroid\b/i.test(bounded) && !/\bMobile\b/i.test(bounded))
  ) {
    deviceClass = "tablet";
  } else if (/\biPhone\b|\biPod\b|\bMobile\b|\bAndroid\b|\bWindows Phone\b/i.test(bounded)) {
    deviceClass = "mobile";
  } else if (/\bWindows NT\b|\bMacintosh\b|\bMac OS X\b|\bX11\b|\bLinux\b|\bCrOS\b/i.test(bounded)) {
    deviceClass = "desktop";
  }

  return { browserFamily, deviceClass };
}

export type ResponseVisibilityMilestones = {
  traceId: string;
  sessionId: string | null;
  hasThinking: boolean;
  hasText: boolean;
  isFinal: boolean;
};

/** Per-turn response milestones. Unlike first-visible, thinking and text are
 * independent clocks: a plan/tool frame must not prevent either from being recorded. */
export function extractResponseVisibilityMilestones(raw: unknown): ResponseVisibilityMilestones | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const frame = raw as {
    type?: unknown;
    traceId?: unknown;
    peer?: unknown;
    blocks?: unknown;
    isFinal?: unknown;
  };
  const traceId = String(frame.traceId ?? "");
  if (frame.type !== "outbound.message" || !/^[0-9a-f]{32}$/.test(traceId)) return null;
  let hasThinking = false;
  let hasText = false;
  if (Array.isArray(frame.blocks)) {
    for (const block of frame.blocks) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const typed = block as { kind?: unknown; text?: unknown };
      if (typeof typed.text !== "string" || typed.text.trim().length === 0) continue;
      if (typed.kind === "thinking") hasThinking = true;
      if (typed.kind === "text") hasText = true;
    }
  }
  const peer = frame.peer && typeof frame.peer === "object" && !Array.isArray(frame.peer)
    ? frame.peer as { id?: unknown }
    : null;
  const sessionId = typeof peer?.id === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(peer.id)
    ? peer.id
    : null;
  return { traceId, sessionId, hasThinking, hasText, isFinal: frame.isFinal === true };
}

type ResponseMilestoneStart = {
  startedAtMs: number;
  sessionId: string;
  model: string | null;
  userId: bigint;
  browserFamily: TelemetryBrowserFamily | null;
  deviceClass: TelemetryDeviceClass | null;
  clientDeviceClass: TelemetryClientDeviceClass | null;
  nonBrowser: boolean;
  visibilityBucket: TelemetryVisibilityBucket | null;
  visibilityReason: string | null;
  firstTextFrameMs: number | null;
  pendingDeviceHydration?: Promise<void>;
  seen: Partial<Record<ResponseMilestoneKind, true>>;
};

export function recordTurnResponseMilestone(
  pool: Pool | undefined,
  warn: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
  input: {
    traceId: string;
    sessionId: string;
    model: string | null;
    userId: bigint;
    kind: ResponseMilestoneKind;
    latencyMs: number;
    browserFamily?: TelemetryBrowserFamily | null;
    deviceClass?: TelemetryDeviceClass | null;
    visibilityBucket?: TelemetryVisibilityBucket | null;
    visibilityReason?: string | null;
  },
): void {
  if (
    !pool ||
    !/^[0-9a-f]{32}$/.test(input.traceId) ||
    !/^[A-Za-z0-9_-]{1,96}$/.test(input.sessionId)
  ) return;
  const stage = input.kind === "thinking" ? "first_thinking_frame" : "first_text_frame";
  const code = input.kind === "thinking" ? "FIRST_THINKING_FRAME" : "FIRST_TEXT_FRAME";
  const bucket = sanitizeVisibilityBucket(input.visibilityBucket);
  void recordProductFrictionEvent({
    correlation: input.traceId,
    userId: input.userId,
    surface: "webchat",
    stage,
    code,
    outcome: "succeeded",
    latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
    model: input.model,
    browserFamily: sanitizeBrowserFamily(input.browserFamily),
    deviceClass: sanitizeStoredDeviceClass(input.deviceClass),
    traceId: input.traceId,
    sessionId: input.sessionId,
    ...(bucket ? { path: bucket } : {}),
    ...(input.visibilityReason ? { reason: input.visibilityReason } : {}),
  }, pool as unknown as QueryRunner).catch((err) => {
    warn?.("turn response milestone record failed", { kind: input.kind, err: String(err) });
  });
}

export type TurnMilestoneRedisClient = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", ttlSeconds: number): Promise<unknown>;
  setnx?(key: string, value: string): Promise<number>;
  expire?(key: string, ttlSeconds: number): Promise<unknown>;
  hsetnx?(key: string, field: string, value: string): Promise<number>;
};

type SerializedMilestoneStart = {
  startedAtMs: number;
  sessionId: string;
  model: string | null;
  userId: string;
  browserFamily: TelemetryBrowserFamily | null;
  deviceClass: TelemetryDeviceClass | null;
  clientDeviceClass?: TelemetryClientDeviceClass | null;
  nonBrowser?: boolean;
  visibilityBucket?: TelemetryVisibilityBucket | null;
  visibilityReason?: string | null;
  firstTextFrameMs?: number | null;
};

type SerializedSessionClientDevice = {
  clientDeviceClass: TelemetryClientDeviceClass;
  browserFamily: TelemetryBrowserFamily | null;
};

function milestoneRedisKey(traceId: string): string {
  return `${MILESTONE_REDIS_KEY_PREFIX}${traceId}`;
}

function milestoneSeenRedisKey(traceId: string): string {
  return `${MILESTONE_REDIS_KEY_PREFIX}${traceId}:seen`;
}

function sessionClientDeviceRedisKey(sessionId: string): string {
  return `${MILESTONE_CLIENT_DC_REDIS_PREFIX}${sessionId}`;
}

async function withRedisTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("redis milestone timeout")), MILESTONE_REDIS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function mergeMonotonicVisibilityBucket(
  current: TelemetryVisibilityBucket | null,
  incoming: TelemetryVisibilityBucket | null,
): TelemetryVisibilityBucket | null {
  if (current === "background_tainted" || incoming === "background_tainted") {
    return "background_tainted";
  }
  return incoming ?? current;
}

function extractFrameVisibilityHint(raw: unknown): {
  bucket: TelemetryVisibilityBucket | null;
  reason: string | null;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { bucket: null, reason: null };
  }
  const frame = raw as {
    visibilityBucket?: unknown;
    backgroundTainted?: unknown;
    visibilityReason?: unknown;
  };
  const explicit = sanitizeVisibilityBucket(frame.visibilityBucket);
  const bucket = explicit ?? (frame.backgroundTainted === true ? "background_tainted" : null);
  const reason = typeof frame.visibilityReason === "string" ? frame.visibilityReason : null;
  return { bucket, reason };
}

/** Connection-local bounded tracker with optional Redis L2 fallback across WS reconnects.
 * Starts are created only from trusted inbound turns, so outbound fan-out cannot forge latency. */
export class TurnResponseMilestoneTracker {
  private readonly starts = new Map<string, ResponseMilestoneStart>();
  private readonly completedFrames = new Map<
    string,
    {
      firstTextFrameMs: number | null;
      visibilityBucket: TelemetryVisibilityBucket | null;
      deviceClass: TelemetryDeviceClass | null;
      browserFamily: TelemetryBrowserFamily | null;
    }
  >();
  private readonly sessionClientDeviceClass = new Map<string, TelemetryClientDeviceClass>();
  private readonly defaultClientTelemetry: ClientTelemetryContext;
  private connectionClientDeviceClass: TelemetryClientDeviceClass | null;

  constructor(
    private readonly maxEntries = DEFAULT_MILESTONE_MAX_ENTRIES,
    defaultClientTelemetry?: Partial<ClientTelemetryContext> & { clientDeviceClass?: unknown },
    private readonly redis?: TurnMilestoneRedisClient,
  ) {
    const clientDc = sanitizeDeviceClass(defaultClientTelemetry?.clientDeviceClass);
    this.connectionClientDeviceClass = clientDc;
    this.defaultClientTelemetry = {
      browserFamily: sanitizeBrowserFamily(defaultClientTelemetry?.browserFamily),
      deviceClass: clientDc ?? sanitizeStoredDeviceClass(defaultClientTelemetry?.deviceClass),
      clientDeviceClass: clientDc,
    };
  }

  private rememberSessionDeviceClass(sessionId: string, dc: TelemetryClientDeviceClass): void {
    if (this.sessionClientDeviceClass.has(sessionId)) {
      this.sessionClientDeviceClass.delete(sessionId);
    } else if (this.sessionClientDeviceClass.size >= this.maxEntries) {
      const oldest = this.sessionClientDeviceClass.keys().next().value as string | undefined;
      if (oldest) this.sessionClientDeviceClass.delete(oldest);
    }
    this.sessionClientDeviceClass.set(sessionId, dc);
  }

  private async persistSessionClientDeviceToRedis(
    sessionId: string,
    clientDeviceClass: TelemetryClientDeviceClass,
    browserFamily: TelemetryBrowserFamily | null,
  ): Promise<void> {
    if (!this.redis || !/^[A-Za-z0-9_-]{1,96}$/.test(sessionId)) return;
    try {
      const payload: SerializedSessionClientDevice = { clientDeviceClass, browserFamily };
      await withRedisTimeout(
        this.redis.set(
          sessionClientDeviceRedisKey(sessionId),
          JSON.stringify(payload),
          "EX",
          MILESTONE_REDIS_TTL_SEC,
        ),
      );
    } catch {
      /* silent degrade on Redis error/timeout */
    }
  }

  private async readSessionClientDeviceFromRedis(
    sessionId: string,
  ): Promise<SerializedSessionClientDevice | null> {
    if (!this.redis || !/^[A-Za-z0-9_-]{1,96}$/.test(sessionId)) return null;
    try {
      const raw = await withRedisTimeout(this.redis.get(sessionClientDeviceRedisKey(sessionId)));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SerializedSessionClientDevice>;
      const dc = sanitizeDeviceClass(parsed.clientDeviceClass);
      if (!dc) return null;
      return {
        clientDeviceClass: dc,
        browserFamily: sanitizeBrowserFamily(parsed.browserFamily),
      };
    } catch {
      return null;
    }
  }

  /**
   * Authoritatively record `clientDeviceClass` on this connection (and optional session(s)),
   * upgrading any in-flight browser starts that lack an explicit per-turn `clientDeviceClass`
   * so narrow desktop viewports and WS reconnects never fall back to UA-derived desktop or NULL.
   */
  reportClientDeviceClass(
    rawClientDeviceClass: unknown,
    sessionId?: string | readonly string[],
  ): TelemetryClientDeviceClass | null {
    const dc = sanitizeDeviceClass(rawClientDeviceClass);
    if (!dc) return null;
    this.connectionClientDeviceClass = dc;
    const singleSession = typeof sessionId === "string" ? sessionId : undefined;
    const targetSessions =
      typeof sessionId === "string"
        ? [sessionId]
        : Array.isArray(sessionId)
          ? sessionId.slice(0, 16)
          : [];
    for (const sid of targetSessions) {
      if (!/^[A-Za-z0-9_-]{1,96}$/.test(sid)) continue;
      this.rememberSessionDeviceClass(sid, dc);
      void this.persistSessionClientDeviceToRedis(
        sid,
        dc,
        this.defaultClientTelemetry.browserFamily,
      );
    }
    for (const [traceId, entry] of this.starts) {
      if (entry.nonBrowser || entry.clientDeviceClass !== null) continue;
      if (singleSession && entry.sessionId !== singleSession) continue;
      entry.clientDeviceClass = dc;
      entry.deviceClass = dc;
      if (this.redis) void this.persistStartToRedis(traceId, entry);
    }
    return dc;
  }

  taintVisibility(
    ref: { traceId?: string; sessionId?: string },
    reason = "background_before_frame",
  ): void {
    for (const [traceId, entry] of this.starts) {
      if (ref.traceId && traceId !== ref.traceId) continue;
      if (ref.sessionId && entry.sessionId !== ref.sessionId) continue;
      if (entry.nonBrowser) continue;
      entry.visibilityBucket = "background_tainted";
      entry.visibilityReason ??= reason;
      if (this.redis) void this.persistStartToRedis(traceId, entry);
    }
  }

  private setL1Start(traceId: string, entry: ResponseMilestoneStart): void {
    if (!this.starts.has(traceId) && this.starts.size >= this.maxEntries) {
      const oldest = this.starts.keys().next().value as string | undefined;
      if (oldest) this.starts.delete(oldest);
    }
    this.starts.set(traceId, entry);
  }

  private async persistStartToRedis(traceId: string, entry: ResponseMilestoneStart): Promise<void> {
    if (!this.redis) return;
    try {
      const payload: SerializedMilestoneStart = {
        startedAtMs: entry.startedAtMs,
        sessionId: entry.sessionId,
        model: entry.model,
        userId: entry.userId.toString(),
        browserFamily: entry.browserFamily,
        deviceClass: entry.deviceClass,
        clientDeviceClass: entry.clientDeviceClass,
        nonBrowser: entry.nonBrowser,
        visibilityBucket: entry.visibilityBucket,
        visibilityReason: entry.visibilityReason,
        firstTextFrameMs: entry.firstTextFrameMs,
      };
      await withRedisTimeout(
        this.redis.set(milestoneRedisKey(traceId), JSON.stringify(payload), "EX", MILESTONE_REDIS_TTL_SEC),
      );
    } catch {
      /* silent degrade: Redis jitter/timeout must never impact WS frame delivery */
    }
  }

  private async hydrateDeviceAndPersistStart(
    traceId: string,
    entry: ResponseMilestoneStart,
  ): Promise<void> {
    if (!entry.nonBrowser && entry.clientDeviceClass === null) {
      const cached = await this.readSessionClientDeviceFromRedis(entry.sessionId);
      if (cached && entry.clientDeviceClass === null) {
        entry.clientDeviceClass = cached.clientDeviceClass;
        entry.deviceClass = cached.clientDeviceClass;
        entry.browserFamily ??= cached.browserFamily;
        this.rememberSessionDeviceClass(entry.sessionId, cached.clientDeviceClass);
        this.connectionClientDeviceClass ??= cached.clientDeviceClass;
      }
    }
    await this.persistStartToRedis(traceId, entry);
  }

  /** Returns true if this connection claimed the milestone (or Redis degraded/unavailable). */
  private async claimMilestoneSeenInRedis(traceId: string, kind: ResponseMilestoneKind): Promise<boolean> {
    if (!this.redis) return true;
    try {
      const seenKey = milestoneSeenRedisKey(traceId);
      if (typeof this.redis.hsetnx === "function") {
        const added = await withRedisTimeout(this.redis.hsetnx(seenKey, kind, "1"));
        if (typeof this.redis.expire === "function") {
          void withRedisTimeout(this.redis.expire(seenKey, MILESTONE_REDIS_TTL_SEC)).catch(() => {});
        }
        return added === 1;
      }
      if (typeof this.redis.setnx === "function") {
        const fieldKey = `${seenKey}:${kind}`;
        const added = await withRedisTimeout(this.redis.setnx(fieldKey, "1"));
        if (typeof this.redis.expire === "function") {
          void withRedisTimeout(this.redis.expire(fieldKey, MILESTONE_REDIS_TTL_SEC)).catch(() => {});
        }
        return added === 1;
      }
      return true;
    } catch {
      return true;
    }
  }

  private async loadStartFromRedis(traceId: string): Promise<ResponseMilestoneStart | null> {
    if (!this.redis) return null;
    const rawJson = await withRedisTimeout(this.redis.get(milestoneRedisKey(traceId)));
    if (!rawJson) return null;
    const parsed = JSON.parse(rawJson) as Partial<SerializedMilestoneStart>;
    if (
      typeof parsed.startedAtMs !== "number" ||
      !Number.isFinite(parsed.startedAtMs) ||
      typeof parsed.sessionId !== "string" ||
      typeof parsed.userId !== "string" ||
      !/^\d+$/.test(parsed.userId)
    ) {
      return null;
    }
    const nonBrowser = parsed.nonBrowser === true;
    let clientDc = nonBrowser ? null : sanitizeDeviceClass(parsed.clientDeviceClass);
    let sessionCachedBrowser: TelemetryBrowserFamily | null = null;
    if (!nonBrowser && !clientDc) {
      clientDc =
        this.sessionClientDeviceClass.get(parsed.sessionId) ?? this.connectionClientDeviceClass;
      if (!clientDc) {
        const redisSessionDc = await this.readSessionClientDeviceFromRedis(parsed.sessionId);
        if (redisSessionDc) {
          clientDc = redisSessionDc.clientDeviceClass;
          sessionCachedBrowser = redisSessionDc.browserFamily;
        }
      }
    }
    if (clientDc) {
      this.rememberSessionDeviceClass(parsed.sessionId, clientDc);
      this.connectionClientDeviceClass ??= clientDc;
    }
    const browserFamily = nonBrowser
      ? null
      : (sanitizeBrowserFamily(parsed.browserFamily) ??
        sessionCachedBrowser ??
        this.defaultClientTelemetry.browserFamily);
    const deviceClass = nonBrowser
      ? null
      : (clientDc ??
        sanitizeStoredDeviceClass(parsed.deviceClass) ??
        this.defaultClientTelemetry.deviceClass);
    return {
      startedAtMs: parsed.startedAtMs,
      sessionId: parsed.sessionId,
      model: typeof parsed.model === "string" ? parsed.model : null,
      userId: BigInt(parsed.userId),
      browserFamily,
      deviceClass,
      clientDeviceClass: clientDc,
      nonBrowser,
      visibilityBucket: sanitizeVisibilityBucket(parsed.visibilityBucket),
      visibilityReason: typeof parsed.visibilityReason === "string" ? parsed.visibilityReason : null,
      firstTextFrameMs:
        typeof parsed.firstTextFrameMs === "number" && Number.isFinite(parsed.firstTextFrameMs)
          ? parsed.firstTextFrameMs
          : null,
      seen: {},
    };
  }

  private async observeFromRedis(
    milestones: ResponseVisibilityMilestones,
    pool: Pool | undefined,
    warn: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
    observedAtMs: number,
    hint: { bucket: TelemetryVisibilityBucket | null; reason: string | null },
  ): Promise<void> {
    if (!this.redis) return;
    try {
      let start = this.starts.get(milestones.traceId);
      if (!start) {
        const loaded = await this.loadStartFromRedis(milestones.traceId);
        if (!loaded) return;
        start = loaded;
        if (!milestones.isFinal) this.setL1Start(milestones.traceId, start);
      }
      if (milestones.sessionId !== start.sessionId) return;
      start.visibilityBucket = mergeMonotonicVisibilityBucket(start.visibilityBucket, hint.bucket);
      if (hint.reason) start.visibilityReason ??= hint.reason;
      const recordKind = async (kind: ResponseMilestoneKind): Promise<void> => {
        if (start.seen[kind]) return;
        start.seen[kind] = true;
        const claimed = await this.claimMilestoneSeenInRedis(milestones.traceId, kind);
        if (!claimed) return;
        const latencyMs = Math.max(0, observedAtMs - start.startedAtMs);
        if (kind === "text") {
          start.firstTextFrameMs = latencyMs;
          this.rememberCompletedFrame(milestones.traceId, start);
          if (this.redis) void this.persistStartToRedis(milestones.traceId, start);
        }
        recordTurnResponseMilestone(pool, warn, {
          traceId: milestones.traceId,
          sessionId: start.sessionId,
          model: start.model,
          userId: start.userId,
          kind,
          latencyMs,
          browserFamily: start.browserFamily,
          deviceClass: start.deviceClass,
          visibilityBucket: start.visibilityBucket,
          visibilityReason: start.visibilityReason,
        });
      };
      if (milestones.hasThinking) await recordKind("thinking");
      if (milestones.hasText) await recordKind("text");
      if (milestones.isFinal) this.starts.delete(milestones.traceId);
    } catch {
      /* silent degrade on Redis/parse failure */
    }
  }

  begin(input: {
    traceId: string;
    sessionId: string;
    model: string | null;
    userId: bigint;
    startedAtMs: number;
    browserFamily?: TelemetryBrowserFamily | null;
    deviceClass?: TelemetryDeviceClass | null;
    clientDeviceClass?: unknown;
    visibilityBucket?: unknown;
    visibilityReason?: string | null;
    backgroundTainted?: boolean;
  }): void {
    if (
      !/^[0-9a-f]{32}$/.test(input.traceId) ||
      !/^[A-Za-z0-9_-]{1,96}$/.test(input.sessionId) ||
      !Number.isFinite(input.startedAtMs)
    ) return;
    const perTurnClientDc = sanitizeDeviceClass(input.clientDeviceClass);
    const nonBrowser =
      input.browserFamily === null && input.deviceClass === null && perTurnClientDc === null;
    if (perTurnClientDc !== null) {
      this.connectionClientDeviceClass = perTurnClientDc;
      this.rememberSessionDeviceClass(input.sessionId, perTurnClientDc);
    }
    const browserFamily = nonBrowser
      ? null
      : input.browserFamily !== undefined
        ? sanitizeBrowserFamily(input.browserFamily)
        : this.defaultClientTelemetry.browserFamily;
    const resolvedClientDc = nonBrowser
      ? null
      : (perTurnClientDc ??
        this.sessionClientDeviceClass.get(input.sessionId) ??
        this.connectionClientDeviceClass);
    const deviceClass = nonBrowser
      ? null
      : resolvedClientDc !== null
        ? resolvedClientDc
        : input.deviceClass !== undefined
          ? sanitizeStoredDeviceClass(input.deviceClass)
          : this.defaultClientTelemetry.deviceClass;
    const explicitBucket = sanitizeVisibilityBucket(input.visibilityBucket);
    const visibilityBucket =
      explicitBucket ??
      (input.backgroundTainted === true
        ? "background_tainted"
        : nonBrowser
          ? null
          : "foreground");
    const entry: ResponseMilestoneStart = {
      startedAtMs: input.startedAtMs,
      sessionId: input.sessionId,
      model: input.model,
      userId: input.userId,
      browserFamily,
      deviceClass,
      clientDeviceClass: resolvedClientDc,
      nonBrowser,
      visibilityBucket,
      visibilityReason: input.visibilityReason ?? null,
      firstTextFrameMs: null,
      seen: {},
    };
    this.setL1Start(input.traceId, entry);
    if (this.redis) {
      if (resolvedClientDc !== null) {
        void this.persistSessionClientDeviceToRedis(input.sessionId, resolvedClientDc, browserFamily);
        void this.persistStartToRedis(input.traceId, entry);
      } else if (!nonBrowser) {
        const hydration = this.hydrateDeviceAndPersistStart(input.traceId, entry).finally(() => {
          if (entry.pendingDeviceHydration === hydration) {
            entry.pendingDeviceHydration = undefined;
          }
        });
        entry.pendingDeviceHydration = hydration;
      } else {
        void this.persistStartToRedis(input.traceId, entry);
      }
    }
  }

  private rememberCompletedFrame(traceId: string, start: ResponseMilestoneStart): void {
    if (!this.completedFrames.has(traceId) && this.completedFrames.size >= this.maxEntries) {
      const oldest = this.completedFrames.keys().next().value as string | undefined;
      if (oldest) this.completedFrames.delete(oldest);
    }
    this.completedFrames.set(traceId, {
      firstTextFrameMs: start.firstTextFrameMs,
      visibilityBucket: start.visibilityBucket,
      deviceClass: start.deviceClass,
      browserFamily: start.browserFamily,
    });
  }

  private emitObservedMilestones(
    milestones: ResponseVisibilityMilestones,
    start: ResponseMilestoneStart,
    pool: Pool | undefined,
    warn: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
    observedAtMs: number,
  ): void {
    const record = (kind: ResponseMilestoneKind): void => {
      if (start.seen[kind]) return;
      start.seen[kind] = true;
      if (this.redis) void this.claimMilestoneSeenInRedis(milestones.traceId, kind);
      const latencyMs = Math.max(0, observedAtMs - start.startedAtMs);
      if (kind === "text") {
        start.firstTextFrameMs = latencyMs;
        this.rememberCompletedFrame(milestones.traceId, start);
        if (this.redis) void this.persistStartToRedis(milestones.traceId, start);
      }
      recordTurnResponseMilestone(pool, warn, {
        traceId: milestones.traceId,
        sessionId: start.sessionId,
        model: start.model,
        userId: start.userId,
        kind,
        latencyMs,
        browserFamily: start.browserFamily,
        deviceClass: start.deviceClass,
        visibilityBucket: start.visibilityBucket,
        visibilityReason: start.visibilityReason,
      });
    };
    if (milestones.hasThinking) record("thinking");
    if (milestones.hasText) record("text");
    if (milestones.isFinal) this.starts.delete(milestones.traceId);
  }

  observe(
    raw: unknown,
    pool: Pool | undefined,
    warn?: (message: string, fields?: Record<string, unknown>) => void,
    observedAtMs = Date.now(),
    options?: {
      visibilityBucket?: TelemetryVisibilityBucket | null;
      visibilityReason?: string | null;
    },
  ): void {
    const milestones = extractResponseVisibilityMilestones(raw);
    if (!milestones) return;
    if (!milestones.hasThinking && !milestones.hasText) {
      if (milestones.isFinal) this.starts.delete(milestones.traceId);
      return;
    }
    const frameHint = extractFrameVisibilityHint(raw);
    const hint = {
      bucket: sanitizeVisibilityBucket(options?.visibilityBucket) ?? frameHint.bucket,
      reason: options?.visibilityReason ?? frameHint.reason,
    };
    const start = this.starts.get(milestones.traceId);
    if (!start) {
      if (this.redis) void this.observeFromRedis(milestones, pool, warn, observedAtMs, hint);
      return;
    }
    if (milestones.sessionId !== start.sessionId) return;
    start.visibilityBucket = mergeMonotonicVisibilityBucket(start.visibilityBucket, hint.bucket);
    if (hint.reason) start.visibilityReason ??= hint.reason;
    if (start.pendingDeviceHydration) {
      const hydration = start.pendingDeviceHydration;
      void hydration.finally(() => {
        this.emitObservedMilestones(milestones, start, pool, warn, observedAtMs);
      });
      return;
    }
    this.emitObservedMilestones(milestones, start, pool, warn, observedAtMs);
  }

  async correlateFirstTextPaint(input: {
    traceId: string;
    sessionId: string;
    paintLatencyMs: number;
    paintCode?: string | null;
    paintPath?: string | null;
    paintReason?: string | null;
    wasHidden?: boolean | null;
    paintVisibilityBucket?: TelemetryVisibilityBucket | null;
  }): Promise<CorrelatedFirstTextPaintTelemetry> {
    const start =
      this.starts.get(input.traceId) ??
      this.completedFrames.get(input.traceId) ??
      (await this.loadStartFromRedis(input.traceId));
    return correlateFirstTextFrameAndPaint({
      traceId: input.traceId,
      sessionId: input.sessionId,
      paintLatencyMs: input.paintLatencyMs,
      frameLatencyMs: start?.firstTextFrameMs ?? null,
      frameVisibilityBucket: start?.visibilityBucket ?? null,
      paintVisibilityBucket: input.paintVisibilityBucket,
      paintCode: input.paintCode,
      paintPath: input.paintPath,
      paintReason: input.paintReason,
      wasHidden: input.wasHidden,
      deviceClass: start?.deviceClass ?? this.connectionClientDeviceClass ?? this.defaultClientTelemetry.deviceClass,
      browserFamily: start?.browserFamily ?? this.defaultClientTelemetry.browserFamily,
    });
  }
}


export function extractFirstVisibleAttribution(
  raw: unknown,
): { traceId: string; kind: FirstVisibleKind } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const frame = raw as { type?: unknown; traceId?: unknown; blocks?: unknown };
  if (frame.type !== "outbound.message" || !/^[0-9a-f]{32}$/.test(String(frame.traceId ?? ""))) {
    return null;
  }
  if (!Array.isArray(frame.blocks) || frame.blocks.length === 0) return null;
  let kind: FirstVisibleKind = "other";
  for (const block of frame.blocks) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const typed = block as { kind?: unknown; text?: unknown };
    const value = typed.kind;
    const hasText = typeof typed.text === "string" && typed.text.trim().length > 0;
    if (value === "text" && hasText) { kind = "text"; break; }
    if (value === "thinking" && hasText) kind = kind === "other" ? "thinking" : kind;
    else if (value === "tool_use" || value === "tool_result" || value === "tool_output_tail") {
      kind = "tool";
    } else if (value === "plan" || value === "goal" || value === "delegate_progress") {
      kind = "agent";
    } else if (typeof value === "string" && value.includes("agent")) kind = "agent";
  }
  if (kind === "other") return null;
  return { traceId: String(frame.traceId), kind };
}

export const TURN_FIRST_VISIBLE_RETRY_DELAYS_MS = [0, 50, 250] as const;
export const FIRST_VISIBLE_PERSIST_MAX_ROUNDS = 3;

/**
 * Bridge-side gate so a failed first_visible write is not permanently
 * suppressed. A trace is marked persisted only after UPDATE succeeds.
 * Inflight coalesces frames during one 3-attempt round; maxRounds caps
 * later-frame retries so a dead PG is not hit on every visible token.
 */
export class FirstVisiblePersistGate {
  private readonly persisted = new Set<string>();
  private readonly inflight = new Set<string>();
  private readonly failedRounds = new Map<string, number>();

  constructor(
    private readonly maxEntries = 512,
    private readonly maxRounds = FIRST_VISIBLE_PERSIST_MAX_ROUNDS,
  ) {}

  /** True iff this frame should start a persist round. */
  begin(traceId: string): boolean {
    if (this.persisted.has(traceId) || this.inflight.has(traceId)) return false;
    // Per bridge generation, 9 attempts (maxRounds=3 x 3). Reconnect / failedRounds
    // eviction re-grants budget on purpose so a recovered PG can still persist.
    if ((this.failedRounds.get(traceId) ?? 0) >= this.maxRounds) return false;
    this.inflight.add(traceId);
    return true;
  }

  settle(traceId: string, ok: boolean): void {
    this.inflight.delete(traceId);
    if (ok) {
      if (this.persisted.size >= this.maxEntries) this.persisted.clear();
      this.persisted.add(traceId);
      this.failedRounds.delete(traceId);
      return;
    }
    this.failedRounds.set(traceId, (this.failedRounds.get(traceId) ?? 0) + 1);
    if (this.failedRounds.size > this.maxEntries) {
      const oldest = this.failedRounds.keys().next().value;
      if (oldest) this.failedRounds.delete(oldest);
    }
  }
}

export function recordTurnFirstVisible(
  pool: Pool | undefined,
  warn: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
  input: { traceId: string; kind: FirstVisibleKind; dispatchId?: string | null },
  onSettled?: (ok: boolean) => void,
): void {
  if (!pool || !/^[0-9a-f]{32}$/.test(input.traceId)) {
    onSettled?.(false);
    return;
  }
  const dispatchId =
    typeof input.dispatchId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.dispatchId)
      ? input.dispatchId
      : null;
  const delays = TURN_FIRST_VISIBLE_RETRY_DELAYS_MS;
  const attempt = (index: number): void => {
    void pool
      .query(
        dispatchId
          ? `UPDATE turn_traces
                SET first_visible_at=COALESCE(first_visible_at,NOW()),
                    first_visible_kind=COALESCE(first_visible_kind,$2),
                    dispatch_id=COALESCE(dispatch_id,$3::uuid)
              WHERE trace_id=$1`
          : `UPDATE turn_traces
                SET first_visible_at=COALESCE(first_visible_at,NOW()),
                    first_visible_kind=COALESCE(first_visible_kind,$2)
              WHERE trace_id=$1`,
        dispatchId ? [input.traceId, input.kind, dispatchId] : [input.traceId, input.kind],
      )
      .then((result) => {
        if ((result.rowCount ?? 0) > 0) {
          onSettled?.(true);
          return;
        }
        scheduleRetry(index, undefined);
      })
      .catch((err) => {
        scheduleRetry(index, err);
      });
  };
  const scheduleRetry = (index: number, err: unknown | undefined): void => {
    const next = index + 1;
    if (next >= delays.length) {
      // Persist miss is lag or a missing turn_traces row. It is not a turn
      // terminal and must not be mapped to SERVICE_RESTART / 「任务已中断」
      // while a dispatch is still accepted (OCV5-242 freeze 3).
      warn?.("turn first-visible record failed", {
        err: err !== undefined ? String(err) : "missed",
        traceId: input.traceId,
        attempts: next,
      });
      onSettled?.(false);
      return;
    }
    const timer = setTimeout(() => attempt(next), delays[next]);
    timer.unref?.();
  };
  attempt(0);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;

export type UpstreamPerformanceOutcome = "success" | "error" | "aborted";

export function recordUpstreamPerformance(
  pool: Pool | undefined,
  warn: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
  input: {
    requestId: string;
    userId: bigint;
    dispatchId?: string | null;
    model: string;
    ttftMs: number | null;
    streamMs: number | null;
    outcome: UpstreamPerformanceOutcome;
  },
): void {
  if (!pool) return;
  const requestId = typeof input.requestId === "string" ? input.requestId.trim().slice(0, 128) : "";
  const model = typeof input.model === "string" ? input.model.trim().slice(0, 128) : "";
  if (requestId.length === 0 || model.length === 0) return;
  const dispatchId =
    typeof input.dispatchId === "string" && UUID_RE.test(input.dispatchId)
      ? input.dispatchId
      : null;
  const version = controlPlaneIdentity();
  const ttftMs =
    input.ttftMs === null || !Number.isFinite(input.ttftMs)
      ? null
      : Math.max(0, Math.trunc(input.ttftMs));
  const streamMs =
    input.streamMs === null || !Number.isFinite(input.streamMs)
      ? null
      : Math.max(0, Math.trunc(input.streamMs));
  const sql = dispatchId !== null
    ? `INSERT INTO turn_upstream_performance
         (request_id,user_id,dispatch_id,model,ttft_ms,stream_ms,outcome,
          control_plane_release,control_plane_commit,observed_at)
       VALUES ($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (request_id) DO UPDATE SET
         dispatch_id=COALESCE(turn_upstream_performance.dispatch_id,EXCLUDED.dispatch_id),
         model=EXCLUDED.model,
         ttft_ms=COALESCE(EXCLUDED.ttft_ms,turn_upstream_performance.ttft_ms),
         stream_ms=COALESCE(EXCLUDED.stream_ms,turn_upstream_performance.stream_ms),
         outcome=EXCLUDED.outcome,
         control_plane_release=EXCLUDED.control_plane_release,
         control_plane_commit=EXCLUDED.control_plane_commit,
         observed_at=EXCLUDED.observed_at`
    : `INSERT INTO turn_upstream_performance
         (request_id,user_id,dispatch_id,model,ttft_ms,stream_ms,outcome,
          control_plane_release,control_plane_commit,observed_at)
       SELECT $1,$2,j.dispatch_id,$3,$4,$5,$6,$7,$8,NOW()
         FROM request_finalize_journal j
        WHERE j.request_id=$1 AND j.user_id=$2
       ON CONFLICT (request_id) DO UPDATE SET
         dispatch_id=COALESCE(turn_upstream_performance.dispatch_id,EXCLUDED.dispatch_id),
         model=EXCLUDED.model,
         ttft_ms=COALESCE(EXCLUDED.ttft_ms,turn_upstream_performance.ttft_ms),
         stream_ms=COALESCE(EXCLUDED.stream_ms,turn_upstream_performance.stream_ms),
         outcome=EXCLUDED.outcome,
         control_plane_release=EXCLUDED.control_plane_release,
         control_plane_commit=EXCLUDED.control_plane_commit,
         observed_at=EXCLUDED.observed_at`;
  const params = dispatchId !== null
    ? [
        requestId,
        input.userId.toString(),
        dispatchId,
        model,
        ttftMs,
        streamMs,
        input.outcome,
        version.release,
        version.commit,
      ]
    : [
        requestId,
        input.userId.toString(),
        model,
        ttftMs,
        streamMs,
        input.outcome,
        version.release,
        version.commit,
      ];
  try {
    void Promise.resolve(pool.query(sql, params)).catch((err) =>
      warn?.("turn upstream performance record failed", { err: String(err) }),
    );
  } catch (err) {
    warn?.("turn upstream performance record failed", { err: String(err) });
  }
}

type RemoteUpstreamTurnEntry = {
  traceId: string;
  clientMessageId: string | null;
  sessionId: string | null;
  requestId: string;
  dispatchId: string | null;
  userId: bigint;
  model: string;
  startedAtMs: number;
  firstVisibleAtMs: number | null;
};

function classifyErrorCodeOutcome(code: unknown): "error" | "aborted" {
  return typeof code === "string" && /CANCEL|ABORT/i.test(code) ? "aborted" : "error";
}

/**
 * Connection-local bounded tracker for `remote_pool` turns forwarded over the WS
 * bridge. Remote-pool turns bypass `http/proxy/core.ts`, so this tracker captures
 * first-visible TTFT and terminal stream duration on outbound frames/receipts and
 * persists into `turn_upstream_performance` via `recordUpstreamPerformance`.
 */
export class RemoteUpstreamPerformanceTracker {
  private readonly entries = new Map<string, RemoteUpstreamTurnEntry>();
  private readonly byClientMessageId = new Map<string, string>();
  private readonly knownRemoteClientMessageIds = new Set<string>();
  private readonly knownRemoteDispatchIds = new Set<string>();

  constructor(private readonly maxEntries = 512) {}

  private rememberRemoteId(target: Set<string>, id: string | null): void {
    if (id === null) return;
    if (target.has(id)) {
      target.delete(id);
    } else if (target.size >= this.maxEntries) {
      const oldest = target.values().next().value as string | undefined;
      if (oldest !== undefined) target.delete(oldest);
    }
    target.add(id);
  }

  isTrackedRemoteTurn(ref: {
    clientMessageId?: string | null;
    dispatchId?: string | null;
  }): boolean {
    if (
      typeof ref.dispatchId === "string" &&
      ref.dispatchId.length > 0 &&
      this.knownRemoteDispatchIds.has(ref.dispatchId)
    ) {
      return true;
    }
    if (
      typeof ref.clientMessageId === "string" &&
      ref.clientMessageId.length > 0 &&
      this.knownRemoteClientMessageIds.has(ref.clientMessageId)
    ) {
      return true;
    }
    return false;
  }

  begin(input: {
    traceId: string;
    clientMessageId?: string | null;
    sessionId?: string | null;
    requestId: string;
    dispatchId?: string | null;
    userId: bigint;
    model: string;
    startedAtMs: number;
  }): void {
    const requestId = typeof input.requestId === "string" ? input.requestId.trim() : "";
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (
      !TRACE_ID_RE.test(input.traceId) ||
      requestId.length === 0 ||
      model.length === 0 ||
      !Number.isFinite(input.startedAtMs)
    ) {
      return;
    }
    const existing = this.entries.get(input.traceId);
    if (existing?.clientMessageId) {
      this.byClientMessageId.delete(existing.clientMessageId);
    } else if (!existing && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey) {
        const oldest = this.entries.get(oldestKey);
        this.entries.delete(oldestKey);
        if (oldest?.clientMessageId && this.byClientMessageId.get(oldest.clientMessageId) === oldestKey) {
          this.byClientMessageId.delete(oldest.clientMessageId);
        }
      }
    }
    const clientMessageId =
      typeof input.clientMessageId === "string" && input.clientMessageId.length > 0
        ? input.clientMessageId
        : null;
    const sessionId =
      typeof input.sessionId === "string" && input.sessionId.length > 0
        ? input.sessionId
        : null;
    const dispatchId =
      typeof input.dispatchId === "string" && UUID_RE.test(input.dispatchId)
        ? input.dispatchId
        : null;
    this.entries.set(input.traceId, {
      traceId: input.traceId,
      clientMessageId,
      sessionId,
      requestId,
      dispatchId,
      userId: input.userId,
      model,
      startedAtMs: input.startedAtMs,
      firstVisibleAtMs: null,
    });
    if (clientMessageId !== null) {
      this.byClientMessageId.set(clientMessageId, input.traceId);
    }
    this.rememberRemoteId(this.knownRemoteClientMessageIds, clientMessageId);
    this.rememberRemoteId(this.knownRemoteDispatchIds, dispatchId);
  }

  private lookup(
    traceId: string | null,
    clientMessageId: string | null,
  ): RemoteUpstreamTurnEntry | undefined {
    if (traceId !== null) {
      const byTrace = this.entries.get(traceId);
      if (byTrace) return byTrace;
    }
    if (clientMessageId !== null) {
      const mappedTraceId = this.byClientMessageId.get(clientMessageId);
      if (mappedTraceId) return this.entries.get(mappedTraceId);
    }
    return undefined;
  }

  private remove(entry: RemoteUpstreamTurnEntry): void {
    this.entries.delete(entry.traceId);
    if (
      entry.clientMessageId !== null &&
      this.byClientMessageId.get(entry.clientMessageId) === entry.traceId
    ) {
      this.byClientMessageId.delete(entry.clientMessageId);
    }
  }

  private settle(
    entry: RemoteUpstreamTurnEntry,
    outcome: UpstreamPerformanceOutcome,
    observedAtMs: number,
    pool: Pool | undefined,
    warn?: (message: string, fields?: Record<string, unknown>) => void,
  ): void {
    this.remove(entry);
    const ttftMs =
      entry.firstVisibleAtMs === null ? null : Math.max(0, entry.firstVisibleAtMs - entry.startedAtMs);
    const streamMs = Math.max(0, observedAtMs - entry.startedAtMs);
    recordUpstreamPerformance(pool, warn, {
      requestId: entry.requestId,
      userId: entry.userId,
      dispatchId: entry.dispatchId,
      model: entry.model,
      ttftMs,
      streamMs,
      outcome,
    });
  }

  cancel(key: { traceId?: string | null; clientMessageId?: string | null }): void {
    const traceId = typeof key.traceId === "string" && TRACE_ID_RE.test(key.traceId) ? key.traceId : null;
    const clientMessageId =
      typeof key.clientMessageId === "string" && key.clientMessageId.length > 0
        ? key.clientMessageId
        : null;
    const entry = this.lookup(traceId, clientMessageId);
    if (entry) {
      if (entry.clientMessageId !== null) {
        this.knownRemoteClientMessageIds.delete(entry.clientMessageId);
      }
      if (entry.dispatchId !== null) {
        this.knownRemoteDispatchIds.delete(entry.dispatchId);
      }
      this.remove(entry);
    }
  }

  observeOutboundFrame(
    raw: unknown,
    pool: Pool | undefined,
    warn?: (message: string, fields?: Record<string, unknown>) => void,
    observedAtMs = Date.now(),
  ): void {
    if (this.entries.size === 0 || !raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const frame = raw as {
      type?: unknown;
      traceId?: unknown;
      clientMessageId?: unknown;
      peer?: unknown;
      isFinal?: unknown;
      isError?: unknown;
      errorCode?: unknown;
      code?: unknown;
    };
    if (frame.type !== "outbound.message" && frame.type !== "outbound.error") return;
    const traceId =
      typeof frame.traceId === "string" && TRACE_ID_RE.test(frame.traceId) ? frame.traceId : null;
    const clientMessageId =
      typeof frame.clientMessageId === "string" && frame.clientMessageId.length > 0
        ? frame.clientMessageId
        : null;
    const entry = this.lookup(traceId, clientMessageId);
    if (!entry) return;
    const peer =
      frame.peer && typeof frame.peer === "object" && !Array.isArray(frame.peer)
        ? (frame.peer as { id?: unknown })
        : null;
    const frameSessionId = typeof peer?.id === "string" && peer.id.length > 0 ? peer.id : null;
    if (entry.sessionId !== null && frameSessionId !== null && frameSessionId !== entry.sessionId) {
      return;
    }
    if (frame.type === "outbound.message") {
      if (entry.firstVisibleAtMs === null && extractFirstVisibleAttribution(raw) !== null) {
        entry.firstVisibleAtMs = observedAtMs;
      }
      if (frame.isFinal === true) {
        const hasError =
          frame.isError === true ||
          (typeof frame.errorCode === "string" && frame.errorCode.length > 0);
        const outcome: UpstreamPerformanceOutcome = hasError
          ? classifyErrorCodeOutcome(frame.errorCode)
          : "success";
        this.settle(entry, outcome, observedAtMs, pool, warn);
      }
      return;
    }
    this.settle(entry, classifyErrorCodeOutcome(frame.code), observedAtMs, pool, warn);
  }

  observeTerminalReceipt(
    receipt: {
      clientMessageId: string;
      dispatchId?: string | null;
      sessionId?: string | null;
      outcome?: unknown;
    },
    pool: Pool | undefined,
    warn?: (message: string, fields?: Record<string, unknown>) => void,
    observedAtMs = Date.now(),
  ): void {
    if (this.entries.size === 0) return;
    const entry = this.lookup(null, receipt.clientMessageId);
    if (!entry) return;
    if (
      entry.sessionId !== null &&
      typeof receipt.sessionId === "string" &&
      receipt.sessionId.length > 0 &&
      receipt.sessionId !== entry.sessionId
    ) {
      return;
    }
    if (
      entry.dispatchId !== null &&
      typeof receipt.dispatchId === "string" &&
      receipt.dispatchId.length > 0 &&
      receipt.dispatchId !== entry.dispatchId
    ) {
      return;
    }
    const outcome: UpstreamPerformanceOutcome =
      receipt.outcome === "completed"
        ? "success"
        : receipt.outcome === "interrupted"
          ? "aborted"
          : "error";
    this.settle(entry, outcome, observedAtMs, pool, warn);
  }
}
