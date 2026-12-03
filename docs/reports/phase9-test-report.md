# Phase 9: Testing and optimisation report

Date: 2026-12-03 · Machine: one laptop (AMD Ryzen 7 5700U, 8 cores / 16 threads, 16 GB), Windows 11, Postgres 16 + PostGIS and Redis 7 in Docker (WSL2), k6 in Docker, API built as in production (`dist/main.js`, response contract checks off).

## Summary

| Area | Result |
|---|---|
| Automated suites | API **304/304** on real Postgres + Redis (300 + 4 Redis-only on PGlite); web browser tests **12/12** (4 mobile-layout duplicates skipped by design); customer app 4/4; courier app 1/1; repo typecheck 9/9 |
| Access control | All **150** API operations probed: 132 protected routes refuse no token, other tenants and forged tokens; **836** role × route combinations refuse the wrong role |
| Failure scenarios | 11 scenarios, each answering with a clear typed error and no half-written data (table below) |
| Migrations | 13 migrations apply in order with RLS intact after every release; the newest upgrades a database holding data without changing any row; Prisma schema and migrations agree (25 hand-written objects, 0 unexpected differences) |
| Accessibility | axe (WCAG 2.0/2.1 A + AA): **0 violations** on every console page, the staff pages, the store portal and the customer and courier app screens; keyboard-only sign-in works with visible focus; one h1 per page, no skipped heading levels |
| Dispatch simulation | 12 couriers, 3 minutes: declines, ignored and expired offers re-offered automatically; every ledger transaction balanced |
| Load | **One API process: 170 requests/s with 0 errors** (p50 20–30 ms). The laptop saturates (CPU 90–92%) at about 270–340 requests/s whatever the number of API processes, so the 850 requests/s peak target **was not demonstrated here**; it must be rerun on staging with k6 on a separate machine. Sizing projection below |

## Load test

**Model** (`scripts/load/k6-peak.js`, data from `scripts/load/seed.sql`: 50 stores, 2,000 customers, 5,000 approved couriers online):

| Traffic | Peak-hour rate | Why |
|---|---|---|
| Orders (cart, item, quote, order, store accepts) | 2.1/s | 50,000 orders/day, 15% in the peak hour |
| Browsing (stores near me, menus) | 10.5/s | 5 reads per order |
| Courier GPS batches | 333/s | 5,000 online, one batch every 15 s |
| Offer polling | 500/s | 5,000 couriers every 10 s (apps poll while open; push now wakes them) |
| **Total** | **≈ 850 requests/s** | |

**Results:**

| Run | Requests/s | Errors | p50 | p95 GPS / reads / orders |
|---|---|---|---|---|
| 1 process, 10% of peak (smoke) | 85 | 0% | 15–28 ms | 113 / 71 / 252 ms |
| 1 process, 20% of peak | 170 | **0%** | 20–26 ms (orders 149 ms) | 389 / 364 / 917 ms |
| 4 processes, 40% of peak | 270 | 5% (503 BUSY) | 120–550 ms | 2.3 / 2.3 / 5.4 s |
| First run, before fixes, 1 process, 25% | 206 | 22–57% (500s) | 2.1 s | 3.0 s |

**What the runs showed and what was changed:**
- The first runs failed with **500 errors**: the database pool (10 connections) ran out and each failure logged a stack trace. Fixed: pool size configurable (`DB_POOL_MAX`, default 20); pool exhaustion now answers **503 BUSY with Retry-After** quickly; the per-transaction tenant setup takes one round trip instead of two.
- **GPS ingestion** (the hottest write) took 9 database round trips per batch; it now takes 5 (one query for the courier and their job, one statement for all points plus the live position).
- **Offer polling** (60% of peak traffic): the common "no offer" answer is now one query, and the courier app polls every 10 s instead of 3 s once push is registered, checking at once when a job push arrives.
- Profiling one process at 127 requests/s: about 58% of one core busy, spread thinly (Prisma about 16%, HTTP and JSON the rest). **Postgres connections were idle waiting for the API**, not the other way round: one Node process is CPU-bound at about 200 requests/s on this laptop.
- With 4 processes, total CPU on the laptop reached 90–92% (k6 about 1.3 cores, Postgres about 1.7, the API processes the rest): **the test machine, not the design, set the ceiling.**

**Sizing projection for production (to be confirmed on staging):**
- API: one process per vCPU handles roughly 170–200 requests/s → **6 tasks of 1 vCPU** at peak, **8 with 30% headroom**, autoscaling on CPU.
- Postgres: about 1.7 cores at 300 requests/s → about **5 cores at peak** → an 8-vCPU instance (for example db.r6g.2xlarge) with a read replica for reports; `max_connections` ≥ tasks × `DB_POOL_MAX` + 20.
- Further reductions if needed: a realtime gateway (WebSocket) instead of offer polling; GPS points buffered in Redis and written in batches.

**Open:** rerun at 100% of peak on staging from a separate load machine (Phase 10), with the same script: `docker run --rm -v "$PWD/scripts/load:/load" -e BASE=https://… -e JWT=… -e SCALE=1 grafana/k6 run /load/k6-peak.js` (staging only: it signs its own tokens with the API secret).

## Failure scenarios

| Scenario | What happens | Test |
|---|---|---|
| Redis down | Sign-in codes, logins and searches answer 503 `TEMPORARILY_UNAVAILABLE`; every other route keeps working; recovers by itself | `failure-scenarios` |
| Database or Redis down | Readiness probe answers 503 naming what is down; liveness stays 200 (do not restart for a dependency outage) | `failure-scenarios` |
| Shutdown / deploy | Readiness turns 503 first (draining), requests in flight are still served, then connections close | `failure-scenarios` |
| Database pool exhausted | 503 `BUSY` + `Retry-After`, one log line | load test |
| SMS provider unreachable | 503 `SMS_UNAVAILABLE` ("try again"); works again when the provider is back; never retried (no double texts) | `failure-scenarios`, `integrations` |
| Email provider down | Invitation still created, link handed to the admin; "forgot password" answers as usual | `failure-scenarios` |
| Push service down | Notification logged as failed; the event still completes; nothing crashes | `integrations` |
| Poison event in the outbox | Retried, never blocks other events, given up after 10 attempts | `integrations` |
| A provider hangs | Cut off at its timeout; circuit breaker pauses it after repeated failures | `failure-scenarios`, `integrations` |
| Paystack down at checkout / declined card | Order marked payment failed, retry with a new reference within 30 minutes | `orders-http` |
| Duplicate, late or forged webhooks | Duplicates acknowledged once; forged refused; payment always confirmed with Paystack | `orders-http` |
| Two couriers accept at once | Exactly one wins | `dispatch-http` |
| Unbalanced money movement | Refused at commit by the database | `ledger` |

## Migrations

- `migrations.test.ts`: the 13 migrations apply in order on an empty database; after every release each tenant table has forced RLS with a policy (the platform table `tenant_domains` is the documented exception) and provider secrets stay unreadable by the API role.
- The newest migration upgrades a database holding tenants, users, staff authenticators, devices and pending events: every row is identical afterwards.
- `scripts/check-migration-drift.mjs` (CI): the Prisma schema and the migrations agree; the only differences are 25 hand-written objects Prisma cannot express (composite foreign keys, GIST and partial indexes).
- Re-running migrations is a no-op (CI, real Postgres).

## Accessibility

`apps/web/e2e/a11y-audit.spec.ts` plus the axe checks inside every journey test. WCAG 2.0 and 2.1, levels A and AA:
- **0 violations** on: staff sign-in, forgot password, reset, accept invitation, authenticator set-up, Live, Riders, Stores, Finance, Staff, Setup, Platform; store portal (orders, menu, settings, reports, application); customer app (stores, checkout, order, support, privacy); courier app (work, job).
- Keyboard only: the staff sign-in is completed with Tab, typing and Enter, and the focused field shows a visible ring.
- Structure: one h1 per page and no skipped heading levels on every console page.
- Colour contrast of every text/background pair is verified for 13 brand colours in light and dark themes (`@trekk/tokens` tests).
- Not covered by automation: screen-reader walkthroughs (TalkBack, VoiceOver) on real phones. Recommended before store submission.
