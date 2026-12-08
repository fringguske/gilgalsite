import type { RequisitionProgress, RequisitionProgressStep } from './api'

const stepStatusText: Record<RequisitionProgressStep['status'], string> = {
  Done: 'done',
  Current: 'current step',
  Upcoming: 'not reached yet',
  Stopped: 'stopped',
}

/** The step the request has reached (or stopped at), or null when every step is done. */
function currentStep(progress: RequisitionProgress): RequisitionProgressStep | null {
  return progress.steps.find(step => step.status === 'Current' || step.status === 'Stopped') ?? null
}

/**
 * The latest outcome in one short line, for the record list: where it is now and for how long, or how it ended.
 * `reason` is the note that goes with it (for example why it was rejected), when the person may see it.
 * Pending decisions only say how long they have waited, because the status already says who is next.
 */
export function requestOutcome(progress: RequisitionProgress, awaitingDecision: boolean): { text: string; reason: string | null } {
  const current = currentStep(progress)
  const reason = current?.detail ?? null
  if (progress.state === 'Completed') return { text: `${progress.headline} · ${formatWhen(progress.since)}`, reason: null }
  if (progress.state === 'Stopped') return { text: `${progress.headline} · ${formatWhen(progress.since)}`, reason }
  const waited = elapsedSince(progress.since)
  if (awaitingDecision) return { text: `Waiting ${waited}`, reason: null }
  const parts = [progress.headline, waited]
  if (current?.expectedBy) parts.push(`${current.key === 'quotes' ? 'quotes due' : 'expected'} ${formatWhen(current.expectedBy)}`)
  return { text: parts.join(' · '), reason }
}

/** Every step of the request, who did it and when. Shown under "View details". */
export function RequestJourney({ progress }: { progress: RequisitionProgress }) {
  const reached = progress.steps.findIndex(step => step.status === 'Current' || step.status === 'Stopped')
  return (
    <>
      <h4>Progress · {reached === -1 ? `all ${progress.steps.length} steps done` : `step ${reached + 1} of ${progress.steps.length}`}</h4>
      <ol className="flat-steps">
        {progress.steps.map(step => (
          <li key={step.key} className={step.status.toLowerCase()}>
            <i aria-hidden="true"/>
            <div>
              <strong>
                {step.label}
                <span className="lav-visually-hidden">, {stepStatusText[step.status]}</span>
              </strong>
              {[step.actorName, step.role, step.reference].some(Boolean) && <p>{[step.actorName, step.role, step.reference].filter(Boolean).join(' · ')}</p>}
              {step.detail && <p>{step.detail}</p>}
              {step.expectedBy && <p>{step.key === 'quotes' ? 'Quotes due' : 'Expected'} {formatWhen(step.expectedBy)}</p>}
            </div>
            <small>{step.at ? formatWhen(step.at) : step.status === 'Current' ? 'Now' : ''}</small>
          </li>
        ))}
      </ol>
    </>
  )
}

function elapsedSince(value: string): string {
  const hours = Math.floor((Date.now() - new Date(value).getTime()) / 3_600_000)
  if (!Number.isFinite(hours) || hours < 1) return 'under an hour'
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.floor(hours / 24)
  return `${days} day${days === 1 ? '' : 's'}`
}

/** Dates without a time (YYYY-MM-DD) are local calendar days; everything else is an instant. */
function formatWhen(value: string): string {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const date = new Date(dateOnly ? `${value}T00:00:00` : value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('en-KE', dateOnly
    ? { day: 'numeric', month: 'short', year: 'numeric' }
    : { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
}
