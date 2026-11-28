FROM node:22-slim AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts index.html ./
COPY src ./src
COPY server ./server
COPY server.ts ./
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/data
ENV WATCH_DIRS=/app/data/watch
ENV FRONTEND_DIST=/app/dist

COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY server ./server
COPY server.ts ./
COPY data/gst_rates_v1.json ./data/gst_rates_v1.json

EXPOSE 3000
CMD ["npx", "tsx", "server.ts"]
