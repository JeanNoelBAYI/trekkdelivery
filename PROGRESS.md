# Trekk Delivery — Development Progress

Last updated: 2026-11-29 · Current phase: **2a — Foundations (in progress)**

## Completed
| Item | Evidence |
|---|---|
| Phase 1: all discovery and architecture docs | `docs/00`–`07`. Open questions Q1–Q5 and Q7–Q9 resolved 2026-11-29 (`docs/00-decisions.md §4.1`) |
| Monorepo scaffold | pnpm workspaces + Turborepo, strict TS base config, `.env.example`, `.gitignore` |
| `@trekk/domain`: money | Integer minor units, currency safety, bps maths, cash rounding, lossless allocation, exact decimal parsing |
| `@trekk/domain`: order state machine | 16 states, 17 events, actor permissions, stable API error codes |
| `@trekk/domain`: delivery state machine | 11 states incl. batching (`complete_stop`), failed-delivery return flow, withdrawal on cancel |
| `@trekk/domain`: customer tracking stage | Single derived stage from order + delivery |
| `@trekk/domain`: pricing engine | Road-distance delivery fee with surge/min/max/rounding, service fee, small-order fee, VAT on fees, promotions (percent/fixed/free delivery, caps, min basket, platform/merchant/split funding), courier pay rule |
| `@trekk/domain`: ledger postings | Order split (commission + VAT on commission, merchant net, courier earning, delivery margin or subsidy, tips, promo expense). Balanced double-entry postings for online and COD |
| CI workflow | `.github/workflows/ci.yml` (typecheck + tests). Runs once the repo is pushed to GitHub |
| Local infra definition | `infra/docker-compose.yml` (PostGIS, Redis, MinIO, Mailpit). **Not yet run: Docker missing** |

## In progress
- Phase 2a foundations: the backend (NestJS) is blocked on local Postgres/Redis (see Dependencies)

## Outstanding (Phase 2a)
- [ ] NestJS API skeleton: tenancy context + Postgres RLS, config cascade, problem+json errors, idempotency keys, outbox
- [ ] Prisma schema + migrations for tenancy, identity, RBAC, audit
- [ ] Auth: phone OTP (console SMS sink in dev), password (Argon2id), JWT + rotating refresh tokens, staff TOTP
- [ ] RBAC with `@Can()` guard + CI check that every endpoint declares a permission
- [ ] OpenAPI generation + `@trekk/api-client`
- [ ] Design tokens + base web/native components
- [ ] Cross-tenant isolation test suite

## Known bugs
None open.

## Technical decisions
See `docs/00-decisions.md §2` (T1–T10). Added in this phase:
- Platform fees are **VAT-exclusive** (VAT shown as its own line). Item prices are the merchant's VAT responsibility and are not taxed by the platform.
- Courier pay is a **separate rule** from the customer delivery fee. A negative margin is booked as `delivery_subsidy_expense`, not negative revenue.
- Revenue is recognised **at delivery**. Partial refunds don't change order status; only full refunds move it to `REFUND_PENDING → REFUNDED`.
- Handover from `PREPARING` (merchant forgot to tap "ready") and pickup straight from `COURIER_ASSIGNED` (arrival geofence missed) are allowed deliberately, to reduce friction in real operations.

## Dependencies / blockers
| Blocker | Needed for | Action |
|---|---|---|
| **Docker Desktop not installed** (WSL2 also missing) | Postgres+PostGIS, Redis, MinIO for the backend | Product owner installs (admin + reboot). See README |
| GitHub repository | Running CI, backups of the code | Create a private repo, then `git remote add origin … && git push` |
| Long-lead credentials | Phases 3–8 | See `docs/07-integrations.md` "Start now" |

## Testing results
| Date | Suite | Result |
|---|---|---|
| 2026-11-29 | `@trekk/domain` (vitest) | **30/30 passed**, including a 5,000-random-order ledger balance property test. Typecheck clean |
