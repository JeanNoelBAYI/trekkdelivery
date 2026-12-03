/** Local mailbox (Mailpit, docker compose): the API sends real SMTP there; tests read the newest message to someone. */
const MAILPIT = 'http://localhost:8025/api/v1';

export async function latestMailTo(to: string, after = 0, timeoutMs = 15_000): Promise<{ subject: string; text: string }> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await fetch(`${MAILPIT}/search?query=${encodeURIComponent(`to:"${to}"`)}&limit=5`);
    if (r.ok) {
      const list = (await r.json()) as { messages?: Array<{ ID: string; Subject: string; Created: string }> };
      const m = (list.messages ?? []).find((x) => new Date(x.Created).getTime() >= after);
      if (m) {
        const full = (await (await fetch(`${MAILPIT}/message/${m.ID}`)).json()) as { Subject: string; Text: string };
        return { subject: full.Subject, text: full.Text };
      }
    }
    await new Promise((res) => setTimeout(res, 300));
  }
  throw new Error(`no email to ${to}`);
}

export const linkIn = (text: string) => /(https?:\/\/\S+token=[A-Za-z0-9_-]+)/.exec(text)![1]!;
