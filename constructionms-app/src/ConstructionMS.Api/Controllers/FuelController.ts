import { CreateVehicleDto, RecordFuelReceiptDto } from '@/ConstructionMS.Application/DTOs/Finance/FuelDtos'
import type { IFuelService } from '@/ConstructionMS.Application/Services/Finance/IFuelService'
import { ApiResponse } from '../Common/ApiResponse'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../Common/ControllerBase'

const thisMonth = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date()).slice(0, 7)

export class FuelControllerImpl extends ControllerBase {
  constructor(private readonly fuel: IFuelService) { super() }

  async vehicles(): Promise<ActionResult> {
    return this.ok(ApiResponse.ok(await this.fuel.getVehiclesAsync(this.currentUserId(), this.currentRole())))
  }

  async createVehicle(): Promise<ActionResult> {
    const request = await this.fromBody(CreateVehicleDto)
    const result = await this.fuel.createVehicleAsync(request, this.currentUserId(), this.currentRole())
    return this.created(`/api/v1/fuel/vehicles/${result.id}`, ApiResponse.ok(result))
  }

  async receipts(): Promise<ActionResult> {
    const month = this.queryString('month') ?? thisMonth()
    const projectId = this.queryInt('projectId', { defaultValue: null })
    const vehicleId = this.queryInt('vehicleId', { defaultValue: null })
    return this.ok(ApiResponse.ok(
      await this.fuel.getFuelReceiptsAsync({ month, projectId, vehicleId }, this.currentUserId(), this.currentRole())))
  }

  async record(): Promise<ActionResult> {
    const request = await this.fromBody(RecordFuelReceiptDto)
    const result = await this.fuel.recordFuelReceiptAsync(request, this.currentUserId(), this.currentRole())
    return this.created(`/api/v1/fuel/receipts/${result.id}`, ApiResponse.ok(result))
  }
}

/** Fuel bought at the pump: the Finance Officer records it, the CEO and Auditor see it. */
export const FuelController: ControllerMetadata<FuelControllerImpl> = {
  route: 'fuel',
  create: services => new FuelControllerImpl(services.fuelService),
  roles: ['Finance Officer', 'CEO', 'Auditor'],
  actions: [
    { method: 'GET', template: 'vehicles', handler: c => c.vehicles() },
    { method: 'POST', template: 'vehicles', roles: ['Finance Officer', 'CEO'], handler: c => c.createVehicle() },
    { method: 'GET', template: 'receipts', handler: c => c.receipts() },
    { method: 'POST', template: 'receipts', roles: ['Finance Officer'], handler: c => c.record() },
  ],
}
