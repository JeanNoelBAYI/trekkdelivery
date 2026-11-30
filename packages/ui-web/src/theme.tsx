import { buildTheme, toCssVariables, type BrandInput } from '@trekk/tokens';

/**
 * Renders the tenant's theme as inline CSS in <head>, on the server, so the first paint already has
 * the operator's colours (no flash of the default brand). The CSS is generated from validated hex
 * values only (see @trekk/tokens buildTheme), so inlining it is safe.
 */
export function ThemeStyle({ brand }: { brand: BrandInput }) {
  return <style id="trekk-theme" dangerouslySetInnerHTML={{ __html: toCssVariables(buildTheme(brand)) }} />;
}
