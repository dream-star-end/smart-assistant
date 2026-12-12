import { render } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { VisibleVirtualRowAnchor } from '../../../lib/chat/archivePaging'
import type { FindPinState, FollowBottomControllerRef, SyncPaintRangeFn } from './types'
import { useRowMeasureAndSpanAnchorLayoutEffect } from './viewportLayoutEffects'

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
