# Poskill Hive

A self-hosted control panel that hosts websites straight from git repositories, on one machine or on a **cluster** of them. In the app it's just **Hive**.

It ships as one container image that runs under **any container runtime**: Docker, Podman (rootful or rootless), Kubernetes / k3s / OpenShift, TrueNAS SCALE, Unraid, Synology, Portainer, Dockge, or Docker inside a Proxmox LXC/VM. It also installs natively in a plain LXC or VM, without Docker. Images are built for **amd64, arm64 and armv7** (Raspberry Pi).

- **Web UI** to add any number of repos from any git host (GitHub, GitLab, Bitbucket, Gitea/Forgejo/Codeberg, Azure DevOps, or self-hosted). HTTPS repos use tokens and SSH repos use a deploy key.
- **Git tokens.** Stored encrypted. Each site picks up the matching token by host automatically.
- **App catalog.** 70+ ready-to-deploy apps, games, dashboards and website templates in one click. Add your own catalogs (from a URL, a git repo, or by hand), each with a name you choose.
- **Static sites or apps.** Optional install and build commands (`npm ci`, `npm run build`, …), a publish folder (`dist`, `build`, …), SPA fallback, or a start command that keeps a server process running (Node/Express, Next.js standalone, …).
- **Auto-deploy** from a push webhook or a polling interval.
- **Clustering.** Join more machines to spread your sites over them, run several copies of a site, and move sites automatically off a machine that goes down. Any node answers for any site.
- **File browser** and **built-in terminal**, for every node of the cluster, from one admin UI.
- **User management** with fine-grained permissions. The default login is **`admin` / `admin`**, and you're prompted to change it on first sign-in.
- **SSO (OpenID Connect)** for Authentik, Authelia, Keycloak, Zitadel, Pocket ID, Google, Entra ID and others. Local login stays available. New SSO users get the **lowest access** (`sites.view` only) until an admin raises it.
- **Slug URLs, no ports.** Every site lives at `http://server/<slug>/`. Apps that redirect to `/login` or link to `/assets/...` still work under the slug.
- **Live site previews** with desktop, tablet and phone sizes.
- **Cloudflare Tunnels per user.** Each user connects their own Cloudflare account and publishes sites at `https://<sub>.<their domain>`. Hive creates the tunnel, public hostnames and DNS records, and runs `cloudflared` (on every node of a cluster, for high availability).
- **No port or URL overlap.** Each slug, domain and dedicated port belongs to only one site.

---

## Contents

- [Quick start](#quick-start)
- [Run it anywhere](#run-it-anywhere)
- [Clustering](#clustering)
- [Ports & addresses](#ports--addresses)
- [Using it](#using-it) · [App catalog](#app-catalog)
- [Cloudflare Tunnels](#cloudflare-tunnels-per-user)
- [Permissions](#permissions) · [SSO](#sso-setup-oidc) · [Reverse proxy](#reverse-proxy--https)
- [Storage requirements](#storage-requirements) · [Data & backup](#data--backup)
- [Environment variables](#environment-variables)
- [Upgrading from Pagemaster](#upgrading-from-pagemaster)

---

## Quick start

```bash
docker run -d --name hive --restart unless-stopped \
  -p 38080:38080 -p 38081:38081 \
  -v hive-data:/data ghcr.io/nulljayden/poskill-hive:latest
```

Open `http://SERVER:38080` and sign in with `admin` / `admin`. Sites are served at `http://SERVER:38081/<slug>/`.

Tags: `latest` (default branch), `sha-<commit>` for every build (pin one of these on TrueNAS, which doesn't re-pull `latest`), and `vX.Y.Z` for releases.

> **First time only (repo owner):** after the first workflow run, open GitHub → your profile → **Packages → poskill-hive → Package settings** and set visibility to **Public**, so hosts can pull without credentials.

---

## Run it anywhere

The image has no assumptions about the runtime:

| | |
|---|---|
| **User** | Runs as root by default. Set `PUID`/`PGID` to run as that user (the entrypoint fixes ownership of `/data` first), or start it as any UID with `user:` / `runAsUser` / OpenShift's random UID. |
| **Storage** | Everything is in `/data` (one volume). Works on bind mounts, named volumes, PVCs, NFS, ZFS datasets. |
| **Read-only root** | Supported: only `/data` and `/tmp` are written (mount a tmpfs at `/tmp`). |
| **Health check** | Built in (`node /app/src/healthcheck.js` → `GET /api/health`). Docker, Podman and Kubernetes probes use it; no curl needed. |
| **Signals** | `tini` as PID 1. `SIGTERM` stops sites and tunnels cleanly within 15 s. |
| **IPv6** | Set `HIVE_BIND=::` to listen on IPv6 + IPv4. |

### Docker Compose (Portainer, Dockge, Synology, Unraid Compose)

Use [`docker-compose.yml`](docker-compose.yml):

```bash
docker compose up -d
```

### Podman

```bash
podman run -d --name hive -p 38080:38080 -p 38081:38081 \
  -v hive-data:/data:Z ghcr.io/nulljayden/poskill-hive:latest
```

Rootless works too. For a systemd service, copy [`deploy/podman/poskill-hive.container`](deploy/podman/poskill-hive.container) to `~/.config/containers/systemd/` (or `/etc/containers/systemd/`), then `systemctl --user daemon-reload && systemctl --user start poskill-hive`.

### Kubernetes / k3s / OpenShift

[`deploy/kubernetes/hive.yaml`](deploy/kubernetes/hive.yaml) runs a StatefulSet that is already a cluster: pod `hive-0` is the primary and every other pod joins it.

```bash
kubectl create namespace hive
kubectl -n hive create secret generic hive-cluster --from-literal=secret="$(openssl rand -base64 24)"
kubectl -n hive apply -f deploy/kubernetes/hive.yaml
```

Point an Ingress at the `hive-admin` service (admin UI, primary only) and the `hive-sites` service (sites, any pod). Scale with `kubectl -n hive scale statefulset hive --replicas=3`.

### TrueNAS SCALE (24.10 or newer)

1. Create a dataset for the data, e.g. `tank/apps/hive`.
2. **Apps → Discover Apps → ⋮ → Install via YAML**, name it `hive` and paste:

```yaml
services:
  hive:
    image: ghcr.io/nulljayden/poskill-hive:latest
    restart: unless-stopped
    environment:
      - TZ=America/New_York
      - PUID=568          # TrueNAS "apps" user (optional, omit to run as root)
      - PGID=568
    ports:
      - "38080:38080"
      - "38081:38081"
    volumes:
      - /mnt/tank/apps/hive:/data      # settings, users, tokens, logs
      - hive-sites:/data/sites         # cloned sites + node_modules
volumes:
  hive-sites:
```

   The second volume keeps the site files on a Docker volume, which always allows running programs (see [Storage requirements](#storage-requirements)).

3. Open `http://TRUENAS-IP:38080`.

> **Updating on TrueNAS:** it does not re-download `:latest` when you redeploy. Pin a build in the YAML, e.g. `image: ghcr.io/nulljayden/poskill-hive:sha-abc1234`, and change it to update. Or run `docker pull ghcr.io/nulljayden/poskill-hive:latest` in **System → Shell**, then stop and start the app.

### Proxmox VE

- **Docker in an LXC:** create a Debian 12 LXC with **Options → Features → `nesting=1`, `keyctl=1`**, install Docker (`curl -fsSL https://get.docker.com | sh`) and use the compose file.
- **Native in an LXC (no Docker):** in a Debian 12 / Ubuntu LXC or VM, run [`deploy/lxc/install.sh`](deploy/lxc/install.sh) as root. It installs Node 22, git and cloudflared, puts Hive in `/opt/poskill-hive` with data in `/var/lib/poskill-hive`, and creates a `poskill-hive` systemd service. Settings go in `/etc/poskill-hive.env`. Run the script again to update.
- **OCI image as an LXC (Proxmox VE 9.1+, tech preview):** pull `ghcr.io/nulljayden/poskill-hive:latest` with the storage's *Pull from OCI Registry*, create the CT from it, and add a mount point at `/data`.

### Build it yourself

```bash
docker build -t poskill-hive .
```

---

## Clustering

A cluster is several machines that each run Hive and act as one.

- The **primary** keeps the users, sites, git credentials, tunnels and settings, serves the admin UI, and decides which node runs each site.
- **Workers** join the primary with a join token. Every few seconds they send a heartbeat and get back the sites they should run (with the git credentials those sites need). If the primary is down, workers keep serving the sites they have.
- **Any node serves any site.** Each node's sites port (`38081`) answers for every site in the cluster. If a site isn't running on that node, the request is forwarded to a node that runs it. So you can point DNS, a load balancer, or Cloudflare at any or all nodes.

### Setting it up from the UI

1. On the first machine, open **Cluster → Start a cluster**. Enter the address other machines use to reach it (its LAN IP and admin port, e.g. `http://192.168.1.10:38080`) and click **Make this node the primary**. Your existing sites stay on it.
2. Copy the **join token** from the Cluster page.
3. On each other machine, run Hive (fresh `/data`), open its admin UI → **Cluster → Join a cluster**, paste the token and enter that machine's own address. The primary checks that it can reach the new node before accepting it.

### …or from environment variables

Set the same secret on every node ([`deploy/cluster/`](deploy/cluster/) has both compose files):

```yaml
# primary
- HIVE_ROLE=primary
- HIVE_ADVERTISE_URL=http://192.168.1.10:38080
- HIVE_CLUSTER_SECRET=<long random string>
# each worker
- HIVE_ROLE=worker
- HIVE_ADVERTISE_URL=http://192.168.1.11:38080
- HIVE_PRIMARY_URL=http://192.168.1.10:38080
- HIVE_CLUSTER_SECRET=<same string>      # or HIVE_JOIN_TOKEN=HIVE1.…
```

Workers keep retrying until the primary is up.

### Where sites run

Each site has a **placement** (Edit site → *Where it runs*, shown once there are 2+ nodes):

- **Automatic** with *N copies* (default 1): Hive puts the site on the N least busy nodes. A site stays where it is while its node is healthy. If the node is offline for longer than `HIVE_FAILOVER_SECONDS` (default 60 s), or is **drained** or removed, the site moves to another node, which clones and builds it. Requests are spread over all live copies.
- **Pinned** to chosen nodes: the site only ever runs there and never moves. Use this for apps that keep data on local disk (uploads, SQLite, …), because each node has its own copy of the site folder.

The Sites page shows each copy's node and status. **Logs**, **Files** and **Terminal** have a node picker. The Cluster page shows every node's health, load, memory, disk and site count, with **Drain** (move automatic sites away, e.g. before maintenance) and **Remove**.

### Requirements and limits

- Nodes must reach each other's **admin port** (`38080`) on your LAN. Node-to-node traffic is encrypted (AES-256-GCM) or signed (HMAC-SHA256) with the cluster secret, so plain HTTP between nodes is fine on a trusted network. Keep the join token secret: anyone with it can join a node.
- Use the **same ports** (`HIVE_ADMIN_PORT`, `HIVE_HOSTING_PORT`) on every node.
- Clocks must be within 5 minutes of each other (NTP).
- There is one primary. If it's down, sites keep running and stay reachable through the workers (and through Cloudflare, with *Run Cloudflare tunnels on every node* on), but you can't change anything until it's back.
- Each worker has its own local `admin` login (change its password). It's only needed for the Cluster page and Terminal of that node; manage everything else on the primary.
- A worker joining a cluster must have no sites of its own.

---

## Ports & addresses

| Container port | Purpose |
|---|---|
| `38080` | Admin web UI, and cluster traffic between nodes (`HIVE_ADMIN_PORT`) |
| `38081` | All sites (`HIVE_HOSTING_PORT`), at **`http://server:38081/<slug>/`**, and where Cloudflare tunnels deliver traffic |
| `8100-8199` | Optional dedicated per-site ports (Advanced, rarely needed, not published by default) |

Keep the container port and the published port the same (`38081:38081`). If you publish on a different host port, set `HIVE_HOSTING_PUBLIC_PORT` to it so the links in the UI match. App-type sites also get an internal loopback port (`20000-20999`), assigned automatically and passed to the app as `$PORT`.

### Ways to reach a site

1. **Slug (local):** `http://SERVER:38081/<slug>/`. Works right away on your LAN.
2. **Cloudflare Tunnel:** `https://<slug>.yourdomain.com` from anywhere, with no port-forwarding. See [Cloudflare Tunnels](#cloudflare-tunnels-per-user).
3. **Your own domain / reverse proxy:** point `www.example.com` at `SERVER:38081` and add the domain to the site (Edit → Advanced).
4. **Wildcard:** set **Settings → Sites base domain** to `sites.example.com`, point `*.sites.example.com` at the server, and every site appears at `<slug>.sites.example.com`.

If you reach the sites through a reverse proxy, set **Settings → Sites URL** (e.g. `https://sites.example.com`) so the panel shows the right links.

**Apps written for `/` under a slug path:** Hive rewrites app redirects (`/login` becomes `/<slug>/login`) and scopes the app's cookies to `/<slug>/`. When a page under `/<slug>/` requests an absolute path like `/static/app.css`, Hive redirects it into `/<slug>/static/app.css`. One limit: if an app links to `/foo/...` and another site has the slug `foo`, that link goes to the `foo` site. Use a tunnel or domain for that app.

---

## Using it

1. **Sign in** with `admin` / `admin`, then change the password when prompted (or later under **My Account**).
2. **Private repos.** Go to **Git Credentials → Add token**, pick the provider and paste the token. For SSH URLs, use **Generate SSH key** and add the public key as a deploy key on the repo.
3. **Add a site.** Go to **Sites → + Add site** and fill in the repo URL, branch, and optionally build commands and publish folder.
4. **Auto-deploy.** Under **Webhook** on a site, copy the URL into your git host as a push webhook, or set *Auto-pull every N minutes*.

| Project | Type | Install | Build | Publish dir | Start |
|---|---|---|---|---|---|
| Plain HTML | Static | | | *(blank)* or `public` | |
| Vite / React / Vue | Static + SPA | `npm ci` | `npm run build` | `dist` | |
| Create React App | Static + SPA | `npm ci` | `npm run build` | `build` | |
| Astro | Static | `npm ci` | `npm run build` | `dist` | |
| Express / Node server | App | `npm ci` | | | `node server.js` |
| Next.js | App | `npm ci` | `npm run build` | | `npm start` |

The image includes Node 22, npm, git and ssh. For another runtime (Python, PHP, Hugo, …), extend the image: `FROM ghcr.io/nulljayden/poskill-hive` plus your `apt-get install`.

## App catalog

**App Catalog** in the sidebar lists apps you can deploy in one click. Search, filter by category or catalog, press **Deploy**, check the prefilled site form and confirm. The new site gets a free slug (`2048`, `2048-2`, …). Apps you already run show an **Installed** badge.

The built-in **Hive Official** catalog has 70+ entries:

| Category | Examples |
|---|---|
| Games | 2048, Hextris, Tetris, Pac-Man, HexGL, A Dark Room, T-Rex Runner, Space Invaders, Minesweeper… |
| Tools | CyberChef, JS Paint, Swagger UI, draw.io, IT-Tools, PairDrop, City Roads |
| Dashboards | Uptime Kuma, Dashy, Homer, AdminLTE, SB Admin |
| Website templates | 24 Start Bootstrap themes (Agency, Freelancer, Resume, Clean Blog, Landing Page…), HTML5 Boilerplate, Bulma |
| Docs & presentations | reveal.js, impress.js, Docsify |
| Productivity / starters | TiddlyWiki, TodoMVC, Express / Node.js starters |

A few apps (IT-Tools, Dashy, Homer) build from source and need 2–4 GB of RAM while building. Apps that keep data on disk (Uptime Kuma, TiddlyWiki) should be **pinned** to one node in a cluster.

### Your own catalogs

**Manage catalogs** (needs the `catalog.manage` permission) lets you:

- **+ New catalog.** Give it a name ("My apps", "Team projects", …), then use **+ Add app** to add any repo with its name, icon, category and build settings. **+ Add app** can also create the catalog on the fly.
- **+ Add catalog from URL.** Give it a name and point it at either:
  - a catalog JSON file (`https://example.com/hive-catalog.json`), or
  - a git repo (any host; private repos use your Git credentials) with `hive-catalog.json` (or `catalog.json`) at its root.

  URL catalogs refresh every 6 hours, or on demand with **↻**.
- Rename, turn off or delete catalogs. The built-in one can be renamed or turned off, but not deleted. Deleting a catalog never touches sites already deployed from it.
- **Export** any catalog as `hive-catalog.json` (to share it or host it in a repo), and **Import** a pasted catalog into one of your own.

Catalog file format (a bare array of apps works too):

```json
{
  "name": "Team apps",
  "apps": [
    {
      "name": "Company site",
      "repoUrl": "https://github.com/acme/site.git",
      "category": "Websites",
      "icon": "🏢",
      "description": "Our marketing site",
      "installCommand": "npm ci",
      "buildCommand": "npm run build",
      "subdir": "dist",
      "spa": true
    },
    {
      "name": "API",
      "repoUrl": "git@gitlab.com:acme/api.git",
      "branch": "main",
      "mode": "node",
      "installCommand": "npm ci --omit=dev",
      "startCommand": "node server.js",
      "env": { "LOG_LEVEL": "info" }
    }
  ]
}
```

Fields: `name` and `repoUrl` are required. Optional: `id`, `icon` (emoji or `https://` image), `category`, `description`, `branch`, `mode` (`static` or `node`), `subdir`, `installCommand`, `buildCommand`, `startCommand` (required for `node`), `spa`, `env` (object or `KEY=value` lines), `homepage`, `notes` (shown before deploying), `tags`. Invalid entries are skipped and counted.

## Cloudflare Tunnels (per user)

Each user with the `tunnels.manage` permission connects **their own** Cloudflare account on the **Tunnels** page. Users can't see or change each other's tunnels; admins see all of them.

**API token mode (recommended).** Hive does all the Cloudflare work.

1. In Cloudflare, go to **My Profile → API Tokens → Create Token → Custom token** with:
   - Account → **Cloudflare Tunnel** → Edit
   - Zone → **DNS** → Edit
   - Zone → **Zone** → Read

   Under *Zone Resources*, pick **Include → All zones** (or your domain). DNS is a **Zone** permission: "all permissions" in the Account section does **not** include it. Without it you get `Authentication error (10000)`. If the token lacks DNS permission, Hive still publishes the site and shows the `CNAME` record to add by hand; fixing the token and using **Update API token** creates it automatically.
2. **Tunnels → + Connect Cloudflare**, paste the token, **Check token**, pick the account, **Create tunnel**.
3. **+ Publish a site** (or **☁ Publish** on a site card): pick a subdomain and domain. The site is live at `https://<sub>.<domain>` within a minute.

**Tunnel token mode.** If you manage the tunnel in the Zero Trust dashboard yourself, paste its token (or install command), add a public hostname there with service **HTTP** → `localhost:38081`, and register the same hostname in Hive with **+ Publish a site**.

`cloudflared` runs inside the container, one process per tunnel, restarts automatically and shows its status and logs. **In a cluster**, every node also runs a connector for each tunnel (Cluster → *Run Cloudflare tunnels on every node*), so Cloudflare keeps reaching your sites when one machine is down. The tunnel card lists each node's connector.

## Permissions

| Permission | Allows |
|---|---|
| `sites.view` | See sites, status and logs *(SSO default)* |
| `sites.deploy` | Pull / redeploy / start / stop |
| `sites.manage` | Add, edit, delete sites, and choose where they run |
| `credentials.manage` | Git tokens & SSH key |
| `files.read` / `files.write` | File browser read / write (on every node) |
| `terminal` | Shell in the container (on every node). **This is effectively full access**, so only give it to people you trust |
| `tunnels.manage` | Connect **their own** Cloudflare account and publish sites through **their own** tunnels |
| `catalog.manage` | Add, rename and delete app catalogs and the apps in your own catalogs (deploying from the catalog needs `sites.manage`) |
| `cluster.manage` | Start/join/leave a cluster, drain and remove nodes |
| `users.manage` | Manage users (non-admins can only grant permissions they have themselves) |
| `settings.manage` | SSO & system settings |

Admins have everything. At least one active admin always has to exist.

## SSO setup (OIDC)

1. In your identity provider, create an OIDC application with a confidential client and the *authorization code* flow.
2. Set the redirect URI to `https://YOUR-HIVE/auth/sso/callback`. The exact value is shown in **Settings**; set **Public URL** first if you use a reverse proxy.
3. In **Settings**, enter the issuer URL, client ID and secret, then tick **Enable SSO login**.
4. New SSO users only get the permissions ticked under *Default permissions*. Raise their access in **Users**.

## Reverse proxy / HTTPS

- `hive.example.com` → `SERVER:38080`. Set `HIVE_TRUST_PROXY=true` and `HIVE_COOKIE_SECURE=true`, and set **Public URL** in Settings. Enable WebSocket support so the terminal works.
- `example.com`, `*.sites.example.com` → `SERVER:38081` (in a cluster, any or all nodes).

## Storage requirements

`npm ci`, builds and App sites need to **execute files** inside `/data/sites`. That fails (`npm error code 126`, `Permission denied`) when the storage is mounted `noexec`, or is a TrueNAS dataset with **ACL Mode = Restricted** (the SMB preset). Hive checks this and shows a red banner on the Sites page. Static sites without install/build commands still work.

Fix: use storage that allows exec (a named volume or PVC always does), e.g. mount a volume at `/data/sites`. On TrueNAS you can instead edit the dataset → Advanced Options → **Exec: On**, **ACL Mode: Passthrough**.

## Data & backup

Everything lives in `/data`:

- `hive.json`: users, sites, settings, cluster membership
- `secret.key`: encryption key for tokens (per node)
- `sites/`, `logs/`, `ssh/`, `home/`

Snapshot that volume to back up; in a cluster, the primary's `/data` is the one that matters (workers can be rebuilt by joining again). Deleting `hive.json` resets the node to `admin` / `admin`.

## Environment variables

Every variable can also be written without the `HIVE_` prefix (e.g. `ADMIN_PORT`), as older releases used.

| Var | Default | |
|---|---|---|
| `HIVE_ADMIN_PORT` | `38080` | Admin UI + cluster port |
| `HIVE_HOSTING_PORT` | `38081` | Sites port (slug paths, domains, Cloudflare tunnels) |
| `HIVE_HOSTING_PUBLIC_PORT` | same as hosting port | Only if the sites port is published on a different host port |
| `HIVE_BIND` | `0.0.0.0` | Listen address (`::` for IPv6) |
| `HIVE_DATA_DIR` | `/data` | Data location |
| `PUID` / `PGID` | *(root)* | Run as this user/group; ownership of `/data` is fixed at start |
| `HIVE_TRUST_PROXY` | `false` | Trust `X-Forwarded-*` headers |
| `HIVE_COOKIE_SECURE` | `false` | HTTPS-only session cookie |
| `HIVE_SESSION_DAYS` | `7` | Login session lifetime |
| `HIVE_SITE_PORT_RANGE` | `8100-8199` | Allowed dedicated site ports |
| `HIVE_APP_PORT_RANGE` | `20000-20999` | Internal app ports (not published) |
| `HIVE_CLOUDFLARED_BIN` | `cloudflared` | Path to cloudflared (bundled in the image) |
| `HIVE_NODE_NAME` | hostname | Node name shown in the cluster |
| `HIVE_ROLE` | | `primary` or `worker`: set up clustering from the environment |
| `HIVE_ADVERTISE_URL` | `http://<hostname>:<admin port>` | How other nodes reach this node |
| `HIVE_CLUSTER_SECRET` | random | Shared cluster secret (env-based setup) |
| `HIVE_PRIMARY_URL` | | Primary's address (workers, with the secret) |
| `HIVE_JOIN_TOKEN` | | Join token from the primary (workers, instead of the two above) |
| `HIVE_HEARTBEAT_SECONDS` | `5` | Worker heartbeat interval |
| `HIVE_OFFLINE_SECONDS` | `20` | No heartbeat for this long = node offline |
| `HIVE_FAILOVER_SECONDS` | `60` | Offline for this long = its automatic sites move |

## Upgrading from Pagemaster

Point your container at the new image, `ghcr.io/nulljayden/poskill-hive`, and keep the same `/data` volume. (The old `ghcr.io/nulljayden/pagemaster` name keeps getting the same builds for now.) On first start Hive renames `pagemaster.json` to `hive.json` (keeping `pagemaster.json.migrated` as a backup) and carries over all users, sites, credentials and tunnels. Running sites are not rebuilt. Your existing environment variables (`ADMIN_PORT`, `HOSTING_PORT`, …) still work. Everyone has to sign in again once.
