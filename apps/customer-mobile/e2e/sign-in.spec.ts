import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { SMS_OUTBOX } from '../playwright.config';

const freshPhone = () => `0810${String(Date.now() % 10_000_000).padStart(7, '0')}`;

async function latestCodeFor(phone: string): Promise<string> {
  const e164 = `+234${phone.slice(1)}`;
  for (let i = 0; i < 50; i++) {
    if (existsSync(SMS_OUTBOX)) {
      const msg = readFileSync(SMS_OUTBOX, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { to: string; text: string })
        .reverse().find((m) => m.to === e164);
      if (msg) return /(\d{6})/.exec(msg.text)![1]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no SMS for ${e164}`);
}

test('customer app: sign in with an SMS code, edit the profile, sign out', async ({ page }) => {
  const phone = freshPhone();
  await page.goto('/');
  await expect(page.getByText('Sign in or create an account')).toBeVisible();
  await expect(page.getByText('Trekk Delivery Demo — Lagos')).toBeVisible(); // tenant name from the API (seed:demo)

  await page.getByLabel('Phone number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('Enter your code')).toBeVisible();

  await page.getByLabel('6-digit code').fill(await latestCodeFor(phone));
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Hello' })).toBeVisible();
  await expect(page.getByText(`+234${phone.slice(1)}`)).toBeVisible();

  const a11y = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  await page.getByLabel('Display name').fill('Tunde');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Hello, Tunde' })).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByText('Sign in or create an account')).toBeVisible();
});

test('customer app: a wrong code is explained', async ({ page }) => {
  const phone = freshPhone();
  await page.goto('/');
  await page.getByLabel('Phone number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  const right = await latestCodeFor(phone);
  await page.getByLabel('6-digit code').fill(right === '000000' ? '111111' : '000000');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('That code is wrong or has expired')).toBeVisible();
});
