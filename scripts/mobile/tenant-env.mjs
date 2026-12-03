#!/usr/bin/env node
/**
 * Prints the build environment of one company's app, for EAS or a local build:
 *   node scripts/mobile/tenant-env.mjs <tenant> <customer|courier> [--github]
 * --github appends KEY=value lines to $GITHUB_ENV (CI). Refuses manifests with TODO fields for store builds.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [slug, app, flag] = process.argv.slice(2);
if (!slug || !['customer', 'courier'].includes(app)) {
  console.error('Usage: node scripts/mobile/tenant-env.mjs <tenant> <customer|courier> [--github]');
  process.exit(2);
}
const file = resolve('tenants', `${slug}.json`);
if (!existsSync(file)) { console.error(`No manifest: tenants/${slug}.json`); process.exit(2); }
const t = JSON.parse(readFileSync(file, 'utf8'));
const a = t[app];
const todo = JSON.stringify(t).includes('TODO');
if (todo && process.env.REQUIRE_COMPLETE === '1') { console.error(`tenants/${slug}.json still has TODO fields`); process.exit(1); }
const prefix = app === 'customer' ? 'TENANT' : 'TENANT_COURIER';
const env = {
  TENANT_SLUG: t.slug,
  [`${prefix}_APP_NAME`]: a.appName,
  [`${prefix}_BUNDLE_ID`]: a.bundleId,
  EXPO_PUBLIC_API_URL: t.apiUrl,
  TENANT_BRAND_COLOR: t.brandColor,
  ...(a.easProjectId && !a.easProjectId.startsWith('TODO') ? { EAS_PROJECT_ID: a.easProjectId } : {}),
  ...(t.icon && existsSync(resolve(t.icon)) ? { TENANT_ICON: resolve(t.icon) } : {}),
};
const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`);
if (flag === '--github' && process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, lines.join('\n') + '\n');
console.log(lines.join('\n'));
