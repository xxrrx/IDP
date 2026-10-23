FROM node:22-alpine AS test
WORKDIR /app
COPY package.json package-lock.json ./
COPY src ./src
COPY test ./test
RUN npm ci --ignore-scripts --no-audit --no-fund && npm test

FROM node:22-alpine
ARG SOURCE_SHA=dev
ENV NODE_ENV=production APP_VERSION=$SOURCE_SHA APP_NAME=${{ values.appName }} APP_ENVIRONMENT=development PORT=8080 METRICS_PORT=9090
WORKDIR /app
COPY --from=test /app/package.json ./package.json
COPY --from=test /app/package-lock.json ./package-lock.json
COPY --from=test /app/src ./src
USER node
EXPOSE 8080 9090
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
