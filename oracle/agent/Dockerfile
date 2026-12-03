# syntax=docker/dockerfile:1

# ── Build: compile TypeScript ──────────────────────────────────────────────────
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ── Runtime ────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    STATE_DIR=/var/lib/rootkey-oracle
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# The state directory must outlive the container — mount a volume here.
RUN mkdir -p /var/lib/rootkey-oracle && chown node:node /var/lib/rootkey-oracle
VOLUME /var/lib/rootkey-oracle

# Unprivileged: the agent only makes outbound connections (Oracle listener,
# ROOTKey API) and writes to its state directory.
USER node

# The built-in SQLite module still prints an ExperimentalWarning on Node 22.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
