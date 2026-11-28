# 02 — System Architecture

## 1. Context

```mermaid
flowchart LR
  subgraph Clients
    CA[Customer app<br/>Expo iOS/Android + Next.js web]
    KA[Courier app<br/>Expo Android/iOS]
    MA[Merchant portal + tablet<br/>Next.js PWA]
    OA[Tenant Admin / Ops / Support / Finance<br/>Next.js]
    PC[Platform Console<br/>SaaS owner, Next.js]
  end
  subgraph Core["Backend: NestJS modular monolith"]
    API[REST API /v1<br/>OpenAPI]
    RT[Realtime gateway<br/>Socket.IO]
    WK[Workers<br/>BullMQ: dispatch, notifications,<br/>settlements, webhooks, outbox]
  end
  PG[(PostgreSQL 16<br/>+ PostGIS)]
  RD[(Redis<br/>queues · GEO · locks · pub/sub)]
  S3[(Object storage<br/>S3 / R2 + CDN)]
  CA & KA & MA & OA & PC --> API
  CA & KA & MA & OA --> RT
  API --> PG & RD & S3
  WK --> PG & RD
  RT --> RD
  API -. webhooks .- PSP[Paystack / Flutterwave]
  WK --> MAPS[Google Maps Platform<br/>Places · Geocoding · Routes]
  WK --> SMS[Termii SMS/OTP/WhatsApp<br/>number masking]
  WK --> PUSH[Expo Push → FCM/APNs]
  WK --> MAIL[Email: Resend/SES]
  WK --> KYC[Dojah / Smile ID<br/>NIN · BVN · licence · CAC]
```

One codebase, three process types from the same image: `api`, `realtime`, `worker`. Each scales horizontally and independently.

## 2. Monorepo layout

```
delivery-platform/
├─ apps/
│  ├─ api/                 NestJS. Runs as api | realtime | worker (env ROLE)
│  ├─ customer-mobile/     Expo (white-label via app.config.ts + tenant manifest)
│  ├─ courier-mobile/      Expo
│  ├─ web/                 Next.js: customer web, merchant portal, tenant admin (route groups)
│  └─ platform-console/    Next.js: SaaS owner (separate deploy, separate auth audience)
├─ packages/
│  ├─ domain/              Order/Delivery state machines, money, pricing types (pure TS, shared)
│  ├─ api-client/          Generated from OpenAPI (orval), used by all apps
│  ├─ ui-web/              Design system: Tailwind preset + React components
│  ├─ ui-native/           Design system for React Native (same tokens)
│  ├─ tokens/              Design tokens (JSON → CSS vars / RN theme), overridden per tenant
│  └─ config/              eslint, tsconfig, prettier
├─ infra/                  docker-compose (dev), Terraform (cloud), k8s/ECS manifests
├─ docs/                   This documentation
└─ .github/workflows/      CI/CD
```

Why the merchant portal and tenant admin live in one Next.js app: they share the design system, auth and data tables, and the separate route groups (`/(merchant)`, `/(admin)`) are guarded by role. The Platform Console is a separate app on a separate domain because it crosses tenant boundaries.

## 3. Backend modules (bounded contexts)

| Module | Owns tables | Key responsibilities |
|---|---|---|
| `tenancy` | tenants, tenant_domains, tenant_settings, plans, subscriptions | Tenant resolution, branding, config cascade, SaaS billing |
| `identity` | users, sessions, otp_challenges, devices, roles, permissions, role_assignments | Auth (OTP, password, OAuth), RBAC + resource policies |
| `geo` | countries, cities, delivery_zones, addresses | Zones (PostGIS polygons), geocoding cache, routing facade |
| `merchants` | merchants, merchant_branches, merchant_documents, opening_hours | Onboarding, approval, store settings |
| `catalog` | product_categories, products, product_variants, option_groups, options, inventory | Menus/catalogues, stock, availability schedules |
| `cart` | carts, cart_items | Persistent carts, validation |
| `pricing` | pricing_rules, tax_rules, commission_rules, price_quotes | Quote engine (pure functions in `packages/domain`) |
| `promotions` | promotions, promo_redemptions, referrals, loyalty_accounts | Eligibility, budgets, funding source |
| `orders` | orders, order_items, order_status_history | Order state machine, cancellation policy |
| `payments` | payments, refunds, payment_methods, webhook_events, provider_transactions | PSP adapters, idempotency, webhooks |
| `couriers` | courier_profiles, courier_vehicles, courier_documents, kyc_checks, courier_sessions | Onboarding, KYC, availability, performance stats |
| `dispatch` | deliveries, delivery_orders, dispatch_offers, courier_assignments, delivery_status_history | Matching, offers, batching, reassignment |
| `tracking` | courier_locations (partitioned) | Ingest GPS, fan-out, retention |
| `ledger` | ledger_accounts, ledger_entries, ledger_transactions | Double-entry postings for every money movement |
| `settlements` | merchant_settlements, courier_earnings, courier_payouts, cash_remittances | Periodic statements and payouts |
| `notifications` | notification_templates, notifications, campaigns | Push/SMS/email/WhatsApp, templating, preferences |
| `messaging` | conversations, messages, masked_numbers | Order chat, call masking |
| `reviews` | reviews | Ratings for merchants, couriers, items |
| `support` | support_tickets, ticket_messages, disputes | Ticketing, SLAs, linked refunds |
| `audit` | audit_logs | Append-only log of sensitive actions |
| `platform` | feature_flags, system settings | Flags with tenant/country/city targeting |

**Module rules:** a module only writes its own tables. Cross-module reads go through the owning module's service interface. Cross-module reactions go through domain events (outbox). This keeps extraction into separate services possible.

## 4. Multi-tenancy

- **Isolation:** shared database, `tenant_id uuid not null` on every tenant-scoped table, composite indexes led by `tenant_id`, and **Postgres Row-Level Security** policies using `current_setting('app.tenant_id')`, set per transaction by the request context. Even a buggy query cannot read across tenants.
- **Resolution:** web uses Host header → `tenant_domains` (e.g. `order.jinoexpress.com`, `admin.jinoexpress.com`). Mobile sends `X-Tenant` with the tenant slug baked into the build, verified against the JWT `tid` claim.
- **Config cascade:** platform default → tenant → country → city → zone → merchant. Resolved by `ConfigService.get(key, scope)` and cached in Redis with event-driven invalidation.
- **Secrets per tenant** (PSP keys, SMS keys) are envelope-encrypted with KMS. They are never returned by any API after being saved, only "test connection" results.
- **Platform staff access** to tenant data is break-glass only: time-boxed, reason required, audited, visible to the tenant.
- **White-label apps:** a `tenant manifest` (name, bundle IDs, icons, colours, API URL) drives `app.config.ts`. An EAS build pipeline per tenant submits to the tenant's own store accounts (decision Q2).

## 5. Order and Delivery state machines

Implemented once in `packages/domain` as transition tables. The API enforces them: every transition is `transition(entity, event, actor)`, runs in one DB transaction with `SELECT … FOR UPDATE`, checks the guard and the actor's permission, writes the history row (from, to, actor, reason, timestamp) and an outbox event. There is no endpoint that sets a status directly.

### 5.1 Order

```mermaid
stateDiagram-v2
  [*] --> PAYMENT_PENDING: checkout (quote locked)
  PAYMENT_PENDING --> PAYMENT_CONFIRMED: PSP webhook / COD
  PAYMENT_PENDING --> PAYMENT_FAILED: decline / timeout
  PAYMENT_FAILED --> PAYMENT_PENDING: retry
  PAYMENT_CONFIRMED --> ORDER_PLACED: auto (scheduled: at release time)
  ORDER_PLACED --> MERCHANT_ACCEPTED
  ORDER_PLACED --> MERCHANT_REJECTED: reject / acceptance timeout
  MERCHANT_ACCEPTED --> PREPARING
  PREPARING --> READY_FOR_PICKUP
  READY_FOR_PICKUP --> ORDER_PICKED_UP: delivery.picked_up
  ORDER_PICKED_UP --> DELIVERED: delivery.completed
  ORDER_PICKED_UP --> DELIVERY_FAILED: delivery.failed
  ORDER_PLACED --> CUSTOMER_CANCELLED
  MERCHANT_ACCEPTED --> CUSTOMER_CANCELLED: policy fee
  MERCHANT_ACCEPTED --> MERCHANT_CANCELLED
  PREPARING --> MERCHANT_CANCELLED
  MERCHANT_REJECTED --> REFUND_PENDING
  CUSTOMER_CANCELLED --> REFUND_PENDING
  MERCHANT_CANCELLED --> REFUND_PENDING
  DELIVERY_FAILED --> REFUND_PENDING
  REFUND_PENDING --> REFUNDED
  DELIVERED --> DISPUTED
  DISPUTED --> REFUND_PENDING
  DISPUTED --> DELIVERED: resolved, no refund
```
`CART_CREATED` and `CHECKOUT_INITIATED` live on `carts.status`. Refund states are only entered when money was actually captured (COD orders skip them).

### 5.2 Delivery (one courier job; may carry 1–N orders)

```mermaid
stateDiagram-v2
  [*] --> COURIER_ASSIGNMENT_PENDING: dispatch trigger
  COURIER_ASSIGNMENT_PENDING --> COURIER_ASSIGNED: offer accepted
  COURIER_ASSIGNED --> COURIER_ASSIGNMENT_PENDING: courier cancels / goes offline / ops unassigns
  COURIER_ASSIGNED --> COURIER_ARRIVED_AT_PICKUP
  COURIER_ARRIVED_AT_PICKUP --> ORDER_PICKED_UP: order code verified
  ORDER_PICKED_UP --> IN_TRANSIT
  IN_TRANSIT --> COURIER_ARRIVED_AT_DESTINATION
  COURIER_ARRIVED_AT_DESTINATION --> DELIVERED: proof (OTP / photo / ID)
  COURIER_ARRIVED_AT_DESTINATION --> DELIVERY_FAILED: unreachable after wait timer
  IN_TRANSIT --> DELIVERY_FAILED: incident
  DELIVERY_FAILED --> RETURNING_TO_MERCHANT
  RETURNING_TO_MERCHANT --> RETURNED
```
`COURIER_CANCELLED` is recorded as a history event on the delivery (the order is not cancelled; it goes back to assignment). The **customer tracking stage** is a pure function of (order.status, delivery.status), so every app shows the same thing.

## 6. Dispatch engine

**Trigger time:** not at order placement and not at "ready". The trigger is `ready_at_estimate − courier_eta_buffer`, recomputed when the merchant updates prep time. A BullMQ delayed job fires it, and an immediate trigger is used if couriers are scarce.

**Pipeline per delivery:**
1. **Candidates**: Redis `GEOSEARCH` within the configurable radius (expanding rings: 2 → 4 → 7 km) of the pickup, filtered by: online, not suspended, zone allowed, vehicle class ≥ size class, vehicle allowed in the zone (e.g. Lagos motorcycle restriction areas), COD float under its limit, location fresh (< 60 s), capacity left.
2. **Road ETA**: Google Routes `computeRouteMatrix` for the top ~25 by straight-line distance. Results are cached by H3 cell pair + time bucket to control cost.
3. **Score** (lower is better; weights per tenant/city in `dispatch_config`):
   `score = w_eta·|eta_to_pickup − time_until_ready|⁺ + w_wait·courier_wait_at_merchant + w_load·active_jobs + w_accept·(1 − acceptance_rate_7d) − w_idle·minutes_idle + w_detour·batch_detour_min`
   Nearest courier is only one input. Idle-time fairness spreads work across the fleet.
4. **Offer**: sequential to the best candidate with a 30 s timeout (configurable). Decline or timeout goes to the next. After N failures the radius widens. After M failures the delivery is flagged as *unassigned* in the ops centre and incentive boost rules may apply.
5. **Accept** is atomic. The delivery row is locked (`FOR UPDATE`), the offer must be `PENDING` and unexpired, and a unique partial index `courier_assignments(delivery_id) WHERE active` plus a Redis lock on the courier prevent double assignment. Late accepts get "offer expired".

**Batching:** when a new order's pickup is the same merchant (or within X m) and drop-offs are compatible, it is added to an existing unpicked delivery if the extra detour is below the threshold and the first order's promised ETA is not breached. Stop order is solved by brute force for ≤ 4 stops (small enough to be exact).

**Re-dispatch:** courier offline > 90 s during an active job alerts ops, and after a second threshold the delivery is auto-unassigned and re-dispatched (only before pickup). After pickup, ops handles it manually.

**Testing:** the engine is a pure scoring core plus adapters, so it is unit-tested with deterministic fixtures and simulated with a synthetic Lagos fleet (load test harness).

## 7. Real-time

- **Transport:** Socket.IO (WebSocket with long-polling fallback for bad networks) on `realtime` pods, with the Redis adapter for multi-pod fan-out. Auth via a short-lived JWT on connect.
- **Rooms:** `order:{id}` (customer, merchant, courier, ops), `merchant_branch:{id}`, `courier:{id}`, `ops:{tenant}:{city}`.
- **Events** come from the outbox. Each carries `{eventId, type, entityId, version, occurredAt, payload}`. `version` is the entity's monotonically increasing version, so clients drop stale or duplicate events and request a REST resync on a gap.
- **Reconnect:** clients send their last seen version per entity, and the server replays the missing events or tells the client to refetch.
- **GPS ingest:** the courier app batches points (adaptive: 4 s when moving on an active job, 15 s when online and idle, off when offline; distance filter 10 m), sends them over the socket (REST fallback when offline-queued), stores them in Redis GEO (live) and appends to a monthly-partitioned `courier_locations` (history, 90-day retention). Customers only receive their own courier's position, and only during an active delivery. Freshness ("updated 12 s ago") is shown everywhere.
- **Push** (Expo → FCM/APNs) duplicates critical events for backgrounded apps. Merchant tablets also get an SMS fallback if a new order is unacknowledged after 60 s.

## 8. Payments and ledger

- **Adapters:** `PaymentProvider` interface (`initialize`, `verify`, `refund`, `transfer`, `verifyWebhook`). Paystack is implemented first, Flutterwave second. Each tenant uses its own keys (Q1).
- **Flow:** checkout creates `payments(status=initialized, idempotency_key)` → client completes the PSP-hosted flow (Paystack Popup / redirect / USSD / bank transfer). **No card data touches our servers.** → webhook (signature HMAC-SHA512 verified, stored raw in `webhook_events` with a unique `(provider, provider_event_id)`) → payment confirmed → order transition. A reconciliation job calls `verify` for payments stuck > 10 min.
- **Saved cards:** stored as the PSP `authorization_code` only, plus brand/last4/expiry for display.
- **Ledger:** every money event posts one balanced `ledger_transaction`. Example for a ₦10,000 card order with ₦1,500 delivery, ₦300 service fee and ₦500 tip, 20% commission:
  - Dr PSP clearing 12,300 / Cr merchant payable 8,000, Cr platform commission revenue 2,000, Cr courier payable (delivery share) 1,500 [split configurable], Cr service fee revenue 300 (VAT split out), Cr courier tips payable 500.
  - COD: Dr courier cash held 12,300 instead of PSP clearing.
- **Settlements:** a scheduled job per tenant (daily or weekly) creates statements from ledger balances and triggers PSP transfers (payouts) with idempotency keys. Payout webhooks then post the settled entries.
- **Idempotency everywhere:** `Idempotency-Key` header on all mutating client calls (stored 24 h in `idempotency_keys` with the response), unique constraints on provider references, and de-duplication of outbox consumers by `eventId`.

## 9. Security architecture

- **Auth:** phone + OTP (primary in Nigeria), email + password (Argon2id), Google/Apple sign-in. Access JWT (10 min) + rotating refresh token (stored hashed, device-bound, reuse detection revokes the whole family). Admin users require TOTP 2FA.
- **Authorization:** `@Can('order.refund', resource)`. Permissions come from the role, plus resource policies (a merchant can only touch its own branches, a courier only its assigned deliveries, refunds above a role limit need finance) and RLS for tenant scoping.
- **Rate limits:** per IP + per account + per phone for OTP (e.g. 3/10 min, 10/day), login, promo validation and quote endpoints. Done in Redis.
- **Input:** DTO validation (class-validator / zod), parameterised queries only (Prisma/Kysely), output encoding, strict CSP on web, CSRF tokens for cookie-authenticated web sessions.
- **Uploads:** pre-signed S3 PUT with content-type and size limits, an AV scan worker (ClamAV) before a document is marked available, private bucket for KYC documents (signed GET, 5 min).
- **Data:** TLS 1.2+ everywhere, RDS encryption at rest, PII columns (NIN, BVN, bank account) encrypted at application level, secrets in AWS Secrets Manager, never in frontend bundles.
- **Audit:** append-only `audit_logs` (actor, tenant, action, entity, before/after diff, IP, user agent). DB role has insert-only rights, with hash chaining for tamper evidence.

## 10. Infrastructure (production)

AWS eu-west-2 (Q7): ECS Fargate (api, realtime, worker), RDS PostgreSQL Multi-AZ + PITR, ElastiCache Redis, S3 + CloudFront, ALB with sticky sessions for Socket.IO, WAF, Secrets Manager, KMS. Observability: OpenTelemetry → Grafana Cloud (logs, metrics, traces) + Sentry (apps and API). CI: GitHub Actions (lint, typecheck, test, migration check, build, deploy staging on merge to main, production on tag with manual approval). EAS for mobile builds and OTA updates. Environments: local (docker-compose), staging, production.

## 11. Technology choices

| Concern | Choice | Alternative considered |
|---|---|---|
| ORM / queries | **Prisma** for schema and migrations, **Kysely** for complex/geo queries | TypeORM: weaker types and migration story |
| Validation | zod schemas shared via `packages/domain` + nestjs-zod | class-validator: not shareable with frontends |
| Queues | BullMQ | SQS: an extra moving part at this stage |
| Maps | Google Maps Platform | Mapbox has better pricing but weaker Lagos POI/Places data. Revisit with self-hosted OSRM for ETA cost at scale |
| Web UI | Next.js 15, Tailwind, Radix primitives (shadcn-style, owned code), TanStack Query/Table, MapLibre GL for ops maps | — |
| Mobile | Expo SDK (latest), expo-location background task, react-native-maps, MMKV offline store | Flutter: would split the TypeScript codebase |
