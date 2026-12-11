/**
 * Lorry loads. Anything measured in tonnes (ballast, hardcore, blocks, sand) may be asked for in trips instead,
 * because a lorry's weight varies a little (17.1 t rather than 17 t). The request, the order and the delivery
 * count trips; the tonnes come from the delivery notes (into stock) and the invoice (what is paid).
 */

/** The request's unit when asked for in trips. */
export const TripsUnit = 'Trips'
/** How a quantity in trips is labelled. */
export const TripsLabel = 'trips'

export const PriceBases = ['PerTrip', 'PerTonne'] as const
export type PriceBasis = typeof PriceBases[number]

const TonneUnits = new Set(['t', 'ton', 'tons', 'tonne', 'tonnes', 'tonnage', 'mt', 'metric ton', 'metric tons', 'metric tonne', 'metric tonnes'])

/** True for a material measured in tonnes, which may therefore be asked for in trips. */
export function isTonneUnit(unit: string | null | undefined): boolean {
  return TonneUnits.has((unit ?? '').trim().toLowerCase().replace(/\.$/, ''))
}

/** "1 trip", "3 trips". */
export function tripsText(trips: number): string {
  return `${trips.toLocaleString('en-KE')} ${trips === 1 ? 'trip' : 'trips'}`
}

/** "34.2 t". */
export function tonnesText(tonnes: number): string {
  return `${tonnes.toLocaleString('en-KE', { maximumFractionDigits: 3 })} t`
}
