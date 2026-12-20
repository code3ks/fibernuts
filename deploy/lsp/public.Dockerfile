FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app/deploy/lsp
COPY deploy/lsp/package.json deploy/lsp/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY deploy/lsp/*.mjs ./
COPY wallet/src/hosted/provider.ts /app/wallet/src/hosted/provider.ts
USER 10001:10001
ENTRYPOINT ["node","--disable-warning=ExperimentalWarning","--max-old-space-size=48"]
