/**
 * What happened after someone pressed a button, shown next to that button rather than only at the top of the page,
 * and protection against the same change being sent twice.
 *
 * - The button pressed last is remembered (clicks and form submits). A change sent to the server within a moment
 *   of that press belongs to it: "Saving…", then the page's own success message or the server's error, shown
 *   beside the button (ActionFeedback.tsx).
 * - The same change (same address and the same details) is never sent twice at once: a second press while the
 *   first is still going shares its result. A repeat of one that just succeeded is not sent again either; it is
 *   answered "already done" instead of failing because the record has already moved on (for example a transfer
 *   pressed "Dispatch" again while the list was still reloading).
 */

export type FeedbackPhase = 'pending' | 'success' | 'error'

interface Trigger { element: HTMLElement; at: number }

export interface Feedback {
  id: number
  anchor: HTMLElement
  phase: FeedbackPhase
  message: string
  /** When the last change in the group finished; 0 while one is still going. */
  endedAt: number
}

interface Group extends Feedback {
  trigger: Trigger
  pending: number
  succeeded: boolean
  repeated: boolean
  error: string | null
}

/** A change belongs to the button pressed this recently. */
const TriggerWindowMs = 2500
/** A repeat of a change that succeeded this recently is answered from that result instead of being sent again. */
const RepeatWindowMs = 15_000
/** Sign-in and notification housekeeping have their own messages and may be repeated freely. */
const Untracked = [/^\/auth\//, /^\/notifications\//]

let lastTrigger: Trigger | null = null
let current: Group | null = null
let sequence = 0
let snapshot: Feedback | null = null
const listeners = new Set<() => void>()
const inFlight = new Map<string, Promise<unknown>>()
const recent = new Map<string, { at: number; value: unknown }>()

function emit() {
  snapshot = current ? { id: current.id, anchor: current.anchor, phase: current.phase, message: current.message, endedAt: current.endedAt } : null
  for (const listener of listeners) listener()
}

export function subscribeFeedback(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function feedbackSnapshot(): Feedback | null {
  return snapshot
}

export function dismissFeedback(id: number) {
  if (current?.id === id && current.pending === 0) {
    current = null
    emit()
  }
}

function insideFeedback(element: Element) {
  return element.closest('.action-feedback') !== null
}

function remember(element: HTMLElement | null) {
  if (!element || insideFeedback(element)) return
  lastTrigger = { element, at: Date.now() }
  // A finished message belongs to its own button; pressing another one clears it.
  if (current && current.pending === 0 && current.anchor !== element) {
    current = null
    emit()
  }
}

/** Starts listening for button presses. Returns the function that stops it. */
export function installTriggerCapture(): () => void {
  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('button, input[type="submit"], [role="button"]') : null
    if (target && !(target as HTMLButtonElement).disabled) remember(target)
  }
  const onSubmit = (event: SubmitEvent) => {
    const form = event.target instanceof HTMLFormElement ? event.target : null
    const submitter = (event.submitter as HTMLElement | null)
      ?? form?.querySelector<HTMLElement>('button[type="submit"], button:not([type]), input[type="submit"]')
      ?? null
    remember(submitter)
  }
  document.addEventListener('click', onClick, true)
  document.addEventListener('submit', onSubmit, true)
  return () => {
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('submit', onSubmit, true)
  }
}

function begin(): number | null {
  const now = Date.now()
  const trigger = lastTrigger
  // Several changes from one press (save, then upload the photo) report together.
  if (current && trigger && current.trigger === trigger && (current.pending > 0 || now - current.endedAt < TriggerWindowMs)) {
    current.pending += 1
    current.phase = 'pending'
    current.message = 'Saving…'
    current.endedAt = 0
    emit()
    return current.id
  }
  if (!trigger || now - trigger.at > TriggerWindowMs || !trigger.element.isConnected) return null
  current = {
    id: ++sequence, trigger, anchor: trigger.element, phase: 'pending', message: 'Saving…', endedAt: 0,
    pending: 1, succeeded: false, repeated: false, error: null,
  }
  emit()
  return current.id
}

function end(id: number | null, outcome: { kind: 'ok'; repeated: boolean } | { kind: 'error'; message: string } | { kind: 'aborted' }) {
  if (id === null || !current || current.id !== id) return
  current.pending = Math.max(0, current.pending - 1)
  if (outcome.kind === 'ok') { current.succeeded = true; current.repeated ||= outcome.repeated }
  if (outcome.kind === 'error') current.error ??= outcome.message
  if (current.pending > 0) return
  if (!current.error && !current.succeeded) {
    current = null
    emit()
    return
  }
  current.phase = current.error ? 'error' : 'success'
  current.message = current.error ?? (current.repeated ? 'Already done a moment ago, so it was not sent again.' : 'Saved.')
  current.endedAt = Date.now()
  emit()
}

/**
 * A message the page itself shows (its success or error notice). A success notice right after a change replaces
 * the plain "Saved."; an error notice right after a press that sent nothing (the page's own checks) is shown
 * beside that button. Anything else, such as a list that failed to reload after a change, stays where it is.
 */
export function reportPageMessage(tone: 'success' | 'error', text: string) {
  const message = text.trim()
  if (!message) return
  const now = Date.now()
  if (current && (current.pending > 0 || now - current.endedAt < TriggerWindowMs)) {
    if (tone === 'success' && current.phase === 'success' && !current.repeated && current.message !== message) {
      current.message = message
      emit()
    }
    return
  }
  const trigger = lastTrigger
  if (tone === 'error' && trigger && now - trigger.at < 1200 && trigger.element.isConnected) {
    current = {
      id: ++sequence, trigger, anchor: trigger.element, phase: 'error', message, endedAt: now,
      pending: 0, succeeded: false, repeated: false, error: message,
    }
    emit()
  }
}

function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/**
 * Sends a change (anything but a read) once: shares a send that is already going, answers a repeat of one that
 * just succeeded from its result, and reports the outcome beside the button that started it.
 */
export function sendChange<T>(path: string, key: string, send: () => Promise<T>): Promise<T> {
  if (Untracked.some(pattern => pattern.test(path))) return send()
  const now = Date.now()
  for (const [oldKey, entry] of recent) if (now - entry.at > RepeatWindowMs) recent.delete(oldKey)

  const ticket = begin()
  const done = recent.get(key)
  if (done) {
    end(ticket, { kind: 'ok', repeated: true })
    return Promise.resolve(done.value as T)
  }
  let shared = inFlight.get(key) as Promise<T> | undefined
  if (!shared) {
    shared = send()
    inFlight.set(key, shared)
    shared.then(
      value => { recent.set(key, { at: Date.now(), value }); inFlight.delete(key) },
      () => { inFlight.delete(key) },
    )
  }
  return shared.then(
    value => { end(ticket, { kind: 'ok', repeated: false }); return value },
    (error: unknown) => {
      end(ticket, isAbort(error) ? { kind: 'aborted' } : { kind: 'error', message: error instanceof Error ? error.message : 'It could not be saved.' })
      throw error
    },
  )
}

/** The identity of a change: where it goes and what it carries. Files count by name, size and date. */
export function changeKey(method: string, url: string, body: unknown): string {
  if (body instanceof FormData) {
    const parts: string[] = []
    body.forEach((value, name) => {
      parts.push(`${name}=${typeof value === 'string' ? value : `${value.name}:${value.size}:${value.lastModified}`}`)
    })
    return `${method} ${url} ${parts.join('&')}`
  }
  return `${method} ${url} ${body === undefined ? '' : JSON.stringify(body)}`
}
