# Multi-stage build: React Operate-mode console + Node 24 TypeScript backend
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY web/package.json web/package-lock.json* ./web/
RUN npm --prefix web ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV SQLITE_PATH=/tmp/tomato.db

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY src/infra/db/schema.sql ./dist/infra/db/schema.sql

RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "dist/server.js"]
