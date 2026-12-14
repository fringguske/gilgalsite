import { randomUUID } from 'node:crypto'
import { and, asc, count, desc, eq, exists, inArray, isNotNull, lt, not, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  ArgumentError,
  InvalidOperationError,
  KeyNotFoundError,
  UnauthorizedAccessError,
} from '@/ConstructionMS.Application/Common/Exceptions'
import { TripsLabel, TripsUnit, tonnesText } from '@/ConstructionMS.Application/Materials/Trips'
import { dec, formatNumber, roundAwayFromZero, sum, toNumber, type Decimal } from '@/ConstructionMS.Application/Common/Money'
import { INT_MAX, Pagination } from '@/ConstructionMS.Application/Common/Pagination'
import { mpesaChannelLabels, settleMpesaCharge } from '@/ConstructionMS.Application/Finance/MpesaCharges'
import { createPaginatedResult, type PaginatedResult } from '@/ConstructionMS.Application/Common/PaginatedResult'
import { taskDueMilliseconds, type TaskInboxOptions } from '@/ConstructionMS.Application/Configuration/TaskInboxOptions'
import type { CashBookStatementDto, CashBookStatementFilters } from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import type {
  AuthorizePaymentRequestDto,
  BudgetReleaseDto,
  CashBookEntryResponseDto,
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
import type { IActorRoleResolver } from '@/ConstructionMS.Application/Services/Auth/IActorRoleResolver'
import type { IFinanceWorkflowService } from '@/ConstructionMS.Application/Services/Finance/IFinanceWorkflowService'
import {
  ActiveInvoiceStatuses,
  InvoiceStatuses,
  PettyCashReconciliationStatuses,
  PettyCashStatuses,
} from '@/ConstructionMS.Domain/Entities/FinanceEntities'
import { TechnicalAcceptanceOutcomes } from '@/ConstructionMS.Domain/Entities/InventoryEntities'
import { PurchaseOrderWorkflowStates } from '@/ConstructionMS.Domain/Entities/PurchaseOrderWorkflowStates'
import { InputNormalizer } from '../../Common/InputNormalizer'
import { PurchaseOrderInvariant } from '../../Common/PurchaseOrderInvariant'
import { orderUnit } from '../../Data/OrderUnit'
import { IsolationLevel, type AppDbContext, type DbExecutor } from '../../Data/AppDbContext'
import {
  cashAccounts,
  cashLedgerEntries,
  cashTopUps,
  controlEvents,
  costCodes,
  fuelReceipts,
  goodsReceipts,
  materials,
  paymentAuthorizations,
  paymentReceipts,
  payments,
  pettyCashDisbursements,
  pettyCashReconciliations,
  pettyCashRequests,
  projectBudgets,
  projects,
  purchaseOrderEvents,
  purchaseOrderLines,
  purchaseOrders,
  requisitionApprovalEvents,
  requisitions,
  sourcingRoundEvents,
  sourcingRounds,
  supplierInvoices,
  supplierQuotes,
  suppliers,
  userProjectAssignments,
  users,
  vehicles,
} from '../../Data/schema'
import { ControlEventWriter } from '../ControlEventWriter'
import { budgetReleaseStatesAsync, lockBudgetReleaseAsync, requireWithinBudget, type BudgetReleaseState } from './BudgetRelease'
import { readCashBookStatement } from './CashBookStatementReader'

type SupplierInvoiceRow = typeof supplierInvoices.$inferSelect
type PaymentAuthorizationRow = typeof paymentAuthorizations.$inferSelect
type CashAccountRow = typeof cashAccounts.$inferSelect

const Serializable = { isolationLevel: IsolationLevel.Serializable } as const

const capturedByUser = alias(users, 'captured_by_user')
const topUpRequester = alias(users, 'top_up_requester')
const topUpDecider = alias(users, 'top_up_decider')
const TopUpMethods = new Set(['BankTransfer', 'MPesa', 'Cheque', 'Cash'])
const reviewedByUser = alias(users, 'reviewed_by_user')

/** A supplier invoice with the navigations InvoiceQuery() included. */
interface LoadedInvoice {
  invoice: SupplierInvoiceRow
  purchaseOrderNumber: string
  requisitionId: number
  projectName: string
  supplierName: string
  capturedByName: string
  reviewedByName: string | null
  lines: InvoiceLine[]
  receipts: { acceptedQuantity: number; acceptedTonnes: number | null; latestOutcome: string | null }[]
}

export class FinanceWorkflowService implements IFinanceWorkflowService {
  static readonly CeoExceptionThreshold = 500_000

  private readonly events: ControlEventWriter

  constructor(
    private readonly db: AppDbContext,
    private readonly roles: IActorRoleResolver,
    private readonly taskInboxOptions: () => TaskInboxOptions,
  ) {
    this.events = new ControlEventWriter(db)
  }

  async getInvoicesAsync(
    page: number,
    pageSize: number,
    actorUserId: number,
    actorRole: string,
    projectId: number | null = null,
    status: string | null = null,
  ): Promise<PaginatedResult<SupplierInvoiceResponseDto>> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO', 'Auditor')
    const filter = and(
      await this.projectScope(actorUserId, actorRole, supplierInvoices.projectId),
      projectId !== null ? eq(supplierInvoices.projectId, projectId) : undefined,
      status !== null && status.trim() !== '' ? eq(supplierInvoices.status, status.trim()) : undefined)
    const pagination = Pagination.normalize(page, pageSize)
    const total = await countRows(this.db.select({ value: count() }).from(supplierInvoices).where(filter))
    const items = await loadInvoicesAsync(this.db, filter, {
      orderBy: [desc(supplierInvoices.capturedAt), desc(supplierInvoices.id)],
      offset: pagination.offset,
      limit: pagination.pageSize,
    })
    return pageOf(items.map(item => toInvoiceDto(item, null, null)), total, pagination.page, pagination.pageSize)
  }

  async createInvoiceAsync(
    request: CreateSupplierInvoiceRequestDto,
    actorUserId: number,
    actorRole: string,
  ): Promise<SupplierInvoiceResponseDto> {
    await this.requireRoleAsync(actorUserId, actorRole, 'Finance Officer')
    const invoiceNumber = InputNormalizer.requiredText(request.invoiceNumber, 'InvoiceNumber', 1, 100).toUpperCase()
    const quantity = InputNormalizer.positive(request.quantity, 'Quantity', 18, 3)
    const unitPrice = InputNormalizer.positive(request.unitPrice, 'UnitPrice', 18, 2)
    const amount = InputNormalizer.positive(request.amount, 'Amount', 18, 2)
    const document = InputNormalizer.optionalText(request.documentReference, 'DocumentReference', 500)
    const tonnes = request.tonnes == null ? null : InputNormalizer.positive(request.tonnes, 'Tonnes', 18, 3)
    const pricePerTonne = request.pricePerTonne == null ? null : InputNormalizer.positive(request.pricePerTonne, 'PricePerTonne', 18, 2)
    const invoiceId = await this.db.transaction(async (tx) => {
      const order = singleOrDefault(await tx
        .select()
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, request.purchaseOrderId))
        .limit(2))
      if (order === null) throw new KeyNotFoundError('The purchase order was not found.')
      if (order.status !== PurchaseOrderWorkflowStates.Issued) {
        throw new InvalidOperationError('An invoice can be captured only for an issued purchase order.')
      }
      await this.requireProjectAccessAsync(tx, actorUserId, order.projectId)
      const lines = await tx
        .select()
        .from(purchaseOrderLines)
        .where(eq(purchaseOrderLines.purchaseOrderId, order.id))
        .orderBy(asc(purchaseOrderLines.id))
      const line = PurchaseOrderInvariant.requireSingleLine({ lines })
      const receipts = await loadReceiptOutcomesAsync(tx, [order.id])
      const acceptedQuantity = quantityEligibleForInvoice(receipts)
      if (!acceptedQuantity.eq(line.quantity)) {
        throw new InvalidOperationError(
          'The full purchase-order quantity must be accepted by Stores before its supplier invoice can enter Finance review.')
      }
      // An order in trips: the invoice gives its tonnes, and its price per tonne when priced per tonne.
      const [terms] = await tx
        .select({ quantityUnit: requisitions.quantityUnit, priceBasis: supplierQuotes.priceBasis, pricePerTonne: supplierQuotes.pricePerTonne })
        .from(purchaseOrders)
        .innerJoin(requisitions, eq(purchaseOrders.requisitionId, requisitions.id))
        .innerJoin(supplierQuotes, eq(purchaseOrders.supplierQuoteId, supplierQuotes.id))
        .where(eq(purchaseOrders.id, order.id))
        .limit(1)
      const tripLine = { ...line, quantityUnit: terms?.quantityUnit ?? null, priceBasis: terms?.priceBasis ?? null, pricePerTonne: terms?.pricePerTonne ?? null }
      const byTrip = tripLine.quantityUnit === TripsUnit
      const perTonne = chargedPerTonne(tripLine)
      if (byTrip && tonnes === null) throw new ArgumentError('Enter the tonnes on the invoice.', 'Tonnes')
      if (!byTrip && tonnes !== null) throw new ArgumentError('Tonnes are entered only for an order in trips.', 'Tonnes')
      if (perTonne && pricePerTonne === null) throw new ArgumentError('Enter the price per tonne on the invoice.', 'PricePerTonne')
      if (!perTonne && pricePerTonne !== null) throw new ArgumentError('This order was priced per trip, not per tonne.', 'PricePerTonne')
      // Priced per tonne, the order's unit price is only the estimate per trip; the invoice keeps it alongside.
      const invoiceUnitPrice = perTonne ? line.unitPrice : unitPrice
      const figures = { quantity, unitPrice: invoiceUnitPrice, amount, tonnes, pricePerTonne }
      // The three-way match runs as the invoice is entered. An invoice that does not match is
      // not saved, so a typing mistake can be corrected without using up the invoice number.
      const comparison = compareInvoice(figures, tripLine, acceptedQuantity)
      const differences = invoiceDifferences(figures, tripLine, acceptedQuantity, comparison)
      if (differences.length > 0) {
        throw new InvalidOperationError(
          `The invoice does not match: ${differences.join('; ')}. Check the figures, or ask the supplier for a corrected invoice.`)
      }
      const [live] = await tx
        .select({ id: supplierInvoices.id })
        .from(supplierInvoices)
        .where(and(
          eq(supplierInvoices.purchaseOrderId, order.id),
          inArray(supplierInvoices.status, ActiveInvoiceStatuses)))
        .limit(1)
      if (live) throw new InvalidOperationError('This purchase order already has a live supplier invoice.')
      const [duplicate] = await tx
        .select({ id: supplierInvoices.id })
        .from(supplierInvoices)
        .where(and(
          eq(supplierInvoices.supplierId, order.supplierId),
          eq(supplierInvoices.invoiceNumber, invoiceNumber),
          eq(supplierInvoices.purchaseOrderId, order.id)))
        .limit(1)
      // One invoice letter may list several materials, so the number may repeat across this supplier's orders.
      if (duplicate) throw new InvalidOperationError('That invoice number is already recorded for this item.')
      const now = new Date()
      const [invoice] = await tx
        .insert(supplierInvoices)
        .values({
          invoiceNumber,
          purchaseOrderId: order.id,
          projectId: order.projectId,
          supplierId: order.supplierId,
          quantity,
          unitPrice: invoiceUnitPrice,
          amount,
          documentReference: document,
          capturedByUserId: actorUserId,
          capturedAt: now,
          status: InvoiceStatuses.PendingReview,
          tonnes,
          pricePerTonne,
        })
        .returning()
      await this.events.appendAsync({
        chainKey: chain(order.requisitionId),
        requisitionId: order.requisitionId,
        projectId: order.projectId,
        entityType: 'SupplierInvoice',
        entityId: invoice!.id,
        referenceNumber: invoice!.invoiceNumber,
        eventType: 'InvoiceCaptured',
        actorUserId,
        actorRole,
        details: byTrip
          ? { quantity, unit: TripsUnit, unitPrice: invoiceUnitPrice, amount, tonnes, pricePerTonne, document }
          : { quantity, unitPrice, amount, document },
        occurredAt: now,
      }, tx)
      const matchNote = byTrip ? `${AutomaticMatchNote} ${tonnesNote(tonnes!, deliveredTonnesOf(receipts))}` : AutomaticMatchNote
      await this.recordMatchAsync(
        tx, invoice!, acceptedQuantity, comparison, order.requisitionId, actorUserId, actorRole, matchNote, now)
      return invoice!.id
    }, Serializable)
    return await this.loadInvoiceAsync(invoiceId)
  }

  async reviewInvoiceAsync(
    id: number,
    request: ReviewInvoiceRequestDto,
    actorUserId: number,
    actorRole: string,
  ): Promise<SupplierInvoiceResponseDto> {
    await this.requireRoleAsync(actorUserId, actorRole, 'Finance Officer')
    const notes = InputNormalizer.optionalText(request.notes, 'Notes', 1_000)
    await this.db.transaction(async (tx) => {
      const invoice = await findInvoiceAsync(tx, id)
      if (invoice.status !== InvoiceStatuses.PendingReview) throw new InvalidOperationError('Only a pending invoice can be matched.')
      // The Finance Officer records and matches the invoice; the CEO's approval is the independent check.
      await this.requireProjectAccessAsync(tx, actorUserId, invoice.projectId)
      const [order] = await tx
        .select({ requisitionId: purchaseOrders.requisitionId })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, invoice.purchaseOrderId))
        .limit(1)
      const lines = await tx
        .select()
        .from(purchaseOrderLines)
        .where(eq(purchaseOrderLines.purchaseOrderId, invoice.purchaseOrderId))
        .orderBy(asc(purchaseOrderLines.id))
      const line = PurchaseOrderInvariant.requireSingleLine({ lines })
      const accepted = quantityEligibleForInvoice(await loadReceiptOutcomesAsync(tx, [invoice.purchaseOrderId]))
      if (!accepted.eq(line.quantity)) {
        throw new InvalidOperationError(
          'The full purchase-order quantity must be accepted by Stores before Finance can complete the match.')
      }
      // Invoices waiting here were entered before orders in trips existed, so they are matched as before.
      const plainLine = { ...line, quantityUnit: null, priceBasis: null, pricePerTonne: null }
      await this.recordMatchAsync(tx, invoice, accepted, compareInvoice(invoice, plainLine, accepted),
        order!.requisitionId, actorUserId, actorRole, notes, new Date())
    }, Serializable)
    return await this.loadInvoiceAsync(id)
  }

  /**
   * Records a three-way match result. A matched invoice is ready to pay straight away: the CEO approved the spend
   * when he approved the order, and an invoice is matched only when it agrees with that order and with what Stores
   * accepted. There is no second CEO approval for the payment.
   */
  private async recordMatchAsync(
    tx: DbExecutor,
    invoice: SupplierInvoiceRow,
    accepted: Decimal,
    comparison: InvoiceComparison,
    requisitionId: number,
    actorUserId: number,
    actorRole: string,
    notes: string | null,
    now: Date,
  ): Promise<void> {
    const { quantityMatches, priceMatches, amountMatches } = comparison
    const allMatch = quantityMatches && priceMatches && amountMatches
    const status = !allMatch ? InvoiceStatuses.Mismatch : InvoiceStatuses.Authorized
    await tx
      .update(supplierInvoices)
      .set({
        receivedQuantitySnapshot: toNumber(accepted),
        reviewedByUserId: actorUserId,
        reviewedAt: now,
        matchNotes: notes,
        status,
      })
      .where(eq(supplierInvoices.id, invoice.id))
    await this.events.appendAsync({
      chainKey: chain(requisitionId),
      requisitionId,
      projectId: invoice.projectId,
      entityType: 'SupplierInvoice',
      entityId: invoice.id,
      referenceNumber: invoice.invoiceNumber,
      eventType: allMatch ? 'InvoiceMatched' : 'InvoiceMismatch',
      actorUserId,
      actorRole,
      details: { quantityMatches, priceMatches, amountMatches, accepted: toNumber(accepted), notes },
      occurredAt: now,
    }, tx)
    if (allMatch) {
      const authorization = await insertAuthorizationAsync(tx, invoice, actorUserId, MatchedOrderAuthorityNote, now)
      await this.appendAuthorizedEventAsync(tx, authorization, invoice, requisitionId, actorUserId, actorRole, MatchedOrderAuthorityNote, now)
    }
  }

  async recordCeoDecisionAsync(
    id: number,
    request: CeoInvoiceDecisionRequestDto,
    actorUserId: number,
    actorRole: string,
  ): Promise<SupplierInvoiceResponseDto> {
    await this.requireRoleAsync(actorUserId, actorRole, 'CEO')
    const notes = InputNormalizer.requiredText(request.notes, 'Notes', 3, 1_000)
    await this.db.transaction(async (tx) => {
      const invoice = await findInvoiceAsync(tx, id)
      if (invoice.status !== InvoiceStatuses.AwaitingCeoApproval) {
        throw new InvalidOperationError('This invoice is not awaiting a CEO exception decision.')
      }
      if (invoice.reviewedByUserId === actorUserId || invoice.capturedByUserId === actorUserId) {
        throw new UnauthorizedAccessError('The source or Finance reviewer cannot make the CEO exception decision.')
      }
      const requisitionId = await purchaseOrderRequisitionIdAsync(tx, invoice.purchaseOrderId)
      const now = new Date()
      // The CEO exception decision records the payment authority directly; Finance then executes it.
      await tx
        .update(supplierInvoices)
        .set({
          ceoDecisionByUserId: actorUserId,
          ceoDecision: request.approve ? 'Approved' : 'Rejected',
          ceoDecisionNotes: notes,
          ceoDecisionAt: now,
          status: request.approve ? InvoiceStatuses.Authorized : InvoiceStatuses.Rejected,
        })
        .where(eq(supplierInvoices.id, invoice.id))
      await this.events.appendAsync({
        chainKey: chain(requisitionId),
        requisitionId,
        projectId: invoice.projectId,
        entityType: 'SupplierInvoice',
        entityId: invoice.id,
        referenceNumber: invoice.invoiceNumber,
        eventType: request.approve ? 'CeoExceptionApproved' : 'CeoExceptionRejected',
        actorUserId,
        actorRole,
        details: { notes },
        occurredAt: now,
      }, tx)
      if (request.approve) {
        const authorization = await insertAuthorizationAsync(tx, invoice, actorUserId, notes, now)
        await this.appendAuthorizedEventAsync(tx, authorization, invoice, requisitionId, actorUserId, actorRole, notes, now)
      }
    }, Serializable)
    return await this.loadInvoiceAsync(id)
  }

  async authorizePaymentAsync(
    id: number,
    request: AuthorizePaymentRequestDto,
    actorUserId: number,
    actorRole: string,
  ): Promise<SupplierInvoiceResponseDto> {
    await this.requireRoleAsync(actorUserId, actorRole, 'CEO')
    const notes = InputNormalizer.optionalText(request.notes, 'Notes', 1_000)
    await this.db.transaction(async (tx) => {
      const invoice = await findInvoiceAsync(tx, id)
      if (invoice.status !== InvoiceStatuses.ReadyForAuthorization) {
        throw new InvalidOperationError('The invoice has not passed all required matching and exception checks.')
      }
      if (invoice.reviewedByUserId === actorUserId) {
        throw new UnauthorizedAccessError('The Finance reviewer cannot authorize the resulting payment.')
      }
      await this.requireProjectAccessAsync(tx, actorUserId, invoice.projectId)
      const requisitionId = await purchaseOrderRequisitionIdAsync(tx, invoice.purchaseOrderId)
      const now = new Date()
      const authorization = await insertAuthorizationAsync(tx, invoice, actorUserId, notes, now)
      await tx
        .update(supplierInvoices)
        .set({ status: InvoiceStatuses.Authorized })
        .where(eq(supplierInvoices.id, invoice.id))
      await this.appendAuthorizedEventAsync(tx, authorization, invoice, requisitionId, actorUserId, actorRole, notes, now)
    }, Serializable)
    return await this.loadInvoiceAsync(id)
  }

  async getAuthorizationsAsync(
    page: number,
    pageSize: number,
    actorUserId: number,
    actorRole: string,
    unpaidOnly = false,
    overdueOnly = false,
  ): Promise<PaginatedResult<PaymentAuthorizationResponseDto>> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO', 'Auditor')
    // Use the Finance Officer's payment execution deadline for unpaid authorizations.
    const cutoff = overdueOnly
      ? new Date(Date.now() - taskDueMilliseconds(this.taskInboxOptions(), { urgent: true }))
      : null
    const filter = and(
      await this.projectScope(actorUserId, actorRole, supplierInvoices.projectId),
      cutoff ? lt(paymentAuthorizations.authorizedAt, cutoff) : undefined,
      unpaidOnly || overdueOnly
        ? not(exists(this.db
          .select({ one: sql`1` })
          .from(payments)
          .where(eq(payments.paymentAuthorizationId, paymentAuthorizations.id))))
        : undefined)
    const pagination = Pagination.normalize(page, pageSize)
    const total = await countRows(this.db
      .select({ value: count() })
      .from(paymentAuthorizations)
      .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
      .where(filter))
    const items = await loadAuthorizationsAsync(this.db, filter, {
      orderBy: [desc(paymentAuthorizations.authorizedAt), desc(paymentAuthorizations.id)],
      offset: pagination.offset,
      limit: pagination.pageSize,
    })
    return pageOf(items, total, pagination.page, pagination.pageSize)
  }

  async executePaymentAsync(
    authorizationId: number,
    request: ExecutePaymentRequestDto,
    actorUserId: number,
    actorRole: string,
  ): Promise<PaymentResponseDto> {
    // The Finance Officer pays approved invoices; the CEO can also record a payment he made himself.
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO')
    const method = InputNormalizer.requiredText(request.method, 'Method', 1, 30)
    if (method !== 'BankTransfer' && method !== 'MPesa' && method !== 'Cheque' && method !== 'Cash') {
      throw new ArgumentError('Payment method must be BankTransfer, MPesa, Cheque, or Cash.')
    }
    const givenReference = InputNormalizer.optionalText(request.externalReference, 'ExternalReference', 100)?.toUpperCase() ?? null
    const evidence = InputNormalizer.optionalText(request.evidenceReference, 'EvidenceReference', 500)
    const mpesaPaidTo = method === 'MPesa' ? InputNormalizer.optionalText(request.mpesaPaidTo, 'MpesaPaidTo', 120) : null
    const paymentId = await this.db.transaction(async (tx) => {
      const authorization = singleOrDefault(await tx
        .select({
          authorization: paymentAuthorizations,
          invoice: supplierInvoices,
          requisitionId: purchaseOrders.requisitionId,
        })
        .from(paymentAuthorizations)
        .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
        .innerJoin(purchaseOrders, eq(supplierInvoices.purchaseOrderId, purchaseOrders.id))
        .where(eq(paymentAuthorizations.id, authorizationId))
        .limit(2))
      if (authorization === null) throw new KeyNotFoundError('The payment authorization was not found.')
      const invoice = authorization.invoice
      if (invoice.status !== InvoiceStatuses.Authorized) {
        throw new InvalidOperationError('This authorization is not available for payment.')
      }
      await this.requireProjectAccessAsync(tx, actorUserId, invoice.projectId)
      const mpesa = settleMpesaCharge(method, request.mpesaChannel, authorization.authorization.amount, request.transactionCost)
      // The cash account must hold the payment and its M-Pesa charge.
      const cashAccount = await resolveCashAccountForPostingAsync(
        tx, invoice.projectId, request.cashAccountId, toNumber(dec(authorization.authorization.amount).plus(mpesa.charge)))
      const [alreadyPaid] = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(eq(payments.paymentAuthorizationId, authorization.authorization.id))
        .limit(1)
      if (alreadyPaid) throw new InvalidOperationError('This authorization has already been paid.')
      if (givenReference !== null) {
        const [paymentReference] = await tx
          .select({ id: payments.id })
          .from(payments)
          .where(eq(payments.externalReference, givenReference))
          .limit(1)
        const [pettyCashReference] = paymentReference
          ? [paymentReference]
          : await tx
            .select({ id: pettyCashDisbursements.id })
            .from(pettyCashDisbursements)
            .where(eq(pettyCashDisbursements.externalReference, givenReference))
            .limit(1)
        if (pettyCashReference) throw new InvalidOperationError('That external payment reference is already recorded.')
      }
      const now = new Date()
      const paymentNumber = reference('PAY', now)
      const [payment] = await tx
        .insert(payments)
        .values({
          paymentNumber,
          paymentAuthorizationId: authorization.authorization.id,
          amount: authorization.authorization.amount,
          method,
          // The column must be filled and unique, so a payment without a bank, M-Pesa or cheque
          // reference records its own (unique) payment number instead.
          externalReference: givenReference ?? paymentNumber.toUpperCase(),
          evidenceReference: evidence,
          paidByUserId: actorUserId,
          paidAt: now,
          mpesaChannel: mpesa.channel,
          mpesaPaidTo,
          transactionCost: mpesa.charge,
        })
        .returning()
      await tx.update(supplierInvoices).set({ status: InvoiceStatuses.Paid }).where(eq(supplierInvoices.id, invoice.id))
      if (cashAccount !== null) {
        const afterPayment = dec(cashAccount.balance).minus(payment!.amount)
        const balance = afterPayment.minus(mpesa.charge)
        await tx
          .update(cashAccounts)
          .set({ balance: toNumber(balance), updatedAt: now })
          .where(eq(cashAccounts.id, cashAccount.id))
        await tx.insert(cashLedgerEntries).values({
          entryNumber: reference('CASH', now),
          cashAccountId: cashAccount.id,
          projectId: invoice.projectId,
          amountDelta: toNumber(dec(payment!.amount).negated()),
          balanceAfter: toNumber(afterPayment),
          entryType: 'SupplierPayment',
          referenceType: 'Payment',
          referenceId: payment!.id,
          referenceNumber: payment!.paymentNumber,
          postedByUserId: actorUserId,
          postedAt: now,
          notes: `Supplier invoice ${invoice.invoiceNumber}`,
        })
        if (mpesa.charge > 0) {
          await tx.insert(cashLedgerEntries).values({
            entryNumber: reference('CASH', now),
            cashAccountId: cashAccount.id,
            projectId: invoice.projectId,
            amountDelta: toNumber(dec(mpesa.charge).negated()),
            balanceAfter: toNumber(balance),
            entryType: 'TransactionCost',
            referenceType: 'Payment',
            referenceId: payment!.id,
            referenceNumber: payment!.paymentNumber,
            postedByUserId: actorUserId,
            postedAt: now,
            notes: `M-Pesa ${mpesaChannelLabels[mpesa.channel!]} charge`,
          })
        }
      }
      const [receipt] = await tx
        .insert(paymentReceipts)
        .values({
          receiptNumber: reference('RCT', now),
          paymentId: payment!.id,
          amount: payment!.amount,
          issuedByUserId: actorUserId,
          issuedAt: now,
        })
        .returning()
      await this.events.appendAsync({
        chainKey: chain(authorization.requisitionId),
        requisitionId: authorization.requisitionId,
        projectId: invoice.projectId,
        entityType: 'Payment',
        entityId: payment!.id,
        referenceNumber: payment!.paymentNumber,
        eventType: 'PaymentExecuted',
        actorUserId,
        actorRole,
        details: {
          Amount: payment!.amount,
          method,
          mpesaChannel: mpesa.channel,
          mpesaPaidTo,
          transactionCost: mpesa.charge,
          externalReference: givenReference,
          ReceiptNumber: receipt!.receiptNumber,
          evidence,
          cashAccountId: cashAccount?.id ?? null,
          cashAccountName: cashAccount?.name ?? null,
        },
        occurredAt: now,
      }, tx)
      return payment!.id
    }, Serializable)
    const [payment] = await loadPaymentsAsync(this.db, eq(payments.id, paymentId), { limit: 2 })
    if (!payment) throw new InvalidOperationError('No matching record was found.')
    return payment
  }

  async getPaymentsAsync(
    page: number,
    pageSize: number,
    actorUserId: number,
    actorRole: string,
  ): Promise<PaginatedResult<PaymentResponseDto>> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO', 'Auditor')
    const filter = await this.projectScope(actorUserId, actorRole, supplierInvoices.projectId)
    const pagination = Pagination.normalize(page, pageSize)
    const total = await countRows(this.db
      .select({ value: count() })
      .from(payments)
      .innerJoin(paymentAuthorizations, eq(payments.paymentAuthorizationId, paymentAuthorizations.id))
      .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
      .where(filter))
    const items = await loadPaymentsAsync(this.db, filter, {
      orderBy: [desc(payments.paidAt), desc(payments.id)],
      offset: pagination.offset,
      limit: pagination.pageSize,
    })
    return pageOf(items, total, pagination.page, pagination.pageSize)
  }

  async getCashBookStatementAsync(filters: CashBookStatementFilters, actorUserId: number, actorRole: string): Promise<CashBookStatementDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'CEO', 'Auditor', 'Finance Officer')
    return readCashBookStatement(this.db, filters, await this.projectScope(actorUserId, actorRole, projects.id))
  }

  async getCashBookAsync(actorUserId: number, actorRole: string): Promise<CashBookResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'CEO', 'Auditor', 'Finance Officer')

    // CEO and Auditor see every project; a Finance Officer sees only assigned projects.
    const projectRows = await this.db
      .select({ id: projects.id, name: projects.name, budget: projects.budget })
      .from(projects)
      .where(await this.projectScope(actorUserId, actorRole, projects.id))
      .orderBy(asc(projects.id))
    const projectIds = projectRows.map(item => item.id)
    if (projectIds.length === 0) {
      return { generatedAt: new Date(), projects: [] }
    }

    const budgetRevisions = await this.db
      .select({ projectId: projectBudgets.projectId, approvedAmount: projectBudgets.approvedAmount })
      .from(projectBudgets)
      .where(inArray(projectBudgets.projectId, projectIds))
      .orderBy(desc(projectBudgets.createdAt), desc(projectBudgets.id))
    const budgets = new Map<number, number>()
    for (const revision of budgetRevisions) {
      if (!budgets.has(revision.projectId)) budgets.set(revision.projectId, revision.approvedAmount)
    }

    const supplierRows = await this.db
      .select({
        projectId: supplierInvoices.projectId,
        amount: payments.amount,
        transactionCost: payments.transactionCost,
        supplierName: suppliers.name,
        invoiceNumber: supplierInvoices.invoiceNumber,
        materialName: sql<string | null>`(
          SELECT material."Name" FROM "PurchaseOrderLines" AS line
          INNER JOIN "Materials" AS material ON material."Id" = line."MaterialId"
          WHERE line."PurchaseOrderId" = ${supplierInvoices.purchaseOrderId}
          LIMIT 1)`,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .innerJoin(paymentAuthorizations, eq(payments.paymentAuthorizationId, paymentAuthorizations.id))
      .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
      .innerJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
      .where(inArray(supplierInvoices.projectId, projectIds))

    const pettyCashRows = await this.db
      .select({
        projectId: pettyCashRequests.projectId,
        amountExpensed: pettyCashReconciliations.amountExpensed,
        amountSpent: pettyCashReconciliations.amountSpent,
        purpose: pettyCashRequests.purpose,
        costCodeName: costCodes.name,
        reviewedAt: pettyCashReconciliations.reviewedAt,
        submittedAt: pettyCashReconciliations.submittedAt,
      })
      .from(pettyCashReconciliations)
      .innerJoin(pettyCashRequests, eq(pettyCashReconciliations.pettyCashRequestId, pettyCashRequests.id))
      .innerJoin(costCodes, eq(pettyCashRequests.costCodeId, costCodes.id))
      .where(and(
        eq(pettyCashReconciliations.status, PettyCashReconciliationStatuses.Approved),
        inArray(pettyCashRequests.projectId, projectIds)))

    const siteCashRows = await this.db
      .select({
        projectId: pettyCashRequests.projectId,
        amount: pettyCashDisbursements.amount,
        purpose: pettyCashRequests.purpose,
        recipientName: pettyCashDisbursements.recipientName,
        disbursedAt: pettyCashDisbursements.disbursedAt,
      })
      .from(pettyCashDisbursements)
      .innerJoin(pettyCashRequests, eq(pettyCashDisbursements.pettyCashRequestId, pettyCashRequests.id))
      .where(and(
        not(exists(this.db
          .select({ one: sql`1` })
          .from(pettyCashReconciliations)
          .where(and(
            eq(pettyCashReconciliations.pettyCashRequestId, pettyCashRequests.id),
            eq(pettyCashReconciliations.status, PettyCashReconciliationStatuses.Approved))))),
        inArray(pettyCashRequests.projectId, projectIds)))

    const handoverCostRows = await this.db
      .select({ projectId: pettyCashRequests.projectId, amount: pettyCashDisbursements.transactionCost })
      .from(pettyCashDisbursements)
      .innerJoin(pettyCashRequests, eq(pettyCashDisbursements.pettyCashRequestId, pettyCashRequests.id))
      .where(and(inArray(pettyCashRequests.projectId, projectIds), sql`${pettyCashDisbursements.transactionCost} > 0`))

    // Fuel bought at the pump (FuelService), with any M-Pesa charge the station passed on.
    const fuelRows = await this.db
      .select({
        projectId: fuelReceipts.projectId,
        amount: fuelReceipts.amount,
        transactionCost: fuelReceipts.transactionCost,
        litres: fuelReceipts.litres,
        stationName: fuelReceipts.stationName,
        registrationNumber: vehicles.registrationNumber,
        recordedAt: fuelReceipts.recordedAt,
      })
      .from(fuelReceipts)
      .innerJoin(vehicles, eq(fuelReceipts.vehicleId, vehicles.id))
      .where(inArray(fuelReceipts.projectId, projectIds))

    const purchaseCommitmentRows = await this.db
      .select({
        projectId: purchaseOrders.projectId,
        amount: sql<string>`COALESCE(SUM(${purchaseOrderLines.quantity} * ${purchaseOrderLines.unitPrice}), 0)`,
      })
      .from(purchaseOrderLines)
      .innerJoin(purchaseOrders, eq(purchaseOrderLines.purchaseOrderId, purchaseOrders.id))
      .where(and(
        inArray(purchaseOrders.status, [PurchaseOrderWorkflowStates.Approved, PurchaseOrderWorkflowStates.Issued]),
        inArray(purchaseOrders.projectId, projectIds),
        not(exists(this.db
          .select({ one: sql`1` })
          .from(payments)
          .innerJoin(paymentAuthorizations, eq(payments.paymentAuthorizationId, paymentAuthorizations.id))
          .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
          .where(eq(supplierInvoices.purchaseOrderId, purchaseOrderLines.purchaseOrderId))))))
      .groupBy(purchaseOrders.projectId)

    const pettyCashCommitmentRows = await this.db
      .select({
        projectId: pettyCashRequests.projectId,
        amount: sql<string>`COALESCE(SUM(COALESCE(${pettyCashRequests.amountCommitted}, 0)), 0)`,
      })
      .from(pettyCashRequests)
      .where(and(
        eq(pettyCashRequests.status, PettyCashStatuses.Approved),
        isNotNull(pettyCashRequests.amountCommitted),
        inArray(pettyCashRequests.projectId, projectIds)))
      .groupBy(pettyCashRequests.projectId)

    const result = projectRows.map(project => {
      const projectSupplierRows = supplierRows.filter(item => item.projectId === project.id)
      const projectPettyCashRows = pettyCashRows.filter(item => item.projectId === project.id)
      const projectSiteCashRows = siteCashRows.filter(item => item.projectId === project.id)
      const projectFuelRows = fuelRows.filter(item => item.projectId === project.id)
      const fuelSpent = sum(projectFuelRows.map(item => item.amount))
      const supplierPayments = sum(projectSupplierRows.map(item => item.amount))
      const pettyCashSpent = sum(projectPettyCashRows.map(item => item.amountExpensed ?? item.amountSpent))
      const cashAwaitingAccountability = sum(projectSiteCashRows.map(item => item.amount))
      const openCommitments = sum(purchaseCommitmentRows.filter(item => item.projectId === project.id).map(item => item.amount))
        .plus(sum(pettyCashCommitmentRows.filter(item => item.projectId === project.id).map(item => item.amount)))
      const allocatedBudget = dec(budgets.get(project.id) ?? project.budget)
      const transactionCosts = sum(projectSupplierRows.map(item => item.transactionCost))
        .plus(sum(handoverCostRows.filter(item => item.projectId === project.id).map(item => item.amount)))
        .plus(sum(projectFuelRows.map(item => item.transactionCost)))
      const totalUsed = supplierPayments.plus(pettyCashSpent).plus(fuelSpent).plus(transactionCosts)

      const entries: CashBookEntryResponseDto[] = [
        ...projectSupplierRows.map(item => ({
          entryType: 'Supplier payment',
          title: item.supplierName,
          detail: item.materialName === null || item.materialName.trim() === ''
            ? `Invoice ${item.invoiceNumber}`
            : `${item.materialName} · Invoice ${item.invoiceNumber}`,
          amount: item.amount,
          state: 'Used',
          occurredAt: item.paidAt,
        })),
        ...projectPettyCashRows.map(item => ({
          entryType: 'Petty cash',
          title: item.purpose,
          detail: item.costCodeName,
          amount: item.amountExpensed ?? item.amountSpent,
          state: 'Used',
          occurredAt: item.reviewedAt ?? item.submittedAt,
        })),
        ...projectSiteCashRows.map(item => ({
          entryType: 'Petty cash',
          title: item.purpose,
          detail: `With ${item.recipientName}`,
          amount: item.amount,
          state: 'Awaiting accountability',
          occurredAt: item.disbursedAt,
        })),
        ...projectFuelRows.map(item => ({
          entryType: 'Fuel',
          title: item.registrationNumber,
          detail: `${formatNumber(item.litres)} L at ${item.stationName}`,
          amount: item.amount,
          state: 'Used',
          occurredAt: item.recordedAt,
        })),
      ]
        // Array.prototype.sort is stable, so equal keys keep their order.
        .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
        .slice(0, 8)

      return {
        projectId: project.id,
        projectName: project.name,
        allocatedBudget: toNumber(allocatedBudget),
        supplierPayments: toNumber(supplierPayments),
        pettyCashSpent: toNumber(pettyCashSpent),
        fuelSpent: toNumber(fuelSpent),
        transactionCosts: toNumber(transactionCosts),
        openCommitments: toNumber(openCommitments),
        cashAwaitingAccountability: toNumber(cashAwaitingAccountability),
        totalUsed: toNumber(totalUsed),
        budgetAvailable: toNumber(allocatedBudget.minus(totalUsed).minus(openCommitments).minus(cashAwaitingAccountability)),
        entryCount: projectSupplierRows.length + projectPettyCashRows.length + projectSiteCashRows.length + projectFuelRows.length,
        recentEntries: entries,
      }
    })

    return { generatedAt: new Date(), projects: result }
  }

  async getControlEventsAsync(
    page: number,
    pageSize: number,
    actorUserId: number,
    actorRole: string,
    projectId: number | null = null,
    requisitionId: number | null = null,
    chainKey: string | null = null,
  ): Promise<PaginatedResult<ControlEventResponseDto>> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'CEO', 'Auditor')
    if (projectId !== null && projectId <= 0) throw new ArgumentError('Project ID must be positive.', 'projectId')
    if (requisitionId !== null && requisitionId <= 0) {
      throw new ArgumentError('Requisition ID must be positive.', 'requisitionId')
    }
    const pagination = Pagination.normalize(page, pageSize)
    const windowSize = Math.min(INT_MAX, pagination.offset + pagination.pageSize)

    const normalizedChainKey = normalizeChainKey(chainKey)
    let effectiveRequisitionId = requisitionId
    let isStandaloneChain = false
    if (normalizedChainKey !== null) {
      if (normalizedChainKey.startsWith('REQ-')) {
        const idText = normalizedChainKey.slice(4)
        const chainRequisitionId = /^[+-]?\d+$/.test(idText.trim()) ? Number(idText.trim()) : NaN
        if (!Number.isInteger(chainRequisitionId) || Math.abs(chainRequisitionId) > INT_MAX) {
          throw new ArgumentError('The requisition chain ID is outside the supported range.', 'chainKey')
        }
        if (requisitionId !== null && requisitionId !== chainRequisitionId) {
          throw new ArgumentError('The requisition ID does not match the requested chain key.', 'requisitionId')
        }
        effectiveRequisitionId = chainRequisitionId
      } else {
        if (requisitionId !== null) {
          throw new ArgumentError('A requisition ID cannot be combined with a standalone chain key.', 'requisitionId')
        }
        isStandaloneChain = true
      }
    }

    const controlFilter = and(
      projectId !== null ? eq(controlEvents.projectId, projectId) : undefined,
      effectiveRequisitionId !== null ? eq(controlEvents.requisitionId, effectiveRequisitionId) : undefined,
      normalizedChainKey !== null ? eq(controlEvents.chainKey, normalizedChainKey) : undefined)
    const controlCount = await countRows(this.db.select({ value: count() }).from(controlEvents).where(controlFilter))
    const controls: ControlEventResponseDto[] = (await this.db
      .select({
        chainKey: controlEvents.chainKey,
        sequenceNumber: controlEvents.sequenceNumber,
        requisitionId: controlEvents.requisitionId,
        projectId: controlEvents.projectId,
        projectName: projects.name,
        entityType: controlEvents.entityType,
        entityId: controlEvents.entityId,
        referenceNumber: controlEvents.referenceNumber,
        eventType: controlEvents.eventType,
        actorName: users.fullName,
        actorRole: controlEvents.actorRole,
        materialName: materials.name,
        materialUnit: orderUnit,
        requestedQuantity: requisitions.quantity,
        detailsJson: sql<string | null>`${controlEvents.detailsJson}::text`,
        occurredAt: controlEvents.occurredAt,
        eventHash: controlEvents.eventHash,
      })
      .from(controlEvents)
      .innerJoin(projects, eq(controlEvents.projectId, projects.id))
      .innerJoin(users, eq(controlEvents.actorUserId, users.id))
      .leftJoin(requisitions, eq(controlEvents.requisitionId, requisitions.id))
      .leftJoin(materials, eq(requisitions.materialId, materials.id))
      .where(controlFilter)
      .orderBy(desc(controlEvents.occurredAt), desc(controlEvents.sequenceNumber))
      .limit(windowSize))
      .map(item => ({ ...item, eventQuantity: null }))

    let requisitionItems: ControlEventResponseDto[] = []
    let sourcingItems: ControlEventResponseDto[] = []
    let orderItems: ControlEventResponseDto[] = []
    let requisitionCount = 0
    let sourcingCount = 0
    let orderCount = 0
    if (!isStandaloneChain) {
      const reqFilter = and(
        projectId !== null ? eq(requisitions.projectId, projectId) : undefined,
        effectiveRequisitionId !== null ? eq(requisitionApprovalEvents.requisitionId, effectiveRequisitionId) : undefined)
      requisitionCount = await countRows(this.db
        .select({ value: count() })
        .from(requisitionApprovalEvents)
        .innerJoin(requisitions, eq(requisitionApprovalEvents.requisitionId, requisitions.id))
        .where(reqFilter))
      requisitionItems = (await this.db
        .select({
          requisitionId: requisitionApprovalEvents.requisitionId,
          sequenceNumber: requisitionApprovalEvents.sequenceNumber,
          projectId: requisitions.projectId,
          projectName: projects.name,
          eventType: requisitionApprovalEvents.eventType,
          actorName: users.fullName,
          actorRole: requisitionApprovalEvents.actorRole,
          materialName: materials.name,
          materialUnit: orderUnit,
          requestedQuantity: requisitions.quantity,
          detailsJson: sql<string>`${requisitionApprovalEvents.eventDataJson}::text`,
          occurredAt: requisitionApprovalEvents.occurredAt,
          eventHash: requisitionApprovalEvents.eventHash,
        })
        .from(requisitionApprovalEvents)
        .innerJoin(requisitions, eq(requisitionApprovalEvents.requisitionId, requisitions.id))
        .innerJoin(projects, eq(requisitions.projectId, projects.id))
        .innerJoin(materials, eq(requisitions.materialId, materials.id))
        .innerJoin(users, eq(requisitionApprovalEvents.actorUserId, users.id))
        .where(reqFilter)
        .orderBy(desc(requisitionApprovalEvents.occurredAt), desc(requisitionApprovalEvents.sequenceNumber))
        .limit(windowSize))
        .map(item => ({
          chainKey: `REQ-${item.requisitionId}`,
          sequenceNumber: item.sequenceNumber,
          requisitionId: item.requisitionId,
          projectId: item.projectId,
          projectName: item.projectName,
          entityType: 'Requisition',
          entityId: item.requisitionId,
          referenceNumber: `MR-${item.requisitionId}`,
          eventType: item.eventType,
          actorName: item.actorName,
          actorRole: item.actorRole,
          materialName: item.materialName,
          materialUnit: item.materialUnit,
          requestedQuantity: item.requestedQuantity,
          eventQuantity: null,
          detailsJson: item.detailsJson,
          occurredAt: item.occurredAt,
          eventHash: item.eventHash,
        }))

      const sourcingFilter = and(
        projectId !== null ? eq(requisitions.projectId, projectId) : undefined,
        effectiveRequisitionId !== null ? eq(sourcingRounds.requisitionId, effectiveRequisitionId) : undefined)
      sourcingCount = await countRows(this.db
        .select({ value: count() })
        .from(sourcingRoundEvents)
        .innerJoin(sourcingRounds, eq(sourcingRoundEvents.sourcingRoundId, sourcingRounds.id))
        .innerJoin(requisitions, eq(sourcingRounds.requisitionId, requisitions.id))
        .where(sourcingFilter))
      const sourcingSequence = sql<number>`1000 + ${sourcingRoundEvents.id}::integer`
      sourcingItems = (await this.db
        .select({
          requisitionId: sourcingRounds.requisitionId,
          sequenceNumber: sourcingSequence,
          projectId: requisitions.projectId,
          projectName: projects.name,
          sourcingRoundId: sourcingRoundEvents.sourcingRoundId,
          eventType: sourcingRoundEvents.eventType,
          actorName: users.fullName,
          actorRole: sourcingRoundEvents.actorRole,
          materialName: materials.name,
          materialUnit: orderUnit,
          requestedQuantity: requisitions.quantity,
          notes: sourcingRoundEvents.notes,
          occurredAt: sourcingRoundEvents.occurredAt,
        })
        .from(sourcingRoundEvents)
        .innerJoin(sourcingRounds, eq(sourcingRoundEvents.sourcingRoundId, sourcingRounds.id))
        .innerJoin(requisitions, eq(sourcingRounds.requisitionId, requisitions.id))
        .innerJoin(projects, eq(requisitions.projectId, projects.id))
        .innerJoin(materials, eq(requisitions.materialId, materials.id))
        .innerJoin(users, eq(sourcingRoundEvents.actorUserId, users.id))
        .where(sourcingFilter)
        .orderBy(desc(sourcingRoundEvents.occurredAt), desc(sourcingSequence))
        .limit(windowSize))
        .map(item => ({
          chainKey: `REQ-${item.requisitionId}`,
          sequenceNumber: Number(item.sequenceNumber),
          requisitionId: item.requisitionId,
          projectId: item.projectId,
          projectName: item.projectName,
          entityType: 'SourcingRound',
          entityId: item.sourcingRoundId,
          referenceNumber: `SRC-${item.sourcingRoundId}`,
          eventType: item.eventType,
          actorName: item.actorName,
          actorRole: item.actorRole,
          materialName: item.materialName,
          materialUnit: item.materialUnit,
          requestedQuantity: item.requestedQuantity,
          eventQuantity: null,
          detailsJson: item.notes,
          occurredAt: item.occurredAt,
          eventHash: '',
        }))

      const orderFilter = and(
        projectId !== null ? eq(purchaseOrders.projectId, projectId) : undefined,
        effectiveRequisitionId !== null ? eq(purchaseOrders.requisitionId, effectiveRequisitionId) : undefined)
      orderCount = await countRows(this.db
        .select({ value: count() })
        .from(purchaseOrderEvents)
        .innerJoin(purchaseOrders, eq(purchaseOrderEvents.purchaseOrderId, purchaseOrders.id))
        .where(orderFilter))
      const orderSequence = sql<number>`2000 + ${purchaseOrderEvents.id}::integer`
      orderItems = (await this.db
        .select({
          requisitionId: purchaseOrders.requisitionId,
          sequenceNumber: orderSequence,
          projectId: purchaseOrders.projectId,
          projectName: projects.name,
          purchaseOrderId: purchaseOrderEvents.purchaseOrderId,
          purchaseOrderNumber: purchaseOrders.purchaseOrderNumber,
          eventType: purchaseOrderEvents.eventType,
          actorName: users.fullName,
          actorRole: purchaseOrderEvents.actorRole,
          materialName: materials.name,
          materialUnit: orderUnit,
          requestedQuantity: requisitions.quantity,
          detailsJson: purchaseOrderEvents.detailsJson,
          occurredAt: purchaseOrderEvents.occurredAt,
        })
        .from(purchaseOrderEvents)
        .innerJoin(purchaseOrders, eq(purchaseOrderEvents.purchaseOrderId, purchaseOrders.id))
        .innerJoin(projects, eq(purchaseOrders.projectId, projects.id))
        .innerJoin(requisitions, eq(purchaseOrders.requisitionId, requisitions.id))
        .innerJoin(materials, eq(requisitions.materialId, materials.id))
        .innerJoin(users, eq(purchaseOrderEvents.actorUserId, users.id))
        .where(orderFilter)
        .orderBy(desc(purchaseOrderEvents.occurredAt), desc(orderSequence))
        .limit(windowSize))
        .map(item => ({
          chainKey: `REQ-${item.requisitionId}`,
          sequenceNumber: Number(item.sequenceNumber),
          requisitionId: item.requisitionId,
          projectId: item.projectId,
          projectName: item.projectName,
          entityType: 'PurchaseOrder',
          entityId: item.purchaseOrderId,
          referenceNumber: item.purchaseOrderNumber,
          eventType: item.eventType,
          actorName: item.actorName,
          actorRole: item.actorRole,
          materialName: item.materialName,
          materialUnit: item.materialUnit,
          requestedQuantity: item.requestedQuantity,
          eventQuantity: null,
          detailsJson: item.detailsJson,
          occurredAt: item.occurredAt,
          eventHash: '',
        }))
    }

    const items = [...requisitionItems, ...sourcingItems, ...orderItems, ...controls]
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || b.sequenceNumber - a.sequenceNumber)
      .slice(pagination.offset, pagination.offset + pagination.pageSize)
    for (const item of items) {
      if (item.entityType !== 'Requisition' && item.entityType !== 'SourcingRound' && item.entityType !== 'PurchaseOrder') {
        item.eventQuantity = readEventQuantity(item.entityType, item.eventType, item.detailsJson)
      }
    }

    return pageOf(items, controlCount + requisitionCount + sourcingCount + orderCount, pagination.page, pagination.pageSize)
  }

  private async appendAuthorizedEventAsync(
    tx: DbExecutor,
    authorization: PaymentAuthorizationRow,
    invoice: SupplierInvoiceRow,
    requisitionId: number,
    actorUserId: number,
    actorRole: string,
    notes: string | null,
    now: Date,
  ): Promise<void> {
    await this.events.appendAsync({
      chainKey: chain(requisitionId),
      requisitionId,
      projectId: invoice.projectId,
      entityType: 'PaymentAuthorization',
      entityId: authorization.id,
      referenceNumber: authorization.authorizationNumber,
      eventType: 'PaymentAuthorized',
      actorUserId,
      actorRole,
      details: { Amount: authorization.amount, notes },
      occurredAt: now,
    }, tx)
  }

  private async loadInvoiceAsync(id: number): Promise<SupplierInvoiceResponseDto> {
    const [invoice] = await loadInvoicesAsync(this.db, eq(supplierInvoices.id, id), { limit: 2 })
    if (!invoice) throw new InvalidOperationError('No matching record was found.')
    const authorization = singleOrDefault(await loadAuthorizationsAsync(
      this.db, eq(paymentAuthorizations.supplierInvoiceId, id), { limit: 2 }))
    const payment = authorization === null
      ? null
      : singleOrDefault(await loadPaymentsAsync(this.db, eq(payments.paymentAuthorizationId, authorization.id), { limit: 2 }))
    return toInvoiceDto(invoice, authorization, payment)
  }

  private async requireRoleAsync(userId: number, claimedRole: string, requiredRole: string): Promise<void> {
    await this.requireAnyRoleAsync(userId, claimedRole, requiredRole)
  }

  // ------------------------------------------------------------------------------------------ cash top-ups

  /** Top-ups from the last 90 days and everything still waiting, with how much of each budget has been released. */
  async getCashTopUpsAsync(actorUserId: number, actorRole: string, projectId: number | null = null): Promise<CashTopUpListResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer', 'CEO', 'Auditor')
    const visible = await this.db.select({ id: projects.id }).from(projects)
      .where(await this.projectScope(actorUserId, actorRole, projects.id))
    const projectIds = visible.map(item => item.id).filter(id => projectId === null || id === projectId)
    if (projectIds.length === 0) return { items: [], budgets: [] }
    const items = await this.loadCashTopUpsAsync(this.db, and(
      inArray(cashTopUps.projectId, projectIds),
      sql`(${cashTopUps.status} = 'AwaitingApproval' OR ${cashTopUps.requestedAt} > now() - interval '90 days')`))
    const states = await budgetReleaseStatesAsync(this.db, projectIds)
    const balances = await this.db
      .select({ projectId: cashAccounts.projectId, total: sql<string>`COALESCE(SUM(${cashAccounts.balance}), 0)::text` })
      .from(cashAccounts).where(inArray(cashAccounts.projectId, projectIds)).groupBy(cashAccounts.projectId)
    const cashInHand = new Map(balances.map(row => [row.projectId, dec(row.total)]))
    return {
      items,
      budgets: [...states.values()]
        .sort((a, b) => a.projectName.localeCompare(b.projectName))
        .map(state => toBudgetReleaseDto(state, cashInHand.get(state.projectId) ?? dec(0))),
    }
  }

  async requestCashTopUpAsync(request: RequestCashTopUpDto, actorUserId: number, actorRole: string): Promise<CashTopUpResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'Finance Officer')
    const projectId = InputNormalizer.positiveInt(request.projectId, 'ProjectId')
    const accountName = InputNormalizer.requiredText(request.cashAccountName, 'CashAccountName', 2, 100).replace(/\s+/g, ' ')
    const amount = InputNormalizer.positive(request.amount, 'Amount', 18, 2)
    const method = InputNormalizer.requiredText(request.method, 'Method', 1, 30)
    if (!TopUpMethods.has(method)) throw new ArgumentError('Method must be BankTransfer, MPesa, Cheque, or Cash.', 'Method')
    const externalReference = InputNormalizer.optionalText(request.externalReference, 'ExternalReference', 100)?.toUpperCase() ?? null
    const notes = InputNormalizer.optionalText(request.notes, 'Notes', 1_000)

    const id = await this.db.transaction(async tx => {
      await this.requireProjectAccessAsync(tx, actorUserId, projectId)
      await lockBudgetReleaseAsync(tx, projectId)
      const states = await budgetReleaseStatesAsync(tx, [projectId])
      requireWithinBudget(states.get(projectId), amount)
      // The money goes straight into the account, using the existing account's own spelling (or a new account).
      const now = new Date()
      const [existing] = await tx.select().from(cashAccounts)
        .where(and(eq(cashAccounts.projectId, projectId), sql`lower(${cashAccounts.name}) = lower(${accountName})`))
        .for('update')
      const [topUp] = await tx.insert(cashTopUps).values({
        topUpNumber: reference('TOP', now),
        projectId,
        cashAccountName: existing?.name ?? accountName,
        amount,
        method,
        externalReference,
        notes,
        status: 'Released',
        requestedByUserId: actorUserId,
        requestedAt: now,
        decidedByUserId: actorUserId,
        decidedAt: now,
      }).returning()
      let accountId: number
      let balance: Decimal
      if (existing) {
        balance = dec(existing.balance).plus(amount)
        accountId = existing.id
        await tx.update(cashAccounts).set({ balance: toNumber(balance), updatedAt: now }).where(eq(cashAccounts.id, existing.id))
      } else {
        balance = dec(amount)
        const [created] = await tx.insert(cashAccounts)
          .values({ projectId, name: topUp!.cashAccountName, balance: amount, updatedAt: now })
          .returning({ id: cashAccounts.id })
        accountId = created!.id
      }
      await tx.insert(cashLedgerEntries).values({
        entryNumber: reference('CASH', now),
        cashAccountId: accountId,
        projectId,
        amountDelta: amount,
        balanceAfter: toNumber(balance),
        entryType: 'BudgetRelease',
        referenceType: 'CashTopUp',
        referenceId: topUp!.id,
        referenceNumber: topUp!.topUpNumber,
        postedByUserId: actorUserId,
        postedAt: now,
        notes: [externalReference && `Ref. ${externalReference}`, notes].filter(Boolean).join(' · ') || null,
      })
      // The CEO is told about every top-up (see WorkflowEventNotifier: CashTopUpReleased).
      await this.events.appendAsync({
        chainKey: `TOPUP-${topUp!.id}`,
        requisitionId: null,
        projectId,
        entityType: 'CashTopUp',
        entityId: topUp!.id,
        referenceNumber: topUp!.topUpNumber,
        eventType: 'CashTopUpReleased',
        actorUserId,
        actorRole,
        details: { Amount: amount, cashAccountName: topUp!.cashAccountName, method, externalReference, notes },
        occurredAt: now,
      }, tx)
      return topUp!.id
    }, { isolationLevel: IsolationLevel.ReadCommitted })
    return await this.requireCashTopUpAsync(id)
  }

  /**
   * A top-up recorded before top-ups went straight through still waits: the CEO approves it (the money reaches the
   * cash account) or declines it with a reason.
   */
  async decideCashTopUpAsync(id: number, request: CashTopUpDecisionDto, actorUserId: number, actorRole: string): Promise<CashTopUpResponseDto> {
    await this.requireAnyRoleAsync(actorUserId, actorRole, 'CEO')
    InputNormalizer.positiveInt(id, 'Id')
    const notes = request.approve
      ? InputNormalizer.optionalText(request.notes, 'Notes', 1_000)
      : InputNormalizer.requiredText(request.notes, 'Notes', 3, 1_000)

    await this.db.transaction(async tx => {
      const [found] = await tx.select({ projectId: cashTopUps.projectId }).from(cashTopUps).where(eq(cashTopUps.id, id)).limit(1)
      if (!found) throw new KeyNotFoundError('The top-up was not found.')
      await lockBudgetReleaseAsync(tx, found.projectId)
      const [topUp] = await tx.select().from(cashTopUps).where(eq(cashTopUps.id, id)).for('update')
      if (!topUp || topUp.status !== 'AwaitingApproval') throw new InvalidOperationError('This top-up already has a decision.')
      if (topUp.requestedByUserId === actorUserId) throw new UnauthorizedAccessError('The person who recorded a top-up cannot approve it.')
      await this.requireProjectAccessAsync(tx, actorUserId, topUp.projectId)
      const now = new Date()

      if (request.approve) {
        const states = await budgetReleaseStatesAsync(tx, [topUp.projectId], { excludeTopUpId: topUp.id })
        requireWithinBudget(states.get(topUp.projectId), topUp.amount)
        const [account] = await tx.select().from(cashAccounts)
          .where(and(eq(cashAccounts.projectId, topUp.projectId), sql`lower(${cashAccounts.name}) = lower(${topUp.cashAccountName})`))
          .for('update')
        let accountId: number
        let balance: Decimal
        if (account) {
          balance = dec(account.balance).plus(topUp.amount)
          accountId = account.id
          await tx.update(cashAccounts).set({ balance: toNumber(balance), updatedAt: now }).where(eq(cashAccounts.id, account.id))
        } else {
          balance = dec(topUp.amount)
          const [created] = await tx.insert(cashAccounts)
            .values({ projectId: topUp.projectId, name: topUp.cashAccountName, balance: topUp.amount, updatedAt: now })
            .returning({ id: cashAccounts.id })
          accountId = created!.id
        }
        await tx.update(cashTopUps)
          .set({ status: 'Approved', decidedByUserId: actorUserId, decidedAt: now, decisionNotes: notes })
          .where(eq(cashTopUps.id, topUp.id))
        await tx.insert(cashLedgerEntries).values({
          entryNumber: reference('CASH', now),
          cashAccountId: accountId,
          projectId: topUp.projectId,
          amountDelta: topUp.amount,
          balanceAfter: toNumber(balance),
          entryType: 'BudgetRelease',
          referenceType: 'CashTopUp',
          referenceId: topUp.id,
          referenceNumber: topUp.topUpNumber,
          postedByUserId: actorUserId,
          postedAt: now,
          notes: [topUp.externalReference && `Ref. ${topUp.externalReference}`, topUp.notes].filter(Boolean).join(' · ') || null,
        })
      } else {
        await tx.update(cashTopUps)
          .set({ status: 'Rejected', decidedByUserId: actorUserId, decidedAt: now, decisionNotes: notes })
          .where(eq(cashTopUps.id, topUp.id))
      }

      await this.events.appendAsync({
        chainKey: `TOPUP-${topUp.id}`,
        requisitionId: null,
        projectId: topUp.projectId,
        entityType: 'CashTopUp',
        entityId: topUp.id,
        referenceNumber: topUp.topUpNumber,
        eventType: request.approve ? 'CashTopUpApproved' : 'CashTopUpRejected',
        actorUserId,
        actorRole,
        details: { Amount: topUp.amount, cashAccountName: topUp.cashAccountName, notes },
        occurredAt: now,
      }, tx)
    }, { isolationLevel: IsolationLevel.ReadCommitted })
    return await this.requireCashTopUpAsync(id)
  }

  private async requireCashTopUpAsync(id: number): Promise<CashTopUpResponseDto> {
    const [item] = await this.loadCashTopUpsAsync(this.db, eq(cashTopUps.id, id))
    if (!item) throw new KeyNotFoundError('The top-up was not found.')
    return item
  }

  private async loadCashTopUpsAsync(db: DbExecutor, filter: SQL | undefined): Promise<CashTopUpResponseDto[]> {
    const rows = await db.select({
      topUp: cashTopUps,
      projectName: projects.name,
      requestedByName: topUpRequester.fullName,
      decidedByName: topUpDecider.fullName,
      accountExists: sql<boolean>`EXISTS (SELECT 1 FROM "CashAccounts" account
        WHERE account."ProjectId" = ${cashTopUps.projectId} AND lower(account."Name") = lower(${cashTopUps.cashAccountName}))`,
    })
      .from(cashTopUps)
      .innerJoin(projects, eq(cashTopUps.projectId, projects.id))
      .innerJoin(topUpRequester, eq(cashTopUps.requestedByUserId, topUpRequester.id))
      .leftJoin(topUpDecider, eq(cashTopUps.decidedByUserId, topUpDecider.id))
      .where(filter)
      .orderBy(desc(cashTopUps.requestedAt), desc(cashTopUps.id))
      .limit(200)
    return rows.map(({ topUp, projectName, requestedByName, decidedByName, accountExists }) => ({
      id: topUp.id,
      topUpNumber: topUp.topUpNumber,
      projectId: topUp.projectId,
      projectName,
      cashAccountName: topUp.cashAccountName,
      isNewAccount: topUp.status === 'AwaitingApproval' && !accountExists,
      amount: topUp.amount,
      method: topUp.method,
      externalReference: topUp.externalReference,
      notes: topUp.notes,
      status: topUp.status as CashTopUpResponseDto['status'],
      requestedByUserId: topUp.requestedByUserId,
      requestedByName,
      requestedAt: topUp.requestedAt,
      decidedByName,
      decidedAt: topUp.decidedAt,
      decisionNotes: topUp.decisionNotes,
    }))
  }

  private async requireAnyRoleAsync(userId: number, claimedRole: string, ...allowed: string[]): Promise<void> {
    const actor = await this.roles.resolveAsync(userId)
    if (actor === null || actor.effectiveRole !== claimedRole || !allowed.includes(actor.effectiveRole)) {
      throw new UnauthorizedAccessError(`This action requires one of these roles: ${allowed.join(', ')}.`)
    }
  }

  private async requireProjectAccessAsync(db: DbExecutor, userId: number, projectId: number): Promise<void> {
    if (await this.canVerifyAllProjectsAsync(userId)) return
    const [assignment] = await db
      .select({ id: userProjectAssignments.id })
      .from(userProjectAssignments)
      .where(and(
        eq(userProjectAssignments.userId, userId),
        eq(userProjectAssignments.projectId, projectId),
        eq(userProjectAssignments.isActive, true)))
      .limit(1)
    if (!assignment) throw new UnauthorizedAccessError('You are not assigned to this project.')
  }

  /** The CEO approves and pays for every building, so he is not limited to project assignments. */
  private async canVerifyAllProjectsAsync(userId: number): Promise<boolean> {
    const actor = await this.roles.resolveAsync(userId)
    return actor?.canSwitchRoles === true || actor?.effectiveRole === 'CEO'
  }

  private async projectScope(
    actorUserId: number,
    actorRole: string,
    projectColumn: AnyColumn,
  ): Promise<SQL | undefined> {
    if (actorRole === 'CEO' || actorRole === 'Auditor' || await this.canVerifyAllProjectsAsync(actorUserId)) {
      return undefined
    }

    return exists(this.db
      .select({ one: sql`1` })
      .from(userProjectAssignments)
      .where(and(
        eq(userProjectAssignments.userId, actorUserId),
        eq(userProjectAssignments.projectId, projectColumn),
        eq(userProjectAssignments.isActive, true))))
  }
}

interface PageOptions {
  orderBy?: SQL[]
  offset?: number
  limit?: number
}

async function countRows(query: Promise<{ value: number }[]>): Promise<number> {
  const [row] = await query
  return row?.value ?? 0
}

function singleOrDefault<T>(rows: T[]): T | null {
  if (rows.length > 1) throw new InvalidOperationError('More than one matching record was found.')
  return rows[0] ?? null
}

async function findInvoiceAsync(db: DbExecutor, id: number): Promise<SupplierInvoiceRow> {
  const invoice = singleOrDefault(await db.select().from(supplierInvoices).where(eq(supplierInvoices.id, id)).limit(2))
  if (invoice === null) throw new KeyNotFoundError('The supplier invoice was not found.')
  return invoice
}

async function purchaseOrderRequisitionIdAsync(db: DbExecutor, purchaseOrderId: number): Promise<number> {
  const [order] = await db
    .select({ requisitionId: purchaseOrders.requisitionId })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, purchaseOrderId))
    .limit(1)
  return order!.requisitionId
}

async function insertAuthorizationAsync(
  db: DbExecutor,
  invoice: SupplierInvoiceRow,
  actorUserId: number,
  notes: string | null,
  now: Date,
): Promise<PaymentAuthorizationRow> {
  const [authorization] = await db
    .insert(paymentAuthorizations)
    .values({
      authorizationNumber: reference('AUT', now),
      supplierInvoiceId: invoice.id,
      amount: invoice.amount,
      authorizedByUserId: actorUserId,
      notes,
      authorizedAt: now,
    })
    .returning()
  return authorization!
}

export async function resolveCashAccountForPostingAsync(
  db: DbExecutor,
  projectId: number,
  cashAccountId: number | null,
  amount: number,
): Promise<CashAccountRow | null> {
  if (cashAccountId === null) {
    const [existing] = await db
      .select({ id: cashAccounts.id })
      .from(cashAccounts)
      .where(eq(cashAccounts.projectId, projectId))
      .limit(1)
    if (existing) throw new ArgumentError('Select the project cash account used for this payment.', 'cashAccountId')
    return null
  }
  if (cashAccountId <= 0) throw new ArgumentError('Cash-account ID must be positive.', 'cashAccountId')

  const account = singleOrDefault(await db
    .select()
    .from(cashAccounts)
    .where(and(eq(cashAccounts.id, cashAccountId), eq(cashAccounts.projectId, projectId)))
    .for('update'))
  if (account === null) throw new KeyNotFoundError('The selected project cash account was not found.')
  if (dec(account.balance).lt(amount)) {
    throw new InvalidOperationError(
      `The selected cash account has insufficient funds. Available balance: KES ${formatNumber(account.balance)}.`)
  }
  return account
}

/** `.Include(order => order.GoodsReceipts).ThenInclude(receipt => receipt.TechnicalAcceptances)` reduced to what Finance reads. */
async function loadReceiptOutcomesAsync(
  db: DbExecutor,
  purchaseOrderIds: number[],
): Promise<{ purchaseOrderId: number; acceptedQuantity: number; acceptedTonnes: number | null; latestOutcome: string | null }[]> {
  if (purchaseOrderIds.length === 0) return []
  return await db
    .select({
      purchaseOrderId: goodsReceipts.purchaseOrderId,
      acceptedQuantity: goodsReceipts.acceptedQuantity,
      acceptedTonnes: goodsReceipts.acceptedTonnes,
      latestOutcome: sql<string | null>`(
        SELECT review."Outcome" FROM "GoodsReceiptTechnicalAcceptances" AS review
        WHERE review."GoodsReceiptId" = ${goodsReceipts.id}
        ORDER BY review."ReviewSequence" DESC
        LIMIT 1)`,
    })
    .from(goodsReceipts)
    .where(inArray(goodsReceipts.purchaseOrderId, purchaseOrderIds))
    .orderBy(asc(goodsReceipts.id))
}

const AutomaticMatchNote = 'Matched automatically when the invoice was entered.'
/** Recorded on the payment authorization of a matched invoice: the authority is the CEO's approval of the order. */
const MatchedOrderAuthorityNote = 'Matches the order the CEO approved, so it is ready to pay.'

interface InvoiceComparison {
  quantityMatches: boolean
  priceMatches: boolean
  amountMatches: boolean
  expectedAmount: Decimal
}

type InvoiceFigures = {
  quantity: Decimal.Value
  unitPrice: Decimal.Value
  amount: Decimal.Value
  tonnes?: Decimal.Value | null
  pricePerTonne?: Decimal.Value | null
}

interface InvoiceLine {
  quantity: number
  unitPrice: number
  materialName: string
  materialUnit: string
  quantityUnit: string | null
  priceBasis: string | null
  pricePerTonne: number | null
}

/** An order in trips priced per tonne is charged by the tonne: the invoice's tonnes × the agreed price per tonne. */
function chargedPerTonne(line: Pick<InvoiceLine, 'quantityUnit' | 'priceBasis'>): boolean {
  return line.quantityUnit === TripsUnit && line.priceBasis === 'PerTonne'
}

/**
 * The three-way match: invoice against the order price and what Stores accepted as good. An order in trips is
 * matched on the trips; priced per tonne, its total is the invoice's tonnes at the agreed price per tonne.
 */
function compareInvoice(invoice: InvoiceFigures, line: Pick<InvoiceLine, 'unitPrice' | 'quantityUnit' | 'priceBasis' | 'pricePerTonne'>, accepted: Decimal): InvoiceComparison {
  if (chargedPerTonne(line)) {
    const expectedAmount = roundAwayFromZero(dec(invoice.tonnes ?? 0).times(invoice.pricePerTonne ?? 0), 2)
    return {
      quantityMatches: dec(invoice.quantity).eq(accepted),
      priceMatches: invoice.pricePerTonne != null && line.pricePerTonne != null && dec(invoice.pricePerTonne).eq(line.pricePerTonne),
      amountMatches: dec(invoice.amount).eq(expectedAmount),
      expectedAmount,
    }
  }
  const expectedAmount = roundAwayFromZero(dec(invoice.quantity).times(invoice.unitPrice), 2)
  return {
    quantityMatches: dec(invoice.quantity).eq(accepted),
    priceMatches: dec(invoice.unitPrice).eq(line.unitPrice),
    amountMatches: dec(invoice.amount).eq(expectedAmount),
    expectedAmount,
  }
}

function invoiceDifferences(
  invoice: InvoiceFigures,
  line: Pick<InvoiceLine, 'unitPrice' | 'quantityUnit' | 'priceBasis' | 'pricePerTonne'>,
  accepted: Decimal,
  comparison: InvoiceComparison,
): string[] {
  const differences: string[] = []
  const trips = line.quantityUnit === TripsUnit ? ' trips' : ''
  if (!comparison.quantityMatches) {
    differences.push(`Stores accepted ${dec(accepted).toString()}${trips} as good, the invoice charges for ${dec(invoice.quantity).toString()}${trips}`)
  }
  if (chargedPerTonne(line)) {
    if (!comparison.priceMatches) {
      differences.push(`the agreed price is KES ${formatNumber(line.pricePerTonne ?? 0)} per tonne, the invoice says KES ${formatNumber(invoice.pricePerTonne ?? 0)}`)
    }
    if (!comparison.amountMatches) {
      differences.push(`${dec(invoice.tonnes ?? 0).toString()} t × ${formatNumber(invoice.pricePerTonne ?? 0)} is KES ${formatNumber(comparison.expectedAmount)}, `
        + `the invoice total says KES ${formatNumber(invoice.amount)}`)
    }
    return differences
  }
  if (!comparison.priceMatches) {
    differences.push(`the order price is KES ${formatNumber(line.unitPrice)}${trips ? ' per trip' : ''}, the invoice says KES ${formatNumber(invoice.unitPrice)}`)
  }
  if (!comparison.amountMatches) {
    differences.push(`${dec(invoice.quantity).toString()}${trips} × ${formatNumber(invoice.unitPrice)} is KES ${formatNumber(comparison.expectedAmount)}, `
      + `the invoice total says KES ${formatNumber(invoice.amount)}`)
  }
  return differences
}

/** The tonnes on the delivery notes of the trips Stores accepted (those not rejected at a check). */
function deliveredTonnesOf(receipts: { acceptedQuantity: number; acceptedTonnes: number | null; latestOutcome: string | null }[]): Decimal | null {
  const counted = receipts.filter(item => item.acceptedTonnes !== null && item.latestOutcome !== TechnicalAcceptanceOutcomes.Rejected)
  return counted.length === 0 ? null : sum(counted.map(item => item.acceptedTonnes!))
}

/** For the CEO: how the invoice's tonnes compare with the delivery notes. */
function tonnesNote(invoiceTonnes: Decimal.Value, delivered: Decimal | null): string {
  if (delivered === null) return `Invoice: ${tonnesText(toNumber(invoiceTonnes))}.`
  const difference = dec(invoiceTonnes).minus(delivered)
  if (difference.eq(0)) return `Invoice and delivery notes both ${tonnesText(toNumber(delivered))}.`
  return `Invoice ${tonnesText(toNumber(invoiceTonnes))}, delivery notes ${tonnesText(toNumber(delivered))}: `
    + `${tonnesText(toNumber(difference.abs()))} ${difference.gt(0) ? 'more' : 'less'} on the invoice.`
}

function quantityEligibleForInvoice(receipts: { acceptedQuantity: number; latestOutcome: string | null }[]): Decimal {
  return sum(receipts
    .filter(item => item.latestOutcome !== TechnicalAcceptanceOutcomes.Rejected)
    .map(item => item.acceptedQuantity))
}

async function loadInvoicesAsync(db: DbExecutor, filter: SQL | undefined, page: PageOptions): Promise<LoadedInvoice[]> {
  let query = db
    .select({
      invoice: supplierInvoices,
      purchaseOrderNumber: purchaseOrders.purchaseOrderNumber,
      requisitionId: purchaseOrders.requisitionId,
      projectName: projects.name,
      supplierName: suppliers.name,
      capturedByName: capturedByUser.fullName,
      reviewedByName: reviewedByUser.fullName,
    })
    .from(supplierInvoices)
    .innerJoin(purchaseOrders, eq(supplierInvoices.purchaseOrderId, purchaseOrders.id))
    .innerJoin(projects, eq(supplierInvoices.projectId, projects.id))
    .innerJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
    .innerJoin(capturedByUser, eq(supplierInvoices.capturedByUserId, capturedByUser.id))
    .leftJoin(reviewedByUser, eq(supplierInvoices.reviewedByUserId, reviewedByUser.id))
    .where(filter)
    .$dynamic()
  if (page.orderBy) query = query.orderBy(...page.orderBy)
  if (page.offset !== undefined) query = query.offset(page.offset)
  if (page.limit !== undefined) query = query.limit(page.limit)
  const rows = await query
  if (rows.length === 0) return []

  const orderIds = [...new Set(rows.map(row => row.invoice.purchaseOrderId))]
  const lines = await db
    .select({
      purchaseOrderId: purchaseOrderLines.purchaseOrderId,
      quantity: purchaseOrderLines.quantity,
      unitPrice: purchaseOrderLines.unitPrice,
      materialName: materials.name,
      materialUnit: materials.unit,
      quantityUnit: requisitions.quantityUnit,
      priceBasis: supplierQuotes.priceBasis,
      pricePerTonne: supplierQuotes.pricePerTonne,
    })
    .from(purchaseOrderLines)
    .innerJoin(materials, eq(purchaseOrderLines.materialId, materials.id))
    .leftJoin(requisitions, eq(purchaseOrderLines.requisitionId, requisitions.id))
    .leftJoin(purchaseOrders, eq(purchaseOrderLines.purchaseOrderId, purchaseOrders.id))
    .leftJoin(supplierQuotes, eq(purchaseOrders.supplierQuoteId, supplierQuotes.id))
    .where(inArray(purchaseOrderLines.purchaseOrderId, orderIds))
    .orderBy(asc(purchaseOrderLines.id))
  const receipts = await loadReceiptOutcomesAsync(db, orderIds)
  return rows.map(row => ({
    ...row,
    lines: lines.filter(line => line.purchaseOrderId === row.invoice.purchaseOrderId),
    receipts: receipts.filter(receipt => receipt.purchaseOrderId === row.invoice.purchaseOrderId),
  }))
}

async function loadAuthorizationsAsync(
  db: DbExecutor,
  filter: SQL | undefined,
  page: PageOptions,
): Promise<PaymentAuthorizationResponseDto[]> {
  let query = db
    .select({
      authorization: paymentAuthorizations,
      projectId: supplierInvoices.projectId,
      invoiceStatus: supplierInvoices.status,
      supplierName: suppliers.name,
      supplierMpesa: {
        phoneNumber: suppliers.mpesaNumber,
        paybillNumber: suppliers.mpesaPaybillNumber,
        paybillAccount: suppliers.mpesaPaybillAccount,
        tillNumber: suppliers.mpesaTillNumber,
      },
      projectName: projects.name,
      authorizedByName: users.fullName,
    })
    .from(paymentAuthorizations)
    .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
    .innerJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
    .innerJoin(projects, eq(supplierInvoices.projectId, projects.id))
    .innerJoin(users, eq(paymentAuthorizations.authorizedByUserId, users.id))
    .where(filter)
    .$dynamic()
  if (page.orderBy) query = query.orderBy(...page.orderBy)
  if (page.offset !== undefined) query = query.offset(page.offset)
  if (page.limit !== undefined) query = query.limit(page.limit)
  const rows = await query
  return rows.map(row => ({
    id: row.authorization.id,
    authorizationNumber: row.authorization.authorizationNumber,
    supplierInvoiceId: row.authorization.supplierInvoiceId,
    projectId: row.projectId,
    amount: row.authorization.amount,
    supplierName: row.supplierName,
    projectName: row.projectName,
    authorizedByUserId: row.authorization.authorizedByUserId,
    authorizedByName: row.authorizedByName,
    notes: row.authorization.notes,
    authorizedAt: row.authorization.authorizedAt,
    isPaid: row.invoiceStatus === InvoiceStatuses.Paid,
    supplierMpesa: row.supplierMpesa,
  }))
}

async function loadPaymentsAsync(db: DbExecutor, filter: SQL | undefined, page: PageOptions): Promise<PaymentResponseDto[]> {
  let query = db
    .select({
      payment: payments,
      paidByName: users.fullName,
      receiptNumber: paymentReceipts.receiptNumber,
      requisitionId: purchaseOrders.requisitionId,
      invoiceNumber: supplierInvoices.invoiceNumber,
      projectId: supplierInvoices.projectId,
      projectName: projects.name,
      supplierName: suppliers.name,
      materialName: materials.name,
      quantity: supplierInvoices.quantity,
      unit: sql<string>`CASE WHEN (SELECT request."QuantityUnit" FROM "Requisitions" request WHERE request."Id" = ${purchaseOrderLines.requisitionId}) = ${TripsUnit} THEN ${TripsLabel} ELSE ${materials.unit} END`,
    })
    .from(payments)
    .innerJoin(paymentAuthorizations, eq(payments.paymentAuthorizationId, paymentAuthorizations.id))
    .innerJoin(supplierInvoices, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
    .leftJoin(purchaseOrders, eq(supplierInvoices.purchaseOrderId, purchaseOrders.id))
    .innerJoin(projects, eq(supplierInvoices.projectId, projects.id))
    .innerJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
    .innerJoin(users, eq(payments.paidByUserId, users.id))
    .leftJoin(paymentReceipts, eq(paymentReceipts.paymentId, payments.id))
    .leftJoin(purchaseOrderLines, eq(supplierInvoices.purchaseOrderId, purchaseOrderLines.purchaseOrderId))
    .leftJoin(materials, eq(purchaseOrderLines.materialId, materials.id))
    .where(filter)
    .$dynamic()
  if (page.orderBy) query = query.orderBy(...page.orderBy)
  if (page.offset !== undefined) query = query.offset(page.offset)
  if (page.limit !== undefined) query = query.limit(page.limit)
  const rows = await query
  return rows.map(({ payment: item, receiptNumber, ...details }) => ({
    ...details,
    id: item.id,
    paymentNumber: item.paymentNumber,
    displayNumber: `PAY-${item.paidAt.getUTCFullYear()}-${String(item.id).padStart(4, '0')}`,
    paymentAuthorizationId: item.paymentAuthorizationId,
    amount: item.amount,
    method: item.method,
    externalReference: item.externalReference,
    evidenceReference: item.evidenceReference,
    paidAt: item.paidAt,
    receiptNumber: receiptNumber ?? '',
    mpesaChannel: item.mpesaChannel,
    mpesaPaidTo: item.mpesaPaidTo,
    transactionCost: item.transactionCost,
  }))
}

function toInvoiceDto(
  item: LoadedInvoice,
  authorization: PaymentAuthorizationResponseDto | null,
  payment: PaymentResponseDto | null,
): SupplierInvoiceResponseDto {
  const { invoice } = item
  const line = PurchaseOrderInvariant.requireSingleLine({ lines: item.lines })
  const relevantReceipts = item.receipts.filter(receipt =>
    dec(receipt.acceptedQuantity).gt(0) && receipt.latestOutcome !== TechnicalAcceptanceOutcomes.Rejected)
  const accepted = invoice.receivedQuantitySnapshot ?? toNumber(sum(relevantReceipts.map(receipt => receipt.acceptedQuantity)))
  const reviewed = invoice.reviewedAt !== null
  const comparison = compareInvoice(invoice, line, dec(accepted))
  const deliveredTonnes = deliveredTonnesOf(item.receipts)
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    purchaseOrderId: invoice.purchaseOrderId,
    purchaseOrderNumber: item.purchaseOrderNumber,
    requisitionId: item.requisitionId,
    projectId: invoice.projectId,
    projectName: item.projectName,
    supplierId: invoice.supplierId,
    supplierName: item.supplierName,
    materialName: line.materialName,
    materialUnit: line.quantityUnit === TripsUnit ? TripsLabel : line.materialUnit,
    orderedQuantity: line.quantity,
    orderedUnitPrice: line.unitPrice,
    acceptedQuantity: accepted,
    quantity: invoice.quantity,
    unitPrice: invoice.unitPrice,
    amount: invoice.amount,
    documentReference: invoice.documentReference,
    quantityUnit: line.quantityUnit,
    priceBasis: line.quantityUnit === TripsUnit ? line.priceBasis ?? 'PerTrip' : null,
    orderedPricePerTonne: line.pricePerTonne,
    tonnes: invoice.tonnes,
    deliveredTonnes: deliveredTonnes === null ? null : toNumber(deliveredTonnes),
    pricePerTonne: invoice.pricePerTonne,
    status: invoice.status,
    quantityMatches: reviewed && comparison.quantityMatches,
    priceMatches: reviewed && comparison.priceMatches,
    amountMatches: reviewed && comparison.amountMatches,
    requiresTechnicalAcceptance: false,
    technicalAcceptanceStatus: 'NotRequired',
    technicalAcceptanceRequiredCount: 0,
    technicalAcceptanceAcceptedCount: 0,
    technicalAcceptanceRejectedCount: 0,
    latestTechnicalReviewerName: null,
    latestTechnicalReviewAt: null,
    requiresCeoApproval: invoice.status === InvoiceStatuses.AwaitingCeoApproval,
    matchNotes: invoice.matchNotes,
    capturedByName: item.capturedByName,
    capturedAt: invoice.capturedAt,
    reviewedByUserId: invoice.reviewedByUserId,
    reviewedByName: item.reviewedByName,
    reviewedAt: invoice.reviewedAt,
    ceoDecision: invoice.ceoDecision,
    ceoDecisionNotes: invoice.ceoDecisionNotes,
    ceoDecisionAt: invoice.ceoDecisionAt,
    authorization,
    payment,
  }
}

function readEventQuantity(entityType: string, eventType: string, detailsJson: string | null): number | null {
  let propertyName: string | null = null
  if (entityType === 'GoodsReceipt' && eventType === 'GoodsReceived') propertyName = 'accepted'
  else if (entityType === 'GoodsReceiptTechnicalAcceptance') propertyName = 'quantity'
  else if (entityType === 'MaterialIssue' && eventType === 'MaterialIssued') propertyName = 'quantity'
  else if (entityType === 'MaterialIssue' && (eventType === 'MaterialReceiptConfirmed' || eventType === 'MaterialReceiptDisputed')) {
    propertyName = 'received'
  } else if (entityType === 'MaterialUsage') propertyName = 'quantity'
  else if (entityType === 'SupplierInvoice' && eventType === 'InvoiceCaptured') propertyName = 'quantity'
  if (propertyName === null || detailsJson === null || detailsJson.trim() === '') return null

  try {
    const document = JSON.parse(detailsJson) as unknown
    if (document === null || typeof document !== 'object' || Array.isArray(document)) return null
    for (const [name, value] of Object.entries(document)) {
      if (name.toUpperCase() === propertyName.toUpperCase() && typeof value === 'number') return value
    }
  } catch {
    // Older imported events may contain plain-text notes rather than JSON.
  }

  return null
}

/** `$"{prefix}-{now:yyMMdd}-{Guid.NewGuid():N}"[..30]` */
function reference(prefix: string, now: Date): string {
  const iso = now.toISOString()
  return `${prefix}-${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${randomUUID().replace(/-/g, '')}`.slice(0, 30)
}

function chain(requisitionId: number): string {
  return `REQ-${requisitionId}`
}

function normalizeChainKey(chainKey: string | null): string | null {
  if (chainKey === null) return null
  const normalized = chainKey.trim()
  if (normalized.length < 3 || normalized.length > 80) {
    throw new ArgumentError('Chain key must be between 3 and 80 characters.', 'chainKey')
  }

  const separator = normalized.lastIndexOf('-')
  const prefix = separator > 0 ? normalized.slice(0, separator) : ''
  const idText = separator > 0 ? normalized.slice(separator + 1) : ''
  if (prefix.length === 0
    || !/^[A-Z][A-Z0-9]*$/.test(prefix)
    || idText.length === 0
    || idText[0] === '0'
    || !/^[0-9]+$/.test(idText)
    || BigInt(idText) > 9_223_372_036_854_775_807n) {
    throw new ArgumentError('Chain key must use the format PREFIX-ID, for example REQ-42 or TRF-7.', 'chainKey')
  }

  return normalized
}

function pageOf<T>(items: T[], total: number, page: number, pageSize: number): PaginatedResult<T> {
  return createPaginatedResult({ items, totalCount: total, page, pageSize })
}

function toBudgetReleaseDto(state: BudgetReleaseState, cashInHand: Decimal): BudgetReleaseDto {
  return {
    cashInHand: cashInHand.toFixed(2),
    projectId: state.projectId,
    projectName: state.projectName,
    allocated: state.allocated.toFixed(2),
    released: state.released.toFixed(2),
    pending: state.pending.toFixed(2),
    available: state.available.toFixed(2),
  }
}
