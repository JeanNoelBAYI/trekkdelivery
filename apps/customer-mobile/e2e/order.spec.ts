import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from './helpers';

/**
 * The customer journey through the app's screens against the real API and the demo seed:
 * address → stores → product → cart → checkout (cash on delivery) → order tracking → cancel → history.
 * CarePoint Pharmacy is the 24-hour demo store, so this runs at any time of day.
 * Card payment is exercised on a device against the Paystack sandbox (it leaves the app for Paystack's page).
 */
const a11y = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);
};

test('customer app: add an address, shop, pay cash on delivery, follow and cancel the order', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);

  // Address: pick a delivery area (no GPS in the test browser), then the rider details.
  await page.getByRole('button', { name: 'Add a delivery address' }).click();
  await page.getByRole('radio', { name: 'Victoria Island' }).click();
  await expect(page.getByText('We deliver here (Victoria Island).')).toBeVisible();
  await page.getByLabel('Street and number').fill('5 Ajose Adeogun Street');
  await page.getByLabel('Landmark (helps a lot)').fill('Beside the bank');
  await page.getByRole('button', { name: 'Save address' }).click();

  // Stores that deliver there.
  await expect(page.getByRole('button', { name: /Delivery address: Home/ })).toBeVisible();
  await page.getByRole('radio', { name: 'Pharmacy' }).click();
  await page.getByRole('button', { name: /^CarePoint Pharmacy/ }).click();
  await expect(page.getByRole('heading', { name: 'CarePoint Pharmacy' })).toBeVisible();
  await a11y(page);

  // Product with two sizes: choose the box, then add two.
  await page.getByRole('button', { name: /^Oral Rehydration Salts/ }).click();
  await page.getByRole('radio', { name: /Box of 10/ }).click();
  await page.getByRole('button', { name: 'Increase Quantity' }).click();
  await page.getByRole('button', { name: 'Add to cart · ₦5,400.00' }).click();
  await page.getByRole('button', { name: /^Paracetamol 500 mg/ }).click();
  await page.getByRole('button', { name: 'Add to cart · ₦500.00' }).click();

  // Cart: change a quantity, remove a line.
  await page.getByRole('button', { name: 'View cart · 3 items · ₦5,900.00' }).click();
  await page.getByRole('button', { name: 'Increase quantity of Paracetamol 500 mg' }).click();
  await expect(page.getByRole('button', { name: 'Checkout · ₦6,400.00' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove Paracetamol 500 mg' }).click();
  await page.getByRole('button', { name: 'Checkout · ₦5,400.00' }).click();

  // Checkout: the quote from the API, cash on delivery.
  await expect(page.getByText('Delivery', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'Cash on delivery' }).click();
  await page.getByRole('radio', { name: '₦200.00' }).click();
  await expect(page.getByText('Rider tip')).toBeVisible();
  await a11y(page);
  const place = page.getByRole('button', { name: /^Place order · ₦/ });
  const total = (await place.textContent())!.replace('Place order · ', '');
  await place.click();

  // Order screen: sent to the store, cancellable until it accepts.
  await expect(page.getByText('Order placed. Thank you!')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Waiting for the store' })).toBeVisible();
  await expect(page.getByText('Sent to the store. Waiting for them to accept.')).toBeVisible();
  await expect(page.getByText(total).last()).toBeVisible();
  await expect(page.getByText('Cash on delivery').last()).toBeVisible();
  await a11y(page);
  await page.getByRole('button', { name: 'Cancel order' }).click();
  await expect(page.getByText('You cancelled this order.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel order' })).toHaveCount(0);

  // Help with this order: a support request linked to it.
  await page.getByRole('button', { name: 'Get help with this order' }).click();
  await expect(page.getByText(/About order #\d+/)).toBeVisible();
  await page.getByRole('radio', { name: 'Missing or wrong item' }).click();
  await page.getByLabel('Subject').fill('Wrong size');
  await page.getByLabel('Tell us what happened').fill('I wanted the sachet, not the box');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('I wanted the sachet, not the box')).toBeVisible();
  await expect(page.getByText('Waiting for support')).toBeVisible();
  await a11y(page);
  await page.getByRole('link', { name: /back/ }).click();

  // History.
  await page.getByRole('link', { name: 'Home, back' }).click();
  await page.getByRole('tab', { name: 'Orders' }).click();
  await expect(page.getByRole('button', { name: /CarePoint Pharmacy, Cancelled/ })).toBeVisible();
});
