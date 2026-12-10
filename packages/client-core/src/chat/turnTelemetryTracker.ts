/**
 * Zero-DOM turn visibility & first-text-paint telemetry tracker (OCV5-1185 P0-4C).
 *
 * Accepts a structural visibility source (`{ isBackground(): boolean; subscribeBackgroundChange? }`)
 * so `client-core` tracks foreground/background intervals, taint attribution, pure-foreground
 * paint latency, and external WeakMap probe completion with zero DOM globals or in-place
 * mutation of `ChatMessage` objects.
 */
import type { ChatMessage } from "./model";

export type TurnVisibilityState = "visible" | "hidden";
export type TurnVisibilityBucket = "foreground" | "background_tainted";

export type FirstTextPaintVisibilityPath =
  | "visible"
  | "hidden_during_wait"
  | "hidden_at_frame"
  | "hidden_during_paint"
  | "hidden_at_paint";

export interface TurnVisibilitySource {
  isBackground(): boolean;
  subscribeBackgroundChange?: (cb: (bg: boolean) => void) => () => void;
}

export interface VisibilitySample {
  readonly at: number;
  readonly hidden: boolean;
  readonly isChange: boolean;
}

export interface TurnVisibilityInterval {
  readonly startAt: number;
  readonly endAt: number;
  readonly background: boolean;
}

export interface TurnTelemetrySummary {
  readonly turnId: string;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly submittedAt?: number;
  readonly firstThinkingAt?: number;
  readonly firstTextAt?: number;
  readonly paintedAt?: number;
  readonly visibilityIntervals: readonly TurnVisibilityInterval[];
  readonly backgroundTainted: boolean;
  readonly visibilityBucket: TurnVisibilityBucket;
  readonly hiddenDurationMs: number;
  readonly pureForegroundPaintMs?: number;
  readonly visibilityState: TurnVisibilityState;
  readonly hiddenBeforeFrame: boolean;
  readonly hiddenDuringPaint: boolean;
  readonly visibleLatencyMs: number;
  readonly visibilityPath: FirstTextPaintVisibilityPath;
  readonly visibilityReason: string;
}

export type FirstTextPaintProbeHandle = NonNullable<ChatMessage["_firstTextPaintProbe"]>;

const MAX_DEFAULT_SAMPLES = 128;
const MAX_DEFAULT_TURNS = 256;

/**
 * External WeakMap tracking completed `_firstTextPaintProbe` handles so DOM commit
 * probes never mutate `message._firstTextPaintProbe = undefined` in place inside rAF.
 */
const completedPaintProbes = new WeakMap<FirstTextPaintProbeHandle, Readonly<TurnTelemetrySummary>>();

export function isFirstTextPaintProbeCompleted(
  probe: FirstTextPaintProbeHandle | undefined,
): boolean {
  return probe !== undefined && completedPaintProbes.has(probe);
}

export function completeFirstTextPaintProbe(
  probe: FirstTextPaintProbeHandle,
  summary: Readonly<TurnTelemetrySummary>,
): void {
  completedPaintProbes.set(probe, summary);
}

export function getCompletedFirstTextPaintSummary(
  probe: FirstTextPaintProbeHandle | undefined,
): Readonly<TurnTelemetrySummary> | undefined {
  return probe ? completedPaintProbes.get(probe) : undefined;
}

function hiddenDurationBucket(hiddenDurationMs: number): string {
  if (hiddenDurationMs < 5_000) return "lt5s";
  if (hiddenDurationMs < 30_000) return "5s_30s";
  if (hiddenDurationMs < 120_000) return "30s_2m";
  if (hiddenDurationMs < 900_000) return "2m_15m";
  if (hiddenDurationMs < 3_600_000) return "15m_60m";
  return "gt60m";
}

function resolveInitialBackgroundState(
  startMs: number,
  endMs: number,
  sampleLog: readonly VisibilitySample[],
  currentHidden: boolean,
): boolean {
  for (let i = sampleLog.length - 1; i >= 0; i -= 1) {
    const sample = sampleLog[i]!;
    if (sample.at <= startMs) return sample.hidden;
  }
  const firstChangeInRange = sampleLog.find(
    (sample) => sample.isChange && sample.at > startMs && sample.at <= endMs,
  );
  return firstChangeInRange ? !firstChangeInRange.hidden : currentHidden;
}

function pushInterval(
  target: TurnVisibilityInterval[],
  startAt: number,
  endAt: number,
  background: boolean,
): void {
  if (endAt < startAt) return;
  const prev = target[target.length - 1];
  if (prev && prev.background === background && prev.endAt === startAt) {
    target[target.length - 1] = Object.freeze({ startAt: prev.startAt, endAt, background });
    return;
  }
  target.push(Object.freeze({ startAt, endAt, background }));
}

export function measureVisibilityRange(
  startMs: number,
  endMs: number,
  sampleLog: readonly VisibilitySample[],
  currentHidden: boolean,
): {
  readonly wasHidden: boolean;
  readonly hiddenDurationMs: number;
  readonly intervals: readonly TurnVisibilityInterval[];
} {
  const safeEnd = Math.max(startMs, endMs);
  if (safeEnd === startMs) {
    const single = Object.freeze([
      Object.freeze({ startAt: startMs, endAt: safeEnd, background: currentHidden }),
    ]);
    return { wasHidden: currentHidden, hiddenDurationMs: 0, intervals: single };
  }

  let hidden = resolveInitialBackgroundState(startMs, safeEnd, sampleLog, currentHidden);
  let cursor = startMs;
  let hiddenDurationMs = 0;
  let wasHidden = hidden;
  const intervals: TurnVisibilityInterval[] = [];

  for (const sample of sampleLog) {
    if (sample.at <= startMs) continue;
    if (sample.at > safeEnd) break;
    if (sample.at > cursor) {
      pushInterval(intervals, cursor, sample.at, hidden);
    }
    if (hidden) {
      hiddenDurationMs += Math.max(0, sample.at - cursor);
      wasHidden = true;
    }
    cursor = sample.at;
    hidden = sample.hidden;
    if (hidden) wasHidden = true;
  }

  if (safeEnd >= cursor) {
    pushInterval(intervals, cursor, safeEnd, hidden);
  }
  if (hidden) {
    hiddenDurationMs += Math.max(0, safeEnd - cursor);
    wasHidden = true;
  }
  if (currentHidden) wasHidden = true;

  const total = safeEnd - startMs;
  return {
    wasHidden,
    hiddenDurationMs: Math.min(total, Math.max(0, Math.round(hiddenDurationMs))),
    intervals: Object.freeze(intervals),
  };
}

export function classifyTurnVisibility(input: {
  latencyMs: number;
  backgroundAtFrame: boolean;
  hiddenBeforeFrame?: boolean;
  hiddenDuringPaint?: boolean;
  visibilityState: TurnVisibilityState;
  hiddenDurationMs: number;
}): {
  wasHidden: boolean;
  visibilityBucket: TurnVisibilityBucket;
  visibilityPath: FirstTextPaintVisibilityPath;
  visibilityReason: string;
} {
  const hiddenMs = Math.max(0, Math.min(input.latencyMs, Math.round(input.hiddenDurationMs)));
  const wasHidden = Boolean(
    input.backgroundAtFrame ||
      input.hiddenBeforeFrame ||
      input.hiddenDuringPaint ||
      input.visibilityState !== "visible" ||
      hiddenMs > 0,
  );
  let visibilityPath: FirstTextPaintVisibilityPath = "visible";
  if (wasHidden) {
    if (input.visibilityState !== "visible") visibilityPath = "hidden_at_paint";
    else if (input.backgroundAtFrame) visibilityPath = "hidden_at_frame";
    else if (input.hiddenDuringPaint) visibilityPath = "hidden_during_paint";
    else visibilityPath = "hidden_during_wait";
  }
  let visibilityReason = "hidden_0s";
  if (wasHidden) {
    if (hiddenMs <= 0) {
      visibilityReason = "hidden_brief";
    } else {
      const share = hiddenMs * 2 >= input.latencyMs ? "mostly_hidden" : "mostly_visible";
      visibilityReason = `hidden_${hiddenDurationBucket(hiddenMs)}_${share}`;
    }
  }
  return {
    wasHidden,
    visibilityBucket: wasHidden ? "background_tainted" : "foreground",
    visibilityPath,
    visibilityReason,
  };
}

type MutableTurnTelemetryRecord = {
  turnId: string;
  traceId?: string;
  sessionId?: string;
  submittedAt?: number;
  firstThinkingAt?: number;
  firstTextAt?: number;
  paintedAt?: number;
  backgroundAtFrame: boolean;
  hiddenBeforeFrame: boolean;
  hiddenDuringPaintObserved: boolean;
  frozenSummary?: Readonly<TurnTelemetrySummary>;
};

export interface TurnTelemetryTrackerOptions {
  readonly now?: () => number;
  readonly maxSamples?: number;
  readonly maxTurns?: number;
}

export class TurnTelemetryTracker {
  private readonly samples: VisibilitySample[] = [];
  private readonly turns = new Map<string, MutableTurnTelemetryRecord>();
  private readonly now: () => number;
  private readonly maxSamples: number;
  private readonly maxTurns: number;
  private unsubscribe: (() => void) | null = null;
  private subscribed = false;

  constructor(
    private readonly source: TurnVisibilitySource = { isBackground: () => false },
    options: TurnTelemetryTrackerOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.maxSamples = options.maxSamples ?? MAX_DEFAULT_SAMPLES;
    this.maxTurns = options.maxTurns ?? MAX_DEFAULT_TURNS;
  }

  isBackground(): boolean {
    return Boolean(this.source.isBackground());
  }

  visibilityState(): TurnVisibilityState {
    return this.isBackground() ? "hidden" : "visible";
  }

  getSamples(): readonly VisibilitySample[] {
    return this.samples;
  }

  private appendSample(at: number, hidden: boolean, isChange: boolean): void {
    const safeAt = Number.isFinite(at) ? at : this.now();
    const last = this.samples[this.samples.length - 1];
    if (last && last.at === safeAt && last.hidden === hidden && !isChange) return;
    const entry: VisibilitySample = Object.freeze({ at: safeAt, hidden, isChange });
    if (last && safeAt < last.at) {
      const idx = this.samples.findIndex((item) => item.at > safeAt);
      if (idx >= 0) this.samples.splice(idx, 0, entry);
      else this.samples.push(entry);
    } else {
      this.samples.push(entry);
    }
    if (this.samples.length > this.maxSamples) {
      this.samples.splice(0, this.samples.length - this.maxSamples);
    }
  }

  ensureTracking(anchorAt?: number): void {
    if (!this.subscribed && typeof this.source.subscribeBackgroundChange === "function") {
      this.subscribed = true;
      this.unsubscribe = this.source.subscribeBackgroundChange((bg) => {
        this.appendSample(this.now(), Boolean(bg), true);
      });
    }
    if (anchorAt !== undefined) {
      this.appendSample(anchorAt, this.isBackground(), false);
    } else if (this.samples.length === 0) {
      this.appendSample(this.now(), this.isBackground(), false);
    }
  }

  reset(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.subscribed = false;
    this.samples.length = 0;
    this.turns.clear();
  }

  private ensureTurn(turnId: string): MutableTurnTelemetryRecord {
    const existing = this.turns.get(turnId);
    if (existing) return existing;
    if (this.turns.size >= this.maxTurns) {
      const oldest = this.turns.keys().next().value as string | undefined;
      if (oldest !== undefined) this.turns.delete(oldest);
    }
    const created: MutableTurnTelemetryRecord = {
      turnId,
      backgroundAtFrame: false,
      hiddenBeforeFrame: false,
      hiddenDuringPaintObserved: false,
    };
    this.turns.set(turnId, created);
    return created;
  }

  recordTurnSubmitted(
    turnId: string,
    submittedAt = this.now(),
    meta?: { traceId?: string; sessionId?: string },
  ): void {
    if (!turnId) return;
    this.ensureTracking(submittedAt);
    const rec = this.ensureTurn(turnId);
    rec.submittedAt ??= submittedAt;
    if (meta?.traceId) rec.traceId = meta.traceId;
    if (meta?.sessionId) rec.sessionId = meta.sessionId;
    rec.frozenSummary = undefined;
  }

  recordFirstThinking(
    turnId: string,
    firstThinkingAt = this.now(),
    meta?: { traceId?: string },
  ): void {
    if (!turnId) return;
    this.ensureTracking(firstThinkingAt);
    const rec = this.ensureTurn(turnId);
    rec.firstThinkingAt ??= firstThinkingAt;
    if (meta?.traceId) rec.traceId ??= meta.traceId;
    rec.frozenSummary = undefined;
  }

  recordFirstText(
    turnId: string,
    firstTextAt = this.now(),
    meta?: { traceId?: string; backgroundAtFrame?: boolean; hiddenBeforeFrame?: boolean },
  ): void {
    if (!turnId) return;
    this.ensureTracking(firstTextAt);
    const rec = this.ensureTurn(turnId);
    rec.firstTextAt ??= firstTextAt;
    if (meta?.traceId) rec.traceId ??= meta.traceId;
    if (meta?.backgroundAtFrame) rec.backgroundAtFrame = true;
    if (meta?.hiddenBeforeFrame) rec.hiddenBeforeFrame = true;
    rec.frozenSummary = undefined;
  }

  summarizePaintWindow(input: {
    turnId?: string;
    traceId?: string;
    sessionId?: string;
    startedAt: number;
    firstThinkingAt?: number;
    frameAt?: number;
    paintedAt: number;
    backgroundAtFrame: boolean;
    hiddenBeforeFrame?: boolean;
    hiddenDuringPaintObserved?: boolean;
  }): Readonly<TurnTelemetrySummary> {
    const latencyMs = Math.max(0, Math.round(input.paintedAt - input.startedAt));
    const visibilityState = this.visibilityState();
    const currentHidden = visibilityState !== "visible";
    const frameAt =
      typeof input.frameAt === "number" && Number.isFinite(input.frameAt)
        ? Math.max(input.startedAt, Math.min(input.paintedAt, input.frameAt))
        : undefined;

    const fullRange = measureVisibilityRange(input.startedAt, input.paintedAt, this.samples, currentHidden);
    const preFrameRange =
      frameAt !== undefined
        ? measureVisibilityRange(input.startedAt, frameAt, this.samples, input.backgroundAtFrame)
        : undefined;
    const paintRange =
      frameAt !== undefined
        ? measureVisibilityRange(frameAt, input.paintedAt, this.samples, currentHidden)
        : undefined;

    const hiddenBeforeFrame = Boolean(input.hiddenBeforeFrame || preFrameRange?.wasHidden);
    const hiddenDuringPaint = Boolean(input.hiddenDuringPaintObserved || paintRange?.wasHidden);
    const hiddenDurationMs = fullRange.hiddenDurationMs;
    const visibleLatencyMs = Math.max(0, latencyMs - hiddenDurationMs);

    const classified = classifyTurnVisibility({
      latencyMs,
      backgroundAtFrame: input.backgroundAtFrame,
      hiddenBeforeFrame,
      hiddenDuringPaint,
      visibilityState,
      hiddenDurationMs,
    });

    const summary: TurnTelemetrySummary = {
      turnId: input.turnId ?? "",
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      submittedAt: input.startedAt,
      ...(input.firstThinkingAt !== undefined ? { firstThinkingAt: input.firstThinkingAt } : {}),
      ...(frameAt !== undefined ? { firstTextAt: frameAt } : {}),
      paintedAt: input.paintedAt,
      visibilityIntervals: fullRange.intervals,
      backgroundTainted: classified.wasHidden,
      visibilityBucket: classified.visibilityBucket,
      hiddenDurationMs,
      ...(classified.wasHidden ? {} : { pureForegroundPaintMs: latencyMs }),
      visibilityState,
      hiddenBeforeFrame,
      hiddenDuringPaint,
      visibleLatencyMs,
      visibilityPath: classified.visibilityPath,
      visibilityReason: classified.visibilityReason,
    };
    return Object.freeze(summary);
  }

  recordFirstTextPaint(input: {
    turnId: string;
    startedAt?: number;
    frameAt?: number;
    paintedAt?: number;
    traceId?: string;
    sessionId?: string;
    backgroundAtFrame?: boolean;
    hiddenBeforeFrame?: boolean;
    hiddenDuringPaintObserved?: boolean;
    probe?: FirstTextPaintProbeHandle;
  }): Readonly<TurnTelemetrySummary> {
    const paintedAt = input.paintedAt ?? this.now();
    this.ensureTracking(paintedAt);
    const rec = this.ensureTurn(input.turnId);
    if (input.startedAt !== undefined) rec.submittedAt ??= input.startedAt;
    if (input.frameAt !== undefined) rec.firstTextAt ??= input.frameAt;
    rec.paintedAt ??= paintedAt;
    if (input.traceId) rec.traceId ??= input.traceId;
    if (input.sessionId) rec.sessionId ??= input.sessionId;
    if (input.backgroundAtFrame) rec.backgroundAtFrame = true;
    if (input.hiddenBeforeFrame) rec.hiddenBeforeFrame = true;
    if (input.hiddenDuringPaintObserved) rec.hiddenDuringPaintObserved = true;

    const startedAt = rec.submittedAt ?? input.startedAt ?? paintedAt;
    const summary = this.summarizePaintWindow({
      turnId: input.turnId,
      traceId: rec.traceId,
      sessionId: rec.sessionId,
      startedAt,
      firstThinkingAt: rec.firstThinkingAt,
      frameAt: rec.firstTextAt,
      paintedAt: rec.paintedAt,
      backgroundAtFrame: rec.backgroundAtFrame,
      hiddenBeforeFrame: rec.hiddenBeforeFrame,
      hiddenDuringPaintObserved: rec.hiddenDuringPaintObserved,
    });
    rec.frozenSummary = summary;
    if (input.probe) {
      completeFirstTextPaintProbe(input.probe, summary);
    }
    return summary;
  }

  getTurnSummary(turnId: string, fallbackEndAt?: number): Readonly<TurnTelemetrySummary> | undefined {
    const rec = this.turns.get(turnId);
    if (!rec) return undefined;
    if (rec.frozenSummary) return rec.frozenSummary;
    const startedAt = rec.submittedAt ?? rec.firstThinkingAt ?? rec.firstTextAt;
    if (startedAt === undefined) return undefined;
    const endAt = rec.paintedAt ?? rec.firstTextAt ?? rec.firstThinkingAt ?? fallbackEndAt ?? startedAt;
    const fullRange = measureVisibilityRange(startedAt, endAt, this.samples, this.isBackground());
    const tainted = Boolean(rec.backgroundAtFrame || rec.hiddenBeforeFrame || fullRange.wasHidden);
    const visibilityState = this.visibilityState();
    const classified = classifyTurnVisibility({
      latencyMs: Math.max(0, Math.round(endAt - startedAt)),
      backgroundAtFrame: rec.backgroundAtFrame,
      hiddenBeforeFrame: rec.hiddenBeforeFrame,
      hiddenDuringPaint: rec.hiddenDuringPaintObserved,
      visibilityState,
      hiddenDurationMs: fullRange.hiddenDurationMs,
    });
    return Object.freeze({
      turnId,
      ...(rec.traceId ? { traceId: rec.traceId } : {}),
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.submittedAt !== undefined ? { submittedAt: rec.submittedAt } : {}),
      ...(rec.firstThinkingAt !== undefined ? { firstThinkingAt: rec.firstThinkingAt } : {}),
      ...(rec.firstTextAt !== undefined ? { firstTextAt: rec.firstTextAt } : {}),
      ...(rec.paintedAt !== undefined ? { paintedAt: rec.paintedAt } : {}),
      visibilityIntervals: fullRange.intervals,
      backgroundTainted: tainted,
      visibilityBucket: tainted ? "background_tainted" : "foreground",
      hiddenDurationMs: fullRange.hiddenDurationMs,
      ...(rec.paintedAt !== undefined && !tainted
        ? { pureForegroundPaintMs: Math.max(0, Math.round(rec.paintedAt - startedAt)) }
        : {}),
      visibilityState,
      hiddenBeforeFrame: rec.hiddenBeforeFrame,
      hiddenDuringPaint: rec.hiddenDuringPaintObserved,
      visibleLatencyMs: Math.max(0, Math.round(endAt - startedAt) - fullRange.hiddenDurationMs),
      visibilityPath: classified.visibilityPath,
      visibilityReason: classified.visibilityReason,
    });
  }
}

let activeTurnTelemetryTracker: TurnTelemetryTracker | undefined;

export function setActiveTurnTelemetryTracker(tracker: TurnTelemetryTracker | undefined): void {
  activeTurnTelemetryTracker = tracker;
}

export function getActiveTurnTelemetryTracker(): TurnTelemetryTracker | undefined {
  return activeTurnTelemetryTracker;
}

function validTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Derive a read-only `TurnTelemetrySummary` for `TurnAggregate.telemetry` from
 * live tracker state, completed probe WeakMap metadata, or message timestamps.
 */
export function projectTurnTelemetrySummary(
  turnRootId: string,
  turnMessages: readonly Readonly<ChatMessage>[],
  userMessage?: Readonly<ChatMessage>,
  tracker: TurnTelemetryTracker | undefined = activeTurnTelemetryTracker,
): Readonly<TurnTelemetrySummary> | undefined {
  for (const m of turnMessages) {
    const probeSummary = getCompletedFirstTextPaintSummary(m._firstTextPaintProbe);
    if (probeSummary) return probeSummary;
  }
  const liveSummary = tracker?.getTurnSummary(turnRootId);
  if (liveSummary) return liveSummary;

  let submittedAt = validTimestamp(userMessage?.ts);
  let firstThinkingAt: number | undefined;
  let firstTextAt: number | undefined;
  let traceId: string | undefined;
  let sessionId: string | undefined;
  let backgroundAtFrame = false;
  let hiddenBeforeFrame = false;

  for (const m of turnMessages) {
    const ts = validTimestamp(m.ts);
    if (m.role === "thinking" && firstThinkingAt === undefined && ts !== undefined) {
      firstThinkingAt = ts;
    }
    if (m.role === "assistant" && !m._errorCode && (m.text ?? "").trim() && firstTextAt === undefined) {
      firstTextAt = validTimestamp(m._firstTextPaintProbe?.frameAt) ?? ts;
    }
    if (m._firstTextPaintProbe) {
      submittedAt ??= validTimestamp(m._firstTextPaintProbe.startedAt);
      traceId ??= m._firstTextPaintProbe.traceId;
      sessionId ??= m._firstTextPaintProbe.sessionId;
      if (m._firstTextPaintProbe.backgroundAtFrame) backgroundAtFrame = true;
      if (m._firstTextPaintProbe.hiddenBeforeFrame) hiddenBeforeFrame = true;
    }
    if (!traceId && typeof m.usage?.traceId === "string" && m.usage.traceId) {
      traceId = m.usage.traceId;
    }
  }

  const startAt = submittedAt ?? firstThinkingAt ?? firstTextAt;
  if (startAt === undefined) return undefined;
  const endAt = firstTextAt ?? firstThinkingAt ?? startAt;
  const tainted = backgroundAtFrame || hiddenBeforeFrame;
  const intervals = Object.freeze([
    Object.freeze({ startAt, endAt: Math.max(startAt, endAt), background: tainted }),
  ]);

  return Object.freeze({
    turnId: turnRootId,
    ...(traceId ? { traceId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(submittedAt !== undefined ? { submittedAt } : {}),
    ...(firstThinkingAt !== undefined ? { firstThinkingAt } : {}),
    ...(firstTextAt !== undefined ? { firstTextAt } : {}),
    visibilityIntervals: intervals,
    backgroundTainted: tainted,
    visibilityBucket: tainted ? "background_tainted" : "foreground",
    hiddenDurationMs: 0,
    visibilityState: tainted ? "hidden" : "visible",
    hiddenBeforeFrame,
    hiddenDuringPaint: false,
    visibleLatencyMs: Math.max(0, Math.round(endAt - startAt)),
    visibilityPath: backgroundAtFrame
      ? "hidden_at_frame"
      : hiddenBeforeFrame
        ? "hidden_during_wait"
        : "visible",
    visibilityReason: tainted ? "hidden_brief" : "hidden_0s",
  });
}
