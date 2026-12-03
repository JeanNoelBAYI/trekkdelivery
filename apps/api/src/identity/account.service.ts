import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { CLOCK, type Clock } from '../common/clock';
import { ProblemError, Problems } from '../common/problem';
import { RATE_LIMITER, type RateLimiter } from '../common/rate-limiter';
import { RequestContextStore, type Principal } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { DB, type Db } from '../db/db';
import { MAILER, type Mailer } from '../integrations/mailer';
import { hashPassword, passwordProblem } from './crypto';
import { STAFF_ROLES } from './permissions';
import { SessionService } from './session.service';
import { BREACHED_PASSWORDS, breachedMessage, type BreachedPasswords } from './breached-passwords';

export const INVITE_TTL_MS = 72 * 3600_000;
export const RESET_TTL_MS = 60 * 60_000;

/** 256-bit token for the link; only its SHA-256 is stored. */
export function newLinkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: tokenHash(token) };
}
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export function inviteEmail(o: { tenantName: string; name: string; url: string; invitedBy?: string | null }) {
  return {
    subject: `You're invited to ${o.tenantName}`,
    text: `Hello ${o.name},\n\n${o.invitedBy ? `${o.invitedBy} has` : 'You have been'} invited you to the ${o.tenantName} console.\n\nChoose your password here (the link works once, for 3 days):\n${o.url}\n\nAfter that you will set up an authenticator app (Google Authenticator, Microsoft Authenticator or similar). Staff accounts always need one.\n\nIf you did not expect this email, ignore it.`,
  };
}

export const AccountProblems = {
  linkInvalid: () => new ProblemError(400, 'LINK_INVALID', 'This link has expired or was already used. Ask for a new one'),
  emailInUse: () => new ProblemError(409, 'EMAIL_IN_USE', 'Someone in this organisation already uses that email'),
  roleNotAllowed: () => new ProblemError(403, 'ROLE_NOT_ALLOWED', 'You cannot give that role'),
  self: () => new ProblemError(409, 'NOT_ON_YOURSELF', 'Ask another administrator to do this for you'),
  notStaff: () => new ProblemError(404, 'NOT_FOUND', 'Staff member not found'),
};

/** Roles a tenant can give its staff; the platform role never. */
export const ASSIGNABLE_STAFF_ROLES = ['ops_agent', 'support_agent', 'finance_agent', 'marketing_agent', 'tenant_super_admin'] as const;
export type AssignableStaffRole = typeof ASSIGNABLE_STAFF_ROLES[number];

/**
 * Accounts that live on email: staff invites, password reset by email, and an administrator resetting a
 * colleague's authenticator (docs/02 §8; the outstanding Phase 2a items). Links are single-use, short-lived
 * and stored hashed; "forgot password" answers the same whether or not the email exists.
 */
@Injectable()
export class AccountService {
  private readonly log = new Logger('Accounts');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(ENV) private readonly env: Env,
    @Inject(MAILER) private readonly mailer: Mailer,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly sessions: SessionService,
    @Inject(BREACHED_PASSWORDS) private readonly breached: BreachedPasswords,
  ) {}

  private link(path: string, token: string) {
    const tenant = RequestContextStore.requireTenant();
    return `${this.env.WEB_BASE_URL.replace(/\/+$/, '')}${path}?tenant=${encodeURIComponent(tenant.slug)}&token=${token}`;
  }

  private async tenantName(): Promise<string> {
    const id = RequestContextStore.requireTenant().id;
    // tenants has no RLS: always filter by id.
    return (await this.db.inTenant((tx) => tx.tenant.findFirst({ where: { id }, select: { name: true } })))?.name ?? 'Trekk Delivery';
  }

  // ───────────── Password reset ─────────────

  async forgot(rawEmail: string): Promise<{ sent: true }> {
    const tenant = RequestContextStore.requireTenant();
    const email = rawEmail.trim().toLowerCase();
    const ip = RequestContextStore.get()?.ip ?? 'unknown';
    for (const [key, limit] of [[`pwreset:email:${tenant.id}:${email}`, 3], [`pwreset:ip:${ip}`, 10]] as const) {
      const d = await this.limiter.hit(key, limit, 3600);
      if (!d.allowed) throw Problems.rateLimited(d.retryAfterSeconds);
    }
    const now = this.clock.now();
    const user = await this.db.inTenant((tx) => tx.user.findFirst({ where: { email, status: 'active', deletedAt: null }, select: { id: true, displayName: true, passwordHash: true } }));
    // Only accounts that already have a password: an invite that was never accepted is resent by an admin.
    if (user?.passwordHash) {
      const { token, hash } = newLinkToken();
      await this.db.inTenant(async (tx) => {
        await tx.authToken.updateMany({ where: { userId: user.id, purpose: 'password_reset', usedAt: null }, data: { usedAt: now } });
        await tx.authToken.create({ data: { tenantId: tenant.id, userId: user.id, purpose: 'password_reset', tokenHash: hash, expiresAt: new Date(now.getTime() + RESET_TTL_MS), createdAt: now } });
      });
      const name = await this.tenantName();
      try {
        await this.mailer.send({
          to: email, fromName: name, subject: `Reset your ${name} password`,
          text: `Hello ${user.displayName ?? ''},\n\nSomeone asked to reset the password for this email. Choose a new password here (the link works once, for 1 hour):\n${this.link('/staff/reset', token)}\n\nIf it was not you, ignore this email: your password stays the same.`,
        });
      } catch (e) {
        // Same answer either way (no account discovery); ops see it in the provider health page and logs.
        this.log.warn(`reset email not sent: ${e instanceof Error ? e.message : String(e)}`);
      }
      await this.audit.write(auditRecord({ action: 'auth.password.reset_requested', entityType: 'user', entityId: user.id }));
    }
    return { sent: true };
  }

  /**
   * Sets the password from an emailed link. The link is checked first (a guessed token learns nothing from
   * password rules); a weak password leaves the link usable; the link is spent once (compare-and-set) in the
   * same transaction that stores the password.
   */
  private async usePasswordLink(purpose: 'invite' | 'password_reset', token: string, password: string) {
    const now = this.clock.now();
    const hash = tokenHash(token);
    const found = await this.db.inTenant(async (tx) => {
      const t = await tx.authToken.findUnique({ where: { tokenHash: hash } });
      if (!t || t.purpose !== purpose || t.usedAt || t.expiresAt <= now) return null;
      const user = await tx.user.findFirst({ where: { id: t.userId, status: 'active', deletedAt: null }, select: { id: true, email: true, displayName: true, phoneE164: true } });
      return user ? { tokenId: t.id, user } : null;
    });
    if (!found) throw AccountProblems.linkInvalid();
    const { user } = found;
    const weak = passwordProblem(password, [user.displayName ?? '', user.email?.split('@')[0] ?? '', user.phoneE164?.slice(-7) ?? '']);
    if (weak) throw new ProblemError(400, 'PASSWORD_WEAK', weak);
    if ((await this.breached.check(password)) === 'breached') throw new ProblemError(400, 'PASSWORD_WEAK', `This password ${breachedMessage}`);
    const passwordHash = await hashPassword(password);
    await this.db.inTenant(async (tx) => {
      const n = await tx.authToken.updateMany({ where: { id: found.tokenId, usedAt: null }, data: { usedAt: now } });
      if (n.count !== 1) throw AccountProblems.linkInvalid();
      await tx.user.update({ where: { id: user.id }, data: { passwordHash, emailVerifiedAt: now } });
    });
    return user;
  }

  async reset(token: string, password: string) {
    const user = await this.usePasswordLink('password_reset', token, password);
    await this.sessions.revokeAll(user.id, 'password_reset', this.clock.now());
    await this.audit.write(auditRecord({ action: 'auth.password.reset', entityType: 'user', entityId: user.id, actorId: user.id }));
    return { email: user.email, signInUrl: `/staff/sign-in?tenant=${RequestContextStore.requireTenant().slug}` };
  }

  // ───────────── Staff ─────────────

  async staff() {
    const rows = await this.db.inTenant((tx) => tx.user.findMany({
      where: { deletedAt: null, roleAssignments: { some: { role: { key: { in: [...STAFF_ROLES] } } } } },
      select: {
        id: true, email: true, displayName: true, status: true, passwordHash: true, createdAt: true,
        staffProfile: { select: { totpEnrolledAt: true } },
        roleAssignments: { select: { role: { select: { key: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    }));
    return {
      data: rows.map((u) => ({
        id: u.id, email: u.email, name: u.displayName, status: u.status,
        roles: u.roleAssignments.map((r) => r.role.key).filter((k) => STAFF_ROLES.has(k)).sort(),
        invitePending: !u.passwordHash, authenticator: !!u.staffProfile?.totpEnrolledAt, createdAt: u.createdAt.toISOString(),
      })),
    };
  }

  async invite(p: Principal, b: { email: string; name: string; role: AssignableStaffRole }) {
    if (b.role === 'tenant_super_admin' && !p.roles.includes('tenant_super_admin')) throw AccountProblems.roleNotAllowed();
    const tenant = RequestContextStore.requireTenant();
    const email = b.email.trim().toLowerCase();
    const now = this.clock.now();
    const { token, hash } = newLinkToken();
    const userId = await this.db.inTenant(async (tx) => {
      if (await tx.user.findFirst({ where: { email }, select: { id: true } })) throw AccountProblems.emailInUse();
      const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: b.role }, select: { id: true } });
      const u = await tx.user.create({ data: { tenantId: tenant.id, email, displayName: b.name.trim() } });
      await tx.roleAssignment.create({ data: { tenantId: tenant.id, userId: u.id, roleId: role.id, grantedBy: p.userId } });
      await tx.authToken.create({ data: { tenantId: tenant.id, userId: u.id, purpose: 'invite', tokenHash: hash, expiresAt: new Date(now.getTime() + INVITE_TTL_MS), createdBy: p.userId, createdAt: now } });
      return u.id;
    });
    const url = this.link('/staff/accept', token);
    const emailed = await this.sendInvite(email, b.name, url, p.userId);
    await this.audit.write(auditRecord({ action: 'staff.invited', entityType: 'user', entityId: userId, after: { email, role: b.role, emailed } }));
    return { staff: (await this.staff()).data.find((s) => s.id === userId)!, inviteUrl: url, emailed };
  }

  /** A new link for an invite that was not accepted (the old one stops working). */
  async resendInvite(p: Principal, userId: string) {
    const tenant = RequestContextStore.requireTenant();
    const now = this.clock.now();
    const { token, hash } = newLinkToken();
    const user = await this.db.inTenant(async (tx) => {
      const u = await tx.user.findFirst({ where: { id: userId, deletedAt: null, passwordHash: null, roleAssignments: { some: { role: { key: { in: [...STAFF_ROLES] } } } } }, select: { id: true, email: true, displayName: true } });
      if (!u?.email) throw AccountProblems.notStaff();
      await tx.authToken.updateMany({ where: { userId, purpose: 'invite', usedAt: null }, data: { usedAt: now } });
      await tx.authToken.create({ data: { tenantId: tenant.id, userId, purpose: 'invite', tokenHash: hash, expiresAt: new Date(now.getTime() + INVITE_TTL_MS), createdBy: p.userId, createdAt: now } });
      return u;
    });
    const url = this.link('/staff/accept', token);
    const emailed = await this.sendInvite(user.email!, user.displayName ?? '', url, p.userId);
    await this.audit.write(auditRecord({ action: 'staff.invite_resent', entityType: 'user', entityId: userId, after: { emailed } }));
    return { inviteUrl: url, emailed };
  }

  private async sendInvite(email: string, name: string, url: string, actorId: string): Promise<boolean> {
    const [tenantName, actor] = await Promise.all([
      this.tenantName(),
      this.db.inTenant((tx) => tx.user.findFirst({ where: { id: actorId }, select: { displayName: true } })),
    ]);
    try {
      await this.mailer.send({ to: email, fromName: tenantName, ...inviteEmail({ tenantName, name, url, invitedBy: actor?.displayName ?? null }) });
      return true;
    } catch (e) {
      this.log.warn(`invite email not sent: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  async acceptInvite(token: string, password: string) {
    const user = await this.usePasswordLink('invite', token, password);
    await this.audit.write(auditRecord({ action: 'staff.invite_accepted', entityType: 'user', entityId: user.id, actorType: 'staff', actorId: user.id }));
    return { email: user.email, signInUrl: `/staff/sign-in?tenant=${RequestContextStore.requireTenant().slug}` };
  }

  /**
   * Someone leaves (or must be locked out now): the account is suspended, so sign-in and token refresh refuse it,
   * and every session is revoked. Restoring access reactivates it; they keep their password and authenticator.
   */
  async setAccess(p: Principal, userId: string, active: boolean, reason: string) {
    if (userId === p.userId) throw AccountProblems.self();
    const target = await this.db.inTenant((tx) => tx.user.findFirst({
      where: { id: userId, deletedAt: null, roleAssignments: { some: { role: { key: { in: [...STAFF_ROLES] } } } } },
      select: { id: true, status: true, roleAssignments: { select: { role: { select: { key: true } } } } },
    }));
    if (!target) throw AccountProblems.notStaff();
    if (target.roleAssignments.some((r) => r.role.key === 'tenant_super_admin') && !p.roles.includes('tenant_super_admin')) throw AccountProblems.roleNotAllowed();
    await this.db.inTenant((tx) => tx.user.update({ where: { id: userId }, data: { status: active ? 'active' : 'suspended' } }));
    if (!active) await this.sessions.revokeAll(userId, 'access_removed', this.clock.now());
    await this.audit.write(auditRecord({ action: active ? 'staff.access_restored' : 'staff.access_removed', entityType: 'user', entityId: userId, before: { status: target.status }, after: { status: active ? 'active' : 'suspended' }, reason }));
    return (await this.staff()).data.find((s) => s.id === userId)!;
  }

  /** A colleague lost their phone: clear the authenticator; they enrol again at next sign-in. Signs them out everywhere. */
  async resetAuthenticator(p: Principal, userId: string, reason: string) {
    if (userId === p.userId) throw AccountProblems.self();
    const target = await this.db.inTenant((tx) => tx.user.findFirst({
      where: { id: userId, deletedAt: null, roleAssignments: { some: { role: { key: { in: [...STAFF_ROLES] } } } } },
      select: { id: true, roleAssignments: { select: { role: { select: { key: true } } } } },
    }));
    if (!target) throw AccountProblems.notStaff();
    // Only a super admin can reset a super admin.
    if (target.roleAssignments.some((r) => r.role.key === 'tenant_super_admin') && !p.roles.includes('tenant_super_admin')) throw AccountProblems.roleNotAllowed();
    await this.db.inTenant((tx) => tx.staffProfile.updateMany({ where: { userId }, data: { totpSecretEnc: null, totpLastStep: null, totpEnrolledAt: null } }));
    await this.sessions.revokeAll(userId, 'mfa_reset', this.clock.now());
    await this.audit.write(auditRecord({ action: 'staff.mfa_reset', entityType: 'user', entityId: userId, reason }));
    return (await this.staff()).data.find((s) => s.id === userId)!;
  }
}
