import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import type { z } from 'zod';
import type { Principal } from '../common/request-context';
import { Contract, ValidBody } from '../openapi/contract';
import {
  ChangePasswordBody, LoginBody, OtpRequestBody, OtpRequestedSchema, OtpVerifyBody, PublicUserSchema, RefreshBody,
  SessionListSchema, TokenResponseSchema, TotpConfirmBody, TotpConfirmedSchema, TotpEnrollmentSchema, UpdateMeBody,
} from './auth.contracts';
import { AuthService } from './auth.service';
import { Can, CurrentPrincipal, Public } from './decorators';

const TOKEN_ERRORS = ['OTP_INVALID', 'OTP_LOCKED', 'ACCOUNT_SUSPENDED'] as const;

/** docs/05 "Auth & identity". Tokens are tenant-bound (AccessGuard). */
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('otp/request') @Public() @HttpCode(202)
  @Contract({
    operationId: 'requestOtp', tag: 'Auth', summary: 'Send a sign-in code by SMS',
    description: 'Same response whether or not the number has an account. Rate-limited per phone and per IP.',
    body: OtpRequestBody, response: { status: 202, schema: OtpRequestedSchema },
  })
  async requestOtp(@ValidBody() b: z.infer<typeof OtpRequestBody>) {
    const r = await this.auth.requestOtp(b.phone);
    return { sentTo: r.phone, expiresAt: r.expiresAt.toISOString() };
  }

  @Post('otp/verify') @Public() @HttpCode(200)
  @Contract({
    operationId: 'verifyOtp', tag: 'Auth', summary: 'Sign in (or sign up as a customer) with the SMS code',
    body: OtpVerifyBody, response: { status: 200, schema: TokenResponseSchema }, errors: TOKEN_ERRORS,
  })
  verifyOtp(@ValidBody() b: z.infer<typeof OtpVerifyBody>) {
    return this.auth.verifyOtp(b.phone, b.code, b.deviceId ?? null);
  }

  @Post('login') @Public() @HttpCode(200)
  @Contract({
    operationId: 'login', tag: 'Auth', summary: 'Sign in with email or phone and password',
    description: 'Staff who have set up an authenticator must send `totp`; without it the answer is MFA_REQUIRED.',
    body: LoginBody, response: { status: 200, schema: TokenResponseSchema },
    errors: ['INVALID_CREDENTIALS', 'MFA_REQUIRED', 'TOTP_INVALID', 'ACCOUNT_SUSPENDED'],
  })
  login(@ValidBody() b: z.infer<typeof LoginBody>) {
    return this.auth.login(b);
  }

  @Post('refresh') @Public() @HttpCode(200)
  @Contract({
    operationId: 'refreshSession', tag: 'Auth', summary: 'Exchange a refresh token for new tokens',
    description: 'Rotates the refresh token and re-reads roles. Reusing an old refresh token revokes the whole login.',
    body: RefreshBody, response: { status: 200, schema: TokenResponseSchema },
    errors: ['REFRESH_INVALID', 'REFRESH_REUSED', 'REFRESH_CONCURRENT', 'ACCOUNT_SUSPENDED'],
  })
  refresh(@ValidBody() b: z.infer<typeof RefreshBody>) {
    return this.auth.refresh(b.refreshToken);
  }

  @Post('logout') @Can('session.manage.own') @HttpCode(204)
  @Contract({ operationId: 'logout', tag: 'Auth', summary: 'End the current login', response: { status: 204 } })
  async logout(@CurrentPrincipal() p: Principal) {
    await this.auth.logout(p);
  }

  @Get('sessions') @Can('session.manage.own')
  @Contract({ operationId: 'listSessions', tag: 'Auth', summary: 'Devices signed in to this account', response: { status: 200, schema: SessionListSchema } })
  async sessions(@CurrentPrincipal() p: Principal) {
    return { data: await this.auth.listSessions(p) };
  }

  @Delete('sessions/:id') @Can('session.manage.own') @HttpCode(204)
  @Contract({ operationId: 'revokeSession', tag: 'Auth', summary: 'Sign out one device', response: { status: 204 } })
  async revoke(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.auth.revokeSession(p, id);
  }

  @Post('totp/enroll') @Can('me.update') @HttpCode(200)
  @Contract({
    operationId: 'startTotpEnrollment', tag: 'Auth', summary: 'Start authenticator-app setup',
    response: { status: 200, schema: TotpEnrollmentSchema }, errors: ['TOTP_ALREADY_ENROLLED'],
  })
  startTotp(@CurrentPrincipal() p: Principal) {
    return this.auth.startTotp(p);
  }

  @Post('totp/confirm') @Can('me.update') @HttpCode(200)
  @Contract({
    operationId: 'confirmTotpEnrollment', tag: 'Auth', summary: 'Finish authenticator setup',
    description: 'Upgrades the current login to MFA and returns an access token that includes staff roles.',
    body: TotpConfirmBody, response: { status: 200, schema: TotpConfirmedSchema },
    errors: ['TOTP_INVALID', 'TOTP_NOT_STARTED', 'TOTP_ALREADY_ENROLLED'],
  })
  confirmTotp(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof TotpConfirmBody>) {
    return this.auth.confirmTotp(p, b.code);
  }
}

@Controller('me')
export class MeController {
  constructor(private readonly auth: AuthService) {}

  @Get() @Can('me.read')
  @Contract({ operationId: 'getMe', tag: 'Me', summary: 'The signed-in user', response: { status: 200, schema: PublicUserSchema } })
  me(@CurrentPrincipal() p: Principal) {
    return this.auth.me(p);
  }

  @Patch() @Can('me.update')
  @Contract({ operationId: 'updateMe', tag: 'Me', summary: 'Edit profile', body: UpdateMeBody, response: { status: 200, schema: PublicUserSchema } })
  update(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof UpdateMeBody>) {
    return this.auth.updateMe(p, b);
  }

  @Post('password') @Can('me.update') @HttpCode(204)
  @Contract({
    operationId: 'changePassword', tag: 'Me', summary: 'Set or change the password',
    description: 'Signs out every other device. The current password is required when one exists.',
    body: ChangePasswordBody, response: { status: 204 }, errors: ['CURRENT_PASSWORD_INVALID'],
  })
  async password(@CurrentPrincipal() p: Principal, @ValidBody() b: z.infer<typeof ChangePasswordBody>) {
    await this.auth.changePassword(p, b.currentPassword, b.newPassword);
  }
}
