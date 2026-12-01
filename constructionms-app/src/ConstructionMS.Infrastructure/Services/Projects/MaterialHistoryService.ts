import { createHash } from 'node:crypto'
import { and, asc, count, desc, eq, getTableColumns, isNotNull, sql, sum } from 'drizzle-orm'
import { KeyNotFoundError } from '@/ConstructionMS.Application/Common/Exceptions'
import { historyColumns, historyPageSize, type HistoryLine, type MaterialHistory } from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import type { IProjectService } from '@/ConstructionMS.Application/Services/Projects/IProjectService'
import type { AppDbContext } from '../../Data/AppDbContext'
import { historicalMaterialEntries as history, users } from '../../Data/schema'

export class MaterialHistoryService {
  constructor(private readonly db: AppDbContext, private readonly projects: IProjectService) {}

  private async requireProject(actorId: number, projectId: number) {
    if (!await this.projects.getByIdAsync(actorId, projectId)) throw new KeyNotFoundError('Building not found.')
  }

  async list(projectId: number, actorId: number, page: number): Promise<MaterialHistory> {
    await this.requireProject(actorId, projectId)
    const scope = eq(history.projectId, projectId)
    return this.db.transaction(async tx => {
      const [totals] = await tx.select({ total: count(), paid: sum(history.paid) }).from(history).where(scope)
      // Units are part of the grouping: bags, tonnes and pieces must never be summed together.
      const material = sql<string>`lower(${history.material})`
      const unit = sql<string>`lower(${history.unit})`
      const materials = await tx.select({
        material: sql<string>`min(${history.material})`, unit: sql<string | null>`min(${history.unit})`,
        ordered: sum(history.ordered), received: sum(history.received), used: sum(history.used), paid: sum(history.paid),
      }).from(history).where(and(scope, isNotNull(history.material)))
        .groupBy(material, unit).orderBy(asc(material), asc(unit))
      const { fingerprint, projectId: building, recordedAt, ...columns } = getTableColumns(history)
      const entries = await tx.select({ ...columns, recorder: users.fullName }).from(history)
        .innerJoin(users, eq(users.id, history.recordedBy)).where(scope)
        .orderBy(desc(history.date), desc(history.id)).limit(historyPageSize).offset((page - 1) * historyPageSize)
      return { total: totals!.total, paid: totals!.paid ?? '0', materials, entries }
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  async add(projectId: number, actorId: number, role: string, entries: HistoryLine[]) {
    await this.requireProject(actorId, projectId)
    const values = entries.map(line => {
      const identity = historyColumns.map(key => line[key]?.toLowerCase() ?? null)
      return { ...line, projectId, recordedBy: actorId, recordedRole: role,
        fingerprint: createHash('sha256').update(JSON.stringify(identity)).digest('hex') }
    })
    // One insert for the entire batch. A project-scoped unique key also handles concurrent retries.
    const saved = await this.db.insert(history).values(values)
      .onConflictDoNothing({ target: [history.projectId, history.fingerprint] }).returning({ id: history.id })
    let receiptEntryId: number | null = null
    if (values.length === 1) {
      // A retry after a lost response can still attach the receipt to the original row.
      const [entry] = saved.length ? saved : await this.db.select({ id: history.id }).from(history)
        .where(and(eq(history.projectId, projectId), eq(history.fingerprint, values[0]!.fingerprint),
          eq(history.recordedBy, actorId), eq(history.recordedRole, role)))
      receiptEntryId = entry?.id ?? null
    }
    return { added: saved.length, duplicates: entries.length - saved.length, receiptEntryId }
  }
}
