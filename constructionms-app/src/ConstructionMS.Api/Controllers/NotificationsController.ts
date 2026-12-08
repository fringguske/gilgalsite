import { INT_MAX, Pagination } from '@/ConstructionMS.Application/Common/Pagination'
import type { NotificationCountResponseDto, NotificationReadResultDto } from '@/ConstructionMS.Application/DTOs/Tasks/TaskDtos'
import {
  NotificationOpenedRequestDto,
  NotificationPreferencesRequestDto,
  PushEndpointRequestDto,
  RegisterPushDeviceRequestDto,
} from '@/ConstructionMS.Application/DTOs/Notifications/PushDtos'
import type {
  IInAppNotificationService,
  NotificationOpenSource,
} from '@/ConstructionMS.Application/Services/Tasks/IInAppNotificationService'
import type { PushSubscriptionService } from '@/ConstructionMS.Infrastructure/Services/Notifications/PushSubscriptionService'
import { ApiResponse } from '../Common/ApiResponse'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../Common/ControllerBase'
import { scheduleNotificationQueueRun } from '../Workers/NotificationTrigger'

/**
 * The signed-in person's notifications, devices and settings. Every action works on the session's own user;
 * nothing here can read another person's notices or send to another person's device.
 */
export class NotificationsControllerImpl extends ControllerBase {
  constructor(
    private readonly notifications: IInAppNotificationService,
    private readonly push: PushSubscriptionService,
  ) { super() }

  async get(): Promise<ActionResult> {
    const page = this.queryInt('page', { defaultValue: 1, range: [1, INT_MAX] })
    const pageSize = this.queryInt('pageSize', { defaultValue: Pagination.DefaultPageSize, range: [1, Pagination.MaxPageSize] })
    const unreadOnly = this.queryBool('unreadOnly', false)
    const includeResolved = this.queryBool('includeResolved', false)
    const actionOnly = this.queryBool('actionOnly', false)
    return this.ok(ApiResponse.ok(await this.notifications.getAsync(
      this.currentUserId(), page, pageSize, { unreadOnly, includeResolved, actionOnly })))
  }

  async getUnreadCount(): Promise<ActionResult> {
    const body: NotificationCountResponseDto = {
      unreadCount: await this.notifications.getUnreadCountAsync(this.currentUserId()),
    }
    // The bell asks every minute while the app is open; use that to retry queued deliveries.
    scheduleNotificationQueueRun()
    return this.ok(ApiResponse.ok(body))
  }

  async markRead(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const found = await this.notifications.markReadAsync(id, this.currentUserId())
    if (!found) {
      return this.notFound(ApiResponse.fail<string>('The notification was not found.'))
    }

    const body: NotificationReadResultDto = { markedReadCount: 1 }
    return this.ok(ApiResponse.ok(body))
  }

  async markAllRead(): Promise<ActionResult> {
    const body: NotificationReadResultDto = {
      markedReadCount: await this.notifications.markAllReadAsync(this.currentUserId()),
    }
    return this.ok(ApiResponse.ok(body))
  }

  async opened(): Promise<ActionResult> {
    const id = this.routeInt('id')
    const request = await this.fromBody(NotificationOpenedRequestDto)
    const found = await this.notifications.recordOpenedAsync(id, this.currentUserId(), request.source as NotificationOpenSource)
    if (!found) return this.notFound(ApiResponse.fail<string>('The notification was not found.'))
    return this.noContent()
  }

  async pushConfig(): Promise<ActionResult> {
    return this.ok(ApiResponse.ok(this.push.getConfig()))
  }

  async listDevices(): Promise<ActionResult> {
    return this.ok(ApiResponse.ok(await this.push.listDevicesAsync(this.currentUserId())))
  }

  async registerDevice(): Promise<ActionResult> {
    const request = await this.fromBody(RegisterPushDeviceRequestDto)
    const id = await this.push.registerAsync(this.currentUserId(), {
      endpoint: request.endpoint,
      p256dh: request.keys.p256dh,
      auth: request.keys.auth,
      expirationTime: request.expirationTime,
      deviceLabel: request.deviceLabel,
    }, this.httpContext.request.headers.get('user-agent'))
    return this.ok(ApiResponse.ok({ deviceId: id }))
  }

  async syncDevice(): Promise<ActionResult> {
    const request = await this.fromBody(PushEndpointRequestDto)
    return this.ok(ApiResponse.ok(await this.push.syncAsync(this.currentUserId(), request.endpoint)))
  }

  async removeThisDevice(): Promise<ActionResult> {
    const request = await this.fromBody(PushEndpointRequestDto)
    const signingOut = this.queryBool('signOut', false)
    await this.push.removeByEndpointAsync(this.currentUserId(), request.endpoint, signingOut ? 'SignedOut' : 'RemovedByUser')
    return this.noContent()
  }

  async removeDevice(): Promise<ActionResult> {
    const found = await this.push.removeByIdAsync(this.currentUserId(), this.routeInt('id'))
    if (!found) return this.notFound(ApiResponse.fail<string>('The device was not found.'))
    return this.noContent()
  }

  async sendTest(): Promise<ActionResult> {
    return this.ok(ApiResponse.ok(await this.push.sendTestAsync(this.currentUserId())))
  }

  async getPreferences(): Promise<ActionResult> {
    return this.ok(ApiResponse.ok(await this.push.getPreferencesAsync(this.currentUserId())))
  }

  async setPreferences(): Promise<ActionResult> {
    const request = await this.fromBody(NotificationPreferencesRequestDto)
    return this.ok(ApiResponse.ok(await this.push.setPreferencesAsync(this.currentUserId(), request.disabledCategories)))
  }
}

export const NotificationsController: ControllerMetadata<NotificationsControllerImpl> = {
  route: 'notifications',
  create: services => new NotificationsControllerImpl(services.inAppNotificationService, services.pushSubscriptionService),
  actions: [
    { method: 'GET', template: '', handler: c => c.get() },
    { method: 'GET', template: 'unread-count', handler: c => c.getUnreadCount() },
    { method: 'POST', template: '{id:long}/read', handler: c => c.markRead() },
    { method: 'POST', template: 'read-all', handler: c => c.markAllRead() },
    { method: 'POST', template: '{id:long}/opened', rateLimit: 'notification-interaction', handler: c => c.opened() },
    { method: 'GET', template: 'push/config', handler: c => c.pushConfig() },
    { method: 'GET', template: 'push/devices', handler: c => c.listDevices() },
    { method: 'POST', template: 'push/devices', rateLimit: 'push-device', handler: c => c.registerDevice() },
    { method: 'POST', template: 'push/devices/sync', rateLimit: 'push-device', handler: c => c.syncDevice() },
    { method: 'POST', template: 'push/devices/remove', rateLimit: 'push-device', handler: c => c.removeThisDevice() },
    { method: 'DELETE', template: 'push/devices/{id:long}', rateLimit: 'push-device', handler: c => c.removeDevice() },
    { method: 'POST', template: 'push/test', rateLimit: 'push-test', handler: c => c.sendTest() },
    { method: 'GET', template: 'preferences', handler: c => c.getPreferences() },
    { method: 'PUT', template: 'preferences', rateLimit: 'push-device', handler: c => c.setPreferences() },
  ],
}
