import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

/**
 * Accessibility audit (Phase 9): axe (WCAG 2.0/2.1 A and AA) on every console page, plus keyboard-only use of
 * the staff sign-in and a check that every page has one h1 and no skipped heading levels. Store portal and
 * customer pages are scanned inside their journey tests (business-journey, sign-in, customer app).
 */
const env = Object.fromEntries(readFileSync(join(__dirname, '..', '..', '..', '.env'), 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const RUN = String(Date.now() % 1_000_000);
const EMAIL = `a11y.${RUN}@demo.trekk.test`;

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
async function axe(page: Page, where: string) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(r.violations.map((v) => `${where}: ${v.id} (${v.impact}): ${v.help} — ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`)).toEqual([]);
}
async function headings(page: Page, where: string) {
  const levels = await page.locator('h1, h2, h3, h4').evaluateAll((els) => els.map((e) => Number(e.tagName[1])));
  expect(levels.filter((l) => l === 1), `${where}: exactly one h1`).toHaveLength(1);
  for (let i = 1; i < levels.length; i++) expect(levels[i]! - levels[i - 1]!, `${where}: heading level skipped`).toBeLessThanOrEqual(1);
}

let db: pg.Client;
test.beforeAll(async () => {
  db = new pg.Client({ connectionString: env['DATABASE_URL'] });
  await db.connect();
  await db.query(`INSERT INTO users (tenant_id, email, display_name, password_hash)
    SELECT tenant_id, $1, 'A11y Admin', password_hash FROM users WHERE email = 'admin@demo.trekk.test'`, [EMAIL]);
  await db.query(`INSERT INTO role_assignments (tenant_id, user_id, role_id)
    SELECT u.tenant_id, u.id, r.id FROM users u, roles r WHERE u.email = $1 AND r.key = 'tenant_super_admin' AND r.tenant_id IS NULL`, [EMAIL]);
});
test.afterAll(async () => { await db?.end(); });

test('accessibility: keyboard-only staff sign-in, then every admin console page', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Consoles are desktop pages');
  test.setTimeout(180_000);

  // Public staff pages.
  for (const [path, where] of [['/staff/sign-in?tenant=demo-lagos', 'sign-in'], ['/staff/forgot?tenant=demo-lagos', 'forgot'], ['/staff/reset', 'reset (no link)'], ['/staff/accept?tenant=demo-lagos&token=x', 'accept']] as const) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await axe(page, where);
  }

  // Keyboard only: Tab through the form, type, Enter submits; focus is always visible.
  await page.goto('/staff/sign-in?tenant=demo-lagos');
  await page.getByLabel('Organisation').focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Email')).toBeFocused();
  await page.keyboard.type(EMAIL);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Password')).toBeFocused();
  const outline = await page.getByLabel('Password').evaluate((e) => getComputedStyle(e).outlineStyle);
  expect(outline, 'visible focus ring').not.toBe('none');
  await page.keyboard.type('lagos-demo-2026!');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Set up your authenticator')).toBeVisible();
  await axe(page, 'authenticator set-up');
  const secret = (await page.getByLabel('Authenticator key').textContent())!.trim();
  await page.getByLabel('6-digit code from the app').focus();
  await page.keyboard.type(totp(secret));
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/admin$/);

  // Every console page.
  for (const [link, where] of [['Live', 'live board'], ['Riders', 'riders'], ['Stores', 'stores'], ['Finance', 'finance'], ['Staff', 'staff'], ['Setup', 'setup']] as const) {
    await page.getByRole('link', { name: link, exact: true }).click();
    await page.waitForLoadState('networkidle');
    await headings(page, where);
    await axe(page, where);
  }
});
