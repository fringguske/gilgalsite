import { useEffect, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router'
import {
  ApiError,
  suppliersApi,
  type CurrentUser,
  type Supplier,
  type SupplierSummary,
} from './api'
import './live-suppliers.css'
import './supplier-loading.css'

export interface LiveSuppliersViewProps {
  currentUser: CurrentUser
}

const supplierCategories = [
  'Cement & concrete',
  'Aggregates & masonry',
  'Reinforcement steel',
  'Timber & formwork',
  'Roofing',
  'Electrical',
  'Plumbing',
  'Finishes',
  'General hardware',
  'Equipment',
  'Transport',
  'Other',
]

function messageFrom(error: unknown) {
  return error instanceof ApiError || error instanceof Error
    ? error.message
    : 'The request could not be completed.'
}

interface MpesaDetails { mpesaNumber: string; mpesaPaybillNumber: string; mpesaPaybillAccount: string; mpesaTillNumber: string }
const emptyMpesaDetails: MpesaDetails = { mpesaNumber: '', mpesaPaybillNumber: '', mpesaPaybillAccount: '', mpesaTillNumber: '' }

/** What is sent to the server: empty boxes become null, and spaces inside Paybill and Till numbers are removed. */
function mpesaPayload(details: MpesaDetails) {
  const digits = (value: string) => value.replace(/\s+/g, '') || null
  return {
    mpesaNumber: details.mpesaNumber.trim() || null,
    mpesaPaybillNumber: digits(details.mpesaPaybillNumber),
    mpesaPaybillAccount: details.mpesaPaybillAccount.trim() || null,
    mpesaTillNumber: digits(details.mpesaTillNumber),
  }
}

/** How the supplier is paid on M-Pesa: phone (Send Money), Paybill with its account number, and Till. All optional. */
function MpesaDetailsFields({ value, onChange }: { value: MpesaDetails; onChange: (next: MpesaDetails) => void }) {
  const set = (key: keyof MpesaDetails) => (event: { currentTarget: { value: string } }) => onChange({ ...value, [key]: event.currentTarget.value })
  return (
    <fieldset className="supplier-mpesa">
      <legend>M-Pesa payment details <small>Optional — fill in the ones this supplier uses</small></legend>
      <div className="supplier-mpesa-grid">
      <label><span>Phone number for Send Money</span><input type="tel" maxLength={30} autoComplete="off" value={value.mpesaNumber} onChange={set('mpesaNumber')} placeholder="07XX XXX XXX"/></label>
      <label><span>Paybill number</span><input inputMode="numeric" maxLength={10} pattern="[0-9 ]{5,10}" title="5 to 8 digits" autoComplete="off" value={value.mpesaPaybillNumber} onChange={set('mpesaPaybillNumber')}/></label>
      <label><span>Paybill account number</span><input maxLength={50} autoComplete="off" value={value.mpesaPaybillAccount} onChange={set('mpesaPaybillAccount')}/></label>
      <label><span>Till number (Buy Goods)</span><input inputMode="numeric" maxLength={10} pattern="[0-9 ]{5,10}" title="5 to 8 digits" autoComplete="off" value={value.mpesaTillNumber} onChange={set('mpesaTillNumber')}/></label>
      </div>
    </fieldset>
  )
}

/** The CEO adds or corrects how an existing supplier is paid on M-Pesa. */
function SupplierPaymentDetails({ supplierId, onClose, onSaved }: { supplierId: number; onClose: () => void; onSaved: (supplier: Supplier) => void }) {
  const [supplier, setSupplier] = useState<Supplier | null>(null)
  const [details, setDetails] = useState<MpesaDetails>(emptyMpesaDetails)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    suppliersApi.get(supplierId, controller.signal)
      .then(loaded => {
        setSupplier(loaded)
        setDetails({
          mpesaNumber: loaded.mpesaNumber ?? '',
          mpesaPaybillNumber: loaded.mpesaPaybillNumber ?? '',
          mpesaPaybillAccount: loaded.mpesaPaybillAccount ?? '',
          mpesaTillNumber: loaded.mpesaTillNumber ?? '',
        })
      })
      .catch(cause => { if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(messageFrom(cause)) })
    return () => controller.abort()
  }, [supplierId])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!supplier || busy) return
    setBusy(true)
    setError(null)
    try {
      onSaved(await suppliersApi.update(supplier.id, {
        name: supplier.name,
        contactPerson: supplier.contactPerson,
        phoneNumber: supplier.phoneNumber,
        email: supplier.email,
        kraPin: supplier.kraPin,
        category: supplier.category,
        ...mpesaPayload(details),
      }))
    } catch (requestError) {
      setError(messageFrom(requestError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="supplier-payment-details" onSubmit={save}>
      {error && <div className="supplier-notice error" role="alert">{error}</div>}
      {!supplier && !error ? <SupplierLoading/> : supplier && <>
        <div className="supplier-form-grid"><MpesaDetailsFields value={details} onChange={setDetails}/></div>
        <div className="supplier-form-actions">
          <span>The Finance Officer sees these when paying {supplier.name}.</span>
          <div className="supplier-payment-buttons">
            <button type="button" className="secondary" onClick={onClose} disabled={busy}>Cancel</button>
            <button disabled={busy}>{busy ? 'Saving…' : 'Save payment details'}</button>
          </div>
        </div>
      </>}
    </form>
  )
}

function SupplierLoading() {
  return <div className="supplier-loading" role="status" aria-live="polite"><span className="loading-spinner" aria-hidden="true"/><p>Loading supplier records…</p></div>
}

async function everyPage<T>(load: (page: number) => Promise<{ items: T[]; totalPages: number }>) {
  const first = await load(1)
  const items = [...first.items]
  for (let page = 2; page <= first.totalPages; page += 1) {
    const next = await load(page)
    items.push(...next.items)
  }
  return items
}

export function LiveSuppliersView({ currentUser }: LiveSuppliersViewProps) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [suppliers, setSuppliers] = useState<SupplierSummary[]>([])
  const [suppliersLoading, setSuppliersLoading] = useState(true)
  const [suppliersLoadError, setSuppliersLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [blacklistBusyId, setBlacklistBusyId] = useState<number | null>(null)
  const [paymentDetailsId, setPaymentDetailsId] = useState<number | null>(null)
  const canAdd = currentUser.role === 'Finance Officer' || currentUser.role === 'CEO'

  useEffect(() => {
    const controller = new AbortController()

    void everyPage<SupplierSummary>(page => suppliersApi.list({ page, pageSize: 100 }, controller.signal))
      .then(supplierItems => {
        setSuppliers(supplierItems)
        setSuppliersLoadError(null)
      })
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) {
          setSuppliersLoadError(messageFrom(requestError))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSuppliersLoading(false)
      })
    return () => controller.abort()
  }, [])

  const availableCount = suppliers.filter(supplier => !supplier.isBlacklisted).length
  const sectionParam = searchParams.get('section')
  const section = canAdd && (sectionParam === 'add' || sectionParam === 'new') ? 'add' : 'register'
  const tabs: Array<{ key: string; label: string; params: Record<string, string> }> = [
    { key: 'register', label: 'Supplier register', params: {} },
    ...(canAdd ? [{ key: 'add', label: 'Add supplier', params: { section: 'add' } }] : []),
  ]

  async function toggleBlacklist(supplier: SupplierSummary) {
    setBlacklistBusyId(supplier.id)
    setError(null)
    try {
      const updated = await suppliersApi.setBlacklistStatus(supplier.id, !supplier.isBlacklisted)
      setSuppliers(current => current.map(item => item.id === updated.id ? updated : item))
      setMessage(`${updated.name} is now ${updated.isBlacklisted ? 'blocked from sourcing' : 'available for sourcing'}.`)
    } catch (requestError) {
      setError(messageFrom(requestError))
    } finally {
      setBlacklistBusyId(null)
    }
  }

  return (
    <div className="supplier-view ceo-readable">
      <header className="supplier-page-head">
        <div>
          <span>SUPPLIERS</span>
          <h1>Suppliers</h1>
        </div>
        <div>
          <strong>{suppliersLoading || suppliersLoadError ? 'Unavailable' : availableCount}</strong>
          <span>available for quotes</span>
        </div>
      </header>

      {error && <div className="supplier-notice error" role="alert">{error}</div>}
      {message && <div className="supplier-notice success">{message}</div>}

      {tabs.length > 1 && <nav className="ops-action-nav supplier-control-nav two-tabs" aria-label="Supplier sections">
        {tabs.map(tab => (
          <button
            key={tab.key}
            type="button"
            className={section === tab.key ? 'active' : ''}
            aria-current={section === tab.key ? 'page' : undefined}
            onClick={() => setSearchParams(tab.params, { replace: true })}
          >
            {tab.label}
          </button>
        ))}
      </nav>}

      {section === 'add' && (
        <SupplierForm
          onAdded={supplier => {
            setSuppliers(current => [...current, supplier].sort((left, right) => left.name.localeCompare(right.name)))
            setMessage(`${supplier.name} was added and can now be asked for quotes.`)
            setSearchParams({}, { replace: true })
          }}
        />
      )}

      {section === 'register' && <section className="supplier-panel">
        <header className="supplier-section-head">
          <div>
            <span>SUPPLIER REGISTER</span>
            <h2>Suppliers available for quotes</h2>
          </div>
          <b>{suppliersLoading || suppliersLoadError ? 'Unavailable' : availableCount} available</b>
        </header>
        {suppliersLoadError && <div className="supplier-notice error" role="alert">Supplier register could not be loaded: {suppliersLoadError}</div>}
        {suppliersLoading ? <SupplierLoading /> : suppliers.length === 0 ? (
          suppliersLoadError ? null :
          <div className="supplier-empty">{canAdd ? 'No suppliers yet. Use Add supplier for the companies you buy from.' : 'No suppliers have been added yet.'}</div>
        ) : (
          <div className="approved-supplier-list">
            {suppliers.map(supplier => (
              <article key={supplier.id}>
                <div className="supplier-monogram" aria-hidden="true">{supplier.name.charAt(0).toUpperCase()}</div>
                <div>
                  <strong>{supplier.name}</strong>
                  <span>{supplier.category || 'Uncategorised supplier'}</span>
                </div>
                <span className={`supplier-register-state ${supplier.isBlacklisted ? 'blocked' : ''}`}>
                  {supplier.isBlacklisted ? 'Blocked' : 'Available'}
                </span>
                {currentUser.role === 'CEO' && (
                  <div className="supplier-row-actions">
                    <button type="button" aria-expanded={paymentDetailsId === supplier.id} onClick={() => setPaymentDetailsId(paymentDetailsId === supplier.id ? null : supplier.id)}>
                      Payment details
                    </button>
                    <button
                      type="button"
                      disabled={blacklistBusyId !== null}
                      onClick={() => void toggleBlacklist(supplier)}
                    >
                      {blacklistBusyId === supplier.id
                        ? 'Saving…'
                        : supplier.isBlacklisted ? 'Reinstate' : 'Block'}
                    </button>
                  </div>
                )}
                {paymentDetailsId === supplier.id && (
                  <SupplierPaymentDetails
                    supplierId={supplier.id}
                    onClose={() => setPaymentDetailsId(null)}
                    onSaved={saved => {
                      setPaymentDetailsId(null)
                      setError(null)
                      setMessage(`Payment details for ${saved.name} were saved.`)
                    }}
                  />
                )}
              </article>
            ))}
          </div>
        )}
      </section>}
    </div>
  )
}

function SupplierForm({ onAdded }: { onAdded: (supplier: SupplierSummary) => void }) {
  const [form, setForm] = useState({
    name: '', contactPerson: '', phoneNumber: '', email: '', kraPin: '', category: '',
  })
  const [mpesa, setMpesa] = useState<MpesaDetails>(emptyMpesaDetails)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const supplier = await suppliersApi.create({
        name: form.name.trim(),
        contactPerson: form.contactPerson.trim(),
        phoneNumber: form.phoneNumber.trim(),
        email: form.email.trim() || null,
        kraPin: form.kraPin.trim().toUpperCase() || null,
        ...mpesaPayload(mpesa),
        category: form.category,
      })
      onAdded(supplier)
      setForm({ name: '', contactPerson: '', phoneNumber: '', email: '', kraPin: '', category: '' })
      setMpesa(emptyMpesaDetails)
    } catch (requestError) {
      setError(messageFrom(requestError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="supplier-application open">
      <div className="supplier-application-toggle" role="presentation">
        <span>+</span>
        <div><strong>Add a supplier</strong></div>
        <b>Ready for quotes as soon as it is saved</b>
      </div>
      <form onSubmit={submit}>
        {error && <div className="supplier-notice error" role="alert">{error}</div>}
        <div className="supplier-form-grid">
          <label><span>Registered business name</span><input required minLength={2} maxLength={200} value={form.name} onChange={event => setForm({ ...form, name: event.currentTarget.value })}/></label>
          <label><span>Supply category</span><select required value={form.category} onChange={event => setForm({ ...form, category: event.currentTarget.value })}><option value="">Choose category</option>{supplierCategories.map(category => <option key={category}>{category}</option>)}</select></label>
          <label><span>Contact person</span><input required minLength={2} maxLength={150} value={form.contactPerson} onChange={event => setForm({ ...form, contactPerson: event.currentTarget.value })}/></label>
          <label><span>Phone number</span><input required type="tel" minLength={7} maxLength={30} value={form.phoneNumber} onChange={event => setForm({ ...form, phoneNumber: event.currentTarget.value })}/></label>
          <label><span>Email <small>Optional</small></span><input type="email" maxLength={254} value={form.email} onChange={event => setForm({ ...form, email: event.currentTarget.value })}/></label>
          <label><span>KRA PIN <small>Optional</small></span><input minLength={5} maxLength={20} value={form.kraPin} onChange={event => setForm({ ...form, kraPin: event.currentTarget.value.toUpperCase() })}/></label>
          <MpesaDetailsFields value={mpesa} onChange={setMpesa}/>
        </div>
        <div className="supplier-form-actions" style={{ justifyContent: 'flex-end' }}><button disabled={busy}>{busy ? 'Saving…' : 'Add supplier'}</button></div>
      </form>
    </section>
  )
}
