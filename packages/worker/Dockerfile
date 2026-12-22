# CloudVault Worker - Multi-stage Dockerfile

FROM node:20-alpine AS builder
# Prisma needs OpenSSL to pick and load its query engine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json package-lock.json* turbo.json tsconfig.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/worker/package.json ./packages/worker/
RUN npm ci --ignore-scripts
COPY packages/shared ./packages/shared
COPY packages/worker ./packages/worker
COPY packages/api/prisma ./packages/api/prisma
RUN npm run build --workspace=@cloudvault/shared
RUN cd packages/worker && npx prisma generate --schema ../api/prisma/schema.prisma
RUN npm run build --workspace=@cloudvault/worker

FROM node:20-alpine AS production
RUN apk add --no-cache openssl
WORKDIR /app
RUN addgroup -g 1001 -S nodejs && adduser -S cloudvault -u 1001
COPY --from=builder /app/packages/worker/dist ./dist
COPY --from=builder /app/packages/worker/generated ./generated
COPY --from=builder /app/packages/worker/package.json ./
COPY --from=builder /app/node_modules ./node_modules
USER cloudvault
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
