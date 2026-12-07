import type { PaginatedResult } from '../../Common/PaginatedResult'
import type { InAppNotificationResponseDto } from '../../DTOs/Tasks/TaskDtos'

export interface NotificationListFilter {
  unreadOnly: boolean
  /** Include notices whose task is already done (the history view). */
  includeResolved: boolean
  /** Only open work: tasks, reminders and escalations that are not done. */
  actionOnly: boolean
}

export type NotificationOpenSource = 'Push' | 'Bell' | 'Page'

export interface IInAppNotificationService {
  getAsync(userId: number, page: number, pageSize: number, filter: NotificationListFilter): Promise<PaginatedResult<InAppNotificationResponseDto>>
  getUnreadCountAsync(userId: number): Promise<number>
  markReadAsync(notificationId: number, userId: number): Promise<boolean>
  markAllReadAsync(userId: number): Promise<number>
  /** Records that the person opened the notice (from a phone notification, the bell or the page) and marks it read. */
  recordOpenedAsync(notificationId: number, userId: number, source: NotificationOpenSource): Promise<boolean>
  /** Runs the full notification pass (new work, overdue reminders, outcomes, pushes) and returns how many notices were created. */
  generateOverdueAsync(): Promise<number>
}
