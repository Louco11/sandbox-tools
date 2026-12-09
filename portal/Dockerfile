# Главная страница песочницы. Контекст сборки — корень репозитория.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_OPTIONS=--disable-warning=ExperimentalWarning
COPY package.json package-lock.json ./
COPY packages/manifest/package.json packages/manifest/package.json
COPY packages/registry/package.json packages/registry/package.json
COPY portal/package.json portal/package.json
RUN npm ci --omit=dev -w @sandbox/portal -w @sandbox/manifest && npm cache clean --force
COPY packages/manifest packages/manifest
COPY packages/registry packages/registry
COPY packages/ui-kit/src/styles.ts packages/ui-kit/src/styles.ts
COPY infra/agents/sync.ts infra/agents/sync.ts
COPY templates/new-connector templates/new-connector
COPY portal portal
USER node
EXPOSE 3000
CMD ["node", "portal/src/main.ts"]
