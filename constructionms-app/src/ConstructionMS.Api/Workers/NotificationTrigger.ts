import { after } from 'next/server'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import { ServiceScope } from '../Program'

const logger = createLogger('NotificationTrigger')

/**
 * Successful changes that cannot create or finish anyone's work: signing in or out, switching the verification
 * role, the notification endpoints themselves (they send their own test push directly) and phones confirming
 * that a push arrived.
 */
const QuietPaths = /^\/(auth\/(login|logout|switch-role)|notifications|push-receipts)(\/|$)/i

export function shouldRunAfter(method: string, path: string, status: number): boolean {
  return method !== 'GET' && status >= 200 && status < 400 && !QuietPaths.test(path)
}

/**
 * Runs the notification pass after the response has been sent, inside the same function invocation
 * (Next.js `after`, kept alive up to the route's maxDuration). It is awaited there, not left as a loose
 * promise. If the function is cut short, nothing is lost: the work is recomputed from the database on the
 * next change or scheduled run. The business change is already committed, so a failure here cannot undo it.
 */
export function scheduleNotificationRun(reason: string): void {
  try {
    after(async () => {
      try {
        await new ServiceScope(null).notificationDispatcher.runAsync(reason)
      } catch (error) {
        logger.warning('The notification run after a change failed; the next run will catch up.', { reason }, error)
      }
    })
  } catch (error) {
    // Outside a Next.js request (scripts, tests) there is nothing to attach to; the scheduled run covers it.
    logger.warning('A notification run could not be scheduled after the response.', { reason }, error)
  }
}

let lastQueueRun = 0
const QueueRunGapMs = 20_000

/**
 * While anyone has the app open, the bell checks in every minute; that check also sends pushes that are due
 * again (temporary errors, or not yet confirmed by the phone). At most once per 20 seconds per server instance,
 * and very cheap when nothing is due.
 */
export function schedulePushQueueRun(): void {
  const now = Date.now()
  if (now - lastQueueRun < QueueRunGapMs) return
  lastQueueRun = now
  try {
    after(async () => {
      try {
        await new ServiceScope(null).notificationDispatcher.processQueueAsync(20_000)
      } catch (error) {
        logger.warning('Sending due pushes failed; the next check will try again.', {}, error)
      }
    })
  } catch {
    // Outside a Next.js request there is nothing to attach to.
  }
}
