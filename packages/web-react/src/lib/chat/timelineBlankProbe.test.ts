import { act, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useScrollPaintRangeEffect,
  useTimelineBlankProbeEffect,
} from "../../components/chat/messageRenderer/viewportScrollEffects";
import { createPaintGeometry } from "../../components/chat/messageRenderer/paintGeometry";
import { createStickToBottomController } from "./stickToBottom";
import type { CardCallbacks } from "../../components/chat/cards";
import {
  BLANK_CONFIRM_SAMPLES,
  BLANK_HEAL_COOLDOWN_MS,
  BLANK_HEAL_MAX_COOLDOWN_MS,
  BLANK_SAMPLE_INTERVAL_MS,
  buildSnapshot,
  classifyBlank,
  collectProbeInput,
  computeBlankHealBackoffMs,
  createBlankDetector,
  describeBlankFrictionContext,
  isHealableSpacerBlank,
  type BlankClassification,
  type BlankProbeInput,
  type BlankProbeReport,
  type BlankSelfHealContext,
  type RowGeometry,
} from "./timelineBlankProbe";

function row(partial: Partial<RowGeometry> & { top: number; height: number }): RowGeometry {
  return {
    key: partial.key ?? `k${partial.top}`,
    top: partial.top,
    height: partial.height,
    skipped: partial.skipped ?? false,
    live: partial.live ?? false,
    innerHeight: partial.innerHeight ?? partial.height,
    kind: partial.kind ?? "tape",
  };
}

function input(over: Partial<BlankProbeInput> = {}): BlankProbeInput {
  return {
    scroller: { scrollTop: 1000, scrollHeight: 2000, clientHeight: 700 },
    rows: [row({ top: 0, height: 300 }), row({ top: 316, height: 500 })],
    spacerTop: null,
    spacerBottom: null,
    footer: null,
    windowCount: 2,
    paintCount: 2,
    paintStart: 0,
    paintEnd: 2,
    sending: true,
    followBottom: true,
    messagesLength: 2,
    ...over,
  };
}

describe("classifyBlank", () => {
  it("is ok when painted rows cover the viewport", () => {
    expect(classifyBlank(input())).toBe("ok");
  });

  it("is ok when only the footer (turn activity) fills a short viewport tail", () => {
    // Rows end above the viewport; the footer alone covers >25% of the viewport.
    expect(classifyBlank(input({
      rows: [row({ top: -900, height: 800 })],
      footer: { top: 0, height: 200 },
    }))).toBe("ok");
  });

  it("flags rows that intersect the viewport but are content-visibility skipped", () => {
    expect(classifyBlank(input({
      rows: [row({ top: 0, height: 700, skipped: true })],
    }))).toBe("rows_skipped_in_viewport");
  });

  it("flags rows whose card rendered nothing (zero inner height)", () => {
    expect(classifyBlank(input({
      rows: [row({ top: 0, height: 16, innerHeight: 0 }), row({ top: 16, height: 16, innerHeight: 0 })],
      footer: { top: 40, height: 38 },
    }))).toBe("rows_zero_height_in_viewport");
  });

  it("flags viewport sitting inside the bottom spacer (stale paint range)", () => {
    expect(classifyBlank(input({
      rows: [row({ top: -2000, height: 300 })],
      spacerBottom: { cssHeight: 4000, top: -1600 },
    }))).toBe("viewport_in_bottom_spacer");
  });

  it("flags viewport sitting inside the top spacer", () => {
    expect(classifyBlank(input({
      rows: [row({ top: 3000, height: 300 })],
      spacerTop: { cssHeight: 13600, top: -9000 },
    }))).toBe("viewport_in_top_spacer");
  });

  it("flags viewport scrolled past all mounted content (scrollHeight lies)", () => {
    expect(classifyBlank(input({
      rows: [row({ top: -900, height: 300 })],
    }))).toBe("viewport_past_content");
  });

  it("flags an empty list that should have rows", () => {
    expect(classifyBlank(input({ rows: [], windowCount: 80 }))).toBe("no_rows_mounted");
    expect(classifyBlank(input({ rows: [], windowCount: 0 }))).toBe("ok");
  });

  it("does not flag a genuinely short session (content shorter than viewport)", () => {
    expect(classifyBlank(input({
      scroller: { scrollTop: 0, scrollHeight: 700, clientHeight: 700 },
      rows: [row({ top: 32, height: 90 }), row({ top: 138, height: 120 })],
      footer: { top: 274, height: 38 },
    }))).toBe("ok");
  });

  it("does not flag a single 48px short message in a 900px viewport", () => {
    expect(classifyBlank(input({
      scroller: { scrollTop: 0, scrollHeight: 900, clientHeight: 900 },
      rows: [row({ top: 32, height: 48 })],
      windowCount: 1,
      paintCount: 1,
      paintEnd: 1,
      messagesLength: 1,
    }))).toBe("ok");
  });

  it("exempts short sessions with 1-2px subpixel/DPR rounding or iOS overscroll, while flagging real overflow (OCV5-137)", () => {
    const baseShort = {
      rows: [row({ top: 32, height: 48 })],
      windowCount: 1,
      paintCount: 1,
      paintEnd: 1,
      messagesLength: 1,
    };
    // Subpixel DPR / MessageListStickyChrome rounding: scrollHeight = vh + 1 and scrollTop = 1
    expect(classifyBlank(input({
      ...baseShort,
      scroller: { scrollTop: 1, scrollHeight: 901, clientHeight: 900 },
    }))).toBe("ok");
    // 2px boundary tolerance + 2px top edge rounding
    expect(classifyBlank(input({
      ...baseShort,
      scroller: { scrollTop: 2, scrollHeight: 902, clientHeight: 900 },
      rows: [row({ top: -2, height: 48 })],
    }))).toBe("ok");
    // iOS rubber-band overscroll (negative scrollTop)
    expect(classifyBlank(input({
      ...baseShort,
      scroller: { scrollTop: -2, scrollHeight: 900, clientHeight: 900 },
      rows: [row({ top: 34, height: 48 })],
    }))).toBe("ok");
    // Counter-examples: overflow > 2px or scrollTop > 2px must NOT be exempted
    expect(classifyBlank(input({
      ...baseShort,
      scroller: { scrollTop: 0, scrollHeight: 903, clientHeight: 900 },
    }))).toBe("viewport_gap_unknown");
    expect(classifyBlank(input({
      ...baseShort,
      scroller: { scrollTop: 3, scrollHeight: 900, clientHeight: 900 },
    }))).toBe("viewport_gap_unknown");
  });

  it("classifies viewport positioned above all mounted rows as viewport_above_content (OCV5-137)", () => {
    expect(classifyBlank(input({
      scroller: { scrollTop: 0, scrollHeight: 2000, clientHeight: 700 },
      rows: [row({ top: 700, height: 300 }), row({ top: 1016, height: 300 })],
    }))).toBe("viewport_above_content");
    expect(classifyBlank(input({
      scroller: { scrollTop: 120, scrollHeight: 2000, clientHeight: 700 },
      rows: [row({ top: 960, height: 200 })],
    }))).toBe("viewport_above_content");
    // Top spacer covering viewport takes precedence over viewport_above_content
    expect(classifyBlank(input({
      rows: [row({ top: 1200, height: 300 })],
      spacerTop: { cssHeight: 1500, top: -300 },
    }))).toBe("viewport_in_top_spacer");
  });

  it("exempts tiny soft-keyboard viewport (<160px) pinned at true bottom, while still flagging real blanks", () => {
    // Tablet soft keyboard shrinks scroller to 90px; at true bottom, last row ends right above 12px padding.
    expect(classifyBlank(input({
      scroller: { scrollTop: 1910, scrollHeight: 2000, clientHeight: 90 },
      rows: [row({ top: -180, height: 168 })],
      windowCount: 12,
      paintCount: 12,
      paintStart: 0,
      paintEnd: 12,
    }))).toBe("ok");

    // Counter-example 1: real past-content blank (last row is 600px above viewport) MUST still trigger!
    expect(classifyBlank(input({
      scroller: { scrollTop: 1910, scrollHeight: 2000, clientHeight: 90 },
      rows: [row({ top: -900, height: 300 })],
      windowCount: 12,
      paintCount: 12,
      paintStart: 0,
      paintEnd: 12,
    }))).toBe("viewport_past_content");

    // Counter-example 2: real bottom-spacer blank in tiny viewport MUST still trigger!
    expect(classifyBlank(input({
      scroller: { scrollTop: 1910, scrollHeight: 2000, clientHeight: 90 },
      rows: [row({ top: -200, height: 180 })],
      spacerBottom: { cssHeight: 500, top: 0 },
      windowCount: 100,
      paintCount: 12,
      paintStart: 0,
      paintEnd: 12,
    }))).toBe("viewport_in_bottom_spacer");

    // Counter-example 3: normal viewport (>=160px) scrolled past content MUST still trigger!
    expect(classifyBlank(input({
      scroller: { scrollTop: 1800, scrollHeight: 2000, clientHeight: 200 },
      rows: [row({ top: -180, height: 168 })],
      windowCount: 12,
      paintCount: 12,
      paintStart: 0,
      paintEnd: 12,
    }))).toBe("viewport_past_content");
  });
});

describe("createBlankDetector", () => {
  const short = input({
    scroller: { scrollTop: 0, scrollHeight: 800, clientHeight: 800 },
    rows: [row({ top: 32, height: 80 })],
    windowCount: 1, paintCount: 1, paintEnd: 1, messagesLength: 1,
  });

  it("does not confirm a fully painted 80px message after three samples in an 800px viewport", () => {
    const detector = createBlankDetector();
    for (const at of [1000, 2000, 3000]) expect(detector.sample(short, at)).toBeNull();
    expect(detector.isConfirmed()).toBe(false);
  });

  const anomalies: [string, Partial<BlankProbeInput>, BlankClassification][] = [
    ["scrollable gap", { scroller: { scrollTop: 3200, scrollHeight: 4000, clientHeight: 800 } }, "viewport_gap_unknown"],
    ["missing rows", { windowCount: 80, paintCount: 80, paintEnd: 80, messagesLength: 80 }, "viewport_gap_unknown"],
    ["clipped row", { rows: [row({ top: 790, height: 80 })] }, "viewport_gap_unknown"],
    ["skipped card", { rows: [row({ top: 32, height: 80, skipped: true })] }, "rows_skipped_in_viewport"],
    ["empty card", { rows: [row({ top: 32, height: 80, innerHeight: 0 })] }, "rows_zero_height_in_viewport"],
    ["zero-height row", { rows: [row({ top: 32, height: 0 })] }, "rows_zero_height_in_viewport"],
    ["spacer", { spacerBottom: { top: 128, cssHeight: 640 } }, "viewport_in_bottom_spacer"],
  ];
  it.each(anomalies)("still confirms one mounted row: %s", (_, change, classification) => {
    const detector = createBlankDetector();
    const blank = { ...short, ...change };
    expect(detector.sample(blank, 1000)).toBeNull();
    expect(detector.sample(blank, 2000)).toBeNull();
    expect(detector.sample(blank, 3000)?.classification).toBe(classification);
  });

  it("needs consecutive blank samples before reporting, and resets on ok", () => {
    const detector = createBlankDetector({ reportCooldownMs: 60_000 });
    const blank = input({ rows: [row({ top: 0, height: 700, skipped: true })] });
    let report = null;
    for (let i = 0; i < BLANK_CONFIRM_SAMPLES - 1; i += 1) {
      report = detector.sample(blank, 1000 * (i + 1));
      expect(report).toBeNull();
    }
    expect(detector.sample(input(), 5000)).toBeNull(); // ok resets the streak
    for (let i = 0; i < BLANK_CONFIRM_SAMPLES - 1; i += 1) {
      expect(detector.sample(blank, 6000 + 1000 * i)).toBeNull();
    }
    report = detector.sample(blank, 9000);
    expect(report?.code).toBe("TIMELINE_BLANK_VIEWPORT");
    expect(report?.classification).toBe("rows_skipped_in_viewport");
    expect(report?.durationMs).toBe(3000); // From 6000, not the pre-reset samples or a fixed interval.
    expect(detector.isConfirmed()).toBe(true);
  });

  it("reports once per cooldown while the blank persists, snapshot keeps updating", () => {
    const detector = createBlankDetector({ confirmSamples: 1, reportCooldownMs: 10_000 });
    const blank = input({ rows: [row({ top: 0, height: 700, skipped: true })] });
    expect(detector.sample(blank, 0)?.durationMs).toBe(0);
    expect(detector.sample(blank, 5000)).toBeNull();
    expect(detector.lastSnapshot()?.at).toBe(5000);
    expect(detector.sample(blank, 10_000)?.durationMs).toBe(10_000);
  });

  it("triggers bounded spacer self-heal once per cooldown and reports recovered when healed", () => {
    expect(isHealableSpacerBlank("viewport_in_bottom_spacer")).toBe(true);
    expect(isHealableSpacerBlank("viewport_in_top_spacer")).toBe(true);
    expect(isHealableSpacerBlank("viewport_past_content")).toBe(false);

    const onSpacerBlankHeal = vi.fn();
    const recovered: BlankProbeReport[] = [];
    const detector = createBlankDetector({
      healCooldownMs: 15_000,
      onSpacerBlankHeal,
      onHealRecovered: (report) => recovered.push(report),
    });

    const spacerBlank = input({
      rows: [row({ top: -2000, height: 300 })],
      spacerBottom: { cssHeight: 4000, top: -1600 },
    });

    // Sample 1 fires heal; sample 2 recovers to ok -> emits recovered report, never confirms failure
    expect(detector.sample(spacerBlank, 1_000)).toBeNull();
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(1);
    expect(onSpacerBlankHeal).toHaveBeenCalledWith("viewport_in_bottom_spacer", expect.any(Object));
    expect(detector.sample(input(), 2_000)).toBeNull();
    expect(detector.isConfirmed()).toBe(false);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "viewport_in_bottom_spacer",
      outcome: "recovered",
      durationMs: 1_000,
    });

    // Within heal cooldown, another spacer blank does not re-trigger heal and still confirms real failure!
    expect(detector.sample(spacerBlank, 5_000)).toBeNull();
    expect(detector.sample(spacerBlank, 6_000)).toBeNull();
    const failed = detector.sample(spacerBlank, 7_000);
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(1);
    expect(failed?.classification).toBe("viewport_in_bottom_spacer");
    expect(failed?.outcome).toBe("failed");

    // After cooldown expires, heal can trigger again
    expect(detector.sample(input(), 20_000)).toBeNull();
    expect(detector.sample(spacerBlank, 21_000)).toBeNull();
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(2);
  });

  it("computes deterministic exponential backoff bounded by maxCooldownMs", () => {
    expect(computeBlankHealBackoffMs(15_000, 0, 120_000)).toBe(15_000);
    expect(computeBlankHealBackoffMs(15_000, 1, 120_000)).toBe(30_000);
    expect(computeBlankHealBackoffMs(15_000, 2, 120_000)).toBe(60_000);
    expect(computeBlankHealBackoffMs(15_000, 3, 120_000)).toBe(120_000);
    expect(computeBlankHealBackoffMs(15_000, 10, 120_000)).toBe(120_000);
    expect(BLANK_HEAL_COOLDOWN_MS).toBe(15_000);
    expect(BLANK_HEAL_MAX_COOLDOWN_MS).toBe(120_000);
  });

  it("debounces 1-frame glitches and triggers one-shot onBlankHeal + recovery report for non-spacer TIMELINE_BLANK_VIEWPORT", () => {
    const healed: BlankSelfHealContext[] = [];
    const recovered: BlankProbeReport[] = [];
    const detector = createBlankDetector({
      healCooldownMs: 15_000,
      healDebounceSamples: 2,
      onBlankHeal: (ctx) => healed.push(ctx),
      onHealRecovered: (report) => recovered.push(report),
    });

    const pastContentBlank = input({ rows: [row({ top: -900, height: 300 })] });

    // 1-frame transient glitch -> debounced, never invokes onBlankHeal
    expect(detector.sample(pastContentBlank, 1_000)).toBeNull();
    expect(healed).toHaveLength(0);
    expect(detector.sample(input(), 2_000)).toBeNull();
    expect(healed).toHaveLength(0);

    // Sustained blank: sample 1 debounces, sample 2 triggers controlled one-shot heal
    expect(detector.sample(pastContentBlank, 3_000)).toBeNull();
    expect(healed).toHaveLength(0);
    expect(detector.sample(pastContentBlank, 4_000)).toBeNull();
    expect(healed).toHaveLength(1);
    expect(healed[0]).toMatchObject({
      classification: "viewport_past_content",
      attempt: 1,
      streak: 2,
      elapsedMs: 1_000,
      nextCooldownMs: 15_000,
    });
    expect(detector.selfHealState()).toMatchObject({
      pending: true,
      attemptsInEpisode: 1,
      totalAttempts: 1,
      consecutiveFailures: 0,
      exhausted: true,
    });

    // Next sample recovers to ok -> emits recovered outcome and never confirms failure
    expect(detector.sample(input(), 5_000)).toBeNull();
    expect(detector.isConfirmed()).toBe(false);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "viewport_past_content",
      outcome: "recovered",
      durationMs: 1_000,
    });
    expect(detector.selfHealState()).toMatchObject({
      pending: false,
      attemptsInEpisode: 0,
      consecutiveFailures: 0,
      exhausted: false,
    });
  });

  it("enforces one-shot per episode and exponential backoff across failed heals, resetting backoff after recovery", () => {
    const onBlankHeal = vi.fn();
    const recovered: BlankProbeReport[] = [];
    const detector = createBlankDetector({
      confirmSamples: 3,
      reportCooldownMs: 60_000,
      healCooldownMs: 10_000,
      healMaxCooldownMs: 40_000,
      healDebounceSamples: 2,
      onBlankHeal,
      onHealRecovered: (report) => recovered.push(report),
    });

    const skippedBlank = input({ rows: [row({ top: 0, height: 700, skipped: true })] });

    // Episode 1: triggers at t=2_000, fails to recover at t=3_000 -> consecutiveFailures=1, backoff=20_000 (next allowed at t=22_000)
    expect(detector.sample(skippedBlank, 1_000)).toBeNull();
    expect(detector.sample(skippedBlank, 2_000)).toBeNull();
    expect(onBlankHeal).toHaveBeenCalledTimes(1);
    const fail1 = detector.sample(skippedBlank, 3_000);
    expect(fail1).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "rows_skipped_in_viewport",
      outcome: "failed",
    });
    expect(detector.selfHealState()).toMatchObject({
      pending: false,
      consecutiveFailures: 1,
      nextAllowedHealAt: 22_000,
      exhausted: true,
    });

    // Still continuously blank past backoff (t=30_000): one-shot episode cap prevents re-triggering
    expect(detector.sample(skippedBlank, 30_000)).toBeNull();
    expect(onBlankHeal).toHaveBeenCalledTimes(1);

    // Episode 2 starts after brief ok, BEFORE backed-off deadline (t=15_000 > base 10s, < backed-off 20s)
    const detector2 = createBlankDetector({
      confirmSamples: 3,
      reportCooldownMs: 60_000,
      healCooldownMs: 10_000,
      healMaxCooldownMs: 40_000,
      healDebounceSamples: 2,
      onBlankHeal,
      onHealRecovered: (report) => recovered.push(report),
    });
    onBlankHeal.mockClear();
    expect(detector2.sample(skippedBlank, 1_000)).toBeNull();
    expect(detector2.sample(skippedBlank, 2_000)).toBeNull();
    expect(onBlankHeal).toHaveBeenCalledTimes(1);
    expect(detector2.sample(skippedBlank, 3_000)?.outcome).toBe("failed");
    // Transient ok ends Episode 1, but failed-heal backoff (20_000ms -> t=22_000) remains active
    expect(detector2.sample(input(), 10_000)).toBeNull();
    expect(detector2.sample(skippedBlank, 14_000)).toBeNull();
    expect(detector2.sample(skippedBlank, 15_000)).toBeNull(); // 13s since t=2_000 (< 20s backoff)
    expect(onBlankHeal).toHaveBeenCalledTimes(1);

    // Once past t=22_000, Episode 3 can heal again and recovers -> resets consecutiveFailures to 0!
    expect(detector2.sample(input(), 21_000)).toBeNull();
    expect(detector2.sample(skippedBlank, 22_000)).toBeNull();
    expect(detector2.sample(skippedBlank, 23_000)).toBeNull();
    expect(onBlankHeal).toHaveBeenCalledTimes(2);
    expect(detector2.sample(input(), 24_000)).toBeNull();
    expect(recovered.at(-1)?.outcome).toBe("recovered");
    expect(detector2.selfHealState().consecutiveFailures).toBe(0);

    // Next episode after successful recovery uses base 10_000ms cooldown again (t=33_000 >= 23_000 + 10_000)
    expect(detector2.sample(skippedBlank, 32_500)).toBeNull();
    expect(detector2.sample(skippedBlank, 33_500)).toBeNull();
    expect(onBlankHeal).toHaveBeenCalledTimes(3);
  });

  it("defers failure confirmation for one observation cycle when onBlankHeal fires at confirmSamples, isolates throws, honors classification filters, and resets cleanly", () => {
    const throwingHeal = vi.fn(() => {
      throw new Error("heal failed synchronously");
    });
    const detector = createBlankDetector({
      confirmSamples: 2,
      healDebounceSamples: 2,
      healClassifications: ["no_rows_mounted"],
      onBlankHeal: throwingHeal,
    });

    const pastContent = input({ rows: [row({ top: -900, height: 300 })] });
    const noRows = input({ rows: [], windowCount: 25 });

    // Non-matching classification bypasses onBlankHeal and confirms at confirmSamples
    expect(detector.sample(pastContent, 1_000)).toBeNull();
    expect(detector.sample(pastContent, 2_000)?.classification).toBe("viewport_past_content");
    expect(throwingHeal).not.toHaveBeenCalled();

    detector.reset();
    expect(detector.isConfirmed()).toBe(false);
    expect(detector.lastSnapshot()).toBeNull();

    // Matching classification triggers throwing onBlankHeal on sample 2 and defers failure to sample 3
    expect(detector.sample(noRows, 10_000)).toBeNull();
    expect(detector.sample(noRows, 11_000)).toBeNull();
    expect(throwingHeal).toHaveBeenCalledTimes(1);
    const failed = detector.sample(noRows, 12_000);
    expect(failed).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "no_rows_mounted",
      outcome: "failed",
    });
  });

  it("defers failure judgment when spacer heal triggers right at cooldown expiry on streak >= confirmSamples", () => {
    const onSpacerBlankHeal = vi.fn();
    const recovered: BlankProbeReport[] = [];
    const detector = createBlankDetector({
      confirmSamples: 3,
      healCooldownMs: 15_000,
      onSpacerBlankHeal,
      onHealRecovered: (report) => recovered.push(report),
    });

    const spacerBlank = input({
      rows: [row({ top: -2000, height: 300 })],
      spacerBottom: { cssHeight: 4000, top: -1600 },
    });

    // Episode 1: heals at t=0 and recovers at t=1_000 -> nextAllowedHealAt = 15_000
    expect(detector.sample(spacerBlank, 0)).toBeNull();
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(1);
    expect(detector.sample(input(), 1_000)).toBeNull();
    expect(recovered).toHaveLength(1);

    // Episode 2: consecutive blanks at t=13s (streak=1), t=14s (streak=2), t=15s (streak=3, cooldown just expired)
    expect(detector.sample(spacerBlank, 13_000)).toBeNull();
    expect(detector.sample(spacerBlank, 14_000)).toBeNull();
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(1);

    // At t=15_000, spacer heal fires for the first time in this episode; MUST NOT fail on the same sample
    expect(detector.sample(spacerBlank, 15_000)).toBeNull();
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(2);
    expect(detector.selfHealState().pending).toBe(true);
    expect(detector.selfHealState().consecutiveFailures).toBe(0);
    expect(detector.isConfirmed()).toBe(false);

    // Recovering on the next sample emits recovered without doubling backoff
    expect(detector.sample(input(), 16_000)).toBeNull();
    expect(recovered).toHaveLength(2);
    expect(recovered[1]).toMatchObject({
      classification: "viewport_in_bottom_spacer",
      outcome: "recovered",
      durationMs: 1_000,
    });
    expect(detector.selfHealState().consecutiveFailures).toBe(0);

    // Counter-example: if blank persists on the sample AFTER cooldown-expiry heal, it fails and backs off
    expect(detector.sample(spacerBlank, 28_000)).toBeNull();
    expect(detector.sample(spacerBlank, 29_000)).toBeNull();
    expect(detector.sample(spacerBlank, 30_000)).toBeNull(); // heal fires (#3), deferred
    expect(onSpacerBlankHeal).toHaveBeenCalledTimes(3);
    const failed = detector.sample(spacerBlank, 31_000);
    expect(failed?.outcome).toBe("failed");
    expect(detector.selfHealState().consecutiveFailures).toBe(1);
    expect(detector.selfHealState().nextAllowedHealAt).toBe(60_000);
  });
});

describe("buildSnapshot", () => {
  it("captures nearby rows without any text and sums heights", () => {
    const rows = Array.from({ length: 10 }, (_, i) => row({ top: -2000 + i * 300, height: 284, key: `tape:${i}` }));
    const snap = buildSnapshot(input({ rows }), "viewport_gap_unknown", 42);
    expect(snap.at).toBe(42);
    expect(snap.rowsMounted).toBe(10);
    expect(snap.rowsHeightSum).toBe(2840);
    expect(snap.nearbyRows.length).toBeGreaterThan(0);
    expect(snap.nearbyRows.length).toBeLessThanOrEqual(10);
    expect(JSON.stringify(snap)).not.toContain("innerText");
  });

  it("derives bounded snake_case L1 telemetry path and reason across blank sub-classifications", () => {
    const pathRe = /^[a-z0-9_]{1,32}$/;
    const reasonRe = /^[a-z0-9_]{1,48}$/;
    const cases: Array<[Partial<BlankProbeInput>, BlankClassification, { path: string; reason: string }]> = [
      [
        {
          scroller: { scrollTop: 200, scrollHeight: 15400, clientHeight: 800 },
          rows: [row({ top: 32, height: 80, key: "secret-row-key" })],
          windowCount: 80, paintCount: 1, paintEnd: 1, sending: true, followBottom: false,
        },
        "viewport_gap_unknown",
        { path: "send_nf_vh_std_r1", reason: "partial_mount_gap" },
      ],
      [
        {
          scroller: { scrollTop: 3200, scrollHeight: 4000, clientHeight: 800 },
          rows: [row({ top: 32, height: 80 })],
          windowCount: 1, paintCount: 1, paintEnd: 1, sending: false, followBottom: true,
        },
        "viewport_gap_unknown",
        { path: "idle_fb_vh_std_r1", reason: "scrollable_sparse_bottom" },
      ],
      [
        {
          scroller: { scrollTop: 0, scrollHeight: 800, clientHeight: 800 },
          rows: [row({ top: 790, height: 80 })],
          windowCount: 1, paintCount: 1, paintEnd: 1, sending: false, followBottom: null,
        },
        "viewport_gap_unknown",
        { path: "idle_na_vh_std_r1", reason: "short_row_clipped" },
      ],
      [
        {
          scroller: { scrollTop: 500, scrollHeight: 2000, clientHeight: 280 },
          rows: [row({ top: -400, height: 80 }), row({ top: 500, height: 80 })],
          windowCount: 2, paintCount: 2, paintEnd: 2, sending: true, followBottom: false,
        },
        "viewport_gap_unknown",
        { path: "send_nf_vh_sm_r2_9", reason: "scrollable_no_inview_gap" },
      ],
      [
        {
          scroller: { scrollTop: 0, scrollHeight: 2000, clientHeight: 120 },
          rows: [row({ top: 300, height: 80 })],
          windowCount: 1, paintCount: 1, paintEnd: 1, sending: true, followBottom: true,
        },
        "viewport_above_content",
        { path: "send_fb_vh_tiny_r1", reason: "above_content_at_top" },
      ],
    ];
    for (const [over, classification, expected] of cases) {
      const snap = buildSnapshot(input(over), classification, 100);
      const ctx = describeBlankFrictionContext(snap, classification);
      expect(ctx).toEqual(expected);
      expect(ctx.path).toMatch(pathRe);
      expect(ctx.reason).toMatch(reasonRe);
      expect(JSON.stringify(ctx)).not.toContain("secret-row-key");
    }
  });
});

describe("collectProbeInput", () => {
  it("measures visible transient-notice-banner in footer when turn-activity-footer is empty", () => {
    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { value: 600 });

    const root = document.createElement("div");
    const activity = document.createElement("div");
    activity.setAttribute("data-testid", "turn-activity-footer");
    activity.getBoundingClientRect = () =>
      ({ top: 100, bottom: 100, left: 0, right: 800, width: 800, height: 0, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

    const banner = document.createElement("div");
    banner.setAttribute("data-testid", "transient-notice-banner");
    banner.getBoundingClientRect = () =>
      ({ top: 100, bottom: 184, left: 0, right: 800, width: 800, height: 84, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

    root.append(activity, banner);
    const probe = collectProbeInput({
      scroller,
      root,
      paintStart: 0,
      paintEnd: 1,
      sending: false,
      followBottom: true,
      messagesLength: 1,
    });
    expect(probe.footer).toEqual({ top: 100, height: 84 });
  });
});

describe("useTimelineBlankProbeEffect production onBlankHeal wiring", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeRect(top: number, height: number): DOMRect {
    return {
      top,
      bottom: top + height,
      left: 0,
      right: 800,
      width: 800,
      height,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  }

  it("triggers bounded syncPaintRange heal for no_rows_mounted and reports recovered without writing scrollTop", () => {
    vi.useFakeTimers();
    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () => makeRect(0, 600);
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { value: 1800 });
    let scrollTopWrites = 0;
    let scrollTopVal = 400;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopWrites += 1;
        scrollTopVal = v;
      },
    });

    const root = document.createElement("div");
    root.setAttribute("data-timeline-window-count", "20");
    root.setAttribute("data-timeline-paint-count", "0");

    const reports: BlankProbeReport[] = [];
    const syncPaintRange = vi.fn((_opts?: { force?: boolean }) => {
      // Simulate paint range resync mounting a visible row on the next frame
      const rowEl = document.createElement("div");
      rowEl.setAttribute("data-chat-virtual-key", "tape:healed-1");
      rowEl.getBoundingClientRect = () => makeRect(20, 320);
      const inner = document.createElement("div");
      inner.getBoundingClientRect = () => makeRect(20, 320);
      rowEl.append(inner);
      root.append(rowEl);
      root.setAttribute("data-timeline-paint-count", "1");
    });

    const cb = {
      onTimelineBlank: ({ report }: { sessionId?: string; report: BlankProbeReport }) => {
        reports.push(report);
      },
    } as unknown as CardCallbacks;

    const { unmount } = renderHook(() => {
      const listRootRef = useRef<HTMLDivElement | null>(root);
      const blankDetectorRef = useRef(createBlankDetector());
      const blankProbeStateRef = useRef({
        paintStart: 0,
        paintEnd: 0,
        sending: true,
        messagesLength: 20,
      });
      const followBottomRefBox = useRef(undefined);
      const syncPaintRangeRef = useRef<((opts?: { force?: boolean }) => void) | null>(syncPaintRange);
      useTimelineBlankProbeEffect({
        scrollParent: scroller,
        sessionId: "sess-heal-1",
        cb,
        listRootRef,
        blankDetectorRef,
        blankProbeStateRef,
        followBottomRefBox,
        syncPaintRangeRef,
      });
    });

    // Sample 1 debounces; Sample 2 triggers onBlankHeal -> syncPaintRange({ force: true })
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
    });
    expect(syncPaintRange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
    });
    expect(syncPaintRange).toHaveBeenCalledTimes(1);
    expect(syncPaintRange).toHaveBeenCalledWith({ force: true });
    expect(scrollTopWrites).toBe(0);

    // Sample 3 observes the mounted row -> emits recovered report
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "no_rows_mounted",
      outcome: "recovered",
    });
    expect(scrollTopWrites).toBe(0);
    unmount();
  });

  it("temporarily reveals content-visibility skipped rows in viewport and restores inline style on rAF / unmount", () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
      rafQueue.push(fn);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () => makeRect(0, 600);
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { value: 1800 });
    Object.defineProperty(scroller, "scrollTop", { value: 200 });

    const root = document.createElement("div");
    root.setAttribute("data-timeline-window-count", "4");
    root.setAttribute("data-timeline-paint-count", "1");

    const rowEl = document.createElement("div");
    rowEl.setAttribute("data-chat-virtual-key", "tape:skipped-1");
    rowEl.getBoundingClientRect = () => makeRect(10, 420);
    const inner = document.createElement("div");
    inner.getBoundingClientRect = () => makeRect(10, 420);
    rowEl.append(inner);
    let browserSkipped = true;
    Object.defineProperty(rowEl, "offsetHeight", {
      configurable: true,
      get: () => {
        if (rowEl.style.contentVisibility === "visible") {
          browserSkipped = false;
        }
        return 420;
      },
    });
    (rowEl as HTMLElement & { checkVisibility: (opts?: unknown) => boolean }).checkVisibility = () => {
      if (rowEl.style.contentVisibility === "visible") {
        browserSkipped = false;
        return true;
      }
      return !browserSkipped;
    };
    root.append(rowEl);

    const reports: BlankProbeReport[] = [];
    const syncPaintRange = vi.fn();
    const cb = {
      onTimelineBlank: ({ report }: { sessionId?: string; report: BlankProbeReport }) => {
        reports.push(report);
      },
    } as unknown as CardCallbacks;

    const { unmount } = renderHook(() => {
      const listRootRef = useRef<HTMLDivElement | null>(root);
      const blankDetectorRef = useRef(createBlankDetector());
      const blankProbeStateRef = useRef({
        paintStart: 0,
        paintEnd: 4,
        sending: false,
        messagesLength: 4,
      });
      const followBottomRefBox = useRef(undefined);
      const syncPaintRangeRef = useRef<((opts?: { force?: boolean }) => void) | null>(syncPaintRange);
      useTimelineBlankProbeEffect({
        scrollParent: scroller,
        sessionId: "sess-heal-2",
        cb,
        listRootRef,
        blankDetectorRef,
        blankProbeStateRef,
        followBottomRefBox,
        syncPaintRangeRef,
      });
    });

    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 2);
    });
    expect(syncPaintRange).toHaveBeenCalledTimes(1);
    expect(rowEl.style.contentVisibility).toBe("visible");
    expect(rafQueue.length).toBeGreaterThan(0);

    // Next rAF restores inline content-visibility property cleanly
    act(() => {
      for (const fn of rafQueue.splice(0)) fn(16);
    });
    expect(rowEl.style.contentVisibility).toBe("");

    // Sample 3 observes un-skipped row -> emits recovered report
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "rows_skipped_in_viewport",
      outcome: "recovered",
    });

    unmount();
    vi.unstubAllGlobals();
  });

  it("self-heals tablet/small-viewport (<360px) and <80-row blanks by settling stuck marginBlockStart and syncing paintRange (OCV5-1451)", () => {
    vi.useFakeTimers();
    const stick = createStickToBottomController();
    stick.following.current = false;

    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    scroller.getBoundingClientRect = () => makeRect(0, 280);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 280 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 4000 });
    scroller.scrollTop = 1000;

    const root = document.createElement("div");
    root.setAttribute("data-testid", "timeline-short-list");
    root.setAttribute("data-timeline-window-count", "40");
    root.setAttribute("data-timeline-paint-count", "40");
    const rowEl = document.createElement("div");
    rowEl.setAttribute("data-chat-virtual-key", "tape:row-0");
    Object.defineProperty(rowEl, "offsetHeight", { configurable: true, value: 180 });
    const inner = document.createElement("div");
    rowEl.append(inner);
    root.append(rowEl);
    scroller.append(root);

    const cache = new Map<string, number>();
    const paintGeometry = createPaintGeometry(cache);
    const offsetPx = () => Number.parseFloat(root.style.marginBlockStart) || 0;
    // Live row rect reflects any stuck marginBlockStart offset pushing content below viewport
    const liveRowRect = () => makeRect(40 + offsetPx(), 180);
    rowEl.getBoundingClientRect = liveRowRect;
    inner.getBoundingClientRect = liveRowRect;

    // Simulate an interrupted gesture leaving a large positive marginBlockStart (+1200px),
    // which shoves all mounted rows below the 280px tablet viewport -> viewport_above_content!
    stick.beginWheelFence();
    paintGeometry.preserve(
      scroller,
      { key: "tape:row-0", top: 1240, scrollTop: 1000, scrollHeight: 4000, dataIndex: null },
      stick.canRestick,
    );
    expect(offsetPx()).toBe(1200);
    expect(rowEl.getBoundingClientRect().top).toBe(1240);

    const reports: BlankProbeReport[] = [];
    const paintRanges: Array<{ start: number; end: number }> = [];
    const setPaintRange = vi.fn((updater: ((prev: { start: number; end: number }) => { start: number; end: number }) | { start: number; end: number }) => {
      const prev = paintRanges.at(-1) ?? { start: 10, end: 25 };
      const next = typeof updater === "function" ? updater(prev) : updater;
      paintRanges.push(next);
    });
    const cb = {
      onTimelineBlank: ({ report }: { sessionId?: string; report: BlankProbeReport }) => {
        reports.push(report);
      },
    } as unknown as CardCallbacks;

    const { unmount } = renderHook(() => {
      const listRootRef = useRef<HTMLDivElement | null>(root);
      const visibleCountRef = useRef(40);
      const visibleKeysRef = useRef(Array.from({ length: 40 }, (_, i) => `tape:row-${i}`));
      const followBottomRefBox = useRef(stick.canRestick);
      const rowHeightCacheRef = useRef(cache);
      const pinStartRef = useRef<number | undefined>(undefined);
      const lastViewportAnchorRef = useRef(null);
      const forcedPaintRangeRef = useRef<{ start: number; end: number; scrollTop: number; count: number } | null>({
        start: 10, end: 25, scrollTop: 1000, count: 40,
      });
      const syncPaintRangeRef = useRef<((opts?: { force?: boolean }) => void) | null>(null);
      const blankDetectorRef = useRef(createBlankDetector());
      const blankProbeStateRef = useRef({
        paintStart: 0,
        paintEnd: 40,
        sending: false,
        messagesLength: 40,
      });
      useScrollPaintRangeEffect({
        paintGeometry,
        scrollParent: scroller,
        windowVersion: 0,
        sessionId: "sess-tablet-heal",
        messagesLength: 40,
        listRootRef,
        visibleCountRef,
        visibleKeysRef,
        followBottomRefBox,
        rowHeightCacheRef,
        pinStartRef,
        lastViewportAnchorRef,
        forcedPaintRangeRef,
        syncPaintRangeRef,
        setPaintRange,
      });
      useTimelineBlankProbeEffect({
        scrollParent: scroller,
        sessionId: "sess-tablet-heal",
        cb,
        listRootRef,
        blankDetectorRef,
        blankProbeStateRef,
        followBottomRefBox,
        syncPaintRangeRef,
      });
    });

    // Normal mount update skipped setPaintRange because clientHeight=280<360 and count=40<80
    expect(setPaintRange).not.toHaveBeenCalled();

    // Sample 1 debounces; Sample 2 triggers onBlankHeal -> syncPaintRange({ force: true })
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 2);
    });
    expect(offsetPx()).toBe(0);
    expect(root.style.marginBlockStart).toBe("");
    expect(cache.get("tape:row-0")).toBe(180);
    expect(setPaintRange).toHaveBeenCalledTimes(1);
    expect(paintRanges.at(-1)).toEqual({ start: 0, end: 40 });

    // Sample 3 observes the settled row back inside [0, 280) -> emits recovered report
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "viewport_above_content",
      outcome: "recovered",
    });

    unmount();
    scroller.remove();
  });

  it("self-heals long-session (>=80 rows) tablet split-screen (<360px) viewport_past_content with stuck negative marginBlockStart", () => {
    vi.useFakeTimers();
    const stick = createStickToBottomController();
    stick.following.current = false;

    const scroller = document.createElement("div");
    document.body.appendChild(scroller);
    scroller.getBoundingClientRect = () => makeRect(0, 260);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 260 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 24000 });
    scroller.scrollTop = 12000;

    const root = document.createElement("div");
    root.setAttribute("data-testid", "timeline-short-list");
    root.setAttribute("data-timeline-window-count", "120");
    root.setAttribute("data-timeline-paint-count", "120");
    const rowEl = document.createElement("div");
    rowEl.setAttribute("data-chat-virtual-key", "tape:row-80");
    Object.defineProperty(rowEl, "offsetHeight", { configurable: true, value: 160 });
    const inner = document.createElement("div");
    rowEl.append(inner);
    root.append(rowEl);
    scroller.append(root);

    const cache = new Map<string, number>();
    const paintGeometry = createPaintGeometry(cache);
    const offsetPx = () => Number.parseFloat(root.style.marginBlockStart) || 0;
    const liveRowRect = () => makeRect(30 + offsetPx(), 160);
    rowEl.getBoundingClientRect = liveRowRect;
    inner.getBoundingClientRect = liveRowRect;

    // Stuck negative marginBlockStart (-1000px) pushes all rows above viewport -> viewport_past_content
    stick.beginWheelFence();
    paintGeometry.preserve(
      scroller,
      { key: "tape:row-80", top: -970, scrollTop: 12000, scrollHeight: 24000, dataIndex: null },
      stick.canRestick,
    );
    expect(offsetPx()).toBe(-1000);

    const reports: BlankProbeReport[] = [];
    const paintRanges: Array<{ start: number; end: number }> = [];
    const setPaintRange = vi.fn((updater: ((prev: { start: number; end: number }) => { start: number; end: number }) | { start: number; end: number }) => {
      const prev = paintRanges.at(-1) ?? { start: 80, end: 100 };
      const next = typeof updater === "function" ? updater(prev) : updater;
      paintRanges.push(next);
    });
    const cb = {
      onTimelineBlank: ({ report }: { sessionId?: string; report: BlankProbeReport }) => {
        reports.push(report);
      },
    } as unknown as CardCallbacks;

    const { unmount } = renderHook(() => {
      const listRootRef = useRef<HTMLDivElement | null>(root);
      const visibleCountRef = useRef(120);
      const visibleKeysRef = useRef(Array.from({ length: 120 }, (_, i) => `tape:row-${i}`));
      const followBottomRefBox = useRef(stick.canRestick);
      const rowHeightCacheRef = useRef(cache);
      const pinStartRef = useRef<number | undefined>(undefined);
      const lastViewportAnchorRef = useRef(null);
      const forcedPaintRangeRef = useRef<{ start: number; end: number; scrollTop: number; count: number } | null>(null);
      const syncPaintRangeRef = useRef<((opts?: { force?: boolean }) => void) | null>(null);
      const blankDetectorRef = useRef(createBlankDetector());
      const blankProbeStateRef = useRef({
        paintStart: 80,
        paintEnd: 100,
        sending: true,
        messagesLength: 120,
      });
      useScrollPaintRangeEffect({
        paintGeometry,
        scrollParent: scroller,
        windowVersion: 0,
        sessionId: "sess-tablet-long",
        messagesLength: 120,
        listRootRef,
        visibleCountRef,
        visibleKeysRef,
        followBottomRefBox,
        rowHeightCacheRef,
        pinStartRef,
        lastViewportAnchorRef,
        forcedPaintRangeRef,
        syncPaintRangeRef,
        setPaintRange,
      });
      useTimelineBlankProbeEffect({
        scrollParent: scroller,
        sessionId: "sess-tablet-long",
        cb,
        listRootRef,
        blankDetectorRef,
        blankProbeStateRef,
        followBottomRefBox,
        syncPaintRangeRef,
      });
    });

    // Normal mount skips setPaintRange because clientHeight=260<360
    expect(setPaintRange).not.toHaveBeenCalled();

    // Sample 1 debounces; Sample 2 triggers onBlankHeal -> settles marginBlockStart & resets paintRange to [0, 120)
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 2);
    });
    expect(offsetPx()).toBe(0);
    expect(setPaintRange).toHaveBeenCalledTimes(1);
    expect(paintRanges.at(-1)).toEqual({ start: 0, end: 120 });

    // Sample 3 observes settled row -> emits recovered report
    act(() => {
      vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      code: "TIMELINE_BLANK_VIEWPORT",
      classification: "viewport_past_content",
      outcome: "recovered",
    });

    unmount();
    scroller.remove();
  });

  it("stops idle polling once healthy, wakes on scroll/DOM mutation, and pauses when tab is hidden", () => {
    vi.useFakeTimers();
    const scroller = document.createElement("div");
    let measureCalls = 0;
    scroller.getBoundingClientRect = () => {
      measureCalls += 1;
      return makeRect(0, 600);
    };
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { value: 1200 });
    Object.defineProperty(scroller, "scrollTop", { value: 300 });

    const root = document.createElement("div");
    root.setAttribute("data-timeline-window-count", "4");
    root.setAttribute("data-timeline-paint-count", "1");
    const rowEl = document.createElement("div");
    rowEl.setAttribute("data-chat-virtual-key", "tape:healthy-1");
    rowEl.getBoundingClientRect = () => makeRect(0, 480);
    const inner = document.createElement("div");
    inner.getBoundingClientRect = () => makeRect(0, 480);
    rowEl.append(inner);
    root.append(rowEl);

    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visState,
    });

    try {
      const { unmount } = renderHook(() => {
        const listRootRef = useRef<HTMLDivElement | null>(root);
        const blankDetectorRef = useRef(createBlankDetector());
        const blankProbeStateRef = useRef({
          paintStart: 0,
          paintEnd: 4,
          sending: false,
          messagesLength: 4,
        });
        const followBottomRefBox = useRef(undefined);
        const syncPaintRangeRef = useRef<((opts?: { force?: boolean }) => void) | null>(null);
        useTimelineBlankProbeEffect({
          scrollParent: scroller,
          sessionId: "sess-idle-stop",
          cb: {} as CardCallbacks,
          listRootRef,
          blankDetectorRef,
          blankProbeStateRef,
          followBottomRefBox,
          syncPaintRangeRef,
        });
      });

      // One initial check runs after mount, then healthy idle viewport stops polling.
      act(() => {
        vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS);
      });
      expect(measureCalls).toBe(1);

      act(() => {
        vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 60);
      });
      expect(measureCalls).toBe(1);

      // Burst of scroll events schedules a single throttled check, then stops again.
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
        scroller.dispatchEvent(new Event("scroll"));
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(measureCalls).toBe(1);
      act(() => {
        vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 5);
      });
      expect(measureCalls).toBe(2);

      // Hiding tab cancels pending scheduled check; returning visible runs one throttled check.
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
        visState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => {
        vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 10);
      });
      expect(measureCalls).toBe(2);

      act(() => {
        visState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => {
        vi.advanceTimersByTime(BLANK_SAMPLE_INTERVAL_MS * 5);
      });
      expect(measureCalls).toBe(3);

      unmount();
    } finally {
      if (origVis) Object.defineProperty(document, "visibilityState", origVis);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("R2: collectProbeInput skips checkVisibility and inner rect reads for off-screen non-last rows", () => {
    const scroller = document.createElement("div");
    scroller.getBoundingClientRect = () => makeRect(0, 600);
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    Object.defineProperty(scroller, "scrollHeight", { value: 4000 });
    Object.defineProperty(scroller, "scrollTop", { value: 2000 });

    const root = document.createElement("div");
    root.setAttribute("data-timeline-window-count", "4");
    root.setAttribute("data-timeline-paint-count", "4");

    const checkVisCalls: string[] = [];
    const innerRectCalls: string[] = [];
    const specs = [
      { key: "tape:off-top-1", top: -1200, height: 100 },
      { key: "tape:off-top-2", top: -500, height: 100 },
      { key: "tape:in-view", top: 100, height: 300 },
      { key: "tape:off-bottom-last", top: 900, height: 120 },
    ];
    for (const s of specs) {
      const rowEl = document.createElement("div");
      rowEl.setAttribute("data-chat-virtual-key", s.key);
      rowEl.getBoundingClientRect = () => makeRect(s.top, s.height);
      (rowEl as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = () => {
        checkVisCalls.push(s.key);
        return true;
      };
      const inner = document.createElement("div");
      inner.getBoundingClientRect = () => {
        innerRectCalls.push(s.key);
        return makeRect(s.top, s.height);
      };
      rowEl.append(inner);
      root.append(rowEl);
    }

    const collected = collectProbeInput({
      scroller,
      root,
      paintStart: 0,
      paintEnd: 4,
      sending: true,
      followBottom: true,
      messagesLength: 4,
    });

    expect(collected.rows).toHaveLength(4);
    expect(checkVisCalls).toEqual(["tape:in-view", "tape:off-bottom-last"]);
    expect(innerRectCalls).toEqual(["tape:in-view", "tape:off-bottom-last"]);
    expect(classifyBlank(collected)).toBe("ok");
  });
});
