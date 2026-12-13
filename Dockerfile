FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
RUN npm ci --no-fund --no-audit
COPY . .
RUN npm run typecheck && npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 BRAIDWALL_DATA_DIR=/data
RUN mkdir /data && chown node:node /data
COPY --from=build /app/packages/server/dist packages/server/dist
COPY --from=build /app/packages/web/dist packages/web/dist
USER node
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "packages/server/dist/index.mjs"]
