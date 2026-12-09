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
type ClaimedEmail = {
  Id: number | string
  AttemptCount: number
  Email: string | null
  Suppressed: boolean
  PushTitle: string | null
  PushBody: string | null
  TargetPath: string
  TaskType: string
  RoleName: string | null
}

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

  constructor(private readonly db: AppDbContext, private readonly sender: IEmailSender | null) {}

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
      const row = await this.claimAsync()
      if (!row) break
      const outcome = await this.deliverAsync(this.sender, row)
      result[outcome] += 1
    }
    return result
  }

  private async claimAsync(): Promise<ClaimedEmail | undefined> {
    const [row] = await this.db.execute<ClaimedEmail>(sql`
      WITH claimed AS (
        UPDATE "NotificationEmailDeliveries" AS delivery
        SET "Status" = 'Sending', "NextAttemptAt" = now() + interval '2 minutes',
            "AttemptCount" = delivery."AttemptCount" + 1
        WHERE delivery."InAppNotificationId" = (
          SELECT due."InAppNotificationId"
          FROM "NotificationEmailDeliveries" due
          WHERE due."Status" IN ('Queued', 'Sending') AND due."NextAttemptAt" <= now()
          ORDER BY due."NextAttemptAt", due."InAppNotificationId"
          LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        RETURNING delivery."InAppNotificationId", delivery."AttemptCount"
      )
      SELECT claimed."InAppNotificationId" AS "Id", claimed."AttemptCount",
             CASE WHEN recipient."IsActive" AND recipient."EmailVerifiedAt" IS NOT NULL
                  THEN recipient."Email" END AS "Email",
             notification."PushTitle", notification."PushBody", notification."TargetPath", notification."TaskType",
             role."RoleName",
             (notification."CreatedAt" < now() - interval '48 hours' OR EXISTS (
                SELECT 1 FROM "InAppNotificationResolutionReceipts" receipt
                WHERE receipt."InAppNotificationId" = notification."Id")) AS "Suppressed"
      FROM claimed
      JOIN "InAppNotifications" notification ON notification."Id" = claimed."InAppNotificationId"
      JOIN "Users" recipient ON recipient."Id" = notification."RecipientUserId"
      LEFT JOIN "Roles" role ON role."Id" = recipient."RoleId"`)
    return row
  }

  private async deliverAsync(sender: IEmailSender, row: ClaimedEmail): Promise<Outcome> {
    const to = row.Email?.trim()
    if (!to || !emailAddress.test(to) || row.Suppressed) {
      return this.completeAsync(row, 'skipped')
    }
    if (row.AttemptCount > maxAttempts) return this.completeAsync(row, 'failed')

    const title = lockScreenText(row.PushTitle ?? '', 120).replace(/[\r\n]/g, ' ') || 'New notification'
    const body = lockScreenText(row.PushBody ?? '', 200) || 'Open Gilgal Site for details.'
    const url = new URL(exactDestination(row.TargetPath, row.TaskType, row.RoleName ?? ''), appOrigin()).href
    try {
      await sender.sendAsync({
        to,
        subject: `Gilgal Site · ${title}`,
        text: `${body}\n\nOpen Gilgal Site: ${url}`,
        html: `<p>${escapeHtml(body)}</p><p><a href="${escapeHtml(url)}">Open Gilgal Site</a></p>`,
      })
    } catch {
      logger.warning('SMTP notification was not accepted.', { notificationId: Number(row.Id), attempt: row.AttemptCount })
      if (row.AttemptCount >= maxAttempts) return this.completeAsync(row, 'failed')
      await this.db.execute(sql`
        UPDATE "NotificationEmailDeliveries"
        SET "Status" = 'Queued', "NextAttemptAt" = now() + ${retryDelay}::interval
        WHERE "InAppNotificationId" = ${row.Id} AND "AttemptCount" = ${row.AttemptCount} AND "Status" = 'Sending'`)
      return 'retried'
    }
    return this.completeAsync(row, 'sent')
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
