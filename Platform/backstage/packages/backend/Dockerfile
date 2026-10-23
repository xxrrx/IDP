# syntax=docker/dockerfile:1.7

# Build from the repository root:
# docker build -f packages/backend/Dockerfile .
FROM node:22-bookworm-slim AS build

RUN apt-get update && \
    apt-get install -y --no-install-recommends build-essential python3 libsqlite3-dev && \
    rm -rf /var/lib/apt/lists/* && \
    corepack enable && \
    corepack prepare yarn@1.22.22 --activate

WORKDIR /app
COPY package.json yarn.lock backstage.json ./
COPY packages/app/package.json ./packages/app/package.json
COPY packages/backend/package.json ./packages/backend/package.json
COPY plugins ./plugins

ARG FRONTEND_URL=http://localhost:7007
ARG BACKEND_URL=http://localhost:7007
ENV FRONTEND_URL=${FRONTEND_URL} \
    BACKEND_URL=${BACKEND_URL} \
    NODE_OPTIONS=--max-old-space-size=4096

RUN --mount=type=cache,target=/usr/local/share/.cache/yarn,sharing=locked \
    yarn install --frozen-lockfile --non-interactive --network-timeout 300000
COPY . .
RUN yarn tsc
RUN yarn build:backend --config /app/app-config.yaml --config /app/app-config.compose.yaml

FROM node:22-bookworm-slim AS production-dependencies

RUN apt-get update && \
    apt-get install -y --no-install-recommends build-essential python3 libsqlite3-dev && \
    rm -rf /var/lib/apt/lists/* && \
    corepack enable && \
    corepack prepare yarn@1.22.22 --activate

WORKDIR /app
COPY --from=build /app/yarn.lock /app/package.json /app/packages/backend/dist/skeleton.tar.gz ./
RUN tar xzf skeleton.tar.gz && rm skeleton.tar.gz
RUN --mount=type=cache,target=/usr/local/share/.cache/yarn,sharing=locked \
    yarn install --frozen-lockfile --production --non-interactive --network-timeout 300000

FROM node:22-bookworm-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends libsqlite3-0 openssh-client && \
    rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
USER node
WORKDIR /app

COPY --from=production-dependencies --chown=node:node /app ./
COPY --from=build --chown=node:node /app/examples ./examples
COPY --from=build --chown=node:node /app/app-config.yaml /app/app-config.compose.yaml ./
COPY --from=build --chown=node:node --chmod=755 /app/packages/backend/docker-entrypoint.sh ./docker-entrypoint.sh
COPY --from=build --chown=node:node /app/packages/backend/dist/bundle.tar.gz ./
RUN tar xzf bundle.tar.gz && rm bundle.tar.gz

EXPOSE 7007
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7007/.backstage/health/v1/readiness').then(async r => { const body = await r.json(); if (!r.ok || body.status !== 'ok') process.exit(1) }).catch(() => process.exit(1))"]

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "packages/backend", "--config", "app-config.yaml", "--config", "app-config.compose.yaml"]
