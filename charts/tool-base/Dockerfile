# Единый образ для любого тула. Тул не пишет свой Dockerfile.
# Контекст сборки — корень репозитория тула (tool.yaml, src/, ui/ в корне).
# Каркас — npm-пакеты @sandbox/* из registry Gitea стенда, версии фиксирует package-lock.json тула.
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning

# В деплоере сборка идёт в сети ci (BUILD_NETWORK), gitea:3000 доступен; на машине разработчика
# deploy.ts подставляет host.docker.internal:13000. Чтение пакетов публичное, секретов не нужно.
# package-lock не коммитим (URL тарболов в нём — хост автора): установка по package.json.
ARG NPM_REGISTRY=http://gitea:3000/api/packages/platform/npm
RUN echo "@sandbox:registry=${NPM_REGISTRY}" > .npmrc

COPY package.json ./
RUN --mount=type=cache,target=/root/.npm,id=sandbox-npm \
    npm install --no-audit --no-fund

COPY tool.yaml tsconfig.json ./
COPY src src
COPY ui ui
RUN --mount=type=cache,target=/root/.npm,id=sandbox-npm \
    if [ -f ui/app.tsx ]; then \
      npx esbuild ui/app.tsx --bundle --minify --format=esm \
        --jsx=automatic --jsx-import-source=preact --outfile=dist/app.js; \
    fi

ENV NODE_ENV=production
USER node
EXPOSE 3000
HEALTHCHECK --interval=3s --timeout=3s --retries=20 \
  CMD node -e "fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.ts"]
