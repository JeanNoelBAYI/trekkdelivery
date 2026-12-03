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
  /** EAS project of this tenant's app (push notifications and over-the-air updates need it). */
  easProjectId: process.env.EAS_PROJECT_ID,
  version: process.env.APP_VERSION ?? '0.1.0',
  /** The company's own artwork: 1024×1024 PNG icon (no transparency for iOS); omitted in development builds. */
  icon: process.env.TENANT_ICON,
  brandColor: process.env.TENANT_BRAND_COLOR ?? '#0F7B5F',
};

const config: ExpoConfig = {
  name: tenant.name,
  slug: `trekk-${tenant.slug}-rider`,
  scheme: `trekk-${tenant.slug}-rider`,
  version: tenant.version,
  // OTA updates only reach builds of the same app version (native code may differ between versions).
  runtimeVersion: { policy: 'appVersion' },
  ...(tenant.easProjectId ? { updates: { url: `https://u.expo.dev/${tenant.easProjectId}` } } : {}),
  ...(tenant.icon ? { icon: tenant.icon } : {}),
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: tenant.bundleId,
    supportsTablet: false,
    // Only standard HTTPS/TLS is used: no export-compliance paperwork needed.
    infoPlist: { ITSAppUsesNonExemptEncryption: false },
  },
  android: {
    package: tenant.bundleId,
    ...(tenant.icon ? { adaptiveIcon: { foregroundImage: tenant.icon, backgroundColor: tenant.brandColor } } : {}),
  },
  plugins: [
    'expo-secure-store',
    ['expo-notifications', { color: tenant.brandColor }],
    'expo-status-bar',
    ['expo-location', { locationWhenInUsePermission: 'Allow $(PRODUCT_NAME) to use your location so we can offer you nearby jobs and show customers where their order is.' }],
  ],
  extra: { tenant: tenant.slug, apiUrl: tenant.apiUrl, ...(tenant.easProjectId ? { eas: { projectId: tenant.easProjectId } } : {}) },
};

export default config;
