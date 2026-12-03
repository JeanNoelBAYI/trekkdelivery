import { ProblemError } from '../common/problem';
import { ProviderHttp, ProviderUnavailable, type FetchLike } from '../common/provider-http';

export interface PlaceSuggestion { placeId: string; primary: string; secondary: string | null }
export interface PlaceDetail { placeId: string; formatted: string; location: { lat: number; lng: number } }

export interface PlacesProvider {
  readonly name: string;
  autocomplete(input: string, sessionToken: string, near?: { lat: number; lng: number }): Promise<PlaceSuggestion[]>;
  details(placeId: string, sessionToken: string): Promise<PlaceDetail>;
  /** Street address for a pin, or null when Google has none (common on new Lagos estates). */
  reverse(lat: number, lng: number): Promise<string | null>;
}

export const PLACES = Symbol('PLACES');

export const PlacesProblems = {
  unavailable: (detail?: string) => new ProblemError(503, 'PLACES_UNAVAILABLE', 'Address search is not available right now. Use your location or pick an area', detail),
  notFound: () => new ProblemError(404, 'PLACE_NOT_FOUND', 'That place could not be found'),
};

/**
 * Google Places API (New) + Geocoding (docs/07 #3), with the platform server key. Autocomplete and
 * details share the app's session token, so a whole search is billed as one session; details ask only
 * for id, address and location (Essentials SKU). Restricted to Nigeria, biased to where the user is.
 */
export class GooglePlaces implements PlacesProvider {
  readonly name = 'google';
  private readonly http: ProviderHttp;

  constructor(private readonly apiKey: string, fetchFn?: FetchLike) {
    this.http = new ProviderHttp('google-places', { ...(fetchFn ? { fetchFn } : {}), timeoutMs: 4000, retries: 1, backoffMs: 100 });
  }

  private async call(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown }) {
    try {
      return await this.http.request(url, { ...init, safeToRetry: true });
    } catch (e) {
      throw PlacesProblems.unavailable(e instanceof ProviderUnavailable ? e.reason : undefined);
    }
  }

  async autocomplete(input: string, sessionToken: string, near?: { lat: number; lng: number }): Promise<PlaceSuggestion[]> {
    const res = await this.call('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'X-Goog-Api-Key': this.apiKey },
      body: {
        input, sessionToken, includedRegionCodes: ['ng'], languageCode: 'en',
        ...(near ? { locationBias: { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 30_000 } } } : {}),
      },
    });
    if (!res.ok) throw PlacesProblems.unavailable(`Google ${res.status}`);
    const body = (res.body ?? {}) as { suggestions?: Array<{ placePrediction?: { placeId: string; text?: { text: string }; structuredFormat?: { mainText?: { text: string }; secondaryText?: { text: string } } } }> };
    return (body.suggestions ?? []).flatMap((s) => {
      const p = s.placePrediction;
      if (!p?.placeId) return [];
      return [{ placeId: p.placeId, primary: p.structuredFormat?.mainText?.text ?? p.text?.text ?? '', secondary: p.structuredFormat?.secondaryText?.text ?? null }];
    }).slice(0, 8);
  }

  async details(placeId: string, sessionToken: string): Promise<PlaceDetail> {
    const res = await this.call(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?sessionToken=${encodeURIComponent(sessionToken)}`, {
      headers: { 'X-Goog-Api-Key': this.apiKey, 'X-Goog-FieldMask': 'id,formattedAddress,location' },
    });
    if (res.status === 404 || res.status === 400) throw PlacesProblems.notFound();
    if (!res.ok) throw PlacesProblems.unavailable(`Google ${res.status}`);
    const b = (res.body ?? {}) as { id?: string; formattedAddress?: string; location?: { latitude: number; longitude: number } };
    if (!b.location) throw PlacesProblems.notFound();
    return { placeId: b.id ?? placeId, formatted: b.formattedAddress ?? '', location: { lat: b.location.latitude, lng: b.location.longitude } };
  }

  async reverse(lat: number, lng: number): Promise<string | null> {
    const res = await this.call(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${encodeURIComponent(this.apiKey)}`, {});
    const b = (res.body ?? {}) as { status?: string; results?: Array<{ formatted_address?: string }>; error_message?: string };
    if (b.status === 'ZERO_RESULTS') return null;
    if (!res.ok || b.status !== 'OK') throw PlacesProblems.unavailable(`Geocoding ${b.status ?? res.status}`);
    return b.results?.[0]?.formatted_address ?? null;
  }
}

/** A few real Lagos places, for development and tests without a Google key. Approximate coordinates. */
const DEV_PLACES: PlaceDetail[] = [
  { placeId: 'dev-admiralty-way', formatted: 'Admiralty Way, Lekki Phase 1, Lagos', location: { lat: 6.4445, lng: 3.47 } },
  { placeId: 'dev-adeola-odeku', formatted: 'Adeola Odeku Street, Victoria Island, Lagos', location: { lat: 6.4312, lng: 3.4209 } },
  { placeId: 'dev-awolowo-road', formatted: 'Awolowo Road, Ikoyi, Lagos', location: { lat: 6.4474, lng: 3.4345 } },
  { placeId: 'dev-adeola-hopewell', formatted: 'Adeola Hopewell Street, Victoria Island, Lagos', location: { lat: 6.4298, lng: 3.4219 } },
  { placeId: 'dev-allen-avenue', formatted: 'Allen Avenue, Ikeja, Lagos', location: { lat: 6.6018, lng: 3.3515 } },
];

export class DevPlaces implements PlacesProvider {
  readonly name = 'development';
  async autocomplete(input: string): Promise<PlaceSuggestion[]> {
    const q = input.trim().toLowerCase();
    return DEV_PLACES.filter((p) => p.formatted.toLowerCase().includes(q)).map((p) => {
      const [primary, ...rest] = p.formatted.split(', ');
      return { placeId: p.placeId, primary: primary!, secondary: rest.join(', ') || null };
    });
  }
  async details(placeId: string): Promise<PlaceDetail> {
    const p = DEV_PLACES.find((x) => x.placeId === placeId);
    if (!p) throw PlacesProblems.notFound();
    return p;
  }
  async reverse(lat: number, lng: number): Promise<string | null> {
    const near = DEV_PLACES.find((p) => Math.abs(p.location.lat - lat) < 0.005 && Math.abs(p.location.lng - lng) < 0.005);
    return near?.formatted ?? null;
  }
}

export function placesFromEnv(env: { GOOGLE_MAPS_SERVER_KEY?: string | undefined; MAPS_PROVIDER: string }): PlacesProvider {
  return env.MAPS_PROVIDER === 'google' && env.GOOGLE_MAPS_SERVER_KEY ? new GooglePlaces(env.GOOGLE_MAPS_SERVER_KEY) : new DevPlaces();
}
