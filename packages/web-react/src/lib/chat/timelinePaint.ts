/**
 * Chat timeline paint-window geometry.
 *
 * Indexing uses measured row-height prefix sums. Unmeasured rows fall back to
 * an estimate: the caller passes the median of rows already measured in this
 * session (`rowHeightEstimatePx`), or 200px before anything is measured. Idle
 * warmup force-visibles already-mounted rows for one frame so
 * `content-visibility: auto` records last remembered size, then measures.
 */

export const PAINT_ESTIMATE_PX = 200;
/** Vertical gap between adjacent timeline rows (`space-y-4` = 16px). */
export const ROW_GAP_PX = 16;
/** Height delta (px) beyond which a re-measured row invalidates the paint window. */
export const ROW_HEIGHT_DRIFT_THRESHOLD_PX = 4;
/** Fewer measured rows than this and the median is too noisy to beat 200px. */
export const ESTIMATE_MIN_SAMPLES = 4;
/** Floor so a tiny viewport still mounts a usable neighborhood. */
export const PAINT_MIN_ITEMS = 12;
/** Paint window turns on at the first-screen tail, not after a second +80 expand. */
export const PAINT_ENABLE_ITEMS = 80;
export const PAINT_ENABLE_VIEWPORT_PX = 360;
/** Overscan on each side, in viewports (≈1–2×). */
export const PAINT_OVERSCAN_VIEWPORTS = 1.5;
/** Skip setState when the window crawled by fewer than this many rows. */
export const PAINT_HYSTERESIS_ITEMS = 3;
export const ROW_WARMUP_SLICE = 6;
/** Initial tail locators to hydrate without waiting for the 600px IO. */
export const EAGER_PAYLOAD_TAIL_ITEMS = 8;
/** Nearby signed images to activate; keep tiny so we do not fill the 6-fetch gate. */
export const EAGER_MEDIA_TAIL_ITEMS = 2;

export function paintWindowEnabled(
  scroller: { clientHeight: number } | null | undefined,
  count: number,
): boolean {
  return Boolean(
    scroller &&
    count >= PAINT_ENABLE_ITEMS &&
    scroller.clientHeight >= PAINT_ENABLE_VIEWPORT_PX,
  );
}

export function itemHeightPx(
  key: string,
  heights: Map<string, number>,
  estimatePx: number = PAINT_ESTIMATE_PX,
): number {
  return heights.get(key) ?? estimatePx;
}

export function medianPx(values: readonly number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v) && v > 0);
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Estimate for rows the cache has not measured yet. A row that mounts with the
 * wrong `contain-intrinsic-size` lays out at that size while skipped and grows
 * to its real height when it becomes relevant; above the viewport that growth
 * is a visible jump on every row scrolled past. The median of rows already
 * measured in this session tracks the real distribution (message rows are
 * rarely 200px) far better than the CSS constant.
 */
export function rowHeightEstimatePx(
  heights: Map<string, number>,
  fallback: number = PAINT_ESTIMATE_PX,
  minSamples: number = ESTIMATE_MIN_SAMPLES,
): number {
  if (heights.size < minSamples) return fallback;
  return medianPx(Array.from(heights.values())) ?? fallback;
}

/**
 * First index whose block contains `offsetPx`, or `count` when the offset is
 * at/past the total height. Unmeasured rows contribute `estimatePx`.
 * When `gapPx > 0`, inter-row gaps (`space-y-4`) are included between rows so
 * prefix sums stay aligned with real DOM layout across hundreds of rows.
 */
export function indexAtOffsetPx(
  count: number,
  offsetPx: number,
  keyAt: (index: number) => string,
  heights: Map<string, number>,
  estimatePx: number = PAINT_ESTIMATE_PX,
  gapPx: number = 0,
): number {
  if (count <= 0 || offsetPx <= 0) return 0;
  return indicesAtOffsetsPx(count, 0, offsetPx, keyAt, heights, estimatePx, gapPx).end;
}

/** Locate both overscan edges in one pass. An exact row end or a gap
 * belongs to the next row; a tall row can contain both edges. */
function indicesAtOffsetsPx(
  count: number,
  startPx: number,
  endPx: number,
  keyAt: (index: number) => string,
  heights: Map<string, number>,
  estimatePx: number,
  gapPx: number,
): { start: number; end: number } {
  const gap = Math.max(0, gapPx);
  let start = startPx <= 0 ? 0 : count;
  if (start === 0 && endPx <= 0) return { start, end: 0 };
  let acc = 0;
  for (let i = 0; i < count; i += 1) {
    const height = itemHeightPx(keyAt(i), heights, estimatePx);
    const bottom = acc + height;
    if (start === count && bottom > startPx) start = i;
    if (start !== count && bottom > endPx) return { start, end: i };
    acc += height + (i < count - 1 ? gap : 0);
  }
  return { start, end: count };
}

export function overscanPx(clientHeight: number): number {
  const height = Math.max(0, clientHeight);
  return Math.max(height, Math.round(PAINT_OVERSCAN_VIEWPORTS * height));
}

/** Pin is in the painted span or within PAINT_MIN_ITEMS of either edge. */
export function pinNearPaintRange(
  pin: number,
  start: number,
  end: number,
  slack: number = PAINT_MIN_ITEMS,
): boolean {
  if (pin < start) return start - pin <= slack;
  if (pin >= end) return pin - end <= slack;
  return true;
}

export function computePaintRange(args: {
  count: number;
  scrollTop: number;
  clientHeight: number;
  followBottom: boolean;
  keyAt: (index: number) => string;
  heights: Map<string, number>;
  /** Inclusive index that must stay mounted (e.g. the in-flight user bubble). */
  pinStart?: number;
  /** Height assumed for unmeasured rows; see rowHeightEstimatePx. */
  estimatePx?: number;
  /** Inter-row vertical gap (e.g. `ROW_GAP_PX` for `space-y-4`). Defaults to 0. */
  gapPx?: number;
}): { start: number; end: number } {
  const { count, scrollTop, clientHeight, followBottom, keyAt, heights, pinStart } = args;
  const estimatePx = args.estimatePx ?? PAINT_ESTIMATE_PX;
  const gapPx = Math.max(0, args.gapPx ?? 0);
  if (count <= 0) return { start: 0, end: 0 };
  const extra = overscanPx(clientHeight);

  let start: number;
  let end: number;
  if (followBottom) {
    let acc = 0;
    start = count;
    const target = clientHeight + extra;
    while (start > 0 && acc < target) {
      start -= 1;
      acc += itemHeightPx(keyAt(start), heights, estimatePx) + (start < count - 1 ? gapPx : 0);
    }
    start = Math.min(start, Math.max(0, count - PAINT_MIN_ITEMS));
    end = count;
  } else {
    ({ start, end } = indicesAtOffsetsPx(
      count,
      Math.max(0, scrollTop - extra),
      Math.max(0, scrollTop) + clientHeight + extra,
      keyAt,
      heights,
      estimatePx,
      gapPx,
    ));
    if (end < count) end += 1;
    end = Math.min(count, Math.max(end, start + PAINT_MIN_ITEMS));
    start = Math.min(start, Math.max(0, count - PAINT_MIN_ITEMS));
  }
  if (typeof pinStart === "number" && Number.isFinite(pinStart)) {
    const pin = Math.max(0, Math.min(Math.floor(pinStart), count - 1));
    if (pinNearPaintRange(pin, start, end)) {
      start = Math.min(start, pin);
      end = Math.max(end, pin + 1);
    }
  }
  return { start, end };
}

export function paintRangeSettled(
  prev: { start: number; end: number },
  next: { start: number; end: number },
  hysteresis: number = PAINT_HYSTERESIS_ITEMS,
): boolean {
  if (prev.start === next.start && prev.end === next.end) return true;
  return (
    Math.abs(prev.start - next.start) < hysteresis &&
    Math.abs(prev.end - next.end) < hysteresis
  );
}

export function measuredRangePx(
  from: number,
  to: number,
  keyAt: (index: number) => string,
  heights: Map<string, number>,
  estimatePx: number = PAINT_ESTIMATE_PX,
  gapPx: number = 0,
): number {
  const span = Math.max(0, to - from);
  if (span === 0) return 0;
  let height = 0;
  for (let i = from; i < to; i += 1) {
    height += itemHeightPx(keyAt(i), heights, estimatePx);
  }
  const gap = Math.max(0, gapPx);
  return height + Math.max(0, span - 1) * gap;
}

/** True when [start, end) still covers the viewport. Slack is 1px for subpixel clamp. */
export function paintRangeCoversViewport(args: {
  start: number;
  end: number;
  count: number;
  scrollTop: number;
  clientHeight: number;
  keyAt: (index: number) => string;
  heights: Map<string, number>;
  estimatePx?: number;
  gapPx?: number;
}): boolean {
  const { start, end, count, scrollTop, clientHeight, keyAt, heights } = args;
  const estimatePx = args.estimatePx ?? PAINT_ESTIMATE_PX;
  const gapPx = Math.max(0, args.gapPx ?? 0);
  if (count <= 0 || end <= start) return false;
  const top = start > 0
    ? measuredRangePx(0, start, keyAt, heights, estimatePx, gapPx) + gapPx
    : 0;
  const painted = measuredRangePx(start, end, keyAt, heights, estimatePx, gapPx);
  const total = measuredRangePx(0, count, keyAt, heights, estimatePx, gapPx);
  const viewEnd = Math.min(scrollTop + Math.max(0, clientHeight), total);
  return top <= scrollTop + 1 && top + painted >= viewEnd - 1;
}

/**
 * Keep hysteresis only when the previous window still covers the viewport
 * (and any pinned row). Always absorb a tail `end` growth so a newly appended
 * optimistic user row cannot sit in the bottom spacer until the next scroll.
 */
export function selectPaintRange(args: {
  prev: { start: number; end: number };
  next: { start: number; end: number };
  followBottom: boolean;
  count: number;
  scrollTop: number;
  clientHeight: number;
  keyAt: (index: number) => string;
  heights: Map<string, number>;
  pinStart?: number;
  estimatePx?: number;
  gapPx?: number;
}): { start: number; end: number } {
  const { prev, next, followBottom, pinStart } = args;
  if (followBottom) return next;
  if (prev.start === next.start && prev.end === next.end) return prev;
  const pinOk =
    typeof pinStart !== "number" ||
    !pinNearPaintRange(pinStart, prev.start, prev.end) ||
    (pinStart >= prev.start && pinStart < prev.end);
  if (
    pinOk &&
    paintRangeSettled(prev, next) &&
    paintRangeCoversViewport({ ...args, start: prev.start, end: prev.end })
  ) {
    const end = Math.max(prev.end, next.end);
    return end === prev.end ? prev : { start: prev.start, end };
  }
  return next;
}

/**
 * Re-measure all currently relevant (non-skipped) mounted rows and write updated
 * heights into `cache`. Returns true when any cached height changed by more than
 * `thresholdPx` or a previously uncached row was newly measured.
 */
export function syncMountedRowHeights(
  root: ParentNode | null | undefined,
  cache: Map<string, number>,
  thresholdPx: number = ROW_HEIGHT_DRIFT_THRESHOLD_PX,
): boolean {
  if (!root) return false;
  let changed = false;
  for (const row of root.querySelectorAll<HTMLElement>("[data-chat-virtual-key]")) {
    const key = row.getAttribute("data-chat-virtual-key");
    if (!key) continue;
    const height = measureMountedRowHeight(row);
    if (height === null) continue;
    const prev = cache.get(key);
    if (prev === undefined || Math.abs(prev - height) > thresholdPx) {
      cache.set(key, height);
      changed = true;
    } else if (prev !== height) {
      cache.set(key, height);
    }
  }
  return changed;
}

export type DomPaintCoverage = {
  desynced: boolean;
  reason: "ok" | "top_spacer_in_viewport" | "bottom_spacer_in_viewport" | "rows_off_viewport";
};

/**
 * Inspect live DOM geometry to verify whether mounted rows actually cover the
 * scroller viewport, independent of `rowHeightCacheRef`. Catches stale-cache
 * lockouts where `paintRangeCoversViewport` falsely reports coverage while a
 * top or bottom spacer occupies the viewport.
 */
export function checkDomPaintCoverage(
  scroller: HTMLElement | null | undefined,
  root: ParentNode | null | undefined,
): DomPaintCoverage {
  if (!scroller || !root || scroller.clientHeight <= 0) {
    return { desynced: false, reason: "ok" };
  }
  const sr = scroller.getBoundingClientRect();
  if (sr.height <= 0) return { desynced: false, reason: "ok" };

  // While switching panes a spacer may retain a CSS height but have no box
  // at all. Its all-zero rect is not evidence of a gap at viewport y=0:
  // it would mask a real intrusion on the opposite side and undo recovery.
  const topSpacer = root.querySelector<HTMLElement>("[data-testid='timeline-paint-spacer-top']");
  if (topSpacer) {
    const tr = topSpacer.getBoundingClientRect();
    const cssH = parseFloat(topSpacer.style.height) || 0;
    const h = tr.height > 0 ? tr.height : tr.width > 0 ? cssH : 0;
    if (h > 0 && tr.top < sr.bottom - 1 && tr.top + h > sr.top + 1) {
      return { desynced: true, reason: "top_spacer_in_viewport" };
    }
  }

  const bottomSpacer = root.querySelector<HTMLElement>("[data-testid='timeline-paint-spacer-bottom']");
  if (bottomSpacer) {
    const br = bottomSpacer.getBoundingClientRect();
    const cssH = parseFloat(bottomSpacer.style.height) || 0;
    const h = br.height > 0 ? br.height : br.width > 0 ? cssH : 0;
    if (h > 0 && br.top < sr.bottom - 1 && br.top + h > sr.top + 1) {
      return { desynced: true, reason: "bottom_spacer_in_viewport" };
    }
  }

  if (topSpacer || bottomSpacer) {
    const rows = root.querySelectorAll<HTMLElement>("[data-chat-virtual-key]");
    if (rows.length > 0) {
      const firstRect = rows[0]!.getBoundingClientRect();
      const lastRect = rows[rows.length - 1]!.getBoundingClientRect();
      if (firstRect.height > 0 || lastRect.height > 0) {
        if (bottomSpacer && lastRect.bottom <= sr.top + 1) {
          return { desynced: true, reason: "rows_off_viewport" };
        }
        if (topSpacer && firstRect.top >= sr.bottom - 1) {
          return { desynced: true, reason: "rows_off_viewport" };
        }
      }
    }
  }

  return { desynced: false, reason: "ok" };
}

/**
 * When real DOM geometry shows a spacer intruding into the viewport and
 * cache-based `next` failed to advance past that spacer (for instance because
 * an offscreen skipped row still holds a stale oversized height in cache),
 * compute a recovery paint range directly from the intruding spacer's live DOM
 * offset relative to the scroller viewport.
 */
export function computeSpacerRecoveryRange(args: {
  prev: { start: number; end: number };
  next: { start: number; end: number };
  count: number;
  scroller: HTMLElement;
  root: ParentNode | null | undefined;
  domCoverage: DomPaintCoverage;
  keyAt: (index: number) => string;
  heights: Map<string, number>;
  pinStart?: number;
  estimatePx?: number;
  gapPx?: number;
}): { start: number; end: number } {
  const { prev, next, count, scroller, root, domCoverage, keyAt, heights, pinStart } = args;
  if (!domCoverage.desynced || !root || count <= 0) return next;
  const estimatePx = args.estimatePx ?? PAINT_ESTIMATE_PX;
  const gapPx = Math.max(0, args.gapPx ?? 0);
  const sr = scroller.getBoundingClientRect();
  const vh = scroller.clientHeight > 0 ? scroller.clientHeight : sr.height;
  const extra = overscanPx(vh);

  let start = next.start;
  let end = next.end;

  if (domCoverage.reason === "bottom_spacer_in_viewport" && next.end <= prev.end && prev.end < count) {
    const bottomSpacer = root.querySelector<HTMLElement>("[data-testid='timeline-paint-spacer-bottom']");
    if (bottomSpacer) {
      const br = bottomSpacer.getBoundingClientRect();
      const tailCount = count - prev.end;
      const tailKeyAt = (i: number) => keyAt(prev.end + i);
      const startOffsetInTail = sr.top - br.top - extra;
      const endOffsetInTail = Math.max(0, sr.bottom - br.top + extra);
      const relEnd = indexAtOffsetPx(tailCount, endOffsetInTail, tailKeyAt, heights, estimatePx, gapPx);
      end = Math.min(count, prev.end + (relEnd < tailCount ? relEnd + 1 : tailCount));
      if (startOffsetInTail >= 0) {
        const relStart = indexAtOffsetPx(tailCount, startOffsetInTail, tailKeyAt, heights, estimatePx, gapPx);
        start = Math.min(prev.end + relStart, Math.max(0, count - PAINT_MIN_ITEMS));
      } else {
        start = Math.min(prev.start, Math.max(0, end - PAINT_MIN_ITEMS));
      }
      end = Math.min(count, Math.max(end, start + PAINT_MIN_ITEMS));
    }
  } else if (domCoverage.reason === "top_spacer_in_viewport" && next.start >= prev.start && prev.start > 0) {
    const topSpacer = root.querySelector<HTMLElement>("[data-testid='timeline-paint-spacer-top']");
    if (topSpacer) {
      const tr = topSpacer.getBoundingClientRect();
      const headCount = prev.start;
      const startOffsetInHead = Math.max(0, sr.top - tr.top - extra);
      const endOffsetInHead = Math.max(0, sr.bottom - tr.top + extra);
      const relStart = indexAtOffsetPx(headCount, startOffsetInHead, keyAt, heights, estimatePx, gapPx);
      const relEnd = indexAtOffsetPx(headCount, endOffsetInHead, keyAt, heights, estimatePx, gapPx);
      start = Math.min(relStart, Math.max(0, prev.start - 1));
      end = Math.min(count, Math.max(relEnd < headCount ? relEnd + 1 : prev.end, start + PAINT_MIN_ITEMS));
    }
  }

  if (typeof pinStart === "number" && Number.isFinite(pinStart)) {
    const pin = Math.max(0, Math.min(Math.floor(pinStart), count - 1));
    if (pinNearPaintRange(pin, start, end)) {
      start = Math.min(start, pin);
      end = Math.max(end, pin + 1);
    }
  }
  return { start, end };
}

/**
 * Cache only relevant row heights. `content-visibility: auto` skipped rows
 * report contain-intrinsic-size (200px); writing that back poisons spacers.
 */
export function measureMountedRowHeight(el: HTMLElement): number | null {
  if (typeof el.checkVisibility === "function") {
    try {
      if (!el.checkVisibility({ contentVisibilityAuto: true })) return null;
    } catch {
      /* jsdom / engines without the contentVisibilityAuto flag */
    }
  }
  const height = el.offsetHeight;
  return height > 0 ? height : null;
}

/**
 * `content-visibility: auto` skips off-screen layout. Reading offsetHeight on a
 * skipped row returns the 200px intrinsic estimate and does not record last
 * remembered size. Warmup must force `visible`, wait a frame, then measure.
 */
export function restoreWarmupReveal(el: HTMLElement): void {
  if (el.style.contentVisibility === "visible") {
    el.style.removeProperty("content-visibility");
  }
}

export function isRevealedForMeasure(el: HTMLElement): boolean {
  if (el.style.contentVisibility !== "visible") return false;
  if (typeof el.checkVisibility === "function") {
    return el.checkVisibility({ contentVisibilityAuto: true });
  }
  return true;
}

/** Force-visible the next uncached slice (bottom-first). Caller waits a frame. */
export function revealWarmupSlice(
  rows: ArrayLike<HTMLElement>,
  cache: Map<string, number>,
  pending: HTMLElement[],
  sliceSize: number = ROW_WARMUP_SLICE,
  attempted?: Set<string>,
): number {
  const limit = Math.max(1, sliceSize);
  let revealed = 0;
  for (let i = rows.length - 1; i >= 0 && revealed < limit; i -= 1) {
    const row = rows[i];
    const key = row.getAttribute("data-chat-virtual-key");
    if (!key || cache.has(key) || attempted?.has(key)) continue;
    row.style.contentVisibility = "visible";
    pending.push(row);
    attempted?.add(key);
    revealed += 1;
  }
  return revealed;
}

/** Measure rows already forced visible. Skipped reads never enter the cache. */
export function measureRevealedSlice(
  slice: HTMLElement[],
  cache: Map<string, number>,
): number {
  let cached = 0;
  for (const row of slice) {
    try {
      const key = row.getAttribute("data-chat-virtual-key");
      if (!key || cache.has(key)) continue;
      if (!isRevealedForMeasure(row)) continue;
      const height = row.offsetHeight;
      if (height <= 0) continue;
      cache.set(key, height);
      cached += 1;
    } finally {
      restoreWarmupReveal(row);
    }
  }
  return cached;
}

export type IdleCancel = () => void;

export function scheduleIdle(cb: () => void): IdleCancel {
  const ric = globalThis.requestIdleCallback;
  if (typeof ric === "function") {
    const id = ric(() => cb(), { timeout: 1200 });
    return () => globalThis.cancelIdleCallback?.(id);
  }
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(() => cb());
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(cb, 0);
  return () => clearTimeout(id);
}

export function createRowGeometryWarmup(opts: {
  getRows: () => ArrayLike<HTMLElement>;
  cache: Map<string, number>;
  sliceSize?: number;
  schedule?: (cb: () => void) => IdleCancel;
}): { start: () => void; abort: () => void; aborted: () => boolean } {
  const sliceSize = opts.sliceSize ?? ROW_WARMUP_SLICE;
  const schedule = opts.schedule ?? scheduleIdle;
  let aborted = false;
  let cancel: IdleCancel | null = null;
  let pending: HTMLElement[] = [];
  const attempted = new Set<string>();

  const clearPending = () => {
    for (const row of pending) restoreWarmupReveal(row);
    pending = [];
  };

  const tick = () => {
    cancel = null;
    if (aborted) return;

    if (pending.length > 0) {
      const revealed = pending;
      pending = [];
      measureRevealedSlice(revealed, opts.cache);
      if (aborted) return;
      cancel = schedule(tick);
      return;
    }

    const revealed = revealWarmupSlice(
      opts.getRows(),
      opts.cache,
      pending,
      sliceSize,
      attempted,
    );
    if (aborted) {
      clearPending();
      return;
    }
    if (revealed <= 0) return;
    cancel = schedule(tick);
  };

  return {
    start() {
      if (aborted) return;
      cancel ??= schedule(tick);
    },
    abort() {
      aborted = true;
      cancel?.();
      cancel = null;
      clearPending();
    },
    aborted: () => aborted,
  };
}
