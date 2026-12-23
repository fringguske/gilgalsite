import { ServiceUnavailableError } from '../../Common/Exceptions'

export class MailboxNotFoundError extends ServiceUnavailableError {}

export interface EmailMessage {
  to: string
  subject: string
  text: string
  html: string
}

export interface IEmailSender {
  sendAsync(message: EmailMessage): Promise<void>
}
