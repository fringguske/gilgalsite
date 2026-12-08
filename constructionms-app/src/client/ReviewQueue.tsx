import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import './review-queue.css'

/**
 * Queue-based review: the pending items as compact rows, one selected item in detail. On a wide screen the queue
 * stays visible beside the detail; on a phone the list opens into a detail view with a way back.
 *
 * The selected item is kept in the address (?review=<id> by default), so a notification link or the browser's
 * back button lands on the right item. The queue never changes data itself: each screen passes its own review
 * panel, which calls the existing server operations and reports back through `decided` once the server confirms.
 */

export interface QueueColumn<T> {
  key: string
  label: string
  render: (item: T) => ReactNode
  /** The column that names the item (material, supplier, person). */
  primary?: boolean
}

export interface ReviewControls {
  /** Call after the server confirmed the decision. Shows `message` and offers the next item. */
  decided: (message: string) => void
}

interface ReviewQueueProps<T> {
  title: string
  items: T[]
  getId: (item: T) => number
  columns: QueueColumn<T>[]
  renderDetail: (item: T, controls: ReviewControls) => ReactNode
  /** Filters shown beside the title (for example the project filter). */
  toolbar?: ReactNode
  /** What one item is called, for "Review next request". */
  noun?: string
  paramName?: string
}

function useWideScreen(query = '(min-width: 1000px)'): boolean {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(query).matches === true)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = () => setWide(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])
  return wide
}

export function ReviewQueue<T>({
  title, items, getId, columns, renderDetail, toolbar, noun = 'request', paramName = 'review',
}: ReviewQueueProps<T>) {
  const [searchParams, setSearchParams] = useSearchParams()
  const wide = useWideScreen()
  const [done, setDone] = useState<{ message: string; nextId: number | null } | null>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const requestedId = Number(searchParams.get(paramName)) || null
  const requested = requestedId === null ? null : items.find(item => getId(item) === requestedId) ?? null
  // On a wide screen the first item opens straight away; on a phone the list comes first.
  const current = requested ?? (wide && !done && requestedId === null ? items[0] ?? null : null)
  const showingDetail = current !== null || done !== null || (requestedId !== null && !requested)

  function select(id: number | null) {
    setDone(null)
    const next = new URLSearchParams(searchParams)
    if (id === null) next.delete(paramName)
    else next.set(paramName, String(id))
    setSearchParams(next, { replace: true })
    if (!wide) window.scrollTo({ top: 0 })
  }

  function decided(message: string) {
    if (!current) return
    const index = items.findIndex(item => getId(item) === getId(current))
    const rest = items.filter(item => getId(item) !== getId(current))
    const nextItem = rest[index] ?? rest[index - 1] ?? null
    setDone({ message, nextId: nextItem === null ? null : getId(nextItem) })
    const next = new URLSearchParams(searchParams)
    next.delete(paramName)
    setSearchParams(next, { replace: true })
  }

  useEffect(() => { detailRef.current?.scrollTo?.({ top: 0 }) }, [current])

  // One column per field, the naming field a little wider, then the Review label.
  const template = { gridTemplateColumns: `${columns.map(column => column.primary ? 'minmax(0, 1.4fr)' : 'minmax(0, 1fr)').join(' ')} auto` }
  const nextAfterDone = done ? items.find(item => getId(item) === done.nextId) ?? items[0] ?? null : null

  return (
    <section className={`review-queue ${showingDetail ? 'detail-open' : ''}`} aria-label={title}>
      <header className="review-queue-head">
        <h2>{title} <span>({items.length})</span></h2>
        {toolbar}
      </header>
      <div className="review-queue-body">
        <div className="review-queue-list">
          {items.length === 0 ? (
            <p className="review-empty">You&apos;re all caught up.</p>
          ) : (
            <>
              <div className="review-row head" style={template} aria-hidden="true">
                {columns.map(column => <span key={column.key}>{column.label}</span>)}
                <span/>
              </div>
              <ul>
                {items.map(item => {
                  const id = getId(item)
                  const selected = current !== null && getId(current) === id
                  const primary = columns.find(column => column.primary) ?? columns[0]!
                  const others = columns.filter(column => column !== primary)
                  return (
                    <li key={id}>
                      <button type="button" style={template} className={`review-row ${selected ? 'selected' : ''}`} aria-current={selected ? 'true' : undefined} onClick={() => select(id)}>
                        {columns.map(column => <span key={column.key} className={column === primary ? 'primary' : ''} data-label={column.label}>{column.render(item)}</span>)}
                        <span className="review-row-action">Review</span>
                        <span className="review-row-compact">
                          <b>{primary.render(item)}</b>
                          <small>{others.map(column => <span key={column.key}>{column.render(item)}</span>)}</small>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </div>

        <div className="review-queue-detail" ref={detailRef}>
          {!wide && showingDetail && (
            <button type="button" className="review-back" onClick={() => select(null)}>‹ Back to queue ({items.length})</button>
          )}
          {done ? (
            <div className="review-done" role="status">
              <p>{done.message}</p>
              {items.length === 0 || nextAfterDone === null ? (
                <p className="review-empty">You&apos;re all caught up.</p>
              ) : (
                <button type="button" className="lav-button primary" onClick={() => select(getId(nextAfterDone))}>Review next {noun}</button>
              )}
            </div>
          ) : current ? (
            <div key={getId(current)}>{renderDetail(current, { decided })}</div>
          ) : requestedId !== null ? (
            <div className="review-done">
              <p>This {noun} is no longer waiting for review.</p>
              {items.length > 0 && <button type="button" className="lav-button secondary" onClick={() => select(getId(items[0]!))}>Review the first {noun}</button>}
            </div>
          ) : items.length > 0 ? (
            <p className="review-placeholder">Choose a {noun} to review.</p>
          ) : null}
        </div>
      </div>
    </section>
  )
}

export interface DecisionOption {
  key: string
  label: string
  tone: 'primary' | 'danger' | 'secondary'
  /** Whether a note is asked for after choosing this action. */
  note: 'none' | 'optional' | 'required'
  /** The confirmation question, e.g. "Reject this request? The Contractor is told the reason." */
  prompt: string
  confirmLabel: string
  notePlaceholder?: string
  disabled?: boolean
}

/**
 * The decision: one plain button per action, nothing preselected. Choosing one asks for the note when needed and
 * an explicit confirmation. While the server works the buttons are locked; a failure keeps the item and says why.
 */
export function DecisionActions({ options, onSubmit, onRefresh }: {
  options: DecisionOption[]
  onSubmit: (key: string, note: string) => Promise<void>
  onRefresh?: () => void
}) {
  const [chosenKey, setChosenKey] = useState<string | null>(null)
  const chosen = options.find(option => option.key === chosenKey)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const noteMissing = chosen?.note === 'required' && note.trim().length < 3

  async function confirm() {
    if (!chosen || chosen.disabled || busy || noteMissing) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit(chosen.key, note.trim())
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : 'The decision could not be saved. Try again.')
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <div className="review-decision">
      {!chosen ? (
        <div className="review-decision-buttons">
          {options.map(option => (
            <button key={option.key} type="button" disabled={busy || option.disabled} className={`lav-button ${option.tone === 'danger' ? 'danger-outline' : option.tone}`} onClick={() => { setChosenKey(option.key); setNote(''); setError(null) }}>
              {option.label}
            </button>
          ))}
        </div>
      ) : (
        <form className="review-confirm" onSubmit={event => { event.preventDefault(); void confirm() }}>
          <p className="review-confirm-prompt">{chosen.prompt}</p>
          {chosen.note !== 'none' && (
            <label className="review-note">
              <span>{chosen.note === 'required' ? 'Reason' : 'Note'} {chosen.note === 'optional' && <small>(optional)</small>}</span>
              <textarea
                autoFocus
                rows={2}
                disabled={busy}
                maxLength={1000}
                required={chosen.note === 'required'}
                minLength={chosen.note === 'required' ? 3 : undefined}
                placeholder={chosen.notePlaceholder}
                value={note}
                onChange={event => setNote(event.currentTarget.value)}
              />
            </label>
          )}
          <div className="review-decision-buttons">
            <button type="submit" className={`lav-button ${chosen.tone === 'danger' ? 'danger' : chosen.tone === 'secondary' ? 'secondary' : 'primary'}`} disabled={busy || chosen.disabled || noteMissing}>
              {busy ? 'Saving…' : chosen.confirmLabel}
            </button>
            <button type="button" className="lav-button secondary" disabled={busy} onClick={() => { setChosenKey(null); setError(null) }}>Cancel</button>
          </div>
        </form>
      )}
      {error && (
        <p className="review-error" role="alert">
          {error}{' '}
          {onRefresh && <button type="button" onClick={onRefresh}>Refresh the list</button>}
        </p>
      )}
    </div>
  )
}

/** Label and value pairs for the detail pane. Empty values are left out. */
export function ReviewFacts({ facts }: { facts: [string, ReactNode][] }) {
  return (
    <dl className="review-facts">
      {facts.filter(([, value]) => value !== null && value !== undefined && value !== '').map(([label, value]) => (
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  )
}
