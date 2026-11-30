import { describe, expect, it } from 'vitest';
import { maskPhone, normalizePhone } from '../src/phone';

describe('normalizePhone (Nigeria default)', () => {
  it.each([
    '08031234567', '0803 123 4567', '+2348031234567', '+234 803 123 4567', '2348031234567',
    '8031234567', '002348031234567', '+234 0803 123 4567', '(0803) 123-4567',
  ])('%s → +2348031234567', (input) => {
    expect(normalizePhone(input)).toEqual({ ok: true, e164: '+2348031234567' });
  });

  it('accepts every current mobile range', () => {
    for (const p of ['0701', '0802', '0810', '0903', '0912']) expect(normalizePhone(`${p}1234567`).ok).toBe(true);
  });

  it.each([
    ['', 'empty'], ['   ', 'empty'], ['0803123456', 'invalid'], ['080312345678', 'invalid'],
    ['06031234567', 'invalid'], ['0803abc4567', 'invalid'], ['+14155550123', 'unsupported_country'],
  ])('%j is rejected (%s)', (input, reason) => {
    expect(normalizePhone(input)).toEqual({ ok: false, reason });
  });

  it('masks for logs', () => {
    expect(maskPhone('+2348031234567')).toBe('+234 803 *** 4567');
  });
});
