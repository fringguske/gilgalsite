import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, mock, test } from 'node:test'
import { hash } from 'bcryptjs'
import { sql } from 'drizzle-orm'
import { HttpContext } from '../src/ConstructionMS.Api/Common/HttpContext'
import { isRemembered, rememberBrowser } from '../src/ConstructionMS.Api/Common/LoginCookies'
import { readSessionToken, sessionCookieName } from '../src/ConstructionMS.Api/Common/SessionCookie'
import { handleRequest } from '../src/ConstructionMS.Api/Router'
import type { CurrentUserDto } from '../src/ConstructionMS.Application/DTOs/Auth/CurrentUserDto'
import { MailboxNotFoundError, type EmailMessage } from '../src/ConstructionMS.Application/Services/Email/IEmailSender'
import { closeAppDbContext, getAppDbContext } from '../src/ConstructionMS.Infrastructure/Data/AppDbContext'
import { SmtpEmailSender } from '../src/ConstructionMS.Infrastructure/Services/Email/SmtpEmailSender'
import { ServiceUnavailableError } from '../src/ConstructionMS.Application/Common/Exceptions'

// Only use a throwaway database with the schema applied. No email leaves the test process.
const databaseUrl = process.env.TEST_DATABASE_URL
const skip = databaseUrl ? false : 'TEST_DATABASE_URL is not set'
const inbox: EmailMessage[] = []
const password = 'Test-password-1234!'
const session = sessionCookieName()
let ip = 1

before(() => {
  process.env.AUTH_SECRET = randomBytes(48).toString('hex')
  if (!databaseUrl) return
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, SMTP_HOST: 'test.invalid', SMTP_USER: 'sender@test.invalid', SMTP_PASSWORD: 'test',
  })
  mock.method(SmtpEmailSender.prototype, 'sendAsync', async (message: EmailMessage) => { inbox.push(message) })
})

after(async () => {
  mock.restoreAll()
  if (databaseUrl) await closeAppDbContext()
})

test('browser trust is scoped to one account and credential version and cannot authorize API access', async () => {
  const user = { id: 5, email: 'one@test.invalid', username: 'one', credentialVersion: 1 } as CurrentUserDto
  const context = new HttpContext(new Request('https://test.invalid'))
  await rememberBrowser(context, user)
  const { name, value, maxAge } = context.responseCookies[0]!
  assert.equal(maxAge, 30 * 86400)
  const browser = new HttpContext(new Request('https://test.invalid', { headers: { cookie: name + '=' + value } }))
  assert.equal(await isRemembered(browser, user), true)
  assert.equal(await isRemembered(browser, { ...user, email: 'new@test.invalid' }), false)
  assert.equal(await isRemembered(browser, { ...user, credentialVersion: 2 }), false)
  assert.equal(await isRemembered(browser, { ...user, id: 6 }), false)
  assert.equal(await readSessionToken(value), null)
})

async function account() {
  const username = 'login' + randomUUID().slice(0, 8)
  const email = username + '@test.invalid'
  const [row] = await getAppDbContext().execute(sql`
    INSERT INTO "Users" ("FullName", "PhoneNumber", "Email", "Username", "PasswordHash", "IsActive", "CreatedAt", "RoleId")
    SELECT 'Login Test', '0700000000', ${email}, ${username}, ${await hash(password, 4)}, TRUE, now(), "Id"
    FROM "Roles" WHERE "RoleName" = 'Administrator' RETURNING "Id"`)
  return { id: Number(row.Id), username, email }
}

async function api(path: string, body?: unknown, cookie = '') {
  const response = await handleRequest(new Request('https://test.invalid/api/v1/auth/' + path, {
    method: path === 'me' ? 'GET' : 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.' + ip++ },
    body: JSON.stringify(body),
  }))
  const cookies = response.headers.getSetCookie()
  const data = response.status === 204 ? null : await response.json().catch(() => null)
  return {
    status: response.status, data: data?.data, cookies,
    cookie: (name: string) => cookies.find(item => item.startsWith(name + '='))?.split(';')[0] ?? '',
  }
}

function lastCode() {
  const code = inbox.at(-1)?.text.match(/\b\d{6}\b/)?.[0]
  assert.ok(code)
  return code
}

const verify = (cookie: string, verificationCode: string, rememberBrowser = false) =>
  api('login/verify', { verificationCode, rememberBrowser }, cookie)

async function allowResend(id: number) {
  await getAppDbContext().execute(sql`UPDATE "EmailVerificationCodes" SET "CreatedAt" = "CreatedAt" - interval '61 seconds' WHERE "UserId" = ${id}`)
}

test('a new browser gets no session until the correct code, then trust survives logout', { skip }, async () => {
  const { id, username, email } = await account()
  const count = inbox.length
  assert.equal((await api('login', { username, password: 'wrong' })).status, 401)
  assert.equal(inbox.length, count)
  const login = await api('login', { username, password })
  assert.equal(login.status, 202)
  assert.equal(login.data.verificationRequired, true)
  assert.equal(login.data.sentTo, 'l•••@test.invalid')
  assert.equal(login.data.projects, undefined)
  assert.equal(login.cookie(session), '')
  const pending = login.cookie(session + '.Login')
  assert.ok(pending)
  assert.equal((await api('me', undefined, pending)).status, 401)
  assert.equal(inbox.at(-1)?.to, email)
  const code = lastCode()
  assert.equal((await verify('', code)).status, 401)
  assert.equal((await verify(pending + 'x', code)).status, 401)
  assert.equal((await verify(pending, code === '000000' ? '111111' : '000000')).status, 403)
  const attempts = await Promise.all([verify(pending, code, true), verify(pending, code, true)])
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 403])
  const result = attempts.find(a => a.status === 200)!
  assert.equal(result.data.emailVerified, true)
  assert.equal(result.data.credentialVersion, undefined)
  assert.equal((await api('me', undefined, result.cookie(session))).data.id, id)
  const trust = result.cookie(session + '.Browser.' + id)
  assert.ok(trust)
  assert.ok(result.cookies.every(c => c.includes('HttpOnly') && c.includes('Secure') && c.includes('SameSite=Strict')))
  const logout = await api('logout', undefined, result.cookie(session))
  assert.equal(logout.status, 204)
  assert.ok(logout.cookies.every(c => !c.includes('.Browser.')))
  assert.equal((await api('login', { username, password }, trust)).status, 200)
  assert.equal(inbox.length, count + 1)
  await allowResend(id)
  const other = await api('login', { username, password })
  assert.equal(other.status, 202)
  const shared = await verify(other.cookie(session + '.Login'), lastCode())
  assert.equal(shared.status, 200)
  assert.ok(shared.cookies.every(c => !c.includes('.Browser.')))
})

test('mail delivery failure cannot sign in and the user can retry immediately', { skip }, async t => {
  const { username } = await account()
  const sender = t.mock.method(SmtpEmailSender.prototype, 'sendAsync', async () => {
    throw new ServiceUnavailableError('Test mail delivery failed')
  })
  const failed = await api('login', { username, password })
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.cookies, [])
  sender.mock.restore()
  assert.equal((await api('login', { username, password })).status, 202)
})

test('resending is throttled, replaces the challenge, and limits guesses', { skip }, async () => {
  const { id, username } = await account()
  const login = await api('login', { username, password })
  const first = login.cookie(session + '.Login')
  assert.equal((await api('login/resend', undefined, first)).status, 409)
  await allowResend(id)
  const resend = await api('login/resend', undefined, first)
  assert.equal(resend.status, 202)
  const second = resend.cookie(session + '.Login')
  const code = lastCode()
  assert.equal((await verify(first, code)).status, 403)
  for (let n = 0; n < 5; n++) {
    assert.equal((await verify(second, code === '111111' ? '222222' : '111111')).status, 403)
  }
  assert.equal((await verify(second, code)).status, 403)
})

test('expired codes and pending logins after a password change are rejected', { skip }, async () => {
  const { id, username } = await account()
  const login = await api('login', { username, password })
  const pending = login.cookie(session + '.Login')
  await getAppDbContext().execute(sql`UPDATE "EmailVerificationCodes"
    SET "CreatedAt" = now() - interval '11 minutes', "ExpiresAt" = now() - interval '1 minute' WHERE "UserId" = ${id}`)
  assert.equal((await verify(pending, lastCode())).status, 403)
  const fresh = await api('login', { username, password })
  await getAppDbContext().execute(sql`UPDATE "Users" SET "CredentialVersion" = "CredentialVersion" + 1 WHERE "Id" = ${id}`)
  assert.equal((await verify(fresh.cookie(session + '.Login'), lastCode())).status, 401)
})

test('a missing mailbox routes only the login code to a verified administrator', { skip }, async t => {
  const admin = await account()
  const user = await account()
  const previous = process.env.LOGIN_FALLBACK_ADMIN_EMAIL
  process.env.LOGIN_FALLBACK_ADMIN_EMAIL = admin.email
  t.after(() => {
    if (previous === undefined) delete process.env.LOGIN_FALLBACK_ADMIN_EMAIL
    else process.env.LOGIN_FALLBACK_ADMIN_EMAIL = previous
  })
  const attempts: string[] = []
  t.mock.method(SmtpEmailSender.prototype, 'sendAsync', async (message: EmailMessage) => {
    attempts.push(message.to)
    if (message.to === user.email) throw new MailboxNotFoundError('Unknown mailbox')
    inbox.push(message)
  })
  const login = () => api('login', { username: user.username, password })
  assert.equal((await login()).status, 409)
  assert.deepEqual(attempts, [user.email])
  const db = getAppDbContext()
  await db.execute(sql`UPDATE "Users" SET "EmailVerifiedAt" = now() WHERE "Id" = ${admin.id}`)
  const challenge = await login()
  assert.equal(challenge.status, 202)
  assert.equal(challenge.data.administratorAssisted, true)
  assert.equal(challenge.data.sentTo, 'your Administrator')
  assert.deepEqual(attempts.slice(1), [user.email, admin.email])
  assert.ok(inbox.at(-1)?.text.includes(user.username))
  const pending = challenge.cookie(session + '.Login')
  const code = lastCode()
  const result = await verify(pending, code, true)
  assert.equal(result.status, 200)
  assert.equal(result.data.id, user.id)
  assert.equal(result.data.emailVerified, false)
  assert.equal(result.cookie(session + '.Browser.' + user.id), '')
  assert.equal((await api('me', undefined, result.cookie(session))).data.emailVerified, false)
  assert.equal((await verify(pending, code)).status, 403)

  await allowResend(user.id)
  await db.execute(sql`UPDATE "Users" SET "Email" = '' WHERE "Id" = ${user.id}`)
  attempts.length = 0
  const missing = await login()
  assert.equal(missing.status, 202)
  assert.deepEqual(attempts, [admin.email])
  await allowResend(user.id)
  const resend = await api('login/resend', undefined, missing.cookie(session + '.Login'))
  assert.equal(resend.status, 202)
  assert.deepEqual(attempts, [admin.email, admin.email])
  await db.execute(sql`UPDATE "Users" SET "Email" = ${user.email} WHERE "Id" = ${user.id}`)
  assert.equal((await verify(resend.cookie(session + '.Login'), lastCode())).status, 401)
})
