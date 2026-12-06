import { and, asc, eq, gt, gte, inArray, lt, notExists, sql, sum, type AnyColumn, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { dec, type Decimal } from '@/ConstructionMS.Application/Common/Money'
import type { CashBookMovement, CashBookStatementDto, CashBookStatementFilters } from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import { PettyCashReconciliationStatuses } from '@/ConstructionMS.Domain/Entities/FinanceEntities'
import { IsolationLevel, type AppDbContext, type DbExecutor } from '../../Data/AppDbContext'
import {
  cashAccounts, cashLedgerEntries, paymentAuthorizations, payments, pettyCashDisbursements,
  pettyCashReconciliations, pettyCashRequests, projects, supplierInvoices, suppliers,
} from '../../Data/schema'

const ledger = cashLedgerEntries
const returnRequest = alias(pettyCashRequests, 'cash_return_request')
const descriptions: Record<string, string> = {
  OpeningBalance: 'Opening cash posted',
  SupplierPayment: 'Supplier payment',
  PettyCashDisbursement: 'Petty cash disbursed',
  CashReturn: 'Petty cash returned',
  ControlledCorrection: 'Cash correction',
}

function amountColumns(delta: Decimal) {
  return {
    cashIn: delta.gt(0) ? delta.toFixed(2) : null,
    cashOut: delta.lt(0) ? delta.abs().toFixed(2) : null,
  }
}

export async function readCashBookStatement(db: AppDbContext, filters: CashBookStatementFilters, scope: SQL | undefined): Promise<CashBookStatementDto> {
  const firstDay = `${filters.month}-01`
  const startsAt = sql`(${firstDay}::date::timestamp AT TIME ZONE 'Africa/Nairobi')`
  const endsAt = sql`((${firstDay}::date + interval '1 month') AT TIME ZONE 'Africa/Nairobi')`
  const inMonth = (column: AnyColumn) => and(gte(column, startsAt), lt(column, endsAt))

  return db.transaction(async tx => {
    const visibleProjects = await tx.select({ id: projects.id, name: projects.name })
      .from(projects).where(scope).orderBy(asc(projects.name), asc(projects.id))
    const projectNames = new Map(visibleProjects.map(project => [project.id, project.name]))
    const visibleIds = [...projectNames.keys()]
    const accounts = visibleIds.length ? await tx
      .select({ id: cashAccounts.id, projectId: cashAccounts.projectId, name: cashAccounts.name })
      .from(cashAccounts).where(inArray(cashAccounts.projectId, visibleIds))
      .orderBy(asc(cashAccounts.name), asc(cashAccounts.id)) : []
    const projectIds = filters.projectId === null ? visibleIds : visibleIds.filter(id => id === filters.projectId)
    const selectedProjects = new Set(projectIds)
    const accountNames = new Map(accounts
      .filter(account => selectedProjects.has(account.projectId) && (filters.cashAccountId === null || account.id === filters.cashAccountId))
      .map(account => [account.id, account.name]))

    let openingBalance = dec(0)
    let receipts = dec(0)
    let paymentsTotal = dec(0)
    const movements: CashBookMovement[] = []
    let balance = openingBalance
    if (accountNames.size) {
      const accountFilter = inArray(ledger.cashAccountId, [...accountNames.keys()])
      const [prior] = await tx.select({ amount: sum(ledger.amountDelta) }).from(ledger)
        .where(and(accountFilter, lt(ledger.postedAt, startsAt)))
      openingBalance = dec(prior?.amount)
      balance = openingBalance

      const rows = await tx.select({
        id: ledger.id,
        accountId: ledger.cashAccountId,
        projectId: ledger.projectId,
        reference: ledger.referenceNumber,
        occurredAt: ledger.postedAt,
        entryType: ledger.entryType,
        amount: sql<string>`${ledger.amountDelta}::text`,
        notes: ledger.notes,
        description: sql<string | null>`coalesce(${suppliers.name}, ${pettyCashRequests.purpose}, ${returnRequest.purpose})`,
      }).from(ledger)
        .leftJoin(payments, and(eq(ledger.referenceType, 'Payment'), eq(payments.id, ledger.referenceId)))
        .leftJoin(paymentAuthorizations, eq(paymentAuthorizations.id, payments.paymentAuthorizationId))
        .leftJoin(supplierInvoices, eq(supplierInvoices.id, paymentAuthorizations.supplierInvoiceId))
        .leftJoin(suppliers, eq(suppliers.id, supplierInvoices.supplierId))
        .leftJoin(pettyCashDisbursements, and(eq(ledger.referenceType, 'PettyCashDisbursement'), eq(pettyCashDisbursements.id, ledger.referenceId)))
        .leftJoin(pettyCashRequests, eq(pettyCashRequests.id, pettyCashDisbursements.pettyCashRequestId))
        .leftJoin(pettyCashReconciliations, and(eq(ledger.referenceType, 'PettyCashReconciliation'), eq(pettyCashReconciliations.id, ledger.referenceId)))
        .leftJoin(returnRequest, eq(returnRequest.id, pettyCashReconciliations.pettyCashRequestId))
        .where(and(accountFilter, inMonth(ledger.postedAt)))
        .orderBy(asc(ledger.postedAt), asc(ledger.id))

      for (const row of rows) {
        const delta = dec(row.amount)
        balance = balance.plus(delta)
        if (delta.gt(0)) receipts = receipts.plus(delta)
        if (delta.lt(0)) paymentsTotal = paymentsTotal.minus(delta)
        const kind = descriptions[row.entryType] ?? row.entryType
        movements.push({
          id: `ledger-${row.id}`,
          reference: row.reference,
          occurredAt: row.occurredAt.toISOString(),
          description: row.description ?? kind,
          detail: [row.description && kind, row.notes !== row.description && row.notes].filter(Boolean).join(' · ') || null,
          projectName: projectNames.get(row.projectId)!,
          accountName: accountNames.get(row.accountId)!,
          ...amountColumns(delta),
          balance: balance.toFixed(2),
        })
      }
    }

    // The posting workflows also support projects without configured cash accounts.
    const unassignedMovements = filters.cashAccountId === null && projectIds.length
      ? await readUnassignedMovements(tx, projectIds, projectNames, inMonth) : []
    return {
      month: filters.month, projects: visibleProjects, accounts,
      openingBalance: openingBalance.toFixed(2),
      totalReceipts: receipts.toFixed(2),
      totalPayments: paymentsTotal.toFixed(2),
      closingBalance: balance.toFixed(2),
      movements, unassignedMovements,
    }
  }, { isolationLevel: IsolationLevel.RepeatableRead, accessMode: 'read only' })
}

async function readUnassignedMovements(
  tx: DbExecutor, projectIds: number[], projectNames: Map<number, string>, inMonth: (column: AnyColumn) => SQL | undefined,
): Promise<CashBookMovement[]> {
  const missingPosting = (referenceType: string, referenceId: AnyColumn, entryType: string) => notExists(tx
    .select({ one: sql`1` }).from(ledger)
    .where(and(eq(ledger.referenceType, referenceType), eq(ledger.referenceId, referenceId), eq(ledger.entryType, entryType))))

  const supplierRows = await tx.select({
    id: sql<string>`'payment-' || ${payments.id}`,
    projectId: supplierInvoices.projectId,
    reference: payments.paymentNumber,
    occurredAt: payments.paidAt,
    description: suppliers.name,
    detail: sql<string>`'Supplier invoice ' || ${supplierInvoices.invoiceNumber}`,
    amount: sql<string>`(-${payments.amount})::text`,
  }).from(payments)
    .innerJoin(paymentAuthorizations, eq(paymentAuthorizations.id, payments.paymentAuthorizationId))
    .innerJoin(supplierInvoices, eq(supplierInvoices.id, paymentAuthorizations.supplierInvoiceId))
    .innerJoin(suppliers, eq(suppliers.id, supplierInvoices.supplierId))
    .where(and(inArray(supplierInvoices.projectId, projectIds), inMonth(payments.paidAt),
      missingPosting('Payment', payments.id, 'SupplierPayment')))

  const disbursementRows = await tx.select({
    id: sql<string>`'disbursement-' || ${pettyCashDisbursements.id}`,
    projectId: pettyCashRequests.projectId,
    reference: pettyCashDisbursements.disbursementNumber,
    occurredAt: pettyCashDisbursements.disbursedAt,
    description: pettyCashRequests.purpose,
    detail: sql<string>`'Petty cash disbursed to ' || ${pettyCashDisbursements.recipientName}`,
    amount: sql<string>`(-${pettyCashDisbursements.amount})::text`,
  }).from(pettyCashDisbursements)
    .innerJoin(pettyCashRequests, eq(pettyCashRequests.id, pettyCashDisbursements.pettyCashRequestId))
    .where(and(inArray(pettyCashRequests.projectId, projectIds), inMonth(pettyCashDisbursements.disbursedAt),
      missingPosting('PettyCashDisbursement', pettyCashDisbursements.id, 'PettyCashDisbursement')))

  const returnRows = await tx.select({
    id: sql<string>`'return-' || ${pettyCashReconciliations.id}`,
    projectId: pettyCashRequests.projectId,
    reference: pettyCashReconciliations.reconciliationNumber,
    occurredAt: pettyCashReconciliations.reviewedAt,
    description: pettyCashRequests.purpose,
    detail: sql<string>`'Petty cash returned'`,
    amount: sql<string>`${pettyCashReconciliations.amountReturned}::text`,
  }).from(pettyCashReconciliations)
    .innerJoin(pettyCashRequests, eq(pettyCashRequests.id, pettyCashReconciliations.pettyCashRequestId))
    .where(and(inArray(pettyCashRequests.projectId, projectIds), inMonth(pettyCashReconciliations.reviewedAt),
      eq(pettyCashReconciliations.status, PettyCashReconciliationStatuses.Approved),
      gt(pettyCashReconciliations.amountReturned, 0),
      missingPosting('PettyCashReconciliation', pettyCashReconciliations.id, 'CashReturn')))

  return [...supplierRows, ...disbursementRows, ...returnRows]
    .flatMap(({ projectId, occurredAt, amount, ...row }) => occurredAt ? [{
      ...row,
      occurredAt: occurredAt.toISOString(),
      projectName: projectNames.get(projectId)!,
      accountName: null,
      ...amountColumns(dec(amount)),
      balance: null,
    }] : [])
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.reference.localeCompare(b.reference))
}
