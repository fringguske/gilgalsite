import { ClaimTypes } from '@/ConstructionMS.Application/Security/ApplicationClaimTypes'
import type { HttpContext } from './HttpContext'

export type RateLimitPolicyName =
  | 'login'
  | 'evidence-upload'
  | 'verification-code'
  | 'password-reset'
  | 'push-device'
  | 'push-test'
  | 'notification-interaction'
  | 'push-receipt'

interface Policy {
  permitLimit: number
  windowMs: number
  partitionKey: (context: HttpContext) => string
}

const policies: Record<RateLimitPolicyName, Policy> = {
  login: {
    permitLimit: 5,
    windowMs: 60_000,
    partitionKey: context => context.remoteIpAddress,
  },
  'evidence-upload': {
    permitLimit: 10,
    windowMs: 10 * 60_000,
    partitionKey: context => context.user?.findFirstValue(ClaimTypes.NameIdentifier) ?? context.remoteIpAddress,
  },
  // Slows current-password guessing on the email code endpoints; email volume itself is capped in the database.
  'verification-code': {
    permitLimit: 10,
    windowMs: 10 * 60_000,
    partitionKey: context => context.user?.findFirstValue(ClaimTypes.NameIdentifier) ?? context.remoteIpAddress,
  },
  // Anonymous forgotten-password requests; each account also has its own email limits in the database.
  'password-reset': {
    permitLimit: 10,
    windowMs: 10 * 60_000,
    partitionKey: context => context.remoteIpAddress,
  },
  // Adding, refreshing or removing this browser for notifications, and changing notification settings.
  'push-device': {
    permitLimit: 30,
    windowMs: 10 * 60_000,
    partitionKey: context => context.user?.findFirstValue(ClaimTypes.NameIdentifier) ?? context.remoteIpAddress,
  },
  // Test notifications go only to the person's own devices; this stops repeated taps from spamming them.
  'push-test': {
    permitLimit: 3,
    windowMs: 5 * 60_000,
    partitionKey: context => context.user?.findFirstValue(ClaimTypes.NameIdentifier) ?? context.remoteIpAddress,
  },
  // Phones confirming pushes; several people can share one office network address.
  'push-receipt': {
    permitLimit: 600,
    windowMs: 60_000,
    partitionKey: context => context.remoteIpAddress,
  },
  'notification-interaction': {
    permitLimit: 120,
    windowMs: 60_000,
    partitionKey: context => context.user?.findFirstValue(ClaimTypes.NameIdentifier) ?? context.remoteIpAddress,
  },
}

const windows = new Map<string, { startedAt: number; count: number }>()

/**
 * Fixed-window limiter. State is per server
 * instance: on Vercel each warm lambda counts independently, so this is a
 * best-effort brake; put Vercel Firewall / Upstash in front for a hard global limit.
 * Returns true when the request is permitted.
 */
export function tryAcquire(policyName: RateLimitPolicyName, context: HttpContext, now = Date.now()): boolean {
  const policy = policies[policyName]
  const key = `${policyName}:${policy.partitionKey(context)}`
  const current = windows.get(key)
  if (!current || now - current.startedAt >= policy.windowMs) {
    if (windows.size > 10_000) {
      for (const [k, v] of windows) if (now - v.startedAt >= 600_000) windows.delete(k)
    }
    windows.set(key, { startedAt: now, count: 1 })
    return true
  }

  if (current.count >= policy.permitLimit) return false
  current.count += 1
  return true
}
