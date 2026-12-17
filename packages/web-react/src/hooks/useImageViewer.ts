import { useCallback, useEffect, useRef, useState } from 'react'

/** Viewer-local zoom and pointer capture. Never carry a drag across images or modes. */
export function useImageViewerZoom(src: string, mode: string, open: boolean) {
  const [zoom, setZoom] = useState({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)
  const resetZoom = useCallback(() => {
    setZoom({ scale: 1, x: 0, y: 0 })
    setDragging(false)
    dragRef.current = null
  }, [])

  const toggleDoubleClickZoom = useCallback((e: React.MouseEvent<HTMLElement>) => {
    setZoom((cur) => {
      if (cur.scale > 1.05) return { scale: 1, x: 0, y: 0 }
      const rect = e.currentTarget.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && (e.clientX !== 0 || e.clientY !== 0)) {
        const dx = Math.max(-rect.width * 0.5, Math.min(rect.width * 0.5, rect.left + rect.width / 2 - e.clientX))
        const dy = Math.max(-rect.height * 0.5, Math.min(rect.height * 0.5, rect.top + rect.height / 2 - e.clientY))
        return { scale: 2, x: dx, y: dy }
      }
      return { scale: 2, x: 0, y: 0 }
    })
  }, [])

  const handleStageWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault()
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
    setZoom((cur) => {
      const nextScale = Math.max(1, Math.min(4, cur.scale * factor))
      if (nextScale <= 1.02) return { scale: 1, x: 0, y: 0 }
      const ratio = nextScale / cur.scale
      return { scale: nextScale, x: cur.x * ratio, y: cur.y * ratio }
    })
  }, [])

  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (zoom.scale <= 1.02) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: zoom.x,
        originY: zoom.y,
      }
      setDragging(true)
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // best-effort: synthetic/touch pointer events may reject pointer capture
      }
    },
    [zoom.scale, zoom.x, zoom.y],
  )

  const handleStagePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY
    setZoom((cur) => ({ ...cur, x: drag.originX + dx, y: drag.originY + dy }))
  }, [])

  const handleStagePointerEnd = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // best-effort: pointer capture may already have been released on blur/cancel
    }
  }, [])

  const previous = useRef({ src, mode, open })
  useEffect(() => {
    const last = previous.current
    if (last.src === src && last.mode === mode && last.open === open) return
    previous.current = { src, mode, open }
    resetZoom()
  }, [src, mode, open, resetZoom])

  return {
    zoom, dragging, resetZoom, zoomIn: () => setZoom({ scale: 2, x: 0, y: 0 }),
    toggleDoubleClickZoom, handleStageWheel, handleStagePointerDown,
    handleStagePointerMove, handleStagePointerEnd,
  }
}
