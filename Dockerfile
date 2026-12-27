# The deck-helper web app (dh-web) with the dh CLI. Guide: docs/DOCKER.md.

# ---- build the web UI ----
# The output is static files, so this stage always runs on the builder's own architecture (no emulation).
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
# manifests first, so the install layer is reused until a dependency changes
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY packages/cli/package.json packages/cli/
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/store-postgres/package.json packages/store-postgres/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
RUN npm run build

# ---- the image that runs ----
FROM node:24-alpine
# tini passes `docker stop` on to Node, which would ignore it as process 1
RUN apk add --no-cache tini
ENV NODE_ENV=production \
    DECKHELPER_DECKS_DIR=/data/decks \
    DECKHELPER_CACHE_DIR=/data/cache \
    DECKHELPER_CONFIG_DIR=/etc/deck-helper
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY packages/cli/package.json packages/cli/
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/store-postgres/package.json packages/store-postgres/
# Runtime dependencies only. The code stays owned by root, so the app cannot change itself.
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force \
 && ln -s /app/apps/web/server/main.ts /usr/local/bin/dh-web \
 && ln -s /app/packages/cli/src/main.ts /usr/local/bin/dh \
 && install -d -o node -g node -m 0700 /data
COPY packages packages
COPY apps/web/server apps/web/server
COPY --from=build /app/apps/web/dist apps/web/dist
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/',{redirect:'manual'}).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--"]
# Without accounts configured the server refuses to listen on 0.0.0.0, so a bare `docker run` stops with an
# explanation instead of serving decks to anyone. See docs/DOCKER.md.
CMD ["dh-web", "--host", "0.0.0.0", "--no-browser"]
