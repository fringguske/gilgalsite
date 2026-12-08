import { sql } from 'drizzle-orm'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import {
  MaxPushAttempts,
  actionLabelFor,
  classifyPushStatus,
  displayOptionsFor,
  exactDestination,
  isNotificationCategory,
  lockScreenText,
  pushTransportFor,
  retryDelayMs,
  withNotificationMarker,
  type NotificationPriority,
} from '@/ConstructionMS.Application/Notifications/NotificationRules'
import type { AppDbContext, DbExecutor } from '../../Data/AppDbContext'
import { pushReceiptToken } from './PushReceiptToken'
import { pushTopic, type IPushSender, type PushSendResult } from './PushSender'

const logger = createLogger('PushDeliveryProcessor')
const ClaimBatchSize = 10
const LockMs = 2 * 60_000
/** Brief network or push-service hiccups are retried on the spot, after these pauses. */
const QuickRetryPausesMs = [1_000, 3_000]

export interface DeliveryRunResult {
  attempted: number
  accepted: number
  retrying: number
  failed: number
  expired: number
  skipped: number
  /** Pushes the phone had not confirmed in time, queued to be sent again. */
  resent: number
  /** Pushes sent the most times allowed and still never confirmed by the phone. */
  unconfirmed: number
}

export const emptyDeliveryResult = (): DeliveryRunResult =>
  ({ attempted: 0, accepted: 0, retrying: 0, failed: 0, expired: 0, skipped: 0, resent: 0, unconfirmed: 0 })

type ClaimedRow = {
  Id: string | number
  AttemptCount: number
  ResendCount: number
  QueuedAt: string | Date
  NotificationId: string | number
  RecipientUserId: number
  Kind: string
  Priority: string
  Category: string
  TaskKey: string
  TaskType: string
  TargetPath: string
  PushTitle: string | null
  PushBody: string | null
  Title: string
  IsResolved: boolean
  SubscriptionId: string | number
  SubscriptionUserId: number
  SubscriptionActive: boolean
  Endpoint: string
  P256dh: string
  Auth: string
  UserActive: boolean
  RoleName: string | null
  CategoryOff: boolean
}

/** The JSON the service worker receives. Lock-screen text only; the page shows the details after sign-in. */
export interface PushPayload {
  v: 1
  id: number
  /** The push (one per notification and device) and its receipt code, so the phone can confirm it got it. */
  did: number
  rt: string
  title: string
  body: string
  url: string
  tag: string
  kind: string
  priority: NotificationPriority
  category: string
  action: string
  requireInteraction: boolean
  renotify: boolean
  vibrate: number[] | null
  sentAt: string
}

export function buildPushPayload(row: {
  deliveryId: number
  notificationId: number
  kind: string
  priority: NotificationPriority
  category: string
  taskKey: string
  taskType: string
  targetPath: string
  pushTitle: string | null
  pushBody: string | null
  title: string
  roleName: string | null
}, now = new Date()): PushPayload {
  const display = displayOptionsFor(row.priority)
  const destination = exactDestination(row.targetPath, row.taskType, row.roleName ?? '')
  return {
    v: 1,
    id: row.notificationId,
    did: row.deliveryId,
    rt: pushReceiptToken(row.deliveryId),
    title: lockScreenText(row.pushTitle ?? row.title, 120),
    body: lockScreenText(row.pushBody ?? 'Open Gilgal Site for details.', 200),
    url: withNotificationMarker(destination, row.notificationId),
    // One system notification per task: a reminder replaces the earlier notice instead of stacking.
    tag: `gs-${pushTopic(row.kind === 'Test' ? `test:${row.notificationId}` : row.taskKey).slice(0, 16)}`,
    kind: row.kind,
    priority: row.priority,
    category: row.category,
    action: actionLabelFor(row.priority),
    requireInteraction: display.requireInteraction,
    renotify: display.renotify,
    vibrate: display.vibrate,
    sentAt: now.toISOString(),
  }
}

function asPriority(value: string): NotificationPriority {
  return value === 'Urgent' || value === 'Informational' ? value : 'ActionRequired'
}

function retryAfterSeconds(header: string | null): number | null {
  if (!header) return null
  return /^\d+$/.test(header.trim()) ? Number(header.trim()) : null
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A late reply must never undo a confirmed delivery: once the phone confirmed, the push stays Delivered. */
const keepDelivered = (status: string) => sql`CASE WHEN "DeliveredAt" IS NOT NULL THEN 'Delivered' ELSE ${status} END`

/**
 * Works through the push queue and keeps track of every push until the phone confirms it:
 *
 *   Queued → Sending → Accepted (the push service took it) → Delivered (the phone confirmed)
 *                    ↘ Retrying (temporary error, tried again later)   ↘ sent again if not confirmed in time,
 *                    ↘ Failed / Expired (refused, or the device is gone)  then Unconfirmed after the last try
 *
 * Rows are claimed with FOR UPDATE SKIP LOCKED, so two runs never send the same row at once, and a row whose run
 * died (function timeout, redeploy) is picked up again when its lock expires. Every send is re-checked first:
 * the person is still active, the device is still theirs, the task is not done, the category is on and the
 * notice is not stale.
 */
export class PushDeliveryProcessor {
  constructor(
    private readonly db: AppDbContext,
    private readonly sender: IPushSender,
    private readonly options: PushNotificationOptions,
  ) {}

  async processDueAsync(deadline: number, onlyNotificationId: number | null = null): Promise<DeliveryRunResult> {
    const result = emptyDeliveryResult()
    if (!this.options.enabled) return result
    if (onlyNotificationId === null) {
      try { await this.requeueUnconfirmedAsync(result) } catch (error) { logger.warning('Unconfirmed pushes could not be re-queued.', {}, error) }
    }
    while (Date.now() < deadline) {
      const claimed = await this.claimAsync(onlyNotificationId)
      if (claimed.length === 0) break
      for (const row of claimed) {
        try {
          const outcome = await this.deliverAsync(row, deadline)
          result[outcome] += 1
          if (outcome !== 'skipped') result.attempted += 1
        } catch (error) {
          logger.warning('A push delivery could not be completed.', { deliveryId: Number(row.Id) }, error)
        }
      }
    }
    return result
  }

  /**
   * The phone confirmed it received a push. Returns false when there is no such push. The code was checked by
   * the caller (isValidPushReceipt), so this only records it.
   */
  async recordReceiptAsync(deliveryId: number): Promise<boolean> {
    const rows = await this.db.execute<{ PushSubscriptionId: string | number }>(sql`
      UPDATE "PushDeliveries"
      SET "DeliveredAt" = COALESCE("DeliveredAt", now()),
          "CompletedAt" = CASE WHEN "Status" IN ('Sending', 'Retrying', 'Accepted', 'Unconfirmed', 'Failed') THEN now() ELSE "CompletedAt" END,
          "Status" = CASE WHEN "Status" IN ('Sending', 'Retrying', 'Accepted', 'Unconfirmed', 'Failed') THEN 'Delivered' ELSE "Status" END
      WHERE "Id" = ${deliveryId} AND "Status" <> 'Skipped'
      RETURNING "PushSubscriptionId"`)
    const row = rows[0]
    if (!row) return false
    await this.db.execute(sql`
      UPDATE "PushSubscriptions" SET "LastReceiptAt" = now(), "FailureCount" = 0 WHERE "Id" = ${Number(row.PushSubscriptionId)}`)
    return true
  }

  /**
   * A push the push service accepted but the phone has not confirmed within the wait time is sent again, a few
   * times. Only devices that have confirmed a push before are re-sent to (older app versions on a device cannot
   * confirm, and would otherwise get repeats). The phone ignores a repeat of a notice it already showed.
   */
  private async requeueUnconfirmedAsync(result: DeliveryRunResult): Promise<void> {
    const waited = `${this.options.resendAfterMinutes} minutes`
    const maxAge = `${this.options.pushMaxAgeHours} hours`
    const gaveUp = await this.db.execute(sql`
      UPDATE "PushDeliveries" AS d
      SET "Status" = 'Unconfirmed', "CompletedAt" = now()
      WHERE d."Status" = 'Accepted' AND d."DeliveredAt" IS NULL
        AND d."AcceptedAt" < now() - ${waited}::interval
        AND (d."ResendCount" >= ${this.options.maxResends} OR d."QueuedAt" < now() - ${maxAge}::interval)
        AND EXISTS (SELECT 1 FROM "PushSubscriptions" s WHERE s."Id" = d."PushSubscriptionId" AND s."LastReceiptAt" IS NOT NULL)
      RETURNING d."Id"`)
    result.unconfirmed += gaveUp.length

    const again = await this.db.execute(sql`
      UPDATE "PushDeliveries" AS d
      SET "Status" = 'Retrying', "NextAttemptAt" = now(), "ResendCount" = d."ResendCount" + 1, "AttemptCount" = 0
      WHERE d."Status" = 'Accepted' AND d."DeliveredAt" IS NULL
        AND d."AcceptedAt" < now() - ${waited}::interval
        AND d."ResendCount" < ${this.options.maxResends}
        AND d."QueuedAt" >= now() - ${maxAge}::interval
        AND EXISTS (SELECT 1 FROM "PushSubscriptions" s
                    WHERE s."Id" = d."PushSubscriptionId" AND s."IsActive" AND s."LastReceiptAt" IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM "InAppNotificationResolutionReceipts" r WHERE r."InAppNotificationId" = d."InAppNotificationId")
      RETURNING d."Id"`)
    result.resent += again.length
  }

  private async claimAsync(onlyNotificationId: number | null): Promise<ClaimedRow[]> {
    const lockedUntil = new Date(Date.now() + LockMs).toISOString()
    const filter = onlyNotificationId === null ? sql`TRUE` : sql`d."InAppNotificationId" = ${onlyNotificationId}`
    return await this.db.execute<ClaimedRow>(sql`
      WITH claimed AS (
          UPDATE "PushDeliveries" AS delivery
          SET "Status" = 'Sending', "LockedUntil" = ${lockedUntil}::timestamptz, "AttemptCount" = delivery."AttemptCount" + 1
          WHERE delivery."Id" IN (
              SELECT d."Id"
              FROM "PushDeliveries" AS d
              WHERE ((d."Status" IN ('Queued', 'Retrying') AND d."NextAttemptAt" <= now())
                     OR (d."Status" = 'Sending' AND d."LockedUntil" < now()))
                AND d."DeliveredAt" IS NULL
                AND ${filter}
              ORDER BY d."NextAttemptAt", d."Id"
              LIMIT ${ClaimBatchSize}
              FOR UPDATE SKIP LOCKED)
          RETURNING delivery."Id", delivery."AttemptCount", delivery."ResendCount", delivery."QueuedAt",
                    delivery."InAppNotificationId", delivery."PushSubscriptionId")
      SELECT claimed."Id", claimed."AttemptCount", claimed."ResendCount", claimed."QueuedAt",
             notification."Id" AS "NotificationId", notification."RecipientUserId", notification."Kind", notification."Priority",
             notification."Category", notification."TaskKey", notification."TaskType", notification."TargetPath",
             notification."PushTitle", notification."PushBody", notification."Title",
             EXISTS (SELECT 1 FROM "InAppNotificationResolutionReceipts" resolution
                     WHERE resolution."InAppNotificationId" = notification."Id") AS "IsResolved",
             subscription."Id" AS "SubscriptionId", subscription."UserId" AS "SubscriptionUserId",
             subscription."IsActive" AS "SubscriptionActive", subscription."Endpoint", subscription."P256dh", subscription."Auth",
             recipient."IsActive" AS "UserActive", role."RoleName",
             EXISTS (SELECT 1 FROM "UserNotificationPreferences" preference
                     WHERE preference."UserId" = notification."RecipientUserId"
                       AND notification."Category" = ANY (preference."DisabledPushCategories")) AS "CategoryOff"
      FROM claimed
      JOIN "InAppNotifications" notification ON notification."Id" = claimed."InAppNotificationId"
      JOIN "PushSubscriptions" subscription ON subscription."Id" = claimed."PushSubscriptionId"
      JOIN "Users" recipient ON recipient."Id" = notification."RecipientUserId"
      LEFT JOIN "Roles" role ON role."Id" = recipient."RoleId"`)
  }

  private skipReason(row: ClaimedRow): string | null {
    if (!row.SubscriptionActive) return 'DeviceOff'
    if (row.SubscriptionUserId !== row.RecipientUserId) return 'DeviceReassigned'
    if (!row.UserActive) return 'RecipientInactive'
    if (row.IsResolved) return 'TaskDone'
    if (row.CategoryOff && row.Category !== 'Account' && row.Kind !== 'Test') return 'CategoryOff'
    const queuedAt = row.QueuedAt instanceof Date ? row.QueuedAt : new Date(row.QueuedAt)
    if (Date.now() - queuedAt.getTime() > this.options.pushMaxAgeHours * 3600_000) return 'Stale'
    if (row.AttemptCount > MaxPushAttempts) return 'AttemptsUsed'
    return null
  }

  private async deliverAsync(row: ClaimedRow, deadline: number): Promise<keyof Omit<DeliveryRunResult, 'attempted' | 'resent' | 'unconfirmed'>> {
    const deliveryId = Number(row.Id)
    const skip = this.skipReason(row)
    if (skip) {
      // A re-send of a push that was already accepted once is simply left as sent, not counted as skipped.
      const wasAccepted = row.ResendCount > 0
      await this.db.execute(sql`
        UPDATE "PushDeliveries"
        SET "Status" = ${wasAccepted ? sql`CASE WHEN "DeliveredAt" IS NOT NULL THEN 'Delivered' ELSE 'Unconfirmed' END` : keepDelivered('Skipped')},
            "SkipReason" = ${wasAccepted ? null : sql`CASE WHEN "DeliveredAt" IS NOT NULL THEN NULL ELSE ${skip} END`},
            "LockedUntil" = NULL, "CompletedAt" = now(), "AttemptCount" = GREATEST("AttemptCount" - 1, 0)
        WHERE "Id" = ${deliveryId}`)
      return 'skipped'
    }

    const priority = asPriority(row.Priority)
    const payload = JSON.stringify(buildPushPayload({
      deliveryId,
      notificationId: Number(row.NotificationId),
      kind: row.Kind,
      priority,
      category: isNotificationCategory(row.Category) ? row.Category : 'Work',
      taskKey: row.TaskKey,
      taskType: row.TaskType,
      targetPath: row.TargetPath,
      pushTitle: row.PushTitle,
      pushBody: row.PushBody,
      title: row.Title,
      roleName: row.RoleName,
    }))
    const topic = row.Kind === 'Test' ? null : pushTopic(`${row.RecipientUserId}:${row.TaskKey}`)
    const target = { endpoint: row.Endpoint, p256dh: row.P256dh, auth: row.Auth }

    // Send, retrying brief hiccups on the spot (each try is recorded) before falling back to a later retry.
    let attempt = row.AttemptCount
    let sent: PushSendResult
    let verdict: ReturnType<typeof classifyPushStatus>
    for (let round = 0; ; round += 1) {
      sent = await this.sender.sendAsync(target, payload, pushTransportFor(priority), topic)
      verdict = classifyPushStatus(sent.statusCode)
      const pause = QuickRetryPausesMs[round]
      const waitAsked = retryAfterSeconds(sent.retryAfter)
      const quick = verdict === 'retry' && pause !== undefined && attempt < MaxPushAttempts
        && (waitAsked === null || waitAsked <= 5) && Date.now() + pause + 12_000 < deadline
      if (!quick) break
      await this.recordAttemptAsync(this.db, deliveryId, attempt, 'Retry', sent.statusCode, sent.error?.slice(0, 300) ?? null)
      attempt += 1
      await sleep(pause)
    }
    const subscriptionId = Number(row.SubscriptionId)
    const error = sent.error?.slice(0, 300) ?? null

    return await this.db.transaction(async tx => {
      if (verdict === 'accepted') {
        await tx.execute(sql`
          UPDATE "PushDeliveries"
          SET "Status" = ${keepDelivered('Accepted')}, "LockedUntil" = NULL, "AttemptCount" = ${attempt},
              "LastStatusCode" = ${sent.statusCode}, "LastError" = NULL, "AcceptedAt" = now(),
              "CompletedAt" = CASE WHEN "DeliveredAt" IS NOT NULL THEN COALESCE("CompletedAt", now()) ELSE NULL END
          WHERE "Id" = ${deliveryId}`)
        await tx.execute(sql`
          UPDATE "PushSubscriptions" SET "LastSuccessAt" = now(), "FailureCount" = 0 WHERE "Id" = ${subscriptionId}`)
        await this.recordAttemptAsync(tx, deliveryId, attempt, 'Accepted', sent.statusCode, null)
        return 'accepted'
      }

      if (verdict === 'gone') {
        // The browser dropped this subscription (uninstalled, permission removed or expired). Turn the device off.
        await tx.execute(sql`
          UPDATE "PushDeliveries"
          SET "Status" = ${keepDelivered('Expired')}, "LockedUntil" = NULL, "AttemptCount" = ${attempt},
              "LastStatusCode" = ${sent.statusCode}, "LastError" = ${error}, "CompletedAt" = now()
          WHERE "Id" = ${deliveryId}`)
        await tx.execute(sql`
          UPDATE "PushSubscriptions"
          SET "IsActive" = FALSE, "DeactivatedAt" = now(), "DeactivationReason" = 'Gone', "LastFailureAt" = now(),
              "FailureCount" = "FailureCount" + 1, "UpdatedAt" = now()
          WHERE "Id" = ${subscriptionId} AND "IsActive"`)
        await tx.execute(sql`
          INSERT INTO "NotificationAuditEvents" ("EventType", "UserId", "PushSubscriptionId", "InAppNotificationId", "DetailsJson", "OccurredAt")
          VALUES ('SubscriptionDeactivated', ${row.SubscriptionUserId}, ${subscriptionId}, ${Number(row.NotificationId)},
                  ${JSON.stringify({ reason: 'Gone', statusCode: sent.statusCode })}::jsonb, now())`)
        await this.recordAttemptAsync(tx, deliveryId, attempt, 'Expired', sent.statusCode, error)
        return 'expired'
      }

      if (verdict === 'retry' && attempt < MaxPushAttempts) {
        const nextAt = new Date(Date.now() + retryDelayMs(attempt, sent.retryAfter)).toISOString()
        await tx.execute(sql`
          UPDATE "PushDeliveries"
          SET "Status" = ${keepDelivered('Retrying')}, "LockedUntil" = NULL, "AttemptCount" = ${attempt},
              "NextAttemptAt" = ${nextAt}::timestamptz, "LastStatusCode" = ${sent.statusCode}, "LastError" = ${error}
          WHERE "Id" = ${deliveryId}`)
        await tx.execute(sql`
          UPDATE "PushSubscriptions" SET "LastFailureAt" = now() WHERE "Id" = ${subscriptionId}`)
        await this.recordAttemptAsync(tx, deliveryId, attempt, 'Retry', sent.statusCode, error)
        return 'retrying'
      }

      // A permanent refusal (bad request, wrong keys, too large) or the last retry used up.
      await tx.execute(sql`
        UPDATE "PushDeliveries"
        SET "Status" = ${keepDelivered('Failed')}, "LockedUntil" = NULL, "AttemptCount" = ${attempt},
            "LastStatusCode" = ${sent.statusCode}, "LastError" = ${error}, "CompletedAt" = now()
        WHERE "Id" = ${deliveryId}`)
      const [subscription] = await tx.execute<{ FailureCount: number }>(sql`
        UPDATE "PushSubscriptions" SET "LastFailureAt" = now(), "FailureCount" = "FailureCount" + 1
        WHERE "Id" = ${subscriptionId}
        RETURNING "FailureCount"`)
      if (subscription && subscription.FailureCount >= 10) {
        await tx.execute(sql`
          UPDATE "PushSubscriptions"
          SET "IsActive" = FALSE, "DeactivatedAt" = now(), "DeactivationReason" = 'RepeatedFailures', "UpdatedAt" = now()
          WHERE "Id" = ${subscriptionId} AND "IsActive"`)
        await tx.execute(sql`
          INSERT INTO "NotificationAuditEvents" ("EventType", "UserId", "PushSubscriptionId", "DetailsJson", "OccurredAt")
          VALUES ('SubscriptionDeactivated', ${row.SubscriptionUserId}, ${subscriptionId}, ${JSON.stringify({ reason: 'RepeatedFailures' })}::jsonb, now())`)
      }
      await this.recordAttemptAsync(tx, deliveryId, attempt, 'Failed', sent.statusCode, error)
      return 'failed'
    })
  }

  private async recordAttemptAsync(
    executor: DbExecutor,
    deliveryId: number,
    attempt: number,
    outcome: 'Accepted' | 'Retry' | 'Failed' | 'Expired',
    statusCode: number | null,
    error: string | null,
  ): Promise<void> {
    await executor.execute(sql`
      INSERT INTO "PushDeliveryAttempts" ("PushDeliveryId", "AttemptNumber", "Outcome", "StatusCode", "Error", "AttemptedAt")
      VALUES (${deliveryId}, ${Math.max(1, attempt)}, ${outcome}, ${statusCode}, ${error}, now())`)
  }
}
