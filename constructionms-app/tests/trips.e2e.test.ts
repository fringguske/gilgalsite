/**
 * Lorry loads through the real API and database: a request in trips, an order priced per tonne and one per trip,
 * deliveries with the tonnes on their delivery notes (into stock), and invoices with the invoice tonnes. Needs a
 * running app (TEST_BASE_URL) on a throwaway database (TEST_DATABASE_URL) with upgrade-trips.sql applied. Never
 * point this at production. Skipped when either is missing. It creates its own building, users and supplier.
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
let supplierId = 0
let ballastId = 0
let hardcoreId = 0
let cementId = 0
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
      'X-Forwarded-For': `10.29.${run.charCodeAt(0) % 200}.${ipCounter++ % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => null) as { data?: T; error?: { message?: string } | string } | null
  const error = typeof json?.error === 'string' ? json.error : json?.error?.message
  return { status: response.status, data: json?.data as T, error }
}

async function createPerson(key: string, role: string, projectIds: number[]): Promise<Person> {
  const username = `trip${key}${run}`.toLowerCase()
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId", "CredentialVersion", "EmailVerifiedAt")
    SELECT ${`Trips ${key}`}, '0700000000', ${`${username}@test.local`}, ${username}, ${bcrypt.hashSync(password, 10)}, TRUE, now() - interval '2 days', "Id", 1, now()
    FROM "Roles" WHERE "RoleName" = ${role}
    RETURNING "Id"`
  const id = Number(row!.Id)
  for (const project of projectIds) {
    await sql`INSERT INTO "UserProjectAssignments" ("UserId", "ProjectId", "AssignedByUserId", "IsActive", "CreatedAt")
              VALUES (${id}, ${project}, NULL, TRUE, now() - interval '2 days')`
  }
  const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { Cookie: await trustedTestBrowser(baseUrl!, Number(row!.Id), username), 'Content-Type': 'application/json', 'X-Forwarded-For': `10.28.${ipCounter++ % 250}.${run.charCodeAt(1) % 250}` },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(login.status, 200, `login ${key}`)
  return { id, cookie: (login.headers.getSetCookie?.() ?? []).map(item => item.split(';')[0]).join('; ') }
}

async function material(name: string, unit: string): Promise<number> {
  const [row] = await sql<{ Id: number }[]>`
    INSERT INTO "Materials" ("Name", "Category", "Unit", "StandardPrice", "ReorderLevel", "CreatedAt")
    VALUES (${`${name} ${run}`}, 'Aggregates & masonry', ${unit}, 0, 0, now()) RETURNING "Id"`
  return Number(row!.Id)
}

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

before(async () => {
  if (skip) return
  sql = postgres(databaseUrl!, { max: 2, onnotice: () => {} })
  const [project] = await sql<{ Id: number }[]>`
    INSERT INTO "Projects" ("Name", "Location", "Budget", "StartDate", "Status", "CreatedAt")
    VALUES (${`Trips rehearsal ${run}`}, NULL, 1000000, current_date - 30, 'Active', now()) RETURNING "Id"`
  projectId = Number(project!.Id)
  const [code] = await sql<{ Id: number }[]>`
    INSERT INTO "CostCodes" ("ProjectId", "Code", "Name", "IsActive", "CreatedAt")
    VALUES (${projectId}, 'GENERAL', 'General construction', TRUE, now()) RETURNING "Id"`
  costCodeId = Number(code!.Id)
  const [supplier] = await sql<{ Id: number }[]>`
    INSERT INTO "Suppliers" ("Name", "IsBlacklisted", "CreatedAt") VALUES (${`Quarry ${run}`}, FALSE, now()) RETURNING "Id"`
  supplierId = Number(supplier!.Id)
  ballastId = await material('Ballast', 'tonnes')
  hardcoreId = await material('Hardcore', 'tonnes')
  cementId = await material('Cement', 'bags')
  people.contractor = await createPerson('ct', 'Contractor', [projectId])
  people.finance = await createPerson('fo', 'Finance Officer', [projectId])
  people.ceo = await createPerson('ceo', 'CEO', [])
  people.store = await createPerson('sk', 'Storekeeper', [projectId])
  // Orders are approved against the building's budget.
  const budget = await api(people.ceo, 'POST', `/projects/${projectId}/budgets`,
    { approvedAmount: 1000000, notes: 'Rehearsal budget', allocations: [{ costCodeId, amount: 1000000 }], expectedBudgetId: 0 })
  assert.ok(budget.status === 200 || budget.status === 201, `budget: ${budget.status} ${budget.error}`)
})

after(async () => { if (sql) await sql.end({ timeout: 5 }) })

interface Requisition { id: number; workflowRevision: number; materialUnit: string; stockUnit: string; quantityUnit: string | null }
interface OrderLine { quantity: number; materialUnit: string; unitPrice: number; priceBasis: string | null; pricePerTonne: number | null; receivedTonnes: number | null }
interface Order { id: number; status: string; lines: OrderLine[] }
interface Invoice { status: string; tonnes: number | null; deliveredTonnes: number | null; matchNotes: string | null; quantityMatches: boolean; priceMatches: boolean; amountMatches: boolean }

test('lorry loads are asked for in trips and paid by the tonnes on the invoice', { skip }, async () => {
  const { contractor, finance, ceo, store } = people as Record<string, Person>
  const ask = (materialId: number, quantity: number, quantityUnit: string | null) => api<Requisition>(contractor!, 'POST', '/requisitions',
    { projectId, materialId, costCodeId, quantity, quantityUnit, neededByDate: inDays(7), purpose: 'Slab', notes: null })

  assert.equal((await ask(cementId, 2, 'Trips')).status, 400, 'only materials in tonnes come in trips')
  assert.equal((await ask(ballastId, 2.5, 'Trips')).status, 400, 'trips are whole lorry loads')
  const tonnes = await ask(ballastId, 17.5, null)
  assert.equal(tonnes.status, 201, `tonnes request: ${tonnes.error}`)
  assert.equal(tonnes.data.materialUnit, 'tonnes', 'asking in tonnes still works')
  const ballast = await ask(ballastId, 2, 'Trips')
  assert.equal(ballast.status, 201, `ballast in trips: ${ballast.error}`)
  assert.deepEqual([ballast.data.materialUnit, ballast.data.stockUnit, ballast.data.quantityUnit], ['trips', 'tonnes', 'Trips'])
  const hardcore = await ask(hardcoreId, 3, 'Trips')
  for (const request of [ballast, hardcore]) {
    const decided = await api(finance!, 'POST', `/requisitions/${request.data.id}/decision`, { decision: 'Approve', comments: null, expectedRevision: request.data.workflowRevision })
    assert.equal(decided.status, 200, `decision: ${decided.error}`)
  }

  const place = (requisitionId: number, extra: Record<string, unknown>) => api<Order>(finance!, 'POST', '/purchase-orders/place',
    { requisitionId, supplierId, expectedDeliveryDate: inDays(7), deliveryLocation: null, supplierReference: null, notes: null, ...extra })
  assert.equal((await place(ballast.data.id, { unitPrice: 15300 })).status, 400, 'an order in trips says per trip or per tonne')
  const perTonne = await place(ballast.data.id, { unitPrice: 1, priceBasis: 'PerTonne', pricePerTonne: 900, estimatedTonnesPerTrip: 17 })
  assert.equal(perTonne.status, 201, `per tonne order: ${perTonne.error}`)
  assert.deepEqual([perTonne.data.lines[0]!.quantity, perTonne.data.lines[0]!.materialUnit, perTonne.data.lines[0]!.unitPrice], [2, 'trips', 15300],
    'priced per tonne, the order carries the estimate per trip')
  const perTrip = await place(hardcore.data.id, { unitPrice: 4000, priceBasis: 'PerTrip' })
  assert.equal(perTrip.status, 201, `per trip order: ${perTrip.error}`)
  for (const order of [perTonne, perTrip]) {
    const approved = await api<Order>(ceo!, 'POST', `/purchase-orders/${order.data.id}/approve`, {})
    assert.equal(approved.status, 200, `CEO approval: ${approved.error}`)
    assert.equal(approved.data.status, 'Issued')
  }

  const stock = async () => Number((await sql<{ Q: string }[]>`SELECT coalesce((SELECT "QuantityOnHand" FROM "StockBalances" WHERE "ProjectId" = ${projectId} AND "MaterialId" = ${ballastId}), 0)::text AS "Q"`)[0]!.Q)
  const receive = (purchaseOrderId: number, delivered: number, accepted: number, acceptedTonnes?: number) =>
    api<{ acceptedTonnes: number | null; materialUnit: string }>(store!, 'POST', '/inventory/receipts', { purchaseOrderId, deliveredQuantity: delivered, acceptedQuantity: accepted, evidenceReference: null, acceptedTonnes })
  assert.equal((await receive(perTonne.data.id, 1.5, 1.5, 25)).status, 400, 'whole trips only')
  assert.equal((await receive(perTonne.data.id, 2, 2)).status, 400, 'trips accepted need their tonnes')
  const received = await receive(perTonne.data.id, 2, 2, 34.2)
  assert.equal(received.status, 201, `receipt: ${received.error}`)
  assert.equal(received.data.acceptedTonnes, 34.2)
  assert.equal(await stock(), 34.2, 'the delivery-note tonnes go into stock')
  assert.equal((await receive(perTrip.data.id, 3, 3, 51)).status, 201)
  const reloaded = await api<Order>(finance!, 'GET', `/purchase-orders/${perTonne.data.id}`)
  assert.equal(reloaded.data.lines[0]!.receivedTonnes, 34.2)

  const invoice = (purchaseOrderId: number, extra: Record<string, unknown>) => api<Invoice>(finance!, 'POST', '/finance/invoices',
    { purchaseOrderId, documentReference: null, ...extra })
  assert.equal((await invoice(perTonne.data.id, { invoiceNumber: `T${run}a`, quantity: 2, unitPrice: 15300, amount: 31050, pricePerTonne: 900 })).status, 400,
    'an invoice in trips gives its tonnes')
  assert.equal((await invoice(perTonne.data.id, { invoiceNumber: `T${run}b`, quantity: 2, unitPrice: 15300, amount: 32775, tonnes: 34.5, pricePerTonne: 950 })).status, 409,
    'the price per tonne must be the agreed one')
  assert.equal((await invoice(perTonne.data.id, { invoiceNumber: `T${run}c`, quantity: 2, unitPrice: 15300, amount: 31000, tonnes: 34.5, pricePerTonne: 900 })).status, 409,
    'the total must be tonnes × price per tonne')
  const byTonne = await invoice(perTonne.data.id, { invoiceNumber: `T${run}1`, quantity: 2, unitPrice: 15300, amount: 31050, tonnes: 34.5, pricePerTonne: 900 })
  assert.equal(byTonne.status, 201, `per tonne invoice: ${byTonne.error}`)
  assert.equal(byTonne.data.status, 'Authorized', 'a matched invoice is ready to pay, with no separate CEO approval')
  const readyToPay = await api<{ items: { supplierInvoiceId: number; authorizedByUserId: number; isPaid: boolean }[] }>(finance!, 'GET', '/finance/authorizations?unpaidOnly=true&pageSize=100')
  const ready = readyToPay.data.items.find(item => item.supplierInvoiceId === (byTonne.data as unknown as { id: number }).id)
  assert.ok(ready && !ready.isPaid, 'the matched invoice is in Ready to pay')
  assert.equal(ready!.authorizedByUserId, finance!.id, 'recorded under the Finance Officer who matched it')
  assert.deepEqual([byTonne.data.tonnes, byTonne.data.deliveredTonnes], [34.5, 34.2])
  assert.ok(byTonne.data.quantityMatches && byTonne.data.priceMatches && byTonne.data.amountMatches)
  assert.match(byTonne.data.matchNotes ?? '', /0\.3 t more on the invoice/, 'the CEO sees the difference from the delivery notes')

  assert.equal((await invoice(perTrip.data.id, { invoiceNumber: `T${run}d`, quantity: 3, unitPrice: 4000, amount: 12000, tonnes: 51, pricePerTonne: 235 })).status, 400,
    'an order priced per trip has no price per tonne')
  // One invoice letter from the quarry lists both the ballast and the hardcore.
  const byTrip = await invoice(perTrip.data.id, { invoiceNumber: `T${run}1`, quantity: 3, unitPrice: 4000, amount: 12000, tonnes: 50.4 })
  assert.equal(byTrip.status, 201, `per trip invoice under the same number: ${byTrip.error}`)
  assert.match(byTrip.data.matchNotes ?? '', /0\.6 t less on the invoice/)
})
