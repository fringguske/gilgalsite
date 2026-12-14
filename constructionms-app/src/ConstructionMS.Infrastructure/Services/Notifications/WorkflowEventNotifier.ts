import { and, eq, isNull, sql } from 'drizzle-orm'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import type { NotificationCategory, NotificationPriority } from '@/ConstructionMS.Application/Notifications/NotificationRules'
import type { AppDbContext } from '../../Data/AppDbContext'
import { roles, userProjectAssignments, users } from '../../Data/schema'
import type { NotificationWriter, RecipientReason } from './NotificationWriter'

const logger = createLogger('WorkflowEventNotifier')
const LookbackMs = 3 * 24 * 3600_000
const BatchSize = 200
const AllProjectRoles = new Set(['CEO', 'Administrator', 'Auditor'])

/**
 * The event tables below are written inside the same transaction as the business action, so they act as
 * the outbox: if the action committed, its event row exists; if it rolled back, there is nothing to send.
 * Each event is handled once (NotificationEventReceipts), in its own transaction with its notices.
 */
export type EventSource =
  | 'RequisitionApprovalEvents'
  | 'ControlEvents'
  | 'PurchaseOrderEvents'
  | 'SecurityAuditEvents'
  | 'ProjectAssigned'
  | 'ProjectUnassigned'

/** A business event that tells someone the outcome of something they started or handled. */
export interface WorkflowEvent {
  source: EventSource
  sourceId: number
  eventType: string
  recipientUserId: number | null
  actorUserId: number | null
  projectId: number | null
  projectName: string | null
  reference: string | null
  occurredAt: Date
  variant: string | null
  /** Role of the person who acted, where the source records it. */
  actorRole: string | null
}

export interface EventNotice {
  title: string
  message: string
  pushTitle: string
  pushBody: string
  targetPath: string
  category: NotificationCategory
  priority: NotificationPriority
  reason: RecipientReason
  /** Security confirmations go to the person even when they made the change themselves. */
  notifySelf: boolean
  /** False when the notice is about losing access to the project. */
  requiresProjectAccess: boolean
}

function prefix(projectName: string | null, sentence: string): string {
  return projectName ? `${projectName}: ${sentence}` : sentence
}

/**
 * The event-to-recipient table for outcome notices. Work that someone must now do is not here: it comes from
 * the task list (TaskNotificationReconciler), so the next approver is whoever the workflow already names.
 */
export function noticeForEvent(event: WorkflowEvent): EventNotice | null {
  const ref = event.reference ?? 'Your request'
  const project = event.projectName
  const outcome = (title: string, message: string, pushBody: string, targetPath: string, category: NotificationCategory, reason: RecipientReason): EventNotice => ({
    title, message: prefix(project, message), pushTitle: title, pushBody: prefix(project, pushBody), targetPath, category,
    priority: 'Informational', reason, notifySelf: false, requiresProjectAccess: true,
  })
  const security = (title: string, message: string, reason: RecipientReason): EventNotice => ({
    title, message, pushTitle: title, pushBody: message, targetPath: '/', category: 'Account',
    priority: 'Informational', reason, notifySelf: reason === 'SecurityConfirmation', requiresProjectAccess: false,
  })

  switch (`${event.source}:${event.eventType}`) {
    case 'RequisitionApprovalEvents:Approved':
      return outcome('Material request approved', `${ref} was approved.`, 'Your material request was approved.', '/requisitions', 'Requisitions', 'Requester')
    case 'RequisitionApprovalEvents:Rejected':
      return outcome('Material request not approved', `${ref} was not approved. Open it to see the reason.`, 'Your material request was not approved.', '/requisitions', 'Requisitions', 'Requester')
    case 'ControlEvents:PettyCashApproved':
      return outcome('Petty cash approved', `${ref} was approved.`, 'Your petty cash request was approved.', '/petty-cash', 'Finance', 'Requester')
    case 'ControlEvents:PettyCashRejected':
      return outcome('Petty cash not approved', `${ref} was not approved. Open it to see the reason.`, 'Your petty cash request was not approved.', '/petty-cash', 'Finance', 'Requester')
    case 'ControlEvents:PettyCashReconciled':
      return outcome('Petty cash receipts accepted', `${ref} was accepted.`, 'Your petty cash receipts were accepted.', '/petty-cash', 'Finance', 'Submitter')
    case 'ControlEvents:StockCountApproved':
      return outcome('Stock count approved', `${ref} was approved.`, 'Your stock count was approved.', '/inventory', 'Store', 'Submitter')
    case 'ControlEvents:StockCountRejected':
      return outcome('Stock count not approved', `${ref} was not approved. Open it to see the reason.`, 'Your stock count was not approved.', '/inventory', 'Store', 'Submitter')
    case 'ControlEvents:OpeningStockRejected':
      return outcome('Opening stock sent back', `${ref} was sent back at verification.`, 'Your opening stock was sent back.', '/opening-positions', 'Store', 'Submitter')
    case 'ControlEvents:OpeningPositionApproved':
      return event.variant === 'Cash'
        ? outcome('Opening cash approved', `${ref} was approved.`, 'Your opening cash position was approved.', '/opening-positions', 'Finance', 'Submitter')
        : outcome('Opening stock approved', `${ref} was approved.`, 'Your opening stock was approved.', '/opening-positions', 'Store', 'Submitter')
    case 'ControlEvents:OpeningPositionRejected':
      return event.variant === 'Cash'
        ? outcome('Opening cash not approved', `${ref} was not approved. Open it to see the reason.`, 'Your opening cash position was not approved.', '/opening-positions', 'Finance', 'Submitter')
        : outcome('Opening stock not approved', `${ref} was not approved. Open it to see the reason.`, 'Your opening stock was not approved.', '/opening-positions', 'Store', 'Submitter')
    case 'ControlEvents:CashTopUpApproved':
      return outcome('Top-up approved', `${ref} was approved and is now in the cash account.`, 'Your top-up from the budget was approved.', '/finance?section=summary', 'Finance', 'Submitter')
    case 'ControlEvents:CashTopUpRejected':
      return outcome('Top-up not approved', `${ref} was not approved. Open it to see the reason.`, 'Your top-up from the budget was not approved.', '/finance?section=summary', 'Finance', 'Submitter')
    case 'ControlEvents:CeoExceptionRejected':
      return outcome('Supplier invoice not approved', `Invoice ${ref} was not approved for payment.`, 'A supplier invoice you recorded was not approved.', '/finance', 'Finance', 'Submitter')
    case 'PurchaseOrderEvents:Rejected':
      return outcome('Purchase order not approved', `${ref} was not approved. Open it to see the reason.`, 'Your purchase order was not approved.', '/purchase-orders', 'Purchasing', 'Submitter')
    case 'SecurityAuditEvents:PasswordChanged':
      return security('Password changed', 'Your password was changed. If this was not you, tell an Administrator now.', 'SecurityConfirmation')
    case 'SecurityAuditEvents:PasswordReset':
      return security('Password reset', 'Your password was reset with an emailed code. If this was not you, tell an Administrator now.', 'SecurityConfirmation')
    case 'SecurityAuditEvents:AdministratorPasswordReset':
      return security('Password reset by an Administrator', 'An Administrator reset your password.', 'AffectedUser')
    case 'SecurityAuditEvents:UsernameChanged':
      return security('Username changed', 'Your sign-in username was changed. If this was not you, tell an Administrator now.', 'SecurityConfirmation')
    case 'SecurityAuditEvents:UserRoleChanged':
      return security('Your role changed', 'An Administrator changed your role. Your work list now follows the new role.', 'AffectedUser')
    case 'ProjectAssigned:ProjectAssigned':
      return {
        title: 'Added to a project', message: `You were added to ${project ?? 'a project'}.`, pushTitle: 'Added to a project',
        pushBody: `You were added to ${project ?? 'a project'}.`, targetPath: '/', category: 'Account', priority: 'Informational',
        reason: 'AffectedUser', notifySelf: false, requiresProjectAccess: true,
      }
    case 'ProjectUnassigned:ProjectUnassigned':
      return {
        title: 'Removed from a project', message: `You no longer have access to ${project ?? 'a project'}.`, pushTitle: 'Removed from a project',
        pushBody: `You no longer have access to ${project ?? 'a project'}.`, targetPath: '/', category: 'Account', priority: 'Informational',
        reason: 'AffectedUser', notifySelf: false, requiresProjectAccess: false,
      }
    default:
      return null
  }
}

/** The role that oversees Finance's decisions and every money movement. */
export const OversightRole = 'CEO'

/**
 * What the CEO hears about, as oversight: every new material request, what the Finance Officer approved or
 * rejected, every payment or petty cash handed out, every fuel receipt, and every budget the Administrator sets. Nothing here asks the CEO to act; decisions that are
 * the CEO's own (purchase orders, supplier payments) come from the task list as before.
 */
export function oversightNoticeForEvent(event: WorkflowEvent): EventNotice | null {
  const ref = event.reference ?? 'A request'
  const project = event.projectName
  // Records name the role that acted: the Finance Officer, or the Administrator (also when working as the CEO).
  const byFinance = event.actorRole === 'Finance Officer'
  const byAdministrator = event.actorRole === 'Administrator'
  const note = (title: string, message: string, pushBody: string, targetPath: string, category: NotificationCategory): EventNotice => ({
    title, message: prefix(project, message), pushTitle: title, pushBody: prefix(project, pushBody), targetPath, category,
    priority: 'Informational', reason: 'Oversight', notifySelf: false, requiresProjectAccess: true,
  })

  switch (`${event.source}:${event.eventType}`) {
    case 'RequisitionApprovalEvents:Submitted':
      return note('New material request', `${ref} was raised.`, 'A new material request was raised.', '/requisitions', 'Requisitions')
    case 'RequisitionApprovalEvents:Approved':
      return byFinance ? note('Material request approved by Finance', `${ref} was approved by the Finance Officer.`, 'The Finance Officer approved a material request.', '/requisitions?view=moving', 'Requisitions') : null
    case 'RequisitionApprovalEvents:Rejected':
      return byFinance ? note('Material request rejected by Finance', `${ref} was rejected by the Finance Officer.`, 'The Finance Officer rejected a material request.', '/requisitions?view=finished', 'Requisitions') : null
    case 'ControlEvents:PettyCashApproved':
      return byFinance ? note('Petty cash approved by Finance', `${ref} was approved by the Finance Officer.`, 'The Finance Officer approved petty cash.', '/petty-cash', 'Finance') : null
    case 'ControlEvents:PettyCashRejected':
      return byFinance ? note('Petty cash rejected by Finance', `${ref} was rejected by the Finance Officer.`, 'The Finance Officer rejected a petty cash request.', '/petty-cash', 'Finance') : null
    case 'ControlEvents:PettyCashDisbursed':
      return note('Petty cash given out', `${ref}: petty cash was handed over.`, 'Petty cash was given out.', '/petty-cash', 'Finance')
    case 'ControlEvents:PettyCashReconciled':
      return byFinance ? note('Petty cash receipts accepted by Finance', `${ref} was accepted by the Finance Officer.`, 'The Finance Officer accepted petty cash receipts.', '/petty-cash', 'Finance') : null
    case 'ControlEvents:PaymentExecuted':
      return note('Supplier paid', `${ref} was paid.`, 'A supplier payment was made.', '/finance?section=executed', 'Finance')
    case 'ControlEvents:FuelReceiptRecorded':
      return note('Fuel bought', `${event.variant ?? ref}.`, `${event.variant ?? 'Fuel was bought'}.`, '/fuel', 'Finance')
    case 'ControlEvents:RequisitionRepeated':
      return note('Repeated material request', `${ref} asks for ${event.variant ?? 'the same thing as an earlier request'}, which is still in progress.`,
        'A material request repeats one that is still in progress.', '/requisitions?view=moving', 'Requisitions')
    case 'ControlEvents:BudgetRevised':
      return byAdministrator ? note('Budget changed by the Administrator', `The Administrator set the budget to ${event.variant ?? 'a new amount'}.`,
        'The Administrator changed a project budget.', event.projectId === null ? '/projects' : `/projects?projectId=${event.projectId}&section=budget`, 'Finance') : null
    case 'ControlEvents:CashTopUpReleased':
      return note('Money released from the budget', `${ref}: the Finance Officer moved money from the budget into a cash account.`, 'Money was released from the budget into a cash account.', '/finance?section=summary', 'Finance')
    default:
      return null
  }
}

type EventRow = {
  SourceId: string | number
  EventType: string
  RecipientUserId: number | null
  ActorUserId: number | null
  ProjectId: number | null
  ProjectName: string | null
  Reference: string | null
  OccurredAt: string | Date
  Variant: string | null
  ActorRole: string | null
}

interface Oversight {
  /** Only events from when oversight notices were switched on are sent, so old ones do not flood the CEO. */
  since: Date
  recipients: number[]
}

/**
 * The Finance Officers of the building hear about a request that repeats one still in progress, so they can check
 * before approving the same thing twice. It is not blocked.
 */
export function approverNoticeForEvent(event: WorkflowEvent): EventNotice | null {
  if (`${event.source}:${event.eventType}` !== 'ControlEvents:RequisitionRepeated') return null
  const ref = event.reference ?? 'A material request'
  const project = event.projectName
  const message = `${ref} asks for ${event.variant ?? 'the same thing as an earlier request'}, which is still in progress. Check before approving it.`
  return {
    title: 'Repeated material request', message: project ? `${project}: ${message}` : message,
    pushTitle: 'Repeated material request', pushBody: project ? `${project}: ${ref} repeats a request still in progress.` : `${ref} repeats a request still in progress.`,
    targetPath: '/requisitions', category: 'Requisitions', priority: 'ActionRequired', reason: 'AffectedUser',
    notifySelf: false, requiresProjectAccess: true,
  }
}

export class WorkflowEventNotifier {
  constructor(
    private readonly db: AppDbContext,
    private readonly writer: NotificationWriter,
  ) {}

  async processAsync(baselineAt: Date, deadline: number, now = new Date()): Promise<{ events: number; created: number }> {
    const floor = new Date(Math.max(baselineAt.getTime(), now.getTime() - LookbackMs))
    const oversight = await this.loadOversightAsync(now)
    let events = 0
    let created = 0
    for (const source of ['RequisitionApprovalEvents', 'ControlEvents', 'PurchaseOrderEvents', 'SecurityAuditEvents', 'ProjectAssigned', 'ProjectUnassigned'] as const) {
      if (Date.now() > deadline) break
      let pending: WorkflowEvent[]
      try {
        pending = await this.readAsync(source, floor)
      } catch (error) {
        logger.warning('Workflow events could not be read.', { source }, error)
        continue
      }
      for (const event of pending) {
        if (Date.now() > deadline) break
        try {
          created += await this.handleAsync(event, oversight)
          events += 1
        } catch (error) {
          // Left unprocessed, so the next run tries again. The business action itself is untouched.
          logger.warning('A workflow event could not be turned into a notification.', { source, sourceId: event.sourceId }, error)
        }
      }
    }
    return { events, created }
  }

  private async handleAsync(event: WorkflowEvent, oversight: Oversight): Promise<number> {
    const deliveries: { notice: EventNotice; recipientId: number }[] = []
    const notice = noticeForEvent(event)
    const personId = notice ? await this.eligibleRecipientAsync(event, notice) : null
    if (notice && personId !== null) deliveries.push({ notice, recipientId: personId })
    const forApprovers = approverNoticeForEvent(event)
    if (forApprovers && event.projectId !== null) {
      for (const recipientId of await this.financeOfficersAsync(event.projectId)) {
        if (recipientId === event.actorUserId || recipientId === personId) continue
        deliveries.push({ notice: forApprovers, recipientId })
      }
    }
    const overseen = event.occurredAt.getTime() >= oversight.since.getTime() ? oversightNoticeForEvent(event) : null
    if (overseen) {
      for (const recipientId of oversight.recipients) {
        if (recipientId === event.actorUserId || recipientId === personId) continue
        deliveries.push({ notice: overseen, recipientId })
      }
    }

    return await this.db.transaction(async tx => {
      const receipt = await tx.execute(sql`
        INSERT INTO "NotificationEventReceipts" ("Source", "SourceId", "EventType", "RecipientCount", "ProcessedAt")
        VALUES (${event.source}, ${event.sourceId}, ${event.eventType.slice(0, 60)}, ${deliveries.length}, now())
        ON CONFLICT ("Source", "SourceId") DO NOTHING
        RETURNING "Id"`)
      if (receipt.length === 0) return 0
      let created = 0
      for (const { notice: item, recipientId } of deliveries) {
        const saved = await this.writer.createAsync({
          idempotencyKey: `event:${event.source}:${event.sourceId}:${recipientId}`,
          recipientUserId: recipientId,
          projectId: item.requiresProjectAccess ? event.projectId : null,
          taskKey: `event:${event.source}:${event.sourceId}`,
          taskType: event.eventType.slice(0, 60),
          title: item.title,
          message: item.message,
          targetPath: item.targetPath,
          taskOpenedAt: event.occurredAt,
          taskDueAt: event.occurredAt,
          kind: 'Event',
          priority: item.priority,
          category: item.category,
          recipientReason: item.reason,
          pushTitle: item.pushTitle,
          pushBody: item.pushBody,
        }, 'send', tx)
        if (saved) created += 1
      }
      return created
    })
  }

  /** Active Finance Officers assigned to the building. */
  private async financeOfficersAsync(projectId: number): Promise<number[]> {
    const rows = await this.db
      .selectDistinct({ id: users.id })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .innerJoin(userProjectAssignments, eq(userProjectAssignments.userId, users.id))
      .where(and(
        eq(users.isActive, true),
        eq(roles.roleName, 'Finance Officer'),
        eq(userProjectAssignments.projectId, projectId),
        eq(userProjectAssignments.isActive, true),
        isNull(userProjectAssignments.endedAt)))
    return rows.map(row => row.id)
  }

  private async loadOversightAsync(now: Date): Promise<Oversight> {
    const [state] = await this.db.execute<{ Since: string | Date | null }>(sql`
      SELECT "OversightBaselineAt" AS "Since" FROM "NotificationDispatchState" WHERE "Id" = 1`)
    const since = state?.Since ? new Date(state.Since) : now
    const recipients = (await this.db
      .select({ id: users.id })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(and(eq(users.isActive, true), eq(roles.roleName, OversightRole))))
      .map(user => user.id)
    return { since, recipients }
  }

  /** The person must be active, must not be the one who acted (unless it is a security confirmation) and must still see the project. */
  private async eligibleRecipientAsync(event: WorkflowEvent, notice: EventNotice): Promise<number | null> {
    const recipientId = event.recipientUserId
    if (recipientId === null || recipientId <= 0) return null
    if (!notice.notifySelf && event.actorUserId === recipientId) return null
    const [recipient] = await this.db
      .select({ id: users.id, role: roles.roleName })
      .from(users)
      .innerJoin(roles, eq(roles.id, users.roleId))
      .where(and(eq(users.id, recipientId), eq(users.isActive, true)))
      .limit(1)
    if (!recipient) return null
    if (!notice.requiresProjectAccess || event.projectId === null || AllProjectRoles.has(recipient.role)) return recipient.id
    const [assignment] = await this.db
      .select({ id: userProjectAssignments.id })
      .from(userProjectAssignments)
      .where(and(
        eq(userProjectAssignments.userId, recipientId),
        eq(userProjectAssignments.projectId, event.projectId),
        eq(userProjectAssignments.isActive, true)))
      .limit(1)
    return assignment ? recipient.id : null
  }

  private async readAsync(source: EventSource, floor: Date): Promise<WorkflowEvent[]> {
    const since = floor.toISOString()
    const unprocessed = (alias: string) => sql.raw(`NOT EXISTS (SELECT 1 FROM "NotificationEventReceipts" receipt WHERE receipt."Source" = '${source}' AND receipt."SourceId" = ${alias}."Id")`)
    let rows: EventRow[]
    switch (source) {
      case 'RequisitionApprovalEvents':
        rows = await this.db.execute<EventRow>(sql`
          SELECT e."Id" AS "SourceId",
                 CASE WHEN e."ToStatus" = 'AwaitingSupervisorDecision' THEN 'Submitted' ELSE e."ToStatus" END AS "EventType",
                 r."RequestedByUserId" AS "RecipientUserId",
                 e."ActorUserId", r."ProjectId", p."Name" AS "ProjectName", 'REQ-' || r."Id" AS "Reference",
                 e."OccurredAt", NULL AS "Variant", e."ActorRole"
          FROM "RequisitionApprovalEvents" e
          JOIN "Requisitions" r ON r."Id" = e."RequisitionId"
          JOIN "Projects" p ON p."Id" = r."ProjectId"
          WHERE e."OccurredAt" >= ${since}::timestamptz
            AND e."FromStatus" IS DISTINCT FROM e."ToStatus"
            AND e."ToStatus" IN ('Approved', 'Rejected', 'AwaitingSupervisorDecision')
            AND ${unprocessed('e')}
          ORDER BY e."Id" LIMIT ${BatchSize}`)
        break
      case 'ControlEvents':
        rows = await this.db.execute<EventRow>(sql`
          SELECT c."Id" AS "SourceId", c."EventType",
                 CASE c."EntityType"
                     WHEN 'PettyCashRequest' THEN request."RequestedByUserId"
                     WHEN 'PettyCashReconciliation' THEN reconciliation."SubmittedByUserId"
                     WHEN 'StockCount' THEN stock_count."CountedByUserId"
                     WHEN 'OpeningPosition' THEN batch."SubmittedByUserId"
                     WHEN 'SupplierInvoice' THEN invoice."CapturedByUserId"
                     WHEN 'CashTopUp' THEN top_up."RequestedByUserId"
                 END AS "RecipientUserId",
                 c."ActorUserId", c."ProjectId", p."Name" AS "ProjectName", c."ReferenceNumber" AS "Reference",
                 c."OccurredAt",
                 COALESCE(batch."PositionType",
                          'KES ' || to_char(fuel."Amount", 'FM999,999,999,990.00') || ' of fuel for ' || vehicle."RegistrationNumber"
                            || ' at ' || fuel."StationName",
                          'KES ' || to_char(budget."ApprovedAmount", 'FM999,999,999,990.00'),
                          rtrim(to_char(repeat_request."Quantity", 'FM999999999990.999'), '.') || ' '
                            || CASE WHEN repeat_request."QuantityUnit" = 'Trips' THEN 'trips' ELSE repeat_material."Unit" END
                            || ' of ' || repeat_material."Name" || ', like '
                            || (SELECT string_agg('REQ-' || earlier.value, ', ')
                                FROM jsonb_array_elements_text(c."DetailsJson" -> 'RepeatOf') AS earlier(value))) AS "Variant",
                 c."ActorRole"
          FROM "ControlEvents" c
          JOIN "Projects" p ON p."Id" = c."ProjectId"
          LEFT JOIN "PettyCashRequests" request ON c."EntityType" = 'PettyCashRequest' AND request."Id" = c."EntityId"
          LEFT JOIN "PettyCashReconciliations" reconciliation ON c."EntityType" = 'PettyCashReconciliation' AND reconciliation."Id" = c."EntityId"
          LEFT JOIN "StockCounts" stock_count ON c."EntityType" = 'StockCount' AND stock_count."Id" = c."EntityId"
          LEFT JOIN "OpeningPositionBatches" batch ON c."EntityType" = 'OpeningPosition' AND batch."Id" = c."EntityId"
          LEFT JOIN "SupplierInvoices" invoice ON c."EntityType" = 'SupplierInvoice' AND invoice."Id" = c."EntityId"
          LEFT JOIN "CashTopUps" top_up ON c."EntityType" = 'CashTopUp' AND top_up."Id" = c."EntityId"
          LEFT JOIN "FuelReceipts" fuel ON c."EntityType" = 'FuelReceipt' AND fuel."Id" = c."EntityId"
          LEFT JOIN "Vehicles" vehicle ON vehicle."Id" = fuel."VehicleId"
          LEFT JOIN "ProjectBudgets" budget ON c."EntityType" = 'ProjectBudget' AND budget."Id" = c."EntityId"
          LEFT JOIN "Requisitions" repeat_request ON c."EventType" = 'RequisitionRepeated' AND repeat_request."Id" = c."EntityId"
          LEFT JOIN "Materials" repeat_material ON repeat_material."Id" = repeat_request."MaterialId"
          WHERE c."OccurredAt" >= ${since}::timestamptz
            AND c."EventType" IN ('PettyCashApproved', 'PettyCashRejected', 'PettyCashReconciled', 'StockCountApproved',
                                  'StockCountRejected', 'OpeningStockRejected', 'OpeningPositionApproved',
                                  'OpeningPositionRejected', 'CeoExceptionRejected', 'PettyCashDisbursed', 'PaymentExecuted',
                                  'CashTopUpApproved', 'CashTopUpRejected', 'CashTopUpReleased', 'FuelReceiptRecorded',
                                  'BudgetRevised', 'RequisitionRepeated')
            AND ${unprocessed('c')}
          ORDER BY c."Id" LIMIT ${BatchSize}`)
        break
      case 'PurchaseOrderEvents':
        rows = await this.db.execute<EventRow>(sql`
          SELECT e."Id" AS "SourceId", e."ToStatus" AS "EventType", o."CreatedByUserId" AS "RecipientUserId",
                 e."ActorUserId", o."ProjectId", p."Name" AS "ProjectName", o."PurchaseOrderNumber" AS "Reference",
                 e."OccurredAt", NULL AS "Variant", e."ActorRole"
          FROM "PurchaseOrderEvents" e
          JOIN "PurchaseOrders" o ON o."Id" = e."PurchaseOrderId"
          JOIN "Projects" p ON p."Id" = o."ProjectId"
          WHERE e."OccurredAt" >= ${since}::timestamptz
            AND e."ToStatus" = 'Rejected'
            AND e."FromStatus" IS DISTINCT FROM 'Rejected'
            AND ${unprocessed('e')}
          ORDER BY e."Id" LIMIT ${BatchSize}`)
        break
      case 'SecurityAuditEvents':
        rows = await this.db.execute<EventRow>(sql`
          SELECT s."Id" AS "SourceId", s."EventType", s."TargetUserId" AS "RecipientUserId", s."ActorUserId",
                 NULL::integer AS "ProjectId", NULL AS "ProjectName", NULL AS "Reference", s."OccurredAt", s."Source" AS "Variant", NULL AS "ActorRole"
          FROM "SecurityAuditEvents" s
          WHERE s."OccurredAt" >= ${since}::timestamptz
            AND s."EventType" IN ('PasswordChanged', 'PasswordReset', 'AdministratorPasswordReset', 'UsernameChanged', 'UserRoleChanged')
            AND ${unprocessed('s')}
          ORDER BY s."Id" LIMIT ${BatchSize}`)
        break
      case 'ProjectAssigned':
        rows = await this.db.execute<EventRow>(sql`
          SELECT a."Id" AS "SourceId", 'ProjectAssigned' AS "EventType", a."UserId" AS "RecipientUserId",
                 a."AssignedByUserId" AS "ActorUserId", a."ProjectId", p."Name" AS "ProjectName", NULL AS "Reference",
                 a."CreatedAt" AS "OccurredAt", NULL AS "Variant", NULL AS "ActorRole"
          FROM "UserProjectAssignments" a
          JOIN "Projects" p ON p."Id" = a."ProjectId"
          WHERE a."CreatedAt" >= ${since}::timestamptz
            AND a."IsActive"
            AND ${unprocessed('a')}
          ORDER BY a."Id" LIMIT ${BatchSize}`)
        break
      case 'ProjectUnassigned':
        rows = await this.db.execute<EventRow>(sql`
          SELECT a."Id" AS "SourceId", 'ProjectUnassigned' AS "EventType", a."UserId" AS "RecipientUserId",
                 NULL::integer AS "ActorUserId", a."ProjectId", p."Name" AS "ProjectName", NULL AS "Reference",
                 a."EndedAt" AS "OccurredAt", NULL AS "Variant", NULL AS "ActorRole"
          FROM "UserProjectAssignments" a
          JOIN "Projects" p ON p."Id" = a."ProjectId"
          WHERE a."EndedAt" >= ${since}::timestamptz
            AND NOT a."IsActive"
            AND ${unprocessed('a')}
          ORDER BY a."Id" LIMIT ${BatchSize}`)
        break
    }
    return rows.map(row => ({
      source,
      sourceId: Number(row.SourceId),
      eventType: row.EventType,
      recipientUserId: row.RecipientUserId === null ? null : Number(row.RecipientUserId),
      actorUserId: row.ActorUserId === null ? null : Number(row.ActorUserId),
      projectId: row.ProjectId === null ? null : Number(row.ProjectId),
      projectName: row.ProjectName,
      reference: row.Reference,
      occurredAt: row.OccurredAt instanceof Date ? row.OccurredAt : new Date(row.OccurredAt),
      variant: row.Variant,
      actorRole: row.ActorRole ?? null,
    }))
  }
}
