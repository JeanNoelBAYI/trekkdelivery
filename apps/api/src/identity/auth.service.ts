import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone } from '@trekk/domain';
import { actorTypeOf, AUDIT_WRITER, auditRecord, type AuditEntry, type AuditWriter } from '../audit/audit';
import { CryptoBox } from '../common/crypto-box';
import { ProblemError, Problems } from '../common/problem';
import { checkAll, RATE_LIMITER, type RateLimiter, type RateRule } from '../common/rate-limiter';
import { RequestContextStore, type Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { effectiveAccess, needsMfa } from './access';
import { BREACHED_PASSWORDS, breachedMessage, type BreachedPasswords } from './breached-passwords';
import {
  hashPassword, newTotpSecret, passwordNeedsRehash, passwordProblem, totpUri, verifyPassword, verifyTotp,
} from './crypto';
import { OtpService } from './otp.service';
import { SessionService, type AuthLevel, type IssuedRefresh, type SessionRow } from './session.service';
import { TokenService } from './token.service';
import { USER_STORE, type UserRecord, type UserStore } from './user-store';

export const authErrors = {
  invalidCredentials: () => new ProblemError(401, 'INVALID_CREDENTIALS', 'Wrong email/phone or password'),
  mfaRequired: () => new ProblemError(401, 'MFA_REQUIRED', 'Enter the 6-digit code from your authenticator app'),
  totpInvalid: () => new ProblemError(401, 'TOTP_INVALID', 'That authenticator code is wrong or was already used'),
  suspended: () => new ProblemError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended. Contact support'),
  totpAlreadyEnrolled: () => new ProblemError(409, 'TOTP_ALREADY_ENROLLED', 'Two-factor authentication is already set up'),
  totpNotStarted: () => new ProblemError(409, 'TOTP_NOT_STARTED', 'Start two-factor setup first'),
  currentPasswordInvalid: () => new ProblemError(400, 'CURRENT_PASSWORD_INVALID', 'Your current password is wrong'),
  weakPassword: (reason: string) => Problems.validation([{ path: 'newPassword', message: `Password ${reason}` }]),
};

const LOGIN_RULES = {
  perIdentifier: { name: 'login:id:15m', limit: 5, windowSeconds: 900 },
  perIp: { name: 'login:ip:15m', limit: 30, windowSeconds: 900 },
  otpVerifyPerIp: { name: 'otp-verify:ip:10m', limit: 30, windowSeconds: 600 },
} as const satisfies Record<string, RateRule>;

export interface TokenResponse {
  tokenType: 'Bearer';
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
  user: PublicUser;
  /** The user has staff roles this session did not receive; they must set up an authenticator app. */
  mfaEnrollmentRequired: boolean;
  /** Staff roles held back because the session is not MFA-verified. */
  withheldRoles: string[];
}

export interface PublicUser {
  id: string;
  phone: string | null;
  email: string | null;
  displayName: string | null;
  locale: string;
  phoneVerified: boolean;
  hasPassword: boolean;
  roles: string[];
}

export interface SessionView {
  id: string;
  deviceId: string | null;
  authLevel: AuthLevel;
  lastRefreshedAt: string;
  expiresAt: string;
  current: boolean;
}

@Injectable()
export class AuthService {
  private dummyHash?: Promise<string>;
  private readonly box: CryptoBox;

  constructor(
    @Inject(USER_STORE) private readonly users: UserStore,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(ENV) env: Env,
    private readonly otp: OtpService,
    private readonly sessions: SessionService,
    private readonly tokens: TokenService,
    @Inject(BREACHED_PASSWORDS) private readonly breached: BreachedPasswords,
  ) {
    this.box = new CryptoBox(env.DATA_ENCRYPTION_KEY);
  }

  // ───────────── Phone OTP (customers, couriers, merchants) ─────────────

  requestOtp(phone: string): Promise<{ phone: string; expiresAt: Date }> {
    const ctx = RequestContextStore.require();
    return this.otp.request(RequestContextStore.requireTenant().id, phone, 'login', ctx.ip ?? 'unknown');
  }

  async verifyOtp(phone: string, code: string, deviceId: string | null): Promise<TokenResponse> {
    const tenantId = RequestContextStore.requireTenant().id;
    await this.limit([{ rule: LOGIN_RULES.otpVerifyPerIp, subject: RequestContextStore.require().ip ?? 'unknown' }]);
    const e164 = await this.otp.verify(tenantId, phone, 'login', code);
    const now = new Date();

    let user = await this.users.findByPhone(e164);
    if (!user) {
      const r = await this.users.createCustomerByPhone(tenantId, e164, now);
      user = r.user;
      if (r.created) await this.log({ action: 'user.registered', entityType: 'user', entityId: user.id, actorId: user.id, actorType: 'customer', after: { via: 'phone_otp' } });
    } else if (!user.phoneVerifiedAt) {
      await this.users.markPhoneVerified(user.id, now);
      user = { ...user, phoneVerifiedAt: now };
    }
    this.assertActive(user);
    return this.openSession(user, deviceId, 'otp', 'auth.login.otp');
  }

  // ───────────── Password (+ TOTP for staff) ─────────────

  async login(input: { identifier: string; password: string; totp?: string; deviceId?: string | null }): Promise<TokenResponse> {
    const tenantId = RequestContextStore.requireTenant().id;
    const id = input.identifier.trim().toLowerCase();
    await this.limit([
      { rule: LOGIN_RULES.perIdentifier, subject: `${tenantId}:${id}` },
      { rule: LOGIN_RULES.perIp, subject: RequestContextStore.require().ip ?? 'unknown' },
    ]);

    const user = await this.findByIdentifier(id);
    // Always run one Argon2 verification so response time does not reveal whether the account exists.
    const ok = user?.passwordHash
      ? await verifyPassword(user.passwordHash, input.password)
      : (await verifyPassword(await this.dummy(), input.password), false);
    if (!user || !ok) {
      if (user) await this.log({ action: 'auth.login.failed', entityType: 'user', entityId: user.id, actorId: user.id, reason: 'password' });
      throw authErrors.invalidCredentials();
    }
    this.assertActive(user);
    if (passwordNeedsRehash(user.passwordHash!)) await this.users.setPasswordHash(user.id, await hashPassword(input.password));

    let level: AuthLevel = 'password';
    if (needsMfa(await this.users.grants(user.id))) {
      const t = await this.users.totp(user.id);
      if (t.enrolledAt && t.secretEnc) {
        if (!input.totp) throw authErrors.mfaRequired();
        const step = verifyTotp(this.box.open(t.secretEnc, user.id), input.totp, Date.now(), t.lastStep ?? -1);
        if (step === null || !(await this.users.advanceTotpStep(user.id, step))) {
          await this.log({ action: 'auth.login.failed', entityType: 'user', entityId: user.id, actorId: user.id, reason: 'totp' });
          throw authErrors.totpInvalid();
        }
        level = 'mfa';
      }
    }
    return this.openSession(user, input.deviceId ?? null, level, 'auth.login.password');
  }

  // ───────────── Sessions ─────────────

  async refresh(refreshToken: string): Promise<TokenResponse> {
    const r = await this.sessions.rotate(refreshToken);
    const user = await this.users.findById(r.userId);
    if (!user || user.status !== 'active') {
      await this.sessions.revokeFamily(r.familyId, 'account_inactive');
      throw user?.status === 'suspended' ? authErrors.suspended() : Problems.unauthenticated('Account is no longer active');
    }
    return this.respond(user, r);
  }

  async logout(p: Principal): Promise<void> {
    await this.sessions.revokeFamily(p.sessionId, 'logout');
    await this.log({ action: 'auth.logout', entityType: 'session', entityId: p.sessionId });
  }

  async listSessions(p: Principal): Promise<SessionView[]> {
    const rows = await this.sessions.listActive(p.userId);
    return rows.map((r: SessionRow) => ({
      id: r.familyId,
      deviceId: r.deviceId,
      authLevel: r.authLevel,
      lastRefreshedAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      current: r.familyId === p.sessionId,
    }));
  }

  async revokeSession(p: Principal, familyId: string): Promise<void> {
    const mine = await this.sessions.listActive(p.userId);
    if (!mine.some((r) => r.familyId === familyId)) throw Problems.notFound('Session');
    await this.sessions.revokeFamily(familyId, 'revoked_by_user');
    await this.log({ action: 'auth.session.revoked', entityType: 'session', entityId: familyId });
  }

  // ───────────── Profile and credentials ─────────────

  async me(p: Principal): Promise<PublicUser> {
    const user = await this.users.findById(p.userId);
    if (!user) throw Problems.notFound('User');
    return publicUser(user, [...p.roles]);
  }

  async updateMe(p: Principal, patch: { displayName?: string | null; locale?: string }): Promise<PublicUser> {
    const before = await this.users.findById(p.userId);
    if (!before) throw Problems.notFound('User');
    const user = await this.users.updateProfile(p.userId, patch);
    await this.log({ action: 'user.profile.updated', entityType: 'user', entityId: p.userId,
      before: { displayName: before.displayName, locale: before.locale }, after: patch });
    return publicUser(user, [...p.roles]);
  }

  /** Sets or changes the password and signs out every other device. */
  async changePassword(p: Principal, currentPassword: string | undefined, newPassword: string): Promise<void> {
    const user = await this.users.findById(p.userId);
    if (!user) throw Problems.notFound('User');
    if (user.passwordHash) {
      await this.limit([{ rule: LOGIN_RULES.perIdentifier, subject: `${user.tenantId}:pwchange:${user.id}` }]);
      if (!currentPassword || !(await verifyPassword(user.passwordHash, currentPassword))) throw authErrors.currentPasswordInvalid();
    }
    const weak = passwordProblem(newPassword, [user.displayName ?? '', user.email?.split('@')[0] ?? '', user.phoneE164?.slice(-7) ?? '']);
    if (weak) throw authErrors.weakPassword(weak);
    if ((await this.breached.check(newPassword)) === 'breached') throw authErrors.weakPassword(breachedMessage);
    await this.users.setPasswordHash(user.id, await hashPassword(newPassword));
    await this.sessions.revokeAll(user.id, 'password_changed', new Date(), p.sessionId);
    await this.log({ action: user.passwordHash ? 'auth.password.changed' : 'auth.password.set', entityType: 'user', entityId: user.id });
  }

  async startTotp(p: Principal): Promise<{ secret: string; otpauthUri: string }> {
    const t = await this.users.totp(p.userId);
    if (t.enrolledAt) throw authErrors.totpAlreadyEnrolled();
    const user = await this.users.findById(p.userId);
    if (!user) throw Problems.notFound('User');
    const secret = newTotpSecret();
    await this.users.setPendingTotp(p.tenantId, p.userId, this.box.seal(secret, p.userId));
    const tenant = RequestContextStore.requireTenant();
    return { secret, otpauthUri: totpUri(secret, `Trekk (${tenant.slug})`, user.email ?? user.phoneE164 ?? user.id) };
  }

  /** Confirms enrolment and upgrades the current session to MFA, returning a new access token with staff roles. */
  async confirmTotp(p: Principal, code: string): Promise<{ accessToken: string; accessTokenExpiresAt: string; roles: string[] }> {
    const t = await this.users.totp(p.userId);
    if (t.enrolledAt) throw authErrors.totpAlreadyEnrolled();
    if (!t.secretEnc) throw authErrors.totpNotStarted();
    const step = verifyTotp(this.box.open(t.secretEnc, p.userId), code, Date.now());
    if (step === null) throw new ProblemError(400, 'TOTP_INVALID', 'That code is wrong. Check the time on your phone and try again');
    await this.users.confirmTotp(p.userId, step, new Date());
    await this.sessions.upgrade(p.sessionId, 'mfa');
    await this.log({ action: 'auth.mfa.enrolled', entityType: 'user', entityId: p.userId });
    const access = effectiveAccess(await this.users.grants(p.userId), 'mfa');
    const issued = await this.tokens.issueAccess({
      userId: p.userId, tenantId: p.tenantId, sessionId: p.sessionId,
      roles: access.roles, permissions: access.permissions, merchantIds: access.merchantIds,
    });
    return { accessToken: issued.token, accessTokenExpiresAt: issued.expiresAt.toISOString(), roles: access.roles };
  }

  // ───────────── internals ─────────────

  private async openSession(user: UserRecord, deviceId: string | null, level: AuthLevel, action: string): Promise<TokenResponse> {
    const refresh = await this.sessions.start(user.tenantId, user.id, deviceId, new Date(), level);
    const res = await this.respond(user, refresh);
    await this.log({ action, entityType: 'session', entityId: refresh.familyId, actorId: user.id, actorType: actorTypeOf(res.user.roles),
      after: { authLevel: level, deviceId, withheldRoles: res.withheldRoles } });
    return res;
  }

  private async respond(user: UserRecord, refresh: IssuedRefresh): Promise<TokenResponse> {
    const grants = await this.users.grants(user.id);
    const access = effectiveAccess(grants, refresh.authLevel);
    const issued = await this.tokens.issueAccess({
      userId: user.id, tenantId: user.tenantId, sessionId: refresh.familyId,
      roles: access.roles, permissions: access.permissions, merchantIds: access.merchantIds,
    });
    const mfaEnrollmentRequired = access.withheldStaffRoles.length > 0 && !(await this.users.totp(user.id)).enrolledAt;
    return {
      tokenType: 'Bearer',
      accessToken: issued.token,
      accessTokenExpiresAt: issued.expiresAt.toISOString(),
      refreshToken: refresh.token,
      refreshTokenExpiresAt: refresh.expiresAt.toISOString(),
      user: publicUser(user, access.roles),
      mfaEnrollmentRequired,
      withheldRoles: access.withheldStaffRoles,
    };
  }

  private async findByIdentifier(id: string): Promise<UserRecord | null> {
    if (id.includes('@')) return this.users.findByEmail(id);
    const n = normalizePhone(id);
    return n.ok ? this.users.findByPhone(n.e164) : null;
  }

  private assertActive(user: UserRecord): void {
    if (user.status === 'suspended') throw authErrors.suspended();
    if (user.status !== 'active') throw authErrors.invalidCredentials();
  }

  private async limit(checks: Parameters<typeof checkAll>[1]): Promise<void> {
    const refusal = await checkAll(this.limiter, checks);
    if (refusal) throw Problems.rateLimited(refusal.retryAfterSeconds);
  }

  private dummy(): Promise<string> {
    return (this.dummyHash ??= hashPassword('timing-equaliser-not-a-real-password'));
  }

  private log(e: AuditEntry): Promise<void> {
    return this.audit.write(auditRecord(e));
  }
}

function publicUser(u: UserRecord, roles: string[]): PublicUser {
  return {
    id: u.id,
    phone: u.phoneE164,
    email: u.email,
    displayName: u.displayName,
    locale: u.locale,
    phoneVerified: !!u.phoneVerifiedAt,
    hasPassword: !!u.passwordHash,
    roles,
  };
}
