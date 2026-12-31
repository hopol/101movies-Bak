FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Optional private overlay payloads passed only during builder stage (never baked into runner image)
ARG M3U8_FILTER_GZ_1=""
ARG M3U8_FILTER_GZ_2=""
ARG M3U8_FILTER_GZ_3=""
ARG TMDB_SEARCH_GZ_1=""
ARG TMDB_SEARCH_GZ_2=""
ARG TMDB_SEARCH_GZ_3=""
ARG VOD_CATALOG_GZ_1=""
ARG VOD_CATALOG_GZ_2=""
ARG VOD_CATALOG_GZ_3=""
ARG SITE_DOMAIN=""
ARG GUIDE_URL=""
ARG CONTACT_EMAIL=""
ARG DISABLE_DOMAIN_MOVE_CARD=""
ARG API_TOKEN_CURRENT=""
ARG VITE_BACKUP_API_ORIGIN=""

ENV M3U8_FILTER_GZ_1=$M3U8_FILTER_GZ_1 \
    M3U8_FILTER_GZ_2=$M3U8_FILTER_GZ_2 \
    M3U8_FILTER_GZ_3=$M3U8_FILTER_GZ_3 \
    TMDB_SEARCH_GZ_1=$TMDB_SEARCH_GZ_1 \
    TMDB_SEARCH_GZ_2=$TMDB_SEARCH_GZ_2 \
    TMDB_SEARCH_GZ_3=$TMDB_SEARCH_GZ_3 \
    VOD_CATALOG_GZ_1=$VOD_CATALOG_GZ_1 \
    VOD_CATALOG_GZ_2=$VOD_CATALOG_GZ_2 \
    VOD_CATALOG_GZ_3=$VOD_CATALOG_GZ_3 \
    SITE_DOMAIN=$SITE_DOMAIN \
    GUIDE_URL=$GUIDE_URL \
    CONTACT_EMAIL=$CONTACT_EMAIL \
    DISABLE_DOMAIN_MOVE_CARD=$DISABLE_DOMAIN_MOVE_CARD \
    API_TOKEN_CURRENT=$API_TOKEN_CURRENT \
    VITE_BACKUP_API_ORIGIN=$VITE_BACKUP_API_ORIGIN

RUN npm run build \
  && npx esbuild server.ts --bundle --platform=node --format=cjs --packages=external --outfile=dist/server.cjs

FROM node:22-slim AS runner
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public/fonts ./public/fonts

RUN mkdir -p /data && chown -R node:node /app /data

ENV NODE_ENV=production \
    PORT=3000 \
    SYNC_SQLITE_PATH=/data/sync.sqlite

USER node
EXPOSE 3000
CMD ["node", "dist/server.cjs"]
