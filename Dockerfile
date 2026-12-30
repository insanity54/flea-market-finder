# syntax=docker/dockerfile:1
FROM oven/bun:1.4.0-alpine

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/storage/flea-market-finder.db \
    SEED_PATH=/app/data/seed-markets.json

# Install production dependencies first for better layer caching.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY data/seed-markets.json data/curated-markets.json data/market-intel.json ./data/

# curl is used by Coolify's container healthcheck probe.
RUN apk add --no-cache curl && mkdir -p /app/storage && chown -R bun:bun /app
USER bun

EXPOSE 3000
VOLUME ["/app/storage"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["bun", "src/index.ts"]
