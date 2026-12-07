import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import type { IncomingHttpHeaders } from 'node:http'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import webpush from 'web-push'
// http_ece ships with web-push and can decrypt what web-push encrypts.
import ece from 'http_ece'
import { PushNotificationOptions } from '../src/ConstructionMS.Application/Configuration/PushNotificationOptions'
import { WebPushSender, pushTopic } from '../src/ConstructionMS.Infrastructure/Services/Notifications/PushSender'

function selfSignedCert(): { key: Buffer; cert: Buffer } | null {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'gs-push-'))
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
  } catch {
    return null
  }
}

test('payloads are encrypted for the device and sent with VAPID, TTL, urgency and topic', async t => {
  const tls = selfSignedCert()
  if (!tls) { t.skip('openssl is not available'); return }
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

  const received: { headers: IncomingHttpHeaders; body: Buffer; path: string }[] = []
  const server = createServer(tls, (request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk as Buffer))
    request.on('end', () => {
      received.push({ headers: request.headers, body: Buffer.concat(chunks), path: request.url ?? '' })
      const status = request.url?.includes('/gone') ? 410 : request.url?.includes('/busy') ? 429 : 201
      response.writeHead(status, status === 429 ? { 'Retry-After': '90' } : {})
      response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  t.after(() => server.close())

  const vapid = webpush.generateVAPIDKeys()
  const options = PushNotificationOptions.fromEnvironment({
    NEXT_PUBLIC_VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:ops@gilgalsite.example',
  } as unknown as NodeJS.ProcessEnv)
  assert.equal(options.enabled, true)
  const device = createECDH('prime256v1'); device.generateKeys()
  const authSecret = randomBytes(16)
  const target = (path: string) => ({ endpoint: `https://localhost:${port}${path}`, p256dh: device.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') })
  const sender = new WebPushSender(options)
  const payload = JSON.stringify({ v: 1, id: 3, title: 'Approve purchase order', body: 'Gilgal 3: A purchase order needs your approval.', url: '/purchase-orders?n=3' })

  const ok = await sender.sendAsync(target('/push/ok'), payload, { ttlSeconds: 3600, urgency: 'high' }, pushTopic('po-approval:9'))
  assert.equal(ok.statusCode, 201)
  const first = received[0]!
  assert.equal(first.headers.ttl, '3600')
  assert.equal(first.headers.urgency, 'high')
  assert.equal(first.headers.topic, pushTopic('po-approval:9'))
  assert.equal(first.headers['content-encoding'], 'aes128gcm')
  assert.match(String(first.headers.authorization), /^vapid t=.+, k=/)
  const plain = ece.decrypt(first.body, { version: 'aes128gcm', privateKey: device, authSecret })
  assert.equal(plain.toString('utf8'), payload)
  assert.ok(!first.body.toString('utf8').includes('purchase order'), 'the body on the wire is encrypted')

  const gone = await sender.sendAsync(target('/push/gone'), payload, { ttlSeconds: 60, urgency: 'normal' }, null)
  assert.equal(gone.statusCode, 410)
  assert.ok(!(gone.error ?? '').includes('localhost'), 'errors never contain the endpoint')
  const busy = await sender.sendAsync(target('/push/busy'), payload, { ttlSeconds: 60, urgency: 'normal' }, null)
  assert.equal(busy.statusCode, 429)
  assert.equal(busy.retryAfter, '90')
  const down = await sender.sendAsync({ ...target('/x'), endpoint: 'https://localhost:1/x' }, payload, { ttlSeconds: 60, urgency: 'normal' }, null)
  assert.equal(down.statusCode, null)
})

test('the sender does nothing when push is not configured', async () => {
  const sender = new WebPushSender(PushNotificationOptions.fromEnvironment({} as unknown as NodeJS.ProcessEnv))
  const result = await sender.sendAsync({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', p256dh: 'x', auth: 'y' }, '{}', { ttlSeconds: 60, urgency: 'normal' }, null)
  assert.equal(result.statusCode, null)
  assert.match(result.error ?? '', /not configured/)
})
