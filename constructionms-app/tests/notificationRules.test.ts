import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MaxPushAttempts,
  categoryForTask,
  classifyPushStatus,
  displayOptionsFor,
  exactDestination,
  isSafeAppPath,
  lockScreenText,
  priorityForTask,
  pushTextForTask,
  pushTransportFor,
  retryDelayMs,
  withNotificationMarker,
} from '../src/ConstructionMS.Application/Notifications/NotificationRules'

test('notification links only allow the app\'s own pages', () => {
  for (const good of ['/', '/finance?section=invoices', '/inventory?action=receive&orderId=4', '/requisitions/12/paperwork', '/notifications']) {
    assert.equal(isSafeAppPath(good), true, good)
  }
  for (const bad of ['https://evil.test/', '//evil.test/x', '/\\evil.test', 'javascript:alert(1)', '/admin', '/finance\n', '', 'finance', '/requisitions/abc/paperwork', `/${'a'.repeat(400)}`]) {
    assert.equal(isSafeAppPath(bad), false, bad)
  }
})

test('each role is sent to the exact page it acts from', () => {
  assert.equal(exactDestination('/finance', 'CeoPaymentException', 'CEO'), '/finance?section=invoices')
  assert.equal(exactDestination('/finance', 'PaymentExecution', 'Finance Officer'), '/finance?section=authorized')
  assert.equal(exactDestination('/finance', 'InvoiceMatch', 'Finance Officer'), '/finance?view=all')
  assert.equal(exactDestination('/requisitions', 'RequisitionRevision', 'Contractor'), '/requisitions?view=action')
  assert.equal(exactDestination('/purchase-orders', 'SubmitPurchaseOrder', 'Finance Officer'), '/purchase-orders?section=unfinished')
  assert.equal(exactDestination('/sourcing', 'MaterialCatalogReview', 'Finance Officer'), '/sourcing?section=catalog')
  assert.equal(exactDestination('/inventory', 'MaterialIssue', 'Storekeeper'), '/inventory?action=issue')
  assert.equal(exactDestination('/inventory', 'StockTransferReceipt', 'Storekeeper'), '/inventory?action=transfers')
  assert.equal(exactDestination('/inventory?action=receive&orderId=7', 'GoodsReceipt', 'Storekeeper'), '/inventory?action=receive&orderId=7')
  assert.equal(exactDestination('/inventory?countId=3', 'StockCountReview', 'CEO'), '/inventory?countId=3')
  assert.equal(exactDestination('/access', 'AccessReview', 'Administrator'), '/access')
  assert.equal(exactDestination('https://evil.test', 'AccessReview', 'Administrator'), '/tasks')
})

test('the opened marker is added without losing the page\'s own query', () => {
  assert.equal(withNotificationMarker('/finance?section=invoices', 42), '/finance?section=invoices&n=42')
  assert.equal(withNotificationMarker('/tasks', 7), '/tasks?n=7')
  assert.equal(isSafeAppPath(withNotificationMarker('/inventory?action=receive&orderId=7', 9)), true)
})

test('lock-screen text never carries amounts or long numbers', () => {
  assert.equal(lockScreenText('Gilgal 3: KES 1,250,000.00 invoice', 200), 'Gilgal 3: invoice')
  assert.equal(lockScreenText('Pay 45,000 to supplier', 200), 'Pay to supplier')
  assert.equal(lockScreenText('Ksh 9800 petty cash', 200), 'petty cash')
  assert.equal(lockScreenText('Order 123456 ready', 200), 'Order ready')
  assert.equal(lockScreenText('Gilgal 3: ready', 200), 'Gilgal 3: ready')
  assert.equal(lockScreenText('a'.repeat(50), 10).length, 10)
})

test('push text uses fixed phrases and the project, not task details', () => {
  const task = { taskType: 'PaymentAuthorization', title: 'Authorize supplier payment', projectName: 'SNEP HQ', requiredRole: 'CEO' }
  assert.deepEqual(pushTextForTask('Task', task), { title: 'Authorize supplier payment', body: 'SNEP HQ: A supplier payment needs your authorization.' })
  assert.equal(pushTextForTask('Overdue', task).title, 'Overdue: Authorize supplier payment')
  assert.match(pushTextForTask('Escalation', task).title, /^CEO task overdue: /)
  assert.equal(pushTextForTask('Task', { ...task, taskType: 'Unknown', projectName: null }).body, 'New work is waiting for you.')
})

test('priorities follow the task: exceptions and late urgent work are Urgent', () => {
  assert.equal(priorityForTask('Task', { priority: 'Normal', isException: false }), 'ActionRequired')
  assert.equal(priorityForTask('Task', { priority: 'High', isException: false }), 'ActionRequired')
  assert.equal(priorityForTask('Task', { priority: 'Normal', isException: true }), 'Urgent')
  assert.equal(priorityForTask('Overdue', { priority: 'High', isException: false }), 'Urgent')
  assert.equal(priorityForTask('Overdue', { priority: 'Normal', isException: false }), 'ActionRequired')
  assert.equal(priorityForTask('Escalation', { priority: 'Normal', isException: false }), 'Urgent')
})

test('display and transport options per priority; nothing is silent', () => {
  for (const priority of ['Informational', 'ActionRequired', 'Urgent'] as const) assert.equal(displayOptionsFor(priority).silent, false)
  assert.equal(displayOptionsFor('Urgent').requireInteraction, true)
  assert.equal(displayOptionsFor('Informational').vibrate, null)
  assert.ok((displayOptionsFor('ActionRequired').vibrate ?? []).length > 0)
  assert.equal(pushTransportFor('Urgent').urgency, 'high')
  assert.equal(pushTransportFor('ActionRequired').urgency, 'high', 'work to do must wake a sleeping phone')
  assert.equal(pushTransportFor('Informational').urgency, 'normal')
  assert.ok(pushTransportFor('Urgent').ttlSeconds >= 12 * 3600)
})

test('categories come from the task type', () => {
  assert.equal(categoryForTask('AccessReview', 'Review access request'), 'Account')
  assert.equal(categoryForTask('RequisitionApproval', 'Check material request'), 'Requisitions')
  assert.equal(categoryForTask('PurchaseOrderApproval', 'Approve purchase order'), 'Purchasing')
  assert.equal(categoryForTask('MaterialIssue', 'Issue requested materials'), 'Store')
  assert.equal(categoryForTask('PaymentExecution', 'Pay authorized supplier'), 'Finance')
  assert.equal(categoryForTask('OpeningPositionDecision', 'Approve opening stock'), 'Store')
  assert.equal(categoryForTask('OpeningPositionDecision', 'Review opening position'), 'Finance')
  assert.equal(categoryForTask('Something', 'x'), 'Work')
})

test('retries back off exponentially, with jitter, a cap and Retry-After', () => {
  const mid = () => 0.5
  assert.equal(retryDelayMs(1, null, mid), 30_000)
  assert.equal(retryDelayMs(2, null, mid), 60_000)
  assert.equal(retryDelayMs(3, null, mid), 120_000)
  assert.equal(retryDelayMs(20, null, mid), 30 * 60_000)
  assert.ok(retryDelayMs(1, null, () => 0) >= 24_000 && retryDelayMs(1, null, () => 0.999) <= 36_000)
  assert.equal(retryDelayMs(1, '120', mid), 120_000)
  assert.equal(retryDelayMs(1, '999999', mid), 3600_000)
  const now = Date.parse('2026-12-07T10:00:00Z')
  assert.equal(retryDelayMs(1, 'Mon, 07 Dec 2026 10:05:00 GMT', mid, now), 300_000)
  assert.ok(MaxPushAttempts >= 3 && MaxPushAttempts <= 10)
})

test('push service replies are classified', () => {
  assert.equal(classifyPushStatus(201), 'accepted')
  assert.equal(classifyPushStatus(404), 'gone')
  assert.equal(classifyPushStatus(410), 'gone')
  assert.equal(classifyPushStatus(429), 'retry')
  assert.equal(classifyPushStatus(503), 'retry')
  assert.equal(classifyPushStatus(null), 'retry')
  assert.equal(classifyPushStatus(400), 'failed')
  assert.equal(classifyPushStatus(403), 'failed')
  assert.equal(classifyPushStatus(413), 'failed')
})
