import { asc, eq, inArray } from 'drizzle-orm'
import { dec, formatNumber, sum } from '@/ConstructionMS.Application/Common/Money'
import type { PurchasePaperDto, PurchasePaperworkDto } from '@/ConstructionMS.Application/DTOs/PurchaseOrders/PurchasePaperworkDto'
import type { RequisitionWorkflowResponseDto } from '@/ConstructionMS.Application/DTOs/Requisitions/V1/RequisitionWorkflowResponseDto'
import { ActiveInvoiceStatuses, InvoiceStatuses } from '@/ConstructionMS.Domain/Entities/FinanceEntities'
import { TechnicalAcceptanceOutcomes } from '@/ConstructionMS.Domain/Entities/InventoryEntities'
import { PurchaseOrderWorkflowStates } from '@/ConstructionMS.Domain/Entities/PurchaseOrderWorkflowStates'
import type { DbExecutor } from '../../Data/AppDbContext'
import { paymentAuthorizations, paymentReceipts, payments, supplierInvoices } from '../../Data/schema'
import { loadProgressOrdersAsync } from './RequisitionProgressReader'

const financeRoles = new Set(['CEO', 'Finance Officer', 'Auditor'])
type Order = Awaited<ReturnType<typeof loadProgressOrdersAsync>>[number]
type Invoice = Awaited<ReturnType<typeof loadInvoices>>[number]
type NextAction = NonNullable<PurchasePaperworkDto['orders'][number]['next']>

export async function loadPurchasePaperworkAsync(
  db: DbExecutor, request: RequisitionWorkflowResponseDto, role: string,
): Promise<PurchasePaperworkDto> {
  const canReadFinance = financeRoles.has(role)
  const canReadOrders = canReadFinance || role === 'Storekeeper'
  const orders = !canReadOrders && role !== 'Engineer' ? [] : (await loadProgressOrdersAsync(db, [request.id]))
    .filter(item => canReadFinance || (item.order.status === PurchaseOrderWorkflowStates.Issued
      && (role !== 'Engineer' || item.requiresTechnicalAcceptance)))
  const invoices = canReadFinance ? await loadInvoices(db, orders.map(item => item.order.id)) : []
  const unit = request.materialUnit

  return {
    request: {
      id: request.id, projectName: request.projectName, materialName: request.materialName,
      headline: request.progress.headline, waitingOn: request.progress.waitingOn,
    },
    orders: orders.map(item => {
      const { order, receipts, supplierName } = item
      const orderInvoices = invoices.filter(invoice => invoice.orderId === order.id)
      const records: PurchasePaperDto[] = receipts.map(receipt => ({
        kind: 'delivery', id: receipt.id, reference: receipt.receiptNumber, date: receipt.receivedAt.toISOString(),
        detail: receiptDetail(receipt, item.requiresTechnicalAcceptance, unit),
        path: role === 'Engineer' ? `/delivery-checks?receiptId=${receipt.id}` : `/inventory?receiptId=${receipt.id}`,
      }))
      for (const invoice of orderInvoices) {
        records.push({
          kind: 'invoice', id: invoice.id, reference: invoice.number, date: invoice.capturedAt.toISOString(),
          detail: `KES ${formatNumber(invoice.amount)} · ${invoiceLabel(invoice.status)}`, path: invoicePath(invoice.id),
        })
        if (invoice.paymentId !== null && invoice.paidAt !== null) records.push({
          kind: 'payment', id: invoice.paymentId, reference: invoice.receiptNumber ?? invoice.paymentNumber ?? '',
          date: invoice.paidAt.toISOString(), detail: `KES ${formatNumber(invoice.paymentAmount!)} paid`,
          path: `/finance?section=executed&paymentId=${invoice.paymentId}`,
        })
      }
      return {
        order: {
          kind: 'order', id: order.id, reference: order.purchaseOrderNumber,
          date: (order.issuedAt ?? order.createdAt).toISOString(),
          detail: `${supplierName} · ${quant(item.lineQuantity, unit)} ordered · ${order.status === 'Issued' ? 'Sent to supplier' : order.status}`,
          path: canReadOrders ? `/purchase-orders?orderId=${order.id}` : null,
        },
        records,
        next: nextAction(item, orderInvoices, role, unit),
      }
    }),
  }
}

async function loadInvoices(db: DbExecutor, orderIds: number[]) {
  if (orderIds.length === 0) return []
  return db.select({
    id: supplierInvoices.id, number: supplierInvoices.invoiceNumber, status: supplierInvoices.status,
    orderId: supplierInvoices.purchaseOrderId, capturedAt: supplierInvoices.capturedAt, amount: supplierInvoices.amount,
    authorizationId: paymentAuthorizations.id,
    paymentId: payments.id, paymentNumber: payments.paymentNumber, paidAt: payments.paidAt, paymentAmount: payments.amount,
    receiptNumber: paymentReceipts.receiptNumber,
  }).from(supplierInvoices)
    .leftJoin(paymentAuthorizations, eq(paymentAuthorizations.supplierInvoiceId, supplierInvoices.id))
    .leftJoin(payments, eq(payments.paymentAuthorizationId, paymentAuthorizations.id))
    .leftJoin(paymentReceipts, eq(paymentReceipts.paymentId, payments.id))
    .where(inArray(supplierInvoices.purchaseOrderId, orderIds))
    .orderBy(asc(supplierInvoices.capturedAt), asc(supplierInvoices.id))
}

function nextAction(item: Order, invoices: Invoice[], role: string, unit: string): NextAction | null {
  const { order, receipts, lineQuantity, requiresTechnicalAcceptance, supplierName } = item
  const action = (owner: string, detail: string, path: string | null = null): NextAction =>
    ({ owner, detail, path: role === owner ? path : null })
  const orderPath = `/purchase-orders?orderId=${order.id}`
  switch (order.status) {
    case PurchaseOrderWorkflowStates.Draft: return action('Finance Officer', 'Finish and submit the purchase order.', orderPath)
    case PurchaseOrderWorkflowStates.Submitted: return action('CEO', 'Review the purchase order.', orderPath)
    case PurchaseOrderWorkflowStates.Approved: return action('Finance Officer', 'Issue the approved order to the supplier.', orderPath)
    case PurchaseOrderWorkflowStates.Issued: break
    default: return null
  }

  const relevant = receipts.filter(receipt => receipt.latestReviewOutcome !== TechnicalAcceptanceOutcomes.Rejected)
  const held = relevant.find(receipt => receipt.acceptedQuantity > 0 && requiresTechnicalAcceptance
    && !receipt.postedToStock && !receipt.latestReviewOutcome)
  if (held) return action('Engineer', `Check delivery ${held.receiptNumber}.`, `/delivery-checks?receiptId=${held.id}`)
  const remaining = dec(lineQuantity).minus(sum(relevant.map(receipt => receipt.acceptedQuantity)))
  if (remaining.gt(0)) return {
    owner: 'Supplier', detail: `${supplierName} still owes ${quant(remaining, unit)}.`,
    path: role === 'Storekeeper' ? `/inventory?action=receive&orderId=${order.id}` : null,
  }
  if (!financeRoles.has(role)) return null
  const invoice = invoices.findLast(row => ActiveInvoiceStatuses.some(status => status === row.status)) ?? invoices.at(-1)
  if (!invoice) return action('Finance Officer', 'Capture the supplier invoice.', `/finance?section=invoices&orderId=${order.id}`)
  if (invoice.paymentId !== null || invoice.status === InvoiceStatuses.Paid) return null
  const path = invoicePath(invoice.id)
  switch (invoice.status) {
    case InvoiceStatuses.PendingReview: return action('Finance Officer', `Match invoice ${invoice.number} to the order and delivery.`, path)
    case InvoiceStatuses.AwaitingCeoApproval: return action('CEO', `Review invoice ${invoice.number} for payment.`, path)
    case InvoiceStatuses.ReadyForAuthorization: return action('CEO', `Authorize payment for invoice ${invoice.number}.`, path)
    case InvoiceStatuses.Authorized: return action('Finance Officer', `Pay authorized invoice ${invoice.number}.`,
      invoice.authorizationId !== null ? `/finance?section=authorized&authorizationId=${invoice.authorizationId}` : path)
    case InvoiceStatuses.Mismatch:
    case InvoiceStatuses.Rejected:
    case InvoiceStatuses.Returned:
      return action('Finance Officer', `Check invoice ${invoice.number} and capture the corrected invoice.`, path + `&orderId=${order.id}`)
    default: return action('Finance Officer', `Check the status of invoice ${invoice.number}.`, path)
  }
}

function invoicePath(id: number) {
  return `/finance?section=invoices&view=all&invoiceId=${id}`
}

function invoiceLabel(status: string) {
  switch (status) {
    case InvoiceStatuses.PendingReview: return 'Waiting for match'
    case InvoiceStatuses.AwaitingCeoApproval: return 'Waiting for CEO approval'
    case InvoiceStatuses.ReadyForAuthorization: return 'Ready to authorize'
    default: return status
  }
}

function receiptDetail(receipt: Order['receipts'][number], requiresCheck: boolean, unit: string) {
  const arrived = `${quant(receipt.deliveredQuantity, unit)} delivered`
  if (receipt.latestReviewOutcome === TechnicalAcceptanceOutcomes.Rejected) return `${arrived} · engineer rejected`
  if (requiresCheck && receipt.acceptedQuantity > 0 && !receipt.postedToStock
    && !receipt.latestReviewOutcome) return `${arrived} · waiting for engineer check`
  const tonnes = receipt.acceptedTonnes === null ? '' : ` · ${quant(receipt.acceptedTonnes, 't')} on the delivery notes`
  return `${arrived} · ${quant(receipt.acceptedQuantity, unit)} accepted${tonnes}`
}

function quant(value: number | ReturnType<typeof dec>, unit: string) {
  return `${formatNumber(value, 3).replace(/\.?0+$/, '')} ${unit}`.trim()
}
