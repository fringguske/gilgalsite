import { Fragment, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { formatNumber } from '@/ConstructionMS.Application/Common/Money'
import {
  cashBookMonthPattern, currentCashBookMonth, type CashBookMovement, type CashBookStatementDto,
} from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import { financeApi, type CurrentUser } from './api'
import './live-cash-book.css'

/**
 * The cashbook shows cash only: each cash account's opening balance, money in, money out and closing balance for
 * a month, and every movement in between. Budgets and top-ups live under Budgets & funding.
 */

const PageSize = 50
const day = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short' })
const dateTime = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
const monthName = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', month: 'long', year: 'numeric' })

function amount(value: string | null) {
  return value === null ? '' : formatNumber(value).replace(/\.00$/, '')
}

/** Where the record behind a line can be opened, with its documents. */
function recordLink(row: CashBookMovement): { to: string; label: string } | null {
  switch (row.sourceType) {
    case 'Payment': return row.sourceId ? { to: `/finance?section=executed&paymentId=${row.sourceId}`, label: 'Open the payment and its files' } : null
    case 'PettyCashDisbursement':
    case 'PettyCashReconciliation': return { to: '/petty-cash', label: 'Open petty cash' }
    case 'CashTopUp': return { to: '/finance?section=summary', label: 'Open Budgets & funding' }
    case 'OpeningPosition': return { to: '/opening-positions', label: 'Open opening cash' }
    case 'FuelReceipt': return { to: '/fuel', label: 'Open fuel receipts and the receipt photo' }
    default: return null
  }
}

export default function LiveCashBookView({ currentUser }: { currentUser: CurrentUser }) {
  const [searchParams] = useSearchParams()
  const requestedProjectId = Number(searchParams.get('projectId'))
  const [month, setMonth] = useState(currentCashBookMonth)
  const [monthInput, setMonthInput] = useState(month)
  const [projectId, setProjectId] = useState<number | null>(Number.isInteger(requestedProjectId) && requestedProjectId > 0 ? requestedProjectId : null)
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
      .then(data => { if (!controller.signal.aborted) { setLoaded({ key: filterKey, data }); setFailure(null) } })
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
  const showAccount = cashAccountId === null && accountOptions.length > 1

  return <div className="lav-view cashbook">
    <header className="cashbook-head">
      <h1>Cashbook</h1>
      <div className="cashbook-toolbar" role="group" aria-label="Cashbook filters">
        <label><span>Project</span>
          <select value={projectId ?? ''} onChange={event => { setProjectId(Number(event.currentTarget.value) || null); setCashAccountId(null) }}>
            <option value="">All projects</option>
            {projectOptions.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <label><span>Cash account</span>
          <select value={cashAccountId ?? ''} onChange={event => setCashAccountId(Number(event.currentTarget.value) || null)}>
            <option value="">All cash accounts</option>
            {accountOptions.map(account => <option key={account.id} value={account.id}>
              {projectId === null ? `${account.name} · ${projectNames.get(account.projectId)}` : account.name}
            </option>)}
          </select>
        </label>
        <label><span>Month</span>
          <input type="month" required value={monthInput}
            onChange={event => {
              const value = event.currentTarget.value
              setMonthInput(value)
              if (cashBookMonthPattern.test(value)) setMonth(value)
            }}
            onBlur={() => setMonthInput(month)}/>
        </label>
        <button type="button" className="lav-button secondary" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
      </div>
    </header>

    {error && <p className="cashbook-message error" role="alert">{error}</p>}
    {!statement && !error && <p className="cashbook-message" role="status">Loading cashbook…</p>}
    {statement && <>
      {hasAccount ? <>
        <dl className="cashbook-summary" aria-label={`Cash for ${monthName.format(new Date(`${statement.month}-15T12:00:00+03:00`))}, in KES`}>
          <div><dt>Opening balance</dt><dd>{amount(statement.openingBalance)}</dd></div>
          <div><dt>Receipts</dt><dd>{amount(statement.totalReceipts)}</dd></div>
          <div><dt>Payments</dt><dd>{amount(statement.totalPayments)}</dd></div>
          <div className="closing"><dt>Closing balance</dt><dd>{amount(statement.closingBalance)}</dd></div>
        </dl>
        <Ledger
          key={filterKey}
          label="Cash account transactions"
          rows={statement.movements}
          opening={{ date: `${statement.month}-01`, balance: statement.openingBalance }}
          showAccount={showAccount}
          showProject={projectId === null && projectOptions.length > 1}
          empty={`No cash movements in ${monthName.format(new Date(`${statement.month}-15T12:00:00+03:00`))}.`}
        />
      </> : <p className="cashbook-message">
        {projectOptions.length === 0 ? 'No projects are available to you.' : 'This selection has no cash account yet.'}
        {projectOptions.length > 0 && currentUser.role === 'Finance Officer' && <> <Link to="/finance?section=summary">Top up a cash account under Budgets &amp; funding.</Link></>}
      </p>}
      {statement.unassignedMovements.length > 0 && <Unassigned key={`u-${filterKey}`} rows={statement.unassignedMovements} showProject={projectId === null && projectOptions.length > 1}/>}
      <p className="cashbook-links">
        Amounts in KES · <Link to="/finance?section=executed">Supplier payments and receipts</Link> · <Link to="/finance?section=summary">Budgets &amp; funding</Link>
      </p>
    </>}
  </div>
}

/** Paid out or returned without a cash account. Kept apart and out of the balances above, exactly as recorded. */
function Unassigned({ rows, showProject }: { rows: CashBookMovement[]; showProject: boolean }) {
  const totals = useMemo(() => rows.reduce((sum, row) => ({
    in: sum.in + Number(row.cashIn ?? 0),
    out: sum.out + Number(row.cashOut ?? 0),
  }), { in: 0, out: 0 }), [rows])
  return <details className="cashbook-unassigned">
    <summary>
      <span>Without a cash account</span>
      <span>{rows.length} {rows.length === 1 ? 'transaction' : 'transactions'} · {amount(totals.out.toFixed(2))} out{totals.in > 0 && ` · ${amount(totals.in.toFixed(2))} in`}</span>
    </summary>
    <p className="cashbook-message">Recorded before a cash account was set up for the building. They are not part of the balances above.</p>
    <Ledger label="Transactions without a cash account" rows={rows} showAccount={false} showProject={showProject} empty=""/>
  </details>
}

function Ledger({ label, rows, opening, showAccount, showProject, empty }: {
  label: string
  rows: CashBookMovement[]
  opening?: { date: string; balance: string }
  showAccount: boolean
  showProject: boolean
  empty: string
}) {
  const [page, setPage] = useState(1)
  const [openId, setOpenId] = useState<string | null>(null)
  const pages = Math.max(1, Math.ceil(rows.length / PageSize))
  const current = Math.min(page, pages)
  const visible = rows.slice((current - 1) * PageSize, current * PageSize)
  const withBalance = Boolean(opening)
  const columns = 4 + (showProject || showAccount ? 1 : 0) + (withBalance ? 1 : 0)

  return <div className="cashbook-ledger">
    <table aria-label={label}>
      <thead><tr>
        <th scope="col" className="date">Date</th>
        <th scope="col">Description</th>
        {(showProject || showAccount) && <th scope="col" className="where">{showAccount ? 'Account' : 'Project'}</th>}
        <th scope="col" className="num">Receipts</th>
        <th scope="col" className="num">Payments</th>
        {withBalance && <th scope="col" className="num">Balance</th>}
      </tr></thead>
      <tbody>
        {opening && current === 1 && <tr className="opening">
          <td className="date">{day.format(new Date(`${opening.date}T12:00:00+03:00`))}</td>
          <th scope="row">Opening balance</th>
          {(showProject || showAccount) && <td className="where"/>}
          <td className="num"/><td className="num"/>
          <td className="num bal">{amount(opening.balance)}</td>
        </tr>}
        {visible.map(row => {
          const open = openId === row.id
          const link = recordLink(row)
          // The type is shown on its own; the details line need not start with it again.
          const detail = row.detail?.startsWith(`${row.kind} · `) ? row.detail.slice(row.kind.length + 3) : row.detail === row.kind ? null : row.detail
          return <Fragment key={row.id}>
            <tr className={open ? 'open' : ''}>
              <td className="date"><time dateTime={row.occurredAt}>{day.format(new Date(row.occurredAt))}</time></td>
              <th scope="row" className="desc">
                <button type="button" aria-expanded={open} onClick={() => setOpenId(open ? null : row.id)}>
                  <span aria-hidden="true">{open ? '▾' : '▸'}</span>{row.description}
                </button>
              </th>
              {(showProject || showAccount) && <td className="where">{showAccount ? row.accountName ?? row.projectName : row.projectName}</td>}
              <td className="num in">{amount(row.cashIn)}</td>
              <td className="num out">{amount(row.cashOut)}</td>
              {withBalance && <td className="num bal">{amount(row.balance)}</td>}
              <td className="signed" aria-hidden="true">{row.cashIn ? `+${amount(row.cashIn)}` : `−${amount(row.cashOut)}`}</td>
            </tr>
            {open && <tr className="details"><td colSpan={columns}>
              <dl>
                <div><dt>Type</dt><dd>{row.kind}</dd></div>
                {detail && <div className="wide"><dt>Details</dt><dd>{detail}</dd></div>}
                <div><dt>Reference</dt><dd>{row.reference}</dd></div>
                <div><dt>Recorded</dt><dd>{dateTime.format(new Date(row.occurredAt))}</dd></div>
                <div><dt>Project</dt><dd>{row.projectName}</dd></div>
                <div><dt>Cash account</dt><dd>{row.accountName ?? 'None'}</dd></div>
              </dl>
              {link && <Link to={link.to}>{link.label}</Link>}
            </td></tr>}
          </Fragment>
        })}
        {rows.length === 0 && empty && <tr><td colSpan={columns} className="empty">{empty}</td></tr>}
      </tbody>
    </table>
    {rows.length > PageSize && <nav className="cashbook-pages" aria-label={`${label} pages`}>
      <span>{((current - 1) * PageSize + 1).toLocaleString('en-KE')}–{Math.min(current * PageSize, rows.length).toLocaleString('en-KE')} of {rows.length.toLocaleString('en-KE')}</span>
      <button type="button" className="lav-button secondary" disabled={current === 1} onClick={() => { setPage(1); setOpenId(null) }}>First</button>
      <button type="button" className="lav-button secondary" disabled={current === 1} onClick={() => { setPage(current - 1); setOpenId(null) }}>Previous</button>
      <button type="button" className="lav-button secondary" disabled={current === pages} onClick={() => { setPage(current + 1); setOpenId(null) }}>Next</button>
      <button type="button" className="lav-button secondary" disabled={current === pages} onClick={() => { setPage(pages); setOpenId(null) }}>Last</button>
    </nav>}
  </div>
}
