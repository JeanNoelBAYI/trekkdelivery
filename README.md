# Trekk Delivery

Trekk Delivery is a white-label, multi-tenant, multi-category on-demand delivery platform. Launch market: Lagos, Nigeria.

Status: **Phase 2a: foundations in progress.** See [PROGRESS.md](PROGRESS.md).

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
pnpm test          # all unit tests
pnpm typecheck
cp .env.example .env
pnpm infra:up      # Postgres+PostGIS, Redis, MinIO, Mailpit (needs Docker)
```

## Repository layout
- `packages/domain`: pure business rules shared by every app (money, order/delivery state machines, pricing, ledger)
- `apps/`: API, web and mobile apps (being added in Phase 2a+)
- `infra/`: local and cloud infrastructure
- `docs/`: product and architecture documentation
