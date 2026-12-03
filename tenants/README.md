# Per-company app manifests

One file per company with its own store apps (decision Q2: each company publishes under its own Apple and
Google accounts). Used by `scripts/mobile/tenant-env.mjs` and the "Mobile build" workflow. No secrets here:
store credentials live in the company's Expo/EAS project.

Fields marked `TODO` must be filled before the first store build (see docs/guides/app-release.md).
