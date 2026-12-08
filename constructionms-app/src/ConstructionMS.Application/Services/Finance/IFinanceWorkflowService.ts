import type { PaginatedResult } from '@/ConstructionMS.Application/Common/PaginatedResult'
import type { CashBookStatementDto, CashBookStatementFilters } from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import type {
  AuthorizePaymentRequestDto,
  CashBookResponseDto,
  CashTopUpDecisionDto,
  CashTopUpListResponseDto,
  CashTopUpResponseDto,
  CeoInvoiceDecisionRequestDto,
  ControlEventResponseDto,
  CreateSupplierInvoiceRequestDto,
  ExecutePaymentRequestDto,
  PaymentAuthorizationResponseDto,
  PaymentResponseDto,
  RequestCashTopUpDto,
  ReviewInvoiceRequestDto,
  SupplierInvoiceResponseDto,
} from '@/ConstructionMS.Application/DTOs/Finance/FinanceDtos'

export interface IFinanceWorkflowService {
  getInvoicesAsync(page: number, pageSize: number, actorUserId: number, actorRole: string, projectId?: number | null, status?: string | null): Promise<PaginatedResult<SupplierInvoiceResponseDto>>
  createInvoiceAsync(request: CreateSupplierInvoiceRequestDto, actorUserId: number, actorRole: string): Promise<SupplierInvoiceResponseDto>
  reviewInvoiceAsync(id: number, request: ReviewInvoiceRequestDto, actorUserId: number, actorRole: string): Promise<SupplierInvoiceResponseDto>
  recordCeoDecisionAsync(id: number, request: CeoInvoiceDecisionRequestDto, actorUserId: number, actorRole: string): Promise<SupplierInvoiceResponseDto>
  authorizePaymentAsync(id: number, request: AuthorizePaymentRequestDto, actorUserId: number, actorRole: string): Promise<SupplierInvoiceResponseDto>
  getAuthorizationsAsync(page: number, pageSize: number, actorUserId: number, actorRole: string, unpaidOnly?: boolean, overdueOnly?: boolean): Promise<PaginatedResult<PaymentAuthorizationResponseDto>>
  executePaymentAsync(authorizationId: number, request: ExecutePaymentRequestDto, actorUserId: number, actorRole: string): Promise<PaymentResponseDto>
  getPaymentsAsync(page: number, pageSize: number, actorUserId: number, actorRole: string): Promise<PaginatedResult<PaymentResponseDto>>
  getCashBookAsync(actorUserId: number, actorRole: string): Promise<CashBookResponseDto>
  getCashBookStatementAsync(filters: CashBookStatementFilters, actorUserId: number, actorRole: string): Promise<CashBookStatementDto>
  getCashTopUpsAsync(actorUserId: number, actorRole: string, projectId?: number | null): Promise<CashTopUpListResponseDto>
  requestCashTopUpAsync(request: RequestCashTopUpDto, actorUserId: number, actorRole: string): Promise<CashTopUpResponseDto>
  decideCashTopUpAsync(id: number, request: CashTopUpDecisionDto, actorUserId: number, actorRole: string): Promise<CashTopUpResponseDto>
  getControlEventsAsync(
    page: number,
    pageSize: number,
    actorUserId: number,
    actorRole: string,
    projectId?: number | null,
    requisitionId?: number | null,
    chainKey?: string | null): Promise<PaginatedResult<ControlEventResponseDto>>
}
