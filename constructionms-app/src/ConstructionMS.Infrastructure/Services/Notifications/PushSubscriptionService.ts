import { createHash } from 'node:crypto'
import { and, asc, eq, sql } from 'drizzle-orm'
import { ArgumentError, UnauthorizedAccessError } from '@/ConstructionMS.Application/Common/Exceptions'
import type { PushNotificationOptions } from '@/ConstructionMS.Application/Configuration/PushNotificationOptions'
import {
  OptionalPushCategories,
  isOptionalPushCategory,
  type OptionalPushCategory,
} from '@/ConstructionMS.Application/Notifications/NotificationRules'
import { describeDevice, validatePushSubscription } from '@/ConstructionMS.Application/Notifications/PushSubscriptionValidation'
import type { AppDbContext, DbExecutor } from '../../Data/AppDbContext'
import { pushSubscriptions, userNotificationPreferences, users } from '../../Data/schema'
import { emptyDeliveryResult, type DeliveryRunResult } from './PushDeliveryProcessor'
import type { NotificationDispatcher } from './NotificationDispatcher'
import type { NotificationWriter } from './NotificationWriter'

export interface PushConfigDto {
  /** The server can send pushes (VAPID keys set). */
  enabled: boolean
  publicKey: string | null
  message: string | null
}

export interface PushDeviceDto {
  id: number
  deviceLabel: string
  /** First 16 hex characters of SHA-256(endpoint), so the page can tell which row is this browser. */
  endpointHash: string
  createdAt: Date
  lastSeenAt: Date
  lastSuccessAt: Date | null
  lastFailureAt: Date | null
  /** When this device last confirmed that a notification reached it. */
  lastReceiptAt: Date | null
  failureCount: number
}

export type PushDeviceState = 'active' | 'released' | 'unknown'

export interface PushPreferencesDto {
  disabledCategories: OptionalPushCategory[]
  availableCategories: OptionalPushCategory[]
}

export interface PushTestResultDto {
  devices: number
  delivery: DeliveryRunResult
}

export function endpointHash(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex')
}

/**
 * The push address in the written form it is stored in (as checked when it was registered). Looking a device up
 * by the raw text the browser sends could miss it if the two forms differ, and the app would then think the
 * device was unknown and switch it off.
 */
export function normalizeEndpoint(endpoint: string): string {
  try { return new URL(endpoint.trim()).toString() } catch { return endpoint.trim() }
}

/**
 * Devices and notification settings for the signed-in person. The user always comes from the session, never
 * from the request body. A browser endpoint belongs to one person at a time: signing in as someone else on a
 * shared device moves it, so the previous person's notices stop reaching that device.
 */
export class PushSubscriptionService {
  constructor(
    private readonly db: AppDbContext,
    private readonly options: PushNotificationOptions,
    private readonly writer: NotificationWriter,
    private readonly dispatcher: () => NotificationDispatcher,
  ) {}

  getConfig(): PushConfigDto {
    return {
      enabled: this.options.enabled,
      publicKey: this.options.vapidPublicKey,
      message: this.options.enabled ? null : 'Phone notifications are not switched on for this site yet.',
    }
  }

  async listDevicesAsync(userId: number): Promise<PushDeviceDto[]> {
    await this.requireActiveUserAsync(userId)
    const rows = await this.db
      .select()
      .from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.isActive, true)))
      .orderBy(asc(pushSubscriptions.createdAt))
    return rows.map(row => ({
      id: row.id,
      deviceLabel: row.deviceLabel,
      endpointHash: row.endpointHash.slice(0, 16),
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      lastSuccessAt: row.lastSuccessAt,
      lastFailureAt: row.lastFailureAt,
      lastReceiptAt: row.lastReceiptAt,
      failureCount: row.failureCount,
    }))
  }

  /** Adds this browser for the signed-in person, or refreshes it. Returns the device id. */
  async registerAsync(
    userId: number,
    input: { endpoint: string; p256dh: string; auth: string; expirationTime: number | null; deviceLabel: string | null },
    userAgent: string | null,
  ): Promise<number> {
    await this.requireActiveUserAsync(userId)
    if (!this.options.enabled) throw new ArgumentError('Phone notifications are not switched on for this site yet.', 'endpoint')
    const checked = validatePushSubscription(input, this.options.extraPushHosts)
    if (!checked.ok) throw new ArgumentError(checked.error, 'endpoint')

    const hash = endpointHash(checked.endpoint)
    const label = (input.deviceLabel?.trim() || describeDevice(userAgent)).slice(0, 120)
    const expiration = input.expirationTime && Number.isFinite(input.expirationTime) && input.expirationTime > 0
      ? new Date(input.expirationTime)
      : null
    const now = new Date()

    return await this.db.transaction(async tx => {
      const [existing] = await tx
        .select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId, isActive: pushSubscriptions.isActive })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpointHash, hash))
        .for('update')
        .limit(1)

      if (!existing) {
        const [created] = await tx.insert(pushSubscriptions).values({
          userId, endpoint: checked.endpoint, endpointHash: hash, p256dh: input.p256dh, auth: input.auth,
          deviceLabel: label, expirationTime: expiration, createdAt: now, updatedAt: now, lastSeenAt: now,
          failureCount: 0, isActive: true,
        }).returning({ id: pushSubscriptions.id })
        await this.auditAsync(tx, 'SubscriptionRegistered', userId, created!.id, { device: label })
        return created!.id
      }

      const reassigned = existing.userId !== userId
      await tx.update(pushSubscriptions).set({
        userId, endpoint: checked.endpoint, p256dh: input.p256dh, auth: input.auth, deviceLabel: label,
        expirationTime: expiration, updatedAt: now, lastSeenAt: now,
        isActive: true, deactivatedAt: null, deactivationReason: null,
        ...(reassigned || !existing.isActive ? { failureCount: 0, lastFailureAt: null } : {}),
      }).where(eq(pushSubscriptions.id, existing.id))
      if (reassigned) {
        // Queued pushes for the previous person on this device are dropped at send time (device owner check).
        await this.auditAsync(tx, 'SubscriptionReassigned', userId, existing.id, { previousUserId: existing.userId, device: label })
      } else if (!existing.isActive) {
        await this.auditAsync(tx, 'SubscriptionRegistered', userId, existing.id, { device: label, reactivated: true })
      }
      return existing.id
    })
  }

  /**
   * Called when the app starts with a browser subscription. If the endpoint belongs to someone else (shared
   * device, account switch), it is turned off so their notices stop arriving here. Knowing the endpoint is
   * proof of holding the browser subscription, so releasing it is safe.
   */
  async syncAsync(userId: number, endpoint: string): Promise<{ state: PushDeviceState; deviceId: number | null }> {
    await this.requireActiveUserAsync(userId)
    const hash = endpointHash(normalizeEndpoint(endpoint))
    const [existing] = await this.db
      .select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId, isActive: pushSubscriptions.isActive })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpointHash, hash))
      .limit(1)
    if (!existing || !existing.isActive) return { state: 'unknown', deviceId: null }
    if (existing.userId === userId) {
      await this.db.update(pushSubscriptions).set({ lastSeenAt: new Date() }).where(eq(pushSubscriptions.id, existing.id))
      return { state: 'active', deviceId: existing.id }
    }
    await this.db.transaction(async tx => {
      await this.deactivateAsync(tx, existing.id, 'AccountSwitched')
      await this.auditAsync(tx, 'SubscriptionReleased', existing.userId, existing.id, { signedInUserId: userId })
    })
    return { state: 'released', deviceId: null }
  }

  /** Turns this browser off for the signed-in person (disable button, or sign out). */
  async removeByEndpointAsync(userId: number, endpoint: string, reason: 'RemovedByUser' | 'SignedOut'): Promise<boolean> {
    await this.requireActiveUserAsync(userId)
    const hash = endpointHash(normalizeEndpoint(endpoint))
    return await this.db.transaction(async tx => {
      const [existing] = await tx
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .where(and(eq(pushSubscriptions.endpointHash, hash), eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.isActive, true)))
        .limit(1)
      if (!existing) return false
      await this.deactivateAsync(tx, existing.id, reason)
      await this.auditAsync(tx, 'SubscriptionRemoved', userId, existing.id, { reason })
      return true
    })
  }

  /** Removes one of the person's own devices from the device list. */
  async removeByIdAsync(userId: number, deviceId: number): Promise<boolean> {
    if (deviceId <= 0) throw new ArgumentError('Device ID must be positive.', 'id')
    await this.requireActiveUserAsync(userId)
    return await this.db.transaction(async tx => {
      const [existing] = await tx
        .select({ id: pushSubscriptions.id })
        .from(pushSubscriptions)
        .where(and(eq(pushSubscriptions.id, deviceId), eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.isActive, true)))
        .limit(1)
      if (!existing) return false
      await this.deactivateAsync(tx, existing.id, 'RemovedByUser')
      await this.auditAsync(tx, 'SubscriptionRemoved', userId, existing.id, { reason: 'RemovedByUser' })
      return true
    })
  }

  async getPreferencesAsync(userId: number): Promise<PushPreferencesDto> {
    await this.requireActiveUserAsync(userId)
    const [row] = await this.db
      .select({ disabled: userNotificationPreferences.disabledPushCategories })
      .from(userNotificationPreferences)
      .where(eq(userNotificationPreferences.userId, userId))
      .limit(1)
    return {
      disabledCategories: (row?.disabled ?? []).filter(isOptionalPushCategory),
      availableCategories: [...OptionalPushCategories],
    }
  }

  async setPreferencesAsync(userId: number, disabledCategories: string[]): Promise<PushPreferencesDto> {
    await this.requireActiveUserAsync(userId)
    const unknown = disabledCategories.filter(item => !isOptionalPushCategory(item))
    if (unknown.length > 0) throw new ArgumentError('One or more notification categories are not valid.', 'disabledCategories')
    const disabled = [...new Set(disabledCategories)].filter(isOptionalPushCategory).sort()
    await this.db.transaction(async tx => {
      await tx.execute(sql`
        INSERT INTO "UserNotificationPreferences" ("UserId", "DisabledPushCategories", "UpdatedAt")
        VALUES (${userId}, ${`{${disabled.join(',')}}`}::text[], now())
        ON CONFLICT ("UserId") DO UPDATE SET "DisabledPushCategories" = EXCLUDED."DisabledPushCategories", "UpdatedAt" = now()`)
      await this.auditAsync(tx, 'PreferencesChanged', userId, null, { disabledCategories: disabled })
    })
    return { disabledCategories: disabled, availableCategories: [...OptionalPushCategories] }
  }

  /** Sends a test notice to the signed-in person's own devices only. */
  async sendTestAsync(userId: number): Promise<PushTestResultDto> {
    await this.requireActiveUserAsync(userId)
    const devices = await this.listDevicesAsync(userId)
    const now = new Date()
    const created = await this.writer.createAsync({
      idempotencyKey: `test:${userId}:${now.getTime()}`,
      recipientUserId: userId,
      projectId: null,
      taskKey: `test:${userId}:${now.getTime()}`,
      taskType: 'Test',
      title: 'Test notification',
      message: 'Notifications are working on this account.',
      targetPath: '/notifications',
      taskOpenedAt: now,
      taskDueAt: now,
      kind: 'Test',
      priority: 'ActionRequired',
      category: 'Account',
      recipientReason: 'SelfTest',
      pushTitle: 'Test notification',
      pushBody: 'Notifications are working on this device.',
    }, 'send')
    await this.auditAsync(this.db, 'TestRequested', userId, null, { devices: devices.length })
    const delivery = created && created.queuedDeliveries > 0
      ? await this.dispatcher().deliverNowAsync(created.id)
      : emptyDeliveryResult()
    return { devices: devices.length, delivery }
  }

  private async deactivateAsync(tx: DbExecutor, id: number, reason: string): Promise<void> {
    await tx.execute(sql`
      UPDATE "PushSubscriptions"
      SET "IsActive" = FALSE, "DeactivatedAt" = now(), "DeactivationReason" = ${reason}, "UpdatedAt" = now()
      WHERE "Id" = ${id} AND "IsActive"`)
  }

  private async auditAsync(tx: DbExecutor, eventType: string, userId: number | null, subscriptionId: number | null, details: object): Promise<void> {
    await tx.execute(sql`
      INSERT INTO "NotificationAuditEvents" ("EventType", "UserId", "PushSubscriptionId", "DetailsJson", "OccurredAt")
      VALUES (${eventType}, ${userId}, ${subscriptionId}, ${JSON.stringify(details)}::jsonb, now())`)
  }

  private async requireActiveUserAsync(userId: number): Promise<void> {
    if (userId <= 0) throw new UnauthorizedAccessError('The active account could not be verified.')
    const [user] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isActive, true)))
      .limit(1)
    if (!user) throw new UnauthorizedAccessError('The active account could not be verified.')
  }
}
