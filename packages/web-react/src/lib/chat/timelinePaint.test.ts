import { describe, expect, test } from "vitest";
import {
  PAINT_ESTIMATE_PX,
  PAINT_ENABLE_ITEMS,
  PAINT_MIN_ITEMS,
  ROW_GAP_PX,
  checkDomPaintCoverage,
  computePaintRange,
  computeSpacerRecoveryRange,
  createRowGeometryWarmup,
  indexAtOffsetPx,
  measureMountedRowHeight,
  measureRevealedSlice,
  measuredRangePx,
  medianPx,
  paintRangeCoversViewport,
  paintWindowEnabled,
  revealWarmupSlice,
  rowHeightEstimatePx,
  selectPaintRange,
  syncMountedRowHeights,
} from "./timelinePaint";

function keys(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `row-${i}`);
}

function keyAt(ids: string[]) {
  return (index: number) => ids[index] ?? "";
}

describe("computePaintRange prefix sums", () => {
  test("reading deep in history scans the prefix only once for both overscan edges", () => {
    const ids = keys(800);
    let reads = 0;
    const range = computePaintRange({
      count: ids.length, scrollTop: 168_480, clientHeight: 720, followBottom: false,
      keyAt: (i) => { reads++; return ids[i]!; },
      heights: new Map(), gapPx: ROW_GAP_PX,
    });
    expect(range).toEqual({ start: 775, end: 789 });
    expect(reads).toBeLessThanOrEqual(range.end);
  });

  test("reading edges keep exact row ends, gaps, tall rows and tail clamping", () => {
    const ids = keys(80);
    const heights = new Map([["row-0", 84], ["row-30", 3_000]]);
    const rangeAt = (scrollTop: number) => computePaintRange({
      count: ids.length, scrollTop, clientHeight: 400, followBottom: false,
      keyAt: keyAt(ids), heights, estimatePx: 84, gapPx: ROW_GAP_PX,
    });
    // The overscan edges are top - 600 and top + 1000; each short row spans 84 + 16.
    expect(rangeAt(683.5)).toEqual({ start: 0, end: 17 });
    expect(rangeAt(684)).toEqual({ start: 1, end: 18 });
    expect(rangeAt(692)).toEqual({ start: 1, end: 18 });
    expect(rangeAt(4_000)).toEqual({ start: 30, end: 42 });
    expect(rangeAt(20_000)).toEqual({ start: 68, end: 80 });
  });

  test("stable or clearly changed ranges do not walk the whole history for hysteresis", () => {
    let reads = 0;
    const prev = { start: 260, end: 280 };
    const params = {
      prev, count: 300, followBottom: false, scrollTop: 56000, clientHeight: 700,
      keyAt: (i: number) => { reads++; return String(i); }, heights: new Map<string, number>(),
    };
    expect(selectPaintRange({ ...params, next: { ...prev } })).toBe(prev);
    const next = { start: 240, end: 260 };
    expect(selectPaintRange({ ...params, next })).toBe(next);
    expect(reads).toBe(0);
  });

  test("unmeasured rows fall back to 200px", () => {
    const ids = keys(20);
    const heights = new Map<string, number>();
    expect(indexAtOffsetPx(20, 0, keyAt(ids), heights)).toBe(0);
    expect(indexAtOffsetPx(20, 199, keyAt(ids), heights)).toBe(0);
    expect(indexAtOffsetPx(20, 200, keyAt(ids), heights)).toBe(1);
    expect(indexAtOffsetPx(20, 201, keyAt(ids), heights)).toBe(1);
    expect(indexAtOffsetPx(20, 10_000, keyAt(ids), heights)).toBe(20);

    const range = computePaintRange({
      count: 20,
      scrollTop: 0,
      clientHeight: 400,
      followBottom: false,
      keyAt: keyAt(ids),
      heights,
    });
    expect(range.start).toBe(0);
    expect(range.end).toBeGreaterThanOrEqual(PAINT_MIN_ITEMS);
    expect(range.end).toBeLessThanOrEqual(20);
  });

  test("session median replaces the 200px estimate once enough rows are measured", () => {
    const few = new Map<string, number>([["a", 60], ["b", 64], ["c", 900]]);
    expect(rowHeightEstimatePx(few)).toBe(PAINT_ESTIMATE_PX);
    const enough = new Map<string, number>([["a", 60], ["b", 64], ["c", 900], ["d", 72]]);
    // 60,64,72,900 → median = (64+72)/2 = 68；单条 900px 代码块不能把估高拉走
    expect(rowHeightEstimatePx(enough)).toBe(68);
    expect(medianPx([])).toBeNull();
    expect(medianPx([5])).toBe(5);
    expect(medianPx([1, 3, 2])).toBe(2);
  });

  test("estimatePx drives unmeasured rows in prefix sums and spacers", () => {
    const ids = keys(20);
    const heights = new Map<string, number>([["row-0", 100]]);
    expect(indexAtOffsetPx(20, 100 + 59, keyAt(ids), heights, 60)).toBe(1);
    expect(indexAtOffsetPx(20, 100 + 60, keyAt(ids), heights, 60)).toBe(2);
    expect(measuredRangePx(0, 20, keyAt(ids), heights, 60)).toBe(100 + 19 * 60);
    // default remains 200px for callers that do not pass one
    expect(measuredRangePx(0, 20, keyAt(ids), heights)).toBe(100 + 19 * 200);
    const range = computePaintRange({
      count: 20,
      scrollTop: 0,
      clientHeight: 400,
      followBottom: false,
      keyAt: keyAt(ids),
      heights,
      estimatePx: 60,
    });
    // 400 + overscan 600 = 1000px → 100 + 15*60 = 1000 → end 索引 16，再 +1
    expect(range.start).toBe(0);
    expect(range.end).toBe(17);
  });

  test("measured heights locate start/end by pixel, mixed with 200px holes", () => {
    const ids = keys(30);
    const heights = new Map<string, number>([
      ["row-0", 100],
      ["row-1", 400],
      // row-2 unmeasured → 200
      ["row-3", 800],
    ]);
    // prefix: 0, 100, 500, 700, 1500, then +200 each
    expect(indexAtOffsetPx(30, 99, keyAt(ids), heights)).toBe(0);
    expect(indexAtOffsetPx(30, 100, keyAt(ids), heights)).toBe(1);
    expect(indexAtOffsetPx(30, 500, keyAt(ids), heights)).toBe(2);
    expect(indexAtOffsetPx(30, 700, keyAt(ids), heights)).toBe(3);
    expect(indexAtOffsetPx(30, 1500, keyAt(ids), heights)).toBe(4);

    const range = computePaintRange({
      count: 30,
      scrollTop: 500,
      clientHeight: 200,
      followBottom: false,
      keyAt: keyAt(ids),
      heights,
    });
    // overscan ≥ 200; startPx ≈ 200 → row 1; endPx ≈ 1000 → inside 800px row 3
    expect(range.start).toBeGreaterThan(0);
    expect(range.start).toBeLessThanOrEqual(2);
    expect(range.end).toBeGreaterThan(3);
    expect(range.end).toBeLessThan(30);
  });

  test("followBottom walks from the tail using measured heights", () => {
    const ids = keys(20);
    const heights = new Map<string, number>(ids.map((id) => [id, 500]));
    const range = computePaintRange({
      count: 20,
      scrollTop: 9000,
      clientHeight: 400,
      followBottom: true,
      keyAt: keyAt(ids),
      heights,
    });
    expect(range.end).toBe(20);
    expect(range.start).toBeGreaterThan(0);
    expect(range.start).toBeLessThan(20);
    expect(range.end - range.start).toBeGreaterThanOrEqual(PAINT_MIN_ITEMS);
  });

  test("pinStart keeps the in-flight user row mounted when it is near the paint window", () => {
    const ids = keys(80);
    const heights = new Map<string, number>(ids.map((id) => [id, 200]));
    const range = computePaintRange({
      count: 80,
      scrollTop: 14_000,
      clientHeight: 600,
      followBottom: true,
      keyAt: keyAt(ids),
      heights,
      pinStart: 60,
    });
    expect(range.end).toBe(80);
    expect(range.start).toBeLessThanOrEqual(60);
    expect(range.start).toBe(60);
  });

  test("C: sending 但用户在顶部时，远处 pin 不把画窗 union 到 lastUser", () => {
    const ids = keys(300);
    const heights = new Map<string, number>();
    const base = computePaintRange({
      count: 300,
      scrollTop: 0,
      clientHeight: 600,
      followBottom: false,
      keyAt: keyAt(ids),
      heights,
    });
    const pinned = computePaintRange({
      count: 300,
      scrollTop: 0,
      clientHeight: 600,
      followBottom: false,
      keyAt: keyAt(ids),
      heights,
      pinStart: 280,
    });
    expect(pinned.start).toBe(base.start);
    expect(pinned.end).toBe(base.end);
    expect(pinned.end).toBeLessThanOrEqual(base.end + PAINT_MIN_ITEMS);
  });

  test("E: 不传 pinStart 时贴底画窗不钉上轮 user", () => {
    const ids = keys(80);
    const heights = new Map<string, number>(ids.map((id) => [id, 200]));
    const idle = computePaintRange({
      count: 80,
      scrollTop: 14_000,
      clientHeight: 600,
      followBottom: true,
      keyAt: keyAt(ids),
      heights,
    });
    const wouldPin = computePaintRange({
      count: 80,
      scrollTop: 14_000,
      clientHeight: 600,
      followBottom: true,
      keyAt: keyAt(ids),
      heights,
      pinStart: 20,
    });
    expect(idle.end).toBe(80);
    expect(idle.start).toBeGreaterThan(20);
    expect(wouldPin.start).toBe(idle.start);
    expect(wouldPin.end).toBe(idle.end);
  });

  test("viewport coverage is false when the painted span sits in a spacer below the view", () => {
    const ids = keys(81);
    const heights = new Map<string, number>();
    expect(paintRangeCoversViewport({
      start: 0,
      end: 80,
      count: 81,
      scrollTop: 15_600,
      clientHeight: 600,
      keyAt: keyAt(ids),
      heights,
    })).toBe(false);
    expect(paintRangeCoversViewport({
      start: 69,
      end: 81,
      count: 81,
      scrollTop: 15_600,
      clientHeight: 600,
      keyAt: keyAt(ids),
      heights,
    })).toBe(true);
  });

  test("selectPaintRange absorbs tail append instead of leaving the new row in the spacer", () => {
    const ids = keys(81);
    const heights = new Map<string, number>();
    const chosen = selectPaintRange({
      prev: { start: 55, end: 80 },
      next: { start: 56, end: 81 },
      followBottom: false,
      count: 81,
      scrollTop: 15_600,
      clientHeight: 600,
      keyAt: keyAt(ids),
      heights,
      pinStart: 80,
    });
    expect(chosen.end).toBe(81);
    expect(chosen.start).toBeLessThanOrEqual(80);
  });

  test("D: pin 不生效时近底 append 仍吸收 end，结果含新 user 下标 80", () => {
    const ids = keys(81);
    const heights = new Map<string, number>();
    const next = computePaintRange({
      count: 81,
      scrollTop: 15_600,
      clientHeight: 600,
      followBottom: false,
      keyAt: keyAt(ids),
      heights,
    });
    const chosen = selectPaintRange({
      prev: { start: 68, end: 80 },
      next,
      followBottom: false,
      count: 81,
      scrollTop: 15_600,
      clientHeight: 600,
      keyAt: keyAt(ids),
      heights,
    });
    expect(chosen.end).toBeGreaterThan(80);
    expect(chosen.start).toBeLessThanOrEqual(80);
  });

  test("hysteresis still holds when the previous window covers the viewport", () => {
    const ids = keys(80);
    const heights = new Map<string, number>();
    const chosen = selectPaintRange({
      prev: { start: 20, end: 50 },
      next: { start: 21, end: 51 },
      followBottom: false,
      count: 80,
      scrollTop: 6_000,
      clientHeight: 600,
      keyAt: keyAt(ids),
      heights,
    });
    expect(chosen).toEqual({ start: 20, end: 51 });
  });
});

describe("idle row-geometry warmup", () => {
  function fakeRow(key: string, realHeight: number): HTMLElement {
    const style = {
      contentVisibility: "",
      removeProperty(name: string) {
        if (name === "content-visibility") this.contentVisibility = "";
      },
    };
    return {
      getAttribute: (name: string) => (name === "data-chat-virtual-key" ? key : null),
      style,
      get offsetHeight() {
        return style.contentVisibility === "visible" ? realHeight : PAINT_ESTIMATE_PX;
      },
    } as unknown as HTMLElement;
  }

  test("片内行先被置 visible、隔帧测量、测完恢复 auto", () => {
    const rows = [
      fakeRow("a", 120),
      fakeRow("b", 240),
      fakeRow("c", 360),
      fakeRow("d", 480),
    ];
    const cache = new Map<string, number>();
    const queued: Array<() => void> = [];
    const warmup = createRowGeometryWarmup({
      getRows: () => rows,
      cache,
      sliceSize: 2,
      schedule: (cb) => {
        queued.push(cb);
        return () => {
          const at = queued.indexOf(cb);
          if (at >= 0) queued.splice(at, 1);
        };
      },
    });
    warmup.start();
    queued.shift()?.();
    expect(rows[3]!.style.contentVisibility).toBe("visible");
    expect(rows[2]!.style.contentVisibility).toBe("visible");
    expect(rows[1]!.style.contentVisibility).toBe("");
    expect(cache.size).toBe(0);

    queued.shift()?.();
    expect(cache.get("d")).toBe(480);
    expect(cache.get("c")).toBe(360);
    expect(rows.every((row) => row.style.contentVisibility === "")).toBe(true);

    queued.shift()?.();
    expect(rows[1]!.style.contentVisibility).toBe("visible");
    expect(rows[0]!.style.contentVisibility).toBe("visible");
    expect(cache.has("b")).toBe(false);

    queued.shift()?.();
    expect(cache.get("b")).toBe(240);
    expect(cache.get("a")).toBe(120);
    expect(rows.every((row) => row.style.contentVisibility === "")).toBe(true);
  });

  test("abort 时同步清掉强制 visible 的内联样式", () => {
    const rows = Array.from({ length: 8 }, (_, i) => fakeRow(`r${i}`, 220 + i));
    const cache = new Map<string, number>();
    const queued: Array<() => void> = [];
    const warmup = createRowGeometryWarmup({
      getRows: () => rows,
      cache,
      sliceSize: 4,
      schedule: (cb) => {
        queued.push(cb);
        return () => {
          const at = queued.indexOf(cb);
          if (at >= 0) queued.splice(at, 1);
        };
      },
    });
    warmup.start();
    queued.shift()?.();
    expect(rows.filter((row) => row.style.contentVisibility === "visible")).toHaveLength(4);
    expect(cache.size).toBe(0);
    warmup.abort();
    expect(warmup.aborted()).toBe(true);
    expect(queued).toHaveLength(0);
    expect(rows.every((row) => row.style.contentVisibility === "")).toBe(true);
    expect(cache.size).toBe(0);
  });

  test("skipped 状态下的 200px 读数不会入 cache", () => {
    const rows = [fakeRow("z", 480), fakeRow("y", 360)];
    const cache = new Map<string, number>();
    expect(rows[0]!.offsetHeight).toBe(PAINT_ESTIMATE_PX);
    expect(measureRevealedSlice(rows, cache)).toBe(0);
    expect(cache.size).toBe(0);

    const pending: HTMLElement[] = [];
    expect(revealWarmupSlice(rows, cache, pending, 2)).toBe(2);
    expect(rows[0]!.style.contentVisibility).toBe("visible");
    expect(rows[0]!.offsetHeight).toBe(480);
    expect(measureRevealedSlice(pending, cache)).toBe(2);
    expect(cache.get("z")).toBe(480);
    expect(cache.get("y")).toBe(360);
    expect(rows.every((row) => row.style.contentVisibility === "")).toBe(true);
  });

  test("0 高行测完不再入队，避免 idle 空转", () => {
    const rows = [fakeRow("z", 0), fakeRow("y", 0)];
    const cache = new Map<string, number>();
    const queued: Array<() => void> = [];
    const warmup = createRowGeometryWarmup({
      getRows: () => rows,
      cache,
      sliceSize: 2,
      schedule: (cb) => {
        queued.push(cb);
        return () => {
          const at = queued.indexOf(cb);
          if (at >= 0) queued.splice(at, 1);
        };
      },
    });
    warmup.start();
    queued.shift()?.();
    expect(rows.every((row) => row.style.contentVisibility === "visible")).toBe(true);
    queued.shift()?.();
    expect(cache.size).toBe(0);
    expect(rows.every((row) => row.style.contentVisibility === "")).toBe(true);
    queued.shift()?.();
    expect(queued).toHaveLength(0);
    expect(cache.size).toBe(0);
  });

  test("fallback estimate is the documented 200px", () => {
    expect(PAINT_ESTIMATE_PX).toBe(200);
  });

  test("skipped content-visibility rows do not enter the height cache", () => {
    const skipped = {
      offsetHeight: PAINT_ESTIMATE_PX,
      checkVisibility: ({ contentVisibilityAuto }: { contentVisibilityAuto?: boolean }) => {
        expect(contentVisibilityAuto).toBe(true);
        return false;
      },
    } as unknown as HTMLElement;
    expect(measureMountedRowHeight(skipped)).toBeNull();

    const relevant = {
      offsetHeight: 480,
      checkVisibility: () => true,
    } as unknown as HTMLElement;
    expect(measureMountedRowHeight(relevant)).toBe(480);
  });
});

describe("ROW_GAP_PX alignment, live height cache sync, and spacer lockout recovery", () => {
  test("ROW_GAP_PX prefix sums stay exact across 150 rows without drift", () => {
    const count = 150;
    const ids = keys(count);
    const heights = new Map<string, number>(ids.map((id, i) => [id, 80 + (i % 5) * 20]));
    const at = keyAt(ids);

    // Total DOM height: sum(h[i]) + (count - 1) * ROW_GAP_PX
    const expectedTotal =
      ids.reduce((acc, id) => acc + heights.get(id)!, 0) + (count - 1) * ROW_GAP_PX;
    expect(measuredRangePx(0, count, at, heights, PAINT_ESTIMATE_PX, ROW_GAP_PX)).toBe(expectedTotal);

    // Exact top offset of row 120 in DOM: sum(h[0..119]) + 120 * ROW_GAP_PX
    const row120Top =
      ids.slice(0, 120).reduce((acc, id) => acc + heights.get(id)!, 0) + 120 * ROW_GAP_PX;
    expect(indexAtOffsetPx(count, row120Top, at, heights, PAINT_ESTIMATE_PX, ROW_GAP_PX)).toBe(120);
    // Without gapPx, 120 gaps (1,920px) would drift indexAtOffsetPx far past row 120
    expect(indexAtOffsetPx(count, row120Top, at, heights, PAINT_ESTIMATE_PX, 0)).toBeGreaterThan(130);

    // Spacer + gap + painted + gap + spacer must equal total height for any interior slice
    const start = 40;
    const end = 85;
    const topSpacer = measuredRangePx(0, start, at, heights, PAINT_ESTIMATE_PX, ROW_GAP_PX);
    const painted = measuredRangePx(start, end, at, heights, PAINT_ESTIMATE_PX, ROW_GAP_PX);
    const bottomSpacer = measuredRangePx(end, count, at, heights, PAINT_ESTIMATE_PX, ROW_GAP_PX);
    expect(topSpacer + ROW_GAP_PX + painted + ROW_GAP_PX + bottomSpacer).toBe(expectedTotal);

    // Viewport coverage with ROW_GAP_PX aligns precisely with row 120
    expect(
      paintRangeCoversViewport({
        start: 110,
        end: 135,
        count,
        scrollTop: row120Top,
        clientHeight: 600,
        keyAt: at,
        heights,
        gapPx: ROW_GAP_PX,
      }),
    ).toBe(true);
    expect(
      paintRangeCoversViewport({
        start: 80,
        end: 100,
        count,
        scrollTop: row120Top,
        clientHeight: 600,
        keyAt: at,
        heights,
        gapPx: ROW_GAP_PX,
      }),
    ).toBe(false);
  });

  test("15,000px expanded process card collapsing to 48px updates cache and breaks bottom-spacer lockout", () => {
    const count = 120;
    const ids = keys(count);
    const at = keyAt(ids);
    const heights = new Map<string, number>(ids.map((id) => [id, 120]));
    // Active turn process card at row-45 was expanded to 15,000px and cached
    heights.set("row-45", 15_000);

    // Previous paint window [40, 53) was around row-45
    const prev = { start: 40, end: 53 };
    const scrollTop = 12_000;
    const clientHeight = 600;

    // With stale 15,000px cache, paintRangeCoversViewport falsely thinks [40, 53) covers scrollTop=12,000
    expect(
      paintRangeCoversViewport({
        start: prev.start,
        end: prev.end,
        count,
        scrollTop,
        clientHeight,
        keyAt: at,
        heights,
        gapPx: ROW_GAP_PX,
      }),
    ).toBe(true);

    // Now simulate DOM re-measure after row-45 collapses to 48px
    const root = document.createElement("div");
    const collapsedRow = document.createElement("div");
    collapsedRow.setAttribute("data-chat-virtual-key", "row-45");
    Object.defineProperty(collapsedRow, "offsetHeight", { configurable: true, value: 48 });
    (collapsedRow as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = () => true;
    root.appendChild(collapsedRow);

    expect(syncMountedRowHeights(root, heights)).toBe(true);
    expect(heights.get("row-45")).toBe(48);
    // Re-measuring the exact same height reports no drift (prevents ResizeObserver loops)
    expect(syncMountedRowHeights(root, heights)).toBe(false);

    // After cache refresh, paintRangeCoversViewport recognizes [40, 53) no longer covers scrollTop=12,000
    expect(
      paintRangeCoversViewport({
        start: prev.start,
        end: prev.end,
        count,
        scrollTop,
        clientHeight,
        keyAt: at,
        heights,
        gapPx: ROW_GAP_PX,
      }),
    ).toBe(false);

    const next = computePaintRange({
      count,
      scrollTop,
      clientHeight,
      followBottom: false,
      keyAt: at,
      heights,
      gapPx: ROW_GAP_PX,
    });
    const chosen = selectPaintRange({
      prev,
      next,
      followBottom: false,
      count,
      scrollTop,
      clientHeight,
      keyAt: at,
      heights,
      gapPx: ROW_GAP_PX,
    });
    expect(chosen.start).toBeGreaterThan(prev.end);
    expect(chosen.end).toBeGreaterThan(80);
  });

  test("a boxless spacer cannot mask an actual opposite-side gap after switching", () => {
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
    const root = document.createElement("div");
    const top = document.createElement("div");
    const bottom = document.createElement("div");
    top.dataset.testid = "timeline-paint-spacer-top";
    bottom.dataset.testid = "timeline-paint-spacer-bottom";
    top.style.height = bottom.style.height = "12000px";
    root.append(top, bottom);
    expect(checkDomPaintCoverage(scroller, root).desynced).toBe(false);
    bottom.getBoundingClientRect = () => new DOMRect(0, -4000, 800, 12000);
    expect(checkDomPaintCoverage(scroller, root).reason).toBe("bottom_spacer_in_viewport");
    // A measured width still allows the CSS-height fallback.
    top.getBoundingClientRect = () => new DOMRect(0, -600, 800, 0);
    expect(checkDomPaintCoverage(scroller, root).reason).toBe("top_spacer_in_viewport");
  });

  test("checkDomPaintCoverage + computeSpacerRecoveryRange break lockout even when an offscreen row stays stale in cache", () => {
    const count = 160;
    const ids = keys(count);
    const at = keyAt(ids);
    const heights = new Map<string, number>(ids.map((id) => [id, 120]));
    // Offscreen row-10 (inside top spacer) holds a stale 25,000px cached height
    heights.set("row-10", 25_000);

    const prev = { start: 20, end: 34 };
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 700 });
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 700, left: 0, right: 800, width: 800, height: 700, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const root = document.createElement("div");
    const rowEl = document.createElement("div");
    rowEl.setAttribute("data-chat-virtual-key", "row-33");
    rowEl.getBoundingClientRect = () =>
      ({ top: -4200, bottom: -4080, left: 0, right: 800, width: 800, height: 120, x: 0, y: -4200, toJSON: () => ({}) }) as DOMRect;
    const bottomSpacer = document.createElement("div");
    bottomSpacer.setAttribute("data-testid", "timeline-paint-spacer-bottom");
    bottomSpacer.style.height = "16000px";
    bottomSpacer.getBoundingClientRect = () =>
      ({ top: -4064, bottom: 11936, left: 0, right: 800, width: 800, height: 16000, x: 0, y: -4064, toJSON: () => ({}) }) as DOMRect;
    root.append(rowEl, bottomSpacer);

    const domCoverage = checkDomPaintCoverage(scroller, root);
    expect(domCoverage).toEqual({ desynced: true, reason: "bottom_spacer_in_viewport" });

    // Suppose stale cache computed a stuck `next` that did not advance past prev.end (34)
    const recovered = computeSpacerRecoveryRange({
      prev,
      next: { start: 20, end: 34 },
      count,
      scroller,
      root,
      domCoverage,
      keyAt: at,
      heights,
      estimatePx: 120,
      gapPx: ROW_GAP_PX,
    });
    // 4064px into bottom spacer at 136px/row ≈ +30 rows beyond prev.end=34 -> ~64
    expect(recovered.end).toBeGreaterThan(prev.end + 20);
    expect(recovered.start).toBeGreaterThanOrEqual(prev.end);
    expect(recovered.end).toBeLessThanOrEqual(count);
  });

  test("checkDomPaintCoverage + computeSpacerRecoveryRange also recover top spacer intrusion", () => {
    const count = 160;
    const ids = keys(count);
    const at = keyAt(ids);
    const heights = new Map<string, number>(ids.map((id) => [id, 120]));
    const prev = { start: 100, end: 116 };

    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const root = document.createElement("div");
    const topSpacer = document.createElement("div");
    topSpacer.setAttribute("data-testid", "timeline-paint-spacer-top");
    topSpacer.style.height = "13600px";
    topSpacer.getBoundingClientRect = () =>
      ({ top: -5000, bottom: 8600, left: 0, right: 800, width: 800, height: 13600, x: 0, y: -5000, toJSON: () => ({}) }) as DOMRect;
    root.append(topSpacer);

    const domCoverage = checkDomPaintCoverage(scroller, root);
    expect(domCoverage).toEqual({ desynced: true, reason: "top_spacer_in_viewport" });

    const recovered = computeSpacerRecoveryRange({
      prev,
      next: { start: 100, end: 116 },
      count,
      scroller,
      root,
      domCoverage,
      keyAt: at,
      heights,
      estimatePx: 120,
      gapPx: ROW_GAP_PX,
    });
    expect(recovered.start).toBeLessThan(prev.start);
    expect(recovered.start).toBeLessThan(50);
    expect(recovered.end - recovered.start).toBeGreaterThanOrEqual(PAINT_MIN_ITEMS);
  });

  test("R2: paintWindowEnabled checks count threshold before reading scroller.clientHeight (avoids forced layout on <80 rows)", () => {
    let clientHeightReads = 0;
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => {
        clientHeightReads += 1;
        return 720;
      },
    });

    expect(paintWindowEnabled(scroller, PAINT_ENABLE_ITEMS - 1)).toBe(false);
    expect(clientHeightReads).toBe(0);

    expect(paintWindowEnabled(scroller, PAINT_ENABLE_ITEMS)).toBe(true);
    expect(clientHeightReads).toBe(1);
  });
});
