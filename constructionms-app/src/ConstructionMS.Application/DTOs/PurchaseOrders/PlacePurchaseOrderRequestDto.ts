import { dto, f, type InferDto } from '@/ConstructionMS.Application/Common/Validation'
import { INT_MAX } from '@/ConstructionMS.Application/Common/Pagination'

/**
 * Records an order already agreed with a supplier outside the system: who supplies the approved
 * request, at what unit price, and when it should arrive. The quantity is the approved quantity.
 */
export const PlacePurchaseOrderRequestDto = dto({
  requisitionId: f.int().range(1, INT_MAX),
  supplierId: f.int().range(1, INT_MAX),
  /** The price per unit ordered: per trip for an order in trips (for one priced per tonne, the estimate per trip). */
  unitPrice: f.decimal().range('0.01', '9999999999999999.99').decimalPrecision(18, 2),
  /** For a request in trips: 'PerTrip' or 'PerTonne'. */
  priceBasis: f.string().nullable().stringLength(10),
  /** Priced per tonne: the agreed price per tonne and the tonnes a trip is expected to carry. */
  pricePerTonne: f.decimal().nullable().range('0.01', '9999999999999999.99').decimalPrecision(18, 2),
  estimatedTonnesPerTrip: f.decimal().nullable().range('0.001', '99999.999').decimalPrecision(18, 3),
  expectedDeliveryDate: f.dateOnly().nullable().required(),
  deliveryLocation: f.string().nullable().stringLength(300),
  /** The supplier's own quotation, proforma or order number, if there is one. */
  supplierReference: f.string().nullable().stringLength(100),
  notes: f.string().nullable().stringLength(1_000),
})
export type PlacePurchaseOrderRequestDto = InferDto<typeof PlacePurchaseOrderRequestDto>
