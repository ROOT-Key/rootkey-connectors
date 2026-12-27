# syntax=docker/dockerfile:1

# ibm_db is a native module that needs IBM's Db2 CLI driver (clidriver).
#  - It is NOT supported on Alpine (musl): the IBM driver is built for glibc,
#    so this image is Debian (bookworm-slim) on purpose.
#  - `npm ci` downloads the CLI driver from IBM (public.dhe.ibm.com) into
#    node_modules/ibm_db/installer/clidriver, so the BUILD needs outbound access
#    to that host. The running container does not.
#  - Only linux/amd64 (x86_64) has a prebuilt driver we have tested; other
#    platforms are not covered here (see README → "What was verified").

# ── Build: compile TypeScript ──────────────────────────────────────────────────
FROM node:22-bookworm-slim AS build
# Pin IBM's CLI driver (e.g. --build-arg CLIDRIVER_VERSION=v12.1.0). Empty = whatever
# IBM serves when the image is built, so two builds a week apart can differ. The
# download has no checksum either way (see README, "What was verified"). Not tested here.
ARG CLIDRIVER_VERSION=""
ENV CLIDRIVER_DOWNLOAD_VERSION=${CLIDRIVER_VERSION}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ── Runtime ────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim
# DB2CODEPAGE=1208 (UTF-8): the CLI driver takes its client code page from the
# locale, a container has none, and without this every non-ASCII character is
# silently corrupted. The agent sets it too and refuses to run if the code page
# is wrong; it is repeated here so that it is visible.
#
# LD_LIBRARY_PATH points at IBM's driver libraries: in this image the dynamic
# loader did not find libdb2.so.1 from the add-on's own RUNPATH (tested), and
# IBM's installation notes ask for this variable.
ENV NODE_ENV=production \
    STATE_DIR=/var/lib/rootkey-db2 \
    DB2CODEPAGE=1208 \
    LD_LIBRARY_PATH=/app/node_modules/ibm_db/installer/clidriver/lib
WORKDIR /app

# IBM's libdb2 links libxml2, which node:22-bookworm-slim does not have: without
# it `require("ibm_db")` fails with ERR_DLOPEN_FAILED (libxml2.so.2: cannot open
# shared object file). Found by running the image; everything else the driver
# loads (libpam, libstdc++, libcrypt) is in the base image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libxml2 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# The state directory must outlive the container — mount a volume here.
RUN mkdir -p /var/lib/rootkey-db2 && chown node:node /var/lib/rootkey-db2
VOLUME /var/lib/rootkey-db2

# Unprivileged: the agent only makes outbound connections (Db2 server, ROOTKey
# API) and writes to its state directory.
USER node

# The built-in SQLite module still prints an ExperimentalWarning on Node 22.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
