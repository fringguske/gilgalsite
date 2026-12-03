import { useState } from 'react'
import type { CurrentUser, StockBalance } from './api'

export function AvailableProjectMaterials({ projects, balances, defaultProjectId }: {
  projects: CurrentUser['projects']
  balances: StockBalance[]
  defaultProjectId?: number
}) {
  const [projectId, setProjectId] = useState<number | null>(null)
  const project = projects.find(item => item.id === projectId)
    ?? projects.find(item => item.id === defaultProjectId)
    ?? projects[0]
  const available = balances.filter(item => item.projectId === project?.id && item.quantityOnHand > 0)

  return <section className="lav-panel ops-panel">
    <header className="lav-panel-head">
      <h2>Available materials</h2>
      {project && <label className="lav-field"><span>Project</span>
        <select value={project.id} onChange={event => setProjectId(Number(event.currentTarget.value))}>
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
    </header>
    {!project ? <div className="ops-empty">No projects are assigned to you.</div>
      : available.length === 0 ? <div className="ops-empty">No materials are currently in stock for this project.</div>
        : <div className="ops-stock-grid">{available.map(item => <article key={item.id}>
          <h3>{item.materialName}</h3>
          <strong>{item.quantityOnHand.toLocaleString('en-KE')} <small>{item.unit}</small></strong>
        </article>)}</div>}
  </section>
}
