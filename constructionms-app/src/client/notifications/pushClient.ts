import { notificationsApi, type PushSubscriptionJson } from '../api/client'

/**
 * Browser side of phone and desktop notifications: the service worker, permission, the push subscription and
 * keeping the server's device list in step. Permission is only ever asked after the person presses a button.
 */

const OwnerKey = 'gs-push-owner'

export type PushSupport =
  | { state: 'supported'; isIos: boolean; standalone: boolean }
  | { state: 'ios-home-screen'; isIos: true; standalone: false }
  | { state: 'insecure' | 'unsupported'; isIos: boolean; standalone: boolean }

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  return window.matchMedia?.('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

export function pushSupport(): PushSupport {
  const isIos = isIosDevice()
  const standalone = isStandalone()
  if (typeof window === 'undefined') return { state: 'unsupported', isIos, standalone }
  if (!window.isSecureContext) return { state: 'insecure', isIos, standalone }
  const hasApis = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  // iPhone and iPad only allow web push from an app added to the Home Screen (iOS 16.4 or later).
  if (isIos && !standalone) return { state: 'ios-home-screen', isIos: true, standalone: false }
  if (!hasApis) return { state: 'unsupported', isIos, standalone }
  return { state: 'supported', isIos, standalone }
}

export function notificationPermission(): NotificationPermission | 'unsupported' {
  return typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported'
}

let registration: Promise<ServiceWorkerRegistration | null> | null = null

/** Registers /sw.js once per page load. The worker is always fetched fresh, so updates arrive on the next visit. */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) return Promise.resolve(null)
  registration ??= navigator.serviceWorker
    .register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .then(reg => {
      // Check for a new worker when the app comes back to the front after a while.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void reg.update().catch(() => undefined)
      })
      return reg
    })
    .catch(() => null)
  return registration
}

async function readyRegistration(): Promise<ServiceWorkerRegistration | null> {
  const reg = await registerServiceWorker()
  if (!reg) return null
  return await navigator.serviceWorker.ready.catch(() => reg)
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport().state !== 'supported') return null
  const reg = await readyRegistration()
  return reg ? await reg.pushManager.getSubscription().catch(() => null) : null
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = `${base64}${'='.repeat((4 - (base64.length % 4)) % 4)}`.replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(padded)
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function sameKey(subscription: PushSubscription, publicKey: string): boolean {
  const current = subscription.options?.applicationServerKey
  if (!current) return true
  const expected = urlBase64ToUint8Array(publicKey)
  const actual = new Uint8Array(current)
  return actual.length === expected.length && actual.every((byte, index) => byte === expected[index])
}

function toJson(subscription: PushSubscription): PushSubscriptionJson {
  const json = subscription.toJSON()
  return {
    endpoint: subscription.endpoint,
    expirationTime: json.expirationTime ?? null,
    keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
  }
}

function rememberOwner(userId: number | null) {
  try {
    if (userId === null) localStorage.removeItem(OwnerKey)
    else localStorage.setItem(OwnerKey, String(userId))
  } catch { /* private mode */ }
}

function rememberedOwner(): number | null {
  try {
    const value = Number(localStorage.getItem(OwnerKey))
    return Number.isSafeInteger(value) && value > 0 ? value : null
  } catch { return null }
}

export class PushPermissionError extends Error {}

/** Turns notifications on for this browser. Call only from a button press. */
export async function enablePush(publicKey: string, userId: number): Promise<void> {
  if (pushSupport().state !== 'supported') throw new PushPermissionError('This browser cannot receive notifications.')
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
  if (permission !== 'granted') {
    throw new PushPermissionError(permission === 'denied'
      ? 'Notifications are blocked for this site. Allow them in the browser or phone settings, then try again.'
      : 'Notifications were not allowed.')
  }
  const reg = await readyRegistration()
  if (!reg) throw new PushPermissionError('The notification service could not start in this browser.')
  let subscription = await reg.pushManager.getSubscription()
  if (subscription && !sameKey(subscription, publicKey)) {
    await subscription.unsubscribe().catch(() => false)
    subscription = null
  }
  subscription ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) })
  await notificationsApi.registerDevice(toJson(subscription))
  rememberOwner(userId)
}

/** Turns notifications off for this browser: removed on the server and unsubscribed in the browser. */
export async function disablePush(signingOut = false): Promise<void> {
  const subscription = await currentSubscription()
  if (!subscription) { rememberOwner(null); return }
  try { await notificationsApi.removeThisDevice(subscription.endpoint, signingOut) } catch { /* still unsubscribe below */ }
  await subscription.unsubscribe().catch(() => false)
  rememberOwner(null)
}

/**
 * Run after sign-in. Notifications stay on through sign-out, so the same person signing back in finds them on.
 * If this browser's subscription belongs to someone else (shared device), the server stops sending their
 * notices here and the browser subscription is dropped, so the new person has to turn it on themselves. If it
 * is the same person and the server lost it (the browser renewed it), it is re-registered.
 */
export async function syncPushOnSignIn(userId: number, publicKey: string | null): Promise<void> {
  if (pushSupport().state !== 'supported' || Notification.permission !== 'granted') return
  const subscription = await currentSubscription()
  if (!subscription) return
  const { state } = await notificationsApi.syncDevice(subscription.endpoint)
  if (state === 'active') {
    rememberOwner(userId)
    return
  }
  if (state === 'unknown' && rememberedOwner() === userId && publicKey && sameKey(subscription, publicKey)) {
    await notificationsApi.registerDevice(toJson(subscription))
    return
  }
  await subscription.unsubscribe().catch(() => false)
  rememberOwner(null)
}

/** The push address in the same written form the server stores it in, so the two always match. */
function normalizedEndpoint(endpoint: string): string {
  try { return new URL(endpoint.trim()).toString() } catch { return endpoint.trim() }
}

/** First 16 hex characters of SHA-256(endpoint), matching the server's device list. */
export async function endpointHashPrefix(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalizedEndpoint(endpoint)))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 16)
}

export interface ForegroundPush {
  id: number | null
  title: string
  body: string
  url: string
  priority: 'Informational' | 'ActionRequired' | 'Urgent'
  category: string
}

/** Messages from the service worker: a push arrived while the app was open, or a notification was tapped. */
export function listenToServiceWorker(handlers: {
  onPush: (push: ForegroundPush, info: { systemShown: boolean; focused: boolean }) => void
  onNavigate: (url: string) => void
}): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return () => undefined
  const listener = (event: MessageEvent) => {
    const data = event.data as { type?: string; payload?: ForegroundPush; url?: string; systemShown?: boolean; focused?: boolean } | null
    if (!data || typeof data !== 'object') return
    if (data.type === 'gilgal-push' && data.payload) {
      handlers.onPush(data.payload, { systemShown: data.systemShown === true, focused: data.focused === true })
    } else if (data.type === 'gilgal-navigate' && typeof data.url === 'string') {
      handlers.onNavigate(data.url)
    }
  }
  navigator.serviceWorker.addEventListener('message', listener)
  return () => navigator.serviceWorker.removeEventListener('message', listener)
}
