import { fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import type { VisibleVirtualRowAnchor } from "../../../lib/chat/archivePaging";
import { createPaintGeometry } from "./paintGeometry";
import type { FindPinState, FollowBottomControllerRef, ForcedPaintRangeState, SyncPaintRangeFn } from "./types";
import {
  useListResizeFollowLayoutEffect,
  useRowMeasureAndSpanAnchorLayoutEffect,
} from "./viewportLayoutEffects";
import { useScrollPaintRangeEffect } from "./viewportScrollEffects";

function Harness({
  paintStart,
  paintEnd,
  scrollParent,
  followBottomRef,
  preserveLock = false,
  findPin = null,
  sending = false,
  disclosureVersion = 0,
  onSyncPaintRange,
  cache,
  rowHeight,
}: {
  paintStart: number
  paintEnd: number
  scrollParent: HTMLElement
  followBottomRef: FollowBottomControllerRef
  preserveLock?: boolean
  findPin?: FindPinState | null
  sending?: boolean
  disclosureVersion?: number
  onSyncPaintRange?: SyncPaintRangeFn
  cache?: Map<string, number>
  rowHeight?: number
}) {
  const listRootRef = useRef<HTMLDivElement | null>(null)
  const rowHeightCacheRef = useRef<Map<string, number>>(cache ?? new Map())
  if (cache && rowHeightCacheRef.current !== cache) rowHeightCacheRef.current = cache
  const syncPaintRangeRef = useRef<SyncPaintRangeFn | null>(onSyncPaintRange ?? null)
  syncPaintRangeRef.current = onSyncPaintRange ?? null
  const lastPaintSpanRef = useRef({ start: 0, end: 34 })
  const followBottomRefBox = useRef<FollowBottomControllerRef | undefined>(followBottomRef)
  followBottomRefBox.current = followBottomRef
  const viewportPreserveLockRef = useRef(preserveLock)
  viewportPreserveLockRef.current = preserveLock
  const findPinRef = useRef<FindPinState | null>(findPin)
  findPinRef.current = findPin
  const lastViewportAnchorRef = useRef<VisibleVirtualRowAnchor | null>(null)

  useRowMeasureAndSpanAnchorLayoutEffect({
    paintStart,
    paintEnd,
    scrollParent,
    windowVersion: 0,
    sessionId: 's-follow',
    visibleItemsLength: 2000,
    sending,
    disclosureVersion,
    listRootRef,
    rowHeightCacheRef,
    syncPaintRangeRef,
    lastPaintSpanRef,
    followBottomRefBox,
    viewportPreserveLockRef,
    findPinRef,
    lastViewportAnchorRef,
  })

  return (
    <div ref={listRootRef}>
      {typeof rowHeight === 'number' ? (
        <div
          data-chat-virtual-key="process:turn-1"
          ref={(el) => {
            if (!el) return
            Object.defineProperty(el, 'offsetHeight', { configurable: true, value: rowHeight })
          }}
        />
      ) : null}
    </div>
  )
}

describe('useRowMeasureAndSpanAnchorLayoutEffect', () => {
  it('re-snaps to bottom synchronously and post-paint when paint span shifts while following bottom (OCV5-948)', () => {
    const queued: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queued.push(cb)
      return queued.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
    try {
      const scrollParent = document.createElement('div')
      const scrollToBottom = vi.fn()
      const correctTo = vi.fn()
      const followBottomRef: FollowBottomControllerRef = {
        current: true,
        scrollToBottom,
        correctTo,
      }

      const { rerender } = render(
        <Harness
          paintStart={0}
          paintEnd={34}
          scrollParent={scrollParent}
          followBottomRef={followBottomRef}
        />,
      )
      expect(scrollToBottom).not.toHaveBeenCalled()

      rerender(
        <Harness
          paintStart={1966}
          paintEnd={2000}
          scrollParent={scrollParent}
          followBottomRef={followBottomRef}
        />,
      )
      expect(scrollToBottom).toHaveBeenCalledTimes(1)
      expect(scrollToBottom).toHaveBeenCalledWith(scrollParent)
      expect(correctTo).not.toHaveBeenCalled()

      // First post-paint frame + second settle frame (content-visibility layout)
      queued.shift()?.(16)
      expect(scrollToBottom).toHaveBeenCalledTimes(2)
      queued.shift()?.(32)
      expect(scrollToBottom).toHaveBeenCalledTimes(3)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
    }
  })

  it('does not re-snap when viewport preserve lock or find pin is active', () => {
    const scrollParent = document.createElement('div')
    const scrollToBottom = vi.fn()
    const followBottomRef: FollowBottomControllerRef = {
      current: true,
      scrollToBottom,
    }

    const { rerender } = render(
      <Harness
        paintStart={0}
        paintEnd={34}
        scrollParent={scrollParent}
        followBottomRef={followBottomRef}
        preserveLock
      />,
    )
    rerender(
      <Harness
        paintStart={1966}
        paintEnd={2000}
        scrollParent={scrollParent}
        followBottomRef={followBottomRef}
        preserveLock
      />,
    )
    expect(scrollToBottom).not.toHaveBeenCalled()

    rerender(
      <Harness
        paintStart={1900}
        paintEnd={1934}
        scrollParent={scrollParent}
        followBottomRef={followBottomRef}
        findPin={{ gen: 1, renderIndex: 0, renderKey: 'm0' }}
      />,
    )
    expect(scrollToBottom).not.toHaveBeenCalled()
  })

  it('re-measures mounted rows and schedules paint sync when sending or disclosureVersion changes', () => {
    const scrollParent = document.createElement('div')
    const followBottomRef: FollowBottomControllerRef = { current: false }
    const cache = new Map<string, number>()
    const onSyncPaintRange = vi.fn()

    const { rerender } = render(
      <Harness
        paintStart={0}
        paintEnd={34}
        scrollParent={scrollParent}
        followBottomRef={followBottomRef}
        sending
        disclosureVersion={0}
        cache={cache}
        rowHeight={15_000}
        onSyncPaintRange={onSyncPaintRange}
      />,
    )
    expect(cache.get('process:turn-1')).toBe(15_000)
    onSyncPaintRange.mockClear()

    // Turn ends (sending true -> false): collapsed height 48px overwrites 15,000px and schedules paint sync
    rerender(
      <Harness
        paintStart={0}
        paintEnd={34}
        scrollParent={scrollParent}
        followBottomRef={followBottomRef}
        sending={false}
        disclosureVersion={0}
        cache={cache}
        rowHeight={48}
        onSyncPaintRange={onSyncPaintRange}
      />,
    )
    expect(cache.get('process:turn-1')).toBe(48)
    expect(onSyncPaintRange).toHaveBeenCalledTimes(1)

    // User manually re-expands (disclosureVersion 0 -> 1): height updates and schedules paint sync
    rerender(
      <Harness
        paintStart={0}
        paintEnd={34}
        scrollParent={scrollParent}
        followBottomRef={followBottomRef}
        sending={false}
        disclosureVersion={1}
        cache={cache}
        rowHeight={3200}
        onSyncPaintRange={onSyncPaintRange}
      />,
    )
    expect(cache.get('process:turn-1')).toBe(3200)
    expect(onSyncPaintRange).toHaveBeenCalledTimes(2)
  })
})

describe('useListResizeFollowLayoutEffect (R2 reflow reduction)', () => {
  it('reuses ResizeObserver across messagesLength increments and skips full row checkVisibility scan while sticky-following <80 rows', () => {
    let roConstructed = 0
    let roCallback: ResizeObserverCallback | null = null
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roConstructed += 1
        roCallback = cb
      }
      observe() {}
      disconnect() {}
    }
    const origRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    try {
      const scrollParent = document.createElement('div')
      const scrollToBottom = vi.fn()
      const followBottomRef: FollowBottomControllerRef = {
        current: true,
        scrollToBottom,
        isInteracting: () => false,
      }
      const cache = new Map<string, number>()
      const paintGeometry = createPaintGeometry(cache)
      const checkVis = vi.fn(() => true)

      function ResizeHarness({ messagesLength }: { messagesLength: number }) {
        const listRootRef = useRef<HTMLDivElement | null>(null)
        const viewportPreserveLockRef = useRef(false)
        const findPinRef = useRef<FindPinState | null>(null)
        const lastViewportAnchorRef = useRef<VisibleVirtualRowAnchor | null>(null)
        const rowHeightCacheRef = useRef(cache)
        const syncPaintRangeRef = useRef<SyncPaintRangeFn | null>(null)

        useListResizeFollowLayoutEffect({
          paintGeometry,
          scrollParent,
          followBottomRef,
          windowVersion: 0,
          messagesLength,
          listRootRef,
          viewportPreserveLockRef,
          findPinRef,
          lastViewportAnchorRef,
          rowHeightCacheRef,
          syncPaintRangeRef,
        })

        return (
          <div ref={listRootRef} data-timeline-window-count="12">
            <div
              data-chat-virtual-key="tape:r1"
              ref={(el) => {
                if (!el) return
                ;(el as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = checkVis
                Object.defineProperty(el, 'offsetHeight', { configurable: true, value: 120 })
              }}
            />
          </div>
        )
      }

      const { rerender } = render(<ResizeHarness messagesLength={5} />)
      expect(roConstructed).toBe(1)

      // Streaming block additions increment messagesLength (5 -> 6 -> 7) without recreating ResizeObserver
      rerender(<ResizeHarness messagesLength={6} />)
      rerender(<ResizeHarness messagesLength={7} />)
      expect(roConstructed).toBe(1)

      // Trigger resize tick while sticky auto-following <80 rows: pins bottom, skips row checkVisibility scan
      ;(roCallback as ResizeObserverCallback | null)?.([], {} as ResizeObserver)
      expect(scrollToBottom).toHaveBeenCalledWith(scrollParent)
      expect(checkVis).not.toHaveBeenCalled()
    } finally {
      globalThis.ResizeObserver = origRO
    }
  })

  it("clears stale lastViewportAnchorRef when returning to sticky auto-follow (resize, row-measure, and scroll effects)", () => {
    let roCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    try {
      const scrollParent = document.createElement("div");
      const scrollToBottom = vi.fn();
      const followBottomRef: FollowBottomControllerRef = {
        current: true,
        scrollToBottom,
        isInteracting: () => false,
      };
      const cache = new Map<string, number>();
      const paintGeometry = createPaintGeometry(cache);
      const staleAnchor: VisibleVirtualRowAnchor = {
        key: "tape:old-row",
        top: 42,
        scrollTop: 120,
        scrollHeight: 1000,
        dataIndex: "2",
      };
      const anchorBox = { current: staleAnchor as VisibleVirtualRowAnchor | null };

      function StickyAnchorHarness({
        following,
        version,
      }: {
        following: boolean;
        version: number;
      }) {
        followBottomRef.current = following;
        const listRootRef = useRef<HTMLDivElement | null>(null);
        const viewportPreserveLockRef = useRef(false);
        const findPinRef = useRef<FindPinState | null>(null);
        const rowHeightCacheRef = useRef(cache);
        const syncPaintRangeRef = useRef<SyncPaintRangeFn | null>(null);
        const lastPaintSpanRef = useRef({ start: 0, end: 10 });
        const followBottomRefBox = useRef<FollowBottomControllerRef | undefined>(followBottomRef);
        followBottomRefBox.current = followBottomRef;
        const visibleCountRef = useRef(10);
        const visibleKeysRef = useRef<string[]>([]);
        const pinStartRef = useRef<number | undefined>(undefined);
        const forcedPaintRangeRef = useRef<ForcedPaintRangeState | null>(null);

        useListResizeFollowLayoutEffect({
          paintGeometry,
          scrollParent,
          followBottomRef,
          windowVersion: version,
          messagesLength: 10,
          listRootRef,
          viewportPreserveLockRef,
          findPinRef,
          lastViewportAnchorRef: anchorBox,
          rowHeightCacheRef,
          syncPaintRangeRef,
        });

        useRowMeasureAndSpanAnchorLayoutEffect({
          paintGeometry,
          paintStart: 0,
          paintEnd: 10,
          scrollParent,
          windowVersion: version,
          sessionId: "s-sticky-clear",
          visibleItemsLength: 10,
          listRootRef,
          rowHeightCacheRef,
          syncPaintRangeRef,
          lastPaintSpanRef,
          followBottomRefBox,
          viewportPreserveLockRef,
          findPinRef,
          lastViewportAnchorRef: anchorBox,
        });

        useScrollPaintRangeEffect({
          paintGeometry,
          scrollParent,
          windowVersion: version,
          sessionId: "s-sticky-clear",
          messagesLength: 10,
          listRootRef,
          visibleCountRef,
          visibleKeysRef,
          followBottomRefBox,
          rowHeightCacheRef,
          pinStartRef,
          lastViewportAnchorRef: anchorBox,
          forcedPaintRangeRef,
          syncPaintRangeRef,
          setPaintRange: () => {},
        });

        return <div ref={listRootRef} data-timeline-window-count="10" />;
      }

      const { rerender } = render(<StickyAnchorHarness following version={0} />);
      // Initial mount under sticky auto-follow clears stale anchor
      expect(anchorBox.current).toBeNull();

      // Simulate stale anchor left behind before a ResizeObserver tick under sticky auto-follow
      anchorBox.current = staleAnchor;
      (roCallback as ResizeObserverCallback | null)?.([], {} as ResizeObserver);
      expect(anchorBox.current).toBeNull();

      // Simulate manual scroll back to bottom (sticky auto-follow becomes true on scroll event)
      anchorBox.current = staleAnchor;
      fireEvent.scroll(scrollParent);
      expect(anchorBox.current).toBeNull();

      // Simulate layout re-measure under sticky auto-follow
      anchorBox.current = staleAnchor;
      rerender(<StickyAnchorHarness following version={1} />);
      expect(anchorBox.current).toBeNull();
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
})
