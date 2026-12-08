import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { formatNumber } from '@/ConstructionMS.Application/Common/Money'
import {
  cashBookMonthPattern, currentCashBookMonth, type CashBookMovement, type CashBookStatementDto,
} from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import { financeApi, type CashTopUp, type CashTopUpList, type CurrentUser } from './api'
import { ScrollableTable } from './ScrollableTable'
import './live-cash-book.css'

const day = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', month: 'short', day: 'numeric' })

function money(amount: string | null) {
  return amount === null ? '—' : formatNumber(amount).replace(/\.00$/, '')
}

export default function LiveCashBookView({ currentUser }: { currentUser: CurrentUser }) {
  const [month, setMonth] = useState(currentCashBookMonth)
  const [monthInput, setMonthInput] = useState(month)
  const [projectId, setProjectId] = useState<number | null>(null)
  const [cashAccountId, setCashAccountId] = useState<number | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; data: CashBookStatementDto } | null>(null)
  const [failure, setFailure] = useState<{ key: string; refresh: number; message: string } | null>(null)
  const [topUps, setTopUps] = useState<CashTopUpList | null>(null)
  const [topUpError, setTopUpError] = useState<string | null>(null)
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
    const controller = new AbortController()
    financeApi.cashTopUps(projectId, controller.signal)
      .then(data => { if (!controller.signal.aborted) { setTopUps(data); setTopUpError(null) } })
      .catch(cause => { if (!controller.signal.aborted) setTopUpError(cause instanceof Error ? cause.message : 'Top-ups could not be loaded.') })
    return () => controller.abort()
  }, [projectId, refresh])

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
      {statement.budget && <div className="cash-budget" role="group" aria-label="Budget released to cash">
        <BudgetFigure label="Allocated budget" amount={statement.budget.allocated}/>
        <BudgetFigure label="Released to cash" amount={statement.budget.released}/>
        <BudgetFigure label="Waiting for the CEO" amount={statement.budget.pending}/>
        <BudgetFigure label="Left to release" amount={statement.budget.available} strong/>
      </div>}
      <TopUps
        role={currentUser.role}
        currentUserId={currentUser.id}
        data={topUps}
        error={topUpError}
        projects={projectOptions}
        accounts={loaded?.data.accounts ?? []}
        selectedProjectId={projectId}
        onChanged={() => setRefresh(value => value + 1)}
      />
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

function BudgetFigure({ label, amount, strong }: { label: string; amount: string; strong?: boolean }) {
  return <div className={strong ? 'cash-budget-figure strong' : 'cash-budget-figure'}>
    <span>{label}</span>
    <b>KES {money(amount)}</b>
  </div>
}

const topUpMethods: [string, string][] = [['MPesa', 'M-Pesa'], ['BankTransfer', 'Bank transfer'], ['Cash', 'Cash'], ['Cheque', 'Cheque']]
const topUpStatus: Record<CashTopUp['status'], string> = { AwaitingApproval: 'Waiting for the CEO', Approved: 'Approved', Rejected: 'Not approved' }
const fullDay = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric' })

/**
 * Money released from a building's allocated budget into a cash account: the Finance Officer records it, the CEO
 * approves it, and only then is it cash in on the cashbook.
 */
function TopUps({ role, currentUserId, data, error, projects, accounts, selectedProjectId, onChanged }: {
  role: CurrentUser['role']
  currentUserId: number
  data: CashTopUpList | null
  error: string | null
  projects: { id: number; name: string }[]
  accounts: { id: number; projectId: number; name: string }[]
  selectedProjectId: number | null
  onChanged: () => void
}) {
  const [formOpen, setFormOpen] = useState(false)
  const canRequest = role === 'Finance Officer'
  const canDecide = role === 'CEO'
  const items = data?.items ?? []
  const waiting = items.filter(item => item.status === 'AwaitingApproval')
  const recent = items.filter(item => item.status !== 'AwaitingApproval').slice(0, 6)

  return <section className="cash-top-ups" aria-labelledby="cash-top-ups-title">
    <header>
      <div>
        <h2 id="cash-top-ups-title">Top-ups from the budget</h2>
        <p>Money released from a building&apos;s allocated budget into its cash account. It counts as cash in once the CEO approves it.</p>
      </div>
      {canRequest && !formOpen && <button type="button" className="cash-top-up-open" onClick={() => setFormOpen(true)}>Top up a cash account</button>}
    </header>
    {error && <p className="cash-statement-message error" role="alert">{error}</p>}
    {canRequest && formOpen && data && <TopUpForm
      budgets={data.budgets}
      projects={projects}
      accounts={accounts}
      initialProjectId={selectedProjectId ?? (projects.length === 1 ? projects[0]!.id : null)}
      onCancel={() => setFormOpen(false)}
      onSaved={() => { setFormOpen(false); onChanged() }}
    />}
    {waiting.length > 0 && <ul className="cash-top-up-list" aria-label="Top-ups waiting for the CEO">
      {waiting.map(item => <TopUpRow key={item.id} item={item} canDecide={canDecide && item.requestedByUserId !== currentUserId} onDecided={onChanged}/>)}
    </ul>}
    {!data && !error && <p className="cash-statement-message" role="status">Loading top-ups…</p>}
    {data && waiting.length === 0 && <p className="cash-statement-message">{canDecide ? 'No top-up is waiting for your approval.' : 'No top-up is waiting for the CEO.'}</p>}
    {recent.length > 0 && <details className="cash-top-up-recent">
      <summary>Recent decisions ({recent.length})</summary>
      <ul className="cash-top-up-list">{recent.map(item => <TopUpRow key={item.id} item={item} canDecide={false} onDecided={onChanged}/>)}</ul>
    </details>}
  </section>
}

function TopUpRow({ item, canDecide, onDecided }: { item: CashTopUp; canDecide: boolean; onDecided: () => void }) {
  const [mode, setMode] = useState<'idle' | 'approve' | 'reject'>('idle')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function decide(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await financeApi.decideCashTopUp(item.id, { approve: mode === 'approve', notes: notes.trim() || null })
      onDecided()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The decision could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  return <li className={`cash-top-up ${item.status.toLowerCase()}`}>
    <div className="cash-top-up-main">
      <div>
        <strong>KES {money(item.amount.toFixed(2))}</strong>
        <span>{item.projectName} · {item.cashAccountName}{item.isNewAccount && ' (new account)'}</span>
      </div>
      <em className={`cash-top-up-status ${item.status.toLowerCase()}`}>{topUpStatus[item.status]}</em>
    </div>
    <p className="cash-top-up-meta">
      {[
        `${topUpMethods.find(([key]) => key === item.method)?.[1] ?? item.method}${item.externalReference ? ` ${item.externalReference}` : ''}`,
        `Recorded by ${item.requestedByName} on ${fullDay.format(new Date(item.requestedAt))}`,
        item.topUpNumber,
      ].join(' · ')}
    </p>
    {item.notes && <p className="cash-top-up-meta">{item.notes}</p>}
    {item.decidedByName && <p className="cash-top-up-meta">
      {item.status === 'Approved' ? 'Approved' : 'Not approved'} by {item.decidedByName}{item.decidedAt && ` on ${fullDay.format(new Date(item.decidedAt))}`}{item.decisionNotes && `: ${item.decisionNotes}`}
    </p>}
    {canDecide && mode === 'idle' && <div className="cash-top-up-actions">
      <button type="button" className="approve" onClick={() => { setMode('approve'); setNotes(''); setError(null) }}>Approve</button>
      <button type="button" onClick={() => { setMode('reject'); setNotes(''); setError(null) }}>Decline</button>
    </div>}
    {canDecide && mode !== 'idle' && <form className="cash-top-up-confirm" onSubmit={decide}>
      <p>{mode === 'approve'
        ? `Approve KES ${money(item.amount.toFixed(2))} into ${item.cashAccountName}? It comes out of the ${item.projectName} budget and shows as cash in.`
        : 'Decline this top-up? The Finance Officer sees your reason.'}</p>
      <label>{mode === 'approve' ? 'Note (optional)' : 'Reason'}
        <textarea rows={2} maxLength={1000} required={mode === 'reject'} minLength={mode === 'reject' ? 3 : undefined} value={notes} onChange={event => setNotes(event.currentTarget.value)}/>
      </label>
      {error && <p className="cash-statement-message error" role="alert">{error}</p>}
      <div className="cash-top-up-actions">
        <button className={mode === 'approve' ? 'approve' : 'decline'} disabled={busy || (mode === 'reject' && notes.trim().length < 3)}>
          {busy ? 'Saving…' : mode === 'approve' ? 'Approve top-up' : 'Decline top-up'}
        </button>
        <button type="button" disabled={busy} onClick={() => { setMode('idle'); setError(null) }}>Cancel</button>
      </div>
    </form>}
  </li>
}

function TopUpForm({ budgets, projects, accounts, initialProjectId, onCancel, onSaved }: {
  budgets: CashTopUpList['budgets']
  projects: { id: number; name: string }[]
  accounts: { id: number; projectId: number; name: string }[]
  initialProjectId: number | null
  onCancel: () => void
  onSaved: () => void
}) {
  const [projectId, setProjectId] = useState<number | null>(initialProjectId)
  const projectAccounts = accounts.filter(account => account.projectId === projectId)
  const projectName = projects.find(project => project.id === projectId)?.name ?? ''
  const [account, setAccount] = useState(() => accounts.find(item => item.projectId === initialProjectId)?.name ?? '')
  const [newAccount, setNewAccount] = useState('')
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState('MPesa')
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const budget = budgets.find(item => item.projectId === projectId) ?? null
  const available = budget ? Math.max(0, Number(budget.available)) : 0
  const accountName = account === '' ? (newAccount.trim() || (projectName ? `${projectName} cash` : '')) : account
  const value = Number(amount)
  const tooMuch = Number.isFinite(value) && value > available

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || projectId === null) return
    setBusy(true)
    setError(null)
    try {
      await financeApi.requestCashTopUp({
        projectId, cashAccountName: accountName, amount: value, method,
        externalReference: reference.trim() || null, notes: notes.trim() || null,
      })
      onSaved()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The top-up could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  return <form className="cash-top-up-form" onSubmit={submit}>
    <div className="cash-top-up-fields">
      <label>Building
        <select required value={projectId ?? ''} onChange={event => {
          const next = Number(event.currentTarget.value) || null
          setProjectId(next)
          setAccount(accounts.find(item => item.projectId === next)?.name ?? '')
        }}>
          <option value="">Choose building</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label>Cash account
        <select value={account} onChange={event => setAccount(event.currentTarget.value)} disabled={projectId === null}>
          {projectAccounts.map(item => <option key={item.id} value={item.name}>{item.name}</option>)}
          <option value="">New cash account…</option>
        </select>
      </label>
      {account === '' && <label>New account name
        <input maxLength={100} placeholder={projectName ? `${projectName} cash` : 'Account name'} value={newAccount} onChange={event => setNewAccount(event.currentTarget.value)}/>
      </label>}
      <label>Amount (KES)
        <input type="number" required min="1" step="0.01" max={available || undefined} value={amount} onChange={event => setAmount(event.currentTarget.value)} aria-invalid={tooMuch}/>
      </label>
      <label>Sent by
        <select value={method} onChange={event => setMethod(event.currentTarget.value)}>
          {topUpMethods.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <label><span>M-Pesa code or bank reference <small>(optional)</small></span>
        <input maxLength={100} value={reference} onChange={event => setReference(event.currentTarget.value)}/>
      </label>
      <label className="wide"><span>Note <small>(optional)</small></span>
        <input maxLength={1000} value={notes} onChange={event => setNotes(event.currentTarget.value)} placeholder="For example: for this week's petty cash"/>
      </label>
    </div>
    {projectId !== null && budget && <p className={tooMuch ? 'cash-statement-message error' : 'cash-top-up-left'}>
      {projectName} has KES {money(available.toFixed(2))} of its budget left to release
      {Number(budget.pending) > 0 && ` (KES ${money(budget.pending)} already waiting for the CEO)`}.
    </p>}
    {error && <p className="cash-statement-message error" role="alert">{error}</p>}
    <div className="cash-top-up-actions">
      <button className="approve" disabled={busy || projectId === null || !accountName || !(value > 0) || tooMuch}>{busy ? 'Sending…' : 'Send to the CEO for approval'}</button>
      <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>
}
