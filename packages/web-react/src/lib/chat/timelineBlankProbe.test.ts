import { describe, expect, it, vi } from "vitest";
import {
  BLANK_CONFIRM_SAMPLES,
  buildSnapshot,
  classifyBlank,
  collectProbeInput,
  createBlankDetector,
  isHealableSpacerBlank,
  type BlankClassification,
  type BlankProbeInput,
  type BlankProbeReport,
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
