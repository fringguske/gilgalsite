import { and, desc, eq, inArray, ne, sql, sum } from 'drizzle-orm'
import { InvalidOperationError } from '@/ConstructionMS.Application/Common/Exceptions'
import { dec, formatNumber, type Decimal } from '@/ConstructionMS.Application/Common/Money'
import type { DbExecutor } from '../../Data/AppDbContext'
import {
  cashLedgerEntries, cashTopUps, openingCashLines, openingPositionBatches, projectBudgets, projects,
} from '../../Data/schema'

/**
 * All money a building spends comes out of its allocated budget. Money reaches a cash account in two ways, and
 * both count as released from the budget: opening cash (approved once, when the account is set up) and top-ups.
 * What is released, plus what is waiting for the CEO, can never exceed the allocated budget.
 */
export interface BudgetReleaseState {
  projectId: number
  projectName: string
  allocated: Decimal
  released: Decimal
  pending: Decimal
  available: Decimal
}

/** Ledger lines that bring budget money into a cash account. Returned petty cash and corrections do not. */
export const BudgetReleaseEntryTypes = ['OpeningBalance', 'BudgetRelease'] as const

/** Serializes budget releases for one building so two approvals cannot both spend the same headroom. */
export async function lockBudgetReleaseAsync(tx: DbExecutor, projectId: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${projectId}, hashtext('BudgetRelease'))`)
}

export async function budgetReleaseStatesAsync(
  db: DbExecutor,
  projectIds: number[],
  options: { excludeTopUpId?: number; excludeOpeningBatchId?: number } = {},
): Promise<Map<number, BudgetReleaseState>> {
  const states = new Map<number, BudgetReleaseState>()
  if (projectIds.length === 0) return states

  const projectRows = await db.select({ id: projects.id, name: projects.name, budget: projects.budget })
    .from(projects).where(inArray(projects.id, projectIds))
  // The latest approved budget revision is the allocation; a project without one uses its starting budget.
  const revisions = await db.select({ projectId: projectBudgets.projectId, amount: projectBudgets.approvedAmount })
    .from(projectBudgets).where(inArray(projectBudgets.projectId, projectIds))
    .orderBy(desc(projectBudgets.createdAt), desc(projectBudgets.id))
  const latest = new Map<number, number>()
  for (const revision of revisions) if (!latest.has(revision.projectId)) latest.set(revision.projectId, revision.amount)

  const released = await db.select({ projectId: cashLedgerEntries.projectId, amount: sum(cashLedgerEntries.amountDelta) })
    .from(cashLedgerEntries)
    .where(and(inArray(cashLedgerEntries.projectId, projectIds), inArray(cashLedgerEntries.entryType, [...BudgetReleaseEntryTypes])))
    .groupBy(cashLedgerEntries.projectId)
  const pendingTopUps = await db.select({ projectId: cashTopUps.projectId, amount: sum(cashTopUps.amount) })
    .from(cashTopUps)
    .where(and(
      inArray(cashTopUps.projectId, projectIds),
      eq(cashTopUps.status, 'AwaitingApproval'),
      options.excludeTopUpId === undefined ? undefined : ne(cashTopUps.id, options.excludeTopUpId)))
    .groupBy(cashTopUps.projectId)
  const pendingOpening = await db.select({ projectId: openingPositionBatches.projectId, amount: sum(openingCashLines.amount) })
    .from(openingCashLines)
    .innerJoin(openingPositionBatches, eq(openingCashLines.openingPositionBatchId, openingPositionBatches.id))
    .where(and(
      inArray(openingPositionBatches.projectId, projectIds),
      eq(openingPositionBatches.positionType, 'Cash'),
      inArray(openingPositionBatches.status, ['AwaitingVerification', 'AwaitingApproval']),
      options.excludeOpeningBatchId === undefined ? undefined : ne(openingPositionBatches.id, options.excludeOpeningBatchId)))
    .groupBy(openingPositionBatches.projectId)

  const amountFor = (rows: { projectId: number; amount: string | null }[], projectId: number) =>
    dec(rows.find(row => row.projectId === projectId)?.amount ?? 0)
  for (const project of projectRows) {
    const allocated = dec(latest.get(project.id) ?? project.budget)
    const releasedAmount = amountFor(released, project.id)
    const pending = amountFor(pendingTopUps, project.id).plus(amountFor(pendingOpening, project.id))
    states.set(project.id, {
      projectId: project.id,
      projectName: project.name,
      allocated,
      released: releasedAmount,
      pending,
      available: allocated.minus(releasedAmount).minus(pending),
    })
  }
  return states
}

/** Refuses `amount` when it is more than the building has left to release from its allocated budget. */
export function requireWithinBudget(state: BudgetReleaseState | undefined, amount: Decimal | number): void {
  if (!state) throw new InvalidOperationError('The building for this money was not found.')
  const requested = dec(amount)
  if (requested.lte(state.available)) return
  const left = state.available.gt(0) ? state.available : dec(0)
  const waiting = state.pending.gt(0) ? `, KES ${formatNumber(state.pending)} waiting for the CEO` : ''
  throw new InvalidOperationError(
    `${state.projectName} has only KES ${formatNumber(left)} of its budget left to release `
    + `(allocated KES ${formatNumber(state.allocated)}, already released KES ${formatNumber(state.released)}${waiting}). `
    + 'The CEO can raise the budget on the project first.')
}
