import type { ILogger } from '@/ConstructionMS.Application/Common/Logger'

const SendMessageUrl = 'https://api.flaresend.com/send-message'
const SendTimeoutMs = 8_000

export async function notifyAdministratorOfRegistration(requestId: number, logger: ILogger): Promise<void> {
  const vercelEnvironment = process.env.VERCEL_ENV
  if (vercelEnvironment && vercelEnvironment !== 'production') return

  const apiKey = process.env.FLARESEND_API_KEY?.trim()
  const phone = process.env.FLARESEND_ADMIN_PHONE?.trim()
  if (!apiKey && !phone) return

  const productionDomain = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
  const appUrl = process.env.APP_BASE_URL?.trim() || (productionDomain ? `https://${productionDomain}` : '')
  const origin = URL.canParse(appUrl) ? new URL(appUrl) : null
  if (!apiKey || !phone || !/^[1-9]\d{6,14}$/.test(phone) ||
    origin?.protocol !== 'https:' || origin.username || origin.password) {
    logger.warning('Registration WhatsApp notification is misconfigured.', { RequestId: requestId })
    return
  }

  const reviewUrl = new URL('/access', origin)
  reviewUrl.searchParams.set('requestId', String(requestId))

  try {
    const response = await fetch(SendMessageUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipients: [phone],
        type: 'text',
        text: `ConstructionMS system message\n\nA user has registered and is waiting for your approval. Open this link to review their request:\n${reviewUrl.href}`,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(SendTimeoutMs),
    })
    if (!response.ok) {
      logger.warning('Flaresend rejected the registration WhatsApp notification.', {
        RequestId: requestId, HttpStatus: response.status,
      })
      return
    }

    const result: { success?: boolean; successful_recipients?: unknown[] } | null = await response.json()
    if (result?.success !== true || !Array.isArray(result.successful_recipients) || result.successful_recipients.length !== 1) {
      logger.warning('Flaresend did not report a successful send for the registration WhatsApp notification.', {
        RequestId: requestId,
      })
      return
    }

    logger.information('Flaresend accepted the registration WhatsApp notification.', { RequestId: requestId })
  } catch {
    logger.warning('Could not send the registration WhatsApp notification through Flaresend.', { RequestId: requestId })
  }
}
