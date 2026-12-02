import type { ExpoConfig } from 'expo/config';

/**
 * Courier app build manifest (one store build per tenant, like the customer app; decision Q2).
 * CI sets these per tenant; defaults are the demo tenant.
 */
const tenant = {
  slug: process.env.TENANT_SLUG ?? 'demo-lagos',
  name: process.env.TENANT_COURIER_APP_NAME ?? 'Trekk Demo Rider',
  bundleId: process.env.TENANT_COURIER_BUNDLE_ID ?? 'delivery.trekk.demo.rider',
  apiUrl: process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000',
};

const config: ExpoConfig = {
  name: tenant.name,
  slug: `trekk-${tenant.slug}-rider`,
  scheme: `trekk-${tenant.slug}-rider`,
  version: '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: { bundleIdentifier: tenant.bundleId, supportsTablet: false },
  android: { package: tenant.bundleId },
  plugins: [
    'expo-secure-store',
    'expo-status-bar',
    ['expo-location', { locationWhenInUsePermission: 'Allow $(PRODUCT_NAME) to use your location so we can offer you nearby jobs and show customers where their order is.' }],
  ],
  extra: { tenant: tenant.slug, apiUrl: tenant.apiUrl },
};

export default config;
