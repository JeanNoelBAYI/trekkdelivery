import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { SMS_OUTBOX } from '../playwright.config';

/** A fresh Nigerian number per test so per-phone OTP limits never interfere. */
const freshPhone = () => `0809${String(Date.now() % 10_000_000).padStart(7, '0')}`;

async function latestCodeFor(phone: string): Promise<string> {
  const e164 = `+234${phone.slice(1)}`;
  for (let i = 0; i < 50; i++) {
    if (existsSync(SMS_OUTBOX)) {
      const lines = readFileSync(SMS_OUTBOX, 'utf8').trim().split('\n').flatMap((l) => { try { return [JSON.parse(l) as { to: string; text: string }]; } catch { return []; } });
      const msg = lines.reverse().find((m) => m.to === e164);
      if (msg) return /(\d{6})/.exec(msg.text)![1]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no SMS for ${e164}`);
}

async function expectAccessible(page: Page) {
  // In a real browser axe can check colour contrast too.
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.length} node(s) — ${v.help}`)).toEqual([]);
}

test('a customer signs in with an SMS code, edits their profile, survives a reload and signs out', async ({ page }) => {
  const phone = freshPhone();
  await page.goto('/');
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole('heading', { name: 'Sign in or create an account' })).toBeVisible();
  await expectAccessible(page);

  await page.getByLabel('Phone number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  await expect(page.getByLabel('6-digit code')).toBeFocused();

  await page.getByLabel('6-digit code').fill(await latestCodeFor(phone));
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(page.getByRole('heading', { name: 'Hello' })).toBeVisible();
  await expect(page.getByText(`+234${phone.slice(1)}`)).toBeVisible();
  await expectAccessible(page);

  await page.getByLabel('Display name').fill('Ada from Yaba');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('main').getByRole('status')).toHaveText('Saved.');

  // The refresh token lives in an httpOnly cookie scoped to /session: invisible to page scripts.
  const cookies = await page.context().cookies();
  const rt = cookies.find((c) => c.name === 'trekk_rt');
  expect(rt).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/session' });
  expect(await page.evaluate(() => document.cookie)).not.toContain('trekk_rt');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hello, Ada from Yaba' })).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.goto('/account');
  await expect(page).toHaveURL(/\/sign-in$/);
});

test('a wrong code shows a clear, announced error', async ({ page }) => {
  const phone = freshPhone();
  await page.goto('/sign-in');
  await page.getByLabel('Phone number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  const right = await latestCodeFor(phone);
  await page.getByLabel('6-digit code').fill(right === '000000' ? '111111' : '000000');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('That code is wrong or has expired');
  await expectAccessible(page);
});

test('an invalid phone number is flagged on the field', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Phone number').fill('12');
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('Enter a valid Nigerian mobile number')).toBeVisible();
  await expect(page.getByLabel('Phone number')).toHaveAttribute('aria-invalid', 'true');
});

test('session routes refuse cross-site calls', async ({ request }) => {
  const r = await request.post('/session/refresh', { headers: { Origin: 'https://evil.example', 'X-Trekk-Session': '1' } });
  expect(r.status()).toBe(403);
  const noHeader = await request.post('/session/refresh', { headers: { Origin: 'http://localhost:3100' } });
  expect(noHeader.status()).toBe(403);
});
