FROM oven/bun:1.4.4-alpine AS bun

# Node 22 y no 20: `@supabase/supabase-js` 2.119 exige Node 22+ y al crear el
# cliente de Supabase revienta con "Node.js detected but native WebSocket not
# found" en Node 20. Sin eso la API no puede tener SUPABASE_KEY (y con ella no
# puede subir ni borrar archivos en el bucket).
FROM node:22-alpine AS base

FROM base AS build-tools
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

FROM build-tools AS pruner
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY . .
RUN bun x "turbo@$(node -p 'require("./package.json").devDependencies.turbo')" prune --scope=api --docker

FROM build-tools AS builder
RUN apk add --no-cache libc6-compat openssl
WORKDIR /app
COPY --from=pruner /app/out/json/ ./
COPY --from=pruner /app/out/bun.lock ./bun.lock

ENV CI=true
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    set -eu; \
    ( while :; do echo "[shopylink] instalando dependencias (sigue en curso)..."; sleep 30; done ) & \
    KEEPALIVE=$!; \
    trap 'kill "$KEEPALIVE" 2>/dev/null || true' EXIT; \
    bun install --frozen-lockfile

# Copy source files and build
COPY --from=pruner /app/out/full/ .
COPY turbo.json turbo.json

# Build api
RUN bun run prisma generate --schema=packages/database/prisma/schema.prisma
RUN bun run turbo run build --filter=api... --concurrency=1

# Remove development dependencies from the Node.js runtime image.
FROM builder AS prod-deps
RUN bun prune --production

# Copy generated Prisma client (the actual artifacts)
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma

# Phase 3: Runner
FROM base AS runner
WORKDIR /app

# Install openssl for Prisma and libc6-compat for sharp (Alpine)
RUN apk add --no-cache openssl libc6-compat

# Don't run production as root
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nestjs
USER nestjs

COPY --from=builder --chown=nestjs:nodejs /app/apps/api/dist ./dist
COPY --from=prod-deps --chown=nestjs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nestjs:nodejs /app/packages/database ./packages/database
COPY --from=builder --chown=nestjs:nodejs /app/package.json ./package.json

EXPOSE 3001

CMD ["node", "dist/main"]
