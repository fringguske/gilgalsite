import { and, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { ArgumentError, UnauthorizedAccessError } from '@/ConstructionMS.Application/Common/Exceptions'
import { Pagination } from '@/ConstructionMS.Application/Common/Pagination'
import { createPaginatedResult, type PaginatedResult } from '@/ConstructionMS.Application/Common/PaginatedResult'
import type { InAppNotificationResponseDto } from '@/ConstructionMS.Application/DTOs/Tasks/TaskDtos'
import type {
  IInAppNotificationService,
  NotificationListFilter,
  NotificationOpenSource,
} from '@/ConstructionMS.Application/Services/Tasks/IInAppNotificationService'
import type { AppDbContext } from '../../Data/AppDbContext'
import {
  inAppNotificationInteractions,
  inAppNotificationReadReceipts,
  inAppNotificationResolutionReceipts,
  inAppNotifications,
  projects,
  users,
} from '../../Data/schema'
import type { NotificationDispatcher } from '../Notifications/NotificationDispatcher'

/** Notices about work the person still has to do. */
const ActionKinds = ['Task', 'Overdue', 'Escalation'] as const

export class InAppNotificationService implements IInAppNotificationService {
  constructor(
    private readonly db: AppDbContext,
    private readonly dispatcher: () => NotificationDispatcher,
  ) {}

  async getAsync(
    userId: number,
    page: number,
    pageSize: number,
    filter: NotificationListFilter,
  ): Promise<PaginatedResult<InAppNotificationResponseDto>> {
    await this.requireActiveUserAsync(userId)
    const where = and(
      eq(inAppNotifications.recipientUserId, userId),
      filter.includeResolved && !filter.actionOnly ? undefined : isNull(inAppNotificationResolutionReceipts.id),
      filter.unreadOnly ? isNull(inAppNotificationReadReceipts.id) : undefined,
      filter.actionOnly ? inArray(inAppNotifications.kind, ActionKinds) : undefined)

    const pagination = Pagination.normalize(page, pageSize)
    const [{ value: total } = { value: 0 }] = await this.db
      .select({ value: count() })
      .from(inAppNotifications)
      .leftJoin(inAppNotificationResolutionReceipts,
        eq(inAppNotificationResolutionReceipts.inAppNotificationId, inAppNotifications.id))
      .leftJoin(inAppNotificationReadReceipts, eq(inAppNotificationReadReceipts.inAppNotificationId, inAppNotifications.id))
      .where(where)
    const rows = await this.db
      .select({
        notification: inAppNotifications,
        projectName: projects.name,
        readReceiptId: inAppNotificationReadReceipts.id,
        readAt: inAppNotificationReadReceipts.readAt,
        resolutionId: inAppNotificationResolutionReceipts.id,
        resolvedAt: inAppNotificationResolutionReceipts.resolvedAt,
        openedAt: inAppNotificationInteractions.occurredAt,
        // The best outcome across the person's devices for this notice.
        pushStatus: sql<string | null>`(
          SELECT CASE
              WHEN bool_or(d."Status" = 'Delivered') THEN 'Delivered'
              WHEN bool_or(d."Status" IN ('Queued', 'Sending', 'Retrying')) THEN 'Sending'
              WHEN bool_or(d."Status" = 'Accepted') THEN 'Sent'
              WHEN bool_or(d."Status" = 'Unconfirmed') THEN 'Unconfirmed'
              WHEN bool_or(d."Status" IN ('Failed', 'Expired')) THEN 'Failed'
              WHEN bool_or(d."Status" = 'Skipped') THEN 'Skipped'
          END
          FROM "PushDeliveries" d WHERE d."InAppNotificationId" = ${inAppNotifications.id})`,
        pushDeliveredAt: sql<string | null>`(
          SELECT max(d."DeliveredAt")::text FROM "PushDeliveries" d WHERE d."InAppNotificationId" = ${inAppNotifications.id})`,
        pushSkipReason: sql<string | null>`(
          SELECT min(d."SkipReason") FROM "PushDeliveries" d WHERE d."InAppNotificationId" = ${inAppNotifications.id})`,
      })
      .from(inAppNotifications)
      .leftJoin(inAppNotificationResolutionReceipts,
        eq(inAppNotificationResolutionReceipts.inAppNotificationId, inAppNotifications.id))
      .leftJoin(inAppNotificationReadReceipts, eq(inAppNotificationReadReceipts.inAppNotificationId, inAppNotifications.id))
      .leftJoin(inAppNotificationInteractions, and(
        eq(inAppNotificationInteractions.inAppNotificationId, inAppNotifications.id),
        eq(inAppNotificationInteractions.interactionType, 'Opened')))
      .leftJoin(projects, eq(inAppNotifications.projectId, projects.id))
      .where(where)
      .orderBy(desc(inAppNotifications.createdAt), desc(inAppNotifications.id))
      .offset(pagination.offset)
      .limit(pagination.pageSize)

    return createPaginatedResult({
      items: rows.map(({ notification: item, projectName, readReceiptId, readAt, resolutionId, resolvedAt, openedAt, pushStatus, pushDeliveredAt, pushSkipReason }) => {
        const isResolved = resolutionId !== null
        return {
          id: item.id,
          taskKey: item.taskKey,
          taskType: item.taskType,
          title: item.title,
          message: item.message,
          projectId: item.projectId,
          projectName: item.projectId === null ? null : projectName,
          targetPath: item.targetPath,
          taskDueAt: item.taskDueAt,
          createdAt: item.createdAt,
          isRead: readReceiptId !== null,
          readAt: readReceiptId === null ? null : readAt,
          kind: item.kind,
          priority: item.priority,
          category: item.category,
          isResolved,
          resolvedAt: isResolved ? resolvedAt : null,
          isActionRequired: !isResolved && (ActionKinds as readonly string[]).includes(item.kind),
          openedAt: openedAt ?? null,
          pushStatus: pushStatus ?? null,
          pushDeliveredAt: pushDeliveredAt ? new Date(pushDeliveredAt) : null,
          pushSkipReason: pushStatus === 'Skipped' ? pushSkipReason ?? null : null,
        }
      }),
      totalCount: total,
      page: pagination.page,
      pageSize: pagination.pageSize,
    })
  }

  async getUnreadCountAsync(userId: number): Promise<number> {
    await this.requireActiveUserAsync(userId)
    const [{ value } = { value: 0 }] = await this.db
      .select({ value: count() })
      .from(inAppNotifications)
      .leftJoin(inAppNotificationReadReceipts, eq(inAppNotificationReadReceipts.inAppNotificationId, inAppNotifications.id))
      .leftJoin(inAppNotificationResolutionReceipts,
        eq(inAppNotificationResolutionReceipts.inAppNotificationId, inAppNotifications.id))
      .where(and(
        eq(inAppNotifications.recipientUserId, userId),
        isNull(inAppNotificationReadReceipts.id),
        isNull(inAppNotificationResolutionReceipts.id)))
    return value
  }

  async markReadAsync(notificationId: number, userId: number): Promise<boolean> {
    if (notificationId <= 0) throw new ArgumentError('Notification ID must be positive.', 'notificationId')
    await this.requireActiveUserAsync(userId)
    const [existing] = await this.db
      .select({ id: inAppNotifications.id })
      .from(inAppNotifications)
      .leftJoin(inAppNotificationResolutionReceipts,
        eq(inAppNotificationResolutionReceipts.inAppNotificationId, inAppNotifications.id))
      .where(and(
        eq(inAppNotifications.id, notificationId),
        eq(inAppNotifications.recipientUserId, userId),
        isNull(inAppNotificationResolutionReceipts.id)))
      .limit(1)
    if (!existing) return false

    const now = new Date()
    await this.db.execute(sql`
      INSERT INTO "InAppNotificationReadReceipts"
          ("InAppNotificationId", "RecipientUserId", "ReadAt")
      SELECT notification."Id", notification."RecipientUserId", ${now.toISOString()}::timestamptz
      FROM "InAppNotifications" AS notification
      WHERE notification."Id" = ${notificationId}
        AND notification."RecipientUserId" = ${userId}
      ON CONFLICT ("InAppNotificationId") DO NOTHING`)
    return true
  }

  async markAllReadAsync(userId: number): Promise<number> {
    await this.requireActiveUserAsync(userId)
    const now = new Date()
    const inserted = await this.db.execute(sql`
      INSERT INTO "InAppNotificationReadReceipts"
          ("InAppNotificationId", "RecipientUserId", "ReadAt")
      SELECT notification."Id", notification."RecipientUserId", ${now.toISOString()}::timestamptz
      FROM "InAppNotifications" AS notification
      WHERE notification."RecipientUserId" = ${userId}
        AND NOT EXISTS (
            SELECT 1
            FROM "InAppNotificationResolutionReceipts" AS resolution
            WHERE resolution."InAppNotificationId" = notification."Id")
      ON CONFLICT ("InAppNotificationId") DO NOTHING
      RETURNING "Id"`)
    return inserted.length
  }

  async recordOpenedAsync(notificationId: number, userId: number, source: NotificationOpenSource): Promise<boolean> {
    if (notificationId <= 0) throw new ArgumentError('Notification ID must be positive.', 'notificationId')
    await this.requireActiveUserAsync(userId)
    const now = new Date().toISOString()
    return await this.db.transaction(async tx => {
      const owned = await tx.execute(sql`
        SELECT 1 FROM "InAppNotifications" WHERE "Id" = ${notificationId} AND "RecipientUserId" = ${userId}`)
      if (owned.length === 0) return false
      await tx.execute(sql`
        INSERT INTO "InAppNotificationInteractions"
            ("InAppNotificationId", "RecipientUserId", "InteractionType", "Source", "OccurredAt")
        VALUES (${notificationId}, ${userId}, 'Opened', ${source}, ${now}::timestamptz)
        ON CONFLICT ("InAppNotificationId", "InteractionType") DO NOTHING`)
      await tx.execute(sql`
        INSERT INTO "InAppNotificationReadReceipts" ("InAppNotificationId", "RecipientUserId", "ReadAt")
        VALUES (${notificationId}, ${userId}, ${now}::timestamptz)
        ON CONFLICT ("InAppNotificationId") DO NOTHING`)
      return true
    })
  }

  /**
   * The scheduled sweep. It used to add overdue reminders only; it now runs the whole notification pass, which
   * still creates the same overdue reminders (same keys) and also new-work notices, outcome notices and pushes.
   */
  async generateOverdueAsync(): Promise<number> {
    const summary = await this.dispatcher().runAsync('scheduled')
    return summary.tasks.created + summary.events.created
  }

  private async requireActiveUserAsync(userId: number): Promise<void> {
    if (userId <= 0) throw new UnauthorizedAccessError('The active account could not be verified.')
    const [user] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isActive, true)))
      .limit(1)
    if (!user) throw new UnauthorizedAccessError('The active account could not be verified.')
  }
}
