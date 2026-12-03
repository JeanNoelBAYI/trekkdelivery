import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ProviderHttp, type FetchLike } from '../common/provider-http';

/** Is this password in known breach corpora (ASVS 2.1.7)? 'unknown' when the check could not run. */
export interface BreachedPasswords {
  check(password: string): Promise<'breached' | 'ok' | 'unknown'>;
}

export const BREACHED_PASSWORDS = Symbol('BREACHED_PASSWORDS');

/**
 * Have I Been Pwned "range" API with k-anonymity: only the first 5 hex characters of the password's SHA-1 leave
 * the server; the match is done locally. Padding hides the real answer size. Fails open (logged) so an outage of
 * the service never stops anyone from setting a password; the local rules still apply.
 */
export class PwnedPasswords implements BreachedPasswords {
  private readonly log = new Logger('PwnedPasswords');
  private readonly http: ProviderHttp;

  constructor(fetchFn?: FetchLike) {
    this.http = new ProviderHttp('pwned-passwords', { ...(fetchFn ? { fetchFn } : {}), timeoutMs: 3000, retries: 1, backoffMs: 100 });
  }

  async check(password: string): Promise<'breached' | 'ok' | 'unknown'> {
    const sha1 = createHash('sha1').update(password).digest('hex').toUpperCase();
    try {
      const res = await this.http.request(`https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`, {
        headers: { 'Add-Padding': 'true', Accept: 'text/plain' }, safeToRetry: true,
      });
      if (!res.ok) { this.log.warn(`HTTP ${res.status}: check skipped`); return 'unknown'; }
      const suffix = sha1.slice(5);
      for (const line of res.text.split('\n')) {
        const [s, count] = line.trim().split(':');
        if (s === suffix && Number(count) > 0) return 'breached';
      }
      return 'ok';
    } catch (e) {
      this.log.warn(`check skipped: ${(e as Error).message}`);
      return 'unknown';
    }
  }
}

/** Tests and offline development. */
export class NoBreachCheck implements BreachedPasswords {
  constructor(private readonly breached: ReadonlySet<string> = new Set()) {}
  async check(password: string) { return this.breached.has(password) ? 'breached' as const : 'ok' as const; }
}

export const breachedMessage = 'appears in known data breaches. Choose another one';
