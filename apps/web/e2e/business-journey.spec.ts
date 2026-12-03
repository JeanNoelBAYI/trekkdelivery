import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SMS_OUTBOX } from '../playwright.config';

/**
 * Phase 6 exit test: the 12-step business journey (docs/06-roadmap.md), through the store portal in a real browser
 * and the API for the other people involved. Every person is new on each run.
 *
 *  1. A store owner signs in to the portal by SMS          7. The tablet rings; the store accepts with a prep time
 *  2. applies to sell (store in review)                    8. An item is out: the store sends a cheaper substitute
 *  3. sets opening hours and the bank account              9. Preparing → ready; a rider is offered the job and accepts
 *  4. imports the menu from a CSV file                    10. The rider picks up with the code shown in the portal
 *  5. Ops approves the store                              11. The rider hands over with the customer's code: delivered
 *  6. A customer finds the store and orders (cash)        12. The customer rates the store; the portal shows sales and the statement
 */
const API = 'http://localhost:3000';
const env = Object.fromEntries(readFileSync(join(__dirname, '..', '..', '..', '.env'), 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const phone = (prefix: string) => `${prefix}${String(Date.now() % 10_000_000).padStart(7, '0')}`;
const e164 = (p: string) => `+234${p.slice(1)}`;

async function codeFor(p: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    if (existsSync(SMS_OUTBOX)) {
      const msg = readFileSync(SMS_OUTBOX, 'utf8').trim().split('\n').flatMap((l) => { try { return [JSON.parse(l) as { to: string; text: string }]; } catch { return []; } }).reverse().find((m) => m.to === e164(p));
      if (msg) return /(\d{6})/.exec(msg.text)![1]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no SMS for ${p}`);
}

async function api<T = any>(method: string, path: string, token?: string, body?: unknown): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await fetch(`${API}/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Tenant': 'demo-lagos', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function signInApi(p: string) {
  await api('POST', '/auth/otp/request', undefined, { phone: p });
  return api<{ accessToken: string; refreshToken: string; user: { id: string } }>('POST', '/auth/otp/verify', undefined, { phone: p, code: await codeFor(p) });
}

/**
 * Staff token for the approval step. Staff sign in with password + authenticator; the ops console comes in Phase 7,
 * so the test signs a short-lived token for the demo super admin with the API's own key (same claims as TokenService).
 */
function staffToken(tenantId: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({
    sub: '0d3e0000-0000-4000-8000-000000000009', tid: tenantId, sid: randomUUID(), roles: ['tenant_super_admin'],
    perms: ['merchant.approve', 'merchant.read.any', 'courier.approve', 'courier.read.any'], iss: 'trekk', aud: 'trekk-tenant', iat: now, exp: now + 300,
  });
  return `${head}.${body}.${createHmac('sha256', env['JWT_ACCESS_SECRET']!).update(`${head}.${body}`).digest('base64url')}`;
}

const a11y = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);
};

// The test's rider goes offline afterwards, even on failure, so a later run's job is not offered to them.
let riderToken: string | null = null;
test.afterEach(async () => {
  if (riderToken) await api('PUT', '/courier/availability', riderToken, { online: false }).catch(() => undefined);
  riderToken = null;
});

test('business journey: store sign-up → menu → approval → order → substitution → courier → delivery → rating → statement', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'The store portal journey runs once, on the tablet/desktop layout');
  test.setTimeout(180_000);
  const storeName = `Bukka ${Date.now() % 100000}`;
  const ownerPhone = phone('0812');

  // 1. Store owner signs in to the portal.
  await page.goto('/store');
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fstore/);
  await page.getByLabel('Phone number').fill(ownerPhone);
  await page.getByRole('button', { name: 'Send code' }).click();
  await page.getByLabel('6-digit code').fill(await codeFor(ownerPhone));
  await page.getByRole('button', { name: 'Continue' }).click();

  // 2. Applies to sell.
  await expect(page.getByRole('heading', { name: 'Sell with us' })).toBeVisible();
  await page.getByLabel('Store name (what customers see)').fill(storeName);
  await page.getByLabel('Registered business name').fill(`${storeName} Ltd`);
  await page.getByLabel('CAC registration number').fill('RC 7654321');
  await page.getByLabel('Area').selectOption({ label: 'Victoria Island, Lagos' });
  await page.getByLabel('Street address').fill('12 Ozumba Mbadiwe Avenue');
  await page.getByLabel('Store phone').fill('0803 222 3333');
  await a11y(page);
  await page.getByRole('button', { name: 'Send application' }).click();
  await expect(page.getByRole('heading', { name: /Store settings/ })).toBeVisible();
  await expect(page.getByText('Your store is in review')).toBeVisible();
  await expect(page.getByText('Set your opening hours')).toBeVisible();

  // 3. Opening hours (all week, all day) and bank account.
  await expect(page.getByRole('heading', { name: /Store settings/ })).toBeVisible();
  for (const day of ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']) {
    const box = page.getByRole('checkbox', { name: day });
    if (!(await box.isChecked())) await box.check();
    await page.getByLabel(`${day} opens`).fill('00:00');
    await page.getByLabel(`${day} closes`).fill('23:59');
  }
  await page.getByRole('button', { name: 'Save opening hours' }).click();
  await expect(page.getByText('Opening hours saved.')).toBeVisible();
  await page.getByLabel('Account number').fill('0123456789');
  await page.getByLabel('Account name').fill(`${storeName} Ltd`);
  await page.getByRole('button', { name: 'Save bank account' }).click();
  await expect(page.getByText('Bank account saved.')).toBeVisible();
  await expect(page.getByText('•••• 6789')).toBeVisible();
  await a11y(page);

  // 4. Menu from a CSV file.
  await page.getByRole('link', { name: 'Menu' }).click();
  await page.getByLabel('Or paste it here').fill('category,name,variant,price,description,available\nRice,Ofada rice,Regular,3000,Ayamase sauce,yes\nRice,Ofada rice,Small,1800,,yes\nSwallow,Amala and ewedu,,2500,,yes\n');
  await page.getByRole('button', { name: 'Check the file' }).click();
  await expect(page.getByText('Ready to import: 2 new, 0 updated, 2 new categories.')).toBeVisible();
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(page.getByText('Imported: 2 new')).toBeVisible();
  await expect(page.getByText('Ofada rice', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Small price (₦)')).toHaveValue('1800');
  await expect(page.getByText('Amala and ewedu', { exact: true })).toBeVisible();
  await a11y(page);

  // 5. Ops approves the store.
  const tenantId = (await api<{ slug: string }>('GET', '/tenant')) && JSON.parse(Buffer.from((await signInApi(phone('0813'))).accessToken.split('.')[1]!, 'base64url').toString()).tid as string;
  const admin = staffToken(tenantId);
  const pending = await api<{ data: Array<{ id: string; brandName: string }> }>('GET', '/admin/merchants?status=pending', admin);
  const merchantId = pending.data.find((m) => m.brandName === storeName)!.id;
  await api('POST', `/admin/merchants/${merchantId}/status`, admin, { status: 'approved', reason: 'CAC checked, menu complete' });

  // A rider for this test: applies, is approved, goes online next to the store.
  const riderPhone = phone('0814');
  let rider = await signInApi(riderPhone);
  await api('POST', '/courier/application', rider.accessToken, {
    fullName: 'Journey Rider', cityId: (await api<{ data: Array<{ city: { id: string }; name: string; center: { lat: number; lng: number } }> }>('GET', '/geo/areas')).data[0]!.city.id,
    vehicleType: 'bicycle', nin: String(Date.now()).slice(-11).padStart(11, '7'), bankCode: '058', accountNumber: '0011223344', accountName: 'Journey Rider',
  });
  const courierId = (await api<{ data: Array<{ id: string; fullName: string; status: string }> }>('GET', '/admin/couriers?status=applied', admin)).data.find((c) => c.fullName === 'Journey Rider')!.id;
  await api('POST', `/admin/couriers/${courierId}/status`, admin, { status: 'approved' });
  rider = await api('POST', '/auth/refresh', undefined, { refreshToken: rider.refreshToken }); // picks up the courier role
  const vi = (await api<{ data: Array<{ name: string; center: { lat: number; lng: number } }> }>('GET', '/geo/areas')).data.find((a) => a.name === 'Victoria Island')!;
  await api('PUT', '/courier/availability', rider.accessToken, { online: true, location: vi.center });
  riderToken = rider.accessToken;

  // 6. A customer finds the store and orders 2 × Ofada rice (cash on delivery).
  const customer = await signInApi(phone('0815'));
  const address = await api<{ id: string }>('POST', '/me/addresses', customer.accessToken, { label: 'Home', formatted: '7 Akin Adesola Street', landmark: 'Near the bank', location: { lat: vi.center.lat + 0.002, lng: vi.center.lng + 0.002 } });
  const found = await api<{ data: Array<{ brandName: string; branch: { id: string } }> }>('GET', `/merchants?lat=${vi.center.lat}&lng=${vi.center.lng}&q=${encodeURIComponent(storeName)}`);
  const branchId = found.data.find((m) => m.brandName === storeName)!.branch.id;
  const menu = await api<{ categories: Array<{ products: Array<{ name: string; variants: Array<{ id: string; name: string }> }> }> }>('GET', `/branches/${branchId}/catalog`);
  const ofada = menu.categories.flatMap((c) => c.products).find((p) => p.name === 'Ofada rice')!;
  const cart = await api<{ id: string }>('POST', '/carts', customer.accessToken, { branchId });
  await api('POST', `/carts/${cart.id}/items`, customer.accessToken, { variantId: ofada.variants.find((v) => v.name === 'Regular')!.id, quantity: 2 });
  const quote = await api<{ id: string }>('POST', `/carts/${cart.id}/quote`, customer.accessToken, { addressId: address.id });
  const order = await api<{ id: string; number: number; total: { amount: number } }>('POST', '/orders', customer.accessToken, { quoteId: quote.id, paymentMethod: 'cod' });

  // 7. The tablet rings (new-order column + alert); the store accepts with 10 minutes prep.
  await page.getByRole('link', { name: 'Orders' }).click();
  await page.getByRole('button', { name: 'Turn on order sound' }).click();
  const card = page.getByRole('article').filter({ hasText: `#${order.number}` });
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('1 waiting')).toBeVisible();
  await a11y(page);
  await card.getByLabel('Ready in').selectOption('10');
  await card.getByRole('button', { name: `Accept order #${order.number}` }).click();
  await expect(card.getByRole('button', { name: 'Start preparing' })).toBeVisible();

  // 8. Ofada rice (Regular) is out: send Ofada rice (Small) instead; the customer is refunded the difference.
  await card.getByRole('button', { name: 'Item not available' }).click();
  await card.getByLabel('Or send instead (same price or cheaper)').selectOption({ label: 'Ofada rice (Small) · ₦1,800.00' });
  await card.getByRole('button', { name: 'Send the replacement' }).click();
  await expect(card.getByText('Replaced with Ofada rice (Small)')).toBeVisible();
  const afterSub = await api<{ amountDue: { amount: number }; items: Array<{ status: string }> }>('GET', `/orders/${order.id}`, customer.accessToken);
  expect(afterSub.amountDue.amount).toBe(order.total.amount - 2 * 120000);
  expect(afterSub.items[0]!.status).toBe('substituted');

  // 9. Preparing → ready; the rider gets the offer (dispatch runs every second) and accepts.
  await card.getByRole('button', { name: 'Start preparing' }).click();
  await card.getByRole('button', { name: 'Ready for pickup' }).click();
  await expect(page.getByRole('region', { name: 'Ready for pickup' }).getByText(`#${order.number}`)).toBeVisible();
  await api('POST', '/courier/location', rider.accessToken, { points: [{ ...vi.center, at: new Date().toISOString() }] });
  // Other jobs waiting nearby (e.g. left by an earlier failed run) may be offered first: this rider only takes this order.
  type Offer = { id: string; job: { orderNumber: number; collectCash: { amount: number } } };
  let offer: Offer | null = null;
  for (let i = 0; i < 30 && !offer; i++) {
    const o: Offer | null = (await api<{ offer: Offer | null }>('GET', '/courier/offers/current', rider.accessToken)).offer;
    if (o && o.job.orderNumber === order.number) offer = o;
    else if (o) await api('POST', `/courier/offers/${o.id}/response`, rider.accessToken, { accept: false });
    else await new Promise((r) => setTimeout(r, 1000));
  }
  expect(offer!.job.collectCash.amount).toBe(afterSub.amountDue.amount);
  const job = await api<{ id: string }>('POST', `/courier/offers/${offer!.id}/response`, rider.accessToken, { accept: true });

  // 10. The portal shows who is coming and the order code; the rider picks up with it.
  const readyCard = page.getByRole('article').filter({ hasText: `#${order.number}` });
  await expect(readyCard.getByText(/Journey · bicycle.*Rider on the way/)).toBeVisible({ timeout: 10_000 });
  const pickupCode = (await readyCard.getByLabel(/^Order code/).textContent())!.trim();
  await api('POST', `/courier/jobs/${job.id}/steps`, rider.accessToken, { step: 'arrived_pickup' });
  await api('POST', `/courier/jobs/${job.id}/steps`, rider.accessToken, { step: 'picked_up', code: pickupCode });
  await expect(readyCard).toHaveCount(0, { timeout: 10_000 }); // gone from the board once picked up

  // 11. Hand-over with the customer's code.
  const mine = await api<{ courierJob: { dropoffCode: string } }>('GET', `/orders/${order.id}`, customer.accessToken);
  await api('POST', `/courier/jobs/${job.id}/steps`, rider.accessToken, { step: 'arrived_dropoff' });
  await api('POST', `/courier/jobs/${job.id}/steps`, rider.accessToken, { step: 'delivered', code: mine.courierJob.dropoffCode });
  expect((await api<{ status: string }>('GET', `/orders/${order.id}`, customer.accessToken)).status).toBe('DELIVERED');

  // 12. The customer rates the store; the portal reports the sale and the statement line.
  await api('POST', `/orders/${order.id}/review`, customer.accessToken, { rating: 5, comment: 'Lovely ofada' });
  await page.getByRole('link', { name: 'Reports' }).click();
  await expect(page.getByText('★ 5.0 (1)')).toBeVisible();
  await expect(page.getByText('₦3,600.00').first()).toBeVisible(); // 2 × Ofada rice (Small) delivered
  const row = page.getByRole('row').filter({ hasText: `#${order.number}` });
  await expect(row).toBeVisible();
  await expect(row.getByRole('cell').nth(2)).toHaveText('Cash');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download CSV' }).click();
  const file = await (await download).path();
  expect(readFileSync(file!, 'utf8')).toContain(`,${order.number},cod,3600.00,`);
  await a11y(page);
});
