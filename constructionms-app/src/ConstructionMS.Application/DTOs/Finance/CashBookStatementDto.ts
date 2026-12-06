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
}

export interface CashBookStatementDto {
  month: string
  projects: { id: number; name: string }[]
  accounts: { id: number; projectId: number; name: string }[]
  openingBalance: string
  totalReceipts: string
  totalPayments: string
  closingBalance: string
  movements: CashBookMovement[]
  unassignedMovements: CashBookMovement[]
}
