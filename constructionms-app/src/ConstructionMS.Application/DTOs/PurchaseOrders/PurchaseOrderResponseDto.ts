/** Properties marked optional are omitted from the JSON when null (JsonIgnore WhenWritingNull). */
export interface PurchaseOrderResponseDto {
  id: number
  purchaseOrderNumber: string
  projectId: number
  projectName: string
  requisitionId: number
  supplierId: number
  supplierName: string
  supplierQuoteId?: number | null
  status: string
  totalAmount?: number | null
  expectedDeliveryDate: string | null
  deliveryLocation: string | null
  notes?: string | null
  createdByUserId?: number | null
  createdByUserName?: string | null
  approvedByUserId?: number | null
  approvedByUserName?: string | null
  issuedByUserId?: number | null
  issuedByUserName?: string | null
  rejectedByUserId?: number | null
  rejectedByUserName?: string | null
  cancelledByUserId?: number | null
  cancelledByUserName?: string | null
  createdAt?: Date | null
  submittedAt?: Date | null
  approvedAt?: Date | null
  issuedAt?: Date | null
  rejectedAt?: Date | null
  cancelledAt?: Date | null
  lines: PurchaseOrderLineResponseDto[]
  events: PurchaseOrderEventResponseDto[]
}

export interface PurchaseOrderLineResponseDto {
  id: number
  requisitionId: number
  materialId: number
  materialName: string
  /** The unit the quantity is in: "trips" for an order in trips, otherwise the material's unit. */
  materialUnit: string
  quantity: number
  requiresTechnicalAcceptance: boolean
  unitPrice?: number | null
  lineTotal?: number | null
  /** 'Trips' for an order in trips, otherwise null. */
  quantityUnit: string | null
  /** The material's own unit, which stock is kept in. */
  stockUnit: string
  /** For an order in trips: priced 'PerTrip' or 'PerTonne'. */
  priceBasis: string | null
  pricePerTonne?: number | null
  estimatedTonnesPerTrip: number | null
  /** For an order in trips: the tonnes on the delivery notes of the trips received so far. */
  receivedTonnes: number | null
}

export interface PurchaseOrderEventResponseDto {
  id: number
  eventType: string
  fromStatus: string | null
  toStatus: string
  actorUserId: number
  actorUserName: string
  actorRole: string
  notes: string | null
  detailsJson?: string | null
  occurredAt: Date
}
