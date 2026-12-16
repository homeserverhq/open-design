# syntax=docker/dockerfile:1

# Pin the OpenDesign base image version here. Compose can override this with
# the OD_VERSION variable from .env.
ARG OD_VERSION=0.27.4

FROM docker.io/library/node:24-alpine AS build

WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM ghcr.io/nexu-io/od:${OD_VERSION}

# Reuse the pinned OpenDesign runtime image so `od mcp` and the sidecar use the
# same Node 24 and MCP SDK generation. The stock image intentionally has no
# agent CLIs.
USER root
WORKDIR /opt/opendesign-mcp
COPY --from=build /build/package.json ./package.json
COPY --from=build /build/dist ./dist
COPY --from=build /build/node_modules ./node_modules
RUN mkdir -p /opt/opendesign-mcp \
    && chown -R open-design:open-design /opt/opendesign-mcp

USER open-design

ENV NODE_ENV=production \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=7457 \
    OD_DAEMON_URL=http://127.0.0.1:7456 \
    OD_CLI_PATH=/app/apps/daemon/dist/cli.js \
    OD_MCP_TOKENS_FILE=/run/secrets/opendesign-mcp-tokens.json

EXPOSE 7457

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/opt/opendesign-mcp/dist/main.js"]
