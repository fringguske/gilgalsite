import type { ILogger } from '@/ConstructionMS.Application/Common/Logger'
import { createLogger } from '@/ConstructionMS.Application/Common/Logger'
import { ChangePasswordRequestDto } from '@/ConstructionMS.Application/DTOs/Auth/ChangePasswordRequestDto'
import { ChangeUsernameRequestDto } from '@/ConstructionMS.Application/DTOs/Auth/ChangeUsernameRequestDto'
import { toCurrentUserJson, type CurrentUserDto } from '@/ConstructionMS.Application/DTOs/Auth/CurrentUserDto'
import { LoginRequestDto } from '@/ConstructionMS.Application/DTOs/Auth/LoginRequestDto'
import {
  ChangeEmailRequestDto, ConfirmEmailRequestDto, ResetPasswordRequestDto, SendPasswordChangeCodeRequestDto,
  SendPasswordResetCodeRequestDto, VerifyLoginRequestDto,
} from '@/ConstructionMS.Application/DTOs/Auth/EmailVerificationDtos'
import { RegisterAccessRequestDto } from '@/ConstructionMS.Application/DTOs/Auth/RegisterAccessRequestDto'
import { SwitchRoleRequestDto } from '@/ConstructionMS.Application/DTOs/Auth/SwitchRoleRequestDto'
import type { IAccessRequestService } from '@/ConstructionMS.Application/Services/Auth/IAccessRequestService'
import type { IAuthenticationService } from '@/ConstructionMS.Application/Services/Auth/IAuthenticationService'
import type { ICredentialService } from '@/ConstructionMS.Application/Services/Auth/ICredentialService'
import { ApiResponse } from '../Common/ApiResponse'
import { signIn, signOut } from '../Common/Authentication'
import { clearPendingLogin, isRemembered, pendingLogin, rememberBrowser, startLogin } from '../Common/LoginCookies'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../Common/ControllerBase'

export class AuthControllerImpl extends ControllerBase {
  constructor(
    private readonly authenticationService: IAuthenticationService,
    private readonly accessRequestService: IAccessRequestService,
    private readonly credentialService: ICredentialService,
    private readonly logger: ILogger,
  ) { super() }

  async register(): Promise<ActionResult> {
    const request = await this.fromBody(RegisterAccessRequestDto)
    const accessRequest = await this.accessRequestService.registerAsync(request)
    return this.statusCode(201, ApiResponse.ok(accessRequest))
  }

  async login(): Promise<ActionResult> {
    const request = await this.fromBody(LoginRequestDto)
    const user = await this.authenticationService.authenticateAsync(request)
    if (user === null) {
      return this.unauthorized(ApiResponse.fail('Invalid username or password.'))
    }

    if (!user.emailVerified || !await isRemembered(this.httpContext, user)) {
      return this.sendLoginCode(user)
    }
    clearPendingLogin(this.httpContext)
    await this.signInAsync(user)
    return this.ok(ApiResponse.ok(toCurrentUserJson(user)))
  }

  private async sendLoginCode(user: CurrentUserDto, previousCodeId?: number): Promise<ActionResult> {
    const { codeId, sent, administratorAssisted } = await this.httpContext.services.emailVerificationService.sendLoginCodeAsync(user, previousCodeId)
    await startLogin(this.httpContext, user, codeId, sent.expiresAt)
    return this.statusCode(202, ApiResponse.ok({
      verificationRequired: true,
      ...sent,
      administratorAssisted,
      sentTo: administratorAssisted ? 'your Administrator' : sent.sentTo.replace(/^(.).*@/, '$1•••@'),
    }))
  }

  async resendLoginCode(): Promise<ActionResult> {
    const pending = await pendingLogin(this.httpContext)
    if (!pending) return this.unauthorized(ApiResponse.fail('Go back and sign in again to request a code.'))
    return this.sendLoginCode(pending.user, pending.codeId)
  }

  async verifyLogin(): Promise<ActionResult> {
    const request = await this.fromBody(VerifyLoginRequestDto)
    const pending = await pendingLogin(this.httpContext)
    if (!pending) return this.unauthorized(ApiResponse.fail('This sign-in has expired. Go back and sign in again.'))
    const { user, codeId } = pending
    const { administratorAssisted } = await this.httpContext.services.emailVerificationService.verifyLoginAsync(user, codeId, request.verificationCode)
    if (!administratorAssisted) user.emailVerified = true
    await this.signInAsync(user)
    clearPendingLogin(this.httpContext)
    if (!administratorAssisted && request.rememberBrowser) await rememberBrowser(this.httpContext, user)
    return this.ok(ApiResponse.ok(toCurrentUserJson(user)))
  }

  async me(): Promise<ActionResult> {
    const user = await this.authenticationService.getCurrentUserAsync(this.currentUserId())
    return user === null
      ? this.unauthorized(ApiResponse.fail('The authenticated user is inactive.'))
      : this.ok(ApiResponse.ok(toCurrentUserJson(user)))
  }

  /**
   * Changes only the current session's workspace role: for the explicitly configured IT verification account, or
   * an Administrator working as the CEO. The database role remains unchanged.
   */
  async switchRole(): Promise<ActionResult> {
    const request = await this.fromBody(SwitchRoleRequestDto)
    const userId = this.currentUserId()
    const previousRole = this.currentRole()
    const user = await this.authenticationService.getCurrentUserAsync(userId, request.role.trim())
    if (user === null || user.availableRoles.length < 2) {
      return this.statusCode(403, ApiResponse.fail('Role switching is not enabled for this account.'))
    }

    await this.signInAsync(user)
    this.logger.information(
      'Workspace role changed for user {UserId}: {PreviousRole} -> {EffectiveRole}.',
      { UserId: userId, PreviousRole: previousRole, EffectiveRole: user.role })

    return this.ok(ApiResponse.ok(toCurrentUserJson(user)))
  }

  async changeUsername(): Promise<ActionResult> {
    const request = await this.fromBody(ChangeUsernameRequestDto)
    await this.credentialService.changeUsernameAsync(this.currentUserId(), request)
    signOut(this.httpContext)
    return this.noContent()
  }

  /** Checks the current password, then emails a one-time code to the account's address. */
  async sendPasswordChangeCode(): Promise<ActionResult> {
    const request = await this.fromBody(SendPasswordChangeCodeRequestDto)
    const sent = await this.credentialService.sendPasswordChangeCodeAsync(this.currentUserId(), request)
    return this.ok(ApiResponse.ok(sent))
  }

  async changePassword(): Promise<ActionResult> {
    const request = await this.fromBody(ChangePasswordRequestDto)
    await this.credentialService.changePasswordAsync(this.currentUserId(), request)
    signOut(this.httpContext)
    return this.noContent()
  }

  /** Checks the current password, then emails a one-time code to the address to confirm. */
  async changeEmail(): Promise<ActionResult> {
    const request = await this.fromBody(ChangeEmailRequestDto)
    const sent = await this.credentialService.startEmailConfirmationAsync(this.currentUserId(), request)
    return this.ok(ApiResponse.ok(sent))
  }

  /** Saves the address the code was sent to as confirmed and returns the refreshed current user. */
  async confirmEmail(): Promise<ActionResult> {
    const request = await this.fromBody(ConfirmEmailRequestDto)
    const userId = this.currentUserId()
    await this.credentialService.confirmEmailAsync(userId, request)
    const user = await this.authenticationService.getCurrentUserAsync(userId)
    return user === null
      ? this.unauthorized(ApiResponse.fail('The authenticated user is inactive.'))
      : this.ok(ApiResponse.ok(toCurrentUserJson(user)))
  }

  /**
   * Forgotten password: emails a code to the account's confirmed address. Answers 204 whether or not
   * a code was sent, so it cannot be used to find out which accounts exist.
   */
  async sendPasswordResetCode(): Promise<ActionResult> {
    const request = await this.fromBody(SendPasswordResetCodeRequestDto)
    await this.credentialService.sendPasswordResetCodeAsync(request)
    return this.noContent()
  }

  /** Sets a new password with the emailed code instead of the current password; every session ends. */
  async resetPassword(): Promise<ActionResult> {
    const request = await this.fromBody(ResetPasswordRequestDto)
    await this.credentialService.resetPasswordAsync(request)
    signOut(this.httpContext)
    return this.noContent()
  }

  async logout(): Promise<ActionResult> {
    clearPendingLogin(this.httpContext)
    signOut(this.httpContext)
    return this.noContent()
  }

  private signInAsync(user: CurrentUserDto): Promise<void> {
    return signIn(this.httpContext, {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      credentialVersion: user.credentialVersion,
    })
  }
}

export const AuthController: ControllerMetadata<AuthControllerImpl> = {
  route: 'auth',
  create: services => new AuthControllerImpl(
    services.authenticationService,
    services.accessRequestService,
    services.credentialService,
    createLogger('AuthController')),
  actions: [
    { method: 'POST', template: 'register', allowAnonymous: true, rateLimit: 'login', handler: c => c.register() },
    { method: 'POST', template: 'login', allowAnonymous: true, rateLimit: 'login', handler: c => c.login() },
    { method: 'POST', template: 'login/verify', allowAnonymous: true, rateLimit: 'verification-code', handler: c => c.verifyLogin() },
    { method: 'POST', template: 'login/resend', allowAnonymous: true, rateLimit: 'login', handler: c => c.resendLoginCode() },
    { method: 'GET', template: 'me', handler: c => c.me() },
    { method: 'POST', template: 'role-context', handler: c => c.switchRole() },
    { method: 'POST', template: 'change-username', handler: c => c.changeUsername() },
    { method: 'POST', template: 'change-password/code', rateLimit: 'verification-code', handler: c => c.sendPasswordChangeCode() },
    { method: 'POST', template: 'change-password', handler: c => c.changePassword() },
    { method: 'POST', template: 'email', rateLimit: 'verification-code', handler: c => c.changeEmail() },
    { method: 'POST', template: 'email/verify', rateLimit: 'verification-code', handler: c => c.confirmEmail() },
    { method: 'POST', template: 'password-reset/code', allowAnonymous: true, rateLimit: 'password-reset', handler: c => c.sendPasswordResetCode() },
    { method: 'POST', template: 'password-reset', allowAnonymous: true, rateLimit: 'password-reset', handler: c => c.resetPassword() },
    { method: 'POST', template: 'logout', handler: c => c.logout() },
  ],
}
