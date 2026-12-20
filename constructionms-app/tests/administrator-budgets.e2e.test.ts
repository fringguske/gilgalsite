/**
 * The Administrator adds budget areas and revises project budgets through the real API and database. Each revision is
 * recorded as the Administrator's (never as a CEO approval) and the CEO is notified of it. Needs a running app
 * (TEST_BASE_URL) on a throwaway database (TEST_DATABASE_URL) with upgrade-administrator-budgets.sql applied. Never
 * point this at production. Skipped when either is missing. It creates its own building and users.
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
let generalId = 0
let ipCounter = 10

interface Person { id: number; cookie: string }
const people: Record<string, Person> = {}

interface Budget { id: number; approvedAmount: number; approvalSource: string; approvedByUserName: string | null }

async function api<T = never>(person: Person, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Cookie: person.cookie,
      'X-Forwarded-For': `10.31.${run.charCodeAt(0) % 200}.${ipCounter++ % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => null) as { data?: T; error?: { message?: string } | string } | null
  const error = typeof json?.error === 'string' ? json.error : json?.error?.message
  return { status: response.status, data: json?.data as T, error }
}

async function createPerson(key: string, role: string, projectIds: number[]): Promise<Person> {
  const username = `bud${key}${run}`.toLowerCase()
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion", "EmailVerifiedAt")
    SELECT ${`Budgets ${key}`}, '0700000000', ${`${username}@test.local`}, ${username}, ${bcrypt.hashSync(password, 10)}, TRUE, now() - interval '2 days', "Id", 1, now()
    FROM "Roles" WHERE "RoleName" = ${role}
    RETURNING "Id"`
  const id = Number(row!.Id)
  for (const project of projectIds) {
    await sql`INSERT INTO "UserProjectAssignments" ("UserId", "ProjectId", "AssignedByUserId", "IsActive", "CreatedAt")
              VALUES (${id}, ${project}, NULL, TRUE, now() - interval '2 days')`
  }
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Cookie: await trustedTestBrowser(baseUrl!, Number(row!.Id), username), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.32.${ipCounter++ % 250}.${run.charCodeAt(1) % 250}` },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200, `login ${key}`)
  return { id, cookie: (login.headers.getSetCookie?.() ?? []).map(item => item.split(';')[0]).join('; ') }
}

async function budgetNotices(recipientId: number) {
  return sql<{ TargetPath: string; Message: string }[]>`
    SELECT "TargetPath", "Message" FROM "InAppNotifications"
    WHERE "RecipientUserId" = ${recipientId} AND "TaskType" = 'BudgetRevised' AND "ProjectId" = ${projectId}
    ORDER BY "Id"`
}

before(async () => {
  if (skip) return
  sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} })
  const [project] = await sql<{ Id: number }[]>`
    INSERT INTO "Projects" ("Name", "Location", "Budget", "StartDate", "Status", "CreatedAt")
    VALUES (${`Budgets rehearsal ${run}`}, NULL, 0, current_date - 30, 'Active', now()) RETURNING "Id"`
  projectId = Number(project!.Id)
  const [code] = await sql<{ Id: number }[]>`
    INSERT INTO "CostCodes" ("ProjectId", "Code", "Name", "IsActive", "CreatedAt")
    VALUES (${projectId}, 'GENERAL', 'General construction', TRUE, now()) RETURNING "Id"`
  generalId = Number(code!.Id)
  people.admin = await createPerson('ad', 'Administrator', [])
  people.ceo = await createPerson('ceo', 'CEO', [])
  people.finance = await createPerson('fo', 'Finance Officer', [projectId])
})

after(async () => { if (sql) await sql.end({ timeout: 5 }) })

test('the Administrator adds budget areas and revises budgets, and the CEO is told', { skip }, async () => {
  const admin = people.admin!
  const ceo = people.ceo!

  const summary = await api<{ canViewFinancials: boolean; currentBudget: Budget | null }>(admin, 'GET', `/projects/${projectId}/summary`)
  assert.equal(summary.status, 200)
  assert.equal(summary.data.canViewFinancials, true, 'the Administrator sees the budget')
  assert.equal(summary.data.currentBudget, null)

  const area = await api<{ id: number; code: string }>(admin, 'POST', `/projects/${projectId}/cost-codes`, { code: 'ROOF', name: 'Roofing' })
  assert.equal(area.status, 201, `budget area: ${area.error}`)
  const roofId = area.data.id

  const first = await api<Budget>(admin, 'POST', `/projects/${projectId}/budgets`, {
    approvedAmount: 500000, notes: 'Opening budget', expectedBudgetId: 0,
    allocations: [{ costCodeId: generalId, amount: 300000 }, { costCodeId: roofId, amount: 200000 }],
  })
  assert.equal(first.status, 201, `first budget: ${first.error}`)
  assert.equal(first.data.approvalSource, 'AdministratorApproval')
  assert.equal(first.data.approvedByUserName, 'Budgets ad')

  const second = await api<Budget>(admin, 'POST', `/projects/${projectId}/budgets`, {
    approvedAmount: 650000, notes: 'Roof costs rose', expectedBudgetId: first.data.id,
    allocations: [{ costCodeId: generalId, amount: 300000 }, { costCodeId: roofId, amount: 350000 }],
  })
  assert.equal(second.status, 201, `revision: ${second.error}`)

  const stale = await api(admin, 'POST', `/projects/${projectId}/budgets`, {
    approvedAmount: 700000, expectedBudgetId: first.data.id, allocations: [{ costCodeId: generalId, amount: 700000 }],
  })
  assert.equal(stale.status, 409, 'a revision made against an old budget is refused')

  const rows = await sql<{ ApprovalSource: string; ApprovedByUserId: number; ApprovedAmount: string }[]>`
    SELECT "ApprovalSource", "ApprovedByUserId", "ApprovedAmount" FROM "ProjectBudgets" WHERE "ProjectId" = ${projectId} ORDER BY "Id"`
  assert.deepEqual(rows.map(row => [row.ApprovalSource, Number(row.ApprovedByUserId), Number(row.ApprovedAmount)]),
    [['AdministratorApproval', admin.id, 500000], ['AdministratorApproval', admin.id, 650000]])
  const [project] = await sql<{ Budget: string }[]>`SELECT "Budget" FROM "Projects" WHERE "Id" = ${projectId}`
  assert.equal(Number(project!.Budget), 650000)

  const history = await api<{ items: Budget[] }>(admin, 'GET', `/projects/${projectId}/budgets`)
  assert.equal(history.status, 200)
  assert.equal(history.data.items.length, 2)

  let notices: { TargetPath: string; Message: string }[] = []
  const until = Date.now() + 25_000
  while (Date.now() < until) {
    notices = await budgetNotices(ceo.id)
    if (notices.length >= 2) break
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  assert.equal(notices.length, 2, 'the CEO hears about each budget the Administrator sets')
  assert.ok(notices.every(notice => notice.TargetPath === `/projects?projectId=${projectId}&section=budget`))
  assert.ok(notices.some(notice => notice.Message.includes('KES 650,000.00')), notices.map(notice => notice.Message).join(' | '))

  // The CEO's own revision stays a CEO approval and does not notify the CEO.
  const byCeo = await api<Budget>(ceo, 'POST', `/projects/${projectId}/budgets`, {
    approvedAmount: 650000, expectedBudgetId: second.data.id,
    allocations: [{ costCodeId: generalId, amount: 300000 }, { costCodeId: roofId, amount: 350000 }],
  })
  assert.equal(byCeo.status, 201, `CEO revision: ${byCeo.error}`)
  assert.equal(byCeo.data.approvalSource, 'CEOApproval')
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal((await budgetNotices(ceo.id)).length, 2)

  // Unchanged: only the CEO creates projects, and the Finance Officer cannot change a budget.
  const project2 = await api(admin, 'POST', '/projects', { name: `Not allowed ${run}`, budget: 0, startDate: '2026-01-01', status: 'Active' })
  assert.equal(project2.status, 403)
  const byFinance = await api(people.finance!, 'POST', `/projects/${projectId}/budgets`, {
    approvedAmount: 1, expectedBudgetId: byCeo.data.id, allocations: [],
  })
  assert.equal(byFinance.status, 403)
})
