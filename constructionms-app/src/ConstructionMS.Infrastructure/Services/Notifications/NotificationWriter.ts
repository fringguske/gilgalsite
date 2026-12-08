import { sql } from 'drizzle-orm'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import type {
  NotificationCategory,
  NotificationKind,
  NotificationPriority,
} from '@/ConstructionMS.Application/Notifications/NotificationRules'
import { lockScreenText } from '@/ConstructionMS.Application/Notifications/NotificationRules'
import type { AppDbContext, DbExecutor } from '../../Data/AppDbContext'
import type { NotificationEmailDelivery } from './NotificationEmailDelivery'

export type RecipientReason =
  | 'TaskAssignee'
  | 'Requester'
  | 'Submitter'
  | 'AffectedUser'
  | 'SecurityConfirmation'
  | 'Escalation'
  | 'SelfTest'
  | 'Oversight'

/** One notification for one person. The idempotency key makes a repeated event a no-op. */
export interface NewNotification {
  idempotencyKey: string
  recipientUserId: number
  projectId: number | null
  taskKey: string
  taskType: string
  title: string
  message: string
  targetPath: string
  taskOpenedAt: Date
  taskDueAt: Date
  kind: NotificationKind
  priority: NotificationPriority
  category: NotificationCategory
  recipientReason: RecipientReason
  pushTitle: string
  pushBody: string
}

/**
 * - `send`: queue a push to each of the person's active devices;
 * - `batched`: record the push as skipped because the person already got enough pushes this run;
 * - `none`: bell only (old work, or push turned off).
 */
export type PushPlan = 'send' | 'batched' | 'none'

export interface CreatedNotification {
  id: number
  queuedDeliveries: number
}

/**
 * Stores a notification and queues its eligible deliveries in the same transaction.
 */
export class NotificationWriter {
  constructor(
    private readonly db: AppDbContext,
    private readonly options: PushNotificationOptions,
    private readonly email?: NotificationEmailDelivery,
  ) {}

  /** Returns null when the notification already existed (same idempotency key). */
  async createAsync(item: NewNotification, push: PushPlan, executor?: DbExecutor): Promise<CreatedNotification | null> {
    const run = async (tx: DbExecutor) => {
      const createdAt = new Date()
      const rows = await tx.execute<{ Id: string | number }>(sql`
        INSERT INTO "InAppNotifications"
            ("IdempotencyKey", "RecipientUserId", "ProjectId", "TaskKey", "TaskType", "Title", "Message",
             "TargetPath", "TaskOpenedAt", "TaskDueAt", "CreatedAt", "Kind", "Priority", "Category",
             "RecipientReason", "PushTitle", "PushBody")
        VALUES
            (${item.idempotencyKey.slice(0, 260)}, ${item.recipientUserId}, ${item.projectId}, ${item.taskKey.slice(0, 180)},
             ${item.taskType.slice(0, 60)}, ${item.title.slice(0, 180)}, ${item.message.slice(0, 1000)},
             ${item.targetPath.slice(0, 200)}, ${item.taskOpenedAt.toISOString()}::timestamptz,
             ${item.taskDueAt.toISOString()}::timestamptz, ${createdAt.toISOString()}::timestamptz,
             ${item.kind}, ${item.priority}, ${item.category}, ${item.recipientReason},
             ${lockScreenText(item.pushTitle, 120)}, ${lockScreenText(item.pushBody, 200)})
        ON CONFLICT ("IdempotencyKey") DO NOTHING
        RETURNING "Id"`)
      const inserted = rows[0]
      if (!inserted) return null
      const id = Number(inserted.Id)
      if (push !== 'none' && item.kind !== 'Test') await this.email?.enqueueAsync(tx, id)
      if (push === 'none' || !this.options.enabled) return { id, queuedDeliveries: 0 }

      // One queue row per active device. A category the person turned off, or a batched push, is kept as a
      // skipped row so the record shows why no push went out.
      const queued = await tx.execute<{ Status: string }>(sql`
        INSERT INTO "PushDeliveries"
            ("InAppNotificationId", "PushSubscriptionId", "Status", "NextAttemptAt", "QueuedAt", "SkipReason", "CompletedAt")
        SELECT ${id}, subscription."Id",
               CASE WHEN skip.reason IS NULL THEN 'Queued' ELSE 'Skipped' END,
               ${createdAt.toISOString()}::timestamptz, ${createdAt.toISOString()}::timestamptz, skip.reason,
               CASE WHEN skip.reason IS NULL THEN NULL ELSE ${createdAt.toISOString()}::timestamptz END
        FROM "PushSubscriptions" AS subscription
        CROSS JOIN LATERAL (
            SELECT CASE
                WHEN ${push} = 'batched' THEN 'Batched'
                WHEN EXISTS (
                    SELECT 1 FROM "UserNotificationPreferences" AS preference
                    WHERE preference."UserId" = ${item.recipientUserId}
                      AND ${item.category} = ANY (preference."DisabledPushCategories")) THEN 'CategoryOff'
                ELSE NULL END AS reason
        ) AS skip
        WHERE subscription."UserId" = ${item.recipientUserId}
          AND subscription."IsActive"
        ON CONFLICT ("InAppNotificationId", "PushSubscriptionId") DO NOTHING
        RETURNING "Status"`)
      return { id, queuedDeliveries: queued.filter(row => row.Status === 'Queued').length }
    }
    return executor ? run(executor) : this.db.transaction(tx => run(tx))
  }

  /** Marks notifications done. Reminders stop, and the bell shows them as done. */
  async resolveAsync(notificationIds: number[], reason: 'TaskCompleted' | 'TaskNoLongerOverdue', executor: DbExecutor = this.db): Promise<number> {
    if (notificationIds.length === 0) return 0
    const resolvedAt = new Date().toISOString()
    const rows = await executor.execute(sql`
      INSERT INTO "InAppNotificationResolutionReceipts" ("InAppNotificationId", "Reason", "ResolvedAt")
      SELECT id, ${reason}, ${resolvedAt}::timestamptz
      FROM unnest(${`{${notificationIds.join(',')}}`}::bigint[]) AS id
      ON CONFLICT ("InAppNotificationId") DO NOTHING
      RETURNING "Id"`)
    return rows.length
  }
}
