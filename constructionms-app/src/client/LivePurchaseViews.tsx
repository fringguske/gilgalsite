import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  ApiError,
  materialCatalogRequestsApi,
  materialsApi,
  purchaseOrdersApi,
  requisitionsApi,
  suppliersApi,
  type CurrentUser,
  type Material,
  type MaterialCatalogRequest,
  type PurchaseOrder,
  type PurchaseOrderStatus,
  type PriceBasis,
  type Requisition,
  type SupplierSummary,
} from './api'
import { statusText } from './statusLabels'
import { PaperworkLink } from './PurchasePaperworkView'
import './live-api.css'
import './flat-records.css'
import { FlatMeta } from './FlatRecord'
import { DecisionActions, ReviewFacts, ReviewQueue } from './ReviewQueue'
import { SimilarMaterials } from './SimilarMaterials'
import { tripsText } from '@/ConstructionMS.Application/Materials/Trips'

export interface LiveProcurementViewProps {
  currentUser: CurrentUser
}

export interface LivePurchaseOrdersViewProps {
  currentUser: CurrentUser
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

interface NoticeProps {
  tone?: 'error' | 'success' | 'neutral'
  children: ReactNode
}

type OrderAction =
  | 'submit'
  | 'approve'
  | 'issue'
  | 'return'
  | 'reject'
  | 'cancel'
  | 'correct'
  | null

const liveOrderStatuses: PurchaseOrderStatus[] = [
  'Draft',
  'Submitted',
  'Approved',
  'Issued',
]

function Notice({ tone = 'neutral', children }: NoticeProps) {
  return (
    <div className={`lav-notice ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  )
}

function LoadingBlock({ label }: { label: string }) {
  return (
    <div className="lav-loading" role="status" aria-live="polite">
      <span className="loading-spinner" aria-hidden="true" />
      <p>{label}</p>
    </div>
  )
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="lav-empty">
      <span aria-hidden="true" />
      <h3>{title}</h3>
      <p>{detail}</p>
    </div>
  )
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) return error.message
  return 'Something went wrong. Please try again.'
}

function formatNumber(value: number, digits = 2): string {
  return new Intl.NumberFormat('en-KE', { maximumFractionDigits: digits }).format(value)
}

function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'Not shown for this role'
  return new Intl.NumberFormat('en-KE', {
    style: 'currency',
    currency: 'KES',
    maximumFractionDigits: 0,
  }).format(value)
}

function formatDate(value: string | null | undefined): string {
  if (!value) return 'Not set'
  const date = new Date(`${value}T00:00:00`)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('en-KE', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(date)
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return 'Not set'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('en-KE', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date)
}

function localDate(daysFromToday = 0): string {
  const date = new Date()
  date.setDate(date.getDate() + daysFromToday)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function orderStatusLabel(status: PurchaseOrderStatus): string {
  const labels: Record<PurchaseOrderStatus, string> = {
    Draft: 'Draft',
    Submitted: 'Waiting for CEO',
    Approved: 'Approved',
    Issued: 'Sent to supplier',
    Rejected: 'Rejected',
    Cancelled: 'Cancelled',
  }
  return labels[status]
}

function statusTone(status: PurchaseOrderStatus): string {
  if (status === 'Approved' || status === 'Issued') return 'success'
  if (status === 'Rejected' || status === 'Cancelled') return 'danger'
  return 'pending'
}

function projectOptionsFrom(
  currentUser: CurrentUser,
  records: Array<{ projectId: number; projectName: string }>,
) {
  const projects = new Map<number, string>()
  currentUser.projects.forEach((project) => projects.set(project.id, project.name))
  records.forEach((record) => projects.set(record.projectId, record.projectName))
  return [...projects.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * The Finance Officer's buying page. Suppliers do not use this system, so price and delivery are
 * agreed with them directly; the order is recorded here, the CEO approves it and it goes to Stores.
 */
export function LiveProcurementView({ currentUser }: LiveProcurementViewProps) {
  const allowed = ['Finance Officer', 'CEO', 'Auditor'].includes(currentUser.role)
  const procurement = currentUser.role === 'Finance Officer'
  const [requisitions, setRequisitions] = useState<Requisition[]>([])
  const [orders, setOrders] = useState<PurchaseOrder[]>([])
  const [suppliers, setSuppliers] = useState<SupplierSummary[]>([])
  const [loading, setLoading] = useState(allowed)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [projectFilter, setProjectFilter] = useState('')

  useEffect(() => {
    if (!allowed) return

    const controller = new AbortController()

    Promise.all([
      everyPage<Requisition>(page => requisitionsApi.list({ page, pageSize: 100, status: 'Approved' }, controller.signal)),
      everyPage<PurchaseOrder>(page => purchaseOrdersApi.list({ page, pageSize: 100 }, controller.signal)),
      procurement
        ? everyPage<SupplierSummary>(page => suppliersApi.list({ page, pageSize: 100 }, controller.signal))
        : Promise.resolve([] as SupplierSummary[]),
    ])
      .then(([requisitionItems, orderItems, supplierItems]) => {
        setRequisitions(requisitionItems)
        setOrders(orderItems)
        setSuppliers(supplierItems)
        setError(null)
      })
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) {
          setError(errorMessage(requestError))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [allowed, procurement, refreshKey])

  // The request tracker already decides when the store is short and the Finance Officer has to buy.
  const toOrder = useMemo(() => {
    const ordered = new Set(orders.filter(order => liveOrderStatuses.includes(order.status)).map(order => order.requisitionId))
    return requisitions.filter(request => !ordered.has(request.id)
      && request.progress.state === 'InProgress'
      && request.progress.waitingOn === 'Finance Officer')
  }, [orders, requisitions])
  const visibleToOrder = toOrder.filter(request => !projectFilter || request.projectId === Number(projectFilter))
  const projects = useMemo(() => projectOptionsFrom(currentUser, toOrder), [currentUser, toOrder])
  const availableSuppliers = suppliers.filter(supplier => !supplier.isBlacklisted)

  if (!allowed) {
    return (
      <div className="lav-view">
        <header className="lav-page-head">
          <div>
            <h1>To order</h1>
          </div>
        </header>
        <EmptyState
          title="This workspace is not part of your role"
          detail="Buying is not available to this role."
        />
      </div>
    )
  }

  return (
    <div className="lav-view lav-procurement-view ceo-readable">
      <header className="lav-page-head">
        <div>
          <h1>To order</h1>
        </div>
        <span className="lav-count-chip">{visibleToOrder.length} to order</span>
      </header>

      {error && (
        <Notice tone="error">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              setLoading(true)
              setError(null)
              setRefreshKey((value) => value + 1)
            }}
          >
            Try again
          </button>
        </Notice>
      )}
      {notice && (
        <Notice tone="success">
          {notice}{' '}
          <button type="button" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </Notice>
      )}


      {loading ? (
        <LoadingBlock label="Loading requests to order…" />
      ) : (
        <section className="lav-panel flat-list-panel">
          <header className="lav-panel-head lav-request-toolbar">
            <div>
              <h2>Approved requests waiting for an order</h2>
            </div>
            <div className="lav-filter-row">
              <label>
                <span className="lav-visually-hidden">Filter by project</span>
                <select value={projectFilter} onChange={(event) => setProjectFilter(event.currentTarget.value)}>
                  <option value="">All projects</option>
                  {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                </select>
              </label>
            </div>
          </header>

          {procurement && availableSuppliers.length === 0 && (
            <Notice>Add the suppliers you buy from under Suppliers before placing an order.</Notice>
          )}
          {procurement && availableSuppliers.length > 0 && visibleToOrder.length > 0 && (
            <p className="flat-list-hint">Agree the price and delivery with the supplier, then record the order here.</p>
          )}

          <div className="flat-record-list">
            {visibleToOrder.length === 0 ? (
              <EmptyState
                title="Nothing to order"
                detail={projectFilter
                  ? 'Choose another project.'
                  : 'Approved requests the store cannot cover, and approved store restocks, appear here.'}
              />
            ) : (
              visibleToOrder.map((request) => (
                <OrderRequestCard
                  key={request.id}
                  requisition={request}
                  suppliers={availableSuppliers}
                  canOrder={procurement}
                  onPlaced={(order) => {
                    setOrders((current) => [order, ...current])
                    setNotice(`${order.purchaseOrderNumber} for ${order.supplierName} sent to the CEO for approval.`)
                  }}
                />
              ))
            )}
          </div>
        </section>
      )}
    </div>
  )
}

function OrderRequestCard({
  requisition,
  suppliers,
  canOrder,
  onPlaced,
}: {
  requisition: Requisition
  suppliers: SupplierSummary[]
  canOrder: boolean
  onPlaced: (order: PurchaseOrder) => void
}) {
  const [open, setOpen] = useState(false)

  return (
    <article className="flat-record">
      <div className="flat-record-head">
        <h3>{requisition.materialName}</h3>
        <span className="flat-status pending">Waiting for Finance Officer</span>
      </div>
      <FlatMeta items={[
        requisition.projectName,
        `${formatNumber(requisition.quantity)} ${requisition.materialUnit}`,
        requisition.requestType === 'StockReplenishment' ? 'Store restock' : 'Site request',
        `Needed ${formatDate(requisition.neededByDate)}`,
      ]}/>
      <p className="flat-record-outcome">Approved {formatDateTime(requisition.approvedAt)}</p>

      {open ? (
        <PlaceOrderForm
          requisition={requisition}
          suppliers={suppliers}
          onCancel={() => setOpen(false)}
          onPlaced={onPlaced}
        />
      ) : canOrder && (
        <div className="flat-record-actions">
          <button className="lav-button primary" type="button" disabled={suppliers.length === 0} onClick={() => setOpen(true)}>
            Order from a supplier
          </button>
        </div>
      )}

      <details className="flat-record-details">
        <summary>View details</summary>
        <div className="flat-detail-body">
          <dl className="flat-facts">
            <div><dt>Budget area</dt><dd>{requisition.costCode} · {requisition.costCodeName}</dd></div>
            <div><dt>Purpose</dt><dd>{requisition.purpose}</dd></div>
            <div><dt>Needed by</dt><dd>{formatDate(requisition.neededByDate)}</dd></div>
            <div><dt>Approved</dt><dd>{formatDateTime(requisition.approvedAt)}</dd></div>
          </dl>
        </div>
      </details>
    </article>
  )
}

function PlaceOrderForm({
  requisition,
  suppliers,
  onCancel,
  onPlaced,
}: {
  requisition: Requisition
  suppliers: SupplierSummary[]
  onCancel: () => void
  onPlaced: (order: PurchaseOrder) => void
}) {
  const [supplierId, setSupplierId] = useState('')
  const [unitPrice, setUnitPrice] = useState('')
  // A request in trips is priced per trip, or per tonne with the tonnes a trip usually carries.
  const byTrip = requisition.quantityUnit === 'Trips'
  const [priceBasis, setPriceBasis] = useState<PriceBasis>('PerTonne')
  const [pricePerTonne, setPricePerTonne] = useState('')
  const [tonnesPerTrip, setTonnesPerTrip] = useState('')
  const [expectedDeliveryDate, setExpectedDeliveryDate] = useState(localDate(7))
  const [deliveryLocation, setDeliveryLocation] = useState('')
  const [supplierReference, setSupplierReference] = useState('')
  const [notes, setNotes] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const supplier = suppliers.find((item) => item.id === Number(supplierId)) ?? null
  const perTonne = byTrip && priceBasis === 'PerTonne'
  const tonnePrice = Number(pricePerTonne)
  const tonnesEach = Number(tonnesPerTrip)
  // Priced per tonne, the price of a trip is an estimate: the invoice charges the tonnes actually delivered.
  const price = perTonne
    ? (tonnePrice > 0 && tonnesEach > 0 ? Math.round(tonnePrice * tonnesEach * 100) / 100 : NaN)
    : Number(unitPrice)
  const total = (perTonne || unitPrice !== '') && Number.isFinite(price) && price > 0 ? price * requisition.quantity : null
  const item = byTrip
    ? `${tripsText(requisition.quantity)} of ${requisition.materialName}`
    : `${formatNumber(requisition.quantity)} ${requisition.materialUnit} ${requisition.materialName}`
  const priceText = perTonne
    ? `${formatMoney(tonnePrice)} per tonne (about ${formatNumber(tonnesEach)} t a trip, so about ${formatMoney(price)} a trip)`
    : `${formatMoney(price)} ${byTrip ? 'a trip' : 'each'}`

  async function place() {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const order = await purchaseOrdersApi.place({
        requisitionId: requisition.id,
        supplierId: Number(supplierId),
        unitPrice: price,
        priceBasis: byTrip ? priceBasis : null,
        pricePerTonne: perTonne ? tonnePrice : null,
        estimatedTonnesPerTrip: perTonne ? tonnesEach : null,
        expectedDeliveryDate,
        deliveryLocation: deliveryLocation.trim() || null,
        supplierReference: supplierReference.trim() || null,
        notes: notes.trim() || null,
      })
      onPlaced(order)
    } catch (requestError) {
      setError(errorMessage(requestError))
      setReviewing(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="lav-workflow-form lav-order-create-form"
      onSubmit={(event) => {
        event.preventDefault()
        setError(null)
        setReviewing(true)
      }}
    >
      <header>
        <div>
          <span className="lav-kicker">Purchase order</span>
          <h3>Order {item}</h3>
        </div>
        <button className="lav-text-button" type="button" onClick={onCancel}>Cancel</button>
      </header>
      {error && <Notice tone="error">{error}</Notice>}

      {reviewing && supplier && total !== null ? (
        <div className="lav-order-confirm" role="group" aria-label="Check the order">
          <strong>Place this order with {supplier.name}?</strong>
          <p>
            {item} at {priceText}, {perTonne ? 'about ' : ''}{formatMoney(total)} in total, delivered by{' '}
            {formatDate(expectedDeliveryDate)} to {deliveryLocation.trim() || requisition.projectName}.
          </p>
          {perTonne && <p>The invoice charges the tonnes actually delivered at {formatMoney(tonnePrice)} per tonne.</p>}
          <p>It goes to the CEO for approval, then to the supplier. It cannot be changed afterwards, so check the supplier and price.</p>
          <div className="lav-form-actions">
            <button className="lav-button secondary" type="button" disabled={busy} onClick={() => setReviewing(false)}>Back</button>
            <button className="lav-button primary" type="button" disabled={busy} onClick={() => void place()}>
              {busy ? 'Placing…' : 'Place order'}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="lav-form-grid lav-purchase-form-grid">
            <label className="lav-field compact span-two">
              <span>Supplier</span>
              <select required value={supplierId} onChange={(event) => setSupplierId(event.currentTarget.value)}>
                <option value="">Choose supplier</option>
                {suppliers.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}{option.category ? ` · ${option.category}` : ''}
                  </option>
                ))}
              </select>
            </label>
            {byTrip && <label className="lav-field compact">
              <span>The supplier charges</span>
              <select value={priceBasis} onChange={(event) => setPriceBasis(event.currentTarget.value as PriceBasis)}>
                <option value="PerTonne">Per tonne</option>
                <option value="PerTrip">Per trip</option>
              </select>
            </label>}
            {perTonne ? <>
              <label className="lav-field compact">
                <span>Price per tonne (KES)</span>
                <input type="number" min="0.01" step="0.01" inputMode="decimal" required value={pricePerTonne} onChange={(event) => setPricePerTonne(event.currentTarget.value)} />
              </label>
              <label className="lav-field compact">
                <span>Tonnes a trip usually carries</span>
                <input type="number" min="0.001" step="0.001" inputMode="decimal" required placeholder="e.g. 17" value={tonnesPerTrip} onChange={(event) => setTonnesPerTrip(event.currentTarget.value)} />
                <small className="lav-field-hint">For the order estimate only. The invoice charges the real tonnes.</small>
              </label>
            </> : <label className="lav-field compact">
              <span>{byTrip ? 'Price per trip (KES)' : 'Unit price (KES)'}</span>
              <input type="number" min="0.01" step="0.01" inputMode="decimal" required value={unitPrice} onChange={(event) => setUnitPrice(event.currentTarget.value)} />
            </label>}
            <label className="lav-field compact">
              <span>Expected delivery</span>
              <input type="date" min={localDate()} required value={expectedDeliveryDate} onChange={(event) => setExpectedDeliveryDate(event.currentTarget.value)} />
            </label>
            <label className="lav-field compact span-two">
              <span>Deliver to <small>Defaults to the project location</small></span>
              <input maxLength={300} value={deliveryLocation} onChange={(event) => setDeliveryLocation(event.currentTarget.value)} />
            </label>
            <label className="lav-field compact">
              <span>Supplier&apos;s quote or invoice no. <small>Optional</small></span>
              <input maxLength={100} value={supplierReference} onChange={(event) => setSupplierReference(event.currentTarget.value)} />
            </label>
            <label className="lav-field compact span-two">
              <span>Notes <small>Optional</small></span>
              <input maxLength={1000} value={notes} onChange={(event) => setNotes(event.currentTarget.value)} />
            </label>
          </div>
          <div className="lav-form-actions">
            <span>{total !== null ? `Order total: ${perTonne ? 'about ' : ''}${formatMoney(total)}` : 'The quantity is the approved quantity.'}</span>
            <button className="lav-button primary" type="submit">Review order</button>
          </div>
        </>
      )}
    </form>
  )
}

/** The Administrator's Material catalogue page: new materials asked for on site, waiting to be added or matched. */
export function MaterialCatalogueView({ currentUser }: { currentUser: CurrentUser }) {
  const [requests, setRequests] = useState<MaterialCatalogRequest[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const allowed = currentUser.role === 'Administrator'

  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    everyPage<MaterialCatalogRequest>(page => materialCatalogRequestsApi.list({ page, pageSize: 100 }, controller.signal))
      .then(items => { setRequests(items); setLoadError(null) })
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) setLoadError(errorMessage(requestError))
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [allowed])

  if (!allowed) return <div className="lav-view"><Notice tone="error">Only the Administrator reviews new catalogue materials.</Notice></div>
  return (
    <div className="lav-view">
      <header className="lav-page-head"><div><h1>Material catalogue</h1></div></header>
      {loading ? <LoadingBlock label="Loading material requests…" /> : (
        <MaterialCatalogReview
          requests={requests}
          loadError={loadError}
          onReviewed={(updated) => setRequests((current) => current.map((item) => item.id === updated.id ? updated : item))}
        />
      )}
    </div>
  )
}

function MaterialCatalogReview({
  requests,
  loadError,
  onReviewed,
}: {
  requests: MaterialCatalogRequest[]
  loadError: string | null
  onReviewed: (request: MaterialCatalogRequest) => void
}) {
  // A request decided here stays where it was, marked done, until the page is opened again, so nothing jumps.
  const [decidedHere, setDecidedHere] = useState<number[]>([])
  const pending = requests.filter((request) => request.status === 'Pending' || decidedHere.includes(request.id))
  const reviewed = requests.filter((request) => request.status !== 'Pending' && !decidedHere.includes(request.id))
  const waiting = requests.filter((request) => request.status === 'Pending').length
  // The catalogue, to show the reviewer items a request may already be.
  const [catalogue, setCatalogue] = useState<Material[]>([])
  useEffect(() => {
    if (pending.length === 0) return
    const controller = new AbortController()
    everyPage<Material>(page => materialsApi.list({ page, pageSize: 100 }, controller.signal))
      .then(items => { if (!controller.signal.aborted) setCatalogue(items) })
      .catch(() => { if (!controller.signal.aborted) setCatalogue([]) })
    return () => controller.abort()
  }, [pending.length])

  return (
    <section className="lav-panel material-catalog-review">
      <header className="lav-panel-head">
        <div><h2>Material catalog requests</h2></div>
        <span className="lav-count-chip">{waiting} waiting</span>
      </header>

      {loadError && <Notice tone="error">Material catalog requests could not be loaded. {loadError}</Notice>}

      <div className="material-catalog-group pending">
        <h3>Waiting review</h3>
        {!loadError && pending.length === 0
          ? <div className="material-catalog-empty">No pending catalog requests.</div>
          : pending.map((request) => (
            <MaterialCatalogRequestCard key={request.id} request={request} catalogue={catalogue} canReview
              onReviewed={(updated) => { setDecidedHere((ids) => ids.includes(updated.id) ? ids : [...ids, updated.id]); onReviewed(updated) }} />
          ))}
      </div>

      {reviewed.length > 0 && (
        <details className="material-catalog-history">
          <summary>Reviewed <b>{reviewed.length}</b></summary>
          <div>
            {reviewed.map((request) => (
              <MaterialCatalogRequestCard key={request.id} request={request} catalogue={[]} canReview={false} onReviewed={onReviewed} />
            ))}
          </div>
        </details>
      )}
    </section>
  )
}

/**
 * One catalogue request. Approve turns into Confirm / Cancel in the same place (no note to write), and once the
 * server confirms the card says so where it is. Rejecting still asks for the reason, which the requester is told.
 */
function MaterialCatalogRequestCard({
  request,
  catalogue,
  canReview,
  onReviewed,
}: {
  request: MaterialCatalogRequest
  catalogue: Material[]
  canReview: boolean
  onReviewed: (request: MaterialCatalogRequest) => void
}) {
  const [mode, setMode] = useState<'approve' | 'reject' | null>(null)
  // When set, approving records the request as this catalogue item instead of adding a new one.
  const [existing, setExisting] = useState<Material | null>(null)
  const [reason, setReason] = useState('')
  const [decidedHere, setDecidedHere] = useState(false)
  const reviewLock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reviewing = canReview && (request.status === 'Pending' || decidedHere)
  const done = reviewing && request.status !== 'Pending'

  async function decide(approve: boolean) {
    if (reviewLock.current) return
    reviewLock.current = true
    setBusy(true)
    setError(null)
    try {
      const updated = await materialCatalogRequestsApi.review(request.id, {
        approve,
        // The server keeps a note with every decision; an approval needs none from the Administrator.
        notes: approve
          ? existing ? `Already in the catalogue as ${existing.name} (${existing.unit}).` : 'Added to the catalogue.'
          : reason.trim(),
        existingMaterialId: approve && existing ? existing.id : null,
      })
      setDecidedHere(true)
      setMode(null)
      onReviewed(updated)
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      reviewLock.current = false
      setBusy(false)
    }
  }

  const cancel = () => { setMode(null); setExisting(null); setError(null) }

  return (
    <article className={`material-catalog-card status-${request.status.toLowerCase()}${done ? ' decided-here' : ''}`}>
      <header>
        <div><h3>{request.name}</h3><span>{request.unit}</span></div>
        <b>{statusText('MaterialCatalogRequest', request.status)}</b>
      </header>
      <dl>
        <div><dt>Project</dt><dd>{request.projectName}</dd></div>
        <div><dt>Category</dt><dd>{request.category || 'Not specified'}</dd></div>
        <div><dt>Requested by</dt><dd>{request.submittedByName}</dd></div>
        <div><dt>Submitted</dt><dd>{formatDateTime(request.submittedAt)}</dd></div>
      </dl>
      {request.purpose && <p><strong>Purpose</strong>{request.purpose}</p>}

      {!reviewing && request.status !== 'Pending' && (
        <div className="material-catalog-decision">
          <strong>{request.status} by {request.reviewedByName}</strong>
          {request.status === 'Approved' && request.approvedMaterialName && (
            <span>Catalogue item: {request.approvedMaterialName}{request.approvedMaterialUnit ? ` (${request.approvedMaterialUnit})` : ''}</span>
          )}
          {request.reviewNotes && <span>{request.reviewNotes}</span>}
        </div>
      )}

      {reviewing && (
        <SimilarMaterials
          name={request.name}
          unit={request.unit}
          materials={catalogue}
          useLabel="Use this instead"
          onUse={(material) => {
            if (done || busy || mode === 'reject') return
            setExisting(material)
            setMode('approve')
            setError(null)
          }}
        />
      )}

      {reviewing && (
        <footer className="catalog-quick">
          <span className="catalog-quick-prompt">
            {done
              ? request.status === 'Approved' && request.approvedMaterialName
                ? `In the catalogue as ${request.approvedMaterialName}${request.approvedMaterialUnit ? ` (${request.approvedMaterialUnit})` : ''}.`
                : null
              : mode === 'approve'
                ? existing ? `Use ${existing.name} (${existing.unit}), already in the catalogue?` : 'Add it to the catalogue?'
                : null}
          </span>
          <div className="catalog-quick-actions">
            {done
              ? <span className={`catalog-quick-done${request.status === 'Rejected' ? ' rejected' : ''}`} role="status">{request.status === 'Rejected' ? '✕ Rejected' : '✓ Approved'}</span>
              : mode === 'approve'
                ? <>
                  <button type="button" className="lav-button secondary" disabled={busy} onClick={cancel}>Cancel</button>
                  <button type="button" className="lav-button primary" disabled={busy} onClick={() => void decide(true)}>{busy ? 'Saving…' : 'Confirm'}</button>
                </>
                : <>
                  <button type="button" className="lav-button secondary" disabled={busy || mode === 'reject'} onClick={() => { setMode('reject'); setReason(''); setError(null) }}>Reject</button>
                  <button type="button" className="lav-button primary" disabled={busy || mode === 'reject'} onClick={() => { setExisting(null); setMode('approve'); setError(null) }}>Approve</button>
                </>}
          </div>
        </footer>
      )}

      {reviewing && !done && (mode === 'reject' || error) && (
        <form className="catalog-quick-reject" onSubmit={(event) => { event.preventDefault(); if (mode === 'reject') void decide(false) }}>
          {mode === 'reject' && <>
            <label className="lav-field">
              <span>Why not? The requester is told.</span>
              <input autoFocus required minLength={3} maxLength={1000} disabled={busy} value={reason} onChange={(event) => setReason(event.currentTarget.value)} />
            </label>
            <div>
              <button type="button" className="lav-button secondary" disabled={busy} onClick={cancel}>Cancel</button>
              <button className="lav-button danger" disabled={busy || reason.trim().length < 3}>{busy ? 'Saving…' : 'Confirm rejection'}</button>
            </div>
          </>}
          {error && <p className="catalog-quick-error" role="alert">{error}</p>}
        </form>
      )}
    </article>
  )
}

export function LivePurchaseOrdersView({ currentUser }: LivePurchaseOrdersViewProps) {
  const [searchParams, setSearchParams] = useSearchParams()
  const orderId = Number(searchParams.get('orderId')) || null
  const allowed = [
    'Storekeeper',
    'Finance Officer',
    'CEO',
    'Auditor',
  ].includes(currentUser.role)
  const [orders, setOrders] = useState<PurchaseOrder[]>([])
  const [loading, setLoading] = useState(allowed)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [projectFilter, setProjectFilter] = useState('')
  const procurement = currentUser.role === 'Finance Officer'
  // A placed order waits for the CEO (Submitted); his approval sends it to the supplier.
  const unfinishedOrders = orders.filter(order => order.status === 'Draft' || order.status === 'Submitted' || order.status === 'Approved')
  const requestedProcurementSection = searchParams.get('section')
  const procurementSection = requestedProcurementSection === 'history'
    ? 'history'
    : requestedProcurementSection === 'unfinished' && unfinishedOrders.length > 0
      ? 'unfinished'
      : 'sent'
  const simplifiedOrderRole = currentUser.role === 'Storekeeper'
  const showHistory = searchParams.get('view') === 'history'

  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    setLoading(true)
    const load = orderId === null
      ? everyPage<PurchaseOrder>(page => purchaseOrdersApi.list({ page, pageSize: 100 }, controller.signal))
      : purchaseOrdersApi.get(orderId, controller.signal).then(order => [order])
    load
      .then((result) => {
        if (controller.signal.aborted) return
        setOrders(result)
        setError(null)
      })
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) {
          setError(errorMessage(requestError))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [allowed, currentUser.role, orderId, refreshKey])

  const projects = useMemo(
    () => projectOptionsFrom(currentUser, orders),
    [currentUser, orders],
  )
  const filteredOrders = useMemo(() => {
    return orders.filter(
      (order) => {
        if (orderId !== null) return order.id === orderId
        if (projectFilter && order.projectId !== Number(projectFilter)) return false
        if (procurement) {
          if (procurementSection === 'sent') return order.status === 'Issued'
          if (procurementSection === 'unfinished') return unfinishedOrders.includes(order)
          return order.status === 'Rejected' || order.status === 'Cancelled'
        }
        if (!simplifiedOrderRole) return true
        const current = currentUser.role === 'Storekeeper'
          ? order.status === 'Issued'
          : order.status !== 'Rejected' && order.status !== 'Cancelled'
        return showHistory ? !current : current
      },
    )
  }, [currentUser.role, orderId, orders, procurement, procurementSection, projectFilter, showHistory, simplifiedOrderRole, unfinishedOrders])

  // Orders the Finance Officer sent for approval: the CEO's review queue.
  const ordersToApprove = orders.filter(order => order.status === 'Submitted'
    && (!projectFilter || order.projectId === Number(projectFilter)))

  const sectionTitle = procurement
    ? procurementSection === 'sent'
      ? 'Sent to supplier'
      : procurementSection === 'unfinished'
        ? 'Waiting for the CEO'
        : 'Order history'
    : simplifiedOrderRole
      ? showHistory
        ? 'Order history'
        : currentUser.role === 'Storekeeper'
          ? 'Expected deliveries'
          : 'Current orders'
      : 'Orders'

  function replaceOrder(updated: PurchaseOrder, message: string) {
    setOrders((current) => current.map((order) => (order.id === updated.id ? updated : order)))
    setNotice(message)
  }

  if (!allowed) {
    return (
      <div className="lav-view">
        <header className="lav-page-head">
          <div>
            <h1>Purchase orders</h1>
          </div>
        </header>
        <EmptyState title="This workspace is not part of your role" detail="Purchase orders are not available to this role." />
      </div>
    )
  }

  return (
    <div className="lav-view lav-procurement-view ceo-readable">
      <header className="lav-page-head">
        <div>
          <h1>Purchase orders</h1>
        </div>
        <span className="lav-count-chip">{filteredOrders.length} visible</span>
      </header>
      {orderId !== null && <button className="ops-text-action" type="button" onClick={() => setSearchParams({}, { replace: true })}>Show all purchase orders</button>}

      {error && (
        <Notice tone="error">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              setLoading(true)
              setError(null)
              setRefreshKey((value) => value + 1)
            }}
          >
            Try again
          </button>
        </Notice>
      )}
      {notice && (
        <Notice tone="success">
          {notice}{' '}
          <button type="button" onClick={() => setNotice(null)}>Dismiss</button>
        </Notice>
      )}

      {simplifiedOrderRole && <nav className="lav-po-section-nav" aria-label="Purchase order sections">
        <button type="button" className={!showHistory ? 'active' : ''} aria-current={!showHistory ? 'page' : undefined} onClick={() => setSearchParams({}, { replace: true })}>{currentUser.role === 'Storekeeper' ? 'Expected deliveries' : 'Current orders'}</button>
        <button type="button" className={showHistory ? 'active' : ''} aria-current={showHistory ? 'page' : undefined} onClick={() => setSearchParams({ view: 'history' }, { replace: true })}>History</button>
      </nav>}

      {procurement && <nav className={`lav-po-section-nav ${unfinishedOrders.length > 0 ? 'three-tabs' : ''}`} aria-label="Procurement purchase order sections">
        <button type="button" className={procurementSection === 'sent' ? 'active' : ''} aria-current={procurementSection === 'sent' ? 'page' : undefined} onClick={() => setSearchParams({}, { replace: true })}>Sent to supplier</button>
        {unfinishedOrders.length > 0 && <button type="button" className={procurementSection === 'unfinished' ? 'active' : ''} aria-current={procurementSection === 'unfinished' ? 'page' : undefined} onClick={() => setSearchParams({ section: 'unfinished' }, { replace: true })}>Waiting for the CEO ({unfinishedOrders.length})</button>}
        <button type="button" className={procurementSection === 'history' ? 'active' : ''} aria-current={procurementSection === 'history' ? 'page' : undefined} onClick={() => setSearchParams({ section: 'history' }, { replace: true })}>History</button>
      </nav>}

      {loading ? (
        <LoadingBlock label="Loading purchase orders…" />
      ) : (
        <>
        {currentUser.role === 'CEO' && orderId === null && (
          <ReviewQueue
            title="Needs action"
            noun="order"
            items={ordersToApprove}
            getId={(order) => order.id}
            toolbar={<label>
              <span className="lav-visually-hidden">Filter by project</span>
              <select value={projectFilter} onChange={(event) => setProjectFilter(event.currentTarget.value)}>
                <option value="">All projects</option>
                {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
            </label>}
            columns={[
              { key: 'material', label: 'Material', primary: true, render: (order) => order.lines[0] ? order.lines[0].materialName : 'No lines' },
              { key: 'project', label: 'Project', render: (order) => order.projectName },
              { key: 'quantity', label: 'Quantity', render: (order) => order.lines[0] ? `${formatNumber(order.lines[0].quantity)} ${order.lines[0].materialUnit}` : '' },
              { key: 'delivery', label: 'Delivery by', render: (order) => formatDate(order.expectedDeliveryDate) },
            ]}
            renderDetail={(order, controls) => (
              <PurchaseOrderReview
                order={order}
                onRefresh={() => setRefreshKey((value) => value + 1)}
                onDecided={(updated, message) => { controls.decided(message); replaceOrder(updated, message) }}
              />
            )}
          />
        )}
        <section className="lav-panel flat-list-panel">
          <header className="lav-panel-head lav-request-toolbar">
            <div>
              <h2>{orderId === null ? sectionTitle : 'Purchase order'}</h2>
            </div>
            <div className="lav-filter-row">
              <label>
                <span className="lav-visually-hidden">Filter by project</span>
                <select value={projectFilter} onChange={(event) => setProjectFilter(event.currentTarget.value)}>
                  <option value="">All projects</option>
                  {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                </select>
              </label>
            </div>
          </header>
          <div className="flat-record-list">
            {filteredOrders.length === 0 ? (
              <EmptyState
                title="No purchase orders here"
                detail={orders.length ? 'Choose another project.' : 'Orders appear here once they are placed from To order.'}
              />
            ) : (
              filteredOrders.map((order) => (
                <PurchaseOrderCard
                  key={order.id}
                  order={order}
                  currentUser={currentUser}
                  onChanged={replaceOrder}
                />
              ))
            )}
          </div>
        </section>
        </>
      )}
    </div>
  )
}

function PurchaseOrderCard({
  order,
  currentUser,
  onChanged,
}: {
  order: PurchaseOrder
  currentUser: CurrentUser
  onChanged: (order: PurchaseOrder, message: string) => void
}) {
  const [action, setAction] = useState<OrderAction>(null)
  const procurement = currentUser.role === 'Finance Officer'
  const reviewer = currentUser.role === 'CEO'
  const creator = order.createdByUserId === currentUser.id
  const canSubmit = procurement && creator && order.status === 'Draft'
  const canCorrect = canSubmit
  const canIssue = procurement && order.status === 'Approved'
  const canProcurementCancel = procurement && creator && (order.status === 'Draft' || order.status === 'Rejected')
  const canReview = reviewer && order.status === 'Submitted'
  const canReviewerCancel = reviewer && (order.status === 'Submitted' || order.status === 'Approved')
  const showActions = canSubmit || canCorrect || canIssue || canProcurementCancel || canReview || canReviewerCancel
  const line = order.lines[0]

  return (
    <article className="flat-record">
      <div className="flat-record-head">
        <h3>{line ? `${formatNumber(line.quantity)} ${line.materialUnit} ${line.materialName}` : 'No lines returned'}</h3>
        <span className={`flat-status ${statusTone(order.status)}`}>{orderStatusLabel(order.status)}</span>
      </div>
      <FlatMeta items={[
        order.supplierName,
        order.projectName,
        formatMoney(order.totalAmount),
        `Expected ${formatDate(order.expectedDeliveryDate)}`,
      ]}/>
      {order.notes && <p className="flat-record-outcome">{order.notes}</p>}

      {action && (
        <OrderActionForm
          key={action}
          order={order}
          action={action}
          onCancel={() => setAction(null)}
          onChanged={(updated, message) => {
            onChanged(updated, message)
            setAction(null)
          }}
        />
      )}

      {showActions && (
        <div className="flat-record-actions">
          {canCorrect && <button className="lav-button secondary" type="button" onClick={() => setAction('correct')}>Correct details</button>}
          {canSubmit && <button className="lav-button primary" type="button" onClick={() => setAction('submit')}>Submit and approve</button>}
          {canIssue && <button className="lav-button primary" type="button" onClick={() => setAction('issue')}>Issue to supplier</button>}
          {canReview && <Link className="lav-button primary" to={`/purchase-orders?review=${order.id}`}>Review</Link>}
          {(canProcurementCancel || canReviewerCancel) && <button className="lav-button danger-outline" type="button" onClick={() => setAction('cancel')}>Cancel order</button>}
        </div>
      )}

      <details className="flat-record-details">
        <summary>View details</summary>
        <div className="flat-detail-body">
          <dl className="flat-facts">
            <div><dt>Order number</dt><dd>{order.purchaseOrderNumber}</dd></div>
            <div><dt>Supplier</dt><dd>{order.supplierName}</dd></div>
            <div><dt>Order value</dt><dd>{formatMoney(order.totalAmount)}</dd></div>
            <div><dt>Expected delivery</dt><dd>{formatDate(order.expectedDeliveryDate)}</dd></div>
            <div><dt>Deliver to</dt><dd>{order.deliveryLocation || order.projectName}</dd></div>
          </dl>
          <div><h4>Progress</h4><OrderMilestones order={order} /></div>
          <PaperworkLink requisitionId={order.requisitionId} kind="order" id={order.id}/>
          {(currentUser.role === 'CEO' || currentUser.role === 'Auditor') && (
            <WorkflowHistory
              title="Complete order history"
              events={order.events.map((event) => ({
                id: event.id,
                eventType: event.eventType,
                actor: `${event.actorUserName} · ${event.actorRole}`,
                notes: event.notes,
                occurredAt: event.occurredAt,
              }))}
            />
          )}
        </div>
      </details>
    </article>
  )
}

/** One purchase order in the CEO's review queue, with the same server operations and rules as before. */
function PurchaseOrderReview({ order, onDecided, onRefresh }: {
  order: PurchaseOrder
  onDecided: (order: PurchaseOrder, message: string) => void
  onRefresh: () => void
}) {
  const line = order.lines[0]
  return (
    <article className="review-detail">
      <header>
        <h3>{line ? `${formatNumber(line.quantity)} ${line.materialUnit} ${line.materialName}` : 'No lines returned'}</h3>
        <p>{order.supplierName} · {order.projectName}</p>
      </header>
      <ReviewFacts facts={[
        ['Order value', formatMoney(order.totalAmount)],
        ['Unit price', line ? formatMoney(line.unitPrice) : null],
        ['Expected delivery', formatDate(order.expectedDeliveryDate)],
        ['Deliver to', order.deliveryLocation || order.projectName],
        ['Order number', order.purchaseOrderNumber],
        ['Prepared', order.createdAt ? `${formatDateTime(order.createdAt)}${order.createdByUserName ? ` by ${order.createdByUserName}` : ''}` : null],
        ['Note', order.notes],
      ]}/>
      <DecisionActions
        onRefresh={onRefresh}
        options={[
          { key: 'approve', label: 'Approve', tone: 'primary', note: 'optional', prompt: 'Approve this order? It is sent to the supplier.', confirmLabel: 'Confirm approval' },
          { key: 'return', label: 'Return for correction', tone: 'secondary', note: 'required', prompt: 'Return this order to the Finance Officer for correction?', confirmLabel: 'Confirm return', notePlaceholder: 'What needs correcting?' },
          { key: 'reject', label: 'Reject', tone: 'danger', note: 'required', prompt: 'Reject this order?', confirmLabel: 'Confirm rejection', notePlaceholder: 'Why is it rejected?' },
          { key: 'cancel', label: 'Cancel order', tone: 'danger', note: 'required', prompt: 'Cancel this order?', confirmLabel: 'Confirm cancellation', notePlaceholder: 'Why is it cancelled?' },
        ]}
        onSubmit={async (action, note) => {
          const updated = action === 'approve'
            ? await purchaseOrdersApi.approve(order.id, { notes: note || null })
            : action === 'return'
              ? await purchaseOrdersApi.returnToDraft(order.id, { reason: note })
              : action === 'reject'
                ? await purchaseOrdersApi.reject(order.id, { reason: note })
                : await purchaseOrdersApi.cancel(order.id, { reason: note })
          onDecided(updated, action === 'approve' ? 'Order approved and sent to the supplier.'
            : action === 'return' ? 'Order returned for correction.'
              : action === 'reject' ? 'Order rejected.' : 'Order cancelled.')
        }}
      />
      <details className="review-section">
        <summary>Progress and related records</summary>
        <div>
          <div><h4>Progress</h4><OrderMilestones order={order} /></div>
          <PaperworkLink requisitionId={order.requisitionId} kind="order" id={order.id}/>
          <WorkflowHistory
            title="Complete order history"
            events={order.events.map((event) => ({
              id: event.id,
              eventType: event.eventType,
              actor: `${event.actorUserName} · ${event.actorRole}`,
              notes: event.notes,
              occurredAt: event.occurredAt,
            }))}
          />
        </div>
      </details>
    </article>
  )
}

function OrderMilestones({ order }: { order: PurchaseOrder }) {
  const milestones = [
    { label: 'Prepared', at: order.createdAt, by: order.createdByUserName, reached: true },
    { label: 'Sent to supplier', at: order.issuedAt, by: order.issuedByUserName, reached: order.status === 'Issued' },
  ]
  return (
    <ol className="flat-steps" aria-label="Purchase order progress">
      {milestones.map((milestone) => (
        <li key={milestone.label} className={milestone.at || milestone.reached ? 'done' : 'upcoming'}>
          <i aria-hidden="true" />
          <div>
            <strong>{milestone.label}</strong>
            {milestone.by && <p>{milestone.by}</p>}
          </div>
          <small>{milestone.at ? formatDateTime(milestone.at) : milestone.reached ? 'Completed' : 'Not reached'}</small>
        </li>
      ))}
    </ol>
  )
}

function OrderActionForm({
  order,
  action,
  onCancel,
  onChanged,
}: {
  order: PurchaseOrder
  action: Exclude<OrderAction, null>
  onCancel: () => void
  onChanged: (order: PurchaseOrder, message: string) => void
}) {
  const [notes, setNotes] = useState(action === 'correct' ? (order.notes ?? '') : '')
  const [reason, setReason] = useState('')
  const [deliveryDate, setDeliveryDate] = useState(order.expectedDeliveryDate ?? localDate())
  const [deliveryLocation, setDeliveryLocation] = useState(order.deliveryLocation ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reasonRequired = action === 'return' || action === 'reject' || action === 'cancel' || action === 'correct'

  const titles: Record<Exclude<OrderAction, null>, string> = {
    submit: 'Submit and approve order',
    approve: 'Approve supplier order',
    issue: 'Issue approved order',
    return: 'Return order for correction',
    reject: 'Reject order',
    cancel: 'Cancel order',
    correct: 'Correct delivery details',
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      let updated: PurchaseOrder
      if (action === 'submit') {
        updated = await purchaseOrdersApi.submit(order.id, { notes: notes.trim() || null })
      } else if (action === 'approve') {
        updated = await purchaseOrdersApi.approve(order.id, { notes: notes.trim() || null })
      } else if (action === 'issue') {
        updated = await purchaseOrdersApi.issue(order.id, { notes: notes.trim() || null })
      } else if (action === 'return') {
        updated = await purchaseOrdersApi.returnToDraft(order.id, { reason: reason.trim() })
      } else if (action === 'reject') {
        updated = await purchaseOrdersApi.reject(order.id, { reason: reason.trim() })
      } else if (action === 'cancel') {
        updated = await purchaseOrdersApi.cancel(order.id, { reason: reason.trim() })
      } else {
        updated = await purchaseOrdersApi.correct(order.id, {
          expectedDeliveryDate: deliveryDate,
          deliveryLocation: deliveryLocation.trim() || null,
          notes: notes.trim() || null,
          reason: reason.trim(),
        })
      }
      onChanged(updated, `Order ${orderStatusLabel(updated.status).toLowerCase()}.`)
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="lav-workflow-form" onSubmit={submit}>
      <header>
        <div>
          <span className="lav-kicker">Recorded action</span>
          <h3>{titles[action]}</h3>
        </div>
        <button className="lav-text-button" type="button" onClick={onCancel}>Cancel</button>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      {action === 'correct' && (
        <div className="lav-form-grid lav-purchase-form-grid">
          <label className="lav-field compact">
            <span>Expected delivery</span>
            <input type="date" min={localDate()} value={deliveryDate} onChange={(event) => setDeliveryDate(event.currentTarget.value)} required />
          </label>
          <label className="lav-field compact span-two">
            <span>Delivery location</span>
            <input value={deliveryLocation} onChange={(event) => setDeliveryLocation(event.currentTarget.value)} maxLength={300} />
          </label>
        </div>
      )}
      {(action === 'submit' || action === 'approve' || action === 'issue' || action === 'correct') && (
        <label className="lav-field compact lav-action-field">
          <span>{action === 'correct' ? 'Order notes' : 'Action note'} <small>Optional</small></span>
          <textarea value={notes} onChange={(event) => setNotes(event.currentTarget.value)} maxLength={1000} rows={2} />
        </label>
      )}
      {reasonRequired && (
        <label className="lav-field compact lav-action-field">
          <span>Reason</span>
          <textarea value={reason} onChange={(event) => setReason(event.currentTarget.value)} minLength={3} maxLength={1000} rows={2} required />
        </label>
      )}
      <div className="lav-form-actions">
        <span />
        <button className={`lav-button ${action === 'reject' || action === 'cancel' ? 'danger' : 'primary'}`} type="submit" disabled={busy}>
          {busy ? 'Saving…' : 'Confirm action'}
        </button>
      </div>
    </form>
  )
}

function WorkflowHistory({
  title,
  events,
}: {
  title: string
  events: Array<{
    id: number
    eventType: string
    actor: string
    notes: string | null
    occurredAt: string
  }>
}) {
  return (
    <div>
      <h4>{title} · {events.length} recorded event{events.length === 1 ? '' : 's'}</h4>
      <ol className="flat-history">
        {events.length ? (
          events.map((event, index) => (
            <li key={event.id}>
              <strong>{index + 1}. {event.eventType}</strong>
              <span> · {event.actor} · {formatDateTime(event.occurredAt)}</span>
              {event.notes && <blockquote>{event.notes}</blockquote>}
            </li>
          ))
        ) : (
          <li>No detailed events were returned.</li>
        )}
      </ol>
    </div>
  )
}
