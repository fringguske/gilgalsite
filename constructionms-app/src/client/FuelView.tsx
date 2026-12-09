import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { MpesaChannels, mpesaChannelLabels, mpesaChargeLimits } from '@/ConstructionMS.Application/Finance/MpesaCharges'
import {
  cashAccountsApi, documentsApi, fuelApi, projectsApi,
  type CashAccount, type CurrentUser, type FuelReceipt, type FuelReceiptList, type MpesaChannel, type Project, type Vehicle, type VehicleOwnership,
} from './api'
import { kes } from './BudgetsFunding'
import { EvidenceFiles } from './EvidenceReferenceField'
import './budgets-funding.css'
import './fuel.css'

const nairobiDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date())
const day = new Intl.DateTimeFormat('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short', year: 'numeric' })
const methods: Record<string, string> = { MPesa: 'M-Pesa', Cash: 'Cash', Card: 'Card', BankTransfer: 'Bank transfer' }
const litresText = (value: number) => `${value.toLocaleString('en-KE', { maximumFractionDigits: 2 })} L`

function messageOf(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

function vehicleLabel(vehicle: { registrationNumber: string; name: string | null }) {
  return vehicle.name ? `${vehicle.registrationNumber} · ${vehicle.name}` : vehicle.registrationNumber
}

async function everyProject(signal: AbortSignal): Promise<Project[]> {
  const first = await projectsApi.list({ page: 1, pageSize: 100 }, signal)
  const items = [...first.items]
  for (let page = 2; page <= first.totalPages; page += 1) items.push(...(await projectsApi.list({ page, pageSize: 100 }, signal)).items)
  return items
}

/**
 * Fuel: receipts from the pump for company vehicles and others. The Finance Officer records each one against one
 * building; it leaves that building's cash account, counts as spent on its budget, and the CEO is told. Each
 * vehicle's litres, cost and km per litre are shown, with anything worth a second look flagged.
 */
export default function FuelView({ currentUser }: { currentUser: CurrentUser }) {
  const canRecord = currentUser.role === 'Finance Officer'
  const [month, setMonth] = useState(() => nairobiDay().slice(0, 7))
  const [projectId, setProjectId] = useState<number | null>(null)
  const [vehicleId, setVehicleId] = useState<number | null>(null)
  const [data, setData] = useState<FuelReceiptList | null>(null)
  const [vehicles, setVehicles] = useState<Vehicle[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const [formOpen, setFormOpen] = useState(false)
  const [saved, setSaved] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([fuelApi.vehicles(controller.signal), everyProject(controller.signal)])
      .then(([vehicleList, projectList]) => {
        if (controller.signal.aborted) return
        setVehicles(vehicleList)
        setProjects(projectList)
      })
      .catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause, 'Vehicles and buildings could not be loaded.')) })
    return () => controller.abort()
  }, [refresh])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    fuelApi.receipts({ month, projectId, vehicleId }, controller.signal)
      .then(list => { if (!controller.signal.aborted) { setData(list); setError(null) } })
      .catch(cause => { if (!controller.signal.aborted) setError(messageOf(cause, 'Fuel receipts could not be loaded.')) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [month, projectId, vehicleId, refresh])

  const activeProjects = projects.filter(project => project.status === 'Active')
  const flagged = (data?.items ?? []).filter(item => item.flags.length > 0)

  return <div className="lav-view fuel">
    <header className="fuel-head">
      <div>
        <h1>Fuel</h1>
        <p>Fuel receipts from the station, charged to one building each. The CEO is notified of every receipt.</p>
      </div>
      {canRecord && !formOpen && <button type="button" className="lav-button primary" onClick={() => { setFormOpen(true); setSaved(null) }}>Record a fuel receipt</button>}
    </header>

    {saved && <p className="fuel-saved" role="status">{saved}</p>}
    {formOpen && <FuelReceiptForm
      vehicles={vehicles}
      projects={activeProjects}
      onVehicleAdded={vehicle => setVehicles(list => [...list, vehicle].sort((a, b) => a.registrationNumber.localeCompare(b.registrationNumber)))}
      onCancel={() => setFormOpen(false)}
      onSaved={(receipt, note) => {
        setFormOpen(false)
        setSaved(`${receipt.vehicleRegistration}: ${litresText(receipt.litres)}, KES ${kes(receipt.amount)} recorded for ${receipt.projectName}.${note ? ` ${note}` : ''}`)
        setMonth(receipt.purchasedOn.slice(0, 7))
        setRefresh(value => value + 1)
      }}
    />}

    <div className="fuel-toolbar" role="group" aria-label="Fuel filters">
      <label className="lav-field"><span>Month</span>
        <input type="month" required value={month} max={nairobiDay().slice(0, 7)} onChange={event => { if (event.currentTarget.value) setMonth(event.currentTarget.value) }}/>
      </label>
      <label className="lav-field"><span>Building</span>
        <select value={projectId ?? ''} onChange={event => setProjectId(Number(event.currentTarget.value) || null)}>
          <option value="">All buildings</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </label>
      <label className="lav-field"><span>Vehicle</span>
        <select value={vehicleId ?? ''} onChange={event => setVehicleId(Number(event.currentTarget.value) || null)}>
          <option value="">All vehicles</option>
          {vehicles.map(vehicle => <option key={vehicle.id} value={vehicle.id}>{vehicleLabel(vehicle)}</option>)}
        </select>
      </label>
    </div>

    {error && <p className="funding-error" role="alert">{error} <button type="button" onClick={() => setRefresh(value => value + 1)}>Try again</button></p>}
    {!data && loading && <p className="funding-note" role="status">Loading fuel receipts…</p>}

    {data && <>
      <dl className="fuel-totals" aria-busy={loading}>
        <div><dt>Spent on fuel</dt><dd>KES {kes(data.totals.amount)}</dd></div>
        <div><dt>Litres</dt><dd>{litresText(data.totals.litres)}</dd></div>
        <div><dt>Receipts</dt><dd>{data.totals.fills}</dd></div>
        <div><dt>M-Pesa charges</dt><dd>KES {kes(data.totals.transactionCosts)}</dd></div>
      </dl>

      {flagged.length > 0 && <p className="fuel-flag-callout">
        {flagged.length === 1 ? 'One receipt needs' : `${flagged.length} receipts need`} a second look. They are marked below.
      </p>}

      {data.items.length === 0
        ? <p className="fuel-empty">No fuel receipts for this month{projectId || vehicleId ? ' with these filters' : ''}.</p>
        : <>
          <section className="funding-block" aria-labelledby="fuel-vehicles-title">
            <h2 id="fuel-vehicles-title" className="fuel-section-title">By vehicle</h2>
            <div className="funding-table-wrap"><table className="funding-table compact">
              <thead><tr>
                <th scope="col">Vehicle</th>
                <th scope="col" className="num">Receipts</th>
                <th scope="col" className="num">Litres</th>
                <th scope="col" className="num">Cost (KES)</th>
                <th scope="col" className="num" title="Kilometres driven per litre, from the odometer readings">km per litre</th>
              </tr></thead>
              <tbody>{data.vehicles.map(vehicle => <tr key={vehicle.vehicleId}>
                <th scope="row">
                  {vehicleLabel(vehicle)}
                  <small>{vehicle.ownership === 'Company' ? 'Company vehicle' : 'Other vehicle'}{vehicle.flags > 0 ? ` · ${vehicle.flags === 1 ? '1 flag' : `${vehicle.flags} flags`}` : ''}</small>
                </th>
                <td className="num" data-label="Receipts">{vehicle.fills}</td>
                <td className="num" data-label="Litres">{litresText(vehicle.litres)}</td>
                <td className="num strong" data-label="Cost (KES)">{kes(vehicle.amount)}</td>
                <td className="num" data-label="km per litre">{vehicle.kmPerLitre ?? '—'}</td>
              </tr>)}</tbody>
            </table></div>
          </section>

          <section className="funding-block" aria-labelledby="fuel-receipts-title">
            <h2 id="fuel-receipts-title" className="fuel-section-title">Receipts</h2>
            <div className="funding-table-wrap"><table className="funding-table compact fuel-receipts">
              <thead><tr>
                <th scope="col">Date</th>
                <th scope="col">Vehicle and station</th>
                <th scope="col" className="num">Litres</th>
                <th scope="col" className="num">Amount (KES)</th>
                <th scope="col" className="num">Odometer</th>
                <th scope="col">Receipt</th>
              </tr></thead>
              <tbody>{data.items.map(item => <ReceiptRow key={item.id} item={item} currentUser={currentUser}/>)}</tbody>
            </table></div>
          </section>
        </>}
    </>}
  </div>
}

function ReceiptRow({ item, currentUser }: { item: FuelReceipt; currentUser: CurrentUser }) {
  const paid = item.mpesaChannel ? `M-Pesa ${mpesaChannelLabels[item.mpesaChannel]}` : methods[item.method] ?? item.method
  return <tr className={item.flags.length > 0 ? 'fuel-flagged' : ''}>
    <td data-label="Date">{day.format(new Date(`${item.purchasedOn}T12:00:00+03:00`))}</td>
    <td data-label="Vehicle and station">
      <b>{item.vehicleRegistration}</b>{item.vehicleName ? ` · ${item.vehicleName}` : ''}
      <small>{item.stationName} · {item.projectName}</small>
      {item.flags.map(flag => <span key={flag} className="fuel-flag">{flag}</span>)}
    </td>
    <td className="num" data-label="Litres">{litresText(item.litres)}<small>at {kes(item.pricePerLitre)}</small></td>
    <td className="num strong" data-label="Amount (KES)">{kes(item.amount)}{item.transactionCost > 0 && <small>+ {kes(item.transactionCost)} charge</small>}</td>
    <td className="num" data-label="Odometer">
      {item.odometerKm === null ? '—' : `${item.odometerKm.toLocaleString('en-KE')} km`}
      {item.kmPerLitre !== null && <small>{item.kmSincePrevious?.toLocaleString('en-KE')} km · {item.kmPerLitre} km/L</small>}
    </td>
    <td data-label="Receipt">
      {item.receiptNumber}
      <small>{paid}{item.externalReference ? ` ${item.externalReference}` : ''}{item.cashAccountName ? ` · from ${item.cashAccountName}` : ''}</small>
      <small>Recorded by {item.recordedByName}</small>
      {item.notes && <small>{item.notes}</small>}
      <EvidenceFiles sourceType="FuelReceipt" sourceId={item.id} kind="Receipt" label="Receipt photo"
        canUpload={currentUser.role === 'Finance Officer' && item.recordedByName === currentUser.fullName}/>
    </td>
  </tr>
}

function FuelReceiptForm({ vehicles, projects, onVehicleAdded, onCancel, onSaved }: {
  vehicles: Vehicle[]
  projects: Project[]
  onVehicleAdded: (vehicle: Vehicle) => void
  onCancel: () => void
  onSaved: (receipt: FuelReceipt, note: string | null) => void
}) {
  const activeVehicles = vehicles.filter(vehicle => vehicle.isActive)
  const [vehicleId, setVehicleId] = useState<number | null>(null)
  const [addingVehicle, setAddingVehicle] = useState(activeVehicles.length === 0)
  const [projectId, setProjectId] = useState<number | null>(projects.length === 1 ? projects[0]!.id : null)
  const [purchasedOn, setPurchasedOn] = useState(nairobiDay)
  const [station, setStation] = useState('')
  const [receiptNumber, setReceiptNumber] = useState('')
  const [litres, setLitres] = useState('')
  const [price, setPrice] = useState('')
  const [amount, setAmount] = useState('')
  const [amountEdited, setAmountEdited] = useState(false)
  const [odometer, setOdometer] = useState('')
  const [method, setMethod] = useState('MPesa')
  const [channel, setChannel] = useState<MpesaChannel>('Till')
  // Left empty, the charge follows the amount (the standard one); typed in, it is what the M-Pesa message shows.
  const [cost, setCost] = useState<string | null>(null)
  const [reference, setReference] = useState('')
  const [accounts, setAccounts] = useState<CashAccount[]>([])
  const [accountId, setAccountId] = useState<number | null>(null)
  const [notes, setNotes] = useState('')
  const [photo, setPhoto] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const vehicle = vehicles.find(item => item.id === vehicleId) ?? null
  const litresValue = Number(litres)
  const priceValue = Number(price)
  const computed = litresValue > 0 && priceValue > 0 ? Math.round(litresValue * priceValue * 100) / 100 : null
  const amountValue = amountEdited ? Number(amount) : computed ?? 0
  const expectedGap = computed !== null && amountValue > 0 ? Math.abs(amountValue - computed) : 0
  const amountOff = computed !== null && expectedGap > Math.max(5, computed * 0.01)
  const odometerValue = odometer.trim() === '' ? null : Number(odometer)
  const odometerLow = odometerValue !== null && vehicle?.lastOdometerKm != null && odometerValue < vehicle.lastOdometerKm
  const isMpesa = method === 'MPesa'
  const limits = isMpesa && amountValue > 0 ? mpesaChargeLimits(channel, amountValue, { tillMayCharge: true }) : { standard: 0, cap: 0 }
  const costValue = !isMpesa ? 0 : cost === null ? limits.standard : cost.trim() === '' ? NaN : Number(cost)
  const costValid = !isMpesa || (Number.isFinite(costValue) && costValue >= 0 && costValue <= limits.cap)
  const account = accounts.find(item => item.id === accountId) ?? null
  const totalOut = amountValue + (isMpesa && costValid ? costValue : 0)
  const shortOfCash = account !== null && totalOut > account.balance

  useEffect(() => {
    if (projectId === null) { setAccounts([]); setAccountId(null); return }
    const controller = new AbortController()
    cashAccountsApi.list(projectId, controller.signal)
      .then(list => { if (!controller.signal.aborted) { setAccounts(list); setAccountId(list[0]?.id ?? null) } })
      .catch(() => { if (!controller.signal.aborted) { setAccounts([]); setAccountId(null) } })
    return () => controller.abort()
  }, [projectId])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busyRef.current || vehicleId === null || projectId === null) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const receipt = await fuelApi.record({
        vehicleId, projectId, stationName: station.trim(), receiptNumber: receiptNumber.trim(), purchasedOn,
        litres: litresValue, pricePerLitre: priceValue, amount: amountValue, odometerKm: odometerValue,
        method, mpesaChannel: isMpesa ? channel : null, transactionCost: isMpesa ? costValue : null,
        externalReference: reference.trim() || null, cashAccountId: accountId, notes: notes.trim() || null,
      })
      let note: string | null = photo ? 'Receipt photo attached.' : 'Add the receipt photo from its row below.'
      if (photo) {
        try {
          await documentsApi.uploadEvidence(photo, 'FuelReceipt', receipt.id, 'Receipt')
        } catch (cause) {
          note = `The receipt photo did not upload (${messageOf(cause, 'upload failed')}). Add it from the receipt's row below.`
        }
      }
      onSaved(receipt, note)
    } catch (cause) {
      setError(messageOf(cause, 'The fuel receipt could not be saved.'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const ready = vehicleId !== null && projectId !== null && station.trim().length >= 2 && receiptNumber.trim() !== ''
    && litresValue > 0 && priceValue > 0 && amountValue > 0 && !amountOff && costValid && !shortOfCash
    && (odometerValue === null || (Number.isInteger(odometerValue) && odometerValue >= 0))
    && (accounts.length === 0 || accountId !== null)

  return <div className="fuel-form-wrap">
    {addingVehicle && <VehicleForm
      onCancel={activeVehicles.length > 0 ? () => setAddingVehicle(false) : null}
      onAdded={created => { onVehicleAdded(created); setVehicleId(created.id); setAddingVehicle(false) }}
    />}
    <form className="funding-form fuel-form" onSubmit={submit} aria-label="Record a fuel receipt">
      <div className="funding-form-grid">
        <label className="lav-field"><span>Vehicle</span>
          <select required value={vehicleId ?? ''} onChange={event => {
            if (event.currentTarget.value === 'new') { setAddingVehicle(true); return }
            setVehicleId(Number(event.currentTarget.value) || null)
          }}>
            <option value="">Choose vehicle</option>
            {activeVehicles.filter(item => item.ownership === 'Company').length > 0 && <optgroup label="Company vehicles">
              {activeVehicles.filter(item => item.ownership === 'Company').map(item => <option key={item.id} value={item.id}>{vehicleLabel(item)}</option>)}
            </optgroup>}
            {activeVehicles.filter(item => item.ownership === 'Other').length > 0 && <optgroup label="Other vehicles">
              {activeVehicles.filter(item => item.ownership === 'Other').map(item => <option key={item.id} value={item.id}>{vehicleLabel(item)}{item.ownerName ? ` (${item.ownerName})` : ''}</option>)}
            </optgroup>}
            <option value="new">Add a vehicle…</option>
          </select>
        </label>
        <label className="lav-field"><span>Building <small>pays for this fuel</small></span>
          <select required value={projectId ?? ''} onChange={event => setProjectId(Number(event.currentTarget.value) || null)}>
            <option value="">Choose building</option>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        <label className="lav-field"><span>Date on the receipt</span>
          <input type="date" required max={nairobiDay()} value={purchasedOn} onChange={event => setPurchasedOn(event.currentTarget.value)}/>
        </label>
        <label className="lav-field"><span>Fuel station</span>
          <input required minLength={2} maxLength={150} placeholder="e.g. Rubis Kitengela" value={station} onChange={event => setStation(event.currentTarget.value)}/>
        </label>
        <label className="lav-field"><span>Receipt number</span>
          <input required maxLength={60} value={receiptNumber} onChange={event => setReceiptNumber(event.currentTarget.value)}/>
        </label>
        <label className="lav-field"><span>Odometer <small>optional, km</small></span>
          <input type="number" min="0" step="1" inputMode="numeric" value={odometer} onChange={event => setOdometer(event.currentTarget.value)} aria-invalid={odometerLow}/>
          {vehicle?.lastOdometerKm != null && <small className={odometerLow ? 'fuel-warn' : 'fuel-hint'}>
            {odometerLow ? 'Lower than' : 'Last reading'} {vehicle.lastOdometerKm.toLocaleString('en-KE')} km{odometerLow ? '. Check it before saving; it will be flagged.' : ''}
          </small>}
        </label>
        <label className="lav-field"><span>Litres</span>
          <input type="number" required min="0.01" step="0.01" value={litres} onChange={event => setLitres(event.currentTarget.value)}/>
        </label>
        <label className="lav-field"><span>Price per litre (KES)</span>
          <input type="number" required min="0.01" step="0.01" value={price} onChange={event => setPrice(event.currentTarget.value)}/>
        </label>
        <label className="lav-field"><span>Total on the receipt (KES)</span>
          <input type="number" required min="0.01" step="0.01" value={amountEdited ? amount : computed ?? ''}
            onChange={event => { setAmountEdited(true); setAmount(event.currentTarget.value) }} aria-invalid={amountOff}/>
          {amountOff
            ? <small className="fuel-warn">{litres} L at {price} is KES {kes(computed)}. Check the litres, price and total.</small>
            : computed !== null && !amountEdited && <small className="fuel-hint">Litres × price. Change it if the receipt total differs.</small>}
        </label>
        <label className="lav-field"><span>Paid by</span>
          <select value={method} onChange={event => setMethod(event.currentTarget.value)}>
            {Object.entries(methods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        {isMpesa && <label className="lav-field"><span>M-Pesa</span>
          <select value={channel} onChange={event => { setChannel(event.currentTarget.value as MpesaChannel); setCost(null) }}>
            {MpesaChannels.map(item => <option key={item} value={item}>{mpesaChannelLabels[item]}</option>)}
          </select>
        </label>}
        {isMpesa && <label className="lav-field"><span>Transaction cost (KES)</span>
          <input type="number" required min="0" max={limits.cap} step="0.01" value={cost ?? String(limits.standard)} onChange={event => setCost(event.currentTarget.value)} aria-invalid={!costValid}/>
          <small className={costValid ? 'fuel-hint' : 'fuel-warn'}>
            {channel === 'Till'
              ? `Usually 0. Some stations add a charge on their Till; enter it if the M-Pesa message shows one (at most ${kes(limits.cap)}).`
              : `Enter 0 to ${kes(limits.cap)}, as on the M-Pesa message.`}
          </small>
        </label>}
        <label className="lav-field"><span>{isMpesa ? 'M-Pesa code' : method === 'Card' ? 'Card slip number' : 'Reference'} <small>optional</small></span>
          <input maxLength={100} value={reference} onChange={event => setReference(event.currentTarget.value)}/>
        </label>
        {accounts.length > 0 && <label className="lav-field"><span>From cash account</span>
          <select required value={accountId ?? ''} onChange={event => setAccountId(Number(event.currentTarget.value) || null)} aria-invalid={shortOfCash}>
            {accounts.map(item => <option key={item.id} value={item.id}>{item.name} · KES {kes(item.balance)}</option>)}
          </select>
          {shortOfCash && <small className="fuel-warn">This account holds KES {kes(account!.balance)}. Top it up first in Budgets &amp; funding.</small>}
        </label>}
        <label className="lav-field"><span>Receipt photo <small>optional now, can be added later</small></span>
          <input type="file" accept="image/*,application/pdf" onChange={event => setPhoto(event.currentTarget.files?.[0] ?? null)}/>
        </label>
        <label className="lav-field wide"><span>Note <small>optional, e.g. the trip</small></span>
          <input maxLength={500} value={notes} onChange={event => setNotes(event.currentTarget.value)}/>
        </label>
      </div>
      {amountValue > 0 && projectId !== null && <p className="funding-note">
        KES {kes(totalOut)} {account ? `leaves ${account.name}` : 'is recorded'} and counts as spent on {projects.find(project => project.id === projectId)?.name}. The CEO is notified.
      </p>}
      {error && <p className="funding-error" role="alert">{error}</p>}
      <div className="funding-actions">
        <button className="lav-button primary" disabled={busy || !ready}>{busy ? 'Saving…' : 'Record fuel receipt'}</button>
        <button type="button" className="lav-button secondary" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  </div>
}

function VehicleForm({ onCancel, onAdded }: { onCancel: (() => void) | null; onAdded: (vehicle: Vehicle) => void }) {
  const [registration, setRegistration] = useState('')
  const [name, setName] = useState('')
  const [ownership, setOwnership] = useState<VehicleOwnership>('Company')
  const [ownerName, setOwnerName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready = useMemo(() => registration.replace(/[^A-Za-z0-9]/g, '').length >= 3, [registration])

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !ready) return
    setBusy(true)
    setError(null)
    try {
      onAdded(await fuelApi.createVehicle({
        registrationNumber: registration.trim(), name: name.trim() || null, ownership,
        ownerName: ownership === 'Other' ? ownerName.trim() || null : null,
      }))
    } catch (cause) {
      setError(messageOf(cause, 'The vehicle could not be added.'))
    } finally {
      setBusy(false)
    }
  }

  return <form className="funding-form fuel-vehicle-form" onSubmit={add} aria-label="Add a vehicle">
    <p className="fuel-section-title">Add a vehicle</p>
    <div className="funding-form-grid">
      <label className="lav-field"><span>Registration</span>
        <input required maxLength={20} placeholder="e.g. KDT 302M" autoCapitalize="characters" value={registration} onChange={event => setRegistration(event.currentTarget.value)}/>
      </label>
      <label className="lav-field"><span>What it is <small>optional</small></span>
        <input maxLength={100} placeholder="e.g. Tipper lorry" value={name} onChange={event => setName(event.currentTarget.value)}/>
      </label>
      <label className="lav-field"><span>Whose</span>
        <select value={ownership} onChange={event => setOwnership(event.currentTarget.value as VehicleOwnership)}>
          <option value="Company">Company vehicle</option>
          <option value="Other">Other (hired or someone else's)</option>
        </select>
      </label>
      {ownership === 'Other' && <label className="lav-field"><span>Owner <small>optional</small></span>
        <input maxLength={150} placeholder="e.g. the transporter" value={ownerName} onChange={event => setOwnerName(event.currentTarget.value)}/>
      </label>}
    </div>
    {error && <p className="funding-error" role="alert">{error}</p>}
    <div className="funding-actions">
      <button className="lav-button primary" disabled={busy || !ready}>{busy ? 'Adding…' : 'Add vehicle'}</button>
      {onCancel && <button type="button" className="lav-button secondary" disabled={busy} onClick={onCancel}>Cancel</button>}
    </div>
  </form>
}
