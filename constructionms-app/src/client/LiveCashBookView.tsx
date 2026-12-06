import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { formatNumber } from '@/ConstructionMS.Application/Common/Money'
import {
  cashBookMonthPattern, currentCashBookMonth, type CashBookMovement, type CashBookStatementDto,
} from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import { financeApi } from './api'
import { ScrollableTable } from './ScrollableTable'
import './live-cash-book.css'

const day = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', month: 'short', day: 'numeric' })

function money(amount: string | null) {
  return amount === null ? '—' : formatNumber(amount).replace(/\.00$/, '')
}

export default function LiveCashBookView() {
  const [month, setMonth] = useState(currentCashBookMonth)
  const [monthInput, setMonthInput] = useState(month)
  const [projectId, setProjectId] = useState<number | null>(null)
  const [cashAccountId, setCashAccountId] = useState<number | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; data: CashBookStatementDto } | null>(null)
  const [failure, setFailure] = useState<{ key: string; refresh: number; message: string } | null>(null)
  const filterKey = `${month}/${projectId ?? ''}/${cashAccountId ?? ''}`
  const statement = loaded?.key === filterKey ? loaded.data : null
  const error = failure?.key === filterKey && failure.refresh === refresh ? failure.message : null

  useEffect(() => {
    const controller = new AbortController()
    financeApi.cashBookStatement({ month, projectId, cashAccountId }, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) {
          setLoaded({ key: filterKey, data })
          setFailure(null)
        }
      })
      .catch(cause => {
        if (!controller.signal.aborted) {
          setFailure({ key: filterKey, refresh, message: cause instanceof Error ? cause.message : 'The cashbook could not be loaded.' })
        }
      })
    return () => controller.abort()
  }, [month, projectId, cashAccountId, filterKey, refresh])

  useEffect(() => {
    const updateWhenVisible = () => { if (!document.hidden) setRefresh(value => value + 1) }
    const timer = window.setInterval(updateWhenVisible, 60_000)
    document.addEventListener('visibilitychange', updateWhenVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', updateWhenVisible)
    }
  }, [])

  const projectOptions = loaded?.data.projects ?? []
  const projectNames = new Map(projectOptions.map(project => [project.id, project.name]))
  const accountOptions = (loaded?.data.accounts ?? []).filter(account => projectId === null || account.projectId === projectId)
  const hasAccount = accountOptions.some(account => cashAccountId === null || account.id === cashAccountId)

  return <section className="cash-statement" aria-labelledby="cash-statement-title">
    <header className="cash-statement-header">
      <h1 id="cash-statement-title">Cashbook</h1>
      <button type="button" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
    </header>
    <div className="cash-statement-filters" role="group" aria-label="Cashbook filters">
      <label>Project
        <select value={projectId ?? ''} onChange={event => {
          setProjectId(Number(event.currentTarget.value) || null)
          setCashAccountId(null)
        }}>
          <option value="">All projects</option>
          {projectOptions.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label>Cash account
        <select value={cashAccountId ?? ''} onChange={event => setCashAccountId(Number(event.currentTarget.value) || null)}>
          <option value="">All cash accounts</option>
          {accountOptions.map(account => <option key={account.id} value={account.id}>
            {projectId === null ? `${account.name} · ${projectNames.get(account.projectId)}` : account.name}
          </option>)}
        </select>
      </label>
      <label>Month
        <input type="month" required placeholder="YYYY-MM" value={monthInput}
          onChange={event => {
            const value = event.currentTarget.value
            setMonthInput(value)
            if (cashBookMonthPattern.test(value)) setMonth(value)
          }}
          onBlur={() => setMonthInput(month)}/>
      </label>
    </div>
    {error && <p className="cash-statement-message error" role="alert">{error}</p>}
    {!statement && !error && <p className="cash-statement-message" role="status">Loading cashbook…</p>}
    {statement && <>
      <div className="cash-statement-totals" role="group" aria-label="Monthly cash totals">
        <BalanceCard label="Opening balance" amount={hasAccount ? statement.openingBalance : null}/>
        <BalanceCard label="Total receipts" amount={hasAccount ? statement.totalReceipts : null} income/>
        <BalanceCard label="Total payments" amount={hasAccount ? statement.totalPayments : null}/>
        <BalanceCard label="Closing balance" amount={hasAccount ? statement.closingBalance : null}/>
      </div>
      {hasAccount ? <MovementTable
        label="Cash account transactions"
        movements={statement.movements}
        opening={{ date: `${statement.month}-01`, balance: statement.openingBalance }}
      /> : <p className="cash-statement-message">{projectOptions.length ? 'No cash accounts are available for this selection.' : 'No projects are available to you.'}</p>}
      {!!statement.unassignedMovements.length && <section className="cash-statement-unassigned" aria-label="Transactions without a cash account">
        <h2>Transactions without a cash account</h2>
        <p>The balance cards reflect posted cash account activity.</p>
        <MovementTable label="Transactions without a cash account" movements={statement.unassignedMovements}/>
      </section>}
      <footer className="cash-statement-footer">
        <Link to="/finance?section=executed">View captured receipts</Link>
      </footer>
    </>}
  </section>
}

function BalanceCard({ label, amount, income }: { label: string; amount: string | null; income?: boolean }) {
  return <div className="cash-statement-total">
    <div>{label}</div>
    <strong className={income ? 'cash-statement-in' : undefined}>{money(amount)}</strong>
    <div>KES</div>
  </div>
}

function MovementTable({ label, movements, opening }: {
  label: string
  movements: CashBookMovement[]
  opening?: { date: string; balance: string }
}) {
  return <ScrollableTable label={label}>
    <table className="cash-statement-table">
      <thead><tr>
        <th scope="col">Date</th><th scope="col">Description</th><th scope="col">Project</th>
        <th scope="col" className="cash-statement-amount">In</th>
        <th scope="col" className="cash-statement-amount">Out</th>
        {opening && <th scope="col" className="cash-statement-amount">Balance</th>}
      </tr></thead>
      <tbody>
        {opening && <tr className="cash-statement-opening">
          <td><time dateTime={opening.date}>{day.format(new Date(`${opening.date}T12:00:00+03:00`))}</time></td>
          <th scope="row">Opening balance</th><td>—</td>
          <td className="cash-statement-amount">—</td><td className="cash-statement-amount">—</td>
          <td className="cash-statement-amount">{money(opening.balance)}</td>
        </tr>}
        {movements.map(row => <tr key={row.id}>
          <td><time dateTime={row.occurredAt}>{day.format(new Date(row.occurredAt))}</time></td>
          <th scope="row">
            {row.description}
            <small>{row.detail && `${row.detail} · `}{row.reference}</small>
          </th>
          <td>{row.projectName}{row.accountName && <small>{row.accountName}</small>}</td>
          <td className={`cash-statement-amount${row.cashIn === null ? '' : ' cash-statement-in'}`}>{money(row.cashIn)}</td>
          <td className="cash-statement-amount">{money(row.cashOut)}</td>
          {opening && <td className="cash-statement-amount">{money(row.balance)}</td>}
        </tr>)}
        {!movements.length && <tr><td colSpan={6} className="cash-statement-empty">No cash movements in this month.</td></tr>}
      </tbody>
    </table>
  </ScrollableTable>
}
