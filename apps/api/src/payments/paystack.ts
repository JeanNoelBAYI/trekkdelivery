/**
 * Paystack gateway. Each tenant is merchant of record with its own Paystack account (decision Q2),
 * so every call takes that tenant's secret key. Amounts are in the currency subunit (kobo).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ProblemError } from '../common/problem';

export interface InitializeInput {
  secretKey: string;
  email: string;
  amountKobo: number;
  currency: string;
  reference: string;
  metadata: Record<string, string | number>;
}

export interface Initialized { authorizationUrl: string; accessCode: string; reference: string }

export interface Verified {
  /** Paystack transaction status: success, failed, abandoned, ongoing, pending, reversed… */
  status: string;
  amountKobo: number;
  currency: string;
  reference: string;
  channel: string | null;
  paidAt: string | null;
  id: string | null;
  gatewayResponse: string | null;
}

export interface RefundStarted { id: string; status: string }

export interface PaystackGateway {
  initialize(i: InitializeInput): Promise<Initialized>;
  verify(secretKey: string, reference: string): Promise<Verified>;
  refund(secretKey: string, reference: string, amountKobo: number): Promise<RefundStarted>;
}

export const PAYSTACK = Symbol('PAYSTACK');

export const paymentProviderDown = (detail?: string) =>
  new ProblemError(502, 'PAYMENT_PROVIDER_UNAVAILABLE', 'The payment provider did not answer', detail);

/** Webhook authenticity: HMAC-SHA512 of the raw body with the tenant's secret key. */
export function validPaystackSignature(secretKey: string, rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  const expected = createHmac('sha512', secretKey).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface Envelope<T> { status: boolean; message?: string; data?: T }

export class HttpPaystack implements PaystackGateway {
  constructor(
    private readonly fetchFn: FetchFn = fetch as unknown as FetchFn,
    private readonly base = 'https://api.paystack.co',
    private readonly timeoutMs = 10_000,
  ) {}

  private async call<T>(secretKey: string, method: string, path: string, body?: unknown): Promise<T> {
    let res: Awaited<ReturnType<FetchFn>>;
    try {
      res = await this.fetchFn(this.base + path, {
        method,
        headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw paymentProviderDown(e instanceof Error ? e.message : undefined);
    }
    const json = (await res.json().catch(() => ({}))) as Envelope<T>;
    if (!res.ok || !json.status || json.data === undefined) {
      // 4xx from Paystack (bad key, unknown reference) is still "could not take payment" for the customer.
      throw paymentProviderDown(`Paystack ${res.status}: ${json.message ?? 'no message'}`);
    }
    return json.data;
  }

  async initialize(i: InitializeInput): Promise<Initialized> {
    const d = await this.call<{ authorization_url: string; access_code: string; reference: string }>(
      i.secretKey, 'POST', '/transaction/initialize',
      { email: i.email, amount: i.amountKobo, currency: i.currency, reference: i.reference, metadata: i.metadata },
    );
    return { authorizationUrl: d.authorization_url, accessCode: d.access_code, reference: d.reference };
  }

  async verify(secretKey: string, reference: string): Promise<Verified> {
    const d = await this.call<{
      status: string; amount: number; currency: string; reference: string; channel?: string; paid_at?: string | null;
      id?: number; gateway_response?: string;
    }>(secretKey, 'GET', `/transaction/verify/${encodeURIComponent(reference)}`);
    return {
      status: d.status, amountKobo: d.amount, currency: d.currency, reference: d.reference, channel: d.channel ?? null,
      paidAt: d.paid_at ?? null, id: d.id === undefined ? null : String(d.id), gatewayResponse: d.gateway_response ?? null,
    };
  }

  async refund(secretKey: string, reference: string, amountKobo: number): Promise<RefundStarted> {
    const d = await this.call<{ id: number; status: string }>(secretKey, 'POST', '/refund', { transaction: reference, amount: amountKobo });
    return { id: String(d.id), status: d.status };
  }
}
