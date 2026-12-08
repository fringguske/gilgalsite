import { timingSafeEqual } from 'node:crypto'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import { ServiceScope } from '@/ConstructionMS.Api/Program'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const logger = createLogger('PushQueueCron')

/** Same protection as the other scheduled endpoint: `Authorization: Bearer $CRON_SECRET`. */
function isAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim()
  if (!secret) return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const actual = Buffer.from(request.headers.get('authorization') ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Sends pushes that are due again: temporary errors and pushes a phone has not confirmed yet. It does not look
 * for new work (that happens after each change and in /api/cron/overdue-notifications), so it is cheap enough to
 * call every minute from Supabase pg_cron (database/optional-push-queue-schedule.sql).
 */
async function handle(request: Request): Promise<Response> {
  if (!isAuthorized(request)) return new Response(null, { status: 401 })
  try {
    const pushes = await new ServiceScope(null).notificationDispatcher.processQueueAsync(50_000)
    return Response.json({ pushes }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    logger.error('The push queue run failed.', {}, error)
    return Response.json({ error: 'The push queue run failed.' }, { status: 500 })
  }
}

export const GET = handle
export const POST = handle
