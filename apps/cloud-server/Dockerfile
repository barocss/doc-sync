FROM node:22-slim

WORKDIR /app

# Copy workspace manifests, build scripts, core + widget packages, and cloud server
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY scripts ./scripts
COPY packages/doc-sync ./packages/doc-sync
COPY packages/doc-sync-cloud ./packages/doc-sync-cloud
COPY packages/doc-sync-widget ./packages/doc-sync-widget
COPY apps/cloud-server ./apps/cloud-server

# Build @barocss/doc-sync, @barocss/doc-sync-cloud, and @barocss/doc-sync-widget and add pg
RUN npm ci --ignore-scripts \
    && npm run build --workspace @barocss/doc-sync \
    && npm run build --workspace @barocss/doc-sync-cloud \
    && npm run build --workspace @barocss/doc-sync-widget \
    && npm install --no-save pg

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/cloud-server/src/index.ts"]
