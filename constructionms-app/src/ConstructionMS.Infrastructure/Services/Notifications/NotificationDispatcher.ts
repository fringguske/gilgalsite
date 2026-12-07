import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import type { AppDbContext } from '../../Data/AppDbContext'
import type { DeliveryRunResult, PushDeliveryProcessor } from './PushDeliveryProcessor'
import type { TaskNotificationReconciler, TaskReconcileResult } from './TaskNotificationReconciler'
import type { WorkflowEventNotifier } from './WorkflowEventNotifier'

const logger = createLogger('NotificationDispatcher')
const LeaseMs = 55_000
const MaxPasses = 3

export interface DispatchSummary {
  ran: boolean
  passes: number
  tasks: TaskReconcileResult
  events: { events: number; created: number }
  deliveries: DeliveryRunResult
}

const emptyTasks = (): TaskReconcileResult => ({ usersChecked: 0, usersFailed: 0, created: 0, resolved: 0 })
const emptyDeliveries = (): DeliveryRunResult => ({ attempted: 0, accepted: 0, retrying: 0, failed: 0, expired: 0, skipped: 0 })

/**
 * Runs the whole notification pipeline once: task notices, outcome notices, then the push queue.
 * Everything it reads and writes is in the database, so it needs no long-running server: it is started after
 * a successful change (Next.js `after()`), by Vercel Cron, or by the optional Supabase pg_cron schedule.
 *
 * Only one run works at a time (a lease row with an expiry, safe with the Supabase transaction pooler). A
 * request that arrives while a run is busy leaves a mark, and the busy run does one more pass for it.
 */
export class NotificationDispatcher {
  constructor(
    private readonly db: AppDbContext,
    private readonly tasks: TaskNotificationReconciler,
    private readonly events: WorkflowEventNotifier,
    private readonly deliveries: PushDeliveryProcessor,
    private readonly options: PushNotificationOptions,
  ) {}

  async runAsync(reason: string, budgetMs = 45_000): Promise<DispatchSummary> {
    const deadline = Date.now() + budgetMs
    const owner = randomUUID()
    const summary: DispatchSummary = { ran: false, passes: 0, tasks: emptyTasks(), events: { events: 0, created: 0 }, deliveries: emptyDeliveries() }

    await this.db.execute(sql`UPDATE "NotificationDispatchState" SET "RequestedAt" = clock_timestamp() WHERE "Id" = 1`)
    const lease = await this.db.execute<{ BaselineAt: string | Date }>(sql`
      UPDATE "NotificationDispatchState"
      SET "LeaseOwner" = ${owner}::uuid, "LeaseUntil" = clock_timestamp() + ${`${LeaseMs} milliseconds`}::interval,
          "LastRunStartedAt" = clock_timestamp()
      WHERE "Id" = 1 AND ("LeaseUntil" IS NULL OR "LeaseUntil" < clock_timestamp())
      RETURNING "BaselineAt"`)
    const leased = lease[0]
    if (!leased) return summary

    summary.ran = true
    const baselineAt = leased.BaselineAt instanceof Date ? leased.BaselineAt : new Date(leased.BaselineAt)
    let lastError: string | null = null
    try {
      for (let pass = 1; pass <= MaxPasses && Date.now() < deadline; pass += 1) {
        const [{ PassStartedAt: passStartedAt } = { PassStartedAt: new Date().toISOString() }] = await this.db.execute<{ PassStartedAt: string }>(
          sql`SELECT clock_timestamp()::text AS "PassStartedAt"`)
        summary.passes = pass
        await this.runPassAsync(summary, baselineAt, deadline)

        // Release only if nobody asked for a run while this pass was busy; otherwise go round again.
        const released = await this.db.execute(sql`
          UPDATE "NotificationDispatchState"
          SET "LeaseOwner" = NULL, "LeaseUntil" = NULL, "LastRunFinishedAt" = clock_timestamp(), "LastRunError" = NULL
          WHERE "Id" = 1 AND "LeaseOwner" = ${owner}::uuid
            AND ("RequestedAt" IS NULL OR "RequestedAt" <= ${passStartedAt}::timestamptz)
          RETURNING "Id"`)
        if (released.length > 0) return await this.auditAsync(summary, reason)
        await this.db.execute(sql`
          UPDATE "NotificationDispatchState"
          SET "LeaseUntil" = clock_timestamp() + ${`${LeaseMs} milliseconds`}::interval
          WHERE "Id" = 1 AND "LeaseOwner" = ${owner}::uuid`)
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message.slice(0, 300) : 'Unknown error'
      logger.error('Notification run failed.', { reason }, error)
    }
    await this.db.execute(sql`
      UPDATE "NotificationDispatchState"
      SET "LeaseOwner" = NULL, "LeaseUntil" = NULL, "LastRunFinishedAt" = clock_timestamp(), "LastRunError" = ${lastError}
      WHERE "Id" = 1 AND "LeaseOwner" = ${owner}::uuid`)
    return await this.auditAsync(summary, reason)
  }

  /** Sends what is queued for one notification right now (the "send test" button). */
  async deliverNowAsync(notificationId: number, budgetMs = 15_000): Promise<DeliveryRunResult> {
    return await this.deliveries.processDueAsync(Date.now() + budgetMs, notificationId)
  }

  private async runPassAsync(summary: DispatchSummary, baselineAt: Date, deadline: number): Promise<void> {
    // Each stage keeps going on its own; one failing stage does not stop the others.
    try {
      const tasks = await this.tasks.reconcileAllAsync(baselineAt, deadline - 10_000)
      summary.tasks.usersChecked += tasks.usersChecked
      summary.tasks.usersFailed += tasks.usersFailed
      summary.tasks.created += tasks.created
      summary.tasks.resolved += tasks.resolved
    } catch (error) {
      logger.warning('Task notices failed in this pass.', {}, error)
    }
    try {
      const events = await this.events.processAsync(baselineAt, deadline - 8_000)
      summary.events.events += events.events
      summary.events.created += events.created
    } catch (error) {
      logger.warning('Outcome notices failed in this pass.', {}, error)
    }
    if (this.options.enabled) {
      try {
        const sent = await this.deliveries.processDueAsync(deadline)
        for (const key of Object.keys(sent) as (keyof DeliveryRunResult)[]) summary.deliveries[key] += sent[key]
      } catch (error) {
        logger.warning('Push sending failed in this pass.', {}, error)
      }
    }
  }

  private async auditAsync(summary: DispatchSummary, reason: string): Promise<DispatchSummary> {
    const created = summary.tasks.created + summary.events.created
    const changed = created + summary.tasks.resolved + summary.deliveries.attempted + summary.deliveries.skipped
    if (changed > 0) {
      try {
        await this.db.execute(sql`
          INSERT INTO "NotificationAuditEvents" ("EventType", "DetailsJson", "OccurredAt")
          VALUES ('DispatchRun', ${JSON.stringify({ reason, ...summary })}::jsonb, now())`)
        logger.information('Notifications updated.', { reason, created, resolved: summary.tasks.resolved, pushes: summary.deliveries })
      } catch (error) {
        logger.warning('The notification run summary could not be recorded.', {}, error)
      }
    }
    return summary
  }
}
