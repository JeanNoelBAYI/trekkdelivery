import { Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { ProblemError } from '../common/problem';
import { CircuitBreaker, providerStats } from '../common/provider-http';

export interface Email {
  to: string;
  subject: string;
  text: string;
  /** Shown as the sender name; the address is the platform's verified domain. */
  fromName?: string;
}

export interface Mailer {
  send(m: Email): Promise<{ id: string | null }>;
}

export const MAILER = Symbol('MAILER');

export const EmailProblems = {
  unavailable: (detail?: string) => new ProblemError(503, 'EMAIL_UNAVAILABLE', 'The email could not be sent. Try again shortly', detail),
};

/**
 * SMTP (docs/07 #11). Resend, Postmark and Amazon SES all accept SMTP, so one adapter covers them;
 * locally it is Mailpit (http://localhost:8025). Plain-text emails: they are links and receipts.
 */
export class SmtpMailer implements Mailer {
  private readonly log = new Logger('Email');
  private readonly transport: Transporter;
  private readonly breaker = new CircuitBreaker(5, 30_000);
  private readonly stats = { calls: 0, failures: 0, retries: 0, shortCircuited: 0, lastError: null as string | null, lastErrorAt: null as string | null, totalMs: 0 };

  constructor(url: string, private readonly fromAddress: string) {
    this.transport = createTransport({ url, connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10_000 });
    const breaker = this.breaker;
    providerStats.set('email', Object.assign(this.stats, { breaker: () => breaker.state }));
  }

  async send(m: Email): Promise<{ id: string | null }> {
    if (!this.breaker.allow()) {
      this.stats.shortCircuited += 1;
      throw EmailProblems.unavailable('circuit open');
    }
    const started = Date.now();
    this.stats.calls += 1;
    try {
      const info = await this.transport.sendMail({
        from: { name: m.fromName ?? 'Trekk Delivery', address: this.fromAddress },
        to: m.to, subject: m.subject, text: m.text,
      });
      this.breaker.success();
      return { id: typeof info.messageId === 'string' ? info.messageId : null };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.stats.failures += 1;
      this.stats.lastError = reason;
      this.stats.lastErrorAt = new Date().toISOString();
      this.breaker.failure();
      this.log.warn(`send failed: ${reason}`);
      throw EmailProblems.unavailable(reason);
    } finally {
      this.stats.totalMs += Date.now() - started;
    }
  }
}

/** Tests: keeps messages in memory. */
export class MemoryMailer implements Mailer {
  readonly sent: Email[] = [];
  async send(m: Email) { this.sent.push(m); return { id: `mem-${this.sent.length}` }; }
}
