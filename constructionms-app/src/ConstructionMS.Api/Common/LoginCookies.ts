import { createHmac } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'
import type { CurrentUserDto } from '@/ConstructionMS.Application/DTOs/Auth/CurrentUserDto'
import { secretKey, sessionCookieName } from './SessionCookie'
import type { HttpContext } from './HttpContext'

const RememberSeconds = 30 * 24 * 60 * 60
type LoginAccount = Pick<CurrentUserDto, 'id' | 'username' | 'email' | 'credentialVersion'>
const pendingName = () => `${sessionCookieName()}.Login`
const trustedName = (userId: number) => `${sessionCookieName()}.Browser.${userId}`

// Separate signing keys prevent either cookie from being accepted as a session or as the other.
function key(purpose: 'login' | 'browser') {
  return createHmac('sha256', secretKey()).update(`constructionms:${purpose}`).digest()
}

function account(user: LoginAccount) {
  return createHmac('sha256', secretKey())
    .update(JSON.stringify([user.id, user.credentialVersion, user.username, user.email.trim().toLowerCase()]))
    .digest('base64url')
}

async function readToken(token: string | undefined, purpose: 'login' | 'browser') {
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, key(purpose), { algorithms: ['HS256'], requiredClaims: ['exp'] })
    return payload
  } catch {
    return null
  }
}

export async function isRemembered(context: HttpContext, user: CurrentUserDto): Promise<boolean> {
  const payload = await readToken(context.getCookie(trustedName(user.id)), 'browser')
  return payload !== null && payload.sub === account(user)
}

export async function rememberBrowser(context: HttpContext, user: LoginAccount): Promise<void> {
  const token = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' })
    .setSubject(account(user)).setIssuedAt().setExpirationTime(`${RememberSeconds}s`).sign(key('browser'))
  context.responseCookies.push({ name: trustedName(user.id), value: token, maxAge: RememberSeconds })
}

export async function startLogin(context: HttpContext, user: CurrentUserDto, codeId: number, expiresAt: Date) {
  const token = await new SignJWT({ userId: user.id, codeId }).setProtectedHeader({ alg: 'HS256' })
    .setSubject(account(user)).setIssuedAt().setExpirationTime(expiresAt).sign(key('login'))
  context.responseCookies.push({
    name: pendingName(), value: token, maxAge: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000)),
  })
}

export async function pendingLogin(context: HttpContext) {
  const payload = await readToken(context.getCookie(pendingName()), 'login')
  if (!payload) return null
  const { userId, codeId } = payload
  if (typeof userId !== 'number' || typeof codeId !== 'number') return null
  const user = await context.services.authenticationService.getCurrentUserAsync(userId)
  return user && account(user) === payload.sub ? { user, codeId } : null
}

export function clearPendingLogin(context: HttpContext) {
  context.responseCookies.push({ name: pendingName(), value: '', maxAge: 0 })
}
