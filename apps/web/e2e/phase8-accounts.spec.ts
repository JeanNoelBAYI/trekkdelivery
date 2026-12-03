import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { SMS_OUTBOX } from '../playwright.config';
import { latestMailTo, linkIn } from './mailpit';

/**
 * Phase 8 in the browser, with real email (SMTP to Mailpit): a staff invitation is accepted from the email,
 * a forgotten password is reset from the email, an administrator resets a lost authenticator, and a test
 * text message is sent from Setup.
 */
const PASSWORD = 'lagos-demo-2026!';
const env = Object.fromEntries(readFileSync(join(__dirname, '..', '..', '..', '.env'), 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));

function totp(secretB32: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secretB32.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1]! & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** First sign-in: password, then the authenticator is set up. Returns the page and the authenticator secret. */
async function signInAndEnrol(browser: Browser, email: string, password: string): Promise<{ page: Page; secret: string }> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/staff/sign-in?tenant=demo-lagos');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Set up your authenticator')).toBeVisible();
  const secret = (await page.getByLabel('Authenticator key').textContent())!.trim();
  await page.getByLabel('6-digit code from the app').fill(totp(secret));
  await page.getByRole('button', { name: 'Confirm and continue' }).click();
  await page.waitForURL(/\/admin$/);
  return { page, secret };
}
const a11y = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);
};

let db: pg.Client;
const RUN = String(Date.now() % 1_000_000);
/** Its own super admin per run (same demo password), so it never races the Phase 7 test for the demo admin's authenticator. */
const ADMIN_EMAIL = `admin.p8.${RUN}@demo.trekk.test`;
test.beforeAll(async () => {
  db = new pg.Client({ connectionString: env['DATABASE_URL'] });
  await db.connect();
  await db.query(`INSERT INTO users (tenant_id, email, display_name, password_hash)
    SELECT tenant_id, $1, 'Phase 8 Admin', password_hash FROM users WHERE email = 'admin@demo.trekk.test'`, [ADMIN_EMAIL]);
  await db.query(`INSERT INTO role_assignments (tenant_id, user_id, role_id)
    SELECT u.tenant_id, u.id, r.id FROM users u, roles r WHERE u.email = $1 AND r.key = 'tenant_super_admin' AND r.tenant_id IS NULL`, [ADMIN_EMAIL]);
});
test.afterAll(async () => { await db?.end(); });

test('Phase 8: staff invited and reset by email; lost authenticator reset; test text from Setup', async ({ browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'Consoles run on the desktop layout');
  test.setTimeout(180_000);
  const run = RUN;
  const email = `kemi.${run}@demo.trekk.test`;

  // ── 1. The admin invites a colleague ──
  const { page: admin } = await signInAndEnrol(browser, ADMIN_EMAIL, PASSWORD);
  await admin.getByRole('link', { name: 'Staff' }).click();
  await expect(admin.getByRole('heading', { name: 'Staff', exact: true })).toBeVisible();
  await admin.getByLabel('Full name').fill(`Kemi Support ${run}`);
  await admin.getByLabel('Work email').fill(email);
  await admin.getByLabel('Role').selectOption('support_agent');
  const invitedAt = Date.now() - 2000;
  await admin.getByRole('button', { name: 'Send invitation' }).click();
  await expect(admin.getByText(`Invitation emailed to ${email}.`)).toBeVisible();
  await expect(admin.getByRole('row').filter({ hasText: email }).getByText('Invited')).toBeVisible();
  await a11y(admin);

  // ── 2. She accepts from the email, signs in and sets up her authenticator ──
  const invite = await latestMailTo(email, invitedAt);
  expect(invite.subject).toMatch(/^You're invited to /);
  const accept = await (await browser.newContext()).newPage();
  await accept.goto(linkIn(invite.text));
  await accept.getByRole('textbox', { name: 'New password' }).fill('kemi');
  await accept.getByLabel('Type it again').fill('kemi');
  await expect(accept.getByRole('button', { name: 'Save password' })).toBeDisabled();
  await accept.getByRole('textbox', { name: 'New password' }).fill('Palm wine at noon 2026');
  await accept.getByLabel('Type it again').fill('Palm wine at noon 2026');
  await accept.getByRole('button', { name: 'Save password' }).click();
  await expect(accept.getByText('Password chosen')).toBeVisible();
  await a11y(accept);
  const { page: kemi, secret } = await signInAndEnrol(browser, email, 'Palm wine at noon 2026');
  await kemi.close();
  await admin.reload();
  await expect(admin.getByRole('row').filter({ hasText: email }).getByText('Active')).toBeVisible();

  // ── 3. She forgets her password: reset from the email ──
  const forgot = await (await browser.newContext()).newPage();
  await forgot.goto('/staff/sign-in?tenant=demo-lagos');
  await forgot.getByRole('link', { name: 'Forgot your password?' }).click();
  await expect(forgot.getByLabel('Organisation')).toHaveValue('demo-lagos');
  await forgot.getByLabel('Email').fill(email);
  const askedAt = Date.now() - 2000;
  await forgot.getByRole('button', { name: 'Email me a link' }).click();
  await expect(forgot.getByText('Check your email')).toBeVisible();
  await a11y(forgot);
  const reset = await latestMailTo(email, askedAt);
  expect(reset.subject).toMatch(/^Reset your .+ password$/);
  await forgot.goto(linkIn(reset.text));
  await forgot.getByRole('textbox', { name: 'New password' }).fill('Suya on the beach 2027');
  await forgot.getByLabel('Type it again').fill('Suya on the beach 2027');
  await forgot.getByRole('button', { name: 'Save password' }).click();
  await expect(forgot.getByText('Password changed')).toBeVisible();
  await forgot.getByRole('link', { name: 'Go to sign-in' }).click();
  await forgot.getByLabel('Email').fill(email);
  await forgot.getByLabel('Password').fill('Suya on the beach 2027');
  await forgot.getByRole('button', { name: 'Sign in' }).click();
  // Next 30-second step: the enrolment code was already used once (replay protection).
  await forgot.getByLabel('Authenticator code').fill(totp(secret, Date.now() + 30_000));
  await forgot.getByRole('button', { name: 'Sign in' }).click();
  await forgot.waitForURL(/\/admin$/);
  // The same link does not work twice.
  await forgot.goto(linkIn(reset.text));
  await forgot.getByRole('textbox', { name: 'New password' }).fill('Another long password 1');
  await forgot.getByLabel('Type it again').fill('Another long password 1');
  await forgot.getByRole('button', { name: 'Save password' }).click();
  await expect(forgot.getByText('This link has expired or was already used')).toBeVisible();

  // ── 4. She loses her phone: the admin resets her authenticator ──
  admin.once('dialog', (d) => void d.accept('Lost her phone'));
  await admin.getByRole('row').filter({ hasText: email }).getByRole('button', { name: 'Reset authenticator' }).click();
  await expect(admin.getByText(/will set up a new authenticator at their next sign-in/)).toBeVisible();
  await expect(admin.getByRole('row').filter({ hasText: email }).getByText('No authenticator yet')).toBeVisible();
  const again = await signInAndEnrol(browser, email, 'Suya on the beach 2027');
  await again.page.close();

  // ── 5. Setup: provider accounts and a test text message ──
  await admin.getByRole('link', { name: 'Setup' }).click();
  await expect(admin.getByText('Text messages and identity checks')).toBeVisible();
  const phone = `0815${run.padStart(7, '0')}`;
  await admin.getByLabel('Send a test text to').fill(phone);
  await admin.getByRole('button', { name: 'Send test' }).click();
  await expect(admin.getByText('Test message sent.')).toBeVisible();
  const outbox = existsSync(SMS_OUTBOX) ? readFileSync(SMS_OUTBOX, 'utf8') : '';
  expect(outbox).toContain(`"to":"+234${phone.slice(1)}"`);
  await a11y(admin);
});
