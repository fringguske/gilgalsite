import { useRef, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { SimilarMaterials } from './SimilarMaterials'
import {
  accountingPeriodsApi,
  ApiError,
  custodyControlsApi,
  inventoryApi,
  materialsApi,
  openingPositionsApi,
  tasksApi,
  type ControlledCorrection,
  type CurrentUser,
  type Material,
  type MaterialIssue,
  type MaterialIssueDisputeResolution,
  type MyTask,
  type MyTasksResponse,
  type OpeningPosition,
  type OperationalPeriod,
  type OperationalPeriodScope,
} from './api'
import { EvidenceFiles, EvidenceReferenceField } from './EvidenceReferenceField'
import { HistoricalOpeningStockForm } from './HistoricalOpeningStockForm'
import { ScrollableTable } from './ScrollableTable'
import { periodStatusText, statusText } from './statusLabels'
import './live-api.css'
import './live-governance.css'
import './governance-extras.css'

function messageOf(error: unknown) {
  return error instanceof ApiError || error instanceof Error ? error.message : 'The request could not be completed.'
}

function date(value: string) {
  return new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${value}T00:00:00`))
}

function dateTime(value: string) {
  return new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value))
}

function localInputDate(value: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value)
  const year = parts.find(part => part.type === 'year')?.value ?? String(value.getUTCFullYear())
  const month = parts.find(part => part.type === 'month')?.value ?? String(value.getUTCMonth() + 1).padStart(2, '0')
  const day = parts.find(part => part.type === 'day')?.value ?? String(value.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function number(value: number) {
  return new Intl.NumberFormat('en-KE', { maximumFractionDigits: 3 }).format(value)
}

function money(value: number | null) {
  if (value === null) return 'Not valued'
  return new Intl.NumberFormat('en-KE', { style: 'currency', currency: 'KES', maximumFractionDigits: 0 }).format(value)
}

function words(value: string) {
  return value.replaceAll(/([A-Z])/g, ' $1').trim()
}

async function everyPage<T>(load: (page: number) => Promise<{ items: T[]; totalPages: number }>) {
  const first = await load(1)
  const items = [...first.items]
  for (let page = 2; page <= first.totalPages; page += 1) {
    const next = await load(page)
    items.push(...next.items)
  }
  return items
}

function Notice({ tone = 'neutral', children }: { tone?: 'neutral' | 'error' | 'success'; children: ReactNode }) {
  return <div className={`lav-notice ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{children}</div>
}

function Loading({ label }: { label: string }) {
  return <div className="lav-loading" role="status" aria-live="polite"><span className="loading-spinner" aria-hidden="true"/><p>{label}</p></div>
}

function Empty({ title, detail }: { title: string; detail?: string }) {
  return <div className="lav-empty"><span aria-hidden="true"/><h3>{title}</h3>{detail && <p>{detail}</p>}</div>
}

function safeTarget(task: MyTask, role: CurrentUser['role']) {
  const path = task.targetPath
  if (!path.startsWith('/') || path.startsWith('//')) return '/tasks'
  if (role === 'CEO' && path === '/finance') return '/finance?section=invoices'
  if (role === 'Finance Officer' && task.taskType === 'PaymentExecution' && path === '/finance') return '/finance?section=authorized'
  if (role === 'Finance Officer' && task.taskType === 'InvoiceMatch' && path === '/finance') return '/finance?view=all'
  if ((role === 'Foreman' || role === 'Contractor') && task.taskType === 'RequisitionRevision' && path === '/requisitions') return '/requisitions?view=action'
  if (role === 'Finance Officer') {
    if (task.taskType === 'MaterialCatalogReview') return '/sourcing?section=catalog'
    if ((task.taskType === 'SubmitPurchaseOrder' || task.taskType === 'IssuePurchaseOrder') && path === '/purchase-orders') {
      return '/purchase-orders?section=unfinished'
    }
  }
  if (role === 'Storekeeper' && path === '/inventory') {
    if (task.taskType.includes('GoodsReceipt') || task.taskType.includes('Delivery')) return '/inventory?action=receive'
    if (task.taskType.includes('MaterialIssue')) return '/inventory?action=issue'
    if (task.taskType === 'StockTransferDispatch' || task.taskType === 'StockTransferReceipt') return '/inventory?action=transfers'
  }
  return path
}

function taskDetail(task: MyTask) {
  if (task.taskType === 'OpeningPositionDecision' || task.taskType === 'ControlledCorrectionDecision') {
    return task.detail.split(' · ')[0]
  }
  return task.detail
}

function RecordEvidence({ sourceType, sourceId, canUpload, kind = 'Other' }: { sourceType: string; sourceId: number; canUpload: boolean; kind?: string }) {
  return <EvidenceFiles sourceType={sourceType} sourceId={sourceId} canUpload={canUpload} kind={kind}/>
}

export function MyTasksView({ currentUser }: { currentUser: CurrentUser }) {
  const [result, setResult] = useState<MyTasksResponse | null>(null)
  const [exceptionsOnly, setExceptionsOnly] = useState(false)
  const [projectId, setProjectId] = useState('')
  const [overdueOnly, setOverdueOnly] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    tasksApi.list({ projectId: projectId ? Number(projectId) : undefined, overdueOnly }, controller.signal)
      .then(response => { setResult(response); setError(null) })
      .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(messageOf(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [overdueOnly, projectId, refresh])

  const simpleWorkRoles: CurrentUser['role'][] = ['Administrator', 'Finance Officer', 'Foreman', 'Engineer', 'Contractor', 'Storekeeper']
  const heading = currentUser.role === 'CEO' ? 'My decisions' : simpleWorkRoles.includes(currentUser.role) ? 'My work' : 'My tasks'
  const tasks = result?.items ?? []
  const exceptions = tasks.filter(task => task.isException)
  const visibleTasks = exceptionsOnly ? exceptions : tasks
  return <div className="lav-view governance-view ceo-readable">
    <header className="lav-page-head"><div><span className="lav-kicker">{currentUser.role}</span><h1>{heading}</h1></div>{result && <span className={`lav-count-chip ${result.totalCount ? 'attention' : ''}`}>{result.totalCount} open</span>}</header>
    <div className="governance-toolbar"><label><span>Project</span><select value={projectId} onChange={event => setProjectId(event.currentTarget.value)}><option value="">All assigned projects</option>{currentUser.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><label className="governance-check"><input type="checkbox" checked={overdueOnly} onChange={event => setOverdueOnly(event.currentTarget.checked)}/><span>Overdue only</span></label></div>
    {['Storekeeper', 'Finance Officer', 'CEO'].includes(currentUser.role) && <div className="work-views" role="group" aria-label="Work to show">
      <button type="button" className={`lav-button ${exceptionsOnly ? 'secondary' : 'primary'}`} aria-pressed={!exceptionsOnly} onClick={() => setExceptionsOnly(false)}>All work</button>
      <button type="button" className={`lav-button ${exceptionsOnly ? 'primary' : 'secondary'}`} aria-pressed={exceptionsOnly} onClick={() => setExceptionsOnly(true)}>Needs attention ({exceptions.length})</button>
    </div>}
    {error && <Notice tone="error">{error} <button type="button" onClick={() => setRefresh(value => value + 1)}>Try again</button></Notice>}
    {loading ? (
      <Loading label="Loading tasks…"/>
    ) : visibleTasks.length ? (
      <section className="task-register" aria-label="Current tasks">
        {visibleTasks.map(task => <Link className={task.isOverdue || task.isException ? 'attention' : ''} to={safeTarget(task, currentUser.role)} key={task.taskKey}><span><strong>{task.title}</strong><small>{taskDetail(task)}</small><small>{task.projectName ?? 'Company-wide'} · due {dateTime(task.dueAt)}</small></span><b>{task.isOverdue ? 'Overdue' : task.isException ? 'Needs attention' : currentUser.role === 'CEO' ? 'Needs your decision' : task.priority}</b><i aria-hidden="true">→</i></Link>)}
      </section>
    ) : (
      <Empty title={exceptionsOnly ? 'No issues need attention' : currentUser.role === 'CEO' ? 'No decisions waiting' : 'No work waiting'} detail={currentUser.role === 'Auditor' ? 'Auditor access is read-only.' : undefined}/>
    )}
  </div>
}

export function OpeningPositionsView({ currentUser }: { currentUser: CurrentUser }) {
  const [positions, setPositions] = useState<OpeningPosition[]>([])
  const [materials, setMaterials] = useState<Material[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [decision, setDecision] = useState<{ item: OpeningPosition; approve: boolean } | null>(null)
  const [decisionNotes, setDecisionNotes] = useState('')
  const [searchParams] = useSearchParams()
  const historyProjectId = Number(searchParams.get('projectId')) || undefined
  const [createMode, setCreateMode] = useState<'manual' | 'history' | null>(
    () => searchParams.get('history') === '1' && currentUser.role === 'Storekeeper' ? 'history' : null)
  const today = localInputDate(new Date())
  const emptyForm = { projectId: '', materialId: '', materialName: '', materialUnit: '', quantity: '', unitCost: '', accountName: '', amount: '', asOfDate: today, evidenceReference: '', notes: '' }
  const [form, setForm] = useState(emptyForm)
  const addingMaterial = form.materialId === 'new'
  const positionType = currentUser.role === 'Storekeeper' ? 'Inventory' : 'Cash'
  const canCreate = currentUser.role === 'Storekeeper' || currentUser.role === 'Finance Officer'
  const title = currentUser.role === 'Storekeeper' || currentUser.role === 'Administrator' ? 'Opening stock'
    : currentUser.role === 'Finance Officer' ? 'Opening cash' : 'Opening positions'

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([openingPositionsApi.list(undefined, controller.signal), currentUser.role === 'Storekeeper' ? everyPage<Material>(page => materialsApi.list({ page, pageSize: 100 }, controller.signal)) : Promise.resolve(null)])
      .then(([response, materialResponse]) => { setPositions(response); setMaterials(materialResponse ?? []); setError(null) })
      .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(messageOf(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [currentUser.role, refresh])

  const actionBusy = useRef(false)
  async function run(action: () => Promise<unknown>, message: string) {
    // A second click while the first is still saving is ignored.
    if (actionBusy.current) return false
    actionBusy.current = true
    setBusy(true); setError(null); setNotice(null)
    try { await action(); setNotice(message); setRefresh(value => value + 1); return true }
    catch (cause) { setError(messageOf(cause)); return false }
    finally { actionBusy.current = false; setBusy(false) }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const inventory = positionType === 'Inventory'
    const material = addingMaterial
      ? { newMaterial: { name: form.materialName.trim(), unit: form.materialUnit.trim() } }
      : { materialId: Number(form.materialId) }
    const saved = await run(() => openingPositionsApi.create({
      projectId: Number(form.projectId),
      positionType,
      asOfDate: form.asOfDate,
      evidenceReference: form.evidenceReference.trim() || null,
      notes: form.notes.trim() || null,
      inventoryLines: inventory ? [{
        ...material,
        quantity: Number(form.quantity),
        unitCost: form.unitCost ? Number(form.unitCost) : null,
      }] : [],
      cashLines: inventory ? [] : [{ accountName: form.accountName.trim(), amount: Number(form.amount) }],
    }), inventory ? 'Opening stock sent to the Administrator for approval.' : 'Opening cash sent to the CEO.')
    if (saved) {
      setForm(emptyForm)
      setCreateMode(null)
    }
  }

  async function saveDecision() {
    if (!decision || decisionNotes.trim().length < 3) return
    const saved = await run(
      () => openingPositionsApi.decide(decision.item.id, decision.approve, decisionNotes.trim()),
      decision.approve ? 'Opening position approved.' : 'Opening position rejected.',
    )
    if (saved) { setDecision(null); setDecisionNotes('') }
  }

  return <div className="lav-view governance-view ceo-readable">
    <header className="lav-page-head">
      <div><h1>{title}</h1></div>
      {canCreate ? <div className="opening-position-actions">
        <button type="button" className="lav-button secondary" disabled={busy}
          aria-expanded={createMode === 'manual'} onClick={() => setCreateMode(mode => mode === 'manual' ? null : 'manual')}>
          {createMode === 'manual' ? 'Close form' : positionType === 'Inventory' ? 'Record opening stock' : 'Record opening cash'}
        </button>
        {positionType === 'Inventory' && <button type="button" className="lav-button secondary" disabled={busy}
          aria-expanded={createMode === 'history'} onClick={() => setCreateMode(mode => mode === 'history' ? null : 'history')}>
          {createMode === 'history' ? 'Close history form' : 'Use material history'}
        </button>}
      </div> : <span className="lav-count-chip">{positions.length} records</span>}
    </header>
    {error && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}
    {canCreate && createMode === 'history' && <HistoricalOpeningStockForm projects={currentUser.projects} today={today} initialProjectId={historyProjectId}
      saving={busy} onSaving={setBusy} onSaved={() => {
      setCreateMode(null)
      setNotice('Opening stock estimate sent to the Administrator for approval.')
      setRefresh(value => value + 1)
    }}/>}
    {canCreate && createMode === 'manual' && <form className="lav-panel governance-form" onSubmit={event => void create(event)}>
      <h2>{positionType === 'Inventory' ? 'Record existing stock' : 'Record existing cash'}</h2>
      <div className="governance-fields three">
        <label><span>Project</span>
          <select required value={form.projectId} onChange={event => setForm({ ...form, projectId: event.currentTarget.value })}>
            <option value="">Choose project</option>
            {currentUser.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        {positionType === 'Inventory' ? <>
          <label><span>Material</span>
            <select required value={form.materialId} onChange={event => setForm({ ...form, materialId: event.currentTarget.value })}>
              <option value="">Choose material</option>
              <option value="new">Add a new material</option>
              {materials.map(material => <option key={material.id} value={material.id}>{material.name} ({material.unit})</option>)}
            </select>
          </label>
          <label><span>Quantity</span><input required type="number" min="0.001" step="0.001" value={form.quantity} onChange={event => setForm({ ...form, quantity: event.currentTarget.value })}/></label>
        </> : <>
          <label><span>Cash account</span><input required minLength={2} maxLength={100} value={form.accountName} onChange={event => setForm({ ...form, accountName: event.currentTarget.value })}/></label>
          <label><span>Amount</span><input required type="number" min="0" step="0.01" value={form.amount} onChange={event => setForm({ ...form, amount: event.currentTarget.value })}/></label>
        </>}
      </div>
      {positionType === 'Inventory' && addingMaterial && <div className="governance-fields">
        <label><span>Material name</span><input required minLength={2} maxLength={150} value={form.materialName} onChange={event => setForm({ ...form, materialName: event.currentTarget.value })}/></label>
        <label><span>Unit of measure</span><input required maxLength={30} placeholder="e.g. bags" value={form.materialUnit} onChange={event => setForm({ ...form, materialUnit: event.currentTarget.value })}/></label>
        <SimilarMaterials
          name={form.materialName}
          unit={form.materialUnit}
          materials={materials}
          onUse={material => setForm({ ...form, materialId: String(material.id), materialName: '', materialUnit: '' })}
        />
      </div>}
      <div className="governance-fields">
        {positionType === 'Inventory' && <label><span>Unit cost (optional)</span><input type="number" min="0" step="0.01" value={form.unitCost} onChange={event => setForm({ ...form, unitCost: event.currentTarget.value })}/></label>}
        <label><span>As at</span><input required type="date" max={today} value={form.asOfDate} onChange={event => setForm({ ...form, asOfDate: event.currentTarget.value })}/></label>
      </div>
      <EvidenceReferenceField label="Count sheet or statement reference" value={form.evidenceReference} onChange={value => setForm({ ...form, evidenceReference: value })}/>
      <label><span>Notes (optional)</span><textarea rows={2} maxLength={1000} value={form.notes} onChange={event => setForm({ ...form, notes: event.currentTarget.value })}/></label>
      <button className="lav-button primary" disabled={busy}>Send for approval</button>
    </form>}
    {loading ? <Loading label="Loading opening positions…"/> : positions.length ? (
      <section className="position-register">
        {positions.map(item => {
          const inventory = item.positionType === 'Inventory'
          const pending = item.status === 'AwaitingApproval' || item.status === 'AwaitingVerification'
          const canDecide = pending && currentUser.role === (inventory ? 'Administrator' : 'CEO')
          const ownsRecord = item.submittedByName === currentUser.fullName
            && currentUser.role === (inventory ? 'Storekeeper' : 'Finance Officer')
          const showMaterialTable = item.inventoryLines.length > 1
          const showUnitCost = item.inventoryLines.some(line => line.unitCost !== null)
          const totalValue = inventory
            ? item.inventoryLines.reduce((sum, line) => sum + line.quantity * (line.unitCost ?? 0), 0)
            : item.cashLines.reduce((sum, line) => sum + line.amount, 0)
          const title = inventory
            ? showMaterialTable ? `${item.inventoryLines.length} materials` : item.inventoryLines[0]?.materialName ?? 'Opening stock'
            : item.cashLines.map(line => line.accountName).join(', ')

          return <article className="lav-panel" key={item.id}>
            <header>
              <div><span>{item.projectName} · {item.positionType}</span><h2>{title}</h2><small>{item.batchNumber}</small></div>
              <b className={`governance-status ${item.status.toLowerCase()}`}>
                {inventory && pending ? 'Waiting for Administrator' : statusText('OpeningPosition', item.status)}
              </b>
            </header>
            {showMaterialTable ? (
              <ScrollableTable className="opening-history-table opening-position-materials"
                label={`Materials in opening stock batch ${item.batchNumber}`}>
                <table>
                  <thead><tr><th scope="col">Material</th><th scope="col">Quantity</th>{showUnitCost && <th scope="col">Unit cost</th>}</tr></thead>
                  <tbody>
                    {item.inventoryLines.map(line => <tr key={line.materialId}>
                      <th scope="row">{line.materialName}</th>
                      <td>{number(line.quantity)} {line.unit}</td>
                      {showUnitCost && <td>{line.unitCost === null ? 'Not recorded' : money(line.unitCost)}</td>}
                    </tr>)}
                  </tbody>
                </table>
              </ScrollableTable>
            ) : <div className="position-lines">
              {item.inventoryLines.map(line => <div key={line.materialId}>
                <strong>{number(line.quantity)} {line.unit}</strong>
                <span>{line.unitCost === null ? 'No unit cost' : `${money(line.unitCost)} each`}</span>
              </div>)}
              {item.cashLines.map(line => <div key={line.accountName}><strong>{money(line.amount)}</strong><span>{line.accountName}</span></div>)}
            </div>}
            <dl>
              <div><dt>As at</dt><dd>{date(item.asOfDate)}</dd></div>
              <div><dt>Submitted by</dt><dd>{item.submittedByName}</dd></div>
              <div><dt>Verified by</dt><dd>{item.verifiedByName ?? (inventory ? 'Waiting' : 'Not required')}</dd></div>
              <div><dt>Value</dt><dd>{inventory && !totalValue ? 'Not valued' : money(totalValue)}</dd></div>
            </dl>
            <RecordEvidence sourceType="OpeningPositionBatch" sourceId={item.id} canUpload={ownsRecord}/>
            {item.notes && <p className="record-reference">{item.notes}</p>}
            {item.decisionNotes && <p className="record-reference">Decision: {item.decisionNotes}</p>}
            <footer>
              {canDecide ? <>
                <button className="lav-button secondary" onClick={() => setDecision({ item, approve: false })}>Reject</button>
                <button className="lav-button primary" onClick={() => setDecision({ item, approve: true })}>Approve</button>
              </> : <span>{item.decidedByName ? `Decided by ${item.decidedByName}` : inventory ? 'Waiting for the Administrator to approve' : 'Waiting for the CEO to decide'}</span>}
            </footer>
          </article>
        })}
      </section>
    ) : <Empty title="No opening position recorded"/>}
    {decision && <div className="governance-dialog-wrap"><button className="governance-dialog-backdrop" aria-label="Close decision" onClick={() => setDecision(null)}/><section className="lav-panel governance-dialog" role="dialog" aria-modal="true" aria-labelledby="opening-decision-title"><header><h2 id="opening-decision-title">{decision.approve ? 'Approve opening position' : 'Reject opening position'}</h2><button aria-label="Close" onClick={() => setDecision(null)}>×</button></header><p>{decision.item.projectName} · {decision.item.positionType}</p><label><span>Decision notes</span><textarea autoFocus required minLength={3} rows={3} value={decisionNotes} onChange={event => setDecisionNotes(event.currentTarget.value)}/></label><footer><button className="lav-button secondary" onClick={() => setDecision(null)}>Cancel</button><button className="lav-button primary" disabled={busy || decisionNotes.trim().length < 3} onClick={() => void saveDecision()}>Confirm</button></footer></section></div>}
  </div>
}

/**
 * Where the CEO settles a handover the Contractor reported as short. Returns and custody
 * close-outs are switched off for now, so this is all that remains of the custody page.
 */
export function HandoverDifferencesView({ currentUser }: { currentUser: CurrentUser }) {
  const [issues, setIssues] = useState<MaterialIssue[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [resolving, setResolving] = useState<MaterialIssue | null>(null)
  const [notes, setNotes] = useState('')
  const [evidenceReference, setEvidenceReference] = useState('')
  const [latestResolution, setLatestResolution] = useState<MaterialIssueDisputeResolution | null>(null)
  const canResolve = currentUser.role === 'CEO'

  useEffect(() => {
    const controller = new AbortController()
    everyPage<MaterialIssue>(page => inventoryApi.issues(controller.signal, { page, pageSize: 100 }))
      .then(items => { setIssues(items); setError(null) })
      .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(messageOf(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [refresh])

  async function resolve(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!resolving || busy) return
    setBusy(true); setError(null); setNotice(null)
    try {
      const resolution = await custodyControlsApi.resolveDispute(resolving.id, notes.trim(), evidenceReference.trim() || null)
      setLatestResolution(resolution)
      setNotice('Handover difference resolved.')
      setResolving(null)
      setRefresh(value => value + 1)
    } catch (cause) { setError(messageOf(cause)) }
    finally { setBusy(false) }
  }

  const disputed = issues.filter(item => item.status === 'Disputed')
  return <div className="lav-view governance-view ceo-readable">
    <header className="lav-page-head"><div><span className="lav-kicker">Material handovers</span><h1>Handover differences</h1></div><span className="lav-count-chip">{disputed.length} waiting</span></header>
    {error && !resolving && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}
    {latestResolution && <section className="lav-panel governance-evidence-result"><div><strong>{latestResolution.materialName}</strong><span>{number(latestResolution.returnedToStoreQuantity)} {latestResolution.unit} returned to store · resolved by {latestResolution.resolvedByName}</span></div><RecordEvidence sourceType="MaterialIssueDisputeResolution" sourceId={latestResolution.id} kind="Photo" canUpload={canResolve && latestResolution.resolvedByName === currentUser.fullName}/></section>}
    {loading ? <Loading label="Loading handovers…"/> : <section className="custody-close-register"><header><h2>Waiting for the CEO</h2><span>{disputed.length}</span></header>{disputed.length ? disputed.map(issue => { const difference = issue.quantityIssued - (issue.confirmedQuantity ?? issue.quantityIssued); return <article key={issue.id}><div><span>{issue.projectName}</span><strong>{issue.materialName}</strong><small>{issue.issuedToName} · {dateTime(issue.issuedAt)}</small></div><dl><div><dt>Issued</dt><dd>{number(issue.quantityIssued)}</dd></div><div><dt>Received</dt><dd>{number(issue.confirmedQuantity ?? 0)}</dd></div><div><dt>Difference</dt><dd>{number(difference)} {issue.materialUnit}</dd></div><div><dt>Contractor&apos;s note</dt><dd>{issue.confirmationNotes || 'None'}</dd></div></dl><div className="custody-close-action">{canResolve ? <button className="lav-button primary" onClick={() => { setResolving(issue); setNotes(''); setEvidenceReference(''); setError(null) }}>Resolve difference</button> : <span>Waiting for the CEO</span>}</div></article> }) : <Empty title="No handover differences" detail="When the Contractor receives less than was issued, it appears here for the CEO."/>}</section>}
    {resolving && <div className="governance-dialog-wrap"><button className="governance-dialog-backdrop" aria-label="Close form" onClick={() => setResolving(null)}/><form className="lav-panel governance-dialog" role="dialog" aria-modal="true" aria-labelledby="handover-difference-title" onSubmit={event => void resolve(event)}><header><h2 id="handover-difference-title">Resolve handover difference</h2><button type="button" aria-label="Close" onClick={() => setResolving(null)}>×</button></header>{error && <Notice tone="error">{error}</Notice>}<p className="record-reference">{resolving.materialName}: the missing {number(resolving.quantityIssued - (resolving.confirmedQuantity ?? resolving.quantityIssued))} {resolving.materialUnit} go back to store stock and the handover is confirmed.</p><label><span>Notes</span><textarea required minLength={3} rows={3} value={notes} onChange={event => setNotes(event.currentTarget.value)}/></label><EvidenceReferenceField label="Evidence reference" value={evidenceReference} onChange={setEvidenceReference}/><footer><button type="button" className="lav-button secondary" onClick={() => setResolving(null)}>Cancel</button><button className="lav-button primary" disabled={busy || notes.trim().length < 3}>{busy ? 'Saving…' : 'Confirm'}</button></footer></form></div>}
  </div>
}

type PeriodAction = { kind: 'submit' | 'decision' | 'correction-decision'; item: OperationalPeriod | ControlledCorrection; approve?: boolean }

export function PeriodClosingView({ currentUser }: { currentUser: CurrentUser }) {
  const now = new Date()
  const today = localInputDate(now)
  const monthStart = `${today.slice(0, 8)}01`
  const [periods, setPeriods] = useState<OperationalPeriod[]>([])
  const [corrections, setCorrections] = useState<ControlledCorrection[]>([])
  const [materials, setMaterials] = useState<Material[]>([])
  const [periodsLoading, setPeriodsLoading] = useState(true)
  const [correctionsLoading, setCorrectionsLoading] = useState(true)
  const [periodsLoadError, setPeriodsLoadError] = useState<string | null>(null)
  const [correctionsLoadError, setCorrectionsLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [form, setForm] = useState({ projectId: '', name: '', startDate: monthStart, endDate: today })
  const [action, setAction] = useState<PeriodAction | null>(null)
  const [actionNotes, setActionNotes] = useState('')
  const [correctionPeriodId, setCorrectionPeriodId] = useState<number | null>(null)
  const [correction, setCorrection] = useState({ materialId: '', accountName: '', delta: '', reason: '', evidenceReference: '' })
  const [createOpen, setCreateOpen] = useState(false)
  const scope: OperationalPeriodScope = currentUser.role === 'CEO' || currentUser.role === 'Storekeeper' ? 'Inventory' : 'Finance'
  const canCreatePeriod = currentUser.role === 'CEO' || currentUser.role === 'Finance Officer'
  const canCreateCorrection = currentUser.role === 'Storekeeper' || currentUser.role === 'Finance Officer'

  useEffect(() => {
    const controller = new AbortController()

    void accountingPeriodsApi.list(undefined, controller.signal)
      .then(periodResponse => { setPeriods(periodResponse); setPeriodsLoadError(null) })
      .catch(cause => {
        if (!(cause instanceof DOMException && cause.name === 'AbortError')) setPeriodsLoadError(messageOf(cause))
      })
      .finally(() => { if (!controller.signal.aborted) setPeriodsLoading(false) })

    void accountingPeriodsApi.corrections(undefined, controller.signal)
      .then(correctionResponse => { setCorrections(correctionResponse); setCorrectionsLoadError(null) })
      .catch(cause => {
        if (!(cause instanceof DOMException && cause.name === 'AbortError')) setCorrectionsLoadError(messageOf(cause))
      })
      .finally(() => { if (!controller.signal.aborted) setCorrectionsLoading(false) })

    if (currentUser.role === 'Storekeeper') {
      void everyPage<Material>(page => materialsApi.list({ page, pageSize: 100 }, controller.signal))
        .then(materialResponse => { setMaterials(materialResponse); setError(null) })
        .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(messageOf(cause)) })
    }
    return () => controller.abort()
  }, [currentUser.role, refresh])

  const actionBusy = useRef(false)
  async function run(work: () => Promise<unknown>, text: string) {
    // A second click while the first is still saving is ignored.
    if (actionBusy.current) return false
    actionBusy.current = true
    setBusy(true); setError(null); setNotice(null)
    try { await work(); setNotice(text); setRefresh(value => value + 1); return true }
    catch (cause) { setError(messageOf(cause)); return false }
    finally { actionBusy.current = false; setBusy(false) }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const saved = await run(() => accountingPeriodsApi.create({ projectId: Number(form.projectId), scope, name: form.name.trim(), startDate: form.startDate, endDate: form.endDate }), `${scope} period opened.`)
    if (saved) {
      setForm({ projectId: '', name: '', startDate: monthStart, endDate: today })
      setCreateOpen(false)
    }
  }

  async function act() {
    if (!action || actionNotes.trim().length < 3) return
    const selectedAction = action
    const saved = selectedAction.kind === 'submit'
      ? await run(() => accountingPeriodsApi.submitClose((selectedAction.item as OperationalPeriod).id, actionNotes.trim()), 'Period sent to the CEO.')
      : selectedAction.kind === 'decision'
        ? await run(() => accountingPeriodsApi.decide(selectedAction.item.id, Boolean(selectedAction.approve), actionNotes.trim()), selectedAction.approve ? 'Period closed.' : 'Period returned.')
        : await run(() => accountingPeriodsApi.decideCorrection(selectedAction.item.id, Boolean(selectedAction.approve), actionNotes.trim()), selectedAction.approve ? 'Correction approved.' : 'Correction rejected.')
    if (saved) { setAction(null); setActionNotes('') }
  }

  async function createCorrection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (correctionPeriodId === null) return
    const inventory = scope === 'Inventory'
    const saved = await run(() => accountingPeriodsApi.createCorrection({ operationalPeriodId: correctionPeriodId, correctionType: scope, materialId: inventory ? Number(correction.materialId) : null, cashAccountName: inventory ? null : correction.accountName.trim(), quantityDelta: inventory ? Number(correction.delta) : 0, amountDelta: inventory ? 0 : Number(correction.delta), reason: correction.reason.trim(), evidenceReference: correction.evidenceReference.trim() || null }), 'Correction sent to the CEO.')
    if (saved) { setCorrectionPeriodId(null); setCorrection({ materialId: '', accountName: '', delta: '', reason: '', evidenceReference: '' }) }
  }

  return <div className="lav-view governance-view ceo-readable">
    <header className="lav-page-head"><div><h1>Period closing and corrections</h1></div>{canCreatePeriod ? <button type="button" className="lav-button secondary" onClick={() => setCreateOpen(value => !value)}>{createOpen ? 'Close form' : 'Open period'}</button> : <span className="lav-count-chip">{periods.filter(item => item.status !== 'Closed').length} open</span>}</header>
    {error && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}
    {corrections.length > 0 && <details className="record-evidence-register"><summary>Correction evidence</summary><div>{corrections.map(item => <article key={item.id}><strong>{item.correctionNumber} · {item.materialName ?? item.cashAccountName}</strong><RecordEvidence sourceType="ControlledCorrection" sourceId={item.id} canUpload={item.submittedByName === currentUser.fullName && ((item.correctionType === 'Inventory' && currentUser.role === 'Storekeeper') || (item.correctionType === 'Finance' && currentUser.role === 'Finance Officer'))}/></article>)}</div></details>}
    {canCreatePeriod && createOpen && <form className="lav-panel governance-form compact" onSubmit={event => void create(event)}><h2>Open {scope.toLowerCase()} period</h2><div className="governance-fields three"><label><span>Project</span><select required value={form.projectId} onChange={event => setForm({ ...form, projectId: event.currentTarget.value })}><option value="">Choose project</option>{currentUser.projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><label><span>Period name</span><input required minLength={2} maxLength={100} value={form.name} onChange={event => setForm({ ...form, name: event.currentTarget.value })}/></label><label><span>Scope</span><input disabled value={scope}/></label><label><span>From</span><input required type="date" max={form.endDate} value={form.startDate} onChange={event => setForm({ ...form, startDate: event.currentTarget.value })}/></label><label><span>To</span><input required type="date" min={form.startDate} value={form.endDate} onChange={event => setForm({ ...form, endDate: event.currentTarget.value })}/></label></div><button className="lav-button primary" disabled={busy}>Open period</button></form>}
    {periodsLoadError && <Notice tone="error">Periods could not be loaded: {periodsLoadError}</Notice>}
    {periodsLoading ? <Loading label="Loading periods…"/> : periods.length ? <section className="period-register">{periods.map(period => { const periodCorrections = corrections.filter(item => item.operationalPeriodId === period.id); const ownsScope = (currentUser.role === 'CEO' && period.scope === 'Inventory') || (currentUser.role === 'Finance Officer' && period.scope === 'Finance'); return <article className="lav-panel" key={period.id}><header><div><span>{period.projectName} · {period.scope}</span><h2>{period.name}</h2><small>{date(period.startDate)} to {date(period.endDate)} · {period.periodNumber}</small></div><b className={`governance-status ${period.status.toLowerCase()}`}>{periodStatusText(period.status, period.scope)}</b></header><div className="period-facts"><span>Created by<strong>{period.createdByName}</strong></span><span>Latest event<strong>{period.latestEventType ? words(period.latestEventType) : 'Opened'}</strong></span><span>Corrections<strong>{correctionsLoading || correctionsLoadError ? 'Unavailable' : periodCorrections.length}</strong></span></div><footer>{ownsScope && (period.status === 'Open' || period.status === 'Returned') && <button className="lav-button primary" onClick={() => { setAction({ kind: 'submit', item: period }); setActionNotes('') }}>Submit close</button>}{currentUser.role === 'CEO' && period.status === 'AwaitingClose' && <><button className="lav-button secondary" onClick={() => { setAction({ kind: 'decision', item: period, approve: false }); setActionNotes('') }}>Return</button><button className="lav-button primary" onClick={() => { setAction({ kind: 'decision', item: period, approve: true }); setActionNotes('') }}>Close period</button></>}{canCreateCorrection && period.scope === scope && period.status === 'Closed' && <button className="lav-button secondary" onClick={() => setCorrectionPeriodId(period.id)}>Request correction</button>}</footer></article> })}</section> : periodsLoadError ? null : <Empty title="No period recorded"/>}
    <section className="position-register"><header className="section-register-title"><h2>Corrections</h2><span>{correctionsLoading || correctionsLoadError ? 'Unavailable' : corrections.length}</span></header>{correctionsLoadError && <Notice tone="error">Corrections could not be loaded: {correctionsLoadError}</Notice>}{correctionsLoading ? <Loading label="Loading corrections…"/> : corrections.map(item => <article className="lav-panel" key={item.id}><header><div><span>{item.projectName} · {item.periodName}</span><h2>{item.materialName ?? item.cashAccountName ?? item.correctionType}</h2><small>{item.correctionNumber}</small></div><b className={`governance-status ${item.status.toLowerCase()}`}>{statusText('ControlledCorrection', item.status)}</b></header><dl><div><dt>Change</dt><dd>{item.correctionType === 'Finance' ? money(item.amountDelta) : `${number(item.quantityDelta)} ${item.unit ?? ''}`}</dd></div><div><dt>Submitted by</dt><dd>{item.submittedByName}</dd></div><div><dt>Reason</dt><dd>{item.reason}</dd></div><div><dt>Decision</dt><dd>{item.decidedByName ?? 'Waiting'}</dd></div></dl>{currentUser.role === 'CEO' && item.status === 'AwaitingApproval' && <footer><button className="lav-button secondary" onClick={() => { setAction({ kind: 'correction-decision', item, approve: false }); setActionNotes('') }}>Reject</button><button className="lav-button primary" onClick={() => { setAction({ kind: 'correction-decision', item, approve: true }); setActionNotes('') }}>Approve</button></footer>}</article>)}</section>
    {action && <div className="governance-dialog-wrap"><button className="governance-dialog-backdrop" aria-label="Close action" onClick={() => setAction(null)}/><section className="lav-panel governance-dialog" role="dialog" aria-modal="true" aria-labelledby="period-action-title"><header><h2 id="period-action-title">{action.kind === 'submit' ? 'Submit period close' : action.kind === 'correction-decision' ? `${action.approve ? 'Approve' : 'Reject'} correction` : `${action.approve ? 'Close' : 'Return'} period`}</h2><button aria-label="Close" onClick={() => setAction(null)}>×</button></header><label><span>Notes</span><textarea autoFocus required minLength={3} rows={3} value={actionNotes} onChange={event => setActionNotes(event.currentTarget.value)}/></label><footer><button className="lav-button secondary" onClick={() => setAction(null)}>Cancel</button><button className="lav-button primary" disabled={busy || actionNotes.trim().length < 3} onClick={() => void act()}>Confirm</button></footer></section></div>}
    {correctionPeriodId !== null && <div className="governance-dialog-wrap"><button className="governance-dialog-backdrop" aria-label="Close correction form" onClick={() => setCorrectionPeriodId(null)}/><form className="lav-panel governance-dialog" role="dialog" aria-modal="true" aria-labelledby="correction-title" onSubmit={event => void createCorrection(event)}><header><h2 id="correction-title">Request {scope.toLowerCase()} correction</h2><button type="button" aria-label="Close" onClick={() => setCorrectionPeriodId(null)}>×</button></header>{scope === 'Inventory' ? <label><span>Material</span><select required value={correction.materialId} onChange={event => setCorrection({ ...correction, materialId: event.currentTarget.value })}><option value="">Choose material</option>{materials.map(material => <option key={material.id} value={material.id}>{material.name} ({material.unit})</option>)}</select></label> : <label><span>Cash account name</span><input required minLength={2} maxLength={100} value={correction.accountName} onChange={event => setCorrection({ ...correction, accountName: event.currentTarget.value })}/></label>}<label><span>{scope === 'Inventory' ? 'Quantity change' : 'Amount change'}</span><input required type="number" step={scope === 'Inventory' ? '0.001' : '0.01'} value={correction.delta} onChange={event => setCorrection({ ...correction, delta: event.currentTarget.value })}/></label><label><span>Reason</span><textarea required minLength={3} rows={3} value={correction.reason} onChange={event => setCorrection({ ...correction, reason: event.currentTarget.value })}/></label><EvidenceReferenceField label="Evidence reference" value={correction.evidenceReference} onChange={value => setCorrection({ ...correction, evidenceReference: value })}/><footer><button type="button" className="lav-button secondary" onClick={() => setCorrectionPeriodId(null)}>Cancel</button><button className="lav-button primary" disabled={busy}>Submit</button></footer></form></div>}
  </div>
}
