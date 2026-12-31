import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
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

function useManualArchivePaging(params: ArchiveAndLiveUnitsPagingParams) {
  const archiveQueueTokenRef = useRef(0);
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

const LIVE_STEPS_RETRY_DELAY_MS = 1_500;
type LivePagePhase = "loading" | "backoff" | "retry" | "error" | "cap" | "manual" | "settled";

function useLiveUnitsAutoPaging(params: ArchiveAndLiveUnitsPagingParams) {
  const {
    archive, processPaging, sessionId, scrollParent, followBottomRefBox,
    viewportPreserveLockRef, liveUnitsHoldRef, liveUnitsSettleRef, setWindowVersion,
  } = params;
  const liveHasMore = archive?.liveHasMoreBefore === true;
  const cursor = liveHasMore ? archive.liveUnitsCursor : null;
  // 流式刷新会重建 archive；只在会话、历史代次或游标变化时换页，旧页的提示不能跟过去。
  const page = useMemo(() => ({ sessionId, processPaging, cursor }), [sessionId, processPaging, cursor]);
  const [status, setStatus] = useState<{ page: typeof page; phase: LivePagePhase }>();
  const phase = status?.page === page ? status.phase : null;
  const pending = useRef<typeof page | null>(null);
  const autoPages = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    // 严格模式重放同一挂载时复用在途页；切换会话或更换历史代次才释放旧页。
    if (pending.current?.processPaging !== processPaging || pending.current.sessionId !== sessionId) {
      autoPages.current = 0;
      pending.current = null;
      if (liveUnitsHoldRef.current) {
        liveUnitsHoldRef.current = null;
        viewportPreserveLockRef.current = false;
      }
    }
    return () => { mounted.current = false; };
  }, [sessionId, processPaging, liveUnitsHoldRef, viewportPreserveLockRef]);

  // 退避期间不占用滚动锚点。仅唤醒原页，由下方 effect 读取最新回调和归档忙态。
  useEffect(() => {
    if (phase !== "backoff") return;
    const timer = window.setTimeout(() => {
      setStatus((prev) => prev?.page === page ? { page, phase: "retry" } : prev);
    }, LIVE_STEPS_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [page, phase]);

  const requestOlderLiveUnits = useCallback((mode: "auto" | "retry" | "manual") => {
    if (!page.cursor || !archive?.onLoadOlderLiveUnits || archive.loading || pending.current === page) return;
    if (mode === "auto") {
      if (autoPages.current >= LIVE_UNITS_AUTO_PAGE_CAP) {
        setStatus({ page, phase: "cap" });
        return;
      }
      autoPages.current += 1;
    }
    pending.current = page;
    setStatus({ page, phase: mode === "manual" ? "manual" : "loading" });
    const following = followBottomRefBox.current?.current === true;
    if (!following) viewportPreserveLockRef.current = true;
    liveUnitsHoldRef.current = {
      following,
      epoch: processPaging.interactionVersion(),
      anchor: !following && scrollParent ? captureLiveUnitsAnchor(scrollParent) : null,
    };
    const settle = (failed: boolean) => {
      if (!mounted.current || pending.current !== page) return;
      pending.current = null;
      liveUnitsSettleRef.current = liveUnitsHoldRef.current;
      liveUnitsHoldRef.current = null;
      const next = !failed ? "settled" : mode === "auto" ? "backoff" : "error";
      setStatus((prev) => prev?.page === page ? { page, phase: next } : prev);
      setWindowVersion((value) => value + 1);
    };
    // useChatSocket 也会对已过期的响应返回 ok:false；只有明确的 error 才是加载失败。
    void Promise.resolve(archive.onLoadOlderLiveUnits()).then(
      (result) => settle(Boolean(result && !result.inflight && result.error)),
      () => settle(true),
    );
  }, [
    archive, page, scrollParent, processPaging, followBottomRefBox,
    viewportPreserveLockRef, liveUnitsHoldRef, liveUnitsSettleRef, setWindowVersion,
  ]);

  useEffect(() => {
    if (phase === null) requestOlderLiveUnits("auto");
    else if (phase === "retry") requestOlderLiveUnits("retry");
  }, [phase, requestOlderLiveUnits]);

  const liveAttention: "error" | "cap" | null =
    phase === "manual" || phase === "error" ? "error" : phase === "cap" ? "cap" : null;
  return {
    liveHasMore,
    liveUnitsBusy: phase === "manual" || archive?.loading === true,
    liveAttention,
    handleManualOlderLiveSteps: () => requestOlderLiveUnits("manual"),
  };
}

export function useArchiveAndLiveUnitsPaging(params: ArchiveAndLiveUnitsPagingParams) {
  const manual = useManualArchivePaging(params);
  const live = useLiveUnitsAutoPaging(params);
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
