import { type MutableRefObject, useLayoutEffect } from "react";
import type { ExpandSnapshot, PaintGeometry } from "./paintGeometry";
import type { UserUpwardPagingController } from "../../../lib/chat/tapePaging";
import { PAINT_ENABLE_ITEMS, syncMountedRowHeights } from "../../../lib/chat/timelinePaint";
import {
  captureVisibleVirtualRowAnchor,
  correctedScrollTop,
  correctToVisibleVirtualRowAnchor,
  type VisibleVirtualRowAnchor,
} from "../../../lib/chat/archivePaging";
import { snapScrollToBottomOnce } from "../../../lib/chat/stickToBottom";
import type {
  FindPinState,
  FollowBottomControllerRef,
  LiveUnitsViewportHold,
  SyncPaintRangeFn,
} from "./types";
import { restoreLiveUnitsAnchor } from "./viewportScrollEffects";

export type ExpandAndLiveSettleParams = {
  paintGeometry: PaintGeometry;
  windowVersion: number;
  scrollParent: HTMLElement | null | undefined;
  processPaging: UserUpwardPagingController;
  followBottomRef: FollowBottomControllerRef | undefined;
  followBottomRefBox: MutableRefObject<FollowBottomControllerRef | undefined>;
  pendingExpandCorrectionRef: MutableRefObject<ExpandSnapshot | null>;
  liveUnitsSettleRef: MutableRefObject<LiveUnitsViewportHold | null>;
  endViewportPreserve: () => void;
};

export function useExpandAndLiveSettleLayoutEffect(params: ExpandAndLiveSettleParams): void {
  const {
    windowVersion, scrollParent, processPaging, followBottomRef, paintGeometry,
    followBottomRefBox, pendingExpandCorrectionRef, liveUnitsSettleRef, endViewportPreserve,
  } = params;
  useLayoutEffect(() => {
    void windowVersion;
    const el = scrollParent;
    const pending = pendingExpandCorrectionRef.current;
    if (pending && el) {
      pendingExpandCorrectionRef.current = null;
      if (typeof followBottomRef?.correctTo === "function") {
        if (pending.anchor) paintGeometry.preserve(el, pending.anchor, followBottomRef);
        else followBottomRef.correctTo(el, correctedScrollTop(pending.height, el.scrollHeight, pending.top));
      }
      endViewportPreserve();
    }
    const settled = liveUnitsSettleRef.current;
    if (!settled) return;
    liveUnitsSettleRef.current = null;
    const follow = followBottomRefBox.current;
    if (!el || !follow) {
      if (!settled.following) endViewportPreserve();
      return;
    }
    const gestured = processPaging.interactionVersion() !== settled.epoch;
    if (settled.following) {
      if (!gestured) {
        follow.current = true;
        follow.scrollToBottom?.(el);
      }
      return;
    }
    if (settled.anchor && typeof follow.correctTo === "function") {
      restoreLiveUnitsAnchor(el, settled.anchor, follow.correctTo);
    }
    endViewportPreserve();
  }, [
    windowVersion, scrollParent, processPaging, followBottomRef, paintGeometry,
    followBottomRefBox, pendingExpandCorrectionRef, liveUnitsSettleRef, endViewportPreserve,
  ]);
}

export type ListResizeFollowParams = {
  paintGeometry: PaintGeometry;
  scrollParent: HTMLElement | null | undefined;
  followBottomRef: FollowBottomControllerRef | undefined;
  windowVersion: number;
  messagesLength: number;
  listRootRef: MutableRefObject<HTMLDivElement | null>;
  viewportPreserveLockRef: MutableRefObject<boolean>;
  findPinRef: MutableRefObject<FindPinState | null>;
  lastViewportAnchorRef: MutableRefObject<VisibleVirtualRowAnchor | null>;
  rowHeightCacheRef: MutableRefObject<Map<string, number>>;
  syncPaintRangeRef: MutableRefObject<SyncPaintRangeFn | null>;
};

const FOLLOW_RESIZE_HEIGHT_SYNC_THROTTLE_MS = 250;

export function useListResizeFollowLayoutEffect(params: ListResizeFollowParams): void {
  const {
    scrollParent, followBottomRef, windowVersion, messagesLength,
    listRootRef, viewportPreserveLockRef, findPinRef, lastViewportAnchorRef,
    rowHeightCacheRef, syncPaintRangeRef, paintGeometry,
  } = params;
  const hasMessages = messagesLength > 0;
  useLayoutEffect(() => {
    void windowVersion;
    void hasMessages;
    const scroller = scrollParent;
    const root = listRootRef.current;
    if (!scroller || !root || !followBottomRef || typeof ResizeObserver === "undefined") return;
    const isStickyAutoFollow = () =>
      followBottomRef.current === true &&
      followBottomRef.isInteracting?.() !== true &&
      !viewportPreserveLockRef.current &&
      !findPinRef.current;
    const recapture = () => {
      lastViewportAnchorRef.current = captureVisibleVirtualRowAnchor(scroller);
    };
    let lastFollowHeightSyncAt = 0;
    const follow = () => {
      if (viewportPreserveLockRef.current || findPinRef.current) {
        if (syncMountedRowHeights(root, rowHeightCacheRef.current)) {
          syncPaintRangeRef.current?.();
        }
        return;
      }
      if (isStickyAutoFollow()) {
        lastViewportAnchorRef.current = null;
        // Streaming resize ticks while following bottom: skip O(N) checkVisibility/offsetHeight
        // scans when paint virtualization isn't active, and throttle full re-measure when active,
        // then pin scrollTop directly without a write->read anchor recapture reflow.
        const windowCount = Number(root.getAttribute("data-timeline-window-count") ?? 0);
        const paintVirtualized =
          windowCount >= PAINT_ENABLE_ITEMS ||
          Boolean(
            root.querySelector(
              "[data-testid='timeline-paint-spacer-top'],[data-testid='timeline-paint-spacer-bottom']",
            ),
          );
        if (paintVirtualized) {
          const now = Date.now();
          if (now - lastFollowHeightSyncAt >= FOLLOW_RESIZE_HEIGHT_SYNC_THROTTLE_MS) {
            lastFollowHeightSyncAt = now;
            if (syncMountedRowHeights(root, rowHeightCacheRef.current)) {
              syncPaintRangeRef.current?.();
            }
          }
        }
        followBottomRef.scrollToBottom?.(scroller);
        return;
      }
      const heightsChanged = syncMountedRowHeights(root, rowHeightCacheRef.current);
      if (heightsChanged) {
        syncPaintRangeRef.current?.();
      }
      if (followBottomRef.current) {
        followBottomRef.scrollToBottom?.(scroller);
        return;
      }
      const anchor = lastViewportAnchorRef.current;
      if (anchor && typeof followBottomRef.correctTo === "function") {
        paintGeometry.preserve(scroller, anchor, followBottomRef);
      }
      recapture();
    };
    const observer = new ResizeObserver(follow);
    observer.observe(root);
    if (isStickyAutoFollow()) {
      lastViewportAnchorRef.current = null;
    } else if (!lastViewportAnchorRef.current) {
      recapture();
    }
    return () => observer.disconnect();
  }, [
    scrollParent, followBottomRef, windowVersion, hasMessages,
    listRootRef, viewportPreserveLockRef, findPinRef, lastViewportAnchorRef,
    rowHeightCacheRef, syncPaintRangeRef, paintGeometry,
  ]);
}

export type InitialBottomSnapParams = {
  scrollParent: HTMLElement | null | undefined;
  windowVersion: number;
  messagesLength: number;
  sessionId: string | undefined;
  didSnapToBottomRef: MutableRefObject<boolean>;
  itemCountRef: MutableRefObject<number>;
  followBottomRef: FollowBottomControllerRef | undefined;
};

export function useInitialBottomSnapLayoutEffect(params: InitialBottomSnapParams): void {
  const {
    scrollParent, windowVersion, messagesLength, sessionId,
    didSnapToBottomRef, itemCountRef, followBottomRef,
  } = params;
  useLayoutEffect(() => {
    void windowVersion;
    void messagesLength;
    void sessionId;
    const el = scrollParent;
    if (!el || didSnapToBottomRef.current || itemCountRef.current === 0) return;
    didSnapToBottomRef.current = true;
    if (typeof followBottomRef?.scrollToBottom === "function") {
      followBottomRef.scrollToBottom(el);
    } else {
      snapScrollToBottomOnce(el);
    }
  }, [
    scrollParent, windowVersion, messagesLength, sessionId,
    didSnapToBottomRef, itemCountRef, followBottomRef,
  ]);
}

export function useLiveUnitsHoldLayoutEffect({
  scrollParent,
  liveUnitsHoldRef,
  followBottomRefBox,
  processPaging,
}: {
  scrollParent: HTMLElement | null | undefined;
  liveUnitsHoldRef: MutableRefObject<LiveUnitsViewportHold | null>;
  followBottomRefBox: MutableRefObject<FollowBottomControllerRef | undefined>;
  processPaging: UserUpwardPagingController;
}): void {
  useLayoutEffect(() => {
    const el = scrollParent;
    const hold = liveUnitsHoldRef.current;
    const follow = followBottomRefBox.current;
    if (!el || !hold || !follow) return;
    if (hold.following) {
      if (follow.current && processPaging.interactionVersion() === hold.epoch) {
        follow.scrollToBottom?.(el);
      }
      return;
    }
    if (hold.anchor && typeof follow.correctTo === "function") {
      restoreLiveUnitsAnchor(el, hold.anchor, follow.correctTo);
    }
  });
}

export type RowMeasureAndSpanAnchorParams = {
  paintGeometry?: PaintGeometry;
  paintStart: number;
  paintEnd: number;
  scrollParent: HTMLElement | null | undefined;
  windowVersion: number;
  sessionId: string | undefined;
  visibleItemsLength: number;
  sending?: boolean;
  disclosureVersion?: number;
  listRootRef: MutableRefObject<HTMLDivElement | null>;
  rowHeightCacheRef: MutableRefObject<Map<string, number>>;
  syncPaintRangeRef?: MutableRefObject<SyncPaintRangeFn | null>;
  lastPaintSpanRef: MutableRefObject<{ start: number; end: number }>;
  followBottomRefBox: MutableRefObject<FollowBottomControllerRef | undefined>;
  viewportPreserveLockRef: MutableRefObject<boolean>;
  findPinRef: MutableRefObject<FindPinState | null>;
  lastViewportAnchorRef: MutableRefObject<VisibleVirtualRowAnchor | null>;
};

export function useRowMeasureAndSpanAnchorLayoutEffect(params: RowMeasureAndSpanAnchorParams): void {
  const {
    paintStart, paintEnd, scrollParent, windowVersion, sessionId, visibleItemsLength,
    sending, disclosureVersion, listRootRef, rowHeightCacheRef, syncPaintRangeRef,
    lastPaintSpanRef, followBottomRefBox, viewportPreserveLockRef, findPinRef,
    lastViewportAnchorRef, paintGeometry,
  } = params;
  useLayoutEffect(() => {
    void windowVersion;
    void sessionId;
    void visibleItemsLength;
    void sending;
    void disclosureVersion;
    const heightsChanged = syncMountedRowHeights(listRootRef.current, rowHeightCacheRef.current);
    const el = scrollParent;
    if (!el) return;
    const spanChanged =
      lastPaintSpanRef.current.start !== paintStart || lastPaintSpanRef.current.end !== paintEnd;
    lastPaintSpanRef.current = { start: paintStart, end: paintEnd };
    if (heightsChanged && !spanChanged) {
      syncPaintRangeRef?.current?.();
    }
    const follow = followBottomRefBox.current;
    let raf1 = 0;
    let raf2 = 0;
    if (spanChanged && follow && !viewportPreserveLockRef.current && !findPinRef.current) {
      if (follow.current === true) {
        follow.scrollToBottom?.(el);
        // Content-visibility rows can resolve from intrinsic placeholder height to
        // measured height across the first paint frame with zero net list height delta
        // vs the prior span, so ResizeObserver may not fire; re-snap once post-paint.
        if (typeof requestAnimationFrame === "function") {
          const resnap = () => {
            const currentFollow = followBottomRefBox.current;
            if (
              currentFollow?.current === true &&
              !viewportPreserveLockRef.current &&
              !findPinRef.current
            ) {
              currentFollow.scrollToBottom?.(el);
            }
          };
          raf1 = requestAnimationFrame(() => {
            raf1 = 0;
            resnap();
            raf2 = requestAnimationFrame(() => {
              raf2 = 0;
              resnap();
            });
          });
        }
      } else if (lastViewportAnchorRef.current && typeof follow.correctTo === "function") {
        if (paintGeometry) paintGeometry.preserve(el, lastViewportAnchorRef.current, follow);
        else correctToVisibleVirtualRowAnchor(el, lastViewportAnchorRef.current, follow.correctTo);
      }
    }
    if (follow?.current === true && follow.isInteracting?.() !== true) {
      lastViewportAnchorRef.current = null;
    } else {
      lastViewportAnchorRef.current = captureVisibleVirtualRowAnchor(el);
    }
    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [
    paintStart, paintEnd, scrollParent, windowVersion, sessionId, visibleItemsLength,
    sending, disclosureVersion, listRootRef, rowHeightCacheRef, syncPaintRangeRef,
    lastPaintSpanRef, followBottomRefBox, viewportPreserveLockRef, findPinRef,
    lastViewportAnchorRef, paintGeometry,
  ]);
}
