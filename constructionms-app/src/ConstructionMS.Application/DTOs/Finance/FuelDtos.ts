import { dto, f, type InferDto } from '@/ConstructionMS.Application/Common/Validation'
import { INT_MAX } from '@/ConstructionMS.Application/Common/Pagination'

export const VehicleOwnerships = ['Company', 'Other'] as const
export type VehicleOwnership = typeof VehicleOwnerships[number]

export const CreateVehicleDto = dto({
  registrationNumber: f.string().required().stringLength(20, 3),
  /** What the vehicle is, e.g. "Tipper lorry" or "Pickup". */
  name: f.string().nullable().stringLength(100),
  /** Company: one of the company's own vehicles. Other: hired, or someone else's. */
  ownership: f.string().required().stringLength(20),
  /** For another vehicle: whose it is, e.g. the transporter. */
  ownerName: f.string().nullable().stringLength(150),
})
export type CreateVehicleDto = InferDto<typeof CreateVehicleDto>

export const RecordFuelReceiptDto = dto({
  vehicleId: f.int().range(1, INT_MAX),
  /** The building the trip was for; the fuel is spent from its budget. */
  projectId: f.int().range(1, INT_MAX),
  stationName: f.string().required().stringLength(150, 2),
  receiptNumber: f.string().required().stringLength(60, 1),
  purchasedOn: f.dateOnly(),
  litres: f.decimal().range('0.01', '99999.99').decimalPrecision(10, 2),
  pricePerLitre: f.decimal().range('0.01', '99999.99').decimalPrecision(10, 2),
  /** The total on the receipt. */
  amount: f.decimal().range('0.01', '9999999999999999.99').decimalPrecision(18, 2),
  odometerKm: f.int().nullable().range(0, 9_999_999),
  method: f.string().required().stringLength(30),
  mpesaChannel: f.string().nullable().stringLength(20),
  transactionCost: f.decimal().nullable().range('0', '100000').decimalPrecision(18, 2),
  /** The M-Pesa code or card slip number. */
  externalReference: f.string().nullable().stringLength(100),
  cashAccountId: f.long().nullable().range(1, '9223372036854775807'),
  notes: f.string().nullable().stringLength(500),
})
export type RecordFuelReceiptDto = InferDto<typeof RecordFuelReceiptDto>

export interface VehicleResponseDto {
  id: number
  registrationNumber: string
  name: string | null
  ownership: VehicleOwnership
  ownerName: string | null
  isActive: boolean
  /** The highest odometer reading recorded so far, to check the next one against. */
  lastOdometerKm: number | null
}

export interface FuelReceiptResponseDto {
  id: number
  fuelNumber: string
  projectId: number
  projectName: string
  vehicleId: number
  vehicleRegistration: string
  vehicleName: string | null
  vehicleOwnership: VehicleOwnership
  stationName: string
  receiptNumber: string
  purchasedOn: string
  litres: number
  pricePerLitre: number
  amount: number
  odometerKm: number | null
  /** Kilometres since this vehicle's previous fill with a reading, and km per litre over them. */
  kmSincePrevious: number | null
  kmPerLitre: number | null
  method: string
  mpesaChannel: string | null
  transactionCost: number
  externalReference: string | null
  cashAccountName: string | null
  notes: string | null
  recordedByName: string
  recordedAt: Date
  /** Something worth a second look: two fills the same day, or the odometer lower than before. */
  flags: string[]
}

export interface FuelVehicleSummaryDto {
  vehicleId: number
  registrationNumber: string
  name: string | null
  ownership: VehicleOwnership
  fills: number
  litres: number
  amount: number
  /** Over the fills in the period that have odometer readings. */
  kmPerLitre: number | null
  flags: number
}

export interface FuelReceiptListResponseDto {
  month: string
  items: FuelReceiptResponseDto[]
  vehicles: FuelVehicleSummaryDto[]
  totals: { fills: number; litres: number; amount: number; transactionCosts: number }
}
