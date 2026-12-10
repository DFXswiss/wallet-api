FROM arm64v8/node:24.24.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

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
