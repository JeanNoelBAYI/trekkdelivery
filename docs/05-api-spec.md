# 05 — API Specification (v1 contract outline)

The machine-readable contract is generated from code (NestJS `@Contract` + zod → OpenAPI 3.1), served at `/v1/openapi.json` and committed as [`docs/api/openapi.json`](api/openapi.json). `@trekk/api-client` is generated from it. This document fixes the conventions and the endpoint surface, so frontend and backend can work in parallel.

## 1. Conventions
- Base: `https://api.{tenant-domain}/v1`, or the shared `https://api.<platform>/v1` with `X-Tenant: <slug>`.
- Auth: `Authorization: Bearer <access JWT>` (claims: `sub`, `tid`, `roles`, `scopes`, `mid` merchant, `cid` courier). Web admin uses httpOnly cookie + CSRF token.
- Every mutating request accepts `Idempotency-Key` (required on checkout, payments, refunds, payouts, offer accept, status transitions).
- Errors are RFC 9457 `application/problem+json`: `{type, title, status, code, detail, errors[]}`, with stable `code`s such as `ORDER_INVALID_TRANSITION`, `QUOTE_EXPIRED`, `OFFER_EXPIRED`, `OUT_OF_ZONE`.
- Pagination is cursor-based: `?cursor=&limit=` → `{data, nextCursor}`. Filtering is `?status=…&from=…`.
- Money: `{amount: 1250000, currency: "NGN"}` (minor units). Times are ISO-8601 UTC.
- Versioning: URL major version. Additive changes are non-breaking. Breaking changes need a new major plus a 6-month deprecation (`Sunset` header).
- Every endpoint declares a permission (`@Can`). Every endpoint without one fails CI (lint rule).

## 2. Endpoints by module

`[C]` customer · `[K]` courier · `[M]` merchant · `[A]` tenant admin/ops/support/finance · `[P]` platform console · `[S]` system/webhook

### Auth & identity
Status: ✅ = implemented and tested (Phase 2a), ⏳ = later.
```
✅ POST   /auth/otp/request      [public] {phone} → 202 {sentTo (masked), expiresAt}. Same answer for unknown numbers
✅ POST   /auth/otp/verify       [public] {phone, code, deviceId?} → tokens. First verification creates a customer
✅ POST   /auth/login            [public] {identifier (email|phone), password, totp?, deviceId?} → tokens | 401 MFA_REQUIRED
✅ POST   /auth/refresh          [public] {refreshToken} → tokens (rotated; roles re-read)
✅ POST   /auth/logout           session.manage.own → 204
✅ GET    /auth/sessions         session.manage.own → {data: [{id, deviceId, authLevel, lastRefreshedAt, expiresAt, current}]}
✅ DELETE /auth/sessions/{id}    session.manage.own → 204 | 404 (not yours)
✅ POST   /auth/totp/enroll      me.update → {secret, otpauthUri}
✅ POST   /auth/totp/confirm     me.update {code} → {accessToken, accessTokenExpiresAt, roles} (session upgraded to MFA)
✅ GET    /me · PATCH /me        me.read / me.update {displayName?, locale?} (unknown fields → 400)
✅ POST   /me/password           me.update {currentPassword?, newPassword} → 204, signs out other devices
⏳ POST   /auth/oauth/{google|apple}                      [public]
⏳ POST   /auth/password/forgot · /auth/password/reset    (needs email delivery)
✅ POST /me/delete {confirm: "DELETE"} (NDPA erasure: pseudonymises the account, keeps orders/ledger 7 years; refused while an order is in progress) · ✅ GET /me/export (JSON) · ✅ GET|PUT /me/privacy (marketing consent, retention notice)
✅ GET|POST /me/addresses · PATCH|DELETE /me/addresses/{id}   me.read / me.update (pin required, live `serviceable`, one default, max 20 → ADDRESS_LIMIT)
⏳ POST   /me/devices                                     push token registration
```
**Tokens response:** `{tokenType, accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt, user, mfaEnrollmentRequired, withheldRoles}`. Access token: 10 minutes. Refresh token: 30 days sliding, never past 90 days from the login.

**Staff roles** (ops, support, finance, marketing, super admin, and every tenant-custom role) are only granted to sessions proven with password + authenticator code. A password-only or OTP session gets the user's other roles; `withheldRoles` lists the rest and `mfaEnrollmentRequired` tells the app to start TOTP setup.

**Errors:** `INVALID_CREDENTIALS` (identical for unknown account and wrong password), `MFA_REQUIRED`, `TOTP_INVALID`, `ACCOUNT_SUSPENDED`, `OTP_INVALID`, `OTP_LOCKED`, `REFRESH_INVALID`, `REFRESH_REUSED`, `REFRESH_CONCURRENT`, `RATE_LIMITED` (+ `Retry-After`), `CURRENT_PASSWORD_INVALID`, `VALIDATION_FAILED`.

### Geo
```
✅ GET   /geo/serviceability?lat&lng          [public] → {serviceable, zone, city}
✅ GET   /geo/areas                           [public] active delivery areas with a point inside each (address picker; no polygons)
✅ GET|POST /admin/cities                     config.manage
✅ GET|POST /admin/zones · PATCH /admin/zones/{id}   config.manage (GeoJSON Polygon/MultiPolygon → ZONE_AREA_INVALID, NAME_TAKEN)
```

### Discovery & catalogue
```
✅ GET  /merchants?lat&lng&category&q&limit   [public] stores whose branch reaches the point inside an active zone; orderable first
✅ GET  /merchants/{id}?lat&lng               [public] branches with open state and deliversToPoint
✅ GET  /branches/{id}/catalog                [public] sections → products → variants (Money), option groups, availability
⏳ GET  /discovery/feed?lat&lng               [C] banners, featured, recommended, recent (Phase 4)
⏳ POST /me/favorites · DELETE /me/favorites/{id}
```
Money is always `{amount, currency}` in minor units (kobo). Branch `status`: `{orderable, closesAt, opensAt, pausedUntil}`, computed in the city time zone.

### Merchant portal (scoped to the caller's merchants; others answer 404)
```
✅ GET   /merchant/merchants                          merchant.read.own
✅ PATCH /merchant/branches/{id}                      merchant.update.own {isOpen, pausedUntil, prepTimeMin, deliveryRadiusM, minOrder, acceptsCod}
✅ PUT   /merchant/branches/{id}/hours                merchant.update.own {slots[]} (overlaps → 400)
✅ PUT   /merchant/branches/{id}/inventory/{variantId}   catalog.manage.own {available, qty?}
✅ GET   /merchant/merchants/{id}/catalog             catalog.manage.own (incl. hidden items)
✅ POST  /merchant/merchants/{id}/categories · PATCH /merchant/categories/{id}
✅ POST  /merchant/merchants/{id}/option-groups · PUT /merchant/option-groups/{id}
✅ POST  /merchant/merchants/{id}/products · PATCH|DELETE /merchant/products/{id}   (SOLD_BY_WEIGHT_NOT_ALLOWED, CATALOG_REFERENCE_INVALID)
```

### Admin: merchants
```
✅ GET  /admin/merchants?status&category      merchant.read.any
✅ POST /admin/merchants                      merchant.approve (draft + owner by phone)
✅ POST /admin/merchants/{id}/branches        merchant.approve (BRANCH_OUTSIDE_CITY)
✅ POST /admin/merchants/{id}/status          merchant.approve {status, reason} (MERCHANT_STATUS_INVALID, MERCHANT_NOT_READY)
```

### Cart, quote, checkout
```
✅ GET    /carts · POST /carts {branchId}                 [C] cart.manage.own; POST is get-or-create (one active cart per branch)
✅ GET    /carts/{id} · DELETE /carts/{id} (abandon)      lines priced at current catalogue, per-line issues, canCheckout
✅ POST   /carts/{id}/items · PATCH|DELETE /carts/{id}/items/{itemId}   (CART_ITEM_INVALID, CART_FULL, CART_NOT_ACTIVE)
✅ POST   /carts/{id}/promo {code} · DELETE /carts/{id}/promo           (PROMO_INVALID; 10 tries / 10 min)
✅ POST   /carts/{id}/quote {addressId, tip}               → immutable price_quote, expires 10 min
       (CART_EMPTY, CART_HAS_ISSUES, BRANCH_CLOSED, OUT_OF_ZONE, OUT_OF_DELIVERY_RANGE, BELOW_MINIMUM_ORDER,
        PRICING_NOT_CONFIGURED, ROUTE_UNAVAILABLE). scheduledFor: later (scheduled orders not in v1 core)
✅ POST   /orders {quoteId, paymentMethod: card|cod, instructions}  order.place, Idempotency-Key required
       → Order with payment {authorizationUrl, accessCode} (card) or ORDER_PLACED at once (cod)
       (QUOTE_EXPIRED, QUOTE_USED, QUOTE_STALE, CART_HAS_ISSUES, BRANCH_CLOSED, PROMO_NO_LONGER_VALID, COD_NOT_AVAILABLE, PAYMENTS_NOT_CONFIGURED)
✅ POST   /orders/{id}/payment/retry      within 30 minutes of ordering (PAYMENT_WINDOW_CLOSED)
✅ POST   /orders/{id}/payment/verify     re-reads Paystack; safe to repeat
```

### Orders
```
✅ GET  /orders · GET /orders/{id}                               [C] own orders only, with `actions`
GET  /orders/{id}/tracking                                      [C] Phase 5
✅ POST /orders/{id}/cancel {reason?}                             [C] before the store accepts; full refund (ORDER_CANCEL_NOT_ALLOWED after)
GET  /orders/{id}/cancel-preview                                [C] refund amount
✅ POST /orders/{id}/review                                    [C] store rating after DELIVERED, once; rider rating with Phase 5
✅ GET  /merchants/{id}/reviews                                [public] rating + recent reviews (no customer details)
POST /orders/{id}/substitutions/{itemId}/respond                [C]
# merchant
✅ GET  /merchant/orders?status&branchId · GET /merchant/orders/{id}   [M] own stores; unpaid card orders hidden
✅ POST /merchant/orders/{id}/transition {event: merchant_accept|merchant_reject|start_preparing|mark_ready|merchant_cancel, reason}
     reject/cancel need a reason, refund in full, audited. (prepMinutes on accept: later)
✅ POST /merchant/orders/{id}/items/{itemId}/unavailable {action: substitute|refund, substituteVariantId?}  (partial refund; same-or-cheaper substitute)
POST /merchant/orders/{id}/handover {courierCode}   (replaced: the courier types the store's pickup code, T28)
# admin
✅ GET  /admin/orders?status&branchId&limit                      [A] order.read.any (search, city, dates: Phase 7)
GET  /admin/orders?q&city&merchant&from&to                       [A]
GET  /admin/orders/{id}  (+timeline, payments, delivery, audit)
POST /admin/orders/{id}/transition {event, reasonCode, note}    [A] permissioned, audited
POST /admin/orders/{id}/refunds {amount, reason}                [A] limit from role
```

### Accounts, notifications, address search, banks (Phase 8)
```
✅ POST /auth/password/forgot {email} (202, same answer for unknown emails) · POST /auth/password/reset {token, password} · POST /auth/invites/accept {token, password}
✅ PUT|DELETE /me/push-token {pushToken, platform} · GET /me/notifications
✅ GET  /geo/places/autocomplete?q&sessionToken&lat&lng · GET /geo/places/{placeId}?sessionToken · GET /geo/reverse?lat&lng   (signed in; each answer includes "do we deliver there")
✅ GET  /banks · POST /banks/resolve {bankCode, accountNumber}
```

### Couriers & dispatch
Built in Phase 5 (✅). The original outline is kept below for the parts still to come.
```
✅ POST /courier/application                          [K] apply (identity check; ops approves); any signed-in user
✅ GET  /courier/me                                   [K] profile, status, cash held and cash limit
✅ PUT  /courier/availability {online, location}      [K] offline refused during a job; declines a live offer
✅ POST /courier/location {points[]}                  [K] GPS batch (history + live position)
✅ GET  /courier/offers/current                       [K] live offer: earning, tip, cash, pickup; no customer address
✅ POST /courier/offers/{id}/response {accept}        [K] atomic; late → OFFER_EXPIRED
✅ GET  /courier/jobs · GET /courier/jobs/{id}        [K] jobs in progress, full details once accepted
✅ POST /courier/jobs/{id}/steps {step, code?, reason?} [K] arrived_pickup · picked_up (store code) · arrived_dropoff · delivered (customer code) · failed · release
✅ GET  /courier/earnings                             [K] today, 7 days, unpaid balance, cash held, recent jobs
✅ GET  /admin/couriers?status · POST /admin/couriers/{id}/status {approved|rejected|suspended, reason}
✅ POST /admin/couriers/{id}/cash-remittances         [A finance] cash handed in (ledger)
✅ GET|PUT /admin/dispatch/settings                   [A config] offer timeout, radius, job limit, cash float cap, courier pay, commission
✅ GET  /admin/dispatch/unassigned · POST /admin/dispatch/deliveries/{id}/assign {courierId, reason}
✅ GET  /orders/{id} → courierJob {status, courier, location (customer, live only), dropoffCode (customer), pickupCode (store)}
Later: documents and licence upload, incidents/SOS, payouts and withdrawals, stats, live ops map, unassign/reassign after pickup, per-city dispatch config
```

#### Original outline
```
POST /courier/applications · PATCH /courier/applications/me     [K] onboarding steps
POST /courier/documents (→ pre-signed upload) · POST /courier/kyc/{nin|bvn|licence}
POST /courier/online {zoneIds, vehicleId} · POST /courier/offline
POST /courier/locations  [{lat,lng,at,acc,speed,heading,battery}]  (REST fallback for socket)
GET  /courier/offers/current
POST /courier/offers/{id}/accept · /decline {reason}            Idempotency-Key
GET  /courier/deliveries/active · GET /courier/deliveries/{id}
POST /courier/deliveries/{id}/arrived-pickup · /picked-up {orderCodes[]}
POST /courier/deliveries/{id}/arrived-destination · /complete {otp|photoKey|idCheck}
POST /courier/deliveries/{id}/fail {reasonCode, photoKey}
POST /courier/deliveries/{id}/cancel {reasonCode}
POST /courier/incidents · POST /courier/sos
GET  /courier/earnings?period · /courier/payouts · POST /courier/payouts (withdraw)
GET  /courier/stats
# admin
GET  /admin/couriers?status · GET /admin/couriers/{id} · POST /admin/couriers/{id}/{approve|reject|suspend|reactivate}
GET  /admin/live?city  (snapshot for the ops map, then the socket stream)
POST /admin/deliveries/{id}/assign {courierId} · /unassign · /reassign
GET|PUT /admin/dispatch-config?city
```

### Merchants (self-service + admin)
```
✅ POST /merchant/applications [any signed-in user] · ✅ GET /merchant/merchants/{id}/application · ✅ GET|PUT /merchant/merchants/{id}/bank (sealed; PSP name check later) · documents later
GET|PATCH /merchant/branches/{bid}  (hours, pause, radius, min order, prep time, COD)
CRUD /merchant/categories · /merchant/products · /variants · /option-groups
PATCH /merchant/branches/{bid}/inventory  (bulk availability/stock)
✅ POST /merchant/merchants/{id}/catalog/import {csv, dryRun} (CSV)
✅ GET /merchant/merchants/{id}/dashboard?days · ✅ GET /merchant/merchants/{id}/statement?from&to (ledger; CSV built in the portal) · settlements and PDF statements later
GET  /admin/merchants · POST /admin/merchants/{id}/{approve|reject|suspend|reactivate}
✅ PUT  /admin/merchants/{id}/commission {commissionBps|null}
```

### Finance
```
✅ GET  /admin/ops/live                              [A ops] orders in progress with delay reasons, unassigned jobs, riders online
✅ GET  /admin/orders/{id} · POST /admin/orders/{id}/cancel {reason} · POST /admin/orders/{id}/refund {reason, amount?} (compensation after delivery)
✅ POST /admin/dispatch/deliveries/{id}/reassign {reason, courierId?} (also after pickup)
GET  /admin/finance/overview?period            [A finance]
✅ GET  /admin/ledger/trial-balance                 [A finance] finance.read: every account, debits, credits, balance; balanced flag
✅ GET  /admin/ledger/orders/{id}                    [A finance] transactions and entries for one order
GET  /admin/ledger/accounts/{id}/entries
✅ GET|POST /admin/finance/payout-batches {kind: merchant|courier}   [A finance] settlement.run to create; net amounts from the ledger
✅ GET  /admin/finance/payout-batches/{id} · POST …/{id}/approve (maker-checker: not the creator; Paystack transfers) · POST …/{id}/cancel
✅ GET  /admin/finance/reconciliation                  [A finance] payout records vs ledger; PSP statement matching later
GET  /admin/reports/{type}.csv
```

### Marketing, support, notifications
```
✅ GET|POST /admin/promotions · PATCH /admin/promotions/{id}   promotion.manage (percent | fixed | free_delivery; platform | merchant | split funding; dates, budget, per-customer limit; PROMO_CODE_TAKEN)
CRUD /admin/campaigns · /admin/segments · /admin/banners · /admin/featured
POST /admin/campaigns/{id}/send
✅ POST /support/tickets [C] · ✅ GET /support/tickets · ✅ GET /support/tickets/{id} · ✅ POST /support/tickets/{id}/messages (customers; courier and merchant with their apps)
GET  /admin/tickets?queue · PATCH /admin/tickets/{id} · POST /admin/tickets/{id}/notes (internal)
POST /admin/disputes/{id}/resolve {outcome, refundAmount?}
```

### Tenant super admin
```
✅ GET  /admin/integrations · PUT /admin/integrations/{termii|dojah} (checked before saving, write-only) · DELETE /admin/integrations/{termii|dojah} · POST /admin/integrations/sms/test
✅ GET|POST /admin/staff · POST /admin/staff/{id}/invite (new link) · POST /admin/staff/{id}/authenticator/reset {reason}   staff.manage
```
```
CRUD /admin/roles · /admin/staff (invite) · /admin/cities · /admin/zones (GeoJSON)
✅ GET|PUT /admin/pricing-rules · DELETE /admin/pricing-rules/{id}   config.manage (scope: tenant default, city or zone; surge windows; PRICING_DEFAULT_REQUIRED)
CRUD /admin/tax-rules · /admin/commission-rules · /admin/settings
✅ PUT  /admin/integrations/paystack {secretKey, publicKey}   integration.manage, write-only, test keys only until go-live
✅ GET|PUT /admin/payments/settings {codEnabled, codMaxOrder}   integration.manage
PUT  /admin/integrations/{sms|email|maps} (write-only secrets) · POST …/test
GET  /admin/audit-logs?actor&entity&action · GET|PUT /admin/feature-flags
✅ PUT  /admin/branding (config.manage) · /admin/legal-pages later
```

### Platform console
```
✅ GET  /platform/health/providers (platform.read) · calls, failures, retries, circuit state per provider
✅ GET|POST /platform/tenants (platform tenant only; first super admin with a one-time password) · ✅ POST /platform/tenants/{id}/status {active|suspended, reason}
CRUD /platform/plans · GET /platform/billing/invoices
GET|PUT /platform/feature-flags · GET /platform/health · GET /platform/audit-logs
POST /platform/tenants/{id}/break-glass {reason, durationMin}
POST /platform/tenants/{id}/mobile-builds
```

### Webhooks
```
✅ POST /webhooks/paystack/{tenantSlug}   HMAC-SHA512 x-paystack-signature, raw body; charge.success, refund.processed, refund.failed
POST /webhooks/flutterwave/{tenantSlug}   verif-hash
POST /webhooks/termii · /webhooks/kyc/{provider}
```
All webhooks: verify the signature → store in `webhook_events` (unique id) → return 200 → process asynchronously → re-fetch the authoritative state from the provider before acting.
v1 note: Paystack events are processed inline (verify call included) before answering; a failure answers 5xx so Paystack retries, and an event already processed is acknowledged without effect. Moves to the worker with the outbox publisher.

## 3. Real-time event catalogue (Socket.IO)

Envelope: `{eventId, type, entity, entityId, version, occurredAt, payload}`

| Event | Rooms | Payload highlights |
|---|---|---|
| `order.created` | merchant_branch, ops | order summary. Merchant tablet rings |
| `order.status_changed` | order, merchant_branch, ops | from, to, trackingStage, eta |
| `order.item_unavailable` | order | substitution options |
| `payment.status_changed` | order | status |
| `refund.status_changed` | order | amount, status |
| `delivery.offer` | courier | offer, expiresAt (only that courier) |
| `delivery.offer_revoked` | courier | |
| `delivery.assigned` / `unassigned` | order, merchant_branch, ops | courier public profile (first name, photo, vehicle, rating) |
| `delivery.status_changed` | order, ops | |
| `courier.location` | order (own courier, active only), ops | lat, lng, heading, at |
| `eta.updated` | order | pickupEta, dropoffEta |
| `ops.alert` | ops | delayed / unassigned / courier_offline / sos |
| `message.created` | conversation | |
