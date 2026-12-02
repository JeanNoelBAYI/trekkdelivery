import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { freshPhone, latestCodeFor, signIn } from './helpers';

test('customer app: sign in with an SMS code, edit the profile, sign out', async ({ page }) => {
  const phone = freshPhone();
  await page.goto('/');
  await expect(page.getByText('Sign in or create an account')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Trekk Delivery Demo — Lagos' })).toBeVisible(); // tenant name from the API (seed:demo)

  await signIn(page, phone);
  // A new customer has no address yet: the home screen asks for one.
  await expect(page.getByText('Where should we deliver?')).toBeVisible();

  const a11y = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  await page.getByRole('tab', { name: 'Account' }).click();
  await expect(page.getByText(`+234${phone.slice(1)}`)).toBeVisible();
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
