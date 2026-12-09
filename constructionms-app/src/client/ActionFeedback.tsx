import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  dismissFeedback, feedbackSnapshot, installTriggerCapture, reportPageMessage, subscribeFeedback, type Feedback,
} from './actionFeedback'
import './action-feedback.css'

/** The page's own messages: the notices every screen shows, and its error lines. */
const SuccessMessages = '.lav-notice.success, .fuel-saved'
const ErrorMessages = '.lav-notice.error, [role="alert"]'
const ShowPendingAfterMs = 350
const HideSuccessAfterMs = 5000
const HideErrorAfterMs = 15_000

type Placement = { mode: 'beside'; top: number; left: number } | { mode: 'toast' }

/** Watches the page for its own success and error messages appearing, so they can be shown by the button too. */
function usePageMessages() {
  useEffect(() => {
    const seen = new WeakMap<Element, string>()
    let queued = false
    const scan = () => {
      queued = false
      for (const element of Array.from(document.querySelectorAll(`${SuccessMessages}, ${ErrorMessages}`))) {
        if (element.closest('.action-feedback')) continue
        const text = element.textContent?.trim() ?? ''
        if (seen.get(element) === text) continue
        seen.set(element, text)
        reportPageMessage(element.matches(ErrorMessages) ? 'error' : 'success', text)
      }
    }
    const observer = new MutationObserver(() => {
      if (queued) return
      queued = true
      requestAnimationFrame(scan)
    })
    // What is already on the page when the app opens is not news.
    for (const element of Array.from(document.querySelectorAll(`${SuccessMessages}, ${ErrorMessages}`))) seen.set(element, element.textContent?.trim() ?? '')
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    return () => observer.disconnect()
  }, [])
}

function placementFor(anchor: HTMLElement, bubble: HTMLElement | null): Placement {
  if (!anchor.isConnected) return { mode: 'toast' }
  const rect = anchor.getBoundingClientRect()
  const width = window.innerWidth
  const height = window.innerHeight
  // A button that has gone, is hidden, or is scrolled out of sight: show it at the bottom of the screen instead.
  if (rect.width === 0 || rect.height === 0 || rect.bottom < 0 || rect.top > height) return { mode: 'toast' }
  const bubbleWidth = bubble?.offsetWidth ?? 280
  const bubbleHeight = bubble?.offsetHeight ?? 44
  const below = rect.bottom + 6
  const top = below + bubbleHeight <= height - 8 ? below : Math.max(8, rect.top - bubbleHeight - 6)
  const left = Math.min(Math.max(8, rect.left), Math.max(8, width - bubbleWidth - 8))
  return { mode: 'beside', top: Math.round(top), left: Math.round(left) }
}

/**
 * The result of the last button press, right next to that button: "Saving…", then the page's success message or
 * the reason it failed. Successes fade after a few seconds; failures stay until closed or another button is used.
 */
export function ActionFeedback() {
  const feedback = useSyncExternalStore(subscribeFeedback, feedbackSnapshot, () => null)
  const [showPending, setShowPending] = useState(false)
  const [placement, setPlacement] = useState<Placement>({ mode: 'toast' })
  const bubbleRef = useRef<HTMLDivElement>(null)

  useEffect(() => installTriggerCapture(), [])
  usePageMessages()

  // "Saving…" only for a change that takes a moment, so quick ones do not flicker.
  useEffect(() => {
    setShowPending(false)
    if (feedback?.phase !== 'pending') return
    const timer = window.setTimeout(() => setShowPending(true), ShowPendingAfterMs)
    return () => window.clearTimeout(timer)
  }, [feedback?.id, feedback?.phase])

  useEffect(() => {
    if (!feedback || feedback.phase === 'pending') return
    const timer = window.setTimeout(() => dismissFeedback(feedback.id), feedback.phase === 'success' ? HideSuccessAfterMs : HideErrorAfterMs)
    return () => window.clearTimeout(timer)
  }, [feedback])

  // Follow the button while the page scrolls or changes around it.
  useLayoutEffect(() => {
    if (!feedback) return
    let frame = 0
    let last = ''
    const follow = () => {
      const next = placementFor(feedback.anchor, bubbleRef.current)
      const key = JSON.stringify(next)
      if (key !== last) { last = key; setPlacement(next) }
      frame = requestAnimationFrame(follow)
    }
    follow()
    return () => cancelAnimationFrame(frame)
  }, [feedback])

  if (!feedback || (feedback.phase === 'pending' && !showPending)) return null
  return createPortal(<FeedbackBubble feedback={feedback} placement={placement} bubbleRef={bubbleRef}/>, document.body)
}

function FeedbackBubble({ feedback, placement, bubbleRef }: { feedback: Feedback; placement: Placement; bubbleRef: React.RefObject<HTMLDivElement | null> }) {
  const icon = feedback.phase === 'success' ? '✓' : feedback.phase === 'error' ? '!' : ''
  return <div
    ref={bubbleRef}
    className={`action-feedback ${feedback.phase} ${placement.mode}`}
    style={placement.mode === 'beside' ? { top: placement.top, left: placement.left } : undefined}
    role={feedback.phase === 'error' ? 'alert' : 'status'}
    aria-live={feedback.phase === 'error' ? 'assertive' : 'polite'}
  >
    {feedback.phase === 'pending' ? <span className="loading-spinner" aria-hidden="true"/> : <span className="action-feedback-icon" aria-hidden="true">{icon}</span>}
    <span className="action-feedback-text">
      {feedback.phase === 'error' && <b>Not saved. </b>}
      {feedback.message}
    </span>
    {feedback.phase !== 'pending' && <button type="button" className="action-feedback-close" aria-label="Close message" onClick={() => dismissFeedback(feedback.id)}>×</button>}
  </div>
}
