import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { dec, sum } from '@/ConstructionMS.Application/Common/Money'
import {
  ApiError, projectsApi, type PaginatedResult, type ProjectBudget, type ProjectSummary, type SetProjectBudgetRequest,
} from './api'
import { ProjectAmount, ProjectDialog, previewProjectAmount, projectError, readProjectAmount } from './ProjectForms'

const budgetDate = new Intl.DateTimeFormat('en-KE', {
  timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
})

export function ProjectBudgetView({ summary, canEdit, historyPath, onAddArea, onRevise }: {
  summary: ProjectSummary
  canEdit: boolean
  historyPath: string
  onAddArea: () => void
  onRevise: () => void
}) {
  const budget = summary.currentBudget
  const areas = summary.costCodes
  const hasActiveArea = areas.some(area => area.isActive)

  return <section className="project-section" aria-labelledby="project-budget-title">
    <header className="project-section-head">
      <h3 id="project-budget-title">Budget</h3>
      {canEdit && <div className="project-actions">
        <button type="button" className="lav-button secondary" onClick={onAddArea}>Add budget area</button>
        <button type="button" className="lav-button primary" onClick={onRevise} disabled={!hasActiveArea}>Revise budget</button>
      </div>}
    </header>
    <dl className="project-facts">
      <div><dt>Approved budget</dt><dd><ProjectAmount value={budget?.approvedAmount ?? summary.project.budget}/></dd></div>
      <div><dt>Allocated</dt><dd><ProjectAmount value={budget?.allocatedAmount}/></dd></div>
      <div><dt>Unallocated</dt><dd><ProjectAmount value={budget?.unallocatedAmount}/></dd></div>
    </dl>
    {areas.length ? <table className="project-table" aria-label="Budget area allocations">
      <thead><tr><th scope="col">Budget area</th><th scope="col" className="project-num">Allocation</th></tr></thead>
      <tbody>{areas.map(area => <tr key={area.id}>
        <th scope="row">{area.name}<small>{area.code}{area.isActive ? '' : ' · Inactive'}</small></th>
        <td className="project-num"><ProjectAmount value={area.currentAllocation}/></td>
      </tr>)}</tbody>
    </table> : <p className="project-muted">No budget areas recorded.</p>}
    {canEdit && !hasActiveArea && <p className="project-muted">Add an active budget area to prepare a revision.</p>}
    <Link className="project-text-action" to={historyPath}>Budget revision history <span aria-hidden="true">→</span></Link>
  </section>
}

export function BudgetRevisionDialog({ summary, byAdministrator = false, onDismiss, onSaved, onReload }: {
  summary: ProjectSummary
  /** The Administrator saves the revision (recorded as theirs) and the CEO is notified; the CEO approves it. */
  byAdministrator?: boolean
  onDismiss: () => void
  onSaved: () => void
  onReload: () => void
}) {
  const current = summary.currentBudget
  const currentAmount = current?.approvedAmount ?? summary.project.budget
  const areas = summary.costCodes
  const [amount, setAmount] = useState(() => dec(currentAmount).toFixed(2))
  const [allocations, setAllocations] = useState<Record<number, string>>(() => Object.fromEntries(areas
    .filter(area => area.isActive).map(area => [area.id, dec(area.currentAllocation).toFixed(2)])))
  const [notes, setNotes] = useState('')
  const [review, setReview] = useState<SetProjectBudgetRequest | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const proposed = review?.approvedAmount ?? previewProjectAmount(amount)
  const reviewedAllocations = new Map(review?.allocations.map(allocation => [allocation.costCodeId, allocation.amount]))
  const proposedAllocations = review ? [...reviewedAllocations.values()] : Object.values(allocations).map(previewProjectAmount)
  const allocated = proposedAllocations.some(value => value === null) ? null : sum(proposedAllocations)
  const unallocated = proposed === null || allocated === null ? null : dec(proposed).minus(allocated)
  const change = proposed === null || currentAmount === null ? null : dec(proposed).minus(currentAmount)

  function reviewRevision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    setConflict(false)
    try {
      const approvedAmount = readProjectAmount(amount, 'Approved budget')
      const split = areas.filter(area => area.isActive).map(area => ({
        costCodeId: area.id, amount: readProjectAmount(allocations[area.id] ?? '', area.name),
      }))
      if (!split.length) throw new Error('Add an active budget area before revising the budget.')
      if (sum(split.map(area => area.amount)).gt(approvedAmount)) {
        throw new Error('Budget-area allocations cannot exceed the proposed budget.')
      }
      setReview({ approvedAmount, allocations: split, notes: notes.trim() || null, expectedBudgetId: current?.id ?? 0 })
    } catch (cause) { setError(projectError(cause)) }
  }

  async function approve() {
    if (!review || busy) return
    setBusy(true)
    setError(null)
    setConflict(false)
    try {
      await projectsApi.setBudget(summary.project.id, review)
      onSaved()
    } catch (cause) {
      setError(projectError(cause))
      setConflict(cause instanceof ApiError && cause.status === 409)
    } finally { setBusy(false) }
  }

  return <ProjectDialog title={review ? 'Review budget revision' : 'Revise budget'} busy={busy} onDismiss={onDismiss}>
    <form onSubmit={reviewRevision}>
      {error && <p className="project-error" role="alert">{error}</p>}
      <table className="project-table project-budget-comparison" aria-label="Current and proposed budget">
        <thead><tr><th scope="col">Budget item</th><th scope="col" className="project-num">Current</th><th scope="col" className="project-num">Proposed</th></tr></thead>
        <tbody>
          <tr>
            <th scope="row">Approved budget</th>
            <td className="project-num"><ProjectAmount value={currentAmount}/></td>
            <td className="project-num">{review ? <ProjectAmount value={review.approvedAmount}/>
              : <input aria-label="Proposed approved budget in KES" inputMode="decimal" required value={amount} onChange={event => setAmount(event.currentTarget.value)}/>}</td>
          </tr>
          {areas.filter(area => area.isActive || (area.currentAllocation ?? 0) > 0).map(area => <tr key={area.id}>
            <th scope="row">{area.name}<small>{area.code}{area.isActive ? '' : ' · Inactive'}</small></th>
            <td className="project-num"><ProjectAmount value={area.currentAllocation}/></td>
            <td className="project-num">{review || !area.isActive
              ? <ProjectAmount value={reviewedAllocations.get(area.id) ?? 0}/>
              : <input aria-label={`Proposed allocation for ${area.name} (${area.code}) in KES`} inputMode="decimal" required value={allocations[area.id] ?? ''}
                  onChange={event => setAllocations({ ...allocations, [area.id]: event.currentTarget.value })}/>}</td>
          </tr>)}
        </tbody>
        <tfoot>
          <tr><th scope="row">Total allocated</th><td className="project-num"><ProjectAmount value={current?.allocatedAmount}/></td><td className="project-num"><ProjectAmount value={allocated}/></td></tr>
          <tr><th scope="row">Unallocated</th><td className="project-num"><ProjectAmount value={current?.unallocatedAmount}/></td><td className={`project-num${unallocated?.lt(0) ? ' project-error' : ''}`}><ProjectAmount value={unallocated}/></td></tr>
        </tfoot>
      </table>
      <p className="project-budget-change">Proposed budget change <strong>{change?.gt(0) && '+'}<ProjectAmount value={change}/></strong></p>
      {review ? <>
        {review.notes && <p className="project-note"><strong>Revision reason</strong><br/>{review.notes}</p>}
        <p className="project-muted">{byAdministrator
          ? 'Saving makes this the new budget version, recorded under your name. The CEO is notified.'
          : 'Approving saves this proposal as the new budget version.'}</p>
        <footer className="project-form-actions">
          <button type="button" className="lav-button secondary" onClick={onDismiss} disabled={busy}>Cancel</button>
          {conflict && <button type="button" className="lav-button secondary" onClick={onReload}>Reload latest budget</button>}
          <button type="button" className="lav-button secondary" disabled={busy} onClick={() => { setError(null); setReview(null) }}>Back to editing</button>
          <button type="button" className="lav-button primary" disabled={busy} onClick={() => void approve()}>{byAdministrator ? busy ? 'Saving…' : 'Save revised budget' : busy ? 'Approving…' : 'Approve revised budget'}</button>
        </footer>
      </> : <>
        <label className="lav-field"><span>Revision reason <small>Optional</small></span><textarea value={notes} onChange={event => setNotes(event.currentTarget.value)} rows={2} maxLength={1000}/></label>
        <footer className="project-form-actions">
          <button type="button" className="lav-button secondary" onClick={onDismiss}>Cancel</button>
          <button type="submit" className="lav-button primary">Review revision</button>
        </footer>
      </>}
    </form>
  </ProjectDialog>
}

export function BudgetHistory({ projectId, currentBudgetId, back }: { projectId: number; currentBudgetId?: number; back: string }) {
  const [page, setPage] = useState(1)
  const [refresh, setRefresh] = useState(0)
  const [result, setResult] = useState<PaginatedResult<ProjectBudget> | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void projectsApi.budgetHistory(projectId, { page, pageSize: 10 }, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult(data)
    }).catch(cause => { if (!controller.signal.aborted) setError(projectError(cause)) })
    return () => controller.abort()
  }, [page, projectId, refresh])

  return <section className="project-section" aria-labelledby="budget-history-title">
    <header className="project-section-head"><h3 id="budget-history-title">Budget revision history</h3><Link className="project-text-action" to={back}>Back to records</Link></header>
    {error ? <p role="alert" className="project-error">{error} <button type="button" className="project-text-action" onClick={() => { setError(null); setRefresh(value => value + 1) }}>Retry</button></p>
      : !result ? <p className="project-muted" role="status">Loading budget revisions…</p>
        : result.items.length === 0 ? <p className="project-muted">No budget revisions recorded.</p>
          : <div className="project-history-list">{result.items.map(revision => <details key={revision.id}>
            <summary>
              <time dateTime={revision.createdAt}>{budgetDate.format(new Date(revision.createdAt))}</time>
              <strong><ProjectAmount value={revision.approvedAmount}/></strong>
              <small>{revision.id === currentBudgetId ? 'Current budget' : 'Revision'} · {revision.approvedByUserName ?? (revision.approvalSource === 'LegacyImport' ? 'Legacy import' : 'CEO approval')}{revision.approvalSource === 'AdministratorApproval' && ' (Administrator)'}</small>
            </summary>
            {revision.notes && <p className="project-note">{revision.notes}</p>}
            <p className="project-muted">Unallocated <ProjectAmount value={revision.unallocatedAmount}/></p>
            {revision.allocations.length > 0 && <table className="project-table" aria-label="Revision allocations">
              <thead><tr><th scope="col">Budget area</th><th scope="col" className="project-num">Allocation</th></tr></thead>
              <tbody>{revision.allocations.map(area => <tr key={area.costCodeId}>
                <th scope="row">{area.costCodeName}<small>{area.costCode}</small></th><td className="project-num"><ProjectAmount value={area.amount}/></td>
              </tr>)}</tbody>
            </table>}
          </details>)}</div>}
    {result && result.totalPages > 1 && <nav className="project-form-actions" aria-label="Budget history pages">
      <span>Page {result.page} of {result.totalPages}</span>
      <button type="button" className="lav-button secondary" disabled={page === 1} onClick={() => { setResult(null); setPage(page - 1) }}>Previous</button>
      <button type="button" className="lav-button secondary" disabled={page >= result.totalPages} onClick={() => { setResult(null); setPage(page + 1) }}>Next</button>
    </nav>}
  </section>
}
