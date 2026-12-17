# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    RSSLISTENER_DATA_DIR=/data \
    PORT=8080 \
    SMTP_INBOUND_PORT=2525 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
# Optional headless browser for JavaScript-heavy pages: --build-arg WITH_BROWSER=true
ARG WITH_BROWSER=false
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
RUN if [ "$WITH_BROWSER" = "true" ]; then npm install --no-save playwright && npx playwright install --with-deps chromium \
      && chmod -R a+rX /ms-playwright; fi \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080 2525
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/src/cli.js", "serve"]
