/**
 * Fuel receipts through the real API and database: the Finance Officer records fuel for a vehicle against one
 * building, it leaves the cash account as its own cashbook line, counts as spent, and the CEO is told. Needs a
 * running app (TEST_BASE_URL) on a throwaway database (TEST_DATABASE_URL) with upgrade-fuel-receipts.sql applied.
 * Never point this at production. Skipped when either is missing. It creates its own building, users and vehicles.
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
let ipCounter = 10

interface Person { id: number; cookie: string }
const people: Record<string, Person> = {}

async function api<T = never>(person: Person, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Cookie: person.cookie,
      'X-Forwarded-For': `10.19.${run.charCodeAt(0) % 200}.${ipCounter++ % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => null) as { data?: T; error?: { message?: string } | string } | null
  const error = typeof json?.error === 'string' ? json.error : json?.error?.message
  return { status: response.status, data: json?.data as T, error }
}

async function createPerson(key: string, role: string, projectIds: number[]): Promise<Person> {
  const username = `fuel${key}${run}`.toLowerCase()
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion", "EmailVerifiedAt")
    SELECT ${`Fuel ${key}`}, '0700000000', ${`${username}@test.local`}, ${username}, ${bcrypt.hashSync(password, 10)}, TRUE, now() - interval '2 days', "Id", 1, now()
    FROM "Roles" WHERE "RoleName" = ${role}
    RETURNING "Id"`
  const id = Number(row!.Id)
  for (const project of projectIds) {
    await sql`INSERT INTO "UserProjectAssignments" ("UserId", "ProjectId", "AssignedByUserId", "IsActive", "CreatedAt")
              VALUES (${id}, ${project}, NULL, TRUE, now() - interval '2 days')`
  }
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Cookie: await trustedTestBrowser(baseUrl!, Number(row!.Id), username), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.18.${ipCounter++ % 250}.${run.charCodeAt(1) % 250}` },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200, `login ${key}`)
  return { id, cookie: (login.headers.getSetCookie?.() ?? []).map(item => item.split(';')[0]).join('; ') }
}

const nairobiDay = (daysAgo: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi' }).format(new Date(Date.now() - daysAgo * 86_400_000))

interface FuelReceipt { id: number; fuelNumber: string; transactionCost: number; kmSincePrevious: number | null; kmPerLitre: number | null; flags: string[] }

before(async () => {
  if (skip) return
  sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} })
  const [project] = await sql<{ Id: number }[]>`
    INSERT INTO "Projects" ("Name", "Location", "Budget", "StartDate", "Status", "CreatedAt")
    VALUES (${`Fuel rehearsal ${run}`}, NULL, 100000, current_date - 30, 'Active', now())
    RETURNING "Id"`
  projectId = Number(project!.Id)
  people.finance = await createPerson('fo', 'Finance Officer', [projectId])
  people.otherFinance = await createPerson('fo2', 'Finance Officer', [])
  people.ceo = await createPerson('ceo', 'CEO', [])
})

after(async () => { if (sql) await sql.end({ timeout: 5 }) })

test('a fuel receipt leaves the cash account, counts as spent and reaches the CEO', { skip }, async () => {
  const finance = people.finance!, ceo = people.ceo!
  const account = `Fuel cash ${run}`
  const topUp = await api(finance, 'POST', '/finance/cash-top-ups', { projectId, cashAccountName: account, amount: 30000, method: 'Cash' })
  assert.equal(topUp.status, 201, `top-up: ${topUp.error}`)
  const [{ Id: accountId }] = await sql<{ Id: number }[]>`SELECT "Id" FROM "CashAccounts" WHERE "Name" = ${account}`

  const vehicle = await api<{ id: number; registrationNumber: string }>(finance, 'POST', '/fuel/vehicles',
    { registrationNumber: `k${run.slice(0, 2)} ${run.slice(2)}m`, name: 'Tipper lorry', ownership: 'Company', ownerName: null })
  assert.equal(vehicle.status, 201, `vehicle: ${vehicle.error}`)
  assert.equal(vehicle.data.registrationNumber, `K${run.slice(0, 2)} ${run.slice(2)}M`)
  const again = await api(finance, 'POST', '/fuel/vehicles', { registrationNumber: `K${run}M`, name: null, ownership: 'Company', ownerName: null })
  assert.equal(again.status, 409, 'the same registration written differently is refused')

  const receipt = (over: Record<string, unknown>) => ({
    vehicleId: vehicle.data.id, projectId, stationName: 'Rubis Kitengela', receiptNumber: `F${run}1`, purchasedOn: nairobiDay(2),
    litres: 40, pricePerLitre: 180, amount: 7200, odometerKm: 10000, method: 'MPesa', mpesaChannel: 'Till', transactionCost: null,
    externalReference: 'TLK2X9ABC', cashAccountId: Number(accountId), notes: null, ...over,
  })
  const first = await api<FuelReceipt>(finance, 'POST', '/fuel/receipts', receipt({}))
  assert.equal(first.status, 201, `first receipt: ${first.error}`)
  assert.equal(first.data.transactionCost, 0, 'a Till starts with no charge')

  assert.equal((await api(finance, 'POST', '/fuel/receipts', receipt({ receiptNumber: `f-${run}1`, stationName: 'RUBIS kitengela' }))).status, 409,
    'the same station receipt cannot be recorded twice')
  assert.equal((await api(finance, 'POST', '/fuel/receipts', receipt({ receiptNumber: `F${run}x`, amount: 7600 }))).status, 400,
    'the total must agree with litres × price')
  assert.equal((await api(finance, 'POST', '/fuel/receipts', receipt({ receiptNumber: `F${run}y` }))).status, 201,
    'a different receipt number from the same station is fine')
  assert.equal((await api(people.otherFinance!, 'POST', '/fuel/receipts', receipt({ receiptNumber: `F${run}z` }))).status, 403,
    'only an officer assigned to the building records for it')
  assert.equal((await api(ceo, 'POST', '/fuel/receipts', receipt({ receiptNumber: `F${run}w` }))).status, 403, 'the CEO reads, not records')

  const second = await api<FuelReceipt>(finance, 'POST', '/fuel/receipts',
    receipt({ receiptNumber: `F${run}2`, purchasedOn: nairobiDay(1), odometerKm: 10400, mpesaChannel: 'Paybill', stationName: 'Shell Athi River' }))
  assert.equal(second.status, 201, `second receipt: ${second.error}`)
  assert.equal(second.data.kmSincePrevious, 400)
  assert.equal(second.data.kmPerLitre, 10)
  assert.ok(second.data.transactionCost > 0, 'a Paybill payment carries the standard charge')

  const ledger = await sql<{ EntryType: string; AmountDelta: string }[]>`
    SELECT "EntryType", "AmountDelta"::text FROM "CashLedgerEntries" WHERE "CashAccountId" = ${accountId} ORDER BY "Id"`
  assert.deepEqual(ledger.map(row => row.EntryType), ['BudgetRelease', 'FuelPurchase', 'FuelPurchase', 'FuelPurchase', 'TransactionCost'])
  const [{ Balance }] = await sql<{ Balance: string }[]>`SELECT "Balance"::text FROM "CashAccounts" WHERE "Id" = ${accountId}`
  assert.equal(Number(Balance), 30000 - 3 * 7200 - second.data.transactionCost)

  const book = await api<{ projects: { projectId: number; fuelSpent: number; transactionCosts: number; totalUsed: number }[] }>(finance, 'GET', '/finance/cash-book')
  const building = book.data.projects.find(item => item.projectId === projectId)!
  assert.equal(building.fuelSpent, 3 * 7200)
  assert.equal(building.transactionCosts, second.data.transactionCost)
  assert.equal(building.totalUsed, 3 * 7200 + second.data.transactionCost)

  const month = nairobiDay(1).slice(0, 7)
  const statement = await api<{ movements: { description: string; kind: string; sourceType: string | null }[] }>(finance, 'GET',
    `/finance/cash-book/statement?month=${month}&projectId=${projectId}&cashAccountId=${accountId}`)
  const fuelLines = statement.data.movements.filter(row => row.kind === 'Fuel')
  assert.ok(fuelLines.length >= 1 && fuelLines.every(row => row.sourceType === 'FuelReceipt' && row.description.startsWith('Fuel for ')))

  const list = await api<{ items: FuelReceipt[]; totals: { fills: number } }>(ceo, 'GET', `/fuel/receipts?month=${month}&projectId=${projectId}`)
  assert.equal(list.status, 200)
  assert.ok(list.data.items.some(item => item.id === second.data.id))
  const hidden = await api<{ items: FuelReceipt[] }>(people.otherFinance!, 'GET', `/fuel/receipts?month=${month}&projectId=${projectId}`)
  assert.equal(hidden.data.items.length, 0, 'an officer not on the building does not see its fuel')

  const until = Date.now() + 25_000
  let notices: { TargetPath: string; Message: string }[] = []
  while (Date.now() < until) {
    notices = await sql<{ TargetPath: string; Message: string }[]>`
      SELECT "TargetPath", "Message" FROM "InAppNotifications" WHERE "RecipientUserId" = ${ceo.id} AND "TaskType" = 'FuelReceiptRecorded'`
    if (notices.length >= 3) break
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  assert.equal(notices.length, 3, 'the CEO hears about each receipt')
  assert.ok(notices.every(notice => notice.TargetPath === '/fuel' && notice.Message.includes('of fuel for')))
  const [{ Count }] = await sql<{ Count: number }[]>`
    SELECT count(*)::int AS "Count" FROM "InAppNotifications" WHERE "RecipientUserId" = ${finance.id} AND "TaskType" = 'FuelReceiptRecorded'`
  assert.equal(Count, 0, 'the officer is not told about their own receipt')
})
