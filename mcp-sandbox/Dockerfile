FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/manifest/package.json packages/manifest/package.json
COPY mcp-sandbox/package.json mcp-sandbox/package.json
RUN npm ci --omit=dev --workspace @sandbox/mcp-sandbox --include-workspace-root
COPY packages/manifest packages/manifest
COPY infra/agents/sync.ts infra/agents/sync.ts
COPY infra/mcp-key.ts infra/mcp-key.ts
COPY infra/tool-issue.ts infra/ci-diagnostics.ts infra/
COPY registry/sources.yaml registry/sources.yaml
COPY templates/new-tool templates/new-tool
COPY mcp-sandbox/src mcp-sandbox/src
USER node
EXPOSE 8080
CMD ["node", "mcp-sandbox/src/main.ts", "--http"]
