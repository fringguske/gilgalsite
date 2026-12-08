import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PushNotificationOptions } from '../src/ConstructionMS.Application/Configuration/PushNotificationOptions'
import { isSafeAppPath } from '../src/ConstructionMS.Application/Notifications/NotificationRules'
import { buildPushPayload } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushDeliveryProcessor'
import { isValidPushReceipt, pushReceiptToken } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushReceiptToken'
import { noticeForEvent, oversightNoticeForEvent, type WorkflowEvent } from '../src/ConstructionMS.Infrastructure/Services/Notifications/WorkflowEventNotifier'

process.env.AUTH_SECRET ??= 'test-only-secret-0123456789abcdef0123456789'
const publicKey = `B${'A'.repeat(86)}`
const privateKey = 'A'.repeat(43)

test('missing VAPID settings turn push off without breaking anything', () => {
  const options = PushNotificationOptions.fromEnvironment({} as unknown as NodeJS.ProcessEnv)
  assert.equal(options.enabled, false)
  assert.equal(options.vapidPrivateKey, null)
  assert.match(options.disabledReason ?? '', /not set/)
})

test('malformed VAPID settings are reported without exposing them', () => {
  const bad = PushNotificationOptions.fromEnvironment({ NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'short', VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: 'mailto:a@b.co' } as unknown as NodeJS.ProcessEnv)
  assert.equal(bad.enabled, false)
  assert.ok(!(bad.disabledReason ?? '').includes(privateKey))
  const subject = PushNotificationOptions.fromEnvironment({ NEXT_PUBLIC_VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: 'someone' } as unknown as NodeJS.ProcessEnv)
  assert.equal(subject.enabled, false)
})

test('valid VAPID settings switch push on; reminder settings have safe defaults', () => {
  const options = PushNotificationOptions.fromEnvironment({ NEXT_PUBLIC_VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, VAPID_SUBJECT: 'mailto:ops@gilgalsite.example' } as unknown as NodeJS.ProcessEnv)
  assert.equal(options.enabled, true)
  assert.equal(options.escalationAfterHours, 0, 'escalation is off unless configured')
  assert.equal(options.reminderRepeatHours, 0)
  assert.equal(options.escalationRole, 'CEO')
  assert.ok(options.maxPushesPerUserPerRun >= 1)
  assert.throws(() => PushNotificationOptions.fromEnvironment({ NOTIFY_ESCALATION_AFTER_HOURS: '-3' } as unknown as NodeJS.ProcessEnv))
})

test('the push payload holds lock-screen text and a safe link only', () => {
  const payload = buildPushPayload({
    deliveryId: 44,
    notificationId: 15,
    kind: 'Task',
    priority: 'Urgent',
    category: 'Finance',
    taskKey: 'ceo-payment:3',
    taskType: 'CeoPaymentException',
    targetPath: '/finance',
    pushTitle: 'Approve supplier payment KES 450,000',
    pushBody: 'Gilgal 2: A supplier invoice needs your payment approval.',
    title: 'Approve supplier payment',
    roleName: 'CEO',
  })
  assert.equal(payload.url, '/finance?section=invoices&n=15')
  assert.equal(isSafeAppPath(payload.url), true)
  assert.ok(!/\d{2,3},\d{3}|KES/i.test(`${payload.title} ${payload.body}`))
  assert.equal(payload.requireInteraction, true)
  assert.equal(payload.priority, 'Urgent')
  assert.equal(payload.did, 44)
  assert.equal(isValidPushReceipt(44, payload.rt), true, 'the push carries its own receipt code')
  assert.equal(isValidPushReceipt(45, payload.rt), false)
  const unsafe = buildPushPayload({ ...payload, deliveryId: 45, notificationId: 16, kind: 'Event', priority: 'Informational', category: 'Account', taskKey: 'x', taskType: 'x', targetPath: '//evil.test', pushTitle: null, pushBody: null, title: 'Hello', roleName: null })
  assert.equal(unsafe.url, '/tasks?n=16')
})

const baseEvent: WorkflowEvent = {
  source: 'RequisitionApprovalEvents', sourceId: 1, eventType: 'Rejected', recipientUserId: 10, actorUserId: 20,
  projectId: 2, projectName: 'Gilgal 3', reference: 'REQ-5', occurredAt: new Date(), variant: null, actorRole: 'Finance Officer',
}

test('outcome notices go to the person who started the request, without amounts', () => {
  const rejected = noticeForEvent(baseEvent)
  assert.ok(rejected)
  assert.equal(rejected.reason, 'Requester')
  assert.equal(rejected.targetPath, '/requisitions')
  assert.equal(rejected.notifySelf, false)
  assert.equal(rejected.pushBody, 'Gilgal 3: Your material request was not approved.')
  const invoice = noticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'CeoExceptionRejected', reference: 'INV-88' })
  assert.equal(invoice?.reason, 'Submitter')
  assert.equal(invoice?.targetPath, '/finance')
  assert.equal(noticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'OpeningPositionApproved', variant: 'Cash' })?.category, 'Finance')
  assert.equal(noticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'OpeningPositionApproved', variant: 'Inventory' })?.category, 'Store')
})

test('security notices confirm changes even to the person who made them', () => {
  const changed = noticeForEvent({ ...baseEvent, source: 'SecurityAuditEvents', eventType: 'PasswordChanged', projectId: null, projectName: null })
  assert.equal(changed?.notifySelf, true)
  assert.equal(changed?.category, 'Account')
  assert.equal(noticeForEvent({ ...baseEvent, source: 'SecurityAuditEvents', eventType: 'UserRoleChanged' })?.notifySelf, false)
  assert.equal(noticeForEvent({ ...baseEvent, source: 'ProjectUnassigned', eventType: 'ProjectUnassigned' })?.requiresProjectAccess, false)
})

test('events that the task list already covers produce no outcome notice', () => {
  assert.equal(noticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'InvoiceCaptured' }), null)
  assert.equal(noticeForEvent({ ...baseEvent, eventType: 'ReturnedForRevision' }), null)
  assert.equal(noticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'OpeningStockVerified' }), null)
})

test('receipt codes cannot be guessed or reused for another push', () => {
  const token = pushReceiptToken(7)
  assert.equal(token.length, 32)
  assert.equal(isValidPushReceipt(7, token), true)
  assert.equal(isValidPushReceipt(8, token), false)
  assert.equal(isValidPushReceipt(7, `${token.slice(0, 31)}x`), false)
  assert.equal(isValidPushReceipt(7, ''), false)
  assert.equal(isValidPushReceipt(-1, token), false)
  assert.notEqual(pushReceiptToken(7, 'another-secret-0123456789abcdef0123456789'), token, 'a different server secret gives different codes')
})

test('the CEO is told about new requests, Finance decisions and money handed out, but not about their own decisions', () => {
  const submitted = oversightNoticeForEvent({ ...baseEvent, eventType: 'Submitted', actorRole: 'Contractor' })
  assert.equal(submitted?.reason, 'Oversight')
  assert.equal(submitted?.pushBody, 'Gilgal 3: A new material request was raised.')
  assert.equal(oversightNoticeForEvent({ ...baseEvent, eventType: 'Approved', actorRole: 'Finance Officer' })?.title, 'Material request approved by Finance')
  assert.equal(oversightNoticeForEvent({ ...baseEvent, eventType: 'Approved', actorRole: 'CEO' }), null)
  assert.equal(oversightNoticeForEvent({ ...baseEvent, eventType: 'Rejected', actorRole: 'CEO' }), null)
  assert.equal(oversightNoticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'PettyCashApproved', actorRole: 'Finance Officer' })?.category, 'Finance')
  assert.equal(oversightNoticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'PettyCashDisbursed', actorRole: 'Finance Officer' })?.title, 'Petty cash given out')
  assert.equal(oversightNoticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'PaymentExecuted', actorRole: 'Finance Officer' })?.targetPath, '/finance?section=executed')
  assert.equal(oversightNoticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: 'InvoiceCaptured', actorRole: 'Finance Officer' }), null)
  for (const type of ['PettyCashDisbursed', 'PaymentExecuted', 'PettyCashApproved']) {
    const body = oversightNoticeForEvent({ ...baseEvent, source: 'ControlEvents', eventType: type, actorRole: 'Finance Officer' })?.pushBody ?? ''
    assert.ok(!/\d{2,}|KES/i.test(body.replace('Gilgal 3', '')), `${type} has no amounts`)
  }
  assert.equal(noticeForEvent({ ...baseEvent, eventType: 'Submitted' }), null, 'the requester is not told about their own request')
})
