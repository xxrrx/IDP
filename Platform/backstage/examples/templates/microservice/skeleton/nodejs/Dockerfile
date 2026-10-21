FROM node:22-alpine AS test
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY test ./test
RUN npm test

FROM node:22-alpine
ARG SOURCE_SHA=unknown
ENV APP_VERSION=$SOURCE_SHA
ENV NODE_ENV=production
WORKDIR /app
COPY --from=test /app/package.json ./package.json
COPY --from=test /app/src ./src
USER node
EXPOSE 8080 9090
CMD ["node", "src/server.js"]
