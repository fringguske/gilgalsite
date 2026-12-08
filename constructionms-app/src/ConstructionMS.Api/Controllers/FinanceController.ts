import { INT_MAX, LONG_MAX, Pagination } from '@/ConstructionMS.Application/Common/Pagination'
import { ModelValidationError } from '@/ConstructionMS.Application/Common/Validation'
import { cashBookMonthPattern, currentCashBookMonth } from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import {
  AuthorizePaymentRequestDto,
  CashTopUpDecisionDto,
  CeoInvoiceDecisionRequestDto,
  CreateSupplierInvoiceRequestDto,
  ExecutePaymentRequestDto,
  RequestCashTopUpDto,
  ReviewInvoiceRequestDto,
} from '@/ConstructionMS.Application/DTOs/Finance/FinanceDtos'
import type { IFinanceWorkflowService } from '@/ConstructionMS.Application/Services/Finance/IFinanceWorkflowService'
import { ApiResponse } from '../Common/ApiResponse'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../Common/ControllerBase'

const ChainKeyPattern = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/

export class FinanceControllerImpl extends ControllerBase {
  constructor(private readonly finance: IFinanceWorkflowService) { super() }

  private page(): number {
    return this.queryInt('page', { defaultValue: 1, range: [1, INT_MAX] })
  }

  private pageSize(): number {
    return this.queryInt('pageSize', { defaultValue: Pagination.DefaultPageSize, range: [1, Pagination.MaxPageSize] })
  }

  async getInvoices(): Promise<ActionResult> {
    const page = this.page()
    const pageSize = this.pageSize()
    const projectId = this.queryInt('projectId', { defaultValue: null })
    const status = this.queryString('status')
    return this.ok(ApiResponse.ok(
      await this.finance.getInvoicesAsync(page, pageSize, this.currentUserId(), this.currentRole(), projectId, status)))
  }

  async createInvoice(): Promise<ActionResult> {
    const request = await this.fromBody(CreateSupplierInvoiceRequestDto)
    const result = await this.finance.createInvoiceAsync(request, this.currentUserId(), this.currentRole())
    return this.created(`/api/v1/finance/invoices/${result.id}`, ApiResponse.ok(result))
  }

  async reviewInvoice(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(ReviewInvoiceRequestDto)
    return this.ok(ApiResponse.ok(await this.finance.reviewInvoiceAsync(id, request, this.currentUserId(), this.currentRole())))
  }

  async ceoDecision(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(CeoInvoiceDecisionRequestDto)
    return this.ok(ApiResponse.ok(await this.finance.recordCeoDecisionAsync(id, request, this.currentUserId(), this.currentRole())))
  }

  async authorize(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(AuthorizePaymentRequestDto)
    return this.ok(ApiResponse.ok(await this.finance.authorizePaymentAsync(id, request, this.currentUserId(), this.currentRole())))
  }

  async getAuthorizations(): Promise<ActionResult> {
    const page = this.page()
    const pageSize = this.pageSize()
    const unpaidOnly = this.queryBool('unpaidOnly', false)
    const overdueOnly = this.queryBool('overdueOnly', false)
    return this.ok(ApiResponse.ok(
      await this.finance.getAuthorizationsAsync(page, pageSize, this.currentUserId(), this.currentRole(), unpaidOnly, overdueOnly)))
  }

  async pay(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(ExecutePaymentRequestDto)
    return this.ok(ApiResponse.ok(await this.finance.executePaymentAsync(id, request, this.currentUserId(), this.currentRole())))
  }

  async getPayments(): Promise<ActionResult> {
    const page = this.page()
    const pageSize = this.pageSize()
    return this.ok(ApiResponse.ok(
      await this.finance.getPaymentsAsync(page, pageSize, this.currentUserId(), this.currentRole())))
  }

  async getCashBook(): Promise<ActionResult> {
    return this.ok(ApiResponse.ok(await this.finance.getCashBookAsync(this.currentUserId(), this.currentRole())))
  }

  async getCashBookStatement(): Promise<ActionResult> {
    const month = this.queryString('month', { stringLength: [7, 7] }) ?? currentCashBookMonth()
    if (!cashBookMonthPattern.test(month)) {
      throw new ModelValidationError({ month: ['Enter a month in the form YYYY-MM.'] })
    }
    const projectId = this.queryInt('projectId', { defaultValue: null, range: [1, INT_MAX] })
    const cashAccountId = this.queryLong('cashAccountId', { defaultValue: null, range: [1, LONG_MAX] })
    return this.ok(ApiResponse.ok(await this.finance.getCashBookStatementAsync(
      { month, projectId, cashAccountId }, this.currentUserId(), this.currentRole())))
  }

  async getCashTopUps(): Promise<ActionResult> {
    const projectId = this.queryInt('projectId', { defaultValue: null, range: [1, INT_MAX] })
    return this.ok(ApiResponse.ok(await this.finance.getCashTopUpsAsync(this.currentUserId(), this.currentRole(), projectId)))
  }

  async requestCashTopUp(): Promise<ActionResult> {
    const request = await this.fromBody(RequestCashTopUpDto)
    const result = await this.finance.requestCashTopUpAsync(request, this.currentUserId(), this.currentRole())
    return this.created(`/api/v1/finance/cash-top-ups/${result.id}`, ApiResponse.ok(result))
  }

  async decideCashTopUp(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(CashTopUpDecisionDto)
    return this.ok(ApiResponse.ok(await this.finance.decideCashTopUpAsync(id, request, this.currentUserId(), this.currentRole())))
  }

  async getControlEvents(): Promise<ActionResult> {
    const page = this.page()
    const pageSize = this.pageSize()
    const projectId = this.queryInt('projectId', { defaultValue: null, range: [1, INT_MAX] })
    const requisitionId = this.queryInt('requisitionId', { defaultValue: null, range: [1, INT_MAX] })
    const chainKey = this.queryString('chainKey')
    if (chainKey !== null) {
      const messages: string[] = []
      if (chainKey.length > 80 || chainKey.length < 3) {
        messages.push('The field chainKey must be a string with a minimum length of 3 and a maximum length of 80.')
      }
      if (!ChainKeyPattern.test(chainKey)) {
        messages.push('Chain key must use the format PREFIX-ID, for example REQ-42 or TRF-7.')
      }
      if (messages.length > 0) throw new ModelValidationError({ chainKey: messages })
    }

    return this.ok(ApiResponse.ok(
      await this.finance.getControlEventsAsync(
        page, pageSize, this.currentUserId(), this.currentRole(), projectId, requisitionId, chainKey)))
  }
}

export const FinanceController: ControllerMetadata<FinanceControllerImpl> = {
  route: 'finance',
  create: services => new FinanceControllerImpl(services.financeWorkflowService),
  roles: ['Finance Officer', 'CEO', 'Auditor'],
  actions: [
    { method: 'GET', template: 'invoices', handler: c => c.getInvoices() },
    { method: 'POST', template: 'invoices', roles: ['Finance Officer'], handler: c => c.createInvoice() },
    { method: 'POST', template: 'invoices/{id:long}/review', roles: ['Finance Officer'], handler: c => c.reviewInvoice() },
    { method: 'POST', template: 'invoices/{id:long}/ceo-decision', roles: ['CEO'], handler: c => c.ceoDecision() },
    { method: 'POST', template: 'invoices/{id:long}/authorize', roles: ['CEO'], handler: c => c.authorize() },
    { method: 'GET', template: 'authorizations', roles: ['Finance Officer', 'CEO', 'Auditor'], handler: c => c.getAuthorizations() },
    { method: 'POST', template: 'authorizations/{id:long}/pay', roles: ['Finance Officer', 'CEO'], handler: c => c.pay() },
    { method: 'GET', template: 'payments', roles: ['Finance Officer', 'CEO', 'Auditor'], handler: c => c.getPayments() },
    { method: 'GET', template: 'cash-book', roles: ['CEO', 'Auditor', 'Finance Officer'], handler: c => c.getCashBook() },
    { method: 'GET', template: 'cash-book/statement', handler: c => c.getCashBookStatement() },
    { method: 'GET', template: 'cash-top-ups', roles: ['Finance Officer', 'CEO', 'Auditor'], handler: c => c.getCashTopUps() },
    { method: 'POST', template: 'cash-top-ups', roles: ['Finance Officer'], handler: c => c.requestCashTopUp() },
    { method: 'POST', template: 'cash-top-ups/{id:long}/decision', roles: ['CEO'], handler: c => c.decideCashTopUp() },
    { method: 'GET', template: 'control-events', roles: ['CEO', 'Auditor'], handler: c => c.getControlEvents() },
  ],
}
