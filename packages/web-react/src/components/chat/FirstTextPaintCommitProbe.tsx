import { isFirstTextPaintProbeCompleted } from "@openclaude/client-core/chat/turnTelemetryTracker";
import { useLayoutEffect } from "react";
import {
  currentDocumentVisibilityState,
  ensureFirstTextPaintVisibilityTracking,
  sharedTurnTelemetryTracker,
} from "../../lib/chat/firstTextPaintVisibility";
import type { ChatMessage } from "../../lib/chat/model";
import type { CardCallbacks } from "./cards";

export function FirstTextPaintCommitProbe({
  message,
  onFirstTextPaint,
}: {
  message: ChatMessage;
  onFirstTextPaint: CardCallbacks["onFirstTextPaint"];
}) {
  const probe =
    message._payloadDeferred ||
    message._hideUnpublishedFallback ||
    message.error ||
    message._isError ||
    message._errorCode ||
    !message.text?.trim()
      ? undefined
      : message._firstTextPaintProbe;

  useLayoutEffect(() => {
    if (!probe || !onFirstTextPaint || isFirstTextPaintProbeCompleted(probe)) return;
    if (typeof requestAnimationFrame !== "function" || typeof cancelAnimationFrame !== "function") {
      return;
    }
    const mountedAt = Date.now();
    ensureFirstTextPaintVisibilityTracking(mountedAt);
    let hiddenDuringPaintObserved = currentDocumentVisibilityState() !== "visible";
    const onVisibilityChange = () => {
      if (currentDocumentVisibilityState() !== "visible") hiddenDuringPaintObserved = true;
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    let first = 0;
    let second = 0;
    let cancelled = false;
    first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        if (cancelled || isFirstTextPaintProbeCompleted(probe)) return;
        const paintedAt = Date.now();
        const latencyMs = Math.max(0, paintedAt - probe.startedAt);
        const summary = sharedTurnTelemetryTracker.recordFirstTextPaint({
          turnId: probe.clientMessageId,
          traceId: probe.traceId,
          sessionId: probe.sessionId,
          startedAt: probe.startedAt,
          frameAt: probe.frameAt ?? mountedAt,
          paintedAt,
          backgroundAtFrame: probe.backgroundAtFrame,
          hiddenBeforeFrame: probe.hiddenBeforeFrame,
          hiddenDuringPaintObserved,
          probe,
        });
        onFirstTextPaint({
          traceId: probe.traceId,
          sessionId: probe.sessionId,
          clientMessageId: probe.clientMessageId,
          latencyMs,
          backgroundAtFrame: probe.backgroundAtFrame,
          visibilityState: summary.visibilityState,
          wasHidden: summary.backgroundTainted,
          hiddenDurationMs: summary.hiddenDurationMs,
          visibleLatencyMs: summary.visibleLatencyMs,
          visibilityPath: summary.visibilityPath,
          visibilityReason: summary.visibilityReason,
          ...(probe.deviceClass ? { deviceClass: probe.deviceClass } : {}),
        });
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(first);
      if (second) cancelAnimationFrame(second);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [probe, onFirstTextPaint]);
  return null;
}
