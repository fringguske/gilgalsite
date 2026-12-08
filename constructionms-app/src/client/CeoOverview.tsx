import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { formatNumber, sum, type Decimal } from '@/ConstructionMS.Application/Common/Money'
import { exactDestination } from '@/ConstructionMS.Application/Notifications/NotificationRules'
import {
  cashAccountsApi,
  financeApi,
  inventoryApi,
  pettyCashApi,
  projectsApi,
  tasksApi,
  type CashAccount,
  type CashBook,
  type MyTask,
  type MyTasksResponse,
  type Project,
} from './api'
import { hasBudgetShortfall, hasCashDifference, needsReorder, openProjectIds } from './executiveExceptions'

const projectsPerPage = 12
const integer = new Intl.NumberFormat('en-KE')
const percentage = new Intl.NumberFormat('en-KE', { style: 'percent', maximumFractionDigits: 2 })
const dueDate = new Intl.DateTimeFormat('en-KE', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Nairobi',
})

type ProjectDetails = { progress: number | null; historicalPaid: number | null }
type LoadResult<T> = { data: T | null; failed: boolean; retry: () => void }

function useOverviewResource<T>(load: (signal: AbortSignal) => Promise<T>): LoadResult<T> {
  const [result, setResult] = useState<{ data: T | null; failed: boolean }>({ data: null, failed: false })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ data, failed: false })
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ data: null, failed: true })
    })
    return () => controller.abort()
  }, [load, attempt])

  return { ...result, retry: () => {
    setResult({ data: null, failed: false })
    setAttempt(value => value + 1)
  } }
}

async function allPages<T, Result>(
  load: (page: number) => Promise<{ items: T[]; totalPages: number }>,
  collect: (items: T[]) => Result[],
): Promise<Result[]> {
  const first = await load(1)
  const items = collect(first.items)
  for (let page = 2; page <= first.totalPages; page += 1) {
    items.push(...collect((await load(page)).items))
  }
  return items
}

const loadProjects = (signal: AbortSignal) => allPages(
  page => projectsApi.list({ page, pageSize: 100 }, signal), items => items,
)
const loadDecisions = (signal: AbortSignal) => tasksApi.list({}, signal)
const loadCashAccounts = (signal: AbortSignal) => cashAccountsApi.list(undefined, signal)
const loadLowStock = (signal: AbortSignal) => allPages(
  page => inventoryApi.balances(signal, { page, pageSize: 100 }),
  items => items.filter(needsReorder).map(item => item.projectId),
)
const loadCashDifferences = (signal: AbortSignal) => allPages(
  page => pettyCashApi.list(signal, { page, pageSize: 100 }),
  items => items.filter(hasCashDifference).map(item => item.projectId),
)
const loadOverduePayments = (signal: AbortSignal) => allPages(
  page => financeApi.authorizations(true, signal, { page, pageSize: 100, overdueOnly: true }),
  items => items.filter(item => !item.isPaid).map(item => item.projectId),
)

function useProjectDetails(projects: Project[] | null) {
  const [details, setDetails] = useState(new Map<number, ProjectDetails | null>())
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!projects) return
    const controller = new AbortController()
    const ordered = [...projects.filter(project => project.status === 'Active'), ...projects.filter(project => project.status !== 'Active')]

    async function load() {
      for (let start = 0; start < ordered.length && !controller.signal.aborted; start += 4) {
        const batch = await Promise.all(ordered.slice(start, start + 4).map(async ({ id }) => {
          try {
            const summary = await projectsApi.getSummary(id, controller.signal)
            return [id, {
              progress: summary.latestProgress?.percentageComplete ?? null,
              historicalPaid: summary.historicalPaidAmount,
            }] as const
          } catch {
            return [id, null] as const
          }
        }))
        if (!controller.signal.aborted) setDetails(previous => new Map([...previous, ...batch]))
      }
    }
    void load()
    return () => controller.abort()
  }, [projects, attempt])

  return { details, retry: () => {
    setDetails(new Map())
    setAttempt(value => value + 1)
  } }
}

function MoneyAmount({ value }: { value: number | Decimal }) {
  const amount = formatNumber(value)
  return <span className={`ceo-amount${amount.length > 19 ? ' long' : ''}`}>KES {amount.split(',').map((group, index) =>
    <Fragment key={index}>{index > 0 && <>,<wbr/></>}{group}</Fragment>,
  )}</span>
}

function Unrecorded({ label = 'Unavailable' }: { label?: string }) {
  return <span className="ceo-unrecorded" aria-label={label} title={label}>—</span>
}

function Retry({ children, retry }: { children: ReactNode; retry: () => void }) {
  return <p className="ceo-status" role="status">{children} <button type="button" onClick={retry}>Retry</button></p>
}

function decisionTarget(task: MyTask) {
  if (task.sourceEntityType === 'SupplierInvoice' && task.targetPath === '/finance') {
    return `/finance?section=invoices&invoiceId=${task.sourceEntityId}`
  }
  return exactDestination(task.targetPath, task.taskType, 'CEO')
}

function decisionDetail(task: MyTask) {
  if (task.taskType === 'OpeningPositionDecision' || task.taskType === 'ControlledCorrectionDecision') {
    return task.detail.split(' · ')[0]
  }
  return task.detail
}

const exceptionTypes = [
  { kind: 'payment', label: 'Overdue payment tasks', projectLabel: 'overdue payments', path: '/finance?section=authorized&overdueOnly=true' },
  { kind: 'budget', label: 'Budget overruns or shortfalls', projectLabel: 'Budget shortfall', path: '/finance?view=budget-shortfalls' },
  { kind: 'stock', label: 'Low or empty stock lines', projectLabel: 'low or empty stock', path: '/inventory?view=shortages' },
  { kind: 'count', label: 'Stock count differences', projectLabel: 'stock count differences', path: '/inventory' },
  { kind: 'cash', label: 'Cash reconciliation differences', projectLabel: 'cash reconciliation differences', path: '/petty-cash?view=differences' },
  { kind: 'handover', label: 'Disputed material handovers', projectLabel: 'handover differences', path: '/custody-close-out' },
] as const

type ExceptionKind = typeof exceptionTypes[number]['kind']
type Exceptions = Record<ExceptionKind, number[]>

function Attention({ decisions, exceptions, failedChecks, checksReady }: {
  decisions: LoadResult<MyTasksResponse>
  exceptions: Exceptions
  failedChecks: LoadResult<unknown>[]
  checksReady: boolean
}) {
  const tasks = decisions.data
  const alerts = exceptionTypes.filter(({ kind }) => exceptions[kind].length > 0)

  return <section className="ceo-attention" aria-labelledby="ceo-attention-title">
    <h2 id="ceo-attention-title">Needs attention</h2>
    {decisions.failed ? <Retry retry={decisions.retry}>Decisions unavailable.</Retry>
      : !tasks ? <p className="ceo-status" role="status">Loading decisions…</p>
        : tasks.totalCount > 0 ? <Link className="ceo-decision-summary" to="/tasks">
          <strong>{integer.format(tasks.totalCount)} {tasks.totalCount === 1 ? 'decision' : 'decisions'} waiting</strong>
          {tasks.overdueCount > 0 && <span className="ceo-exception">{integer.format(tasks.overdueCount)} overdue</span>}
          <span className="ceo-arrow" aria-hidden="true">→</span>
        </Link> : <p className="ceo-status">No decisions waiting</p>}

    {alerts.length > 0 && <ul className="ceo-exceptions" aria-label="Operational and financial exceptions">
      {alerts.map(({ kind, label, path }) => <li key={kind}>
        <Link to={path}><span>{label}</span><strong>{integer.format(exceptions[kind].length)}</strong><span className="ceo-arrow" aria-hidden="true">→</span></Link>
      </li>)}
    </ul>}
    {failedChecks.length > 0 ? <Retry retry={() => failedChecks.forEach(check => check.retry())}>Some exception checks are unavailable.</Retry>
      : checksReady ? alerts.length === 0 && <p className="ceo-status">No other exceptions</p>
        : <p className="ceo-status" role="status">Checking for exceptions…</p>}

    {tasks && tasks.items.length > 0 && <details className="ceo-decision-preview">
      <summary>Next decisions</summary>
      <ul className="ceo-decisions">
        {tasks.items.slice(0, 3).map(task => <li key={task.taskKey}>
          <Link to={decisionTarget(task)}>
            <span><strong>{task.title}</strong><small>{[task.projectName, decisionDetail(task)].filter(Boolean).join(' · ')}</small></span>
            <time className={task.isOverdue ? 'ceo-exception' : undefined} dateTime={task.dueAt}>
              {task.isOverdue ? 'Overdue' : 'Due'} {dueDate.format(new Date(task.dueAt))}
            </time>
          </Link>
        </li>)}
      </ul>
    </details>}
  </section>
}

function FinancialPosition({ cashBook, cashAccounts, projects, details }: {
  cashBook: LoadResult<CashBook>
  cashAccounts: LoadResult<CashAccount[]>
  projects: LoadResult<Project[]>
  details: Map<number, ProjectDetails | null>
}) {
  const money = cashBook.data?.projects
  const figures = useMemo(() => {
    if (!money?.length) return null
    const budgeted = money.filter(project => project.allocatedBudget > 0)
    const budget = sum(budgeted.map(project => project.allocatedBudget))
    const remaining = sum(budgeted.map(project => project.budgetAvailable))
    return {
      allocated: sum(money.map(project => project.allocatedBudget)),
      available: sum(money.map(project => project.budgetAvailable)),
      used: sum(money.map(project => project.totalUsed)),
      committed: sum(money.map(project => project.openCommitments)),
      awaiting: sum(money.map(project => project.cashAwaitingAccountability)),
      utilization: budget.gt(0) ? budget.minus(remaining).div(budget).toNumber() : null,
    }
  }, [money])
  const balance = useMemo(() => cashAccounts.data?.length ? sum(cashAccounts.data.map(account => account.balance)) : null, [cashAccounts.data])
  const historical = useMemo(() => {
    if (projects.data === null || details.size < projects.data.length) return null
    const paid = projects.data.flatMap(({ id }) => {
      const amount = details.get(id)?.historicalPaid
      return amount === null || amount === undefined ? [] : [amount]
    })
    return { value: paid.length ? sum(paid) : null, coverage: paid.length }
  }, [projects.data, details])

  return <section className="ceo-financial" aria-labelledby="ceo-financial-title">
    <header className="ceo-section-head"><h2 id="ceo-financial-title">Financial position</h2><Link to="/finance">Open Money <span aria-hidden="true">→</span></Link></header>
    <dl className="ceo-money-primary">
      <div>
        <dt>Available budget</dt>
        <dd className={figures?.available.lt(0) ? 'ceo-exception' : undefined}>
          {figures ? <MoneyAmount value={figures.available}/> : <Unrecorded label={cashBook.data ? 'No project budgets' : 'Unavailable'}/>}
        </dd>
      </div>
      <div>
        <dt><Link to="/cash-book">Cash account balances <span aria-hidden="true">↗</span></Link></dt>
        <dd>{balance !== null ? <MoneyAmount value={balance}/> : <Unrecorded label={cashAccounts.data ? 'No cash accounts' : 'Unavailable'}/>}</dd>
      </div>
    </dl>

    {figures?.utilization !== null && figures?.utilization !== undefined && <div className="ceo-utilization">
      <div><span>Budget utilization</span><strong className={figures.utilization > 1 ? 'ceo-exception' : undefined}>{percentage.format(figures.utilization)}</strong></div>
      <div className="ceo-utilization-track" aria-hidden="true"><span className={figures.utilization > 1 ? 'over' : undefined} style={{ width: `${Math.min(100, Math.max(0, figures.utilization * 100))}%` }}/></div>
      <small>Spent, committed or awaiting accountability on budgeted projects</small>
    </div>}

    <dl className="ceo-money-secondary">
      <div><dt>Allocated budget</dt><dd>{figures ? <MoneyAmount value={figures.allocated}/> : <Unrecorded/>}</dd></div>
      <div><dt>Current expenditure</dt><dd>{figures ? <MoneyAmount value={figures.used}/> : <Unrecorded/>}</dd></div>
      <div><dt>Committed funds</dt><dd>{figures ? <MoneyAmount value={figures.committed}/> : <Unrecorded/>}</dd></div>
      <div>
        <dt><Link to="/material-history?tab=records">Historical expenditure <span aria-hidden="true">↗</span></Link></dt>
        <dd>{historical?.value != null ? <MoneyAmount value={historical.value}/>
          : <Unrecorded label={!projects.failed && historical === null ? 'Loading historical expenditure' : 'Historical expenditure unavailable'}/>}</dd>
        {historical && historical.coverage > 0 && historical.coverage < (projects.data?.length ?? 0) && <small>{historical.coverage} of {projects.data?.length} projects</small>}
      </div>
      {figures && !figures.awaiting.isZero() && <div><dt>Cash awaiting accountability</dt><dd><MoneyAmount value={figures.awaiting}/></dd></div>}
    </dl>
    {cashBook.failed && <Retry retry={cashBook.retry}>Budget and expenditure unavailable.</Retry>}
    {cashAccounts.failed && <Retry retry={cashAccounts.retry}>Cash balances unavailable.</Retry>}
    {(!cashBook.data && !cashBook.failed || !cashAccounts.data && !cashAccounts.failed) && <p className="ceo-status" role="status">Loading financial position…</p>}
  </section>
}

function ProjectOverview({ projects, summaries, cashBook, tasks, exceptions }: {
  projects: LoadResult<Project[]>
  summaries: ReturnType<typeof useProjectDetails>
  cashBook: CashBook | null
  tasks: MyTasksResponse | null
  exceptions: Exceptions
}) {
  const [includeInactive, setIncludeInactive] = useState(false)
  const [page, setPage] = useState(1)
  const heading = useRef<HTMLHeadingElement>(null)
  const items = projects.data
  const cashByProject = useMemo(() => new Map(cashBook?.projects.map(project => [project.projectId, project])), [cashBook])
  const attentionByProject = useMemo(() => {
    const counts = new Map<number, { waiting: number; overdue: number; exceptions: Map<ExceptionKind, number> }>()
    function entry(id: number) {
      const existing = counts.get(id)
      if (existing) return existing
      const initial = { waiting: 0, overdue: 0, exceptions: new Map<ExceptionKind, number>() }
      counts.set(id, initial)
      return initial
    }
    for (const task of tasks?.items ?? []) {
      if (task.projectId === null) continue
      const project = entry(task.projectId)
      project.waiting += 1
      if (task.isOverdue) project.overdue += 1
    }
    for (const { kind } of exceptionTypes) {
      for (const id of exceptions[kind]) {
        const project = entry(id)
        project.exceptions.set(kind, (project.exceptions.get(kind) ?? 0) + 1)
      }
    }
    return counts
  }, [exceptions, tasks])

  const filtered = useMemo(() => (items ?? [])
    .filter(project => includeInactive || project.status === 'Active')
    .sort((a, b) => Number(b.status === 'Active') - Number(a.status === 'Active')
      || Number(attentionByProject.has(b.id)) - Number(attentionByProject.has(a.id))
      || a.name.localeCompare(b.name)), [items, includeInactive, attentionByProject])
  const pageCount = Math.max(1, Math.ceil(filtered.length / projectsPerPage))
  const activePage = Math.min(page, pageCount)
  const start = (activePage - 1) * projectsPerPage
  const unavailable = [...summaries.details.values()].filter(value => value === null).length

  function changePage(next: number) {
    setPage(next)
    heading.current?.focus()
  }

  return <section className="ceo-projects" aria-labelledby="ceo-projects-title">
    <header className="ceo-section-head">
      <h2 ref={heading} id="ceo-projects-title" tabIndex={-1}>{includeInactive ? 'Projects' : 'Active projects'}</h2>
      <Link to="/projects">Open Projects <span aria-hidden="true">→</span></Link>
    </header>
    {items?.some(project => project.status !== 'Active') && <label className="ceo-project-filter">
      <input type="checkbox" checked={includeInactive} onChange={event => { setIncludeInactive(event.currentTarget.checked); setPage(1) }}/>
      Include inactive projects
    </label>}
    {projects.failed ? <Retry retry={projects.retry}>Projects unavailable.</Retry>
      : items === null ? <p className="ceo-status" role="status">Loading projects…</p>
        : filtered.length === 0 ? <p className="ceo-status">{items.length ? 'No active projects' : 'No projects recorded'}</p>
          : <table className="ceo-project-table" role="table" aria-labelledby="ceo-projects-title">
            <thead role="rowgroup"><tr role="row">
              <th role="columnheader" scope="col">Project</th><th role="columnheader" scope="col">Progress</th>
              <th role="columnheader" scope="col">Current expenditure</th><th role="columnheader" scope="col">Available budget</th>
              <th role="columnheader" scope="col">Attention</th>
            </tr></thead>
            <tbody role="rowgroup">{filtered.slice(start, start + projectsPerPage).map(project => {
              const progress = summaries.details.get(project.id)?.progress
              const cash = cashByProject.get(project.id)
              const attention = attentionByProject.get(project.id)
              return <tr key={project.id} role="row">
                <th role="rowheader" scope="row"><Link to={`/projects?projectId=${project.id}`}>{project.name}</Link>
                  {project.status !== 'Active' && <small>{project.status}</small>}
                </th>
                <td role="cell" className="ceo-project-progress"><span className="ceo-mobile-label" aria-hidden="true">Progress</span>
                  {progress == null ? <Unrecorded label={!summaries.details.has(project.id) ? 'Loading progress'
                    : summaries.details.get(project.id) === null ? 'Verified progress unavailable' : 'Verified progress not recorded'}/> : percentage.format(progress / 100)}
                </td>
                <td role="cell" className="ceo-project-money"><span className="ceo-mobile-label" aria-hidden="true">Current expenditure</span>
                  {cash ? <MoneyAmount value={cash.totalUsed}/> : <Unrecorded/>}
                </td>
                <td role="cell" className={`ceo-project-money${cash && cash.budgetAvailable < 0 ? ' ceo-exception' : ''}`}><span className="ceo-mobile-label" aria-hidden="true">Available budget</span>
                  {cash ? <MoneyAmount value={cash.budgetAvailable}/> : <Unrecorded/>}
                </td>
                <td role="cell" className="ceo-project-attention">
                  {attention && <ul>
                    {attention.waiting > 0 && <li className={attention.overdue > 0 ? 'ceo-exception' : undefined}>
                      {attention.waiting} {attention.waiting === 1 ? 'decision' : 'decisions'}{attention.overdue > 0 && ` · ${attention.overdue} overdue`}
                    </li>}
                    {exceptionTypes.map(({ kind, projectLabel }) => {
                      const count = attention.exceptions.get(kind)
                      if (!count) return null
                      const label = kind === 'budget'
                        ? cash && cash.totalUsed > cash.allocatedBudget ? 'Over budget' : projectLabel
                        : `${count} ${projectLabel}`
                      return <li className="ceo-exception" key={kind}>{label}</li>
                    })}
                  </ul>}
                </td>
              </tr>
            })}</tbody>
          </table>}
    {pageCount > 1 && <nav className="ceo-project-pagination" aria-label="Project pages">
      <span role="status">{integer.format(start + 1)}–{integer.format(Math.min(start + projectsPerPage, filtered.length))} of {integer.format(filtered.length)}</span>
      <div>
        <button type="button" disabled={activePage <= 1} onClick={() => changePage(activePage - 1)}>Previous</button>
        <button type="button" disabled={activePage >= pageCount} onClick={() => changePage(activePage + 1)}>Next</button>
      </div>
    </nav>}
    {unavailable > 0 && <Retry retry={summaries.retry}>{unavailable} project {unavailable === 1 ? 'summary' : 'summaries'} unavailable.</Retry>}
  </section>
}

export function CeoOverview() {
  const projects = useOverviewResource(loadProjects)
  const decisions = useOverviewResource(loadDecisions)
  const cashBook = useOverviewResource(financeApi.cashBook)
  const cashAccounts = useOverviewResource(loadCashAccounts)
  const lowStock = useOverviewResource(loadLowStock)
  const cashDifferences = useOverviewResource(loadCashDifferences)
  const overduePayments = useOverviewResource(loadOverduePayments)
  const summaries = useProjectDetails(projects.data)

  const exceptions = useMemo<Exceptions>(() => {
    const openProjects = openProjectIds(projects.data ?? [])
    const tasks = decisions.data?.items ?? []
    return {
      payment: overduePayments.data ?? [],
      budget: cashBook.data?.projects.filter(hasBudgetShortfall).map(project => project.projectId) ?? [],
      stock: lowStock.data?.filter(id => openProjects.has(id)) ?? [],
      count: tasks.flatMap(task => task.taskType === 'StockCountReview' && task.isException && task.projectId !== null ? [task.projectId] : []),
      cash: cashDifferences.data ?? [],
      handover: tasks.flatMap(task => task.taskType === 'MaterialHandoverDispute' && task.projectId !== null ? [task.projectId] : []),
    }
  }, [projects.data, decisions.data, cashBook.data, lowStock.data, cashDifferences.data, overduePayments.data])
  const checks = [projects, decisions, cashBook, lowStock, cashDifferences, overduePayments]
  const activeProjectCount = projects.data?.filter(project => project.status === 'Active').length

  return <div className="lav-view ceo-overview">
    <header className="lav-page-head ceo-overview-head">
      <h1>Overview</h1>
      {activeProjectCount !== undefined && <p><strong>{integer.format(activeProjectCount)}</strong> active {activeProjectCount === 1 ? 'project' : 'projects'}</p>}
    </header>
    <div className="ceo-situation">
      <Attention decisions={decisions} exceptions={exceptions}
        failedChecks={checks.filter(check => check.failed)} checksReady={checks.every(check => check.data !== null)}/>
      <FinancialPosition cashBook={cashBook} cashAccounts={cashAccounts} projects={projects} details={summaries.details}/>
    </div>
    <ProjectOverview projects={projects} summaries={summaries} cashBook={cashBook.data} tasks={decisions.data} exceptions={exceptions}/>
  </div>
}
