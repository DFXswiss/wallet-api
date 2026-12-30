FROM arm64v8/node:24.24.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Test only, never released: the hermetic sync service with the Spark simulator (docs/sync-service.md, "Spark
# simulator: a test double only"), built only by `docker build --target e2e`. The release workflows build the last
# stage below, which holds nothing of it.
FROM build AS e2e-build
RUN npx tsc -p tsconfig.e2e.json

FROM arm64v8/node:24.24.0-alpine AS e2e
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=e2e-build /app/dist-e2e ./dist-e2e
COPY docker/entrypoint.sh /entrypoint.sh
COPY docker/e2e-entrypoint.sh /e2e-entrypoint.sh
RUN chmod +x /entrypoint.sh /e2e-entrypoint.sh
USER node
EXPOSE 3000 3001
ENTRYPOINT ["/e2e-entrypoint.sh"]

# The EVM simulator of `dev` and `stg` (docs/sync-service.md, "EVM simulator"), an image of its own that only their
# release workflows build, with `--target evm-simulator`. The last stage below holds nothing of it.
FROM build AS evm-simulator-build
RUN npx tsc -p simulators/evm/tsconfig.json

FROM arm64v8/node:24.24.0-alpine AS evm-simulator
ENV NODE_ENV=production
ENV EVM_SIMULATOR_STORAGE=/data/chains.json
WORKDIR /app
COPY --from=build /app/node_modules/@noble ./node_modules/@noble
COPY --from=evm-simulator-build /app/dist-evm-simulator ./dist
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8545
ENTRYPOINT ["node", "dist/simulators/evm/main.js"]

FROM arm64v8/node:24.24.0-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
USER node
# 3000: wallet-api. 3001: health and metrics of the sync service (start command `sync`).
EXPOSE 3000 3001
ENTRYPOINT ["/entrypoint.sh"]
