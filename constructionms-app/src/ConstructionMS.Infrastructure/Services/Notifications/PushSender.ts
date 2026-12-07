import { createHash } from 'node:crypto'
import webpush, { WebPushError } from 'web-push'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import type { PushTransport } from '@/ConstructionMS.Application/Notifications/NotificationRules'

export interface PushTarget {
  endpoint: string
  p256dh: string
  auth: string
}

export interface PushSendResult {
  /** HTTP status from the push service, or null when it could not be reached. */
  statusCode: number | null
  retryAfter: string | null
  /** Short reason, safe to store: never the endpoint, keys or payload. */
  error: string | null
}

/** Sends one encrypted Web Push message with the VAPID keys. Node runtime only. */
export interface IPushSender {
  sendAsync(target: PushTarget, payload: string, transport: PushTransport, topic: string | null): Promise<PushSendResult>
}

/** A Topic header value (max 32 URL-safe characters): a newer message with the same topic replaces an undelivered older one. */
export function pushTopic(key: string): string {
  return createHash('sha256').update(key).digest('base64url').slice(0, 32)
}

export class WebPushSender implements IPushSender {
  constructor(private readonly options: PushNotificationOptions) {}

  async sendAsync(target: PushTarget, payload: string, transport: PushTransport, topic: string | null): Promise<PushSendResult> {
    if (!this.options.enabled || !this.options.vapidPublicKey || !this.options.vapidPrivateKey || !this.options.vapidSubject) {
      return { statusCode: null, retryAfter: null, error: 'Push is not configured.' }
    }
    try {
      const response = await webpush.sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        payload,
        {
          vapidDetails: {
            subject: this.options.vapidSubject,
            publicKey: this.options.vapidPublicKey,
            privateKey: this.options.vapidPrivateKey,
          },
          TTL: transport.ttlSeconds,
          urgency: transport.urgency,
          topic: topic ?? undefined,
          timeout: 10_000,
          contentEncoding: 'aes128gcm',
        })
      return { statusCode: response.statusCode, retryAfter: null, error: null }
    } catch (error) {
      if (error instanceof WebPushError) {
        const retryAfter = headerValue(error.headers, 'retry-after')
        return { statusCode: error.statusCode, retryAfter, error: `Push service replied ${error.statusCode}.` }
      }
      const code = error instanceof Error && 'code' in error ? String((error as { code?: unknown }).code) : 'network'
      return { statusCode: null, retryAfter: null, error: `Push service could not be reached (${code.slice(0, 40)}).` }
    }
  }
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== 'object') return null
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? String(value[0]) : value == null ? null : String(value)
  }
  return null
}
