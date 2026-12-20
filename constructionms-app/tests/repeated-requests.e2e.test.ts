/**
 * A material request for the same thing as one still in progress: the form's check finds the earlier one, the new
 * one is recorded as a repeat, and the building's Finance Officer and the CEO are told. Needs a running app
 * (TEST_BASE_URL) on a throwaway database (TEST_DATABASE_URL). Never point this at production. Skipped otherwise.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import postgres from 'postgres'
import { trustedTestBrowser } from './trustedTestBrowser'

const baseUrl = process.env.TEST_BASE_URL?.replace(/\/$/, '')
const databaseUrl = process.env.TEST_DATABASE_URL
const skip = baseUrl && databaseUrl ? false : 'TEST_BASE_URL and TEST_DATABASE_URL are not set'
const password = 'Rehearsal-Pass-2026!'
const run = randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()
let sql: postgres.Sql
let projectId = 0
let costCodeId = 0
let cementId = 0
let ipCounter = 10

interface Person { id: number; cookie: string }
const people: Record<string, Person> = {}
interface Duplicate { id: number; reference: string; quantity: number; materialName: string }
interface Requisition { id: number; workflowRevision: number }

async function api<T = never>(person: Person, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Cookie: person.cookie,
      'X-Forwarded-For': `10.35.${run.charCodeAt(0) % 200}.${ipCounter++ % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => null) as { data?: T; error?: { message?: string } | string } | null
  const error = typeof json?.error === 'string' ? json.error : json?.error?.message
  return { status: response.status, data: json?.data as T, error }
}

async function createPerson(key: string, role: string, projectIds: number[]): Promise<Person> {
  const username = `rep${key}${run}`.toLowerCase()
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion", "EmailVerifiedAt")
    SELECT ${`Repeat ${key}`}, '0700000000', ${`${username}@test.local`}, ${username}, ${bcrypt.hashSync(password, 10)}, TRUE, now() - interval '2 days', "Id", 1, now()
    FROM "Roles" WHERE "RoleName" = ${role}
    RETURNING "Id"`
  const id = Number(row!.Id)
  for (const project of projectIds) {
    await sql`INSERT INTO "UserProjectAssignments" ("UserId", "ProjectId", "AssignedByUserId", "IsActive", "CreatedAt")
              VALUES (${id}, ${project}, NULL, TRUE, now() - interval '2 days')`
  }
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Cookie: await trustedTestBrowser(baseUrl!, Number(row!.Id), username), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.36.${ipCounter++ % 250}.${run.charCodeAt(1) % 250}` },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200, `login ${key}`)
  return { id, cookie: (login.headers.getSetCookie?.() ?? []).map(item => item.split(';')[0]).join('; ') }
}

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

before(async () => {
  if (skip) return
  sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} })
  const [project] = await sql<{ Id: number }[]>`
    INSERT INTO "Projects" ("Name", "Location", "Budget", "StartDate", "Status", "CreatedAt")
    VALUES (${`Repeat rehearsal ${run}`}, NULL, 1000000, current_date - 30, 'Active', now()) RETURNING "Id"`
  projectId = Number(project!.Id)
  const [code] = await sql<{ Id: number }[]>`
    INSERT INTO "CostCodes" ("ProjectId", "Code", "Name", "IsActive", "CreatedAt")
    VALUES (${projectId}, 'GENERAL', 'General construction', TRUE, now()) RETURNING "Id"`
  costCodeId = Number(code!.Id)
  const [material] = await sql<{ Id: number }[]>`
    INSERT INTO "Materials" ("Name", "Category", "Unit", "StandardPrice", "ReorderLevel", "CreatedAt")
    VALUES (${`Cement ${run}`}, 'Cement & concrete', 'bags', 0, 0, now()) RETURNING "Id"`
  cementId = Number(material!.Id)
  people.contractor = await createPerson('ct', 'Contractor', [projectId])
  people.finance = await createPerson('fo', 'Finance Officer', [projectId])
  people.otherFinance = await createPerson('fo2', 'Finance Officer', [])
  people.ceo = await createPerson('ceo', 'CEO', [])
})

after(async () => { if (sql) await sql.end({ timeout: 5 }) })

test('a request for the same thing as one still in progress is flagged, not blocked', { skip }, async () => {
  const { contractor, finance, otherFinance, ceo } = people as Record<string, Person>
  const ask = (quantity: number) => api<Requisition>(contractor!, 'POST', '/requisitions',
    { projectId, materialId: cementId, costCodeId, quantity, quantityUnit: null, neededByDate: inDays(7), purpose: null, notes: null })
  const check = (quantity: number) => api<Duplicate[]>(contractor!, 'GET',
    `/requisitions/open-duplicates?projectId=${projectId}&materialId=${cementId}&quantity=${quantity}`)

  assert.deepEqual((await check(40)).data, [], 'nothing asked for yet')
  const first = await ask(40)
  assert.equal(first.status, 201, `first request: ${first.error}`)
  const found = await check(40)
  assert.equal(found.status, 200)
  assert.deepEqual(found.data.map(item => [item.id, item.reference, item.quantity]), [[first.data.id, `REQ-${first.data.id}`, 40]])
  assert.deepEqual((await check(41)).data, [], 'a different quantity is a different request')

  const second = await ask(40)
  assert.equal(second.status, 201, 'a repeat is not blocked')
  const events = await sql<{ RequisitionId: number; Details: { RepeatOf: number[] } }[]>`
    SELECT "RequisitionId", "DetailsJson" AS "Details" FROM "ControlEvents" WHERE "EventType" = 'RequisitionRepeated' AND "ProjectId" = ${projectId}`
  assert.equal(events.length, 1)
  assert.equal(Number(events[0]!.RequisitionId), second.data.id)
  assert.deepEqual(events[0]!.Details.RepeatOf, [first.data.id])
  await ask(41)
  assert.equal((await sql`SELECT 1 FROM "ControlEvents" WHERE "EventType" = 'RequisitionRepeated' AND "ProjectId" = ${projectId}`).length, 1,
    'a different quantity is not a repeat')

  const notices = async (personId: number) => sql<{ Message: string; Priority: string }[]>`
    SELECT "Message", "Priority" FROM "InAppNotifications" WHERE "RecipientUserId" = ${personId} AND "TaskType" = 'RequisitionRepeated'
      AND "ProjectId" = ${projectId}`
  let financeNotices: { Message: string; Priority: string }[] = []
  let ceoNotices: { Message: string; Priority: string }[] = []
  const until = Date.now() + 25_000
  while (Date.now() < until) {
    financeNotices = await notices(finance!.id)
    ceoNotices = await notices(ceo!.id)
    if (financeNotices.length && ceoNotices.length) break
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  assert.equal(financeNotices.length, 1, 'the building\'s Finance Officer is told')
  assert.match(financeNotices[0]!.Message, new RegExp(`REQ-${second.data.id} asks for 40 bags of Cement ${run}, like REQ-${first.data.id}, which is still in progress`))
  assert.equal(financeNotices[0]!.Priority, 'ActionRequired')
  assert.equal(ceoNotices.length, 1, 'the CEO is told')
  assert.equal((await notices(otherFinance!.id)).length, 0, 'a Finance Officer of another building is not')

  // A rejected request is finished: it no longer counts as open. (Rejected by the CEO: a Finance Officer's rejection
  // would notify every CEO in the shared test database, which other tests count.)
  const rejected = await api(ceo!, 'POST', `/requisitions/${first.data.id}/decision`,
    { decision: 'Reject', comments: 'Already covered by the other request', expectedRevision: first.data.workflowRevision })
  assert.equal(rejected.status, 200, `reject: ${rejected.error}`)
  assert.deepEqual((await check(40)).data.map(item => item.id), [second.data.id])
})
