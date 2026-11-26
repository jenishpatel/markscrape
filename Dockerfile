# Multi-stage lightweight production Dockerfile
FROM node:24-slim AS builder

WORKDIR /app

# Install pnpm (pinned version matching pnpm-lock.yaml)
RUN npm install -g pnpm@10.30.3

# Install dependencies
COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

# Copy source and build
COPY src ./src
COPY public ./public
RUN pnpm run build

# Runtime Stage
FROM node:24-slim AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0

RUN npm install -g pnpm@10.30.3

# Copy production dependencies only
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

# Copy compiled artifacts & static files
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
RUN mkdir -p /app/data && chown -R node:node /app/data

# Run as non-root user for security
USER node

VOLUME ["/app/data"]
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3001/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
