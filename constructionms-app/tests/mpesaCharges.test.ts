import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MpesaMaxPerTransaction,
  mpesaCharge,
  mpesaPaidToText,
  settleMpesaCharge,
} from '../src/ConstructionMS.Application/Finance/MpesaCharges'

test('Send Money charges follow the Safaricom bands, including the band edges', () => {
  const cases: [number, number][] = [
    [50, 0], [100, 0], [101, 7], [500, 7], [501, 13], [1_000, 13], [1_001, 23], [1_500, 23], [2_500, 33],
    [2_501, 53], [3_500, 53], [5_000, 57], [7_500, 78], [10_000, 90], [15_000, 100], [20_000, 105],
    [20_001, 108], [250_000, 108],
  ]
  for (const [amount, charge] of cases) assert.equal(mpesaCharge('SendMoney', amount).charge, charge, `send ${amount}`)
})

test('Paybill charges are the full customer charge for each band', () => {
  const cases: [number, number][] = [
    [100, 0], [500, 5], [1_000, 10], [1_500, 15], [2_500, 20], [3_500, 25], [5_000, 34], [7_500, 42],
    [10_000, 48], [15_000, 57], [20_000, 62], [25_000, 67], [30_000, 72], [35_000, 83], [40_000, 99],
    [45_000, 103], [45_001, 108], [250_000, 108],
  ]
  for (const [amount, charge] of cases) assert.equal(mpesaCharge('Paybill', amount).charge, charge, `paybill ${amount}`)
})

test('a Till is free for the payer, and amounts above KES 250,000 go as several transactions', () => {
  assert.deepEqual(mpesaCharge('Till', 80_000), { charge: 0, transactions: 1 })
  assert.equal(MpesaMaxPerTransaction, 250_000)
  // 300,000 = 250,000 (108) + 50,000 (108)
  assert.deepEqual(mpesaCharge('SendMoney', 300_000), { charge: 216, transactions: 2 })
  // 251,000 by Paybill = 250,000 (108) + 1,000 (10)
  assert.deepEqual(mpesaCharge('Paybill', 251_000), { charge: 118, transactions: 2 })
  assert.deepEqual(mpesaCharge('Till', 600_000), { charge: 0, transactions: 3 })
})

test('the recorded charge defaults to the standard one and can only be lowered', () => {
  assert.deepEqual(settleMpesaCharge('MPesa', 'Paybill', 5_000, null), { channel: 'Paybill', charge: 34 })
  assert.deepEqual(settleMpesaCharge('MPesa', 'Paybill', 5_000, 0), { channel: 'Paybill', charge: 0 })
  assert.deepEqual(settleMpesaCharge('MPesa', 'Paybill', 5_000, 16), { channel: 'Paybill', charge: 16 })
  assert.throws(() => settleMpesaCharge('MPesa', 'Paybill', 5_000, 35), /at most KES 34/)
  assert.throws(() => settleMpesaCharge('MPesa', 'SendMoney', 1_000, -1), /cannot be negative/)
  assert.throws(() => settleMpesaCharge('MPesa', 'Till', 1_000, 5), /at most KES 0/)
})

test('only M-Pesa has a channel and a charge, and M-Pesa needs one', () => {
  assert.deepEqual(settleMpesaCharge('BankTransfer', null, 50_000, null), { channel: null, charge: 0 })
  assert.throws(() => settleMpesaCharge('Cash', 'Till', 1_000, null), /only to M-Pesa/)
  assert.throws(() => settleMpesaCharge('Cheque', null, 1_000, 10), /Only M-Pesa/)
  assert.throws(() => settleMpesaCharge('MPesa', null, 1_000, null), /Paybill, Till or Send Money/)
  assert.throws(() => settleMpesaCharge('MPesa', 'Pochi', 1_000, null), /Paybill, Till or Send Money/)
})

test('where the money went is written the way the M-Pesa message reads', () => {
  assert.equal(mpesaPaidToText('Paybill', { paybillNumber: '522522', accountNumber: '1234567' }), 'Paybill 522522, account 1234567')
  assert.equal(mpesaPaidToText('Paybill', { paybillNumber: '522522' }), 'Paybill 522522')
  assert.equal(mpesaPaidToText('Till', { tillNumber: '987654' }), 'Till 987654')
  assert.equal(mpesaPaidToText('SendMoney', { phoneNumber: '0712 345 678' }), 'Phone 0712 345 678')
  assert.equal(mpesaPaidToText('Till', { paybillNumber: '522522' }), null)
})

test('at a fuel station a Till may carry a charge, up to the Send Money charge', async () => {
  const { settleMpesaCharge, mpesaChargeLimits } = await import('../src/ConstructionMS.Application/Finance/MpesaCharges')
  assert.deepEqual(mpesaChargeLimits('Till', 5_000, { tillMayCharge: true }), { standard: 0, cap: 57 })
  assert.deepEqual(settleMpesaCharge('MPesa', 'Till', 5_000, null, { tillMayCharge: true }), { channel: 'Till', charge: 0 })
  assert.deepEqual(settleMpesaCharge('MPesa', 'Till', 5_000, 30, { tillMayCharge: true }), { channel: 'Till', charge: 30 })
  assert.throws(() => settleMpesaCharge('MPesa', 'Till', 5_000, 58, { tillMayCharge: true }), /at most KES 57/)
  assert.throws(() => settleMpesaCharge('MPesa', 'Till', 5_000, 30), /at most KES 0/, 'other tills stay free')
})
