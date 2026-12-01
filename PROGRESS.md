# Trekk Delivery — Development Progress

Last updated: 2026-12-01 · Current phase: **3 — Core backend: complete 2026-12-01** (exit test passing). Next: Phase 4, customer app. Phase 2a complete 2026-12-01

## Completed
| Item | Evidence |
|---|---|
| Phase 1: all discovery and architecture docs | `docs/00`–`07`. Open questions Q1–Q5 and Q7–Q9 resolved 2026-11-29 (`docs/00-decisions.md §4.1`) |
| Monorepo scaffold | pnpm workspaces + Turborepo, strict TS base config, `.env.example`, `.gitignore` |
| `@trekk/domain`: money, order + delivery state machines, tracking stage, pricing engine, ledger postings | 30 tests incl. a 5,000-random-order ledger balance property test |
| `@trekk/domain`: phone normalisation | E.164 for Nigeria (every way people type a number), masking for logs. 18 tests |
| **API skeleton** (`apps/api`, NestJS 11) | Zod-validated env that refuses dev secrets and the console SMS sink in staging/production. Request id, problem+json errors (no internals on 5xx), 256 kB body cap, `/v1` prefix, liveness endpoint. Builds to one bundle (tsup + SWC). Boot verified |
| **Tenancy context** | Tenant resolved from `X-Tenant` (mobile) or Host via `tenant_domains` (web). Unknown → 404, suspended → 403, missing → 400 unless `@TenantOptional`. AsyncLocalStorage request context |
| **RBAC** | 45-permission catalogue, 9 built-in roles, `@Can()` / `@Public()`, one fail-closed global guard (tenant → token → tenant match → permission), resource policies (own / merchant / courier, answering 404 so ids can't be probed). **Route audit**: the API refuses to boot and CI fails if any route lacks a permission |
| **Identity core** (services, tested) | Argon2id passwords (OWASP params, rehash detection, length-first policy). Phone OTP: 6 digits, peppered hash, 5-minute expiry, 5-attempt lockout, single use, bound to tenant + purpose, rate limits 3/10 min + 10/day per phone + 20/h per IP, identical response for unknown numbers. Access JWT (HS256, 10 min, audience-bound). Rotating refresh tokens with reuse detection (family revoke) and a 20 s retry-race grace. TOTP (RFC 6238 vectors, ±1 step, replay protection) |
| **Idempotency** | `@Idempotent()` interceptor: key scoped to tenant + user + route, replay with `Idempotent-Replayed`, body mismatch → 422, in flight → 409, 4xx stored, 5xx released for retry |
| **Database schema + migrations** (Prisma 7) | Tenancy, identity, RBAC, audit, outbox, idempotency. Hand-written migration: `trekk_app` / `trekk_platform` roles, **Row-Level Security on every tenant table (fails closed)**, composite FKs so child rows can't point across tenants, provider-secret ciphertext unreadable by the API role, custom-role assignment checks, NULLS NOT DISTINCT uniques, append-only **hash-chained audit log** |
| **Postgres adapters** | Tenant directory, sessions, OTP, idempotency over Prisma + `pg`. Every tenant transaction sets `app.tenant_id` and `SET LOCAL ROLE trekk_app`, so isolation holds even on a superuser connection. Redis fixed-window rate limiter (Lua) |
| CI workflow | typecheck + tests + build, plus an integration job on `postgis/postgis:16-3.4` + `redis:7`: migrations (and re-run = no-op), then the DB and Redis suites on real connections |
| **Local environment** | WSL2 + Docker Desktop installed 2026-11-30. `pnpm infra:up` runs Postgres 16 + PostGIS, Redis 7, SeaweedFS (S3) and Mailpit. Migrations applied; API boots against them and resolves tenants from the database |
| **Auth endpoints** (live) | Phone OTP sign-up/sign-in, email-or-phone + password login, refresh, logout, list/revoke devices, `GET|PATCH /me`, set/change password (signs out other devices), staff authenticator enrolment. Staff and custom roles are only granted to password + TOTP sessions; OTP/password sessions get the rest and are told to enrol. Roles re-read on every refresh. Login 5/15 min per identifier + 30/15 min per IP, timing-equalised for unknown accounts. TOTP secrets AES-256-GCM encrypted, bound to the user. 90-day hard cap per login. Audit entries for sign-up, logins, failures, logout, revocations, profile, password and MFA changes. See `docs/05-api-spec.md` |
| **API contract + OpenAPI** | Every route declares `@Contract` (operation id, request/response zod schemas, error codes); the API refuses to boot without it. The same schemas validate input (`@ValidBody`), generate OpenAPI 3.1 (`/v1/openapi.json`, committed at `docs/api/openapi.json`, validated against the spec) and, in development/tests, check every response (mismatch = 500 `CONTRACT_VIOLATION`). CI fails if the committed document is stale |
| **`@trekk/api-client`** | Types generated from the document (openapi-typescript) + client (openapi-fetch): tenant header, bearer token, Idempotency-Key on every mutating call (kept across retry), single shared refresh on expiry then retry, `onSessionExpired`, `ApiError` with stable `code`, sign-in/out helpers. Tested over real HTTP against the API. CI fails if the generated types are stale |
| **Design tokens** (`@trekk/tokens`) | OKLCH colour scales from one brand colour; light + dark semantic themes; every rendered text/background pair meets WCAG AA, tested on 13 brand colours incl. yellow, cyan, white and worst-case mid-grey; exact brand colour kept whenever it can carry text; one status vocabulary (order, delivery, tracking) for every app; CSS variables + generated Tailwind v4 theme |
| **Web components** (`@trekk/ui-web`) | Button, TextField, Card, Badge, StatusBadge, Alert, Spinner, Skeleton, EmptyState, ThemeStyle. Axe-clean in tests; off-system colours impossible (Tailwind palette removed) |
| **Native components** (`@trekk/ui-native`) | Same set for React Native on the same tokens, OS light/dark, 48/56 pt touch targets, screen-reader roles and live regions |
| **Web app** (`apps/web`, Next.js 16) | Tenant-branded (theme inlined server-side), sign-in by SMS code, account page (profile, devices, sign out). Refresh token in an httpOnly SameSite=Strict cookie held by the web server; browser keeps only the 10-minute access token; CSRF checks on session routes; security headers |
| **Customer mobile app** (`apps/customer-mobile`, Expo SDK 58) | Per-tenant build manifest, tokens in the OS keychain, sign-in and account screens. Android bundle builds; screens tested in a browser through the web export |
| **Demo seed** | `pnpm seed:demo`: "Trekk Delivery Demo — Lagos" with one user per built-in role, Lagos with 3 zones (Lekki Phase 1, VI, Ikoyi; approximate shapes) and 4 approved stores (food, grocery, pharmacy, retail) with menus, hours and an option group; idempotent; refuses production |
| **RBAC seed** | Permissions + 9 built-in roles seeded by migration generated from code (`scripts/gen-rbac-seed.mts`); a test fails on drift |
| **Geo** (Phase 3) | PostGIS `geography` columns with GIST indexes. Cities (IANA time zone), delivery zones (GeoJSON Polygon/MultiPolygon, validity checked with `ST_IsValid` and a CHECK), serviceability (smallest active zone covering a point). Admin endpoints behind `config.manage`, audited |
| **Customer addresses** | `/me/addresses` CRUD with a mandatory map pin, landmark and instructions, live `serviceable` + zone on every read, exactly one default (partial unique index), 20-address cap under a row lock, 404 for other people's addresses |
| **Merchants** | Admin onboarding (draft merchant + owner by phone, scoped `merchant_owner` grant), branches (pin must be inside a zone of the city, radius, minimum order, prep time, COD, phone), weekly hours incl. past-midnight slots in the city time zone, approval checklist (CAC number, active branch with hours, priced product) → `MERCHANT_NOT_READY` with the missing items, status transitions with a mandatory reason, all audited. Merchant portal: store switch, busy pause, settings, hours |
| **Catalogue** | Sections, products (images, dietary tags, age-restricted, size class for dispatch, sold by unit or by kg for grocery), variants (≥ 1, priced in kobo), reusable option groups with min/max, per-branch stock (available + optional count). Edits never delete what orders reference: left-out variants/options are switched off; products are soft-deleted. Price changes audited. **OTC pharmacy only** enforced by a CHECK. Same-merchant triggers stop cross-merchant links in the database |
| **Discovery** (public, tenant-scoped) | `/merchants?lat&lng`: approved stores whose branch radius reaches the point inside an active zone, one card per store (nearest branch), orderable-now first, category filter, store/product name search with literal wildcards. `/merchants/{id}` with "delivers to this point" per branch. `/branches/{id}/catalog`: menu by section with Money prices, options and availability. Open/closed from `@trekk/domain` `openState` (tested incl. midnight and Saturday→Sunday) |
| **Test infrastructure** | PostGIS inside PGlite (`@electric-sql/pglite-postgis`). Migrations run once per change into a cached snapshot (`test/global-setup.ts`); each test file starts from it in ~2 s. Generic RLS check: every table with `tenant_id` must have forced RLS and a policy |
| **Pricing rules** | Tenant default, city or zone rule (most specific wins; one per scope by a unique index). Base + per km of **road distance** + per minute, min/max, rounding, service fee % with min/max, small-order fee, VAT on fees, **surge windows** in city local time (1× to 3×, past-midnight windows). `PUT /admin/pricing-rules` behind `config.manage`, audited; the tenant default cannot be deleted |
| **Routing facade** | `RoutingProvider`: offline estimate (dev/test), Google Routes adapter (key in a header, distance + duration field mask, 3 s timeout, falls back to the estimate and records it, "no route" → `ROUTE_UNAVAILABLE`), 10-minute cache of real answers. Staging/production refuse to boot without Google |
| **Cart** | One active cart per customer per branch (partial unique index; concurrent opens safe). Lines validated against the live catalogue: option groups min/max, switched-off options, weight required for per-kg products, stock counts, same merchant (DB trigger too). Identical lines merge. The cart view reprices at current prices and flags lines that changed. Abandon; 404 for other customers' carts |
| **Promotions** | Codes (any case): percent with cap, fixed, free delivery; platform-, merchant- or split-funded (CHECKs enforce the fields); start/end, merchant-only codes, total budget and per-customer limit (counted from `promo_redemptions`), switch-off. Applying a code is rate limited (10 / 10 min). Admin behind `promotion.manage`, audited, with spend so far |
| **Quotes** | `POST /carts/{id}/quote`: needs an orderable branch, the customer's own address inside a zone and the branch radius, the minimum order, and a pricing rule. Fees from `@trekk/domain` `computeQuote` (VAT follows the delivery fee actually charged). Unapplied codes come back with the reason. Stored immutable with a SHA-256 of the breakdown, expiring after 10 minutes; ETA = prep + travel |
| **Orders** | `POST /orders` from a quote (Idempotency-Key required). One transaction re-checks quote expiry and integrity (hash), that the cart still matches the quote, item availability, opening, cash limits and promo limits (promotion row locked), then writes the order with a per-tenant number (#100001…), items, history, outbox event, promo redemption and payment, and closes the cart. Status only changes through the `@trekk/domain` state machine (`transition()`): history row + outbox event + version bump in the same transaction. A CHECK makes the stored total equal the sum of its parts; history is append-only; the API role cannot delete orders or payments |
| **Payments (Paystack test mode)** | Per-tenant keys, AES-256-GCM sealed, write-only (`PUT /admin/integrations/paystack`; live keys refused until go-live). Card: transaction initialised after commit; Paystack down → order PAYMENT_FAILED, retry within 30 minutes with a new reference. Webhook `/v1/webhooks/paystack/<tenant>`: HMAC-SHA512 over the raw body, de-duplicated by event, and **confirmed through the verify API** (never the body alone); amount or currency mismatch is refused. `POST /orders/{id}/payment/verify` for the return from checkout. Payment confirmed → `ORDER_PLACED` |
| **Cash on delivery** | Straight to the store (`PAYMENT_CONFIRMED` → `ORDER_PLACED` by the system). Tenant switch and maximum cash order (default ₦20,000) in `PUT /admin/payments/settings`, plus the branch "accepts cash" setting |
| **Cancellation and refunds** | Customer self-cancel only before the store accepts (PRD §5.3); after that `ORDER_CANCEL_NOT_ALLOWED` (support). Merchant reject/cancel need a reason and are audited. Captured card money is refunded in full through Paystack (`REFUND_PENDING` → `refund.processed` webhook → `REFUNDED`); money arriving after cancellation is refunded automatically. Cancelling gives the promo use back |
| **Merchant and ops order views** | `/merchant/orders` (own stores only, unpaid card orders hidden) with accept → preparing → ready / reject / cancel; `GET /admin/orders` for ops |
| **Ledger** (double entry) | Accounts per (code, owner, currency); transactions with a journal sequence and a unique idempotency key per money event; entries append-only (corrections are new transactions). A **deferred constraint trigger** refuses at COMMIT any transaction that is unbalanced, has fewer than two entries or mixes currencies. Card capture posts Dr PSP clearing / Cr customer prepayment; a processed refund reverses it; delivery (Phase 5 trigger) releases the prepayment into merchant payable, commission, fees, VAT, courier pay and tips (`@trekk/domain`). `GET /admin/ledger/trial-balance`, `GET /admin/ledger/orders/{id}` behind `finance.read` |
| **Phase 3 exit test** (`test/journey.test.ts`) | Through the public API from an empty tenant: city, zone, pricing with lunch surge, Paystack keys, promo → store + owner onboarded, owner signs in by SMS and builds the menu → approval → customer signs up by SMS, saves an address, discovers the store, cart, promo, quote → card order → signed Paystack webhook, verify → **ORDER_PLACED** → **ledger balanced** (per order, per transaction, whole book) → store accepts; outbox versions 1–4 and audit trail checked |
| Code on GitHub | https://github.com/JeanNoelBAYI/trekkdelivery (private), branch `main` |

## In progress
- Nothing in progress. Phase 3 is complete; its slices, for reference (exit test: cart → quote → order → Paystack test payment → webhook → ORDER_PLACED → balanced ledger):
  - [x] Slice 2: cart, routing facade, pricing rules + quote engine, promotions (done 2026-12-01)
  - [x] Slice 3: orders, payments (Paystack test mode, signed webhooks, verify), COD with order cap, cancellation and refunds (done 2026-12-01). Courier cash-float cap moves to dispatch (Phase 5)
  - [x] Slice 4: ledger persistence, state machine and ledger property tests, the API-level journey test (done 2026-12-01)

## Outstanding (Phase 2a)
- [ ] Readiness probe (Postgres + Redis) and graceful drain
- [ ] Outbox publisher worker (`ROLE=worker`)
- [ ] Audit chain verification job (writer is done and used by auth)
- [ ] Staff onboarding: invite flow (tenant admin creates staff, first password by email link) and TOTP reset by an admin. Needs email delivery
- [ ] Password reset by email/SMS (`/auth/password/forgot|reset`)

## Known issues / limitations
| Issue | Impact | Plan |
|---|---|---|
| Tenant directory cache is per process (15 s) | A suspension takes up to 15 s to apply on every pod | Redis cache + invalidation event |
| `db:migration:new` needs a shadow database configured | Migrations are hand-written for now (checked by the test suite on both engines) | Configure `shadowDatabaseUrl` |
| Access tokens stay valid up to 10 minutes after logout, suspension or role removal | Revocation is not instant for in-flight access tokens | Accepted trade-off (stateless JWT). Shorten TTL or add a Redis deny-list if a tenant needs instant cut-off |
| A staff member who loses their phone cannot reset TOTP themselves | Locked out of staff powers | Admin TOTP reset (outstanding) |
| Mobile app not yet run on a physical device or emulator | Native-only behaviour (keychain, keyboard, safe areas, SMS autofill) is untested; logic and screens are tested via the web export | Device test pass when an Android emulator or phone is available (Phase 4) |
| Web tenant comes from `TENANT_SLUG` per deployment | One web deployment per tenant for now | Resolve by host via `tenant_domains` when tenant domains go live (Phase 7) |
| Discovery returns up to 100 stores with no cursor | Enough for one zone's launch merchants; orderable-first sorting is computed in the API | Cursor pagination + ranking when a zone passes ~100 stores (Phase 4) |
| Search is `ILIKE` on names | Fine at launch scale; no typo tolerance or relevance ranking | `pg_trgm` or a search index when catalogues grow |
| Merchants are onboarded by tenant staff | No self-service sign-up, documents or bank details yet | Merchant onboarding flow (Phase 6) |
| Branch time zone comes from its city | One time zone per city (true for Nigeria) | Revisit for multi-time-zone countries |
| Ledger postings at delivery are built and property-tested but not triggered yet | No order reaches DELIVERED before couriers exist | Phase 5 posts `order.completed` when the delivery completes, with commission rules (per tenant / merchant) |
| Not tested against the real Paystack sandbox | The gateway is tested with a fake (request shape, signatures, verify, refunds); real test-mode calls need the tenant's Paystack test keys | Enter test keys in `PUT /admin/integrations/paystack`, set the webhook URL in the Paystack dashboard, run one card order (needs a public URL, e.g. a tunnel, for the webhook) |
| Unpaid card orders stay PAYMENT_PENDING | They never reach the store, but nothing closes them yet | Worker job (`ROLE=worker`) to cancel after 30 minutes, with the outbox publisher |
| Refunds that Paystack refused are marked failed and wait | No automatic retry | Ops retry button / worker retry with the finance screens (Phase 7) |
| Customers without an email get a placeholder email at Paystack (`c-<id>@customers.trekk.delivery`) | Paystack receipts by email do not reach them | Use the customer email when they add one |
| COD courier cash-float cap not enforced yet | Only the per-order cash cap exists | Dispatch (Phase 5): couriers over their float are not offered cash jobs |
| Reading provider keys needs the API database user to be allowed to `SET ROLE trekk_platform` | Production database user setup | Grant at provisioning (Phase 8 infrastructure) |
| Quotes have no `scheduledFor` | ASAP delivery only | Add with the order module if a tenant needs scheduled orders |
| No grocery substitution preference on cart lines | Shoppers can't say "substitute or refund" yet | Add with the merchant order flow (Phase 6) |
| Route cache is per process | Each API pod looks up the same route once | Move to Redis if Google costs matter |
| Google Routes uses DRIVE without live traffic | Duration (and per-minute fees, 0 by default) ignore traffic | Traffic-aware routing (pricier SKU) if per-minute pricing is used |
| MinIO replaced by SeaweedFS locally | MinIO stopped publishing public images. Only affects local S3 emulation; production is AWS S3 | Revisit when uploads are built (Phase 5) |

## Technical decisions
See `docs/00-decisions.md §2` (T1–T22). Phase 2a additions:
- Platform fees are **VAT-exclusive**. Courier pay is a **separate rule** from the customer delivery fee. Revenue is recognised **at delivery**. Partial refunds don't change order status.
- Handover from `PREPARING` and pickup from `COURIER_ASSIGNED` are allowed deliberately (real-world friction).
- **T11 Prisma 7 with driver adapters** (`pg` in production, PGlite in tests). The generated client lives in `apps/api/src/generated` (gitignored, regenerated by every script).
- **T12 Database tests without Docker:** PGlite runs the real migrations in-process, so RLS and stores are tested in every CI run with no services.
- **T13 Defence in depth for tenancy:** RLS + `SET LOCAL ROLE trekk_app` per transaction + JWT `tid` must match the request tenant + composite FKs.
- **T14 Errors:** stable `code`s; ownership failures answer 404, not 403.
- **T15 Geo and catalogue query Postgres directly** (no store interface / in-memory fake): spatial behaviour can only be tested on PostGIS, which now runs in PGlite.
- **T16 Catalogue edits never delete referenced rows:** variants and options are switched off, products soft-deleted, so carts and order history stay intact.
- **T17 Quotes are immutable, hashed snapshots; T18 carts are lenient, quotes strict; T19 road distance with a recorded fallback** (details in the decisions log).
- **T20 Payments are confirmed with the provider, never from a webhook body alone; T21 refunds and late payments are automatic and full** (details in the decisions log).
- **T22 Online payments sit in a customer prepayment liability until delivery** (details in the decisions log).

## Dependencies / blockers
| Blocker | Needed for | Action |
|---|---|---|
| None blocking Phase 2a | | Docker and GitHub resolved 2026-11-30 |
| Long-lead credentials | Phases 3–8 | See `docs/07-integrations.md` "Start now" |

## Testing results
| Date | Suite | Result |
|---|---|---|
| 2026-11-29 | `@trekk/domain` | 30/30 passed |
| 2026-11-30 | `@trekk/domain` | **48/48 passed** (+18 phone) |
| 2026-11-30 | `@trekk/api` unit: env, passwords, TOTP vectors, permissions, JWT, refresh rotation, OTP | **28/28 passed** |
| 2026-11-30 | `@trekk/api` HTTP pipeline: tenancy, auth, permissions, errors, idempotency, route audit | **20/20 passed** |
| 2026-11-30 | `@trekk/api` RLS isolation on Postgres 17 (PGlite) | **20/20 passed** |
| 2026-11-30 | `@trekk/api` Postgres stores via Prisma, incl. full HTTP idempotency | **7/7 passed** |
| 2026-11-30 | Monorepo `typecheck`, `build`; boot smoke test (`/v1/health`, problem+json 404) | Clean |
| 2026-11-30 | Migrations on real Postgres 16 + PostGIS (Docker); re-run | Applied; re-run no-op |
| 2026-11-30 | RLS + Postgres stores on **real Postgres 16** (true concurrency: parallel refresh rotation, 3-request payment burst) | **27/27 passed** |
| 2026-11-30 | `RedisRateLimiter` on real Redis 7 (cross-connection burst, window expiry) | **4/4 passed** |
| 2026-11-30 | API on Docker services: tenant from DB, unknown → 404, suspended → 403 | Pass |
| 2026-11-30 | Auth end to end over HTTP (15): OTP sign-up/in, cross-tenant, devices, logout, suspension, mass-assignment, passwords, brute-force lockout, staff TOTP enrolment + replay, merchant scope | **15/15 passed** (PGlite and real Postgres) |
| 2026-11-30 | RBAC seed drift + effective-access rules | **6/6 passed** |
| 2026-11-30 | Whole API suite on real Postgres 16 + Redis 7 | **102/102 passed** |
| 2026-12-01 | OpenAPI: spec validation, committed-file drift, per-operation security/tenancy/errors, response-contract violation | **4/4 passed** |
| 2026-12-01 | `@trekk/api-client` over HTTP: typed calls, ApiError codes, refresh + retry with same Idempotency-Key, one shared refresh for 4 concurrent calls, session-expired handling, logout | **6/6 passed** |
| 2026-12-01 | Whole API suite on real Postgres 16 + Redis 7 | **112/112 passed** (PGlite: 108 + 4 Redis skipped) |
| 2026-12-01 | `@trekk/tokens`: colour maths, WCAG AA for every rendered pair × 13 brands × light/dark, CSS output, status coverage | **35/35 passed** (first run caught faint input borders and a hover that hurt contrast; fixed) |
| 2026-12-01 | `@trekk/ui-web`: axe scan, field/error wiring, busy buttons, alert roles, theme file drift | **9/9 passed** |
| 2026-12-01 | Web e2e (Playwright, Chromium desktop + Pixel 7): sign-in, profile edit, reload keeps session, sign-out, wrong code, bad number, httpOnly cookie, cross-site refusal, axe incl. colour contrast | **8/8 passed** |
| 2026-12-01 | Mobile app via web export (Playwright, Pixel 7): sign-in, profile, sign-out, wrong code, axe | **2/2 passed**; Android bundle builds (618 modules) |
| 2026-12-01 | Whole API suite on real Postgres 16 + Redis 7 (incl. tenant profile) | **113/113 passed** |
| 2026-12-01 | `pnpm dev`: API, web and Metro all serving | Up in 8 s |
| 2026-11-30 | Live API on Docker: OTP request → code in dev log → verify → `PATCH /me` → sessions → refresh; audit rows hash-chained | Pass |
| 2026-12-01 | `@trekk/domain` opening hours: time zone, overnight and Saturday→Sunday slots, split shifts, touching slots, 24/7, validation | **7/7 passed** (domain total 55/55) |
| 2026-12-01 | Geo + merchants + catalogue + addresses over HTTP (37): zones (invalid shapes, duplicates, permissions, audit), serviceability incl. other tenant, onboarding + approval checklist, branch outside zone, overlapping hours, menu building, weight pricing rule, discovery (radius, zone, category, search, wildcards, closed hours, pause), menu availability and stock, variant switch-off, soft delete, suspension hides store, cross-merchant 404s and DB triggers, OTC-only, addresses (default, partial edit, ownership, cap) | **37/37 passed** |
| 2026-12-01 | Whole API suite on real Postgres 16 + PostGIS 3.4 + Redis 7 | **151/151 passed** (PGlite + PostGIS: 147 + 4 Redis skipped) |
| 2026-12-01 | Migration on Docker Postgres; `pnpm seed:demo` run twice (row counts unchanged); live API: serviceability, discovery of the 4 stores with distances and next opening, grocery menu with per-kg pricing | Pass |
| 2026-12-01 | `@trekk/domain` surge windows: local time, highest overlapping multiplier, Saturday-night into Sunday, 1x-3x bounds | **4/4 passed** (domain total 59/59) |
| 2026-12-01 | Cart + pricing + promotions + quotes over HTTP (32): one active cart per branch (API and unique index), privacy (other customer, other tenant, anonymous), option min/max, duplicates, switched-off and foreign options, merging, edits, stock caps, catalogue changes flagged (stock, soft delete, option off, price change), per-kg pricing, small-order fee, no pricing rule, rule permissions and audit, empty cart, other people's addresses, outside zone and radius, closed, paused, after hours, minimum order, exact fee arithmetic, immutable hashed quote (owner and API role), zone rule and lunch surge, estimate fallback label, promo creation and validation, percent cap, merchant-funded free delivery with VAT, minimum spend not met, wrong store, expired, unknown, per-customer limit, budget, switch-off, guess rate limit, abandon | **32/32 passed** |
| 2026-12-01 | Routing (8): estimate maths, Google request shape (key in header, field mask), no route, fallback on error/HTTP 403/timeout, cache TTL and estimate not cached; env: production needs Google + key | **8/8 + 2 env passed** |
| 2026-12-01 | Whole API suite on real Postgres 16 + PostGIS 3.4 + Redis 7 | **191/191 passed** (PGlite + PostGIS: 187 + 4 Redis skipped). Repo typecheck 8/8 |
| 2026-12-01 | Migration on Docker Postgres; seed run twice (2 pricing rules, 3 codes, stable); live API as the demo customer: SMS sign-in, address, protein choice enforced, store closed before 08:00 refused (BRANCH_CLOSED), then quotes after opening: Mama Put 2 x jollof + WELCOME10 = ₦6,567.50, FreshMart 2 kg tomatoes = ₦3,806.25 (both checked by hand); OTP limit refused a 4th code | Pass |
| 2026-12-01 | Orders + payments over HTTP (27): Paystack keys (permissions, live refused, encrypted, never echoed or audited), card checkout (Idempotency-Key, replay, quote reuse), unpaid orders hidden from the store, webhook signature / unknown tenant / missing keys, charge.success via verify once (duplicate acknowledged, outbox versions), amount mismatch refused, customer verify then late webhook, declined card + retry with new reference, provider down + 30-minute window, privacy, expired / foreign / stale quotes, closed store, COD (immediate, cap, switch, store setting), promo switched off after quote, redemption written and released on cancel, cash cancel, paid cancel → Paystack refund → refund.processed → REFUNDED, late payment after cancel refunded, merchant accept/prepare/ready, cancel blocked after accept, other merchant 404, reject with reason + refund + audit, ops list, sequential numbers, total CHECK, append-only history, delete denied, one pending payment | **27/27 passed** (3 repeated runs) |
| 2026-12-01 | Whole API suite on real Postgres 16 + PostGIS 3.4 + Redis 7 | **218/218 passed** (PGlite + PostGIS: 214 + 4 Redis skipped). Repo typecheck 8/8 |
| 2026-12-01 | Live API on Docker: card refused without keys (PAYMENTS_NOT_CONFIGURED); demo customer cash order #100001 (₦7,167.50, checked by hand) straight to ORDER_PLACED; same Idempotency-Key returned the same order; merchant owner saw and accepted it; customer cancel then refused | Pass |
| 2026-12-01 | `@trekk/domain` order state machine property test: every state reachable, only REFUNDED terminal; 5,000 random walks of random events by random actors (customers/PSP limited to their events, nothing placed unpaid, no store action on unpaid orders, no pickup before acceptance, no delivery before pickup, refunds only from closed states) | **2/2 passed**, no violations |
| 2026-12-01 | `@trekk/domain` ledger: capture, refund, completion from prepayment; regression for merchant-funded discount larger than the items | **63/63 passed** (domain total) |
| 2026-12-01 | Ledger on Postgres (7): unbalanced, single-entry, zero amount and mixed-currency transactions refused at COMMIT; append-only for the API role and the owner; idempotent posting under retries; owner ids required; **property test: 300 random order lifecycles** (card captured then delivered or refunded, retried webhooks, cash orders) → every transaction and the whole book balance, clearing/prepayment/courier/merchant balances equal the business events | **7/7 passed**. The property test found a real imbalance (merchant-funded free delivery on a tiny order): fixed in `splitOrder` |
| 2026-12-01 | **Phase 3 exit test**: API journey from an empty tenant to ORDER_PLACED with a balanced ledger (9 steps) | **9/9 passed** (PGlite and real Postgres) |
| 2026-12-01 | Whole API suite on real Postgres 16 + PostGIS 3.4 + Redis 7 | **234/234 passed** (PGlite + PostGIS: 230 + 4 Redis skipped). Repo typecheck clean; domain 63, tokens 35, ui-web 9 |
| 2026-12-01 | All 8 migrations on Docker Postgres; re-run | Applied; re-run no-op |
