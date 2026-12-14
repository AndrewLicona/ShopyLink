FROM oven/bun:1.4.4-alpine AS bun

FROM node:22-alpine AS base

FROM base AS build-tools
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

FROM build-tools AS pruner
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY . .
RUN bun x "turbo@$(node -p 'require("./package.json").devDependencies.turbo')" prune --scope=web --docker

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

# Build args
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_FRONTEND_URL
ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL
ENV NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_FRONTEND_URL=$NEXT_PUBLIC_FRONTEND_URL

# Build web - this generates the standalone server
RUN bun run turbo run build --filter=web... --concurrency=1

# La ruta /og/[slug] usa `@vercel/og` para componer la imagen de compartir.
# Ese modulo se queda como dependencia externa y lee la fuente (.ttf) y los
# modulos wasm desde el disco con `import.meta.url` (en la misma carpeta que
# index.node.js). El trazado de archivos de Next solo copia el
# `index.node.js`, asi que sin estos archivos la ruta revienta al generar la
# imagen. Se copian a mano junto al bundle.
# Si la ruta cambia en una version de Next, el paso no puede tumbar el
# deploy: se avisa en el log y sigue.
RUN set -eux; \
    OG_DST=/app/apps/web/.next/standalone/node_modules/next/dist/compiled/@vercel/og; \
    if [ -d "$OG_DST" ]; then \
        for OG_SRC in /app/node_modules/next/dist/compiled/@vercel/og /app/apps/web/node_modules/next/dist/compiled/@vercel/og; do \
            if [ -d "$OG_SRC" ]; then \
                cp -f "$OG_SRC"/*.ttf "$OG_SRC"/*.wasm "$OG_DST"/ 2>/dev/null || true; \
                echo "[shopylink] assets de @vercel/og copiados desde $OG_SRC"; \
                break; \
            fi; \
        done; \
        ls -la "$OG_DST"; \
    else \
        echo "[shopylink] no hay bundle standalone: se omite copiar los assets de @vercel/og"; \
    fi

# Phase 3: Runner
FROM base AS runner
WORKDIR /app

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs
USER nextjs

COPY --from=builder /app/apps/web/public ./apps/web/public

# Automatically leverage output traces to reduce image size
# https://nextjs.org/docs/advanced-features/output-file-tracing
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/next.config.js ./apps/web/next.config.js
COPY --from=builder --chown=nextjs:nodejs /app/apps/web/.next/static ./apps/web/.next/static

EXPOSE 8191

ENV PORT=8191
ENV HOSTNAME=0.0.0.0

CMD ["node", "apps/web/server.js"]
