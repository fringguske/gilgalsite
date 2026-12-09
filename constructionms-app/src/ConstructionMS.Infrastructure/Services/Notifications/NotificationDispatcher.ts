import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import type { AppDbContext } from '../../Data/AppDbContext'
import { emptyEmailResult, type NotificationEmailDelivery } from './NotificationEmailDelivery'
import { emptyDeliveryResult, type DeliveryRunResult, type PushDeliveryProcessor } from './PushDeliveryProcessor'
import type { TaskNotificationReconciler, TaskReconcileResult } from './TaskNotificationReconciler'
import type { WorkflowEventNotifier } from './WorkflowEventNotifier'

const logger = createLogger('NotificationDispatcher')
const LeaseMs = 55_000
const MaxPasses = 6

export interface DispatchSummary {
  ran: boolean
  passes: number
  tasks: TaskReconcileResult
  events: { events: number; created: number }
  deliveries: DeliveryRunResult
  emails: ReturnType<typeof emptyEmailResult>
}

const emptyTasks = (): TaskReconcileResult => ({ usersChecked: 0, usersFailed: 0, created: 0, resolved: 0, nextCursor: 0 })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function addDeliveries(into: DeliveryRunResult, from: DeliveryRunResult) {
  for (const key of Object.keys(from) as (keyof DeliveryRunResult)[]) into[key] += from[key]
}

/**
 * Runs the whole notification pipeline: pushes already due, outcome notices, task notices, then the pushes those
 * created. Everything it reads and writes is in the database, so it needs no long-running server: it is started
 * after a successful change (Next.js `after()`), by Vercel Cron, or by the optional Supabase pg_cron schedule.
 *
 * Only one run works at a time (a lease row with an expiry, safe with the Supabase transaction pooler). A change
 * that arrives while a run is busy waits until a pass that started after it has begun (that pass sees the change),
 * or runs one itself when the busy run finishes, so no change is left without a pass.
 */
export class NotificationDispatcher {
  constructor(
    private readonly db: AppDbContext,
    private readonly tasks: TaskNotificationReconciler,
    private readonly events: WorkflowEventNotifier,
    private readonly deliveries: PushDeliveryProcessor,
    private readonly options: PushNotificationOptions,
    private readonly email: NotificationEmailDelivery,
  ) {}

  async runAsync(reason: string, budgetMs = 45_000): Promise<DispatchSummary> {
    const deadline = Date.now() + budgetMs
    const owner = randomUUID()
    const summary: DispatchSummary = { ran: false, passes: 0, tasks: emptyTasks(), events: { events: 0, created: 0 }, deliveries: emptyDeliveryResult(), emails: emptyEmailResult() }

    const [mark] = await this.db.execute<{ RequestedAt: string }>(sql`
      UPDATE "NotificationDispatchState" SET "RequestedAt" = clock_timestamp() WHERE "Id" = 1 RETURNING "RequestedAt"::text AS "RequestedAt"`)
    const requestedAt = mark?.RequestedAt ?? new Date().toISOString()

    let leased: { BaselineAt: string | Date; ReconcileCursor: number } | undefined
    while (!leased) {
      leased = (await this.db.execute<{ BaselineAt: string | Date; ReconcileCursor: number }>(sql`
        UPDATE "NotificationDispatchState"
        SET "LeaseOwner" = ${owner}::uuid, "LeaseUntil" = clock_timestamp() + ${`${LeaseMs} milliseconds`}::interval,
            "LastRunStartedAt" = clock_timestamp()
        WHERE "Id" = 1 AND ("LeaseUntil" IS NULL OR "LeaseUntil" < clock_timestamp())
        RETURNING "BaselineAt", "ReconcileCursor"`))[0]
      if (leased) break
      // Busy. If a pass began after this change, that pass covers it; otherwise wait for the lease.
      const [state] = await this.db.execute<{ Covered: boolean }>(sql`
        SELECT COALESCE("LastPassStartedAt" >= ${requestedAt}::timestamptz, FALSE) AS "Covered"
        FROM "NotificationDispatchState" WHERE "Id" = 1`)
      if (state?.Covered || Date.now() > deadline - 20_000) return summary
      await sleep(1_000)
    }

    summary.ran = true
    const baselineAt = leased.BaselineAt instanceof Date ? leased.BaselineAt : new Date(leased.BaselineAt)
    let cursor = Number(leased.ReconcileCursor ?? 0)
    let lastError: string | null = null
    let unfinished: string | null = null
    try {
      for (let pass = 1; pass <= MaxPasses && Date.now() < deadline - 5_000; pass += 1) {
        const [{ PassStartedAt: passStartedAt } = { PassStartedAt: new Date().toISOString() }] = await this.db.execute<{ PassStartedAt: string }>(sql`
          UPDATE "NotificationDispatchState"
          SET "LastPassStartedAt" = clock_timestamp(), "LeaseUntil" = clock_timestamp() + ${`${LeaseMs} milliseconds`}::interval
          WHERE "Id" = 1 AND "LeaseOwner" = ${owner}::uuid
          RETURNING "LastPassStartedAt"::text AS "PassStartedAt"`)
        summary.passes = pass
        const outcome = await this.runPassAsync(summary, baselineAt, cursor, deadline)
        cursor = outcome.next
        unfinished = outcome.unfinished

        // Release only if nobody asked for a run while this pass was busy; otherwise go round again. A pass that
        // left work behind (a step failed, or time ran out before everyone was checked) is noted in LastRunError,
        // and catchUpAsync runs again a minute later until it goes through.
        const released = await this.db.execute(sql`
          UPDATE "NotificationDispatchState"
          SET "LeaseOwner" = NULL, "LeaseUntil" = NULL, "LastRunFinishedAt" = clock_timestamp(), "LastRunError" = ${unfinished},
              "ReconcileCursor" = ${cursor}
          WHERE "Id" = 1 AND "LeaseOwner" = ${owner}::uuid
            AND ("RequestedAt" IS NULL OR "RequestedAt" <= ${passStartedAt}::timestamptz)
          RETURNING "Id"`)
        if (released.length > 0) return await this.auditAsync(summary, reason)
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message.slice(0, 300) : 'Unknown error'
      logger.error('Notification run failed.', { reason }, error)
    }
    await this.db.execute(sql`
      UPDATE "NotificationDispatchState"
      SET "LeaseOwner" = NULL, "LeaseUntil" = NULL, "LastRunFinishedAt" = clock_timestamp(), "LastRunError" = ${lastError},
          "ReconcileCursor" = ${cursor}
      WHERE "Id" = 1 AND "LeaseOwner" = ${owner}::uuid`)
    return await this.auditAsync(summary, reason)
  }

  /**
   * Notes that a change was made, before its response goes out, so the change is covered even if the run
   * scheduled after the response never starts (the catch-up below sees it and runs).
   */
  async markRequestedAsync(): Promise<void> {
    await this.db.execute(sql`UPDATE "NotificationDispatchState" SET "RequestedAt" = clock_timestamp() WHERE "Id" = 1`)
  }

  /**
   * Called about once a minute (while anyone has the app open, and by the optional every-minute schedule): runs a
   * full pass when one is owed, otherwise only sends what is queued. A pass is owed when
   * - a change asked for one after the last pass started (its own run never started or was turned away),
   * - the last run started and never finished (the server stopped it part way), or
   * - the last run failed or left work behind, and a minute has passed since it finished.
   */
  async catchUpAsync(budgetMs = 40_000) {
    const [state] = await this.db.execute<{ Owed: boolean }>(sql`
      SELECT ("LeaseUntil" IS NULL OR "LeaseUntil" < clock_timestamp())
             AND (
               ("RequestedAt" IS NOT NULL AND "RequestedAt" > COALESCE("LastPassStartedAt", '-infinity'::timestamptz))
               OR ("LastRunStartedAt" IS NOT NULL AND "LastRunStartedAt" > COALESCE("LastRunFinishedAt", '-infinity'::timestamptz))
               OR ("LastRunError" IS NOT NULL AND "LastRunFinishedAt" < clock_timestamp() - interval '1 minute')
             ) AS "Owed"
      FROM "NotificationDispatchState" WHERE "Id" = 1`)
    if (state?.Owed) {
      const summary = await this.runAsync('catch-up', budgetMs)
      return { caughtUp: true, pushes: summary.deliveries, emails: summary.emails }
    }
    return { caughtUp: false, ...(await this.processQueueAsync(Math.min(budgetMs, 20_000))) }
  }

  /** Sends what is queued for one notification right now (the "send test" button). */
  async deliverNowAsync(notificationId: number, budgetMs = 15_000): Promise<DeliveryRunResult> {
    return await this.deliveries.processDueAsync(Date.now() + budgetMs, notificationId)
  }

  /**
   * Sends queued email and push deliveries without looking for new work. The two queues claim rows
   * independently so one can keep sending while the other is waiting for its provider.
   */
  async processQueueAsync(budgetMs = 20_000) {
    return this.deliverDueAsync(Date.now() + budgetMs)
  }

  private async deliverDueAsync(deadline: number) {
    const [pushes, emails] = await Promise.all([
      this.options.enabled ? this.deliveries.processDueAsync(deadline).catch(error => {
        logger.warning('Push delivery failed.', {}, error)
        return emptyDeliveryResult()
      }) : emptyDeliveryResult(),
      this.email.processDueAsync(deadline).catch(error => {
        logger.warning('SMTP notification delivery failed.', {}, error)
        return emptyEmailResult()
      }),
    ])
    return { pushes, emails }
  }

  private async runPassAsync(summary: DispatchSummary, baselineAt: Date, cursor: number, deadline: number): Promise<{ next: number; unfinished: string | null }> {
    // Each stage keeps going on its own; one failing stage does not stop the others.
    const unfinished: string[] = []
    if (this.options.enabled) {
      try {
        addDeliveries(summary.deliveries, await this.deliveries.processDueAsync(Math.min(deadline, Date.now() + 10_000)))
      } catch (error) {
        logger.warning('Push sending failed in this pass.', {}, error)
      }
    }
    try {
      const events = await this.events.processAsync(baselineAt, deadline - 12_000)
      summary.events.events += events.events
      summary.events.created += events.created
    } catch (error) {
      unfinished.push('outcome notices failed')
      logger.warning('Outcome notices failed in this pass.', {}, error)
    }
    let next = cursor
    try {
      const tasks = await this.tasks.reconcileAllAsync(baselineAt, deadline - 10_000, cursor)
      summary.tasks.usersChecked += tasks.usersChecked
      summary.tasks.usersFailed += tasks.usersFailed
      summary.tasks.created += tasks.created
      summary.tasks.resolved += tasks.resolved
      next = tasks.nextCursor
      if (tasks.usersFailed > 0) unfinished.push(`work lists failed for ${tasks.usersFailed} ${tasks.usersFailed === 1 ? 'person' : 'people'}`)
      if (tasks.nextCursor !== 0) unfinished.push('ran out of time before everyone was checked')
    } catch (error) {
      unfinished.push('task notices failed')
      logger.warning('Task notices failed in this pass.', {}, error)
    }
    const { pushes, emails } = await this.deliverDueAsync(deadline)
    addDeliveries(summary.deliveries, pushes)
    for (const key of Object.keys(emails) as (keyof typeof emails)[]) summary.emails[key] += emails[key]
    return { next, unfinished: unfinished.length ? `Unfinished: ${unfinished.join('; ')}`.slice(0, 300) : null }
  }

  private async auditAsync(summary: DispatchSummary, reason: string): Promise<DispatchSummary> {
    const created = summary.tasks.created + summary.events.created
    const changed = created + summary.tasks.resolved + summary.deliveries.attempted + summary.deliveries.skipped
      + summary.deliveries.resent + summary.deliveries.unconfirmed
      + Object.values(summary.emails).reduce((total, count) => total + count, 0)
    if (changed > 0 || summary.tasks.usersFailed > 0) {
      try {
        await this.db.execute(sql`
          INSERT INTO "NotificationAuditEvents" ("EventType", "DetailsJson", "OccurredAt")
          VALUES ('DispatchRun', ${JSON.stringify({ reason, ...summary })}::jsonb, now())`)
        logger.information('Notifications updated.', { reason, created, resolved: summary.tasks.resolved, pushes: summary.deliveries, emails: summary.emails })
      } catch (error) {
        logger.warning('The notification run summary could not be recorded.', {}, error)
      }
    }
    return summary
  }
}
