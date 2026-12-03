# syntax=docker/dockerfile:1.7
# Trekk web (store portal, staff consoles, customer web). Next.js standalone server.
#   docker build -f infra/docker/web.Dockerfile --build-arg API_URL=http://api.internal:3000 -t trekk-web .
# API_URL is where the web server proxies /v1 (baked into the routes at build time); TENANT_SLUG is read at run time.
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /repo

FROM base AS build
ARG API_URL=http://localhost:3000
ENV API_URL=$API_URL NEXT_OUTPUT=standalone
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @trekk/web...
RUN pnpm --filter @trekk/web build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3100 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3100
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD node -e "fetch('http://127.0.0.1:3100/staff/sign-in').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/web/server.js"]
