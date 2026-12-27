import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useEffect,
} from "react";
import type { PaintGeometry } from "./paintGeometry";
import type { UserUpwardPagingController } from "../../../lib/chat/tapePaging";
import {
  BLANK_SAMPLE_INTERVAL_MS,
  collectProbeInput,
  createBlankDetector,
  persistSnapshot,
  readPersistedSnapshot,
  type BlankIncidentClassification,
} from "../../../lib/chat/timelineBlankProbe";
import {
  checkDomPaintCoverage,
  computePaintRange,
  computeSpacerRecoveryRange,
  createRowGeometryWarmup,
  PAINT_ENABLE_ITEMS,
  paintWindowEnabled,
  restoreWarmupReveal,
  ROW_GAP_PX,
  selectPaintRange,
  syncMountedRowHeights,
} from "../../../lib/chat/timelinePaint";
import { prefetchMarkdownImpl } from "../../Markdown";
import { captureVisibleVirtualRowAnchor, type VisibleVirtualRowAnchor } from "../../../lib/chat/archivePaging";
import type { CardCallbacks } from "../cards";
import {
  escapeFindSelector,
  type FollowBottomControllerRef,
  type ForcedPaintRangeState,
  type LiveUnitsViewportAnchor,
  type LiveUnitsViewportHold,
  type SyncPaintRangeFn,
  TIMELINE_EXPAND_NEAR_TOP_PX,
} from "./types";

/** Topmost on-screen step. A process shell's own top does not move when an
 * older page is inserted inside it, so the anchor has to be that step. */
export function captureLiveUnitsAnchor(scroller: HTMLElement): LiveUnitsViewportAnchor | null {
  const viewport = scroller.getBoundingClientRect();
  const rows = scroller.querySelectorAll<HTMLElement>("[data-chat-virtual-key]");
  for (const row of rows) {
    const rowRect = row.getBoundingClientRect();
    if (rowRect.bottom <= viewport.top + 0.5 || rowRect.top >= viewport.bottom - 0.5) continue;
    for (const candidate of row.querySelectorAll<HTMLElement>("[data-find-member]")) {
      const rect = candidate.getBoundingClientRect();
      const member = candidate.getAttribute("data-find-member");
      if (!member || rect.height <= 0) continue;
      if (rect.bottom <= viewport.top + 0.5 || rect.top >= viewport.bottom - 0.5) continue;
      return { top: rect.top - viewport.top, member };
    }
  }
  return null;
}

/** Move by the anchor's position after this commit, not by a height taken
 * before the request. */
export function restoreLiveUnitsAnchor(
  scroller: HTMLElement,
  anchor: LiveUnitsViewportAnchor,
  writeTop: (el: HTMLElement, nextTop: number) => void,
): void {
  const el = scroller.querySelector<HTMLElement>(
    `[data-find-member="${escapeFindSelector(anchor.member)}"]`,
  );
  if (!el) return;
  const current = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const delta = current - anchor.top;
  if (Math.abs(delta) > 0.5) writeTop(scroller, scroller.scrollTop + delta);
}

function isNavigationKey(event: KeyboardEvent): boolean {
  return (
    event.key === "ArrowUp" ||
    event.key === "PageUp" ||
    event.key === "Home" ||
    event.key === "ArrowDown" ||
    event.key === "PageDown" ||
    event.key === "End" ||
    event.key === " "
  );
}

function isMouseInScrollbarGutter(scroller: HTMLElement, event: PointerEvent): boolean {
  if (event.pointerType !== "mouse") return false;
  const gutter = scroller.offsetWidth - scroller.clientWidth;
  if (gutter <= 0) return false;
  const rect = scroller.getBoundingClientRect();
  return event.clientX >= rect.right - gutter - 1 || event.clientX <= rect.left + gutter + 1;
}

type ScrollerListenerHandlers = {
  onWheel: () => void;
  onTouchStart: () => void;
  onTouchMove: () => void;
  endTouch: () => void;
  cancelTouch: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
  onPointerDown: (event: PointerEvent) => void;
  endPointer: (event?: PointerEvent) => void;
  onWindowBlur: () => void;
  onScroll: () => void;
};

function attachScrollerListeners(
  scroller: HTMLElement,
  h: ScrollerListenerHandlers,
  clearTouchIdle: () => void,
): () => void {
  scroller.addEventListener("wheel", h.onWheel, { passive: true });
  scroller.addEventListener("touchstart", h.onTouchStart, { passive: true });
  scroller.addEventListener("touchmove", h.onTouchMove, { passive: true });
  scroller.addEventListener("touchend", h.endTouch, { passive: true });
  scroller.addEventListener("touchcancel", h.cancelTouch, { passive: true });
  scroller.addEventListener("keydown", h.onKeyDown);
  scroller.addEventListener("pointerdown", h.onPointerDown);
  window.addEventListener("pointerup", h.endPointer);
  window.addEventListener("pointercancel", h.endPointer);
  window.addEventListener("blur", h.onWindowBlur);
  scroller.addEventListener("scroll", h.onScroll, { passive: true });
  return () => {
    clearTouchIdle();
    scroller.removeEventListener("wheel", h.onWheel);
    scroller.removeEventListener("touchstart", h.onTouchStart);
    scroller.removeEventListener("touchmove", h.onTouchMove);
    scroller.removeEventListener("touchend", h.endTouch);
    scroller.removeEventListener("touchcancel", h.cancelTouch);
    scroller.removeEventListener("keydown", h.onKeyDown);
    scroller.removeEventListener("pointerdown", h.onPointerDown);
    window.removeEventListener("pointerup", h.endPointer);
    window.removeEventListener("pointercancel", h.endPointer);
    window.removeEventListener("blur", h.onWindowBlur);
    scroller.removeEventListener("scroll", h.onScroll);
  };
}

function bindScrollerInteractionListeners(
  scroller: HTMLElement,
  processPaging: UserUpwardPagingController,
  liveUnitsHoldRef: MutableRefObject<LiveUnitsViewportHold | null>,
  viewportPreserveLockRef: MutableRefObject<boolean>,
): () => void {
  let touchMomentum = false;
  let touchIdleTimer: number | null = null;
  let scrollbarPointerId: number | null = null;
  const clearTouchIdle = () => {
    if (touchIdleTimer !== null) {
      window.clearTimeout(touchIdleTimer);
      touchIdleTimer = null;
    }
  };
  const armTouchIdle = () => {
    clearTouchIdle();
    touchIdleTimer = window.setTimeout(() => {
      touchIdleTimer = null;
      touchMomentum = false;
    }, 240);
  };
  const endPointer = (event?: PointerEvent) => {
    if (scrollbarPointerId === null || (event && event.pointerId !== scrollbarPointerId)) return;
    scrollbarPointerId = null;
    processPaging.signalUserInteraction();
  };
  return attachScrollerListeners(
    scroller,
    {
      onWheel: () => processPaging.signalUserInteraction(),
      onTouchStart: () => {
        processPaging.signalUserInteraction();
        touchMomentum = true;
        clearTouchIdle();
      },
      onTouchMove: () => {
        touchMomentum = true;
        processPaging.signalUserInteraction();
      },
      endTouch: () => {
        processPaging.signalUserInteraction();
        touchMomentum = true;
        armTouchIdle();
      },
      cancelTouch: () => {
        processPaging.signalUserInteraction();
        touchMomentum = false;
        clearTouchIdle();
      },
      onKeyDown: (event) => {
        if (isNavigationKey(event)) processPaging.signalUserInteraction();
      },
      onPointerDown: (event) => {
        if (scrollbarPointerId !== null || !isMouseInScrollbarGutter(scroller, event)) return;
        scrollbarPointerId = event.pointerId;
        processPaging.signalUserInteraction();
      },
      endPointer,
      onWindowBlur: () => endPointer(),
      onScroll: () => {
        const hold = liveUnitsHoldRef.current;
        if (hold?.following && processPaging.interactionVersion() !== hold.epoch) {
          hold.following = false;
          hold.anchor = captureLiveUnitsAnchor(scroller);
          viewportPreserveLockRef.current = true;
        }
        if (scrollbarPointerId !== null) {
          processPaging.signalUserInteraction();
        } else if (touchMomentum) {
          processPaging.signalUserInteraction();
          armTouchIdle();
        }
      },
    },
    clearTouchIdle,
  );
}

export type ScrollerPagingAndExpandParams = {
  scrollParent: HTMLElement | null | undefined;
  processPaging: UserUpwardPagingController;
  followBottomRef: FollowBottomControllerRef | undefined;
  paintGeometry: PaintGeometry;
  expandLocalWindow: () => void;
  liveUnitsHoldRef: MutableRefObject<LiveUnitsViewportHold | null>;
  viewportPreserveLockRef: MutableRefObject<boolean>;
};

export function useScrollerPagingAndExpandEffect(params: ScrollerPagingAndExpandParams): void {
  const {
    scrollParent, processPaging, followBottomRef, paintGeometry,
    liveUnitsHoldRef, viewportPreserveLockRef, expandLocalWindow,
  } = params;
  useEffect(() => {
    const scroller = scrollParent;
    if (!scroller) return;
    const unbindInteraction = bindScrollerInteractionListeners(
      scroller, processPaging, liveUnitsHoldRef, viewportPreserveLockRef,
    );
    // Queue intent only, never coordinates from a gesture. A fling may
    // leave the threshold again before both input fences have released.
    let pending = false;
    const nearTop = () => paintGeometry.logicalTop(scroller) <= TIMELINE_EXPAND_NEAR_TOP_PX ||
      (scroller.scrollTop <= TIMELINE_EXPAND_NEAR_TOP_PX &&
        !scroller.querySelector('[data-testid="timeline-paint-spacer-top"]'));
    const onExpandNearTop = () => {
      paintGeometry.clampStart(scroller);
      pending = nearTop();
      if (!pending) return;
      // Usually wait until the gesture ends. If earlier measurements left
      // room in the prefix, fill it before it scrolls into view. The layout
      // effect preserves the content origin without touching scrollTop.
      if (followBottomRef?.isInteracting?.() && scroller.scrollTop <= TIMELINE_EXPAND_NEAR_TOP_PX) return;
      pending = false;
      expandLocalWindow();
    };
    const unsubscribe = followBottomRef?.onInputIdle?.(() => {
      // A tall first row may have reached the physical boundary before
      // rebasing. Test now, then capture its actual position after rebase.
      const expand = pending && nearTop();
      pending = false;
      paintGeometry.settle(scroller, followBottomRef);
      if (expand) expandLocalWindow();
    });
    scroller.addEventListener("scroll", onExpandNearTop, { passive: true });
    return () => {
      unsubscribe?.();
      unbindInteraction();
      scroller.removeEventListener("scroll", onExpandNearTop);
    };
  }, [
    scrollParent, processPaging, followBottomRef, paintGeometry,
    liveUnitsHoldRef, viewportPreserveLockRef, expandLocalWindow,
  ]);
}

export type ScrollPaintRangeParams = {
  paintGeometry: PaintGeometry;
  scrollParent: HTMLElement | null | undefined;
  windowVersion: number;
  sessionId: string | undefined;
  messagesLength: number;
  listRootRef: MutableRefObject<HTMLDivElement | null>;
  visibleCountRef: MutableRefObject<number>;
  visibleKeysRef: MutableRefObject<string[]>;
  followBottomRefBox: MutableRefObject<FollowBottomControllerRef | undefined>;
  rowHeightCacheRef: MutableRefObject<Map<string, number>>;
  pinStartRef: MutableRefObject<number | undefined>;
  lastViewportAnchorRef: MutableRefObject<VisibleVirtualRowAnchor | null>;
  forcedPaintRangeRef: MutableRefObject<ForcedPaintRangeState | null>;
  syncPaintRangeRef: MutableRefObject<SyncPaintRangeFn | null>;
  setPaintRange: Dispatch<SetStateAction<{ start: number; end: number }>>;
};

/** A single viewport snapshot for both range selection and hysteresis.
 * Short lists never need to force layout to decide whether to virtualize. */
export function paintViewportHeight(scroller: HTMLElement | null | undefined, count: number): number {
  if (!scroller || count < PAINT_ENABLE_ITEMS) return 0;
  const clientHeight = scroller.clientHeight;
  return paintWindowEnabled({ clientHeight }, count) ? clientHeight : 0;
}

export function useScrollPaintRangeEffect(params: ScrollPaintRangeParams): void {
  const {
    scrollParent, windowVersion, sessionId, messagesLength, listRootRef, paintGeometry,
    visibleCountRef, visibleKeysRef, followBottomRefBox, rowHeightCacheRef,
    pinStartRef, lastViewportAnchorRef, forcedPaintRangeRef, syncPaintRangeRef,
    setPaintRange,
  } = params;
  useEffect(() => {
    void windowVersion;
    void sessionId;
    void messagesLength;
    const el = scrollParent;
    if (!el) return;
    let raf = 0;
    const update = (force = false) => {
      raf = 0;
      if (force) {
        const follow = followBottomRefBox.current;
        if (follow) paintGeometry.settle(el, follow);
        else paintGeometry.clear();
      }
      const count = visibleCountRef.current;
      const clientHeight = paintViewportHeight(el, count);
      if (!force && !clientHeight) return;
      const root = listRootRef.current;
      if (count <= 0) {
        forcedPaintRangeRef.current = null;
        return;
      }
      if (!clientHeight) {
        syncMountedRowHeights(root, rowHeightCacheRef.current);
        forcedPaintRangeRef.current = null;
        setPaintRange(() => ({ start: 0, end: count }));
        return;
      }
      const keys = visibleKeysRef.current;
      const followBottom = followBottomRefBox.current?.current === true;
      const domCoverage = checkDomPaintCoverage(el, root);
      if (force || domCoverage.desynced) {
        syncMountedRowHeights(root, rowHeightCacheRef.current);
      }
      const estimatePx = paintGeometry.estimatePx;
      // The follow path walks backward from the tail, not from scrollTop.
      const scrollTop = followBottom ? 0 : paintGeometry.logicalTop(el);
      const keyAt = (index: number) => keys[index] ?? "";
      const next = computePaintRange({
        count, scrollTop, clientHeight,
        followBottom, keyAt, heights: rowHeightCacheRef.current,
        pinStart: pinStartRef.current, estimatePx, gapPx: ROW_GAP_PX,
      });
      setPaintRange((prev) => {
        let chosen: { start: number; end: number };
        if (force || domCoverage.desynced) {
          chosen = domCoverage.desynced && !followBottom
            ? computeSpacerRecoveryRange({
                prev,
                next,
                count,
                scroller: el,
                root,
                domCoverage,
                keyAt,
                heights: rowHeightCacheRef.current,
                pinStart: pinStartRef.current,
                estimatePx,
                gapPx: ROW_GAP_PX,
              })
            : next;
          if (chosen.start !== next.start || chosen.end !== next.end) {
            forcedPaintRangeRef.current = {
              start: chosen.start,
              end: chosen.end,
              scrollTop: el.scrollTop,
              count,
            };
          } else {
            forcedPaintRangeRef.current = null;
          }
        } else {
          forcedPaintRangeRef.current = null;
          chosen = selectPaintRange({
            prev, next, followBottom, count,
            scrollTop, clientHeight,
            keyAt, heights: rowHeightCacheRef.current,
            pinStart: pinStartRef.current, estimatePx, gapPx: ROW_GAP_PX,
          });
        }
        return !force && chosen.start === prev.start && chosen.end === prev.end
          ? prev
          : { start: chosen.start, end: chosen.end };
      });
    };
    const scheduleUpdate = (opts?: { force?: boolean }) => {
      if (opts?.force) {
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
        update(true);
        return;
      }
      if (!raf) {
        if (typeof requestAnimationFrame === "function") {
          raf = requestAnimationFrame(() => update(false));
        } else {
          update(false);
        }
      }
    };
    syncPaintRangeRef.current = scheduleUpdate;
    const isStickyAutoFollow = () => {
      const follow = followBottomRefBox.current;
      return follow?.current === true && follow.isInteracting?.() !== true;
    };
    const onScroll = () => {
      if (isStickyAutoFollow()) {
        lastViewportAnchorRef.current = null;
      } else {
        lastViewportAnchorRef.current = captureVisibleVirtualRowAnchor(el);
      }
      if (
        visibleCountRef.current >= PAINT_ENABLE_ITEMS ||
        forcedPaintRangeRef.current !== null
      ) {
        scheduleUpdate();
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    if (isStickyAutoFollow()) {
      lastViewportAnchorRef.current = null;
    } else {
      lastViewportAnchorRef.current = captureVisibleVirtualRowAnchor(el);
    }
    update(false);
    return () => {
      if (syncPaintRangeRef.current === scheduleUpdate) {
        syncPaintRangeRef.current = null;
      }
      el.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [
    scrollParent, windowVersion, sessionId, messagesLength, listRootRef, paintGeometry,
    visibleCountRef, visibleKeysRef, followBottomRefBox,
    rowHeightCacheRef, pinStartRef, lastViewportAnchorRef,
    forcedPaintRangeRef, syncPaintRangeRef, setPaintRange,
  ]);
}

export function usePrefetchMarkdownEffect(
  scrollParent: HTMLElement | null | undefined,
  sessionId: string | undefined,
): void {
  useEffect(() => {
    void sessionId;
    if (!scrollParent) return;
    void prefetchMarkdownImpl();
  }, [sessionId, scrollParent]);
}

export type TimelineBlankProbeParams = {
  scrollParent: HTMLElement | null | undefined;
  sessionId: string | undefined;
  cb: CardCallbacks;
  listRootRef: MutableRefObject<HTMLDivElement | null>;
  blankDetectorRef: MutableRefObject<ReturnType<typeof createBlankDetector>>;
  blankProbeStateRef: MutableRefObject<{
    paintStart: number;
    paintEnd: number;
    sending: boolean;
    messagesLength: number;
  }>;
  followBottomRefBox: MutableRefObject<FollowBottomControllerRef | undefined>;
  syncPaintRangeRef: MutableRefObject<SyncPaintRangeFn | null>;
};

const HEALABLE_NON_SPACER_BLANK_CLASSIFICATIONS: readonly BlankIncidentClassification[] = [
  "no_rows_mounted",
  "rows_skipped_in_viewport",
  "rows_zero_height_in_viewport",
  "viewport_above_content",
  "viewport_past_content",
  "viewport_gap_unknown",
];

function revealSkippedViewportRows(
  scroller: HTMLElement,
  root: HTMLElement | null,
): HTMLElement[] {
  if (!root) return [];
  const sr = scroller.getBoundingClientRect();
  const toReveal: HTMLElement[] = [];
  for (const row of root.querySelectorAll<HTMLElement>("[data-chat-virtual-key]")) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= sr.top || r.top >= sr.bottom) continue;
    let skipped = false;
    if (typeof row.checkVisibility === "function") {
      try {
        skipped = !row.checkVisibility({ contentVisibilityAuto: true });
      } catch {
        skipped = false;
      }
    }
    if (skipped) toReveal.push(row);
  }
  if (toReveal.length === 0) return [];
  for (const row of toReveal) {
    row.style.contentVisibility = "visible";
  }
  // Force layout settlement once after batching all style writes (avoids read-write interleaving per row).
  for (const row of toReveal) {
    void row.offsetHeight;
  }
  return toReveal;
}

export function useTimelineBlankProbeEffect(params: TimelineBlankProbeParams): void {
  const {
    scrollParent, sessionId, cb, listRootRef,
    blankDetectorRef, blankProbeStateRef, followBottomRefBox, syncPaintRangeRef,
  } = params;
  useEffect(() => {
    const scroller = scrollParent;
    if (!scroller || typeof window === "undefined") return;
    let revealRaf = 0;
    let revealedRows: HTMLElement[] = [];
    const restoreRevealedRows = () => {
      if (revealRaf) {
        cancelAnimationFrame(revealRaf);
        revealRaf = 0;
      }
      if (revealedRows.length === 0) return;
      for (const row of revealedRows) restoreWarmupReveal(row);
      revealedRows = [];
    };
    blankDetectorRef.current = createBlankDetector({
      healClassifications: HEALABLE_NON_SPACER_BLANK_CLASSIFICATIONS,
      onSpacerBlankHeal: () => {
        syncPaintRangeRef.current?.({ force: true });
      },
      onBlankHeal: ({ classification }) => {
        if (classification === "rows_skipped_in_viewport") {
          restoreRevealedRows();
          revealedRows = revealSkippedViewportRows(scroller, listRootRef.current);
          if (revealedRows.length > 0 && typeof requestAnimationFrame === "function") {
            revealRaf = requestAnimationFrame(() => {
              revealRaf = 0;
              for (const row of revealedRows) restoreWarmupReveal(row);
              revealedRows = [];
            });
          }
        }
        syncPaintRangeRef.current?.({ force: true });
      },
      onHealRecovered: (report) => {
        cb.onTimelineBlank?.({ sessionId, report });
      },
    });
    let lastSampleAt = -Infinity;
    let disposed = false;
    let timer: number | null = null;
    const isHidden = () =>
      typeof document !== "undefined" && document.visibilityState === "hidden";
    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const collect = () => collectProbeInput({
      scroller, root: listRootRef.current,
      paintStart: blankProbeStateRef.current.paintStart,
      paintEnd: blankProbeStateRef.current.paintEnd,
      sending: blankProbeStateRef.current.sending,
      followBottom: followBottomRefBox.current ? followBottomRefBox.current.current === true : null,
      messagesLength: blankProbeStateRef.current.messagesLength,
    });
    const schedule = (delayMs = BLANK_SAMPLE_INTERVAL_MS) => {
      if (disposed || isHidden() || timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        sample(false);
      }, Math.max(0, delayMs));
    };
    const sample = (force = false) => {
      if (disposed || isHidden()) return;
      const now = Date.now();
      if (!force && now - lastSampleAt < BLANK_SAMPLE_INTERVAL_MS) {
        schedule(BLANK_SAMPLE_INTERVAL_MS - (now - lastSampleAt));
        return;
      }
      lastSampleAt = now;
      let report: ReturnType<typeof blankDetectorRef.current.sample>;
      try {
        report = blankDetectorRef.current.sample(collect(), now);
      } catch {
        return;
      }
      if (report) {
        persistSnapshot(sessionId, report);
        cb.onTimelineBlank?.({ sessionId, report });
      }
      if (blankDetectorRef.current.needsFollowUp()) {
        schedule(BLANK_SAMPLE_INTERVAL_MS);
      }
    };
    // Run one throttled check after mount, then stay idle (zero forced reflows)
    // until scroll, DOM mutation, visibility restoration, or active blank follow-up.
    schedule(BLANK_SAMPLE_INTERVAL_MS);
    const onScroll = () => schedule(BLANK_SAMPLE_INTERVAL_MS);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const onVisibilityChange = () => {
      if (isHidden()) {
        clearTimer();
      } else {
        schedule(BLANK_SAMPLE_INTERVAL_MS);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    let mutationObserver: MutationObserver | null = null;
    if (listRootRef.current && typeof MutationObserver === "function") {
      mutationObserver = new MutationObserver(() => schedule(BLANK_SAMPLE_INTERVAL_MS));
      mutationObserver.observe(listRootRef.current, {
        childList: true,
        attributes: true,
        attributeFilter: ["data-timeline-paint-count", "data-timeline-window-count", "style"],
      });
    }
    const w = window as typeof window & {
      __ocTimelineDump?: () => unknown;
      __ocTimelineBlankLast?: () => unknown;
    };
    w.__ocTimelineDump = () => {
      const input = collect();
      return {
        sessionId, now: Date.now(), input,
        classification: blankDetectorRef.current.sample(input, Date.now())?.classification ?? "sampled",
        lastConfirmed: blankDetectorRef.current.lastSnapshot(),
        persisted: readPersistedSnapshot(),
      };
    };
    w.__ocTimelineBlankLast = () => readPersistedSnapshot();
    return () => {
      disposed = true;
      restoreRevealedRows();
      clearTimer();
      mutationObserver?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (w.__ocTimelineDump) Reflect.deleteProperty(w, "__ocTimelineDump");
      if (w.__ocTimelineBlankLast) Reflect.deleteProperty(w, "__ocTimelineBlankLast");
    };
  }, [scrollParent, sessionId, cb, listRootRef, blankDetectorRef, blankProbeStateRef, followBottomRefBox, syncPaintRangeRef]);
}

export type RowGeometryWarmupParams = {
  scrollParent: HTMLElement | null | undefined;
  sessionId: string | undefined;
  windowVersion: number;
  messagesLength: number;
  listRootRef: MutableRefObject<HTMLDivElement | null>;
  didSnapToBottomRef: MutableRefObject<boolean>;
  visibleCountRef: MutableRefObject<number>;
  rowHeightCacheRef: MutableRefObject<Map<string, number>>;
};

export function useRowGeometryWarmupEffect(params: RowGeometryWarmupParams): void {
  const {
    scrollParent, sessionId, windowVersion, messagesLength,
    listRootRef, didSnapToBottomRef, visibleCountRef, rowHeightCacheRef,
  } = params;
  useEffect(() => {
    void sessionId;
    void windowVersion;
    void messagesLength;
    const root = listRootRef.current;
    const scroller = scrollParent;
    if (!root || !scroller || !didSnapToBottomRef.current || visibleCountRef.current === 0) return;
    const warmup = createRowGeometryWarmup({
      getRows: () => root.querySelectorAll<HTMLElement>("[data-chat-virtual-key]"),
      cache: rowHeightCacheRef.current,
    });
    const abort = () => warmup.abort();
    scroller.addEventListener("wheel", abort, { passive: true });
    scroller.addEventListener("touchstart", abort, { passive: true });
    scroller.addEventListener("pointerdown", abort);
    scroller.addEventListener("keydown", abort);
    warmup.start();
    return () => {
      abort();
      scroller.removeEventListener("wheel", abort);
      scroller.removeEventListener("touchstart", abort);
      scroller.removeEventListener("pointerdown", abort);
      scroller.removeEventListener("keydown", abort);
    };
  }, [
    scrollParent, sessionId, windowVersion, messagesLength,
    listRootRef, didSnapToBottomRef, visibleCountRef, rowHeightCacheRef,
  ]);
}
