import { buildTheme, type BrandInput, type SemanticColors, type Theme } from '@trekk/tokens';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useColorScheme } from 'react-native';

export interface NativeTheme {
  scheme: 'light' | 'dark';
  colors: SemanticColors;
  theme: Theme;
}

const Ctx = createContext<NativeTheme | null>(null);

/** Builds the tenant theme once and follows the OS light/dark setting. */
export function ThemeProvider({ brand, children }: { brand: BrandInput; children: ReactNode }) {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  const theme = useMemo(() => buildTheme(brand), [brand.primary]); // eslint-disable-line react-hooks/exhaustive-deps
  const value = useMemo<NativeTheme>(() => ({ scheme, colors: theme[scheme], theme }), [scheme, theme]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useTheme(): NativeTheme {
  const t = useContext(Ctx);
  if (!t) throw new Error('useTheme outside ThemeProvider');
  return t;
}
