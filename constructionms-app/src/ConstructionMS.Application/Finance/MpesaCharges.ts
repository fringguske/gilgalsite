/**
 * M-Pesa charges the payer (Gilgal) pays, from Safaricom's published tariff. The Send Money and Paybill tables
 * have been unchanged since 29 July 2023 and were checked again in December 2026. When Safaricom changes its
 * charges, update the two tables below; nothing else needs to change.
 *
 * - Send Money to a registered M-Pesa number: the sender pays the charge.
 * - Paybill: the charge below is the full customer charge ("Business Bouquet", where the customer pays). Some
 *   businesses pay part or all of it themselves, so the Finance Officer may lower it to what the M-Pesa message
 *   shows, but never raise it.
 * - Till (Buy Goods): free for the customer; the shop pays.
 *
 * One M-Pesa transaction carries at most KES 250,000. A larger payment is sent as several transactions, each
 * charged on its own.
 */
import { ArgumentError } from '../Common/Exceptions'

export const MpesaChannels = ['Paybill', 'Till', 'SendMoney'] as const
export type MpesaChannel = typeof MpesaChannels[number]

export const mpesaChannelLabels: Readonly<Record<MpesaChannel, string>> = Object.freeze({
  Paybill: 'Paybill',
  Till: 'Till (Buy Goods)',
  SendMoney: 'Send Money to a phone',
})

export const MpesaMaxPerTransaction = 250_000

/** Bands as [highest amount in the band, charge]. An amount belongs to the first band it does not exceed. */
type Band = readonly [upTo: number, charge: number]

const sendMoneyTariff: readonly Band[] = Object.freeze([
  [100, 0],
  [500, 7],
  [1_000, 13],
  [1_500, 23],
  [2_500, 33],
  [3_500, 53],
  [5_000, 57],
  [7_500, 78],
  [10_000, 90],
  [15_000, 100],
  [20_000, 105],
  [250_000, 108],
] as const)

const paybillTariff: readonly Band[] = Object.freeze([
  [100, 0],
  [500, 5],
  [1_000, 10],
  [1_500, 15],
  [2_500, 20],
  [3_500, 25],
  [5_000, 34],
  [7_500, 42],
  [10_000, 48],
  [15_000, 57],
  [20_000, 62],
  [25_000, 67],
  [30_000, 72],
  [35_000, 83],
  [40_000, 99],
  [45_000, 103],
  [250_000, 108],
] as const)

function bandCharge(tariff: readonly Band[], amount: number): number {
  for (const [upTo, charge] of tariff) if (amount <= upTo) return charge
  return tariff[tariff.length - 1]![1]
}

export interface MpesaCharge {
  /** The total charge in KES for the whole amount. */
  charge: number
  /** How many M-Pesa transactions the amount needs (more than one above KES 250,000). */
  transactions: number
}

export function isMpesaChannel(value: unknown): value is MpesaChannel {
  return typeof value === 'string' && (MpesaChannels as readonly string[]).includes(value)
}

/** The standard charge for sending `amount` by `channel`. */
export function mpesaCharge(channel: MpesaChannel, amount: number): MpesaCharge {
  if (!Number.isFinite(amount) || amount <= 0) return { charge: 0, transactions: 0 }
  const transactions = Math.ceil(amount / MpesaMaxPerTransaction)
  if (channel === 'Till') return { charge: 0, transactions }
  const tariff = channel === 'Paybill' ? paybillTariff : sendMoneyTariff
  const fullChunks = transactions - 1
  const remainder = amount - fullChunks * MpesaMaxPerTransaction
  const charge = fullChunks * bandCharge(tariff, MpesaMaxPerTransaction) + bandCharge(tariff, remainder)
  return { charge, transactions }
}

/** Where a supplier is paid on M-Pesa, as shown on the payment and kept with it. */
export function mpesaPaidToText(channel: MpesaChannel, details: { paybillNumber?: string | null; accountNumber?: string | null; tillNumber?: string | null; phoneNumber?: string | null }): string | null {
  if (channel === 'Paybill' && details.paybillNumber) {
    return details.accountNumber ? `Paybill ${details.paybillNumber}, account ${details.accountNumber}` : `Paybill ${details.paybillNumber}`
  }
  if (channel === 'Till' && details.tillNumber) return `Till ${details.tillNumber}`
  if (channel === 'SendMoney' && details.phoneNumber) return `Phone ${details.phoneNumber}`
  return null
}

/**
 * The M-Pesa channel and charge recorded with a payment or petty cash handover. Only M-Pesa has a channel and a
 * charge. Left empty, the charge is the standard one; the Finance Officer may enter less (what the M-Pesa message
 * shows, for a Paybill that covers part of the charge) but never more.
 */
export function settleMpesaCharge(
  method: string,
  channel: string | null | undefined,
  amount: number,
  requestedCharge: number | null | undefined,
  options: { tillMayCharge?: boolean } = {},
): { channel: MpesaChannel | null; charge: number } {
  if (method !== 'MPesa') {
    if (channel) throw new ArgumentError('Paybill, Till and Send Money apply only to M-Pesa payments.', 'MpesaChannel')
    if (requestedCharge) throw new ArgumentError('Only M-Pesa payments have a transaction cost.', 'TransactionCost')
    return { channel: null, charge: 0 }
  }
  if (!isMpesaChannel(channel)) {
    throw new ArgumentError('Choose how it was sent on M-Pesa: Paybill, Till or Send Money.', 'MpesaChannel')
  }
  const { standard, cap } = mpesaChargeLimits(channel, amount, options)
  if (requestedCharge === null || requestedCharge === undefined) return { channel, charge: standard }
  const charge = Math.round(requestedCharge * 100) / 100
  if (!Number.isFinite(charge) || charge < 0) throw new ArgumentError('The transaction cost cannot be negative.', 'TransactionCost')
  if (charge > cap) {
    throw new ArgumentError(channel === 'Till' && options.tillMayCharge
      ? `A Till charge can be at most KES ${cap} for this amount (the Send Money charge).`
      : `M-Pesa charges at most KES ${cap} for this amount by ${mpesaChannelLabels[channel]}.`, 'TransactionCost')
  }
  return { channel, charge }
}

/**
 * The charge filled in and the most that may be entered. A Till is free for the payer, except at some fuel
 * stations, which pass the charge on: for fuel a Till starts at 0 and may be set up to the Send Money charge.
 */
export function mpesaChargeLimits(channel: MpesaChannel, amount: number, options: { tillMayCharge?: boolean } = {}) {
  if (channel === 'Till' && options.tillMayCharge) return { standard: 0, cap: mpesaCharge('SendMoney', amount).charge }
  const standard = mpesaCharge(channel, amount).charge
  return { standard, cap: standard }
}
