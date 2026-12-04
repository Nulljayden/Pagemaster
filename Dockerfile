# Poskill Hive — multi-repo web hosting with clustering.
# Runs under Docker, Podman (rootful/rootless), Kubernetes/OpenShift, Docker Swarm,
# TrueNAS, Unraid, Proxmox LXC (Docker inside) ... on amd64, arm64 and armv7.

# ---- build stage: compile native modules (node-pty)
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime stage
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      git openssh-client ca-certificates curl bash nano less tini \
    && rm -rf /var/lib/apt/lists/*

# cloudflared for Cloudflare Tunnels (TARGETARCH = amd64 / arm64 / arm, set by buildx)
ARG TARGETARCH
ARG CLOUDFLARED_VERSION=2025.11.1
RUN curl -fsSL -o /usr/local/bin/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${TARGETARCH:-amd64}" \
    && chmod +x /usr/local/bin/cloudflared \
    && cloudflared --version

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY catalog ./catalog
COPY docker/entrypoint.sh /usr/local/bin/hive-entrypoint

# Any UID can run the app (OpenShift / `user:` / rootless): the app is readable by
# group 0, and /etc/passwd is group-writable so the entrypoint can register a
# random UID (ssh/git refuse to run for a UID without a passwd entry).
RUN chmod 0755 /usr/local/bin/hive-entrypoint \
    && chgrp -R 0 /app && chmod -R g=u /app \
    && chmod g=u /etc/passwd /etc/group \
    && mkdir -p /data && chgrp 0 /data && chmod 0775 /data

# Commit the image was built from (shown in the UI sidebar).
# Ports and paths are not set here on purpose: the defaults live in src/config.js
# (data /data, admin 38080, sites 38081), so both HIVE_ADMIN_PORT and the older
# ADMIN_PORT style variables from your compose file keep working.
ARG GIT_SHA=dev
ENV HIVE_BUILD=${GIT_SHA} \
    NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false

LABEL org.opencontainers.image.title="Poskill Hive" \
      org.opencontainers.image.description="Self-hosted multi-repo web hosting with clustering, file browser, terminal, users/SSO and Cloudflare Tunnels" \
      org.opencontainers.image.licenses="MIT"

VOLUME ["/data"]
EXPOSE 38080 38081

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "/app/src/healthcheck.js"]

STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "hive-entrypoint"]
CMD ["node", "src/server.js"]
