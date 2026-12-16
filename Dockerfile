# Staging images (DC-030). Targets: api, web.
FROM node:24.21.0-alpine AS build
RUN npm install -g npm@11.19.0
WORKDIR /app
COPY . .
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_PUBLISHABLE_KEY
RUN npm ci --no-fund && npm run build

FROM build AS pruned
RUN npm prune --omit=dev --no-fund

FROM node:24.21.0-alpine AS api
ENV NODE_ENV=production
WORKDIR /app
COPY --from=pruned /app /app
USER node
CMD ["node", "apps/api/dist/server.js"]

FROM caddy:2.10.2-alpine AS web
COPY infra/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv
