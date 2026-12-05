FROM node:22-slim

WORKDIR /app

# Copy workspace manifests and core package source
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY scripts ./scripts
COPY packages/doc-sync ./packages/doc-sync
COPY apps/cloud-server ./apps/cloud-server

# Build @barocss/doc-sync and add pg for optional Postgres persistence
RUN npm ci --ignore-scripts \
    && node scripts/build-package.mjs packages/doc-sync \
    && npm install --no-save pg

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

EXPOSE 8080

CMD ["node", "apps/cloud-server/src/index.ts"]
