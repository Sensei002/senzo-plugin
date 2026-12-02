FROM node:20-alpine AS base
WORKDIR /app
ENV NODE_ENV=production

# package files first for better layer caching
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

# addon port + optional tuning. See .env.example for every switch.
ENV PORT=7000 \
    PROVIDERS=novahd,hollymoviehd,flexplay \
    USE_PROXY=auto \
    EXTERNAL_URLS=true

EXPOSE 7000
HEALTHCHECK --interval=60s --timeout=10s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]
