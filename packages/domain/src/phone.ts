/**
 * Phone normalisation to E.164. Shared by the API (OTP, uniqueness) and apps (input masks),
 * so "0803 123 4567", "+234 803 123 4567" and "2348031234567" are all the same account.
 */

export interface CountryPhoneRule {
  readonly callingCode: string;
  /** National significant number, without the trunk prefix. */
  readonly nsn: RegExp;
  readonly trunkPrefix?: string;
}

export const PHONE_RULES: Readonly<Record<string, CountryPhoneRule>> = {
  // Nigeria mobile: 70x, 80x, 81x, 90x, 91x + 7 digits (all current MNO ranges).
  NG: { callingCode: '234', nsn: /^[789][01]\d{8}$/, trunkPrefix: '0' },
};

export type PhoneResult = { ok: true; e164: string } | { ok: false; reason: 'empty' | 'invalid' | 'unsupported_country' };

export function normalizePhone(input: string, defaultCountry = 'NG'): PhoneResult {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: 'empty' };
  if (/[^\d\s()+.-]/.test(raw)) return { ok: false, reason: 'invalid' };
  const hasPlus = raw.startsWith('+') || raw.startsWith('00');
  let digits = raw.replace(/\D/g, '');
  if (raw.startsWith('00')) digits = digits.slice(2);

  const rules = Object.values(PHONE_RULES);
  if (hasPlus) {
    const rule = rules.find((r) => digits.startsWith(r.callingCode));
    if (!rule) return { ok: false, reason: 'unsupported_country' };
    return finish(rule, digits.slice(rule.callingCode.length));
  }

  const rule = PHONE_RULES[defaultCountry];
  if (!rule) return { ok: false, reason: 'unsupported_country' };
  if (digits.startsWith(rule.callingCode) && rule.nsn.test(digits.slice(rule.callingCode.length))) {
    return finish(rule, digits.slice(rule.callingCode.length));
  }
  return finish(rule, digits);
}

function finish(rule: CountryPhoneRule, national: string): PhoneResult {
  let nsn = national;
  // Tolerate "+234 0803..." which people type often.
  if (rule.trunkPrefix && nsn.startsWith(rule.trunkPrefix)) nsn = nsn.slice(rule.trunkPrefix.length);
  if (!rule.nsn.test(nsn)) return { ok: false, reason: 'invalid' };
  return { ok: true, e164: `+${rule.callingCode}${nsn}` };
}

/** "+2348031234567" → "+234 803 *** 4567" for logs and support screens. */
export function maskPhone(e164: string): string {
  if (e164.length < 8) return '***';
  return `${e164.slice(0, 4)} ${e164.slice(4, 7)} *** ${e164.slice(-4)}`;
}
