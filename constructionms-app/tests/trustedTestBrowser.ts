import { HttpContext } from '../src/ConstructionMS.Api/Common/HttpContext'
import { rememberBrowser } from '../src/ConstructionMS.Api/Common/LoginCookies'

// For the disposable end-to-end server only. Match NODE_ENV and use the same temporary
// secret on both sides. The login tests separately exercise email delivery and verification.
export async function trustedTestBrowser(url: string, id: number, username: string) {
  if (!process.env.TEST_AUTH_SECRET) throw new Error('Set TEST_AUTH_SECRET to the throwaway server’s AUTH_SECRET.')
  process.env.AUTH_SECRET = process.env.TEST_AUTH_SECRET
  const browser = new HttpContext(new Request(url))
  await rememberBrowser(browser, { id, username, email: `${username}@test.local`, credentialVersion: 1 })
  const [trust] = browser.responseCookies
  return `${trust.name}=${trust.value}`
}
