import { ORDER_STATES, DELIVERY_STATES } from '@trekk/domain';
import { describe, expect, it } from 'vitest';
import {
  AA_TEXT, AA_UI, buildTheme, contrast, DEFAULT_BRAND, DELIVERY_STATUS_STYLE, isHex, ORDER_STATUS_STYLE, parseHex,
  rgbToOklch, scaleFrom, SCALE_STEPS, toCssVariables, toHex, TRACKING_STAGE_STYLE, type SemanticColors, type Tone,
} from '../src';

/** Brand colours operators really pick, including ones that are hard to make accessible. */
const BRANDS = {
  default: DEFAULT_BRAND,
  jumiaOrange: '#F68B1E',
  schoolBusYellow: '#FFD400',
  pastelPink: '#F8C8DC',
  pureBlue: '#0000FF',
  pureRed: '#FF0000',
  limeGreen: '#32CD32',
  nearBlack: '#0A0A0A',
  white: '#FFFFFF',
  midGrey: '#888888',
  worstCaseGrey: '#7A7A7A',
  cyan: '#00FFFF',
  purple: '#6B21A8',
};

const TONES: Tone[] = ['neutral', 'brand', 'success', 'warning', 'danger', 'info'];

/** Every pair the components actually render, with the WCAG threshold it must meet. */
function pairs(c: SemanticColors): Array<[string, string, string, number]> {
  const p: Array<[string, string, string, number]> = [
    ['text on bg', c.text, c.bg, AA_TEXT],
    ['text on surface', c.text, c.surface, AA_TEXT],
    ['text on raised', c.text, c.surfaceRaised, AA_TEXT],
    ['text on sunken', c.text, c.surfaceSunken, AA_TEXT],
    ['muted on bg', c.textMuted, c.bg, AA_TEXT],
    ['muted on surface', c.textMuted, c.surface, AA_TEXT],
    ['muted on raised', c.textMuted, c.surfaceRaised, AA_TEXT],
    ['muted on sunken', c.textMuted, c.surfaceSunken, AA_TEXT],
    ['onPrimary on primary', c.onPrimary, c.primary, AA_TEXT],
    ['onPrimary on primaryHover', c.onPrimary, c.primaryHover, AA_TEXT],
    ['link on surface', c.link, c.surface, AA_TEXT],
    ['link on bg', c.link, c.bg, AA_TEXT],
    ['primaryBorder vs surface', c.primaryBorder, c.surface, AA_UI],
    ['focus ring vs surface', c.focusRing, c.surface, AA_UI],
    ['strong border vs surface', c.borderStrong, c.surface, AA_UI],
  ];
  for (const t of TONES) {
    p.push([`${t}.onSubtle on subtle`, c.tones[t].onSubtle, c.tones[t].subtle, AA_TEXT]);
    p.push([`${t}.onSolid on solid`, c.tones[t].onSolid, c.tones[t].solid, AA_TEXT]);
  }
  return p;
}

describe('colour maths', () => {
  it('parses and formats hex', () => {
    expect(toHex(parseHex('#0F7B5F'))).toBe('#0f7b5f');
    expect(toHex(parseHex('fff'))).toBe('#ffffff');
    expect(isHex('#12345')).toBe(false);
    expect(() => parseHex('red')).toThrow();
  });
  it('computes WCAG contrast like the reference', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(contrast('#0000ff', '#ffffff')).toBeCloseTo(8.59, 2);
  });
  it('scales go from light to dark, keep the hue and stay valid hex', () => {
    for (const hex of Object.values(BRANDS)) {
      const s = scaleFrom(hex);
      const ls = SCALE_STEPS.map((k) => rgbToOklch(parseHex(s[k])).l);
      for (let i = 1; i < ls.length; i++) expect(ls[i]!, `${hex} step ${SCALE_STEPS[i]}`).toBeLessThan(ls[i - 1]!);
      for (const k of SCALE_STEPS) expect(isHex(s[k])).toBe(true);
    }
    const orange = scaleFrom('#F68B1E');
    expect(Math.abs(rgbToOklch(parseHex(orange[500])).h - rgbToOklch(parseHex('#F68B1E')).h)).toBeLessThan(8);
  });
});

describe.each(Object.entries(BRANDS))('theme for brand %s (%s)', (_name, hex) => {
  const theme = buildTheme({ primary: hex });
  it.each(['light', 'dark'] as const)('%s mode meets WCAG AA for every rendered pair', (mode) => {
    const failures = pairs(theme[mode])
      .map(([label, fg, bg, min]) => ({ label, ratio: contrast(fg, bg), min }))
      .filter((r) => r.ratio < r.min)
      .map((r) => `${r.label}: ${r.ratio.toFixed(2)} < ${r.min}`);
    expect(failures).toEqual([]);
  });
});

describe('brand fidelity', () => {
  it('uses the exact brand colour for buttons whenever it can carry readable text', () => {
    expect(buildTheme({ primary: '#0F7B5F' }).light.primary).toBe('#0f7b5f');
    const yellow = buildTheme({ primary: '#FFD400' });
    expect(yellow.light.primary).toBe('#ffd400'); // exact yellow with dark text
    expect(yellow.light.onPrimary).toBe('#111110');
    expect(yellow.light.primaryBorder).not.toBe('#ffd400'); // but outlined, since yellow on white is invisible
    expect(yellow.brandUsedExactly).toBe(true);
  });
  it('falls back to a darker shade of the same hue when the brand colour cannot carry text', () => {
    // Mid-luminance grey: too light for white text and too dark for near-black text.
    const grey = buildTheme({ primary: '#7A7A7A' });
    expect(grey.brandUsedExactly).toBe(false);
    expect(contrast(grey.light.primary, '#ffffff')).toBeGreaterThanOrEqual(AA_TEXT);
  });
  it('ignores invalid input instead of breaking the app', () => {
    expect(buildTheme({ primary: 'javascript:alert(1)' }).brandInput).toBe(DEFAULT_BRAND);
    expect(buildTheme({ primary: null }).brandInput).toBe(DEFAULT_BRAND);
  });
});

describe('CSS output', () => {
  const css = toCssVariables(buildTheme({ primary: '#F68B1E' }));
  it('has light, OS-dark and forced-dark blocks and honours reduced motion', () => {
    expect(css).toContain(':root {');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toMatch(/--color-on-primary: #[0-9a-f]{6};/);
    expect(css).toMatch(/--color-danger-subtle: #[0-9a-f]{6};/);
    expect(css).toMatch(/--brand-500: #[0-9a-f]{6};/);
  });
  it('contains only token declarations (safe to inline in <head>)', () => {
    expect(css).not.toMatch(/<|url\(|expression|javascript/i);
  });
});

describe('status styles', () => {
  it('cover every order and delivery status in the domain', () => {
    expect(Object.keys(ORDER_STATUS_STYLE).sort()).toEqual([...ORDER_STATES].sort());
    expect(Object.keys(DELIVERY_STATUS_STYLE).sort()).toEqual([...DELIVERY_STATES].sort());
    expect(Object.keys(TRACKING_STAGE_STYLE)).toHaveLength(14);
  });
});
