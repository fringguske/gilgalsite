/* Gilgal Site service worker.
 *
 * It only shows push notifications and opens the right page when one is tapped. It has no fetch handler and
 * keeps no caches, so pages, API responses and financial records are never stored by it.
 */
const SW_VERSION = '2026-12-07.1'
const ORIGIN = self.location.origin
const APP_PATHS = new Set([
  '/', '/tasks', '/notifications', '/projects', '/requisitions', '/sourcing', '/purchase-orders', '/access',
  '/suppliers', '/inventory', '/delivery-checks', '/finance', '/petty-cash', '/material-history', '/cash-book',
  '/opening-positions', '/custody-close-out', '/period-close', '/audit',
])
const PRIORITIES = new Set(['Informational', 'ActionRequired', 'Urgent'])

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Remove any cache an older version might have left. This worker never creates one.
    const names = await caches.keys()
    await Promise.all(names.map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})

/** A same-origin app path such as /finance?section=invoices&n=12, or '/' when anything looks wrong. */
function safePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return '/'
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/'
  if (/[\u0000-\u001f\u007f]/.test(value)) return '/'
  let url
  try { url = new URL(value, ORIGIN) } catch { return '/' }
  if (url.origin !== ORIGIN) return '/'
  if (!APP_PATHS.has(url.pathname) && !/^\/requisitions\/\d{1,10}\/paperwork$/.test(url.pathname)) return '/'
  return url.pathname + url.search
}

function text(value, max, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback
}

function readPayload(event) {
  if (!event.data) return null
  let raw
  try { raw = event.data.json() } catch { return null }
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null
  const id = Number(raw.id)
  return {
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
    title: text(raw.title, 120, 'Gilgal Site'),
    body: text(raw.body, 200, 'Open Gilgal Site for details.'),
    url: safePath(raw.url),
    tag: text(raw.tag, 64, 'gilgal-site'),
    priority: PRIORITIES.has(raw.priority) ? raw.priority : 'ActionRequired',
    category: text(raw.category, 30, 'Work'),
    kind: text(raw.kind, 20, 'Task'),
    action: text(raw.action, 30, 'Open'),
    requireInteraction: raw.requireInteraction === true,
    renotify: raw.renotify === true,
    vibrate: Array.isArray(raw.vibrate) ? raw.vibrate.filter(n => Number.isInteger(n) && n >= 0 && n <= 1000).slice(0, 10) : null,
  }
}

/** Apple requires every push to show a notification, so the foreground hand-off is skipped there. */
function mustAlwaysShow() {
  const ua = self.navigator.userAgent || ''
  return /iPhone|iPad|Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Firefox\//.test(ua)
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const payload = readPayload(event)
    if (!payload) {
      // Something arrived that this version cannot read. Show a plain notice rather than nothing.
      await self.registration.showNotification('Gilgal Site', { body: 'You have a new notification.', icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', tag: 'gilgal-site', data: { url: '/notifications' } })
      return
    }

    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const focused = windows.find(client => client.focused && client.visibilityState === 'visible')
    const alwaysShow = mustAlwaysShow()
    for (const client of windows) {
      // Open tabs refresh the bell; the focused tab shows a small banner and plays the in-app sound.
      client.postMessage({ type: 'gilgal-push', payload, systemShown: alwaysShow || !focused, focused: client === focused })
    }
    if (focused && !alwaysShow) return

    const options = {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      tag: payload.tag,
      renotify: payload.renotify,
      requireInteraction: payload.requireInteraction,
      silent: false,
      timestamp: Date.now(),
      data: { url: payload.url, id: payload.id },
      actions: [{ action: 'open', title: payload.action }],
    }
    if (payload.vibrate && payload.vibrate.length) options.vibrate = payload.vibrate
    try {
      await self.registration.showNotification(payload.title, options)
    } catch {
      // Older browsers reject unknown options (actions, renotify without tag). Fall back to the basics.
      await self.registration.showNotification(payload.title, { body: payload.body, icon: '/icons/icon-192.png', tag: payload.tag, data: options.data })
    }
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const data = event.notification.data || {}
  const target = safePath(data.url)
  const id = Number(data.id)
  event.waitUntil((async () => {
    if (Number.isSafeInteger(id) && id > 0) {
      // Best effort: if the session has expired this fails, and the page records it after sign-in (the n= marker).
      try {
        await fetch(`/api/v1/notifications/${id}/opened`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ source: 'Push' }),
        })
      } catch { /* offline */ }
    }

    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows.find(client => new URL(client.url).origin === ORIGIN)
    if (existing) {
      await existing.focus()
      // The app moves to the page itself (no reload, keeps the session).
      existing.postMessage({ type: 'gilgal-navigate', url: target })
      return
    }
    await self.clients.openWindow(target)
  })())
})

self.addEventListener('pushsubscriptionchange', event => {
  // The browser replaced the subscription. Re-subscribe and tell the server; if the session has expired,
  // the app does it at the next sign-in.
  event.waitUntil((async () => {
    try {
      const old = event.oldSubscription
      const key = old && old.options && old.options.applicationServerKey
      if (!key) return
      const fresh = event.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      const json = fresh.toJSON()
      await fetch('/api/v1/notifications/push/devices', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ endpoint: json.endpoint, expirationTime: json.expirationTime ?? null, keys: json.keys, deviceLabel: null }),
      })
    } catch { /* retried by the app on next start */ }
  })())
})

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'gilgal-version' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: SW_VERSION })
  }
})
