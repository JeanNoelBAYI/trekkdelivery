# syntax=docker/dockerfile:1.7
# Trekk API. One image, three roles (ROLE=api | worker | realtime), plus a `migrate` target for the one-off
# migration task run before each deploy. Build from the repository root:
#   docker build -f infra/docker/api.Dockerfile -t trekk-api .
#   docker build -f infra/docker/api.Dockerfile --target migrate -t trekk-migrate .
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /repo
# Amazon RDS certificate authorities: database connections are verified (sslmode=verify-full).
RUN node -e "fetch('https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem').then(r=>{if(!r.ok)throw new Error(r.status);return r.text()}).then(t=>require('fs').writeFileSync('/opt/rds-ca.pem',t))"
ENV NODE_EXTRA_CA_CERTS=/opt/rds-ca.pem RDS_CA_FILE=/opt/rds-ca.pem

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @trekk/api...
RUN pnpm --filter @trekk/api build
# Production dependencies only, flattened for a small runtime image.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm --filter @trekk/api deploy --prod /out

# Applies pending migrations (prisma migrate deploy) and exits. Needs DATABASE_URL.
FROM build AS migrate
WORKDIR /repo/apps/api
USER node
CMD ["pnpm", "exec", "prisma", "migrate", "deploy"]

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
# Amazon RDS certificate authorities: database connections are verified (sslmode=verify-full).
RUN node -e "fetch('https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem').then(r=>{if(!r.ok)throw new Error(r.status);return r.text()}).then(t=>require('fs').writeFileSync('/opt/rds-ca.pem',t))"
ENV NODE_EXTRA_CA_CERTS=/opt/rds-ca.pem RDS_CA_FILE=/opt/rds-ca.pem
WORKDIR /app
COPY --from=build --chown=node:node /out/node_modules ./node_modules
COPY --from=build --chown=node:node /out/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/api/dist ./dist
USER node
EXPOSE 3000
# Liveness for local runs; on AWS the load balancer and ECS use /v1/health/ready and /v1/health.
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/main.js"]
