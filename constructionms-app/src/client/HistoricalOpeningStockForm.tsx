import { useEffect, useState, type FormEvent } from 'react'
import { dec, formatNumber } from '@/ConstructionMS.Application/Common/Money'
import type { HistoricalOpeningStockLineDto } from '@/ConstructionMS.Application/DTOs/Controls/ControlWorkspaceDtos'
import { openingPositionsApi, type CurrentUser } from './api'
import { EvidenceReferenceField } from './EvidenceReferenceField'
import { ScrollableTable } from './ScrollableTable'

interface DraftLine extends HistoricalOpeningStockLineDto {
  include: boolean
  quantity: string
}

const statusText = {
  NoPositiveBalance: 'No positive quantity in the records',
  CatalogMissing: 'Needs a matching catalog material',
  UnitMismatch: 'Needs a quantity in the catalog unit',
  AlreadyTracked: 'Opening stock or live records already exist',
  QuantityTooLarge: 'Quantity exceeds the opening stock limit',
} as const

function display(value: string | null): string {
  return value === null ? '' : formatNumber(value, dec(value).decimalPlaces())
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'The opening stock request could not be completed.'
}

export function HistoricalOpeningStockForm({ projects, today, saving, onSaving, onSaved, initialProjectId }: {
  projects: CurrentUser['projects']; today: string; saving: boolean; onSaving: (busy: boolean) => void; onSaved: () => void
  initialProjectId?: number
}) {
  const [projectId, setProjectId] = useState(projects.some(project => project.id === initialProjectId) ? String(initialProjectId)
    : projects.length === 1 ? String(projects[0]!.id) : '')
  const [asOfDate, setAsOfDate] = useState(today)
  const [lines, setLines] = useState<DraftLine[] | null>(null)
  const [notes, setNotes] = useState('')
  const [evidence, setEvidence] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!projectId || !asOfDate) return
    const controller = new AbortController()
    setLoading(true)
    openingPositionsApi.fromHistory(Number(projectId), asOfDate, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return
        setLines(result.map(line => ({
          ...line,
          include: line.status === 'Ready' && line.used !== null,
          quantity: line.status === 'Ready' ? line.difference : '',
        })))
      })
      .catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [projectId, asOfDate, revision])

  function clearPreview() {
    setLines(null)
    setError('')
    setLoading(false)
  }

  function changeLine(index: number, update: Partial<Pick<DraftLine, 'include' | 'quantity'>>) {
    setLines(previous => previous?.map((line, i) => i === index ? { ...line, ...update } : line) ?? null)
  }

  const selected = lines?.filter(line => line.include && line.catalog) ?? []

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loading || saving || !selected.length) return
    setError('')
    const inventoryLines = selected.map(line => ({ materialId: line.catalog!.id, quantity: Number(line.quantity), unitCost: null }))
    if (inventoryLines.some((item, index) => !Number.isFinite(item.quantity) || item.quantity <= 0
      || !dec(selected[index]!.quantity).eq(item.quantity))) {
      setError('Enter a positive quantity that fits the opening stock form for each included material.')
      return
    }
    onSaving(true)
    try {
      await openingPositionsApi.create({
        projectId: Number(projectId), positionType: 'Inventory', asOfDate, inventoryLines, cashLines: [],
        notes: ['Estimated opening stock from material history through ' + asOfDate + '.', notes.trim()].filter(Boolean).join(' '),
        evidenceReference: evidence.trim() || null,
      })
      onSaved()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { onSaving(false) }
  }

  return <form className="lav-panel governance-form" onSubmit={submit}>
    <h2>Opening stock from material history</h2>
    <p>Proposed quantities are received and transferred in, minus used and transferred out, from the material history up to the chosen date.
      Count the store first and change any quantity that differs from what is on site before sending it to the Administrator for approval.
      Correct the records themselves under <a href={`/material-history?tab=records${projectId ? `&projectId=${projectId}` : ''}`}>Material history</a>.</p>
    <div className="governance-fields">
      <label><span>Project</span><select required value={projectId} disabled={saving} onChange={event => {
        clearPreview(); setNotes(''); setEvidence(''); setProjectId(event.currentTarget.value)
      }}><option value="">Choose project</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <label><span>As at</span><input required type="date" max={today} disabled={saving} value={asOfDate} onChange={event => {
        clearPreview(); setAsOfDate(event.currentTarget.value)
      }}/></label>
    </div>
    {loading && <p role="status">Calculating recorded quantities…</p>}
    {error && <div className="lav-notice error" role="alert">{error}{!lines && <button type="button" className="lav-button secondary" onClick={() => {
      clearPreview(); setRevision(value => value + 1)
    }}>Retry</button>}</div>}
    {!loading && lines?.length === 0 && <p>There are no historical receipts or usage by this date.</p>}
    {!!lines?.length && <>
      <ScrollableTable className="opening-history-table" label="Opening stock estimates">
        <table>
          <thead><tr>{['Include', 'Material', 'Received and in', 'Used and out', 'Balance by records', 'Quantity to submit', 'Review']
            .map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{lines.map((line, index) => {
            const ready = line.status === 'Ready'
            const name = `${line.material} (${line.unit})`
            return <tr key={JSON.stringify([line.material, line.unit])}>
              <td>{ready && <input type="checkbox" aria-label={`Include ${name}`} checked={line.include} disabled={saving}
                onChange={event => changeLine(index, { include: event.currentTarget.checked })}/>}</td>
              <th scope="row">{name}</th>
              <td>{display(line.received)}{line.transferredIn !== '0' && <small>incl. {display(line.transferredIn)} transferred in</small>}</td>
              <td>{display(line.used)}{line.transferredOut !== '0' && <small>incl. {display(line.transferredOut)} transferred out</small>}</td>
              <td>{display(line.difference)}</td>
              <td>{ready ? <input type="number" aria-label={`Opening quantity for ${name}`} min="0.001"
                max="999999999999999.999" step="0.001" required={line.include} disabled={!line.include || saving}
                value={line.quantity} onChange={event => changeLine(index, { quantity: event.currentTarget.value })}/> : null}</td>
              <td>{line.catalog && <small>{line.catalog.name} ({line.catalog.unit})</small>}
                {line.status === 'Ready' ? (line.used === null ? 'No usage recorded. Include after review.' : null) : statusText[line.status]}
                {line.flagged > 0 && <small>{line.flagged} {line.flagged === 1 ? 'record' : 'records'} still to check</small>}</td>
            </tr>
          })}</tbody>
        </table>
      </ScrollableTable>
      {selected.length > 0 && <>
        <EvidenceReferenceField label="Supporting reference (optional)" value={evidence} onChange={setEvidence}/>
        <label><span>Notes (optional)</span><textarea rows={2} maxLength={900} disabled={saving} value={notes} onChange={event => setNotes(event.currentTarget.value)}/></label>
      </>}
      <button type="submit" className="lav-button primary" disabled={!selected.length || loading || saving}>
        {saving ? 'Sending…' : 'Send for approval'}
      </button>
    </>}
  </form>
}
