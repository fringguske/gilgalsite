import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  financeApi, projectsApi, tasksApi, type CurrentUser, type MyTasksResponse, type Project, type ProjectSummary,
} from './api'
import { BudgetHistory, BudgetRevisionDialog, ProjectBudgetView } from './ProjectBudget'
import { BudgetAreaForm, ProgressVerificationForm, ProjectAmount, ProjectDetailsForm, projectError } from './ProjectForms'
import './live-api.css'
import './live-projects.css'

const projectSections = [['overview', 'Overview'], ['budget', 'Budget'], ['records', 'Records'], ['settings', 'Settings']] as const
type ProjectSection = typeof projectSections[number][0]
const mobileQuery = '(max-width: 740px)'
const siteDate = new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Nairobi' })
const progressNumber = new Intl.NumberFormat('en-KE', { maximumFractionDigits: 2 })

function subscribeToMobile(callback: () => void) {
  const query = window.matchMedia(mobileQuery)
  query.addEventListener('change', callback)
  return () => query.removeEventListener('change', callback)
}

async function loadProjects(signal: AbortSignal) {
  const first = await projectsApi.list({ page: 1, pageSize: 100 }, signal)
  const projects = [...first.items]
  for (let page = 2; page <= first.totalPages; page += 1) {
    const next = await projectsApi.list({ page, pageSize: 100 }, signal)
    projects.push(...next.items)
  }
  return projects
}

function projectUrl(id: number, section: ProjectSection = 'overview', view?: 'budget-history') {
  const search = new URLSearchParams({ projectId: String(id) })
  if (section !== 'overview') search.set('section', section)
  if (view) search.set('view', view)
  return `/projects?${search}`
}

function canReadBudget(role: CurrentUser['role']) {
  return role === 'CEO' || role === 'Finance Officer' || role === 'Auditor' || role === 'Administrator'
}

/** Cash and spending (available budget, money records): not the Administrator, who keeps budgets only. */
function canReadMoney(role: CurrentUser['role']) {
  return role === 'CEO' || role === 'Finance Officer' || role === 'Auditor'
}

/** Budget areas and budget revisions. A revision by the Administrator is sent to the CEO as a notification. */
function canEditBudget(role: CurrentUser['role']) {
  return role === 'CEO' || role === 'Administrator'
}

export default function LiveProjectsView({ currentUser }: { currentUser: CurrentUser }) {
  return <ProjectWorkspace key={`${currentUser.id}:${currentUser.role}`} currentUser={currentUser}/>
}

function ProjectWorkspace({ currentUser }: { currentUser: CurrentUser }) {
  const [search, setSearch] = useSearchParams()
  const requestedId = search.get('projectId')
  const requestedSection = search.get('section')
  const mobile = useSyncExternalStore(subscribeToMobile, () => window.matchMedia(mobileQuery).matches, () => false)
  const [projects, setProjects] = useState<Project[] | null>(null)
  const [query, setQuery] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState('')
  const [budgetAvailable, setBudgetAvailable] = useState<Map<number, number> | null>(null)
  const [moneyError, setMoneyError] = useState(false)
  const [moneyRefresh, setMoneyRefresh] = useState(0)
  const canRead = canReadBudget(currentUser.role)
  const canReadCash = canReadMoney(currentUser.role)
  const canEdit = currentUser.role === 'CEO'
  const sections = projectSections.filter(([section]) => section !== 'budget' || canRead)
  const section = sections.find(([key]) => key === requestedSection)?.[0] ?? 'overview'

  useEffect(() => {
    const controller = new AbortController()
    void loadProjects(controller.signal).then(result => {
      if (!controller.signal.aborted) setProjects(result)
    }).catch(cause => { if (!controller.signal.aborted) setLoadError(projectError(cause)) })
    return () => controller.abort()
  }, [refresh])

  const ordered = useMemo(() => [...projects ?? []].sort((a, b) => a.name.localeCompare(b.name, 'en-KE', { numeric: true }) || a.id - b.id), [projects])
  const selected = requestedId === null ? (mobile ? undefined : ordered[0]) : ordered.find(project => String(project.id) === requestedId)
  const selectedId = selected?.id
  const hasSelection = selectedId !== undefined
  const showingMobileDetail = mobile && requestedId !== null
  const filter = query.trim().toLocaleLowerCase('en-KE')
  const matching = filter ? ordered.filter(project => project.name.toLocaleLowerCase('en-KE').includes(filter)) : ordered

  useEffect(() => {
    if (!mobile) return
    window.scrollTo({ top: 0, behavior: 'instant' })
    if (requestedId !== null && hasSelection) document.getElementById('project-detail-title')?.focus({ preventScroll: true })
  }, [mobile, requestedId, hasSelection])

  useEffect(() => {
    if (!canReadCash || !hasSelection) return
    const controller = new AbortController()
    void financeApi.cashBook(controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setBudgetAvailable(new Map(result.projects.map(project => [project.projectId, project.budgetAvailable])))
        setMoneyError(false)
      }
    }).catch(() => { if (!controller.signal.aborted) setMoneyError(true) })
    return () => controller.abort()
  }, [canReadCash, hasSelection, moneyRefresh])

  function refreshMoney() {
    setBudgetAvailable(null)
    setMoneyError(false)
    setMoneyRefresh(value => value + 1)
  }

  function storeProject(project: Project) {
    setProjects(previous => [...(previous ?? []).filter(item => item.id !== project.id), project])
  }

  function onCreated(project: Project) {
    storeProject(project)
    setCreating(false)
    setNotice(`${project.name} was created.`)
    setQuery('')
    setSearch({ projectId: String(project.id) })
    refreshMoney()
  }

  return <div className="lav-view projects-workspace">
    <header className="lav-page-head projects-heading">
      <h1>Projects</h1>
      {canEdit && <button type="button" className="lav-button primary" disabled={projects === null} onClick={() => setCreating(true)}>New project</button>}
    </header>
    {notice && <p className="project-feedback" role="status">{notice}</p>}
    {creating && <ProjectDetailsForm onDismiss={() => setCreating(false)} onSaved={onCreated}/>}
    {loadError ? <p className="project-error" role="alert">{loadError} <button type="button" className="project-text-action" onClick={() => { setLoadError(null); setRefresh(value => value + 1) }}>Retry</button></p>
      : projects === null ? <p className="project-muted" role="status">Loading projects…</p>
        : projects.length === 0 ? <p className="project-muted">No projects are visible.</p>
          : <div className="projects-layout" data-mobile-detail={showingMobileDetail}>
            <aside className="projects-navigation">
              <label className="lav-field"><span>Find a project</span><input type="search" value={query} onChange={event => setQuery(event.currentTarget.value)} autoComplete="off"/></label>
              <nav aria-label="Project list">
                {matching.map(project => <Link key={project.id} to={projectUrl(project.id)} aria-current={project.id === selectedId ? 'page' : undefined} onClick={() => setNotice('')}>{project.name}</Link>)}
                {matching.length === 0 && <p className="project-muted" role="status">No matching projects.</p>}
              </nav>
            </aside>
            {selected ? <ProjectDetail key={selected.id} project={selected} currentUser={currentUser} section={section} sections={sections}
              showBudgetHistory={search.get('view') === 'budget-history'}
              available={budgetAvailable?.get(selected.id)} loadingMoney={canReadCash && budgetAvailable === null && !moneyError} moneyError={moneyError}
              onRefreshMoney={refreshMoney} onProjectUpdated={storeProject}/>
              : requestedId !== null && <section className="projects-detail"><Link className="project-text-action" to="/projects">Back to projects</Link><p className="project-muted">This project is unavailable.</p></section>}
          </div>}
  </div>
}

function ProjectDetail({ project, currentUser, section, sections, showBudgetHistory, available, loadingMoney, moneyError, onRefreshMoney, onProjectUpdated }: {
  project: Project
  currentUser: CurrentUser
  section: ProjectSection
  sections: ReadonlyArray<typeof projectSections[number]>
  showBudgetHistory: boolean
  available?: number
  loadingMoney: boolean
  moneyError: boolean
  onRefreshMoney: () => void
  onProjectUpdated: (project: Project) => void
}) {
  const [summary, setSummary] = useState<ProjectSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [notice, setNotice] = useState('')
  const [dialog, setDialog] = useState<'details' | 'area' | 'budget' | 'progress' | null>(null)
  const canEdit = currentUser.role === 'CEO'
  const canChangeBudget = canEditBudget(currentUser.role)
  const byAdministrator = currentUser.role === 'Administrator'
  const canRead = canReadBudget(currentUser.role)
  const canVerify = currentUser.role === 'Engineer' && project.status === 'Active'

  useEffect(() => {
    const controller = new AbortController()
    void projectsApi.getSummary(project.id, controller.signal).then(data => {
      if (!controller.signal.aborted) setSummary(data)
    }).catch(cause => { if (!controller.signal.aborted) setError(projectError(cause)) })
    return () => controller.abort()
  }, [project.id, refresh])

  function reloadSummary() {
    setSummary(null)
    setError(null)
    setRefresh(value => value + 1)
  }

  function finish(message: string, reload = true) {
    setDialog(null)
    setNotice(message)
    if (reload) reloadSummary()
  }

  const historyPath = projectUrl(project.id, 'records', 'budget-history')
  const progress = summary?.latestProgress ?? null
  return <section className="projects-detail" aria-labelledby="project-detail-title">
    <Link className="project-mobile-back project-text-action" to="/projects">← All projects</Link>
    <header className="project-detail-heading"><h2 id="project-detail-title" tabIndex={-1}>{project.name}</h2></header>
    <nav className="project-sections" aria-label="Project sections">
      {sections.map(([key, label]) => <Link key={key} to={projectUrl(project.id, key)} aria-current={key === section ? 'page' : undefined}>{label}</Link>)}
    </nav>
    {notice && <p className="project-feedback" role="status">{notice}</p>}
    {error && section !== 'settings' && <p className="project-error" role="alert">{error} <button type="button" className="project-text-action" onClick={reloadSummary}>Retry details</button></p>}

    {section === 'overview' && <ProjectOverview project={project} summary={summary} loading={!summary && !error} currentUser={currentUser}
      available={available} loadingMoney={loadingMoney} moneyError={moneyError} onRefreshMoney={onRefreshMoney} onRecordProgress={canVerify && summary ? () => setDialog('progress') : undefined}/>}
    {section === 'budget' && (summary?.canViewFinancials ? <ProjectBudgetView summary={summary} canEdit={canChangeBudget} historyPath={historyPath} onAddArea={() => setDialog('area')} onRevise={() => setDialog('budget')}/>
      : !error && <p className="project-muted" role="status">{summary ? 'Budget details are restricted.' : 'Loading budget…'}</p>)}
    {section === 'records' && (showBudgetHistory && canRead ? <BudgetHistory projectId={project.id} currentBudgetId={summary?.currentBudget?.id} back={projectUrl(project.id, 'records')}/>
      : <ProjectRecords project={project} currentUser={currentUser} summary={summary} loading={!summary && !error} historyPath={historyPath}/>)}
    {section === 'settings' && <section className="project-section" aria-labelledby="project-settings-title">
      <header className="project-section-head"><h3 id="project-settings-title">Project details</h3>
        {canEdit && <button type="button" className="lav-button secondary" onClick={() => setDialog('details')}>Edit project details</button>}
      </header>
      <ProjectFacts project={project}/>
    </section>}

    {dialog === 'details' && canEdit && <ProjectDetailsForm project={project} onDismiss={() => setDialog(null)} onSaved={updated => {
      onProjectUpdated(updated)
      finish('Project details saved.')
    }}/>}
    {dialog === 'area' && canChangeBudget && <BudgetAreaForm projectId={project.id} onDismiss={() => setDialog(null)} onSaved={finish}/>}
    {dialog === 'budget' && canChangeBudget && summary?.canViewFinancials && <BudgetRevisionDialog summary={summary} byAdministrator={byAdministrator} onDismiss={() => setDialog(null)}
      onSaved={() => { finish(byAdministrator ? 'Revised budget saved. The CEO has been notified.' : 'Revised budget approved.'); onRefreshMoney() }} onReload={() => { setDialog(null); setNotice(''); reloadSummary(); onRefreshMoney() }}/>}
    {dialog === 'progress' && canVerify && <ProgressVerificationForm projectId={project.id} latest={progress} onDismiss={() => setDialog(null)} onSaved={() => finish('Progress verification recorded.')}/>}
  </section>
}

function ProjectFacts({ project }: { project: Project }) {
  return <dl className="project-facts">
    <div><dt>Status</dt><dd className={project.status === 'On Hold' ? 'project-attention' : undefined}>{project.status}</dd></div>
    <div><dt>Location</dt><dd>{project.location || '—'}</dd></div>
    <div><dt>Start date</dt><dd>{siteDate.format(new Date(`${project.startDate}T12:00:00Z`))}</dd></div>
    <div><dt>Planned end</dt><dd>{project.endDate ? siteDate.format(new Date(`${project.endDate}T12:00:00Z`)) : '—'}</dd></div>
  </dl>
}

function ProjectOverview({ project, summary, loading, currentUser, available, loadingMoney, moneyError, onRefreshMoney, onRecordProgress }: {
  project: Project
  summary: ProjectSummary | null
  loading: boolean
  currentUser: CurrentUser
  available?: number
  loadingMoney: boolean
  moneyError: boolean
  onRefreshMoney: () => void
  onRecordProgress?: () => void
}) {
  const [decisions, setDecisions] = useState<MyTasksResponse | null>(null)
  const progress = summary?.latestProgress
  const showBudget = canReadBudget(currentUser.role)
  const showCash = canReadMoney(currentUser.role)

  useEffect(() => {
    if (currentUser.role !== 'CEO') return
    const controller = new AbortController()
    void tasksApi.list({ projectId: project.id }, controller.signal).then(result => {
      if (!controller.signal.aborted) setDecisions(result)
    }).catch(() => { if (!controller.signal.aborted) setDecisions(null) })
    return () => controller.abort()
  }, [currentUser.role, project.id])

  return <div className="project-section project-overview">
    <ProjectFacts project={project}/>
    {showBudget && <div className="project-overview-money">
      <dl className="project-facts project-figures">
        <div><dt>Approved budget</dt><dd><ProjectAmount value={summary?.currentBudget?.approvedAmount ?? project.budget}/></dd></div>
        {showCash && <div><dt>Available budget</dt><dd className={available !== undefined && available < 0 ? 'project-error' : undefined}>
          {loadingMoney ? <span className="project-muted" role="status">Loading…</span> : <ProjectAmount value={available}/>}
        </dd></div>}
        {summary?.pendingCommitmentAmount != null && summary.pendingCommitmentAmount > 0 && <div><dt>Pending commitments</dt><dd><ProjectAmount value={summary.pendingCommitmentAmount}/></dd></div>}
      </dl>
      {moneyError && <p className="project-muted">Available budget could not be loaded. <button className="project-text-action" type="button" onClick={onRefreshMoney}>Retry</button></p>}
    </div>}
    {decisions && decisions.totalCount > 0 && <p className="project-decision-line"><Link className="project-text-action" to="/tasks">{decisions.totalCount} {decisions.totalCount === 1 ? 'decision' : 'decisions'} waiting</Link>
      {decisions.overdueCount > 0 && <span className="project-error">{decisions.overdueCount} overdue</span>}
    </p>}
    <section className="project-progress" aria-labelledby="project-progress-title">
      <header className="project-section-head"><h3 id="project-progress-title">Verified construction progress</h3>
        {onRecordProgress && <button type="button" className="lav-button secondary" onClick={onRecordProgress}>Record progress</button>}
      </header>
      {progress ? <>
        <strong className="project-progress-value">{progressNumber.format(progress.percentageComplete)}%</strong>
        <small>Verified by {progress.verifiedByUserName} on {siteDate.format(new Date(progress.verifiedAt))}</small>
        <p className="project-note">{progress.workSummary}</p>
        <Link className="project-text-action" to={projectUrl(project.id, 'records')}>Progress evidence <span aria-hidden="true">→</span></Link>
      </> : <p className="project-muted">{loading ? 'Loading verified progress…' : summary ? 'No progress verification recorded.' : 'Verified progress unavailable.'}</p>}
    </section>
  </div>
}

function ProjectRecords({ project, currentUser, summary, loading, historyPath }: {
  project: Project
  currentUser: CurrentUser
  summary: ProjectSummary | null
  loading: boolean
  historyPath: string
}) {
  const { role } = currentUser
  const id = project.id
  const financials = canReadMoney(role)
  const budgets = canReadBudget(role)
  const latest = summary?.latestProgress

  return <section className="project-section" aria-labelledby="project-records-title">
    <h3 id="project-records-title">Records</h3>
    {budgets && <ul className="project-record-links">
      {financials && <li><Link to={role === 'CEO' ? `/finance?projectId=${id}` : `/cash-book?projectId=${id}`}>Money records <span aria-hidden="true">→</span></Link></li>}
      {role === 'CEO' && <li><Link to={`/inventory?projectId=${id}`}>Materials ledger <span aria-hidden="true">→</span></Link></li>}
      {role === 'Auditor' && <li><Link to={`/inventory?section=stock&projectId=${id}`}>Material stock records <span aria-hidden="true">→</span></Link></li>}
      {financials && <li><Link to={`/material-history?projectId=${id}&tab=records`}>Historical records <span aria-hidden="true">→</span></Link></li>}
      <li><Link to={historyPath}>Budget revision history <span aria-hidden="true">→</span></Link></li>
    </ul>}
    {latest?.evidenceReference && <div className="project-record-evidence">
      <h4>Progress evidence</h4>
      <p className="project-note">{latest.evidenceReference}</p>
    </div>}
    {!budgets && !latest?.evidenceReference && <p className="project-muted">{loading ? 'Loading progress records…' : summary ? 'No progress evidence recorded.' : 'Progress evidence unavailable.'}</p>}
  </section>
}
