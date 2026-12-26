FROM node:22-bookworm-slim AS builder
WORKDIR /srv/ivan
RUN npm install --global pnpm@10.34.4
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
COPY packages/ai/package.json packages/ai/
COPY packages/core/package.json packages/core/
COPY packages/data/package.json packages/data/
COPY packages/db/package.json packages/db/
COPY packages/engine/package.json packages/engine/
RUN pnpm install --ignore-scripts --prod --frozen-lockfile --filter @ivan/server... --filter @ivan/worker...
RUN cd apps/worker && node --import tsx -e "new (require('better-sqlite3'))(':memory:').close()" && cd ../../packages/data && node -e "require('@duckdb/node-api').DuckDBInstance.create(':memory:').then(db=>db.closeSync())"
COPY . .
FROM node:22-bookworm-slim
WORKDIR /srv/ivan
COPY --from=builder /srv/ivan ./
USER node
ENV NODE_ENV=production DATA_DIR=/tmp/ivan PORT=8080
EXPOSE 8080
WORKDIR /srv/ivan/apps/worker
CMD ["node","--import","tsx","src/cloud/main.ts"]
