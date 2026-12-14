import { INT_MAX, Pagination } from '@/ConstructionMS.Application/Common/Pagination'
import { CreateRequisitionV1RequestDto } from '@/ConstructionMS.Application/DTOs/Requisitions/V1/CreateRequisitionV1RequestDto'
import { CreateStockReplenishmentRequestDto } from '@/ConstructionMS.Application/DTOs/Requisitions/V1/CreateStockReplenishmentRequestDto'
import { SupervisorDecisionRequestDto } from '@/ConstructionMS.Application/DTOs/Requisitions/V1/SupervisorDecisionRequestDto'
import { TechnicalCheckRequestDto } from '@/ConstructionMS.Application/DTOs/Requisitions/V1/TechnicalCheckRequestDto'
import { UpdateRequisitionV1RequestDto } from '@/ConstructionMS.Application/DTOs/Requisitions/V1/UpdateRequisitionV1RequestDto'
import type { IRequisitionWorkflowService } from '@/ConstructionMS.Application/Services/Requisitions/IRequisitionWorkflowService'
import { ApiResponse } from '../../Common/ApiResponse'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../../Common/ControllerBase'

/** Authenticated Contractor -> CEO material-request workflow. */
export class RequisitionsControllerImpl extends ControllerBase {
  constructor(private readonly workflow: IRequisitionWorkflowService) { super() }

  /** Returns only requisitions visible to the authenticated user's role and projects. */
  async getAll(): Promise<ActionResult> {
    const page = this.queryInt('page', { defaultValue: 1, range: [1, INT_MAX] })
    const pageSize = this.queryInt('pageSize', { defaultValue: Pagination.DefaultPageSize, range: [1, Pagination.MaxPageSize] })
    const status = this.queryString('status', { stringLength: [50] })
    const projectId = this.queryInt('projectId', { defaultValue: null, range: [1, INT_MAX] })
    const result = await this.workflow.getAllAsync(this.currentUserId(), page, pageSize, status, projectId)
    return this.toActionResult(result)
  }

  /** Returns one role- and project-scoped requisition. */
  /** Earlier requests for the same thing still in progress, so the form can warn before sending another. */
  async getOpenDuplicates(): Promise<ActionResult> {
    const projectId = this.queryInt('projectId', { defaultValue: null, range: [1, INT_MAX] })
    const materialId = this.queryInt('materialId', { defaultValue: null, range: [1, INT_MAX] })
    const quantity = this.queryDecimal('quantity', { defaultValue: null, range: [0.001, 9_999_999_999] })
    const quantityUnit = this.queryString('quantityUnit', { stringLength: [10] })
    if (projectId === null || materialId === null || quantity === null) {
      return this.badRequest(ApiResponse.fail('Choose the project, the material and the quantity.'))
    }
    return this.toActionResult(await this.workflow.findOpenDuplicatesAsync(this.currentUserId(),
      { projectId, materialId, quantity, quantityUnit: quantityUnit?.trim() || null }))
  }

  async getById(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const result = await this.workflow.getByIdAsync(this.currentUserId(), id)
    return this.toActionResult(result)
  }

  async getPaperwork(): Promise<ActionResult> {
    return this.toActionResult(await this.workflow.getPaperworkAsync(this.currentUserId(), this.routeInt('id')))
  }

  /** Creates a contractor restock request or a foreman site-use request. */
  async create(): Promise<ActionResult> {
    const request = await this.fromBody(CreateRequisitionV1RequestDto)
    const result = await this.workflow.createAsync(this.currentUserId(), request)
    if (!result.succeeded) {
      return this.toActionResult(result)
    }

    return this.created(`/api/v1/requisitions/${result.value!.id}`, ApiResponse.ok(result.value!))
  }

  /**
   * Creates a bulk store-replenishment request. It requires CEO approval,
   * enters Procurement sourcing, and is never eligible for a foreman issue voucher.
   */
  async createStockReplenishment(): Promise<ActionResult> {
    const request = await this.fromBody(CreateStockReplenishmentRequestDto)
    const result = await this.workflow.createStockReplenishmentAsync(this.currentUserId(), request)
    if (!result.succeeded) {
      return this.toActionResult(result)
    }

    return this.created(`/api/v1/requisitions/${result.value!.id}`, ApiResponse.ok(result.value!))
  }

  /**
   * Revises a request as its original foreman. ExpectedRevision protects a newer
   * engineer or supervisor action from being overwritten.
   */
  async update(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(UpdateRequisitionV1RequestDto)
    const result = await this.workflow.updateAsync(this.currentUserId(), id, request)
    return this.toActionResult(result)
  }

  /** Records the authenticated assigned engineer's technical check. */
  async technicalCheck(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(TechnicalCheckRequestDto)
    const result = await this.workflow.recordTechnicalCheckAsync(this.currentUserId(), id, request)
    return this.toActionResult(result)
  }

  /** Records the authenticated assigned supervisor's independent decision. */
  async decide(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(SupervisorDecisionRequestDto)
    const result = await this.workflow.recordSupervisorDecisionAsync(this.currentUserId(), id, request)
    return this.toActionResult(result)
  }
}

export const RequisitionsController: ControllerMetadata<RequisitionsControllerImpl> = {
  route: 'requisitions',
  create: services => new RequisitionsControllerImpl(services.requisitionWorkflowService),
  actions: [
    { method: 'GET', template: '', handler: c => c.getAll() },
    { method: 'GET', template: 'open-duplicates', handler: c => c.getOpenDuplicates() },
    { method: 'GET', template: '{id:int}', handler: c => c.getById() },
    { method: 'GET', template: '{id:int}/paperwork', handler: c => c.getPaperwork() },
    { method: 'POST', template: '', handler: c => c.create() },
    { method: 'POST', template: 'stock-replenishment', roles: ['Storekeeper', 'Contractor'], handler: c => c.createStockReplenishment() },
    { method: 'PATCH', template: '{id:int}', handler: c => c.update() },
    { method: 'POST', template: '{id:int}/technical-check', handler: c => c.technicalCheck() },
    { method: 'POST', template: '{id:int}/decision', handler: c => c.decide() },
  ],
}
