import { Inject, Injectable, Optional } from '@nestjs/common';
import { maskPhone, normalizePhone } from '@trekk/domain';
import { auditRecord, AUDIT_WRITER, type AuditWriter } from '../audit/audit';
import { ProblemError, Problems } from '../common/problem';
import { ProviderHttp, ProviderUnavailable, type FetchLike } from '../common/provider-http';
import { RATE_LIMITER, type RateLimiter } from '../common/rate-limiter';
import { RequestContextStore } from '../common/request-context';
import { ENV, type Env } from '../config/env';
import { SMS_SENDER, type SmsSender } from '../identity/otp.service';
import { TenantSecrets } from '../payments/tenant-secrets';
import type { DojahKeys } from './kyc';
import { TERMII_DEFAULT_BASE, type TermiiKeys } from './sms';

/** Tests and the fleet simulator pass a fake; production uses global fetch. */
export const PROVIDER_FETCH = Symbol('PROVIDER_FETCH');

export const IntegrationProblems = {
  rejected: (provider: string, detail: string) =>
    new ProblemError(422, 'INTEGRATION_REJECTED', `${provider} did not accept these credentials`, detail),
  unreachable: (provider: string, detail?: string) =>
    new ProblemError(502, 'INTEGRATION_UNREACHABLE', `${provider} could not be reached to check the credentials. Try again`, detail),
};

type Account = 'tenant' | 'platform' | 'none' | 'development';

export function termiiFromEnv(env: Env): TermiiKeys | null {
  return env.TERMII_API_KEY && env.TERMII_SENDER_ID
    ? { apiKey: env.TERMII_API_KEY, senderId: env.TERMII_SENDER_ID, ...(env.TERMII_BASE_URL ? { baseUrl: env.TERMII_BASE_URL } : {}) }
    : null;
}
export function dojahFromEnv(env: Env): DojahKeys | null {
  return env.DOJAH_APP_ID && env.DOJAH_SECRET_KEY ? { appId: env.DOJAH_APP_ID, secretKey: env.DOJAH_SECRET_KEY, sandbox: env.DOJAH_SANDBOX } : null;
}

/**
 * Tenant-owned provider accounts (docs/07: Termii and Dojah are the tenant's). Credentials are checked
 * against the provider before they are saved, sealed like the Paystack keys, never returned, never
 * audited. Without its own account a tenant uses the platform's.
 */
@Injectable()
export class IntegrationsService {
  private readonly termiiCheck: ProviderHttp;
  private readonly dojahCheck: ProviderHttp;

  constructor(
    private readonly secrets: TenantSecrets,
    @Inject(ENV) private readonly env: Env,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    @Inject(AUDIT_WRITER) private readonly audit: AuditWriter,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Optional() @Inject(PROVIDER_FETCH) fetchFn?: FetchLike,
  ) {
    const f = fetchFn ? { fetchFn } : {};
    this.termiiCheck = new ProviderHttp('termii-check', { ...f, timeoutMs: 8000, retries: 1 });
    this.dojahCheck = new ProviderHttp('dojah-check', { ...f, timeoutMs: 10_000, retries: 1 });
  }

  async status() {
    const [termii, dojah, paystack, termiiKeys, paystackKeys] = await Promise.all([
      this.secrets.metadata('termii'), this.secrets.metadata('dojah'), this.secrets.metadata('paystack'),
      this.secrets.get<TermiiKeys>('termii'), this.secrets.get<{ secretKey: string }>('paystack'),
    ]);
    const platformTermii = termiiFromEnv(this.env);
    const smsAccount: Account = this.env.SMS_PROVIDER === 'console' ? 'development' : termii ? 'tenant' : platformTermii ? 'platform' : 'none';
    const kycAccount: Account = this.env.KYC_PROVIDER === 'sandbox' ? 'development' : dojah ? 'tenant' : dojahFromEnv(this.env) ? 'platform' : 'none';
    const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
    return {
      sms: {
        provider: this.env.SMS_PROVIDER, account: smsAccount,
        senderId: smsAccount === 'tenant' ? termiiKeys?.senderId ?? null : smsAccount === 'platform' ? platformTermii!.senderId : null,
        updatedAt: iso(termii?.updatedAt), lastVerifiedAt: iso(termii?.lastVerifiedAt),
      },
      identity: { provider: this.env.KYC_PROVIDER, account: kycAccount, updatedAt: iso(dojah?.updatedAt), lastVerifiedAt: iso(dojah?.lastVerifiedAt) },
      paystack: {
        configured: !!paystackKeys, mode: paystackKeys ? (paystackKeys.secretKey.startsWith('sk_live_') ? 'live' as const : 'test' as const) : null,
        updatedAt: iso(paystack?.updatedAt), lastVerifiedAt: iso(paystack?.lastVerifiedAt),
      },
      maps: { provider: this.env.MAPS_PROVIDER, places: !!this.env.GOOGLE_MAPS_SERVER_KEY },
    };
  }

  async putTermii(b: { apiKey: string; senderId: string; baseUrl?: string | undefined }) {
    const keys: TermiiKeys = { apiKey: b.apiKey, senderId: b.senderId, ...(b.baseUrl ? { baseUrl: b.baseUrl.replace(/\/+$/, '') } : {}) };
    let res;
    try {
      res = await this.termiiCheck.request(`${keys.baseUrl ?? TERMII_DEFAULT_BASE}/api/get-balance?api_key=${encodeURIComponent(keys.apiKey)}`, { safeToRetry: true });
    } catch (e) {
      throw IntegrationProblems.unreachable('Termii', e instanceof ProviderUnavailable ? e.reason : undefined);
    }
    const body = (res.body ?? {}) as { balance?: number; message?: string };
    if (!res.ok || typeof body.balance !== 'number') throw IntegrationProblems.rejected('Termii', body.message ?? `HTTP ${res.status}`);
    await this.secrets.put('termii', keys);
    await this.secrets.markVerified('termii');
    await this.audit.write(auditRecord({ action: 'integration.termii.updated', entityType: 'integration', entityId: 'termii', after: { senderId: keys.senderId, baseUrl: keys.baseUrl ?? TERMII_DEFAULT_BASE } }));
    return this.status();
  }

  async putDojah(b: { appId: string; secretKey: string; sandbox: boolean }) {
    let res;
    try {
      res = await this.dojahCheck.request(`${b.sandbox ? 'https://sandbox.dojah.io' : 'https://api.dojah.io'}/api/v1/balance`, {
        headers: { AppId: b.appId, Authorization: b.secretKey }, safeToRetry: true,
      });
    } catch (e) {
      throw IntegrationProblems.unreachable('Dojah', e instanceof ProviderUnavailable ? e.reason : undefined);
    }
    const body = (res.body ?? {}) as { entity?: unknown; error?: string };
    if (!res.ok || !body.entity) throw IntegrationProblems.rejected('Dojah', body.error ?? `HTTP ${res.status}`);
    await this.secrets.put('dojah', { appId: b.appId, secretKey: b.secretKey, sandbox: b.sandbox } satisfies DojahKeys);
    await this.secrets.markVerified('dojah');
    await this.audit.write(auditRecord({ action: 'integration.dojah.updated', entityType: 'integration', entityId: 'dojah', after: { appId: b.appId, sandbox: b.sandbox } }));
    return this.status();
  }

  /** Back to the platform account. */
  async remove(provider: 'termii' | 'dojah') {
    if (!(await this.secrets.remove(provider))) throw Problems.notFound('Integration');
    await this.audit.write(auditRecord({ action: `integration.${provider}.removed`, entityType: 'integration', entityId: provider }));
    return this.status();
  }

  /** Sends one real message through whichever account this tenant uses. */
  async testSms(rawPhone: string) {
    const tenant = RequestContextStore.requireTenant();
    const n = normalizePhone(rawPhone);
    if (!n.ok) throw Problems.validation([{ path: 'phone', message: 'Enter a valid Nigerian mobile number' }]);
    const d = await this.limiter.hit(`sms-test:${tenant.id}`, 5, 3600);
    if (!d.allowed) throw Problems.rateLimited(d.retryAfterSeconds);
    await this.sms.send(tenant.id, n.e164, 'This is a test message. Your text messages are set up.');
    await this.audit.write(auditRecord({ action: 'integration.sms.tested', entityType: 'integration', entityId: 'sms', after: { to: maskPhone(n.e164) } }));
    return { sent: true, to: maskPhone(n.e164) };
  }
}
