import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  historyBatchLimit, historyColumns, historyIssue, historyLineSchema, historyPageSize, todayInKenya,
  type HistoryLine, type MaterialHistory,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import { dec, formatNumber } from '@/ConstructionMS.Application/Common/Money'
import { documentsApi, projectsApi, type CurrentUser } from './api'
import { EvidenceFiles, EvidenceReferenceField } from './EvidenceReferenceField'
import { readMaterialHistorySheet } from './materialHistoryImport'
import './live-api.css'
import './material-history.css'

const labels = {
  date: 'Record date', material: 'Material', unit: 'Unit', ordered: 'Ordered', received: 'Received',
  used: 'Used', paid: 'Paid (KES)', supplier: 'Supplier', reference: 'Order or receipt no.', notes: 'Notes / work area',
}
const quantities = ['ordered', 'received', 'used', 'paid'] as const
const template = 'data:text/csv;charset=utf-8,' + encodeURIComponent(historyColumns.join(',') + '\r\n')

function display(value: string | null, money = false) {
  if (value === null) return '—'
  const decimalPlaces = money ? 2 : (value.split('.')[1] ?? '').replace(/0+$/, '').length
  return formatNumber(value, decimalPlaces)
}

function message(error: unknown) { return error instanceof Error ? error.message : 'The request failed. Please try again.' }

export default function MaterialHistoryView({ currentUser, embedded = false }: { currentUser: CurrentUser; embedded?: boolean }) {
  const sites = currentUser.projects
  const [searchParams, setSearchParams] = useSearchParams()
  const projectId = Number(searchParams.get('projectId') ?? (sites.length === 1 ? sites[0]!.id : 0))
  const [busy, setBusy] = useState(false)
  const building = sites.find(site => site.id === projectId)
  return <div className={embedded ? 'mh-view' : 'lav-view mh-view'}>
    {!embedded && <header className="lav-page-head"><div><h1>Material history</h1>
      <p>Record past orders, deliveries, use and payments from the building’s paper records.
        These figures count towards historical totals only.</p></div></header>}
    <label className="lav-field mh-building">Building
      <select value={building?.id ?? ''} disabled={busy || !sites.length} onChange={e => {
        const next = new URLSearchParams(searchParams)
        next.set('projectId', e.target.value)
        setSearchParams(next, { replace: true })
      }}>
        <option value="">{sites.length ? 'Choose a building' : 'No assigned buildings'}</option>
        {sites.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}
      </select>
    </label>
    {building && <BuildingHistory key={building.id} projectId={building.id} name={building.name} user={currentUser} onBusy={setBusy} embedded={embedded}/>}
  </div>
}

function BuildingHistory({ projectId, name, user, onBusy, embedded }: {
  projectId: number; name: string; user: CurrentUser; onBusy: (busy: boolean) => void; embedded: boolean
}) {
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<MaterialHistory | null>(null)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError('')
    projectsApi.materialHistory(projectId, page, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(error => { if (!controller.signal.aborted) setLoadError(message(error)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [projectId, page, revision])
  const canWrite = !embedded && (user.role === 'Finance Officer' || user.role === 'CEO')
  return <>
    {canWrite && <EntryForm projectId={projectId} name={name} materials={data?.materials ?? []} onBusy={onBusy} onSaved={() => {
      setPage(1); setRevision(value => value + 1)
    }}/>}
    <section className="lav-panel mh-panel" aria-label="Historical totals">
      <h2>{name} history</h2>
      {embedded && <Link to={`/material-history?projectId=${projectId}`}>Open material history</Link>}
      {loadError ? <p role="alert">{loadError} <button className="lav-button secondary" onClick={() => setRevision(value => value + 1)}>Retry</button></p>
        : loading || !data ? <p role="status">Loading history…</p> : <>
          <div className="mh-stat"><span>Total paid from historical records</span><strong>KES {display(data.paid, true)}</strong></div>
          {data.materials.length > 0 && <details open={embedded} className="mh-totals"><summary>Totals by material and unit</summary>
            <p>Compare recorded receipts and use in the same unit. Use a physical count to establish stock on hand.</p>
            <div className="mh-scroll" tabIndex={0} aria-label="Historical totals by material and unit">
              <table><thead><tr>{['Material', 'Unit', 'Ordered', 'Received', 'Used', 'Received minus used', 'Paid (KES)']
                .map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
                <tbody>{data.materials.map(line => {
                  const difference = line.received === null || line.used === null ? null : dec(line.received).minus(line.used).toFixed(3)
                  return <tr key={JSON.stringify([line.material, line.unit])}>
                    <td>{line.material}</td><td>{line.unit ?? '—'}</td>
                    <td>{display(line.ordered)}</td><td>{display(line.received)}</td><td>{display(line.used)}</td>
                    <td>{display(difference)}</td><td>{display(line.paid, true)}</td>
                  </tr>
                })}</tbody></table>
            </div>
          </details>}
          <h3>Records ({data.total.toLocaleString()})</h3>
          {data.total === 0 ? <p>No historical records for this building yet.</p> : <>
            <HistoryTable rows={data.entries} receipt={(i) => {
              const entry = data.entries[i]!
              return <><small>Entered by {entry.recorder}</small><EvidenceFiles kind="Receipt" label="Receipt files"
                sourceType="HistoricalMaterialEntry" sourceId={entry.id} canUpload={canWrite && user.id === entry.recordedBy && user.role === entry.recordedRole}/></>
            }}/>
            {data.total > historyPageSize && <div className="mh-actions"><button className="lav-button secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
              <span>Page {page} of {Math.ceil(data.total / historyPageSize)}</span>
              <button className="lav-button secondary" disabled={page * historyPageSize >= data.total} onClick={() => setPage(page + 1)}>Next</button></div>}
          </>}
        </>}
    </section>
  </>
}

function HistoryTable({ rows, receipt }: { rows: HistoryLine[]; receipt?: (index: number) => ReactNode }) {
  return <div className="mh-scroll" tabIndex={0} aria-label={receipt ? 'Saved records' : 'Rows to import'}>
    <table><thead><tr>{['Date / material', 'Ordered', 'Received', 'Used', 'Paid (KES)', 'Supplier / reference', 'Notes', ...(receipt ? ['Receipt'] : [])].map(label => <th key={label}>{label}</th>)}</tr></thead>
      <tbody>{rows.map((line, index) => <tr key={index}>
        <td><strong>{line.material || 'Payment'}</strong><small>{line.date}{line.unit && ` · ${line.unit}`}</small></td>
        {quantities.map(key => <td key={key}>{display(line[key], key === 'paid')}</td>)}
        <td>{line.supplier || '—'}<small>{line.reference}</small></td><td>{line.notes || '—'}</td>
        {receipt && <td>{receipt(index)}</td>}
      </tr>)}</tbody>
    </table>
  </div>
}

function EntryForm({ projectId, name, materials, onSaved, onBusy }: {
  projectId: number
  name: string
  materials: MaterialHistory['materials']
  onSaved: () => void
  onBusy: (busy: boolean) => void
}) {
  const [bulk, setBulk] = useState(false)
  const [sheet, setSheet] = useState('')
  const [preview, setPreview] = useState<HistoryLine[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [receiptRetry, setReceiptRetry] = useState<number | null>(null)

  function setWorking(value: boolean) { setBusy(value); onBusy(value) }
  function updateSheet(value: string) { setSheet(value); setPreview([]); setError(''); setNotice('') }
  async function readFile(file?: File) {
    if (!file) return
    updateSheet('')
    setWorking(true)
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('Split this spreadsheet into CSV files smaller than 2 MB.')
      const contents = await file.text()
      updateSheet(contents)
      setPreview(readMaterialHistorySheet(contents))
    } catch (cause) { setPreview([]); setError(message(cause)) }
    finally { setWorking(false) }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    setError(''); setNotice(''); setReceiptRetry(null)
    if (bulk && !preview.length) {
      try { setPreview(readMaterialHistorySheet(sheet)) } catch (cause) { setError(message(cause)) }
      return
    }
    const fields = new FormData(form)
    const receipt = fields.get('receipt')
    let lines = preview
    if (!bulk) {
      const result = historyLineSchema.safeParse(Object.fromEntries(historyColumns.map(key => [key, fields.get(key)])))
      if (!result.success) { setError(historyIssue(result.error.issues[0]!)); return }
      if (receipt instanceof File && receipt.size > 4 * 1024 * 1024) { setError('Choose a receipt up to 4 MB.'); return }
      lines = [result.data]
    }
    setWorking(true)
    try {
      const result = await projectsApi.addMaterialHistory(projectId, lines)
      const summary = [`${result.added} ${result.added === 1 ? 'record' : 'records'} added to ${name}.`,
        result.duplicates ? `${result.duplicates} already recorded.` : ''].filter(Boolean).join(' ')
      setNotice(summary)
      form.reset(); setPreview([]); setSheet('')
      onSaved()
      if (!bulk && receipt instanceof File && receipt.size) {
        if (result.receiptEntryId === null) setError('This row was entered by someone else. Its recorder can attach the receipt.')
        else {
          try {
            await documentsApi.uploadEvidence(receipt, 'HistoricalMaterialEntry', result.receiptEntryId, 'Receipt')
            setNotice(`${summary} Receipt attached.`)
          } catch (cause) {
            setError(`The record is saved. Receipt upload failed: ${message(cause)}`)
            setReceiptRetry(result.receiptEntryId)
          }
        }
      }
    } catch (cause) { setError(message(cause)) }
    finally { setWorking(false) }
  }
  return <section className="lav-panel mh-panel"><div className="mh-actions mh-modes">
    {['One record', 'Import spreadsheet'].map((label, index) => <button type="button" key={label} aria-pressed={bulk === Boolean(index)}
      disabled={busy} className={`lav-button ${bulk === Boolean(index) ? 'primary' : 'secondary'}`}
      onClick={() => { setBulk(Boolean(index)); setError(''); setNotice(''); setReceiptRetry(null) }}>{label}</button>)}
    </div>
    <form onSubmit={submit}><fieldset disabled={busy}>
      {bulk ? <>
        <p>Paste rows from Excel or choose a CSV, including the headings. Use YYYY-MM-DD or DD/MM/YYYY.
          Import up to {historyBatchLimit} rows per batch. <a href={template} download="material-history.csv">Download blank template</a></p>
        <label className="lav-field">CSV file<input type="file" accept=".csv,text/csv" onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; void readFile(file) }}/></label>
        <label className="lav-field">Spreadsheet rows<textarea value={sheet} onChange={e => updateSheet(e.target.value)} rows={4} placeholder={historyColumns.join(',')}/></label>
        <p>For a receipt covering several materials, enter its full payment on just one row. Identical rows in a building count once. Use a distinct reference for separate transactions.</p>
        {preview.length > 0 && <><h3>Review {preview.length} {preview.length === 1 ? 'row' : 'rows'} for {name}</h3><HistoryTable rows={preview}/></>}
      </> : <>
        <p>Use the date on the record. Fill in what you know. If delivery, use or payment happened later, enter it on its own date.</p>
        <div className="mh-grid">
          {historyColumns.map(key => <label key={key} className="lav-field">{labels[key]}<input name={key}
            required={key === 'date'} type={key === 'date' ? 'date' : 'text'} max={key === 'date' ? todayInKenya() : undefined}
            list={key === 'material' || key === 'unit' ? `mh-${key}` : undefined}
            inputMode={quantities.some(field => field === key) ? 'decimal' : undefined}
            placeholder={key === 'material' ? 'e.g. Cement' : key === 'unit' ? 'e.g. bags' : undefined}/></label>)}
        </div>
        {(['material', 'unit'] as const).map(key => <datalist id={`mh-${key}`} key={key}>
          {[...new Set(materials.map(line => line[key]).filter(Boolean))].map(value => <option key={value} value={value!}/>)}
        </datalist>)}
        <p>For one payment covering several materials, enter the receipt total once on a payment-only row.</p>
        <label className="lav-field">Receipt photo or PDF (optional, up to 4 MB)
          <input name="receipt" type="file" accept="image/jpeg,image/png,image/webp,application/pdf"/></label>
      </>}
      <button type="submit" className="lav-button primary">{busy ? 'Working…' : bulk ? preview.length ? `Save ${preview.length} to ${name}` : 'Preview rows' : 'Save record'}</button>
    </fieldset></form>
    {notice && <p role="status" className="mh-notice">{notice}</p>}
    {error && <p role="alert" className="mh-error">{error}</p>}
    {receiptRetry && <EvidenceReferenceField label="Attach the receipt to the saved record" value="" onChange={() => undefined}
      sourceType="HistoricalMaterialEntry" sourceId={receiptRetry} evidenceKind="Receipt" showReferenceInput={false}/>}
  </section>
}
