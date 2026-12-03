import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { API, SMS_OUTBOX } from '../playwright.config';

/**
 * Phase 5 journey across three people: a customer orders cash on delivery (API), the pharmacy accepts
 * (API), and the demo rider Tunde does the whole job in the courier app: online → offer → accept →
 * pickup with the store's code → hand-over with the customer's code → earnings. Dispatch runs every second.
 */
const PHARMACY_BRANCH = '0d3e0000-0000-4000-8000-000000000203';
const TUNDE = '08000000002';
const FEMI = '+2348000000010';

const e164 = (p: string) => (p.startsWith('+') ? p : `+234${p.slice(1)}`);
async function codeFor(phone: string): Promise<string> {
  for (let i = 0; i < 60; i++) {
    if (existsSync(SMS_OUTBOX)) {
      const msg = readFileSync(SMS_OUTBOX, 'utf8').trim().split('\n').flatMap((l) => { try { return [JSON.parse(l) as { to: string; text: string }]; } catch { return []; } }).reverse()
        .find((m) => m.to === e164(phone));
      if (msg) return /(\d{6})/.exec(msg.text)![1]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no SMS for ${phone}`);
}

async function api<T = any>(method: string, path: string, token?: string, body?: unknown, key?: string): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await fetch(`${API}/v1${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json', 'X-Tenant': 'demo-lagos',
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(method !== 'GET' ? { 'Idempotency-Key': key ?? `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function signInApi(phone: string): Promise<string> {
  await api('POST', '/auth/otp/request', undefined, { phone });
  const r = await api<{ accessToken: string }>('POST', '/auth/otp/verify', undefined, { phone, code: await codeFor(phone) });
  return r.accessToken;
}

async function signInApp(page: Page, phone: string) {
  await page.goto('/');
  await page.getByLabel('Phone number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('Enter your code')).toBeVisible();
  await page.getByLabel('6-digit code').fill(await codeFor(phone));
  await page.getByRole('button', { name: 'Continue' }).click();
}

test('rider app: online → offer → accept → pickup code → hand-over code → earnings', async ({ page }) => {
  // Customer: fresh account, address in Victoria Island, a cash order at the 24-hour pharmacy.
  const customerPhone = `0811${String(Date.now() % 10_000_000).padStart(7, '0')}`;
  const customer = await signInApi(customerPhone);
  const vi = (await api<{ data: Array<{ name: string; center: { lat: number; lng: number } }> }>('GET', '/geo/areas')).data.find((a) => a.name === 'Victoria Island')!;
  const address = await api<{ id: string }>('POST', '/me/addresses', customer, { label: 'Home', formatted: '5 Ajose Adeogun Street', landmark: 'Beside the bank', location: vi.center });
  const menu = await api<{ categories: Array<{ products: Array<{ name: string; variants: Array<{ id: string }> }> }> }>('GET', `/branches/${PHARMACY_BRANCH}/catalog`);
  const paracetamol = menu.categories.flatMap((c) => c.products).find((p) => p.name.startsWith('Paracetamol'))!;
  const cart = await api<{ id: string }>('POST', '/carts', customer, { branchId: PHARMACY_BRANCH });
  await api('POST', `/carts/${cart.id}/items`, customer, { variantId: paracetamol.variants[0]!.id, quantity: 2 });
  const quote = await api<{ id: string; total: { amount: number } }>('POST', `/carts/${cart.id}/quote`, customer, { addressId: address.id });
  const order = await api<{ id: string; number: number }>('POST', '/orders', customer, { quoteId: quote.id, paymentMethod: 'cod' });

  // Rider: signs in and goes online near the pharmacy.
  await signInApp(page, TUNDE);
  await expect(page.getByRole('heading', { name: 'You are offline' })).toBeVisible();
  const a11y = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(a11y.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await page.getByRole('button', { name: 'Go online' }).click();
  await expect(page.getByRole('heading', { name: 'You are online' })).toBeVisible();

  // Store: accepts (prep 10 min = courier lead time, so the job is offered at once) and sees the pickup code.
  const femi = await signInApi(FEMI);
  const accepted = await api<{ courierJob: { pickupCode: string } }>('POST', `/merchant/orders/${order.id}/transition`, femi, { event: 'merchant_accept' });
  const pickupCode = accepted.courierJob.pickupCode;

  // The offer appears with its timer, without the customer's street address.
  await expect(page.getByText(/^New job · \d+s$/)).toBeVisible({ timeout: 15_000 });
  // Other jobs waiting near the pharmacy (e.g. left by an earlier failed run) may come first: decline them.
  const ours = page.getByText(`Order #${order.number}`);
  for (let i = 0; i < 10 && !(await ours.isVisible()); i++) {
    await page.getByRole('button', { name: 'Decline' }).click();
    await ours.waitFor({ timeout: 15_000 }).catch(() => undefined);
  }
  await expect(ours).toBeVisible();
  await expect(page.getByText('Collect cash')).toBeVisible();
  await expect(page.getByText('5 Ajose Adeogun Street')).toHaveCount(0);
  await page.getByRole('button', { name: 'Accept' }).click();

  // Job: store first.
  await expect(page.getByRole('heading', { name: 'Go to the store' })).toBeVisible();
  await expect(page.getByText('2 × Paracetamol 500 mg (Pack of 12)')).toBeVisible();
  const mine = await api<{ courierJob: { courier: { firstName: string }; dropoffCode: string; location: unknown } }>('GET', `/orders/${order.id}`, customer);
  expect(mine.courierJob.courier.firstName).toBe('Tunde');
  expect(mine.courierJob.location).not.toBeNull();
  await page.getByRole('button', { name: 'I have arrived at the store' }).click();
  await expect(page.getByRole('heading', { name: 'At the store: collect the order' })).toBeVisible();
  await page.getByLabel('Order code from the store').fill(pickupCode === '0000' ? '1111' : '0000');
  await page.getByRole('button', { name: 'Picked up' }).click();
  await expect(page.getByText('Wrong code. Ask the store for the 4-digit order code.')).toBeVisible();
  await page.getByLabel('Order code from the store').fill(pickupCode);
  await page.getByRole('button', { name: 'Picked up' }).click();

  // Then the customer.
  await expect(page.getByRole('heading', { name: 'Deliver to the customer' })).toBeVisible();
  await expect(page.getByText('5 Ajose Adeogun Street').last()).toBeVisible();
  await expect(page.getByText('Landmark: Beside the bank')).toBeVisible();
  expect((await api<{ status: string }>('GET', `/orders/${order.id}`, customer)).status).toBe('ORDER_PICKED_UP');
  await page.getByRole('button', { name: 'I have arrived' }).click();
  await page.getByLabel("Customer's code").fill(mine.courierJob.dropoffCode);
  await page.getByRole('button', { name: 'Cash collected · delivered' }).click();
  await expect(page.getByText('Well done!')).toBeVisible();
  const a11yJob = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(a11yJob.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

  const done = await api<{ status: string; actions: string[] }>('GET', `/orders/${order.id}`, customer);
  expect(done.status).toBe('DELIVERED');
  expect(done.actions).toContain('review');

  // Earnings and cash held.
  await page.getByRole('button', { name: 'Back to work' }).click();
  await page.getByRole('tab', { name: 'Earnings' }).click();
  await expect(page.getByRole('button', { name: new RegExp(`^Order #${order.number}`) }).or(page.getByText(`Order #${order.number}`))).toBeVisible();
  await page.getByRole('tab', { name: 'Work' }).click();
  await page.getByRole('button', { name: 'Go offline' }).click();
  await expect(page.getByRole('heading', { name: 'You are offline' })).toBeVisible();
});
