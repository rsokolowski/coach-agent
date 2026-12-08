FROM node:22-alpine AS deps
RUN apk add --no-cache libc6-compat && corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
# Dummy values: src/server/db/client.ts throws at import if DATABASE_URL is unset;
# the pool connects lazily so no real DB is touched during build.
ENV NEXT_TELEMETRY_DISABLED=1 \
    DATABASE_URL=postgres://build:build@localhost:5432/build \
    AUTH_SECRET=build-only-not-a-secret
RUN pnpm build
# Self-contained migration runner (drizzle migrator + pg bundled): standalone output
# only traces server.js imports and tsx is a devDep, so bundle to CJS.
RUN pnpm exec esbuild scripts/migrate.ts --bundle --platform=node --target=node22 \
      --format=cjs --external:pg-native --outfile=migrate.cjs

FROM node:22-alpine AS runner
WORKDIR /app
# ffmpeg/ffprobe: clip duration probe (upload) + highlight frame extraction (analyze_clip).
RUN apk add --no-cache ffmpeg
# DATA_ROOT holds the per-user KB notes + photos (spec: /data/users/{uid}/**).
# /app is root-owned and ephemeral; point the data dir at /data, owned by the
# unprivileged runtime user, so production compose can mount a volume there.
# NEXT_MANUAL_SIG_HANDLE disables Next standalone's own SIGTERM/SIGINT handler
# (start-server.js registers cleanup → server.close() → process.exit(143) unless it's
# set), which would exit before our job-runner drain (registerShutdownHandlers in
# src/server/jobs/runner.ts) requeues an in-flight turn. We own the full shutdown:
# drain, requeue, then process.exit. Read from the server process env at startup.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 \
    DATA_ROOT=/data NEXT_MANUAL_SIG_HANDLE=1
RUN mkdir -p /data && chown node:node /data
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# YAML config read at runtime via readFileSync (CONFIG_FILE=config/<your prod config>.yaml).
# Next's standalone tracer doesn't follow dynamic readFileSync, so copy it explicitly.
COPY --from=build /app/config ./config
COPY --from=build /app/migrate.cjs ./migrate.cjs
COPY --from=build /app/drizzle ./drizzle
USER node
EXPOSE 3000
VOLUME ["/data"]
CMD ["sh", "-c", "node migrate.cjs && exec node server.js"]
