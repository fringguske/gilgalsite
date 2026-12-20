import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, lt, ne } from 'drizzle-orm'
import { InvalidOperationError, UnauthorizedAccessError } from '@/ConstructionMS.Application/Common/Exceptions'
import type { VerificationCodeSentDto } from '@/ConstructionMS.Application/DTOs/Auth/EmailVerificationDtos'
import type { EmailMessage, IEmailSender } from '@/ConstructionMS.Application/Services/Email/IEmailSender'
import type { EmailVerificationPurpose } from '@/ConstructionMS.Domain/Entities/EmailVerificationCode'
import type { CurrentUserDto } from '@/ConstructionMS.Application/DTOs/Auth/CurrentUserDto'
import { SecurityAuditEventTypes, SecurityAuditSources } from '@/ConstructionMS.Domain/Entities/SecurityAuditEvent'
import type { AppDbContext, AppDbTransaction } from '../../Data/AppDbContext'
import { emailVerificationCodes, securityAuditEvents, users } from '../../Data/schema'

const Minute = 60_000
const CodeLifetimeMs = 10 * Minute
const ResendIntervalMs = Minute
const MaxCodesPerHour = 5
const MaxCodesPerDay = 10
const MaxFailedAttempts = 5
const RetentionMs = 24 * 60 * Minute

type OtherPurpose = Exclude<EmailVerificationPurpose, 'Login'>
const RestartLogin = 'This sign-in is no longer valid. Go back and sign in again.'
const TooManyAttempts = 'Too many incorrect codes. Request a new code.'

const Purposes: Record<EmailVerificationPurpose, { action: string; notice: string }> = {
  Login: {
    action: 'sign in on a new browser',
    notice: 'Never share this code. If you did not try to sign in, change your password and contact your Administrator.',
  },
  ChangePassword: { action: 'change your password', notice: 'Never share it.' },
  VerifyEmail: { action: 'confirm this email address', notice: 'If you did not ask for it, you can ignore this email.' },
  ResetPassword: { action: 'reset your password', notice: 'If you did not ask for it, tell your Administrator.' },
}

function composeEmail(purpose: EmailVerificationPurpose, code: string): Omit<EmailMessage, 'to'> {
  const { action, notice } = Purposes[purpose]
  return {
    subject: purpose === 'Login' ? 'Your Construction Management System sign-in code' : `${code} is your code to ${action}`,
    text: `Your Construction Management System code to ${action} is:\n\n${code}\n\nIt expires in 10 minutes. ${notice}\n`,
    html: `<p>Your Construction Management System code to ${action} is:</p>`
      + `<p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:16px 0">${code}</p>`
      + `<p>It expires in 10 minutes. ${notice}</p>`,
  }
}

/**
 * Issues and checks one-time emailed codes. A code is bound to one account, one purpose and the
 * address it was sent to, works once, and is stored only as an HMAC keyed with AUTH_SECRET.
 */
export class EmailVerificationService {
  constructor(
    private readonly db: AppDbContext,
    private readonly emailSender: IEmailSender | null,
  ) {}

  get enabled(): boolean {
    return this.emailSender !== null
  }

  /** Lets callers refuse an email-code operation before doing any other work. */
  ensureEnabled(): void {
    this.requireEmailSender()
  }

  async sendCodeAsync(userId: number, purpose: OtherPurpose, email: string): Promise<VerificationCodeSentDto> {
    return (await this.issueCodeAsync(userId, purpose, email)).sent
  }

  async sendLoginCodeAsync(user: CurrentUserDto, previousCodeId?: number) {
    const email = user.email.trim().toLowerCase()
    if (!/^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/.test(email)) {
      throw new InvalidOperationError('Ask your Administrator to correct the email address on your account.')
    }
    return this.issueCodeAsync(user.id, 'Login', email, previousCodeId)
  }

  private async issueCodeAsync(
    userId: number, purpose: EmailVerificationPurpose, email: string, previousCodeId?: number,
  ) {
    const emailSender = this.requireEmailSender()
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
    const now = new Date()

    const codeId = await this.db.transaction(async tx => {
      // Locking the account row serialises concurrent requests, so the limits below hold.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
      if (previousCodeId !== undefined) {
        const latest = await latestCode(tx, userId, purpose)
        if (!latest || latest.id !== previousCodeId || latest.consumedAt || latest.expiresAt <= now) {
          throw new UnauthorizedAccessError(RestartLogin)
        }
      }
      await tx
        .delete(emailVerificationCodes)
        .where(and(
          eq(emailVerificationCodes.userId, userId),
          lt(emailVerificationCodes.createdAt, new Date(now.getTime() - RetentionMs))))

      // A public password-reset request must not block an email needed to sign in.
      const bucket = purpose === 'Login' ? eq(emailVerificationCodes.purpose, 'Login') : ne(emailVerificationCodes.purpose, 'Login')
      const sentToday = await tx
        .select({ createdAt: emailVerificationCodes.createdAt })
        .from(emailVerificationCodes)
        .where(and(eq(emailVerificationCodes.userId, userId), bucket))
        .orderBy(desc(emailVerificationCodes.createdAt))
      const latest = sentToday[0]?.createdAt
      if (latest && now.getTime() - latest.getTime() < ResendIntervalMs) {
        const seconds = Math.ceil((latest.getTime() + ResendIntervalMs - now.getTime()) / 1000)
        throw new InvalidOperationError(`Wait ${seconds} seconds before requesting another code.`)
      }
      const sentThisHour = sentToday.filter(row => now.getTime() - row.createdAt.getTime() < 60 * Minute)
      if (sentThisHour.length >= MaxCodesPerHour) {
        const oldest = sentThisHour[sentThisHour.length - 1]!.createdAt
        const minutes = Math.ceil((oldest.getTime() + 60 * Minute - now.getTime()) / Minute)
        throw new InvalidOperationError(`Too many codes were requested. Try again in ${minutes} minutes.`)
      }
      if (sentToday.length >= MaxCodesPerDay) {
        throw new InvalidOperationError('Too many codes were requested today. Try again tomorrow or contact your Administrator.')
      }

      const [inserted] = await tx
        .insert(emailVerificationCodes)
        .values({
          userId,
          purpose,
          email,
          codeHash: hashCode(userId, purpose, email, code),
          createdAt: now,
          expiresAt: new Date(now.getTime() + CodeLifetimeMs),
        })
        .returning({ id: emailVerificationCodes.id })
      return inserted!.id
    })

    try {
      await emailSender.sendAsync({ to: email, ...composeEmail(purpose, code) })
    } catch (error) {
      // A code that never arrived must not count against the person's limits.
      await this.db.delete(emailVerificationCodes).where(eq(emailVerificationCodes.id, codeId))
      throw error
    }

    return {
      codeId,
      sent: {
        sentTo: email,
        expiresAt: new Date(now.getTime() + CodeLifetimeMs),
        resendAvailableAt: new Date(now.getTime() + ResendIntervalMs),
      },
    }
  }

  /**
   * Accepts the most recent code sent for this purpose and returns the address it was sent to.
   * A wrong guess is committed before the error is thrown, so it always counts.
   */
  async consumeCodeAsync(userId: number, purpose: OtherPurpose, code: string): Promise<string> {
    return this.consumeAsync(userId, purpose, code)
  }

  async verifyLoginAsync(user: CurrentUserDto, codeId: number, code: string): Promise<void> {
    await this.consumeAsync(user.id, 'Login', code, { user, codeId })
  }

  private async consumeAsync(
    userId: number, purpose: EmailVerificationPurpose, code: string, login?: { user: CurrentUserDto; codeId: number },
  ): Promise<string> {
    this.requireEmailSender()
    const now = new Date()
    const outcome = await this.db.transaction(async (tx): Promise<{ failure: string } | { email: string }> => {
      // Match the lock order used by issuance. A resend and a successful login cannot both win.
      if (login) {
        const [active] = await tx.select({ email: users.email }).from(users).where(and(
          eq(users.id, userId), eq(users.isActive, true),
          eq(users.credentialVersion, login.user.credentialVersion), eq(users.email, login.user.email),
        )).for('update')
        if (!active) return { failure: RestartLogin }
      }
      const latest = await latestCode(tx, userId, purpose)
      if (login && (latest?.id !== login.codeId || latest.email !== login.user.email.trim().toLowerCase())) {
        return { failure: RestartLogin }
      }
      if (!latest || latest.consumedAt !== null) {
        return { failure: 'Request a new verification code.' }
      }
      if (latest.expiresAt.getTime() <= now.getTime()) {
        return { failure: 'The verification code has expired. Request a new code.' }
      }
      if (latest.failedAttempts >= MaxFailedAttempts) {
        return { failure: TooManyAttempts }
      }

      if (!hashesMatch(latest.codeHash, hashCode(userId, purpose, latest.email, code))) {
        const failedAttempts = latest.failedAttempts + 1
        await tx
          .update(emailVerificationCodes)
          .set({ failedAttempts })
          .where(eq(emailVerificationCodes.id, latest.id))
        return { failure: failedAttempts >= MaxFailedAttempts ? TooManyAttempts : 'The verification code is incorrect.' }
      }

      await tx
        .update(emailVerificationCodes)
        .set({ consumedAt: now })
        .where(eq(emailVerificationCodes.id, latest.id))
      if (login && !login.user.emailVerified) {
        await tx.update(users).set({ emailVerifiedAt: now }).where(eq(users.id, userId))
        await tx.insert(securityAuditEvents).values({
          eventType: SecurityAuditEventTypes.EmailVerified,
          source: SecurityAuditSources.SelfService,
          targetUserId: userId,
          actorUserId: userId,
          occurredAt: now,
        })
      }
      return { email: latest.email }
    })

    if ('failure' in outcome) {
      throw new UnauthorizedAccessError(outcome.failure)
    }
    return outcome.email
  }

  private requireEmailSender(): IEmailSender {
    if (this.emailSender === null) {
      throw new InvalidOperationError('Email codes are not set up on this server yet. Ask your Administrator.')
    }
    return this.emailSender
  }
}

async function latestCode(tx: AppDbTransaction, userId: number, purpose: EmailVerificationPurpose) {
  const [latest] = await tx.select().from(emailVerificationCodes)
    .where(and(eq(emailVerificationCodes.userId, userId), eq(emailVerificationCodes.purpose, purpose)))
    .orderBy(desc(emailVerificationCodes.createdAt), desc(emailVerificationCodes.id))
    .limit(1).for('update')
  return latest
}

function hashCode(userId: number, purpose: string, email: string, code: string): string {
  const secret = process.env.AUTH_SECRET
  if (!secret || secret.length < 32) {
    throw new Error('AUTH_SECRET must be set to a random value of at least 32 characters.')
  }
  return createHmac('sha256', secret)
    .update(`email-verification:${userId}:${purpose}:${email}:${code}`)
    .digest('hex')
}

function hashesMatch(storedHash: string, candidateHash: string): boolean {
  const stored = Buffer.from(storedHash, 'hex')
  const candidate = Buffer.from(candidateHash, 'hex')
  return stored.length === candidate.length && timingSafeEqual(stored, candidate)
}
