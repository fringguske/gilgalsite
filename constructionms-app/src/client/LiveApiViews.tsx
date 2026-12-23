import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { Link, useSearchParams } from 'react-router'
import {
  ApiError,
  authApi,
  dashboardApi,
  materialCatalogRequestsApi,
  materialsApi,
  projectsApi,
  requisitionsApi,
  type CurrentUser,
  type LoginChallenge,
  type DashboardResponse,
  type Material,
  type MaterialCatalogRequest,
  type ProjectSummary,
  type OpenDuplicate,
  type Requisition,
  type RequisitionStatus,
  type SupervisorDecision,
  type TechnicalCheckOutcome,
} from './api'
import { CeoOverview } from './CeoOverview'
import { OperationalOverview } from './OperationalOverview'
import { PendingVerification } from './pendingVerification'
import { RequestJourney, requestOutcome } from './RequestProgress'
import './flat-records.css'
import { FlatMeta } from './FlatRecord'
import { DecisionActions, ReviewFacts, ReviewQueue } from './ReviewQueue'
import { SimilarMaterials } from './SimilarMaterials'
import { TripsUnit, isTonneUnit } from '@/ConstructionMS.Application/Materials/Trips'
import { PaperworkLink } from './PurchasePaperworkView'
import { statusText } from './statusLabels'
import './live-api.css'
import './ceo-overview.css'

export type LiveDestination = 'access' | 'projects' | 'requisitions' | 'sourcing' | 'suppliers' | 'purchase-orders' | 'inventory' | 'finance' | 'audit'

export interface LiveLoginViewProps {
  onAuthenticated: (user: CurrentUser) => void
  onBack: () => void
  initialMode?: 'signin' | 'signup'
}

export interface LiveDashboardViewProps {
  currentUser: CurrentUser
  onNavigate?: (destination: LiveDestination) => void
}

export interface LiveRequisitionsViewProps {
  currentUser: CurrentUser
}

interface DashboardAction {
  destination: LiveDestination
  label: string
  detail: string
  count: DashboardCountKey | null
  countLabel?: string
}

type DashboardCountKey =
  | 'visibleProjectCount'
  | 'pendingRequisitionCount'
  | 'approvedRequisitionCount'
  | 'pendingAccessRequestCount'
  | 'pendingGoodsReceiptCount'
  | 'pendingMaterialIssueCount'
  | 'pendingMaterialConfirmationCount'
  | 'pendingStockCountReviewCount'
  | 'pendingInvoiceCaptureCount'
  | 'pendingInvoiceReviewCount'
  | 'pendingCeoDecisionCount'
  | 'pendingPaymentAuthorizationCount'
  | 'pendingPaymentCount'
  | 'completedPaymentCount'

interface DashboardSummaryItem {
  label: string
  value: number
  detail: string
  tone: 'projects' | 'pending' | 'approved'
}

interface NoticeProps {
  tone?: 'error' | 'success' | 'neutral'
  children: ReactNode
}

function Notice({ tone = 'neutral', children }: NoticeProps) {
  return (
    <div className={`lav-notice ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  )
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) {
    return error.message
  }

  return 'Something went wrong. Please try again.'
}

function formatDate(value: string | null): string {
  if (!value) return 'Not set'

  const date = new Date(`${value}T00:00:00`)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('en-KE', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(date)
}

function formatDateTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('en-KE', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date)
}

function formatNumber(value: number, maximumFractionDigits = 2): string {
  return new Intl.NumberFormat('en-KE', { maximumFractionDigits }).format(value)
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('')
}

function statusLabel(status: RequisitionStatus): string {
  const labels: Record<RequisitionStatus, string> = {
    AwaitingTechnicalCheck: 'Waiting for Finance Officer',
    AwaitingSupervisorDecision: 'Waiting for Finance Officer',
    ReturnedForRevision: 'Waiting for Contractor',
    Approved: 'Approved',
    Rejected: 'Rejected',
  }

  return labels[status]
}

function statusTone(status: RequisitionStatus): string {
  if (status === 'Approved') return 'success'
  if (status === 'Rejected') return 'danger'
  if (status === 'ReturnedForRevision') return 'return'
  return 'pending'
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

function dashboardActions(role: CurrentUser['role']): DashboardAction[] {
  switch (role) {
    case 'Administrator':
      return [
        { destination: 'access', label: 'Access requests', detail: 'Approve roles and project scope', count: 'pendingAccessRequestCount', countLabel: 'waiting for approval' },
      ]
    case 'CEO':
      return [
        { destination: 'projects', label: 'Projects', detail: 'Open progress and controlled budgets', count: 'visibleProjectCount', countLabel: 'projects visible' },
        { destination: 'finance', label: 'Money exceptions', detail: 'Decide only payments above the control threshold', count: 'pendingCeoDecisionCount', countLabel: 'waiting for your action' },
        { destination: 'audit', label: 'Complete chain', detail: 'Trace material and cash from source to close', count: null },
      ]
    case 'Auditor':
      return [
        { destination: 'projects', label: 'Projects', detail: 'Open progress and controlled budgets', count: 'visibleProjectCount', countLabel: 'projects visible' },
        { destination: 'audit', label: 'Complete chain', detail: 'Trace material and cash from source to close', count: null },
      ]
    case 'Contractor':
      return [
        { destination: 'requisitions', label: 'Restock requests', detail: 'Request materials to replenish the project store', count: 'pendingRequisitionCount', countLabel: 'requests in progress' },
        { destination: 'inventory', label: 'Materials with me', detail: 'Confirm, use and report wastage', count: 'pendingMaterialConfirmationCount', countLabel: 'issues to confirm' },
      ]
    case 'Engineer':
      return [
        { destination: 'projects', label: 'Project progress', detail: 'Record verified physical progress', count: 'visibleProjectCount', countLabel: 'projects visible' },
      ]
    case 'Foreman':
      return [
        { destination: 'requisitions', label: 'Material requests', detail: 'Create or revise a site request', count: 'pendingRequisitionCount', countLabel: 'requests in progress' },
        { destination: 'inventory', label: 'Materials with me', detail: 'Confirm, use and report wastage', count: 'pendingMaterialConfirmationCount', countLabel: 'issues to confirm' },
      ]
    case 'Storekeeper':
      return [
        { destination: 'purchase-orders', label: 'Expected deliveries', detail: 'See issued orders awaiting goods', count: 'pendingGoodsReceiptCount', countLabel: 'orders not fully received' },
        { destination: 'inventory', label: 'Store operations', detail: 'Receive, issue, transfer and count stock', count: 'pendingMaterialIssueCount', countLabel: 'approved issues ready' },
      ]
    case 'Finance Officer':
      return [
        { destination: 'sourcing', label: 'To order', detail: 'Order approved requests from a supplier', count: 'approvedRequisitionCount', countLabel: 'approved requests' },
        { destination: 'finance', label: 'Supplier invoices', detail: 'Record invoices once Stores receives the goods', count: 'pendingInvoiceCaptureCount', countLabel: 'ready for invoice' },
        { destination: 'finance', label: 'Invoice matching', detail: 'Match invoice, order and received goods', count: 'pendingInvoiceReviewCount', countLabel: 'waiting for review' },
        { destination: 'finance', label: 'Ready to pay', detail: 'Record payments for matched invoices', count: 'pendingPaymentCount', countLabel: 'payments waiting' },
      ]
    default:
      return []
  }
}

function dashboardSummary(role: CurrentUser['role'], dashboard: DashboardResponse): DashboardSummaryItem[] {
  const projects: DashboardSummaryItem = {
    label: 'Projects visible', value: dashboard.visibleProjectCount,
    detail: '', tone: 'projects',
  }
  switch (role) {
    case 'Administrator':
      return [{ label: 'Access requests', value: dashboard.pendingAccessRequestCount, detail: 'People waiting for account approval.', tone: 'pending' }]
    case 'CEO':
      return [projects,
        { label: 'Requests moving', value: dashboard.pendingRequisitionCount, detail: 'Still inside the controlled work chain.', tone: 'pending' },
        { label: 'Payments to approve', value: dashboard.pendingCeoDecisionCount, detail: 'Supplier invoices waiting for your approval.', tone: 'approved' }]
    case 'Auditor':
      return [projects,
        { label: 'Requests moving', value: dashboard.pendingRequisitionCount, detail: 'Still inside the controlled work chain.', tone: 'pending' },
        { label: 'Payments recorded', value: dashboard.completedPaymentCount, detail: 'Completed payments with system receipts.', tone: 'approved' }]
    case 'Contractor':
      return [projects,
        { label: 'My requests moving', value: dashboard.pendingRequisitionCount, detail: 'Not yet through the full approval chain.', tone: 'pending' },
        { label: 'Issues to confirm', value: dashboard.pendingMaterialConfirmationCount, detail: 'Store issues awaiting your receipt check.', tone: 'approved' }]
    case 'Engineer':
      return [projects]
    case 'Foreman':
      return [projects,
        { label: 'My requests moving', value: dashboard.pendingRequisitionCount, detail: 'Not yet through the full approval chain.', tone: 'pending' },
        { label: 'Issues to confirm', value: dashboard.pendingMaterialConfirmationCount, detail: 'Store issues awaiting your receipt check.', tone: 'approved' }]
    case 'Storekeeper':
      return [projects,
        { label: 'Deliveries expected', value: dashboard.pendingGoodsReceiptCount, detail: 'Issued orders not fully received.', tone: 'pending' },
        { label: 'Issues ready', value: dashboard.pendingMaterialIssueCount, detail: 'Approved requests waiting for stock issue.', tone: 'approved' }]
    case 'Finance Officer':
      return [
        projects,
        { label: 'Invoices to match', value: dashboard.pendingInvoiceReviewCount, detail: 'Waiting for the three-way check.', tone: 'pending' },
        { label: 'Ready to pay', value: dashboard.pendingPaymentCount, detail: 'Matched invoices ready for payment.', tone: 'approved' }]
    default:
      return [projects]
  }
}

function LoadingBlock({ label }: { label: string }) {
  return (
    <div className="lav-loading" role="status" aria-live="polite">
      <span className="loading-spinner" aria-hidden="true" />
      <p>{label}</p>
    </div>
  )
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="lav-empty">
      <span aria-hidden="true" />
      <h3>{title}</h3>
      <p>{detail}</p>
    </div>
  )
}

export function LiveLoginView({ onAuthenticated, onBack, initialMode = 'signin' }: LiveLoginViewProps) {
  const emailId = useId()
  const usernameId = useId()
  const passwordId = useId()
  const confirmPasswordId = useId()
  const codeId = useId()
  // A reload while the person reads the email returns them to the code step, not to the start.
  const [resumedReset] = useState(() => initialMode === 'signup' ? null : PendingVerification.read('ResetPasswordSignIn'))
  const [login, setLogin] = useState(() => initialMode === 'signin' ? PendingVerification.read('Login') : null)
  const [now, setNow] = useState(Date.now)
  const [mode, setMode] = useState<'signin' | 'signup' | 'reset'>(resumedReset ? 'reset' : initialMode)
  const [email, setEmail] = useState('')
  const [username, setUsername] = useState(resumedReset?.username ?? login?.username ?? '')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [code, setCode] = useState('')
  const [resetCodeExpiresAt, setResetCodeExpiresAt] = useState<string | null>(resumedReset?.expiresAt ?? null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  // Forgotten password: step 1 asks for the username, step 2 for the emailed code and the new password.
  const choosingNewPassword = mode === 'reset' && resetCodeExpiresAt !== null
  const resendIn = login ? Math.ceil((Date.parse(login.resendAvailableAt) - now) / 1000) : 0
  const loginExpired = login && Date.parse(login.expiresAt) <= now

  useEffect(() => {
    if (!login || loginExpired) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [login, loginExpired])

  function showLoginCode(challenge: LoginChallenge) {
    const pending = {
      flow: 'Login' as const, username: username.trim(), administratorAssisted: challenge.administratorAssisted,
      rememberBrowser: challenge.administratorAssisted ? false : login?.rememberBrowser ?? true,
      sentTo: challenge.sentTo, expiresAt: challenge.expiresAt, resendAvailableAt: challenge.resendAvailableAt,
    }
    setNow(Date.now())
    setLogin(pending)
    PendingVerification.save(pending)
    setPassword('')
    setCode('')
  }

  async function resendLoginCode() {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const challenge = await authApi.resendLoginCode()
      showLoginCode(challenge)
      setMessage(challenge.administratorAssisted ? 'New code sent to your administrator.' : 'New code sent. Use the latest email.')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  function switchMode(next: 'signin' | 'signup' | 'reset') {
    setMode(next)
    setLogin(null)
    setError(null)
    setMessage(null)
    setPassword('')
    setConfirmPassword('')
    setCode('')
    setResetCodeExpiresAt(null)
    PendingVerification.clear()
  }

  async function requestResetCode() {
    await authApi.sendPasswordResetCode({ username: username.trim() })
    const expiresAt = PendingVerification.expiresAtFromNow()
    PendingVerification.save({ flow: 'ResetPasswordSignIn', username: username.trim(), expiresAt })
    setCode('')
    setResetCodeExpiresAt(expiresAt)
  }

  useEffect(() => {
    const robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]')
    const previousRobots = robots?.content
    const previousTitle = document.title
    if (robots) robots.content = 'noindex, nofollow'
    document.title = 'Staff access | Construction Management System'
    return () => {
      if (robots && previousRobots) robots.content = previousRobots
      document.title = previousTitle
    }
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    setBusy(true)
    setError(null)
    setMessage(null)

    try {
      if (mode === 'signup') {
        if (password !== confirmPassword) {
          setError('Passwords do not match.')
          return
        }
        await authApi.register({ email: email.trim(), username: username.trim(), password, confirmPassword })
        setPassword('')
        setConfirmPassword('')
        setMode('signin')
        setMessage('Request sent. An Administrator must approve your role before you can sign in.')
      } else if (mode === 'reset' && resetCodeExpiresAt === null) {
        await requestResetCode()
      } else if (mode === 'reset') {
        if (password !== confirmPassword) {
          setError('Passwords do not match.')
          return
        }
        await authApi.resetPassword({ username: username.trim(), verificationCode: code, newPassword: password, confirmNewPassword: confirmPassword })
        switchMode('signin')
        setMessage('Password reset. Sign in with your new password.')
      } else {
        const result = login
          ? await authApi.verifyLogin({ verificationCode: code, rememberBrowser: login.rememberBrowser })
          : await authApi.login({ username: username.trim(), password })
        if ('verificationRequired' in result) {
          showLoginCode(result)
        } else {
          PendingVerification.clear()
          onAuthenticated(result)
        }
      }
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="lav-login-page">
      <section className="lav-login-brand" aria-label="Construction Management System">
        <button className="lav-login-back" type="button" onClick={onBack}>← Public home</button>
        <div className="lav-login-mark" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
        <div>
          <h1>Construction Management System</h1>
        </div>
      </section>

      <section className="lav-login-panel">
        <form className="lav-login-card" onSubmit={submit}>
          {!login && <div className="lav-login-tabs" role="tablist" aria-label="Account access">
            <button type="button" disabled={busy} className={mode === 'signin' ? 'active' : ''} onClick={() => switchMode('signin')}>Sign in</button>
            <button type="button" disabled={busy} className={mode === 'signup' ? 'active' : ''} onClick={() => switchMode('signup')}>Create account</button>
          </div>}
          <header>
            {mode !== 'signup' && <span className="lav-kicker">{mode === 'signin' ? 'Staff access' : 'Forgot password'}</span>}
            <h2>{login ? (login.administratorAssisted ? 'Contact your administrator' : 'Check your email') : mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Reset your password'}</h2>
          </header>

          {error && <Notice tone="error">{error}</Notice>}
          {message && <Notice tone="success">{message}</Notice>}
          {login && (loginExpired
            ? <Notice tone="error">Your code expired. Go back and sign in again for a new code.</Notice>
            : login.administratorAssisted
            ? <p className="lav-login-note">We couldn’t deliver the code to your email. Contact your administrator to confirm your identity and get the 6-digit code. Enter it by {PendingVerification.formatExpiry(login.expiresAt)}.</p>
            : <p className="lav-login-note">We don’t recognize this browser. Enter the 6-digit code sent to <strong>{login.sentTo}</strong> by {PendingVerification.formatExpiry(login.expiresAt)}. Check your spam folder if it hasn’t arrived.</p>
          )}
          {mode === 'signup' && (
            <p className="lav-login-note">An administrator will approve your role before you can sign in.</p>
          )}
          {mode === 'reset' && resetCodeExpiresAt === null && (
            <p className="lav-login-note">Enter your username. A code will be emailed to the address you confirmed in your account.</p>
          )}
          {choosingNewPassword && (
            <p className="lav-login-note">If <strong>@{username.trim()}</strong> has a confirmed email address, a code has been sent to it. It works until {PendingVerification.formatExpiry(resetCodeExpiresAt)}. If it is not in your inbox, check the spam folder.</p>
          )}

          {mode === 'signup' && (
            <label className="lav-field" htmlFor={emailId}>
              <span>Email address <small>· for sign-in and password codes</small></span>
              <input
                id={emailId}
                type="email"
                name="email"
                value={email}
                onChange={(event) => setEmail(event.currentTarget.value)}
                autoComplete="email"
                inputMode="email"
                placeholder="name@company.co.ke"
                required
                autoFocus
              />
            </label>
          )}

          {!login && !choosingNewPassword && <label className="lav-field" htmlFor={usernameId}>
            <span>Username</span>
            <input
              id={usernameId}
              type="text"
              name="username"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
              autoComplete="username"
              minLength={3}
              maxLength={50}
              pattern="[A-Za-z0-9][A-Za-z0-9._-]*"
              placeholder="your.username"
              required
              autoFocus={mode !== 'signup'}
            />
          </label>}

          {(choosingNewPassword || login) && (
            <label className="lav-field" htmlFor={codeId}>
              <span>Verification code</span>
              <input
                id={codeId}
                name="verification-code"
                disabled={!!loginExpired}
                value={code}
                onChange={(event) => setCode(event.currentTarget.value.replace(/\D/g, ''))}
                autoComplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                minLength={6}
                maxLength={6}
                placeholder="6-digit code"
                required
                autoFocus
              />
            </label>
          )}

          {login && !login.administratorAssisted && <label className="lav-remember-browser">
            <input type="checkbox" checked={login.rememberBrowser} disabled={busy || !!loginExpired} onChange={event => {
              const updated = { ...login, rememberBrowser: event.currentTarget.checked }
              setLogin(updated)
              PendingVerification.save(updated)
            }} />
            Remember this browser for 30 days
          </label>}

          {!login && (mode !== 'reset' || choosingNewPassword) && <label className="lav-field" htmlFor={passwordId}>
            <span>{mode === 'signup' ? 'Set password' : mode === 'reset' ? 'New password' : 'Password'}</span>
            <input
              id={passwordId}
              type="password"
              name="password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
              minLength={mode === 'signin' ? 1 : 12}
              maxLength={72}
              required
            />
          </label>}

          {(mode === 'signup' || choosingNewPassword) && (
            <label className="lav-field" htmlFor={confirmPasswordId}>
              <span>{mode === 'reset' ? 'Confirm new password' : 'Confirm password'}</span>
              <input
                id={confirmPasswordId}
                type="password"
                name="confirm-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.currentTarget.value)}
                autoComplete="new-password"
                minLength={12}
                maxLength={72}
                required
              />
            </label>
          )}

          <button className="lav-button primary wide" type="submit" disabled={busy || !!loginExpired}>
            {login ? (busy ? 'Please wait…' : 'Verify and sign in') : busy
              ? (mode === 'signin' ? 'Signing in…' : mode === 'signup' ? 'Sending request…' : choosingNewPassword ? 'Resetting…' : 'Sending code…')
              : (mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : choosingNewPassword ? 'Reset password' : 'Send code')}
          </button>

          {login && <div className="lav-login-links">
            {!loginExpired && <button type="button" disabled={busy || resendIn > 0} onClick={resendLoginCode}>
              {resendIn > 0 ? `Resend in ${resendIn}s` : 'Resend code'}
            </button>}
            <button type="button" disabled={busy} onClick={() => switchMode('signin')}>Back to sign in</button>
          </div>}
          {mode === 'signin' && !login && (
            <div className="lav-login-links">
              <button type="button" disabled={busy} onClick={() => switchMode('reset')}>Forgot password?</button>
            </div>
          )}

          {mode === 'reset' && (
            <div className="lav-login-links">
              {choosingNewPassword && <button type="button" disabled={busy} onClick={() => {
                setBusy(true)
                setError(null)
                requestResetCode()
                  .then(() => setMessage('Another code was requested.'))
                  .catch((requestError: unknown) => setError(errorMessage(requestError)))
                  .finally(() => setBusy(false))
              }}>Send another code</button>}
              <button type="button" onClick={() => switchMode('signin')}>Back to sign in</button>
            </div>
          )}

          {login && <p className="lav-login-help">On a shared device, uncheck “Remember this browser”. If you can’t access this email, contact your Administrator.</p>}
          {mode === 'signin' && !login && (
            <p className="lav-login-help">Cannot sign in? Ask the Administrator to confirm that your request is approved.</p>
          )}
        </form>
      </section>
    </main>
  )
}

export function LiveDashboardView(props: LiveDashboardViewProps) {
  if (props.currentUser.role === 'CEO') return <CeoOverview key={props.currentUser.id}/>
  if (['Administrator', 'Finance Officer', 'Foreman', 'Engineer', 'Contractor', 'Storekeeper', 'Auditor'].includes(props.currentUser.role)) {
    return <OperationalOverview key={`${props.currentUser.id}-${props.currentUser.role}`} currentUser={props.currentUser}/>
  }
  return <RoleDashboardView {...props}/>
}

function RoleDashboardView({ currentUser, onNavigate }: LiveDashboardViewProps) {
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    dashboardApi
      .get(controller.signal)
      .then((result) => {
        setDashboard(result)
        setError(null)
      })
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) {
          setError(errorMessage(requestError))
        }
      })

    return () => controller.abort()
  }, [currentUser.id, currentUser.role, refreshKey])

  const assignedNames = currentUser.projects.map((project) => project.name).join(', ')
  const actions = dashboardActions(currentUser.role)
  const summaryItems = dashboard ? dashboardSummary(currentUser.role, dashboard) : []

  return (
    <div className="lav-view ceo-readable">
      <header className="lav-page-head">
        <div>
          <span className="lav-kicker">{currentUser.role} workspace</span>
          <h1>Good day, {currentUser.fullName.split(' ')[0]}</h1>
          {currentUser.role !== 'CEO' && currentUser.role !== 'Auditor' && (
            <p>{assignedNames || 'No projects assigned'}</p>
          )}
        </div>
        <div className="lav-identity-card" aria-label="Signed-in user">
          <span>{initials(currentUser.fullName)}</span>
          <div>
            <strong>{currentUser.fullName}</strong>
            <small>{currentUser.role}</small>
          </div>
        </div>
      </header>

      {error && (
        <Notice tone="error">
          {error}{' '}
          <button type="button" onClick={() => setRefreshKey((value) => value + 1)}>
            Try again
          </button>
        </Notice>
      )}

      {!dashboard && !error ? (
        <LoadingBlock label="Loading your workspace…" />
      ) : (
        dashboard && (
          <>
            <section className="lav-summary-grid" aria-label="Workspace summary">
              {summaryItems.map((item) => (
                <article className={`lav-summary-card ${item.tone}`} key={item.label}>
                  <span>{item.label}</span>
                  <strong>{item.value}</strong>
                  {item.detail && <small>{item.detail}</small>}
                </article>
              ))}
            </section>

            <section className="lav-home-grid">
              <article className="lav-panel lav-home-focus">
                <header className="lav-panel-head">
                  <div>
                    <span className="lav-kicker">Start here</span>
                    <h2>Your work</h2>
                  </div>
                </header>
                <div className="lav-home-actions">
                  {actions.length > 0 ? actions.map(action => {
                    const count = action.count ? dashboard[action.count] : null
                    return <button key={`${action.destination}-${action.label}`} type="button" onClick={() => onNavigate?.(action.destination)}>
                      <span>{action.label}</span>
                      <strong>{action.detail}</strong>
                      {count !== null && <small>{count} {action.countLabel}</small>}
                    </button>
                  }) : <div className="lav-home-boundary">
                    <strong>No action is assigned to this role</strong>
                    <small>The Administrator can confirm the account role and project scope.</small>
                  </div>}
                </div>
              </article>

              <aside className="lav-panel lav-scope-card">
                <header className="lav-panel-head">
                  <div>
                    <span className="lav-kicker">Access scope</span>
                    <h2>Projects on this account</h2>
                  </div>
                </header>
                <ul>
                  {currentUser.projects.length ? (
                    currentUser.projects.map((project) => (
                      <li key={project.id}>
                        <span aria-hidden="true">{project.name.slice(0, 2).toUpperCase()}</span>
                        <strong>{project.name}</strong>
                      </li>
                    ))
                  ) : (
                    <li className="lav-scope-empty">
                      {currentUser.role === 'CEO' || currentUser.role === 'Auditor'
                        ? 'Portfolio access is applied automatically.'
                        : 'Ask the Administrator to assign a project.'}
                    </li>
                  )}
                </ul>
              </aside>
            </section>
          </>
        )
      )}
    </div>
  )
}

export function LiveRequisitionsView({ currentUser }: LiveRequisitionsViewProps) {
  const [searchParams, setSearchParams] = useSearchParams()
  const requestId = Number(searchParams.get('requestId')) || null
  const [requisitions, setRequisitions] = useState<Requisition[]>([])
  const [materials, setMaterials] = useState<Material[]>([])
  const [catalogRequests, setCatalogRequests] = useState<MaterialCatalogRequest[]>([])
  const [projectSummaries, setProjectSummaries] = useState<Record<number, ProjectSummary>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [projectFilter, setProjectFilter] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)

    async function load() {
      const requestItems = requestId === null
        ? await everyPage<Requisition>(page => requisitionsApi.list({ page, pageSize: 100 }, controller.signal))
        : [await requisitionsApi.get(requestId, controller.signal)]
      if (controller.signal.aborted) return
      setRequisitions(requestItems)

      if (currentUser.role !== 'Foreman' && currentUser.role !== 'Contractor') {
        setMaterials([])
        setCatalogRequests([])
        setProjectSummaries({})
        setError(null)
        return
      }

      const [materialResult, summaryResult, catalogRequestResult] = await Promise.allSettled([
        everyPage<Material>(page => materialsApi.list({ page, pageSize: 100 }, controller.signal)),
        Promise.all(currentUser.projects.map(project => projectsApi.getSummary(project.id, controller.signal))),
        everyPage<MaterialCatalogRequest>(page => materialCatalogRequestsApi.list({ page, pageSize: 100 }, controller.signal)),
      ])
      if (controller.signal.aborted) return

      setMaterials(materialResult.status === 'fulfilled' ? materialResult.value : [])
      setCatalogRequests(catalogRequestResult.status === 'fulfilled' ? catalogRequestResult.value : [])
      const summaries = summaryResult.status === 'fulfilled' ? summaryResult.value : []
      setProjectSummaries(Object.fromEntries(summaries.map(summary => [summary.project.id, summary])))
      setError(materialResult.status === 'rejected' || summaryResult.status === 'rejected' || catalogRequestResult.status === 'rejected'
        ? 'New-request setup is temporarily unavailable. Existing requests are still shown.'
        : null)
    }

    void load()
      .catch((requestError: unknown) => {
        if (!(requestError instanceof DOMException && requestError.name === 'AbortError')) {
          setError(errorMessage(requestError))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [currentUser.projects, currentUser.role, refreshKey, requestId])

  const requester = currentUser.role === 'Foreman' || currentUser.role === 'Contractor'
  const needsCurrentRole = (requisition: Requisition) => {
    if (requester) return requisition.status === 'ReturnedForRevision'
    if (currentUser.role === 'Engineer') return false
    // The Finance Officer approves requests for their buildings; the CEO can decide them too.
    if (currentUser.role === 'CEO' || currentUser.role === 'Finance Officer') {
      return (requisition.status === 'AwaitingSupervisorDecision' || requisition.status === 'AwaitingTechnicalCheck')
        && requisition.requestedByUserId !== currentUser.id
    }
    return false
  }
  // The store acts on requests from its own pages; here it only follows them.
  const trackingOnly = currentUser.role === 'Storekeeper'
  // The Finance Officer (and the CEO) decide requests from a review queue, one at a time.
  const reviewer = currentUser.role === 'CEO' || currentUser.role === 'Finance Officer'
  const hasSimpleQueue = ['Foreman', 'Contractor', 'Engineer', 'CEO', 'Finance Officer'].includes(currentUser.role) || trackingOnly
  const requestedQueue = searchParams.get('view')
  const queueView = (requestedQueue === 'action' && !trackingOnly) || requestedQueue === 'moving' || requestedQueue === 'finished'
    ? requestedQueue
    : requester || trackingOnly ? 'moving' : 'action'
  // A request that repeats an earlier one still in progress (same building, material, quantity, unit and kind):
  // marked for whoever reviews it, so the same thing is not approved twice.
  const repeatsOf = useMemo(() => {
    const groups = new Map<string, Requisition[]>()
    for (const item of requisitions) {
      if (item.progress.state !== 'InProgress') continue
      const key = `${item.projectId}|${item.materialId}|${item.requestType}|${item.quantity}|${item.quantityUnit ?? ''}`
      groups.set(key, [...(groups.get(key) ?? []), item])
    }
    const found = new Map<number, Requisition[]>()
    for (const group of groups.values()) {
      if (group.length < 2) continue
      const ordered = [...group].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id - right.id)
      ordered.forEach((item, index) => { if (index > 0) found.set(item.id, ordered.slice(0, index)) })
    }
    return found
  }, [requisitions])
  const filteredRequisitions = requisitions.filter(requisition => {
    if (requestId !== null) return requisition.id === requestId
    if (projectFilter && requisition.projectId !== Number(projectFilter)) return false
    if (!hasSimpleQueue) return true
    if (queueView === 'action') return needsCurrentRole(requisition)
    // Approval is not the end: a request is finished once delivered and accounted for, or rejected.
    const finished = requisition.progress.state !== 'InProgress'
    return queueView === 'finished' ? finished : !finished
  })
  const reviewProjects = [...new Map(requisitions.map(item => [item.projectId, item.projectName])).entries()]
    .sort((left, right) => left[1].localeCompare(right[1]))
  const queueCount = requisitions.filter(needsCurrentRole).length
  const pageTitle = requester
    ? 'Material requests'
    : trackingOnly
      ? 'Track material requests'
      : currentUser.role === 'Engineer'
        ? 'Material checks'
        : currentUser.role === 'CEO' || currentUser.role === 'Finance Officer'
          ? 'Material approvals'
          : 'Requisitions'

  function upsertRequisition(next: Requisition) {
    setRequisitions((current) => {
      const found = current.some((item) => item.id === next.id)
      return found
        ? current.map((item) => (item.id === next.id ? next : item))
        : [next, ...current]
    })
  }

  return (
    <div className="lav-view ceo-readable">
      <header className="lav-page-head">
        <div>
          <h1>{pageTitle}</h1>
        </div>
        {['Foreman', 'Contractor', 'Engineer', 'CEO', 'Finance Officer'].includes(currentUser.role) && (
          <span className={`lav-count-chip ${queueCount > 0 ? 'attention' : ''}`}>
            {queueCount} for your action
          </span>
        )}
      </header>
      {requestId !== null && <button type="button" className="ops-text-action" onClick={() => setSearchParams({}, { replace: true })}>Show all material requests</button>}

      {error && (
        <Notice tone="error">
          {error}{' '}
          <button
            type="button"
            onClick={() => {
              setLoading(true)
              setRefreshKey((value) => value + 1)
            }}
          >
            Try again
          </button>
        </Notice>
      )}

      {loading ? (
        <LoadingBlock label="Loading material requests…" />
      ) : (
        <>
          {requester && (
            <CreateRequisitionForm
              restock={currentUser.role === 'Contractor'}
              projects={Object.values(projectSummaries)}
              materials={materials}
              openInitially={searchParams.get('new') === '1'}
              onCreated={upsertRequisition}
              onMaterialAdded={material => setMaterials(current => [...current, material])}
              onCatalogSubmitted={(request) => setCatalogRequests((current) => [request, ...current])}
            />
          )}

          {requester && catalogRequests.length > 0 && (
            <details className="lav-catalog-request-status">
              <summary>
                <span>Material catalog requests</span>
                <b>{catalogRequests.filter((request) => request.status === 'Pending').length} waiting</b>
              </summary>
              <div>
                {catalogRequests.map((request) => (
                  <article key={request.id}>
                    <span><strong>{request.name}</strong><small>{request.unit} · {request.projectName}</small></span>
                    <b className={`status-${request.status.toLowerCase()}`}>{statusText('MaterialCatalogRequest', request.status)}</b>
                    {request.reviewNotes && <small>{request.reviewNotes}</small>}
                  </article>
                ))}
              </div>
            </details>
          )}

          {hasSimpleQueue && <nav className="requisition-section-nav" aria-label="Material request sections">
            {!trackingOnly && <button type="button" className={queueView === 'action' ? 'active' : ''} aria-current={queueView === 'action' ? 'page' : undefined} onClick={() => setSearchParams({ view: 'action' }, { replace: true })}>Needs action ({queueCount})</button>}
            <button type="button" className={queueView === 'moving' ? 'active' : ''} aria-current={queueView === 'moving' ? 'page' : undefined} onClick={() => setSearchParams({ view: 'moving' }, { replace: true })}>In progress</button>
            <button type="button" className={queueView === 'finished' ? 'active' : ''} aria-current={queueView === 'finished' ? 'page' : undefined} onClick={() => setSearchParams({ view: 'finished' }, { replace: true })}>Finished</button>
          </nav>}

          {reviewer && queueView === 'action' && requestId === null ? (
            <ReviewQueue
              title="Needs action"
              noun="request"
              items={filteredRequisitions}
              getId={(requisition) => requisition.id}
              toolbar={<label>
                  <span className="lav-visually-hidden">Filter by project</span>
                  <select value={projectFilter} onChange={(event) => setProjectFilter(event.currentTarget.value)}>
                    <option value="">All projects</option>
                    {reviewProjects.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </label>}
              columns={[
                { key: 'material', label: 'Material', primary: true, render: (requisition) => repeatsOf.has(requisition.id)
                  ? <>{requisition.materialName} <span className="lav-repeat-tag">Repeat</span></>
                  : requisition.materialName },
                { key: 'project', label: 'Project', render: (requisition) => requisition.projectName },
                { key: 'quantity', label: 'Quantity', render: (requisition) => `${formatNumber(requisition.quantity)} ${requisition.materialUnit}` },
                { key: 'needed', label: 'Needed by', render: (requisition) => formatDate(requisition.neededByDate) },
              ]}
              renderDetail={(requisition, controls) => (
                <RequisitionReview
                  requisition={requisition}
                  repeats={repeatsOf.get(requisition.id) ?? []}
                  canSeeHistory={currentUser.role === 'CEO' || currentUser.role === 'Auditor'}
                  onRefresh={() => setRefreshKey((value) => value + 1)}
                  onDecided={(updated, message) => { controls.decided(message); upsertRequisition(updated) }}
                />
              )}
            />
          ) : (
          <section className="lav-panel lav-request-panel flat-list-panel">
              <header className="lav-panel-head lav-request-toolbar">
                <div>
                  <h2>{currentUser.role === 'CEO' || currentUser.role === 'Auditor'
                    ? 'Material request records'
                    : queueView === 'action' ? 'Needs action' : queueView === 'finished' ? 'Finished requests' : 'Requests in progress'}</h2>
                </div>
                <div className="lav-filter-row">
                  <label>
                    <span className="lav-visually-hidden">Filter by project</span>
                    <select
                      value={projectFilter}
                      onChange={(event) => setProjectFilter(event.currentTarget.value)}
                    >
                      <option value="">All projects</option>
                      {reviewProjects.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                    </select>
                  </label>
                </div>
              </header>

              <div className="flat-record-list">
                {filteredRequisitions.length ? (
                  filteredRequisitions.map((requisition) => (
                    <RequisitionCard
                      key={requisition.id}
                      requisition={requisition}
                      repeats={repeatsOf.get(requisition.id) ?? []}
                      currentUser={currentUser}
                      projectSummary={projectSummaries[requisition.projectId] ?? null}
                      onChanged={upsertRequisition}
                    />
                  ))
                ) : (
                  <EmptyState
                    title="No requests match"
                    detail={
                      requisitions.length
                        ? 'Choose another project.'
                        : 'There are no material requests visible to this account.'
                    }
                  />
                )}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}

interface CreateRequisitionFormProps {
  restock: boolean
  projects: ProjectSummary[]
  materials: Material[]
  openInitially?: boolean
  onCreated: (requisition: Requisition) => void
  onMaterialAdded: (material: Material) => void
  onCatalogSubmitted: (request: MaterialCatalogRequest) => void
}

const missingMaterialValue = '__material_not_listed__'
const otherMaterialUnitValue = '__other_unit__'
const commonMaterialUnits = [
  'bags',
  'boxes',
  'cubic metres',
  'kilograms',
  'lengths',
  'litres',
  'metres',
  'packets',
  'pieces',
  'rolls',
  'sets',
  'sheets',
  'square metres',
  'tonnes',
  'units',
]

function CreateRequisitionForm({ restock, projects, materials, openInitially = false, onCreated, onMaterialAdded, onCatalogSubmitted }: CreateRequisitionFormProps) {
  const [open, setOpen] = useState(openInitially)
  const [projectId, setProjectId] = useState('')
  const [materialId, setMaterialId] = useState('')
  const [costCodeId, setCostCodeId] = useState('')
  const [quantity, setQuantity] = useState('')
  // Materials in tonnes (ballast, blocks, sand) may be asked for in lorry trips instead.
  const [inTrips, setInTrips] = useState(false)
  const [neededByDate, setNeededByDate] = useState('')
  const [purpose, setPurpose] = useState('')
  const [notes, setNotes] = useState('')
  const [proposedMaterial, setProposedMaterial] = useState({
    name: '',
    category: '',
    unit: '',
    customUnit: '',
  })
  const requestSubmitLock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ tone: 'error' | 'success'; text: string } | null>(null)
  // Earlier requests for the same thing still in progress, found when Send was pressed; sending again needs a yes.
  const [repeat, setRepeat] = useState<{ key: string; items: OpenDuplicate[] } | null>(null)
  const hasMaterials = materials.length > 0
  const materialNotListed = materialId === missingMaterialValue

  const selectedProject = projects.find((project) => project.project.id === Number(projectId))
  const selectedMaterial = materials.find((material) => material.id === Number(materialId))
  const tripsAllowed = restock && isTonneUnit(selectedMaterial?.unit)
  const askingTrips = tripsAllowed && inTrips
  const costCodes = selectedProject?.costCodes.filter((code) => code.isActive) ?? []
  // A Contractor's restock request starts on the building's General construction budget area; another can be chosen.
  const defaultCostCode = restock
    ? costCodes.find((code) => code.code.toUpperCase() === 'GENERAL' || code.name.trim().toLowerCase() === 'general construction')
    : undefined
  const chosenCostCodeId = costCodeId || (defaultCostCode ? String(defaultCostCode.id) : '')
  const repeatKey = `${projectId}|${materialId}|${quantity}|${askingTrips ? 'trips' : ''}`
  const repeatShown = repeat !== null && repeat.key === repeatKey ? repeat.items : []
  const materialGroups = useMemo(() => {
    const grouped = new Map<string, Material[]>()
    materials.forEach((material) => {
      const category = material.category?.trim() || 'Other building materials'
      grouped.set(category, [...(grouped.get(category) ?? []), material])
    })
    return [...grouped.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([category, items]) => ({
        category,
        items: items.sort((left, right) => left.name.localeCompare(right.name)),
      }))
  }, [materials])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void send(false)
  }

  async function send(sendRepeat: boolean) {
    if (requestSubmitLock.current) return

    requestSubmitLock.current = true
    setBusy(true)
    setMessage(null)
    try {
      if (materialNotListed) {
        const proposedUnit = proposedMaterial.unit === otherMaterialUnitValue
          ? proposedMaterial.customUnit.trim()
          : proposedMaterial.unit
        if (proposedMaterial.name.trim().length < 2) {
          throw new Error('Enter the material name.')
        }
        if (!proposedUnit) {
          throw new Error('Choose or enter the material unit.')
        }
        const product = {
          projectId: Number(projectId),
          name: proposedMaterial.name.trim(),
          category: proposedMaterial.category.trim() || null,
          unit: proposedUnit,
        }
        if (restock) {
          const material = await materialCatalogRequestsApi.addForRequisition(product)
          onMaterialAdded(material)
          setMaterialId(String(material.id))
          setProposedMaterial({ name: '', category: '', unit: '', customUnit: '' })
          setMessage({ tone: 'success', text: `${material.name} added and selected. Complete the restock request below.` })
          return
        }
        onCatalogSubmitted(await materialCatalogRequestsApi.submit(product))
        setMaterialId('')
        setCostCodeId('')
        setQuantity('')
        setNeededByDate('')
        setPurpose('')
        setNotes('')
        setProposedMaterial({ name: '', category: '', unit: '', customUnit: '' })
        setMessage({ tone: 'success', text: 'Material sent to the Administrator to add to the catalogue.' })
        return
      }

      // The same thing asked for while an earlier request is still in progress: say so, and send only on a yes.
      if (!sendRepeat) {
        const earlier = await requisitionsApi.openDuplicates({
          projectId: Number(projectId), materialId: Number(materialId), quantity: Number(quantity),
          quantityUnit: askingTrips ? TripsUnit : null,
        }).catch(() => [] as OpenDuplicate[])
        if (earlier.length > 0) {
          setRepeat({ key: repeatKey, items: earlier })
          return
        }
      }
      setRepeat(null)

      const created = await requisitionsApi.create({
        projectId: Number(projectId),
        materialId: Number(materialId),
        costCodeId: Number(chosenCostCodeId),
        quantity: Number(quantity),
        quantityUnit: askingTrips ? TripsUnit : null,
        neededByDate,
        purpose: purpose.trim() || null,
        notes: notes.trim() || null,
      })
      onCreated(created)
      setInTrips(false)
      setMaterialId('')
      setCostCodeId('')
      setQuantity('')
      setNeededByDate('')
      setPurpose('')
      setNotes('')
      setMessage({ tone: 'success', text: restock ? 'Restock request submitted for approval.' : 'Request submitted.' })
    } catch (requestError) {
      setMessage({ tone: 'error', text: errorMessage(requestError) })
    } finally {
      requestSubmitLock.current = false
      setBusy(false)
    }
  }

  return (
    <section className={`lav-create-request ${open ? 'open' : ''}`}>
      <button
        className="lav-create-toggle"
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span aria-hidden="true">+</span>
        <span>
          <strong>{restock ? 'New restock request' : 'New material request'}</strong>
          <small>{restock ? 'Request materials that need to be replenished in the project store.' : 'State what the site needs and when it is needed.'}</small>
        </span>
        <b>{open ? 'Close' : 'Open form'}</b>
      </button>

      {open && (
        <form onSubmit={submit}>
          {message && <Notice tone={message.tone}>{message.text}</Notice>}
          <div className="lav-form-grid request-form">
            <label className="lav-field compact">
              <span>Project</span>
              <select
                value={projectId}
                onChange={(event) => {
                  setProjectId(event.currentTarget.value)
                  setCostCodeId('')
                }}
                required
              >
                <option value="">Choose project</option>
                {projects.map((project) => (
                  <option key={project.project.id} value={project.project.id}>
                    {project.project.name}
                  </option>
                ))}
              </select>
            </label>
            {!materialNotListed && <label className="lav-field compact">
              <span>Budget area</span>
              <select
                value={chosenCostCodeId}
                onChange={(event) => setCostCodeId(event.currentTarget.value)}
                disabled={!projectId || costCodes.length === 0}
                required
              >
                <option value="">
                  {!projectId
                    ? 'Choose project first'
                    : costCodes.length
                      ? 'Choose budget area'
                      : 'No cost areas available'}
                </option>
                {costCodes.map((code) => (
                  <option key={code.id} value={code.id}>
                    {code.code}: {code.name}
                  </option>
                ))}
              </select>
            </label>}
            <label className="lav-field compact">
              <span>Material</span>
              <select
                value={materialId}
                onChange={(event) => {
                  const nextMaterialId = event.currentTarget.value
                  setMaterialId(nextMaterialId)
                  if (nextMaterialId === missingMaterialValue && restock) return
                  if (nextMaterialId === missingMaterialValue) setCostCodeId('')
                  setQuantity('')
                  setNeededByDate('')
                  setNotes('')
                }}
                required
              >
                <option value="">
                  {hasMaterials ? 'Choose material' : 'No materials available'}
                </option>
                {restock && <option value={missingMaterialValue}>+ Add new material to catalogue</option>}
                {materialGroups.map((group) => (
                  <optgroup label={group.category} key={group.category}>
                    {group.items.map((material) => (
                      <option key={material.id} value={material.id}>
                        {material.name} ({material.unit})
                      </option>
                    ))}
                  </optgroup>
                ))}
                {!restock && <option value={missingMaterialValue}>Material not listed</option>}
              </select>
            </label>
            {materialNotListed ? (
              <>
                <label className="lav-field compact">
                  <span>Material name</span>
                  <input
                    value={proposedMaterial.name}
                    onChange={(event) => setProposedMaterial({ ...proposedMaterial, name: event.currentTarget.value })}
                    minLength={2}
                    maxLength={150}
                    required
                  />
                </label>
                <SimilarMaterials
                  name={proposedMaterial.name}
                  unit={proposedMaterial.unit === otherMaterialUnitValue ? proposedMaterial.customUnit : proposedMaterial.unit}
                  materials={materials}
                  onUse={(material) => {
                    // Request the catalogue item instead of proposing a second copy of it.
                    setMaterialId(String(material.id))
                    setProposedMaterial({ name: '', category: '', unit: '', customUnit: '' })
                    setMessage({ tone: 'success', text: `${material.name} is selected. Fill in the quantity and send the request.` })
                  }}
                />
                <label className="lav-field compact">
                  <span>Category <small>Optional</small></span>
                  <input
                    value={proposedMaterial.category}
                    onChange={(event) => setProposedMaterial({ ...proposedMaterial, category: event.currentTarget.value })}
                    maxLength={100}
                  />
                </label>
                <label className="lav-field compact">
                  <span>Unit of measure</span>
                  <select
                    value={proposedMaterial.unit}
                    onChange={(event) => setProposedMaterial({ ...proposedMaterial, unit: event.currentTarget.value, customUnit: '' })}
                    required
                  >
                    <option value="">Choose unit</option>
                    {commonMaterialUnits.map((unit) => <option value={unit} key={unit}>{unit}</option>)}
                    <option value={otherMaterialUnitValue}>Other unit</option>
                  </select>
                </label>
                {proposedMaterial.unit === otherMaterialUnitValue && (
                  <label className="lav-field compact">
                    <span>Other unit</span>
                    <input
                      value={proposedMaterial.customUnit}
                      onChange={(event) => setProposedMaterial({ ...proposedMaterial, customUnit: event.currentTarget.value })}
                      maxLength={30}
                      required
                    />
                  </label>
                )}
              </>
            ) : <>
            <label className="lav-field compact">
              <span>{askingTrips ? 'How many trips' : 'Quantity'}</span>
              <input
                type="number"
                min={askingTrips ? '1' : '0.001'}
                step={askingTrips ? '1' : '0.001'}
                inputMode={askingTrips ? 'numeric' : 'decimal'}
                value={quantity}
                onChange={(event) => setQuantity(event.currentTarget.value)}
                required
              />
            </label>
            <label className="lav-field compact">
              <span>Unit of measure</span>
              {tripsAllowed
                ? <select value={askingTrips ? 'trips' : 'tonnes'} onChange={(event) => setInTrips(event.currentTarget.value === 'trips')} aria-label="Ask in tonnes or lorry trips">
                  <option value="tonnes">{selectedMaterial!.unit}</option>
                  <option value="trips">trips (lorry loads)</option>
                </select>
                : <select value={selectedMaterial?.unit ?? ''} disabled aria-label="Unit fixed by selected material">
                  <option value="">Choose material first</option>
                  {selectedMaterial && <option value={selectedMaterial.unit}>{selectedMaterial.unit}</option>}
                </select>}
              {askingTrips && <small className="lav-field-hint">The exact tonnes come from the delivery notes and the invoice.</small>}
            </label>
            <label className="lav-field compact">
              <span>Needed by</span>
              <input
                type="date"
                value={neededByDate}
                onChange={(event) => setNeededByDate(event.currentTarget.value)}
                required
              />
            </label>
            </>}
            {materialNotListed && restock && (
              <p className="lav-field compact span-two">This material will be saved to the shared catalogue and selected for this request immediately.</p>
            )}
            {!materialNotListed && <label className="lav-field compact span-two">
              <span>{restock ? 'Restock reason (optional)' : 'Work area or purpose (optional)'}</span>
              <input
                value={purpose}
                onChange={(event) => setPurpose(event.currentTarget.value)}
                maxLength={500}
                placeholder={restock ? 'Example: Low stock for upcoming works' : 'Example: Ground-floor columns'}
              />
            </label>}
            {!materialNotListed && <label className="lav-field compact span-three">
              <span>Notes <small>Optional</small></span>
              <textarea
                value={notes}
                onChange={(event) => setNotes(event.currentTarget.value)}
                maxLength={1000}
                rows={2}
                placeholder="Add a short site detail."
              />
            </label>}
          </div>
          {!materialNotListed && repeatShown.length > 0 && <div className="lav-repeat-warning" role="alert">
            <p><strong>This was already asked for.</strong> {repeatShown.length === 1 ? 'An earlier request for the same thing is' : 'Earlier requests for the same thing are'} still in progress:</p>
            <ul>{repeatShown.map(item => <li key={item.id}>
              {item.reference} · {formatNumber(item.quantity)} {item.unit} of {item.materialName}
              {item.requestedByName ? ` · asked by ${item.requestedByName}` : ''} on {formatDateTime(item.requestedAt)}
            </li>)}</ul>
            <p>Send another one only if the site really needs it twice. The Finance Officer and the CEO will see that it repeats an open request.</p>
            <div className="lav-repeat-actions">
              <button type="button" className="lav-button secondary" disabled={busy} onClick={() => setRepeat(null)}>Don't send</button>
              <button type="button" className="lav-button primary" disabled={busy} onClick={() => void send(true)}>Send anyway</button>
            </div>
          </div>}
          {repeatShown.length === 0 && <div className="lav-form-actions">
            <span />
            <button className="lav-button primary" type="submit" disabled={busy}>
              {busy ? 'Sending…' : materialNotListed ? (restock ? 'Add to catalogue and continue' : 'Send for review') : 'Send request'}
            </button>
          </div>}
        </form>
      )}
    </section>
  )
}

interface RequisitionCardProps {
  requisition: Requisition
  /** Earlier requests for the same thing still in progress. */
  repeats?: Requisition[]
  currentUser: CurrentUser
  projectSummary: ProjectSummary | null
  onChanged: (requisition: Requisition) => void
}

function RequisitionCard({
  requisition,
  repeats = [],
  currentUser,
  projectSummary,
  onChanged,
}: RequisitionCardProps) {
  const canRevise =
    (currentUser.role === 'Foreman' || currentUser.role === 'Contractor') &&
    requisition.status === 'ReturnedForRevision' &&
    requisition.requestedByUserId === currentUser.id
  const canCheck = false
  const canDecide =
    ((currentUser.role === 'CEO' || currentUser.role === 'Finance Officer')
      && requisition.requestedByUserId !== currentUser.id
      && (requisition.status === 'AwaitingSupervisorDecision' || requisition.status === 'AwaitingTechnicalCheck'))
  const canSeeHistory = currentUser.role === 'CEO' || currentUser.role === 'Auditor'

  const awaitingDecision = requisition.status === 'AwaitingSupervisorDecision' || requisition.status === 'AwaitingTechnicalCheck'
  const finished = requisition.progress.state === 'Completed'
  const outcome = requestOutcome(requisition.progress, awaitingDecision)
  const tone = finished ? 'complete' : statusTone(requisition.status)
  const requestFor = requisition.requestType === 'StockReplenishment' ? 'Store stock' : 'Site use'

  return (
    <article className="flat-record">
      <div className="flat-record-head">
        <h3>{requisition.materialName}</h3>
        <span className={`flat-status ${tone}`}>{finished ? 'Finished' : statusLabel(requisition.status)}</span>
      </div>
      <FlatMeta items={[
        requisition.projectName,
        `${formatNumber(requisition.quantity)} ${requisition.materialUnit}`,
        requestFor,
        `Needed ${formatDate(requisition.neededByDate)}`,
      ]}/>
      {repeats.length > 0 && <RepeatNote repeats={repeats}/>}
      <p className={`flat-record-outcome ${requisition.progress.state === 'Stopped' ? 'danger' : ''}`}>
        {outcome.text}
        {outcome.reason && <q>{outcome.reason}</q>}
      </p>

      {canRevise && (
        <ForemanRevisionForm
          requisition={requisition}
          projectSummary={projectSummary}
          onChanged={onChanged}
        />
      )}
      {canCheck && <EngineerCheckForm requisition={requisition} onChanged={onChanged} />}
      {canDecide && (
        <div className="flat-record-actions">
          <Link className="lav-button primary" to={`/requisitions?view=action&review=${requisition.id}`}>Review</Link>
        </div>
      )}

      <details className="flat-record-details">
        <summary>View details</summary>
        <div className="flat-detail-body">
          <dl className="flat-facts">
            <div><dt>Budget area</dt><dd>{requisition.costCode} · {requisition.costCodeName}</dd></div>
            <div><dt>Purpose</dt><dd>{requisition.purpose}</dd></div>
            <div><dt>Request for</dt><dd>{requestFor} ({requisition.requestType === 'StockReplenishment' ? 'store replenishment' : 'site material request'})</dd></div>
          </dl>
          {requisition.latestTechnicalCheck?.comments && (
            <p className="flat-note"><b>Engineer note:</b> {requisition.latestTechnicalCheck.comments}</p>
          )}
          <div><RequestJourney progress={requisition.progress} /></div>
          <PaperworkLink requisitionId={requisition.id}/>
          {canSeeHistory && <RequisitionHistory requisition={requisition} />}
        </div>
      </details>
    </article>
  )
}

interface WorkflowFormProps {
  requisition: Requisition
  onChanged: (requisition: Requisition) => void
}

interface ForemanRevisionFormProps extends WorkflowFormProps {
  projectSummary: ProjectSummary | null
}

function ForemanRevisionForm({
  requisition,
  projectSummary,
  onChanged,
}: ForemanRevisionFormProps) {
  const [open, setOpen] = useState(false)
  const [costCodeId, setCostCodeId] = useState(String(requisition.costCodeId))
  const [quantity, setQuantity] = useState(String(requisition.quantity))
  const [neededByDate, setNeededByDate] = useState(requisition.neededByDate)
  const [purpose, setPurpose] = useState(requisition.purpose)
  const [notes, setNotes] = useState(requisition.notes ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const costCodes = projectSummary?.costCodes.filter((code) => code.isActive) ?? []

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    setBusy(true)
    setError(null)
    try {
      const updated = await requisitionsApi.update(requisition.id, {
        costCodeId: Number(costCodeId),
        quantity: Number(quantity),
        quantityUnit: requisition.quantityUnit,
        neededByDate,
        purpose: purpose.trim() || null,
        notes: notes.trim() || null,
        expectedRevision: requisition.workflowRevision,
      })
      onChanged(updated)
      setOpen(false)
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <div className="lav-card-action-row">
        <span>Change the request using the engineer or supervisor note.</span>
        <button className="lav-button primary" type="button" onClick={() => setOpen(true)}>
          Revise request
        </button>
      </div>
    )
  }

  return (
    <form className="lav-workflow-form" onSubmit={submit}>
      <header>
        <div>
          <span className="lav-kicker">Contractor action</span>
          <h3>Revise and resubmit</h3>
        </div>
        <button className="lav-text-button" type="button" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="lav-form-grid request-form">
        <label className="lav-field compact">
          <span>Budget area</span>
          <select
            value={costCodeId}
            onChange={(event) => setCostCodeId(event.currentTarget.value)}
            required
          >
            {costCodes.length === 0 && (
              <option value={requisition.costCodeId}>
                {requisition.costCode}: {requisition.costCodeName}
              </option>
            )}
            {costCodes.map((code) => (
              <option key={code.id} value={code.id}>
                {code.code}: {code.name}
              </option>
            ))}
          </select>
        </label>
        <label className="lav-field compact">
          <span>Quantity ({requisition.materialUnit})</span>
          <input
            type="number"
            min={requisition.quantityUnit ? '1' : '0.001'}
            step={requisition.quantityUnit ? '1' : '0.001'}
            value={quantity}
            onChange={(event) => setQuantity(event.currentTarget.value)}
            required
          />
        </label>
        <label className="lav-field compact">
          <span>Needed by</span>
          <input
            type="date"
            value={neededByDate}
            onChange={(event) => setNeededByDate(event.currentTarget.value)}
            required
          />
        </label>
        <label className="lav-field compact span-two">
          <span>Work area or purpose (optional)</span>
          <input
            value={purpose}
            onChange={(event) => setPurpose(event.currentTarget.value)}
            maxLength={500}
          />
        </label>
        <label className="lav-field compact span-three">
          <span>Notes <small>Optional</small></span>
          <textarea
            value={notes}
            onChange={(event) => setNotes(event.currentTarget.value)}
            maxLength={1000}
            rows={2}
          />
        </label>
      </div>
      <div className="lav-form-actions">
        <span>Next: Engineer review.</span>
        <button className="lav-button primary" type="submit" disabled={busy}>
          {busy ? 'Resubmitting…' : 'Resubmit revision'}
        </button>
      </div>
    </form>
  )
}

function EngineerCheckForm({ requisition, onChanged }: WorkflowFormProps) {
  const [outcome, setOutcome] = useState<TechnicalCheckOutcome>('Verified')
  const [comments, setComments] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    setBusy(true)
    setError(null)
    try {
      const updated = await requisitionsApi.recordTechnicalCheck(requisition.id, {
        outcome,
        comments: comments.trim() || null,
        expectedRevision: requisition.workflowRevision,
      })
      onChanged(updated)
    } catch (requestError) {
      setError(errorMessage(requestError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="lav-workflow-form" onSubmit={submit}>
      <header>
        <div>
          <span className="lav-kicker">Engineer action</span>
          <h3>Technical check</h3>
        </div>
        <span className="lav-separation-note">You cannot approve this request.</span>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="lav-decision-options" role="radiogroup" aria-label="Technical outcome">
        <label>
          <input
            type="radio"
            name={`technical-${requisition.id}`}
            value="Verified"
            checked={outcome === 'Verified'}
            onChange={() => setOutcome('Verified')}
          />
          <span>
            <strong>Technically correct</strong>
            <small>Send to the supervisor.</small>
          </span>
        </label>
        <label>
          <input
            type="radio"
            name={`technical-${requisition.id}`}
            value="RevisionRequired"
            checked={outcome === 'RevisionRequired'}
            onChange={() => setOutcome('RevisionRequired')}
          />
          <span>
            <strong>Needs revision</strong>
            <small>Return it to the contractor.</small>
          </span>
        </label>
      </div>
      <label className="lav-field compact">
        <span>
          Engineer note {outcome === 'Verified' && <small>Optional</small>}
        </span>
        <textarea
          value={comments}
          onChange={(event) => setComments(event.currentTarget.value)}
          maxLength={1000}
          minLength={outcome === 'RevisionRequired' ? 3 : undefined}
          rows={3}
          placeholder={
            outcome === 'RevisionRequired'
              ? 'Tell the contractor exactly what must change.'
              : 'Add a brief technical note if useful.'
          }
          required={outcome === 'RevisionRequired'}
        />
      </label>
      <div className="lav-form-actions">
        <button className="lav-button primary" type="submit" disabled={busy}>
          {busy ? 'Recording…' : outcome === 'Verified' ? 'Verify request' : 'Return to contractor'}
        </button>
      </div>
    </form>
  )
}

/**
 * One request in the review queue: what is needed to decide, the two decisions, and the journey and history
 * behind "Progress and history". Uses the same server operation and checks as before.
 */
/** "Same as REQ-12 (still in progress)" on a request that repeats an open one. */
function RepeatNote({ repeats }: { repeats: Requisition[] }) {
  return <p className="lav-repeat-note">
    <strong>Repeat:</strong> same as {repeats.map(item => `REQ-${item.id}`).join(', ')}
    {repeats.length === 1 ? ', which is' : ', which are'} still in progress
    {repeats[0]?.requestedByUserName ? ` (asked by ${repeats[0].requestedByUserName} on ${formatDateTime(repeats[0].createdAt)})` : ''}.
  </p>
}

function RequisitionReview({ requisition, repeats = [], canSeeHistory, onDecided, onRefresh }: {
  requisition: Requisition
  repeats?: Requisition[]
  canSeeHistory: boolean
  onDecided: (updated: Requisition, message: string) => void
  onRefresh: () => void
}) {
  const stockRequest = requisition.requestType === 'StockReplenishment'
  const requestFor = stockRequest ? 'Store stock' : 'Site use'
  return (
    <article className="review-detail">
      <header>
        <h3>{requisition.materialName}</h3>
        <p>{requisition.projectName} · {formatNumber(requisition.quantity)} {requisition.materialUnit} · {requestFor}</p>
      </header>
      {repeats.length > 0 && <RepeatNote repeats={repeats}/>}
      <ReviewFacts facts={[
        ['Needed by', formatDate(requisition.neededByDate)],
        ['Budget area', `${requisition.costCode} · ${requisition.costCodeName}`],
        ['Purpose', requisition.purpose],
        ['Raised', `${formatDateTime(requisition.createdAt)}${requisition.requestedByUserName ? ` by ${requisition.requestedByUserName}` : ''}`],
      ]}/>
      {requisition.latestTechnicalCheck?.comments && <p className="flat-note"><b>Engineer note:</b> {requisition.latestTechnicalCheck.comments}</p>}
      <DecisionActions
        onRefresh={onRefresh}
        options={[
          { key: 'Approve', label: 'Approve', tone: 'primary', note: 'optional', prompt: 'Approve this request and send it on for ordering?', confirmLabel: 'Confirm approval', notePlaceholder: 'Add a short note if needed' },
          ...(stockRequest ? [] : [{
            key: 'ReturnForRevision', label: 'Return for correction', tone: 'secondary' as const, note: 'required' as const,
            prompt: 'Return this request for correction?', confirmLabel: 'Confirm return', notePlaceholder: 'What needs correcting?',
          }]),
          { key: 'Reject', label: 'Reject', tone: 'danger', note: 'required', prompt: 'Reject and close this request? The requester sees your reason.', confirmLabel: 'Confirm rejection', notePlaceholder: 'Why is it rejected?' },
        ]}
        onSubmit={async (decision, note) => {
          const updated = await requisitionsApi.recordSupervisorDecision(requisition.id, {
            decision: decision as SupervisorDecision,
            comments: note || null,
            expectedRevision: requisition.workflowRevision,
          })
          const outcome = decision === 'Approve' ? 'approved' : decision === 'Reject' ? 'rejected' : 'returned for correction'
          onDecided(updated, `${requisition.materialName} ${outcome}.`)
        }}
      />
      <details className="review-section">
        <summary>Progress and history</summary>
        <div>
          <div><RequestJourney progress={requisition.progress} /></div>
          <PaperworkLink requisitionId={requisition.id}/>
          {canSeeHistory && <RequisitionHistory requisition={requisition} />}
        </div>
      </details>
    </article>
  )
}

function RequisitionHistory({ requisition }: { requisition: Requisition }) {
  function requestedQuantity(event: Requisition['history'][number]) {
    try {
      const snapshot = JSON.parse(event.eventDataJson) as { quantity?: unknown }
      const quantity = Number(snapshot.quantity)
      return Number.isFinite(quantity) && quantity > 0 ? quantity : requisition.quantity
    } catch {
      return requisition.quantity
    }
  }

  return (
    <div>
      <h4>Approval history · {requisition.history.length} recorded step{requisition.history.length === 1 ? '' : 's'}</h4>
      <ol className="flat-history">
        {requisition.history.length ? (
          requisition.history.map((event) => {
            const isRequest = event.eventType === 'Requested' || event.eventType === 'StockReplenishmentRequested'
            return <li key={`${event.sequenceNumber}-${event.eventHash}`}>
              <strong>{event.sequenceNumber}. {event.eventType.replace(/([a-z])([A-Z])/g, '$1 $2')}</strong>
              <span> · {event.actorName} · {event.actorRole} · {formatDateTime(event.occurredAt)}</span>
              {isRequest
                ? <blockquote>{requisition.materialName} · {formatNumber(requestedQuantity(event))} {requisition.materialUnit}</blockquote>
                : event.comments && <blockquote>{event.comments}</blockquote>}
            </li>
          })
        ) : (
          <li>No history was returned for this record.</li>
        )}
      </ol>
    </div>
  )
}
