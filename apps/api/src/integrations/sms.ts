import { Logger } from '@nestjs/common';
import { ProblemError } from '../common/problem';
import { ProviderHttp, ProviderUnavailable, withinBudget, type FetchLike } from '../common/provider-http';
import type { RateLimiter } from '../common/rate-limiter';
import type { SmsSender } from '../identity/otp.service';

export interface TermiiKeys {
  apiKey: string;
  /** Registered alphanumeric sender ID (up to 11 characters), approved by Termii. */
  senderId: string;
  /** Each Termii account has its own base URL (dashboard → API settings). */
  baseUrl?: string;
}

export const TERMII_DEFAULT_BASE = 'https://v3.api.termii.com';

export const SmsProblems = {
  unavailable: (detail?: string) => new ProblemError(503, 'SMS_UNAVAILABLE', 'We could not send the text message. Try again in a minute', detail),
  notConfigured: () => new ProblemError(503, 'SMS_NOT_CONFIGURED', 'Text messages are not set up for this service yet'),
  dailyLimit: () => new ProblemError(503, 'SMS_DAILY_LIMIT', 'This service has sent its text messages for today. Try again tomorrow'),
};

/**
 * Termii (docs/07 #4). OTPs go on the DND channel, which reaches Nigerian numbers on the Do-Not-Disturb
 * list. A tenant can use its own Termii account (its own sender ID); otherwise the platform account
 * sends. Never retried automatically: a lost answer must not text the customer twice.
 */
export class TermiiSmsSender implements SmsSender {
  private readonly log = new Logger('Termii');
  private readonly http: ProviderHttp;

  constructor(
    private readonly tenantKeys: (tenantId: string) => Promise<TermiiKeys | null>,
    private readonly platformKeys: TermiiKeys | null,
    private readonly limiter: RateLimiter,
    fetchFn?: FetchLike,
  ) {
    this.http = new ProviderHttp('termii', { ...(fetchFn ? { fetchFn } : {}), timeoutMs: 8000 });
  }

  async keysFor(tenantId: string): Promise<TermiiKeys | null> {
    return (await this.tenantKeys(tenantId)) ?? this.platformKeys;
  }

  async send(tenantId: string, toE164: string, text: string): Promise<void> {
    const keys = await this.keysFor(tenantId);
    if (!keys) throw SmsProblems.notConfigured();
    if (!(await withinBudget(this.limiter, tenantId, 'sms'))) throw SmsProblems.dailyLimit();
    await sendTermii(this.http, keys, toE164, text, this.log);
  }
}

/** One Termii send. Exported for the "send a test message" button, which uses keys not yet saved. */
export async function sendTermii(http: ProviderHttp, keys: TermiiKeys, toE164: string, text: string, log?: Logger): Promise<{ messageId: string | null }> {
  let res;
  try {
    res = await http.request(`${(keys.baseUrl ?? TERMII_DEFAULT_BASE).replace(/\/+$/, '')}/api/sms/send`, {
      method: 'POST',
      body: { api_key: keys.apiKey, to: toE164.replace(/^\+/, ''), from: keys.senderId, sms: text, type: 'plain', channel: 'dnd' },
    });
  } catch (e) {
    throw SmsProblems.unavailable(e instanceof ProviderUnavailable ? e.reason : undefined);
  }
  const body = (res.body ?? {}) as { code?: string; message?: string; message_id?: string };
  if (!res.ok || body.code !== 'ok') {
    // The API key is in the request body, never in this message.
    log?.warn(`refused: HTTP ${res.status} ${body.message ?? ''}`);
    throw SmsProblems.unavailable(`Termii: ${body.message ?? `HTTP ${res.status}`}`);
  }
  return { messageId: body.message_id ?? null };
}
