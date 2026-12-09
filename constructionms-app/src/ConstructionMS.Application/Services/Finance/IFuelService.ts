import type {
  CreateVehicleDto,
  FuelReceiptListResponseDto,
  FuelReceiptResponseDto,
  RecordFuelReceiptDto,
  VehicleResponseDto,
} from '@/ConstructionMS.Application/DTOs/Finance/FuelDtos'

export interface FuelReceiptFilters {
  /** YYYY-MM, in Kenyan time. */
  month: string
  projectId: number | null
  vehicleId: number | null
}

export interface IFuelService {
  getVehiclesAsync(actorUserId: number, actorRole: string): Promise<VehicleResponseDto[]>
  createVehicleAsync(request: CreateVehicleDto, actorUserId: number, actorRole: string): Promise<VehicleResponseDto>
  getFuelReceiptsAsync(filters: FuelReceiptFilters, actorUserId: number, actorRole: string): Promise<FuelReceiptListResponseDto>
  recordFuelReceiptAsync(request: RecordFuelReceiptDto, actorUserId: number, actorRole: string): Promise<FuelReceiptResponseDto>
}
