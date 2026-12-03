# Phase 9: Security review

Date: 2026-12-03 · Scope: API (`apps/api`), web consoles and store portal (`apps/web`), customer and courier apps (`apps/*-mobile`), database migrations, dependencies, git history.
Standard: OWASP ASVS 4.0.3, Level 2. Method: automated tests (listed under each control), code review of the risky areas, dependency and secret scans. **Not yet done: an external penetration test** (see "Open items").

## Result

**No open critical or high findings.** 11 findings were raised during the review: 10 are fixed and covered by automated tests, and 1 is accepted with a reason. One low-severity weakness (inline scripts allowed by the web CSP) is recorded as a residual risk.

## Findings

| # | Severity | Finding | Status | Evidence |
|---|---|---|---|---|
| F-01 | High | `nodemailer` 7 (email) had 15 advisories incl. arbitrary file read / SSRF through message options and parser DoS | Fixed: 10.6.3 | `pnpm audit`: 0 high |
| F-02 | Critical (dev tooling) | `vitest` 3 → `tinypool` prototype-pollution-to-RCE gadget; `@vitest/mocker` path traversal | Fixed: vitest 4.1.12 | `pnpm audit` |
| F-03 | High (build tooling) | `effect` ReDoS, pulled in by the Prisma CLI config loader | Fixed: override to 3.22.6 | `package.json` `pnpm.overrides` |
| F-04 | Moderate (build tooling) | `minimatch` 10.x DoS / escape bug inside Expo's fingerprint tool | **Accepted**: runs only on developer machines and CI when building apps, never on servers or phones; no fixed 10.x release. Revisit with the next Expo SDK | `pnpm audit` (2 moderate) |
| F-05 | Medium (ASVS 2.1.7) | Passwords were checked against 12 common values only, not known breaches | Fixed: Have I Been Pwned range API (k-anonymity: only 5 hex chars of the SHA-1 leave the server); fails open with a log line if the service is down | `authz-matrix.test.ts` (prefix-only request, outage); live check 2026-12-03: `password123` refused |
| F-06 | Medium (ASVS 14.4) | API answers had no protective headers | Fixed: `nosniff`, `X-Frame-Options: DENY`, `CSP: default-src 'none'`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, CORP, HSTS outside development; no CORS | `authz-matrix.test.ts` (also on error answers) |
| F-07 | Medium (ASVS 14.4.3/14.4.5) | Web app had no Content-Security-Policy and no HSTS | Fixed: CSP (self only for scripts, styles, connections; no objects; no framing; forms to self), HSTS, COOP | Browser tests pass under the CSP |
| F-08 | Medium (availability) | Under load, an exhausted database pool answered **500** and logged a stack trace per request (log flood: 8 MB in 2 minutes) | Fixed: **503 `BUSY` with `Retry-After`**, one warning line; pool size configurable (`DB_POOL_MAX`); per-transaction setup cut from 2 round trips to 1 | Load test report |
| F-09 | Medium (availability) | A Redis outage turned every rate-limited route (OTP, login, address search) into a **500** | Fixed: fails closed with **503 `TEMPORARILY_UNAVAILABLE`**; unaffected routes keep serving | `failure-scenarios.test.ts` |
| F-10 | Low (operations) | No readiness probe and no graceful drain: a deploy could cut requests mid-flight and send traffic to a pod whose database is down | Fixed: `GET /v1/health/ready` (database, Redis, 503 while draining); SIGTERM drains for `DRAIN_SECONDS` before closing | `failure-scenarios.test.ts` |
| F-11 | Low | Tenant branding accepts any `https` logo URL (third-party image host could see app users' IPs) | **Accepted**: only tenant super admins can set it; it becomes an uploaded file with S3 uploads | — |
| R-01 | Low (residual) | The web CSP still allows inline scripts (`'unsafe-inline'`), which Next.js needs without per-request nonces | Residual risk: React escapes all output, no HTML is rendered from data, no third-party scripts | Follow-up: nonce-based CSP |

Found and fixed earlier in Phase 8 (listed for completeness): emails named the wrong organisation (tenant name lookup without a filter on a table without RLS); a weak password used up an invitation link.

## ASVS Level 2 by chapter

| Chapter | Status | How it is met (evidence) | Gaps |
|---|---|---|---|
| V1 Architecture | Met | Threat-driven design in `docs/02-architecture.md`; tenancy enforced three ways (RLS, `SET LOCAL ROLE`, token tenant = request tenant); one guard for every route; contract per route | — |
| V2 Authentication | Met | Argon2id (OWASP parameters), length-first policy, context and **breach** checks (F-05); OTP 6 digits, 5 min, 5 tries, rate limits per phone/day/IP; staff need password + TOTP (replay-protected); login throttled per identifier and IP and timing-equalised; reset and invite links single-use, hashed, 1 h / 72 h; "forgot" answers the same for unknown emails (`auth-http`, `integrations` tests) | MFA is not offered to customers (phone OTP is their factor) |
| V3 Sessions | Met | 10-minute access JWT (HS256, issuer/audience pinned, algorithm pinned); rotating refresh tokens with reuse detection; 90-day cap; password reset and authenticator reset revoke every session; web keeps the refresh token in an httpOnly, Secure, SameSite=Strict cookie scoped to `/session` | Access tokens live up to 10 min after revocation (accepted, documented) |
| V4 Access control | Met | Deny by default; **every one of the 150 operations** checked automatically: no token → 401, each of the 10 roles lacking the permission → 403 (836 role × route combinations over the 132 protected operations), another tenant's token refused, forged / unsigned / expired / wrong-audience / wrong-algorithm tokens refused (`authz-matrix.test.ts`); ownership failures answer 404; RLS on every tenant table, checked after every migration (`migrations.test.ts`) | — |
| V5 Validation, sanitisation, encoding | Met | Every body and query parsed by zod contracts; responses checked against contracts in tests; SQL only through tagged templates (no string-built SQL: scanned); 256 kB body limit; CSV export contains no free text (no formula injection); outbound URLs fixed or allow-listed (Termii base URL must be `*.termii.com`) | — |
| V6 Cryptography | Met | AES-256-GCM sealed secrets bound to tenant and purpose; provider keys unreadable by the API database role; peppered hashes for OTPs, refresh tokens, NIN; `crypto.randomBytes` for every token | Data key from KMS in production (Phase 10) |
| V7 Errors and logging | Partly | Problem+json with stable codes, no internals on 5xx; hash-chained audit log for auth, money, staff and configuration changes; secrets never logged or audited (tested) | Audit chain verification job and log shipping/alerting (Grafana) are Phase 10 |
| V8 Data protection | Met | NDPA: consent off by default and audited, export, erasure (pseudonymisation keeps the ledger), KYC keeps outcome only, no addresses or codes on lock-screen notifications, `Cache-Control: no-store` on API answers | Retention job for GPS history (policy agreed in docs; job not built) |
| V9 Communications | Deployment | HSTS sent outside development; app links https-only outside development (boot check) | TLS termination, TLS to Postgres/Redis are Phase 10 infrastructure |
| V10 Malicious code | Met | Lockfile, `pnpm audit` in CI (fails on high/critical), **secret scan over the whole git history** in CI (`scripts/security/secret-scan.mjs`): clean | — |
| V11 Business logic | Met | State machines for orders and deliveries (property-tested); maker-checker on payouts (DB CHECK); idempotency keys on money actions; double-entry ledger refusing unbalanced transactions at commit; limits on promo use, cash floats, refunds | — |
| V12 Files | Not applicable yet | No uploads are accepted today | Applies with S3 uploads (virus scan planned, docs/07) |
| V13 API | Met | OpenAPI 3.1 contract generated from code; every route declares its permission (route audit refuses to boot otherwise); webhooks signature-checked and confirmed with the provider | — |
| V14 Configuration | Met | Environment validated at boot: production refuses dev secrets, http links, console SMS, sandbox KYC, in-memory push, missing email, live payments outside production; security headers (F-06, F-07); `x-powered-by` removed | — |

## Open items (not findings)

1. **External penetration test** by an independent tester against staging, before go-live. Automated tests cannot replace it.
2. Phase 10 infrastructure controls: TLS everywhere, KMS-wrapped data key, WAF and rate limiting at the edge, secrets in AWS Secrets Manager, log shipping and alerting, audit-chain verification job, backups with restore test.
3. Nonce-based CSP for the web app (R-01).

## How to rerun

```
node scripts/security/secret-scan.mjs                         # history + tree
pnpm audit --audit-level high                                 # dependencies
pnpm --filter @trekk/api exec vitest run test/authz-matrix.test.ts test/failure-scenarios.test.ts test/migrations.test.ts
SHADOW_DATABASE_URL=postgresql://…/trekk_shadow node scripts/check-migration-drift.mjs
```
All of these run in CI on every push.
