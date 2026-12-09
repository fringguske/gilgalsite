import { timingSafeEqual } from 'node:crypto'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import { ServiceScope } from '@/ConstructionMS.Api/Program'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const logger = createLogger('NotificationQueueCron')

/** Same protection as the other scheduled endpoint: `Authorization: Bearer $CRON_SECRET`. */
function isAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const actual = Buffer.from(request.headers.get('authorization') ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Catches up (runs a full notification pass when a change's own run was cut short or a run failed) and sends
 * queued email and push deliveries. Meant for the optional every-minute Supabase schedule.
 */
async function handle(request: Request): Promise<Response> {
  if (!isAuthorized(request)) return new Response(null, { status: 401 })
  try {
    const deliveries = await new ServiceScope(null).notificationDispatcher.catchUpAsync(50_000)
    return Response.json(deliveries, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    logger.error('The notification queue run failed.', {}, error)
    return Response.json({ error: 'The notification queue run failed.' }, { status: 500 })
  }
}

export const GET = handle
export const POST = handle
