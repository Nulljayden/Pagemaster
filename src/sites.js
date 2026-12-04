// Site configuration: validation, CRUD and the status view shown in the UI.
// Running sites is the node agent's job (agent.js); where they run is decided by
// the cluster scheduler (cluster.js).
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { db, save, id } = require('./db');
const agent = require('./agent');
const cluster = require('./cluster');

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]{1,200}$/;

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'site';
}

function hostsFor(site, baseDomain) {
  const hosts = [...(site.domains || [])];
  if (baseDomain) hosts.push(`${site.slug}.${baseDomain}`);
  return hosts.map((h) => h.toLowerCase());
}

function placementInput(input, current) {
  const known = new Set(cluster.allNodes().map((n) => n.id));
  const src = input.placement || {
    mode: input.placementMode,
    replicas: input.replicas,
    nodes: input.placementNodes,
  };
  if (!src || (src.mode === undefined && src.replicas === undefined && src.nodes === undefined)) {
    return current || { mode: 'auto', replicas: 1, nodes: [] };
  }
  const mode = src.mode === 'pinned' ? 'pinned' : 'auto';
  const nodes = [...new Set((Array.isArray(src.nodes) ? src.nodes : []).map(String))].filter((n) => known.has(n));
  const replicas = Math.max(1, Math.min(16, parseInt(src.replicas, 10) || 1));
  return { mode, replicas, nodes };
}

// Validates input for a new or updated site. Throws Error with a user-facing message.
async function validate(input, existingId) {
  const d = db();
  const others = d.sites.filter((s) => s.id !== existingId);
  const current = d.sites.find((s) => s.id === existingId) || {};
  const errors = [];

  const name = String(input.name || '').trim();
  if (!name) errors.push('Name is required');

  const slug = String(input.slug || slugify(name)).trim().toLowerCase();
  if (!SLUG_RE.test(slug)) errors.push('Slug must be lowercase letters, numbers and dashes (max 40)');
  if (others.some((s) => s.slug === slug)) errors.push(`Slug/path "/${slug}/" is already used by another site`);

  const repoUrl = String(input.repoUrl || '').trim();
  if (!/^(https?:\/\/|ssh:\/\/|git:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/.test(repoUrl)) {
    errors.push('Repo URL must be https://, http://, ssh://, git:// or git@host:owner/repo');
  }
  if (/^https?:\/\/[^/]*@/.test(repoUrl)) errors.push('Do not put credentials in the URL - add a Git credential instead');

  const branch = String(input.branch || '').trim();
  if (branch && (!BRANCH_RE.test(branch) || branch.startsWith('-'))) errors.push('Invalid branch name');

  const subdir = String(input.subdir || '').trim().replace(/^\/+|\/+$/g, '');
  if (subdir && (subdir.split('/').includes('..') || path.isAbsolute(subdir))) errors.push('Publish directory must be inside the repo');

  const mode = input.mode === 'node' ? 'node' : 'static';
  const startCommand = String(input.startCommand || '').trim();
  if (mode === 'node' && !startCommand) errors.push('Start command is required for app sites');

  // Domains (virtual hosts on the shared hosting port)
  const domains = [...new Set((Array.isArray(input.domains) ? input.domains : String(input.domains || '').split(/[\s,]+/))
    .map((x) => x.trim().toLowerCase()).filter(Boolean))];
  for (const h of domains) if (!HOST_RE.test(h)) errors.push(`Invalid domain: ${h}`);
  const base = (d.settings.sitesBaseDomain || '').toLowerCase();
  const myHosts = hostsFor({ slug, domains }, base);
  for (const o of others) {
    const clash = hostsFor(o, base).filter((h) => myHosts.includes(h));
    if (clash.length) errors.push(`Domain ${clash.join(', ')} is already used by site "${o.name}"`);
  }
  for (const t of d.tunnels || []) {
    for (const r of t.routes || []) {
      if (r.siteId !== existingId && myHosts.includes(r.hostname)) {
        errors.push(`Domain ${r.hostname} is already published to another site through a Cloudflare tunnel`);
      }
    }
  }

  // Dedicated port (opened on every node that runs the site)
  let port = null;
  if (input.port !== undefined && input.port !== null && String(input.port).trim() !== '') {
    port = parseInt(input.port, 10);
    const [lo, hi] = config.SITE_PORT_RANGE || [1, 65535];
    const internal = Object.entries(d.instances).find(([sid, i]) => sid !== existingId && i.internalPort === port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('Port must be a number 1-65535');
    else if (port === config.ADMIN_PORT) errors.push(`Port ${port} is the admin UI port`);
    else if (port === config.HOSTING_PORT) errors.push(`Port ${port} is the shared hosting port`);
    else if (port < lo || port > hi) errors.push(`Port must be within the published site port range ${lo}-${hi}`);
    else if (others.some((s) => s.port === port)) errors.push(`Port ${port} is already used by site "${others.find((s) => s.port === port).name}"`);
    else if (internal) errors.push(`Port ${port} is used internally by another site`);
    else if (current.port !== port && !(await agent.canBind(port))) errors.push(`Port ${port} is already in use by another program`);
  }

  const placement = placementInput(input, current.placement);
  if (placement.mode === 'pinned' && !placement.nodes.length) errors.push('Pick at least one node to run this site on');

  if (errors.length) {
    const e = new Error(errors.join('\n'));
    e.status = 400;
    throw e;
  }

  const autoPull = Math.max(0, Math.min(1440, parseInt(input.autoPullMinutes || 0, 10) || 0));
  return {
    name,
    slug,
    repoUrl,
    branch,
    credentialId: String(input.credentialId || 'auto'),
    subdir,
    mode,
    installCommand: String(input.installCommand || '').trim(),
    buildCommand: String(input.buildCommand || '').trim(),
    startCommand,
    env: String(input.env || ''),
    domains,
    port,
    spa: !!input.spa,
    autoPullMinutes: autoPull,
    placement,
  };
}

// ---------------------------------------------------------------- CRUD (config only)
function find(siteId) {
  const s = db().sites.find((x) => x.id === siteId);
  if (!s) throw Object.assign(new Error('Site not found'), { status: 404 });
  return s;
}

async function create(input) {
  const data = await validate(input, null);
  const site = {
    id: id(),
    ...data,
    enabled: true,
    webhookSecret: crypto.randomBytes(16).toString('hex'),
    createdAt: Date.now(),
    rev: 1,
    deployGen: 0,
    assigned: [],
  };
  db().sites.push(site);
  save();
  cluster.changed();
  return site;
}

async function update(siteId, input) {
  const site = find(siteId);
  const data = await validate({ ...site, ...input }, siteId);
  // Only a change to how the site is built/served needs a redeploy; moving it
  // between nodes (placement) doesn't.
  const { placement, ...rest } = data;
  const before = JSON.stringify(Object.keys(rest).map((k) => site[k]));
  Object.assign(site, data);
  if (JSON.stringify(Object.keys(rest).map((k) => site[k])) !== before || input.redeploy) site.rev = (site.rev || 1) + 1;
  save();
  cluster.changed();
  return site;
}

async function remove(siteId) {
  const d = db();
  find(siteId);
  d.sites = d.sites.filter((s) => s.id !== siteId);
  save();
  cluster.changed();
}

function deploy(siteId) {
  const site = find(siteId);
  site.deployGen = (site.deployGen || 0) + 1;
  save();
  cluster.changed();
}

function setEnabled(siteId, enabled) {
  const site = find(siteId);
  site.enabled = enabled;
  save();
  cluster.changed();
}

// ---------------------------------------------------------------- status view
const RANK = { deploying: 0, error: 1, offline: 2, pending: 3, stopped: 4, live: 5 };

function info(site) {
  const multi = cluster.allNodes().length > 1;
  const instances = (site.assigned || []).map((nid) => {
    const n = cluster.nodeRecord(nid) || { name: 'unknown node' };
    const st = cluster.instanceStatus(site.id, nid);
    const up = cluster.online(nid);
    return {
      nodeId: nid,
      node: n.name,
      online: up,
      status: !up ? 'offline' : st ? (st.deploying ? 'deploying' : st.status) : 'pending',
      lastDeploy: st ? st.lastDeploy : null,
      lastCommit: st ? st.lastCommit : '',
      lastError: st ? st.lastError : '',
      running: st ? st.running : undefined,
      synced: st ? st.rev === site.rev : false,
    };
  });
  let status = 'pending';
  if (instances.length) {
    const sts = instances.map((i) => i.status);
    if (sts.includes('deploying')) status = 'deploying';
    else if (sts.every((x) => x === 'live')) status = 'live';
    else if (sts.includes('live')) status = 'degraded';
    else status = sts.sort((a, b) => (RANK[a] ?? 9) - (RANK[b] ?? 9))[0];
  }
  if (site.enabled === false && status !== 'deploying') status = 'stopped';
  const newest = instances.filter((i) => i.lastDeploy).sort((a, b) => b.lastDeploy - a.lastDeploy)[0];
  const errors = instances.filter((i) => i.lastError || !i.online).map((i) => {
    const msg = i.online ? i.lastError : 'node is offline';
    return multi ? `[${i.node}] ${msg}` : msg;
  });
  const tunnelHosts = [];
  for (const t of db().tunnels || []) {
    for (const r of t.routes || []) if (r.siteId === site.id) tunnelHosts.push({ hostname: r.hostname, tunnel: t.name, status: t.status });
  }
  const { webhookSecret, ...rest } = site;
  return {
    ...rest,
    tunnelHosts,
    instances,
    status,
    deploying: instances.some((i) => i.status === 'deploying'),
    running: site.mode === 'node' ? instances.some((i) => i.running) : undefined,
    lastDeploy: newest ? newest.lastDeploy : null,
    lastCommit: newest ? newest.lastCommit : '',
    lastError: errors.join('\n'),
  };
}

module.exports = { create, update, remove, deploy, setEnabled, info, find, slugify };
