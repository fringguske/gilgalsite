import { historyBatchLimit, historyIssue, historyLineSchema, historyReaders, historyWriters } from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import type { MaterialHistoryService } from '@/ConstructionMS.Infrastructure/Services/Projects/MaterialHistoryService'
import { ApiResponse } from '../Common/ApiResponse'
import { ControllerBase, type ControllerMetadata } from '../Common/ControllerBase'

class MaterialHistoryControllerImpl extends ControllerBase {
  constructor(private readonly history: MaterialHistoryService) { super() }

  async list() {
    const page = this.queryInt('page', { defaultValue: 1, range: [1, 2147483647] })
    return this.ok(ApiResponse.ok(await this.history.list(this.routeInt('id'), this.currentUserId(), page)))
  }

  async add() {
    let body: unknown
    try { body = await this.httpContext.readJsonAsync() } catch {
      return this.badRequest(ApiResponse.fail('The entry list could not be read.'))
    }
    if (!Array.isArray(body) || !body.length || body.length > historyBatchLimit) {
      return this.badRequest(ApiResponse.fail(`Send between 1 and ${historyBatchLimit} entries at a time.`))
    }
    const entries = []
    for (const [index, item] of body.entries()) {
      const parsed = historyLineSchema.safeParse(item)
      if (!parsed.success) return this.badRequest(ApiResponse.fail(`Row ${index + 1}: ${historyIssue(parsed.error.issues[0]!)}`))
      entries.push(parsed.data)
    }
    const result = await this.history.add(this.routeInt('id'), this.currentUserId(), this.currentRole(), entries)
    return this.ok(ApiResponse.ok(result))
  }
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
