import type { CashBookProject, PettyCashRequest, Project, StockBalance } from './api'

export function openProjectIds(projects: readonly Project[]) {
  return new Set(projects.filter(project => project.status === 'Active' || project.status === 'On Hold').map(project => project.id))
}

export function needsReorder(balance: StockBalance) {
  return balance.quantityOnHand <= balance.reorderLevel
}

export function hasBudgetShortfall(project: CashBookProject) {
  return project.allocatedBudget > 0 && project.budgetAvailable < 0
}

export function hasCashDifference(item: PettyCashRequest) {
  const reconciliation = item.latestReconciliation
  return (item.status === 'ReconciliationSubmitted' || item.status === 'Disbursed')
    && reconciliation !== null && reconciliation.status !== 'Approved' && reconciliation.amountUnaccounted !== 0
}
