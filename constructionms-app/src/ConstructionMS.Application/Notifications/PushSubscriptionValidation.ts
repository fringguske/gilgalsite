/**
 * Checks a browser push subscription before it is stored. The server later sends HTTPS requests to the
 * endpoint, so only the browsers' own push services are allowed (no IP addresses, no internal hosts, no
 * other ports), which closes off server-side request forgery.
 */

/** Hosts run by the browser vendors' push services. */
export const DefaultPushHosts: readonly string[] = Object.freeze([
  'fcm.googleapis.com', // Chrome, Edge on Android, Samsung Internet, Brave, Opera
  'android.googleapis.com', // older Chrome
  'updates.push.services.mozilla.com', // Firefox
  'web.push.apple.com', // Safari and iPhone/iPad Home Screen apps
])

/** Vendor domains whose subdomains are push services (Windows Edge uses wns2-*.notify.windows.com). */
export const DefaultPushHostSuffixes: readonly string[] = Object.freeze(['.push.apple.com', '.notify.windows.com'])

export interface PushSubscriptionInput {
  endpoint: string
  p256dh: string
  auth: string
}

export type PushSubscriptionCheck =
  | { ok: true; endpoint: string; host: string }
  | { ok: false; error: string }

const MaxEndpointLength = 2048

export function base64UrlByteLength(value: string): number | null {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null
  const unpadded = value.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) return null
  return Math.floor((unpadded.length * 3) / 4)
}

function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith('[') || hostname.includes(':')) return true
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname) || /^\d+$/.test(hostname)
}

export function isAllowedPushHost(hostname: string, extraHosts: readonly string[] = []): boolean {
  const host = hostname.toLowerCase()
  if (host.length === 0 || host.length > 253 || host.endsWith('.')) return false
  if (isIpLiteral(host)) return false
  if (!/^[a-z0-9.-]+$/.test(host)) return false
  if (DefaultPushHosts.includes(host) || extraHosts.includes(host)) return true
  return DefaultPushHostSuffixes.some(suffix => host.endsWith(suffix) && host.length > suffix.length)
}

export function validatePushSubscription(input: PushSubscriptionInput, extraHosts: readonly string[] = []): PushSubscriptionCheck {
  const endpoint = input.endpoint.trim()
  if (endpoint.length === 0 || endpoint.length > MaxEndpointLength) return { ok: false, error: 'The push address is not valid.' }
  let url: URL
  try { url = new URL(endpoint) } catch { return { ok: false, error: 'The push address is not valid.' } }
  if (url.protocol !== 'https:') return { ok: false, error: 'The push address must use HTTPS.' }
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'The push address is not valid.' }
  if (url.port !== '' && url.port !== '443') return { ok: false, error: 'The push address is not valid.' }
  if (url.hash !== '') return { ok: false, error: 'The push address is not valid.' }
  if (!isAllowedPushHost(url.hostname, extraHosts)) {
    return { ok: false, error: 'This browser\'s push service is not supported.' }
  }

  // The browser's public key is an uncompressed P-256 point (65 bytes); the auth secret is 16 bytes.
  if (base64UrlByteLength(input.p256dh) !== 65) return { ok: false, error: 'The device key is not valid.' }
  if (base64UrlByteLength(input.auth) !== 16) return { ok: false, error: 'The device key is not valid.' }

  return { ok: true, endpoint: url.toString(), host: url.hostname.toLowerCase() }
}

/** Extra allowed push hosts from PUSH_ALLOWED_HOSTS (comma separated, exact host names). */
export function parseExtraPushHosts(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(item => item.length > 0 && /^[a-z0-9.-]+$/.test(item) && !isIpLiteral(item))
}

/** A short device description from the browser's user agent, e.g. "Chrome on Android". */
export function describeDevice(userAgent: string | null): string {
  const ua = userAgent ?? ''
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
      : /OPR\//.test(ua) ? 'Opera'
        : /Firefox\//.test(ua) ? 'Firefox'
          : /Chrome\//.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari'
              : 'Browser'
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
      : /Android/.test(ua) ? 'Android'
        : /Windows/.test(ua) ? 'Windows'
          : /Mac OS X|Macintosh/.test(ua) ? 'Mac'
            : /Linux/.test(ua) ? 'Linux'
              : 'device'
  return `${browser} on ${os}`
}
