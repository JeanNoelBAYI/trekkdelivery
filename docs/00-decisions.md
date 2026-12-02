# 00 — Business Decisions & Open Questions

Status: Phase 1 (Discovery & Architecture). Last updated 2026-11-30.

## 1. Decisions confirmed by the product owner

| # | Decision | Choice | Architectural consequence |
|---|----------|--------|---------------------------|
| D1 | Launch market | **Nigeria — Lagos** | NGN (stored in kobo), Paystack primary / Flutterwave secondary, bank-transfer + USSD + card + cash on delivery, Termii for SMS/OTP (NCC DND rules), NDPA 2023 compliance, 7.5% VAT, pin-drop addresses (formal addressing is unreliable), heavy traffic → road-routed ETAs mandatory. |
| D2 | Verticals | **Multi-category at launch** (food, grocery, pharmacy, retail) | Catalogue must support modifiers (food), branch-level inventory, weight-based items and substitutions (grocery), prescription upload + pharmacist approval (pharmacy), age-restricted items with ID check at handover (alcohol/tobacco), vehicle-size constraints (bulky retail). |
| D3 | Courier model | **Independent gig couriers** | Self-onboarding with KYC (NIN/BVN/driver's licence via Dojah / Smile ID), free online/offline, per-delivery earnings, offer-based dispatch with accept/decline, no penalties that imply employment control, payouts to Nigerian bank accounts (NUBAN), cash-on-delivery float limits. |
| D4 | Business model | **White-label SaaS** | Multi-tenant from day one: `tenant_id` on every tenant-scoped row + Postgres Row-Level Security, tenant resolution by domain/app build, per-tenant branding/config/PSP keys/feature flags, a *Platform Console* (SaaS owner) above each tenant's *Super Admin*, SaaS subscription + usage billing, per-tenant mobile app builds. |

## 2. Technical decisions (proposed by engineering — override if you disagree)

| # | Decision | Reasoning |
|---|----------|-----------|
| T1 | **New monorepo**; `Desktop/jinoexpress` kept as reference only | Jino Express is a ~800-line Express + SQLite prototype with no auth, tenancy, or payments. Its French merchant-console UX and zone/per-km pricing ideas are carried over; its code is not. |
| T2 | **Modular monolith** (NestJS) — not microservices | One deployable with strict module boundaries (each module owns its tables, talks to others via services/events). Dispatch and real-time gateway are designed to be extractable later. Matches §15 of the brief. |
| T3 | PostgreSQL 16 **+ PostGIS** | Delivery zones are polygons; "which zone contains this point" and radius queries need real geospatial indexing. |
| T4 | Redis: BullMQ queues, Socket.IO adapter, GEO index of live courier positions, distributed locks | Hot operational state stays out of Postgres; Postgres remains the source of truth. |
| T5 | **Two linked state machines: Order and Delivery** (see §3.1) | Courier assignment must start *during* preparation, not after READY_FOR_PICKUP, or every order waits for a courier to drive over. A single linear status list cannot express that. |
| T6 | **Charge at checkout + automatic refund**, not auth/capture | Paystack does not offer general card pre-authorization holds in Nigeria, and bank transfer / USSD cannot be held at all. Merchant rejection or cancellation triggers an automatic full refund (to source or to wallet). |
| T7 | **Double-entry ledger** for all money | Commissions, courier earnings, tips, cash collected, refunds, settlements and payouts all post balanced entries. Balances are derived, never edited. This is what makes reconciliation possible. |
| T8 | All amounts as integer minor units + ISO currency | No floating-point money. Multi-currency ready. |
| T9 | Next.js (web) + Expo React Native (mobile), pnpm + Turborepo, shared TS packages | Matches the preferred stack; one language end to end; API client generated from OpenAPI so apps cannot drift from the backend. |
| T10 | Transactional outbox for domain events | Events (order.status_changed etc.) are written in the same DB transaction as the state change, then published. Prevents "status changed but nobody was notified" and gives event ordering + de-duplication. |
| T11 | **Prisma 7 with driver adapters** (`@prisma/adapter-pg`) | Current major version. Adapters let the same client run on `pg` in production and on PGlite in tests. Moved from 6 before any code depended on it. |
| T12 | **PGlite for database tests** | Real Postgres compiled to WASM, in process. RLS, constraints and stores are tested on every CI run without Docker or service containers. A separate CI job still applies migrations to `postgis/postgis:16-3.4`. |
| T13 | **Tenancy defence in depth** | RLS policies fail closed (no tenant set, no rows); every tenant transaction runs `SET LOCAL ROLE trekk_app` so a superuser connection still cannot bypass RLS; the JWT `tid` must equal the resolved tenant; composite FKs stop child rows pointing at another tenant's user. |
| T14 | **Ownership failures return 404** | A customer asking for another customer's order gets NOT_FOUND, not FORBIDDEN, so ids cannot be probed. Error `code`s are a stable API contract. |
| T15 | **Geo and catalogue query Postgres directly** | They use SQL/PostGIS through `Db.inTenant` instead of a store interface with an in-memory fake: spatial behaviour (covers, distance, validity) is only meaningful on PostGIS, which runs inside PGlite in tests (`@electric-sql/pglite-postgis`). Identity keeps its store interfaces. |
| T16 | **Catalogue edits never delete referenced rows** | Variants and options left out of an edit are switched off; products are soft-deleted. Carts, quotes and order history keep resolving. Prescription items are blocked by a CHECK (OTC only, Q4). |
| T17 | **Quotes are immutable, hashed snapshots** | `POST /carts/{id}/quote` stores the full breakdown (lines, address, zone, pricing rule, surge, route, promotion funding) with a SHA-256 of its canonical JSON, valid 10 minutes. The API role cannot update or delete quotes and a trigger blocks updates for everyone. Orders reference a quote id; clients never send prices. |
| T18 | **Carts are lenient, quotes are strict** | A cart always shows current catalogue prices and flags lines that changed (unavailable, out of stock, options invalid) instead of silently dropping them. Adding or editing a line is strictly validated; a quote is refused while any line has an issue (`CART_HAS_ISSUES`, naming the lines). |
| T19 | **Road distance with a recorded fallback** | Delivery fees use Google Routes (distance + duration only, cheapest field mask) in staging and production; boot fails there without it. If Google is unreachable the quote uses a straight-line × 1.4 estimate and records `routeProvider: estimate`, so checkout keeps working and the fallback is visible. "No route" is an error, never papered over. |
| T20 | **Payments are confirmed with the provider, never from a webhook body alone** | Paystack webhooks are checked with HMAC-SHA512 over the raw body using the tenant's secret key (the URL carries the tenant slug, since Paystack cannot send headers), stored and de-duplicated by event, then the payment is re-read through Paystack's verify API. Amount or currency mismatch is refused. The customer's "I've paid" call uses the same path, under the order row lock, so the two never double-apply. |
| T21 | **Refunds and late payments are automatic and full in v1** | Customer cancel before acceptance, merchant reject and merchant cancel refund captured card payments in full through Paystack; money arriving after an order was closed is refunded automatically. Partial refunds (PRD §5.3, after acceptance) are an ops action that comes with the finance screens. Customers cannot cancel after the store accepts. |
| T22 | **Online payments sit in a customer prepayment liability until delivery** | Capture posts Dr `psp_clearing` / Cr `customer_prepayment`; a refund reverses it; completion (revenue recognised at delivery) debits the prepayment instead of clearing again. The ledger shows at any moment how much customer money is held for undelivered orders. A merchant-funded discount larger than the items makes the merchant net negative (the merchant owes the platform) rather than being clamped; the ledger property test found the imbalance the clamp caused. |

| T23 | **Account deletion pseudonymises; it does not delete rows** | Orders, payments and the ledger must be kept 7 years, and they reference the customer. `erase_customer()` (a database function, tenant-checked) clears phone, email, name and password, deletes saved addresses, sessions, devices and roles, and replaces the delivery address inside past orders and quotes with its zone and a ~1 km grid point. Quotes stay immutable for everything else; the trigger allows only this function to rewrite the address. Deletion is refused while an order is in progress (nothing left to deliver, pay or refund). The same phone can sign up again as a new, empty account. |
| T24 | **Marketing is opt-in, and consent changes are audited** | `users.marketing_opt_in` defaults to false; order and service messages need no consent. Each change writes an audit row with IP and user agent as NDPA evidence. Campaigns (Phase 7) must filter on it. |
| T25 | **Addresses come from GPS or a delivery area, plus landmark; no map pin yet** | The customer app sets the pin from the phone's location or from a delivery area (`GET /geo/areas`, a point inside each zone), and asks for a landmark and instructions, which matter more than the street line in Lagos. A draggable map pin needs a Google Maps mobile SDK key per tenant build and comes with Phase 8 (Places/Geocoding). |
| T26 | **Card payment opens Paystack's page in the system browser** | The app opens the `authorizationUrl` in an in-app browser tab and asks the API to verify the payment as soon as the customer returns (and every 5 s while waiting). No card data touches the app. The Paystack native SDK can replace this later without API changes (`accessCode` is already returned). |

| T27 | **Dispatch is a database-driven engine on a timer, with sequential offers** | A job opens when the store accepts. Offers start when a courier leaving then reaches the store as the food is ready (prep time − 10 min). Each tick expires unanswered offers (30 s) and offers each due job to the best eligible courier: approved, online, same city, position under 2 min old, within the radius (5 km, widening after refusals), under the job limit and, for cash orders, under their cash float cap. Ranking weighs on-time arrival, current load, 7-day acceptance and idle time (fairness), not distance alone. One pending offer per job and per courier (partial unique indexes); accept locks the job row, so the first valid accept wins. A courier is not re-offered the same job for 5 minutes. After repeated refusals the job is flagged for ops, who can assign by hand. The timer runs in-process in development (`DISPATCH_TICK_MS`) and in the worker role in production; ticks are safe to run concurrently (`SKIP LOCKED`). |
| T28 | **Hand-overs are proven with 4-digit codes** | The store sees a pickup code and the customer sees a drop-off code; the courier must type each one. Pickup moves the order to ORDER_PICKED_UP (allowed straight from MERCHANT_ACCEPTED, because the code proves the hand-over); the drop-off code completes it and posts revenue. Photo proof and ID checks for 18+ items come with uploads. |
| T29 | **Courier identity data is minimised** | The NIN is checked, then only its last 4 digits and a peppered hash (for duplicates) are kept. The bank account number is sealed with the data key and bound to the courier; only the last 4 digits are shown. The sandbox identity check stands in for Dojah until Phase 8 and is refused outside development. Couriers apply from the app; ops approves verified applicants, which grants the courier role. |
| T30 | **Offers and positions travel by polling in v1** | The courier app polls for offers every 3 s while online and sends GPS in batches (every 4 s on a job, 15 s idle, 10 m filter). The customer sees the courier's last position and its age, only while the job is live. A Socket.IO gateway and push notifications replace polling later without API changes to the data. |
| T31 | **Courier pay is independent of the delivery fee; any shortfall is booked as a subsidy** | Couriers earn base + per km (default ₦500 + ₦100/km, minimum ₦600) whatever the customer paid. When the delivery fee is lower (short trips, free-delivery promotions), completion books `delivery_subsidy_expense` instead of negative revenue, so the cost is visible. |

| T32 | **The store decides item changes; the customer is refunded automatically** | Between acceptance and pickup the store can remove an item (refunded in full) or send a substitute of the same or lower price from its own menu (difference refunded). Card orders get a partial Paystack refund; for cash on delivery the rider collects less. The quote stays immutable: the order keeps `item_refund_kobo`, and completion posts revenue and commission on what was delivered. A later cancellation refunds only what is left. The customer sees each change on the order but cannot refuse a substitute in v1 (they can contact support). |
| T33 | **The store portal is a web app built for a tablet** | `/store` in the Next.js app: orders board refreshed every 5 s with a loud repeating alert and a flashing tab title until the order is accepted or rejected (browsers need one tap per session to allow sound), menu (prices, sold out today, add product, CSV import), store settings (open/pause, prep time, radius, minimum, cash, hours, bank) and reports. Push to the tablet and a native wrapper come with the realtime gateway. |
| T34 | **Store statements come from the ledger** | One line per delivered order: items after refunds, store-funded discount, commission including its VAT (exact: items − discount − net) and the net credited to `merchant_payable`; plus the all-time unsettled balance. The ledger pools commission VAT with fee VAT, so the statement shows them combined rather than re-deriving a split with rounding. |
| T35 | **Stores apply themselves; ops approve** | Any signed-in user can apply (CAC number, legal name, first branch in a delivery zone, phone). The store is `pending` and the applicant becomes its owner. Approval still requires the readiness checklist (CAC, active branch, hours, a sellable product); the bank account is asked for but not yet required for approval (settlements, Phase 7). Commission can be set per store by finance. |

### 3.1 Why the order lifecycle in the brief was adjusted

The brief lists one 15-step sequence. Three issues:

1. `CART_CREATED` / `CHECKOUT_INITIATED` are cart states, not order states. An order row is created at checkout. Carts have their own lifecycle.
2. `COURIER_ASSIGNMENT_PENDING` after `READY_FOR_PICKUP` serialises preparation and courier travel. Real platforms dispatch so the courier arrives *as* the food is ready.
3. Batching (one courier, several orders) means courier states belong to a **Delivery**, not the Order.

Resolution: `Order.status` (merchant/payment/customer view) and `Delivery.status` (courier view), each with an enforced transition table. The customer sees one combined **tracking stage** computed from both. All of the brief's states still exist; see `docs/02-architecture.md §5`.

## 4. Open decisions

### 4.1 Resolved 2026-11-29 (product owner accepted the recommendations)

| # | Resolution |
|---|-----------|
| Q1 | Each tenant connects **its own Paystack/Flutterwave account** and is merchant of record. Trekk Delivery never holds tenant funds and bills tenants separately. |
| Q2 | **Per-tenant branded mobile builds**, published under each tenant's own Apple/Google developer accounts, automated with EAS. |
| Q3 | **OTC pharmacy only** at launch. Prescription flow behind a feature flag. |
| Q4 | **Cash on delivery enabled**, with a per-courier cash float cap. |
| Q5 | Platform name: **Trekk Delivery** (the SaaS product). Package scope `@trekk/*`. Tenants keep their own brands on top. |
| Q7 | Hosting in **AWS eu-west-2 (London)**, with cross-border transfer documented in the DPIA. |
| Q8 | Tenant pricing = **subscription tier + per-delivered-order fee**. Amounts to be set before Phase 7. |
| Q9 | Insurance/incentives **deferred**, to be decided before courier launch (Phase 5 exit). |
| Q6 | Resolved 2026-12-02: **Jino Express is the pilot tenant**. Development keeps the seeded **"Trekk Delivery Demo — Lagos"** tenant; Jino Express is set up as its own tenant, using Jino's own Paystack account (Q1). |

### 4.2 Original options (kept for reference)

| # | Question | Options | Recommendation | Blocks |
|---|----------|---------|----------------|--------|
| Q1 | **Who is merchant of record / who holds the money?** | (a) Each tenant connects its **own Paystack/Flutterwave account**; SaaS never touches funds. (b) SaaS collects centrally and settles to tenants. | **(a)**. Holding and redistributing third-party funds in Nigeria likely requires a CBN payment licence. With (a) the tenant is merchant of record and the SaaS bills tenants separately. | Payments, settlements |
| Q2 | **Mobile apps per tenant or one shared app?** | (a) Per-tenant branded builds published under **each tenant's own** Apple/Google developer accounts. (b) One shared app with a tenant picker. | **(a)**, which is what white-label means. Apple guideline 4.2.6 rejects template apps submitted from one account for many clients. We automate builds with EAS. | Mobile release pipeline |
| Q3 | **Pharmacy scope at launch** | (a) OTC only. (b) Prescription medicines with Rx upload + licensed-pharmacist approval. | **(a) at launch, (b) behind a feature flag** once a tenant has PCN-licensed pharmacy partners. | Catalogue rules |
| Q4 | **Cash on delivery at launch?** | Yes with per-courier cash float limit / No | **Yes**: still a large share of Lagos orders. Couriers' collected cash is netted against earnings, with a configurable cap that blocks new COD offers until remitted. | Payments, courier wallet |
| Q5 | **Product / platform name** | — | Needed for the domain, package names and the Platform Console. Resolved: Trekk Delivery. | Branding only |
| Q6 | **Is Jino Express tenant #1?** | — | It would be a good pilot tenant and its seed data could become the demo tenant. | Seed data, pilot |
| Q7 | **Hosting region** | AWS eu-west-2 (London) / af-south-1 (Cape Town) / GCP europe-west | **eu-west-2**: low latency to Lagos and a full service catalogue. NDPA allows cross-border transfer with adequate safeguards; document it in the DPIA. | Infrastructure |
| Q8 | **SaaS pricing for tenants** | Subscription tiers, per-order fee, or both | Tier + per-delivered-order fee. Needed for the Platform Console billing module (Phase 7). | SaaS billing |
| Q9 | **Courier insurance & incentives** | Partner insurer per delivery / none | Decide before courier launch: an accident-cover partner is a strong recruiting and safety lever. | Courier onboarding |

## 5. Note

The brief mentioned *"five important decisions before development"*, but the pasted list was cut off after the heading. If you had a specific fifth decision in mind, add it here.
