import { base64UrlByteLength, parseExtraPushHosts } from '../Notifications/PushSubscriptionValidation'

/**
 * Web Push and reminder settings. Push is off (and the app works as before, bell only) until all three
 * VAPID values are set. Reminder and escalation timing are settings, not fixed policy.
 */
export interface PushNotificationOptions {
  /** True when the VAPID keys and subject are present and well formed. */
  enabled: boolean
  /** Why push is off, for the settings page and logs. Never contains a key. */
  disabledReason: string | null
  vapidPublicKey: string | null
  vapidPrivateKey: string | null
  vapidSubject: string | null
  /** Hours after the due time before a CEO hears about unfinished work. 0 turns escalation off. */
  escalationAfterHours: number
  /** Role that receives escalations. */
  escalationRole: string
  /** Hours between repeat overdue reminders. 0 means one overdue reminder per task. */
  reminderRepeatHours: number
  /** Most overdue reminders for one task, counting the first. */
  maxReminders: number
  /** Most phone pushes per person in one run; the rest stay in the bell. Prevents notification storms. */
  maxPushesPerUserPerRun: number
  /** A queued push older than this is not sent; the bell still shows it. */
  pushMaxAgeHours: number
  /** Minutes to wait for the phone to confirm a push before sending it again. */
  resendAfterMinutes: number
  /** How many times an unconfirmed push is sent again before it is marked "not confirmed". */
  maxResends: number
  extraPushHosts: string[]
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  const value = raw === undefined || raw.trim() === '' ? fallback : Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}.`)
  }
  return value
}

function clean(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export const PushNotificationOptions = Object.freeze({
  /**
   * Env: NEXT_PUBLIC_VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto: or https: address),
   * NOTIFY_ESCALATION_AFTER_HOURS, NOTIFY_ESCALATION_ROLE, NOTIFY_REMINDER_REPEAT_HOURS, NOTIFY_MAX_REMINDERS,
   * NOTIFY_MAX_PUSHES_PER_RUN, NOTIFY_PUSH_MAX_AGE_HOURS, NOTIFY_RESEND_AFTER_MINUTES, NOTIFY_MAX_RESENDS,
   * PUSH_ALLOWED_HOSTS.
   */
  fromEnvironment(env: NodeJS.ProcessEnv = process.env): PushNotificationOptions {
    const publicKey = clean(env.NEXT_PUBLIC_VAPID_PUBLIC_KEY)
    const privateKey = clean(env.VAPID_PRIVATE_KEY)
    const subject = clean(env.VAPID_SUBJECT)
    let disabledReason: string | null = null
    if (!publicKey || !privateKey || !subject) disabledReason = 'Push keys are not set on the server.'
    else if (base64UrlByteLength(publicKey) !== 65) disabledReason = 'NEXT_PUBLIC_VAPID_PUBLIC_KEY is not a valid VAPID public key.'
    else if (base64UrlByteLength(privateKey) !== 32) disabledReason = 'VAPID_PRIVATE_KEY is not a valid VAPID private key.'
    else if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(subject)) disabledReason = 'VAPID_SUBJECT must be a mailto: or https: address.'

    const enabled = disabledReason === null
    return {
      enabled,
      disabledReason,
      vapidPublicKey: enabled ? publicKey : null,
      vapidPrivateKey: enabled ? privateKey : null,
      vapidSubject: enabled ? subject : null,
      escalationAfterHours: readInt(env, 'NOTIFY_ESCALATION_AFTER_HOURS', 0, 0, 720),
      escalationRole: clean(env.NOTIFY_ESCALATION_ROLE) ?? 'CEO',
      reminderRepeatHours: readInt(env, 'NOTIFY_REMINDER_REPEAT_HOURS', 0, 0, 720),
      maxReminders: readInt(env, 'NOTIFY_MAX_REMINDERS', 3, 1, 20),
      maxPushesPerUserPerRun: readInt(env, 'NOTIFY_MAX_PUSHES_PER_RUN', 10, 1, 50),
      pushMaxAgeHours: readInt(env, 'NOTIFY_PUSH_MAX_AGE_HOURS', 24, 1, 168),
      resendAfterMinutes: readInt(env, 'NOTIFY_RESEND_AFTER_MINUTES', 10, 2, 720),
      maxResends: readInt(env, 'NOTIFY_MAX_RESENDS', 3, 0, 10),
      extraPushHosts: parseExtraPushHosts(env.PUSH_ALLOWED_HOSTS),
    }
  },
})
