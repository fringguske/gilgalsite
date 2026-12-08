import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import type { MyTaskResponseDto } from '@/ConstructionMS.Application/DTOs/Tasks/TaskDtos'
import type { IMyTasksService } from '@/ConstructionMS.Application/Services/Tasks/IMyTasksService'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import {
  categoryForTask,
  exactDestination,
  priorityForTask,
  pushTextForTask,
  type NotificationPriority,
} from '@/ConstructionMS.Application/Notifications/NotificationRules'
import type { AppDbContext } from '../../Data/AppDbContext'
import {
  inAppNotificationResolutionReceipts,
  inAppNotifications,
  roles,
  userProjectAssignments,
  users,
} from '../../Data/schema'
import { ticks } from '../Tasks/MyTasksService'
import type { NewNotification, NotificationWriter, PushPlan } from './NotificationWriter'

const logger = createLogger('TaskNotificationReconciler')
const HourMs = 3600_000

/** Roles that see every project; anyone else needs an assignment to the task's project to get an escalation. */
const AllProjectRoles = new Set(['CEO', 'Administrator', 'Auditor'])
/** Pages the CEO cannot open; an escalation about them links to the CEO overview instead. */
const CeoHiddenPaths = new Set(['/access', '/delivery-checks'])

interface ActiveUser { id: number; role: string }

export interface TaskReconcileResult {
  usersChecked: number
  usersFailed: number
  created: number
  resolved: number
  /** The last person checked when the time ran out, or 0 after everyone was checked. The next run starts after them. */
  nextCursor: number
}

/** People checked at the same time. Kept below the database pool size (5). */
const Concurrency = 3

interface PendingNotice { item: NewNotification; pushable: boolean; priority: NotificationPriority }

/**
 * Keeps the bell in step with "My work". The task list already decides who must act (role, project
 * assignment, ownership and workflow stage), so a task that appears for someone is new work for exactly
 * that person, and a task that disappears is done. Nothing here changes a workflow or grants access.
 *
 * - new task: one "Task" notice, pushed if the task started after push notices were switched on;
 * - past due: the existing overdue reminder (same key as before), with optional repeats;
 * - long past due: an optional escalation to the CEO (off unless NOTIFY_ESCALATION_AFTER_HOURS is set);
 * - task gone: every open notice for it is marked done, so no reminder follows a finished task.
 */
export class TaskNotificationReconciler {
  constructor(
    private readonly db: AppDbContext,
    private readonly myTasks: IMyTasksService,
    private readonly writer: NotificationWriter,
    private readonly options: PushNotificationOptions,
  ) {}

  async reconcileAllAsync(baselineAt: Date, deadline: number, startAfterUserId = 0, now = new Date()): Promise<TaskReconcileResult> {
    const activeUsers: ActiveUser[] = (await this.db
      .select({ id: users.id, role: roles.roleName })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(eq(users.isActive, true))
      .orderBy(asc(users.id)))

    // Start after the person the last run stopped at, so a run that runs out of time never leaves the same
    // people out every time.
    const ordered = [
      ...activeUsers.filter(user => user.id > startAfterUserId),
      ...activeUsers.filter(user => user.id <= startAfterUserId),
    ]
    const result: TaskReconcileResult = { usersChecked: 0, usersFailed: 0, created: 0, resolved: 0, nextCursor: 0 }
    const tasksByUser = new Map<number, MyTaskResponseDto[]>()
    let index = 0
    let lastChecked = 0
    while (index < ordered.length && Date.now() < deadline) {
      const batch = ordered.slice(index, index + Concurrency)
      index += batch.length
      await Promise.all(batch.map(async user => {
        try {
          const tasks = (await this.myTasks.getMyTasksAsync(user.id, null, null, false)).items
          tasksByUser.set(user.id, tasks)
          const counts = await this.reconcileUserAsync(user, tasks, baselineAt, now)
          result.created += counts.created
          result.resolved += counts.resolved
          result.usersChecked += 1
        } catch (error) {
          // One person's failure must not stop everyone else's notices.
          result.usersFailed += 1
          logger.warning('Task notices could not be updated for one user.', { userId: user.id }, error)
        }
      }))
      lastChecked = batch[batch.length - 1]!.id
    }
    result.nextCursor = index >= ordered.length ? 0 : lastChecked
    if (index < ordered.length) {
      logger.warning('Ran out of time before every user was checked; the next run continues from here.', {
        checked: index, total: ordered.length,
      })
    }

    if (this.options.escalationAfterHours > 0) {
      try {
        const counts = await this.escalateAsync(activeUsers, tasksByUser, baselineAt, now)
        result.created += counts.created
        result.resolved += counts.resolved
      } catch (error) {
        logger.warning('Escalations could not be updated.', {}, error)
      }
    }
    return result
  }

  private async reconcileUserAsync(user: ActiveUser, tasks: MyTaskResponseDto[], baselineAt: Date, now: Date) {
    const open = await this.openNoticesAsync(user.id)
    // A task that is already announced and still open is not announced again, even if its record was touched.
    const announced = new Set(open.filter(notice => notice.kind === 'Task').map(notice => notice.taskKey))
    const pending: PendingNotice[] = []
    for (const task of tasks) {
      const message = task.projectName === null || task.projectName.trim() === '' ? task.detail : `${task.projectName}: ${task.detail}`
      const category = categoryForTask(task.taskType, task.title)

      if (task.openedAt.getTime() >= baselineAt.getTime() && !announced.has(task.taskKey)) {
        const priority = priorityForTask('Task', task)
        const text = pushTextForTask('Task', task)
        pending.push({
          priority,
          pushable: true,
          item: {
            idempotencyKey: `task:${user.id}:${task.taskKey}:${ticks(task.openedAt)}`,
            recipientUserId: user.id,
            projectId: task.projectId,
            taskKey: task.taskKey,
            taskType: task.taskType,
            title: task.title,
            message,
            targetPath: task.targetPath,
            taskOpenedAt: task.openedAt,
            taskDueAt: task.dueAt,
            kind: 'Task',
            priority,
            category,
            recipientReason: 'TaskAssignee',
            pushTitle: text.title,
            pushBody: text.body,
          },
        })
      }

      if (task.isOverdue) {
        const overdueKey = `overdue:${user.id}:${task.taskKey}:${ticks(task.openedAt)}:${ticks(task.dueAt)}`
        const repeat = this.reminderNumber(task.dueAt, now)
        const priority = priorityForTask('Overdue', task)
        const text = pushTextForTask('Overdue', task)
        pending.push({
          priority,
          // Work that was already late before push notices started stays in the bell only.
          pushable: task.dueAt.getTime() >= baselineAt.getTime(),
          item: {
            idempotencyKey: repeat === 0 ? overdueKey : `${overdueKey}:r${repeat}`,
            recipientUserId: user.id,
            projectId: task.projectId,
            taskKey: task.taskKey,
            taskType: task.taskType,
            title: task.title,
            message,
            targetPath: task.targetPath,
            taskOpenedAt: task.openedAt,
            taskDueAt: task.dueAt,
            kind: 'Overdue',
            priority,
            category,
            recipientReason: 'TaskAssignee',
            pushTitle: text.title,
            pushBody: text.body,
          },
        })
      }
    }

    // The most important notices get the push budget; the rest are still in the bell.
    const rank: Record<NotificationPriority, number> = { Urgent: 0, ActionRequired: 1, Informational: 2 }
    pending.sort((a, b) => rank[a.priority] - rank[b.priority])
    let pushesLeft = this.options.maxPushesPerUserPerRun
    let created = 0
    for (const notice of pending) {
      const plan: PushPlan = !notice.pushable ? 'none' : pushesLeft > 0 ? 'send' : 'batched'
      const saved = await this.writer.createAsync(notice.item, plan)
      if (saved) {
        created += 1
        if (plan === 'send' && saved.queuedDeliveries > 0) pushesLeft -= 1
      }
    }

    const resolved = await this.resolveFinishedAsync(open, tasks, now)
    return { created, resolved }
  }

  /** 0 for the first overdue reminder, then 1, 2... when repeat reminders are configured. */
  private reminderNumber(dueAt: Date, now: Date): number {
    if (this.options.reminderRepeatHours <= 0) return 0
    const elapsed = now.getTime() - dueAt.getTime()
    const step = Math.floor(elapsed / (this.options.reminderRepeatHours * HourMs))
    return Math.max(0, Math.min(step, this.options.maxReminders - 1))
  }

  private async openNoticesAsync(userId: number) {
    return await this.db
      .select({
        id: inAppNotifications.id,
        kind: inAppNotifications.kind,
        taskKey: inAppNotifications.taskKey,
        taskDueAt: inAppNotifications.taskDueAt,
      })
      .from(inAppNotifications)
      .leftJoin(inAppNotificationResolutionReceipts,
        eq(inAppNotificationResolutionReceipts.inAppNotificationId, inAppNotifications.id))
      .where(and(
        eq(inAppNotifications.recipientUserId, userId),
        inArray(inAppNotifications.kind, ['Task', 'Overdue']),
        isNull(inAppNotificationResolutionReceipts.id)))
  }

  /**
   * A notice is done when its task is no longer in the person's list (finished, rejected, cancelled or moved to
   * someone else). An overdue reminder also ends when the task is no longer late for that due time.
   */
  private async resolveFinishedAsync(
    open: { id: number; kind: string; taskKey: string; taskDueAt: Date }[],
    tasks: MyTaskResponseDto[],
    now: Date,
  ): Promise<number> {
    const current = new Map<string, MyTaskResponseDto>()
    for (const task of tasks) current.set(task.taskKey, task)

    const completed: number[] = []
    const noLongerOverdue: number[] = []
    for (const notice of open) {
      const task = current.get(notice.taskKey)
      if (!task) { completed.push(notice.id); continue }
      if (notice.kind === 'Overdue'
        && (ticks(task.dueAt) !== ticks(notice.taskDueAt) || task.dueAt.getTime() >= now.getTime())) {
        noLongerOverdue.push(notice.id)
      }
    }
    return await this.writer.resolveAsync(completed, 'TaskCompleted')
      + await this.writer.resolveAsync(noLongerOverdue, 'TaskNoLongerOverdue')
  }

  /**
   * Work still not done `escalationAfterHours` after its due time goes to the escalation role (CEO by default),
   * but never to the person who owns the task, and only for projects the senior officer can see.
   */
  private async escalateAsync(
    activeUsers: ActiveUser[],
    tasksByUser: Map<number, MyTaskResponseDto[]>,
    baselineAt: Date,
    now: Date,
  ): Promise<{ created: number; resolved: number }> {
    const seniors = activeUsers.filter(user => user.role === this.options.escalationRole)
    if (seniors.length === 0) return { created: 0, resolved: 0 }
    const assignments = AllProjectRoles.has(this.options.escalationRole)
      ? []
      : await this.db
        .select({ userId: userProjectAssignments.userId, projectId: userProjectAssignments.projectId })
        .from(userProjectAssignments)
        .where(and(eq(userProjectAssignments.isActive, true), inArray(userProjectAssignments.userId, seniors.map(user => user.id))))
    const canSee = (seniorId: number, projectId: number | null) => AllProjectRoles.has(this.options.escalationRole)
      || (projectId !== null && assignments.some(item => item.userId === seniorId && item.projectId === projectId))

    const thresholdMs = this.options.escalationAfterHours * HourMs
    const liveKeys = new Set<string>()
    let created = 0
    for (const [assigneeId, tasks] of tasksByUser) {
      const assignee = activeUsers.find(user => user.id === assigneeId)
      if (!assignee || assignee.role === this.options.escalationRole) continue
      for (const task of tasks) {
        if (!task.isOverdue || now.getTime() - task.dueAt.getTime() < thresholdMs) continue
        if (task.dueAt.getTime() < baselineAt.getTime()) continue
        for (const senior of seniors) {
          if (senior.id === assigneeId || !canSee(senior.id, task.projectId)) continue
          const key = `escalation:${senior.id}:${assigneeId}:${task.taskKey}:${ticks(task.openedAt)}`
          liveKeys.add(key)
          const destination = exactDestination(task.targetPath, task.taskType, senior.role)
          const pathname = destination.split('?')[0] ?? destination
          const text = pushTextForTask('Escalation', { ...task, requiredRole: assignee.role })
          const saved = await this.writer.createAsync({
            idempotencyKey: key,
            recipientUserId: senior.id,
            projectId: task.projectId,
            taskKey: task.taskKey,
            taskType: task.taskType,
            title: `${assignee.role} task overdue: ${task.title}`,
            message: task.projectName ? `${task.projectName}: due ${task.dueAt.toISOString().slice(0, 10)}, still not done.` : `Due ${task.dueAt.toISOString().slice(0, 10)}, still not done.`,
            targetPath: senior.role === 'CEO' && CeoHiddenPaths.has(pathname) ? '/' : destination,
            taskOpenedAt: task.openedAt,
            taskDueAt: task.dueAt,
            kind: 'Escalation',
            priority: 'Urgent',
            category: categoryForTask(task.taskType, task.title),
            recipientReason: 'Escalation',
            pushTitle: text.title,
            pushBody: text.body,
          }, 'send')
          if (saved) created += 1
        }
      }
    }

    // An escalation ends when the owner's task is done (or the owner was checked and no longer has it).
    const open = await this.db
      .select({ id: inAppNotifications.id, key: inAppNotifications.idempotencyKey })
      .from(inAppNotifications)
      .leftJoin(inAppNotificationResolutionReceipts,
        eq(inAppNotificationResolutionReceipts.inAppNotificationId, inAppNotifications.id))
      .where(and(eq(inAppNotifications.kind, 'Escalation'), isNull(inAppNotificationResolutionReceipts.id)))
    const finished = open.filter(item => {
      if (liveKeys.has(item.key)) return false
      const assigneeId = Number(item.key.split(':')[2])
      // Only close it when the owner's list was actually read in this run.
      return tasksByUser.has(assigneeId) || !activeUsers.some(user => user.id === assigneeId)
    }).map(item => item.id)
    const resolved = await this.writer.resolveAsync(finished, 'TaskCompleted')
    return { created, resolved }
  }
}
