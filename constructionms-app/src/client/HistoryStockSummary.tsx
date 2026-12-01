import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { dec, formatNumber } from '@/ConstructionMS.Application/Common/Money'
import { historyReaders, type BuildingHistoryBalances } from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import { materialHistoryApi, type CurrentUser } from './api'
import './material-history.css'

function quantity(value: string) {
  return formatNumber(value, (value.split('.')[1] ?? '').replace(/0+$/, '').length)
}

/**
 * Materials that the imported paper records say are on hand but that are not in
 * the live stock ledger yet, so the stock screens never look emptier than the site.
 */
export function HistoryStockSummary({ currentUser }: { currentUser: CurrentUser }) {
  const [data, setData] = useState<BuildingHistoryBalances[] | null>(null)
  const [error, setError] = useState('')
  const allowed = historyReaders.some(role => role === currentUser.role)
  useEffect(() => {
    if (!allowed) return
    const controller = new AbortController()
    materialHistoryApi.balances(controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Material history could not be loaded.') })
    return () => controller.abort()
  }, [allowed])
  if (!allowed) return null
  if (error) return <section className="lav-panel mh-stock-summary"><p role="alert">Material history: {error}</p></section>
  const buildings = (data ?? []).map(building => ({
    ...building,
    waiting: building.balances.filter(line => dec(line.balance).gt(0) && line.inStock === null),
  })).filter(building => building.waiting.length)
  if (!buildings.length) return null
  return <section className="lav-panel mh-stock-summary" aria-label="Stock from material history">
    <header>
      <span>From the paper records</span>
      <h2>On hand by the records, not yet in current stock</h2>
      <p>Balances from the imported material history: received and transferred in, less used and transferred out. They join current stock
        after the Storekeeper sends them as opening stock, the Supervisor verifies and the CEO approves. Count the store first.</p>
    </header>
    <div className="mh-stock-grid">{buildings.map(building => <article key={building.projectId}>
      <h3>{building.projectName}</h3>
      <small>{building.waiting.length} {building.waiting.length === 1 ? 'material' : 'materials'}{building.review ? ` · ${building.review} records to check` : ''}</small>
      <ul>{building.waiting.slice(0, 8).map(line => <li key={line.key}>
        <span>{line.material}</span><strong>{quantity(line.balance)} {line.unit}</strong>
        {line.openingPending && <small>Opening stock awaiting approval</small>}
      </li>)}</ul>
      {building.waiting.length > 8 && <small>and {building.waiting.length - 8} more</small>}
      <div className="mh-actions">
        <Link to={`/material-history?projectId=${building.projectId}`}>Review balances</Link>
        {currentUser.role === 'Storekeeper' && <Link to={`/opening-positions?history=1&projectId=${building.projectId}`}>Send as opening stock</Link>}
      </div>
    </article>)}</div>
  </section>
}
