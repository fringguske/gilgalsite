import { sql, type AnyColumn } from 'drizzle-orm'
import { TripsLabel, TripsUnit } from '@/ConstructionMS.Application/Materials/Trips'
import { materials, requisitions } from './schema'

/**
 * The unit a request's quantity is in, for a query that joins the request and its material: "trips" for a
 * request in trips, otherwise the material's own unit.
 */
export const orderUnit = sql<string>`CASE WHEN ${requisitions.quantityUnit} = ${TripsUnit} THEN ${TripsLabel} ELSE ${materials.unit} END`

/** The same, for a query that joins the material and only knows the request's id (an order line, a delivery). */
export function orderUnitOf(requisitionId: AnyColumn) {
  return sql<string>`CASE WHEN (SELECT request."QuantityUnit" FROM "Requisitions" request WHERE request."Id" = ${requisitionId}) = ${TripsUnit}
    THEN ${TripsLabel} ELSE ${materials.unit} END`
}
