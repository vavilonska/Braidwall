FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
COPY packages/indexer/package.json packages/indexer/
RUN npm ci --no-fund --no-audit
COPY . .
RUN npm run typecheck && npm run build

FROM build AS index-deps
RUN npm ci --workspace @braidwall/indexer --omit=dev --ignore-scripts --no-fund --no-audit

FROM node:24-slim AS indexer
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8788 BRAIDWALL_CODE_DIR=/index BRAIDWALL_CODE_CONFIG=/config/repositories.json
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/* && mkdir /index && chown node:node /index
COPY --from=index-deps /app/node_modules node_modules
COPY --from=build /app/packages/indexer/dist packages/indexer/dist
USER node
CMD ["node", "packages/indexer/dist/index.mjs"]

FROM node:24-slim AS braidwall
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 BRAIDWALL_DATA_DIR=/data
RUN mkdir /data && chown node:node /data
COPY --from=build /app/packages/server/dist packages/server/dist
COPY --from=build /app/packages/web/dist packages/web/dist
USER node
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "packages/server/dist/index.mjs"]
