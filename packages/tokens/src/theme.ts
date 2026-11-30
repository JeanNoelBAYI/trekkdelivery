import { contrast, isHex, parseHex, rgbToOklch, oklchToRgb, scaleFrom, toHex, type Scale, type ScaleStep } from './color';

export const WHITE = '#ffffff';
/** Near-black used for text on light colours (pure black looks harsh on screens). */
export const INK = '#111110';

/** WCAG 2.2 AA thresholds. */
export const AA_TEXT = 4.5;
export const AA_UI = 3;

export const DEFAULT_BRAND = '#0F7B5F'; // Trekk green
const NEUTRAL_SEED = '#78716C';
const STATUS_SEEDS = { success: '#16A34A', warning: '#D97706', danger: '#DC2626', info: '#2563EB' } as const;

export type Tone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info';

export interface ToneColors {
  /** Tinted background for badges, alerts. */
  subtle: string;
  onSubtle: string;
  border: string;
  /** Strong fill (filled badges, destructive buttons). */
  solid: string;
  onSolid: string;
}

export interface SemanticColors {
  bg: string;
  surface: string;
  surfaceRaised: string;
  surfaceSunken: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  /** Disabled text: exempt from contrast rules, never used for information. */
  textDisabled: string;
  primary: string;
  primaryHover: string;
  onPrimary: string;
  /** Border for primary buttons when the fill alone is too close to the page (e.g. a yellow brand). */
  primaryBorder: string;
  link: string;
  focusRing: string;
  overlay: string;
  tones: Record<Tone, ToneColors>;
}

export interface Theme {
  brandInput: string;
  /** True when the exact brand colour could be used for primary buttons in light mode. */
  brandUsedExactly: boolean;
  scales: { brand: Scale; neutral: Scale } & Record<Exclude<Tone, 'neutral' | 'brand'>, Scale>;
  light: SemanticColors;
  dark: SemanticColors;
}

export interface BrandInput {
  /** The operator's primary colour, hex. Invalid values fall back to the default brand. */
  primary?: string | null;
}

const firstPassing = (scale: Scale, steps: readonly ScaleStep[], ok: (c: string) => boolean, fallback: string) =>
  steps.map((s) => scale[s]).find(ok) ?? fallback;

const bestText = (bg: string) => (contrast(bg, WHITE) >= contrast(bg, INK) ? WHITE : INK);

function shift(hex: string, dl: number): string {
  const c = rgbToOklch(parseHex(hex));
  return toHex(oklchToRgb({ ...c, l: Math.min(0.99, Math.max(0.02, c.l + dl)) }));
}

/**
 * Hover moves away from the text colour (darker under white text, lighter under dark text), so the
 * label gets easier to read on hover, never harder. Falls back to the other direction if that clips.
 */
function hoverFor(fill: string, text: string): string {
  const away = text === WHITE ? -0.06 : 0.06;
  for (const dl of [away, away / 2, -away / 2]) {
    const h = shift(fill, dl);
    if (contrast(h, text) >= AA_TEXT && h !== fill) return h;
  }
  return fill;
}

function tone(scale: Scale, mode: 'light' | 'dark'): ToneColors {
  if (mode === 'light') {
    const solid = firstPassing(scale, [600, 700, 800], (c) => contrast(c, WHITE) >= AA_TEXT, scale[800]);
    return { subtle: scale[50], onSubtle: scale[800], border: scale[300], solid, onSolid: WHITE };
  }
  const solid = scale[400];
  return { subtle: scale[950], onSubtle: scale[200], border: scale[700], solid, onSolid: bestText(solid) };
}

/**
 * Builds light and dark themes from an operator's brand colour. Every text/background pair
 * meets WCAG AA (verified in tests for a range of awkward brand colours).
 */
export function buildTheme(brand: BrandInput = {}): Theme {
  const brandHex = brand.primary && isHex(brand.primary) ? toHex(parseHex(brand.primary)) : DEFAULT_BRAND;
  const scales = {
    brand: scaleFrom(brandHex),
    neutral: scaleFrom(NEUTRAL_SEED),
    success: scaleFrom(STATUS_SEEDS.success),
    warning: scaleFrom(STATUS_SEEDS.warning),
    danger: scaleFrom(STATUS_SEEDS.danger),
    info: scaleFrom(STATUS_SEEDS.info),
  };
  const n = scales.neutral;
  const b = scales.brand;

  // ── Light ──
  const lightSurface = WHITE;
  const lightBg = n[50];
  let primary: string;
  let onPrimary: string;
  let exact = true;
  if (contrast(brandHex, WHITE) >= AA_TEXT) [primary, onPrimary] = [brandHex, WHITE];
  else if (contrast(brandHex, INK) >= AA_TEXT) [primary, onPrimary] = [brandHex, INK];
  else {
    exact = false;
    primary = firstPassing(b, [600, 700, 800, 900, 950], (c) => contrast(c, WHITE) >= AA_TEXT, b[950]);
    onPrimary = WHITE;
  }
  const lightLink = firstPassing(b, [600, 700, 800, 900, 950],
    (c) => contrast(c, lightSurface) >= AA_TEXT && contrast(c, lightBg) >= AA_TEXT, INK);
  const light: SemanticColors = {
    bg: lightBg,
    surface: lightSurface,
    surfaceRaised: WHITE,
    surfaceSunken: n[100],
    border: n[200],
    borderStrong: firstPassing(n, [400, 500, 600], (c) => contrast(c, lightSurface) >= AA_UI && contrast(c, lightBg) >= AA_UI, n[700]),
    text: n[950],
    textMuted: firstPassing(n, [600, 700, 800], (c) => contrast(c, n[100]) >= AA_TEXT, n[800]),
    textDisabled: n[400],
    primary,
    primaryHover: hoverFor(primary, onPrimary),
    onPrimary,
    primaryBorder: contrast(primary, lightSurface) >= AA_UI ? primary : firstPassing(b, [600, 700, 800], (c) => contrast(c, lightSurface) >= AA_UI, n[600]),
    link: lightLink,
    focusRing: firstPassing(b, [500, 600, 700], (c) => contrast(c, lightSurface) >= AA_UI && contrast(c, lightBg) >= AA_UI, n[700]),
    overlay: 'rgba(17, 17, 16, 0.5)',
    tones: {
      neutral: { subtle: n[100], onSubtle: n[800], border: n[300], solid: n[700], onSolid: WHITE },
      brand: tone(b, 'light'),
      success: tone(scales.success, 'light'),
      warning: { ...tone(scales.warning, 'light'), onSubtle: scales.warning[900] },
      danger: tone(scales.danger, 'light'),
      info: tone(scales.info, 'light'),
    },
  };

  // ── Dark ──
  const darkBg = n[950];
  const darkSurface = shift(n[950], 0.04);
  const darkPrimary = contrast(brandHex, darkSurface) >= AA_UI && Math.max(contrast(brandHex, WHITE), contrast(brandHex, INK)) >= AA_TEXT
    ? brandHex
    : firstPassing(b, [400, 300, 500, 200], (c) => contrast(c, darkSurface) >= AA_UI && contrast(c, INK) >= AA_TEXT, b[300]);
  const dark: SemanticColors = {
    bg: darkBg,
    surface: darkSurface,
    surfaceRaised: shift(n[950], 0.08),
    surfaceSunken: shift(n[950], -0.03),
    border: n[800],
    borderStrong: firstPassing(n, [600, 500, 400], (c) => contrast(c, darkSurface) >= AA_UI, n[300]),
    text: n[50],
    textMuted: firstPassing(n, [300, 200], (c) => contrast(c, shift(n[950], 0.08)) >= AA_TEXT, n[100]),
    textDisabled: n[600],
    primary: darkPrimary,
    primaryHover: hoverFor(darkPrimary, bestText(darkPrimary)),
    onPrimary: bestText(darkPrimary),
    primaryBorder: darkPrimary,
    link: firstPassing(b, [300, 200, 100], (c) => contrast(c, darkSurface) >= AA_TEXT && contrast(c, darkBg) >= AA_TEXT, n[100]),
    focusRing: firstPassing(b, [400, 300, 200], (c) => contrast(c, darkSurface) >= AA_UI, n[300]),
    overlay: 'rgba(0, 0, 0, 0.6)',
    tones: {
      neutral: { subtle: n[900], onSubtle: n[200], border: n[700], solid: n[300], onSolid: INK },
      brand: tone(b, 'dark'),
      success: tone(scales.success, 'dark'),
      warning: tone(scales.warning, 'dark'),
      danger: tone(scales.danger, 'dark'),
      info: tone(scales.info, 'dark'),
    },
  };

  return { brandInput: brandHex, brandUsedExactly: exact, scales, light, dark };
}
