import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatMessage } from "../chat/model";
import {
  type FirstTextPaintProbeHandle,
  TurnTelemetryTracker,
  type TurnVisibilitySource,
  getCompletedFirstTextPaintSummary,
  isFirstTextPaintProbeCompleted,
  projectTurnTelemetrySummary,
} from "../chat/turnTelemetryTracker";

function makeControllableVisibilitySource(initialBackground = false): {
  source: TurnVisibilitySource;
  setBackground: (bg: boolean) => void;
  listenerCount: () => number;
} {
  let background = initialBackground;
  const listeners = new Set<(bg: boolean) => void>();
  return {
    source: {
      isBackground: () => background,
      subscribeBackgroundChange: (cb) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
    },
    setBackground: (next: boolean) => {
      background = next;
      for (const cb of listeners) cb(background);
    },
    listenerCount: () => listeners.size,
  };
}

describe("TurnTelemetryTracker (zero-DOM foreground/background pipeline, OCV5-1185 P0-4C)", () => {
  it("records pure foreground milestones and computes pureForegroundPaintMs", () => {
    let now = 10_000;
    const { source, listenerCount } = makeControllableVisibilitySource(false);
    const tracker = new TurnTelemetryTracker(source, { now: () => now });

    tracker.recordTurnSubmitted("turn-fg", 10_000, {
      traceId: "a".repeat(32),
      sessionId: "sess-fg",
    });
    assert.equal(listenerCount(), 1);

    now = 10_400;
    tracker.recordFirstThinking("turn-fg", 10_400);
    now = 11_100;
    tracker.recordFirstText("turn-fg", 11_100);
    now = 11_135;
    const summary = tracker.recordFirstTextPaint({
      turnId: "turn-fg",
      paintedAt: 11_135,
    });

    assert.equal(Object.isFrozen(summary), true);
    assert.equal(Object.isFrozen(summary.visibilityIntervals), true);
    assert.equal(summary.submittedAt, 10_000);
    assert.equal(summary.firstThinkingAt, 10_400);
    assert.equal(summary.firstTextAt, 11_100);
    assert.equal(summary.paintedAt, 11_135);
    assert.equal(summary.backgroundTainted, false);
    assert.equal(summary.visibilityBucket, "foreground");
    assert.equal(summary.pureForegroundPaintMs, 1_135);
    assert.equal(summary.hiddenDurationMs, 0);
    assert.equal(summary.visibleLatencyMs, 1_135);
    assert.equal(summary.visibilityPath, "visible");
    assert.equal(summary.visibilityReason, "hidden_0s");
    assert.deepEqual(summary.visibilityIntervals, [
      { startAt: 10_000, endAt: 11_135, background: false },
    ]);

    tracker.reset();
    assert.equal(listenerCount(), 0);
  });

  it("taints turns hidden during wait or paint and omits pureForegroundPaintMs", () => {
    let now = 1_000;
    const { source, setBackground } = makeControllableVisibilitySource(false);
    const tracker = new TurnTelemetryTracker(source, { now: () => now });

    tracker.recordTurnSubmitted("turn-bg", 1_000, {
      traceId: "b".repeat(32),
      sessionId: "sess-bg",
    });

    // Backgrounded from t=2_000 to t=62_000 (60s hidden during wait)
    now = 2_000;
    setBackground(true);
    now = 62_000;
    setBackground(false);

    now = 63_000;
    tracker.recordFirstText("turn-bg", 63_000, { hiddenBeforeFrame: true });
    now = 63_050;
    const summary = tracker.recordFirstTextPaint({ turnId: "turn-bg", paintedAt: 63_050 });

    assert.equal(summary.backgroundTainted, true);
    assert.equal(summary.visibilityBucket, "background_tainted");
    assert.equal(summary.pureForegroundPaintMs, undefined);
    assert.equal(summary.hiddenDurationMs, 60_000);
    assert.equal(summary.visibleLatencyMs, 2_050);
    assert.equal(summary.visibilityPath, "hidden_during_wait");
    assert.equal(summary.visibilityReason, "hidden_30s_2m_mostly_hidden");
    assert.deepEqual(summary.visibilityIntervals, [
      { startAt: 1_000, endAt: 2_000, background: false },
      { startAt: 2_000, endAt: 62_000, background: true },
      { startAt: 62_000, endAt: 63_050, background: false },
    ]);
  });

  it("tracks completed probes in external WeakMap without mutating frozen ChatMessage._firstTextPaintProbe", () => {
    const now = 5_000;
    const { source } = makeControllableVisibilitySource(false);
    const tracker = new TurnTelemetryTracker(source, { now: () => now });

    const probe: FirstTextPaintProbeHandle = Object.freeze({
      traceId: "c".repeat(32),
      sessionId: "sess-probe",
      clientMessageId: "u-probe",
      startedAt: 4_000,
      frameAt: 4_950,
      backgroundAtFrame: false,
      hiddenBeforeFrame: false,
    });
    const frozenMsg: ChatMessage = Object.freeze({
      id: "a-probe",
      role: "assistant",
      text: "hello",
      ts: 4_950,
      _clientMessageId: "u-probe",
      _firstTextPaintProbe: probe,
    });

    assert.equal(isFirstTextPaintProbeCompleted(probe), false);
    const summary = tracker.recordFirstTextPaint({
      turnId: probe.clientMessageId,
      traceId: probe.traceId,
      sessionId: probe.sessionId,
      startedAt: probe.startedAt,
      frameAt: probe.frameAt,
      paintedAt: 5_000,
      backgroundAtFrame: probe.backgroundAtFrame,
      hiddenBeforeFrame: probe.hiddenBeforeFrame,
      probe,
    });

    assert.equal(isFirstTextPaintProbeCompleted(probe), true);
    assert.equal(getCompletedFirstTextPaintSummary(probe), summary);
    // Input ChatMessage and its _firstTextPaintProbe property were never mutated in place.
    assert.equal(frozenMsg._firstTextPaintProbe, probe);
    assert.equal(
      projectTurnTelemetrySummary("u-probe", [frozenMsg], undefined, tracker),
      summary,
    );
  });
});
