import { Fragment, useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { formatNumber } from '@/ConstructionMS.Application/Common/Money'
import { cashAccountsApi, financeApi, type CashBook, type CashTopUp, type CashTopUpList, type CurrentUser } from './api'
import { DecisionActions, ReviewFacts, ReviewQueue } from './ReviewQueue'
import { hasBudgetShortfall } from './executiveExceptions'
import './budgets-funding.css'

/** Whole shillings stay whole: 5,000,000 rather than 5,000,000.00. */
export function kes(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  return formatNumber(value).replace(/\.00$/, '')
}

const day = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric' })
const methods: Record<string, string> = { MPesa: 'M-Pesa', BankTransfer: 'Bank transfer', Cash: 'Cash', Cheque: 'Cheque' }

function messageOf(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

/**
 * Budgets & funding: what each building was allocated, how much of it has been released into its cash accounts,
 * what those accounts hold, and what has been spent or committed. Top-ups are recorded here by the Finance
 * Officer and go straight into the cash account; the CEO is notified of each one.
 */
export function BudgetsFunding({ cashBook, currentUser, projectId, shortfallsOnly }: {
  cashBook: CashBook
  currentUser: CurrentUser
  projectId: number | null
  shortfallsOnly: boolean
}) {
  const [funding, setFunding] = useState<CashTopUpList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [formOpen, setFormOpen] = useState(false)
  const [openProjectId, setOpenProjectId] = useState<number | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    financeApi.cashTopUps(null, controller.signal)
      .then(data => { if (!controller.signal.aborted) { setFunding(data); setError(null) } })
      .catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause, 'Funding could not be loaded.')) })
    return () => controller.abort()
  }, [refresh])

  const filtered = projectId !== null || shortfallsOnly
  const projects = cashBook.projects.filter(project => (projectId === null || project.projectId === projectId) && (!shortfallsOnly || hasBudgetShortfall(project)))
  const visibleProjectIds = new Set(projects.map(project => project.projectId))
  const released = new Map((funding?.budgets ?? []).map(budget => [budget.projectId, budget]))
  const items = (funding?.items ?? []).filter(item => !filtered || visibleProjectIds.has(item.projectId))
  const waiting = items.filter(item => item.status === 'AwaitingApproval')
  const history = items.filter(item => item.status !== 'AwaitingApproval')
  const total = (pick: (project: CashBook['projects'][number]) => number) => projects.reduce((sum, project) => sum + pick(project), 0)
  const totalOf = (pick: (budget: CashTopUpList['budgets'][number]) => string) =>
    (funding?.budgets ?? []).filter(budget => visibleProjectIds.has(budget.projectId))
      .reduce((sum, budget) => sum + Number(pick(budget)), 0)

  return <section className="funding" aria-labelledby="funding-title">
    <header className="funding-head">
      <h2 id="funding-title">{shortfallsOnly ? 'Budget overruns or shortfalls' : 'Budgets & funding'}</h2>
      {filtered && <Link to="/finance">All project budgets</Link>}
      {currentUser.role === 'Finance Officer' && !formOpen && <button type="button" className="lav-button primary" onClick={() => setFormOpen(true)} disabled={!funding}>Top up a cash account</button>}
    </header>

    {currentUser.role === 'CEO' && waiting.length > 0 && <p className="funding-callout">
      {waiting.length === 1 ? 'One top-up is' : `${waiting.length} top-ups are`} waiting for your decision. <Link to="/funding-approvals">Review in My decisions</Link>
    </p>}
    {error && <p className="funding-error" role="alert">{error} <button type="button" onClick={() => setRefresh(value => value + 1)}>Try again</button></p>}

    {formOpen && funding && <TopUpForm
      budgets={funding.budgets}
      projects={cashBook.projects.map(project => ({ id: project.projectId, name: project.projectName }))}
      onCancel={() => setFormOpen(false)}
      onSaved={() => { setFormOpen(false); setRefresh(value => value + 1) }}
    />}

    {filtered && projects.length === 0 ? <p>{shortfallsOnly ? 'No project budget shows a shortfall.' : 'No budget or spending records for this project.'}</p> : <div className="funding-table-wrap">
      <table className="funding-table">
        <thead><tr>
          <th scope="col">Building</th>
          <th scope="col" className="num">Allocated</th>
          <th scope="col" className="num">Released to cash</th>
          <th scope="col" className="num">Cash in hand</th>
          <th scope="col" className="num">Spent</th>
          <th scope="col" className="num" title="Approved orders not yet paid, and approved petty cash not yet handed out">Committed</th>
          <th scope="col" className="num" title="Petty cash handed out and waiting for receipts">Petty cash out</th>
          <th scope="col" className="num">Left in budget</th>
        </tr></thead>
        <tbody>
          {projects.map(project => {
            const budget = released.get(project.projectId)
            const open = openProjectId === project.projectId
            return <Fragment key={project.projectId}>
              <tr className={open ? 'open' : ''}>
                <th scope="row">
                  <button type="button" aria-expanded={open} onClick={() => setOpenProjectId(open ? null : project.projectId)}>
                    <span aria-hidden="true">{open ? '▾' : '▸'}</span>{project.projectName}
                  </button>
                </th>
                <td className="num" data-label="Allocated">{kes(project.allocatedBudget)}</td>
                <td className="num" data-label="Released to cash">{budget ? kes(budget.released) : '—'}</td>
                <td className="num" data-label="Cash in hand">{budget ? kes(budget.cashInHand) : '—'}</td>
                <td className="num" data-label="Spent">{kes(project.totalUsed)}</td>
                <td className="num" data-label="Committed">{kes(project.openCommitments)}</td>
                <td className="num" data-label="Petty cash out">{kes(project.cashAwaitingAccountability)}</td>
                <td className={`num strong${project.budgetAvailable < 0 ? ' over' : ''}`} data-label="Left in budget">{kes(project.budgetAvailable)}</td>
              </tr>
              {open && <tr className="funding-detail"><td colSpan={8}>
                <dl>
                  <div><dt>Spent on suppliers</dt><dd>{kes(project.supplierPayments)}</dd></div>
                  <div><dt>Spent from petty cash</dt><dd>{kes(project.pettyCashSpent)}</dd></div>
                  <div><dt>Spent on fuel</dt><dd>{kes(project.fuelSpent)}</dd></div>
                  <div><dt>M-Pesa charges</dt><dd>{kes(project.transactionCosts)}</dd></div>
                  {budget && <div><dt>Top-ups waiting for the CEO</dt><dd>{kes(budget.pending)}</dd></div>}
                  {budget && <div><dt>Can still be released</dt><dd>{kes(budget.available)}</dd></div>}
                </dl>
                {project.recentEntries.length > 0 && <>
                  <p className="funding-detail-title">Latest money use ({project.recentEntries.length} of {project.entryCount})</p>
                  <ul className="funding-uses">{project.recentEntries.map((entry, index) => <li key={`${entry.occurredAt}-${index}`}>
                    <span>{day.format(new Date(entry.occurredAt))}</span>
                    <span>{entry.title}<small>{entry.entryType} · {entry.detail} · {entry.state}</small></span>
                    <span className="num">{kes(entry.amount)}</span>
                  </li>)}</ul>
                </>}
              </td></tr>}
            </Fragment>
          })}
        </tbody>
        {projects.length > 1 && <tfoot><tr>
          <th scope="row">Total</th>
          <td className="num" data-label="Allocated">{kes(total(project => project.allocatedBudget))}</td>
          <td className="num" data-label="Released to cash">{funding ? kes(totalOf(budget => budget.released)) : '—'}</td>
          <td className="num" data-label="Cash in hand">{funding ? kes(totalOf(budget => budget.cashInHand)) : '—'}</td>
          <td className="num" data-label="Spent">{kes(total(project => project.totalUsed))}</td>
          <td className="num" data-label="Committed">{kes(total(project => project.openCommitments))}</td>
          <td className="num" data-label="Petty cash out">{kes(total(project => project.cashAwaitingAccountability))}</td>
          <td className="num strong" data-label="Left in budget">{kes(total(project => project.budgetAvailable))}</td>
        </tr></tfoot>}
      </table>
    </div>}
    {projects.length > 0 && <p className="funding-note">Amounts in KES. Left in budget = allocated − spent − committed − petty cash out.</p>}

    {waiting.length > 0 && currentUser.role !== 'CEO' && <div className="funding-block">
      <h3>Waiting for the CEO</h3>
      <TopUpTable items={waiting}/>
    </div>}
    {history.length > 0 && <details className="funding-block funding-history">
      <summary>Funding history ({history.length})</summary>
      <TopUpTable items={history}/>
    </details>}
  </section>
}

function TopUpTable({ items }: { items: CashTopUp[] }) {
  return <div className="funding-table-wrap"><table className="funding-table compact">
    <thead><tr>
      <th scope="col">Date</th><th scope="col">Building and account</th><th scope="col" className="num">Amount</th><th scope="col">Status</th>
    </tr></thead>
    <tbody>{items.map(item => <tr key={item.id}>
      <td data-label="Date">{day.format(new Date(item.decidedAt ?? item.requestedAt))}</td>
      <td data-label="Building and account">
        {item.projectName} · {item.cashAccountName}
        <small>{methods[item.method] ?? item.method}{item.externalReference && ` ${item.externalReference}`} · recorded by {item.requestedByName} · {item.topUpNumber}</small>
        {item.notes && <small>{item.notes}</small>}
      </td>
      <td className="num" data-label="Amount">{kes(item.amount)}</td>
      <td data-label="Status">
        {item.status === 'AwaitingApproval' ? 'Waiting for the CEO' : item.status === 'Released' ? 'Added' : item.status === 'Approved' ? 'Approved' : 'Not approved'}
        {item.status !== 'Released' && item.decidedByName && <small>{item.decidedByName}{item.decisionNotes && `: ${item.decisionNotes}`}</small>}
      </td>
    </tr>)}</tbody>
  </table></div>
}

function TopUpForm({ budgets, projects, onCancel, onSaved }: {
  budgets: CashTopUpList['budgets']
  projects: { id: number; name: string }[]
  onCancel: () => void
  onSaved: () => void
}) {
  const [projectId, setProjectId] = useState<number | null>(projects.length === 1 ? projects[0]!.id : null)
  const [accounts, setAccounts] = useState<{ id: number; name: string; balance: number }[]>([])
  const [account, setAccount] = useState('')
  const [newAccount, setNewAccount] = useState('')
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState('MPesa')
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const projectName = projects.find(project => project.id === projectId)?.name ?? ''
  const budget = budgets.find(item => item.projectId === projectId) ?? null
  const available = budget ? Math.max(0, Number(budget.available)) : 0
  const accountName = account === '' ? (newAccount.trim() || (projectName ? `${projectName} cash` : '')) : account
  const value = Number(amount)
  const tooMuch = Number.isFinite(value) && value > available

  useEffect(() => {
    if (projectId === null) return
    const controller = new AbortController()
    cashAccountsApi.list(projectId, controller.signal)
      .then(list => { if (!controller.signal.aborted) { setAccounts(list); setAccount(list[0]?.name ?? '') } })
      .catch(() => { if (!controller.signal.aborted) setAccounts([]) })
    return () => controller.abort()
  }, [projectId])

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
      setError(messageOf(cause, 'The top-up could not be saved.'))
    } finally {
      setBusy(false)
    }
  }

  return <form className="funding-form" onSubmit={submit}>
    <div className="funding-form-grid">
      <label className="lav-field">Building
        <select required value={projectId ?? ''} onChange={event => setProjectId(Number(event.currentTarget.value) || null)}>
          <option value="">Choose building</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="lav-field">Cash account
        <select value={account} onChange={event => setAccount(event.currentTarget.value)} disabled={projectId === null}>
          {accounts.map(item => <option key={item.id} value={item.name}>{item.name} · {kes(item.balance)}</option>)}
          <option value="">New cash account…</option>
        </select>
      </label>
      {account === '' && <label className="lav-field">New account name
        <input maxLength={100} placeholder={projectName ? `${projectName} cash` : 'Account name'} value={newAccount} onChange={event => setNewAccount(event.currentTarget.value)}/>
      </label>}
      <label className="lav-field">Amount (KES)
        <input type="number" required min="1" step="0.01" value={amount} onChange={event => setAmount(event.currentTarget.value)} aria-invalid={tooMuch}/>
      </label>
      <label className="lav-field">Sent by
        <select value={method} onChange={event => setMethod(event.currentTarget.value)}>
          {Object.entries(methods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <label className="lav-field">Reference (optional)
        <input maxLength={100} placeholder="M-Pesa code or bank slip" value={reference} onChange={event => setReference(event.currentTarget.value)}/>
      </label>
      <label className="lav-field wide">Note (optional)
        <input maxLength={1000} value={notes} onChange={event => setNotes(event.currentTarget.value)}/>
      </label>
    </div>
    {projectId !== null && budget && <p className={tooMuch ? 'funding-error' : 'funding-note'}>
      {projectName} can still release KES {kes(available)} from its budget{Number(budget.pending) > 0 ? ` (KES ${kes(budget.pending)} waiting for the CEO)` : ''}. The CEO is notified.
    </p>}
    {error && <p className="funding-error" role="alert">{error}</p>}
    <div className="funding-actions">
      <button className="lav-button primary" disabled={busy || projectId === null || !accountName || !(value > 0) || tooMuch}>{busy ? 'Saving…' : 'Add to cash account'}</button>
      <button type="button" className="lav-button secondary" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>
}

/** My decisions → Funding approvals: the CEO approves or declines each top-up, one at a time. */
export function FundingApprovalsView() {
  const [funding, setFunding] = useState<CashTopUpList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    financeApi.cashTopUps(null, controller.signal)
      .then(data => { if (!controller.signal.aborted) { setFunding(data); setError(null) } })
      .catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause, 'Top-ups could not be loaded.')) })
    return () => controller.abort()
  }, [refresh])

  const waiting = (funding?.items ?? []).filter(item => item.status === 'AwaitingApproval')
  const budgets = new Map((funding?.budgets ?? []).map(budget => [budget.projectId, budget]))

  return <div className="lav-view funding-approvals">
    <header className="lav-page-head"><div><span className="lav-kicker">My decisions</span><h1>Funding approvals</h1></div></header>
    {error && <p className="funding-error" role="alert">{error} <button type="button" onClick={() => setRefresh(value => value + 1)}>Try again</button></p>}
    {!funding && !error ? <p className="funding-note" role="status">Loading top-ups…</p> : funding && <ReviewQueue
      title="Top-ups from the budget"
      noun="top-up"
      paramName="topUp"
      items={waiting}
      getId={item => item.id}
      columns={[
        { key: 'amount', label: 'Amount', primary: true, render: item => `KES ${kes(item.amount)}` },
        { key: 'building', label: 'Building', render: item => item.projectName },
        { key: 'account', label: 'Cash account', render: item => item.cashAccountName },
        { key: 'by', label: 'Recorded by', render: item => item.requestedByName },
      ]}
      renderDetail={(item, controls) => {
        const budget = budgets.get(item.projectId)
        // Approval moves the amount from waiting to released, so what is left to release stays the same.
        const leftAfter = budget ? Number(budget.available) : null
        return <div className="review-detail">
          <header>
            <h3>KES {kes(item.amount)} into {item.cashAccountName}</h3>
            <p>{item.projectName}{item.isNewAccount ? ' · new cash account' : ''}</p>
          </header>
          <ReviewFacts facts={[
            ['Sent by', `${methods[item.method] ?? item.method}${item.externalReference ? ` ${item.externalReference}` : ''}`],
            ['Recorded by', `${item.requestedByName}, ${day.format(new Date(item.requestedAt))}`],
            ['Allocated budget', budget ? `KES ${kes(budget.allocated)}` : null],
            ['Already released', budget ? `KES ${kes(budget.released)}` : null],
            ['Left to release after this', leftAfter === null ? null : `KES ${kes(leftAfter)}`],
            ['Note', item.notes],
            ['Reference', item.topUpNumber],
          ]}/>
          <DecisionActions
            onRefresh={() => setRefresh(value => value + 1)}
            options={[
              {
                key: 'approve', label: 'Approve', tone: 'primary', note: 'optional', confirmLabel: 'Approve top-up',
                prompt: `Approve KES ${kes(item.amount)} into ${item.cashAccountName}? It comes out of the ${item.projectName} budget and shows as cash in on the cashbook.`,
              },
              {
                key: 'decline', label: 'Decline', tone: 'danger', note: 'required', confirmLabel: 'Decline top-up',
                prompt: 'Decline this top-up? The Finance Officer sees your reason.', notePlaceholder: 'Reason',
              },
            ]}
            onSubmit={async (key, note) => {
              await financeApi.decideCashTopUp(item.id, { approve: key === 'approve', notes: note || null })
              controls.decided(key === 'approve' ? `KES ${kes(item.amount)} approved into ${item.cashAccountName}.` : 'Top-up declined.')
              setRefresh(value => value + 1)
            }}
          />
        </div>
      }}
    />}
  </div>
}
