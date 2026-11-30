import { Inject, Injectable, Logger } from '@nestjs/common';
import { maskPhone, normalizePhone } from '@trekk/domain';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { ProblemError, Problems } from '../common/problem';
import { checkAll, OTP_RULES, RATE_LIMITER, type RateLimiter } from '../common/rate-limiter';
import { ENV, type Env } from '../config/env';
import { keyedHash, otpCode, safeEqual } from './crypto';

export type OtpPurpose = 'login' | 'verify_phone' | 'reset_password' | 'courier_signup';

export interface OtpChallenge {
  id: string;
  tenantId: string;
  phone: string;
  purpose: OtpPurpose;
  codeHash: string;
  attempts: number;
  createdAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
}

export interface OtpStore {
  /** Inserts the challenge and invalidates earlier open challenges for the same phone and purpose. */
  replaceOpen(ch: OtpChallenge): Promise<void>;
  findOpen(tenantId: string, phone: string, purpose: OtpPurpose, now: Date): Promise<OtpChallenge | null>;
  incrementAttempts(id: string): Promise<number>;
  /** Compare-and-set so a code can be used once even under concurrent verifies. */
  consume(id: string, at: Date): Promise<boolean>;
}

export interface SmsSender {
  send(tenantId: string, toE164: string, text: string): Promise<void>;
}

export const OTP_STORE = Symbol('OTP_STORE');
export const SMS_SENDER = Symbol('SMS_SENDER');

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;

export const otpErrors = {
  phoneInvalid: () => Problems.validation([{ path: 'phone', message: 'Enter a valid Nigerian mobile number' }]),
  invalid: () => new ProblemError(400, 'OTP_INVALID', 'That code is wrong or has expired'),
  locked: () => new ProblemError(400, 'OTP_LOCKED', 'Too many wrong codes. Request a new one'),
};

/** Development sink: prints codes to the API log. Refused by env validation in staging and production. */
export class ConsoleSmsSender implements SmsSender {
  private readonly logger = new Logger('SMS');
  /** @param outboxFile development only: also append each SMS as a JSON line (read by end-to-end tests). */
  constructor(private readonly outboxFile?: string) {}
  async send(tenantId: string, to: string, text: string): Promise<void> {
    this.logger.warn(`[dev SMS] tenant=${tenantId} to=${to}: ${text}`);
    if (this.outboxFile) await appendFile(this.outboxFile, `${JSON.stringify({ at: new Date().toISOString(), tenantId, to, text })}\n`);
  }
}

@Injectable()
export class OtpService {
  constructor(
    @Inject(OTP_STORE) private readonly store: OtpStore,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Sends a code. The response is identical whether or not the phone has an account,
   * so this endpoint cannot be used to enumerate customers.
   */
  async request(
    tenantId: string,
    rawPhone: string,
    purpose: OtpPurpose,
    ip: string,
    now = new Date(),
  ): Promise<{ phone: string; expiresAt: Date }> {
    const n = normalizePhone(rawPhone);
    if (!n.ok) throw otpErrors.phoneInvalid();
    const phone = n.e164;

    const refusal = await checkAll(this.limiter, [
      { rule: OTP_RULES.perPhoneShort, subject: `${tenantId}:${phone}` },
      { rule: OTP_RULES.perPhoneDay, subject: `${tenantId}:${phone}` },
      { rule: OTP_RULES.perIpHour, subject: ip },
    ], now);
    if (refusal) throw Problems.rateLimited(refusal.retryAfterSeconds);

    const code = otpCode();
    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS);
    await this.store.replaceOpen({
      id, tenantId, phone, purpose, attempts: 0, createdAt: now, expiresAt, consumedAt: null,
      codeHash: this.hash(tenantId, phone, purpose, code),
    });
    await this.sms.send(tenantId, phone, `Your verification code is ${code}. It expires in 5 minutes. Never share it.`);
    return { phone: maskPhone(phone), expiresAt };
  }

  /** Returns the normalised phone when the code is right. Each code works once. */
  async verify(tenantId: string, rawPhone: string, purpose: OtpPurpose, code: string, now = new Date()): Promise<string> {
    const n = normalizePhone(rawPhone);
    if (!n.ok) throw otpErrors.phoneInvalid();
    if (!/^\d{6}$/.test(code)) throw otpErrors.invalid();
    const ch = await this.store.findOpen(tenantId, n.e164, purpose, now);
    if (!ch) throw otpErrors.invalid();
    if (ch.attempts >= OTP_MAX_ATTEMPTS) throw otpErrors.locked();

    if (!safeEqual(ch.codeHash, this.hash(tenantId, n.e164, purpose, code))) {
      const attempts = await this.store.incrementAttempts(ch.id);
      throw attempts >= OTP_MAX_ATTEMPTS ? otpErrors.locked() : otpErrors.invalid();
    }
    if (!(await this.store.consume(ch.id, now))) throw otpErrors.invalid();
    return n.e164;
  }

  private hash(tenantId: string, phone: string, purpose: string, code: string): string {
    return keyedHash(this.env.HASH_PEPPER, 'otp', tenantId, phone, purpose, code);
  }
}
