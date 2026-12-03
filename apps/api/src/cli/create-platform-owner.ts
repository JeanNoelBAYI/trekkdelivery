import type { Env } from '../config/env';
import { Db } from '../db/db';
import { INVITE_TTL_MS, inviteEmail, newLinkToken } from '../identity/account.service';
import { SmtpMailer } from '../integrations/mailer';
import { PLATFORM_TENANT_ID } from '../platform/platform.service';

/**
 * First platform owner of a new environment (docs/runbooks/first-deploy.md), run as a one-off task:
 *   node dist/main.js create-platform-owner <email> "<name>"
 * Creates the user with the platform_owner role and no password, then emails a single-use invitation link
 * (also printed once). Run again for the same email: a new link, if the invitation was never accepted.
 * Refuses an email that already has a password.
 */
export async function createPlatformOwner(env: Env, rawEmail: string | undefined, name: string | undefined): Promise<number> {
  const email = (rawEmail ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name || name.trim().length < 2) {
    console.error('Usage: node dist/main.js create-platform-owner <email> "<full name>"');
    return 2;
  }
  const db = Db.connect(env.DATABASE_URL, 2);
  try {
    const { token, hash } = newLinkToken();
    const now = new Date();
    const result = await db.inTenant(async (tx) => {
      let user = await tx.user.findFirst({ where: { email }, select: { id: true, passwordHash: true } });
      if (user?.passwordHash) return 'exists' as const;
      if (!user) {
        user = await tx.user.create({ data: { tenantId: PLATFORM_TENANT_ID, email, displayName: name.trim() }, select: { id: true, passwordHash: true } });
        const role = await tx.role.findFirstOrThrow({ where: { tenantId: null, key: 'platform_owner' }, select: { id: true } });
        await tx.roleAssignment.create({ data: { tenantId: PLATFORM_TENANT_ID, userId: user.id, roleId: role.id } });
      }
      await tx.authToken.updateMany({ where: { userId: user.id, purpose: 'invite', usedAt: null }, data: { usedAt: now } });
      await tx.authToken.create({ data: { tenantId: PLATFORM_TENANT_ID, userId: user.id, purpose: 'invite', tokenHash: hash, expiresAt: new Date(now.getTime() + INVITE_TTL_MS), createdAt: now } });
      return 'invited' as const;
    }, PLATFORM_TENANT_ID);
    if (result === 'exists') {
      console.error(`${email} already has a password: use "Forgot your password?" on the staff sign-in page instead.`);
      return 1;
    }
    const url = `${env.WEB_BASE_URL.replace(/\/+$/, '')}/staff/accept?tenant=platform&token=${token}`;
    let emailed = false;
    if (env.SMTP_URL) {
      try {
        await new SmtpMailer(env.SMTP_URL, env.EMAIL_FROM).send({ to: email, fromName: 'Trekk Delivery', ...inviteEmail({ tenantName: 'the Trekk Delivery platform console', name: name.trim(), url }) });
        emailed = true;
      } catch (e) {
        console.error(`Email not sent: ${(e as Error).message}`);
      }
    }
    console.log(`Platform owner invited: ${email}${emailed ? ' (email sent)' : ''}`);
    console.log(`Invitation link (single use, 3 days; shown once): ${url}`);
    return 0;
  } finally {
    await db.disconnect();
  }
}
