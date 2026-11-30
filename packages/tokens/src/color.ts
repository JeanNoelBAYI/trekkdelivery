/**
 * Colour maths: sRGB ↔ OKLCH (perceptual, so generated scales look even across hues)
 * and WCAG 2.x contrast. No dependencies; runs in Node, browsers and React Native.
 */

export type Rgb = { r: number; g: number; b: number }; // 0..1, gamma-encoded sRGB
export type Oklch = { l: number; c: number; h: number };

const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isHex(s: string): boolean {
  return HEX.test(s.trim());
}

export function parseHex(s: string): Rgb {
  const m = HEX.exec(s.trim());
  if (!m) throw new Error(`Invalid hex colour "${s}"`);
  let h = m[1]!;
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = Number.parseInt(h, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

export function toHex({ r, g, b }: Rgb): string {
  const c = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const fromLinear = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

export function rgbToOklch(rgb: Rgb): Oklch {
  const r = toLinear(rgb.r), g = toLinear(rgb.g), b = toLinear(rgb.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  const H = C < 1e-6 ? 0 : ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return { l: L, c: C, h: H };
}

function oklchToLinear({ l, c, h }: Oklch): [number, number, number] {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
}

const inGamut = (lin: number[]) => lin.every((v) => v >= -1e-4 && v <= 1 + 1e-4);

/** OKLCH → sRGB, reducing chroma (keeping lightness and hue) until the colour is displayable. */
export function oklchToRgb(c: Oklch): Rgb {
  let lo = 0, hi = c.c;
  let lin = oklchToLinear(c);
  if (!inGamut(lin)) {
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklchToLinear({ ...c, c: mid }))) lo = mid; else hi = mid;
    }
    lin = oklchToLinear({ ...c, c: lo });
  }
  return { r: fromLinear(lin[0]!), g: fromLinear(lin[1]!), b: fromLinear(lin[2]!) };
}

export function luminance(hex: string): number {
  const { r, g, b } = parseHex(hex);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG 2.x contrast ratio, 1..21. AA: 4.5 for body text, 3 for large text and UI parts. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

export const SCALE_STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const;
export type ScaleStep = (typeof SCALE_STEPS)[number];
export type Scale = Record<ScaleStep, string>;

const SCALE_L: Record<ScaleStep, number> = {
  50: 0.975, 100: 0.945, 200: 0.89, 300: 0.81, 400: 0.71, 500: 0.62, 600: 0.54, 700: 0.465, 800: 0.39, 900: 0.32, 950: 0.24,
};

/**
 * An 11-step scale with the input colour's hue. Chroma tapers toward the light and dark
 * ends so tints stay clean and shades do not turn muddy.
 */
export function scaleFrom(hex: string): Scale {
  const base = rgbToOklch(parseHex(hex));
  const out = {} as Scale;
  for (const step of SCALE_STEPS) {
    const l = SCALE_L[step];
    const taper = 1 - Math.min(1, Math.abs(l - 0.58) / 0.5) ** 2 * 0.75;
    out[step] = toHex(oklchToRgb({ l, c: base.c * taper, h: base.h }));
  }
  return out;
}
