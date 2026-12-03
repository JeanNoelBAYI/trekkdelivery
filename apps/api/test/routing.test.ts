import { describe, expect, it } from 'vitest';
import { CachedRouting, EstimateRouting, GoogleRouting, haversineM, routingFromEnv, type RoutingProvider } from '../src/routing/routing';

const ADMIRALTY = { lat: 6.4445, lng: 3.47 };
const HOME = { lat: 6.44, lng: 3.475 };

type Call = { url: string; init: { method: string; headers: Record<string, string>; body?: string } };
function fakeFetch(respond: () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>) {
  const calls: Call[] = [];
  const fn = async (url: string, init: Call['init']) => { calls.push({ url, init }); return respond(); };
  return { calls, fn };
}
const ok = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

describe('estimate routing', () => {
  it('is the straight line times a detour factor at 20 km/h, never under a minute', async () => {
    const line = haversineM(ADMIRALTY, HOME);
    expect(line).toBeGreaterThan(700);
    expect(line).toBeLessThan(800);
    const r = await new EstimateRouting().route(ADMIRALTY, HOME);
    expect(r).toEqual({ distanceMeters: Math.round(line * 1.4), durationSeconds: Math.round(Math.round(line * 1.4) / (20000 / 3600)), provider: 'estimate' });
    expect((await new EstimateRouting().route(HOME, HOME)).durationSeconds).toBe(60);
  });
});

describe('Google routing', () => {
  it('asks only for distance and duration, with the key in a header (never the URL)', async () => {
    const f = fakeFetch(ok({ routes: [{ distanceMeters: 1843, duration: '412s' }] }));
    const r = await new GoogleRouting('secret-key', new EstimateRouting(), f.fn).route(ADMIRALTY, HOME);
    expect(r).toEqual({ distanceMeters: 1843, durationSeconds: 412, provider: 'google' });
    const c = f.calls[0]!;
    expect(c.url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect(c.url).not.toContain('secret-key');
    expect(c.init.headers).toMatchObject({ 'X-Goog-Api-Key': 'secret-key', 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration' });
    expect(JSON.parse(c.init.body!)).toMatchObject({
      origin: { location: { latLng: { latitude: 6.4445, longitude: 3.47 } } },
      destination: { location: { latLng: { latitude: 6.44, longitude: 3.475 } } },
      travelMode: 'DRIVE',
    });
  });

  it('"no route" is an answer (ROUTE_UNAVAILABLE), not a fallback', async () => {
    const f = fakeFetch(ok({}));
    await expect(new GoogleRouting('k', new EstimateRouting(), f.fn).route(ADMIRALTY, HOME)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE', status: 422 });
  });

  it('falls back to the estimate on errors, HTTP failures and timeouts', async () => {
    const down = fakeFetch(async () => { throw new Error('ECONNRESET'); });
    expect((await new GoogleRouting('k', new EstimateRouting(), down.fn).route(ADMIRALTY, HOME)).provider).toBe('estimate');
    const denied = fakeFetch(async () => ({ ok: false, status: 403, json: async () => ({}) }));
    expect((await new GoogleRouting('k', new EstimateRouting(), denied.fn).route(ADMIRALTY, HOME)).provider).toBe('estimate');
    const slow = async (_u: string, init: { signal: AbortSignal }) => new Promise<never>((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    const r = await new GoogleRouting('k', new EstimateRouting(), slow as never, 20).route(ADMIRALTY, HOME);
    expect(r.provider).toBe('estimate');
  });
});

describe('cached routing', () => {
  class Counting implements RoutingProvider {
    calls = 0;
    constructor(public provider = 'google') {}
    async route() { this.calls++; return { distanceMeters: 1000, durationSeconds: 200, provider: this.provider }; }
  }

  it('reuses real answers for nearby points within the TTL, then asks again', async () => {
    let now = 0;
    const inner = new Counting();
    const c = new CachedRouting(inner, 60_000, 10, () => now);
    await c.route(ADMIRALTY, HOME);
    await c.route({ lat: 6.44451, lng: 3.47001 }, HOME); // same to ~11 m
    expect(inner.calls).toBe(1);
    now = 60_001;
    await c.route(ADMIRALTY, HOME);
    expect(inner.calls).toBe(2);
  });

  it('never caches a fallback estimate', async () => {
    const inner = new Counting('estimate');
    const c = new CachedRouting(inner);
    await c.route(ADMIRALTY, HOME);
    await c.route(ADMIRALTY, HOME);
    expect(inner.calls).toBe(2);
  });

  it('is built from the environment', () => {
    expect(routingFromEnv({ MAPS_PROVIDER: 'estimate' })).toBeInstanceOf(EstimateRouting);
    expect(routingFromEnv({ MAPS_PROVIDER: 'google', GOOGLE_MAPS_SERVER_KEY: 'k' })).toBeInstanceOf(CachedRouting);
  });
});
