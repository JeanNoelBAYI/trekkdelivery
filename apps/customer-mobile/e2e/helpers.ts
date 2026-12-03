import { expect, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { SMS_OUTBOX } from '../playwright.config';

export const freshPhone = () => `0810${String((Date.now() + Math.floor(Math.random() * 1000)) % 10_000_000).padStart(7, '0')}`;

export async function latestCodeFor(phone: string): Promise<string> {
  const e164 = `+234${phone.slice(1)}`;
  for (let i = 0; i < 50; i++) {
    if (existsSync(SMS_OUTBOX)) {
      const msg = readFileSync(SMS_OUTBOX, 'utf8').trim().split('\n').flatMap((l) => { try { return [JSON.parse(l) as { to: string; text: string }]; } catch { return []; } })
        .reverse().find((m) => m.to === e164);
      if (msg) return /(\d{6})/.exec(msg.text)![1]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no SMS for ${e164}`);
}

export async function signIn(page: Page, phone = freshPhone()) {
  await page.goto('/');
  await page.getByLabel('Phone number').fill(phone);
  await page.getByRole('button', { name: 'Send code' }).click();
  await expect(page.getByText('Enter your code')).toBeVisible();
  await page.getByLabel('6-digit code').fill(await latestCodeFor(phone));
  await page.getByRole('button', { name: 'Continue' }).click();
  return phone;
}
