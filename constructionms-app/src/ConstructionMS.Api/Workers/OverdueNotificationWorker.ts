import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import type { DispatchSummary } from '@/ConstructionMS.Infrastructure/Services/Notifications/NotificationDispatcher'
import { ServiceScope } from '../Program'

const logger = createLogger('OverdueNotificationWorker')

/**
 * The scheduled notification run. Serverless functions cannot keep a timer alive, so a scheduler (Vercel Cron
 * or Supabase pg_cron) calls /api/cron/overdue-notifications, which runs one pass per call: overdue reminders
 * (as before), new-work and outcome notices that a missed after-response run did not create, and the push queue
 * including retries.
 */
export const OverdueNotificationWorker = Object.freeze({
  async runSweepAsync(): Promise<DispatchSummary> {
    try {
      const summary = await new ServiceScope(null).notificationDispatcher.runAsync('scheduled')
      const created = summary.tasks.created + summary.events.created
      if (created > 0) logger.information(`Generated ${created} in-app notifications.`)
      return summary
    } catch (exception) {
      logger.error('The scheduled notification run failed.', {}, exception)
      throw exception
    }
  },
})
