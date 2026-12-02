import type { ExpoConfig } from 'expo/config';

/**
 * White-label build manifest (docs/02 §4, decision Q2): one store build per tenant, published under
 * the tenant's own Apple/Google accounts. CI sets these per tenant; defaults are the demo tenant.
 */
const tenant = {
  slug: process.env.TENANT_SLUG ?? 'demo-lagos',
  name: process.env.TENANT_APP_NAME ?? 'Trekk Demo',
  bundleId: process.env.TENANT_BUNDLE_ID ?? 'delivery.trekk.demo',
  apiUrl: process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000',
};

const config: ExpoConfig = {
  name: tenant.name,
  slug: `trekk-${tenant.slug}`,
  scheme: `trekk-${tenant.slug}`,
  version: '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: { bundleIdentifier: tenant.bundleId, supportsTablet: false },
  android: { package: tenant.bundleId },
  plugins: [
    'expo-secure-store',
    'expo-status-bar',
    'expo-web-browser',
    ['expo-location', { locationWhenInUsePermission: 'Allow $(PRODUCT_NAME) to use your location to find stores that deliver to you.' }],
  ],
  extra: { tenant: tenant.slug, apiUrl: tenant.apiUrl },
};

export default config;
