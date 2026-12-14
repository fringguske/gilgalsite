import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { formatNumber } from '@/ConstructionMS.Application/Common/Money'
import { MpesaChannels, mpesaChannelLabels, mpesaCharge, mpesaPaidToText } from '@/ConstructionMS.Application/Finance/MpesaCharges'
import { tonnesText, tripsText } from '@/ConstructionMS.Application/Materials/Trips'
import { todayInKenya, type HistoryPaidRecord, type HistoryPaidRecordFilters } from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import {
  ApiError,
  type CashAccount,
  type CashBook,
  cashAccountsApi,
  custodyControlsApi,
  financeApi,
  inventoryApi,
  materialHistoryApi,
  materialsApi,
  pettyCashApi,
  projectsApi,
  purchaseOrdersApi,
  requisitionsApi,
  type ControlEvent,
  type CurrentUser,
  type GoodsReceipt,
  type Material,
  type MaterialIssue,
  type MaterialReturn,
  type PaginatedResult,
  type MpesaChannel,
  type Payment,
  type PaymentAuthorization,
  type PettyCashRequest,
  type Project,
  type ProjectSummary,
  type PurchaseOrder,
  type Requisition,
  type StockBalance,
  type StockCount,
  type StockLedgerEntry,
  type StockTransfer,
  type SupplierInvoice,
  type TechnicalAcceptanceOutcome,
  type TechnicalAcceptanceWorkItem,
} from './api'
import './live-api.css'
import './live-operations.css'
import { AvailableProjectMaterials } from './AvailableProjectMaterials'
import { CeoMaterialsInventory } from './CeoMaterialsInventory'
import { HistoryStockSummary } from './HistoryStockSummary'
import { PaperworkLink } from './PurchasePaperworkView'
import { BudgetsFunding } from './BudgetsFunding'
import { ScrollableTable } from './ScrollableTable'
import { statusText } from './statusLabels'
import { hasCashDifference, needsReorder, openProjectIds } from './executiveExceptions'
import './flat-records.css'
import { FlatMeta } from './FlatRecord'
import './quick-approvals.css'

function messageOf(error: unknown) {
  return error instanceof ApiError || error instanceof Error ? error.message : 'The action could not be completed.'
}

function money(value: number) {
  return new Intl.NumberFormat('en-KE', { style: 'currency', currency: 'KES', maximumFractionDigits: 0 }).format(value)
}

function when(value: string | null) {
  return value ? new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value)) : 'Not recorded'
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

function committedReceiptQuantity(order: PurchaseOrder, receipts: GoodsReceipt[]) {
  const requiresEngineer = order.lines[0]?.requiresTechnicalAcceptance ?? false
  return receipts
    .filter(receipt => receipt.purchaseOrderId === order.id)
    .filter(receipt => !requiresEngineer || receipt.technicalAcceptanceStatus !== 'Rejected')
    .reduce((total, receipt) => total + receipt.acceptedQuantity, 0)
}

function invoiceEligibleQuantity(order: PurchaseOrder, receipts: GoodsReceipt[]) {
  return receipts
    .filter(receipt => receipt.purchaseOrderId === order.id)
    .filter(receipt => receipt.technicalAcceptanceStatus !== 'Rejected')
    .reduce((total, receipt) => total + receipt.acceptedQuantity, 0)
}

function Notice({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'error' | 'success' }) {
  return <div className={`lav-notice ${tone}`}>{children}</div>
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="ops-empty"><strong>Nothing waiting</strong><span>{children}</span></div>
}

function Loading({ children }: { children: ReactNode }) {
  return <div className="lav-loading" role="status" aria-live="polite"><span className="loading-spinner" aria-hidden="true"/><p>{children}</p></div>
}

export function LiveInventoryView({ currentUser }: { currentUser: CurrentUser }) {
  const [searchParams] = useSearchParams()
  if (currentUser.role === 'CEO' && searchParams.get('view') === 'shortages') return <StockShortages/>
  return <InventoryRecords currentUser={currentUser}/>
}

function StockShortages() {
  const [balances, setBalances] = useState<StockBalance[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void Promise.all([
      everyPage<Project>(page => projectsApi.list({ page, pageSize: 100 }, controller.signal)),
      everyPage<StockBalance>(page => inventoryApi.balances(controller.signal, { page, pageSize: 100 })),
    ]).then(([projects, stock]) => {
      if (controller.signal.aborted) return
      const openProjects = openProjectIds(projects)
      setBalances(stock.filter(item => openProjects.has(item.projectId) && needsReorder(item)))
    }).catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause)) })
    return () => controller.abort()
  }, [refresh])

  return <div className="lav-view ops-view">
    <header className="lav-page-head"><h1>Low or empty stock</h1><Link to="/inventory">All materials</Link></header>
    {error ? <Notice tone="error">{error} <button type="button" onClick={() => { setError(null); setRefresh(value => value + 1) }}>Retry</button></Notice>
      : balances === null ? <Loading>Loading stock balances…</Loading>
        : balances.length ? <StockCards balances={balances}/>
          : <p>No active or on-hold project stock is at or below its reorder level.</p>}
  </div>
}

function InventoryRecords({ currentUser }: { currentUser: CurrentUser }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [balances, setBalances] = useState<StockBalance[]>([])
  const [ledger, setLedger] = useState<StockLedgerEntry[]>([])
  const [issues, setIssues] = useState<MaterialIssue[]>([])
  const [transfers, setTransfers] = useState<StockTransfer[]>([])
  const [counts, setCounts] = useState<StockCount[]>([])
  const [orders, setOrders] = useState<PurchaseOrder[]>([])
  const [requisitions, setRequisitions] = useState<Requisition[]>([])
  const [materials, setMaterials] = useState<Material[]>([])
  const [receipts, setReceipts] = useState<GoodsReceipt[]>([])
  const [returns, setReturns] = useState<MaterialReturn[]>([])
  const [projectSummaries, setProjectSummaries] = useState<ProjectSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const role = currentUser.role
  const sectionedRole = role === 'Storekeeper' || role === 'Auditor'
  const requestedSection = searchParams.get('section')
  const countId = Number(searchParams.get('countId')) || null
  const receiptId = Number(searchParams.get('receiptId')) || null
  const countsToReview = countId === null ? counts : counts.filter(count => count.id === countId)
  const focusedReceipt = receiptId === null ? null : receipts.find(receipt => receipt.id === receiptId)
  const inventorySection = role === 'Auditor'
    ? requestedSection === 'movements' || requestedSection === 'evidence' ? requestedSection : 'stock'
    : requestedSection === 'stock' || requestedSection === 'movements' ? requestedSection : 'work'
  // Current stock can be narrowed to one building; the choice is kept in the address (?projectId=).
  const stockProjectId = Number(searchParams.get('projectId')) || null

  useEffect(() => {
    const controller = new AbortController()

    if (role === 'Foreman') {
      void everyPage<MaterialIssue>(page => inventoryApi.issues(controller.signal, { page, pageSize: 100 }))
        .then(items => { setIssues(items); setBalances([]); setLedger([]); setTransfers([]); setCounts([]); setReceipts([]); setReturns([]); setReady(true); setError(null) })
        .catch(error => { if (!(error instanceof DOMException && error.name === 'AbortError')) setError(messageOf(error)) })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
      return () => controller.abort()
    }

    if (role === 'Finance Officer') {
      void everyPage<GoodsReceipt>(page => inventoryApi.receipts(controller.signal, { page, pageSize: 100 }))
        .then(items => { setReceipts(items); setBalances([]); setLedger([]); setIssues([]); setTransfers([]); setCounts([]); setReturns([]); setReady(true); setError(null) })
        .catch(error => { if (!(error instanceof DOMException && error.name === 'AbortError')) setError(messageOf(error)) })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
      return () => controller.abort()
    }

    const tasks: Promise<void>[] = [
      everyPage<StockBalance>(page => inventoryApi.balances(controller.signal, { page, pageSize: 100 })).then(setBalances),
      everyPage<MaterialIssue>(page => inventoryApi.issues(controller.signal, { page, pageSize: 100 })).then(setIssues),
    ]
    if (['Storekeeper', 'Contractor', 'CEO', 'Auditor'].includes(role)) {
      tasks.push(everyPage<StockTransfer>(page => inventoryApi.transfers(controller.signal, { page, pageSize: 100 })).then(setTransfers))
    }
    if (['Storekeeper', 'CEO', 'Auditor'].includes(role)) {
      tasks.push(everyPage<StockCount>(page => inventoryApi.counts(controller.signal, { page, pageSize: 100 })).then(setCounts))
    }
    if (['Storekeeper', 'Finance Officer', 'CEO', 'Auditor'].includes(role)) {
      tasks.push(everyPage<StockLedgerEntry>(page => inventoryApi.ledger(controller.signal, { page, pageSize: 100 })).then(setLedger))
    }
    if (['Storekeeper', 'Finance Officer', 'CEO', 'Auditor'].includes(role)) {
      tasks.push(everyPage<GoodsReceipt>(page => inventoryApi.receipts(controller.signal, { page, pageSize: 100 })).then(setReceipts))
    }
    if (role === 'CEO') {
      tasks.push(custodyControlsApi.returns(undefined, controller.signal).then(setReturns))
    }
    if (role === 'Storekeeper') {
      tasks.push(everyPage<PurchaseOrder>(page => purchaseOrdersApi.list({ page, pageSize: 100, status: 'Issued' }, controller.signal)).then(setOrders))
      tasks.push(everyPage<Requisition>(page => requisitionsApi.list({ page, pageSize: 100, status: 'Approved' }, controller.signal)).then(setRequisitions))
      tasks.push(everyPage<Material>(page => materialsApi.list({ page, pageSize: 100 }, controller.signal)).then(setMaterials))
      tasks.push(Promise.allSettled(currentUser.projects.map(project => projectsApi.getSummary(project.id, controller.signal))).then(results => {
        const loaded = results.filter((result): result is PromiseFulfilledResult<ProjectSummary> => result.status === 'fulfilled').map(result => result.value)
        setProjectSummaries(loaded)
        const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
        if (failed) throw failed.reason
      }))
    }
    if (role === 'Contractor') tasks.push(everyPage<Material>(page => materialsApi.list({ page, pageSize: 100 }, controller.signal)).then(setMaterials))

    Promise.allSettled(tasks).then(results => {
      if (controller.signal.aborted) return
      if (results[0]?.status === 'fulfilled' && results[1]?.status === 'fulfilled') setReady(true)
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected' && !(result.reason instanceof DOMException && result.reason.name === 'AbortError'))
      setError(failed ? messageOf(failed.reason) : null)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [currentUser.projects, refresh, role])

  const changed = (text: string) => { setNotice(text); setRefresh(value => value + 1) }

  if (loading) return <Loading>Loading stock records…</Loading>
  if (!ready) return <div className="lav-view ops-view">{error && <Notice tone="error">{error}</Notice>}</div>
  if (receiptId !== null && ['Storekeeper', 'Finance Officer', 'CEO', 'Auditor'].includes(role)) {
    return <div className="lav-view ops-view">
      <header className="lav-page-head"><h1>Delivery record</h1><button className="ops-text-action" type="button" onClick={() => setSearchParams({}, { replace: true })}>Show inventory</button></header>
      {focusedReceipt ? <InventoryEvidenceRegister currentUser={currentUser} receipts={[focusedReceipt]} issues={[]} expanded/>
        : <Empty>{error ?? 'This delivery is unavailable.'}</Empty>}
    </div>
  }
  const pageHeading = role === 'Contractor' ? 'Materials'
    : role === 'Foreman' ? currentUser.canSwitchRoles ? 'Material handovers' : 'Materials with me'
    : role === 'Storekeeper'
      ? inventorySection === 'stock' ? 'Current stock' : inventorySection === 'movements' ? 'Store movements' : 'Store operations'
      : role === 'Finance Officer'
          ? 'Delivery records'
          : role === 'Auditor'
            ? inventorySection === 'stock' ? 'Current stock' : inventorySection === 'movements' ? 'Material movements' : 'Deliveries and usage'
            : null
  return <div className="lav-view ops-view">
    {pageHeading && <header className="lav-page-head"><div><h1>{pageHeading}</h1></div></header>}
    {error && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}
    {role === 'Auditor' && <nav className="ops-action-nav auditor-inventory-nav" aria-label="Auditor material record sections">
      <button type="button" className={inventorySection === 'stock' ? 'active' : ''} aria-current={inventorySection === 'stock' ? 'page' : undefined} onClick={() => setSearchParams({}, { replace: true })}>Current stock</button>
      <button type="button" className={inventorySection === 'movements' ? 'active' : ''} aria-current={inventorySection === 'movements' ? 'page' : undefined} onClick={() => setSearchParams({ section: 'movements' }, { replace: true })}>Movements</button>
      <button type="button" className={inventorySection === 'evidence' ? 'active' : ''} aria-current={inventorySection === 'evidence' ? 'page' : undefined} onClick={() => setSearchParams({ section: 'evidence' }, { replace: true })}>Deliveries &amp; usage</button>
    </nav>}
    {role === 'Storekeeper' && inventorySection === 'work' && <StorekeeperActions key={searchParams.get('orderId') ?? ''} currentUser={currentUser} projectSummaries={projectSummaries} orders={orders} receipts={receipts} requisitions={requisitions} balances={balances} ledger={ledger} materials={materials} issues={issues} transfers={transfers} counts={counts} onChanged={changed}/>}
    {role === 'Contractor' && <AvailableProjectMaterials projects={currentUser.projects} balances={balances}/>}
    {role === 'Contractor' && <SupervisorInventoryActions currentUser={currentUser} balances={balances} materials={materials} transfers={transfers} counts={counts} onChanged={changed} showCounts={false}/>}
    {role === 'CEO' && countId !== null && <button type="button" className="ops-text-action" onClick={() => setSearchParams({}, { replace: true })}>Show all stock counts</button>}
    {role === 'CEO' && (countId !== null || counts.some(count => count.status === 'AwaitingReview')) && <SupervisorInventoryActions currentUser={currentUser} balances={balances} materials={materials} transfers={transfers} counts={countsToReview} onChanged={changed} showTransfer={false}/>}
    {(role === 'Foreman' || role === 'Contractor') && <ForemanIssueActions currentUser={currentUser} issues={issues} onChanged={changed}/>}
    {role !== 'CEO' && (role === 'Auditor' ? inventorySection === 'evidence' : !sectionedRole || inventorySection === 'movements') && <InventoryEvidenceRegister currentUser={currentUser} receipts={receipts} issues={issues}/>}
    {role === 'Finance Officer' && !error && receipts.length === 0 && <section className="lav-panel ops-panel"><Empty>No received delivery recorded.</Empty></section>}
    {role === 'CEO'
      ? <CeoMaterialsInventory key={searchParams.get('projectId') ?? 'portfolio'} currentUser={currentUser} balances={balances} ledger={ledger} issues={issues} transfers={transfers} counts={counts} receipts={receipts} returns={returns} onChanged={changed}/>
      : <>
        {sectionedRole && inventorySection === 'stock' && <StockProjectFilter
          projects={stockProjects(currentUser.projects, balances)}
          value={stockProjectId}
          onChange={projectId => {
            const next = new URLSearchParams(searchParams)
            if (projectId === null) next.delete('projectId')
            else next.set('projectId', String(projectId))
            setSearchParams(next, { replace: true })
          }}
        />}
        {!['Foreman', 'Contractor', 'Finance Officer'].includes(role) && (!sectionedRole || inventorySection === 'stock') && <StockCards
          balances={sectionedRole && stockProjectId !== null ? balances.filter(item => item.projectId === stockProjectId) : balances}
          buildingName={sectionedRole && stockProjectId !== null ? stockProjects(currentUser.projects, balances).find(project => project.id === stockProjectId)?.name ?? null : null}
        />}
        {['Storekeeper', 'Auditor'].includes(role) && (!sectionedRole || inventorySection === 'stock') && <HistoryStockSummary currentUser={currentUser} projectId={sectionedRole ? stockProjectId : null}/>}
        {!['Foreman', 'Contractor', 'Finance Officer'].includes(role) && (!sectionedRole || inventorySection === 'movements') && <section className="lav-panel ops-panel">
          {ledger.length ? <div className="ops-table"><div className="ops-row head"><span>Material</span><span>Movement</span><span>Quantity</span><span>Balance</span><span>Recorded by</span></div>{ledger.slice(0, 12).map(item => <div className="ops-row movement" key={item.id}><span data-label="Material"><b>{item.materialName}</b><small>{item.projectName}</small></span><span data-label="Movement">{item.issueDate ? <>Issued to {item.issuedTo}<small>Issue date {item.issueDate}</small></> : item.movementType === 'TechnicalAcceptance' ? 'Engineer accepted' : item.movementType}</span><span data-label="Quantity" className={item.quantityDelta < 0 ? 'negative' : 'positive'}>{item.quantityDelta > 0 ? '+' : ''}{item.quantityDelta} {item.unit}</span><span data-label="Balance">{item.balanceAfter} {item.unit}</span><span data-label="Recorded by"><b>{item.actorName}</b><small>{when(item.occurredAt)}</small></span></div>)}</div> : <Empty>No receipts, issues, transfers or count adjustments yet.</Empty>}
        </section>}
        {sectionedRole && inventorySection === 'movements' && <MovementSummary issues={issues} transfers={transfers} counts={counts}/>}
      </>}
  </div>
}

function InventoryEvidenceRegister({ currentUser, receipts, issues, expanded = false }: { currentUser: CurrentUser; receipts: GoodsReceipt[]; issues: MaterialIssue[]; expanded?: boolean }) {
  const usageRecords = currentUser.role === 'Finance Officer' ? [] : issues.flatMap(issue => issue.usage.map(usage => ({ issue, usage })))
  if (!receipts.length && !usageRecords.length) return null
  return <details className="record-evidence-register lav-panel" open={expanded || currentUser.role === 'Finance Officer'}>
    <summary>{currentUser.role === 'Finance Officer' ? 'Received deliveries' : 'Deliveries and usage'} <span>{receipts.length + usageRecords.length} records</span></summary>
    <div className="record-evidence-list">
      {receipts.map(receipt => <article key={`receipt-${receipt.id}`}>
        <div><strong>{receipt.materialName} · {receipt.receiptNumber}</strong><small>{receipt.projectName} · received {when(receipt.receivedAt)} by {receipt.receivedByName}</small>
          {receipt.acceptedTonnes !== null && <small>{tripsText(receipt.acceptedQuantity)} accepted · {tonnesText(receipt.acceptedTonnes)} on the delivery notes</small>}
          {expanded && receipt.acceptedTonnes === null && <small>{receipt.acceptedQuantity} {receipt.materialUnit} accepted · {receipt.supplierName}</small>}
          <PaperworkLink requisitionId={receipt.requisitionId} kind="delivery" id={receipt.id}/>
        </div>
      </article>)}
      {usageRecords.map(({ issue, usage }) => <article key={`usage-${usage.id}`}>
        <div><strong>{usage.usageType}: {usage.quantity} {issue.materialUnit} of {issue.materialName}</strong><small>{issue.projectName} · recorded {when(usage.recordedAt)} by {usage.recordedByName}</small></div>
      </article>)}
    </div>
  </details>
}

export function LiveTechnicalAcceptanceView({ currentUser }: { currentUser: CurrentUser }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const receiptId = Number(searchParams.get('receiptId')) || null
  const [items, setItems] = useState<TechnicalAcceptanceWorkItem[]>([])
  const [activeList, setActiveList] = useState<'pending' | 'reviewed'>('pending')
  const [selectedReceiptId, setSelectedReceiptId] = useState<number | null>(null)
  const [form, setForm] = useState<{ outcome: '' | TechnicalAcceptanceOutcome; notes: string; evidenceReference: string }>({ outcome: '', notes: '', evidenceReference: '' })
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    everyPage<TechnicalAcceptanceWorkItem>(page => inventoryApi.technicalAcceptances({ page, pageSize: 100 }, controller.signal))
      .then(result => {
        setItems(result)
        setError(null)
      })
      .catch(error => { if (!(error instanceof DOMException && error.name === 'AbortError')) setError(messageOf(error)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [refresh])

  useEffect(() => {
    if (selectedReceiptId === null) return
    const previousOverflow = document.body.style.overflow
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape' && !busy) setSelectedReceiptId(null) }
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [busy, selectedReceiptId])

  const pending = items.filter(item => item.requiresTechnicalAcceptance && !item.outcome)
  const reviewed = items.filter(item => item.requiresTechnicalAcceptance && item.outcome)
  const visible = receiptId !== null ? items.filter(item => item.goodsReceiptId === receiptId && item.requiresTechnicalAcceptance)
    : activeList === 'pending' ? pending : reviewed
  const selected = items.find(item => item.goodsReceiptId === selectedReceiptId)
  const openReview = (item: TechnicalAcceptanceWorkItem) => {
    setSelectedReceiptId(item.goodsReceiptId)
    setForm({ outcome: '', notes: '', evidenceReference: '' })
    setReviewError(null)
  }
  const closeReview = () => { if (!busy) setSelectedReceiptId(null) }
  const submitReview = async () => {
    const outcome = form.outcome
    if (!selected || !outcome || form.notes.trim().length < 3) return
    setBusy(true)
    setReviewError(null)
    try {
      await inventoryApi.recordTechnicalAcceptance(selected.goodsReceiptId, {
        outcome,
        notes: form.notes.trim(),
        evidenceReference: form.evidenceReference.trim() || null,
      })
      setNotice(`${selected.materialName} marked ${outcome.toLowerCase()}.`)
      setSelectedReceiptId(null)
      setRefresh(value => value + 1)
    } catch (error) {
      setReviewError(messageOf(error))
    } finally {
      setBusy(false)
    }
  }

  if (currentUser.role !== 'Engineer') return <Notice tone="error">Only an Engineer can record technical acceptance.</Notice>
  if (loading) return <Loading>Loading delivery checks…</Loading>
  return <div className="lav-view ops-view technical-acceptance-view">
    {error && <Notice tone="error">{error} <button type="button" onClick={() => { setError(null); setLoading(true); setRefresh(value => value + 1) }}>Try again</button></Notice>}
    {notice && <Notice tone="success">{notice}</Notice>}
    {!error && <section className="lav-panel technical-acceptance-panel">
      <header className="technical-acceptance-toolbar">
        <div>
          <h2>Received materials</h2>
          <span>{pending.length} waiting · legacy deliveries only</span>
        </div>
        {receiptId !== null ? <button type="button" className="ops-text-action" onClick={() => setSearchParams({}, { replace: true })}>Show all delivery checks</button>
        : <nav aria-label="Delivery check status">
          <button type="button" className={activeList === 'pending' ? 'active' : ''} aria-current={activeList === 'pending' ? 'page' : undefined} onClick={() => setActiveList('pending')}>Waiting <b>{pending.length}</b></button>
          <button type="button" className={activeList === 'reviewed' ? 'active' : ''} aria-current={activeList === 'reviewed' ? 'page' : undefined} onClick={() => setActiveList('reviewed')}>Reviewed <b>{reviewed.length}</b></button>
        </nav>}
      </header>
      {visible.length ? <div className="technical-delivery-list">{visible.map(item => <article key={item.goodsReceiptId}>
        <header>
          <div><span>{item.projectName}</span><h2>{item.materialName}</h2></div>
          <b className={`technical-decision ${item.outcome ? item.outcome.toLowerCase() : 'pending'}`}>{item.outcome ?? 'Waiting'}</b>
        </header>
        <div className="technical-delivery-facts">
          <span><small>Received for inspection</small><strong>{item.acceptedQuantity.toLocaleString()} {item.materialUnit}</strong></span>
          <span><small>Supplier</small><strong>{item.supplierName}</strong></span>
          <span><small>Received by</small><strong>{item.receivedByName}</strong><em>{when(item.receivedAt)}</em></span>
          <span><small>Condition</small><strong>{item.condition}</strong><em>Delivery note {item.deliveryNoteReference}</em></span>
        </div>
        <PaperworkLink requisitionId={item.requisitionId} kind="delivery" id={item.goodsReceiptId}/>
        {item.outcome
          ? <footer><div className="technical-review-result"><span>Reviewed by <b>{item.reviewedByName}</b>{item.reviewedAt ? ` · ${when(item.reviewedAt)}` : ''}</span>{item.notes && <p>{item.notes}</p>}</div>{item.outcome === 'Rejected' && <button type="button" className="lav-button secondary" onClick={() => openReview(item)}>Review again</button>}</footer>
          : <footer><span>Confirm the material and specification.</span><button type="button" className="lav-button primary" onClick={() => openReview(item)}>Review delivery</button></footer>}
      </article>)}</div> : <Empty>{activeList === 'pending' ? 'No delivery needs an Engineer decision.' : 'No delivery has been reviewed.'}</Empty>}
    </section>}
    {selected && <div className="ops-modal-wrap" role="presentation">
      <button type="button" className="ops-modal-backdrop" aria-label="Close technical acceptance" onClick={closeReview}/>
      <form className="lav-panel ops-form ops-modal technical-acceptance-modal" role="dialog" aria-modal="true" aria-labelledby="technical-acceptance-title" onSubmit={event => { event.preventDefault(); void submitReview() }}>
        <header><div><span className="lav-kicker">{selected.projectName}</span><h2 id="technical-acceptance-title">{selected.materialName}</h2><p>{selected.acceptedQuantity.toLocaleString()} {selected.materialUnit} from {selected.supplierName}</p></div><button type="button" className="ops-modal-close" aria-label="Close" disabled={busy} onClick={closeReview}>×</button></header>
        {reviewError && <Notice tone="error">{reviewError}</Notice>}
        <div className="technical-receipt-summary"><span>Received by <b>{selected.receivedByName}</b></span><span>{selected.acceptedQuantity.toLocaleString()} of {selected.deliveredQuantity.toLocaleString()} {selected.materialUnit} awaiting decision · {selected.condition}</span><span>{when(selected.receivedAt)}</span></div>
        <fieldset className="technical-outcome-options">
          <legend>Decision</legend>
          <label className={form.outcome === 'Accepted' ? 'selected accepted' : ''}><input type="radio" name="technical-outcome" value="Accepted" checked={form.outcome === 'Accepted'} onChange={() => setForm({ ...form, outcome: 'Accepted' })}/><span>Accept</span></label>
          <label className={form.outcome === 'Rejected' ? 'selected rejected' : ''}><input type="radio" name="technical-outcome" value="Rejected" checked={form.outcome === 'Rejected'} onChange={() => setForm({ ...form, outcome: 'Rejected' })}/><span>Reject</span></label>
        </fieldset>
        <label><span>Engineer finding</span><textarea autoFocus required minLength={3} maxLength={1000} rows={4} value={form.notes} onChange={event => setForm({ ...form, notes: event.target.value })}/></label>
        <label><span>Evidence reference (optional)</span><input maxLength={500} value={form.evidenceReference} onChange={event => setForm({ ...form, evidenceReference: event.target.value })}/></label>
        <div className="ops-buttons"><button type="button" className="lav-button secondary" disabled={busy} onClick={closeReview}>Cancel</button><button type="submit" className="lav-button primary" disabled={busy || !form.outcome || form.notes.trim().length < 3}>{busy ? 'Saving…' : 'Submit decision'}</button></div>
      </form>
    </div>}
  </div>
}

/** The buildings Current stock can be narrowed to: the person's projects, plus any building that holds stock. */
function stockProjects(projects: CurrentUser['projects'], balances: StockBalance[]) {
  const byId = new Map(projects.map(project => [project.id, project.name]))
  for (const item of balances) if (!byId.has(item.projectId)) byId.set(item.projectId, item.projectName)
  return [...byId].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
}

function StockProjectFilter({ projects, value, onChange }: { projects: { id: number; name: string }[]; value: number | null; onChange: (projectId: number | null) => void }) {
  if (projects.length < 2) return null
  return <div className="ops-stock-filter" role="group" aria-label="Filter current stock">
    <label className="lav-field">Building
      <select value={value ?? ''} onChange={event => onChange(Number(event.currentTarget.value) || null)}>
        <option value="">All buildings</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
    </label>
  </div>
}

function StockCards({ balances, buildingName = null }: { balances: StockBalance[]; buildingName?: string | null }) {
  const groups = useMemo(() => [...balances].sort((a, b) => a.projectName.localeCompare(b.projectName) || a.materialName.localeCompare(b.materialName)), [balances])
  return <section className="lav-panel ops-panel"><header className="lav-panel-head"><div><span className="lav-kicker">IN STORE NOW</span><h2>Current balances</h2></div><strong>{groups.length} stocked {groups.length === 1 ? 'item' : 'items'}</strong></header>
    {groups.length ? <div className="ops-stock-grid">{groups.map(item => <article className={item.quantityOnHand <= item.reorderLevel ? 'low' : ''} key={item.id}><span>{item.projectName}</span><h3>{item.materialName}</h3><strong>{item.quantityOnHand.toLocaleString()} <small>{item.unit}</small></strong><p>{item.quantityOnHand <= item.reorderLevel ? `At or below reorder level (${item.reorderLevel})` : item.category}</p></article>)}</div> : <Empty>{buildingName ? `No stock recorded for ${buildingName} yet.` : 'Stock appears after a Storekeeper records the first GRN.'}</Empty>}
  </section>
}

function StorekeeperActions({ currentUser, projectSummaries, orders, receipts, requisitions, balances, ledger, materials, issues, transfers, counts, onChanged }: { currentUser: CurrentUser; projectSummaries: ProjectSummary[]; orders: PurchaseOrder[]; receipts: GoodsReceipt[]; requisitions: Requisition[]; balances: StockBalance[]; ledger: StockLedgerEntry[]; materials: Material[]; issues: MaterialIssue[]; transfers: StockTransfer[]; counts: StockCount[]; onChanged: (text: string) => void }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedAction = searchParams.get('action')
  const activeAction: 'restock' | 'receive' | 'issue' | 'count' | 'transfers' = requestedAction === 'receive' || requestedAction === 'restock' || requestedAction === 'count' || requestedAction === 'transfers' ? requestedAction : 'issue'
  const [receiving, setReceiving] = useState(() => {
    const order = orders.find(item => item.id === Number(searchParams.get('orderId')))
    const remaining = order ? (order.lines[0]?.quantity ?? 0) - committedReceiptQuantity(order, receipts) : 0
    return { purchaseOrderId: order && remaining > 0 ? String(order.id) : '', delivered: '', accepted: '', evidence: '', tonnes: '' }
  })
  const [issuing, setIssuing] = useState({ requisitionId: '', quantity: '', notes: '' })
  const [count, setCount] = useState({ projectId: '', materialId: '', quantity: '', notes: '' })
  const [replenishment, setReplenishment] = useState({ projectId: '', costCodeId: '', materialId: '', quantity: '', neededByDate: '', notes: '' })
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [receiptTransferId, setReceiptTransferId] = useState<number | null>(null)
  const [transferReceipt, setTransferReceipt] = useState({ quantity: '', notes: '' })
  const pendingIssueReqs = requisitions.filter(requisition => requisition.requestType === 'SiteUse' && !issues.some(issue => issue.requisitionId === requisition.id))
  const availableReqs = pendingIssueReqs.filter(requisition => {
    const balance = balances.find(item => item.projectId === requisition.projectId && item.materialId === requisition.materialId)
    return (balance?.quantityOnHand ?? 0) >= requisition.quantity
  })
  const waitingForStock = pendingIssueReqs.length - availableReqs.length
  const selectedReq = requisitions.find(item => item.id === Number(issuing.requisitionId))
  const selectedOrder = orders.find(item => item.id === Number(receiving.purchaseOrderId))
  const selectedOrderLine = selectedOrder?.lines[0]
  // An order in trips: count whole trips, and type the tonnes on their delivery notes (that is what goes into stock).
  const tripsOrder = selectedOrderLine?.quantityUnit === 'Trips'
  const receivingAccepted = Number(receiving.accepted)
  const selectedBalance = balances.find(item => item.projectId === Number(count.projectId) && item.materialId === Number(count.materialId))
  const receiptTransfer = transfers.find(item => item.id === receiptTransferId)
  const replenishmentProject = projectSummaries.find(item => item.project.id === Number(replenishment.projectId))
  const replenishmentMaterial = materials.find(item => item.id === Number(replenishment.materialId))
  const expectedOrders = orders.filter(order => {
    const ordered = order.lines[0]?.quantity ?? 0
    return committedReceiptQuantity(order, receipts) < ordered
  })
  const assignedProjectIds = new Set(currentUser.projects.map(project => project.id))
  const actionableTransfers = transfers.filter(transfer =>
    (transfer.status === 'PendingDispatch' && assignedProjectIds.has(transfer.fromProjectId))
    || (transfer.status === 'InTransit' && assignedProjectIds.has(transfer.toProjectId) && transfer.dispatchedByUserId !== currentUser.id))
  const countableMaterials = materials.filter(material =>
    balances.some(balance => balance.projectId === Number(count.projectId) && balance.materialId === material.id)
    && !counts.some(stockCount => stockCount.projectId === Number(count.projectId) && stockCount.materialId === material.id && stockCount.status === 'AwaitingReview'))
  const submit = async (work: () => Promise<unknown>, success: string) => { if (busyRef.current) return false; busyRef.current = true; setBusy(true); setError(null); try { await work(); onChanged(success); return true } catch (error) { setError(messageOf(error)); return false } finally { busyRef.current = false; setBusy(false) } }
  const selectAction = (action: 'restock' | 'receive' | 'issue' | 'count' | 'transfers') => {
    const next = new URLSearchParams(searchParams)
    next.delete('section')
    if (action === 'issue') next.delete('action')
    else next.set('action', action)
    setSearchParams(next, { replace: true })
    setReceiptTransferId(null)
    setError(null)
  }
  return <section className="ops-storekeeper-workspace">
    <nav className="ops-action-nav" aria-label="Storekeeper stock actions">
      <button type="button" className={activeAction === 'restock' ? 'active' : ''} aria-current={activeAction === 'restock' ? 'page' : undefined} onClick={() => selectAction('restock')}>Restock</button>
      <button type="button" className={activeAction === 'receive' ? 'active' : ''} aria-current={activeAction === 'receive' ? 'page' : undefined} onClick={() => selectAction('receive')}>Receive delivery</button>
      <button type="button" className={activeAction === 'issue' ? 'active' : ''} aria-current={activeAction === 'issue' ? 'page' : undefined} onClick={() => selectAction('issue')}>Record materials taken</button>
      <button type="button" className={activeAction === 'count' ? 'active' : ''} aria-current={activeAction === 'count' ? 'page' : undefined} onClick={() => selectAction('count')}>Submit count</button>
      <button type="button" className={activeAction === 'transfers' ? 'active' : ''} aria-current={activeAction === 'transfers' ? 'page' : undefined} onClick={() => selectAction('transfers')}>Transfers</button>
    </nav>
    {error && !receiptTransfer && <Notice tone="error">{error}</Notice>}
    {activeAction !== 'transfers' && <div className="ops-action-panel">
    {activeAction === 'restock' && <form className="lav-panel ops-form ops-replenishment" onSubmit={event => { event.preventDefault(); void submit(() => requisitionsApi.createStockReplenishment({ projectId: Number(replenishment.projectId), materialId: Number(replenishment.materialId), costCodeId: Number(replenishment.costCodeId), quantity: Number(replenishment.quantity), neededByDate: replenishment.neededByDate, notes: replenishment.notes.trim() || null }), 'Store replenishment request submitted.').then(saved => { if (saved) setReplenishment({ projectId: '', costCodeId: '', materialId: '', quantity: '', neededByDate: '', notes: '' }) }) }}>
      <h2>Restock</h2>
      <div className="ops-fields"><label><span>Project store</span><select required value={replenishment.projectId} onChange={event => setReplenishment({ ...replenishment, projectId: event.target.value, costCodeId: '' })}><option value="">Choose project</option>{projectSummaries.map(item => <option key={item.project.id} value={item.project.id}>{item.project.name}</option>)}</select></label><label><span>Budget area</span><select required disabled={!replenishmentProject} value={replenishment.costCodeId} onChange={event => setReplenishment({ ...replenishment, costCodeId: event.target.value })}><option value="">Choose budget area</option>{replenishmentProject?.costCodes.filter(item => item.isActive).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>
      <label><span>Material</span><select required value={replenishment.materialId} onChange={event => setReplenishment({ ...replenishment, materialId: event.target.value })}><option value="">Choose material</option>{materials.map(item => <option key={item.id} value={item.id}>{item.name} ({item.unit})</option>)}</select></label>
      <div className="ops-fields"><label><span>Quantity</span><input type="number" min="0.001" step="0.001" required value={replenishment.quantity} onChange={event => setReplenishment({ ...replenishment, quantity: event.target.value })}/></label><label><span>Unit</span><select disabled value={replenishmentMaterial?.unit ?? ''}><option>{replenishmentMaterial?.unit || 'Choose material'}</option></select></label></div>
      <label><span>Needed in store by</span><input type="date" required value={replenishment.neededByDate} onChange={event => setReplenishment({ ...replenishment, neededByDate: event.target.value })}/></label><label><span>Notes (optional)</span><input maxLength={1000} value={replenishment.notes} onChange={event => setReplenishment({ ...replenishment, notes: event.target.value })}/></label><button className="lav-button primary" disabled={busy}>Request store stock</button>
    </form>}
    {activeAction === 'receive' && <form className="lav-panel ops-form" onSubmit={event => { event.preventDefault(); void submit(() => inventoryApi.receive({ purchaseOrderId: Number(receiving.purchaseOrderId), deliveredQuantity: Number(receiving.delivered), acceptedQuantity: receivingAccepted, evidenceReference: receiving.evidence || null, acceptedTonnes: tripsOrder && receivingAccepted > 0 ? Number(receiving.tonnes) : null }), receivingAccepted > 0 ? tripsOrder ? `${tripsText(receivingAccepted)} received and ${tonnesText(Number(receiving.tonnes))} added to the store.` : 'Delivery saved and the good ones added to the store.' : 'Delivery saved with nothing added to stock.').then(saved => { if (saved) setReceiving({ purchaseOrderId: '', delivered: '', accepted: '', evidence: '', tonnes: '' }) }) }}>
      <h2>Receive delivery</h2>
      <label><span>Order</span><select required value={receiving.purchaseOrderId} onChange={e => setReceiving({ purchaseOrderId: e.target.value, delivered: '', accepted: '', evidence: '', tonnes: '' })}><option value="">Choose order</option>{expectedOrders.map(order => { const committed = committedReceiptQuantity(order, receipts); const line = order.lines[0]; return <option value={order.id} key={order.id}>{line?.materialName} · {order.supplierName} · {line ? line.quantity - committed : 0} {line?.materialUnit} outstanding</option> })}</select></label>
      <div className="ops-fields three"><label><span>{tripsOrder ? 'Trips delivered' : 'Delivered'}</span><input type="number" min={tripsOrder ? '1' : '0.001'} step={tripsOrder ? '1' : '0.001'} required value={receiving.delivered} onChange={e => setReceiving({ ...receiving, delivered: e.target.value, accepted: receiving.accepted === '' || receiving.accepted === receiving.delivered ? e.target.value : receiving.accepted })}/></label><label><span>{tripsOrder ? 'Good trips accepted' : 'How many good ones arrived?'}</span><input type="number" min="0" max={receiving.delivered || undefined} step={tripsOrder ? '1' : '0.001'} required value={receiving.accepted} onChange={e => setReceiving({ ...receiving, accepted: e.target.value })}/></label>{tripsOrder
        ? <label><span>Tonnes on the delivery notes</span><input type="number" min="0.001" step="0.001" inputMode="decimal" required={receivingAccepted > 0} disabled={receiving.accepted !== '' && receivingAccepted === 0} placeholder="e.g. 34.2" value={receiving.tonnes} onChange={e => setReceiving({ ...receiving, tonnes: e.target.value })}/><small className="ops-field-hint">Add up the weighing notes of the good trips. This goes into stock.</small></label>
        : <label><span>Unit</span><select disabled value={selectedOrderLine?.materialUnit ?? ''}><option>{selectedOrderLine?.materialUnit || 'Choose order'}</option></select></label>}</div>
      <label><span>Evidence reference (optional)</span><input placeholder="Delivery note number" value={receiving.evidence} onChange={e => setReceiving({ ...receiving, evidence: e.target.value })}/></label>
      <button className="lav-button primary" disabled={busy}>Save delivery</button>
    </form>}
    {activeAction === 'issue' && <DirectIssueForm projects={currentUser.projects} balances={balances} ledger={ledger} busy={busy} onSubmit={submit}/>}
    {activeAction === 'issue' && pendingIssueReqs.length > 0 && <form className="lav-panel ops-form" onSubmit={event => { event.preventDefault(); void submit(() => inventoryApi.issue({ requisitionId: Number(issuing.requisitionId), quantity: Number(issuing.quantity), notes: issuing.notes || null }), selectedReq?.requestedByUserName ? `Given to ${selectedReq.requestedByUserName}. They confirm it on their side.` : 'Material given to the Contractor.').then(saved => { if (saved) setIssuing({ requisitionId: '', quantity: '', notes: '' }) }) }}>
      <h2>Fulfill an approved site-use request</h2>
      {waitingForStock > 0 && <Notice>{waitingForStock} approved {waitingForStock === 1 ? 'request is' : 'requests are'} waiting for enough store stock.</Notice>}
      <label><span>Approved request</span><select required value={issuing.requisitionId} onChange={e => { const req = requisitions.find(item => item.id === Number(e.target.value)); setIssuing({ ...issuing, requisitionId: e.target.value, quantity: req ? String(req.quantity) : '' }) }}><option value="">Choose request</option>{availableReqs.map(req => <option value={req.id} key={req.id}>{req.materialName} · {req.projectName} · {req.quantity} {req.materialUnit} · for {req.requestedByUserName ?? 'requester'}</option>)}</select></label>
      {selectedReq && <label><span>Receiving Contractor</span><input readOnly value={selectedReq.requestedByUserName ?? 'Requester not available'}/></label>}
      <div className="ops-fields"><label><span>Approved quantity</span><input type="number" min="0.001" step="0.001" required readOnly value={issuing.quantity}/></label><label><span>Unit</span><select disabled value={selectedReq?.materialUnit ?? ''}><option>{selectedReq?.materialUnit || 'Select material'}</option></select></label></div>
      <label><span>Handover note</span><input value={issuing.notes} onChange={e => setIssuing({ ...issuing, notes: e.target.value })}/></label><button className="lav-button primary" disabled={busy}>Give to Contractor</button>
    </form>}
    {activeAction === 'count' && <form className="lav-panel ops-form" onSubmit={event => { event.preventDefault(); void submit(() => inventoryApi.createCount({ projectId: Number(count.projectId), materialId: Number(count.materialId), countedQuantity: Number(count.quantity), notes: count.notes.trim() || null }), 'Count sent to the CEO for review.').then(saved => { if (saved) setCount({ projectId: '', materialId: '', quantity: '', notes: '' }) }) }}>
      <h2>Submit count</h2>
      <label><span>Project store</span><select required value={count.projectId} onChange={e => setCount({ projectId: e.target.value, materialId: '', quantity: '', notes: '' })}><option value="">Choose project</option>{[...new Map(balances.map(item => [item.projectId, item.projectName])).entries()].map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
      <label><span>Material</span><select required value={count.materialId} onChange={e => setCount({ ...count, materialId: e.target.value, quantity: '', notes: '' })}><option value="">Choose material</option>{countableMaterials.map(item => <option value={item.id} key={item.id}>{item.name} ({item.unit})</option>)}</select></label>
      {selectedBalance && <small>System shows {selectedBalance.quantityOnHand} {selectedBalance.unit}</small>}
      <label><span>Physical quantity counted</span><input type="number" min="0" step="0.001" required value={count.quantity} onChange={e => setCount({ ...count, quantity: e.target.value })}/></label><label><span>Note (optional)</span><input maxLength={1000} value={count.notes} onChange={e => setCount({ ...count, notes: e.target.value })}/></label><button className="lav-button primary" disabled={busy}>Submit count</button>
    </form>}
    </div>}
    {activeAction === 'transfers' && <div className="lav-panel ops-form"><h2>Transfers awaiting Stores</h2>{actionableTransfers.map(item => <article className="ops-action-item" key={item.id}><b>{item.materialName}</b><span>{item.quantity} {item.materialUnit} · {item.fromProjectName} → {item.toProjectName}</span>{item.status === 'PendingDispatch' ? <button type="button" className="lav-button secondary" disabled={busy} onClick={() => void submit(() => inventoryApi.dispatchTransfer(item.id), 'Transfer dispatched.')}>Dispatch</button> : <button type="button" className="lav-button secondary" disabled={busy} onClick={() => { setReceiptTransferId(item.id); setTransferReceipt({ quantity: String(item.quantity), notes: '' }) }}>Confirm receipt</button>}</article>)}{actionableTransfers.length === 0 && <Empty>No transfer handoff requires action for this account.</Empty>}</div>}
    {receiptTransfer && <div className="ops-modal-wrap" role="presentation"><button type="button" className="ops-modal-backdrop" aria-label="Close transfer form" onClick={() => setReceiptTransferId(null)}/><form className="lav-panel ops-form ops-modal" onSubmit={event => { event.preventDefault(); void submit(() => inventoryApi.receiveTransfer(receiptTransfer.id, { receivedQuantity: Number(transferReceipt.quantity), notes: transferReceipt.notes.trim() || null }), 'Destination receipt recorded and the movement trail updated.').then(saved => { if (saved) setReceiptTransferId(null) }) }}><header><div><span className="lav-kicker">DESTINATION CHECK</span><h2>Confirm transfer receipt</h2><p>{receiptTransfer.fromProjectName} → {receiptTransfer.toProjectName}</p></div><button type="button" className="ops-modal-close" disabled={busy} onClick={() => setReceiptTransferId(null)}>×</button></header>{error && <Notice tone="error">{error}</Notice>}<label><span>Material</span><input value={receiptTransfer.materialName} disabled/></label><div className="ops-fields"><label><span>Quantity received</span><input type="number" min="0" step="0.001" required value={transferReceipt.quantity} onChange={event => setTransferReceipt({ ...transferReceipt, quantity: event.target.value })}/></label><label><span>Unit</span><select disabled value={receiptTransfer.materialUnit}><option>{receiptTransfer.materialUnit}</option></select></label></div><label><span>Receipt note {Number(transferReceipt.quantity) === receiptTransfer.quantity ? '(optional)' : '(explain the difference)'}</span><textarea required={Number(transferReceipt.quantity) !== receiptTransfer.quantity} minLength={3} rows={3} value={transferReceipt.notes} onChange={event => setTransferReceipt({ ...transferReceipt, notes: event.target.value })}/></label><div className="ops-buttons"><button type="button" className="lav-button secondary" disabled={busy} onClick={() => setReceiptTransferId(null)}>Cancel</button><button className="lav-button primary" disabled={busy}>Save destination receipt</button></div></form></div>}
  </section>
}

function DirectIssueForm({ projects, balances, ledger, busy, onSubmit }: {
  projects: CurrentUser['projects']
  balances: StockBalance[]
  ledger: StockLedgerEntry[]
  busy: boolean
  onSubmit: (work: () => Promise<unknown>, success: string) => Promise<boolean>
}) {
  const today = todayInKenya()
  const [form, setForm] = useState({ projectId: projects.length === 1 ? String(projects[0]?.id) : '', materialId: '', quantity: '', issueDate: today, issuedTo: '', notes: '' })
  const submissionKey = useRef<string | null>(null)
  const projectStock = balances.filter(item => item.projectId === Number(form.projectId) && item.quantityOnHand > 0)
  const selectedStock = projectStock.find(item => item.materialId === Number(form.materialId))
  const dailyIssues = ledger.filter(item => item.issueDate === form.issueDate && (!form.projectId || item.projectId === Number(form.projectId)))

  return <>
    <form className="lav-panel ops-form" onSubmit={async event => {
      event.preventDefault()
      if (!selectedStock) return
      const idempotencyKey = submissionKey.current ??= crypto.randomUUID()
      const saved = await onSubmit(() => inventoryApi.recordDirectIssue({
        projectId: selectedStock.projectId,
        materialId: selectedStock.materialId,
        quantity: Number(form.quantity),
        issueDate: form.issueDate,
        issuedTo: form.issuedTo.trim(),
        notes: form.notes.trim() || null,
        idempotencyKey,
      }), 'Material issue saved and stock updated.')
      if (saved) {
        submissionKey.current = null
        setForm(current => ({ ...current, materialId: '', quantity: '', notes: '' }))
      }
    }}>
      <h2>Record materials taken</h2>
      <fieldset className="ops-fields" disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
        <label><span>Issue date</span><input type="date" required max={today} value={form.issueDate} onChange={event => setForm({ ...form, issueDate: event.target.value })}/></label>
        <label><span>Project store</span><select required value={form.projectId} onChange={event => setForm({ ...form, projectId: event.target.value, materialId: '', quantity: '' })}>
          <option value="">Choose project</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <label><span>Material</span><select required disabled={!projectStock.length} value={form.materialId} onChange={event => setForm({ ...form, materialId: event.target.value, quantity: '' })}>
          <option value="">{form.projectId && !projectStock.length ? 'No stock available' : 'Choose material'}</option>
          {projectStock.map(item => <option key={item.materialId} value={item.materialId}>{item.materialName} ({item.quantityOnHand} {item.unit} in stock)</option>)}
        </select></label>
        <label><span>Quantity {selectedStock && `(${selectedStock.unit})`}</span><input type="number" required disabled={!selectedStock} min="0.001" step="0.001" max={selectedStock?.quantityOnHand} value={form.quantity} onChange={event => setForm({ ...form, quantity: event.target.value })}/></label>
        <label><span>Taken by</span><input required maxLength={150} value={form.issuedTo} onChange={event => setForm({ ...form, issuedTo: event.target.value })}/></label>
        <label><span>Work area or notes (optional)</span><input maxLength={1000} value={form.notes} onChange={event => setForm({ ...form, notes: event.target.value })}/></label>
      </fieldset>
      <button className="lav-button primary" disabled={busy || !selectedStock}>{busy ? 'Saving…' : 'Save issue'}</button>
    </form>
    <section className="lav-panel ops-panel">
      <header className="lav-panel-head"><h2>Materials taken for {form.issueDate || 'the selected date'}</h2></header>
      {dailyIssues.length ? <div className="ops-issue-grid">{dailyIssues.map(item => <article key={item.id}>
        <div><span>{item.projectName}</span><b>{item.materialName}</b><strong>{-item.quantityDelta} {item.unit}</strong></div>
        <p>Taken by {item.issuedTo} · Recorded by {item.actorName}</p>
        {item.notes && <p>{item.notes}</p>}
      </article>)}</div> : <Empty>No direct issues for this date.</Empty>}
    </section>
  </>
}

function ForemanIssueActions({ currentUser, issues, onChanged }: { currentUser: CurrentUser; issues: MaterialIssue[]; onChanged: (text: string) => void }) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [active, setActive] = useState<{ issueId: number; mode: 'confirm' | 'usage' } | null>(null)
  const [confirmation, setConfirmation] = useState({ quantity: '', notes: '' })
  const [usage, setUsage] = useState<{ type: 'Used' | 'Wastage'; quantity: string; reason: string; evidence: string; idempotencyKey: string }>({ type: 'Used', quantity: '', reason: '', evidence: '', idempotencyKey: '' })
  const work = async (action: () => Promise<unknown>, text: string) => { if (busyRef.current) return false; busyRef.current = true; setBusy(true); setError(null); try { await action(); onChanged(text); return true } catch (error) { setError(messageOf(error)); return false } finally { busyRef.current = false; setBusy(false) } }
  const activeIssue = issues.find(issue => issue.id === active?.issueId)
  return <section className="lav-panel ops-panel"><header className="lav-panel-head"><div><span className="lav-kicker">{currentUser.canSwitchRoles ? 'HANDOVERS' : 'MY CUSTODY'}</span><h2>{currentUser.canSwitchRoles ? 'Material issued to Foremen' : 'Confirm and account for material'}</h2></div></header>{error && !active && <Notice tone="error">{error}</Notice>}
    <div className="ops-issue-grid">{issues.map(issue => { const assignedToCurrentUser = issue.issuedToUserId === currentUser.id; return <article key={issue.id}><div><span>{issue.projectName}</span><b>{issue.materialName}</b><strong>{issue.quantityIssued} {issue.materialUnit}</strong></div><p>Issued to {issue.issuedToName} · by {issue.issuedByName}</p>{issue.status === 'AwaitingConfirmation' && assignedToCurrentUser && <button type="button" className="lav-button primary" onClick={() => { setActive({ issueId: issue.id, mode: 'confirm' }); setConfirmation({ quantity: String(issue.quantityIssued), notes: '' }) }}>Confirm receipt</button>}{issue.status === 'AwaitingConfirmation' && !assignedToCurrentUser && <span className="ops-status awaitingconfirmation">Waiting for {issue.issuedToName} to confirm</span>}{issue.status === 'Confirmed' && <><div className="ops-account"><span>Used <b>{issue.usedQuantity}</b></span><span>Wasted <b>{issue.wastedQuantity}</b></span><span>Still with team <b>{issue.unaccountedQuantity}</b></span></div>{assignedToCurrentUser && issue.unaccountedQuantity > 0 && <button type="button" className="lav-button secondary" onClick={() => { setActive({ issueId: issue.id, mode: 'usage' }); setUsage({ type: 'Used', quantity: '', reason: '', evidence: '', idempotencyKey: crypto.randomUUID() }) }}>Record use or wastage</button>}</>}{issue.status === 'Disputed' && <Notice tone="error">Receipt difference recorded: {issue.confirmedQuantity} of {issue.quantityIssued} {issue.materialUnit}.</Notice>}</article> })}{issues.length === 0 && <Empty>No material has been handed to you yet.</Empty>}</div>
    {active && activeIssue && <div className="ops-modal-wrap" role="presentation"><button type="button" className="ops-modal-backdrop" aria-label="Close material form" disabled={busy} onClick={() => setActive(null)}/><form className="lav-panel ops-form ops-modal" onSubmit={event => { event.preventDefault(); if (active.mode === 'confirm') void work(() => inventoryApi.confirmIssue(activeIssue.id, { receivedQuantity: Number(confirmation.quantity), notes: confirmation.notes.trim() || null }), 'Receipt confirmation recorded.').then(saved => { if (saved) setActive(null) }); else void work(() => inventoryApi.recordUsage(activeIssue.id, { usageType: usage.type, quantity: Number(usage.quantity), purposeOrReason: usage.reason.trim() || null, evidenceReference: usage.evidence.trim() || null, idempotencyKey: usage.idempotencyKey }), `${usage.type} record saved.`).then(saved => { if (saved) setActive(null) }) }}><header><div><span className="lav-kicker">{activeIssue.projectName}</span><h2>{active.mode === 'confirm' ? 'Confirm physical receipt' : 'Account for material'}</h2><p>{activeIssue.materialName}</p></div><button type="button" className="ops-modal-close" disabled={busy} onClick={() => setActive(null)}>×</button></header>{error && <Notice tone="error">{error}</Notice>}{active.mode === 'confirm' ? <><div className="ops-fields"><label><span>Quantity physically received</span><input type="number" min="0" max={activeIssue.quantityIssued} step="0.001" required value={confirmation.quantity} onChange={event => setConfirmation({ ...confirmation, quantity: event.target.value })}/></label><label><span>Unit</span><select disabled value={activeIssue.materialUnit}><option>{activeIssue.materialUnit}</option></select></label></div><label><span>Note (optional)</span><textarea rows={3} maxLength={1000} value={confirmation.notes} onChange={event => setConfirmation({ ...confirmation, notes: event.target.value })}/></label></> : <><label><span>Record type</span><select value={usage.type} onChange={event => setUsage({ ...usage, type: event.target.value as 'Used' | 'Wastage' })}><option value="Used">Used on construction</option><option value="Wastage">Wasted or damaged</option></select></label><div className="ops-fields"><label><span>Quantity</span><input type="number" min="0.001" max={activeIssue.unaccountedQuantity} step="0.001" required value={usage.quantity} onChange={event => setUsage({ ...usage, quantity: event.target.value })}/></label><label><span>Unit</span><select disabled value={activeIssue.materialUnit}><option>{activeIssue.materialUnit}</option></select></label></div><label><span>{usage.type === 'Used' ? 'Work area or purpose (optional)' : 'Reason (optional)'}</span><input maxLength={500} value={usage.reason} onChange={event => setUsage({ ...usage, reason: event.target.value })}/></label><label><span>Evidence reference (optional)</span><input maxLength={500} value={usage.evidence} onChange={event => setUsage({ ...usage, evidence: event.target.value })}/></label></>}<div className="ops-buttons"><button type="button" className="lav-button secondary" disabled={busy} onClick={() => setActive(null)}>Cancel</button><button className="lav-button primary" disabled={busy}>{busy ? 'Saving…' : active.mode === 'confirm' ? 'Save receipt check' : 'Save material record'}</button></div></form></div>}
  </section>
}

/** The Contractor asks for transfers between buildings; the CEO reviews stock counts. */
function SupervisorInventoryActions({ currentUser, balances, materials, counts, onChanged, showTransfer = true, showCounts = true }: { currentUser: CurrentUser; balances: StockBalance[]; materials: Material[]; transfers: StockTransfer[]; counts: StockCount[]; onChanged: (text: string) => void; showTransfer?: boolean; showCounts?: boolean }) {
  const [form, setForm] = useState({ from: '', to: '', material: '', quantity: '', reason: '' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const run = async (action: () => Promise<unknown>, text: string) => { if (busyRef.current) return false; busyRef.current = true; setBusy(true); try { await action(); setError(null); onChanged(text); return true } catch (error) { setError(messageOf(error)); return false } finally { busyRef.current = false; setBusy(false) } }
  return <section className={`ops-action-grid${showTransfer && showCounts ? ' two' : ''}`}>
    {showTransfer && <form className="lav-panel ops-form" onSubmit={event => { event.preventDefault(); void run(() => inventoryApi.createTransfer({ fromProjectId: Number(form.from), toProjectId: Number(form.to), materialId: Number(form.material), quantity: Number(form.quantity), reason: form.reason }), 'Transfer request sent to Stores.').then(saved => { if (saved) setForm({ from: '', to: '', material: '', quantity: '', reason: '' }) }) }}><h2>Request a site transfer</h2><p>Stores dispatches and the receiving store confirms separately.</p>{error && <Notice tone="error">{error}</Notice>}<div className="ops-fields"><label><span>From</span><select required value={form.from} onChange={e => setForm({ ...form, from: e.target.value, material: '', quantity: '' })}><option value="">Choose</option>{currentUser.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select></label><label><span>To</span><select required value={form.to} onChange={e => setForm({ ...form, to: e.target.value })}><option value="">Choose</option>{currentUser.projects.filter(p => p.id !== Number(form.from)).map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select></label></div><label><span>Material in sending store</span><select required value={form.material} onChange={e => setForm({ ...form, material: e.target.value, quantity: '' })}><option value="">Choose material</option>{materials.filter(m => balances.some(b => b.projectId === Number(form.from) && b.materialId === m.id)).map(m => <option value={m.id} key={m.id}>{m.name} ({m.unit})</option>)}</select></label><label><span>Quantity</span><input type="number" min="0.001" step="0.001" required value={form.quantity} onChange={e => setForm({ ...form, quantity: e.target.value })}/></label><label><span>Reason</span><input minLength={3} required value={form.reason} onChange={e => setForm({ ...form, reason: e.target.value })}/></label><button className="lav-button primary" disabled={busy}>{busy ? 'Saving…' : 'Request transfer'}</button></form>}
    {showCounts && <div className="lav-panel ops-form"><h2>Stock counts to review</h2>{counts.filter(c => c.status === 'AwaitingReview').map(count => <article className="ops-action-item" key={count.id}><b>{count.countNumber} · {count.materialName} · {count.projectName}</b><span>System {count.systemQuantity} · Counted {count.countedQuantity} · Difference {count.variance}</span>{count.notes && <span>{count.notes}</span>}<div><button className="lav-button primary" disabled={busy} onClick={() => void run(() => inventoryApi.reviewCount(count.id, { approve: true, notes: 'Physical count reviewed and accepted' }), 'Count approved and ledger adjusted.')}>Approve</button><button className="lav-button secondary" disabled={busy} onClick={() => void run(() => inventoryApi.reviewCount(count.id, { approve: false, notes: 'Fresh count required' }), 'Count returned for a fresh count.')}>Reject</button></div></article>)}{!counts.some(c => c.status === 'AwaitingReview') && <Empty>No physical count awaits review.</Empty>}</div>}
  </section>
}

function MovementSummary({ issues, transfers, counts }: { issues: MaterialIssue[]; transfers: StockTransfer[]; counts: StockCount[] }) {
  return <section className="ops-summary-grid"><article><span>Contractor handovers</span><strong>{issues.length}</strong><small>{issues.filter(item => item.status === 'Disputed').length} disputed</small></article><article><span>Transfers moving</span><strong>{transfers.filter(item => item.status === 'InTransit').length}</strong><small>{transfers.filter(item => item.status === 'InTransit').length} awaiting receipt</small></article><article><span>Count differences</span><strong>{counts.filter(item => item.variance !== 0).length}</strong><small>{counts.filter(item => item.status === 'AwaitingReview').length} waiting for the CEO</small></article></section>
}

type FinanceDeskSection = 'summary' | 'invoices' | 'authorized' | 'executed'

const paymentDate = new Intl.DateTimeFormat('en-KE', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi',
})

/** Supplier payments made through Gilgal Site, newest first, in the same columns as the captured receipts below. */
function PaymentsMade({ payments }: { payments: Payment[] }) {
  return <section className="ops-payment-register" aria-label="Paid in Gilgal Site">
    <h3>Paid in Gilgal Site <span className="ops-register-count">({payments.length})</span></h3>
    {payments.length ? <ScrollableTable className="ops-payment-table" label="Payments made in Gilgal Site">
      <table className="ops-receipt-table">
        <thead><tr>
          <th scope="col">Date</th>
          <th scope="col">Payment no. / ref.</th>
          <th scope="col">Material</th>
          <th scope="col">Quantity</th>
          <th scope="col">Supplier</th>
          <th scope="col" className="ops-receipt-amount">Paid</th>
        </tr></thead>
        <tbody>{payments.map(payment => <tr key={payment.id}>
          <td><time dateTime={payment.paidAt}>{paymentDate.format(new Date(payment.paidAt))}</time></td>
          <td>
            <strong>{payment.displayNumber}</strong>
            {payment.externalReference !== payment.paymentNumber.toUpperCase() && <small>Ref. {payment.externalReference}</small>}
            {payment.receiptNumber && <small>Receipt {payment.receiptNumber}</small>}
            <PaperworkLink requisitionId={payment.requisitionId} kind="payment" id={payment.id}/>
          </td>
          <td>{payment.materialName || '—'}<small>{payment.projectName}</small></td>
          <td>{formatNumber(payment.quantity, 3).replace(/\.?0+$/, '')}{payment.unit && ` ${payment.unit}`}</td>
          <td>{payment.supplierName}<small>Invoice {payment.invoiceNumber}</small></td>
          <td className="ops-receipt-amount">
            KES {formatNumber(payment.amount)}
            <small>{payment.mpesaChannel ? `M-Pesa ${mpesaChannelLabels[payment.mpesaChannel]}` : payment.method} · {payment.paidByName}</small>
            {payment.mpesaPaidTo && <small>{payment.mpesaPaidTo}</small>}
            {payment.transactionCost > 0 && <small>+ KES {formatNumber(payment.transactionCost)} M-Pesa charge</small>}
          </td>
        </tr>)}</tbody>
      </table>
    </ScrollableTable> : <p className="ops-payment-empty">No supplier has been paid through Gilgal Site yet.</p>}
  </section>
}

/** Receipts typed into Material history. Closed until someone opens it, and only then fetched. */
function CapturedReceipts({ projects }: { projects: CurrentUser['projects'] }) {
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const [page, setPage] = useState(1)
  const [draft, setDraft] = useState<HistoryPaidRecordFilters>({})
  const [filters, setFilters] = useState<HistoryPaidRecordFilters>({})
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<PaginatedResult<HistoryPaidRecord> | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setResult(null)
    setError(null)
    materialHistoryApi.paidRecords(page, filters, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult(data) })
      .catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause)) })
    return () => controller.abort()
  }, [open, page, filters, retry])

  const activeFilters = Object.values(filters).some(Boolean)

  return <section className="ops-payment-register" aria-label="Receipts captured in Material history">
    <h3 className="ops-register-heading">
      <button type="button" className="ops-register-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(value => !value)}>
        <span>Receipts captured in Material history</span>
        <span className="ops-register-toggle-action">{open ? 'Hide' : 'Show receipts'}</span>
      </button>
    </h3>
    {open && <div className="ops-register-body" id={bodyId}>
    <form className="ops-receipt-filters" aria-label="Find captured receipts" onSubmit={event => {
      event.preventDefault()
      setPage(1)
      setFilters({
        ...draft,
        reference: draft.reference?.trim(),
        supplier: draft.supplier?.trim(),
        material: draft.material?.trim(),
      })
    }}>
      <label className="lav-field">Receipt no. / ref.
        <input type="search" maxLength={120} value={draft.reference ?? ''} onChange={event => setDraft({ ...draft, reference: event.currentTarget.value })}/>
      </label>
      <label className="lav-field">Building
        <select value={draft.projectId ?? ''} onChange={event => setDraft({ ...draft, projectId: Number(event.currentTarget.value) || undefined })}>
          <option value="">All buildings</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="lav-field">Supplier
        <input type="search" maxLength={150} value={draft.supplier ?? ''} onChange={event => setDraft({ ...draft, supplier: event.currentTarget.value })}/>
      </label>
      <label className="lav-field">Material
        <input type="search" maxLength={150} value={draft.material ?? ''} onChange={event => setDraft({ ...draft, material: event.currentTarget.value })}/>
      </label>
      <label className="lav-field">From
        <input type="date" max={draft.to} value={draft.from ?? ''} onChange={event => setDraft({ ...draft, from: event.currentTarget.value || undefined })}/>
      </label>
      <label className="lav-field">To
        <input type="date" min={draft.from} value={draft.to ?? ''} onChange={event => setDraft({ ...draft, to: event.currentTarget.value || undefined })}/>
      </label>
      <div className="ops-buttons">
        <button className="lav-button primary" type="submit">Find receipts</button>
        {(activeFilters || Object.values(draft).some(Boolean)) && <button className="lav-button secondary" type="button" onClick={() => {
          setPage(1); setDraft({}); setFilters({})
        }}>Clear filters</button>}
      </div>
    </form>
    {error ? <Notice tone="error">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>Try again</button></Notice>
      : !result ? <Loading>Loading receipts…</Loading>
        : result.items.length ? <ScrollableTable className="ops-payment-table" label="Captured receipts table">
          <table className="ops-receipt-table">
            <thead><tr>
              <th scope="col">Date</th>
              <th scope="col">Receipt no. / ref.</th>
              <th scope="col">Material</th>
              <th scope="col">Quantity</th>
              <th scope="col">Supplier</th>
              <th scope="col" className="ops-receipt-amount">Paid</th>
            </tr></thead>
            <tbody>{result.items.map(receipt => {
              const quantity = receipt.received ?? receipt.ordered ?? null
              return <tr key={receipt.id}>
                <td>{receipt.date ? <time dateTime={receipt.date}>{paymentDate.format(new Date(receipt.date))}</time> : '—'}</td>
                <td>
                  <strong>{receipt.reference || '—'}</strong>
                  {receipt.receiptType && <small>{receipt.receiptType}</small>}
                </td>
                <td>{receipt.material || '—'}<small>{receipt.projectName}</small></td>
                <td>{quantity === null ? '—' : <>
                  {formatNumber(quantity, 3).replace(/\.?0+$/, '')}{receipt.unit && ` ${receipt.unit}`}
                  {receipt.received == null && <small>Ordered</small>}
                </>}</td>
                <td>{receipt.supplier || '—'}</td>
                <td className="ops-receipt-amount">KES {formatNumber(receipt.paid)}</td>
              </tr>
            })}</tbody>
          </table>
        </ScrollableTable> : <p className="ops-payment-empty">{activeFilters ? 'No receipts match those filters.' : 'No receipts with an amount paid.'}</p>}
    {result && (result.totalPages > 1 || page > 1) && <nav className="ops-receipt-pages" aria-label="Receipt pages">
      <button type="button" className="lav-button secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
      <span>Page {page} of {Math.max(page, result.totalPages)}</span>
      <button type="button" className="lav-button secondary" disabled={page >= result.totalPages} onClick={() => setPage(page + 1)}>Next</button>
    </nav>}
    </div>}
  </section>
}

type InvoicePaymentFilter = 'all' | 'waiting' | 'paid'

/** Invoices the supplier is still owed: captured, matched, with the CEO, or authorized but not yet paid. */
const WaitingForPaymentStatuses: ReadonlySet<string> = new Set(['PendingReview', 'Matched', 'AwaitingCeoApproval', 'ReadyForAuthorization', 'Authorized'])

function invoicePaymentFilter(value: string | null): InvoicePaymentFilter {
  return value === 'waiting' || value === 'paid' ? value : 'all'
}

function InvoicePaymentFilterNav({ value, groups, onChange }: {
  value: InvoicePaymentFilter
  groups: Record<InvoicePaymentFilter, SupplierInvoice[]>
  onChange: (value: InvoicePaymentFilter) => void
}) {
  const options: [InvoicePaymentFilter, string][] = [['all', 'All invoices'], ['waiting', 'Waiting for payment'], ['paid', 'Paid']]
  return <nav className="ops-invoice-filter" aria-label="Show invoices">
    {options.map(([key, label]) => {
      const items = groups[key]
      const total = Math.round(items.reduce((sum, invoice) => sum + invoice.amount * 100, 0)) / 100
      return <button key={key} type="button" className={value === key ? 'active' : ''} aria-pressed={value === key} onClick={() => onChange(key)}>
        <span>{label} ({items.length})</span>
        <small>{money(total)}</small>
      </button>
    })}
  </nav>
}

export function LiveFinanceView({ currentUser }: { currentUser: CurrentUser }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [invoices, setInvoices] = useState<SupplierInvoice[]>([])
  const [authorizations, setAuthorizations] = useState<PaymentAuthorization[]>([])
  const [payments, setPayments] = useState<Payment[]>([])
  const [orders, setOrders] = useState<PurchaseOrder[]>([])
  const [receipts, setReceipts] = useState<GoodsReceipt[]>([])
  const [cashBookRequest, setCashBookRequest] = useState<{ role: CurrentUser['role']; refresh: number; data: CashBook | null; error: string | null } | null>(null)
  const [loadedRequest, setLoadedRequest] = useState<{ role: CurrentUser['role']; refresh: number; section: FinanceDeskSection | 'all'; overdueOnly: boolean } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadWarning, setLoadWarning] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [showAllInvoices, setShowAllInvoices] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const role = currentUser.role
  const requestedSection = searchParams.get('section')
  const invoiceId = Number(searchParams.get('invoiceId')) || null
  const paymentId = Number(searchParams.get('paymentId')) || null
  const authorizationId = Number(searchParams.get('authorizationId')) || null
  const focusedInvoice = invoiceId === null ? null : invoices.find(invoice => invoice.id === invoiceId)
  const preferredOrderId = Number(searchParams.get('orderId')) || (focusedInvoice?.status === 'Mismatch' ? focusedInvoice.purchaseOrderId : null)
  const visiblePayments = paymentId === null ? payments : payments.filter(payment => payment.id === paymentId)
  const financeSection: FinanceDeskSection = role === 'CEO'
    ? requestedSection === 'invoices' || requestedSection === 'authorized' || requestedSection === 'executed' ? requestedSection : 'summary'
    : role === 'Finance Officer'
      ? requestedSection === 'summary' || requestedSection === 'authorized' || requestedSection === 'executed' ? requestedSection : 'invoices'
      : role === 'Auditor'
        ? requestedSection === 'summary' || requestedSection === 'executed' ? requestedSection : 'invoices'
        : 'invoices'
  const dataSection: FinanceDeskSection | 'all' = role === 'CEO' || role === 'Finance Officer' || role === 'Auditor' ? financeSection : 'all'
  const overdueOnly = role === 'CEO' && financeSection === 'authorized' && searchParams.get('overdueOnly') === 'true'
  const budgetProjectId = role === 'CEO' ? Number(searchParams.get('projectId')) || null : null
  const shortfallsOnly = role === 'CEO' && searchParams.get('view') === 'budget-shortfalls'
  const showInvoices = role === 'Finance Officer' || role === 'CEO' || role === 'Auditor' ? financeSection === 'invoices' : true
  const showExecutedPayments = role === 'Finance Officer' || role === 'CEO' || role === 'Auditor' ? financeSection === 'executed' : true
  const loading = loadedRequest?.role !== role || loadedRequest.refresh !== refresh || loadedRequest.section !== dataSection || loadedRequest.overdueOnly !== overdueOnly
  const cashBookRequestIsCurrent = cashBookRequest?.role === role && cashBookRequest.refresh === refresh
  const cashBookLoading = financeSection === 'summary' && !cashBookRequestIsCurrent
  const cashBook = cashBookRequestIsCurrent ? cashBookRequest.data : null
  const cashBookError = cashBookRequestIsCurrent ? cashBookRequest.error : null
  const showAllInvoiceRecords = showAllInvoices || (role === 'Finance Officer' && searchParams.get('view') === 'all')
  useEffect(() => {
    const controller = new AbortController()
    async function loadSection() {
      if (financeSection === 'summary') return null
      if (role === 'CEO') {
        if (financeSection === 'invoices') {
          const invoiceItems = await everyPage<SupplierInvoice>(page => financeApi.invoices(controller.signal, { page, pageSize: 100 }))
          setInvoices(invoiceItems)
          return null
        }
        if (financeSection === 'authorized') {
          setAuthorizations(await everyPage<PaymentAuthorization>(page => financeApi.authorizations(true, controller.signal, { page, pageSize: 100, overdueOnly })))
          return null
        }
        const paymentItems = await everyPage<Payment>(page => financeApi.payments(controller.signal, { page, pageSize: 100 }))
        setPayments(paymentItems)
        return null
      }

      if (role === 'Finance Officer') {
        if (financeSection === 'invoices') {
          setInvoices(await everyPage<SupplierInvoice>(page => financeApi.invoices(controller.signal, { page, pageSize: 100 })))
          // The Finance Officer records invoices too, against orders the store has received.
          setOrders(await everyPage<PurchaseOrder>(page => purchaseOrdersApi.list({ page, pageSize: 100, status: 'Issued' }, controller.signal)))
          setReceipts(await everyPage<GoodsReceipt>(page => inventoryApi.receipts(controller.signal, { page, pageSize: 100 })))
          return null
        }
        if (financeSection === 'authorized') {
          setAuthorizations(await everyPage<PaymentAuthorization>(page => financeApi.authorizations(true, controller.signal, { page, pageSize: 100 })))
          return null
        }
        setPayments(await everyPage<Payment>(page => financeApi.payments(controller.signal, { page, pageSize: 100 })))
        return null
      }

      if (role === 'Auditor') {
        if (financeSection === 'invoices') {
          setInvoices(await everyPage<SupplierInvoice>(page => financeApi.invoices(controller.signal, { page, pageSize: 100 })))
          return null
        }
        setPayments(await everyPage<Payment>(page => financeApi.payments(controller.signal, { page, pageSize: 100 })))
        return null
      }

      const [invoiceItems, authorizationItems, paymentItems] = await Promise.all([
        everyPage<SupplierInvoice>(page => financeApi.invoices(controller.signal, { page, pageSize: 100 })),
        everyPage<PaymentAuthorization>(page => financeApi.authorizations(false, controller.signal, { page, pageSize: 100 })),
        everyPage<Payment>(page => financeApi.payments(controller.signal, { page, pageSize: 100 })),
      ])
      setInvoices(invoiceItems)
      setAuthorizations(authorizationItems)
      setPayments(paymentItems)
      return null
    }

    void loadSection()
      .then(warning => { setLoadWarning(warning); setLoadError(null) })
      .catch(error => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          setLoadWarning(null)
          setLoadError(messageOf(error))
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoadedRequest({ role, refresh, section: dataSection, overdueOnly }) })

    if (financeSection === 'summary') financeApi.cashBook(controller.signal)
      .then(data => { if (!controller.signal.aborted) setCashBookRequest({ role, refresh, data, error: null }) })
      .catch(error => { if (!(error instanceof DOMException && error.name === 'AbortError')) setCashBookRequest({ role, refresh, data: null, error: messageOf(error) }) })
    return () => controller.abort()
  }, [dataSection, financeSection, overdueOnly, refresh, role])
  const financeReadyInvoices = invoices.filter(invoice => invoice.status === 'PendingReview'
    && (invoice.technicalAcceptanceStatus ?? 'NotRequired') !== 'Rejected')
  // The full invoice list can be narrowed to the invoices already paid or the ones still waiting to be paid.
  const listingAllInvoices = invoiceId === null && !(role === 'Finance Officer' && !showAllInvoiceRecords)
  const paymentFilter = invoicePaymentFilter(searchParams.get('payment'))
  const invoicesByPayment = {
    all: invoices,
    waiting: invoices.filter(invoice => WaitingForPaymentStatuses.has(invoice.status)),
    paid: invoices.filter(invoice => invoice.status === 'Paid'),
  }
  const invoiceRecords = invoiceId !== null ? invoices.filter(invoice => invoice.id === invoiceId)
      : role === 'Finance Officer' && !showAllInvoiceRecords
      ? financeReadyInvoices
      : invoicesByPayment[paymentFilter]
  // An opened invoice shows from the top of the page.
  useEffect(() => { if (invoiceId !== null) window.scrollTo({ top: 0, behavior: 'instant' }) }, [invoiceId])
  // Opening an invoice keeps the list's place (filter and view), so going back returns to the same list.
  const invoiceLink = (invoice: SupplierInvoice) => {
    const next = new URLSearchParams(searchParams)
    next.set('section', 'invoices')
    next.set('invoiceId', String(invoice.id))
    if (role === 'Finance Officer' && showAllInvoiceRecords) next.set('view', 'all')
    return `/finance?${next.toString()}`
  }
  const backToInvoices = () => {
    const next = new URLSearchParams(searchParams)
    next.delete('invoiceId')
    next.set('section', 'invoices')
    if (role === 'Finance Officer' && !next.has('view')) next.set('view', 'all')
    setSearchParams(next, { replace: true })
  }
  const choosePaymentFilter = (value: InvoicePaymentFilter) => {
    const next = new URLSearchParams(searchParams)
    if (value === 'all') next.delete('payment')
    else next.set('payment', value)
    setSearchParams(next, { replace: true })
  }
  // One action at a time: a second click while the first is still saving is ignored, so a button can never show
  // "done" and "already done" together. Each new action clears the previous message.
  const actionBusy = useRef(false)
  const run = async (action: () => Promise<unknown>, text: string) => {
    if (actionBusy.current) return false
    actionBusy.current = true
    setNotice(null); setError(null)
    try { await action(); setNotice(text); setRefresh(v => v + 1); return true }
    catch (error) { setError(messageOf(error)); return false }
    finally { actionBusy.current = false }
  }
  // Invoices waiting for the CEO: payment approval, or authorization of a matched invoice someone else reviewed.
  const invoicesForCeo = role === 'CEO'
    ? invoices.filter(invoice => invoice.status === 'AwaitingCeoApproval'
      || (invoice.status === 'ReadyForAuthorization' && invoice.reviewedByUserId !== currentUser.id))
    : []
  return <div className="lav-view ops-view money-view"><header className="lav-page-head"><div><h1>{role === 'CEO' ? 'Money' : role === 'Auditor' ? 'Money records' : 'Invoices and payments'}</h1></div></header>{loadError && <Notice tone="error">{loadError} <button type="button" onClick={() => { setLoadError(null); setRefresh(value => value + 1) }}>Try again</button></Notice>}{error && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}{!loading && loadWarning && <Notice>{loadWarning}</Notice>}
    {loading ? <Loading>Loading finance records…</Loading> : loadError ? null : <>
    {role === 'Finance Officer' && financeSection === 'invoices' && <InvoiceCapture key={preferredOrderId ?? 'blank'} orders={orders} receipts={receipts} invoices={invoices} preferredOrderId={preferredOrderId} onRun={run}/>}
    {role === 'CEO' && financeSection === 'invoices' && invoiceId === null && <QuickApprovals
      items={invoicesForCeo}
      openLink={invoiceLink}
      onDecided={updated => setInvoices(items => items.map(item => item.id === updated.id ? updated : item))}
    />}
    {invoiceId !== null && showInvoices && <button type="button" className="ops-text-action" onClick={backToInvoices}>← All invoices</button>}
    {showInvoices && <section className="lav-panel ops-panel"><header className="lav-panel-head"><div><h2>{role === 'Finance Officer' && !showAllInvoiceRecords ? 'Invoices to match' : 'Supplier invoices'}</h2></div>{role === 'Finance Officer' && invoiceId === null ? <button type="button" className="ops-text-action" onClick={() => { if (showAllInvoiceRecords) { const next = new URLSearchParams(searchParams); next.delete('view'); setSearchParams(next, { replace: true }); setShowAllInvoices(false) } else setShowAllInvoices(true) }}>{showAllInvoiceRecords ? 'Show invoices to match' : 'View all invoices'}</button> : <strong>{invoiceRecords.length} {invoiceRecords.length === 1 ? 'record' : 'records'}</strong>}</header>{listingAllInvoices && <InvoicePaymentFilterNav value={paymentFilter} groups={invoicesByPayment} onChange={choosePaymentFilter}/>}{invoiceRecords.length ? invoiceId !== null
      ? <div className="ops-invoice-grid invoice-detail">{invoiceRecords.map(invoice => <InvoiceCard key={invoice.id} invoice={invoice} currentUser={currentUser} run={run}/>)}</div>
      : <InvoiceTable invoices={invoiceRecords} currentUser={currentUser} run={run} onOpen={invoiceLink}/> : <Empty>{listingAllInvoices && paymentFilter === 'waiting' ? 'No invoice is waiting for payment.' : listingAllInvoices && paymentFilter === 'paid' ? 'No invoice has been paid yet.' : role === 'CEO' ? 'No supplier invoice is recorded.' : role === 'Finance Officer' && !showAllInvoiceRecords ? 'No invoice needs matching.' : 'No supplier invoice recorded.'}</Empty>}</section>}
    {financeSection === 'summary' && cashBookLoading && <section className="lav-panel ops-panel"><Loading>Loading project budgets…</Loading></section>}
    {financeSection === 'summary' && cashBookError && <section className="lav-panel ops-panel"><Notice tone="error">{cashBookError} <button type="button" onClick={() => setRefresh(value => value + 1)}>Try again</button></Notice></section>}
    {financeSection === 'summary' && cashBook && <BudgetsFunding cashBook={cashBook} currentUser={currentUser} projectId={budgetProjectId} shortfallsOnly={shortfallsOnly}/>}
    {(role === 'Finance Officer' || role === 'CEO') && financeSection === 'authorized' && <FinancePaymentActions authorizations={authorizationId === null ? authorizations : authorizations.filter(item => item.id === authorizationId)} overdueOnly={overdueOnly} run={run}/>}
    {showExecutedPayments && <section className="lav-panel ops-panel">
      <header className="lav-panel-head"><h2>Executed payments</h2>
        {paymentId !== null && <button className="ops-text-action" type="button" onClick={() => setSearchParams({ section: 'executed' }, { replace: true })}>Show all payments</button>}
      </header>
      <PaymentsMade payments={visiblePayments}/>
      {paymentId === null && <CapturedReceipts key={`${currentUser.id}-${role}`} projects={currentUser.projects}/>}
    </section>}
    </>}
  </div>
}

function InvoiceCapture({ orders, receipts, invoices, preferredOrderId, onRun }: { orders: PurchaseOrder[]; receipts: GoodsReceipt[]; invoices: SupplierInvoice[]; preferredOrderId: number | null; onRun: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const available = orders.filter(order => {
    const ordered = order.lines[0]?.quantity ?? 0
    const accepted = invoiceEligibleQuantity(order, receipts)
    return accepted === ordered && !invoices.some(invoice => invoice.purchaseOrderId === order.id && !['Mismatch', 'Returned', 'Rejected'].includes(invoice.status))
  })
  function fieldsFor(order?: PurchaseOrder) {
    const accepted = order ? invoiceEligibleQuantity(order, receipts) : 0
    const orderLine = order?.lines[0]
    const unitPrice = orderLine?.unitPrice ?? 0
    const perTonne = orderLine?.quantityUnit === 'Trips' && orderLine.priceBasis === 'PerTonne'
    return {
      order: order ? String(order.id) : '', number: '', document: '',
      quantity: accepted ? String(accepted) : '', price: unitPrice ? String(unitPrice) : '',
      // Priced per tonne, the total waits for the invoice's tonnes.
      amount: !perTonne && accepted && unitPrice ? (accepted * unitPrice).toFixed(2) : '',
      tonnes: '', pricePerTonne: perTonne && orderLine?.pricePerTonne ? String(orderLine.pricePerTonne) : '',
    }
  }
  const [form, setForm] = useState(() => fieldsFor(available.find(order => order.id === preferredOrderId)))
  const line = orders.find(order => order.id === Number(form.order))?.lines[0]
  // An order in trips: the invoice gives its tonnes; priced per tonne, its total is tonnes × price per tonne.
  const tripsOrder = line?.quantityUnit === 'Trips'
  const perTonne = tripsOrder && line?.priceBasis === 'PerTonne'
  const withTonnes = (next: typeof form) => {
    const tonnes = Number(next.tonnes)
    const price = Number(next.pricePerTonne)
    return perTonne && tonnes > 0 && price > 0 ? { ...next, amount: (Math.round(tonnes * price * 100) / 100).toFixed(2) } : next
  }
  const tonnesGap = tripsOrder && line?.receivedTonnes != null && form.tonnes !== '' ? Number(form.tonnes) - line.receivedTonnes : null
  return <form className="lav-panel ops-form ops-invoice-form" onSubmit={event => { event.preventDefault(); void onRun(() => financeApi.createInvoice({
    purchaseOrderId: Number(form.order), invoiceNumber: form.number, quantity: Number(form.quantity),
    unitPrice: perTonne ? line!.unitPrice ?? Number(form.price) : Number(form.price), amount: Number(form.amount), documentReference: form.document || null,
    tonnes: tripsOrder ? Number(form.tonnes) : null, pricePerTonne: perTonne ? Number(form.pricePerTonne) : null,
  }), 'Invoice recorded and matched. It is ready to pay.').then(saved => { if (saved) setForm(fieldsFor()) }) }}><h2>Capture supplier invoice</h2><div className="ops-fields four"><label><span>Item ready for invoice</span><select required value={form.order} onChange={event => setForm(fieldsFor(available.find(order => order.id === Number(event.target.value))))}><option value="">Choose item</option>{available.map(order => { const accepted = invoiceEligibleQuantity(order, receipts); return <option value={order.id} key={order.id}>{order.lines.map(item => item.materialName).join(', ') || 'Order'} · {accepted} {order.lines[0]?.materialUnit} accepted · {order.supplierName}</option> })}</select></label><label><span>Invoice number</span><input required value={form.number} onChange={e => setForm({ ...form, number: e.target.value })}/></label><label><span>{tripsOrder ? 'Trips' : `Quantity ${line ? `(${line.materialUnit})` : ''}`}</span><input type="number" min={tripsOrder ? '1' : '0.001'} step={tripsOrder ? '1' : '0.001'} required value={form.quantity} onChange={e => setForm({ ...form, quantity: e.target.value })}/></label>
    {tripsOrder && <label><span>Tonnes on the invoice</span><input type="number" min="0.001" step="0.001" inputMode="decimal" required value={form.tonnes} onChange={e => setForm(withTonnes({ ...form, tonnes: e.target.value }))}/>{line?.receivedTonnes != null && <small className={`ops-field-hint${tonnesGap !== null && Math.abs(tonnesGap) > 0.0005 ? ' ops-field-warn' : ''}`}>Delivery notes: {tonnesText(line.receivedTonnes)}{tonnesGap !== null && Math.abs(tonnesGap) > 0.0005 ? ` · ${tonnesText(Math.abs(tonnesGap))} ${tonnesGap > 0 ? 'more' : 'less'} on the invoice (the CEO sees this)` : ''}</small>}</label>}
    {perTonne
      ? <label><span>Price per tonne</span><input type="number" min="0.01" step="0.01" required value={form.pricePerTonne} onChange={e => setForm(withTonnes({ ...form, pricePerTonne: e.target.value }))}/>{line?.pricePerTonne != null && <small className="ops-field-hint">Agreed: {money(line.pricePerTonne)} per tonne</small>}</label>
      : <label><span>{tripsOrder ? 'Price per trip' : 'Unit price'}</span><input type="number" min="0.01" step="0.01" required value={form.price} onChange={e => setForm({ ...form, price: e.target.value })}/></label>}
    <label><span>Invoice amount</span><input type="number" min="0.01" step="0.01" required value={form.amount} onChange={e => setForm({ ...form, amount: e.target.value })}/>{perTonne && <small className="ops-field-hint">Tonnes × price per tonne</small>}</label><label><span>Document reference</span><input value={form.document} onChange={e => setForm({ ...form, document: e.target.value })}/></label></div><button className="lav-button primary">Record invoice</button></form>
}

type InvoiceRun = (action: () => Promise<unknown>, text: string) => Promise<boolean>

function invoiceTechnicalStatus(invoice: SupplierInvoice) {
  return invoice.requiresTechnicalAcceptance && invoice.technicalAcceptanceStatus === 'Rejected' ? 'Rejected' : 'NotRequired'
}

/** The one thing the signed-in person can do next with an invoice, if anything. */
function invoiceAction(invoice: SupplierInvoice, currentUser: CurrentUser, run: InvoiceRun): ReactNode {
  const role = currentUser.role
  const technicalStatus = invoiceTechnicalStatus(invoice)
  if (role === 'Finance Officer' && invoice.status === 'PendingReview' && technicalStatus === 'Rejected') return <span className="ops-status rejected">Delivery rejected</span>
  if (role === 'Finance Officer' && invoice.status === 'PendingReview') return <button className="lav-button primary" onClick={() => void run(() => financeApi.reviewInvoice(invoice.id), 'Three-way match completed.')}>Run match</button>
  if (role === 'CEO' && (invoice.status === 'AwaitingCeoApproval' || (invoice.status === 'ReadyForAuthorization' && invoice.reviewedByUserId !== currentUser.id))) {
    return <Link className="lav-button primary" to={`/finance?section=invoices&review=${invoice.id}`}>Review</Link>
  }
  return null
}

/** Unpaid first, then invoices that will not be paid as they are (mismatched, returned, rejected), then paid. */
function invoicePaymentRank(invoice: SupplierInvoice) {
  return WaitingForPaymentStatuses.has(invoice.status) ? 0 : invoice.status === 'Paid' ? 2 : 1
}

function InvoicePaymentStatus({ invoice }: { invoice: SupplierInvoice }) {
  const rank = invoicePaymentRank(invoice)
  if (rank === 2) return <span className="invoice-pay paid">Paid</span>
  if (rank === 0) return <><span className="invoice-pay awaiting">Awaiting payment</span><small>{statusText('SupplierInvoice', invoice.status)}</small></>
  return <span className="invoice-pay other">{statusText('SupplierInvoice', invoice.status)}</span>
}

/**
 * The invoice list: table rows on a computer, compact stacked cards on a phone. A row opens the invoice's full record
 * (related records, match results, Engineer check and who captured it).
 */
function InvoiceTable({ invoices, currentUser, run, onOpen }: {
  invoices: SupplierInvoice[]
  currentUser: CurrentUser
  run: InvoiceRun
  onOpen: (invoice: SupplierInvoice) => string
}) {
  const ordered = [...invoices].sort((left, right) => invoicePaymentRank(left) - invoicePaymentRank(right))
  const hasActions = ordered.some(invoice => invoiceAction(invoice, currentUser, run) !== null)
  return <table className="invoice-list">
    <thead><tr>
      <th scope="col">Supplier</th>
      <th scope="col">Invoice no.</th>
      <th scope="col">Project</th>
      <th scope="col" className="num">Amount</th>
      <th scope="col">Payment</th>
      {hasActions && <th scope="col"><span className="lav-visually-hidden">Action</span></th>}
    </tr></thead>
    <tbody>{ordered.map(invoice => {
      const to = onOpen(invoice)
      const action = invoiceAction(invoice, currentUser, run)
      return <tr key={invoice.id} className={`invoice-row rank-${invoicePaymentRank(invoice)}`} onClick={event => {
        if ((event.target as HTMLElement).closest('a, button')) return
        (event.currentTarget.querySelector('a.invoice-open') as HTMLAnchorElement | null)?.click()
      }}>
        <td className="invoice-supplier"><Link className="invoice-open" to={to}>{invoice.supplierName}</Link><small>{invoiceQuantityText(invoice)}</small></td>
        <td className="invoice-number">{invoice.invoiceNumber}</td>
        <td className="invoice-project">{invoice.projectName}</td>
        <td className="invoice-amount num">{money(invoice.amount)}</td>
        <td className="invoice-status"><InvoicePaymentStatus invoice={invoice}/></td>
        {hasActions && <td className="invoice-action">{action}</td>}
      </tr>
    })}</tbody>
  </table>
}

function InvoiceCard({ invoice, currentUser, run }: { invoice: SupplierInvoice; currentUser: CurrentUser; run: InvoiceRun }) {
  const technicalStatus = invoiceTechnicalStatus(invoice)
  const action = () => invoiceAction(invoice, currentUser, run)
  const technicalState = technicalStatus !== 'NotRequired' && <div className={`invoice-technical-state ${technicalStatus.toLowerCase()}`}>
    <b>Engineer check</b>
    <span>{invoice.technicalAcceptanceRejectedCount} {invoice.technicalAcceptanceRejectedCount === 1 ? 'delivery' : 'deliveries'} rejected</span>
  </div>
  return <article>
    <header><div><span>{invoice.projectName}</span><h3>{invoice.supplierName}</h3><small>Invoice {invoice.invoiceNumber}</small></div><b className={`ops-status ${invoice.status.toLowerCase()}`}>{statusText('SupplierInvoice', invoice.status)}</b></header>
    <strong>{money(invoice.amount)}</strong>
    <p>{invoiceQuantityText(invoice)}</p>
    {invoice.tonnes !== null && <p className="invoice-tonnes">{invoiceTonnesText(invoice)}{tonnesComparison(invoice) && <b> · {tonnesComparison(invoice)}</b>}</p>}
    {technicalState}
    <PaperworkLink requisitionId={invoice.requisitionId} kind="invoice" id={invoice.id}/>
    {invoice.reviewedAt && <div className="ops-match"><span className={invoice.quantityMatches ? 'pass' : 'fail'}>Quantity {invoice.quantityMatches ? 'matches' : 'differs'}</span><span className={invoice.priceMatches ? 'pass' : 'fail'}>Price {invoice.priceMatches ? 'matches' : 'differs'}</span><span className={invoice.amountMatches ? 'pass' : 'fail'}>Total {invoice.amountMatches ? 'matches' : 'differs'}</span></div>}
    <footer><small>Captured by {invoice.capturedByName} · {when(invoice.capturedAt)}</small>{action()}</footer>
  </article>
}

/** "2 trips of Ballast", "40 bags of Cement 50kg". */
function invoiceQuantityText(invoice: SupplierInvoice) {
  return invoice.quantityUnit === 'Trips'
    ? `${tripsText(invoice.quantity)} of ${invoice.materialName}`
    : `${invoice.quantity} ${invoice.materialUnit} of ${invoice.materialName}`
}

/** For an order in trips: "34.5 t at Ksh 900 per tonne" or "50.4 t, Ksh 4,000 a trip". */
function invoiceTonnesText(invoice: SupplierInvoice) {
  if (invoice.tonnes === null) return ''
  return invoice.pricePerTonne !== null
    ? `${tonnesText(invoice.tonnes)} at ${money(invoice.pricePerTonne)} per tonne`
    : `${tonnesText(invoice.tonnes)}, ${money(invoice.unitPrice)} a trip`
}

/** How much more or less the invoice charges than the delivery notes show, when they differ. */
function tonnesGapText(invoice: SupplierInvoice) {
  if (invoice.tonnes === null || invoice.deliveredTonnes === null) return null
  const gap = Math.round((invoice.tonnes - invoice.deliveredTonnes) * 1000) / 1000
  if (gap === 0) return null
  return `${tonnesText(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} on the invoice`
}

/** The same, naming the delivery notes, for a line that does not already show them. */
function tonnesComparison(invoice: SupplierInvoice) {
  const gap = tonnesGapText(invoice)
  return gap && invoice.deliveredTonnes !== null ? `delivery notes ${tonnesText(invoice.deliveredTonnes)}, ${gap}` : null
}

/**
 * The CEO's payments waiting for a decision, decided straight from the list: Approve turns into Confirm / Cancel in
 * the same place, and once the server confirms, the row says so where it is. Nothing opens, scrolls or moves.
 * Rejecting still asks for the reason (the Finance Officer is told why); approving needs no note.
 */
function QuickApprovals({ items, openLink, onDecided }: {
  items: SupplierInvoice[]
  openLink: (invoice: SupplierInvoice) => string
  onDecided: (updated: SupplierInvoice) => void
}) {
  // Decided rows stay in their place, marked done, until the page is opened again, so the list never jumps.
  const [kept, setKept] = useState<SupplierInvoice[]>([])
  const [order, setOrder] = useState<number[]>(() => items.map(item => item.id))
  useEffect(() => {
    setOrder(current => {
      const added = items.filter(item => !current.includes(item.id)).map(item => item.id)
      return added.length ? [...current, ...added] : current
    })
  }, [items])
  const byId = new Map([...kept, ...items].map(item => [item.id, item]))
  const rows = order.map(id => byId.get(id)).filter((item): item is SupplierInvoice => item !== undefined)
  // Matched invoices no longer wait for the CEO; the list shows only older ones still waiting, and is hidden when empty.
  if (rows.length === 0) return null
  return <section className="quick-approvals" aria-label="Needs your approval">
    <header><h2>Needs your approval <span>({items.length})</span></h2></header>
    {<ul>{rows.map(invoice => <QuickApprovalRow key={invoice.id} invoice={invoice} openLink={openLink} onDecided={updated => {
        setKept(list => [...list.filter(item => item.id !== invoice.id), invoice])
        onDecided(updated)
      }}/>)}</ul>}
  </section>
}

function QuickApprovalRow({ invoice, openLink, onDecided }: {
  invoice: SupplierInvoice
  openLink: (invoice: SupplierInvoice) => string
  onDecided: (updated: SupplierInvoice) => void
}) {
  const authorizing = invoice.status === 'ReadyForAuthorization'
  const [mode, setMode] = useState<'approve' | 'reject' | null>(null)
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const reasonId = useId()
  async function decide(approve: boolean) {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      const updated = authorizing
        ? await financeApi.authorize(invoice.id)
        : await financeApi.ceoDecision(invoice.id, approve, approve ? 'Approved for payment' : reason.trim())
      setDone(!approve ? 'Rejected' : authorizing ? 'Authorized' : 'Approved')
      setMode(null)
      onDecided(updated)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setSaving(false)
    }
  }
  const tonnes = tonnesComparison(invoice)
  const warnings = [
    tonnes ? `Invoice ${tonnesText(invoice.tonnes!)}, ${tonnes}` : null,
    invoice.requiresTechnicalAcceptance && invoice.technicalAcceptanceStatus === 'Rejected'
      ? `The engineer rejected ${invoice.technicalAcceptanceRejectedCount} ${invoice.technicalAcceptanceRejectedCount === 1 ? 'delivery' : 'deliveries'}`
      : null,
  ].filter(Boolean)
  const approveLabel = authorizing ? 'Authorize' : 'Approve'
  return <li className={`quick-row ${done ? 'done' : ''} ${done === 'Rejected' ? 'rejected' : ''}`}>
    <div className="quick-info">
      <Link to={openLink(invoice)}><strong>{invoiceQuantityText(invoice)}</strong></Link>
      <small>{invoice.supplierName} · {invoice.projectName}</small>
      {warnings.map(text => <small key={text} className="quick-warning">{text}</small>)}
    </div>
    <b className="quick-amount">{money(invoice.amount)}</b>
    <div className="quick-actions">
      {done
        ? <span className="quick-done" role="status">{done === 'Rejected' ? '✕' : '✓'} {done}</span>
        : mode === 'approve'
          ? <>
            <button type="button" className="lav-button primary" disabled={saving} onClick={() => void decide(true)}>{saving ? 'Saving…' : 'Confirm'}</button>
            <button type="button" className="lav-button secondary" disabled={saving} onClick={() => { setMode(null); setError(null) }}>Cancel</button>
          </>
          : <>
            <button type="button" className="lav-button primary" disabled={saving || mode === 'reject'} onClick={() => { setMode('approve'); setError(null) }}>{approveLabel}</button>
            {!authorizing && <button type="button" className="lav-button danger-outline" disabled={saving || mode === 'reject'} onClick={() => { setMode('reject'); setReason(''); setError(null) }}>Reject</button>}
          </>}
    </div>
    {(mode === 'reject' || error) && <div className="quick-below">
      {mode === 'reject' && <form className="quick-reject" onSubmit={event => { event.preventDefault(); void decide(false) }}>
        <label htmlFor={reasonId}>Why is it not approved? The Finance Officer is told.</label>
        <input id={reasonId} autoFocus required minLength={3} maxLength={1000} disabled={saving} value={reason} onChange={event => setReason(event.currentTarget.value)}/>
        <div>
          <button type="submit" className="lav-button danger" disabled={saving || reason.trim().length < 3}>{saving ? 'Saving…' : 'Confirm rejection'}</button>
          <button type="button" className="lav-button secondary" disabled={saving} onClick={() => { setMode(null); setError(null) }}>Cancel</button>
        </div>
      </form>}
      {error && <p className="quick-error" role="alert">{error}</p>}
    </div>}
  </li>
}

interface MpesaFormState { channel: MpesaChannel; paybillNumber: string; accountNumber: string; tillNumber: string; phoneNumber: string; cost: string }

function mpesaFormFor(amount: number, supplier?: PaymentAuthorization['supplierMpesa']): MpesaFormState {
  const channel: MpesaChannel = supplier?.paybillNumber ? 'Paybill' : supplier?.tillNumber ? 'Till' : 'SendMoney'
  return {
    channel,
    paybillNumber: supplier?.paybillNumber ?? '',
    accountNumber: supplier?.paybillAccount ?? '',
    tillNumber: supplier?.tillNumber ?? '',
    phoneNumber: supplier?.phoneNumber ?? '',
    cost: String(mpesaCharge(channel, amount).charge),
  }
}

/** The standard charge, and whether the entered one is allowed (0 up to the standard charge). */
function mpesaCostCheck(amount: number, form: MpesaFormState) {
  const standard = mpesaCharge(form.channel, amount)
  const cost = form.cost.trim() === '' ? NaN : Number(form.cost)
  const valid = Number.isFinite(cost) && cost >= 0 && cost <= standard.charge
  return { standard, cost: valid ? cost : null }
}

/**
 * M-Pesa details of a payment or handover: Paybill, Till or Send Money, where it goes (for a supplier), and the
 * transaction cost, filled from Safaricom's charges. The cost may be lowered to what the M-Pesa message shows.
 */
function MpesaPaymentFields({ amount, value, onChange, showDestination }: {
  amount: number
  value: MpesaFormState
  onChange: (next: MpesaFormState) => void
  showDestination: boolean
}) {
  const { standard, cost } = mpesaCostCheck(amount, value)
  const set = (key: keyof MpesaFormState) => (event: { target: { value: string } }) => onChange({ ...value, [key]: event.target.value })
  return <fieldset className="mpesa-fields">
    <legend>M-Pesa</legend>
    <label><span>Sent by</span><select value={value.channel} onChange={event => {
      const channel = event.target.value as MpesaChannel
      onChange({ ...value, channel, cost: String(mpesaCharge(channel, amount).charge) })
    }}>{MpesaChannels.map(channel => <option key={channel} value={channel}>{mpesaChannelLabels[channel]}</option>)}</select></label>
    {showDestination && value.channel === 'Paybill' && <div className="mpesa-fields-pair">
      <label><span>Paybill number</span><input inputMode="numeric" maxLength={10} value={value.paybillNumber} onChange={set('paybillNumber')}/></label>
      <label><span>Account number</span><input maxLength={50} value={value.accountNumber} onChange={set('accountNumber')}/></label>
    </div>}
    {showDestination && value.channel === 'Till' && <label><span>Till number</span><input inputMode="numeric" maxLength={10} value={value.tillNumber} onChange={set('tillNumber')}/></label>}
    {showDestination && value.channel === 'SendMoney' && <label><span>Phone number</span><input type="tel" maxLength={30} value={value.phoneNumber} onChange={set('phoneNumber')}/></label>}
    {value.channel === 'Till'
      ? <p className="mpesa-fields-note">Paying a Till is free for the payer. No transaction cost.</p>
      : <label><span>Transaction cost (KES)</span>
        <input type="number" min="0" max={standard.charge} step="0.01" required value={value.cost} onChange={set('cost')} aria-invalid={cost === null}/>
        <small className={cost === null ? 'mpesa-fields-error' : ''}>
          {cost === null
            ? `Enter 0 to ${money(standard.charge)}. M-Pesa charges at most ${money(standard.charge)} for this amount.`
            : `Safaricom's charge is ${money(standard.charge)}. Lower it only if the M-Pesa message shows less.`}
        </small>
      </label>}
    {standard.transactions > 1 && <p className="mpesa-fields-note">Sent as {standard.transactions} M-Pesa transactions (at most KES 250,000 each).</p>}
    <div className="ops-payment-lock mpesa-total"><span>Total from the cash account</span><strong>{money(amount + (cost ?? 0))}</strong></div>
  </fieldset>
}

function FinancePaymentActions({ authorizations, overdueOnly, run }: { authorizations: PaymentAuthorization[]; overdueOnly: boolean; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [form, setForm] = useState({ method: 'BankTransfer', reference: '', evidence: '', cashAccount: '' })
  const [mpesa, setMpesa] = useState<MpesaFormState>(() => mpesaFormFor(0))
  const [cashAccounts, setCashAccounts] = useState<CashAccount[]>([])
  const [cashAccountLoading, setCashAccountLoading] = useState(false)
  const [cashAccountError, setCashAccountError] = useState<string | null>(null)
  const selected = authorizations.find(item => item.id === selectedId)
  const selectedProjectId = selected?.projectId ?? null
  const unpaid = authorizations.filter(item => !item.isPaid)
  const isMpesa = form.method === 'MPesa'
  const mpesaCost = selected && isMpesa ? mpesaCostCheck(selected.amount, mpesa).cost : 0

  useEffect(() => {
    if (selectedProjectId === null) return
    const controller = new AbortController()
    cashAccountsApi.list(selectedProjectId, controller.signal)
      .then(setCashAccounts)
      .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setCashAccountError(messageOf(cause)) })
      .finally(() => { if (!controller.signal.aborted) setCashAccountLoading(false) })
    return () => controller.abort()
  }, [selectedProjectId])

  function submit(authorization: PaymentAuthorization) {
    const reference = form.reference.trim()
    void run(() => financeApi.pay(authorization.id, {
      method: form.method,
      externalReference: reference || null,
      evidenceReference: form.evidence.trim() || null,
      cashAccountId: form.cashAccount ? Number(form.cashAccount) : null,
      ...(isMpesa ? {
        mpesaChannel: mpesa.channel,
        mpesaPaidTo: mpesaPaidToText(mpesa.channel, {
          paybillNumber: mpesa.paybillNumber.replace(/\s+/g, ''), accountNumber: mpesa.accountNumber.trim(),
          tillNumber: mpesa.tillNumber.replace(/\s+/g, ''), phoneNumber: mpesa.phoneNumber.trim(),
        }),
        transactionCost: mpesaCost,
      } : {}),
    }), reference ? `Payment recorded with external reference ${reference}.` : 'Payment recorded.').then(saved => { if (saved) setSelectedId(null) })
  }

  return <section className="lav-panel ops-panel">
    <header className="lav-panel-head"><div><span className="lav-kicker">READY TO PAY</span><h2>{overdueOnly ? 'Overdue payment tasks' : 'Authorized payments'}</h2></div>{overdueOnly && <Link to="/finance?section=authorized">All authorized payments</Link>}</header>
    <div className="ops-issue-grid">
      {unpaid.map(item => (
        <article key={item.id}>
          <div><span>{item.projectName}</span><b>{item.supplierName}</b><strong>{money(item.amount)}</strong></div>
          <p>Authorized by {item.authorizedByName}</p>
          <button type="button" className="lav-button primary" onClick={() => { setCashAccounts([]); setCashAccountError(null); setCashAccountLoading(true); setSelectedId(item.id); setForm({ method: 'BankTransfer', reference: '', evidence: '', cashAccount: '' }); setMpesa(mpesaFormFor(item.amount, item.supplierMpesa)) }}>Record payment</button>
        </article>
      ))}
      {unpaid.length === 0 && <Empty>{overdueOnly ? 'No payment task is overdue.' : 'No authorized payment is waiting.'}</Empty>}
    </div>
    {selected && <div className="ops-modal-wrap" role="presentation">
      <button type="button" className="ops-modal-backdrop" aria-label="Close payment form" onClick={() => setSelectedId(null)}/>
      <form className="lav-panel ops-form ops-modal" onSubmit={event => { event.preventDefault(); submit(selected) }}>
        <header><div><span className="lav-kicker">PAYMENT</span><h2>Record approved payment</h2><p>{selected.supplierName} · {selected.projectName}</p></div><button type="button" className="ops-modal-close" onClick={() => setSelectedId(null)}>×</button></header>
        <div className="ops-payment-lock"><span>Authorized amount</span><strong>{money(selected.amount)}</strong></div>
        {cashAccountError && <Notice tone="error">Cash accounts could not be loaded: {cashAccountError}</Notice>}
        <label><span>Cash account</span><select required={cashAccounts.length > 0} disabled={cashAccountLoading || Boolean(cashAccountError)} value={form.cashAccount} onChange={event => setForm({ ...form, cashAccount: event.target.value })}><option value="">{cashAccountLoading ? 'Loading accounts…' : cashAccounts.length ? 'Choose cash account' : 'No approved cash account'}</option>{cashAccounts.map(account => <option key={account.id} value={account.id}>{account.name} · {money(account.balance)}</option>)}</select></label>
        <label><span>Payment method</span><select value={form.method} onChange={event => setForm({ ...form, method: event.target.value })}><option value="BankTransfer">Bank transfer</option><option value="MPesa">M-Pesa</option><option value="Cheque">Cheque</option><option value="Cash">Cash</option></select></label>
        {isMpesa && <MpesaPaymentFields amount={selected.amount} value={mpesa} onChange={setMpesa} showDestination/>}
        <label><span>{isMpesa ? 'M-Pesa transaction code (optional)' : 'External transaction reference (optional)'}</span><input maxLength={100} value={form.reference} onChange={event => setForm({ ...form, reference: event.target.value })} placeholder={isMpesa ? 'For example SLK8ABC123' : 'Bank, M-Pesa or cheque reference'}/></label>
        <label><span>Evidence reference (optional)</span><input maxLength={500} value={form.evidence} onChange={event => setForm({ ...form, evidence: event.target.value })} placeholder="Receipt or confirmation number"/></label>
        <div className="ops-buttons"><button type="button" className="lav-button secondary" onClick={() => setSelectedId(null)}>Cancel</button><button className="lav-button primary" disabled={cashAccountLoading || Boolean(cashAccountError) || (cashAccounts.length > 0 && !form.cashAccount) || (isMpesa && mpesaCost === null)}>Record payment</button></div>
      </form>
    </div>}
  </section>
}

export function LivePettyCashView({ currentUser }: { currentUser: CurrentUser }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [items, setItems] = useState<PettyCashRequest[]>([])
  const [projectSummaries, setProjectSummaries] = useState<ProjectSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [requestOpen, setRequestOpen] = useState(searchParams.get('new') === '1')
  const role = currentUser.role
  const sectionedPettyCash = role === 'Finance Officer' || role === 'Contractor'
  const requestedView = searchParams.get('view')
  const differencesOnly = role === 'CEO' && requestedView === 'differences'
  const view = requestedView === 'waiting' || requestedView === 'closed' ? requestedView : 'action'

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([
      everyPage<PettyCashRequest>(page => pettyCashApi.list(controller.signal, { page, pageSize: 100 })),
      role === 'Contractor'
        ? Promise.all(currentUser.projects.map(project => projectsApi.getSummary(project.id, controller.signal)))
        : Promise.resolve([]),
    ]).then(([result, summaries]) => {
      setItems(result)
      setProjectSummaries(summaries)
      setError(null)
    }).catch(requestError => {
      if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) setError(messageOf(requestError))
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [currentUser.projects, refresh, role])

  // One action at a time (see the finance desk): a second click while saving is ignored, and old messages clear.
  const actionBusy = useRef(false)
  const run = async (action: () => Promise<unknown>, text: string) => {
    if (actionBusy.current) return false
    actionBusy.current = true
    setNotice(null); setError(null)
    try { await action(); setNotice(text); setRefresh(value => value + 1); return true }
    catch (requestError) { setError(messageOf(requestError)); return false }
    finally { actionBusy.current = false }
  }

  const canAct = (item: PettyCashRequest) => {
    if (role === 'Finance Officer') return item.status === 'PendingFinanceApproval' || item.status === 'Approved' || item.status === 'ReconciliationSubmitted'
    if (role !== 'Contractor' || item.requestedByUserId !== currentUser.id || item.status !== 'Disbursed') return false
    return true
  }
  const visibleItems = sectionedPettyCash ? items.filter(item => {
    const closed = item.status === 'Rejected' || item.status === 'Reconciled'
    if (view === 'action') return canAct(item)
    if (view === 'closed') return closed
    return !closed && !canAct(item)
  }) : differencesOnly ? items.filter(hasCashDifference) : items

  if (loading) return <Loading>Loading petty cash records…</Loading>
  return <div className="lav-view ops-view petty-cash-view money-view">
    <header className="lav-page-head"><div><h1>{differencesOnly ? 'Cash reconciliation differences' : 'Petty cash'}</h1></div>{differencesOnly && <Link to="/petty-cash">All petty cash records</Link>}{role === 'Contractor' && <button type="button" className="lav-button secondary" onClick={() => setRequestOpen(value => !value)}>{requestOpen ? 'Close form' : 'New request'}</button>}</header>
    {error && <Notice tone="error">{error}</Notice>}{notice && <Notice tone="success">{notice}</Notice>}
    {role === 'Contractor' && requestOpen && <PettyCashRequestForm summaries={projectSummaries} run={run} onSaved={() => setRequestOpen(false)}/>}
    {sectionedPettyCash && <nav className="ops-action-nav petty-cash-section-nav" aria-label="Petty cash sections">
      <button type="button" className={view === 'action' ? 'active' : ''} aria-current={view === 'action' ? 'page' : undefined} onClick={() => setSearchParams({}, { replace: true })}>Needs action</button>
      <button type="button" className={view === 'waiting' ? 'active' : ''} aria-current={view === 'waiting' ? 'page' : undefined} onClick={() => setSearchParams({ view: 'waiting' }, { replace: true })}>Waiting</button>
      <button type="button" className={view === 'closed' ? 'active' : ''} aria-current={view === 'closed' ? 'page' : undefined} onClick={() => setSearchParams({ view: 'closed' }, { replace: true })}>Closed</button>
    </nav>}
    <section className="lav-panel ops-panel flat-list-panel"><header className="lav-panel-head"><div><h2>{sectionedPettyCash ? view === 'action' ? 'Needs action' : view === 'waiting' ? 'Waiting' : 'Closed records' : 'Petty cash records'}</h2></div><strong>{visibleItems.length} record{visibleItems.length === 1 ? '' : 's'}</strong></header>
      {visibleItems.length ? <div className="flat-record-list">{visibleItems.map(item => <PettyCashCard key={item.id} item={item} currentUser={currentUser} run={run}/>)}</div> : <Empty>No petty cash record in this section.</Empty>}
    </section>
  </div>
}

function PettyCashRequestForm({ summaries, run, onSaved }: { summaries: ProjectSummary[]; run: (action: () => Promise<unknown>, text: string) => Promise<boolean>; onSaved: () => void }) {
  const [form, setForm] = useState({ projectId: '', costCodeId: '', purpose: '', amount: '', neededByDate: '' })
  const selected = summaries.find(item => item.project.id === Number(form.projectId))
  return <form className="lav-panel ops-form" onSubmit={event => { event.preventDefault(); void run(() => pettyCashApi.create({ projectId: Number(form.projectId), costCodeId: Number(form.costCodeId), purpose: form.purpose, amount: Number(form.amount), neededByDate: form.neededByDate }), 'Petty-cash request submitted.').then(saved => { if (saved) { setForm({ projectId: '', costCodeId: '', purpose: '', amount: '', neededByDate: '' }); onSaved() } }) }}>
    <h2>Request petty cash</h2><p>Maximum KES 100,000</p>
    <div className="ops-fields"><label><span>Project</span><select required value={form.projectId} onChange={event => setForm({ ...form, projectId: event.target.value, costCodeId: '' })}><option value="">Choose project</option>{summaries.map(item => <option key={item.project.id} value={item.project.id}>{item.project.name}</option>)}</select></label><label><span>Budget area</span><select required disabled={!selected} value={form.costCodeId} onChange={event => setForm({ ...form, costCodeId: event.target.value })}><option value="">Choose budget area</option>{selected?.costCodes.filter(item => item.isActive).map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select></label></div>
    <div className="ops-fields"><label><span>Amount</span><input type="number" min="1" max="100000" step="0.01" required value={form.amount} onChange={event => setForm({ ...form, amount: event.target.value })}/></label><label><span>Needed by</span><input type="date" required value={form.neededByDate} onChange={event => setForm({ ...form, neededByDate: event.target.value })}/></label></div>
    <label><span>Purpose of the money</span><input minLength={3} maxLength={500} required value={form.purpose} onChange={event => setForm({ ...form, purpose: event.target.value })} placeholder="What will this cash pay for?"/></label><button className="lav-button primary">Send to Finance</button>
  </form>
}

function PettyCashCard({ item, currentUser, run }: { item: PettyCashRequest; currentUser: CurrentUser; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const [open, setOpen] = useState<'decision' | 'disburse' | 'confirm' | 'reconcile' | 'review' | null>(null)
  const role = currentUser.role
  const tone = item.status === 'Reconciled' ? 'complete' : item.status === 'Rejected' ? 'danger' : 'pending'
  const neededBy = new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${item.neededByDate}T00:00:00`))
  const handover = item.disbursement
    ? `Handed to ${item.disbursement.recipientName}: ${money(item.disbursement.amount)} by ${item.disbursement.mpesaChannel ? `M-Pesa ${mpesaChannelLabels[item.disbursement.mpesaChannel]}` : item.disbursement.method}${item.disbursement.transactionCost > 0 ? ` (+ ${money(item.disbursement.transactionCost)} M-Pesa charge)` : ''}${item.disbursement.externalReference !== item.disbursement.disbursementNumber.toUpperCase() ? ` · ${item.disbursement.externalReference}` : ''}`
    : null
  const receipt = item.receiptConfirmation ? `Receipt confirmed by ${item.receiptConfirmation.confirmedByName} · ${when(item.receiptConfirmation.confirmedAt)}` : null
  const accounted = item.latestReconciliation
    ? `Accounted: ${money(item.latestReconciliation.amountSpent)} spent + ${money(item.latestReconciliation.amountReturned)} returned · ${item.latestReconciliation.status}`
    : null
  // The latest thing that happened, in one line; the earlier steps are under "View details".
  const latest = accounted ?? receipt ?? handover
    ?? (item.status === 'Rejected' ? `Not approved${item.financeDecisionAt ? ` · ${when(item.financeDecisionAt)}` : ''}`
      : item.amountApproved ? `Approved ${money(item.amountApproved)}${item.financeDecisionAt ? ` · ${when(item.financeDecisionAt)}` : ''}` : null)
  return <article className="flat-record">
    <div className="flat-record-head"><h3>{item.purpose}</h3><span className={`flat-status ${tone}`}>{statusText('PettyCash', item.status)}</span></div>
    <FlatMeta items={[item.projectName, `${money(item.amountRequested)} requested`, `Needed ${neededBy}`, `By ${item.requestedByName}`]}/>
    {latest && <p className={`flat-record-outcome ${item.status === 'Rejected' ? 'danger' : ''}`}>{latest}{item.status === 'Rejected' && item.financeDecisionNotes && <q>{item.financeDecisionNotes}</q>}</p>}
    <div className="flat-record-actions">
      {role === 'Finance Officer' && item.status === 'PendingFinanceApproval' && <button className="lav-button primary" onClick={() => setOpen('decision')}>Review request</button>}
      {role === 'Finance Officer' && item.status === 'Approved' && <button className="lav-button primary" onClick={() => setOpen('disburse')}>Record handover</button>}
      {role === 'Contractor' && item.status === 'Disbursed' && item.requestedByUserId === currentUser.id && !item.receiptConfirmation && <button className="lav-button primary" onClick={() => setOpen('confirm')}>Confirm receipt</button>}
      {role === 'Contractor' && item.status === 'Disbursed' && item.requestedByUserId === currentUser.id && item.receiptConfirmation && <button className="lav-button primary" onClick={() => setOpen('reconcile')}>Submit receipts</button>}
      {role === 'Finance Officer' && item.status === 'ReconciliationSubmitted' && <button className="lav-button primary" onClick={() => setOpen('review')}>Review evidence</button>}
    </div>
    {open === 'decision' && <PettyCashDecision item={item} close={() => setOpen(null)} run={run}/>}
    {open === 'disburse' && <PettyCashDisbursementForm item={item} close={() => setOpen(null)} run={run}/>}
    {open === 'confirm' && <PettyCashReceiptForm item={item} close={() => setOpen(null)} run={run}/>}
    {open === 'reconcile' && <PettyCashReconciliationForm item={item} close={() => setOpen(null)} run={run}/>}
    {open === 'review' && <PettyCashReview item={item} close={() => setOpen(null)} run={run}/>}
    <details className="flat-record-details">
      <summary>View details</summary>
      <div className="flat-detail-body">
        <dl className="flat-facts">
          <div><dt>Request number</dt><dd>{item.requestNumber}</dd></div>
          <div><dt>Budget area</dt><dd>{item.costCode} · {item.costCodeName}</dd></div>
          <div><dt>Requested</dt><dd>{money(item.amountRequested)} · {when(item.requestedAt)}</dd></div>
          <div><dt>Approved</dt><dd>{item.amountApproved ? money(item.amountApproved) : 'Waiting'}{item.financeApprovedByName ? ` · ${item.financeApprovedByName}` : ''}</dd></div>
          <div><dt>Needed by</dt><dd>{neededBy}</dd></div>
          <div><dt>Evidence</dt><dd>{item.latestReconciliation?.evidenceReference ?? item.disbursement?.evidenceReference ?? 'Waiting'}</dd></div>
        </dl>
        {item.financeDecisionNotes && <p className="flat-note"><b>Decision note:</b> {item.financeDecisionNotes}</p>}
        {handover && <p className="flat-note">{handover}</p>}
        {receipt && <p className="flat-note">{receipt}</p>}
        {accounted && <p className="flat-note">{accounted}</p>}
      </div>
    </details>
  </article>
}

function PettyCashPurpose({ item }: { item: PettyCashRequest }) {
  return <div className="petty-cash-purpose"><span>Purpose</span><strong>{item.purpose}</strong></div>
}

function PettyCashDecision({ item, close, run }: { item: PettyCashRequest; close: () => void; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const [amount, setAmount] = useState(String(item.amountRequested)); const [notes, setNotes] = useState('')
  const decide = (approve: boolean) => void run(() => pettyCashApi.decide(item.id, { approve, amountApproved: approve ? Number(amount) : null, notes }), approve ? 'Petty cash approved.' : 'Petty cash rejected.').then(saved => { if (saved) close() })
  return <div className="petty-cash-inline"><PettyCashPurpose item={item}/><label><span>Approved amount</span><input type="number" min="1" max={item.amountRequested} step="0.01" value={amount} onChange={event => setAmount(event.target.value)}/></label><label><span>Decision notes</span><input required minLength={3} value={notes} onChange={event => setNotes(event.target.value)}/></label><div className="ops-buttons"><button className="lav-button secondary" disabled={notes.trim().length < 3} onClick={() => decide(false)}>Reject</button><button className="lav-button primary" disabled={notes.trim().length < 3} onClick={() => decide(true)}>Approve</button><button className="lav-button secondary" onClick={close}>Cancel</button></div></div>
}

function PettyCashDisbursementForm({ item, close, run }: { item: PettyCashRequest; close: () => void; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const amount = item.amountApproved ?? item.amountRequested
  const [form, setForm] = useState({ method: 'MPesa', recipient: item.requestedByName, acknowledgement: '', evidence: '', cashAccount: '' })
  const [mpesa, setMpesa] = useState<MpesaFormState>(() => ({ ...mpesaFormFor(amount), channel: 'SendMoney', cost: String(mpesaCharge('SendMoney', amount).charge) }))
  const [cashAccounts, setCashAccounts] = useState<CashAccount[]>([])
  const [cashAccountLoading, setCashAccountLoading] = useState(true)
  const [cashAccountError, setCashAccountError] = useState<string | null>(null)
  const isMpesa = form.method === 'MPesa'
  const mpesaCost = isMpesa ? mpesaCostCheck(amount, mpesa).cost : 0

  useEffect(() => {
    const controller = new AbortController()
    cashAccountsApi.list(item.projectId, controller.signal)
      .then(setCashAccounts)
      .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setCashAccountError(messageOf(cause)) })
      .finally(() => { if (!controller.signal.aborted) setCashAccountLoading(false) })
    return () => controller.abort()
  }, [item.projectId])

  return <form className="petty-cash-inline" onSubmit={event => { event.preventDefault(); void run(() => pettyCashApi.disburse(item.id, { method: form.method, recipientName: form.recipient, recipientAcknowledgementReference: form.acknowledgement, evidenceReference: form.evidence, cashAccountId: form.cashAccount ? Number(form.cashAccount) : null, ...(isMpesa ? { mpesaChannel: mpesa.channel, transactionCost: mpesaCost } : {}) }), 'Petty-cash handover recorded.').then(saved => { if (saved) close() }) }}>
    <PettyCashPurpose item={item}/>
    {cashAccountError && <Notice tone="error">Cash accounts could not be loaded: {cashAccountError}</Notice>}
    <label><span>Cash account</span><select required={cashAccounts.length > 0} disabled={cashAccountLoading || Boolean(cashAccountError)} value={form.cashAccount} onChange={event => setForm({ ...form, cashAccount: event.target.value })}><option value="">{cashAccountLoading ? 'Loading accounts…' : cashAccounts.length ? 'Choose cash account' : 'No approved cash account'}</option>{cashAccounts.map(account => <option key={account.id} value={account.id}>{account.name} · {money(account.balance)}</option>)}</select></label>
    <label><span>Method</span><select value={form.method} onChange={event => setForm({ ...form, method: event.target.value })}><option value="MPesa">M-Pesa</option><option value="BankTransfer">Bank transfer</option><option value="Cheque">Cheque</option><option value="Cash">Cash</option></select></label>
    {isMpesa && <MpesaPaymentFields amount={amount} value={mpesa} onChange={setMpesa} showDestination={false}/>}
    <label><span>Recipient</span><input required minLength={3} value={form.recipient} onChange={event => setForm({ ...form, recipient: event.target.value })}/></label>
    <label><span>Recipient acknowledgement</span><input required minLength={3} value={form.acknowledgement} onChange={event => setForm({ ...form, acknowledgement: event.target.value })} placeholder="Signed voucher, PIN or message reference"/></label>
    <label><span>Cash-out evidence</span><input required minLength={3} value={form.evidence} onChange={event => setForm({ ...form, evidence: event.target.value })}/></label>
    <div className="ops-buttons"><button className="lav-button secondary" type="button" onClick={close}>Cancel</button><button className="lav-button primary" disabled={cashAccountLoading || Boolean(cashAccountError) || (cashAccounts.length > 0 && !form.cashAccount) || (isMpesa && mpesaCost === null)}>Record handover</button></div>
  </form>
}

function PettyCashReceiptForm({ item, close, run }: { item: PettyCashRequest; close: () => void; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const [notes, setNotes] = useState('')
  const amount = item.disbursement?.amount ?? 0
  return <form className="petty-cash-inline" onSubmit={event => { event.preventDefault(); void run(() => pettyCashApi.confirmReceipt(item.id, { amountReceived: amount, notes: notes.trim() || null }), 'Receipt confirmed.').then(saved => { if (saved) close() }) }}><PettyCashPurpose item={item}/><p>Amount received: <strong>{money(amount)}</strong></p><label><span>Note (optional)</span><input maxLength={500} value={notes} onChange={event => setNotes(event.target.value)}/></label><div className="ops-buttons"><button className="lav-button secondary" type="button" onClick={close}>Cancel</button><button className="lav-button primary">Confirm receipt</button></div></form>
}

function PettyCashReconciliationForm({ item, close, run }: { item: PettyCashRequest; close: () => void; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const total = item.disbursement?.amount ?? 0; const [form, setForm] = useState({ spent: '', returned: '', evidence: '', returnReference: '', notes: '' })
  return <form className="petty-cash-inline" onSubmit={event => { event.preventDefault(); void run(() => pettyCashApi.reconcile(item.id, { amountSpent: Number(form.spent), amountReturned: Number(form.returned), evidenceReference: form.evidence, returnReference: form.returnReference || null, notes: form.notes }), 'Receipts and returned balance sent to Finance.').then(saved => { if (saved) close() }) }}><PettyCashPurpose item={item}/><p>Account for the complete {money(total)} disbursement.</p><div className="ops-fields"><label><span>Spent</span><input type="number" min="0" max={total} step="0.01" required value={form.spent} onChange={event => setForm({ ...form, spent: event.target.value })}/></label><label><span>Returned</span><input type="number" min="0" max={total} step="0.01" required value={form.returned} onChange={event => setForm({ ...form, returned: event.target.value })}/></label></div><label><span>Receipt bundle reference</span><input required minLength={3} value={form.evidence} onChange={event => setForm({ ...form, evidence: event.target.value })}/></label><label><span>Cash-return reference</span><input value={form.returnReference} onChange={event => setForm({ ...form, returnReference: event.target.value })}/></label><label><span>How the money was used</span><input required minLength={3} maxLength={1000} value={form.notes} onChange={event => setForm({ ...form, notes: event.target.value })}/></label><div className="ops-buttons"><button className="lav-button secondary" type="button" onClick={close}>Cancel</button><button className="lav-button primary">Submit accountability</button></div></form>
}

function PettyCashReview({ item, close, run }: { item: PettyCashRequest; close: () => void; run: (action: () => Promise<unknown>, text: string) => Promise<boolean> }) {
  const [notes, setNotes] = useState(''); const decide = (approve: boolean) => void run(() => pettyCashApi.reviewReconciliation(item.id, { approve, notes }), approve ? 'Petty cash reconciled and closed.' : 'Accountability returned for correction.').then(saved => { if (saved) close() })
  return <div className="petty-cash-inline"><PettyCashPurpose item={item}/><p>{item.latestReconciliation?.evidenceReference} · {money(item.latestReconciliation?.amountSpent ?? 0)} spent · {money(item.latestReconciliation?.amountReturned ?? 0)} returned</p>{item.latestReconciliation?.notes && <div className="petty-cash-purpose"><span>Recorded use</span><strong>{item.latestReconciliation.notes}</strong></div>}<label><span>Review notes</span><input minLength={3} required value={notes} onChange={event => setNotes(event.target.value)}/></label><div className="ops-buttons"><button className="lav-button secondary" disabled={notes.trim().length < 3} onClick={() => decide(false)}>Return</button><button className="lav-button primary" disabled={notes.trim().length < 3} onClick={() => decide(true)}>Reconcile and close</button><button className="lav-button secondary" onClick={close}>Cancel</button></div></div>
}

function controlEventLabel(item: ControlEvent) {
  const labels: Record<string, string> = {
    'Requisition:Requested': 'Material request created',
    'Requisition:StockReplenishmentRequested': 'Store restock requested',
    'Requisition:Revised': 'Material request revised',
    'Requisition:TechnicalCheckVerified': 'Material request verified',
    'Requisition:TechnicalRevisionRequired': 'Material request returned by Engineer',
    'Requisition:SupervisorApproved': 'Material request approved',
    'Requisition:SupervisorRejected': 'Material request rejected',
    'Requisition:SupervisorReturnedForRevision': 'Material request returned for changes',
    'SourcingRound:Created': 'Supplier sourcing opened',
    'SourcingRound:Awarded': 'Supplier quotation awarded',
    'SourcingRound:AwardCancelled': 'Supplier quotation award cancelled',
    'SourcingRound:Closed': 'Supplier sourcing closed',
    'SourcingRound:Cancelled': 'Supplier sourcing cancelled',
    'SourcingRound:Reopened': 'Supplier sourcing reopened',
    'PurchaseOrder:Created': 'Purchase order created',
    'PurchaseOrder:Submitted': 'Purchase order submitted',
    'PurchaseOrder:Approved': 'Purchase order approved',
    'PurchaseOrder:ReturnedToDraft': 'Purchase order returned for correction',
    'PurchaseOrder:Corrected': 'Purchase order corrected',
    'PurchaseOrder:Rejected': 'Purchase order rejected',
    'PurchaseOrder:Cancelled': 'Purchase order cancelled',
    'PurchaseOrder:Issued': 'Purchase order sent to supplier',
    'GoodsReceipt:GoodsReceived': 'Delivery received into store',
    'GoodsReceiptTechnicalAcceptance:DeliveryTechnicallyAccepted': 'Engineer accepted delivered material',
    'GoodsReceiptTechnicalAcceptance:DeliveryTechnicallyRejected': 'Engineer rejected delivered material',
    'MaterialIssue:MaterialIssued': 'Material issued to Contractor',
    'MaterialIssue:MaterialReceiptConfirmed': 'Contractor confirmed material received',
    'MaterialIssue:MaterialReceiptDisputed': 'Contractor disputed material received',
    'MaterialUsage:MaterialUsed': 'Material use recorded',
    'MaterialUsage:MaterialWastageRecorded': 'Material wastage recorded',
    'SupplierInvoice:InvoiceCaptured': 'Supplier invoice recorded',
    'SupplierInvoice:InvoiceMatched': 'Supplier invoice matched',
    'SupplierInvoice:InvoiceMatchedCeoException': 'Supplier invoice sent for CEO decision',
    'SupplierInvoice:InvoiceMismatch': 'Supplier invoice mismatch recorded',
    'SupplierInvoice:CeoExceptionApproved': 'Supplier invoice approved by CEO',
    'SupplierInvoice:CeoExceptionRejected': 'Supplier invoice rejected by CEO',
    'PaymentAuthorization:PaymentAuthorized': 'Supplier payment authorized',
    'Payment:PaymentExecuted': 'Supplier payment completed',
    'StockTransfer:TransferRequested': 'Store transfer requested',
    'StockTransfer:TransferDispatched': 'Store transfer dispatched',
    'StockTransfer:TransferReceived': 'Store transfer received',
    'StockTransfer:TransferDisputed': 'Store transfer disputed',
    'StockCount:StockCountSubmitted': 'Physical stock count submitted',
    'StockCount:StockCountApproved': 'Physical stock count approved',
    'StockCount:StockCountRejected': 'Physical stock count rejected',
    'PettyCashRequest:PettyCashRequested': 'Petty cash requested',
    'PettyCashRequest:PettyCashApproved': 'Petty cash approved',
    'PettyCashRequest:PettyCashRejected': 'Petty cash rejected',
    'PettyCashDisbursement:PettyCashDisbursed': 'Petty cash handed over',
    'PettyCashReceiptConfirmation:PettyCashReceiptConfirmed': 'Petty cash receipt confirmed',
    'PettyCashReconciliation:PettyCashAccountabilitySubmitted': 'Petty cash receipts submitted',
    'PettyCashReconciliation:PettyCashReconciled': 'Petty cash reconciled',
    'PettyCashReconciliation:PettyCashAccountabilityReturned': 'Petty cash receipts returned for correction',
  }
  return labels[`${item.entityType}:${item.eventType}`]
    ?? `${item.entityType.replaceAll(/([A-Z])/g, ' $1').trim()} ${item.eventType.replaceAll(/([A-Z])/g, ' $1').trim().toLowerCase()}`
}

function controlEventMaterial(item: ControlEvent) {
  const eventQuantity = item.eventQuantity ?? item.requestedQuantity
  if (!item.materialName || !item.materialUnit || eventQuantity === null) return null
  const quantity = new Intl.NumberFormat('en-KE', { maximumFractionDigits: 3 }).format(eventQuantity)
  return `${quantity} ${item.materialUnit} of ${item.materialName}`
}

function controlRecordTitle(item: ControlEvent) {
  if (item.materialName) return item.materialName
  if (item.entityType.startsWith('PettyCash')) return 'Petty cash'
  if (item.entityType === 'StockTransfer') return 'Store transfer'
  if (item.entityType === 'StockCount') return 'Physical stock count'
  return item.entityType.replaceAll(/([A-Z])/g, ' $1').trim()
}

function keyControlMilestones(items: ControlEvent[]) {
  const ordered = [...items].sort((left, right) => new Date(left.occurredAt).getTime() - new Date(right.occurredAt).getTime())
  const findFirst = (matches: (item: ControlEvent) => boolean) => ordered.find(matches)
  const findLast = (matches: (item: ControlEvent) => boolean) => [...ordered].reverse().find(matches)
  const candidates = [
    findFirst(item => item.entityType === 'Requisition' && ['Requested', 'StockReplenishmentRequested'].includes(item.eventType)),
    findLast(item => item.entityType === 'Requisition' && item.eventType === 'SupervisorApproved'),
    findLast(item => (item.entityType === 'PurchaseOrder' && ['Approved', 'Issued'].includes(item.eventType)) || (item.entityType === 'SourcingRound' && item.eventType === 'Awarded')),
    findLast(item => (item.entityType === 'GoodsReceipt' && item.eventType === 'GoodsReceived') || (item.entityType === 'MaterialIssue' && item.eventType === 'MaterialIssued')),
    findLast(item => item.entityType === 'GoodsReceiptTechnicalAcceptance' && ['DeliveryTechnicallyAccepted', 'DeliveryTechnicallyRejected'].includes(item.eventType)),
    findLast(item => item.entityType === 'MaterialUsage' && ['MaterialUsed', 'MaterialWastageRecorded'].includes(item.eventType)),
    findLast(item => (item.entityType === 'Payment' && item.eventType === 'PaymentExecuted') || (item.entityType === 'PaymentAuthorization' && item.eventType === 'PaymentAuthorized')),
  ].filter((item): item is ControlEvent => Boolean(item))

  if (candidates.length > 0) return [...new Map(candidates.map(item => [`${item.entityType}:${item.entityId}:${item.sequenceNumber}`, item])).values()]
  return ordered.slice(0, 6)
}

export function LiveAuditView() {
  const [events, setEvents] = useState<ControlEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [projectFilter, setProjectFilter] = useState('')
  const [selectedChainKey, setSelectedChainKey] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    everyPage<ControlEvent>(page => financeApi.controlEvents({ page, pageSize: 100 }, controller.signal))
      .then(result => { setEvents(result); setError(null) })
      .catch(error => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) setError(messageOf(error))
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [])
  useEffect(() => {
    if (selectedChainKey === null) return
    const previousOverflow = document.body.style.overflow
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelectedChainKey(null) }
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.body.style.overflow = previousOverflow
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [selectedChainKey])

  const projects = useMemo(() => {
    const options = new Map<number, string>()
    events.forEach(event => options.set(event.projectId, event.projectName))
    return [...options.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }, [events])
  const chains = useMemo(() => {
    const grouped = new Map<string, ControlEvent[]>()
    events
      .filter(event => !projectFilter || event.projectId === Number(projectFilter))
      .forEach(event => grouped.set(event.chainKey, [...(grouped.get(event.chainKey) ?? []), event]))
    return [...grouped.entries()]
      .map(([key, items]) => {
        const ordered = [...items].sort((left, right) => new Date(left.occurredAt).getTime() - new Date(right.occurredAt).getTime())
        return { key, ordered, first: ordered[0], latest: ordered[ordered.length - 1] }
      })
      .sort((left, right) => new Date(right.latest.occurredAt).getTime() - new Date(left.latest.occurredAt).getTime())
  }, [events, projectFilter])
  const selectedChain = chains.find(chain => chain.key === selectedChainKey)

  return <div className="lav-view ops-view">
    <header className="lav-page-head"><div><h1>Complete chain</h1></div>{!loading && <span className="lav-count-chip">{chains.length} records</span>}</header>
    {error && <Notice tone="error">{error}</Notice>}
    {loading ? <Loading>Loading control records…</Loading> : <>
      <div className="audit-record-toolbar">
        <label><span>Project</span><select value={projectFilter} onChange={event => setProjectFilter(event.currentTarget.value)}><option value="">All projects</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
      </div>
      <section className="lav-panel audit-chain-register">
        <ScrollableTable label="Control records">
          <div className="audit-chain-row head" aria-hidden="true"><span>Record</span><span>Project</span><span>Current stage</span><span>Last activity</span></div>
          {chains.map(chain => {
            const material = chain.ordered.map(controlEventMaterial).find(Boolean)
            return <button className="audit-chain-row" type="button" key={chain.key} onClick={() => setSelectedChainKey(chain.key)}>
              <span data-label="Record"><strong>{controlRecordTitle(chain.first)}</strong><small>{material ?? `${chain.ordered.length} recorded events`}</small></span>
              <span data-label="Project"><strong>{chain.first.projectName}</strong></span>
              <span data-label="Current stage"><strong>{controlEventLabel(chain.latest)}</strong></span>
              <span data-label="Last activity"><time>{when(chain.latest.occurredAt)}</time><i aria-hidden="true">Open →</i></span>
            </button>
          })}
          {!chains.length && !error && <Empty>No records found.</Empty>}
        </ScrollableTable>
      </section>
    </>}

    {selectedChain && (() => {
      const material = selectedChain.ordered.map(controlEventMaterial).find(Boolean)
      const milestones = keyControlMilestones(selectedChain.ordered)
      return <div className="ops-modal-wrap" role="presentation">
        <button type="button" className="ops-modal-backdrop" aria-label="Close record" onClick={() => setSelectedChainKey(null)}/>
        <section className="lav-panel ops-panel ops-record-card audit-chain-modal" role="dialog" aria-modal="true" aria-labelledby="audit-chain-title">
          <header className="ops-record-summary audit-chain-modal-head">
            <div>
              <span>{selectedChain.first.projectName}</span>
              <h2 id="audit-chain-title">{controlRecordTitle(selectedChain.first)}</h2>
              {material && <p>{material}</p>}
            </div>
            <div className="audit-chain-modal-controls">
              <div className="ops-record-status">
                <span>Current stage</span>
                <strong>{controlEventLabel(selectedChain.latest)}</strong>
                <small>{when(selectedChain.latest.occurredAt)}</small>
              </div>
              <button type="button" onClick={() => setSelectedChainKey(null)}>Close</button>
            </div>
          </header>

          <section className="ops-milestone-section">
            <h3>Key milestones</h3>
            <div className="ops-milestones">
              {milestones.map((item, index) => <article key={`${item.entityType}-${item.entityId}-${item.sequenceNumber}`}>
                <i>{index + 1}</i>
                <div>
                  <strong>{controlEventLabel(item)}</strong>
                  <span>{item.actorRole} · {when(item.occurredAt)}</span>
                </div>
              </article>)}
            </div>
          </section>

          <details className="ops-audit-details">
            <summary><span>Full audit history</span><strong>{selectedChain.ordered.length} events</strong></summary>
            <div className="ops-timeline">
              {selectedChain.ordered.map((item, index) => {
                const eventMaterial = controlEventMaterial(item)
                return <article key={`${item.entityType}-${item.entityId}-${item.sequenceNumber}`}>
                  <i>{index + 1}</i>
                  <div>
                    <span>{item.actorRole} · {item.actorName}</span>
                    <b>{controlEventLabel(item)}{eventMaterial ? `: ${eventMaterial}` : ''}</b>
                  </div>
                  <time>{when(item.occurredAt)}</time>
                </article>
              })}
            </div>
          </details>
        </section>
      </div>
    })()}
  </div>
}
