# Trekk Delivery

Trekk Delivery is a white-label, multi-tenant, multi-category on-demand delivery platform. Launch market: Lagos, Nigeria.

Status: **Phase 2a: foundations in progress** (API core, tenancy, RBAC, identity services and schema done). See [PROGRESS.md](PROGRESS.md).

| Doc | |
|---|---|
| [00 Decisions & open questions](docs/00-decisions.md) | Start here |
| [01 PRD](docs/01-prd.md) | |
| [02 Architecture](docs/02-architecture.md) | |
| [03 Data model](docs/03-data-model.md) | |
| [04 Feature inventory](docs/04-feature-inventory.md) | |
| [05 API spec](docs/05-api-spec.md) | |
| [06 Roadmap](docs/06-roadmap.md) | |
| [07 Integrations](docs/07-integrations.md) | |

## Local setup

Requirements: Node 22, pnpm 9 (`npm i -g pnpm@9`), and Docker Desktop (Windows: enable the WSL2 backend).

```bash
pnpm install
pnpm test          # all tests, including database tests on in-process Postgres (no Docker needed)
pnpm typecheck
pnpm build

# Running the apps needs Docker:
cp .env.example .env
pnpm infra:up                          # Postgres+PostGIS, Redis, S3 (SeaweedFS), Mailpit (http://localhost:8025)
pnpm --filter @trekk/api db:migrate    # apply migrations
pnpm seed:demo                         # demo tenant + one user per role (prints the logins)
pnpm dev                               # API :3000 · web :3100 · Expo/Metro :8081
```

- **Web:** http://localhost:3100. Sign in with a demo phone (e.g. 0800 000 0001); the SMS code is printed in the API log.
- **Mobile:** press `a` (Android emulator) or scan the QR code with Expo Go. On an emulator or phone, set `EXPO_PUBLIC_API_URL` to an address the device can reach (Android emulator: `http://10.0.2.2:3000`).
- **API directly:** requests on `localhost` must send `X-Tenant: demo-lagos`.

End-to-end tests (real browser; API, web and Docker services):

```bash
pnpm --filter @trekk/api build && pnpm --filter @trekk/web build
EXPO_PUBLIC_API_URL=http://localhost:3200 pnpm --filter @trekk/customer-mobile export:web
pnpm e2e
```

Run the database and Redis suites against the Docker services (real connections, real concurrency) instead of in-process Postgres:

```bash
cd apps/api
TEST_DATABASE_URL=postgresql://trekk:trekk_dev_only@localhost:5432/postgres TEST_REDIS_URL=redis://localhost:6379 npx vitest run
```

Each test file creates and drops its own throwaway database.

## Repository layout
- `packages/domain`: pure business rules shared by every app (money, order/delivery state machines, pricing, ledger, phone numbers)
- `apps/api`: NestJS API. `prisma/` holds the schema and migrations (RLS and audit chain in the hand-written SQL one). `test/` holds unit, HTTP and Postgres (PGlite) suites
- `packages/api-client`: typed API client generated from `docs/api/openapi.json` (token handling, refresh, idempotency keys built in)
- `docs/api/openapi.json`: the API contract, generated from the code (also served at `/v1/openapi.json`)
- `packages/tokens`: design tokens. Builds each tenant's light/dark theme from one brand colour, WCAG AA guaranteed (tested on 13 awkward brand colours)
- `packages/ui-web` / `packages/ui-native`: accessible components for web (Tailwind v4) and React Native on the same tokens
- `apps/web`: Next.js 16 (customer web; merchant portal and tenant admin come as route groups). Refresh token kept in an httpOnly cookie by the web server
- `apps/customer-mobile`: Expo SDK 58 customer app, one white-label build per tenant (`app.config.ts`). Tokens in the OS keychain

## Changing the API

Every endpoint declares a `@Contract` (request/response schemas, operation id, error codes) next to `@Can`/`@Public`. The API refuses to start without both. After changing an endpoint:

```bash
cd apps/api && UPDATE_OPENAPI=1 npx vitest run test/openapi.test.ts   # rewrite docs/api/openapi.json
pnpm --filter @trekk/api-client generate                              # regenerate client types
```

CI fails if either file is out of date. In development and tests, a response that does not match its declared schema becomes a 500 `CONTRACT_VIOLATION`, so the document cannot drift from reality.
- `infra/`: local and cloud infrastructure
- `docs/`: product and architecture documentation
