import { Fragment, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { dec, formatNumber, type Decimal } from '@/ConstructionMS.Application/Common/Money'
import { todayInKenya } from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import { projectsApi, type Project, type ProjectProgressVerification, type ProjectStatus } from './api'

const statuses: ProjectStatus[] = ['Active', 'On Hold', 'Completed', 'Cancelled']

export function projectError(error: unknown) {
  return error instanceof Error ? error.message : 'The request could not be completed. Try again.'
}

export function ProjectAmount({ value }: { value: number | Decimal | null | undefined }) {
  if (value == null) return <span className="project-muted">—</span>
  const amount = formatNumber(value)
  return <span className={`project-amount${amount.length >= 17 ? ' long' : ''}`}>KES {amount.split(',').map((group, index) =>
    <Fragment key={index}>{index > 0 && <>,<wbr/></>}{group}</Fragment>,
  )}</span>
}

export function previewProjectAmount(value: string) {
  const text = value.trim()
  return /^\d{1,16}(?:\.\d{1,2})?$/.test(text) ? dec(text) : null
}

export function readProjectAmount(value: string, label: string) {
  const decimal = previewProjectAmount(value)
  if (decimal === null) {
    throw new Error(`${label} must be zero or more, with at most 16 whole digits and two decimal places.`)
  }
  const amount = decimal.toNumber()
  if (!decimal.eq(amount)) throw new Error(`${label} is too large to save at that precision.`)
  return amount
}

export function ProjectDialog({ title, children, busy, onDismiss }: {
  title: string
  children: ReactNode
  busy: boolean
  onDismiss: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  useLayoutEffect(() => { ref.current?.querySelector('h2')?.focus() }, [title])

  return <dialog ref={ref} className="project-dialog" aria-labelledby={titleId} onCancel={event => {
    event.preventDefault()
    if (!busy) onDismiss()
  }}>
    <header><h2 id={titleId} tabIndex={-1}>{title}</h2></header>
    {children}
  </dialog>
}

function useProjectSave() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const saving = useRef(false)

  async function save(action: () => Promise<void>) {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError(null)
    try { await action() }
    catch (cause) { setError(projectError(cause)) }
    finally { saving.current = false; setBusy(false) }
  }

  return { busy, error, save }
}

function FormActions({ label, busy, onDismiss }: { label: string; busy: boolean; onDismiss: () => void }) {
  return <footer className="project-form-actions">
    <button type="button" className="lav-button secondary" onClick={onDismiss} disabled={busy}>Cancel</button>
    <button type="submit" className="lav-button primary" disabled={busy}>{busy ? 'Saving…' : label}</button>
  </footer>
}

export function ProjectDetailsForm({ project, onDismiss, onSaved }: {
  project?: Project
  onDismiss: () => void
  onSaved: (project: Project) => void
}) {
  const [name, setName] = useState(project?.name ?? '')
  const [location, setLocation] = useState(project?.location ?? '')
  const [budget, setBudget] = useState('0')
  const [startDate, setStartDate] = useState(project?.startDate ?? todayInKenya())
  const [endDate, setEndDate] = useState(project?.endDate ?? '')
  const [status, setStatus] = useState<ProjectStatus>(project?.status ?? 'Active')
  const { busy, error, save } = useProjectSave()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void save(async () => {
      const details = { name: name.trim(), location: location.trim() || null, startDate, endDate: endDate || null, status }
      if (details.name.length < 2) throw new Error('Enter a project name with at least two characters.')
      const saved = project ? await projectsApi.updateDetails(project.id, details)
        : await projectsApi.create({ ...details, budget: readProjectAmount(budget, 'Starting budget') })
      onSaved(saved)
    })
  }

  return <ProjectDialog title={project ? 'Edit project details' : 'New project'} busy={busy} onDismiss={onDismiss}>
    <form onSubmit={submit}>
      {error && <p className="project-error" role="alert">{error}</p>}
      <fieldset disabled={busy} className="project-form-grid">
        <label className="lav-field"><span>Project name</span><input value={name} onChange={event => setName(event.currentTarget.value)} required minLength={2} maxLength={150}/></label>
        <label className="lav-field"><span>Location <small>Optional</small></span><input value={location} onChange={event => setLocation(event.currentTarget.value)} maxLength={300}/></label>
        <label className="lav-field"><span>Start date</span><input type="date" value={startDate} onChange={event => setStartDate(event.currentTarget.value)} required/></label>
        <label className="lav-field"><span>Planned end <small>Optional</small></span><input type="date" min={startDate} value={endDate} onChange={event => setEndDate(event.currentTarget.value)}/></label>
        {project ? <label className="lav-field"><span>Status</span><select value={status} onChange={event => setStatus(event.currentTarget.value as ProjectStatus)}>
          {statuses.map(value => <option key={value}>{value}</option>)}
        </select></label> : <label className="lav-field"><span>Starting budget (KES)</span><input inputMode="decimal" value={budget} onChange={event => setBudget(event.currentTarget.value)} required/></label>}
      </fieldset>
      <FormActions label={project ? 'Save project details' : 'Create project'} busy={busy} onDismiss={onDismiss}/>
    </form>
  </ProjectDialog>
}

export function BudgetAreaForm({ projectId, onDismiss, onSaved }: {
  projectId: number
  onDismiss: () => void
  onSaved: (message: string) => void
}) {
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const { busy, error, save } = useProjectSave()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void save(async () => {
      if (!code.trim()) throw new Error('Enter a short code for the budget area.')
      if (name.trim().length < 2) throw new Error('Enter a budget area name with at least two characters.')
      const created = await projectsApi.createCostCode(projectId, { code: code.trim(), name: name.trim() })
      onSaved(`${created.name} was added.`)
    })
  }

  return <ProjectDialog title="Add budget area" busy={busy} onDismiss={onDismiss}>
    <form onSubmit={submit}>
      {error && <p className="project-error" role="alert">{error}</p>}
      <fieldset disabled={busy} className="project-form-grid">
        <label className="lav-field"><span>Short code</span><input value={code} onChange={event => setCode(event.currentTarget.value.toUpperCase())} required maxLength={30}/></label>
        <label className="lav-field"><span>Area name</span><input value={name} onChange={event => setName(event.currentTarget.value)} required minLength={2} maxLength={150}/></label>
      </fieldset>
      <FormActions label="Add budget area" busy={busy} onDismiss={onDismiss}/>
    </form>
  </ProjectDialog>
}

export function ProgressVerificationForm({ projectId, latest, onDismiss, onSaved }: {
  projectId: number
  latest: ProjectProgressVerification | null
  onDismiss: () => void
  onSaved: () => void
}) {
  const [percentage, setPercentage] = useState(latest?.percentageComplete.toString() ?? '')
  const [workSummary, setWorkSummary] = useState('')
  const [evidenceReference, setEvidenceReference] = useState('')
  const { busy, error, save } = useProjectSave()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void save(async () => {
      await projectsApi.addProgressVerification(projectId, {
        percentageComplete: Number(percentage),
        workSummary: workSummary.trim(),
        evidenceReference: evidenceReference.trim() || null,
      })
      onSaved()
    })
  }

  return <ProjectDialog title="Record verified progress" busy={busy} onDismiss={onDismiss}>
    <form onSubmit={submit}>
      {error && <p className="project-error" role="alert">{error}</p>}
      <fieldset disabled={busy} className="project-form-grid">
        <label className="lav-field"><span>Complete (%)</span><input type="number" min="0" max="100" step="0.01" value={percentage} onChange={event => setPercentage(event.currentTarget.value)} required/></label>
        <label className="lav-field project-field-wide"><span>Work verified</span><textarea value={workSummary} onChange={event => setWorkSummary(event.currentTarget.value)} required minLength={5} maxLength={2000} rows={3}/></label>
        <label className="lav-field project-field-wide"><span>Evidence reference <small>Optional</small></span><input value={evidenceReference} onChange={event => setEvidenceReference(event.currentTarget.value)} maxLength={500}/></label>
      </fieldset>
      <FormActions label="Record progress" busy={busy} onDismiss={onDismiss}/>
    </form>
  </ProjectDialog>
}
