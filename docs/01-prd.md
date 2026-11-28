# 01 — Product Requirements Document

## 1. Product summary

A **white-label, multi-tenant, multi-category on-demand delivery platform**. A *tenant* (an operator company, e.g. Jino Express) licenses the platform and runs its own branded marketplace in one or more cities. Each marketplace connects customers, merchants (restaurants, groceries, pharmacies, shops) and independent couriers, and is managed by the tenant's operations, support and finance teams.

Launch: one or more pilot tenants in **Lagos, Nigeria**, priced in NGN. The architecture supports more countries, currencies, languages and tenants without code changes.

## 2. Goals and non-goals

**Goals (v1, commercial launch)**
- A customer in Lagos can find a merchant, order food/grocery/OTC pharmacy/retail items, pay by card, bank transfer, USSD, wallet or cash, and track the courier live.
- Merchants receive orders in real time on a tablet, manage catalogue, stock and hours, and see their earnings and settlements.
- Couriers self-onboard with KYC, go online, receive offers chosen by an intelligent dispatcher, deliver with proof, and get paid to their bank account.
- Tenant ops can see and intervene in every live order on a map. Finance can reconcile every naira.
- The SaaS owner can create a tenant, brand it and configure it in under a day, without writing code.

**Non-goals for v1** (designed for, built later)
- Prescription medicines (behind a flag, Q3)
- Ride-hailing, P2P parcels, B2B logistics
- Courier scheduling / shift booking (gig model: free login)
- Dynamic surge pricing driven by ML (v1 uses rule-based surge by zone and time)
- Ads marketplace for merchants

## 3. Actors and roles

| Level | Role | Description |
|-------|------|-------------|
| SaaS | **Platform Owner / Platform Staff** | Operates the SaaS. Creates tenants, sets plans and billing, monitors system health, manages global feature flags. Cannot read tenant PII except through audited break-glass support access. |
| Tenant | **Tenant Super Admin** | Full control of one tenant: countries/cities/zones, pricing, commissions, taxes, PSP keys, branding, roles, feature flags. |
| Tenant | **Operations Agent / Ops Lead** | Live operations centre, manual dispatch, interventions, courier and merchant supervision. |
| Tenant | **Support Agent** | Tickets, disputes, refunds within an approval limit. |
| Tenant | **Finance Officer** | Settlements, payouts, reconciliation, refunds above the limit, reports. |
| Tenant | **Marketing Manager** | Promotions, campaigns, featured merchants, push/email. |
| Merchant | **Merchant Owner** | Business account, branches, bank details, financials. |
| Merchant | **Branch Manager / Staff** | Order handling, availability and stock for one branch. |
| Merchant | **Pharmacist** (pharmacy merchants) | Approves restricted items / prescriptions. |
| Courier | **Courier** | Independent delivery partner. |
| Customer | **Customer** | Orders and pays. |

Roles are data (`roles`, `permissions`), so tenants can create custom roles such as "Junior support, refunds ≤ ₦5,000".

## 4. Core user journeys (acceptance-level)

**J1 Customer order (happy path)**: open app → location detected or pin dropped → browse/search → merchant page → add items with options → cart shows full breakdown (subtotal, delivery fee, service fee, small-order fee, VAT, tip, discount) → checkout (address + instructions + ASAP/scheduled + payment) → pay → order placed → merchant accepts → courier assigned while preparing → live map tracking with ETA → delivered with OTP → rate merchant and courier.

**J2 Merchant order handling**: tablet rings for a new order (loud, repeats until acknowledged, works after a power cut once the network is back) → accept with prep time, or reject with a reason (automatic refund) → mark items unavailable (customer is notified and offered a substitution or partial refund) → mark ready → courier arrives → handover confirmed by order code.

**J3 Courier delivery**: go online → offer appears (pickup, drop-off, distance, estimated earnings, countdown) → accept → navigate to merchant → arrived → verify order code / items → picked up → navigate to customer → arrived → proof (OTP / photo / ID check for age-restricted) → completed → earnings credited. Decline or timeout → offer moves to the next courier.

**J4 Ops intervention**: delayed-order alert → ops opens the order → reassigns the courier / contacts the parties / cancels with a reason code → refund or compensation per policy → audit entry written.

**J5 Finance cycle**: daily job closes the ledger period → merchant settlement statements generated (gross − commission − refunds ± adjustments) → courier payout batch (earnings + tips − cash held) → transfers via PSP → webhook confirms → reconciliation report matches PSP settlement files against the ledger.

**J6 Tenant onboarding (SaaS)**: Platform Owner creates the tenant → tenant admin invited → wizard: branding, country/city, zones drawn on a map, pricing and commission rules, PSP keys tested, SMS sender ID, legal pages → mobile app builds triggered → go-live checklist.

Failure journeys (all must be tested; see brief §14): payment failure, merchant rejection, courier decline/timeout, courier goes offline mid-delivery, GPS loss, customer cancellation at each stage, network interruption, duplicate webhooks/events, failed delivery (customer unreachable → return-to-merchant flow), refunds and partial refunds.

## 5. Functional requirements by product

The full itemised inventory with v1/v2 flags is in `04-feature-inventory.md`. Highlights that need explicit product rules:

### 5.1 Pricing (configurable per tenant → country → city → zone → merchant)
- Delivery fee = base + per-km × **road distance** (+ per-minute optional), with min and max, and surge multipliers by zone and time window.
- Service fee: % of subtotal with min and max.
- Small-order fee below the minimum basket.
- VAT 7.5% on fees; merchant item prices are VAT-inclusive or exclusive per merchant setting.
- Commission: % per merchant (category default, overridable), applied to the item subtotal after merchant-funded discounts.
- Promotions: platform-funded, merchant-funded or co-funded. Funding source drives the ledger postings.
- A **price quote** is computed server-side, stored with an expiry, and referenced at order placement. The client never sends prices.

### 5.2 Category rules
- **Food**: modifier groups (required/optional, min/max selections), prep time per item.
- **Grocery**: branch inventory, weight-based items (estimated price, final price adjusted within ±X% at picking), substitution preference per item (*substitute / refund / contact me*).
- **Pharmacy (OTC v1)**: restricted items require pharmacist confirmation before acceptance.
- **Age-restricted**: customer declares 18+ at checkout; courier must scan or check ID at handover or the delivery fails → return flow.
- **Bulky retail**: items carry size class; dispatch filters vehicles by capacity.

### 5.3 Cancellation and refund policy (configurable defaults)
| Cancelled by / when | Customer refund | Merchant paid | Courier paid |
|---|---|---|---|
| Customer before merchant accepts | 100% | 0 | 0 |
| Customer after accept, before pickup | Policy % (default: item cost not refunded if preparing) | Item cost | Cancellation fee if travelling |
| Merchant (any time) | 100% | 0 (penalty optional) | Cancellation fee if travelling |
| Courier | — reassigned, not cancelled | — | 0 |
| Failed delivery (customer unreachable) | Per policy, default delivery fee not refunded | Item cost | Full |

### 5.4 Communication
- Customer ↔ courier calls go through **number masking** (Termii / Africa's Talking virtual numbers) or in-app VoIP. Phone numbers are never exposed.
- In-app chat per order (customer ↔ courier, customer ↔ support, merchant ↔ support).

## 6. Non-functional requirements

| Area | Target (v1) |
|---|---|
| Availability | 99.9% for API and real-time, multi-AZ database |
| Latency | p95 < 300 ms for read APIs, < 800 ms for checkout (excluding PSP) |
| Real-time | Courier position visible to the customer < 5 s after the device sends it; order events < 2 s |
| Dispatch | First offer sent < 10 s after the dispatch trigger |
| Scale target | 50k orders/day and 5k concurrent online couriers per region without re-architecture |
| Mobile | Courier app usable on low-end Android (2 GB RAM, Android 9+), offline-tolerant, data-light |
| Security | OWASP ASVS L2, PCI scope limited to SAQ-A (hosted/tokenised payments only) |
| Privacy | NDPA 2023 / GDPR-style: consent, data export, deletion, retention policies, DPIA |
| Accessibility | WCAG 2.2 AA on web, platform accessibility APIs on mobile |
| i18n | English at launch; French and others via message catalogues; RTL-ready layouts |

## 7. Success metrics
Order completion rate > 95%, average delivery time < 40 min (Lagos baseline TBD), merchant acceptance time < 2 min, courier offer acceptance > 70%, refund rate < 3%, ledger reconciliation discrepancies = 0 unresolved after 48 h.
