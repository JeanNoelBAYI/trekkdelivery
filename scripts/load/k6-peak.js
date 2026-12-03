/**
 * Peak-hour load model for 50,000 orders/day and 5,000 couriers (docs/06 Phase 9).
 *
 *   orders        50,000/day, 15% in the peak hour  → 2.1 orders/s (cart, item, quote, order: 4 calls each)
 *   store accepts  every order is accepted            → 2.1/s (opens the courier job; dispatch offers it)
 *   browsing       5 discovery/menu reads per order   → 10.5/s
 *   courier GPS    5,000 online, one batch every 15 s → 333/s
 *   offer polling  5,000 couriers, every 10 s         → 500/s (apps poll while open; push covers closed apps)
 *
 * SCALE multiplies every rate (SCALE=0.25 is a quarter of the peak). k6 signs its own access tokens with the
 * API's JWT secret (JWT_ACCESS_SECRET), for the md5-derived users created by scripts/load/seed.sql.
 *
 *   docker run --rm -v "$PWD/scripts/load:/load" -e SCALE=1 -e JWT=... grafana/k6 run /load/k6-peak.js
 */
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';
import http from 'k6/http';
import { check } from 'k6';

// One or more API processes (comma-separated), picked at random per request like a load balancer would.
const BASES = (__ENV.BASE || 'http://host.docker.internal:3000/v1').split(',');
const base = () => BASES[Math.floor(Math.random() * BASES.length)];
const TENANT = '00000000-0000-4000-8000-00000000100b';
const SCALE = Number(__ENV.SCALE || '1');
const DURATION = __ENV.DURATION || '3m';
const ROLES = JSON.parse(open('./roles.json'));
const rate = (perSecond) => Math.max(1, Math.round(perSecond * SCALE * 10)); // per 10 s, for fractional rates

const scenario = (exec, perSecond, vus) => ({
  executor: 'constant-arrival-rate', exec, rate: rate(perSecond), timeUnit: '10s', duration: DURATION,
  preAllocatedVUs: vus, maxVUs: vus * 4,
});

export const options = {
  discardResponseBodies: false,
  scenarios: {
    orders: scenario('order', 2.1, 20),
    browsing: scenario('browse', 10.5, 20),
    courier_gps: scenario('gps', 333, 150),
    offer_polling: scenario('poll', 500, 200),
  },
  thresholds: {
    'http_req_failed': ['rate<0.01'],
    'http_req_duration{kind:read}': ['p(95)<500'],
    'http_req_duration{kind:gps}': ['p(95)<300'],
    'http_req_duration{kind:order}': ['p(95)<1500'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

// Same as pg_temp.v4() in seed.sql: md5 of the name, shaped as a version-4 UUID.
const uuid = (s) => { const h = crypto.md5(`v2:${s}`, 'hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`; };
const b64 = (o) => encoding.b64encode(JSON.stringify(o), 'rawurl');
const tokens = {};
function token(userId, role, extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  const cached = tokens[userId];
  if (cached && cached.exp - now > 60) return cached.t;
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ tid: TENANT, sid: `load-${userId}`, roles: [role], perms: ROLES[role], ...extra, sub: userId, iss: 'trekk', aud: 'trekk-tenant', iat: now, exp: now + 600 });
  const t = `${head}.${body}.${crypto.hmac('sha256', __ENV.JWT, `${head}.${body}`, 'base64rawurl')}`;
  tokens[userId] = { t, exp: now + 600 };
  return t;
}
const headers = (t, more = {}) => ({ headers: { 'Content-Type': 'application/json', 'X-Tenant': 'load', Authorization: `Bearer ${t}`, ...more } });
const pick = (n) => 1 + Math.floor(Math.random() * n);

export function order() {
  const i = pick(2000);
  const store = ((i - 1) % 50) + 1;
  const t = token(uuid(`load-customer-${i}`), 'customer');
  const tags = { kind: 'order' };
  let r = http.post(`${base()}/carts`, JSON.stringify({ branchId: uuid(`load-branch-${store}`) }), { ...headers(t), tags });
  if (!check(r, { 'cart 200': (x) => x.status === 200 })) return;
  const cart = r.json();
  for (const l of cart.lines || []) http.del(`${base()}/carts/${cart.id}/items/${l.id}`, null, { ...headers(t), tags });
  r = http.post(`${base()}/carts/${cart.id}/items`, JSON.stringify({ variantId: uuid(`load-variant-${store}-${pick(5)}`), quantity: 1 + pick(2) }), { ...headers(t), tags });
  if (!check(r, { 'item 200': (x) => x.status === 200 })) return;
  r = http.post(`${base()}/carts/${cart.id}/quote`, JSON.stringify({ addressId: uuid(`load-addr-${i}`) }), { ...headers(t), tags });
  if (!check(r, { 'quote 201': (x) => x.status === 201 })) return;
  r = http.post(`${base()}/orders`, JSON.stringify({ quoteId: r.json('id'), paymentMethod: 'cod' }), { ...headers(t, { 'Idempotency-Key': `load-${uuid(String(Math.random()))}` }), tags });
  if (!check(r, { 'order 201': (x) => x.status === 201 })) return;
  // The store accepts at once: this opens the courier job, which the dispatch engine offers to the fleet.
  const owner = token(uuid(`load-owner-${store}`), 'merchant_owner', { mid: [uuid(`load-merchant-${store}`)] });
  r = http.post(`${base()}/merchant/orders/${r.json('id')}/transition`, JSON.stringify({ event: 'merchant_accept', prepTimeMin: 10 }), { ...headers(owner), tags });
  check(r, { 'accept 200': (x) => x.status === 200 });
}

export function browse() {
  const i = pick(2000);
  const store = ((i - 1) % 50) + 1;
  const t = token(uuid(`load-customer-${i}`), 'customer');
  const tags = { kind: 'read' };
  const lat = 6.45 + Math.floor(store / 10) * 0.04 + 0.003;
  const lng = 3.25 + (store % 10) * 0.03 + 0.004;
  const r = Math.random() < 0.5
    ? http.get(`${base()}/merchants?lat=${lat}&lng=${lng}`, { ...headers(t), tags })
    : http.get(`${base()}/branches/${uuid(`load-branch-${store}`)}/catalog`, { ...headers(t), tags });
  check(r, { 'browse 200': (x) => x.status === 200 });
}

export function gps() {
  const i = pick(5000);
  const t = token(uuid(`load-courier-user-${i}`), 'courier', { cid: uuid(`load-courier-${i}`) });
  const lat = 6.45 + ((Math.floor(i / 10)) % 5) * 0.04 + (Math.random() - 0.5) * 0.004;
  const lng = 3.25 + (i % 10) * 0.03 + (Math.random() - 0.5) * 0.004;
  const now = Date.now();
  const points = [0, 1, 2].map((k) => ({ lat: lat + k * 0.0001, lng, at: new Date(now - (2 - k) * 4000).toISOString(), accuracyM: 8 }));
  const r = http.post(`${base()}/courier/location`, JSON.stringify({ points }), { ...headers(t), tags: { kind: 'gps' } });
  check(r, { 'gps 2xx': (x) => x.status >= 200 && x.status < 300 });
}

export function poll() {
  const i = pick(5000);
  const t = token(uuid(`load-courier-user-${i}`), 'courier', { cid: uuid(`load-courier-${i}`) });
  const r = http.get(`${base()}/courier/offers/current`, { ...headers(t), tags: { kind: 'read' } });
  check(r, { 'poll 200': (x) => x.status === 200 });
}
