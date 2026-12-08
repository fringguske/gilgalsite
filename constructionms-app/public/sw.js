/* Gilgal Site service worker.
 *
 * It only shows push notifications, tells the server each one arrived, and opens the right page when one is
 * tapped. It has no fetch handler and keeps no caches, so pages, API responses and financial records are never
 * stored by it. The only thing it stores is the ids of notices it already showed, so a re-sent push is not shown
 * twice.
 */
const SW_VERSION = '2026-12-08.1'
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
  const did = Number(raw.did)
  return {
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
    did: Number.isSafeInteger(did) && did > 0 ? did : null,
    rt: typeof raw.rt === 'string' && /^[A-Za-z0-9_-]{32}$/.test(raw.rt) ? raw.rt : null,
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

// --- Notices already shown (so a push sent again after a lost receipt is not shown twice) -------------------
function openShownStore() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('gilgal-push', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('shown')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function alreadyShown(id) {
  if (!id) return false
  try {
    const db = await openShownStore()
    return await new Promise(resolve => {
      const request = db.transaction('shown').objectStore('shown').get(id)
      request.onsuccess = () => resolve(request.result !== undefined)
      request.onerror = () => resolve(false)
    })
  } catch { return false }
}

async function rememberShown(id) {
  if (!id) return
  try {
    const db = await openShownStore()
    await new Promise(resolve => {
      const tx = db.transaction('shown', 'readwrite')
      const store = tx.objectStore('shown')
      store.put(Date.now(), id)
      // Keep the most recent few hundred.
      const keys = store.getAllKeys()
      keys.onsuccess = () => { const all = keys.result; for (const key of all.slice(0, Math.max(0, all.length - 300))) store.delete(key) }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    })
  } catch { /* not fatal */ }
}

/** Tell the server this push reached the device. It works without a session; the code in the push proves it. */
async function sendReceipt(payload) {
  if (!payload.did || !payload.rt) return
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch('/api/v1/push-receipts', {
        method: 'POST',
        credentials: 'omit',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ deliveryId: payload.did, token: payload.rt }),
      })
      if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) return
    } catch { /* offline for a moment */ }
    await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1)))
  }
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const payload = readPayload(event)
    if (!payload) {
      // Something arrived that this version cannot read. Show a plain notice rather than nothing.
      await self.registration.showNotification('Gilgal Site', { body: 'You have a new notification.', icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', tag: 'gilgal-site', data: { url: '/notifications' } })
      return
    }

    // Always show the notification, also when the app is open: phones (iPhone especially) stop delivering
    // pushes to a site that receives them without showing anything.
    // A push sent again (because the first receipt was lost) quietly replaces the notice already in the tray
    // instead of alerting a second time.
    const repeat = await alreadyShown(payload.id)
    const options = {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      tag: payload.tag,
      renotify: repeat ? false : payload.renotify,
      requireInteraction: payload.requireInteraction,
      silent: false,
      timestamp: Date.now(),
      data: { url: payload.url, id: payload.id },
      actions: [{ action: 'open', title: payload.action }],
    }
    if (!repeat && payload.vibrate && payload.vibrate.length) options.vibrate = payload.vibrate
    try {
      await self.registration.showNotification(payload.title, options)
    } catch {
      // Older browsers reject unknown options (actions, renotify without tag). Fall back to the basics.
      await self.registration.showNotification(payload.title, { body: payload.body, icon: '/icons/icon-192.png', tag: payload.tag, data: options.data })
    }
    if (!repeat) await rememberShown(payload.id)

    // Open tabs refresh the bell straight away.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) client.postMessage({ type: 'gilgal-push', payload, systemShown: true, focused: client.focused === true })

    await sendReceipt(payload)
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
