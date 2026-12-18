# syntax=docker/dockerfile:1.7
ARG NODE_VERSION=22-bookworm-slim

# ---------- Dependencies (cached layer) ----------
FROM node:${NODE_VERSION} AS deps
WORKDIR /app
# Toolchain for native addons (better-sqlite3 / argon2); not shipped in runtime.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

# ---------- Build server + SPA ----------
FROM deps AS build
COPY tsconfig.json tsconfig.web.json vite.config.ts index.html ./
COPY src ./src
COPY public ./public
RUN npm run build \
 && npm prune --omit=dev \
 && npm cache clean --force

# ---------- Hardened runtime ----------
FROM node:${NODE_VERSION} AS runtime
ARG VERSION=1.0.1
ARG VCS_REF=unknown
ARG BUILD_DATE=unknown
LABEL org.opencontainers.image.title="TempoDNS" \
      org.opencontainers.image.description="Secure, web-configurable time-based DNS scheduler for Cloudflare" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    APP_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./package.json

USER node
EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=20s --timeout=5s --start-period=12s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server/index.js"]
