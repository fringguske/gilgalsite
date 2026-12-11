import { dto, f, type InferDto } from '@/ConstructionMS.Application/Common/Validation'
import { INT_MAX } from '@/ConstructionMS.Application/Common/Pagination'

export const CreateSupplierInvoiceRequestDto = dto({
  purchaseOrderId: f.int().range(1, INT_MAX),
  invoiceNumber: f.string().required().stringLength(100),
  quantity: f.decimal().range('0.001', '999999999999999.999').decimalPrecision(18, 3),
  unitPrice: f.decimal().range('0.01', '9999999999999999.99').decimalPrecision(18, 2),
  amount: f.decimal().range('0.01', '9999999999999999.99').decimalPrecision(18, 2),
  documentReference: f.string().nullable().stringLength(500),
  /** For an order in trips: the tonnes on the invoice. */
  tonnes: f.decimal().nullable().range('0.001', '999999999999999.999').decimalPrecision(18, 3),
  /** For an order in trips priced per tonne: the invoice's price per tonne. */
  pricePerTonne: f.decimal().nullable().range('0.01', '9999999999999999.99').decimalPrecision(18, 2),
})
export type CreateSupplierInvoiceRequestDto = InferDto<typeof CreateSupplierInvoiceRequestDto>

export const ReviewInvoiceRequestDto = dto({
  notes: f.string().nullable().stringLength(1_000),
})
export type ReviewInvoiceRequestDto = InferDto<typeof ReviewInvoiceRequestDto>

export const CeoInvoiceDecisionRequestDto = dto({
  approve: f.bool(),
  notes: f.string().required().stringLength(1_000, 3),
})
export type CeoInvoiceDecisionRequestDto = InferDto<typeof CeoInvoiceDecisionRequestDto>

export const AuthorizePaymentRequestDto = dto({
  notes: f.string().nullable().stringLength(1_000),
})
export type AuthorizePaymentRequestDto = InferDto<typeof AuthorizePaymentRequestDto>

export const ExecutePaymentRequestDto = dto({
  cashAccountId: f.long().nullable().range(1, '9223372036854775807'),
  method: f.string().required().stringLength(30),
  /** Optional; left empty, the payment's own number is recorded in its place. */
  externalReference: f.string().nullable().stringLength(100),
  evidenceReference: f.string().nullable().stringLength(500),
  /** M-Pesa only: Paybill, Till or SendMoney. */
  mpesaChannel: f.string().nullable().stringLength(20),
  /** M-Pesa only: where it was sent, e.g. "Paybill 522522, account 1234". */
  mpesaPaidTo: f.string().nullable().stringLength(120),
  /** M-Pesa only: left empty, the standard Safaricom charge is used; less may be entered, never more. */
  transactionCost: f.decimal().nullable().range('0', '100000').decimalPrecision(18, 2),
})
export type ExecutePaymentRequestDto = InferDto<typeof ExecutePaymentRequestDto>

export interface SupplierInvoiceResponseDto {
  id: number
  invoiceNumber: string
  purchaseOrderId: number
  purchaseOrderNumber: string
  requisitionId: number
  projectId: number
  projectName: string
  supplierId: number
  supplierName: string
  materialName: string
  /** The unit the quantities are in: "trips" for an order in trips, otherwise the material's unit. */
  materialUnit: string
  orderedQuantity: number
  orderedUnitPrice: number
  acceptedQuantity: number
  quantity: number
  unitPrice: number
  amount: number
  documentReference: string | null
  /** 'Trips' for an order in trips, otherwise null. */
  quantityUnit: string | null
  /** For an order in trips: priced 'PerTrip' or 'PerTonne', the agreed price per tonne, and the tonnes. */
  priceBasis: string | null
  orderedPricePerTonne: number | null
  /** The tonnes on the invoice, and on the delivery notes of the trips accepted into the store. */
  tonnes: number | null
  deliveredTonnes: number | null
  pricePerTonne: number | null
  status: string
  quantityMatches: boolean
  priceMatches: boolean
  amountMatches: boolean
  requiresTechnicalAcceptance: boolean
  /** Defaults to "NotRequired". */
  technicalAcceptanceStatus: string
  technicalAcceptanceRequiredCount: number
  technicalAcceptanceAcceptedCount: number
  technicalAcceptanceRejectedCount: number
  latestTechnicalReviewerName: string | null
  latestTechnicalReviewAt: Date | null
  requiresCeoApproval: boolean
  matchNotes: string | null
  capturedByName: string
  capturedAt: Date
  reviewedByUserId: number | null
  reviewedByName: string | null
  reviewedAt: Date | null
  ceoDecision: string | null
  ceoDecisionNotes: string | null
  ceoDecisionAt: Date | null
  authorization: PaymentAuthorizationResponseDto | null
  payment: PaymentResponseDto | null
}

export interface PaymentAuthorizationResponseDto {
  id: number
  authorizationNumber: string
  supplierInvoiceId: number
  projectId: number
  amount: number
  supplierName: string
  projectName: string
  authorizedByUserId: number
  authorizedByName: string
  notes: string | null
  authorizedAt: Date
  isPaid: boolean
  /** How the supplier can be paid on M-Pesa, from the supplier register. */
  supplierMpesa: SupplierMpesaDetailsDto
}

export interface SupplierMpesaDetailsDto {
  phoneNumber: string | null
  paybillNumber: string | null
  paybillAccount: string | null
  tillNumber: string | null
}

export interface PaymentResponseDto {
  id: number
  paymentNumber: string
  displayNumber: string
  paymentAuthorizationId: number
  amount: number
  method: string
  externalReference: string
  evidenceReference: string | null
  paidByName: string
  paidAt: Date
  receiptNumber: string
  requisitionId: number | null
  invoiceNumber: string
  projectId: number
  projectName: string
  supplierName: string
  materialName: string | null
  /** The invoiced quantity, in the material's unit. */
  quantity: number
  unit: string | null
  mpesaChannel: string | null
  mpesaPaidTo: string | null
  /** What M-Pesa charged on top of the amount; 0 for other methods. */
  transactionCost: number
}

export interface CashBookResponseDto {
  generatedAt: Date
  projects: CashBookProjectResponseDto[]
}

export interface CashBookProjectResponseDto {
  projectId: number
  projectName: string
  allocatedBudget: number
  supplierPayments: number
  pettyCashSpent: number
  /** Fuel bought for vehicles, charged to this building. */
  fuelSpent: number
  /** M-Pesa charges on supplier payments, petty cash handovers and fuel. */
  transactionCosts: number
  openCommitments: number
  cashAwaitingAccountability: number
  totalUsed: number
  budgetAvailable: number
  entryCount: number
  recentEntries: CashBookEntryResponseDto[]
}

export interface CashBookEntryResponseDto {
  entryType: string
  title: string
  detail: string
  amount: number
  state: string
  occurredAt: Date
}

export interface ControlEventResponseDto {
  chainKey: string
  sequenceNumber: number
  requisitionId: number | null
  projectId: number
  projectName: string
  entityType: string
  entityId: number
  referenceNumber: string
  eventType: string
  actorName: string
  actorRole: string
  materialName: string | null
  materialUnit: string | null
  requestedQuantity: number | null
  eventQuantity: number | null
  detailsJson: string | null
  occurredAt: Date
  eventHash: string
}

/** The Finance Officer records money released from a building's allocated budget into one of its cash accounts. */
export const RequestCashTopUpDto = dto({
  projectId: f.int().range(1, 2_147_483_647),
  /** An existing cash account of the building, or the name of a new one (created when the CEO approves). */
  cashAccountName: f.string().required().stringLength(100, 2),
  amount: f.decimal().range('1', '9999999999999999.99').decimalPrecision(18, 2),
  method: f.string().required().stringLength(30),
  /** The M-Pesa code, bank slip or cheque number of the transfer, if there is one. */
  externalReference: f.string().nullable().stringLength(100),
  notes: f.string().nullable().stringLength(1_000),
})
export type RequestCashTopUpDto = InferDto<typeof RequestCashTopUpDto>

export const CashTopUpDecisionDto = dto({
  approve: f.bool(),
  /** Required when not approving. */
  notes: f.string().nullable().stringLength(1_000),
})
export type CashTopUpDecisionDto = InferDto<typeof CashTopUpDecisionDto>

export interface CashTopUpResponseDto {
  id: number
  topUpNumber: string
  projectId: number
  projectName: string
  cashAccountName: string
  /** True while no cash account of that name exists yet; the CEO's approval creates it. */
  isNewAccount: boolean
  amount: number
  method: string
  externalReference: string | null
  notes: string | null
  /** Released: recorded by the Finance Officer and in the account at once. The others are top-ups recorded earlier. */
  status: 'AwaitingApproval' | 'Approved' | 'Rejected' | 'Released'
  requestedByUserId: number
  requestedByName: string
  requestedAt: Date
  decidedByName: string | null
  decidedAt: Date | null
  decisionNotes: string | null
}

/** How much of a building's allocated budget has reached its cash accounts. */
export interface BudgetReleaseDto {
  projectId: number
  projectName: string
  allocated: string
  released: string
  /** Top-ups and opening cash waiting for the CEO. */
  pending: string
  /** What can still be released. Negative when the budget was lowered below what was already released. */
  available: string
  /** What the building's cash accounts hold now. */
  cashInHand: string
}

export interface CashTopUpListResponseDto {
  items: CashTopUpResponseDto[]
  budgets: BudgetReleaseDto[]
}
