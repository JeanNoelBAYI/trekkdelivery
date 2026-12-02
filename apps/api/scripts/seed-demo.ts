/**
 * Demo data: the "Trekk Delivery Demo — Lagos" tenant with one user per built-in role, a Lagos city with
 * three delivery zones, and four approved stores (food, grocery, pharmacy, retail) with menus.
 * Development and staging demos only; refuses to run in production. Safe to run repeatedly.
 *
 *   pnpm --filter @trekk/api seed:demo
 *
 * Writes go through set_config('app.tenant_id') like the API, so the script also works on a
 * database where it does not connect as a superuser.
 */
import { hash } from '@node-rs/argon2';
import pg from 'pg';
import { CryptoBox } from '../src/common/crypto-box';
import { keyedHash, passwordProblem } from '../src/identity/crypto';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to seed demo data in production.');
  process.exit(1);
}

const TENANT_ID = '0d3e0000-0000-4000-8000-00000000d3e0';
const MERCHANT_ID = '0d3e0000-0000-4000-8000-0000000000a1'; // Mama Put Kitchen: scope of the demo merchant owner and staff
const PASSWORD = process.env.DEMO_PASSWORD ?? 'lagos-demo-2026!';

interface DemoUser { id: string; role: string; name: string; phone?: string; email?: string; scope?: string }

const USERS: DemoUser[] = [
  { id: '0d3e0000-0000-4000-8000-000000000001', role: 'customer', name: 'Ada Customer', phone: '+2348000000001' },
  { id: '0d3e0000-0000-4000-8000-000000000002', role: 'courier', name: 'Tunde Courier', phone: '+2348000000002' },
  { id: '0d3e0000-0000-4000-8000-000000000003', role: 'merchant_owner', name: 'Chioma Merchant', phone: '+2348000000003', scope: MERCHANT_ID },
  { id: '0d3e0000-0000-4000-8000-000000000004', role: 'merchant_staff', name: 'Emeka Kitchen', phone: '+2348000000004', scope: MERCHANT_ID },
  { id: '0d3e0000-0000-4000-8000-000000000005', role: 'ops_agent', name: 'Ops Agent', email: 'ops@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000006', role: 'support_agent', name: 'Support Agent', email: 'support@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000007', role: 'finance_agent', name: 'Finance Agent', email: 'finance@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000008', role: 'marketing_agent', name: 'Marketing Agent', email: 'marketing@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-000000000009', role: 'tenant_super_admin', name: 'Super Admin', email: 'admin@demo.trekk.test' },
  { id: '0d3e0000-0000-4000-8000-00000000000a', role: 'merchant_owner', name: 'Femi Pharmacist', phone: '+2348000000010', scope: '0d3e0000-0000-4000-8000-0000000000a3' }, // CarePoint Pharmacy (open 24 hours)
];

async function main() {
  const weak = passwordProblem(PASSWORD);
  if (weak) throw new Error(`DEMO_PASSWORD ${weak}`);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  const passwordHash = await hash(PASSWORD, { algorithm: 2, memoryCost: 19_456, timeCost: 2, parallelism: 1 });

  try {
    await db.query('BEGIN');
    // Tenants are platform-level (no RLS).
    await db.query(
      `INSERT INTO tenants (id, slug, name, status, branding)
       VALUES ($1, 'demo-lagos', 'Trekk Delivery Demo — Lagos', 'active', $2)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, status = 'active', branding = EXCLUDED.branding`,
      [TENANT_ID, JSON.stringify({ primaryColor: '#0F7B5F' })],
    );
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM tenants WHERE slug = 'demo-lagos'`);
    const tenantId = rows[0]!.id;
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

    for (const u of USERS) {
      const staff = !!u.email;
      await db.query(
        `INSERT INTO users (id, tenant_id, phone_e164, email, password_hash, display_name, phone_verified_at, status)
         VALUES ($1, $2, $3::varchar, $4, $5, $6, CASE WHEN $3::varchar IS NULL THEN NULL ELSE now() END, 'active')
         ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, password_hash = EXCLUDED.password_hash, status = 'active'`,
        [u.id, tenantId, u.phone ?? null, u.email ?? null, staff ? passwordHash : null, u.name],
      );
      await db.query(
        `INSERT INTO role_assignments (tenant_id, user_id, role_id, scope_id)
         SELECT $1, $2, r.id, $4 FROM roles r WHERE r.tenant_id IS NULL AND r.key = $3
         ON CONFLICT DO NOTHING`,
        [tenantId, u.id, u.role, u.scope ?? null],
      );
    }
    await seedGeoAndStores(db, tenantId);
    await seedPricingAndPromos(db, tenantId);
    await seedCourier(db, tenantId);
    await seedPlatformOwner(db, passwordHash);
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    await db.end();
  }

  console.log('\nDemo tenant ready: demo-lagos ("Trekk Delivery Demo — Lagos")\n');
  console.table(USERS.map((u) => ({
    role: u.role,
    'sign in with': u.phone ? `${u.phone} + SMS code (printed in the API log)` : `${u.email} + password`,
  })));
  console.log(`Staff password: ${PASSWORD} (override with DEMO_PASSWORD). Staff get their staff powers after setting up an authenticator app.\n`);
  console.log('Courier: Tunde (motorbike, approved). Dispatch: 30 s offers, 5 km radius, ₦20,000 cash float, courier pay ₦500 + ₦100/km (min ₦600).');
  console.log('Zones: Lekki Phase 1, Victoria Island, Ikoyi (approximate demo shapes). Stores: one per category, all approved.');
  console.log('Pricing: ₦500 + ₦100/km (₦500 to ₦3,000), 5% service fee, ₦200 small-order fee under ₦3,000, 7.5% VAT on fees, 1.2× weekday lunch surge in Lekki.');
  console.log('Promo codes: WELCOME10, FREEDELIVERY, MAMAPUT500.');
  console.log(`Try: GET /v1/merchants?lat=${DEMO_POINT.lat}&lng=${DEMO_POINT.lng} with header X-Tenant: demo-lagos\n`);
}

// ───────────── Geography and stores (Phase 3) ─────────────
// Shapes and pins are rough approximations of Lagos neighbourhoods for demos, not survey data.

const id = (n: number) => `0d3e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const CITY_ID = id(0x100);
const DEMO_POINT = { lat: 6.4400, lng: 3.4750 }; // Lekki Phase 1

const box = (w: number, s: number, e: number, n: number) =>
  JSON.stringify({ type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] });

const ZONES = [
  { id: id(0x101), name: 'Lekki Phase 1', area: box(3.455, 6.420, 3.500, 6.458) },
  { id: id(0x102), name: 'Victoria Island', area: box(3.400, 6.415, 3.455, 6.440) },
  { id: id(0x103), name: 'Ikoyi', area: box(3.420, 6.440, 3.455, 6.468) },
];

const every = (opens: string, closes: string, days = [0, 1, 2, 3, 4, 5, 6]) => days.map((weekday) => ({ weekday, opens, closes }));

interface SeedProduct {
  name: string; category: string; variants: Array<[string, number]>; soldBy?: 'unit' | 'weight';
  sizeClass?: 'small' | 'medium' | 'large' | 'bulky'; ageRestricted?: boolean; tags?: string[]; options?: boolean;
}
interface SeedStore {
  id: string; brandName: string; category: 'food' | 'grocery' | 'pharmacy' | 'retail'; description: string;
  branch: { id: string; name: string; lat: number; lng: number; address: string; radius: number; minOrder: number; prep: number };
  hours: Array<{ weekday: number; opens: string; closes: string }>;
  products: SeedProduct[];
}

// Prices in kobo (₦1 = 100 kobo).
const STORES: SeedStore[] = [
  {
    id: MERCHANT_ID, brandName: 'Mama Put Kitchen', category: 'food', description: 'Home-style Nigerian food, cooked fresh.',
    branch: { id: id(0x201), name: 'Admiralty Way', lat: 6.4445, lng: 3.4700, address: 'Admiralty Way, Lekki Phase 1', radius: 4000, minOrder: 150000, prep: 20 },
    hours: every('08:00', '22:00'),
    products: [
      { name: 'Party Jollof Rice', category: 'Rice dishes', variants: [['Regular', 250000], ['Large', 350000]], tags: ['spicy'], options: true },
      { name: 'Fried Rice', category: 'Rice dishes', variants: [['Regular', 250000]], options: true },
      { name: 'Egusi Soup with Pounded Yam', category: 'Soups and swallow', variants: [['Plate', 320000]], options: true },
      { name: 'Zobo (50cl)', category: 'Drinks', variants: [['Bottle', 80000]], tags: ['vegan'] },
    ],
  },
  {
    id: id(0xa2), brandName: 'FreshMart Lekki', category: 'grocery', description: 'Fresh produce and household staples.',
    branch: { id: id(0x202), name: 'Fola Osibo', lat: 6.4380, lng: 3.4820, address: 'Fola Osibo Road, Lekki Phase 1', radius: 6000, minOrder: 300000, prep: 15 },
    hours: every('07:00', '21:00'),
    products: [
      { name: 'Fresh Tomatoes', category: 'Fresh produce', variants: [['per kg', 150000]], soldBy: 'weight' },
      { name: 'Long Grain Rice', category: 'Pantry', variants: [['5 kg bag', 950000], ['10 kg bag', 1850000]], sizeClass: 'medium' },
      { name: 'Instant Noodles (carton of 40)', category: 'Pantry', variants: [['Carton', 1100000]], sizeClass: 'large' },
      { name: 'Evaporated Milk (tin)', category: 'Dairy', variants: [['Single', 65000], ['Pack of 12', 750000]] },
    ],
  },
  {
    id: id(0xa3), brandName: 'CarePoint Pharmacy', category: 'pharmacy', description: 'Open 24 hours. Over-the-counter medicines and personal care.',
    branch: { id: id(0x203), name: 'Victoria Island', lat: 6.4300, lng: 3.4220, address: 'Adeola Odeku Street, Victoria Island', radius: 7000, minOrder: 0, prep: 10 },
    hours: every('00:00', '23:59'), // 24-hour pharmacy: keeps one demo store orderable at any time
    products: [
      { name: 'Paracetamol 500 mg', category: 'Pain relief', variants: [['Pack of 12', 50000]] },
      { name: 'Oral Rehydration Salts', category: 'Stomach and hydration', variants: [['Sachet', 30000], ['Box of 10', 270000]] },
      { name: 'Vitamin C 1000 mg', category: 'Vitamins', variants: [['Tube of 20', 250000]] },
      { name: 'Cough Syrup (adult, 100 ml)', category: 'Cold and flu', variants: [['Bottle', 180000]], ageRestricted: true },
    ],
  },
  {
    id: id(0xa4), brandName: 'Gadget Corner', category: 'retail', description: 'Phone accessories and small electronics.',
    branch: { id: id(0x204), name: 'Awolowo Road', lat: 6.4520, lng: 3.4380, address: 'Awolowo Road, Ikoyi', radius: 8000, minOrder: 0, prep: 10 },
    hours: every('10:00', '19:00', [1, 2, 3, 4, 5, 6]),
    products: [
      { name: 'USB-C Fast Charger', category: 'Charging', variants: [['20 W', 850000], ['45 W', 1500000]] },
      { name: 'Power Bank 20,000 mAh', category: 'Charging', variants: [['Black', 2200000]], sizeClass: 'medium' },
      { name: 'Rechargeable Standing Fan', category: 'Home', variants: [['16 inch', 6500000]], sizeClass: 'bulky' },
    ],
  },
];

async function seedGeoAndStores(db: pg.Client, tenantId: string) {
  await db.query(
    `INSERT INTO cities (id, tenant_id, name, center) VALUES ($1, $2, 'Lagos', ST_SetSRID(ST_MakePoint(3.3792, 6.5244), 4326)::geography)
     ON CONFLICT (id) DO NOTHING`, [CITY_ID, tenantId]);
  for (const z of ZONES) {
    await db.query(
      `INSERT INTO delivery_zones (id, tenant_id, city_id, name, area) VALUES ($1, $2, $3, $4, ST_Multi(ST_GeomFromGeoJSON($5))::geography)
       ON CONFLICT (id) DO UPDATE SET area = EXCLUDED.area, active = true`, [z.id, tenantId, CITY_ID, z.name, z.area]);
  }

  let seq = 0x1000;
  for (const s of STORES) {
    await db.query(
      `INSERT INTO merchants (id, tenant_id, brand_name, category, status, description, cac_number)
       VALUES ($1, $2, $3, $4, 'approved', $5, 'RC 0000000')
       ON CONFLICT (id) DO UPDATE SET brand_name = EXCLUDED.brand_name, status = 'approved', description = EXCLUDED.description`,
      [s.id, tenantId, s.brandName, s.category, s.description]);
    const b = s.branch;
    await db.query(
      `INSERT INTO merchant_branches (id, tenant_id, merchant_id, city_id, name, location, address, delivery_radius_m, min_order_kobo, prep_time_min)
       VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326)::geography, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET is_open = true, paused_until = NULL, active = true`,
      [b.id, tenantId, s.id, CITY_ID, b.name, b.lng, b.lat, b.address, b.radius, b.minOrder, b.prep]);
    await db.query('DELETE FROM opening_hours WHERE branch_id = $1', [b.id]);
    for (const h of s.hours) {
      await db.query('INSERT INTO opening_hours (tenant_id, branch_id, weekday, opens, closes) VALUES ($1, $2, $3, $4, $5)', [tenantId, b.id, h.weekday, h.opens, h.closes]);
    }

    let groupId: string | null = null;
    if (s.products.some((p) => p.options)) {
      groupId = id(seq++);
      await db.query(
        `INSERT INTO option_groups (id, tenant_id, merchant_id, name, min_select, max_select) VALUES ($1, $2, $3, 'Choose your protein', 1, 1)
         ON CONFLICT (id) DO NOTHING`, [groupId, tenantId, s.id]);
      for (const [i, [name, delta]] of ([['Chicken', 50000], ['Beef', 30000], ['Fish', 60000], ['No protein', 0]] as const).entries()) {
        await db.query(
          `INSERT INTO product_options (id, tenant_id, group_id, name, price_delta_kobo, sort) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
          [id(seq++), tenantId, groupId, name, delta, i]);
      }
    }

    const categories = [...new Set(s.products.map((p) => p.category))];
    const categoryIds = new Map<string, string>();
    for (const [i, name] of categories.entries()) {
      const cid = id(seq++);
      categoryIds.set(name, cid);
      await db.query(
        `INSERT INTO product_categories (id, tenant_id, merchant_id, name, sort) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [cid, tenantId, s.id, name, i]);
    }
    for (const [i, p] of s.products.entries()) {
      const pid = id(seq++);
      await db.query(
        `INSERT INTO products (id, tenant_id, merchant_id, category_id, name, dietary_tags, age_restricted, size_class, sold_by, sort)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET active = true, deleted_at = NULL`,
        [pid, tenantId, s.id, categoryIds.get(p.category), p.name, p.tags ?? [], p.ageRestricted ?? false, p.sizeClass ?? 'small', p.soldBy ?? 'unit', i]);
      for (const [j, [name, price]] of p.variants.entries()) {
        await db.query(
          `INSERT INTO product_variants (id, tenant_id, product_id, name, price_kobo, sort) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO UPDATE SET price_kobo = EXCLUDED.price_kobo, active = true`,
          [id(seq++), tenantId, pid, name, price, j]);
      }
      if (p.options && groupId) {
        await db.query(
          `INSERT INTO product_option_groups (tenant_id, product_id, group_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [tenantId, pid, groupId]);
      }
    }
  }
}

// ───────────── Pricing and promotions (Phase 3 slice 2) ─────────────

async function seedPricingAndPromos(db: pg.Client, tenantId: string) {
  const cols = `(tenant_id, zone_id, base_fee_kobo, per_km_kobo, min_fee_kobo, max_fee_kobo, round_to_kobo, service_fee_bps,
    service_fee_min_kobo, service_fee_max_kobo, small_order_threshold_kobo, small_order_fee_kobo, fee_vat_bps, surge)`;
  const values = `($1, $2, 50000, 10000, 50000, 300000, 5000, 500, 10000, 100000, 300000, 20000, 750, $3)`;
  // Tenant default, plus a Lekki zone rule with a weekday lunch surge (12:00 to 14:00, 1.2×). Replaced on every run.
  await db.query('DELETE FROM pricing_rules WHERE tenant_id = $1', [tenantId]);
  await db.query(`INSERT INTO pricing_rules ${cols} VALUES ${values}`, [tenantId, null, '[]']);
  await db.query(`INSERT INTO pricing_rules ${cols} VALUES ${values}`,
    [tenantId, ZONES[0]!.id, JSON.stringify([{ weekdays: [1, 2, 3, 4, 5], from: '12:00', to: '14:00', bps: 12000 }])]);

  const promos = [
    { code: 'WELCOME10', name: 'Welcome: 10% off, up to ₦1,000', type: 'percent', percent: 1000, amount: null, max: 100000, min: 0, funding: 'platform', merchant: null, perUser: 1 },
    { code: 'FREEDELIVERY', name: 'Free delivery over ₦5,000', type: 'free_delivery', percent: null, amount: null, max: null, min: 500000, funding: 'platform', merchant: null, perUser: null },
    { code: 'MAMAPUT500', name: '₦500 off Mama Put Kitchen (shared with the store)', type: 'fixed', percent: null, amount: 50000, max: null, min: 300000, funding: 'split', merchant: MERCHANT_ID, perUser: 3 },
  ];
  for (const p of promos) {
    await db.query(
      `INSERT INTO promotions (tenant_id, code, name, type, percent_bps, amount_kobo, max_discount_kobo, min_subtotal_kobo, funding,
         merchant_share_bps, merchant_id, per_user_limit)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (tenant_id, code) DO UPDATE SET active = true, name = EXCLUDED.name`,
      [tenantId, p.code, p.name, p.type, p.percent, p.amount, p.max, p.min, p.funding, p.funding === 'split' ? 5000 : null, p.merchant, p.perUser]);
  }
}

/** Tunde Courier: an approved motorbike courier in Lagos (sandbox identity check), offline until he goes online in the app. */
async function seedCourier(db: pg.Client, tenantId: string) {
  const courierId = id(0xc01);
  const pepper = process.env.HASH_PEPPER ?? '';
  const box = new CryptoBox(process.env.DATA_ENCRYPTION_KEY ?? '');
  await db.query(
    `INSERT INTO couriers (id, tenant_id, user_id, city_id, status, full_name, vehicle_type, plate_number, nin_last4, nin_hash, kyc_status, kyc_provider,
       kyc_reference, kyc_checked_at, bank_code, bank_account_sealed, bank_account_last4, bank_account_name, approved_at)
     VALUES ($1, $2, $3, $4, 'approved', 'Tunde Courier', 'motorbike', 'LND-482-KJ', '0002', $5, 'verified', 'sandbox', 'sandbox-demo', now(),
       '058', $6, '0002', 'Tunde Courier', now())
     ON CONFLICT (id) DO UPDATE SET status = 'approved', online = false, online_since = NULL`,
    [courierId, tenantId, USERS[1]!.id, CITY_ID, keyedHash(pepper, 'nin', tenantId, '00000000002'), box.seal('0000000002', `courier-bank:${courierId}`)]);
  await db.query(`INSERT INTO dispatch_settings (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [tenantId]);
}

/** Platform console login (SaaS owner) on the platform tenant created by migration 20261209000000. */
async function seedPlatformOwner(db: pg.Client, passwordHash: string) {
  const platform = '00000000-0000-4000-8000-0000000000f0';
  const id = '0d3e0000-0000-4000-8000-0000000000ff';
  await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [platform]);
  await db.query(
    `INSERT INTO users (id, tenant_id, email, password_hash, display_name, status) VALUES ($1, $2, 'owner@platform.trekk.test', $3, 'Platform Owner', 'active')
     ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash`, [id, platform, passwordHash]);
  await db.query(
    `INSERT INTO role_assignments (tenant_id, user_id, role_id) SELECT $1, $2, r.id FROM roles r WHERE r.tenant_id IS NULL AND r.key = 'platform_owner' ON CONFLICT DO NOTHING`,
    [platform, id]);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
