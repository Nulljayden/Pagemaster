#!/usr/bin/env bash
# Install Poskill Hive directly in a Debian 12 / Ubuntu 22.04+ container or VM
# (e.g. a Proxmox LXC) without Docker. Runs as a systemd service.
#
#   bash install.sh                 # install or update
#   HIVE_REF=main bash install.sh   # pick a branch/tag
#
# Settings go in /etc/poskill-hive.env (same HIVE_* variables as the Docker image).
set -euo pipefail

REPO="${HIVE_REPO:-https://github.com/nulljayden/pagemaster.git}"
REF="${HIVE_REF:-main}"
APP_DIR=/opt/poskill-hive
DATA_DIR=/var/lib/poskill-hive
ENV_FILE=/etc/poskill-hive.env
CLOUDFLARED_VERSION=2025.11.1

[ "$(id -u)" = 0 ] || { echo "Run as root"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

echo "==> Packages"
apt-get update -q
apt-get install -y -q git openssh-client ca-certificates curl gnupg bash nano less python3 make g++

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "==> Node.js 22 (NodeSource)"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q && apt-get install -y -q nodejs
fi

if ! command -v cloudflared >/dev/null; then
  echo "==> cloudflared"
  case "$(dpkg --print-architecture)" in
    amd64) CF_ARCH=amd64 ;; arm64) CF_ARCH=arm64 ;; armhf) CF_ARCH=arm ;; *) CF_ARCH="" ;;
  esac
  if [ -n "$CF_ARCH" ]; then
    curl -fsSL -o /usr/local/bin/cloudflared "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-${CF_ARCH}"
    chmod +x /usr/local/bin/cloudflared
  fi
fi

echo "==> App ($REF)"
id -u hive >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR/home" --shell /bin/bash hive
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch --depth 1 origin "$REF" && git -C "$APP_DIR" reset --hard FETCH_HEAD
else
  git clone --depth 1 --branch "$REF" "$REPO" "$APP_DIR"
fi
(cd "$APP_DIR" && npm ci --omit=dev && npm cache clean --force >/dev/null 2>&1 || true)
install -d -o hive -g hive "$DATA_DIR" "$DATA_DIR/home"

if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<CONF
HIVE_DATA_DIR=$DATA_DIR
HIVE_ADMIN_PORT=38080
HIVE_HOSTING_PORT=38081
# Cluster (optional):
# HIVE_ROLE=worker
# HIVE_JOIN_TOKEN=HIVE1.xxxxx
# HIVE_ADVERTISE_URL=http://$(hostname -I | awk '{print $1}'):38080
CONF
fi

cat > /etc/systemd/system/poskill-hive.service <<UNIT
[Unit]
Description=Poskill Hive
After=network-online.target
Wants=network-online.target

[Service]
User=hive
Group=hive
EnvironmentFile=$ENV_FILE
Environment=NODE_ENV=production HOME=$DATA_DIR/home HIVE_BUILD=$(git -C "$APP_DIR" rev-parse --short HEAD)
WorkingDirectory=$APP_DIR
ExecStart=$(command -v node) src/server.js
Restart=always
RestartSec=3
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now poskill-hive
systemctl restart poskill-hive
echo
echo "Poskill Hive is running: http://$(hostname -I | awk '{print $1}'):38080  (admin / admin)"
