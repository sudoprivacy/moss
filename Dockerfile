# SudoCloud server image: the bundled Node server plus the built web app.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY web ./web
RUN npm run typecheck && npm run build && npm run web:build

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    SUDOCLOUD_DATA_DIR=/data \
    SUDOCLOUD_WEB_ROOT=/app/web/dist \
    SUDOCLOUD_CONFIG=/etc/sudocloud/sudocloud.json
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force \
 && mkdir -p /data /etc/sudocloud && chown node:node /data
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY deploy/sudocloud.example.json /etc/sudocloud/sudocloud.json
USER node
VOLUME /data
EXPOSE 43200
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:43200/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/sudocloud.mjs"]
