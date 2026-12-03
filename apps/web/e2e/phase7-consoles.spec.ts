import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { SMS_OUTBOX } from '../playwright.config';
import { latestMailTo, linkIn } from './mailpit';

/**
 * Phase 7 exit test (docs/06-roadmap.md): a new tenant is created and configured without code; ops reassigns a stuck
 * order; finance runs a payout batch with Paystack test transfers (maker-checker). All in the real consoles, with real
 * staff sign-in (password + authenticator). The test resets the demo staff authenticators first so every run enrols.
 */
const API = 'http://localhost:3000';
const PASSWORD = 'lagos-demo-2026!';
const PHARMACY_BRANCH = '0d3e0000-0000-4000-8000-000000000203';
const env = Object.fromEntries(readFileSync(join(__dirname, '..', '..', '..', '.env'), 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));

// ───────────── helpers ─────────────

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
const e164 = (p: string) => `+234${p.slice(1)}`;
const phone = (prefix: string) => `${prefix}${String(Date.now() % 10_000_000).padStart(7, '0')}`;
async function codeFor(p: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    if (existsSync(SMS_OUTBOX)) {
      const m = readFileSync(SMS_OUTBOX, 'utf8').trim().split('\n').flatMap((l) => { try { return [JSON.parse(l) as { to: string; text: string }]; } catch { return []; } }).reverse().find((x) => x.to === e164(p));
      if (m) return /(\d{6})/.exec(m.text)![1]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no SMS for ${p}`);
}
async function api<T = any>(method: string, path: string, token?: string, body?: unknown, tenant = 'demo-lagos'): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await fetch(`${API}/v1${path}`, {
    method, headers: { 'Content-Type': 'application/json', 'X-Tenant': tenant, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(method === 'GET' ? {} : { 'Idempotency-Key': randomUUID() }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}
async function signInApi(p: string) {
  await api('POST', '/auth/otp/request', undefined, { phone: p });
  return api<{ accessToken: string; refreshToken: string }>('POST', '/auth/otp/verify', undefined, { phone: p, code: await codeFor(p) });
}
/** Courier approvals go through the console in normal use; here a short-lived staff token keeps setup quick. */
function staffToken(tenantId: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ sub: '0d3e0000-0000-4000-8000-000000000009', tid: tenantId, sid: randomUUID(), roles: ['tenant_super_admin'], perms: ['courier.approve', 'courier.read.any'], iss: 'trekk', aud: 'trekk-tenant', iat: now, exp: now + 600 });
  return `${head}.${body}.${createHmac('sha256', env['JWT_ACCESS_SECRET']!).update(`${head}.${body}`).digest('base64url')}`;
}

/** Staff sign-in in the browser, enrolling the authenticator (the test resets it first). Returns the page and secret. */
async function staffSignIn(browser: Browser, tenant: string, email: string, password: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`/staff/sign-in?tenant=${tenant}`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Set up your authenticator')).toBeVisible();
  const secret = (await page.getByLabel('Authenticator key').textContent())!.trim();
  await page.getByLabel('6-digit code from the app').fill(totp(secret));
  await page.getByRole('button', { name: 'Confirm and continue' }).click();
  await page.waitForURL(tenant === 'platform' ? /\/platform$/ : /\/admin$/);
  return page;
}
const a11y = async (page: Page) => {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)).toEqual([]);
};

let db: pg.Client;
const riders: string[] = [];
test.beforeAll(async () => {
  db = new pg.Client({ connectionString: env['DATABASE_URL'] });
  await db.connect();
  // Every run enrols the authenticator again for the demo staff it uses.
  await db.query(`DELETE FROM staff_profiles WHERE user_id IN (SELECT id FROM users WHERE email IN ('admin@demo.trekk.test', 'finance@demo.trekk.test', 'owner@platform.trekk.test'))`);
  await db.query(`UPDATE delivery_offers SET status = 'withdrawn', responded_at = now() WHERE status = 'pending'`);
});
test.afterAll(async () => {
  for (const t of riders) await api('PUT', '/courier/availability', t, { online: false }).catch(() => undefined);
  await db?.end();
});

test('Phase 7: new tenant configured without code; ops reassigns a stuck order; finance pays out with maker-checker', async ({ browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'Consoles run on the desktop layout');
  test.setTimeout(240_000);

  // ── 1. Platform owner creates a tenant ──
  const platform = await staffSignIn(browser, 'platform', 'owner@platform.trekk.test', PASSWORD);
  await expect(platform.getByRole('heading', { name: 'Tenants', exact: true })).toBeVisible();
  const slug = `e2e-${Date.now() % 1_000_000}`;
  await platform.getByLabel('Company name').fill(`E2E Express ${slug}`);
  await platform.getByLabel('Address (slug)').fill(slug);
  await platform.getByLabel('Admin name').fill('E2E Admin');
  await platform.getByLabel('Admin email').fill(`admin@${slug}.test`);
  await a11y(platform);
  const createdAt = Date.now() - 2000;
  await platform.getByRole('button', { name: 'Create tenant' }).click();
  await expect(platform.getByText(/An invitation was emailed to/)).toBeVisible();
  const shown = (await platform.getByLabel('Invitation link').textContent())!.trim();
  // The invitation really went out by SMTP (Mailpit locally) with the same link.
  const mail = await latestMailTo(`admin@${slug}.test`, createdAt);
  expect(mail.subject).toBe(`You're invited to E2E Express ${slug}`);
  expect(linkIn(mail.text)).toBe(shown);
  const invitee = await (await browser.newContext()).newPage();
  await invitee.goto(linkIn(mail.text));
  await invitee.getByRole('textbox', { name: 'New password' }).fill('Lagoon sunset ferry 2026');
  await invitee.getByLabel('Type it again').fill('Lagoon sunset ferry 2026');
  await invitee.getByRole('button', { name: 'Save password' }).click();
  await expect(invitee.getByText('Password chosen')).toBeVisible();
  await a11y(invitee);
  await invitee.close();
  await expect(platform.getByRole('row').filter({ hasText: slug }).getByText('onboarding')).toBeVisible();

  // ── 2. Its admin configures it in the console, without code ──
  const admin2 = await staffSignIn(browser, slug, `admin@${slug}.test`, 'Lagoon sunset ferry 2026');
  await admin2.getByRole('link', { name: 'Setup' }).click();
  await expect(admin2.getByRole('heading', { name: 'Setup', exact: true })).toBeVisible();
  await admin2.getByLabel('Brand name').fill('E2E Express');
  await admin2.getByRole('button', { name: 'Save branding' }).click();
  await expect(admin2.getByText('Branding saved.')).toBeVisible();
  await admin2.getByRole('button', { name: 'Add city' }).click();
  await expect(admin2.getByText('Lagos added.')).toBeVisible();
  await admin2.getByLabel('Zone name').fill('Ikeja GRA');
  await admin2.getByLabel('Zone centre latitude').fill('6.5800');
  await admin2.getByLabel('Zone centre longitude').fill('3.3500');
  await admin2.getByRole('button', { name: 'Add zone' }).click();
  await expect(admin2.getByText('Zone Ikeja GRA added.')).toBeVisible();
  await admin2.getByRole('button', { name: 'Save pricing' }).click();
  await expect(admin2.getByText('Pricing saved.')).toBeVisible();
  await admin2.getByLabel('Test secret key').fill(env['PAYSTACK_TEST_SECRET_KEY']!);
  await admin2.getByLabel('Test public key').fill(env['PAYSTACK_TEST_PUBLIC_KEY']!);
  await admin2.getByRole('button', { name: 'Save keys' }).click();
  await expect(admin2.getByText('Paystack accepted the keys')).toBeVisible(); // checked live with Paystack
  for (const step of ['City', 'Delivery zone', 'Pricing', 'Paystack']) await expect(admin2.getByText(`✓ ${step}`)).toBeVisible();
  await a11y(admin2);
  // Customers of the new tenant see its name and colour straight away.
  expect((await api<{ name: string }>('GET', '/tenant', undefined, undefined, slug)).name).toBe('E2E Express');
  expect((await api<{ serviceable: boolean }>('GET', '/geo/serviceability?lat=6.58&lng=3.35', undefined, undefined, slug)).serviceable).toBe(true);
  await platform.reload();
  await platform.getByRole('row').filter({ hasText: slug }).getByRole('button', { name: /^Go live / }).click();
  await expect(platform.getByRole('row').filter({ hasText: slug }).getByText('active')).toBeVisible();

  // ── 3. Ops reassigns a stuck order (demo tenant) ──
  const tenantId = JSON.parse(Buffer.from((await signInApi(phone('0816'))).accessToken.split('.')[1]!, 'base64url').toString()).tid as string;
  const staff = staffToken(tenantId);
  const vi = (await api<{ data: Array<{ name: string; center: { lat: number; lng: number }; city: { id: string } }> }>('GET', '/geo/areas')).data.find((a) => a.name === 'Victoria Island')!;
  const makeRider = async (name: string) => {
    const s = await signInApi(phone(name.startsWith('Stuck') ? '0817' : '0818'));
    await api('POST', '/courier/application', s.accessToken, { fullName: name, cityId: vi.city.id, vehicleType: 'bicycle', nin: String(Date.now()).slice(-11).padStart(11, '8'), bankCode: '057', accountNumber: '1000000001', accountName: name });
    const id = (await api<{ data: Array<{ id: string; fullName: string }> }>('GET', '/admin/couriers?status=applied', staff)).data.find((c) => c.fullName === name)!.id;
    await api('POST', `/admin/couriers/${id}/status`, staff, { status: 'approved' });
    const t = (await api<{ accessToken: string }>('POST', '/auth/refresh', undefined, { refreshToken: s.refreshToken })).accessToken;
    riders.push(t);
    return { id, token: t };
  };
  const run = slug.slice(4);
  const stuckName = `Stuck R${run}`;
  const helperName = `Helpful R${run}`;
  const stuck = await makeRider(stuckName);
  await api('PUT', '/courier/availability', stuck.token, { online: true, location: vi.center });
  const customer = await signInApi(phone('0819'));
  const address = await api<{ id: string }>('POST', '/me/addresses', customer.accessToken, { label: 'Home', formatted: '9 Adeola Hopewell Street', location: { lat: vi.center.lat + 0.002, lng: vi.center.lng } });
  const menu = await api<{ categories: Array<{ products: Array<{ name: string; variants: Array<{ id: string }> }> }> }>('GET', `/branches/${PHARMACY_BRANCH}/catalog`);
  const cart = await api<{ id: string; lines: Array<{ id: string }> }>('POST', '/carts', customer.accessToken, { branchId: PHARMACY_BRANCH });
  await api('POST', `/carts/${cart.id}/items`, customer.accessToken, { variantId: menu.categories.flatMap((c) => c.products).find((p) => p.name.startsWith('Vitamin C'))!.variants[0]!.id, quantity: 1 });
  const quote = await api<{ id: string }>('POST', `/carts/${cart.id}/quote`, customer.accessToken, { addressId: address.id });
  const order = await api<{ id: string; number: number }>('POST', '/orders', customer.accessToken, { quoteId: quote.id, paymentMethod: 'cod' });
  const femi = await signInApi('08000000010');
  await api('POST', `/merchant/orders/${order.id}/transition`, femi.accessToken, { event: 'merchant_accept', prepTimeMin: 10 });
  let offerId: string | null = null;
  for (let i = 0; i < 30 && !offerId; i++) {
    const o = (await api<{ offer: { id: string; job: { orderNumber: number } } | null }>('GET', '/courier/offers/current', stuck.token)).offer;
    if (o?.job.orderNumber === order.number) offerId = o.id;
    else if (o) await api('POST', `/courier/offers/${o.id}/response`, stuck.token, { accept: false });
    else await new Promise((r) => setTimeout(r, 1000));
  }
  const job = await api<{ id: string }>('POST', `/courier/offers/${offerId}/response`, stuck.token, { accept: true });
  const helper = await makeRider(helperName); // free rider nearby
  await api('PUT', '/courier/availability', helper.token, { online: true, location: vi.center });

  const ops = await staffSignIn(browser, 'demo-lagos', 'admin@demo.trekk.test', PASSWORD);
  await expect(ops.getByRole('heading', { name: 'Live operations', exact: true })).toBeVisible();
  await ops.getByRole('link', { name: `#${order.number}` }).click();
  await expect(ops.getByRole('heading', { name: `Order #${order.number}` })).toBeVisible();
  await expect(ops.getByText(/^Stuck ·/)).toBeVisible();
  await a11y(ops);
  await ops.getByLabel('Reason (recorded in the audit log)').fill('Rider has not moved for 15 minutes');
  const choice = await ops.getByLabel('Give the job to').locator('option', { hasText: helperName }).getAttribute('value');
  await ops.getByLabel('Give the job to').selectOption(choice!);
  await ops.getByRole('button', { name: 'Reassign' }).click();
  await expect(ops.getByText('Reassigned.')).toBeVisible();
  await expect(ops.getByText(/^Helpful ·/)).toBeVisible();
  expect((await api<{ data: unknown[] }>('GET', '/courier/jobs', stuck.token)).data).toEqual([]);
  const codes = (await db.query<{ p: string; d: string }>(`SELECT pickup_code AS p, dropoff_code AS d FROM deliveries WHERE id = $1`, [job.id])).rows[0]!;
  for (const step of [{ step: 'picked_up', code: codes.p }, { step: 'arrived_dropoff' }, { step: 'delivered', code: codes.d }]) await api('POST', `/courier/jobs/${job.id}/steps`, helper.token, step);

  // ── 4. Finance: the cash is handed in, one user makes the rider batch, another approves it ──
  await ops.getByRole('link', { name: 'Riders' }).click();
  const helperCard = ops.getByRole('article').filter({ hasText: helperName });
  const held = (await db.query<{ v: string }>(`SELECT SUM(CASE WHEN e.direction = 'dr' THEN e.amount_kobo ELSE -e.amount_kobo END)::text AS v FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = 'courier_cash_held' AND a.owner_id = $1`, [helper.id])).rows[0]!.v;
  await helperCard.getByLabel('Cash handed in (₦)').fill((Number(held) / 100).toFixed(2));
  await helperCard.getByRole('button', { name: 'Record cash hand-in' }).click();
  await expect(ops.getByText(`Cash hand-in recorded for ${helperName}.`)).toBeVisible();
  await ops.getByRole('link', { name: 'Finance' }).click();
  await ops.getByRole('button', { name: 'New rider payout batch' }).click();
  await expect(ops.getByText('Rider payout batch created: waiting for approval.')).toBeVisible();
  const row = ops.getByRole('row').filter({ hasText: helperName });
  await expect(row).toBeVisible();
  await ops.getByRole('button', { name: 'Approve and send' }).click();
  await expect(ops.getByText('Another finance user must approve this batch.')).toBeVisible(); // maker-checker
  await a11y(ops);

  const finance = await staffSignIn(browser, 'demo-lagos', 'finance@demo.trekk.test', PASSWORD);
  await finance.getByRole('link', { name: 'Finance' }).click();
  await finance.getByRole('button', { name: 'Open' }).first().click();
  await finance.getByRole('button', { name: 'Approve and send' }).click();
  await expect(finance.getByText('Approved: transfers sent to Paystack.')).toBeVisible({ timeout: 60_000 });
  // Real Paystack test transfer to the documented test account (Zenith 1000000001). If the account still asks for a
  // transfer OTP, nothing is sent and the payout says why; otherwise it is processing or paid.
  const payout = finance.getByRole('row').filter({ hasText: helperName });
  // Real sandbox outcomes: sent (processing/success), or refused by Paystack with its reason shown (transfer OTP
  // required, test balance empty). Each is handled: the payout records Paystack's answer.
  await expect(payout.getByText(/processing|success|Paystack asks for an OTP|balance is not enough/).first()).toBeVisible();
  await finance.getByRole('button', { name: 'Reconcile' }).click();
  await expect(finance.getByText(/Records and ledger match\./)).toBeVisible();
  await expect(finance.getByText('balanced', { exact: true })).toBeVisible();
});
