import { createHash, randomBytes } from 'node:crypto'
import { and, count, desc, eq, exists, gt, gte, ilike, inArray, isNotNull, isNull, lte, or, sql, sum, type AnyColumn, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { ArgumentError, InvalidOperationError, KeyNotFoundError } from '@/ConstructionMS.Application/Common/Exceptions'
import { Pagination } from '@/ConstructionMS.Application/Common/Pagination'
import { createPaginatedResult, type PaginatedResult } from '@/ConstructionMS.Application/Common/PaginatedResult'
import {
  balanceKey, catalogMatchName, catalogMatchUnit, historyBalances, historyPageSize, historyWriters, isUnnamedHistoryMaterial, withoutTranscriberPhrase,
  type BalanceInput, type BuildingHistoryBalances, type HistoryBalance, type HistoryBalanceWithStock, type HistoryEntry,
  type HistoryImportRow, type HistoryLine, type HistoryPaidRecord, type HistoryPaidRecordFilters, type ReceiptType, type HistoryRename, type HistoryRevision, type HistoryUpdate, type MaterialHistory,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import type { IProjectService } from '@/ConstructionMS.Application/Services/Projects/IProjectService'
import { OpeningPositionStatuses } from '@/ConstructionMS.Domain/Entities/ControlWorkspaceEntities'
import { EvidenceKinds, EvidenceSourceTypes } from '@/ConstructionMS.Domain/Entities/EvidenceEntities'
import { isUniqueViolation } from '../../Common/DatabaseErrors'
import type { AppDbContext, DbExecutor } from '../../Data/AppDbContext'
import {
  evidenceAttachments, historicalMaterialEntries as history, historicalMaterialEntryRevisions as revisions, materials,
  openingInventoryLines, openingPositionBatches, projects, stockBalances, users,
} from '../../Data/schema'

export type HistoryView = 'active' | 'review' | 'voided' | 'all'
export interface HistoryListOptions { page: number; q: string | null; view: HistoryView; from: string | null; to: string | null }
interface Actor { id: number; role: string }

const identityKeys = [
  'date', 'material', 'unit', 'ordered', 'received', 'used', 'transferredIn', 'transferredOut', 'paid',
  'counterpartProjectId', 'counterpart', 'supplier', 'reference', 'vehicle', 'person', 'notes',
] as const

const lineColumns = {
  date: history.date, material: history.material, unit: history.unit, ordered: history.ordered,
  received: history.received, used: history.used, transferredIn: history.transferredIn,
  transferredOut: history.transferredOut, paid: history.paid, counterpartProjectId: history.counterpartProjectId,
  counterpart: history.counterpart, supplier: history.supplier, reference: history.reference, receiptType: history.receiptType, vehicle: history.vehicle,
  person: history.person, notes: history.notes, needsReview: history.needsReview, reviewNote: history.reviewNote,
  sourceRef: history.sourceRef,
}

const balanceColumns = {
  projectId: history.projectId, counterpartProjectId: history.counterpartProjectId, date: history.date,
  material: history.material, unit: history.unit, ordered: history.ordered, received: history.received,
  used: history.used, transferredIn: history.transferredIn, transferredOut: history.transferredOut,
  paid: history.paid, needsReview: history.needsReview,
}

const revisionLabels: Record<string, string> = {
  ProjectId: 'Building', RecordDate: 'Date', Material: 'Material', Unit: 'Unit', Ordered: 'Ordered',
  Received: 'Received', Used: 'Used', TransferredIn: 'Transferred in', TransferredOut: 'Transferred out',
  Paid: 'Paid (KES)', CounterpartProjectId: 'Transfer building', Counterpart: 'From / to', Supplier: 'Supplier',
  Reference: 'Reference', ReceiptType: 'Receipt type', Vehicle: 'Vehicle', Person: 'Person', Notes: 'Notes', NeedsReview: 'Needs review',
  ReviewNote: 'Review note', SourceRef: 'Source', VoidedAt: 'Voided', VoidReason: 'Void reason',
}

/** Every saved line gets a fingerprint; the nth identical line in a building in one request stays distinct. */
function fingerprinted<T extends HistoryLine & { projectId: number }>(lines: readonly T[]) {
  const seen = new Map<string, number>()
  return lines.map(line => {
    const identity = identityKeys.map(key => {
      const value = line[key]
      return value === null || value === undefined ? null : String(value).toLowerCase()
    })
    const base = JSON.stringify([line.projectId, identity])
    const occurrence = (seen.get(base) ?? 0) + 1
    seen.set(base, occurrence)
    return { line, fingerprint: createHash('sha256').update(JSON.stringify(['v2', identity, occurrence])).digest('hex') }
  })
}

function batchId(kind: 'IMPORT' | 'ENTRY') {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 12)
  return `${kind}-${stamp}-${randomBytes(3).toString('hex')}`
}

function lineValues(line: HistoryLine) {
  return {
    date: line.date, material: line.material, unit: line.unit, ordered: line.ordered, received: line.received,
    used: line.used, transferredIn: line.transferredIn, transferredOut: line.transferredOut, paid: line.paid,
    counterpartProjectId: line.counterpartProjectId, counterpart: line.counterpart, supplier: line.supplier,
    reference: line.reference, receiptType: line.receiptType, vehicle: line.vehicle, person: line.person, notes: line.notes,
    needsReview: line.needsReview, reviewNote: line.reviewNote, sourceRef: line.sourceRef,
  }
}

/** Matches the partial unique index: only active records count as duplicates. */
const activeFingerprint = { target: [history.projectId, history.fingerprint], where: isNull(history.voidedAt) }

const identicalRecord = 'An identical active record already exists in that building. Change a detail such as the reference or notes, or void the other record first.'

async function friendlyConflict<T>(work: Promise<T>, conflict = identicalRecord): Promise<T> {
  try { return await work } catch (error) {
    if (isUniqueViolation(error)) throw new InvalidOperationError(conflict)
    throw error
  }
}

function escapeLike(value: string) { return value.replace(/[\\%_]/g, '\\$&') }

/** Non-voided records that move stock into or out of the given buildings. */
export async function loadBalanceInputs(db: DbExecutor, projectIds: number[], asOf?: string): Promise<BalanceInput[]> {
  if (!projectIds.length) return []
  return db.select(balanceColumns).from(history).where(and(
    isNull(history.voidedAt),
    or(inArray(history.projectId, projectIds), inArray(history.counterpartProjectId, projectIds)),
    asOf ? or(isNull(history.date), sql`${history.date} <= ${asOf}`) : undefined,
  ))
}

/** Pairs each historical balance with its catalog material and the quantity already in the live stock ledger. */
export async function attachStock(db: DbExecutor, projectIds: number[], balances: Map<number, HistoryBalance[]>) {
  const catalog = await db.select({ id: materials.id, name: materials.name, unit: materials.unit }).from(materials)
  const stock = projectIds.length ? await db.select({
    projectId: stockBalances.projectId, materialId: stockBalances.materialId, quantity: stockBalances.quantityOnHand,
  }).from(stockBalances).where(inArray(stockBalances.projectId, projectIds)) : []
  const pending = projectIds.length ? await db.select({
    projectId: openingPositionBatches.projectId, materialId: openingInventoryLines.materialId,
  }).from(openingInventoryLines)
    .innerJoin(openingPositionBatches, eq(openingInventoryLines.openingPositionBatchId, openingPositionBatches.id))
    .where(and(inArray(openingPositionBatches.projectId, projectIds), inArray(openingPositionBatches.status,
      [OpeningPositionStatuses.AwaitingVerification, OpeningPositionStatuses.AwaitingApproval]))) : []
  const result = new Map<number, HistoryBalanceWithStock[]>()
  for (const [projectId, rows] of balances) {
    result.set(projectId, rows.map(row => {
      const name = catalogMatchName(row.material)
      const matches = catalog.filter(item => catalogMatchName(item.name) === name && catalogMatchUnit(item.unit) === catalogMatchUnit(row.unit))
      const match = matches.length === 1 ? matches[0]! : null
      const held = match ? stock.find(item => item.projectId === projectId && item.materialId === match.id) : undefined
      return {
        ...row,
        catalog: match ? { id: match.id, name: match.name, unit: match.unit } : null,
        inStock: held ? String(held.quantity) : null,
        openingPending: match ? pending.some(item => item.projectId === projectId && item.materialId === match.id) : false,
      }
    }))
  }
  return result
}

export class MaterialHistoryService {
  constructor(private readonly db: AppDbContext, private readonly projects: IProjectService) {}

  private async visibleProjects(actorId: number) {
    const page = await this.projects.getAllAsync(actorId, 1, 100)
    return new Map(page.items.map(project => [project.id, project.name]))
  }

  private static require(visible: Map<number, string>, ...ids: (number | null)[]) {
    for (const id of ids) {
      if (id !== null && !visible.has(id)) throw new KeyNotFoundError('Building not found.')
    }
  }

  private async findEntry(db: DbExecutor, id: number) {
    const [entry] = await db.select().from(history).where(eq(history.id, id)).for('update')
    if (!entry) throw new KeyNotFoundError('Historical record not found.')
    return entry
  }

  private changed(actor: Actor, reason: string) {
    return { updatedAt: new Date(), updatedBy: actor.id, updatedRole: actor.role, changeReason: reason.slice(0, 300) }
  }

  /**
   * Records for one building, or for every building the person can see when projectId is null.
   * A date range keeps records dated within it; records without a date are left out while it is set.
   */
  async list(projectId: number | null, actor: Actor, options: HistoryListOptions): Promise<MaterialHistory> {
    const visible = await this.visibleProjects(actor.id)
    if (projectId !== null) MaterialHistoryService.require(visible, projectId)
    const ids = [...visible.keys()]
    const own = projectId !== null ? eq(history.projectId, projectId) : ids.length ? inArray(history.projectId, ids) : sql`false`
    const involves = projectId !== null ? or(own, eq(history.counterpartProjectId, projectId)) : own
    const dates = and(options.from ? gte(history.date, options.from) : undefined, options.to ? lte(history.date, options.to) : undefined)
    const view: SQL | undefined = options.view === 'voided' ? isNotNull(history.voidedAt)
      : options.view === 'review' ? and(isNull(history.voidedAt), eq(history.needsReview, true))
        : options.view === 'all' ? undefined : isNull(history.voidedAt)
    const pattern = options.q ? `%${escapeLike(options.q)}%` : null
    const search = pattern ? or(...[history.material, history.notes, history.supplier, history.reference, history.receiptType, history.person,
      history.vehicle, history.counterpart, history.reviewNote, history.sourceRef].map(column => ilike(column, pattern))) : undefined
    const filter = and(involves, view, search, dates)
    const recorder = alias(users, 'recorder')
    const updater = alias(users, 'updater')
    const building = alias(projects, 'building')
    const counterpart = alias(projects, 'counterpart_building')
    const canWrite = historyWriters.some(role => role === actor.role)

    return this.db.transaction(async tx => {
      const [counts] = await tx.select({
        active: sql<number>`count(*) filter (where ${history.voidedAt} is null)`.mapWith(Number),
        review: sql<number>`count(*) filter (where ${history.voidedAt} is null and ${history.needsReview})`.mapWith(Number),
        voided: sql<number>`count(*) filter (where ${history.voidedAt} is not null)`.mapWith(Number),
      }).from(history).where(involves)
      const [totals] = await tx.select({ total: count() }).from(history).where(filter)
      const [paid] = await tx.select({ paid: sum(history.paid) }).from(history)
        .where(and(own, isNull(history.voidedAt)))
      const rows = await tx.select({
        ...lineColumns, id: history.id, projectId: history.projectId, projectName: building.name,
        counterpartProjectName: counterpart.name, importBatch: history.importBatch, recordedBy: history.recordedBy,
        recorder: recorder.fullName, recordedRole: history.recordedRole, recordedAt: history.recordedAt,
        updatedAt: history.updatedAt, updater: updater.fullName, changeReason: history.changeReason,
        voidedAt: history.voidedAt, voidReason: history.voidReason,
      }).from(history)
        .innerJoin(recorder, eq(recorder.id, history.recordedBy))
        .innerJoin(building, eq(building.id, history.projectId))
        .leftJoin(updater, eq(updater.id, history.updatedBy))
        .leftJoin(counterpart, eq(counterpart.id, history.counterpartProjectId))
        .where(filter)
        .orderBy(sql`${history.date} desc nulls first`, desc(history.id))
        .limit(historyPageSize).offset((options.page - 1) * historyPageSize)
      const entries: HistoryEntry[] = rows.map(row => ({
        ...row,
        // Records imported before the importer dropped this phrase still contain it.
        notes: withoutTranscriberPhrase(row.notes),
        reviewNote: withoutTranscriberPhrase(row.reviewNote),
        // The database only accepts the listed receipt types.
        receiptType: row.receiptType as ReceiptType | null,
        recordedAt: row.recordedAt.toISOString(),
        updatedAt: row.updatedAt?.toISOString() ?? null,
        voidedAt: row.voidedAt?.toISOString() ?? null,
        canEdit: canWrite && visible.has(row.projectId)
          && (row.counterpartProjectId === null || visible.has(row.counterpartProjectId)),
      }))

      // Balances and imports are per building; the all-buildings view gets balances from balancesForAll.
      const balances = projectId === null ? [] : (await attachStock(tx, [projectId],
        new Map([[projectId, historyBalances(await loadBalanceInputs(tx, [projectId]), projectId)]]))).get(projectId)!
      const suppliers = await tx.select({ supplier: history.supplier, paid: sum(history.paid) }).from(history)
        .where(and(own, isNull(history.voidedAt), isNotNull(history.paid)))
        .groupBy(history.supplier).orderBy(desc(sum(history.paid)))
      const batches = projectId === null ? [] : await tx.select({
        batch: history.importBatch,
        recordedAt: sql<string>`min(${history.recordedAt})`.mapWith(value => new Date(value).toISOString()),
        recorder: sql<string>`min(${recorder.fullName})`,
        active: sql<number>`count(*) filter (where ${history.voidedAt} is null)`.mapWith(Number),
        voided: sql<number>`count(*) filter (where ${history.voidedAt} is not null)`.mapWith(Number),
      }).from(history).innerJoin(recorder, eq(recorder.id, history.recordedBy))
        .where(and(eq(history.projectId, projectId), or(isNull(history.importBatch), sql`${history.importBatch} like 'IMPORT-%'`)))
        .groupBy(history.importBatch).orderBy(sql`min(${history.recordedAt}) desc`)
      const importIds = batches.map(item => item.batch).filter((item): item is string => item !== null)
      const reach = importIds.length ? await tx.selectDistinct({ batch: history.importBatch, projectId: history.projectId })
        .from(history).where(inArray(history.importBatch, importIds)) : []
      return {
        total: totals!.total,
        paid: paid?.paid ?? '0',
        counts: counts ?? { active: 0, review: 0, voided: 0 },
        entries,
        balances,
        suppliers: suppliers.map(row => ({ supplier: row.supplier ?? 'Supplier not written', paid: row.paid ?? '0' })),
        batches: batches.map(item => ({
          ...item,
          buildings: item.batch === null ? [visible.get(projectId!)!]
            : reach.filter(row => row.batch === item.batch).map(row => visible.get(row.projectId) ?? 'another building'),
        })),
      }
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  async listPaidRecords(actorId: number, page: number, filters: HistoryPaidRecordFilters = {}): Promise<PaginatedResult<HistoryPaidRecord>> {
    for (const date of [filters.from, filters.to]) {
      if (!date) continue
      const parsed = new Date(`${date}T00:00:00Z`)
      if (!Number.isFinite(parsed.getTime()) || date < '0001-01-01' || parsed.toISOString().slice(0, 10) !== date) {
        throw new ArgumentError('Enter a valid receipt date.')
      }
    }
    if (filters.from && filters.to && filters.from > filters.to) {
      throw new ArgumentError('The end date must be on or after the start date.')
    }
    const visible = await this.visibleProjects(actorId)
    if (filters.projectId !== undefined) MaterialHistoryService.require(visible, filters.projectId)
    const pagination = Pagination.normalize(page, historyPageSize)
    const filter = and(
      inArray(history.projectId, filters.projectId === undefined ? [...visible.keys()] : [filters.projectId]),
      isNull(history.voidedAt),
      gt(history.paid, '0'),
      filters.reference ? ilike(history.reference, `%${escapeLike(filters.reference)}%`) : undefined,
      filters.supplier ? ilike(history.supplier, `%${escapeLike(filters.supplier)}%`) : undefined,
      filters.material ? ilike(history.material, `%${escapeLike(filters.material)}%`) : undefined,
      filters.from ? gte(history.date, filters.from) : undefined,
      filters.to ? lte(history.date, filters.to) : undefined,
    )

    return this.db.transaction(async tx => {
      const [{ totalCount }] = await tx.select({ totalCount: count() }).from(history).where(filter)
      const rows = await tx.select({
        id: history.id,
        date: history.date,
        projectName: projects.name,
        material: history.material,
        received: history.received,
        ordered: history.ordered,
        unit: history.unit,
        supplier: history.supplier,
        reference: history.reference,
        receiptType: history.receiptType,
        paid: sql<string>`${history.paid}`,
        hasReceiptFile: exists(tx.select({ id: evidenceAttachments.id }).from(evidenceAttachments)
          .where(and(
            eq(evidenceAttachments.sourceType, EvidenceSourceTypes.HistoricalMaterialEntry),
            eq(evidenceAttachments.evidenceKind, EvidenceKinds.Receipt),
            eq(evidenceAttachments.sourceId, history.id),
          ))).mapWith(Boolean),
      }).from(history)
        .innerJoin(projects, eq(history.projectId, projects.id))
        .where(filter)
        .orderBy(sql`${history.date} desc nulls last`, desc(history.id))
        .limit(pagination.pageSize).offset(pagination.offset)
      return createPaginatedResult({
        items: rows.map(row => ({
          ...row,
          material: isUnnamedHistoryMaterial(row.material) ? null : row.material,
          receiptType: row.receiptType as ReceiptType | null,
        })),
        totalCount,
        ...pagination,
      })
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  /** Balances for every building the person can see, for the inventory and overview screens. */
  async balancesForAll(actor: Actor): Promise<BuildingHistoryBalances[]> {
    const visible = await this.visibleProjects(actor.id)
    const ids = [...visible.keys()]
    return this.db.transaction(async tx => {
      const inputs = await loadBalanceInputs(tx, ids)
      const grouped = new Map(ids.map(id => [id, historyBalances(inputs, id)]))
      const withStock = await attachStock(tx, ids, grouped)
      return ids.map(id => {
        const own = inputs.filter(row => row.projectId === id)
        const paid = own.reduce((total, row) => total + Number(row.paid ?? 0), 0)
        return {
          projectId: id,
          projectName: visible.get(id)!,
          paid: paid.toFixed(2),
          review: own.filter(row => row.needsReview).length,
          balances: withStock.get(id)!,
        }
      }).filter(item => item.balances.length || Number(item.paid) > 0)
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  async add(projectId: number, actor: Actor, entries: HistoryLine[]) {
    const visible = await this.visibleProjects(actor.id)
    MaterialHistoryService.require(visible, projectId, ...entries.map(line => line.counterpartProjectId))
    if (entries.some(line => line.counterpartProjectId === projectId)) {
      throw new ArgumentError('A transfer needs two different buildings.', 'counterpartProjectId')
    }
    const importBatch = batchId('ENTRY')
    const values = fingerprinted(entries.map(line => ({ ...line, projectId }))).map(({ line, fingerprint }) => ({
      ...lineValues(line), projectId, recordedBy: actor.id, recordedRole: actor.role, fingerprint, importBatch,
    }))
    // One insert for the entire batch. A project-scoped unique key also handles concurrent retries.
    const saved = await this.db.insert(history).values(values)
      .onConflictDoNothing(activeFingerprint).returning({ id: history.id })
    let receiptEntryId: number | null = null
    if (values.length === 1) {
      // A retry after a lost response can still attach the receipt to the original row.
      const [entry] = saved.length ? saved : await this.db.select({ id: history.id }).from(history)
        .where(and(eq(history.projectId, projectId), eq(history.fingerprint, values[0]!.fingerprint), isNull(history.voidedAt),
          eq(history.recordedBy, actor.id), eq(history.recordedRole, actor.role)))
      receiptEntryId = entry?.id ?? null
    }
    return { added: saved.length, duplicates: entries.length - saved.length, receiptEntryId }
  }

  /** Saves a whole workbook in one transaction, across every building it names. */
  async importRows(actor: Actor, rows: HistoryImportRow[]) {
    const visible = await this.visibleProjects(actor.id)
    rows.forEach((row, index) => {
      if (!visible.has(row.projectId) || (row.counterpartProjectId !== null && !visible.has(row.counterpartProjectId))) {
        throw new KeyNotFoundError(`Row ${index + 1}: the building is not one of yours.`)
      }
    })
    const importBatch = batchId('IMPORT')
    const values = fingerprinted(rows).map(({ line, fingerprint }) => ({
      ...lineValues(line), projectId: line.projectId, recordedBy: actor.id, recordedRole: actor.role, fingerprint, importBatch,
    }))
    const saved = await this.db.transaction(async tx => {
      const ids: { projectId: number }[] = []
      for (let start = 0; start < values.length; start += 500) {
        ids.push(...await tx.insert(history).values(values.slice(start, start + 500))
          .onConflictDoNothing(activeFingerprint)
          .returning({ projectId: history.projectId }))
      }
      return ids
    })
    const byProject = [...new Set(rows.map(row => row.projectId))].map(projectId => {
      const sent = rows.filter(row => row.projectId === projectId).length
      const added = saved.filter(row => row.projectId === projectId).length
      return { projectId, projectName: visible.get(projectId)!, added, duplicates: sent - added }
    })
    return { batch: importBatch, added: saved.length, duplicates: rows.length - saved.length, byProject }
  }

  async update(entryId: number, actor: Actor, update: HistoryUpdate) {
    const visible = await this.visibleProjects(actor.id)
    MaterialHistoryService.require(visible, update.projectId, update.counterpartProjectId)
    await friendlyConflict(this.db.transaction(async tx => {
      const entry = await this.findEntry(tx, entryId)
      MaterialHistoryService.require(visible, entry.projectId)
      if (entry.voidedAt) throw new InvalidOperationError('Restore this record before changing it.')
      const { reason, projectId, ...line } = update
      await tx.update(history).set({ ...lineValues(line), projectId, ...this.changed(actor, reason) })
        .where(eq(history.id, entryId))
    }))
    return { id: entryId }
  }

  async setVoided(entryId: number, actor: Actor, reason: string, voided: boolean) {
    const visible = await this.visibleProjects(actor.id)
    await friendlyConflict(this.db.transaction(async tx => {
      const entry = await this.findEntry(tx, entryId)
      MaterialHistoryService.require(visible, entry.projectId)
      if (Boolean(entry.voidedAt) === voided) {
        throw new InvalidOperationError(voided ? 'This record is already voided.' : 'This record is not voided.')
      }
      const now = new Date()
      await tx.update(history).set({
        voidedAt: voided ? now : null, voidedBy: voided ? actor.id : null, voidReason: voided ? reason : null,
        ...this.changed(actor, `${voided ? 'Voided' : 'Restored'}: ${reason}`), updatedAt: now,
      }).where(eq(history.id, entryId))
    }))
    return { id: entryId }
  }

  /** Voids one import everywhere, or the earlier untracked records of one building. */
  async voidBatch(actor: Actor, request: { batch: string | null; projectId: number | null; reason: string }) {
    const visible = await this.visibleProjects(actor.id)
    if (request.batch === null && request.projectId === null) {
      throw new ArgumentError('Choose the import or the building whose earlier records should be voided.', 'batch')
    }
    MaterialHistoryService.require(visible, request.projectId)
    const now = new Date()
    const voided = await this.db.update(history).set({
      voidedAt: now, voidedBy: actor.id, voidReason: request.reason,
      ...this.changed(actor, `Voided: ${request.reason}`), updatedAt: now,
    }).where(and(
      isNull(history.voidedAt),
      inArray(history.projectId, request.projectId === null ? [...visible.keys()] : [request.projectId]),
      request.batch === null ? isNull(history.importBatch) : eq(history.importBatch, request.batch),
    )).returning({ id: history.id })
    return { voided: voided.length }
  }

  /**
   * Undoes the most recent bulk void of one import (everywhere) or of a building's earlier records.
   * Records voided one by one before that stay voided.
   */
  async restoreBatch(actor: Actor, request: { batch: string | null; projectId: number | null; reason: string }) {
    const visible = await this.visibleProjects(actor.id)
    if (request.batch === null && request.projectId === null) {
      throw new ArgumentError('Choose the import or the building whose earlier records should be restored.', 'batch')
    }
    MaterialHistoryService.require(visible, request.projectId)
    const scope = and(
      isNotNull(history.voidedAt),
      inArray(history.projectId, request.projectId === null ? [...visible.keys()] : [request.projectId]),
      request.batch === null ? isNull(history.importBatch) : eq(history.importBatch, request.batch),
    )
    const restored = await friendlyConflict(this.db.transaction(async tx => {
      const [latest] = await tx.select({ at: sql<Date | null>`max(${history.voidedAt})`.mapWith(value => value ? new Date(value) : null) })
        .from(history).where(scope)
      if (!latest?.at) throw new InvalidOperationError('Nothing from this import is voided.')
      return tx.update(history).set({
        voidedAt: null, voidedBy: null, voidReason: null, ...this.changed(actor, `Restored: ${request.reason}`),
      }).where(and(scope, eq(history.voidedAt, latest.at))).returning({ id: history.id })
    }), 'Some of these records are already active again, for example because the workbook was imported again. Void the newer copy first, or leave this import voided.')
    return { restored: restored.length }
  }

  /** Renames or converts one material across every building the person can see. */
  async rename(actor: Actor, request: HistoryRename) {
    const visible = await this.visibleProjects(actor.id)
    const key = balanceKey(request.material, request.unit)
    const candidates = await this.db.select({ id: history.id, material: history.material, unit: history.unit })
      .from(history).where(and(isNull(history.voidedAt), isNotNull(history.material), isNotNull(history.unit),
        inArray(history.projectId, [...visible.keys()])))
    const ids = candidates.filter(row => balanceKey(row.material!, row.unit!) === key).map(row => row.id)
    if (!ids.length) throw new KeyNotFoundError('No active records use that material and unit.')
    const factor = request.factor
    const scaled = (column: AnyColumn) => sql`round(${column} * ${factor}::numeric, 3)`
    const note = factor === '1' ? request.reason : `${request.reason} (quantities × ${factor})`
    const updated = await this.db.update(history).set({
      material: request.toMaterial, unit: request.toUnit,
      ordered: scaled(history.ordered), received: scaled(history.received), used: scaled(history.used),
      transferredIn: scaled(history.transferredIn), transferredOut: scaled(history.transferredOut),
      ...this.changed(actor, note),
    }).where(inArray(history.id, ids)).returning({ id: history.id })
    return { updated: updated.length }
  }

  async revisions(entryId: number, actor: Actor): Promise<HistoryRevision[]> {
    const visible = await this.visibleProjects(actor.id)
    const [entry] = await this.db.select({ projectId: history.projectId, counterpartProjectId: history.counterpartProjectId })
      .from(history).where(eq(history.id, entryId))
    if (!entry || !(visible.has(entry.projectId) || (entry.counterpartProjectId !== null && visible.has(entry.counterpartProjectId)))) {
      throw new KeyNotFoundError('Historical record not found.')
    }
    const rows = await this.db.select({
      id: revisions.id, changedAt: revisions.changedAt, changedBy: users.fullName, changedRole: revisions.changedRole,
      reason: revisions.reason, before: revisions.before, after: revisions.after,
    }).from(revisions).innerJoin(users, eq(users.id, revisions.changedBy))
      .where(eq(revisions.entryId, entryId)).orderBy(desc(revisions.changedAt), desc(revisions.id))
    return rows.map(row => {
      const before = row.before as Record<string, unknown>
      const after = row.after as Record<string, unknown>
      const changes = Object.keys(revisionLabels)
        .filter(field => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null))
        .map(field => ({ field: revisionLabels[field]!, before: before[field] ?? null, after: after[field] ?? null }))
      return { id: row.id, changedAt: row.changedAt.toISOString(), changedBy: row.changedBy, changedRole: row.changedRole, reason: row.reason, changes }
    })
  }
}

