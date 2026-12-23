/**
 * An Administrator can switch their session to work as the CEO and make the CEO's decisions: create and edit a
 * project, set its budget, approve a purchase order and blacklist a supplier. Every record keeps the Administrator's
 * own user. Other roles cannot switch. Needs a running app (TEST_BASE_URL) on a throwaway database
 * (TEST_DATABASE_URL). Never point this at production. Skipped when either is missing.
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
let ipCounter = 10

interface Person { id: number; cookie: string }
const people: Record<string, Person> = {}
interface Me { role: string; actualRole: string; availableRoles: string[]; canSwitchRoles: boolean }

const cookieOf = (response: Response) => (response.headers.getSetCookie?.() ?? []).map(item => item.split(';')[0]).join('; ')

async function api<T = never>(person: Person, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Cookie: person.cookie,
      'X-Forwarded-For': `10.33.${run.charCodeAt(0) % 200}.${ipCounter++ % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => null) as { data?: T; error?: { message?: string } | string } | null
  const error = typeof json?.error === 'string' ? json.error : json?.error?.message
  return { status: response.status, data: json?.data as T, error, cookie: cookieOf(response) }
}

async function createPerson(key: string, role: string): Promise<Person> {
  const username = `asceo${key}${run}`.toLowerCase()
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion", "EmailVerifiedAt")
    SELECT ${`As CEO ${key}`}, '0700000000', ${`${username}@test.local`}, ${username}, ${bcrypt.hashSync(password, 10)}, TRUE, now() - interval '2 days', "Id", 1, now()
    FROM "Roles" WHERE "RoleName" = ${role}
    RETURNING "Id"`
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Cookie: await trustedTestBrowser(baseUrl!, Number(row!.Id), username), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.34.${ipCounter++ % 250}.${run.charCodeAt(1) % 250}` },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200, `login ${key}`)
  return { id: Number(row!.Id), cookie: cookieOf(login) }
}

async function switchTo(person: Person, role: string) {
  const switched = await api<Me>(person, 'POST', '/auth/role-context', { role })
  if (switched.status === 200) person.cookie = switched.cookie
  return switched
}

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

before(async () => {
  if (skip) return
  sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} })
  people.admin = await createPerson('ad', 'Administrator')
  people.finance = await createPerson('fo', 'Finance Officer')
  people.contractor = await createPerson('ct', 'Contractor')
  people.ceo = await createPerson('ceo', 'CEO')
})

after(async () => { if (sql) await sql.end({ timeout: 5 }) })

test('an Administrator works as the CEO and makes the CEO decisions under their own name', { skip }, async () => {
  const admin = people.admin!, finance = people.finance!, contractor = people.contractor!

  const me = await api<Me>(admin, 'GET', '/auth/me')
  assert.deepEqual([me.data.role, me.data.availableRoles, me.data.canSwitchRoles], ['Administrator', ['Administrator', 'CEO'], false])
  const project = { name: `As CEO ${run}`, location: 'Kitengela', budget: 0, startDate: inDays(-10), endDate: null, status: 'Active' }
  assert.equal((await api(admin, 'POST', '/projects', project)).status, 403, 'as Administrator, projects stay with the CEO')

  assert.equal((await switchTo(admin, 'Finance Officer')).status, 403, 'an Administrator can only work as the CEO')
  assert.equal((await switchTo(finance, 'CEO')).status, 403, 'other roles cannot switch')
  const switched = await switchTo(admin, 'CEO')
  assert.equal(switched.status, 200, `switch: ${switched.error}`)
  const asCeo = await api<Me>(admin, 'GET', '/auth/me')
  assert.deepEqual([asCeo.data.role, asCeo.data.actualRole], ['CEO', 'Administrator'])

  // Projects: create and edit.
  const created = await api<{ id: number }>(admin, 'POST', '/projects', project)
  assert.equal(created.status, 201, `create project: ${created.error}`)
  const projectId = created.data.id
  const edited = await api<{ location: string }>(admin, 'PATCH', `/projects/${projectId}`,
    { name: project.name, location: 'Athi River', startDate: project.startDate, endDate: null, status: 'Active' })
  assert.equal(edited.status, 200, `edit project: ${edited.error}`)
  assert.equal(edited.data.location, 'Athi River')

  // Budget, then a purchase order approved by the Administrator as CEO.
  const area = await api<{ id: number }>(admin, 'POST', `/projects/${projectId}/cost-codes`, { code: 'GEN', name: 'General' })
  assert.equal(area.status, 201, `area: ${area.error}`)
  // A new project starts with its first budget version; the revision builds on it.
  const summary = await api<{ currentBudget: { id: number } | null }>(admin, 'GET', `/projects/${projectId}/summary`)
  const budget = await api<{ approvalSource: string }>(admin, 'POST', `/projects/${projectId}/budgets`, {
    approvedAmount: 900000, notes: null, allocations: [{ costCodeId: area.data.id, amount: 900000 }],
    expectedBudgetId: summary.data.currentBudget?.id ?? 0,
  })
  assert.equal(budget.status, 201, `budget: ${budget.error}`)
  assert.equal(budget.data.approvalSource, 'AdministratorApproval', 'a budget set while working as the CEO is still the Administrator\'s')
  for (const person of [finance, contractor]) {
    await sql`INSERT INTO "UserProjectAssignments" ("UserId", "ProjectId", "AssignedByUserId", "IsActive", "CreatedAt")
              VALUES (${person.id}, ${projectId}, NULL, TRUE, now())`
  }
  // Contractors add missing products directly, but only for an assigned project.
  const path = '/material-catalog-requests/for-requisition'
  const product = { projectId, name: `Cement ${run}`, category: 'Cement & binders', unit: 'bags' }
  assert.equal((await api(finance, 'POST', path, product)).status, 403)
  assert.equal((await api(contractor, 'POST', path, { ...product, projectId: 1 })).status, 403)
  const material = await api<{ id: number; requiresTechnicalAcceptance: boolean }>(contractor, 'POST', path, product)
  assert.equal(material.status, 201, material.error)
  assert.equal(material.data.requiresTechnicalAcceptance, true)
  assert.equal((await api(contractor, 'POST', path, { ...product, unit: 'Bag' })).status, 409)
  const pending = await sql`SELECT "Id" FROM "MaterialCatalogRequests" WHERE "ProjectId" = ${projectId}`
  assert.equal(pending.length, 0)
  const events = await sql`SELECT "ActorUserId" FROM "ControlEvents" WHERE "EventType" = 'MaterialAddedByContractor'
    AND "ProjectId" = ${projectId} AND "EntityId" = ${material.data.id}`
  assert.equal(events.length, 1)
  assert.equal(Number(events[0]!.ActorUserId), contractor.id)
  const [supplier] = await sql<{ Id: number }[]>`
    INSERT INTO "Suppliers" ("Name", "IsBlacklisted", "CreatedAt") VALUES (${`Hardware ${run}`}, FALSE, now()) RETURNING "Id"`
  // A contractor can enter paperwork after the dates on it.
  const neededByDate = inDays(-3)
  const expectedDeliveryDate = inDays(-2)
  const request = await api<{ id: number; workflowRevision: number; neededByDate: string }>(contractor, 'POST', '/requisitions', {
    projectId, materialId: material.data.id, costCodeId: area.data.id, quantity: 40, quantityUnit: null,
    neededByDate, purpose: 'Foundation', notes: null,
  })
  assert.equal(request.status, 201, `request: ${request.error}`)
  assert.equal(request.data.neededByDate, neededByDate)
  const decided = await api(admin, 'POST', `/requisitions/${request.data.id}/decision`,
    { decision: 'Approve', comments: null, expectedRevision: request.data.workflowRevision })
  assert.equal(decided.status, 200, `request decision: ${decided.error}`)
  const order = await api<{ id: number; expectedDeliveryDate: string }>(finance, 'POST', '/purchase-orders/place', {
    requisitionId: request.data.id, supplierId: Number(supplier!.Id), unitPrice: 850, expectedDeliveryDate,
    deliveryLocation: null, supplierReference: null, notes: null,
  })
  assert.equal(order.status, 201, `order: ${order.error}`)
  assert.equal(order.data.expectedDeliveryDate, expectedDeliveryDate)
  const approved = await api<{ status: string }>(admin, 'POST', `/purchase-orders/${order.data.id}/approve`, {})
  assert.equal(approved.status, 200, `approval: ${approved.error}`)
  assert.equal(approved.data.status, 'Issued')
  const [row] = await sql<{ ApprovedByUserId: number }[]>`SELECT "ApprovedByUserId" FROM "PurchaseOrders" WHERE "Id" = ${order.data.id}`
  assert.equal(Number(row!.ApprovedByUserId), admin.id, 'the approval is recorded under the Administrator')

  // Every record names the Administrator's role, never the CEO's.
  const roles = await sql<{ Source: string; ActorRole: string }[]>`
    SELECT 'request' AS "Source", "ActorRole" FROM "RequisitionApprovalEvents" WHERE "ActorUserId" = ${admin.id}
    UNION ALL SELECT 'order', "ActorRole" FROM "PurchaseOrderEvents" WHERE "ActorUserId" = ${admin.id}
    UNION ALL SELECT 'control', "ActorRole" FROM "ControlEvents" WHERE "ActorUserId" = ${admin.id}`
  assert.ok(roles.some(item => item.Source === 'request') && roles.some(item => item.Source === 'order'), JSON.stringify(roles))
  assert.deepEqual([...new Set(roles.map(item => item.ActorRole))], ['Administrator'], JSON.stringify(roles))
  const progress = await api<{ progress: { steps: { key: string; role: string | null }[] } }>(finance, 'GET', `/requisitions/${request.data.id}`)
  assert.equal(progress.status, 200)

  // Buying: suppliers.
  const blacklisted = await api(admin, 'PATCH', `/suppliers/${supplier!.Id}/blacklist`, { isBlacklisted: true })
  assert.equal(blacklisted.status, 200, `blacklist: ${blacklisted.error}`)

  // The CEO hears about the budget the Administrator set.
  let notices = 0
  const until = Date.now() + 20_000
  while (Date.now() < until && notices === 0) {
    notices = (await sql<{ Count: number }[]>`SELECT count(*)::int AS "Count" FROM "InAppNotifications"
      WHERE "RecipientUserId" = ${people.ceo!.id} AND "TaskType" = 'BudgetRevised' AND "ProjectId" = ${projectId}`)[0]!.Count
    if (notices === 0) await new Promise(resolve => setTimeout(resolve, 400))
  }
  assert.equal(notices, 1, 'the CEO is told about the budget')

  // Back to the Administrator's own workspace.
  assert.equal((await switchTo(admin, 'Administrator')).status, 200)
  assert.equal((await api(admin, 'POST', '/projects', { ...project, name: `Again ${run}` })).status, 403)
})
