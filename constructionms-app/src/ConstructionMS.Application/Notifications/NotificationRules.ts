/**
 * Notification rules shared by the server and the browser: kinds, priorities, categories, the exact page
 * each person acts from, lock-screen text and retry timing. Pure functions only, so they are unit tested.
 */

export const NotificationKinds = ['Task', 'Overdue', 'Escalation', 'Event', 'Test'] as const
export type NotificationKind = typeof NotificationKinds[number]

export const NotificationPriorities = ['Informational', 'ActionRequired', 'Urgent'] as const
export type NotificationPriority = typeof NotificationPriorities[number]

export const NotificationCategories = ['Account', 'Requisitions', 'Purchasing', 'Store', 'Finance', 'Work'] as const
export type NotificationCategory = typeof NotificationCategories[number]

/** Account notices are security messages, so they cannot be switched off. */
export const OptionalPushCategories = ['Requisitions', 'Purchasing', 'Store', 'Finance', 'Work'] as const
export type OptionalPushCategory = typeof OptionalPushCategories[number]

export const NotificationCategoryLabels: Readonly<Record<NotificationCategory, string>> = Object.freeze({
  Account: 'Account',
  Requisitions: 'Material requests',
  Purchasing: 'Purchasing',
  Store: 'Store',
  Finance: 'Finance',
  Work: 'Other work',
})

export const NotificationPriorityLabels: Readonly<Record<NotificationPriority, string>> = Object.freeze({
  Informational: 'Update',
  ActionRequired: 'Action needed',
  Urgent: 'Urgent',
})

export function isNotificationCategory(value: string): value is NotificationCategory {
  return (NotificationCategories as readonly string[]).includes(value)
}

export function isOptionalPushCategory(value: string): value is OptionalPushCategory {
  return (OptionalPushCategories as readonly string[]).includes(value)
}

// ------------------------------------------------------------------------------------------ categories

const taskTypeCategories: Readonly<Record<string, NotificationCategory>> = Object.freeze({
  AccessReview: 'Account',
  RequisitionApproval: 'Requisitions',
  RequisitionRevision: 'Requisitions',
  RequisitionTechnicalCheck: 'Requisitions',
  MaterialCatalogReview: 'Requisitions',
  OpenSourcing: 'Purchasing',
  SubmitPurchaseOrder: 'Purchasing',
  IssuePurchaseOrder: 'Purchasing',
  PurchaseOrderApproval: 'Purchasing',
  MaterialIssue: 'Store',
  GoodsReceipt: 'Store',
  DeliveryTechnicalAcceptance: 'Store',
  StockTransferDispatch: 'Store',
  StockTransferReceipt: 'Store',
  StockCountReview: 'Store',
  MaterialHandoverConfirmation: 'Store',
  MaterialHandoverDispute: 'Store',
  OpeningStockVerification: 'Store',
  CaptureSupplierInvoice: 'Finance',
  InvoiceMatch: 'Finance',
  InvoiceMismatch: 'Finance',
  CeoPaymentException: 'Finance',
  PaymentAuthorization: 'Finance',
  PaymentExecution: 'Finance',
  PettyCashDecision: 'Finance',
  PettyCashDisbursement: 'Finance',
  PettyCashReceipt: 'Finance',
  PettyCashAccountability: 'Finance',
  PettyCashReconciliationReview: 'Finance',
  OperationalPeriodCloseDecision: 'Finance',
  ControlledCorrectionDecision: 'Finance',
  CashTopUpDecision: 'Finance',
})

/** The category of a task from the task list. Opening positions are stock (Administrator) or cash (CEO). */
export function categoryForTask(taskType: string, title: string): NotificationCategory {
  if (taskType === 'OpeningPositionDecision') return /stock/i.test(title) ? 'Store' : 'Finance'
  return taskTypeCategories[taskType] ?? 'Work'
}

// ------------------------------------------------------------------------------------------ priorities

export function priorityForTask(kind: 'Task' | 'Overdue' | 'Escalation', task: { priority: string; isException: boolean }): NotificationPriority {
  if (kind === 'Escalation') return 'Urgent'
  if (task.isException) return 'Urgent'
  if (kind === 'Overdue' && task.priority === 'High') return 'Urgent'
  return 'ActionRequired'
}

export interface PushTransport {
  /** Seconds the push service keeps the message for a device that is off or offline. */
  ttlSeconds: number
  /**
   * The Web Push Urgency header. It decides whether a sleeping phone is woken to receive the message (Android
   * holds back "normal" and "low" messages in battery saving), not how loud it is.
   */
  urgency: 'low' | 'normal' | 'high'
}

/** Work someone has to do wakes the phone; plain updates arrive at the next normal check. */
export function pushTransportFor(priority: NotificationPriority): PushTransport {
  switch (priority) {
    case 'Urgent':
    case 'ActionRequired':
      return { ttlSeconds: 24 * 3600, urgency: 'high' }
    default:
      return { ttlSeconds: 24 * 3600, urgency: 'normal' }
  }
}

export interface PushDisplayOptions {
  requireInteraction: boolean
  renotify: boolean
  silent: false
  vibrate: number[] | null
}

/** How the system notification behaves. Nothing is ever marked silent; the phone's own sound settings apply. */
export function displayOptionsFor(priority: NotificationPriority): PushDisplayOptions {
  switch (priority) {
    case 'Urgent': return { requireInteraction: true, renotify: true, silent: false, vibrate: [400, 150, 400, 150, 400] }
    case 'ActionRequired': return { requireInteraction: false, renotify: true, silent: false, vibrate: [200, 100, 200] }
    default: return { requireInteraction: false, renotify: false, silent: false, vibrate: null }
  }
}

export function actionLabelFor(priority: NotificationPriority): string {
  return priority === 'Informational' ? 'View' : 'Open task'
}

// ------------------------------------------------------------------------------------------ destinations

/** First path segments of the signed-in app. A notification can only link to one of these. */
export const AppRoutePaths: ReadonlySet<string> = new Set([
  '/', '/tasks', '/notifications', '/projects', '/requisitions', '/sourcing', '/purchase-orders', '/access',
  '/suppliers', '/inventory', '/delivery-checks', '/finance', '/petty-cash', '/material-history', '/cash-book',
  '/opening-positions', '/custody-close-out', '/period-close', '/audit', '/funding-approvals',
])

/**
 * True for a same-origin app path such as `/finance?section=invoices`. Rejects other origins, protocol-relative
 * and backslash tricks, control characters and paths outside the app's routes.
 */
export function isSafeAppPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return false
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  let parsed: URL
  try { parsed = new URL(value, 'https://app.invalid') } catch { return false }
  if (parsed.origin !== 'https://app.invalid') return false
  const pathname = parsed.pathname
  if (AppRoutePaths.has(pathname)) return true
  return /^\/requisitions\/\d{1,10}\/paperwork$/.test(pathname)
}

/**
 * The exact page a person acts from, for their role. This is the mapping the bell and "My work" already used;
 * it now lives here so a phone notification opens the same page.
 */
export function exactDestination(targetPath: string, taskType: string, role: string): string {
  if (!isSafeAppPath(targetPath)) return '/tasks'
  const path = targetPath
  if (role === 'CEO' && path === '/finance') return '/finance?section=invoices'
  if (role === 'Finance Officer' && taskType === 'PaymentExecution' && path === '/finance') return '/finance?section=authorized'
  if (role === 'Finance Officer' && taskType === 'InvoiceMatch' && path === '/finance') return '/finance?view=all'
  if ((role === 'Foreman' || role === 'Contractor') && taskType === 'RequisitionRevision' && path === '/requisitions') {
    return '/requisitions?view=action'
  }
  if (role === 'Finance Officer') {
    if (taskType === 'MaterialCatalogReview') return '/sourcing?section=catalog'
    if ((taskType === 'SubmitPurchaseOrder' || taskType === 'IssuePurchaseOrder') && path === '/purchase-orders') {
      return '/purchase-orders?section=unfinished'
    }
  }
  if (role === 'Storekeeper' && path === '/inventory') {
    if (taskType.includes('GoodsReceipt') || taskType.includes('Delivery')) return '/inventory?action=receive'
    if (taskType.includes('MaterialIssue')) return '/inventory?action=issue'
    if (taskType === 'StockTransferDispatch' || taskType === 'StockTransferReceipt') return '/inventory?action=transfers'
  }
  return path
}

/** Adds `n=<id>` so the app can record that the notification was opened, even after a fresh sign-in. */
export function withNotificationMarker(path: string, notificationId: number): string {
  const url = new URL(path, 'https://app.invalid')
  url.searchParams.set('n', String(notificationId))
  return `${url.pathname}${url.search}`
}

// ------------------------------------------------------------------------------------------ lock-screen text

const taskPushBodies: Readonly<Record<string, string>> = Object.freeze({
  AccessReview: 'A new account is waiting for your review.',
  RequisitionApproval: 'A material request needs your decision.',
  RequisitionRevision: 'A material request was sent back for changes.',
  RequisitionTechnicalCheck: 'A material request needs a check.',
  MaterialCatalogReview: 'A new material needs review.',
  OpenSourcing: 'An approved request is ready to order.',
  SubmitPurchaseOrder: 'A purchase order is ready to send for approval.',
  IssuePurchaseOrder: 'An approved purchase order is ready to issue.',
  PurchaseOrderApproval: 'A purchase order needs your approval.',
  MaterialIssue: 'Approved materials are ready to issue.',
  GoodsReceipt: 'A delivery is due to be received.',
  DeliveryTechnicalAcceptance: 'A delivery needs checking.',
  StockTransferDispatch: 'A stock transfer is ready to send.',
  StockTransferReceipt: 'A stock transfer is on its way to your store.',
  StockCountReview: 'A stock count needs your review.',
  MaterialHandoverConfirmation: 'Materials were issued to you. Please confirm receipt.',
  MaterialHandoverDispute: 'A material handover difference needs resolving.',
  OpeningStockVerification: 'Opening stock needs verifying.',
  OpeningPositionDecision: 'An opening position needs your decision.',
  CaptureSupplierInvoice: 'A delivery is waiting for its supplier invoice.',
  InvoiceMatch: 'A supplier invoice is ready to match.',
  InvoiceMismatch: 'A supplier invoice does not match and needs follow-up.',
  CeoPaymentException: 'A supplier invoice needs your payment approval.',
  PaymentAuthorization: 'A supplier payment needs your authorization.',
  PaymentExecution: 'An authorized supplier payment is ready to pay.',
  PettyCashDecision: 'A petty cash request needs your decision.',
  PettyCashDisbursement: 'Approved petty cash is ready to hand over.',
  PettyCashReceipt: 'Petty cash was handed to you. Please confirm receipt.',
  PettyCashAccountability: 'Petty cash receipts are due.',
  PettyCashReconciliationReview: 'Petty cash receipts need your review.',
  OperationalPeriodCloseDecision: 'A period close needs your decision.',
  ControlledCorrectionDecision: 'A correction needs your decision.',
  CashTopUpDecision: 'Money from the budget is waiting for your approval.',
})

/** Removes amounts and long numbers that could reveal money or quantities, and trims to `max` characters. */
export function lockScreenText(value: string, max: number): string {
  const cleaned = value
    .replace(/\b(?:KES|KSH|KSHS|USD)\.?\s*[\d,]+(?:\.\d+)?/gi, '')
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g, '')
    .replace(/\b\d{4,}(?:\.\d+)?\b/g, '')
    .replace(/\s+([.,:;])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (cleaned.length <= max) return cleaned
  return `${cleaned.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

function withProject(projectName: string | null, sentence: string): string {
  const project = projectName?.trim()
  return project ? `${project}: ${sentence}` : sentence
}

export interface PushText { title: string; body: string }

/** Lock-screen text for a task notice. Built from fixed phrases and the project name, never the task details. */
export function pushTextForTask(
  kind: 'Task' | 'Overdue' | 'Escalation',
  task: { taskType: string; title: string; projectName: string | null; requiredRole?: string },
): PushText {
  const phrase = taskPushBodies[task.taskType] ?? 'New work is waiting for you.'
  if (kind === 'Overdue') {
    return { title: lockScreenText(`Overdue: ${task.title}`, 120), body: lockScreenText(withProject(task.projectName, 'This is past its due time.'), 200) }
  }
  if (kind === 'Escalation') {
    const owner = task.requiredRole ? `${task.requiredRole} task overdue` : 'Task overdue'
    return { title: lockScreenText(`${owner}: ${task.title}`, 120), body: lockScreenText(withProject(task.projectName, 'Still not done. Please follow up.'), 200) }
  }
  return { title: lockScreenText(task.title, 120), body: lockScreenText(withProject(task.projectName, phrase), 200) }
}

// ------------------------------------------------------------------------------------------ retries

/** Wait between tries after a temporary error: one minute, every time, until the push gets through. */
export const RetryEveryMs = 60_000

/**
 * A push is tried once a minute until it gets through. It stops when it is too old to be useful
 * (NOTIFY_PUSH_MAX_AGE_HOURS, 24 hours by default, so at most one try a minute for a day); the notice stays in
 * the bell either way.
 */
export const MaxPushAttempts = 24 * 60

/** Wait before the next try: one minute, unless the push service asks for longer (capped at one hour). */
export function retryDelayMs(retryAfterHeader: string | null = null, now = Date.now()): number {
  const retryAfter = parseRetryAfter(retryAfterHeader, now)
  return Math.min(Math.max(RetryEveryMs, retryAfter ?? 0), 3600_000)
}

function parseRetryAfter(header: string | null, now: number): number | null {
  if (!header) return null
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const at = Date.parse(trimmed)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

export type PushResultClass = 'accepted' | 'gone' | 'retry' | 'failed'

/** How a push service reply is handled. 404/410 mean the device unsubscribed and is turned off. */
export function classifyPushStatus(statusCode: number | null): PushResultClass {
  if (statusCode === null) return 'retry'
  if (statusCode >= 200 && statusCode < 300) return 'accepted'
  if (statusCode === 404 || statusCode === 410) return 'gone'
  if (statusCode === 408 || statusCode === 425 || statusCode === 429 || statusCode >= 500) return 'retry'
  return 'failed'
}
