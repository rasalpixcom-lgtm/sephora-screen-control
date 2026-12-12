FROM node:24-bookworm-slim AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
FROM node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 CONTENT_VIDEO_DEFAULT_DIR=/app/uploads/content-videos
COPY --from=builder --chown=node:node /app/.next/standalone ./
# The migration CLI imports the ESM entry point outside Next.js server tracing.
COPY --from=builder --chown=node:node /app/node_modules/pg-connection-string ./node_modules/pg-connection-string
COPY --from=builder --chown=node:node /app/db/postgres-migrations ./db/postgres-migrations
COPY --from=builder --chown=node:node /app/scripts/migrate-postgres.mjs /app/scripts/postgres-connection-options.mjs ./scripts/
RUN mkdir -p /app/uploads && chown node:node /app/uploads && chmod 700 /app/uploads
USER node
RUN node --input-type=module -e 'await import("./scripts/migrate-postgres.mjs")'
EXPOSE 3000
CMD ["node", "server.js"]
