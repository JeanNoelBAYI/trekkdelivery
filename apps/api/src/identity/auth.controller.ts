import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '../common/request-context';
import { ZodPipe } from '../common/zod.pipe';
import { AuthService } from './auth.service';
import { Can, CurrentPrincipal, Public } from './decorators';

const DeviceId = z.string().trim().min(1).max(100).regex(/^[\w.:-]+$/, 'letters, digits and . _ : - only').optional();
const Phone = z.string().trim().min(7).max(25);
const Code = z.string().trim().regex(/^\d{6}$/, 'must be 6 digits');

const OtpRequest = z.object({ phone: Phone, purpose: z.literal('login').default('login') });
const OtpVerify = z.object({ phone: Phone, code: Code, deviceId: DeviceId });
const Login = z.object({
  identifier: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(256),
  totp: Code.optional(),
  deviceId: DeviceId,
});
const Refresh = z.object({ refreshToken: z.string().min(40).max(200) });
const TotpConfirm = z.object({ code: Code });
const UpdateMe = z
  .object({
    displayName: z.string().trim().min(1).max(120).nullable().optional(),
    locale: z.enum(['en-NG', 'en', 'fr', 'yo', 'ha', 'ig', 'pcm']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
const ChangePassword = z.object({
  currentPassword: z.string().max(256).optional(),
  newPassword: z.string().max(256),
});

/** Docs 05 "Auth & identity". All tokens are tenant-bound; see AccessGuard. */
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  /** Sends a sign-in code. Same response whether or not the number has an account. */
  @Post('otp/request') @Public() @HttpCode(202)
  async requestOtp(@Body(new ZodPipe(OtpRequest)) b: z.infer<typeof OtpRequest>) {
    const r = await this.auth.requestOtp(b.phone);
    return { sentTo: r.phone, expiresAt: r.expiresAt.toISOString() };
  }

  /** Signs in (or signs up as a customer) with the code. */
  @Post('otp/verify') @Public() @HttpCode(200)
  verifyOtp(@Body(new ZodPipe(OtpVerify)) b: z.infer<typeof OtpVerify>) {
    return this.auth.verifyOtp(b.phone, b.code, b.deviceId ?? null);
  }

  /** Email or phone + password. Staff with an authenticator app must also send `totp`. */
  @Post('login') @Public() @HttpCode(200)
  login(@Body(new ZodPipe(Login)) b: z.infer<typeof Login>) {
    return this.auth.login(b);
  }

  @Post('refresh') @Public() @HttpCode(200)
  refresh(@Body(new ZodPipe(Refresh)) b: z.infer<typeof Refresh>) {
    return this.auth.refresh(b.refreshToken);
  }

  @Post('logout') @Can('session.manage.own') @HttpCode(204)
  async logout(@CurrentPrincipal() p: Principal) {
    await this.auth.logout(p);
  }

  @Get('sessions') @Can('session.manage.own')
  async sessions(@CurrentPrincipal() p: Principal) {
    return { data: await this.auth.listSessions(p) };
  }

  @Delete('sessions/:id') @Can('session.manage.own') @HttpCode(204)
  async revoke(@CurrentPrincipal() p: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    await this.auth.revokeSession(p, id);
  }

  /** Step 1 of authenticator setup: returns the secret and an otpauth:// URI for a QR code. */
  @Post('totp/enroll') @Can('me.update') @HttpCode(200)
  startTotp(@CurrentPrincipal() p: Principal) {
    return this.auth.startTotp(p);
  }

  /** Step 2: confirms with a code; the current session is upgraded and gets its staff roles. */
  @Post('totp/confirm') @Can('me.update') @HttpCode(200)
  confirmTotp(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(TotpConfirm)) b: z.infer<typeof TotpConfirm>) {
    return this.auth.confirmTotp(p, b.code);
  }
}

@Controller('me')
export class MeController {
  constructor(private readonly auth: AuthService) {}

  @Get() @Can('me.read')
  me(@CurrentPrincipal() p: Principal) {
    return this.auth.me(p);
  }

  @Patch() @Can('me.update')
  update(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(UpdateMe)) b: z.infer<typeof UpdateMe>) {
    return this.auth.updateMe(p, b);
  }

  /** Sets a first password or changes it (current password required then). Signs out other devices. */
  @Post('password') @Can('me.update') @HttpCode(204)
  async password(@CurrentPrincipal() p: Principal, @Body(new ZodPipe(ChangePassword)) b: z.infer<typeof ChangePassword>) {
    await this.auth.changePassword(p, b.currentPassword, b.newPassword);
  }
}
