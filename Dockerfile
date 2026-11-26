# Multi-stage lightweight production Dockerfile
FROM node:24-alpine AS builder

WORKDIR /app

# Install pnpm (pinned version for reproducible builds)
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate

# Install dependencies
COPY package.json pnpm-lock.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile

# Copy source and build
COPY src ./src
COPY public ./public
RUN pnpm run build

# Runtime Stage
FROM node:24-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0

RUN corepack enable && corepack prepare pnpm@10.30.3 --activate

# Copy production dependencies only
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

# Copy compiled artifacts & static files
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
RUN mkdir -p /app/data

# Run as non-root user for security
RUN addgroup -S markscrape && adduser -S markscrape -G markscrape
USER markscrape

VOLUME ["/app/data"]
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3001/health || exit 1

CMD ["node", "dist/index.js"]
