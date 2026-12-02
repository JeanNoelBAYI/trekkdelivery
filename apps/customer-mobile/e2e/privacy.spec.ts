import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { signIn } from './helpers';

test('customer app: marketing consent, then delete the account from the app', async ({ page }) => {
  const phone = await signIn(page);
  await page.getByRole('tab', { name: 'Account' }).click();
  await page.getByRole('button', { name: 'Privacy and data' }).click();

  const consent = page.getByRole('switch', { name: 'Offers and news' });
  await expect(consent).not.toBeChecked(); // off until the customer opts in
  await consent.click();
  await expect(consent).toBeChecked();
  await expect(page.getByText('Orders, payments and receipts')).toBeVisible();
  const a11y = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  const del = page.getByRole('button', { name: 'Delete my account' });
  await expect(del).toBeDisabled();
  await page.getByLabel('Type DELETE to confirm').fill('DELETE');
  await del.click();
  await expect(page.getByText('Sign in or create an account')).toBeVisible();

  // The number can sign up again: a fresh, empty account.
  await signIn(page, phone);
  await expect(page.getByText('Where should we deliver?')).toBeVisible();
});
