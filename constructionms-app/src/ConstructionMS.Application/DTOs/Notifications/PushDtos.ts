import { dto, f, type InferDto } from '../../Common/Validation'

const base64Url = '^[A-Za-z0-9_-]+={0,2}$'

export const PushSubscriptionKeysDto = dto({
  p256dh: f.string().stringLength(200, 80).regex(base64Url, 'The device key is not valid.'),
  auth: f.string().stringLength(100, 16).regex(base64Url, 'The device key is not valid.'),
})
export type PushSubscriptionKeysDto = InferDto<typeof PushSubscriptionKeysDto>

/** The browser's PushSubscription.toJSON(), plus an optional device name. */
export const RegisterPushDeviceRequestDto = dto({
  endpoint: f.string().stringLength(2048, 20),
  expirationTime: f.double().nullable(),
  keys: f.object(PushSubscriptionKeysDto),
  deviceLabel: f.string().nullable().stringLength(120),
})
export type RegisterPushDeviceRequestDto = InferDto<typeof RegisterPushDeviceRequestDto>

export const PushEndpointRequestDto = dto({
  endpoint: f.string().stringLength(2048, 20),
})
export type PushEndpointRequestDto = InferDto<typeof PushEndpointRequestDto>

export const NotificationPreferencesRequestDto = dto({
  disabledCategories: f.list(f.string().stringLength(30)).maxLength(10),
})
export type NotificationPreferencesRequestDto = InferDto<typeof NotificationPreferencesRequestDto>

export const NotificationOpenedRequestDto = dto({
  source: f.string().regex('^(Push|Bell|Page)$', 'Source must be Push, Bell or Page.'),
})
export type NotificationOpenedRequestDto = InferDto<typeof NotificationOpenedRequestDto>

/** Sent by the phone's service worker when it shows a push, so the server knows the push reached the device. */
export const PushReceiptRequestDto = dto({
  deliveryId: f.long().range(1, Number.MAX_SAFE_INTEGER),
  token: f.string().stringLength(32, 32).regex('^[A-Za-z0-9_-]+$', 'The receipt is not valid.'),
})
export type PushReceiptRequestDto = InferDto<typeof PushReceiptRequestDto>
