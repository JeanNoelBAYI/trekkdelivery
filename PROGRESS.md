# Trekk Delivery — Development Progress

Last updated: 2026-11-30 · Current phase: **2a — Foundations (in progress, about two thirds done)**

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
| Code on GitHub | https://github.com/JeanNoelBAYI/trekkdelivery (private), branch `main` |

## In progress
- Phase 2a: auth HTTP endpoints (the services exist; they need the user repository and role loading)

## Outstanding (Phase 2a)
- [ ] Auth endpoints: `POST /auth/otp/request|verify`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `GET|DELETE /auth/sessions`, staff TOTP enrolment, `GET|PATCH /me`
- [ ] Load roles from `role_assignments` at login (custom roles), seed `permissions` + system `roles`
- [ ] Readiness probe (Postgres + Redis) and graceful drain
- [ ] Outbox publisher worker (`ROLE=worker`)
- [ ] Audit-writing helper used by sensitive actions + chain verification job
- [ ] OpenAPI generation from zod + `@trekk/api-client`
- [ ] Design tokens + base web/native components
- [ ] Demo seed: "Trekk Delivery Demo — Lagos" tenant

## Known issues / limitations
| Issue | Impact | Plan |
|---|---|---|
| Refresh-token expiry slides on every rotation (no absolute cap per login) | A session used at least monthly never ends | Add `family_expires_at` (e.g. 90 days) with the auth endpoints |
| Tenant directory cache is per process (15 s) | A suspension takes up to 15 s to apply on every pod | Redis cache + invalidation event |
| `db:migration:new` needs a shadow database configured | Generating the next migration | Add `shadowDatabaseUrl` with the auth work |
| MinIO replaced by SeaweedFS locally | MinIO stopped publishing public images. Only affects local S3 emulation; production is AWS S3 | Revisit when uploads are built (Phase 5) |

## Technical decisions
See `docs/00-decisions.md §2` (T1–T14). Phase 2a additions:
- Platform fees are **VAT-exclusive**. Courier pay is a **separate rule** from the customer delivery fee. Revenue is recognised **at delivery**. Partial refunds don't change order status.
- Handover from `PREPARING` and pickup from `COURIER_ASSIGNED` are allowed deliberately (real-world friction).
- **T11 Prisma 7 with driver adapters** (`pg` in production, PGlite in tests). The generated client lives in `apps/api/src/generated` (gitignored, regenerated by every script).
- **T12 Database tests without Docker:** PGlite runs the real migrations in-process, so RLS and stores are tested in every CI run with no services.
- **T13 Defence in depth for tenancy:** RLS + `SET LOCAL ROLE trekk_app` per transaction + JWT `tid` must match the request tenant + composite FKs.
- **T14 Errors:** stable `code`s; ownership failures answer 404, not 403.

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
