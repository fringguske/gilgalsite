import type { CashBookStatementDto, CashBookStatementFilters } from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import type { PurchasePaperworkDto } from '@/ConstructionMS.Application/DTOs/PurchaseOrders/PurchasePaperworkDto'
import type {
  BuildingHistoryBalances, HistoryImportRow, HistoryLine, HistoryPaidRecord, HistoryPaidRecordFilters, HistoryRename, HistoryRevision, HistoryUpdate, MaterialHistory,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import type { HistoricalOpeningStockLineDto } from '@/ConstructionMS.Application/DTOs/Controls/ControlWorkspaceDtos'
import { changeKey, sendChange } from '../actionFeedback'
import { apiConfig } from './config'
import type {
  AssignedProject,
  AccessRequest,
  ApproveAccessRequest,
  ApiEnvelope,
  CostCode,
  CorrectPurchaseOrderRequest,
  CreateCostCodeRequest,
  CreateMaterialCatalogRequest,
  CreateMaterialRequest,
  CreateProjectProgressVerificationRequest,
  CreateProjectRequest,
  CreatePurchaseOrderRequest,
  CreateRequisitionRequest,
  CreateSourcingRoundRequest,
  CreateStockReplenishmentRequest,
  CurrentUser,
  DashboardResponse,
  FuelReceipt,
  FuelReceiptList,
  LoginRequest,
  RecordFuelReceiptRequest,
  Vehicle,
  VehicleOwnership,
  RegisterAccessRequest,
  Material,
  MaterialCatalogRequest,
  MaterialCatalogRequestStatus,
  PageQuery,
  PaginatedResult,
  Project,
  ProjectBudget,
  ProjectProgressVerification,
  ProjectSummary,
  PurchaseOrder,
  PurchaseOrderActionRequest,
  PlacePurchaseOrderRequest,
  PurchaseOrderListQuery,
  RecordSupplierQuoteRequest,
  ReopenSourcingRoundRequest,
  Requisition,
  RequisitionListQuery,
  RoleRecord,
  SetUserActiveRequest,
  SetProjectBudgetRequest,
  SourcingRound,
  SourcingRoundListQuery,
  CreateSupplierRequest,
  Supplier,
  SupplierQuote,
  SupplierSummary,
  SupervisorDecisionRequest,
  SwitchRoleRequest,
  TechnicalCheckRequest,
  TechnicalAcceptanceOutcome,
  TechnicalAcceptanceStatus,
  TechnicalAcceptanceWorkItem,
  UpdateProjectAssignmentsRequest,
  UpdateProjectRequest,
  UpdateProjectDetailsRequest,
  UpdateRequisitionRequest,
  UpdateMaterialRequest,
  UpdateSupplierRequest,
  ReviewMaterialCatalogRequest,
  UserAccount,
  WorkflowReasonRequest,
  GoodsReceipt,
  StockBalance,
  StockLedgerEntry,
  MaterialIssue,
  StockTransfer,
  StockCount,
  SupplierInvoice,
  PaymentAuthorization,
  Payment,
  CashBook,
  CashAccount,
  CashTopUp,
  CashTopUpList,
  MpesaChannel,
  PettyCashRequest,
  ControlEvent,
  ChangePasswordRequest,
  ChangeEmailRequest,
  ChangeUsernameRequest,
  ConfirmEmailRequest,
  ResetPasswordRequest,
  SendPasswordChangeCodeRequest,
  SendPasswordResetCodeRequest,
  UpdateUserRequest,
  VerificationCodeSent,
  AppNotification,
  NotificationPreferences,
  PushConfig,
  PushDevice,
  PushDeviceSync,
  PushTestResult,
  ControlledCorrection,
  CreateControlledCorrectionRequest,
  CreateMaterialReturnRequest,
  CreateOpeningPositionRequest,
  CreateOperationalPeriodRequest,
  CustodyCloseout,
  EvidenceDocument,
  MaterialReturn,
  MaterialIssueDisputeResolution,
  MyTasksResponse,
  NotificationCount,
  NotificationReadResult,
  OpeningPosition,
  OperationalPeriod,
} from './types'

interface ProblemDetails {
  title?: string
  detail?: string
  errors?: Record<string, string[]>
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
}

type QueryValue = string | number | boolean | null | undefined

export const authenticationExpiredEvent = 'constructionms:authentication-expired'

function notifyAuthenticationExpired(response: Response) {
  if (response.status === 401) window.dispatchEvent(new Event(authenticationExpiredEvent))
}

function shouldRetryTransaction(response: Response) {
  return response.status === 409 && response.headers.get('Retry-After') === '1'
}

async function waitForTransactionRetry(signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The request was aborted.', 'AbortError'))
      return
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, 1_000)
    const abort = () => {
      window.clearTimeout(timer)
      reject(new DOMException('The request was aborted.', 'AbortError'))
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

export class ApiError extends Error {
  readonly status: number
  readonly validationErrors: Record<string, string[]>
  readonly responseBody: unknown

  constructor(
    message: string,
    status: number,
    responseBody?: unknown,
    validationErrors: Record<string, string[]> = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.responseBody = responseBody
    this.validationErrors = validationErrors
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isApiEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  return isObject(value) && typeof value.success === 'boolean'
}

function isProblemDetails(value: unknown): value is ProblemDetails {
  return isObject(value)
}

async function readResponseBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text) {
    return undefined
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function getErrorMessage(response: Response, body: unknown): string {
  if (isApiEnvelope(body) && typeof body.error === 'string' && body.error.trim()) {
    return body.error
  }

  if (isProblemDetails(body)) {
    if (typeof body.detail === 'string' && body.detail.trim()) {
      return body.detail
    }

    if (body.errors) {
      const firstValidationMessage = Object.values(body.errors).flat()[0]
      if (firstValidationMessage) {
        return firstValidationMessage
      }
    }

    if (typeof body.title === 'string' && body.title.trim()) {
      return body.title
    }
  }

  if (typeof body === 'string' && body.trim()) {
    return body
  }

  return `Request failed with status ${response.status}.`
}

function getValidationErrors(body: unknown): Record<string, string[]> {
  if (!isProblemDetails(body) || !isObject(body.errors)) {
    return {}
  }

  return Object.fromEntries(
    Object.entries(body.errors).filter(
      (entry): entry is [string, string[]] =>
        Array.isArray(entry[1]) && entry[1].every((item) => typeof item === 'string'),
    ),
  )
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const url = `${apiConfig.baseUrl}${normalizedPath}`

  if (!query) {
    return url
  }

  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value))
    }
  }

  const queryString = search.toString()
  return queryString ? `${url}?${queryString}` : url
}

/** Reads go straight out; changes are sent once and their outcome is shown beside the button (actionFeedback.ts). */
function request<T>(
  path: string,
  options: RequestOptions = {},
  query?: Record<string, QueryValue>,
): Promise<T> {
  const method = options.method ?? 'GET'
  if (method === 'GET') return sendRequest<T>(path, options, query)
  return sendChange(path, changeKey(method, buildUrl(path, query), options.body), () => sendRequest<T>(path, options, query))
}

async function sendRequest<T>(
  path: string,
  options: RequestOptions = {},
  query?: Record<string, QueryValue>,
): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' })
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json')
  }

  const fetchRequest = () => fetch(buildUrl(path, query), {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  })
  let response: Response
  try {
    response = await fetchRequest()
    if (shouldRetryTransaction(response)) {
      await waitForTransactionRetry(options.signal)
      response = await fetchRequest()
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }

    throw new ApiError('The server could not be reached. Check your connection and try again.', 0)
  }

  notifyAuthenticationExpired(response)
  const body = await readResponseBody(response)

  if (!response.ok) {
    throw new ApiError(
      getErrorMessage(response, body),
      response.status,
      body,
      getValidationErrors(body),
    )
  }

  if (!isApiEnvelope(body)) {
    throw new ApiError('The server returned an unexpected response.', response.status, body)
  }

  if (!body.success) {
    throw new ApiError(body.error || 'The request could not be completed.', response.status, body)
  }

  return body.data as T
}

function requestFormData<T>(
  path: string,
  formData: FormData,
  signal?: AbortSignal,
): Promise<T> {
  return sendChange(path, changeKey('POST', buildUrl(path), formData), () => sendFormData<T>(path, formData, signal))
}

async function sendFormData<T>(
  path: string,
  formData: FormData,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response
  try {
    response = await fetch(buildUrl(path), {
      method: 'POST',
      credentials: 'include',
      headers: new Headers({ Accept: 'application/json' }),
      body: formData,
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('The server could not be reached. Check your connection and try again.', 0)
  }

  const body = await readResponseBody(response)
  notifyAuthenticationExpired(response)
  if (!response.ok) {
    throw new ApiError(
      getErrorMessage(response, body),
      response.status,
      body,
      getValidationErrors(body),
    )
  }
  if (!isApiEnvelope(body) || !body.success) {
    throw new ApiError(
      isApiEnvelope(body) ? body.error || 'The upload could not be completed.' : 'The server returned an unexpected response.',
      response.status,
      body,
    )
  }
  return body.data as T
}

async function requestFile(path: string, signal?: AbortSignal): Promise<Blob> {
  let response: Response
  try {
    response = await fetch(buildUrl(path), {
      credentials: 'include',
      headers: new Headers({ Accept: 'application/pdf,image/jpeg,image/png,image/webp' }),
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('The server could not be reached. Check your connection and try again.', 0)
  }
  if (!response.ok) {
    notifyAuthenticationExpired(response)
    const body = await readResponseBody(response)
    throw new ApiError(getErrorMessage(response, body), response.status, body, getValidationErrors(body))
  }
  return response.blob()
}

function requestWithoutResponse(
  path: string,
  options: RequestOptions,
): Promise<void> {
  const method = options.method ?? 'POST'
  return sendChange(path, changeKey(method, buildUrl(path), options.body), () => sendWithoutResponse(path, options))
}

async function sendWithoutResponse(
  path: string,
  options: RequestOptions,
): Promise<void> {
  let response: Response
  try {
    const headers = new Headers({ Accept: 'application/json' })
    if (options.body !== undefined) {
      headers.set('Content-Type', 'application/json')
    }

    const fetchRequest = () => fetch(buildUrl(path), {
      method: options.method ?? 'POST',
      credentials: 'include',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    })
    response = await fetchRequest()
    if (shouldRetryTransaction(response)) {
      await waitForTransactionRetry(options.signal)
      response = await fetchRequest()
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }

    throw new ApiError('The server could not be reached. Check your connection and try again.', 0)
  }

  notifyAuthenticationExpired(response)
  const body = await readResponseBody(response)
  if (!response.ok) {
    throw new ApiError(
      getErrorMessage(response, body),
      response.status,
      body,
      getValidationErrors(body),
    )
  }
}

function pageQuery(query: PageQuery = {}): Record<string, QueryValue> {
  return { page: query.page, pageSize: query.pageSize }
}

export const authApi = {
  login: (payload: LoginRequest, signal?: AbortSignal) =>
    request<CurrentUser>('/auth/login', { method: 'POST', body: payload, signal }),

  register: (payload: RegisterAccessRequest, signal?: AbortSignal) =>
    request<AccessRequest>('/auth/register', { method: 'POST', body: payload, signal }),

  me: (signal?: AbortSignal) => request<CurrentUser>('/auth/me', { signal }),

  switchRole: (payload: SwitchRoleRequest, signal?: AbortSignal) =>
    request<CurrentUser>('/auth/role-context', {
      method: 'POST',
      body: payload,
      signal,
    }),

  sendPasswordChangeCode: (payload: SendPasswordChangeCodeRequest, signal?: AbortSignal) =>
    request<VerificationCodeSent>('/auth/change-password/code', {
      method: 'POST',
      body: payload,
      signal,
    }),

  changePassword: (payload: ChangePasswordRequest, signal?: AbortSignal) =>
    requestWithoutResponse('/auth/change-password', {
      method: 'POST',
      body: payload,
      signal,
    }),

  changeUsername: (payload: ChangeUsernameRequest, signal?: AbortSignal) =>
    requestWithoutResponse('/auth/change-username', {
      method: 'POST',
      body: payload,
      signal,
    }),

  changeEmail: (payload: ChangeEmailRequest, signal?: AbortSignal) =>
    request<VerificationCodeSent>('/auth/email', {
      method: 'POST',
      body: payload,
      signal,
    }),

  confirmEmail: (payload: ConfirmEmailRequest, signal?: AbortSignal) =>
    request<CurrentUser>('/auth/email/verify', {
      method: 'POST',
      body: payload,
      signal,
    }),

  /** Answers the same whether or not the account exists or has a confirmed address. */
  sendPasswordResetCode: (payload: SendPasswordResetCodeRequest, signal?: AbortSignal) =>
    requestWithoutResponse('/auth/password-reset/code', {
      method: 'POST',
      body: payload,
      signal,
    }),

  resetPassword: (payload: ResetPasswordRequest, signal?: AbortSignal) =>
    requestWithoutResponse('/auth/password-reset', {
      method: 'POST',
      body: payload,
      signal,
    }),

  logout: (signal?: AbortSignal) =>
    requestWithoutResponse('/auth/logout', { method: 'POST', signal }),

  getProjectAssignments: (userId: number, signal?: AbortSignal) =>
    request<AssignedProject[]>(`/users/${userId}/projects`, { signal }),

  replaceProjectAssignments: (
    userId: number,
    payload: UpdateProjectAssignmentsRequest,
    signal?: AbortSignal,
  ) =>
    request<AssignedProject[]>(`/users/${userId}/projects`, {
      method: 'PUT',
      body: payload,
      signal,
    }),
}

export const accessRequestsApi = {
  list: (status: AccessRequest['status'] | undefined, signal?: AbortSignal, page = 1) =>
    request<PaginatedResult<AccessRequest>>(
      '/access-requests',
      { signal },
      { page, pageSize: 100, status },
    ),

  approve: (id: number, payload: ApproveAccessRequest, signal?: AbortSignal) =>
    request<AccessRequest>(`/access-requests/${id}/approve`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  reject: (id: number, reason: string, signal?: AbortSignal) =>
    request<AccessRequest>(`/access-requests/${id}/reject`, {
      method: 'POST',
      body: { reason },
      signal,
    }),
}

export const rolesApi = {
  list: (signal?: AbortSignal) =>
    request<PaginatedResult<RoleRecord>>('/roles', { signal }, { page: 1, pageSize: 100 }),
}

export const dashboardApi = {
  get: (signal?: AbortSignal) => request<DashboardResponse>('/dashboard', { signal }),
}

export const usersApi = {
  list: (query: PageQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<UserAccount>>('/users', { signal }, pageQuery(query)),

  get: (userId: number, signal?: AbortSignal) =>
    request<UserAccount>(`/users/${userId}`, { signal }),

  update: (userId: number, payload: UpdateUserRequest, signal?: AbortSignal) =>
    request<UserAccount>(`/users/${userId}`, {
      method: 'PUT',
      body: payload,
      signal,
    }),

  setActiveStatus: (
    userId: number,
    payload: SetUserActiveRequest,
    signal?: AbortSignal,
  ) =>
    request<UserAccount>(`/users/${userId}/active`, {
      method: 'PATCH',
      body: payload,
      signal,
    }),
}

export const materialsApi = {
  list: (query: PageQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<Material>>('/materials', { signal }, pageQuery(query)),

  get: (materialId: number, signal?: AbortSignal) =>
    request<Material>(`/materials/${materialId}`, { signal }),

  create: (payload: CreateMaterialRequest, signal?: AbortSignal) =>
    request<Material>('/materials', { method: 'POST', body: payload, signal }),

  update: (materialId: number, payload: UpdateMaterialRequest, signal?: AbortSignal) =>
    request<Material>(`/materials/${materialId}`, {
      method: 'PUT',
      body: payload,
      signal,
    }),
}

export const materialCatalogRequestsApi = {
  list: (
    query: PageQuery & { status?: MaterialCatalogRequestStatus } = {},
    signal?: AbortSignal,
  ) =>
    request<PaginatedResult<MaterialCatalogRequest>>(
      '/material-catalog-requests',
      { signal },
      pageQuery(query),
    ),

  submit: (payload: CreateMaterialCatalogRequest, signal?: AbortSignal) =>
    request<MaterialCatalogRequest>('/material-catalog-requests', {
      method: 'POST',
      body: payload,
      signal,
    }),

  review: (
    requestId: number,
    payload: ReviewMaterialCatalogRequest,
    signal?: AbortSignal,
  ) =>
    request<MaterialCatalogRequest>(`/material-catalog-requests/${requestId}/decision`, {
      method: 'POST',
      body: payload,
      signal,
    }),
}

export const suppliersApi = {
  list: (query: PageQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<SupplierSummary>>('/suppliers', { signal }, pageQuery(query)),

  get: (supplierId: number, signal?: AbortSignal) =>
    request<Supplier>(`/suppliers/${supplierId}`, { signal }),

  create: (payload: CreateSupplierRequest, signal?: AbortSignal) =>
    request<Supplier>('/suppliers', {
      method: 'POST',
      body: payload,
      signal,
    }),

  update: (supplierId: number, payload: UpdateSupplierRequest, signal?: AbortSignal) =>
    request<Supplier>(`/suppliers/${supplierId}`, {
      method: 'PUT',
      body: payload,
      signal,
    }),

  setBlacklistStatus: (supplierId: number, isBlacklisted: boolean, signal?: AbortSignal) =>
    request<Supplier>(`/suppliers/${supplierId}/blacklist`, {
      method: 'PATCH',
      body: { isBlacklisted },
      signal,
    }),
}

export type HistoryQuery = { page: number; q?: string; view?: string; from?: string; to?: string }

export const materialHistoryApi = {
  balances: (signal?: AbortSignal) => request<BuildingHistoryBalances[]>('/material-history/balances', { signal }),
  paidRecords: (page: number, filters: HistoryPaidRecordFilters, signal?: AbortSignal) =>
    request<PaginatedResult<HistoryPaidRecord>>('/material-history/paid-records', { signal }, { page, ...filters }),
  /** Records across every building the person can see. */
  records: (query: HistoryQuery, signal?: AbortSignal) => request<MaterialHistory>('/material-history/records', { signal }, query),
  import: (rows: HistoryImportRow[]) =>
    request<{ batch: string; added: number; duplicates: number; byProject: { projectId: number; projectName: string; added: number; duplicates: number }[] }>(
      '/material-history/import', { method: 'POST', body: { rows } }),
  update: (entryId: number, update: HistoryUpdate) =>
    request<{ id: number }>(`/material-history/${entryId}`, { method: 'PATCH', body: update }),
  void: (entryId: number, reason: string) =>
    request<{ id: number }>(`/material-history/${entryId}/void`, { method: 'POST', body: { reason } }),
  restore: (entryId: number, reason: string) =>
    request<{ id: number }>(`/material-history/${entryId}/restore`, { method: 'POST', body: { reason } }),
  voidBatch: (batch: string | null, projectId: number | null, reason: string) =>
    request<{ voided: number }>('/material-history/batches/void', { method: 'POST', body: { batch, projectId, reason } }),
  restoreBatch: (batch: string | null, projectId: number | null, reason: string) =>
    request<{ restored: number }>('/material-history/batches/restore', { method: 'POST', body: { batch, projectId, reason } }),
  rename: (rename: HistoryRename) =>
    request<{ updated: number }>('/material-history/rename', { method: 'POST', body: rename }),
  revisions: (entryId: number, signal?: AbortSignal) =>
    request<HistoryRevision[]>(`/material-history/${entryId}/revisions`, { signal }),
}

export const projectsApi = {
  materialHistory: (projectId: number, query: HistoryQuery, signal?: AbortSignal) =>
    request<MaterialHistory>(`/projects/${projectId}/material-history`, { signal }, query),
  addMaterialHistory: (projectId: number, lines: HistoryLine[]) =>
    request<{ added: number; duplicates: number; receiptEntryId: number | null }>(`/projects/${projectId}/material-history`, { method: 'POST', body: lines }),

  list: (query: PageQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<Project>>('/projects', { signal }, pageQuery(query)),

  get: (projectId: number, signal?: AbortSignal) =>
    request<Project>(`/projects/${projectId}`, { signal }),

  getSummary: (projectId: number, signal?: AbortSignal) =>
    request<ProjectSummary>(`/projects/${projectId}/summary`, { signal }),

  budgetHistory: (projectId: number, query: PageQuery, signal?: AbortSignal) =>
    request<PaginatedResult<ProjectBudget>>(`/projects/${projectId}/budgets`, { signal }, pageQuery(query)),

  create: (payload: CreateProjectRequest, signal?: AbortSignal) =>
    request<Project>('/projects', { method: 'POST', body: payload, signal }),

  update: (projectId: number, payload: UpdateProjectRequest, signal?: AbortSignal) =>
    request<Project>(`/projects/${projectId}`, {
      method: 'PUT',
      body: payload,
      signal,
    }),

  updateDetails: (projectId: number, payload: UpdateProjectDetailsRequest, signal?: AbortSignal) =>
    request<Project>(`/projects/${projectId}`, { method: 'PATCH', body: payload, signal }),

  createCostCode: (
    projectId: number,
    payload: CreateCostCodeRequest,
    signal?: AbortSignal,
  ) =>
    request<CostCode>(`/projects/${projectId}/cost-codes`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  setBudget: (
    projectId: number,
    payload: SetProjectBudgetRequest,
    signal?: AbortSignal,
  ) =>
    request<ProjectBudget>(`/projects/${projectId}/budgets`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  addProgressVerification: (
    projectId: number,
    payload: CreateProjectProgressVerificationRequest,
    signal?: AbortSignal,
  ) =>
    request<ProjectProgressVerification>(`/projects/${projectId}/progress-verifications`, {
      method: 'POST',
      body: payload,
      signal,
    }),
}

export const requisitionsApi = {
  paperwork: (id: number, signal?: AbortSignal) =>
    request<PurchasePaperworkDto>(`/requisitions/${id}/paperwork`, { signal }),
  list: (query: RequisitionListQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<Requisition>>(
      '/requisitions',
      { signal },
      {
        ...pageQuery(query),
        status: query.status,
        projectId: query.projectId,
      },
    ),

  get: (requisitionId: number, signal?: AbortSignal) =>
    request<Requisition>(`/requisitions/${requisitionId}`, { signal }),

  create: (payload: CreateRequisitionRequest, signal?: AbortSignal) =>
    request<Requisition>('/requisitions', { method: 'POST', body: payload, signal }),

  createStockReplenishment: (payload: CreateStockReplenishmentRequest, signal?: AbortSignal) =>
    request<Requisition>('/requisitions/stock-replenishment', {
      method: 'POST',
      body: payload,
      signal,
    }),

  update: (
    requisitionId: number,
    payload: UpdateRequisitionRequest,
    signal?: AbortSignal,
  ) =>
    request<Requisition>(`/requisitions/${requisitionId}`, {
      method: 'PATCH',
      body: payload,
      signal,
    }),

  recordTechnicalCheck: (
    requisitionId: number,
    payload: TechnicalCheckRequest,
    signal?: AbortSignal,
  ) =>
    request<Requisition>(`/requisitions/${requisitionId}/technical-check`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  recordSupervisorDecision: (
    requisitionId: number,
    payload: SupervisorDecisionRequest,
    signal?: AbortSignal,
  ) =>
    request<Requisition>(`/requisitions/${requisitionId}/decision`, {
      method: 'POST',
      body: payload,
      signal,
    }),
}

export const sourcingRoundsApi = {
  list: (query: SourcingRoundListQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<SourcingRound>>(
      '/sourcing-rounds',
      { signal },
      {
        ...pageQuery(query),
        projectId: query.projectId,
        status: query.status,
      },
    ),

  get: (sourcingRoundId: number, signal?: AbortSignal) =>
    request<SourcingRound>(`/sourcing-rounds/${sourcingRoundId}`, { signal }),

  create: (payload: CreateSourcingRoundRequest, signal?: AbortSignal) =>
    request<SourcingRound>('/sourcing-rounds', {
      method: 'POST',
      body: payload,
      signal,
    }),

  recordQuote: (
    sourcingRoundId: number,
    payload: RecordSupplierQuoteRequest,
    signal?: AbortSignal,
  ) =>
    request<SupplierQuote>(`/sourcing-rounds/${sourcingRoundId}/quotes`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  close: (
    sourcingRoundId: number,
    payload: WorkflowReasonRequest,
    signal?: AbortSignal,
  ) =>
    request<SourcingRound>(`/sourcing-rounds/${sourcingRoundId}/close`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  cancel: (
    sourcingRoundId: number,
    payload: WorkflowReasonRequest,
    signal?: AbortSignal,
  ) =>
    request<SourcingRound>(`/sourcing-rounds/${sourcingRoundId}/cancel`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  reopen: (
    sourcingRoundId: number,
    payload: ReopenSourcingRoundRequest,
    signal?: AbortSignal,
  ) =>
    request<SourcingRound>(`/sourcing-rounds/${sourcingRoundId}/reopen`, {
      method: 'POST',
      body: payload,
      signal,
    }),
}

export const purchaseOrdersApi = {
  list: (query: PurchaseOrderListQuery = {}, signal?: AbortSignal) =>
    request<PaginatedResult<PurchaseOrder>>(
      '/purchase-orders',
      { signal },
      {
        ...pageQuery(query),
        projectId: query.projectId,
        status: query.status,
      },
    ),

  place: (payload: PlacePurchaseOrderRequest, signal?: AbortSignal) =>
    request<PurchaseOrder>('/purchase-orders/place', { method: 'POST', body: payload, signal }),

  get: (purchaseOrderId: number, signal?: AbortSignal) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}`, { signal }),

  create: (payload: CreatePurchaseOrderRequest, signal?: AbortSignal) =>
    request<PurchaseOrder>('/purchase-orders', {
      method: 'POST',
      body: payload,
      signal,
    }),

  submit: (
    purchaseOrderId: number,
    payload: PurchaseOrderActionRequest = {},
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/submit`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  approve: (
    purchaseOrderId: number,
    payload: PurchaseOrderActionRequest = {},
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/approve`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  issue: (
    purchaseOrderId: number,
    payload: PurchaseOrderActionRequest = {},
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/issue`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  returnToDraft: (
    purchaseOrderId: number,
    payload: WorkflowReasonRequest,
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/return-to-draft`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  reject: (
    purchaseOrderId: number,
    payload: WorkflowReasonRequest,
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/reject`, {
      method: 'POST',
      body: payload,
      signal,
    }),

  correct: (
    purchaseOrderId: number,
    payload: CorrectPurchaseOrderRequest,
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/correction`, {
      method: 'PATCH',
      body: payload,
      signal,
    }),

  cancel: (
    purchaseOrderId: number,
    payload: WorkflowReasonRequest,
    signal?: AbortSignal,
  ) =>
    request<PurchaseOrder>(`/purchase-orders/${purchaseOrderId}/cancel`, {
      method: 'POST',
      body: payload,
      signal,
    }),
}

export const inventoryApi = {
  receipts: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<GoodsReceipt>>('/inventory/receipts', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  technicalAcceptances: (query: { page?: number; pageSize?: number; projectId?: number; status?: Exclude<TechnicalAcceptanceStatus, 'NotRequired'> } = {}, signal?: AbortSignal) =>
    request<PaginatedResult<TechnicalAcceptanceWorkItem>>('/inventory/technical-acceptances', { signal }, { page: 1, pageSize: 100, ...query }),
  receive: (body: { purchaseOrderId: number; deliveredQuantity: number; acceptedQuantity: number; evidenceReference?: string | null; acceptedTonnes?: number | null }, signal?: AbortSignal) =>
    request<GoodsReceipt>('/inventory/receipts', { method: 'POST', body, signal }),
  recordTechnicalAcceptance: (receiptId: number, body: { outcome: TechnicalAcceptanceOutcome; notes: string; evidenceReference?: string | null }, signal?: AbortSignal) =>
    request<TechnicalAcceptanceWorkItem>(`/inventory/receipts/${receiptId}/technical-acceptance`, { method: 'POST', body, signal }),
  balances: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<StockBalance>>('/inventory/balances', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  ledger: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<StockLedgerEntry>>('/inventory/ledger', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  issues: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<MaterialIssue>>('/inventory/issues', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  issue: (body: { requisitionId: number; quantity: number; notes?: string | null }, signal?: AbortSignal) =>
    request<MaterialIssue>('/inventory/issues', { method: 'POST', body, signal }),
  recordDirectIssue: (body: { projectId: number; materialId: number; quantity: number; issueDate: string; issuedTo: string; notes: string | null; idempotencyKey: string }, signal?: AbortSignal) =>
    requestWithoutResponse('/inventory/direct-issues', { method: 'POST', body, signal }),
  confirmIssue: (id: number, body: { receivedQuantity: number; notes?: string | null }, signal?: AbortSignal) =>
    request<MaterialIssue>(`/inventory/issues/${id}/confirm`, { method: 'POST', body, signal }),
  recordUsage: (id: number, body: { usageType: 'Used' | 'Wastage'; quantity: number; purposeOrReason: string | null; evidenceReference?: string | null; idempotencyKey: string }, signal?: AbortSignal) =>
    request<MaterialIssue>(`/inventory/issues/${id}/usage`, { method: 'POST', body, signal }),
  transfers: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<StockTransfer>>('/inventory/transfers', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  createTransfer: (body: { fromProjectId: number; toProjectId: number; materialId: number; quantity: number; reason: string }, signal?: AbortSignal) =>
    request<StockTransfer>('/inventory/transfers', { method: 'POST', body, signal }),
  dispatchTransfer: (id: number, signal?: AbortSignal) =>
    request<StockTransfer>(`/inventory/transfers/${id}/dispatch`, { method: 'POST', body: {}, signal }),
  receiveTransfer: (id: number, body: { receivedQuantity: number; notes?: string | null }, signal?: AbortSignal) =>
    request<StockTransfer>(`/inventory/transfers/${id}/receive`, { method: 'POST', body, signal }),
  resolveTransfer: (id: number, body: { disposition: 'AcceptedLoss' | 'RecoveredAtDestination' | 'ReturnedToSource'; notes: string; evidenceReference?: string | null }, signal?: AbortSignal) =>
    request<StockTransfer>(`/inventory/transfers/${id}/resolve`, { method: 'POST', body, signal }),
  counts: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<StockCount>>('/inventory/counts', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  createCount: (body: { projectId: number; materialId: number; countedQuantity: number; notes: string | null }, signal?: AbortSignal) =>
    request<StockCount>('/inventory/counts', { method: 'POST', body, signal }),
  reviewCount: (id: number, body: { approve: boolean; notes: string }, signal?: AbortSignal) =>
    request<StockCount>(`/inventory/counts/${id}/review`, { method: 'POST', body, signal }),
}

export const financeApi = {
  invoices: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<SupplierInvoice>>('/finance/invoices', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  createInvoice: (body: { purchaseOrderId: number; invoiceNumber: string; quantity: number; unitPrice: number; amount: number; documentReference?: string | null; tonnes?: number | null; pricePerTonne?: number | null }, signal?: AbortSignal) =>
    request<SupplierInvoice>('/finance/invoices', { method: 'POST', body, signal }),
  reviewInvoice: (id: number, notes?: string, signal?: AbortSignal) =>
    request<SupplierInvoice>(`/finance/invoices/${id}/review`, { method: 'POST', body: { notes: notes || null }, signal }),
  ceoDecision: (id: number, approve: boolean, notes: string, signal?: AbortSignal) =>
    request<SupplierInvoice>(`/finance/invoices/${id}/ceo-decision`, { method: 'POST', body: { approve, notes }, signal }),
  authorize: (id: number, notes?: string, signal?: AbortSignal) =>
    request<SupplierInvoice>(`/finance/invoices/${id}/authorize`, { method: 'POST', body: { notes: notes || null }, signal }),
  authorizations: (unpaidOnly = false, signal?: AbortSignal, query: PageQuery & { overdueOnly?: boolean } = {}) =>
    request<PaginatedResult<PaymentAuthorization>>('/finance/authorizations', { signal }, {
      ...pageQuery({ page: 1, pageSize: 100, ...query }), unpaidOnly, overdueOnly: query.overdueOnly,
    }),
  pay: (id: number, body: { method: string; externalReference?: string | null; evidenceReference?: string | null; cashAccountId?: number | null; mpesaChannel?: MpesaChannel | null; mpesaPaidTo?: string | null; transactionCost?: number | null }, signal?: AbortSignal) =>
    request<Payment>(`/finance/authorizations/${id}/pay`, { method: 'POST', body, signal }),
  cashTopUps: (projectId: number | null, signal?: AbortSignal) =>
    request<CashTopUpList>('/finance/cash-top-ups', { signal }, projectId === null ? {} : { projectId }),
  requestCashTopUp: (body: { projectId: number; cashAccountName: string; amount: number; method: string; externalReference?: string | null; notes?: string | null }, signal?: AbortSignal) =>
    request<CashTopUp>('/finance/cash-top-ups', { method: 'POST', body, signal }),
  decideCashTopUp: (id: number, body: { approve: boolean; notes?: string | null }, signal?: AbortSignal) =>
    request<CashTopUp>(`/finance/cash-top-ups/${id}/decision`, { method: 'POST', body, signal }),
  payments: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<Payment>>('/finance/payments', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  cashBook: (signal?: AbortSignal) => request<CashBook>('/finance/cash-book', { signal }),
  cashBookStatement: (filters: CashBookStatementFilters, signal?: AbortSignal) =>
    request<CashBookStatementDto>('/finance/cash-book/statement', { signal }, { ...filters }),
  controlEvents: (
    query: PageQuery & { projectId?: number; requisitionId?: number; chainKey?: string } = {},
    signal?: AbortSignal,
  ) => request<PaginatedResult<ControlEvent>>('/finance/control-events', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
}

export const fuelApi = {
  vehicles: (signal?: AbortSignal) => request<Vehicle[]>('/fuel/vehicles', { signal }),
  createVehicle: (body: { registrationNumber: string; name: string | null; ownership: VehicleOwnership; ownerName: string | null }, signal?: AbortSignal) =>
    request<Vehicle>('/fuel/vehicles', { method: 'POST', body, signal }),
  receipts: (filters: { month: string; projectId?: number | null; vehicleId?: number | null }, signal?: AbortSignal) =>
    request<FuelReceiptList>('/fuel/receipts', { signal }, {
      month: filters.month, projectId: filters.projectId ?? undefined, vehicleId: filters.vehicleId ?? undefined,
    }),
  record: (body: RecordFuelReceiptRequest, signal?: AbortSignal) =>
    request<FuelReceipt>('/fuel/receipts', { method: 'POST', body, signal }),
}

export const pettyCashApi = {
  list: (signal?: AbortSignal, query: PageQuery = {}) => request<PaginatedResult<PettyCashRequest>>('/finance/petty-cash', { signal }, pageQuery({ page: 1, pageSize: 100, ...query })),
  create: (body: { projectId: number; costCodeId: number; purpose: string; amount: number; neededByDate: string }, signal?: AbortSignal) =>
    request<PettyCashRequest>('/finance/petty-cash', { method: 'POST', body, signal }),
  decide: (id: number, body: { approve: boolean; amountApproved?: number | null; notes: string }, signal?: AbortSignal) =>
    request<PettyCashRequest>(`/finance/petty-cash/${id}/decision`, { method: 'POST', body, signal }),
  disburse: (id: number, body: { method: string; recipientName: string; recipientAcknowledgementReference: string; evidenceReference: string; cashAccountId?: number | null; mpesaChannel?: MpesaChannel | null; transactionCost?: number | null }, signal?: AbortSignal) =>
    request<PettyCashRequest>(`/finance/petty-cash/${id}/disburse`, { method: 'POST', body, signal }),
  confirmReceipt: (id: number, body: { amountReceived: number; notes?: string | null }, signal?: AbortSignal) =>
    request<PettyCashRequest>(`/finance/petty-cash/${id}/receipt-confirmation`, { method: 'POST', body, signal }),
  reconcile: (id: number, body: { amountSpent: number; amountReturned: number; evidenceReference: string; returnReference?: string | null; notes: string }, signal?: AbortSignal) =>
    request<PettyCashRequest>(`/finance/petty-cash/${id}/reconciliation`, { method: 'POST', body, signal }),
  reviewReconciliation: (id: number, body: { approve: boolean; notes: string }, signal?: AbortSignal) =>
    request<PettyCashRequest>(`/finance/petty-cash/${id}/reconciliation-decision`, { method: 'POST', body, signal }),
}

export const documentsApi = {
  uploadEvidence: (
    file: File,
    sourceType: string,
    sourceId: number,
    evidenceKind: string,
    signal?: AbortSignal,
  ) => {
    const formData = new FormData()
    formData.append('file', file)
    formData.append('sourceType', sourceType)
    formData.append('sourceId', String(sourceId))
    formData.append('evidenceKind', evidenceKind)
    return requestFormData<EvidenceDocument>('/evidence', formData, signal)
  },
  forSource: (sourceType: string, sourceId: number, signal?: AbortSignal) =>
    request<EvidenceDocument[]>(`/evidence/source/${encodeURIComponent(sourceType)}/${sourceId}`, { signal }),
  content: (documentId: string, signal?: AbortSignal) =>
    requestFile(`/evidence/${encodeURIComponent(documentId)}/content`, signal),
}

export interface PushSubscriptionJson {
  endpoint: string
  expirationTime: number | null
  keys: { p256dh: string; auth: string }
}

export const notificationsApi = {
  list: (signal?: AbortSignal, query: { page?: number; pageSize?: number; includeResolved?: boolean; unreadOnly?: boolean; actionOnly?: boolean } = {}) =>
    request<PaginatedResult<AppNotification>>('/notifications', { signal }, { page: 1, pageSize: 50, ...query }),
  unreadCount: (signal?: AbortSignal) => request<NotificationCount>('/notifications/unread-count', { signal }),
  markRead: (notificationId: number, signal?: AbortSignal) =>
    request<NotificationReadResult>(`/notifications/${notificationId}/read`, { method: 'POST', body: {}, signal }),
  markAllRead: (signal?: AbortSignal) =>
    request<NotificationReadResult>('/notifications/read-all', { method: 'POST', body: {}, signal }),
  opened: (notificationId: number, source: 'Push' | 'Bell' | 'Page', signal?: AbortSignal) =>
    requestWithoutResponse(`/notifications/${notificationId}/opened`, { method: 'POST', body: { source }, signal }),
  pushConfig: (signal?: AbortSignal) => request<PushConfig>('/notifications/push/config', { signal }),
  devices: (signal?: AbortSignal) => request<PushDevice[]>('/notifications/push/devices', { signal }),
  registerDevice: (subscription: PushSubscriptionJson, signal?: AbortSignal) =>
    request<{ deviceId: number }>('/notifications/push/devices', {
      method: 'POST',
      body: { endpoint: subscription.endpoint, expirationTime: subscription.expirationTime, keys: subscription.keys, deviceLabel: null },
      signal,
    }),
  syncDevice: (endpoint: string, signal?: AbortSignal) =>
    request<PushDeviceSync>('/notifications/push/devices/sync', { method: 'POST', body: { endpoint }, signal }),
  removeThisDevice: (endpoint: string, signingOut = false, signal?: AbortSignal) =>
    requestWithoutResponse(`/notifications/push/devices/remove${signingOut ? '?signOut=true' : ''}`, { method: 'POST', body: { endpoint }, signal }),
  removeDevice: (deviceId: number, signal?: AbortSignal) =>
    requestWithoutResponse(`/notifications/push/devices/${deviceId}`, { method: 'DELETE', signal }),
  sendTest: (signal?: AbortSignal) =>
    request<PushTestResult>('/notifications/push/test', { method: 'POST', body: {}, signal }),
  preferences: (signal?: AbortSignal) => request<NotificationPreferences>('/notifications/preferences', { signal }),
  setPreferences: (disabledCategories: string[], signal?: AbortSignal) =>
    request<NotificationPreferences>('/notifications/preferences', { method: 'PUT', body: { disabledCategories }, signal }),
}

export const tasksApi = {
  list: (query: { projectId?: number; overdueOnly?: boolean } = {}, signal?: AbortSignal) =>
    request<MyTasksResponse>('/my-tasks', { signal }, query),
}

export const openingPositionsApi = {
  list: (projectId?: number, signal?: AbortSignal) =>
    request<OpeningPosition[]>('/controls/opening-positions', { signal }, { projectId }),
  fromHistory: (projectId: number, asOfDate: string, signal?: AbortSignal) =>
    request<HistoricalOpeningStockLineDto[]>('/controls/opening-positions/from-history', { signal }, { projectId, asOfDate }),
  create: (payload: CreateOpeningPositionRequest, signal?: AbortSignal) =>
    request<OpeningPosition>('/controls/opening-positions', { method: 'POST', body: payload, signal }),
  verify: (id: number, approve: boolean, notes: string, signal?: AbortSignal) =>
    request<OpeningPosition>(`/controls/opening-positions/${id}/verify`, {
      method: 'POST', body: { approve, notes }, signal,
    }),
  decide: (id: number, approve: boolean, notes: string, signal?: AbortSignal) =>
    request<OpeningPosition>(`/controls/opening-positions/${id}/decision`, {
      method: 'POST', body: { approve, notes }, signal,
    }),
}

export const cashAccountsApi = {
  list: (projectId?: number, signal?: AbortSignal) =>
    request<CashAccount[]>('/controls/cash-accounts', { signal }, { projectId }),
}

export const custodyControlsApi = {
  resolveDispute: (materialIssueId: number, notes: string, evidenceReference?: string | null, signal?: AbortSignal) =>
    request<MaterialIssueDisputeResolution>(`/controls/custody/disputes/${materialIssueId}/resolve`, { method: 'POST', body: { notes, evidenceReference: evidenceReference || null }, signal }),
  returns: (projectId?: number, signal?: AbortSignal) =>
    request<MaterialReturn[]>('/controls/custody/returns', { signal }, { projectId }),
  createReturn: (payload: CreateMaterialReturnRequest, signal?: AbortSignal) =>
    request<MaterialReturn>('/controls/custody/returns', { method: 'POST', body: payload, signal }),
  receiveReturn: (
    id: number,
    payload: { accept: boolean; quantityAccepted: number; notes: string; evidenceReference?: string | null },
    signal?: AbortSignal,
  ) => request<MaterialReturn>(`/controls/custody/returns/${id}/receive`, { method: 'POST', body: payload, signal }),
  closeouts: (projectId?: number, signal?: AbortSignal) =>
    request<CustodyCloseout[]>('/controls/custody/closeouts', { signal }, { projectId }),
  submitCloseout: (payload: { materialIssueId: number; notes?: string | null; evidenceReference?: string | null }, signal?: AbortSignal) =>
    request<CustodyCloseout>('/controls/custody/closeouts', { method: 'POST', body: payload, signal }),
  reviewCloseout: (id: number, approve: boolean, notes: string, signal?: AbortSignal) =>
    request<CustodyCloseout>(`/controls/custody/closeouts/${id}/review`, { method: 'POST', body: { approve, notes }, signal }),
}

export const accountingPeriodsApi = {
  list: (projectId?: number, signal?: AbortSignal) =>
    request<OperationalPeriod[]>('/controls/periods', { signal }, { projectId }),
  create: (payload: CreateOperationalPeriodRequest, signal?: AbortSignal) =>
    request<OperationalPeriod>('/controls/periods', { method: 'POST', body: payload, signal }),
  submitClose: (id: number, notes: string, signal?: AbortSignal) =>
    request<OperationalPeriod>(`/controls/periods/${id}/submit-close`, { method: 'POST', body: { notes }, signal }),
  decide: (id: number, approve: boolean, notes: string, signal?: AbortSignal) =>
    request<OperationalPeriod>(`/controls/periods/${id}/decision`, {
      method: 'POST', body: { approve, notes }, signal,
    }),
  corrections: (projectId?: number, signal?: AbortSignal) =>
    request<ControlledCorrection[]>('/controls/corrections', { signal }, { projectId }),
  createCorrection: (payload: CreateControlledCorrectionRequest, signal?: AbortSignal) =>
    request<ControlledCorrection>('/controls/corrections', { method: 'POST', body: payload, signal }),
  decideCorrection: (id: number, approve: boolean, notes: string, signal?: AbortSignal) =>
    request<ControlledCorrection>(`/controls/corrections/${id}/decision`, {
    method: 'POST', body: { approve, notes }, signal,
  }),
}
