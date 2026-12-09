export const cashBookMonthPattern = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/

const kenyaMonth = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit',
})

export function currentCashBookMonth() {
  return kenyaMonth.format(new Date())
}

export interface CashBookStatementFilters {
  month: string
  projectId: number | null
  cashAccountId: number | null
}

export interface CashBookMovement {
  id: string
  reference: string
  occurredAt: string
  description: string
  detail: string | null
  projectName: string
  accountName: string | null
  cashIn: string | null
  cashOut: string | null
  balance: string | null
  /** The record the line comes from, so the page can link to it and its documents. */
  sourceType: 'Payment' | 'PettyCashDisbursement' | 'PettyCashReconciliation' | 'CashTopUp' | 'OpeningPosition' | 'ControlledCorrection' | 'FuelReceipt' | null
  sourceId: number | null
  /** What kind of line it is, e.g. "Supplier payment" or "M-Pesa transaction cost". */
  kind: string
}

/** How much of the selected buildings' allocated budget has reached their cash accounts (all time, not per month). */
export interface CashBookBudgetDto {
  allocated: string
  released: string
  /** Top-ups and opening cash waiting for the CEO. */
  pending: string
  available: string
}

export interface CashBookStatementDto {
  month: string
  budget: CashBookBudgetDto | null
  projects: { id: number; name: string }[]
  accounts: { id: number; projectId: number; name: string }[]
  openingBalance: string
  totalReceipts: string
  totalPayments: string
  closingBalance: string
  movements: CashBookMovement[]
  unassignedMovements: CashBookMovement[]
}
