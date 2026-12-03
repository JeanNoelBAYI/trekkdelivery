import { ProviderHttp, ProviderUnavailable, type FetchLike } from '../common/provider-http';

export interface PushMessage { to: string; title: string; body: string; data: Record<string, string> }
export type PushTicket = { ok: true; id: string | null } | { ok: false; error: string; unregistered: boolean };

export interface PushSender {
  /** One ticket per message, in order. Throws ProviderUnavailable when the service cannot be reached. */
  send(messages: PushMessage[]): Promise<PushTicket[]>;
}

export const PUSH_SENDER = Symbol('PUSH_SENDER');

export const isExpoToken = (t: string) => /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,}\]$/.test(t);

/**
 * Expo push service (docs/07 #6/#7): one API for Android (FCM) and iOS (APNs), using each tenant app's
 * credentials uploaded to Expo. Up to 100 messages per request. Not retried: a duplicate push is worse
 * than a late one, and the notification log records failures.
 */
export class ExpoPushSender implements PushSender {
  private readonly http: ProviderHttp;

  constructor(private readonly accessToken?: string, fetchFn?: FetchLike) {
    this.http = new ProviderHttp('expo-push', { ...(fetchFn ? { fetchFn } : {}), timeoutMs: 10_000 });
  }

  async send(messages: PushMessage[]): Promise<PushTicket[]> {
    const out: PushTicket[] = [];
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      const res = await this.http.request('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Accept-Encoding': 'gzip, deflate', ...(this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}) },
        body: chunk.map((m) => ({ to: m.to, title: m.title, body: m.body, data: m.data, sound: 'default', priority: 'high', channelId: 'default' })),
      });
      const body = (res.body ?? {}) as { data?: Array<{ status: string; id?: string; message?: string; details?: { error?: string } }>; errors?: Array<{ message: string }> };
      if (!res.ok || !Array.isArray(body.data)) throw new ProviderUnavailable('expo-push', body.errors?.[0]?.message ?? `HTTP ${res.status}`);
      for (const t of body.data) {
        out.push(t.status === 'ok'
          ? { ok: true, id: t.id ?? null }
          : { ok: false, error: (t.details?.error ?? t.message ?? 'error').slice(0, 200), unregistered: t.details?.error === 'DeviceNotRegistered' });
      }
    }
    return out;
  }
}

/** Development and tests: remembers what would have been sent. */
export class MemoryPushSender implements PushSender {
  readonly sent: PushMessage[] = [];
  /** Tests: simulate the push service being unreachable. */
  down = false;
  async send(messages: PushMessage[]): Promise<PushTicket[]> {
    if (this.down) throw new ProviderUnavailable('expo-push', 'connect ECONNREFUSED');
    this.sent.push(...messages);
    return messages.map((m) => (m.to.includes('Unregistered') ? { ok: false as const, error: 'DeviceNotRegistered', unregistered: true } : { ok: true as const, id: `mem-${this.sent.length}` }));
  }
}
