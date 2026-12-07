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
import type { AppDbContext } from '../../Data/AppDbContext'
import { pushTopic, type IPushSender } from './PushSender'

const logger = createLogger('PushDeliveryProcessor')
const ClaimBatchSize = 10
const LockMs = 2 * 60_000

export interface DeliveryRunResult {
  attempted: number
  accepted: number
  retrying: number
  failed: number
  expired: number
  skipped: number
}

type ClaimedRow = {
  Id: string | number
  AttemptCount: number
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

/**
 * Works through the push queue. Rows are claimed with FOR UPDATE SKIP LOCKED, so two runs never send the same
 * row at once, and a row whose run died (function timeout, redeploy) is picked up again when its lock expires.
 * Every send is re-checked first: the person is still active, the device is still theirs, the task is not done,
 * the category is on and the notice is not stale.
 */
export class PushDeliveryProcessor {
  constructor(
    private readonly db: AppDbContext,
    private readonly sender: IPushSender,
    private readonly options: PushNotificationOptions,
  ) {}

  async processDueAsync(deadline: number, onlyNotificationId: number | null = null): Promise<DeliveryRunResult> {
    const result: DeliveryRunResult = { attempted: 0, accepted: 0, retrying: 0, failed: 0, expired: 0, skipped: 0 }
    if (!this.options.enabled) return result
    while (Date.now() < deadline) {
      const claimed = await this.claimAsync(onlyNotificationId)
      if (claimed.length === 0) break
      for (const row of claimed) {
        try {
          const outcome = await this.deliverAsync(row)
          result[outcome] += 1
          if (outcome !== 'skipped') result.attempted += 1
        } catch (error) {
          logger.warning('A push delivery could not be completed.', { deliveryId: Number(row.Id) }, error)
        }
      }
    }
    return result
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
                AND ${filter}
              ORDER BY d."NextAttemptAt", d."Id"
              LIMIT ${ClaimBatchSize}
              FOR UPDATE SKIP LOCKED)
          RETURNING delivery."Id", delivery."AttemptCount", delivery."QueuedAt", delivery."InAppNotificationId", delivery."PushSubscriptionId")
      SELECT claimed."Id", claimed."AttemptCount", claimed."QueuedAt",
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

  private async deliverAsync(row: ClaimedRow): Promise<keyof Omit<DeliveryRunResult, 'attempted'>> {
    const deliveryId = Number(row.Id)
    const skip = this.skipReason(row)
    if (skip) {
      await this.db.execute(sql`
        UPDATE "PushDeliveries"
        SET "Status" = 'Skipped', "SkipReason" = ${skip}, "LockedUntil" = NULL, "CompletedAt" = now(),
            "AttemptCount" = GREATEST("AttemptCount" - 1, 0)
        WHERE "Id" = ${deliveryId}`)
      return 'skipped'
    }

    const priority = asPriority(row.Priority)
    const payload = buildPushPayload({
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
    })
    const topic = row.Kind === 'Test' ? null : pushTopic(`${row.RecipientUserId}:${row.TaskKey}`)
    const sent = await this.sender.sendAsync(
      { endpoint: row.Endpoint, p256dh: row.P256dh, auth: row.Auth },
      JSON.stringify(payload),
      pushTransportFor(priority),
      topic)
    const verdict = classifyPushStatus(sent.statusCode)
    const attempt = row.AttemptCount
    const subscriptionId = Number(row.SubscriptionId)
    const error = sent.error?.slice(0, 300) ?? null

    return await this.db.transaction(async tx => {
      if (verdict === 'accepted') {
        await tx.execute(sql`
          UPDATE "PushDeliveries"
          SET "Status" = 'Accepted', "LockedUntil" = NULL, "LastStatusCode" = ${sent.statusCode}, "LastError" = NULL,
              "AcceptedAt" = now(), "CompletedAt" = now()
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
          SET "Status" = 'Expired', "LockedUntil" = NULL, "LastStatusCode" = ${sent.statusCode}, "LastError" = ${error}, "CompletedAt" = now()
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
          SET "Status" = 'Retrying', "LockedUntil" = NULL, "NextAttemptAt" = ${nextAt}::timestamptz,
              "LastStatusCode" = ${sent.statusCode}, "LastError" = ${error}
          WHERE "Id" = ${deliveryId}`)
        await tx.execute(sql`
          UPDATE "PushSubscriptions" SET "LastFailureAt" = now() WHERE "Id" = ${subscriptionId}`)
        await this.recordAttemptAsync(tx, deliveryId, attempt, 'Retry', sent.statusCode, error)
        return 'retrying'
      }

      // A permanent refusal (bad request, wrong keys, too large) or the last retry used up.
      await tx.execute(sql`
        UPDATE "PushDeliveries"
        SET "Status" = 'Failed', "LockedUntil" = NULL, "LastStatusCode" = ${sent.statusCode}, "LastError" = ${error}, "CompletedAt" = now()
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
    tx: Parameters<Parameters<AppDbContext['transaction']>[0]>[0],
    deliveryId: number,
    attempt: number,
    outcome: 'Accepted' | 'Retry' | 'Failed' | 'Expired',
    statusCode: number | null,
    error: string | null,
  ): Promise<void> {
    await tx.execute(sql`
      INSERT INTO "PushDeliveryAttempts" ("PushDeliveryId", "AttemptNumber", "Outcome", "StatusCode", "Error", "AttemptedAt")
      VALUES (${deliveryId}, ${Math.max(1, attempt)}, ${outcome}, ${statusCode}, ${error}, now())`)
  }
}
