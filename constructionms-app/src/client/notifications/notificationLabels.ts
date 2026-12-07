import type { AppNotification } from '../api/types'
import {
  NotificationCategoryLabels,
  NotificationPriorityLabels,
  exactDestination,
  isNotificationCategory,
  type NotificationPriority,
} from '@/ConstructionMS.Application/Notifications/NotificationRules'

export function formatNoticeTime(value: string): string {
  return new Intl.DateTimeFormat('en-KE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value))
}

export function priorityLabel(item: Pick<AppNotification, 'priority'>): string {
  const priority = (['Informational', 'ActionRequired', 'Urgent'] as const).find(value => value === item.priority) ?? 'Informational'
  return NotificationPriorityLabels[priority as NotificationPriority]
}

export function categoryLabel(category: string): string {
  return isNotificationCategory(category) ? NotificationCategoryLabels[category] : category
}

/** The exact page the person acts from, for their current role. */
export function noticeDestination(item: Pick<AppNotification, 'targetPath' | 'taskType'>, role: string): string {
  return exactDestination(item.targetPath, item.taskType, role)
}
