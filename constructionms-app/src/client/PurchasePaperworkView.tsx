import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import type { PurchasePaperDto, PurchasePaperKind, PurchasePaperworkDto } from '@/ConstructionMS.Application/DTOs/PurchaseOrders/PurchasePaperworkDto'
import { requisitionsApi } from './api'
import './purchase-paperwork.css'

const paperLabels: Record<PurchasePaperKind, string> = {
  order: 'Purchase order', delivery: 'Delivery', invoice: 'Invoice', payment: 'Payment receipt',
}
const paperDate = new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' })

export function PaperworkLink({ requisitionId, kind, id }: { requisitionId: number | null; kind?: PurchasePaperKind; id?: number }) {
  if (!requisitionId) return null
  const selected = kind && id ? `?record=${kind}-${id}` : ''
  return <Link className="paperwork-link" to={`/requisitions/${requisitionId}/paperwork${selected}`}>Related records</Link>
}

export default function PurchasePaperworkView() {
  const { id } = useParams()
  const [search] = useSearchParams()
  const navigate = useNavigate()
  const selected = search.get('record')
  const [paperwork, setPaperwork] = useState<PurchasePaperworkDto | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const requestId = Number(id)
    setPaperwork(null)
    setError('')
    if (!Number.isSafeInteger(requestId) || requestId <= 0) {
      setError('Choose a material request.')
      return
    }
    requisitionsApi.paperwork(requestId, controller.signal)
      .then(result => { if (!controller.signal.aborted) setPaperwork(result) })
      .catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'The related records could not be loaded.')
      })
    return () => controller.abort()
  }, [id, retry])

  useEffect(() => {
    if (!paperwork || !selected) return
    document.getElementById(`paperwork-${selected}`)?.focus()
  }, [paperwork, selected])

  const waitingOn = paperwork?.request.waitingOn
  const showWaitingOn = paperwork && waitingOn && !paperwork.request.headline.toLowerCase().includes(waitingOn.toLowerCase())

  return <div className="lav-view paperwork-view">
    <header className="lav-page-head paperwork-head">
      <div>
        {/* Back to the page that opened these records; opened straight from a link, back to the overview. */}
        <button type="button" className="paperwork-back" onClick={() => {
          const index = (window.history.state as { idx?: number } | null)?.idx ?? 0
          if (index > 0) navigate(-1)
          else navigate('/')
        }}>‹ Back</button>
        <h1>Related purchasing records</h1>
      </div>
    </header>
    {error ? <p className="lav-notice error" role="alert">{error} <button type="button" onClick={() => setRetry(value => value + 1)}>Try again</button></p>
      : !paperwork ? <p role="status">Loading related records…</p>
        : <>
          <section className="lav-panel paperwork-request">
            <div>
              <h2>{paperwork.request.materialName} · {paperwork.request.projectName}</h2>
              <p>{paperwork.request.headline}</p>
              {showWaitingOn && <p>Waiting on {waitingOn}</p>}
            </div>
            <Link className="paperwork-link" to={`/requisitions?requestId=${paperwork.request.id}`}>Open material request #{paperwork.request.id}</Link>
          </section>
          {paperwork.orders.length === 0 && <p className="paperwork-empty">No purchase orders to show for this request.</p>}
          {paperwork.orders.map(({ order, records, next }) => <section key={order.id} className="lav-panel paperwork-order" aria-label={`Purchase order ${order.reference}`}>
            <PaperRow record={order} selected={selected}/>
            {next && <div className="paperwork-next">
              <div><strong>Next action · {next.owner}</strong><p>{next.detail}</p></div>
              {next.path && <Link className="paperwork-link" to={next.path}>Open action</Link>}
            </div>}
            {records.map(record => <PaperRow key={`${record.kind}-${record.id}`} record={record} selected={selected}/>)}
          </section>)}
        </>}
  </div>
}

function PaperRow({ record, selected }: { record: PurchasePaperDto; selected: string | null }) {
  const key = `${record.kind}-${record.id}`
  const label = paperLabels[record.kind]
  return <article id={`paperwork-${key}`} tabIndex={-1} className={`paperwork-row${selected === key ? ' selected' : ''}`}>
    <div><small>{label}</small><strong>{record.reference}</strong><p>{record.detail}</p></div>
    <time dateTime={record.date}>{paperDate.format(new Date(record.date))}</time>
    {record.path && <Link className="paperwork-link" to={record.path}>Open {label.toLowerCase()}</Link>}
  </article>
}
