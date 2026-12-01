/**
 * Routing facade: road distance and travel time between two points. Delivery fees use road
 * distance, never straight-line (docs/01-prd.md §6). Providers are swappable per environment.
 */
import { Logger } from '@nestjs/common';
import { ProblemError } from '../common/problem';

export interface LatLng { readonly lat: number; readonly lng: number }

export interface RouteResult {
  readonly distanceMeters: number;
  readonly durationSeconds: number;
  /** Which provider answered: `google`, or `estimate` when no road data was used. */
  readonly provider: string;
}

export interface RoutingProvider {
  route(from: LatLng, to: LatLng): Promise<RouteResult>;
}

export const ROUTING = Symbol('ROUTING');

export const routeUnavailable = () =>
  new ProblemError(422, 'ROUTE_UNAVAILABLE', 'No road route to this address', 'Try a pin closer to a street the rider can reach');

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const R = 6_371_008.8;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Offline estimate: straight line × a detour factor, at an average urban motorbike speed.
 * Used in development and tests, and as the fallback when the map provider is unreachable
 * (the quote then records `provider: estimate`).
 */
export class EstimateRouting implements RoutingProvider {
  constructor(private readonly detour = 1.4, private readonly speedKmh = 20) {}

  async route(from: LatLng, to: LatLng): Promise<RouteResult> {
    const distanceMeters = Math.round(haversineM(from, to) * this.detour);
    const durationSeconds = Math.max(60, Math.round(distanceMeters / ((this.speedKmh * 1000) / 3600)));
    return { distanceMeters, durationSeconds, provider: 'estimate' };
  }
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * Google Routes API (computeRoutes). Asks only for distance and duration (field mask), which
 * keeps it on the cheapest SKU. Network failures and timeouts fall back to the estimate so
 * checkout keeps working; "no route" is a real answer and is not papered over.
 */
export class GoogleRouting implements RoutingProvider {
  private readonly log = new Logger('GoogleRouting');

  constructor(
    private readonly apiKey: string,
    private readonly fallback: RoutingProvider = new EstimateRouting(),
    private readonly fetchFn: FetchFn = fetch as unknown as FetchFn,
    private readonly timeoutMs = 3000,
  ) {}

  async route(from: LatLng, to: LatLng): Promise<RouteResult> {
    const body = {
      origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
      destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
      travelMode: 'DRIVE',
      units: 'METRIC',
    };
    let json: unknown;
    try {
      const res = await this.fetchFn('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      json = await res.json();
    } catch (e) {
      this.log.warn(`falling back to estimate: ${e instanceof Error ? e.message : String(e)}`);
      return this.fallback.route(from, to);
    }
    const r = (json as { routes?: Array<{ distanceMeters?: number; duration?: string }> }).routes?.[0];
    if (!r) throw routeUnavailable();
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(r.duration ?? '');
    return {
      distanceMeters: Math.round(r.distanceMeters ?? 0), // omitted by the API when 0
      durationSeconds: seconds ? Math.round(Number(seconds[1])) : 0,
      provider: 'google',
    };
  }
}

/**
 * Remembers answers for a few minutes, keyed to ~11 m. A customer re-quoting the same cart
 * (changing a tip, adding an item) does not pay for another route lookup.
 */
export class CachedRouting implements RoutingProvider {
  private readonly cache = new Map<string, { at: number; value: RouteResult }>();

  constructor(
    private readonly inner: RoutingProvider,
    private readonly ttlMs = 10 * 60_000,
    private readonly maxEntries = 5000,
    private readonly now: () => number = Date.now,
  ) {}

  async route(from: LatLng, to: LatLng): Promise<RouteResult> {
    const k = [from.lat, from.lng, to.lat, to.lng].map((x) => x.toFixed(4)).join(',');
    const hit = this.cache.get(k);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value;
    const value = await this.inner.route(from, to);
    if (value.provider !== 'estimate') {
      // Only real answers are cached: a fallback estimate should be retried next time.
      if (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(k, { at: this.now(), value });
    }
    return value;
  }
}

export function routingFromEnv(env: { MAPS_PROVIDER: 'estimate' | 'google'; GOOGLE_MAPS_SERVER_KEY?: string | undefined }): RoutingProvider {
  if (env.MAPS_PROVIDER === 'google') return new CachedRouting(new GoogleRouting(env.GOOGLE_MAPS_SERVER_KEY!));
  return new EstimateRouting();
}
