import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * The code a phone sends back to confirm it received a push. It is derived from the push's id with a key made
 * from AUTH_SECRET, so it needs no storage, works after the phone's session has expired, and cannot be guessed
 * for another push.
 */
function receiptKey(secret = process.env.AUTH_SECRET): Buffer {
  if (!secret || secret.length < 32) throw new Error('AUTH_SECRET must be set to a random value of at least 32 characters.')
  return createHmac('sha256', secret).update('gilgal-push-receipt-key').digest()
}

export function pushReceiptToken(deliveryId: number, secret?: string): string {
  return createHmac('sha256', receiptKey(secret)).update(`delivery:${deliveryId}`).digest('base64url').slice(0, 32)
}

export function isValidPushReceipt(deliveryId: number, token: string, secret?: string): boolean {
  if (!Number.isSafeInteger(deliveryId) || deliveryId <= 0 || typeof token !== 'string' || token.length !== 32) return false
  const expected = Buffer.from(pushReceiptToken(deliveryId, secret))
  const actual = Buffer.from(token)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
