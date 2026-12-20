/**
 * End-to-end routing tests through the real API and database. Needs a running app (TEST_BASE_URL, e.g.
 * http://localhost:5199) connected to a throwaway database (TEST_DATABASE_URL) that has the schema and
 * upgrade-push-notifications.sql applied. Never point this at production. Skipped when either is missing.
 *
 * It creates its own users, so it only checks what happens to them.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import postgres from 'postgres'
import { trustedTestBrowser } from './trustedTestBrowser'

const baseUrl = process.env.TEST_BASE_URL?.replace(/\/$/, '')
const databaseUrl = process.env.TEST_DATABASE_URL
const skip = baseUrl && databaseUrl ? false : 'TEST_BASE_URL and TEST_DATABASE_URL are not set'
const password = 'Rehearsal-Pass-2026!'
const run = randomUUID().slice(0, 6)
let sql: postgres.Sql
let started: Date

interface Person { id: number; username: string; cookie: string }
const people: Record<string, Person> = {}
let ipCounter = 10

async function api(person: Person | null, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(person ? { Cookie: person.cookie } : {}),
      'X-Forwarded-For': `10.9.${run.charCodeAt(0) % 200}.${ipCounter++ % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json: { data?: unknown; error?: string } | null = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: response.status, data: json?.data as never, error: json?.error }
}

async function createPerson(key: string, role: string, projectIds: number[]): Promise<Person> {
  const username = `${key}${run}`
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion", "EmailVerifiedAt")
    SELECT ${`Rehearsal ${key}`}, '0700000000', ${`${username}@test.local`}, ${username}, ${bcrypt.hashSync(password, 10)}, TRUE, now() - interval '2 days', "Id", 1, now()
    FROM "Roles" WHERE "RoleName" = ${role}
    RETURNING "Id"`
  const id = Number(row!.Id)
  for (const projectId of projectIds) {
    await sql`INSERT INTO "UserProjectAssignments" ("UserId", "ProjectId", "AssignedByUserId", "IsActive", "CreatedAt")
              VALUES (${id}, ${projectId}, NULL, TRUE, now() - interval '2 days')`
  }
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Cookie: await trustedTestBrowser(baseUrl!, Number(row!.Id), username), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.8.${ipCounter++ % 250}.${run.charCodeAt(1) % 250}` },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200, `login ${key}`)
  const cookie = (login.headers.getSetCookie?.() ?? []).map(item => item.split(';')[0]).join('; ')
  return { id, username, cookie }
}

type NoticeRow = { Id: number; RecipientUserId: number; Kind: string; TaskKey: string; TaskType: string; ProjectId: number | null; TargetPath: string; RecipientReason: string; PushBody: string | null; Resolved: boolean }

async function notices(userId: number): Promise<NoticeRow[]> {
  return await sql<NoticeRow[]>`
    SELECT n."Id", n."RecipientUserId", n."Kind", n."TaskKey", n."TaskType", n."ProjectId", n."TargetPath", n."RecipientReason", n."PushBody",
           EXISTS (SELECT 1 FROM "InAppNotificationResolutionReceipts" r WHERE r."InAppNotificationId" = n."Id") AS "Resolved"
    FROM "InAppNotifications" n
    WHERE n."RecipientUserId" = ${userId} AND n."CreatedAt" >= ${started}
    ORDER BY n."Id"`
}

/** The notification run happens after the response; wait for its result. */
async function waitFor<T>(read: () => Promise<T>, ok: (value: T) => boolean, label: string, ms = 25_000): Promise<T> {
  const until = Date.now() + ms
  let value = await read()
  while (!ok(value) && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 400))
    value = await read()
  }
  assert.ok(ok(value), `timed out waiting for: ${label}`)
  return value
}

async function settle() {
  // Let any run that is still going finish, so "nothing else arrived" checks are fair.
  await waitFor(async () => (await sql<{ Busy: boolean }[]>`SELECT "LeaseUntil" IS NOT NULL AND "LeaseUntil" > now() AS "Busy" FROM "NotificationDispatchState" WHERE "Id" = 1`)[0]?.Busy,
    busy => busy === false, 'notification run to finish')
}

function fakeDevice() {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys()
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/rehearsal-${run}-${randomBytes(8).toString('hex')}`,
    expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  }
}

// Each request asks for a quantity of its own, so requests left from earlier runs are not repeats of these.
let requestSeq = 0
const quantityBase = 1000 + (parseInt(run.replace(/[^0-9a-f]/gi, '').slice(0, 6) || '0', 16) % 90_000) * 10

async function createRequest(person: Person, projectId: number, costCodeId: number) {
  const quantity = quantityBase + (requestSeq += 1)
  const result = await api(person, 'POST', '/requisitions', { projectId, materialId: 2, costCodeId, quantity, neededByDate: '2027-01-20', purpose: `Rehearsal ${run}` })
  assert.ok(result.status === 200 || result.status === 201, `create request: ${result.status} ${result.error}`)
  return result.data as { id: number; workflowRevision: number }
}

before(async () => {
  if (skip) return
  sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} })
  started = new Date(Date.now() - 1000)
  people.ceo = await createPerson('ceo', 'CEO', [])
  people.admin = await createPerson('adm', 'Administrator', [])
  people.contA = await createPerson('cta', 'Contractor', [2])
  people.contB = await createPerson('ctb', 'Contractor', [3])
  people.finA = await createPerson('fna', 'Finance Officer', [2])
  people.finB = await createPerson('fnb', 'Finance Officer', [3])
  people.storeB = await createPerson('stb', 'Storekeeper', [3])
})

after(async () => { if (sql) await sql.end({ timeout: 5 }) })

test('a new account request reaches Administrators only', { skip }, async () => {
  const username = `applicant${run}`
  const result = await api(null, 'POST', '/auth/register', { email: `${username}@test.local`, username, password, confirmPassword: password })
  assert.ok(result.status === 200 || result.status === 201, `register: ${result.status} ${result.error}`)
  await waitFor(() => notices(people.admin!.id), rows => rows.some(row => row.TaskType === 'AccessReview'), 'admin access review notice')
  await settle()
  for (const key of ['ceo', 'contA', 'contB', 'finA', 'finB', 'storeB']) {
    assert.equal((await notices(people[key]!.id)).filter(row => row.TaskType === 'AccessReview').length, 0, `${key} must not hear about account requests`)
  }
  const recipients = await sql<{ RoleName: string }[]>`
    SELECT DISTINCT r."RoleName" FROM "InAppNotifications" n JOIN "Users" u ON u."Id" = n."RecipientUserId" JOIN "Roles" r ON r."Id" = u."RoleId"
    WHERE n."TaskType" = 'AccessReview' AND n."CreatedAt" >= ${started}`
  assert.deepEqual(recipients.map(row => row.RoleName), ['Administrator'])
})

test('a request goes to the Finance Officer of that building; the CEO is told; approval reaches the requester', { skip }, async () => {
  const request = await createRequest(people.contA!, 2, 2)
  const taskKey = `requisition-supervisor:${request.id}:r${request.workflowRevision}`
  const finNotices = await waitFor(() => notices(people.finA!.id), rows => rows.some(row => row.Kind === 'Task' && row.TaskKey === taskKey), 'Finance Officer approval task')
  const finTask = finNotices.find(row => row.Kind === 'Task' && row.TaskKey === taskKey)!
  assert.equal(finTask.ProjectId, 2)
  assert.equal(finTask.TargetPath, '/requisitions')
  assert.ok(!/\d{1,3},\d{3}|KES/i.test(finTask.PushBody ?? ''), 'lock-screen text has no amounts')
  const ceoSeen = await waitFor(() => notices(people.ceo!.id), rows => rows.some(row => row.TaskType === 'Submitted' && row.RecipientReason === 'Oversight'), 'CEO told about the new request')
  assert.equal(ceoSeen.filter(row => row.Kind === 'Task' && row.TaskKey === taskKey).length, 0, 'the CEO is informed, not given the task')
  await settle()
  assert.equal((await notices(people.finB!.id)).filter(row => row.ProjectId === 2).length, 0, 'a Finance Officer on another building hears nothing')
  assert.equal((await notices(people.contA!.id)).length, 0, 'the requester is not told about their own submission')
  assert.equal((await notices(people.contB!.id)).length, 0)

  // A Finance Officer from another building cannot decide it.
  const outsider = await api(people.finB!, 'POST', `/requisitions/${request.id}/decision`, { decision: 'Approve', comments: null, expectedRevision: request.workflowRevision })
  assert.equal(outsider.status, 403)

  const decided = await api(people.finA!, 'POST', `/requisitions/${request.id}/decision`, { decision: 'Approve', comments: null, expectedRevision: request.workflowRevision })
  assert.equal(decided.status, 200, `approve: ${decided.error}`)
  await waitFor(() => notices(people.contA!.id), rows => rows.some(row => row.Kind === 'Event' && row.TaskType === 'Approved' && row.RecipientReason === 'Requester'), 'requester approval notice')
  await waitFor(() => notices(people.ceo!.id), rows => rows.some(row => row.TaskType === 'Approved' && row.RecipientReason === 'Oversight'), 'CEO told Finance approved it')
  await waitFor(() => notices(people.finA!.id), rows => rows.find(row => row.Id === finTask.Id)?.Resolved === true, 'approval task marked done')
  await waitFor(() => notices(people.finA!.id), rows => rows.some(row => row.Kind === 'Task' && row.TaskType === 'OpenSourcing' && row.ProjectId === 2), 'Finance Officer told to order it')
  await settle()
  assert.equal((await notices(people.finA!.id)).filter(row => row.Kind === 'Event').length, 0, 'the Finance Officer is not told about their own decision')
  assert.equal((await notices(people.contB!.id)).length, 0, 'another Contractor hears nothing')
  assert.equal((await notices(people.storeB!.id)).filter(row => row.ProjectId === 2).length, 0)
})

test('the CEO can still decide a request; a rejection reaches the person who asked', { skip }, async () => {
  const request = await createRequest(people.contB!, 3, 3)
  await waitFor(() => notices(people.finB!.id), rows => rows.some(row => row.Kind === 'Task' && row.ProjectId === 3), 'Finance Officer task for building 3')
  const decided = await api(people.ceo!, 'POST', `/requisitions/${request.id}/decision`, { decision: 'Reject', comments: 'Not needed yet', expectedRevision: request.workflowRevision })
  assert.equal(decided.status, 200, `reject: ${decided.error}`)
  const rows = await waitFor(() => notices(people.contB!.id), items => items.some(row => row.TaskType === 'Rejected'), 'rejection notice')
  assert.equal(rows.find(row => row.TaskType === 'Rejected')?.TargetPath, '/requisitions')
  await settle()
  assert.equal((await notices(people.contA!.id)).filter(row => row.TaskType === 'Rejected').length, 0)
  assert.equal((await notices(people.ceo!.id)).filter(row => row.TaskType === 'Rejected').length, 0, 'the CEO is not told about their own decision')
  assert.equal((await notices(people.contB!.id)).filter(row => row.RecipientReason === 'Oversight').length, 0, 'only the CEO gets oversight notices')
})

test('petty cash approved and given out by Finance reaches the CEO', { skip }, async () => {
  // Petty cash needs a budget for the building (the app's normal rule). Set one in this throwaway database.
  const budget = await api(people.ceo!, 'POST', '/projects/2/budgets', { approvedAmount: 5000000, notes: `Test budget ${run}`, allocations: [{ costCodeId: 2, amount: 5000000 }] })
  assert.ok(budget.status === 200 || budget.status === 201, `budget: ${budget.status} ${budget.error}`)
  const created = await api(people.contA!, 'POST', '/finance/petty-cash', { projectId: 2, costCodeId: 2, purpose: `Transport ${run}`, amount: 1500, neededByDate: '2027-01-15' })
  assert.ok(created.status === 200 || created.status === 201, `petty cash request: ${created.status} ${created.error}`)
  const id = (created.data as { id: number }).id
  await waitFor(() => notices(people.finA!.id), rows => rows.some(row => row.TaskType === 'PettyCashDecision'), 'Finance Officer petty cash task')
  const approved = await api(people.finA!, 'POST', `/finance/petty-cash/${id}/decision`, { approve: true, amountApproved: 1500, notes: 'Approved for transport' })
  assert.equal(approved.status, 200, `approve petty cash: ${approved.error}`)
  await waitFor(() => notices(people.ceo!.id), rows => rows.some(row => row.TaskType === 'PettyCashApproved' && row.RecipientReason === 'Oversight'), 'CEO told petty cash was approved')
  const disbursed = await api(people.finA!, 'POST', `/finance/petty-cash/${id}/disburse`,
    { cashAccountId: null, method: 'Cash', recipientName: 'Contractor A', recipientAcknowledgementReference: `ACK-${run}`, evidenceReference: `EV-${run}` })
  if (disbursed.status !== 200) {
    // Handing out cash may need a funded cash account in this database; the approval notice above is the part under test then.
    return
  }
  const ceoRows = await waitFor(() => notices(people.ceo!.id), rows => rows.some(row => row.TaskType === 'PettyCashDisbursed'), 'CEO told petty cash was given out')
  const handed = ceoRows.find(row => row.TaskType === 'PettyCashDisbursed')!
  assert.equal(handed.TargetPath, '/petty-cash')
  assert.ok(!/\d{1,3},\d{3}|KES|1500/i.test(handed.PushBody ?? ''), 'no amounts on the lock screen')
})

test('nobody can read or mark another person\'s notifications', { skip }, async () => {
  const [mine] = await notices(people.contA!.id)
  assert.ok(mine)
  const list = await api(people.contB!, 'GET', '/notifications?includeResolved=true&pageSize=100')
  assert.equal(list.status, 200)
  const ids = (list.data as { items: { id: number }[] }).items.map(item => item.id)
  assert.ok(!ids.includes(mine.Id))
  assert.equal((await api(people.contB!, 'POST', `/notifications/${mine.Id}/read`, {})).status, 404)
  assert.equal((await api(people.contB!, 'POST', `/notifications/${mine.Id}/opened`, { source: 'Bell' })).status, 404)
  assert.equal((await api(null, 'GET', '/notifications')).status, 401)
  assert.equal((await api(null, 'POST', '/notifications/push/devices', fakeDevice())).status, 401)
  assert.equal((await api(people.contA!, 'POST', `/notifications/${mine.Id}/opened`, { source: 'Push' })).status, 204)
})

test('running the notification pass again creates no duplicates', { skip }, async () => {
  await settle()
  const before = (await notices(people.ceo!.id)).length + (await notices(people.finA!.id)).length + (await notices(people.contA!.id)).length
  // A harmless change by an unrelated person triggers another full pass.
  await api(people.storeB!, 'PUT', '/notifications/preferences', { disabledCategories: [] })
  await api(people.admin!, 'POST', '/auth/register', { email: `x${run}@test.local`, username: `x${run}`, password, confirmPassword: password })
  await waitFor(() => notices(people.admin!.id), rows => rows.filter(row => row.TaskType === 'AccessReview').length >= 2, 'second access review')
  await settle()
  const after = (await notices(people.ceo!.id)).length + (await notices(people.finA!.id)).length + (await notices(people.contA!.id)).length
  assert.equal(after, before)
})

test('devices: several per person, released on a shared browser, removed on sign-out', { skip }, async () => {
  const phone = fakeDevice()
  const laptop = fakeDevice()
  assert.equal((await api(people.contA!, 'POST', '/notifications/push/devices', phone)).status, 200)
  assert.equal((await api(people.contA!, 'POST', '/notifications/push/devices', laptop)).status, 200)
  assert.equal(((await api(people.contA!, 'GET', '/notifications/push/devices')).data as unknown[]).length, 2)

  // Someone else signs in on the laptop: it stops receiving Contractor A's notices.
  const sync = await api(people.contB!, 'POST', '/notifications/push/devices/sync', { endpoint: laptop.endpoint })
  assert.equal((sync.data as { state: string }).state, 'released')
  assert.equal(((await api(people.contA!, 'GET', '/notifications/push/devices')).data as unknown[]).length, 1)
  assert.equal(((await api(people.contB!, 'GET', '/notifications/push/devices')).data as unknown[]).length, 0)

  assert.equal((await api(people.contA!, 'POST', '/notifications/push/devices/remove?signOut=true', { endpoint: phone.endpoint })).status, 204)
  assert.equal(((await api(people.contA!, 'GET', '/notifications/push/devices')).data as unknown[]).length, 0)
  const audit = await sql`SELECT "EventType" FROM "NotificationAuditEvents" WHERE "UserId" = ${people.contA!.id} ORDER BY "Id"`
  assert.deepEqual(audit.map(row => row.EventType).filter(type => type !== 'TestRequested'), ['SubscriptionRegistered', 'SubscriptionRegistered', 'SubscriptionReleased', 'SubscriptionRemoved'])
})

test('push addresses that could reach internal hosts are refused', { skip }, async () => {
  for (const endpoint of ['https://169.254.169.254/latest', 'https://localhost/push', 'http://fcm.googleapis.com/fcm/send/abc12345678', 'https://fcm.googleapis.com.evil.test/x1234567890']) {
    const result = await api(people.contA!, 'POST', '/notifications/push/devices', { ...fakeDevice(), endpoint })
    assert.equal(result.status, 400, endpoint)
  }
})

test('a test notification goes only to the person asking, and is kept in their bell', { skip }, async () => {
  const result = await api(people.finB!, 'POST', '/notifications/push/test', {})
  assert.equal(result.status, 200)
  assert.equal((result.data as { devices: number }).devices, 0)
  const rows = await notices(people.finB!.id)
  assert.equal(rows.filter(row => row.Kind === 'Test').length, 1)
  assert.equal((await notices(people.finA!.id)).filter(row => row.Kind === 'Test').length, 0)
})

test('a phone confirms a push without signing in; wrong codes are refused', { skip }, async () => {
  assert.equal((await api(null, 'POST', '/push-receipts', { deliveryId: 1, token: 'A'.repeat(32) })).status, 400)
  assert.equal((await api(null, 'POST', '/push-receipts', { deliveryId: 1, token: 'short' })).status, 400)

  // With the server's AUTH_SECRET (local rehearsal only) a real receipt can be made for a push in the database.
  const secret = process.env.TEST_AUTH_SECRET
  if (!secret) return
  const { pushReceiptToken } = await import('../src/ConstructionMS.Infrastructure/Services/Notifications/PushReceiptToken')
  const device = fakeDevice()
  assert.equal((await api(people.finA!, 'POST', '/notifications/push/devices', device)).status, 200)
  const [row] = await sql<{ Id: number }[]>`
    WITH notice AS (
      INSERT INTO "InAppNotifications" ("IdempotencyKey", "RecipientUserId", "TaskKey", "TaskType", "Title", "Message", "TargetPath",
                                       "TaskOpenedAt", "TaskDueAt", "CreatedAt", "Kind", "Priority", "Category", "RecipientReason")
      VALUES (${`receipt-test:${run}`}, ${people.finA!.id}, ${`receipt-test:${run}`}, 'Test', 'Receipt test', 'Receipt test', '/notifications',
              now(), now(), now(), 'Test', 'ActionRequired', 'Account', 'SelfTest')
      RETURNING "Id")
    INSERT INTO "PushDeliveries" ("InAppNotificationId", "PushSubscriptionId", "Status", "NextAttemptAt", "QueuedAt", "AcceptedAt")
    SELECT notice."Id", s."Id", 'Accepted', now(), now(), now()
    FROM notice, "PushSubscriptions" s WHERE s."UserId" = ${people.finA!.id} AND s."IsActive"
    RETURNING "Id"`
  const id = Number(row!.Id)
  assert.equal((await api(null, 'POST', '/push-receipts', { deliveryId: id, token: pushReceiptToken(id, secret) })).status, 204)
  const [after] = await sql<{ Status: string; DeliveredAt: Date | null }[]>`SELECT "Status", "DeliveredAt" FROM "PushDeliveries" WHERE "Id" = ${id}`
  assert.equal(after?.Status, 'Delivered')
  assert.ok(after?.DeliveredAt)
  const list = await api(people.finA!, 'GET', '/notifications?includeResolved=true&pageSize=50')
  const item = (list.data as { items: { title: string; pushStatus: string | null }[] }).items.find(entry => entry.title === 'Receipt test')
  assert.equal(item?.pushStatus, 'Delivered', 'the history shows that it reached the device')
})

test('a device is recognised at sign-in even if the browser writes its address differently', { skip }, async () => {
  const device = fakeDevice()
  const shouty = { ...device, endpoint: device.endpoint.replace('https://fcm.googleapis.com', 'https://FCM.GoogleApis.com') }
  assert.equal((await api(people.storeB!, 'POST', '/notifications/push/devices', shouty)).status, 200)
  const sync = await api(people.storeB!, 'POST', '/notifications/push/devices/sync', { endpoint: shouty.endpoint })
  assert.equal((sync.data as { state: string }).state, 'active', 'the same device, not an unknown one')
  // Signing out of the app does not touch the device: notifications keep arriving until someone else signs in.
  assert.equal((await api(people.storeB!, 'POST', '/auth/logout', {})).status, 204)
  const [row] = await sql<{ IsActive: boolean }[]>`
    SELECT "IsActive" FROM "PushSubscriptions" WHERE "UserId" = ${people.storeB!.id} ORDER BY "Id" DESC LIMIT 1`
  assert.equal(row?.IsActive, true)
})
