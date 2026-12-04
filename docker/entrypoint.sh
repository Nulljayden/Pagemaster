#!/bin/sh
# Poskill Hive container entrypoint. Works the same under Docker, Podman (rootful
# or rootless), Kubernetes/OpenShift (random UID), LXC and Docker-in-LXC.
#
#  - Running as root with PUID/PGID set (TrueNAS, Unraid, linuxserver-style):
#    fixes ownership of the data volume, then drops to that user.
#  - Running as any other UID (user: 1000, OpenShift random UID, rootless):
#    makes sure the UID has a passwd entry (ssh/git need one) and a writable HOME.
set -e

DATA_DIR="${HIVE_DATA_DIR:-${DATA_DIR:-/data}}"
export HIVE_DATA_DIR="$DATA_DIR"

if [ "$(id -u)" = "0" ] && [ -n "${PUID:-}" ] && [ "${PUID}" != "0" ]; then
  PGID="${PGID:-$PUID}"
  mkdir -p "$DATA_DIR"
  if ! getent passwd "$PUID" >/dev/null 2>&1; then
    echo "hive:x:${PUID}:${PGID}:Poskill Hive:${DATA_DIR}/home:/bin/bash" >> /etc/passwd 2>/dev/null || true
  fi
  if ! getent group "$PGID" >/dev/null 2>&1; then
    echo "hive:x:${PGID}:" >> /etc/group 2>/dev/null || true
  fi
  # Only walk the whole volume when its top level isn't ours yet (first start / PUID change)
  if [ "$(stat -c %u "$DATA_DIR")" != "$PUID" ] || [ "$(stat -c %g "$DATA_DIR")" != "$PGID" ]; then
    echo "[entrypoint] giving ${DATA_DIR} to ${PUID}:${PGID}"
    chown -R "${PUID}:${PGID}" "$DATA_DIR" || echo "[entrypoint] warning: could not chown ${DATA_DIR} (read-only or NFS root_squash?)"
  fi
  export HOME="${DATA_DIR}/home"
  mkdir -p "$HOME" && chown "${PUID}:${PGID}" "$HOME" 2>/dev/null || true
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- "$0" "$@"
fi

# Any non-root UID without a passwd entry (OpenShift-style random UID)
if ! whoami >/dev/null 2>&1; then
  if [ -w /etc/passwd ]; then
    echo "hive:x:$(id -u):$(id -g):Poskill Hive:${DATA_DIR}/home:/bin/bash" >> /etc/passwd
  fi
fi

# git/npm/ssh need a writable HOME; keep it on the data volume when / is read-only
if [ -z "${HOME:-}" ] || [ "$HOME" = "/" ] || ! { mkdir -p "$HOME" 2>/dev/null && [ -w "$HOME" ]; }; then
  export HOME="${DATA_DIR}/home"
fi
mkdir -p "$HOME" 2>/dev/null || true

if ! [ -w "$DATA_DIR" ]; then
  echo "[entrypoint] ERROR: ${DATA_DIR} is not writable by uid $(id -u). Mount a volume there that this user can write," >&2
  echo "             or run as root with PUID/PGID set so ownership can be fixed automatically." >&2
  exit 1
fi

exec "$@"
