// Runtime configuration. Every setting can be given as HIVE_<NAME> (preferred)
// or the plain <NAME> used by older Pagemaster releases.
const os = require('os');
const path = require('path');

function env(name, def) {
  const v = process.env[`HIVE_${name}`] ?? process.env[name];
  return v === undefined || v === '' ? def : v;
}
const bool = (name, def = false) => /^(1|true|yes|on)$/i.test(String(env(name, def)));
const int = (name, def) => {
  const n = parseInt(env(name, def), 10);
  return Number.isFinite(n) ? n : def;
};

function parseRange(str) {
  const m = String(str || '').match(/^(\d+)\s*-\s*(\d+)$/);
  if (!m) return null;
  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  return a <= b ? [a, b] : [b, a];
}

const DATA_DIR = path.resolve(env('DATA_DIR', '/data'));
const HOSTING_PORT = int('HOSTING_PORT', 38081);

module.exports = {
  PRODUCT: 'Poskill Hive',
  BUILD: String(env('BUILD', process.env.PAGEMASTER_BUILD || 'dev')).slice(0, 7),
  DATA_DIR,
  SITES_DIR: path.join(DATA_DIR, 'sites'),
  LOGS_DIR: path.join(DATA_DIR, 'logs'),
  SSH_DIR: path.join(DATA_DIR, 'ssh'),
  // Address the servers bind to (use "::" for IPv6 dual-stack)
  BIND: env('BIND', '0.0.0.0'),
  // Admin web UI (also carries cluster traffic between nodes)
  ADMIN_PORT: int('ADMIN_PORT', 38080),
  // Shared hosting port (routes by hostname or /<slug>/ path)
  HOSTING_PORT,
  // Host port the sites are published on, if it differs from HOSTING_PORT (used for links in the UI)
  HOSTING_PUBLIC_PORT: int('HOSTING_PUBLIC_PORT', HOSTING_PORT),
  // Cloudflare tunnels
  CLOUDFLARED_BIN: env('CLOUDFLARED_BIN', 'cloudflared'),
  CF_API_BASE: env('CF_API_BASE', 'https://api.cloudflare.com/client/v4'),
  // Ports a site may claim as its own dedicated port (must be published by the container runtime)
  SITE_PORT_RANGE: parseRange(env('SITE_PORT_RANGE', '8100-8199')),
  // Internal loopback ports used by "app" sites behind the proxy
  APP_PORT_RANGE: parseRange(env('APP_PORT_RANGE', '20000-20999')),
  // Set to "true" when behind a reverse proxy doing HTTPS
  TRUST_PROXY: bool('TRUST_PROXY'),
  COOKIE_SECURE: bool('COOKIE_SECURE'),
  SESSION_DAYS: int('SESSION_DAYS', 7),
  SHELL: env('SHELL_CMD', '/bin/bash'),

  // ---- clustering (all optional: nodes can also be set up from the Cluster page)
  NODE_NAME: env('NODE_NAME', os.hostname()),
  // How other nodes reach this node's admin port, e.g. http://192.168.1.20:38080
  ADVERTISE_URL: env('ADVERTISE_URL', ''),
  // "primary" or "worker" to set the role from the environment (compose/Kubernetes)
  ROLE: env('ROLE', ''),
  CLUSTER_SECRET: env('CLUSTER_SECRET', ''),
  PRIMARY_URL: env('PRIMARY_URL', ''),
  JOIN_TOKEN: env('JOIN_TOKEN', ''),
  HEARTBEAT_MS: int('HEARTBEAT_SECONDS', 5) * 1000,
  // A node is "offline" after this long without a heartbeat...
  OFFLINE_MS: int('OFFLINE_SECONDS', 20) * 1000,
  // ...and its auto-placed sites move to other nodes after this long
  FAILOVER_MS: int('FAILOVER_SECONDS', 60) * 1000,
};
