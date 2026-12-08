export interface MyTasksResponseDto {
  generatedAt: Date
  actualRole: string
  totalCount: number
  overdueCount: number
  items: MyTaskResponseDto[]
}

export interface MyTaskResponseDto {
  taskKey: string
  taskType: string
  title: string
  detail: string
  requiredRole: string
  projectId: number | null
  projectName: string | null
  sourceEntityType: string
  sourceEntityId: number
  targetPath: string
  openedAt: Date
  dueAt: Date
  isOverdue: boolean
  isException: boolean
  /** Defaults to "Normal". */
  priority: string
}

export interface InAppNotificationResponseDto {
  id: number
  taskKey: string
  taskType: string
  title: string
  message: string
  projectId: number | null
  projectName: string | null
  targetPath: string
  taskDueAt: Date
  createdAt: Date
  isRead: boolean
  readAt: Date | null
  /** Task, Overdue, Escalation, Event or Test. */
  kind: string
  /** Informational, ActionRequired or Urgent. */
  priority: string
  category: string
  /** The task behind it is finished, so it needs nothing more. */
  isResolved: boolean
  resolvedAt: Date | null
  /** Open work for this person (a task, reminder or escalation that is not done yet). */
  isActionRequired: boolean
  openedAt: Date | null
  /**
   * What happened to the phone notification: Sending, Sent (push service took it), Delivered (the device
   * confirmed), Unconfirmed, Failed, Skipped, or null when the person has no device with notifications on.
   */
  pushStatus: string | null
  pushDeliveredAt: Date | null
  pushSkipReason: string | null
}

export interface NotificationCountResponseDto {
  unreadCount: number
}

export interface NotificationReadResultDto {
  markedReadCount: number
}
