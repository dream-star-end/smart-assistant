/**
 * Browser DOM visibility adapter over `@openclaude/client-core/chat/turnTelemetryTracker`
 * for `FIRST_TEXT_PAINT` telemetry (OCV5-40 / OCV5-1185 P0-4C).
 */
import {
  type FirstTextPaintVisibilityPath,
  TurnTelemetryTracker,
  type TurnVisibilitySource,
  type VisibilitySample,
  classifyTurnVisibility,
  measureVisibilityRange,
  setActiveTurnTelemetryTracker,
} from "@openclaude/client-core/chat/turnTelemetryTracker";

export type { FirstTextPaintVisibilityPath };

export type FirstTextPaintVisibilitySummary = {
  visibilityState: DocumentVisibilityState;
  wasHidden: boolean;
  hiddenBeforeFrame: boolean;
  hiddenDuringPaint: boolean;
  hiddenDurationMs: number;
  visibleLatencyMs: number;
  visibilityPath: FirstTextPaintVisibilityPath;
  visibilityReason: string;
};

export function currentDocumentVisibilityState(): DocumentVisibilityState {
  if (typeof document === "undefined") return "visible";
  return document.visibilityState === "hidden" ? "hidden" : "visible";
}

function isDocumentHidden(): boolean {
  return currentDocumentVisibilityState() !== "visible";
}

const documentVisibilitySource: TurnVisibilitySource = {
  isBackground: () => isDocumentHidden(),
  subscribeBackgroundChange: (cb) => {
    if (typeof document === "undefined") return () => {};
    const handler = () => cb(isDocumentHidden());
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  },
};

export const sharedTurnTelemetryTracker = new TurnTelemetryTracker(documentVisibilitySource, {
  now: () => Date.now(),
});
setActiveTurnTelemetryTracker(sharedTurnTelemetryTracker);

export function ensureFirstTextPaintVisibilityTracking(anchorAt?: number): void {
  if (typeof document === "undefined") return;
  sharedTurnTelemetryTracker.ensureTracking(anchorAt);
}

export function resetFirstTextPaintVisibilityForTests(): void {
  sharedTurnTelemetryTracker.reset();
  setActiveTurnTelemetryTracker(sharedTurnTelemetryTracker);
}

export function measureHiddenWindow(
  startMs: number,
  endMs: number,
  sampleLog: ReadonlyArray<VisibilitySample> = sharedTurnTelemetryTracker.getSamples(),
  currentHidden: boolean = isDocumentHidden(),
): { wasHidden: boolean; hiddenDurationMs: number } {
  const measured = measureVisibilityRange(startMs, endMs, sampleLog, currentHidden);
  return { wasHidden: measured.wasHidden, hiddenDurationMs: measured.hiddenDurationMs };
}

export function classifyFirstTextPaintVisibility(input: {
  latencyMs: number;
  backgroundAtFrame: boolean;
  hiddenBeforeFrame?: boolean;
  hiddenDuringPaint?: boolean;
  visibilityState: DocumentVisibilityState;
  hiddenDurationMs: number;
}): {
  wasHidden: boolean;
  visibilityPath: FirstTextPaintVisibilityPath;
  visibilityReason: string;
} {
  const classified = classifyTurnVisibility({
    latencyMs: input.latencyMs,
    backgroundAtFrame: input.backgroundAtFrame,
    hiddenBeforeFrame: input.hiddenBeforeFrame,
    hiddenDuringPaint: input.hiddenDuringPaint,
    visibilityState: input.visibilityState === "hidden" ? "hidden" : "visible",
    hiddenDurationMs: input.hiddenDurationMs,
  });
  return {
    wasHidden: classified.wasHidden,
    visibilityPath: classified.visibilityPath,
    visibilityReason: classified.visibilityReason,
  };
}

export function summarizeFirstTextPaintVisibility(input: {
  startedAt: number;
  frameAt?: number;
  paintedAt: number;
  backgroundAtFrame: boolean;
  hiddenBeforeFrame?: boolean;
  hiddenDuringPaintObserved?: boolean;
}): FirstTextPaintVisibilitySummary {
  const summary = sharedTurnTelemetryTracker.summarizePaintWindow({
    startedAt: input.startedAt,
    frameAt: input.frameAt,
    paintedAt: input.paintedAt,
    backgroundAtFrame: input.backgroundAtFrame,
    hiddenBeforeFrame: input.hiddenBeforeFrame,
    hiddenDuringPaintObserved: input.hiddenDuringPaintObserved,
  });
  return {
    visibilityState: summary.visibilityState,
    wasHidden: summary.backgroundTainted,
    hiddenBeforeFrame: summary.hiddenBeforeFrame,
    hiddenDuringPaint: summary.hiddenDuringPaint,
    hiddenDurationMs: summary.hiddenDurationMs,
    visibleLatencyMs: summary.visibleLatencyMs,
    visibilityPath: summary.visibilityPath,
    visibilityReason: summary.visibilityReason,
  };
}
