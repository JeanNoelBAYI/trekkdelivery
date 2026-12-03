import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ProblemError } from '../common/problem';
import { ProviderHttp, ProviderUnavailable, withinBudget, type FetchLike } from '../common/provider-http';
import type { RateLimiter } from '../common/rate-limiter';

export interface KycResult {
  status: 'verified' | 'failed';
  reference: string;
  /** Why it failed, for ops (never the identity record itself). */
  reason: 'not_found' | 'name_mismatch' | 'sandbox_fail' | null;
  provider: string;
}

export interface IdentityCheck {
  /** Checks a NIN and that the name on record matches the applicant. Stores nothing from the record. */
  verifyNin(tenantId: string, nin: string, fullName: string): Promise<KycResult>;
}

export const IDENTITY_CHECK = Symbol('IDENTITY_CHECK');

export const KycProblems = {
  unavailable: (detail?: string) => new ProblemError(503, 'KYC_UNAVAILABLE', 'The identity check service is not available. Try again shortly', detail),
  notConfigured: () => new ProblemError(503, 'KYC_NOT_CONFIGURED', 'Identity checks are not set up for this service yet'),
  dailyLimit: () => new ProblemError(503, 'KYC_DAILY_LIMIT', 'Too many identity checks today. Try again tomorrow'),
};

export const SANDBOX_FAIL_NIN = '00000000000';

/** Development stand-in: accepts any NIN except 00000000000. Refused at boot in staging and production. */
export class SandboxIdentityCheck implements IdentityCheck {
  async verifyNin(_t: string, nin: string): Promise<KycResult> {
    const fail = nin === SANDBOX_FAIL_NIN;
    return { status: fail ? 'failed' : 'verified', reason: fail ? 'sandbox_fail' : null, reference: `sandbox-${randomUUID().slice(0, 8)}`, provider: 'sandbox' };
  }
}

export interface DojahKeys {
  appId: string;
  secretKey: string;
  /** Sandbox keys only work against the sandbox host. */
  sandbox?: boolean;
}

/** Lowercase letters only, accents removed: "Adébáyọ̀  O." → ["adebayo", "o"]. */
export function nameTokens(name: string): string[] {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z]+/).filter((t) => t.length > 1);
}

/** The first and last name on record must both appear in the name the applicant typed (any order, middle names optional). */
export function namesMatch(record: { first?: string | null; last?: string | null }, typed: string): boolean {
  const given = new Set(nameTokens(typed));
  const first = nameTokens(record.first ?? '');
  const last = nameTokens(record.last ?? '');
  if (!first.length || !last.length) return false;
  return first.every((t) => given.has(t)) && last.every((t) => given.has(t));
}

/**
 * Dojah NIN lookup (docs/07 #10). Only the outcome is kept: the record (date of birth, photo, address)
 * is read for the name comparison and dropped. A tenant can use its own Dojah app; otherwise the
 * platform's. Lookups are reads, so a failed call is retried.
 */
export class DojahIdentityCheck implements IdentityCheck {
  private readonly log = new Logger('Dojah');
  private readonly http: ProviderHttp;

  constructor(
    private readonly tenantKeys: (tenantId: string) => Promise<DojahKeys | null>,
    private readonly platformKeys: DojahKeys | null,
    private readonly limiter: RateLimiter,
    fetchFn?: FetchLike,
  ) {
    this.http = new ProviderHttp('dojah', { ...(fetchFn ? { fetchFn } : {}), timeoutMs: 15_000, retries: 1 });
  }

  async verifyNin(tenantId: string, nin: string, fullName: string): Promise<KycResult> {
    const keys = (await this.tenantKeys(tenantId)) ?? this.platformKeys;
    if (!keys) throw KycProblems.notConfigured();
    if (!(await withinBudget(this.limiter, tenantId, 'kyc'))) throw KycProblems.dailyLimit();
    const base = keys.sandbox ? 'https://sandbox.dojah.io' : 'https://api.dojah.io';
    let res;
    try {
      res = await this.http.request(`${base}/api/v1/kyc/nin?nin=${encodeURIComponent(nin)}`, {
        headers: { AppId: keys.appId, Authorization: keys.secretKey },
        safeToRetry: true,
      });
    } catch (e) {
      throw KycProblems.unavailable(e instanceof ProviderUnavailable ? e.reason : undefined);
    }
    const reference = `dojah-${randomUUID()}`;
    const body = (res.body ?? {}) as { entity?: { first_name?: string; last_name?: string }; error?: string };
    if (res.status === 400 || res.status === 404) return { status: 'failed', reason: 'not_found', reference, provider: 'dojah' };
    if (!res.ok || !body.entity) {
      this.log.warn(`unexpected answer: HTTP ${res.status} ${body.error ?? ''}`);
      throw KycProblems.unavailable(`Dojah: ${body.error ?? `HTTP ${res.status}`}`);
    }
    const ok = namesMatch({ first: body.entity.first_name ?? null, last: body.entity.last_name ?? null }, fullName);
    return { status: ok ? 'verified' : 'failed', reason: ok ? null : 'name_mismatch', reference, provider: 'dojah' };
  }
}
