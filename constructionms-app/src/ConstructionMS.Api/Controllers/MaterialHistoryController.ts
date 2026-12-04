import type { z } from 'zod'
import {
  historyBatchLimit, historyImportLimit, historyImportRowSchema, historyIssue, historyLineSchema, historyReaders,
  historyReasonSchema, historyRenameSchema, historyUpdateSchema, historyVoidBatchSchema, historyWriters,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import type { HistoryListOptions, HistoryView, MaterialHistoryService } from '@/ConstructionMS.Infrastructure/Services/Projects/MaterialHistoryService'
import { ApiResponse } from '../Common/ApiResponse'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../Common/ControllerBase'

const views = new Set<HistoryView>(['active', 'review', 'voided', 'all'])

abstract class HistoryControllerBase extends ControllerBase {
  constructor(protected readonly history: MaterialHistoryService) { super() }

  protected actor() { return { id: this.currentUserId(), role: this.currentRole() } }

  /** Page, search, record view and an optional date range from the query string. */
  protected listOptions(): HistoryListOptions | null {
    const page = this.queryInt('page', { defaultValue: 1, range: [1, 2147483647] })
    const q = this.queryString('q', { stringLength: [100] })?.trim() || null
    const view = (this.queryString('view') ?? 'active') as HistoryView
    if (!views.has(view)) return null
    return { page, q, view, from: this.queryDateOnly('from'), to: this.queryDateOnly('to') }
  }

  protected async body(): Promise<unknown> {
    try { return await this.httpContext.readJsonAsync() } catch { return undefined }
  }

  /** Parses a JSON body or returns the first problem in words a person can act on. */
  protected async parse<S extends z.ZodType>(schema: S): Promise<{ value: z.output<S> } | { error: ActionResult }> {
    const parsed = schema.safeParse(await this.body())
    return parsed.success ? { value: parsed.data }
      : { error: this.badRequest(ApiResponse.fail(historyIssue(parsed.error.issues[0]!))) }
  }

  protected async parseList<S extends z.ZodType>(schema: S, limit: number, key?: string)
    : Promise<{ values: z.output<S>[] } | { error: ActionResult }> {
    const raw = await this.body()
    const list = key && raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>)[key] : raw
    if (!Array.isArray(list) || !list.length || list.length > limit) {
      return { error: this.badRequest(ApiResponse.fail(`Send between 1 and ${limit} records at a time.`)) }
    }
    const values: z.output<S>[] = []
    for (const [index, item] of list.entries()) {
      const parsed = schema.safeParse(item)
      if (!parsed.success) return { error: this.badRequest(ApiResponse.fail(`Row ${index + 1}. ${historyIssue(parsed.error.issues[0]!)}`)) }
      values.push(parsed.data)
    }
    return { values }
  }
}

class MaterialHistoryControllerImpl extends HistoryControllerBase {
  async list() {
    const options = this.listOptions()
    if (!options) return this.badRequest(ApiResponse.fail('Choose active, review, voided or all records.'))
    return this.ok(ApiResponse.ok(await this.history.list(this.routeInt('id'), this.actor(), options)))
  }

  async add() {
    const parsed = await this.parseList(historyLineSchema, historyBatchLimit)
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.add(this.routeInt('id'), this.actor(), parsed.values)))
  }
}

class HistoryRecordsControllerImpl extends HistoryControllerBase {
  async balances() { return this.ok(ApiResponse.ok(await this.history.balancesForAll(this.actor()))) }

  async paidRecords() {
    const page = this.queryInt('page', { defaultValue: 1, range: [1, 2147483647] })
    return this.ok(ApiResponse.ok(await this.history.listPaidRecords(this.currentUserId(), page, {
      projectId: this.queryInt('projectId', { defaultValue: null, range: [1, 2147483647] }) ?? undefined,
      reference: this.queryString('reference', { stringLength: [120] })?.trim(),
      supplier: this.queryString('supplier', { stringLength: [150] })?.trim(),
      material: this.queryString('material', { stringLength: [150] })?.trim(),
      from: this.queryDateOnly('from') ?? undefined,
      to: this.queryDateOnly('to') ?? undefined,
    })))
  }

  async records() {
    const options = this.listOptions()
    if (!options) return this.badRequest(ApiResponse.fail('Choose active, review, voided or all records.'))
    return this.ok(ApiResponse.ok(await this.history.list(null, this.actor(), options)))
  }

  async import() {
    const parsed = await this.parseList(historyImportRowSchema, historyImportLimit, 'rows')
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.importRows(this.actor(), parsed.values)))
  }

  async update() {
    const parsed = await this.parse(historyUpdateSchema)
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.update(this.routeInt('entryId'), this.actor(), parsed.value)))
  }

  async setVoided(voided: boolean) {
    const parsed = await this.parse(historyReasonSchema)
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.setVoided(this.routeInt('entryId'), this.actor(), parsed.value.reason, voided)))
  }

  async voidBatch() {
    const parsed = await this.parse(historyVoidBatchSchema)
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.voidBatch(this.actor(), parsed.value)))
  }

  async restoreBatch() {
    const parsed = await this.parse(historyVoidBatchSchema)
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.restoreBatch(this.actor(), parsed.value)))
  }

  async rename() {
    const parsed = await this.parse(historyRenameSchema)
    if ('error' in parsed) return parsed.error
    return this.ok(ApiResponse.ok(await this.history.rename(this.actor(), parsed.value)))
  }

  async revisions() { return this.ok(ApiResponse.ok(await this.history.revisions(this.routeInt('entryId'), this.actor()))) }
}

export const MaterialHistoryController: ControllerMetadata<MaterialHistoryControllerImpl> = {
  route: 'projects/{id:int}/material-history',
  roles: historyReaders,
  create: services => new MaterialHistoryControllerImpl(services.materialHistoryService),
  actions: [
    { method: 'GET', template: '', handler: c => c.list() },
    { method: 'POST', template: '', roles: historyWriters, handler: c => c.add() },
  ],
}

export const HistoryRecordsController: ControllerMetadata<HistoryRecordsControllerImpl> = {
  route: 'material-history',
  roles: historyReaders,
  create: services => new HistoryRecordsControllerImpl(services.materialHistoryService),
  actions: [
    { method: 'GET', template: 'balances', handler: c => c.balances() },
    { method: 'GET', template: 'records', handler: c => c.records() },
    { method: 'GET', template: 'paid-records', roles: ['Finance Officer', 'CEO', 'Auditor'], handler: c => c.paidRecords() },
    { method: 'POST', template: 'import', roles: historyWriters, handler: c => c.import() },
    { method: 'POST', template: 'rename', roles: historyWriters, handler: c => c.rename() },
    { method: 'POST', template: 'batches/void', roles: historyWriters, handler: c => c.voidBatch() },
    { method: 'POST', template: 'batches/restore', roles: historyWriters, handler: c => c.restoreBatch() },
    { method: 'PATCH', template: '{entryId:int}', roles: historyWriters, handler: c => c.update() },
    { method: 'POST', template: '{entryId:int}/void', roles: historyWriters, handler: c => c.setVoided(true) },
    { method: 'POST', template: '{entryId:int}/restore', roles: historyWriters, handler: c => c.setVoided(false) },
    { method: 'GET', template: '{entryId:int}/revisions', handler: c => c.revisions() },
  ],
}
