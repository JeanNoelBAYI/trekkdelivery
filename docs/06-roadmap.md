# 06 — Development Roadmap

Each phase ends with a **working demo** (on the local docker stack, then staging) and a completion report in `PROGRESS.md`. A module is "done" only when its tests pass and its acceptance journeys are demonstrated. Rendering is not enough.

Order of work follows dependencies, not the brief's numbering where they conflict. Phase 2's design system is built alongside Phase 3 so screens are always wired to real APIs (no throwaway mock screens, per brief rule 2).

| Phase | Scope | Exit criteria (demo) |
|---|---|---|
| **1. Discovery & architecture** ✅ docs | PRD, architecture, data model, inventory, API outline, roadmap, integrations, decisions | Docs reviewed; open questions Q1–Q9 answered or deferred |
| **2a. Foundations** | Monorepo, docker-compose (Postgres+PostGIS, Redis, MinIO, Mailpit), NestJS skeleton with tenancy context + RLS, config cascade, auth (OTP with a dev SMS sink, password, JWT/refresh), RBAC, audit, outbox, OpenAPI generation, api-client, CI pipeline, design tokens + core web/native components | `pnpm dev` brings everything up; a demo tenant user logs in via OTP on web and mobile; cross-tenant access test fails as expected; CI green |
| **3. Core backend** | Geo (cities, zones, addresses, routing facade with a fake + Google adapter), merchants, catalogue (all category features), cart, pricing + quote engine, promotions, order state machine, payments module with Paystack **test mode** + webhook pipeline, ledger | API-level journey: build a cart → quote → order → Paystack test payment → webhook → ORDER_PLACED → ledger balanced. State machine and ledger property tests |
| **4. Customer app** | Discovery, merchant pages, cart, checkout, payments UI, tracking screen, history, reviews, support entry, privacy settings | Real phone: order end to end against the local/staging API with Paystack test cards and COD |
| **5. Courier app + dispatch** | Onboarding + KYC (sandbox), availability, background GPS, tracking ingest, dispatch engine (scoring, offers, timeouts, reassignment, batching), delivery flow, proofs, COD float, earnings | Simulated fleet + one real device: orders are auto-dispatched, decline/timeout re-offers, live position on the customer map |
| **6. Merchant portal/tablet** | Onboarding, live orders with alerts, substitutions, catalogue CRUD + CSV import, store settings, dashboard, statements | Full 12-step business journey from brief §14 passes as an automated E2E test |
| **7. Admin, super admin, platform console** ✅ 2026-12-03 (core consoles; marketing, support desk, SaaS billing later) | Ops centre with live map + interventions, all admin modules, settlements/payout runs + reconciliation, marketing, support, configuration UIs, tenant management, SaaS billing | Ops reassigns a stuck order; finance runs a settlement and payout batch (Paystack test transfers); a new tenant is created and configured without code |
| **8. Integrations hardening** ⏳ code complete 2026-12-03; real-credential checks and staging pending | Production adapters: Google Maps (Places/Geocoding/Routes), Paystack live + Flutterwave, Termii (OTP/SMS/WhatsApp/masking), FCM/APNs via Expo, email, KYC live, error/retry/circuit breakers, provider cost controls | All integrations verified with real credentials on staging |
| **9. Testing & optimisation** ✅ 2026-12-03 (reports in docs/reports; pen test and full-peak load rerun on staging carried to Phase 10) | Failure-scenario suite, security review (OWASP ASVS L2 checklist, dependency and secret scans, pen test), k6 load tests (50k orders/day, 5k couriers), dispatch simulation, migration tests, accessibility audit | Reports attached; no open critical/high findings |
| **10. Production** ⏳ prepared 2026-12-03 (images, Terraform, pipeline, runbooks, guides, app builds); waiting for the AWS, provider and store accounts | Terraform for AWS, ECS, RDS Multi-AZ, backups + restore drill, monitoring/alerting, runbooks, user/admin docs, white-label build pipeline, store submissions for the pilot tenant | Pilot tenant live in Lagos with a soft launch (limited zones, invited merchants) |

### The 12-step business journey (Phase 6 exit test)
The brief's §14 text is not in the repository; this is the journey as built and tested (`apps/web/e2e/business-journey.spec.ts`), drawn from PRD journeys J1–J3 and J5:
1. A store owner signs in to the store portal by SMS.
2. They apply to sell; the store is created in review with its first branch.
3. They set opening hours and the bank account.
4. They import the menu from a CSV file.
5. Ops approves the store (readiness checklist: CAC, branch, hours, menu).
6. A customer finds the store and orders (cash on delivery).
7. The store tablet rings; the store accepts with a prep time.
8. An item is out: the store sends a cheaper substitute and the customer is refunded the difference.
9. Preparing → ready; dispatch offers the job to a rider, who accepts.
10. The portal shows the rider and the order code; the rider picks up with it.
11. The rider hands over with the customer's code: delivered, revenue posted.
12. The customer rates the store; the portal shows sales, rating and the statement line (CSV download).

## Honest sizing
This is a multi-month build even with AI-accelerated engineering. A human team would size it at roughly 8–12 engineers for 9–12 months. We will work phase by phase, one or more sessions per module, and keep `PROGRESS.md` truthful about what is done and what is not.

## Release strategy for Lagos
1. **Closed alpha**: internal staff as customers, 5–10 friendly merchants in one zone (e.g. Lekki Phase 1 / VI), 20 couriers.
2. **Soft launch**: 3–4 zones, invite-only customers, COD + card.
3. **Public launch**: marketing, referral, full zone coverage of the island and selected mainland zones.
