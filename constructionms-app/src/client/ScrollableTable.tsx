'use client'

import { useCallback, useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import './scrollable-table.css'

export function ScrollableTable({ children, className, label }: {
  children: ReactNode
  className?: string
  label: string
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ pointerId: number; startX: number; startScroll: number } | null>(null)
  const viewportId = useId()
  const [scroll, setScroll] = useState({ width: 0, range: 0, offset: 0, verticalOverflow: false })

  const measure = useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const width = viewport.clientWidth
    const range = width ? viewport.scrollWidth - width : 0
    const offset = Math.max(0, Math.min(range, viewport.scrollLeft))
    const verticalOverflow = viewport.scrollHeight > viewport.clientHeight
    setScroll(previous => (
      previous.width === width && previous.range === range && previous.offset === offset &&
      previous.verticalOverflow === verticalOverflow
        ? previous
        : { width, range, offset, verticalOverflow }
    ))
  }, [])

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    // Native tables and grid rows can change width independently of the viewport.
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    for (const child of Array.from(viewport.children)) observer.observe(child)
    measure()
    return () => observer.disconnect()
  }, [children, className, measure])

  const hasOverflow = scroll.range > 0
  // scrollLeft can be fractional even when clientWidth and scrollWidth are rounded.
  const edgeTolerance = 0.5
  const canScrollLeft = scroll.offset > edgeTolerance
  const canScrollRight = scroll.range - scroll.offset > edgeTolerance
  const contentWidth = scroll.width + scroll.range

  function scrollByPage(direction: -1 | 1) {
    const viewport = viewportRef.current
    if (!viewport) return

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    viewport.scrollBy({
      left: direction * viewport.clientWidth * 0.8,
      behavior: reducedMotion ? 'instant' : 'smooth',
    })
  }

  // The bar above the table works like a scrollbar: drag it, or click where you want to go. A computer mouse
  // cannot swipe, and the table's own scrollbar sits at the bottom of a long table, out of sight.
  function startDrag(event: PointerEvent<HTMLDivElement>) {
    const viewport = viewportRef.current
    if (!viewport || event.button !== 0) return
    const track = event.currentTarget.getBoundingClientRect()
    const thumbLeft = track.left + track.width * viewport.scrollLeft / viewport.scrollWidth
    const thumbWidth = track.width * viewport.clientWidth / viewport.scrollWidth
    if (event.clientX < thumbLeft || event.clientX > thumbLeft + thumbWidth) {
      viewport.scrollLeft = (event.clientX - track.left) * viewport.scrollWidth / track.width - viewport.clientWidth / 2
    }
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startScroll: viewport.scrollLeft }
    event.currentTarget.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const viewport = viewportRef.current
    const current = dragRef.current
    if (!viewport || !current || current.pointerId !== event.pointerId) return
    const track = event.currentTarget.getBoundingClientRect()
    viewport.scrollLeft = current.startScroll + (event.clientX - current.startX) * viewport.scrollWidth / track.width
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null
  }

  return <div className="scrollable-table">
    {hasOverflow && <div className="scrollable-table-controls">
      <div className="scrollable-table-toolbar">
        <span aria-hidden="true" className="scrollable-table-hint touch">Swipe for more →</span>
        <span aria-hidden="true" className="scrollable-table-hint mouse">More columns: use the arrows or drag the bar →</span>
        <div className="scrollable-table-arrows">
          <button type="button" aria-label={`Scroll ${label} left`} aria-controls={viewportId} disabled={!canScrollLeft}
            onClick={() => scrollByPage(-1)}>
            <span aria-hidden="true" className="scrollable-table-chevron left"/>
          </button>
          <button type="button" aria-label={`Scroll ${label} right`} aria-controls={viewportId} disabled={!canScrollRight}
            onClick={() => scrollByPage(1)}>
            <span aria-hidden="true" className="scrollable-table-chevron right"/>
          </button>
        </div>
      </div>
      <div className="scrollable-table-track" aria-hidden="true"
        onPointerDown={startDrag} onPointerMove={drag} onPointerUp={endDrag} onPointerCancel={endDrag}>
        <span style={{ width: `${100 * scroll.width / contentWidth}%`, left: `${100 * scroll.offset / contentWidth}%` }}/>
      </div>
    </div>}
    <div className="scrollable-table-frame" data-scroll-left={canScrollLeft} data-scroll-right={canScrollRight}>
      <div
        ref={viewportRef}
        id={viewportId}
        className={className ? `scrollable-table-viewport ${className}` : 'scrollable-table-viewport'}
        role="region"
        aria-label={label}
        tabIndex={hasOverflow || scroll.verticalOverflow ? 0 : undefined}
        onScroll={measure}
      >
        {children}
      </div>
    </div>
  </div>
}
