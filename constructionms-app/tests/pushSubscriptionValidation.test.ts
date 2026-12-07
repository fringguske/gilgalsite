import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  base64UrlByteLength,
  describeDevice,
  isAllowedPushHost,
  parseExtraPushHosts,
  validatePushSubscription,
} from '../src/ConstructionMS.Application/Notifications/PushSubscriptionValidation'

const p256dh = Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString('base64url')
const auth = randomBytes(16).toString('base64url')
const check = (endpoint: string, keys: { p256dh?: string; auth?: string } = {}) =>
  validatePushSubscription({ endpoint, p256dh: keys.p256dh ?? p256dh, auth: keys.auth ?? auth })

test('real browser push services are accepted', () => {
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc:APA91b-xyz',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB',
    'https://web.push.apple.com/QGuQyavXutnMH',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAAB',
  ]) assert.equal(check(endpoint).ok, true, endpoint)
})

test('anything that could reach an internal or attacker host is refused (SSRF)', () => {
  for (const endpoint of [
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://169.254.169.254/latest/meta-data',
    'https://127.0.0.1/push',
    'https://[::1]/push',
    'https://10.0.0.5/push',
    'https://2130706433/push',
    'https://0x7f000001/push',
    'https://localhost/push',
    'https://internal.corp/push',
    'https://fcm.googleapis.com.evil.test/push',
    'https://evilfcm.googleapis.com.test/push',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://user:pass@fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com/fcm/send/abc#frag',
    'https://push.apple.com/x',
    'file:///etc/passwd',
    'not a url',
    `https://fcm.googleapis.com/${'a'.repeat(2100)}`,
  ]) assert.equal(check(endpoint).ok, false, endpoint)
})

test('device keys must have the right sizes', () => {
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc'
  assert.equal(check(endpoint, { p256dh: randomBytes(32).toString('base64url') }).ok, false)
  assert.equal(check(endpoint, { auth: randomBytes(8).toString('base64url') }).ok, false)
  assert.equal(check(endpoint, { auth: 'not base64!' }).ok, false)
  assert.equal(base64UrlByteLength(randomBytes(65).toString('base64url')), 65)
  assert.equal(base64UrlByteLength('abc$'), null)
})

test('extra hosts are exact names only, never IP addresses', () => {
  assert.deepEqual(parseExtraPushHosts(' push.example.com , 10.0.0.1, [::1], Bad Host '), ['push.example.com'])
  assert.equal(isAllowedPushHost('push.example.com', ['push.example.com']), true)
  assert.equal(isAllowedPushHost('sub.push.example.com', ['push.example.com']), false)
})

test('device names are short and generic', () => {
  assert.equal(describeDevice('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'), 'Chrome on Android')
  assert.equal(describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'), 'Safari on iPhone')
  assert.equal(describeDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge on Windows')
  assert.equal(describeDevice(null), 'Browser on device')
})
