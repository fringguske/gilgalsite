import assert from 'node:assert/strict'
import { test } from 'node:test'
import nodemailer from 'nodemailer'
import { ServiceUnavailableError } from '../src/ConstructionMS.Application/Common/Exceptions'
import { MailboxNotFoundError } from '../src/ConstructionMS.Application/Services/Email/IEmailSender'
import { SmtpEmailSender } from '../src/ConstructionMS.Infrastructure/Services/Email/SmtpEmailSender'

test('only permanent recipient address errors qualify for administrator delivery', async t => {
  let failure: Error
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async () => { throw failure },
  }))
  const sender = new SmtpEmailSender({
    enabled: true, host: 'test.invalid', port: 465, user: 'test', password: 'test', from: 'test@test.invalid',
  }, { information() {}, warning() {}, error() {} })
  for (const [command, response, missing] of [
    ['RCPT TO', '550 5.1.1 The email account does not exist', true],
    ['RCPT TO', '550 No such user', true],
    ['RCPT TO', '550 5.7.1 Access denied', false],
    ['RCPT TO', '450 Mailbox not found', false],
    ['MAIL FROM', '550 5.1.1 Unknown user', false],
    ['AUTH PLAIN', '535 Authentication failed', false],
  ] as const) {
    failure = Object.assign(new Error(response), { command, response, responseCode: Number(response.slice(0, 3)) })
    await assert.rejects(sender.sendAsync({ to: 'user@test.invalid', subject: '', text: '', html: '' }),
      error => error instanceof ServiceUnavailableError && (error instanceof MailboxNotFoundError) === missing, response)
  }
})
