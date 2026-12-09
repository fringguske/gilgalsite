/**
 * Notification delivery tests against a throwaway PostgreSQL database with the current schema.
 * Run with TEST_DATABASE_URL set (a throwaway database, never production). Skipped otherwise.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { PushNotificationOptions } from '../src/ConstructionMS.Application/Configuration/PushNotificationOptions'
import { closeAppDbContext, getAppDbContext, type AppDbContext } from '../src/ConstructionMS.Infrastructure/Data/AppDbContext'
import type { EmailMessage } from '../src/ConstructionMS.Application/Services/Email/IEmailSender'
import { NotificationEmailDelivery } from '../src/ConstructionMS.Infrastructure/Services/Notifications/NotificationEmailDelivery'
import { NotificationWriter, type NewNotification } from '../src/ConstructionMS.Infrastructure/Services/Notifications/NotificationWriter'
import { PushDeliveryProcessor } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushDeliveryProcessor'
import type { IPushSender, PushSendResult } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushSender'
import { endpointHash } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushSubscriptionService'
import { isValidPushReceipt, pushReceiptToken } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushReceiptToken'

process.env.AUTH_SECRET ??= 'test-only-secret-0123456789abcdef0123456789'
const databaseUrl = process.env.TEST_DATABASE_URL
const skip = databaseUrl ? false : 'TEST_DATABASE_URL is not set'

const options = PushNotificationOptions.fromEnvironment({
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: `B${'A'.repeat(86)}`, VAPID_PRIVATE_KEY: 'A'.repeat(43), VAPID_SUBJECT: 'mailto:test@gilgalsite.example',
} as unknown as NodeJS.ProcessEnv)

let db: AppDbContext
let writer: NotificationWriter
const run = randomUUID().slice(0, 8)

class ScriptedSender implements IPushSender {
  calls: string[] = []
  constructor(private readonly replies: (PushSendResult | Error)[]) {}
  async sendAsync(target: { endpoint: string }): Promise<PushSendResult> {
    this.calls.push(target.endpoint)
    const next = this.replies.shift() ?? { statusCode: 201, retryAfter: null, error: null }
    if (next instanceof Error) throw next
    return next
  }
}

async function createUser(label: string, roleName = 'Contractor'): Promise<number> {
  const [row] = await db.execute<{ Id: number }>(sql`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion")
    SELECT ${`Test ${label}`}, '0700000000', ${`${label}-${run}@test.local`}, ${`${label}${run}`}, 'x', TRUE, now(), "Id", 1
    FROM "Roles" WHERE "RoleName" = ${roleName}
    RETURNING "Id"`)
  return Number(row!.Id)
}

async function createDevice(userId: number): Promise<number> {
  const endpoint = `https://fcm.googleapis.com/fcm/send/${run}-${randomBytes(6).toString('hex')}`
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys()
  const [row] = await db.execute<{ Id: number }>(sql`
    INSERT INTO "PushSubscriptions" ("UserId", "Endpoint", "EndpointHash", "P256dh", "Auth", "DeviceLabel", "CreatedAt", "UpdatedAt", "LastSeenAt")
    VALUES (${userId}, ${endpoint}, ${endpointHash(endpoint)}, ${ecdh.getPublicKey().toString('base64url')}, ${randomBytes(16).toString('base64url')}, 'Test device', now(), now(), now())
    RETURNING "Id"`)
  return Number(row!.Id)
}

function notice(userId: number, key: string, overrides: Partial<NewNotification> = {}): NewNotification {
  const now = new Date()
  return {
    idempotencyKey: `test:${run}:${key}`, recipientUserId: userId, projectId: null, taskKey: `test:${run}:${key}`, taskType: 'RequisitionApproval',
    title: 'Check material request', message: 'Gilgal 3: REQ-1', targetPath: '/requisitions', taskOpenedAt: now, taskDueAt: new Date(now.getTime() + 3600_000),
    kind: 'Task', priority: 'ActionRequired', category: 'Requisitions', recipientReason: 'TaskAssignee',
    pushTitle: 'Check material request', pushBody: 'Gilgal 3: A material request needs your decision.', ...overrides,
  }
}

async function delivery(notificationId: number) {
  const [row] = await db.execute<{ Status: string; AttemptCount: number; SkipReason: string | null; NextAttemptAt: Date; LastStatusCode: number | null }>(sql`
    SELECT "Status", "AttemptCount", "SkipReason", "NextAttemptAt", "LastStatusCode" FROM "PushDeliveries" WHERE "InAppNotificationId" = ${notificationId}`)
  return row
}

/** A short budget leaves no time for on-the-spot retries; a long one allows them. */
async function processOnly(sender: IPushSender, notificationId: number, budgetMs = 10_000) {
  return await new PushDeliveryProcessor(db, sender, options).processDueAsync(Date.now() + budgetMs, notificationId)
}

/** The whole queue (re-sends included), as the scheduled runs do it. */
async function processQueue(sender: IPushSender) {
  return await new PushDeliveryProcessor(db, sender, options).processDueAsync(Date.now() + 10_000)
}

async function endpointOf(deviceId: number): Promise<string> {
  const [row] = await db.execute<{ Endpoint: string }>(sql`SELECT "Endpoint" FROM "PushSubscriptions" WHERE "Id" = ${deviceId}`)
  return row!.Endpoint
}

async function deliveryId(notificationId: number): Promise<number> {
  const [row] = await db.execute<{ Id: number }>(sql`SELECT "Id" FROM "PushDeliveries" WHERE "InAppNotificationId" = ${notificationId}`)
  return Number(row!.Id)
}

before(() => {
  if (!databaseUrl) return
  process.env.DATABASE_URL = databaseUrl
  db = getAppDbContext()
  writer = new NotificationWriter(db, options)
})

after(async () => { if (databaseUrl) await closeAppDbContext() })

test('a repeated event creates one notification (idempotency key)', { skip }, async () => {
  const user = await createUser('idem')
  const first = await writer.createAsync(notice(user, 'idem'), 'send')
  const second = await writer.createAsync(notice(user, 'idem'), 'send')
  assert.ok(first)
  assert.equal(second, null)
  const [{ count }] = await db.execute<{ count: string }>(sql`SELECT count(*)::text AS count FROM "InAppNotifications" WHERE "IdempotencyKey" = ${`test:${run}:idem`}`)
  assert.equal(count, '1')
})

test('one person, several devices: one push per device, none to anyone else', { skip }, async () => {
  const user = await createUser('multi')
  const other = await createUser('other')
  await createDevice(user); await createDevice(user); await createDevice(other)
  const created = await writer.createAsync(notice(user, 'multi'), 'send')
  assert.equal(created?.queuedDeliveries, 2)
  const sender = new ScriptedSender([])
  const result = await processOnly(sender, created!.id)
  assert.equal(result.accepted, 2)
  assert.equal(sender.calls.length, 2)
})

test('the database refuses a push to another person\'s device', { skip }, async () => {
  const owner = await createUser('own')
  const stranger = await createUser('stranger')
  const strangerDevice = await createDevice(stranger)
  const created = await writer.createAsync(notice(owner, 'cross'), 'none')
  await assert.rejects(db.execute(sql`
    INSERT INTO "PushDeliveries" ("InAppNotificationId", "PushSubscriptionId", "Status", "NextAttemptAt", "QueuedAt")
    VALUES (${created!.id}, ${strangerDevice}, 'Queued', now(), now())`))
})

test('a brief hiccup is retried on the spot and recorded', { skip }, async () => {
  const user = await createUser('quick')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'quick'), 'send')
  const sender = new ScriptedSender([{ statusCode: null, retryAfter: null, error: 'Push service could not be reached (ECONNRESET).' }])
  assert.equal((await processOnly(sender, created!.id, 60_000)).accepted, 1)
  assert.equal(sender.calls.length, 2)
  const done = await delivery(created!.id)
  assert.equal(done?.Status, 'Accepted')
  assert.equal(done?.AttemptCount, 2)
  const attempts = await db.execute<{ Outcome: string }>(sql`SELECT a."Outcome" FROM "PushDeliveryAttempts" a JOIN "PushDeliveries" d ON d."Id" = a."PushDeliveryId" WHERE d."InAppNotificationId" = ${created!.id} ORDER BY a."Id"`)
  assert.deepEqual(attempts.map(row => row.Outcome), ['Retry', 'Accepted'])
})

test('temporary failures back off and retry; success after a retry is recorded', { skip }, async () => {
  const user = await createUser('retry')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'retry'), 'send')
  const sender = new ScriptedSender([{ statusCode: 503, retryAfter: null, error: 'Push service replied 503.' }])
  assert.equal((await processOnly(sender, created!.id)).retrying, 1)
  const waiting = await delivery(created!.id)
  assert.equal(waiting?.Status, 'Retrying')
  assert.ok(new Date(waiting!.NextAttemptAt).getTime() > Date.now() + 15_000)
  assert.equal((await processOnly(sender, created!.id)).attempted, 0, 'not retried before its time')
  await db.execute(sql`UPDATE "PushDeliveries" SET "NextAttemptAt" = now() - interval '1 second' WHERE "InAppNotificationId" = ${created!.id}`)
  assert.equal((await processOnly(sender, created!.id)).accepted, 1)
  const done = await delivery(created!.id)
  assert.equal(done?.Status, 'Accepted')
  assert.equal(done?.AttemptCount, 2)
  const attempts = await db.execute(sql`SELECT 1 FROM "PushDeliveryAttempts" a JOIN "PushDeliveries" d ON d."Id" = a."PushDeliveryId" WHERE d."InAppNotificationId" = ${created!.id}`)
  assert.equal(attempts.length, 2)
})

test('a failing push is tried again every minute until it is too old', { skip }, async () => {
  const user = await createUser('limit')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'limit'), 'send')
  const sender = new ScriptedSender(Array.from({ length: 10 }, () => ({ statusCode: 500, retryAfter: null, error: 'Push service replied 500.' })))
  for (let i = 0; i < 8; i += 1) {
    await processOnly(sender, created!.id)
    await db.execute(sql`UPDATE "PushDeliveries" SET "NextAttemptAt" = now() - interval '1 second' WHERE "InAppNotificationId" = ${created!.id} AND "Status" = 'Retrying'`)
  }
  // Still trying after eight failures, and the next try is a minute away (not 30 minutes).
  await processOnly(sender, created!.id)
  const trying = await delivery(created!.id)
  assert.equal(trying?.Status, 'Retrying')
  assert.ok(trying!.AttemptCount >= 9, `tries so far: ${trying?.AttemptCount}`)
  const wait = new Date(trying!.NextAttemptAt).getTime() - Date.now()
  assert.ok(wait > 50_000 && wait <= 61_000, `next try in ${wait} ms`)
  // A push older than its useful life is no longer sent; the notice stays in the bell.
  await db.execute(sql`UPDATE "PushDeliveries" SET "QueuedAt" = now() - interval '25 hours', "NextAttemptAt" = now() - interval '1 second' WHERE "InAppNotificationId" = ${created!.id}`)
  await processOnly(sender, created!.id)
  const final = await delivery(created!.id)
  assert.equal(final?.Status, 'Skipped')
})

test('404/410 turns the device off and records why', { skip }, async () => {
  const user = await createUser('gone')
  const device = await createDevice(user)
  const created = await writer.createAsync(notice(user, 'gone'), 'send')
  assert.equal((await processOnly(new ScriptedSender([{ statusCode: 410, retryAfter: null, error: 'Push service replied 410.' }]), created!.id)).expired, 1)
  const [subscription] = await db.execute<{ IsActive: boolean; DeactivationReason: string }>(sql`SELECT "IsActive", "DeactivationReason" FROM "PushSubscriptions" WHERE "Id" = ${device}`)
  assert.equal(subscription?.IsActive, false)
  assert.equal(subscription?.DeactivationReason, 'Gone')
  const audit = await db.execute(sql`SELECT 1 FROM "NotificationAuditEvents" WHERE "EventType" = 'SubscriptionDeactivated' AND "PushSubscriptionId" = ${device}`)
  assert.equal(audit.length, 1)
  const later = await writer.createAsync(notice(user, 'gone-2'), 'send')
  assert.equal(later?.queuedDeliveries, 0, 'nothing is queued for a turned-off device')
})

test('a finished task is not pushed (checked again just before sending)', { skip }, async () => {
  const user = await createUser('done')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'done'), 'send')
  await writer.resolveAsync([created!.id], 'TaskCompleted')
  const sender = new ScriptedSender([])
  assert.equal((await processOnly(sender, created!.id)).skipped, 1)
  assert.equal((await delivery(created!.id))?.SkipReason, 'TaskDone')
  assert.equal(sender.calls.length, 0)
})

test('a device now used by someone else, or a deactivated person, gets nothing', { skip }, async () => {
  const first = await createUser('shared1')
  const second = await createUser('shared2')
  const device = await createDevice(first)
  const created = await writer.createAsync(notice(first, 'shared'), 'send')
  await db.execute(sql`UPDATE "PushSubscriptions" SET "UserId" = ${second} WHERE "Id" = ${device}`)
  assert.equal((await processOnly(new ScriptedSender([]), created!.id)).skipped, 1)
  assert.equal((await delivery(created!.id))?.SkipReason, 'DeviceReassigned')

  const leaver = await createUser('leaver')
  await createDevice(leaver)
  const queued = await writer.createAsync(notice(leaver, 'leaver'), 'send')
  await db.execute(sql`UPDATE "Users" SET "IsActive" = FALSE WHERE "Id" = ${leaver}`)
  assert.equal((await processOnly(new ScriptedSender([]), queued!.id)).skipped, 1)
  assert.equal((await delivery(queued!.id))?.SkipReason, 'RecipientInactive')
})

test('categories turned off and batched pushes are recorded as skipped', { skip }, async () => {
  const user = await createUser('prefs')
  await createDevice(user)
  await db.execute(sql`INSERT INTO "UserNotificationPreferences" ("UserId", "DisabledPushCategories", "UpdatedAt") VALUES (${user}, '{Requisitions}', now())`)
  const off = await writer.createAsync(notice(user, 'prefs'), 'send')
  assert.equal(off?.queuedDeliveries, 0)
  assert.equal((await delivery(off!.id))?.SkipReason, 'CategoryOff')
  const account = await writer.createAsync(notice(user, 'prefs-account', { category: 'Account' }), 'send')
  assert.equal(account?.queuedDeliveries, 1, 'account notices cannot be turned off')
  const batched = await writer.createAsync(notice(user, 'prefs-batched', { category: 'Finance' }), 'batched')
  assert.equal((await delivery(batched!.id))?.SkipReason, 'Batched')
})

test('a crash while sending neither throws nor loses the push; it is picked up again', { skip }, async () => {
  const user = await createUser('crash')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'crash'), 'send')
  const result = await processOnly(new ScriptedSender([new Error('socket hang up')]), created!.id)
  assert.equal(result.accepted, 0)
  assert.equal((await delivery(created!.id))?.Status, 'Sending')
  await db.execute(sql`UPDATE "PushDeliveries" SET "LockedUntil" = now() - interval '1 second' WHERE "InAppNotificationId" = ${created!.id}`)
  assert.equal((await processOnly(new ScriptedSender([]), created!.id)).accepted, 1)
})

test('a failed notification write never undoes the business change', { skip }, async () => {
  const user = await createUser('business')
  // The business change commits first; the notification step runs afterwards in its own transaction.
  await db.execute(sql`UPDATE "Users" SET "FullName" = 'Business change kept' WHERE "Id" = ${user}`)
  await assert.rejects(writer.createAsync(notice(user, 'bad', { kind: 'NotAKind' as never }), 'send'))
  const [row] = await db.execute<{ FullName: string }>(sql`SELECT "FullName" FROM "Users" WHERE "Id" = ${user}`)
  assert.equal(row?.FullName, 'Business change kept')
})

test('with push off, notifications are still stored for the bell but nothing is queued', { skip }, async () => {
  const user = await createUser('nopush')
  await createDevice(user)
  const off = new NotificationWriter(db, PushNotificationOptions.fromEnvironment({} as unknown as NodeJS.ProcessEnv))
  const created = await off.createAsync(notice(user, 'nopush'), 'send')
  assert.ok(created)
  assert.equal(created.queuedDeliveries, 0)
  assert.equal(await delivery(created.id), undefined)
})

test('the phone confirms a push with its receipt code; the push is then Delivered', { skip }, async () => {
  const user = await createUser('receipt')
  const device = await createDevice(user)
  const created = await writer.createAsync(notice(user, 'receipt'), 'send')
  assert.equal((await processOnly(new ScriptedSender([]), created!.id)).accepted, 1)
  const id = await deliveryId(created!.id)
  assert.equal(isValidPushReceipt(id, pushReceiptToken(id)), true)
  assert.equal(isValidPushReceipt(id, pushReceiptToken(id + 1)), false, 'a code only fits its own push')
  const processor = new PushDeliveryProcessor(db, new ScriptedSender([]), options)
  assert.equal(await processor.recordReceiptAsync(id), true)
  assert.equal(await processor.recordReceiptAsync(id), true, 'a repeated receipt is harmless')
  const row = await delivery(created!.id)
  assert.equal(row?.Status, 'Delivered')
  const [subscription] = await db.execute<{ LastReceiptAt: Date | null }>(sql`SELECT "LastReceiptAt" FROM "PushSubscriptions" WHERE "Id" = ${device}`)
  assert.ok(subscription?.LastReceiptAt)
  assert.equal(await processor.recordReceiptAsync(999_999_999), false)
})

test('a receipt that arrives before the push service replies is not overwritten', { skip }, async () => {
  const user = await createUser('race')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'race'), 'send')
  const id = await deliveryId(created!.id)
  // The phone answers while the server is still waiting for the push service's reply.
  const racing: IPushSender = {
    sendAsync: async () => {
      await new PushDeliveryProcessor(db, new ScriptedSender([]), options).recordReceiptAsync(id)
      return { statusCode: 201, retryAfter: null, error: null }
    },
  }
  await processOnly(racing, created!.id)
  assert.equal((await delivery(created!.id))?.Status, 'Delivered')
})

test('a push the phone never confirmed is sent again, then marked not confirmed', { skip }, async () => {
  const user = await createUser('resend')
  const device = await createDevice(user)
  // The device has confirmed pushes before, so it is known to send receipts.
  await db.execute(sql`UPDATE "PushSubscriptions" SET "LastReceiptAt" = now() - interval '1 day' WHERE "Id" = ${device}`)
  const created = await writer.createAsync(notice(user, 'resend'), 'send')
  const sender = new ScriptedSender([])
  await processOnly(sender, created!.id)
  for (let round = 1; round <= options.maxResends; round += 1) {
    await db.execute(sql`UPDATE "PushDeliveries" SET "AcceptedAt" = now() - interval '1 hour' WHERE "InAppNotificationId" = ${created!.id}`)
    const result = await processQueue(sender)
    assert.ok(result.resent >= 1, `round ${round} re-sent`)
    const row = await delivery(created!.id)
    assert.equal(row?.Status, 'Accepted')
  }
  const endpoint = await endpointOf(device)
  const sendsHere = () => sender.calls.filter(call => call === endpoint).length
  assert.equal(sendsHere(), 1 + options.maxResends)
  await db.execute(sql`UPDATE "PushDeliveries" SET "AcceptedAt" = now() - interval '1 hour' WHERE "InAppNotificationId" = ${created!.id}`)
  assert.ok((await processQueue(sender)).unconfirmed >= 1)
  assert.equal((await delivery(created!.id))?.Status, 'Unconfirmed')
  assert.equal(sendsHere(), 1 + options.maxResends, 'no more sends after giving up')
})

test('no re-send to a device that never confirmed anything, or for a finished task', { skip }, async () => {
  const user = await createUser('noresend')
  await createDevice(user)
  const created = await writer.createAsync(notice(user, 'noresend'), 'send')
  const sender = new ScriptedSender([])
  await processOnly(sender, created!.id)
  await db.execute(sql`UPDATE "PushDeliveries" SET "AcceptedAt" = now() - interval '1 hour' WHERE "InAppNotificationId" = ${created!.id}`)
  await processQueue(sender)
  assert.equal((await delivery(created!.id))?.Status, 'Accepted', 'older app versions cannot confirm, so they are not re-sent to')

  const other = await createUser('doneresend')
  const device = await createDevice(other)
  await db.execute(sql`UPDATE "PushSubscriptions" SET "LastReceiptAt" = now() WHERE "Id" = ${device}`)
  const finished = await writer.createAsync(notice(other, 'doneresend'), 'send')
  await processOnly(sender, finished!.id)
  await writer.resolveAsync([finished!.id], 'TaskCompleted')
  await db.execute(sql`UPDATE "PushDeliveries" SET "AcceptedAt" = now() - interval '1 hour' WHERE "InAppNotificationId" = ${finished!.id}`)
  const endpoint = await endpointOf(device)
  const before = sender.calls.filter(call => call === endpoint).length
  await processQueue(sender)
  assert.equal(sender.calls.filter(call => call === endpoint).length, before, 'a finished task is not sent again')
})

test('verified accounts get one email per new notice alongside their device pushes', { skip }, async () => {
  const user = await createUser('emailreview', 'Administrator')
  const unverified = await createUser('emailunverified')
  await createDevice(user)
  await createDevice(user)
  await db.execute(sql`UPDATE "Users" SET "EmailVerifiedAt" = now() WHERE "Id" = ${user}`)

  const messages: EmailMessage[] = []
  const sender = { async sendAsync(message: EmailMessage) { messages.push(message) } }
  const email = new NotificationEmailDelivery(db, sender)
  const both = new NotificationWriter(db, options, email)
  const item = notice(user, 'email-access', {
    taskType: 'AccessReview', targetPath: '/access?requestId=42', pushBody: 'New account request <review>',
  })
  const created = await both.createAsync(item, 'send')
  assert.equal(created?.queuedDeliveries, 2)
  assert.equal(await both.createAsync(item, 'send'), null)
  await both.createAsync(notice(unverified, 'email-unverified'), 'send')
  await both.createAsync(notice(user, 'email-old'), 'none')
  await both.createAsync(notice(user, 'push-test-no-email', { kind: 'Test', recipientReason: 'SelfTest' }), 'send')

  const [first, second, push] = await Promise.all([
    email.processDueAsync(Date.now() + 20_000),
    new NotificationEmailDelivery(db, sender).processDueAsync(Date.now() + 20_000),
    processOnly(new ScriptedSender([]), created!.id),
  ])
  assert.equal(first.sent + second.sent, 1)
  assert.equal(push.accepted, 2)
  assert.equal(messages.length, 1)
  assert.equal(messages[0]?.to, `emailreview-${run}@test.local`)
  assert.match(messages[0]!.text, /\/access\?requestId=42/)
  assert.match(messages[0]!.html, /&lt;review&gt;/)
})

test('email retries independently and rechecks the current verified address and task state', { skip }, async () => {
  const user = await createUser('emailretry')
  await db.execute(sql`UPDATE "Users" SET "EmailVerifiedAt" = now() WHERE "Id" = ${user}`)
  await createDevice(user)

  const recipients: string[] = []
  const email = new NotificationEmailDelivery(db, {
    async sendAsync(message) {
      recipients.push(message.to)
      if (recipients.length === 1) throw new Error('Temporary SMTP failure')
    },
  })
  const both = new NotificationWriter(db, options, email)
  const retry = await both.createAsync(notice(user, 'email-retry'), 'send')
  const done = await both.createAsync(notice(user, 'email-resolved'), 'send')
  await both.resolveAsync([done!.id], 'TaskCompleted')
  const result = await email.processDueAsync(Date.now() + 20_000)
  assert.equal(result.retried, 1)
  assert.equal(result.skipped, 1)
  assert.equal((await processOnly(new ScriptedSender([]), retry!.id)).accepted, 1)
  assert.equal((await email.processDueAsync(Date.now() + 20_000)).sent, 0)

  const updatedAddress = `new-email-${run}@test.local`
  await db.execute(sql`UPDATE "Users" SET "Email" = ${updatedAddress}, "EmailVerifiedAt" = now() WHERE "Id" = ${user}`)
  await db.execute(sql`UPDATE "NotificationEmailDeliveries" SET "NextAttemptAt" = now() WHERE "InAppNotificationId" = ${retry!.id}`)
  assert.equal((await email.processDueAsync(Date.now() + 20_000)).sent, 1)
  assert.deepEqual(recipients, [`emailretry-${run}@test.local`, updatedAddress])
})
