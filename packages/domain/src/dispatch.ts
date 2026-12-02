/**
 * Dispatch scoring (docs/02 §6). Pure: the API gathers candidates, this ranks them.
 * Lower score is better. Nearest is only one input: being on time for the food, idle-time
 * fairness and reliability also count, so work spreads across the fleet.
 */

export interface LatLng { readonly lat: number; readonly lng: number }

/** Great-circle distance in metres. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Lagos road factor and motorbike speed for a quick ETA without a routing call per candidate. */
export const ROAD_FACTOR = 1.4;
export const COURIER_SPEED_KMH = 22;

export function etaSeconds(from: LatLng, to: LatLng, speedKmh = COURIER_SPEED_KMH): number {
  return Math.round((haversineMeters(from, to) * ROAD_FACTOR) / ((speedKmh * 1000) / 3600));
}

export interface DispatchWeights {
  /** Per minute the courier would arrive early (waiting at the store) or late (food waiting). */
  readonly lateness: number;
  readonly earlyWait: number;
  /** Per active job already held. */
  readonly load: number;
  /** Per point of acceptance rate missing (0..1 → 0..100). */
  readonly reliability: number;
  /** Bonus per idle minute (capped). */
  readonly idle: number;
}

export const DEFAULT_WEIGHTS: DispatchWeights = { lateness: 3, earlyWait: 1, load: 10, reliability: 0.2, idle: 0.5 };
const IDLE_CAP_MIN = 30;

export interface Candidate {
  readonly courierId: string;
  readonly position: LatLng;
  readonly activeJobs: number;
  /** Accepted / offered over the last 7 days; 1 when no history. */
  readonly acceptanceRate: number;
  readonly idleMinutes: number;
}

export interface ScoredCandidate extends Candidate {
  readonly score: number;
  readonly etaToPickupS: number;
  readonly distanceM: number;
}

/**
 * Ranks candidates for one pickup. `secondsUntilReady` is how long until the order should be ready
 * (0 if it already is). Ties break on courier id so the result is deterministic.
 */
export function rankCandidates(
  pickup: LatLng, secondsUntilReady: number, candidates: readonly Candidate[], w: DispatchWeights = DEFAULT_WEIGHTS,
): ScoredCandidate[] {
  return candidates
    .map((c) => {
      const eta = etaSeconds(c.position, pickup);
      const gapMin = (eta - Math.max(0, secondsUntilReady)) / 60;
      const timing = gapMin > 0 ? w.lateness * gapMin : w.earlyWait * -gapMin;
      const score = timing
        + w.load * c.activeJobs
        + w.reliability * (1 - Math.min(1, Math.max(0, c.acceptanceRate))) * 100
        - w.idle * Math.min(IDLE_CAP_MIN, Math.max(0, c.idleMinutes));
      return { ...c, score: Math.round(score * 100) / 100, etaToPickupS: eta, distanceM: Math.round(haversineMeters(c.position, pickup)) };
    })
    .sort((a, b) => a.score - b.score || a.courierId.localeCompare(b.courierId));
}

/** Search radius grows after unanswered offers, so a quiet area still finds someone. */
export function searchRadiusMeters(failedOffers: number, base = 5000, step = 2500, max = 12_000): number {
  return Math.min(max, base + Math.floor(Math.max(0, failedOffers) / 3) * step);
}

/** A courier may take a cash order only if the cash they would then hold stays within their float cap. */
export function withinCashFloat(cashHeld: number, orderTotal: number, floatCap: number): boolean {
  return cashHeld + orderTotal <= floatCap;
}

/** 4-digit codes (pickup at the store, hand-over to the customer). Not secrets: they prove presence. */
export function handoverCode(random: () => number = Math.random): string {
  return String(Math.floor(random() * 10_000)).padStart(4, '0');
}
