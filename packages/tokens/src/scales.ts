/**
 * Non-colour tokens. Numbers are px on web (rem conversion in CSS output) and density-independent
 * points on React Native, so the same values render at the same physical size.
 */

/** 4-point grid. */
export const space = { 0: 0, 0.5: 2, 1: 4, 1.5: 6, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48, 16: 64 } as const;

export const radius = { none: 0, sm: 6, md: 10, lg: 14, xl: 20, full: 9999 } as const;

/** Size / line height. Body text never below 16 on mobile inputs (prevents iOS zoom). */
export const fontSize = {
  xs: [12, 16], sm: [14, 20], base: [16, 24], lg: [18, 26], xl: [20, 28], '2xl': [24, 32], '3xl': [30, 36], '4xl': [36, 42],
} as const satisfies Record<string, readonly [number, number]>;

export const fontWeight = { regular: 400, medium: 500, semibold: 600, bold: 700 } as const;

/** System fonts first: no download on slow Lagos mobile data. Tenants may set a brand font later. */
export const fontFamily = {
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
} as const;

export const shadow = {
  sm: '0 1px 2px rgba(17, 17, 16, 0.06), 0 1px 1px rgba(17, 17, 16, 0.04)',
  md: '0 4px 12px rgba(17, 17, 16, 0.08), 0 1px 3px rgba(17, 17, 16, 0.06)',
  lg: '0 12px 32px rgba(17, 17, 16, 0.12), 0 2px 6px rgba(17, 17, 16, 0.06)',
} as const;

/** Restrained motion; both platforms honour the OS "reduce motion" setting by dropping to 0. */
export const motion = {
  duration: { fast: 120, base: 200, slow: 320 },
  easing: { standard: 'cubic-bezier(0.2, 0, 0, 1)', exit: 'cubic-bezier(0.3, 0, 1, 1)' },
} as const;

/** Minimum touch target (WCAG 2.5.8 asks 24; platform guidelines 44–48). Couriers use the app one-handed on bikes. */
export const touchTarget = { min: 44, comfortable: 48, courier: 56 } as const;

export const breakpoints = { sm: 640, md: 768, lg: 1024, xl: 1280, '2xl': 1536 } as const;
