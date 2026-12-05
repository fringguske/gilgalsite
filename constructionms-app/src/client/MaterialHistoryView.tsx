import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  historyImportLimit, historyIssue, historyLineSchema, historyPageSize, historyQuantityKeys,
  historyUpdateSchema, historyWriters, receiptTypes, todayInKenya,
  type BuildingHistoryBalances, type HistoryBalanceWithStock, type HistoryEntry, type HistoryLine, type HistoryRevision, type MaterialHistory,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import { dec, formatNumber } from '@/ConstructionMS.Application/Common/Money'
import { documentsApi, materialHistoryApi, materialsApi, projectsApi, type CurrentUser } from './api'
import { EvidenceFiles, EvidenceReferenceField } from './EvidenceReferenceField'
import { ScrollableTable } from './ScrollableTable'
import {
  parseRegister, planImport, readDelimited, readSpreadsheetFile, skippedCsv, suggestStore, suggestTarget,
  type ImportPlan, type ParsedSheet, type PlaceTarget,
} from './materialHistoryImport'
import './live-api.css'
import './material-history.css'

type Tab = 'balances' | 'records' | 'import' | 'add'
type View = 'active' | 'review' | 'voided' | 'all'
type Site = CurrentUser['projects'][number]

const fieldLabels = {
  date: 'Record date', material: 'Material', unit: 'Unit', received: 'Received', used: 'Used', ordered: 'Ordered',
  transferredIn: 'Transferred in', transferredOut: 'Transferred out', paid: 'Paid (KES)', supplier: 'Supplier',
  reference: 'Order, receipt or delivery no.', receiptType: 'Receipt type', vehicle: 'Vehicle', person: 'Person', notes: 'Notes / work area',
  counterpart: 'Other place (if not one of our buildings)', reviewNote: 'What needs checking',
} as const
type TextKey = keyof typeof fieldLabels
const quantityFields = ['received', 'used', 'transferredOut', 'transferredIn', 'ordered'] as const
const template = 'data:text/csv;charset=utf-8,' + encodeURIComponent(
  'Building,Date,Movement,Material,Unit,Quantity,From / to,Paid (KES),Supplier,Reference,Receipt type,Vehicle,Person,Notes\r\n'
  + 'Gilgal 3,2026-07-15,Received,Cement,bags,200,,45000,Supplier name,INV-123,Invoice receipt,KCH 123A,,1 truck\r\n'
  + 'Gilgal 3,2026-07-16,Used,Cement,bags,40,,,,,,,,Ground-floor slab\r\n'
  + 'Gilgal 3,2026-07-17,Transferred out,D12,pcs,20,SNEP HQ,,,,,,Collins,\r\n')

function display(value: string | null, money = false) {
  if (value === null || value === undefined) return ''
  const decimalPlaces = money ? 2 : (value.split('.')[1] ?? '').replace(/0+$/, '').length
  return formatNumber(value, decimalPlaces)
}

/** Whole shillings for totals: 9664723.16 shows as 9,664,723. */
function shillings(value: Parameters<typeof formatNumber>[0]) {
  return formatNumber(value, 0)
}

/** Shows "2026-11-20" as "20 Nov 2026". */
function day(value: string) {
  const [year, month, date] = value.split('-').map(Number)
  return new Date(Date.UTC(year!, month! - 1, date!)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
}

/** Older imports stored the source with a middle dot and a hash sign; show it as plain words. */
function source(value: string) {
  return value.replace(/^Row /, 'workbook row ').replace(/^Workbook row /, 'workbook row ').replace(' \u00b7 ', ', ').replace(/ #(\d+)$/, ' entry $1')
}

function message(error: unknown) { return error instanceof Error ? error.message : 'The request failed. Please try again.' }

function canWrite(user: CurrentUser) { return historyWriters.some(role => role === user.role) }

export default function MaterialHistoryView({ currentUser, embedded = false }: { currentUser: CurrentUser; embedded?: boolean }) {
  const sites = currentUser.projects
  const [searchParams, setSearchParams] = useSearchParams()
  const multiple = sites.length > 1
  const requestedBuilding = searchParams.get('projectId')
  // With several buildings the page opens on all of them; "all" can also be chosen in the list.
  const showAll = multiple && (requestedBuilding === null || requestedBuilding === 'all')
  const projectId = showAll ? 0 : Number(requestedBuilding ?? (sites.length === 1 ? sites[0]!.id : 0))
  const writer = !embedded && canWrite(currentUser)
  const requested = searchParams.get('tab') as Tab | null
  const tab: Tab = requested && (['balances', 'records'].includes(requested) || (writer && ['import', 'add'].includes(requested))) ? requested : 'balances'
  const [busy, setBusy] = useState(false)
  const building = showAll ? undefined : sites.find(site => site.id === projectId)
  const chosen = showAll || Boolean(building)
  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams)
    next.set(key, value)
    setSearchParams(next, { replace: true })
  }
  const tabs: [Tab, string][] = [['balances', 'Balances'], ['records', 'Records'], ...(writer ? [['import', 'Import workbook'], ['add', 'Add a record']] as [Tab, string][] : [])]
  return <div className={embedded ? 'mh-view' : 'lav-view mh-view'}>
    {!embedded && <header className="lav-page-head"><div><h1>Material history</h1></div></header>}
    <div className="mh-toolbar">
      <label className="lav-field mh-building">Building
        <select value={showAll ? 'all' : building?.id ?? ''} disabled={busy || !sites.length} onChange={event => setParam('projectId', event.target.value)}>
          {multiple ? <option value="all">All buildings</option>
            : !building && <option value="">{sites.length ? 'Choose a building' : 'No assigned buildings'}</option>}
          {sites.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}
        </select>
      </label>
      {chosen && <nav className="mh-tabs" aria-label="Material history sections">
        {tabs.map(([value, label]) => <button type="button" key={value} disabled={busy} aria-current={tab === value ? 'page' : undefined}
          className={tab === value ? 'active' : ''} onClick={() => setParam('tab', value)}>{label}</button>)}
      </nav>}
      {embedded && chosen && <Link className="mh-open" to={`/material-history?projectId=${building?.id ?? 'all'}`}>Open material history</Link>}
    </div>
    {chosen && <BuildingHistory key={building?.id ?? 'all'} site={building ?? null} sites={sites} user={currentUser} tab={tab}
      writer={writer} onBusy={setBusy} onTab={value => setParam('tab', value)} onBuilding={id => setParam('projectId', String(id))}/>}
  </div>
}

function BuildingHistory({ site, sites, user, tab, writer, onBusy, onTab, onBuilding }: {
  /** null shows every building. */
  site: Site | null; sites: Site[]; user: CurrentUser; tab: Tab; writer: boolean
  onBusy: (busy: boolean) => void; onTab: (tab: Tab) => void; onBuilding: (id: number) => void
}) {
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [view, setView] = useState<View>('active')
  const [dates, setDates] = useState({ from: '', to: '' })
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<MaterialHistory | null>(null)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError('')
    const query = { page, q: search || undefined, view, from: dates.from || undefined, to: dates.to || undefined }
    const load = site ? projectsApi.materialHistory(site.id, query, controller.signal) : materialHistoryApi.records(query, controller.signal)
    load
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(error => { if (!controller.signal.aborted) setLoadError(message(error)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [site, page, search, view, dates, revision])
  const refresh = (text?: string) => { if (text) setNotice(text); setRevision(value => value + 1) }

  if (tab === 'import') return <ImportPanel site={site} sites={sites} onBusy={onBusy} onImported={text => { setNotice(text); setPage(1); refresh(); onTab('balances') }}/>
  if (tab === 'add') return <EntryForm site={site} sites={sites} materials={data?.balances ?? []} onBusy={onBusy} onSaved={() => { setPage(1); refresh() }}/>
  return <>
    {notice && <p role="status" className="mh-notice mh-banner">{notice} <button type="button" className="mh-link" onClick={() => setNotice('')}>Dismiss</button></p>}
    {loadError ? <section className="lav-panel mh-panel"><p role="alert">{loadError} <button className="lav-button secondary" onClick={() => refresh()}>Retry</button></p></section>
      : !data ? <section className="lav-panel mh-panel"><p role="status">Loading history…</p></section>
        : tab === 'balances'
          ? site ? <BalancesPanel data={data} site={site} user={user} writer={writer} onReview={() => { setView('review'); setPage(1); onTab('records') }} onChanged={refresh}/>
            : <AllBalancesPanel user={user} writer={writer} revision={revision} onBuilding={onBuilding} onChanged={refresh}/>
          : <RecordsPanel data={data} site={site} sites={sites} user={user} writer={writer} loading={loading} page={page} view={view} query={query}
            dates={dates} onDates={value => { setDates(value); setPage(1) }}
            onPage={setPage} onView={value => { setView(value); setPage(1) }} onQuery={setQuery}
            onSearch={() => { setSearch(query.trim()); setPage(1) }} onChanged={refresh}/>}
  </>
}

function BalancesPanel({ data, site, user, writer, onReview, onChanged }: {
  data: MaterialHistory; site: Site; user: CurrentUser; writer: boolean; onReview: () => void; onChanged: (notice: string) => void
}) {
  const [renaming, setRenaming] = useState<HistoryBalanceWithStock | null>(null)
  const ready = data.balances.filter(line => dec(line.balance).gt(0) && line.inStock === null && !line.openingPending)
  const short = data.balances.filter(line => dec(line.balance).lt(0))
  return <section className="lav-panel mh-panel" aria-label={`${site.name} balances`}>
    <div className="mh-stats">
      <div className="mh-stat"><span>Materials in the records</span><strong>{data.balances.length}</strong></div>
      <div className="mh-stat"><span>Paid in the records</span><strong>KES {shillings(data.paid)}</strong></div>
      <div className="mh-stat"><span>Records to check</span><strong>{data.counts.review}</strong>
        {data.counts.review > 0 && <button type="button" className="mh-link" onClick={onReview}>Review them</button>}</div>
      <div className="mh-stat"><span>Not yet in current stock</span><strong>{ready.length}</strong></div>
    </div>
    {data.balances.length === 0 ? <p>No material records for {site.name} yet. {writer && 'Use Import workbook to bring in the paper register.'}</p> : <>
      <div className="mh-callout">
        <p>Balance = received + transferred in − used − transferred out, per material and unit.</p>
        {user.role === 'Storekeeper' && ready.length > 0
          && <Link className="lav-button primary" to={`/opening-positions?history=1&projectId=${site.id}`}>Send balances as opening stock</Link>}
        {short.length > 0 && <p className="mh-warning">{short.length} {short.length === 1 ? 'material shows' : 'materials show'} more used or sent out than received.</p>}
      </div>
      <BalanceTable balances={data.balances} writer={writer} onRename={setRenaming}/>
      {data.suppliers.length > 0 && <details className="mh-totals"><summary>Paid by supplier</summary>
        <ul className="mh-plain">{data.suppliers.map(item => <li key={item.supplier}>{item.supplier}: <strong>KES {shillings(item.paid)}</strong></li>)}</ul>
      </details>}
    </>}
    {renaming && <RenameDialog line={renaming} onClose={() => setRenaming(null)} onSaved={text => { setRenaming(null); onChanged(text) }}/>}
  </section>
}

function BalanceTable({ balances, writer, onRename, label = 'Balances by material and unit' }: {
  balances: HistoryBalanceWithStock[]; writer: boolean; onRename: (line: HistoryBalanceWithStock) => void; label?: string
}) {
  return <ScrollableTable className="mh-scroll" label={label}>
    <table><thead><tr>{['Material', 'Unit', 'Received', 'Transferred in', 'Used', 'Transferred out', 'Balance by records', 'In current stock', ...(writer ? [''] : [])]
      .map((label, index) => <th scope="col" key={index}>{label}</th>)}</tr></thead>
      <tbody>{balances.map(line => <tr key={line.key} className={dec(line.balance).lt(0) ? 'mh-short' : undefined}>
        <th scope="row">{line.material}<small>{line.records} {line.records === 1 ? 'record' : 'records'}{line.flagged ? `, ${line.flagged} to check` : ''}{line.lastDate ? `, last on ${day(line.lastDate)}` : ''}</small></th>
        <td>{line.unit}</td>
        <td>{display(line.received)}</td><td>{display(line.transferredIn)}</td>
        <td>{display(line.used)}</td><td>{display(line.transferredOut)}</td>
        <td><strong>{display(line.balance)}</strong></td>
        <td>{line.inStock !== null ? <>{display(line.inStock)}<small>in the stock ledger</small></>
          : line.openingPending ? <small>Opening stock awaiting approval</small>
            : line.catalog ? <small>Not yet (catalog name: {line.catalog.name})</small>
              : <small>Not in the material catalog</small>}</td>
        {writer && <td><button type="button" className="mh-link" onClick={() => onRename(line)}>Rename or convert</button></td>}
      </tr>)}</tbody></table>
  </ScrollableTable>
}

/** Balances for every building, one table each. */
function AllBalancesPanel({ user, writer, revision, onBuilding, onChanged }: {
  user: CurrentUser; writer: boolean; revision: number; onBuilding: (id: number) => void; onChanged: (notice: string) => void
}) {
  const [buildings, setBuildings] = useState<BuildingHistoryBalances[] | null>(null)
  const [error, setError] = useState('')
  const [renaming, setRenaming] = useState<HistoryBalanceWithStock | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    materialHistoryApi.balances(controller.signal)
      .then(result => { if (!controller.signal.aborted) setBuildings(result) })
      .catch(cause => { if (!controller.signal.aborted) setError(message(cause)) })
    return () => controller.abort()
  }, [revision])
  if (error) return <section className="lav-panel mh-panel"><p role="alert">{error}</p></section>
  if (!buildings) return <section className="lav-panel mh-panel"><p role="status">Loading balances…</p></section>
  const paid = buildings.reduce((total, item) => total.plus(item.paid), dec(0))
  const review = buildings.reduce((total, item) => total + item.review, 0)
  return <section className="lav-panel mh-panel" aria-label="Balances for all buildings">
    <div className="mh-stats">
      <div className="mh-stat"><span>Buildings with records</span><strong>{buildings.length}</strong></div>
      <div className="mh-stat"><span>Paid in the records</span><strong>KES {shillings(paid)}</strong></div>
      <div className="mh-stat"><span>Records to check</span><strong>{review}</strong></div>
    </div>
    {buildings.length === 0 ? <p>No material records yet. {writer && 'Use Import workbook to bring in the paper register.'}</p> : <>
      <div className="mh-callout"><p>Balance = received + transferred in − used − transferred out, per material and unit.</p></div>
      {buildings.map(item => {
        const ready = item.balances.filter(line => dec(line.balance).gt(0) && line.inStock === null && !line.openingPending)
        return <section key={item.projectId} className="mh-building-balances">
          <header>
            <h3>{item.projectName}</h3>
            <div className="mh-actions">
              <button type="button" className="mh-link" onClick={() => onBuilding(item.projectId)}>Open {item.projectName}</button>
              {user.role === 'Storekeeper' && ready.length > 0
                && <Link to={`/opening-positions?history=1&projectId=${item.projectId}`}>Send balances as opening stock</Link>}
            </div>
          </header>
          {item.balances.length ? <BalanceTable balances={item.balances} writer={writer} onRename={setRenaming} label={`Balances for ${item.projectName}`}/> : <p>Payments only.</p>}
        </section>
      })}
    </>}
    {renaming && <RenameDialog line={renaming} onClose={() => setRenaming(null)} onSaved={text => { setRenaming(null); onChanged(text) }}/>}
  </section>
}

function movementLines(entry: HistoryEntry, projectId: number): string[] {
  const unit = entry.unit ?? ''
  if (entry.projectId !== projectId) return [`Transferred in ${display(entry.transferredOut)} ${unit} from ${entry.projectName}`]
  const lines: string[] = []
  if (entry.received) lines.push(`Received ${display(entry.received)} ${unit}`)
  if (entry.used) lines.push(`Used ${display(entry.used)} ${unit}`)
  if (entry.transferredOut) lines.push(`Transferred out ${display(entry.transferredOut)} ${unit} to ${entry.counterpartProjectName ?? entry.counterpart ?? 'a place not written'}`)
  if (entry.transferredIn) lines.push(`Transferred in ${display(entry.transferredIn)} ${unit} from ${entry.counterpart ?? 'a place not written'}`)
  if (entry.ordered) lines.push(`Ordered ${display(entry.ordered)} ${unit}`)
  if (entry.paid) lines.push(`Paid KES ${display(entry.paid, true)}`)
  if (!lines.length) lines.push(entry.counterpart ? `Movement to or from ${entry.counterpart}, quantity not written` : 'Quantity not written')
  return lines
}

function RecordsPanel(props: {
  data: MaterialHistory; site: Site | null; sites: Site[]; user: CurrentUser; writer: boolean; loading: boolean; page: number; view: View; query: string
  dates: { from: string; to: string }; onDates: (dates: { from: string; to: string }) => void
  onPage: (page: number) => void; onView: (view: View) => void; onQuery: (query: string) => void; onSearch: () => void; onChanged: (notice: string) => void
}) {
  const { data, site, sites, user, writer, loading, page, view, query, dates } = props
  const perspective = (entry: HistoryEntry) => site?.id ?? entry.projectId
  const [open, setOpen] = useState<HistoryEntry | null>(null)
  const [reason, setReason] = useState<{ title: string; detail: string; preset?: string; action: (reason: string) => Promise<string> } | null>(null)
  const pages = Math.max(1, Math.ceil(data.total / historyPageSize))
  const ask = (title: string, detail: string, action: (reason: string) => Promise<string>, preset?: string) => setReason({ title, detail, action, preset })
  return <section className="lav-panel mh-panel mh-records" aria-label={`${site?.name ?? 'All buildings'} records`}>
    <form className="mh-filters" onSubmit={event => { event.preventDefault(); props.onSearch() }}>
      <label className="lav-field">Search<input type="search" value={query} maxLength={100} placeholder="Material, supplier, note, vehicle…" onChange={event => props.onQuery(event.target.value)}/></label>
      <label className="lav-field">Show<select value={view} onChange={event => props.onView(event.target.value as View)}>
        <option value="active">Active records ({data.counts.active})</option>
        <option value="review">To check ({data.counts.review})</option>
        <option value="voided">Voided ({data.counts.voided})</option>
        <option value="all">All</option>
      </select></label>
      <label className="lav-field mh-date">From<input type="date" value={dates.from} max={dates.to || todayInKenya()}
        onChange={event => props.onDates({ ...dates, from: event.target.value })}/></label>
      <label className="lav-field mh-date">To<input type="date" value={dates.to} min={dates.from || undefined} max={todayInKenya()}
        onChange={event => props.onDates({ ...dates, to: event.target.value })}/></label>
      <button type="submit" className="lav-button secondary">Search</button>
    </form>
    {(dates.from || dates.to) && <p className="mh-hint">Showing records dated {dates.from ? `from ${day(dates.from)}` : ''}{dates.from && dates.to ? ' ' : ''}{dates.to ? `to ${day(dates.to)}` : ''}.
      Records without a date are hidden while dates are set. <button type="button" className="mh-link" onClick={() => props.onDates({ from: '', to: '' })}>Clear dates</button></p>}
    {loading && <p role="status">Updating…</p>}
    {data.total === 0 ? <p>No records match.</p> : <ScrollableTable className="mh-scroll" label="Material history records">
      <table><thead><tr>{['Date', ...(site ? [] : ['Building']), 'Material and movement', 'Supplier, receipt, vehicle', 'Notes', ''].map((label, index) => <th scope="col" key={index}>{label}</th>)}</tr></thead>
        <tbody>{data.entries.map(row => ({ ...row, canEdit: writer && row.canEdit })).map(entry => <tr key={entry.id} className={entry.voidedAt ? 'mh-voided' : undefined}>
          <td>{entry.date ? day(entry.date) : <span className="mh-flag">No date</span>}</td>
          {!site && <td>{entry.projectName}</td>}
          <td><strong>{entry.material ?? 'Payment'}</strong>{movementLines(entry, perspective(entry)).map(line => <small key={line}>{line}</small>)}</td>
          <td>{[entry.supplier, entry.receiptType, entry.reference, entry.vehicle, entry.person].filter(Boolean).join(', ')}</td>
          <td>{entry.notes}
            {entry.needsReview && !entry.voidedAt && <span className="mh-flag mh-tag" title={entry.reviewNote ?? undefined}>To check</span>}
            {entry.voidedAt && <span className="mh-flag">Voided: {entry.voidReason}</span>}
            {entry.updatedAt && <small>Changed by {entry.updater}: {entry.changeReason}</small>}</td>
          <td className="mh-row-actions">
            <button type="button" className="mh-link" onClick={() => setOpen(entry)}>{entry.canEdit && !entry.voidedAt ? 'Edit' : 'Details'}</button>
            {entry.canEdit && entry.needsReview && !entry.voidedAt && <button type="button" className="mh-link" onClick={() => ask('Mark as checked',
              `${entry.material ?? 'Record'}, ${entry.date ? day(entry.date) : 'no date'}`, async text => {
                const { id, projectId, ...rest } = entry
                const update = historyUpdateSchema.parse({ ...pickLine(rest), projectId, needsReview: false, reviewNote: null, reason: text })
                await materialHistoryApi.update(id, update)
                return 'Record marked as checked.'
              }, 'Checked against the paper record')}>Mark checked</button>}
            {entry.canEdit && <button type="button" className="mh-link" onClick={() => entry.voidedAt
              ? ask('Restore record', 'The record will count in the balances again.', async text => { await materialHistoryApi.restore(entry.id, text); return 'Record restored.' })
              : ask('Void record', 'A voided record stays in the history but no longer counts in the balances.', async text => { await materialHistoryApi.void(entry.id, text); return 'Record voided.' })}>
              {entry.voidedAt ? 'Restore' : 'Void'}</button>}
          </td>
        </tr>)}</tbody></table>
    </ScrollableTable>}
    {data.total > historyPageSize && <div className="mh-actions"><button className="lav-button secondary" disabled={page === 1} onClick={() => props.onPage(page - 1)}>Previous</button>
      <span>Page {page} of {pages}</span>
      <button className="lav-button secondary" disabled={page >= pages} onClick={() => props.onPage(page + 1)}>Next</button></div>}
    {site && writer && data.batches.length > 0 && <details className="mh-totals" open={data.batches.some(batch => batch.batch === null && batch.active > 0)}>
      <summary>Imports and earlier uploads for {site.name}</summary>
      <p>Each workbook import is one line. Voiding an import voids its records in <strong>every building it reached</strong>.
        Records added before imports were tracked, such as an earlier CSV upload, are a separate line for this building only.
        Voided records stay visible under Voided and can be restored.</p>
      <div className="mh-batches">{data.batches.map(batch => {
        const earlier = batch.batch === null
        const when = new Date(batch.recordedAt).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
        const reach = batch.buildings.join(', ')
        const elsewhere = batch.buildings.filter(name => name !== site.name)
        return <article key={batch.batch ?? 'earlier'} className={earlier ? 'earlier' : undefined}>
          <div>
            <strong>{earlier ? `Earlier records for ${site.name}` : `Workbook import of ${when}`}</strong>
            <small>{earlier ? 'Added before imports were tracked, for example the first CSV upload' : `Imported by ${batch.recorder}. Added records to ${reach}.`}</small>
            <small>{batch.active} active here{batch.voided ? `, ${batch.voided} voided` : ''}</small>
          </div>
          <div className="mh-batch-actions">
            {batch.active > 0 && <button type="button" className="lav-button secondary" onClick={() => ask(
              earlier ? `Void the ${batch.active} earlier records for ${site.name}` : 'Void this whole import',
              earlier ? `Only the ${batch.active} records for ${site.name} that were added before imports were tracked are voided. Records from workbook imports are not touched.`
                : `Every record from this import is voided in ${reach}${elsewhere.length ? `, not only in ${site.name}` : ''}. To remove an earlier upload instead, use the "Earlier records" line.`,
              async text => { const result = await materialHistoryApi.voidBatch(batch.batch, earlier ? site.id : null, text); return `${result.voided} records voided.` })}>
              {earlier ? `Void these ${batch.active} earlier records` : elsewhere.length ? `Void this import in all ${batch.buildings.length} buildings` : 'Void this import'}</button>}
            {batch.voided > 0 && <button type="button" className="lav-button secondary" onClick={() => ask(
              earlier ? `Restore earlier records for ${site.name}` : 'Restore this import',
              `Brings back the records voided together most recently${earlier ? '' : ` in ${reach}`}. Records voided one at a time before that stay voided.`,
              async text => { const result = await materialHistoryApi.restoreBatch(batch.batch, earlier ? site.id : null, text); return `${result.restored} records restored.` })}>
              {earlier ? 'Restore these earlier records' : 'Restore this import'}</button>}
          </div>
        </article>
      })}</div>
    </details>}
    {open && <EntryDialog entry={open} site={site} sites={sites} user={user} onClose={() => setOpen(null)} onSaved={text => { setOpen(null); props.onChanged(text) }}/>}
    {reason && <ReasonDialog title={reason.title} detail={reason.detail} preset={reason.preset} onClose={() => setReason(null)}
      onConfirm={async text => { const result = await reason.action(text); setReason(null); props.onChanged(result) }}/>}
  </section>
}

function pickLine(entry: Partial<HistoryEntry>): Record<string, unknown> {
  const keys = ['date', 'material', 'unit', ...historyQuantityKeys, 'paid', 'counterpartProjectId', 'counterpart', 'supplier', 'reference',
    'receiptType', 'vehicle', 'person', 'notes', 'needsReview', 'reviewNote', 'sourceRef'] as const
  return Object.fromEntries(keys.map(key => [key, entry[key] ?? null]))
}

function Dialog({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [onClose])
  return <div className="mh-dialog-wrap"><button type="button" className="mh-dialog-backdrop" aria-label="Close" onClick={onClose}/>
    <section className={`lav-panel mh-dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
      <header><h2>{title}</h2><button type="button" aria-label="Close" onClick={onClose}>×</button></header>
      {children}
    </section></div>
}

function ReasonDialog({ title, detail, preset, onClose, onConfirm }: {
  title: string; detail: string; preset?: string; onClose: () => void; onConfirm: (reason: string) => Promise<void>
}) {
  const [reason, setReason] = useState(preset ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <Dialog title={title} onClose={busy ? () => undefined : onClose}>
    <form className="mh-panel" onSubmit={async event => {
      event.preventDefault()
      setBusy(true); setError('')
      try { await onConfirm(reason.trim()) } catch (cause) { setError(message(cause)); setBusy(false) }
    }}><p>{detail}</p>
      <label className="lav-field">Reason<textarea autoFocus required minLength={3} maxLength={300} rows={2} value={reason} onChange={event => setReason(event.target.value)}/></label>
      {error && <p role="alert" className="mh-error">{error}</p>}
      <div className="mh-actions"><button type="button" className="lav-button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="lav-button primary" disabled={busy || reason.trim().length < 3}>{busy ? 'Saving…' : 'Confirm'}</button></div>
    </form>
  </Dialog>
}

function RenameDialog({ line, onClose, onSaved }: { line: HistoryBalanceWithStock; onClose: () => void; onSaved: (notice: string) => void }) {
  const [form, setForm] = useState({ toMaterial: line.material, toUnit: line.unit, factor: '1', reason: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [catalog, setCatalog] = useState<{ id: number; name: string; unit: string }[]>([])
  useEffect(() => {
    const controller = new AbortController()
    materialsApi.list({ page: 1, pageSize: 100 }, controller.signal)
      .then(result => setCatalog(result.items.map(item => ({ id: item.id, name: item.name, unit: item.unit }))
        .sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => setCatalog([]))
    return () => controller.abort()
  }, [])
  const chosen = catalog.find(item => item.name === form.toMaterial && item.unit === form.toUnit)
  return <Dialog title={`Rename or convert ${line.material}`} onClose={busy ? () => undefined : onClose}>
    <form className="mh-panel" onSubmit={async event => {
      event.preventDefault()
      setBusy(true); setError('')
      try {
        const result = await materialHistoryApi.rename({ material: line.material, unit: line.unit, ...form, reason: form.reason.trim() })
        onSaved(`${result.updated} records now use ${form.toMaterial} (${form.toUnit}).`)
      } catch (cause) { setError(message(cause)); setBusy(false) }
    }}>
      <p>Changes every active record of {line.material} in {line.unit}, in every building you can see. Use the same name as another
        material to merge them. To convert units, multiply: for example 36 jerricans of 25 litres become litres with a factor of 25.</p>
      {catalog.length > 0 && <label className="lav-field">Match a catalog material (so it can become opening stock)
        <select value={chosen ? String(chosen.id) : ''} onChange={event => {
          const item = catalog.find(entry => String(entry.id) === event.target.value)
          if (item) setForm({ ...form, toMaterial: item.name, toUnit: item.unit })
        }}><option value="">Keep my own name</option>
          {catalog.map(item => <option key={item.id} value={item.id}>{item.name} ({item.unit})</option>)}
        </select>
        {line.catalog && <small>Already matches {line.catalog.name} ({line.catalog.unit}).</small>}
        {chosen && chosen.unit.toLowerCase() !== line.unit.toLowerCase() && <small>The catalog counts in {chosen.unit}; set how many {chosen.unit} make one {line.unit} below.</small>}
      </label>}
      <div className="mh-grid">
        <label className="lav-field">New name<input required maxLength={150} value={form.toMaterial} onChange={event => setForm({ ...form, toMaterial: event.target.value })}/></label>
        <label className="lav-field">Unit<input required maxLength={40} value={form.toUnit} onChange={event => setForm({ ...form, toUnit: event.target.value })}/></label>
        <label className="lav-field">Multiply quantities by<input required inputMode="decimal" value={form.factor} onChange={event => setForm({ ...form, factor: event.target.value })}/></label>
      </div>
      <label className="lav-field">Reason<textarea required minLength={3} maxLength={300} rows={2} value={form.reason} onChange={event => setForm({ ...form, reason: event.target.value })}/></label>
      {error && <p role="alert" className="mh-error">{error}</p>}
      <div className="mh-actions"><button type="button" className="lav-button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="lav-button primary" disabled={busy || form.reason.trim().length < 3}>{busy ? 'Saving…' : 'Apply'}</button></div>
    </form>
  </Dialog>
}

type Draft = Record<TextKey | 'received' | 'used' | 'ordered' | 'transferredIn' | 'transferredOut' | 'counterpartProjectId' | 'projectId', string> & { needsReview: boolean }

function draftFrom(entry: Partial<HistoryEntry> & { projectId: number }): Draft {
  // The database pads decimals ("1.000"); show them as written ("1").
  const numeric = new Set<keyof HistoryEntry>([...historyQuantityKeys, 'paid'])
  const value = (key: keyof HistoryEntry) => {
    if (entry[key] === null || entry[key] === undefined) return ''
    const text = String(entry[key])
    return numeric.has(key) ? text.replace(/^(\d+)\.(\d*?)0+$/, (_, whole: string, fraction: string) => fraction ? `${whole}.${fraction}` : whole) : text
  }
  return {
    date: value('date'), material: value('material'), unit: value('unit'), received: value('received'), used: value('used'),
    ordered: value('ordered'), transferredIn: value('transferredIn'), transferredOut: value('transferredOut'), paid: value('paid'),
    supplier: value('supplier'), reference: value('reference'), vehicle: value('vehicle'), person: value('person'), notes: value('notes'),
    counterpart: value('counterpart'), reviewNote: value('reviewNote'), counterpartProjectId: value('counterpartProjectId'),
    receiptType: value('receiptType'),
    projectId: String(entry.projectId), needsReview: Boolean(entry.needsReview),
  }
}

function lineFromDraft(draft: Draft, sourceRef: string | null) {
  const { projectId, counterpartProjectId, ...rest } = draft
  return { ...rest, counterpartProjectId: counterpartProjectId || null, sourceRef, projectId: Number(projectId) }
}

function EntryFields({ draft, onChange, sites, materials, chooseBuilding }: {
  draft: Draft; onChange: (draft: Draft) => void; sites: Site[]; materials: HistoryBalanceWithStock[]; chooseBuilding: boolean
}) {
  const set = (key: keyof Draft, value: string | boolean) => onChange({ ...draft, [key]: value })
  const input = (key: TextKey | (typeof quantityFields)[number], extra: Record<string, unknown> = {}) => <label key={key} className="lav-field">
    {fieldLabels[key]}<input name={key} value={draft[key]} onChange={event => set(key, event.target.value)} {...extra}/></label>
  const decimal = { inputMode: 'decimal', autoComplete: 'off' }
  return <>
    <div className="mh-grid">
      {chooseBuilding && <label className="lav-field">Building<select value={draft.projectId} onChange={event => set('projectId', event.target.value)}>
        {sites.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}</select></label>}
      {input('date', { type: 'date', max: todayInKenya(), required: !draft.needsReview })}
      {input('material', { list: 'mh-material', placeholder: 'e.g. Cement', maxLength: 150 })}
      {input('unit', { list: 'mh-unit', placeholder: 'e.g. bags', maxLength: 40 })}
    </div>
    <h3 className="mh-subhead">Quantities</h3>
    <p className="mh-hint">Usually one box per record: Received for a delivery, Used for work on site, Transferred out or in for material moved between places.</p>
    <div className="mh-grid">
      {quantityFields.map(key => input(key, decimal))}
      {input('paid', decimal)}
    </div>
    <div className="mh-grid">
      <label className="lav-field">Sent to which of our buildings<select value={draft.counterpartProjectId} onChange={event => set('counterpartProjectId', event.target.value)}>
        <option value="">None</option>
        {sites.filter(site => String(site.id) !== draft.projectId).map(site => <option key={site.id} value={site.id}>{site.name}</option>)}
      </select></label>
      {input('counterpart', { maxLength: 150, placeholder: 'e.g. Mashawnet, SCA quarry' })}
    </div>
    <div className="mh-grid">
      {input('supplier', { maxLength: 150 })}{input('reference', { maxLength: 120 })}
      <label className="lav-field">{fieldLabels.receiptType}<select value={draft.receiptType} onChange={event => set('receiptType', event.target.value)}>
        <option value="">Not recorded</option>
        {receiptTypes.map(item => <option key={item} value={item}>{item}</option>)}
      </select></label>
      {input('vehicle', { maxLength: 40 })}{input('person', { maxLength: 100 })}
    </div>
    <label className="lav-field">{fieldLabels.notes}<textarea maxLength={500} rows={2} value={draft.notes} onChange={event => set('notes', event.target.value)}/></label>
    <label className="mh-check"><input type="checkbox" checked={draft.needsReview} onChange={event => set('needsReview', event.target.checked)}/> Needs checking against the paper record or the site</label>
    {draft.needsReview && input('reviewNote', { maxLength: 500 })}
    {(['material', 'unit'] as const).map(key => <datalist id={`mh-${key}`} key={key}>
      {[...new Set(materials.map(line => line[key]))].map(value => <option key={value} value={value}/>)}
    </datalist>)}
  </>
}

function EntryDialog({ entry, site, sites, user, onClose, onSaved }: {
  entry: HistoryEntry; site: Site | null; sites: Site[]; user: CurrentUser; onClose: () => void; onSaved: (notice: string) => void
}) {
  const editable = entry.canEdit && !entry.voidedAt
  const [draft, setDraft] = useState(() => draftFrom(entry))
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revisions, setRevisions] = useState<HistoryRevision[] | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    materialHistoryApi.revisions(entry.id, controller.signal).then(setRevisions).catch(() => setRevisions([]))
    return () => controller.abort()
  }, [entry.id])
  const incoming = site !== null && entry.projectId !== site.id
  return <Dialog title={editable ? 'Edit record' : 'Record details'} onClose={busy ? () => undefined : onClose} wide>
    <div className="mh-panel">
      <p className="mh-meta">Entered by {entry.recorder} ({entry.recordedRole}) on {day(entry.recordedAt.slice(0, 10))}
        .{entry.sourceRef ? ` From ${source(entry.sourceRef)}.` : ''}{incoming ? ` Recorded at ${entry.projectName}.` : ''}</p>
      {editable ? <form onSubmit={async event => {
        event.preventDefault()
        const parsed = historyUpdateSchema.safeParse({ ...lineFromDraft(draft, entry.sourceRef), reason })
        if (!parsed.success) { setError(historyIssue(parsed.error.issues[0]!)); return }
        setBusy(true); setError('')
        try { await materialHistoryApi.update(entry.id, parsed.data); onSaved('Record updated. The balances use the new figures.') }
        catch (cause) { setError(message(cause)); setBusy(false) }
      }}><fieldset disabled={busy}>
        <EntryFields draft={draft} onChange={setDraft} sites={sites} materials={[]} chooseBuilding/>
        <label className="lav-field">Why is this changing?<textarea required minLength={3} maxLength={300} rows={2} value={reason}
          placeholder="e.g. Counted on site 2 December; delivery note shows 220 bags" onChange={event => setReason(event.target.value)}/></label>
        {error && <p role="alert" className="mh-error">{error}</p>}
        <div className="mh-actions"><button type="button" className="lav-button secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="lav-button primary">{busy ? 'Saving…' : 'Save changes'}</button></div>
      </fieldset></form> : <dl className="mh-details">
        {movementLines(entry, site?.id ?? entry.projectId).map(line => <div key={line}><dt>Movement</dt><dd>{line}</dd></div>)}
        {(['date', 'material', 'supplier', 'reference', 'receiptType', 'vehicle', 'person', 'notes', 'reviewNote'] as const).filter(key => entry[key])
          .map(key => <div key={key}><dt>{fieldLabels[key]}</dt><dd>{String(entry[key])}</dd></div>)}
      </dl>}
      {!incoming && <EvidenceFiles kind="Receipt" label="Receipt files" sourceType="HistoricalMaterialEntry" sourceId={entry.id}
        canUpload={editable && user.id === entry.recordedBy && user.role === entry.recordedRole}/>}
      <h3 className="mh-subhead">Change history</h3>
      {revisions === null ? <p role="status">Loading…</p> : revisions.length === 0 ? <p>No changes since it was entered.</p>
        : <ol className="mh-revisions">{revisions.map(item => <li key={item.id}>
          <strong>{new Date(item.changedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}, {item.changedBy} ({item.changedRole})</strong>: {item.reason}
          <ul>{item.changes.map(change => <li key={change.field}>{change.field} changed from {String(change.before ?? 'blank')} to {String(change.after ?? 'blank')}</li>)}</ul>
        </li>)}</ol>}
    </div>
  </Dialog>
}

const placeMemoryKey = 'mh-place-mapping'

function rememberedPlaces(): Record<string, PlaceTarget> {
  try { return JSON.parse(localStorage.getItem(placeMemoryKey) ?? '{}') as Record<string, PlaceTarget> } catch { return {} }
}

function ImportPanel({ site, sites, onBusy, onImported }: {
  site: Site | null; sites: Site[]; onBusy: (busy: boolean) => void; onImported: (notice: string) => void
}) {
  const fallbackStore = site?.id ?? sites[0]!.id
  const [parsed, setParsed] = useState<ParsedSheet | null>(null)
  const [fileName, setFileName] = useState('')
  const [pasted, setPasted] = useState('')
  const [mapping, setMapping] = useState<Record<string, PlaceTarget>>({})
  const [storeId, setStoreId] = useState(fallbackStore)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [showAll, setShowAll] = useState(false)
  const plan: ImportPlan | null = useMemo(() => parsed ? planImport(parsed, sites, mapping, storeId) : null, [parsed, sites, mapping, storeId])

  function working(value: boolean) { setBusy(value); onBusy(value) }
  function load(sheetRows: Parameters<typeof parseRegister>[0], name: string) {
    const result = parseRegister(sheetRows)
    const memory = rememberedPlaces()
    const next = Object.fromEntries(result.places.map(place => {
      const saved = memory[place.key]
      const valid = saved === 'outside' || sites.some(item => item.id === saved)
      return [place.key, valid ? saved! : suggestTarget(place.key, sites)]
    }))
    setMapping(next)
    setStoreId(result.hasBuildingColumn ? suggestStore(result, next) ?? fallbackStore : fallbackStore)
    setParsed(result)
    setFileName(name)
    setShowAll(false)
  }
  async function readFile(file?: File) {
    if (!file) return
    setError(''); setParsed(null); working(true)
    try { load(await readSpreadsheetFile(file), file.name) } catch (cause) { setError(message(cause)) } finally { working(false) }
  }
  async function save() {
    if (!plan?.rows.length) return
    working(true); setError('')
    try {
      try { localStorage.setItem(placeMemoryKey, JSON.stringify({ ...rememberedPlaces(), ...mapping })) } catch { /* per-browser convenience only */ }
      const result = await materialHistoryApi.import(plan.rows.map(({ sheetRow: _row, ...row }) => row))
      const parts = result.byProject.map(item => `${item.projectName} ${item.added}`).join(', ')
      onImported(`${result.added} records imported (${parts}).${result.duplicates ? ` ${result.duplicates} were already recorded and were skipped.` : ''}`)
    } catch (cause) { setError(message(cause)); working(false) }
  }

  const perBuilding = plan ? sites.map(item => {
    const rows = plan.rows.filter(row => row.projectId === item.id)
    const incoming = plan.rows.filter(row => row.counterpartProjectId === item.id)
    return { site: item, rows: rows.length, incoming: incoming.length, review: rows.filter(row => row.needsReview).length,
      paid: rows.reduce((total, row) => total.plus(row.paid ?? 0), dec(0)) }
  }).filter(item => item.rows || item.incoming) : []
  const tooMany = (plan?.rows.length ?? 0) > historyImportLimit
  return <section className="lav-panel mh-panel" aria-label="Import workbook">
    <h2>Import the paper register</h2>
    <p>Choose the Excel workbook (.xlsx) or a CSV. The register layout is read as it is: Building, Record date, Material, Unit, Quantity,
      Movement type (Received, Delivery, Used, Transfer), Net weight, LENGTH, Paid, Supplier, DELIVERY NO, vehicle, person and review notes.
      Nothing is saved until you press Import. Importing the same workbook again only adds rows that are new. <a href={template} download="material-history-template.csv">Download a blank template</a></p>
    <fieldset disabled={busy}>
      <label className="lav-field">Workbook or CSV<input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void readFile(file) }}/></label>
      <details><summary>Or paste rows copied from Excel</summary>
        <label className="lav-field">Rows including the headings<textarea rows={4} value={pasted} onChange={event => setPasted(event.target.value)}/></label>
        <button type="button" className="lav-button secondary" disabled={!pasted.trim()} onClick={() => {
          setError('')
          try { load({ name: 'Pasted rows', rows: readDelimited(pasted) }, 'pasted rows') } catch (cause) { setError(message(cause)) }
        }}>Read pasted rows</button>
      </details>
    </fieldset>
    {error && <p role="alert" className="mh-error">{error}</p>}
    {parsed && plan && <>
      <h3 className="mh-subhead">1. Check where each place goes</h3>
      <p>Read {parsed.rows.length + parsed.skipped.length} rows from “{parsed.sheetName}” in {fileName}.
        {parsed.ignoredColumns.length > 0 && ` Columns not used: ${parsed.ignoredColumns.join(', ')}.`}</p>
      <div className="mh-grid">
        <label className="lav-field">Store that keeps this register
          <select value={storeId} onChange={event => setStoreId(Number(event.target.value))}>
            {sites.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
          <small>Receipts with no building written are recorded here, and transfers in the register leave from here.</small>
        </label>
      </div>
      {parsed.places.length > 0 && <ScrollableTable className="mh-scroll" label="Building mapping"><table><thead><tr><th scope="col">Written in the register</th><th scope="col">Rows</th><th scope="col">Goes to</th></tr></thead>
        <tbody>{parsed.places.map(place => <tr key={place.key}><td>{place.label}</td><td>{place.rows}</td><td>
          <select aria-label={`Building for ${place.label}`} value={String(mapping[place.key] ?? 'outside')}
            onChange={event => setMapping({ ...mapping, [place.key]: event.target.value === 'outside' ? 'outside' : Number(event.target.value) })}>
            {sites.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            <option value="outside">Not one of our buildings</option>
          </select></td></tr>)}</tbody></table></ScrollableTable>}
      <h3 className="mh-subhead">2. Review what will be saved</h3>
      <ScrollableTable className="mh-scroll" label="Import summary by building"><table><thead><tr>{['Building', 'Records', 'Transfers arriving from the store', 'To check', 'Paid (KES)'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{perBuilding.map(item => <tr key={item.site.id}><td>{item.site.name}</td><td>{item.rows}</td><td>{item.incoming}</td><td>{item.review}</td><td>{shillings(item.paid)}</td></tr>)}</tbody></table></ScrollableTable>
      {plan.skipped.length > 0 && <details className="mh-totals"><summary>{plan.skipped.length} rows will not be imported</summary>
        <a href={'data:text/csv;charset=utf-8,' + encodeURIComponent(skippedCsv(plan.skipped))} download="rows-not-imported.csv">Download this list</a>
        <ul className="mh-plain">{plan.skipped.map(item => <li key={`${item.sheetRow}-${item.reason}`}>Row {item.sheetRow}: {item.reason}<small>{item.summary}</small></li>)}</ul>
      </details>}
      <details className="mh-totals" onToggle={event => setShowAll((event.target as HTMLDetailsElement).open)}><summary>See the {plan.rows.length} records</summary>
        {showAll && <PlanTable rows={plan.rows} sites={sites}/>}
      </details>
      <p>Records marked “to check” are saved and counted, with the reason, so you can correct them on the Records tab.</p>
      {tooMany && <p role="alert" className="mh-error">Import up to {historyImportLimit} records at a time. Split the workbook and import each part.</p>}
      <button type="button" className="lav-button primary" disabled={busy || !plan.rows.length || tooMany} onClick={() => void save()}>
        {busy ? 'Importing…' : `Import ${plan.rows.length} records`}</button>
    </>}
  </section>
}

function PlanTable({ rows, sites }: { rows: ImportPlan['rows']; sites: Site[] }) {
  const name = (id: number | null) => sites.find(site => site.id === id)?.name ?? ''
  return <ScrollableTable className="mh-scroll" label="Import records preview"><table><thead><tr>{['Row', 'Building', 'Date', 'Material', 'Movement', 'Notes'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody>{rows.map((row, index) => <tr key={index}>
      <td>{row.sheetRow}</td><td>{name(row.projectId)}</td><td>{row.date ? day(row.date) : ''}</td><td>{row.material ?? 'Payment'}</td>
      <td>{[row.received && `Received ${row.received} ${row.unit}`, row.used && `Used ${row.used} ${row.unit}`,
        row.transferredOut && `Sent ${row.transferredOut} ${row.unit} to ${name(row.counterpartProjectId) || row.counterpart}`,
        row.transferredIn && `Came in ${row.transferredIn} ${row.unit} from ${row.counterpart}`, row.ordered && `Ordered ${row.ordered} ${row.unit}`, row.paid && `Paid KES ${row.paid}`]
        .filter(Boolean).map(text => <small key={String(text)}>{text}</small>)}</td>
      <td>{row.notes}{row.needsReview && <span className="mh-flag mh-tag" title={row.reviewNote ?? undefined}>To check</span>}</td>
    </tr>)}</tbody></table></ScrollableTable>
}

function EntryForm({ site, sites, materials, onSaved, onBusy }: {
  site: Site | null; sites: Site[]; materials: HistoryBalanceWithStock[]; onSaved: () => void; onBusy: (busy: boolean) => void
}) {
  const empty = (projectId = site?.id ?? sites[0]!.id) => draftFrom({ projectId })
  const [draft, setDraft] = useState(empty)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [receiptRetry, setReceiptRetry] = useState<number | null>(null)
  function working(value: boolean) { setBusy(value); onBusy(value) }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    setError(''); setNotice(''); setReceiptRetry(null)
    const receipt = new FormData(form).get('receipt')
    const { projectId: _project, ...line } = lineFromDraft(draft, null)
    const result = historyLineSchema.safeParse(line)
    if (!result.success) { setError(historyIssue(result.error.issues[0]!)); return }
    if (receipt instanceof File && receipt.size > 4 * 1024 * 1024) { setError('Choose a receipt up to 4 MB.'); return }
    working(true)
    try {
      const target = Number(draft.projectId)
      const saved = await projectsApi.addMaterialHistory(target, [result.data as HistoryLine])
      const name = sites.find(item => item.id === target)?.name ?? 'the building'
      const summary = saved.added ? `Record added to ${name}.` : 'An identical record already exists. Add a reference or note to record a separate one.'
      setNotice(summary)
      setDraft(empty(target)); form.reset()
      onSaved()
      if (receipt instanceof File && receipt.size && saved.receiptEntryId !== null) {
        try {
          await documentsApi.uploadEvidence(receipt, 'HistoricalMaterialEntry', saved.receiptEntryId, 'Receipt')
          setNotice(`${summary} Receipt attached.`)
        } catch (cause) {
          setError(`The record is saved. Receipt upload failed: ${message(cause)}`)
          setReceiptRetry(saved.receiptEntryId)
        }
      }
    } catch (cause) { setError(message(cause)) }
    finally { working(false) }
  }
  return <section className="lav-panel mh-panel" aria-label="Add a record">
    <h2>{site ? `Add a record for ${site.name}` : 'Add a record'}</h2>
    <form onSubmit={submit}><fieldset disabled={busy}>
      <EntryFields draft={draft} onChange={setDraft} sites={sites} materials={materials} chooseBuilding={site === null}/>
      <label className="lav-field">Receipt photo or PDF (optional, up to 4 MB)
        <input name="receipt" type="file" accept="image/jpeg,image/png,image/webp,application/pdf"/></label>
      <button type="submit" className="lav-button primary">{busy ? 'Saving…' : 'Save record'}</button>
    </fieldset></form>
    {notice && <p role="status" className="mh-notice">{notice}</p>}
    {error && <p role="alert" className="mh-error">{error}</p>}
    {receiptRetry && <EvidenceReferenceField label="Attach the receipt to the saved record" value="" onChange={() => undefined}
      sourceType="HistoricalMaterialEntry" sourceId={receiptRetry} evidenceKind="Receipt" showReferenceInput={false}/>}
  </section>
}

