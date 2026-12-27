import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ChatMessage } from "../../../lib/chat/model";
import type { UserUpwardPagingController } from "../../../lib/chat/tapePaging";
import {
  computePaintRange,
  EAGER_MEDIA_TAIL_ITEMS,
  EAGER_PAYLOAD_TAIL_ITEMS,
  measuredRangePx,
  PAINT_MIN_ITEMS,
  ROW_GAP_PX,
  rowHeightEstimatePx,
  selectPaintRange,
} from "../../../lib/chat/timelinePaint";
import type { ExpandSnapshot, PaintGeometry } from "./paintGeometry";
import { captureVisibleVirtualRowAnchor, loadedArchivedMetrics } from "../../../lib/chat/archivePaging";
import { findPaintNeighborhood } from "./SessionFindBar";
import {
  defaultTailStart,
  type FindPinState,
  type FollowBottomControllerRef,
  type ForcedPaintRangeState,
  lastUserItemIndex,
  LIVE_UNITS_AUTO_PAGE_CAP,
  type LiveUnitsViewportHold,
  type MessageListArchive,
  type RenderItem,
  renderItemKey,
  TIMELINE_WINDOW_EXPAND_ITEMS,
} from "./types";
import { captureLiveUnitsAnchor, paintViewportHeight } from "./viewportScrollEffects";

type LiveUnitsAutoFillParams = {
  liveHasMore: boolean;
  liveAttention: "error" | "cap" | null;
  setLiveUnitsAttention: Dispatch<SetStateAction<{ session?: string; kind: "error" | "cap" } | null>>;
  archive: MessageListArchive | null | undefined;
  sessionId: string | undefined;
  requestedLiveCursorRef: MutableRefObject<string | null>;
  liveAutoPagesRef: MutableRefObject<{ session?: string; count: number }>;
  requestOlderLiveUnits: () =>
    | false
    | Promise<
        | undefined
        | {
            ok?: boolean;
            hasMore?: boolean;
            error?: boolean;
            inflight?: boolean;
          }
      >;
};

function useLiveUnitsAutoFillEffect(params: LiveUnitsAutoFillParams): void {
  const {
    liveHasMore, liveAttention, setLiveUnitsAttention, archive,
    sessionId, requestedLiveCursorRef, liveAutoPagesRef, requestOlderLiveUnits,
  } = params;
  useEffect(() => {
    if (!liveHasMore) {
      if (liveAttention) setLiveUnitsAttention(null);
      return;
    }
    if (liveAttention) return;
    const cursor = archive?.liveUnitsCursor;
    if (typeof cursor !== "string" || cursor.length === 0 || archive?.loading) return;
    const mark = `${sessionId ?? ""}\0${cursor}`;
    if (requestedLiveCursorRef.current === mark) return;
    if (liveAutoPagesRef.current.count >= LIVE_UNITS_AUTO_PAGE_CAP) {
      setLiveUnitsAttention({ session: sessionId, kind: "cap" });
      return;
    }
    const pending = requestOlderLiveUnits();
    if (pending === false) return;
    requestedLiveCursorRef.current = mark;
    liveAutoPagesRef.current.count += 1;
    void pending.then((result) => {
      if (!result || result.inflight || requestedLiveCursorRef.current !== mark) return;
      if (result.error || result.ok === false) {
        requestedLiveCursorRef.current = null;
        setLiveUnitsAttention({ session: sessionId, kind: "error" });
      }
    });
  }, [
    liveHasMore, liveAttention, setLiveUnitsAttention,
    archive?.liveUnitsCursor, archive?.loading, sessionId,
    requestedLiveCursorRef, liveAutoPagesRef, requestOlderLiveUnits,
  ]);
}

export type ArchiveAndLiveUnitsPagingParams = {
  archive: MessageListArchive | null | undefined;
  safeMessages: ChatMessage[];
  pagingGeneration: string;
  processPaging: UserUpwardPagingController;
  sessionId: string | undefined;
  scrollParent: HTMLElement | null | undefined;
  followBottomRefBox: MutableRefObject<FollowBottomControllerRef | undefined>;
  viewportPreserveLockRef: MutableRefObject<boolean>;
  liveUnitsHoldRef: MutableRefObject<LiveUnitsViewportHold | null>;
  liveUnitsSettleRef: MutableRefObject<LiveUnitsViewportHold | null>;
  itemCountRef: MutableRefObject<number>;
  startOverrideRef: MutableRefObject<number | null>;
  pendingExpandCorrectionRef: MutableRefObject<ExpandSnapshot | null>;
  beginViewportPreserve: () => void;
  setWindowVersion: Dispatch<SetStateAction<number>>;
};

function useManualArchivePaging(
  params: ArchiveAndLiveUnitsPagingParams,
  archiveQueueTokenRef: MutableRefObject<number>,
) {
  const {
    archive, safeMessages, pagingGeneration, processPaging, scrollParent,
    itemCountRef, startOverrideRef, pendingExpandCorrectionRef,
    beginViewportPreserve, setWindowVersion,
  } = params;
  const [archiveQueued, setArchiveQueued] = useState(false);
  const archiveQueuedRef = useRef(false);

  useEffect(() => {
    void processPaging;
    archiveQueueTokenRef.current += 1;
    archiveQueuedRef.current = false;
    setArchiveQueued(false);
  }, [processPaging, archiveQueueTokenRef]);

  const legacyArchivedRemaining = archive?.hasMore === undefined
    ? Math.max(
        0,
        (archive?.archivedCount ?? 0) - loadedArchivedMetrics(
          safeMessages,
          archive?.archivedThroughSeq ?? 0,
        ).anchors,
      )
    : 0;
  const hasOlderHistory = archive?.hasMore ?? (legacyArchivedRemaining > 0);
  const requestOlderArchive = useCallback(() => {
    if (!archive || !hasOlderHistory || archive.loading || archiveQueuedRef.current) return;
    archiveQueuedRef.current = true;
    setArchiveQueued(true);
    const token = ++archiveQueueTokenRef.current;
    const requestKey = `timeline::${pagingGeneration}`;
    processPaging.signalUserInteraction();
    void processPaging.runExplicit(requestKey, async () => {
      await archive.onLoadOlder();
    }).finally(() => {
      if (archiveQueueTokenRef.current !== token) return;
      archiveQueuedRef.current = false;
      setArchiveQueued(false);
    });
  }, [archive, hasOlderHistory, pagingGeneration, processPaging, archiveQueueTokenRef]);

  const expandLocalWindow = useCallback(() => {
    const current = startOverrideRef.current ?? defaultTailStart(itemCountRef.current);
    if (current <= 0) return;
    beginViewportPreserve();
    if (scrollParent) {
      pendingExpandCorrectionRef.current = {
        anchor: captureVisibleVirtualRowAnchor(scrollParent),
        height: scrollParent.scrollHeight,
        top: scrollParent.scrollTop,
      };
    }
    startOverrideRef.current = Math.max(0, current - TIMELINE_WINDOW_EXPAND_ITEMS);
    setWindowVersion((value) => value + 1);
  }, [
    scrollParent, itemCountRef, startOverrideRef,
    pendingExpandCorrectionRef, beginViewportPreserve, setWindowVersion,
  ]);

  return { legacyArchivedRemaining, hasOlderHistory, archiveQueued, requestOlderArchive, expandLocalWindow };
}

function useLiveUnitsAutoPaging(
  params: ArchiveAndLiveUnitsPagingParams,
  archiveQueueTokenRef: MutableRefObject<number>,
) {
  const {
    archive, processPaging, sessionId, scrollParent, followBottomRefBox,
    viewportPreserveLockRef, liveUnitsHoldRef, liveUnitsSettleRef, setWindowVersion,
  } = params;
  const liveQueuedRef = useRef(false);
  const [liveUnitsBusy, setLiveUnitsBusy] = useState(false);
  const requestedLiveCursorRef = useRef<string | null>(null);
  const liveAutoPagesRef = useRef<{ session?: string; count: number }>({ count: 0 });
  const [liveUnitsAttention, setLiveUnitsAttention] = useState<{
    session?: string;
    kind: "error" | "cap";
  } | null>(null);

  const liveHasMore = archive?.liveHasMoreBefore === true;
  const liveAttention = liveUnitsAttention && liveUnitsAttention.session === sessionId
    ? liveUnitsAttention.kind
    : null;
  if (liveAutoPagesRef.current.session !== sessionId) {
    liveAutoPagesRef.current = { session: sessionId, count: 0 };
  }

  const requestOlderLiveUnits = useCallback(() => {
    if (!archive?.onLoadOlderLiveUnits || !liveHasMore || archive.loading || liveQueuedRef.current) {
      return false as const;
    }
    liveQueuedRef.current = true;
    setLiveUnitsBusy(true);
    const token = ++archiveQueueTokenRef.current;
    const following = followBottomRefBox.current?.current === true;
    if (!following) viewportPreserveLockRef.current = true;
    liveUnitsHoldRef.current = {
      following,
      epoch: processPaging.interactionVersion(),
      anchor: !following && scrollParent ? captureLiveUnitsAnchor(scrollParent) : null,
    };
    return Promise.resolve(archive.onLoadOlderLiveUnits())
      .then((result) => result ?? undefined)
      .finally(() => {
      if (archiveQueueTokenRef.current !== token) return;
      const hold = liveUnitsHoldRef.current;
      liveUnitsHoldRef.current = null;
      liveUnitsSettleRef.current = hold;
      liveQueuedRef.current = false;
      setLiveUnitsBusy(false);
      setWindowVersion((value) => value + 1);
    });
  }, [
    archive, liveHasMore, scrollParent, processPaging, archiveQueueTokenRef,
    followBottomRefBox, viewportPreserveLockRef, liveUnitsHoldRef, liveUnitsSettleRef, setWindowVersion,
  ]);

  useLiveUnitsAutoFillEffect({
    liveHasMore, liveAttention, setLiveUnitsAttention, archive,
    sessionId, requestedLiveCursorRef, liveAutoPagesRef, requestOlderLiveUnits,
  });

  const handleManualOlderLiveSteps = () => {
    if (liveAttention === "error") {
      requestedLiveCursorRef.current = null;
      setLiveUnitsAttention(null);
      return;
    }
    const pending = requestOlderLiveUnits();
    if (pending === false) return;
    void pending.then((result) => {
      if (!result || result.inflight) return;
      if (result.error || result.ok === false) {
        setLiveUnitsAttention({ session: sessionId, kind: "error" });
      }
    });
  };

  return { liveHasMore, liveUnitsBusy, liveAttention, handleManualOlderLiveSteps };
}

export function useArchiveAndLiveUnitsPaging(params: ArchiveAndLiveUnitsPagingParams) {
  const archiveQueueTokenRef = useRef(0);
  const manual = useManualArchivePaging(params, archiveQueueTokenRef);
  const live = useLiveUnitsAutoPaging(params, archiveQueueTokenRef);
  return { ...manual, ...live };
}

function seedInitialEagerKeySets(
  visibleItems: RenderItem[],
  visibleKeys: readonly string[],
  eagerPayloadKeysRef: MutableRefObject<Set<string> | null>,
  eagerMediaKeysRef: MutableRefObject<Set<string> | null>,
): void {
  if (eagerPayloadKeysRef.current !== null || visibleItems.length === 0) return;
  const eager = new Set(visibleKeys.slice(-EAGER_PAYLOAD_TAIL_ITEMS));
  for (let i = Math.max(0, visibleItems.length - EAGER_PAYLOAD_TAIL_ITEMS); i < visibleItems.length; i++) {
    const item = visibleItems[i]!;
    if (item.kind !== "process") continue;
    for (const message of item.members) {
      if (message._payloadDeferred) eager.add(message._timelineUnitKey ?? message.id);
    }
  }
  eagerPayloadKeysRef.current = eager;
  eagerMediaKeysRef.current = new Set(visibleKeys.slice(-EAGER_MEDIA_TAIL_ITEMS));
}

export type ComputePaintWindowParams = {
  paintGeometry: PaintGeometry;
  expandSnapshot: ExpandSnapshot | null;
  renderItems: RenderItem[];
  scrollParent: HTMLElement | null | undefined;
  sending: boolean;
  archiveLoading: boolean;
  archiveQueued: boolean;
  findPin: FindPinState | null;
  paintRange: { start: number; end: number };
  followBottomRef: FollowBottomControllerRef | undefined;
  itemCountRef: MutableRefObject<number>;
  visibleCountRef: MutableRefObject<number>;
  visibleKeysRef: MutableRefObject<string[]>;
  startOverrideRef: MutableRefObject<number | null>;
  eagerPayloadKeysRef: MutableRefObject<Set<string> | null>;
  eagerMediaKeysRef: MutableRefObject<Set<string> | null>;
  pinStartRef: MutableRefObject<number | undefined>;
  rowHeightCacheRef: MutableRefObject<Map<string, number>>;
  forcedPaintRangeRef?: MutableRefObject<ForcedPaintRangeState | null>;
};

export function computeTimelinePaintWindow(params: ComputePaintWindowParams) {
  const {
    renderItems, scrollParent, sending, archiveLoading, archiveQueued,
    findPin, paintRange, followBottomRef, itemCountRef, visibleCountRef,
    visibleKeysRef, startOverrideRef, eagerPayloadKeysRef, eagerMediaKeysRef,
    pinStartRef, rowHeightCacheRef, forcedPaintRangeRef,
  } = params;
  itemCountRef.current = renderItems.length;
  if (scrollParent && renderItems.length > 0 && startOverrideRef.current === null) {
    startOverrideRef.current = defaultTailStart(renderItems.length);
  }
  const windowStart = !scrollParent || renderItems.length === 0
    ? 0
    : Math.min(
        startOverrideRef.current ?? defaultTailStart(renderItems.length),
        defaultTailStart(renderItems.length),
      );
  const visibleItems = windowStart === 0 ? renderItems : renderItems.slice(windowStart);
  const visibleKeys = visibleItems.map(renderItemKey);
  visibleCountRef.current = visibleItems.length;
  visibleKeysRef.current = visibleKeys;
  seedInitialEagerKeySets(visibleItems, visibleKeys, eagerPayloadKeysRef, eagerMediaKeysRef);

  const clientHeight = archiveLoading || archiveQueued ? 0 : paintViewportHeight(scrollParent, visibleItems.length);
  const lastUserVisible = sending ? lastUserItemIndex(visibleItems) : -1;
  const pinPaintStart = lastUserVisible >= 0 ? lastUserVisible : undefined;
  pinStartRef.current = pinPaintStart;
  const estimatePx = params.paintGeometry.estimatePx;
  const keyAt = (index: number) => visibleKeys[index] ?? "";

  let paintStart = 0;
  let paintEnd = visibleItems.length;
  if (clientHeight && scrollParent) {
    // During a prepend scrollTop still belongs to the OLD window. Keep
    // the actual reading row mounted until the layout effect has aligned it.
    const anchor = params.expandSnapshot?.anchor;
    const visIdx = findPin ? findPin.renderIndex - windowStart
      : anchor ? visibleKeys.indexOf(anchor.key) : -1;
    if (visIdx >= 0 && visIdx < visibleItems.length) {
      // Both search and prepend need enough predecessors BEFORE alignment:
      // adding unmeasured short rows on the next frame moves the anchor.
      // Never reprice the spacer or mount a whole page for tiny estimates.
      const neighborhoodPx = Math.min(estimatePx, rowHeightEstimatePx(rowHeightCacheRef.current));
      const desired = findPaintNeighborhood(clientHeight, neighborhoodPx);
      const extra = findPin ? desired : Math.min(desired, PAINT_MIN_ITEMS * 2);
      paintStart = Math.max(0, visIdx - extra);
      paintEnd = Math.min(visibleItems.length, visIdx + 1 + extra);
    } else {
      const followBottom = followBottomRef?.current === true;
      const forced = forcedPaintRangeRef?.current ?? null;
      const honorForced =
        !followBottom &&
        forced !== null &&
        forced.count === visibleItems.length &&
        forced.start === paintRange.start &&
        forced.end === paintRange.end &&
        Math.abs(scrollParent.scrollTop - forced.scrollTop) <= 2;
      if (honorForced) {
        paintStart = Math.max(0, Math.min(forced.start, visibleItems.length));
        paintEnd = Math.max(paintStart, Math.min(forced.end, visibleItems.length));
      } else {
        if (forcedPaintRangeRef && forced) forcedPaintRangeRef.current = null;
        const scrollTop = followBottom ? 0 : params.paintGeometry.logicalTop(scrollParent);
        const desired = computePaintRange({
          count: visibleItems.length, scrollTop, clientHeight, followBottom, keyAt,
          heights: rowHeightCacheRef.current, pinStart: pinPaintStart, estimatePx,
          gapPx: ROW_GAP_PX,
        });
        const chosen = selectPaintRange({
          prev: paintRange, next: desired, followBottom, count: visibleItems.length,
          scrollTop, clientHeight,
          keyAt, heights: rowHeightCacheRef.current, pinStart: pinPaintStart, estimatePx,
          gapPx: ROW_GAP_PX,
        });
        paintStart = chosen.start;
        paintEnd = chosen.end;
      }
    }
  }
  const paintedItems = paintStart === 0 && paintEnd === visibleItems.length
    ? visibleItems : visibleItems.slice(paintStart, paintEnd);
  const topSpacerPx = paintStart > 0
    ? measuredRangePx(0, paintStart, keyAt, rowHeightCacheRef.current, estimatePx, ROW_GAP_PX)
    : 0;
  const bottomSpacerPx = paintEnd < visibleItems.length
    ? measuredRangePx(paintEnd, visibleItems.length, keyAt, rowHeightCacheRef.current, estimatePx, ROW_GAP_PX)
    : 0;

  return {
    windowStart, visibleItems, paintStart, paintEnd,
    paintedItems, pinPaintStart, estimatePx, topSpacerPx, bottomSpacerPx,
  };
}
