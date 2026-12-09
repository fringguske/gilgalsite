import { and, asc, eq, gt, gte, inArray, lt, notExists, sql, sum, type AnyColumn, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { dec, type Decimal } from '@/ConstructionMS.Application/Common/Money'
import type { CashBookMovement, CashBookStatementDto, CashBookStatementFilters } from '@/ConstructionMS.Application/DTOs/Finance/CashBookStatementDto'
import { PettyCashReconciliationStatuses } from '@/ConstructionMS.Domain/Entities/FinanceEntities'
import { IsolationLevel, type AppDbContext, type DbExecutor } from '../../Data/AppDbContext'
import { budgetReleaseStatesAsync } from './BudgetRelease'
import {
  cashAccounts, cashLedgerEntries, fuelReceipts, paymentAuthorizations, payments, pettyCashDisbursements,
  pettyCashReconciliations, pettyCashRequests, projects, supplierInvoices, suppliers, vehicles,
} from '../../Data/schema'

const ledger = cashLedgerEntries
const returnRequest = alias(pettyCashRequests, 'cash_return_request')
const descriptions: Record<string, string> = {
  OpeningBalance: 'Opening cash posted',
  SupplierPayment: 'Supplier payment',
  PettyCashDisbursement: 'Petty cash disbursed',
  CashReturn: 'Petty cash returned',
  ControlledCorrection: 'Cash correction',
  BudgetRelease: 'Money released from the budget',
  TransactionCost: 'M-Pesa transaction cost',
  FuelPurchase: 'Fuel',
}

const SourceTypes = new Set(['Payment', 'PettyCashDisbursement', 'PettyCashReconciliation', 'CashTopUp', 'OpeningPosition', 'ControlledCorrection', 'FuelReceipt'])

function sourceTypeOf(referenceType: string): CashBookMovement['sourceType'] {
  return SourceTypes.has(referenceType) ? referenceType as CashBookMovement['sourceType'] : null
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
        referenceType: ledger.referenceType,
        referenceId: ledger.referenceId,
        amount: sql<string>`${ledger.amountDelta}::text`,
        notes: ledger.notes,
        description: sql<string | null>`coalesce(${suppliers.name}, ${pettyCashRequests.purpose}, ${returnRequest.purpose},
          'Fuel for ' || ${vehicles.registrationNumber})`,
      }).from(ledger)
        .leftJoin(payments, and(eq(ledger.referenceType, 'Payment'), eq(payments.id, ledger.referenceId)))
        .leftJoin(paymentAuthorizations, eq(paymentAuthorizations.id, payments.paymentAuthorizationId))
        .leftJoin(supplierInvoices, eq(supplierInvoices.id, paymentAuthorizations.supplierInvoiceId))
        .leftJoin(suppliers, eq(suppliers.id, supplierInvoices.supplierId))
        .leftJoin(pettyCashDisbursements, and(eq(ledger.referenceType, 'PettyCashDisbursement'), eq(pettyCashDisbursements.id, ledger.referenceId)))
        .leftJoin(pettyCashRequests, eq(pettyCashRequests.id, pettyCashDisbursements.pettyCashRequestId))
        .leftJoin(pettyCashReconciliations, and(eq(ledger.referenceType, 'PettyCashReconciliation'), eq(pettyCashReconciliations.id, ledger.referenceId)))
        .leftJoin(returnRequest, eq(returnRequest.id, pettyCashReconciliations.pettyCashRequestId))
        .leftJoin(fuelReceipts, and(eq(ledger.referenceType, 'FuelReceipt'), eq(fuelReceipts.id, ledger.referenceId)))
        .leftJoin(vehicles, eq(vehicles.id, fuelReceipts.vehicleId))
        .where(and(accountFilter, inMonth(ledger.postedAt)))
        .orderBy(asc(ledger.postedAt), asc(ledger.id))

      for (const row of rows) {
        const delta = dec(row.amount)
        balance = balance.plus(delta)
        if (delta.gt(0)) receipts = receipts.plus(delta)
        if (delta.lt(0)) paymentsTotal = paymentsTotal.minus(delta)
        const kind = descriptions[row.entryType] ?? row.entryType
        // A transaction cost is named for what it is; the supplier or petty cash purpose it belongs to follows.
        const named = row.entryType === 'TransactionCost'
          ? { description: kind, detail: [row.description, row.notes].filter(Boolean).join(' · ') || null }
          : {
              description: row.description ?? kind,
              detail: [row.description && kind, row.notes !== row.description && row.notes].filter(Boolean).join(' · ') || null,
            }
        movements.push({
          id: `ledger-${row.id}`,
          reference: row.reference,
          occurredAt: row.occurredAt.toISOString(),
          ...named,
          projectName: projectNames.get(row.projectId)!,
          accountName: accountNames.get(row.accountId)!,
          ...amountColumns(delta),
          balance: balance.toFixed(2),
          sourceType: sourceTypeOf(row.referenceType),
          sourceId: row.referenceId,
          kind,
        })
      }
    }

    // The posting workflows also support projects without configured cash accounts.
    const unassignedMovements = filters.cashAccountId === null && projectIds.length
      ? await readUnassignedMovements(tx, projectIds, projectNames, inMonth) : []
    const budgetStates = [...(await budgetReleaseStatesAsync(tx, projectIds)).values()]
    const total = (pick: (state: typeof budgetStates[number]) => ReturnType<typeof dec>) =>
      budgetStates.reduce((sum, state) => sum.plus(pick(state)), dec(0)).toFixed(2)
    const budget = budgetStates.length ? {
      allocated: total(state => state.allocated),
      released: total(state => state.released),
      pending: total(state => state.pending),
      available: total(state => state.available),
    } : null
    return {
      month: filters.month, budget, projects: visibleProjects, accounts,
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
    sourceType: sql<'Payment'>`'Payment'`,
    sourceId: payments.id,
    kind: sql<string>`'Supplier payment'`,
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
    sourceType: sql<'PettyCashDisbursement'>`'PettyCashDisbursement'`,
    sourceId: pettyCashDisbursements.id,
    kind: sql<string>`'Petty cash disbursed'`,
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

  // M-Pesa charges on payments and handovers that were not taken from a cash account.
  const supplierCostRows = await tx.select({
    id: sql<string>`'payment-cost-' || ${payments.id}`,
    sourceType: sql<'Payment'>`'Payment'`,
    sourceId: payments.id,
    kind: sql<string>`'M-Pesa transaction cost'`,
    projectId: supplierInvoices.projectId,
    reference: payments.paymentNumber,
    occurredAt: payments.paidAt,
    description: sql<string>`'M-Pesa transaction cost'`,
    detail: suppliers.name,
    amount: sql<string>`(-${payments.transactionCost})::text`,
  }).from(payments)
    .innerJoin(paymentAuthorizations, eq(paymentAuthorizations.id, payments.paymentAuthorizationId))
    .innerJoin(supplierInvoices, eq(supplierInvoices.id, paymentAuthorizations.supplierInvoiceId))
    .innerJoin(suppliers, eq(suppliers.id, supplierInvoices.supplierId))
    .where(and(inArray(supplierInvoices.projectId, projectIds), inMonth(payments.paidAt), gt(payments.transactionCost, 0),
      missingPosting('Payment', payments.id, 'TransactionCost')))

  const disbursementCostRows = await tx.select({
    id: sql<string>`'disbursement-cost-' || ${pettyCashDisbursements.id}`,
    sourceType: sql<'PettyCashDisbursement'>`'PettyCashDisbursement'`,
    sourceId: pettyCashDisbursements.id,
    kind: sql<string>`'M-Pesa transaction cost'`,
    projectId: pettyCashRequests.projectId,
    reference: pettyCashDisbursements.disbursementNumber,
    occurredAt: pettyCashDisbursements.disbursedAt,
    description: sql<string>`'M-Pesa transaction cost'`,
    detail: pettyCashRequests.purpose,
    amount: sql<string>`(-${pettyCashDisbursements.transactionCost})::text`,
  }).from(pettyCashDisbursements)
    .innerJoin(pettyCashRequests, eq(pettyCashRequests.id, pettyCashDisbursements.pettyCashRequestId))
    .where(and(inArray(pettyCashRequests.projectId, projectIds), inMonth(pettyCashDisbursements.disbursedAt),
      gt(pettyCashDisbursements.transactionCost, 0),
      missingPosting('PettyCashDisbursement', pettyCashDisbursements.id, 'TransactionCost')))

  // Fuel recorded for a building without a cash account, and the M-Pesa charge on it.
  const fuelRows = await tx.select({
    id: sql<string>`'fuel-' || ${fuelReceipts.id}`,
    sourceType: sql<'FuelReceipt'>`'FuelReceipt'`,
    sourceId: fuelReceipts.id,
    kind: sql<string>`'Fuel'`,
    projectId: fuelReceipts.projectId,
    reference: fuelReceipts.fuelNumber,
    occurredAt: fuelReceipts.recordedAt,
    description: sql<string>`'Fuel for ' || ${vehicles.registrationNumber}`,
    detail: sql<string>`'Fuel · ' || to_char(${fuelReceipts.litres}, 'FM999,999,990.00') || ' L at ' || ${fuelReceipts.stationName}`,
    amount: sql<string>`(-${fuelReceipts.amount})::text`,
  }).from(fuelReceipts)
    .innerJoin(vehicles, eq(vehicles.id, fuelReceipts.vehicleId))
    .where(and(inArray(fuelReceipts.projectId, projectIds), inMonth(fuelReceipts.recordedAt),
      missingPosting('FuelReceipt', fuelReceipts.id, 'FuelPurchase')))

  const fuelCostRows = await tx.select({
    id: sql<string>`'fuel-cost-' || ${fuelReceipts.id}`,
    sourceType: sql<'FuelReceipt'>`'FuelReceipt'`,
    sourceId: fuelReceipts.id,
    kind: sql<string>`'M-Pesa transaction cost'`,
    projectId: fuelReceipts.projectId,
    reference: fuelReceipts.fuelNumber,
    occurredAt: fuelReceipts.recordedAt,
    description: sql<string>`'M-Pesa transaction cost'`,
    detail: sql<string>`'Fuel for ' || ${vehicles.registrationNumber}`,
    amount: sql<string>`(-${fuelReceipts.transactionCost})::text`,
  }).from(fuelReceipts)
    .innerJoin(vehicles, eq(vehicles.id, fuelReceipts.vehicleId))
    .where(and(inArray(fuelReceipts.projectId, projectIds), inMonth(fuelReceipts.recordedAt), gt(fuelReceipts.transactionCost, 0),
      missingPosting('FuelReceipt', fuelReceipts.id, 'TransactionCost')))

  const returnRows = await tx.select({
    id: sql<string>`'return-' || ${pettyCashReconciliations.id}`,
    sourceType: sql<'PettyCashReconciliation'>`'PettyCashReconciliation'`,
    sourceId: pettyCashReconciliations.id,
    kind: sql<string>`'Petty cash returned'`,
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

  return [...supplierRows, ...supplierCostRows, ...disbursementRows, ...disbursementCostRows, ...fuelRows, ...fuelCostRows, ...returnRows]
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
