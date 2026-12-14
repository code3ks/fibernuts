FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base
WORKDIR /operator
COPY package.json package-lock.json ./

FROM base AS drill
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY tenant-drill.mjs ./
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "tenant-drill.mjs"]

FROM base AS operator
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY provision.mjs ./
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "provision.mjs"]
