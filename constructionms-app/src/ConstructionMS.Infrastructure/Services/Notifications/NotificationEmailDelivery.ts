import { sql } from 'drizzle-orm'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import { exactDestination, lockScreenText } from '@/ConstructionMS.Application/Notifications/NotificationRules'
import type { IEmailSender } from '@/ConstructionMS.Application/Services/Email/IEmailSender'
import type { AppDbContext, DbExecutor } from '../../Data/AppDbContext'

const logger = createLogger('NotificationEmailDelivery')
// After a failure the email is tried again every minute until it goes through. It is dropped once the alert is
// 48 hours old (see Suppressed below), so at most one try a minute for two days.
const retryDelay = '1 minute'
const maxAttempts = 48 * 60
const emailAddress = /^[^\s<>,;@"()\\]+@[^\s<>,;@"()\\]+\.[^\s<>,;@"()\\]+$/

type Outcome = 'sent' | 'retried' | 'failed' | 'skipped'

/**
 * How a notice reaches someone's inbox:
 * - `Instant`: account and security notices (password, username, role), each on its own, straight away.
 * - `Soon`: things waiting for the person, gathered into one email 10 minutes after the first one, then at most one
 *   email an hour, so 100 requests make one email, not 100.
 * - `Daily`: notices that only inform, in one summary from 7am Nairobi time (or with the next "Soon" email).
 */
type EmailMode = 'Instant' | 'Soon' | 'Daily'

type ClaimedEmail = {
  Id: number | string
  AttemptCount: number
  Email: string | null
  Suppressed: boolean
  Mode: EmailMode
  PushTitle: string | null
  PushBody: string | null
  TargetPath: string
  TaskType: string
  RoleName: string | null
}

type Batch = { Mode: 'Instant'; NotificationId: number | string } | { Mode: 'Digest'; RecipientUserId: number | string }

export interface EmailTiming {
  /** How long to gather notices after the first one before emailing them together. */
  gather: string
  /** The least time between two gathered emails to one person. */
  gap: string
  /** The hour (Nairobi) from which the daily summary of informing notices goes out. */
  dailyHour: number
}

export const DefaultEmailTiming: EmailTiming = Object.freeze({ gather: '10 minutes', gap: '60 minutes', dailyHour: 7 })

/** How many notices a gathered email lists by name; the rest are counted. */
const listedPerGroup = 3
const listedGroups = 8

function appOrigin() {
  const vercelDomain = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
  const configured = process.env.APP_BASE_URL?.trim() || (vercelDomain ? `https://${vercelDomain}` : '')
  if (configured) {
    try {
      const url = new URL(configured)
      if (url.protocol === 'https:' && !url.username && !url.password) return url.origin
    } catch {
      // Use the production site if a custom origin is invalid.
    }
  }
  return 'https://gilgalsite.vercel.app'
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

export function emptyEmailResult() {
  return { sent: 0, retried: 0, failed: 0, skipped: 0 }
}

export class NotificationEmailDelivery {
  private queueReady?: Promise<boolean>

  constructor(
    private readonly db: AppDbContext,
    private readonly sender: IEmailSender | null,
    private readonly timing: EmailTiming = DefaultEmailTiming,
  ) {}

  private isReadyAsync(executor: DbExecutor): Promise<boolean> {
    if (!this.sender) return Promise.resolve(false)
    // During rollout the bell and push can keep running before the email migration is applied.
    return this.queueReady ??= executor.execute<{ Ready: boolean }>(sql`
      SELECT to_regclass('public."NotificationEmailDeliveries"') IS NOT NULL AS "Ready"`)
      .then(rows => rows[0]?.Ready === true)
  }

  async enqueueAsync(executor: DbExecutor, notificationId: number): Promise<void> {
    if (!await this.isReadyAsync(executor)) return
    await executor.execute(sql`
      INSERT INTO "NotificationEmailDeliveries" ("InAppNotificationId")
      SELECT notification."Id"
      FROM "InAppNotifications" notification
      JOIN "Users" recipient ON recipient."Id" = notification."RecipientUserId"
      WHERE notification."Id" = ${notificationId}
        AND recipient."IsActive" AND recipient."EmailVerifiedAt" IS NOT NULL AND recipient."Email" IS NOT NULL
      ON CONFLICT ("InAppNotificationId") DO NOTHING`)
  }

  async processDueAsync(deadline: number) {
    const result = emptyEmailResult()
    if (!this.sender || !await this.isReadyAsync(this.db)) return result
    while (Date.now() + 10_000 < deadline) {
      const batch = await this.nextBatchAsync()
      if (!batch) break
      const rows = await this.claimAsync(batch)
      // Another server took these notices a moment ago; it sends them.
      if (rows.length === 0) break
      const outcomes = await this.deliverAsync(this.sender, rows)
      for (const outcome of outcomes) result[outcome] += 1
    }
    return result
  }

  /** The mode of a notice, from what it is about. */
  private modeSql() {
    return sql`CASE WHEN notification."Category" = 'Account' OR notification."RecipientReason" = 'SecurityConfirmation' THEN 'Instant'
                    WHEN notification."Priority" = 'Informational' THEN 'Daily'
                    ELSE 'Soon' END`
  }

  /** The next email to send: an instant notice on its own, or one person whose gathered email is due. */
  private async nextBatchAsync(): Promise<Batch | undefined> {
    const { gather, gap, dailyHour } = this.timing
    const hour = `${dailyHour} hours`
    const [row] = await this.db.execute<{ Mode: 'Instant' | 'Digest'; NotificationId: number | string | null; RecipientUserId: number | string }>(sql`
      WITH pending AS (
        SELECT delivery."InAppNotificationId" AS id, notification."RecipientUserId" AS recipient,
               notification."CreatedAt" AS created, delivery."NextAttemptAt" AS next_attempt, ${this.modeSql()} AS mode
        FROM "NotificationEmailDeliveries" delivery
        JOIN "InAppNotifications" notification ON notification."Id" = delivery."InAppNotificationId"
        WHERE delivery."Status" IN ('Queued', 'Sending') AND delivery."NextAttemptAt" <= now()
      ),
      people AS (
        SELECT pending.recipient,
               min(pending.created) FILTER (WHERE pending.mode = 'Soon') AS first_soon,
               bool_or(pending.mode = 'Daily' AND now() >= (
                 date_trunc('day', (pending.created AT TIME ZONE 'Africa/Nairobi') - ${hour}::interval)
                   + interval '1 day' + ${hour}::interval) AT TIME ZONE 'Africa/Nairobi') AS daily_due
        FROM pending WHERE pending.mode <> 'Instant'
        GROUP BY pending.recipient
      )
      (SELECT 'Instant' AS "Mode", pending.id AS "NotificationId", pending.recipient AS "RecipientUserId"
       FROM pending WHERE pending.mode = 'Instant' ORDER BY pending.next_attempt, pending.id LIMIT 1)
      UNION ALL
      (SELECT 'Digest', NULL, people.recipient
       FROM people
       WHERE (people.first_soon <= now() - ${gather}::interval OR people.daily_due)
         AND NOT EXISTS (
           SELECT 1 FROM "NotificationEmailDeliveries" sent
           JOIN "InAppNotifications" notification ON notification."Id" = sent."InAppNotificationId"
           WHERE notification."RecipientUserId" = people.recipient AND sent."Status" = 'Sent'
             AND sent."CompletedAt" > now() - ${gap}::interval AND ${this.modeSql()} <> 'Instant')
       ORDER BY people.first_soon NULLS LAST, people.recipient LIMIT 1)
      LIMIT 1`)
    if (!row) return undefined
    return row.Mode === 'Instant'
      ? { Mode: 'Instant', NotificationId: row.NotificationId! }
      : { Mode: 'Digest', RecipientUserId: row.RecipientUserId }
  }

  /** Takes the batch's notices for sending (another server skips them meanwhile). */
  private async claimAsync(batch: Batch): Promise<ClaimedEmail[]> {
    const chosen = batch.Mode === 'Instant'
      ? sql`due."InAppNotificationId" = ${batch.NotificationId}`
      : sql`notification."RecipientUserId" = ${batch.RecipientUserId} AND ${this.modeSql()} <> 'Instant'`
    return await this.db.execute<ClaimedEmail>(sql`
      WITH claimed AS (
        UPDATE "NotificationEmailDeliveries" AS delivery
        SET "Status" = 'Sending', "NextAttemptAt" = now() + interval '2 minutes',
            "AttemptCount" = delivery."AttemptCount" + 1
        WHERE delivery."InAppNotificationId" IN (
          SELECT due."InAppNotificationId"
          FROM "NotificationEmailDeliveries" due
          JOIN "InAppNotifications" notification ON notification."Id" = due."InAppNotificationId"
          WHERE due."Status" IN ('Queued', 'Sending') AND due."NextAttemptAt" <= now() AND ${chosen}
          FOR UPDATE OF due SKIP LOCKED
        )
        RETURNING delivery."InAppNotificationId", delivery."AttemptCount"
      )
      SELECT claimed."InAppNotificationId" AS "Id", claimed."AttemptCount",
             CASE WHEN recipient."IsActive" AND recipient."EmailVerifiedAt" IS NOT NULL
                  THEN recipient."Email" END AS "Email",
             ${this.modeSql()} AS "Mode",
             notification."PushTitle", notification."PushBody", notification."TargetPath", notification."TaskType",
             role."RoleName",
             (notification."CreatedAt" < now() - interval '48 hours'
              OR EXISTS (SELECT 1 FROM "InAppNotificationResolutionReceipts" receipt
                         WHERE receipt."InAppNotificationId" = notification."Id")
              -- A category the person turned off for their phone does not email them either.
              OR notification."Category" = ANY (COALESCE(preferences."DisabledPushCategories", '{}'::text[]))) AS "Suppressed"
      FROM claimed
      JOIN "InAppNotifications" notification ON notification."Id" = claimed."InAppNotificationId"
      JOIN "Users" recipient ON recipient."Id" = notification."RecipientUserId"
      LEFT JOIN "Roles" role ON role."Id" = recipient."RoleId"
      LEFT JOIN "UserNotificationPreferences" preferences ON preferences."UserId" = recipient."Id"
      ORDER BY notification."CreatedAt", notification."Id"`)
  }

  private async deliverAsync(sender: IEmailSender, rows: ClaimedEmail[]): Promise<Outcome[]> {
    const outcomes: Outcome[] = []
    const to = rows[0]?.Email?.trim()
    const live: ClaimedEmail[] = []
    for (const row of rows) {
      if (!to || !emailAddress.test(to) || row.Suppressed) outcomes.push(await this.completeAsync(row, 'skipped'))
      else if (row.AttemptCount > maxAttempts) outcomes.push(await this.completeAsync(row, 'failed'))
      else live.push(row)
    }
    if (live.length === 0 || !to) return outcomes

    try {
      await sender.sendAsync({ to, ...(live.length === 1 ? singleMessage(live[0]!) : gatheredMessage(live)) })
    } catch {
      logger.warning('SMTP notification was not accepted.', { notifications: live.length, attempt: live[0]!.AttemptCount })
      for (const row of live) {
        if (row.AttemptCount >= maxAttempts) { outcomes.push(await this.completeAsync(row, 'failed')); continue }
        await this.db.execute(sql`
          UPDATE "NotificationEmailDeliveries"
          SET "Status" = 'Queued', "NextAttemptAt" = now() + ${retryDelay}::interval
          WHERE "InAppNotificationId" = ${row.Id} AND "AttemptCount" = ${row.AttemptCount} AND "Status" = 'Sending'`)
        outcomes.push('retried')
      }
      return outcomes
    }
    for (const row of live) outcomes.push(await this.completeAsync(row, 'sent'))
    return outcomes
  }

  private async completeAsync(row: ClaimedEmail, outcome: 'sent' | 'failed' | 'skipped'): Promise<Outcome> {
    const status = { sent: 'Sent', failed: 'Failed', skipped: 'Skipped' }[outcome]
    await this.db.execute(sql`
      UPDATE "NotificationEmailDeliveries"
      SET "Status" = ${status}, "CompletedAt" = now()
      WHERE "InAppNotificationId" = ${row.Id} AND "AttemptCount" = ${row.AttemptCount} AND "Status" = 'Sending'`)
    return outcome
  }
}

function titleOf(row: ClaimedEmail) {
  return lockScreenText(row.PushTitle ?? '', 120).replace(/[\r\n]/g, ' ') || 'New notification'
}

function bodyOf(row: ClaimedEmail) {
  return lockScreenText(row.PushBody ?? '', 200) || 'Open Gilgal Site for details.'
}

function linkOf(row: ClaimedEmail) {
  return new URL(exactDestination(row.TargetPath, row.TaskType, row.RoleName ?? ''), appOrigin()).href
}

/** One notice: its own subject, text and link, as before. */
function singleMessage(row: ClaimedEmail) {
  const title = titleOf(row)
  const body = bodyOf(row)
  const url = linkOf(row)
  return {
    subject: `Gilgal Site · ${title}`,
    text: `${body}\n\nOpen Gilgal Site: ${url}`,
    html: `<p>${escapeHtml(body)}</p><p><a href="${escapeHtml(url)}">Open Gilgal Site</a></p>`,
  }
}

/** Several notices in one email: what is waiting first, then what is only for information, grouped by kind. */
function gatheredMessage(rows: ClaimedEmail[]) {
  const waiting = rows.filter(row => row.Mode !== 'Daily')
  const informing = rows.filter(row => row.Mode === 'Daily')
  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
  const subject = waiting.length > 0
    ? `Gilgal Site · ${plural(waiting.length, 'thing', 'things')} waiting for you${informing.length ? ` and ${plural(informing.length, 'update', 'updates')}` : ''}`
    : `Gilgal Site · Daily summary: ${plural(informing.length, 'update', 'updates')}`
  const sections = [
    { heading: 'Waiting for you', items: waiting, link: new URL('/tasks', appOrigin()).href, label: 'Open your work in Gilgal Site' },
    { heading: 'For your information', items: informing, link: new URL('/notifications', appOrigin()).href, label: 'Open your notifications' },
  ].filter(section => section.items.length > 0)

  const text: string[] = []
  const html: string[] = []
  for (const section of sections) {
    const groups = new Map<string, ClaimedEmail[]>()
    for (const row of section.items) groups.set(titleOf(row), [...(groups.get(titleOf(row)) ?? []), row])
    const ordered = [...groups.entries()].sort((left, right) => right[1].length - left[1].length)
    text.push(`${section.heading} (${section.items.length})`)
    html.push(`<h3 style="margin:16px 0 6px">${escapeHtml(section.heading)} (${section.items.length})</h3>`)
    for (const [title, items] of ordered.slice(0, listedGroups)) {
      text.push(`- ${title} (${items.length})`)
      html.push(`<p style="margin:8px 0 2px"><strong>${escapeHtml(title)}</strong> (${items.length})</p><ul style="margin:0 0 6px;padding-left:18px">`)
      for (const item of items.slice(0, listedPerGroup)) {
        text.push(`    ${bodyOf(item)}`)
        html.push(`<li>${escapeHtml(bodyOf(item))}</li>`)
      }
      if (items.length > listedPerGroup) {
        text.push(`    and ${items.length - listedPerGroup} more`)
        html.push(`<li>and ${items.length - listedPerGroup} more</li>`)
      }
      html.push('</ul>')
    }
    const hiddenGroups = ordered.slice(listedGroups).reduce((sum, [, items]) => sum + items.length, 0)
    if (hiddenGroups > 0) {
      text.push(`- and ${plural(hiddenGroups, 'other notice', 'other notices')}`)
      html.push(`<p>and ${plural(hiddenGroups, 'other notice', 'other notices')}</p>`)
    }
    text.push(`${section.label}: ${section.link}`, '')
    html.push(`<p><a href="${escapeHtml(section.link)}">${escapeHtml(section.label)}</a></p>`)
  }
  text.push('Notices that come in close together are gathered into one email.')
  html.push('<p style="color:#667">Notices that come in close together are gathered into one email.</p>')
  return { subject, text: text.join('\n'), html: html.join('') }
}
