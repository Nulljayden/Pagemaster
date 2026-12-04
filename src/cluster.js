// Clustering: several Hive nodes acting as one.
//
//  - standalone: the default. Everything runs on this node.
//  - primary:    holds users, sites, credentials and tunnels, runs the admin UI,
//                decides which node(s) run each site (the scheduler) and moves
//                sites away from nodes that go offline (failover).
//  - worker:     joins a primary with a join token, sends a heartbeat every few
//                seconds and gets back the sites it should run (plus what it needs
//                to run them). Keeps serving its sites if the primary is down.
//
// Every node can answer for every site on its hosting port: requests for sites
// that run elsewhere are forwarded to a node that runs them. Node-to-node traffic
// goes to the other node's admin port under /cluster/v1/ and is encrypted
// (AES-256-GCM) or signed (HMAC-SHA256) with the cluster secret.
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const httpProxy = require('http-proxy');
const config = require('./config');
const { db, save, encrypt, decrypt } = require('./db');
const agent = require('./agent');

const VERSION = require('../package.json').version;
const PROTO = 1;
const MAX_SKEW_MS = 5 * 60 * 1000;
const bootAt = Date.now();
const nodeRuntime = new Map(); // nodeId -> { lastSeen, stats, instances, tunnels, version, build }
let pendingSecret = null;      // used while a join is in progress
const seenSigs = new Map();    // signature -> time (replay protection)
let lastHeartbeat = { at: 0, error: '' };
let hbTimer = null;
let joinTimer = null;
let schedTimer = null;

function httpError(status, msg) { return Object.assign(new Error(msg), { status }); }
const role = () => db().cluster.role || 'standalone';
const selfId = () => db().node.id;
const isPrimary = () => role() === 'primary';
const isWorker = () => role() === 'worker';
function secret() {
  const c = db().cluster;
  if (c.secret) { try { return decrypt(c.secret); } catch (_) { return ''; } }
  return pendingSecret || '';
}

// ---------------------------------------------------------------- crypto
const kdf = (label, s) => crypto.createHash('sha256').update(`hive-${label}:${s}`).digest();

function seal(obj, s = secret()) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kdf('enc', s), iv);
  const data = Buffer.concat([c.update(JSON.stringify({ ...obj, _ts: Date.now() }), 'utf8'), c.final()]);
  return { v: PROTO, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function unseal(box, s = secret()) {
  if (!box || box.v !== PROTO || !s) throw httpError(401, 'Not a cluster message');
  let obj;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', kdf('enc', s), Buffer.from(box.iv, 'base64'));
    d.setAuthTag(Buffer.from(box.tag, 'base64'));
    obj = JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8'));
  } catch (_) {
    throw httpError(401, 'Cluster secret does not match (wrong or old join token)');
  }
  if (Math.abs(Date.now() - obj._ts) > MAX_SKEW_MS) throw httpError(401, 'Cluster message too old: check the clocks of both machines');
  return obj;
}

function sigFor(s, ts, method, url, user, preview) {
  return crypto.createHmac('sha256', kdf('sig', s)).update([ts, method.toUpperCase(), url, user || '', preview || ''].join('\n')).digest('hex');
}

// Headers for a signed request to `url` (path + query as the receiver sees it)
function signHeaders(method, url, user, preview) {
  const ts = String(Date.now());
  const u = user ? Buffer.from(JSON.stringify({
    id: user.id, username: user.username, isAdmin: !!user.isAdmin, permissions: user.permissions || [],
  })).toString('base64') : '';
  const h = { 'x-hive-node': selfId(), 'x-hive-ts': ts, 'x-hive-sig': sigFor(secret(), ts, method, url, u, preview ? '1' : '') };
  if (u) h['x-hive-user'] = u;
  if (preview) h['x-hive-preview'] = '1';
  return h;
}

// Returns { nodeId, user } for a correctly signed request, else null
function verify(req, url) {
  const s = secret();
  const ts = req.headers['x-hive-ts'];
  const sig = String(req.headers['x-hive-sig'] || '');
  if (!s || !ts || !sig || Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) return null;
  const u = req.headers['x-hive-user'] || '';
  const want = sigFor(s, ts, req.method, url, u, req.headers['x-hive-preview'] ? '1' : '');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  // A captured request that changes something can't be replayed
  if (!['GET', 'HEAD'].includes(req.method)) {
    const now = Date.now();
    if (seenSigs.has(sig)) return null;
    seenSigs.set(sig, now);
    if (seenSigs.size > 5000) for (const [k, t] of seenSigs) if (now - t > MAX_SKEW_MS) seenSigs.delete(k);
  }
  let user = null;
  if (u) {
    try {
      const x = JSON.parse(Buffer.from(u, 'base64').toString('utf8'));
      user = { id: x.id, username: x.username, isAdmin: !!x.isAdmin, permissions: x.permissions || [], disabled: false, source: 'cluster' };
    } catch (_) { return null; }
  }
  return { nodeId: req.headers['x-hive-node'], user };
}

// Express middleware for /cluster/v1/* routes that need a signed request
function requireSigned(req, res, next) {
  const v = verify(req, req.originalUrl);
  if (!v) return res.status(403).json({ error: 'Bad cluster signature' });
  req.hiveCaller = v.nodeId;
  if (v.user) req.user = v.user;
  next();
}

async function call(baseUrl, p, payload, s = secret(), timeoutMs = 10000) {
  let res;
  try {
    res = await fetch(baseUrl.replace(/\/+$/, '') + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(seal(payload, s)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw httpError(502, `Cannot reach ${baseUrl} (${(e.cause && e.cause.code) || e.name || e.message})`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw httpError(res.status === 401 ? 401 : 502, (body && body.error) || `${baseUrl} answered ${res.status}`);
  return unseal(body, s);
}

async function signedFetch(baseUrl, p, { method = 'GET', user = null, timeoutMs = 10000 } = {}) {
  const res = await fetch(baseUrl.replace(/\/+$/, '') + p, { method, headers: signHeaders(method, p, user), signal: AbortSignal.timeout(timeoutMs) });
  return res;
}

// ---------------------------------------------------------------- join tokens
function makeToken(url, s) {
  return 'HIVE1.' + Buffer.from(JSON.stringify({ u: url, s })).toString('base64url');
}
function parseToken(token) {
  const m = String(token || '').trim().match(/^HIVE1\.([A-Za-z0-9_-]+)$/);
  if (!m) throw httpError(400, 'That is not a Hive join token (it starts with HIVE1.)');
  try {
    const o = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    if (!/^https?:\/\//.test(o.u) || !o.s) throw new Error();
    return { url: o.u, secret: o.s };
  } catch (_) { throw httpError(400, 'The join token is damaged. Copy it again from the primary.'); }
}
function cleanUrl(u, what = 'Address') {
  const v = String(u || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+$/.test(v)) throw httpError(400, `${what} must look like http://192.168.1.20:${config.ADMIN_PORT} (no path)`);
  return v;
}
function defaultAdvertise() {
  return config.ADVERTISE_URL || `http://${os.hostname()}:${config.ADMIN_PORT}`;
}

// ---------------------------------------------------------------- node info
function stats() {
  let disk = null;
  try {
    const st = fs.statfsSync(config.DATA_DIR);
    disk = { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
  } catch (_) {}
  return {
    load: os.loadavg()[0], cpus: os.cpus().length, memTotal: os.totalmem(), memFree: os.freemem(),
    disk, uptime: Math.round(process.uptime()), platform: `${os.platform()}/${os.arch()}`,
  };
}

function selfNode() {
  const d = db();
  return { id: d.node.id, name: d.node.name, url: d.cluster.advertiseUrl || defaultAdvertise() };
}

function nodeRecord(id) {
  if (id === selfId()) return selfNode();
  return db().nodes.find((n) => n.id === id) || null;
}

function online(nodeId) {
  if (nodeId === selfId()) return true;
  const r = nodeRuntime.get(nodeId);
  const seen = r ? r.lastSeen : bootAt; // grace period after a primary restart
  return Date.now() - seen < config.OFFLINE_MS;
}
function offlineFor(nodeId) {
  if (nodeId === selfId()) return 0;
  const r = nodeRuntime.get(nodeId);
  return Date.now() - (r ? r.lastSeen : bootAt);
}

// All nodes, self first (on standalone: just this one)
function allNodes() {
  const d = db();
  const self = selfNode();
  const others = isPrimary() ? d.nodes.filter((n) => n.id !== self.id) : [];
  return [{ ...self, drain: !!(d.node.drain) }, ...others];
}

function instanceStatus(siteId, nodeId) {
  if (nodeId === selfId()) return agent.statusOf(siteId);
  const r = nodeRuntime.get(nodeId);
  return (r && r.instances && r.instances[siteId]) || null;
}

function nodesView() {
  const d = db();
  return allNodes().map((n) => {
    const self = n.id === selfId();
    const r = self ? { stats: stats(), version: VERSION, build: config.BUILD, lastSeen: Date.now() } : (nodeRuntime.get(n.id) || {});
    return {
      id: n.id, name: n.name, url: n.url, self, drain: !!n.drain,
      online: online(n.id), lastSeen: r.lastSeen || null,
      version: r.version || '', build: r.build || '', stats: r.stats || null,
      sites: d.sites.filter((s) => (s.assigned || []).includes(n.id)).map((s) => s.id),
      tunnels: self ? localTunnelStatus() : (r.tunnels || {}),
      joinedAt: n.joinedAt || null,
    };
  });
}

// ---------------------------------------------------------------- scheduler (primary/standalone)
// Decides which node(s) run each site. Auto-placed sites stay where they are while
// their node is healthy; they move when the node is drained, removed, or offline
// for longer than FAILOVER_MS. Pinned sites always stay on the chosen nodes.
function schedule() {
  const d = db();
  const me = selfId();
  let changed = false;
  const set = (s, list) => {
    if (JSON.stringify(s.assigned) !== JSON.stringify(list)) { s.assigned = list; changed = true; }
  };
  if (!isPrimary()) {
    for (const s of d.sites) set(s, [me]);
    if (changed) save();
    return changed;
  }
  const nodes = allNodes();
  const known = new Set(nodes.map((n) => n.id));
  const drained = new Set(nodes.filter((n) => n.drain).map((n) => n.id));
  const eligible = nodes.filter((n) => online(n.id) && !drained.has(n.id)).map((n) => n.id);
  const load = new Map(nodes.map((n) => [n.id, 0]));
  for (const s of d.sites) for (const nid of s.assigned || []) if (load.has(nid)) load.set(nid, load.get(nid) + 1);

  for (const s of d.sites) {
    const pl = s.placement || { mode: 'auto', replicas: 1 };
    let next;
    if (pl.mode === 'pinned') {
      next = (pl.nodes || []).filter((id) => known.has(id));
      if (!next.length) next = [me];
    } else {
      const want = Math.max(1, Math.min(pl.replicas || 1, Math.max(1, eligible.length)));
      next = (s.assigned || []).filter((id) => known.has(id) && !drained.has(id) && (online(id) || offlineFor(id) < config.FAILOVER_MS));
      // too many: drop offline ones first
      next.sort((a, b) => Number(online(b)) - Number(online(a)));
      while (next.length > want) { const gone = next.pop(); load.set(gone, load.get(gone) - 1); }
      const pool = eligible.filter((id) => !next.includes(id));
      while (next.length < want && pool.length) {
        pool.sort((a, b) => (load.get(a) - load.get(b)) || (a === me ? -1 : b === me ? 1 : 0));
        const pick = pool.shift();
        next.push(pick);
        load.set(pick, load.get(pick) + 1);
      }
      if (!next.length) next = (s.assigned || []).filter((id) => known.has(id));
      if (!next.length) next = [me];
    }
    for (const id of s.assigned || []) if (!next.includes(id) && load.has(id)) load.set(id, load.get(id) - 1);
    if (JSON.stringify(s.assigned) !== JSON.stringify(next)) {
      const from = (s.assigned || []).map((id) => (nodeRecord(id) || { name: id }).name).join(', ') || '-';
      const to = next.map((id) => (nodeRecord(id) || { name: id }).name).join(', ');
      console.log(`[cluster] ${s.slug}: ${from} -> ${to}`);
    }
    set(s, next);
  }
  if (changed) save();
  return changed;
}

// Site configs a node should run (secrets that nodes don't need are left out)
function desiredFor(nodeId) {
  return db().sites
    .filter((s) => (s.assigned || []).includes(nodeId))
    .map((s) => { const c = JSON.parse(JSON.stringify(s)); delete c.webhookSecret; return c; });
}

// Called after any change to sites (and periodically on the primary)
function changed() {
  schedule();
  agent.reconcile(desiredFor(selfId()));
  if (isPrimary()) pokeAll();
}

function pokeAll() {
  for (const n of db().nodes) {
    if (n.id === selfId() || !online(n.id)) continue;
    signedFetch(n.url, '/cluster/v1/poke', { method: 'POST', timeoutMs: 3000 }).catch(() => {});
  }
}

// ---------------------------------------------------------------- routing table
// Everything a node needs to route any request on its hosting port.
let tableCache = { at: 0, table: null };
function buildTable() {
  const d = db();
  const tunnelHosts = {};
  for (const t of d.tunnels || []) for (const r of t.routes || []) tunnelHosts[r.hostname] = r.siteId;
  return {
    baseDomain: (d.settings.sitesBaseDomain || '').toLowerCase(),
    publicUrl: d.settings.publicUrl || '',
    tunnelHosts,
    sites: d.sites.map((s) => ({
      id: s.id, slug: s.slug, domains: s.domains || [], enabled: s.enabled !== false,
      nodes: (s.assigned || []).map((nid) => {
        const n = nodeRecord(nid);
        const st = instanceStatus(s.id, nid);
        return { id: nid, url: n ? n.url : '', online: online(nid), live: !!(st && st.status === 'live') };
      }),
    })),
  };
}
function routing() {
  if (isWorker()) return db().routing || { baseDomain: '', tunnelHosts: {}, sites: [] };
  const now = Date.now();
  if (!tableCache.table || now - tableCache.at > 1000) tableCache = { at: now, table: buildTable() };
  return tableCache.table;
}

// ---------------------------------------------------------------- forwarding site traffic
const fwd = httpProxy.createProxyServer({ xfwd: true, ws: true });
fwd.on('error', (err, _req, res) => {
  if (res && res.writeHead && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad gateway: the cluster node running this site is not responding (' + err.code + ')');
  } else if (res && res.destroy) res.destroy();
});

function pickNode(entry) {
  const others = entry.nodes.filter((n) => n.id !== selfId() && n.online && n.url);
  const live = others.filter((n) => n.live);
  const pool = live.length ? live : others;
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}

function forward(req, res, node, preview) {
  req.url = '/cluster/v1/serve' + req.url;
  fwd.web(req, res, { target: node.url, headers: signHeaders(req.method, req.url, null, preview) });
}
function forwardWs(req, socket, head, node) {
  req.url = '/cluster/v1/serve' + req.url;
  fwd.ws(req, socket, head, { target: node.url, headers: signHeaders(req.method || 'GET', req.url, null, false) });
}

// ---------------------------------------------------------------- proxying admin features to a node
// Files, terminal and logs of another node: the primary checks the user's
// permission, then passes the request on signed, with the user attached.
function targetNode(nodeId) {
  if (!nodeId || nodeId === selfId()) return null;
  if (!isPrimary()) throw httpError(400, 'This node is not a cluster primary');
  const n = db().nodes.find((x) => x.id === nodeId);
  if (!n) throw httpError(404, 'Unknown node');
  if (!online(n.id)) throw httpError(503, `Node "${n.name}" is offline`);
  return n;
}

const adminProxy = httpProxy.createProxyServer({});
adminProxy.on('error', (err, _req, res) => {
  if (res && res.writeHead && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Cannot reach that node (' + err.code + ')' }));
  } else if (res && res.destroy) res.destroy();
});

// Mounted before the files router: hands ?node=<other> requests to that node
function filesProxy(req, res, next) {
  let n;
  try { n = targetNode(req.query.node); } catch (e) { return next(e); }
  if (!n) return next();
  const p = '/cluster/v1/files' + req.url;
  delete req.headers.cookie;
  adminProxy.web(req, res, { target: n.url + '/cluster/v1/files', headers: signHeaders(req.method, p, req.user) });
}

function terminalProxy(req, socket, head, nodeId, user) {
  const n = targetNode(nodeId);
  const p = '/cluster/v1/terminal';
  req.url = p;
  delete req.headers.cookie;
  adminProxy.ws(req, socket, head, { target: n.url, headers: signHeaders('GET', p, user) });
}

async function remoteLog(nodeId, siteId, user) {
  const n = targetNode(nodeId);
  const res = await signedFetch(n.url, `/cluster/v1/sites/${encodeURIComponent(siteId)}/log`, { user });
  if (!res.ok) throw httpError(502, `Node "${n.name}" answered ${res.status}`);
  return res.text();
}

// ---------------------------------------------------------------- tunnels on every node
// Cloudflare tunnels may have several connectors; with "tunnel replicas" on, every
// worker also runs cloudflared for each tunnel, so sites stay reachable when the
// primary is down. (Workers route the tunnel's hostnames with their copy of the
// routing table.)
function tunnelsFor() {
  const d = db();
  if (d.cluster.tunnelReplicas === false) return [];
  return d.tunnels.filter((t) => t.enabled !== false && t.token).map((t) => ({ id: t.id, name: t.name, token: decrypt(t.token) }));
}
function localTunnelStatus() {
  const out = {};
  for (const t of db().tunnels || []) out[t.id] = t.status || 'stopped';
  return out;
}
function tunnelConnectors(tunnelId) {
  return nodesView().filter((n) => n.tunnels && n.tunnels[tunnelId]).map((n) => ({ node: n.name, self: n.self, online: n.online, status: n.online ? n.tunnels[tunnelId] : 'offline' }));
}

// ---------------------------------------------------------------- primary: cluster API for nodes
function neededCredentials(sites) {
  const d = db();
  const out = new Map();
  for (const s of sites) {
    if (!/^https?:\/\//.test(s.repoUrl) || s.credentialId === 'none') continue;
    let c = null;
    if (s.credentialId && s.credentialId !== 'auto') c = d.credentials.find((x) => x.id === s.credentialId);
    else {
      let host = '';
      try { host = new URL(s.repoUrl).hostname.toLowerCase(); } catch (_) {}
      c = d.credentials.find((x) => (x.host || '').toLowerCase() === host);
    }
    if (c) out.set(c.id, { id: c.id, name: c.name, host: c.host, username: c.username, token: decrypt(c.token) });
  }
  return [...out.values()];
}

function sshKeyFor(sites) {
  if (!sites.some((s) => !/^https?:\/\//.test(s.repoUrl))) return null;
  const k = path.join(config.SSH_DIR, 'id_ed25519');
  if (!fs.existsSync(k)) return null;
  return { private: fs.readFileSync(k, 'utf8'), public: fs.existsSync(k + '.pub') ? fs.readFileSync(k + '.pub', 'utf8') : '' };
}

function heartbeatReply(n) {
  const sites = desiredFor(n.id);
  return {
    primaryId: selfId(),
    nodeName: n.name,
    sites,
    credentials: neededCredentials(sites),
    sshKey: sshKeyFor(sites),
    routing: buildTable(),
    tunnels: tunnelsFor(),
  };
}

function router(express) {
  const r = express.Router();
  const json = express.json({ limit: '5mb' });
  const sealed = (fn) => async (req, res) => {
    try {
      if (!isPrimary() && fn.primaryOnly !== false) throw httpError(409, 'This node is not a cluster primary');
      const msg = unseal(req.body);
      res.json(seal(await fn(msg, req)));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  };

  // Primary: a node wants to join
  r.post('/join', json, sealed(async (m) => {
    const url = cleanUrl(m.url, 'Node address');
    if (!m.nodeId || m.nodeId === selfId()) throw httpError(400, 'Bad node id');
    // Check that we can reach the node back on the address it gave
    let pong;
    try {
      const res = await signedFetch(url, '/cluster/v1/ping', { timeoutMs: 6000 });
      pong = res.ok ? await res.json() : null;
    } catch (_) { pong = null; }
    if (!pong || pong.nodeId !== m.nodeId) {
      throw httpError(400, `The primary cannot reach this node at ${url}. Set this node's address to one the primary can open (IP/hostname and admin port ${config.ADMIN_PORT}).`);
    }
    const d = db();
    let n = d.nodes.find((x) => x.id === m.nodeId);
    if (!n) { n = { id: m.nodeId, joinedAt: Date.now() }; d.nodes.push(n); }
    Object.assign(n, { name: String(m.name || 'node').slice(0, 60), url });
    nodeRuntime.set(n.id, { lastSeen: Date.now(), version: m.version, build: m.build, stats: m.stats, instances: {}, tunnels: {} });
    save();
    console.log(`[cluster] node "${n.name}" joined from ${url}`);
    setImmediate(changed);
    return { ok: true, primaryId: selfId(), primaryName: d.node.name };
  }));

  r.post('/heartbeat', json, sealed(async (m) => {
    const d = db();
    const n = d.nodes.find((x) => x.id === m.nodeId);
    if (!n) return { error: 'unknown-node' };
    const wasOnline = online(n.id);
    if (m.url && m.url !== n.url) { try { n.url = cleanUrl(m.url); save(); } catch (_) {} }
    if (m.name && m.name !== n.name) { n.name = String(m.name).slice(0, 60); save(); }
    nodeRuntime.set(n.id, { lastSeen: Date.now(), version: m.version, build: m.build, stats: m.stats, instances: m.instances || {}, tunnels: m.tunnels || {} });
    tableCache.at = 0;
    if (!wasOnline) {
      // Re-plan before answering, so a returning node keeps the sites it should
      // run again instead of deleting and re-cloning them
      console.log(`[cluster] node "${n.name}" is back online`);
      if (schedule()) { agent.reconcile(desiredFor(selfId())); setImmediate(pokeAll); }
    }
    return heartbeatReply(n);
  }));

  r.post('/leave', json, sealed(async (m) => {
    const d = db();
    const n = d.nodes.find((x) => x.id === m.nodeId);
    if (n) {
      d.nodes = d.nodes.filter((x) => x.id !== n.id);
      nodeRuntime.delete(n.id);
      save();
      console.log(`[cluster] node "${n.name}" left`);
      setImmediate(changed);
    }
    return { ok: true };
  }));

  // Any node
  r.get('/ping', requireSigned, (_req, res) => res.json({ nodeId: selfId(), role: role(), version: VERSION }));
  r.post('/poke', requireSigned, (_req, res) => { if (isWorker()) beatSoon(0); res.json({ ok: true }); });
  r.get('/sites/:id/log', requireSigned, (req, res) => res.type('text/plain').send(agent.readLog(req.params.id)));
  return r;
}

// ---------------------------------------------------------------- worker: heartbeat loop
let credHash = '';
let sshHash = '';
let routingHash = '';
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o || null)).digest('hex');

function beatSoon(ms = 500) {
  clearTimeout(hbTimer);
  hbTimer = setTimeout(beat, ms);
}

async function beat() {
  clearTimeout(hbTimer);
  if (!isWorker()) return;
  const d = db();
  try {
    const reply = await call(d.cluster.primaryUrl, '/cluster/v1/heartbeat', {
      nodeId: selfId(), name: d.node.name, url: d.cluster.advertiseUrl, version: VERSION, build: config.BUILD,
      stats: stats(), instances: agent.statuses(), tunnels: localTunnelStatus(),
    });
    if (reply.error === 'unknown-node') {
      console.warn('[cluster] the primary no longer knows this node: leaving the cluster');
      await leaveLocal('This node was removed from the cluster by the primary.');
      return;
    }
    await applyReply(reply);
    if (lastHeartbeat.error) console.log('[cluster] primary reachable again');
    lastHeartbeat = { at: Date.now(), error: '' };
  } catch (e) {
    if (!lastHeartbeat.error) console.warn(`[cluster] heartbeat failed: ${e.message} (still serving the last known sites)`);
    lastHeartbeat = { at: lastHeartbeat.at, error: e.message };
  } finally {
    if (isWorker()) hbTimer = setTimeout(beat, config.HEARTBEAT_MS);
  }
}

async function applyReply(reply) {
  const d = db();
  let dirty = false;
  if (reply.nodeName && reply.nodeName !== d.node.name) { d.node.name = reply.nodeName; dirty = true; }
  // git credentials needed by this node's sites (stored encrypted with this node's key)
  const ch = hash(reply.credentials);
  if (ch !== credHash) {
    d.credentials = (reply.credentials || []).map((c) => ({ id: c.id, name: c.name, host: c.host, username: c.username, token: encrypt(c.token), replica: true }));
    credHash = ch;
    dirty = true;
  }
  const sh = hash(reply.sshKey);
  if (sh !== sshHash) {
    const k = path.join(config.SSH_DIR, 'id_ed25519');
    if (reply.sshKey) {
      fs.writeFileSync(k, reply.sshKey.private, { mode: 0o600 });
      fs.writeFileSync(k + '.pub', reply.sshKey.public || '', { mode: 0o644 });
    }
    sshHash = sh;
  }
  const rh = hash(reply.routing);
  if (rh !== routingHash) { d.routing = reply.routing; routingHash = rh; dirty = true; }
  dirty = (await syncTunnels(reply.tunnels || [])) || dirty;
  if (dirty) save();
  await agent.reconcile(reply.sites || []);
}

async function syncTunnels(list) {
  const cloudflare = require('./cloudflare');
  const d = db();
  let dirty = false;
  const want = new Map(list.map((t) => [t.id, t]));
  for (const t of d.tunnels.filter((x) => x.replica)) {
    const w = want.get(t.id);
    if (!w || hash(w.token) !== t.tokenHash) {
      await cloudflare.stop(t.id);
      d.tunnels = d.tunnels.filter((x) => x.id !== t.id);
      dirty = true;
    }
  }
  for (const w of list) {
    if (d.tunnels.some((x) => x.id === w.id)) continue;
    d.tunnels.push({ id: w.id, name: w.name, token: encrypt(w.token), tokenHash: hash(w.token), enabled: true, replica: true, routes: [], status: 'stopped', mode: 'token' });
    dirty = true;
    save();
    cloudflare.start(w.id);
  }
  return dirty;
}

// ---------------------------------------------------------------- role changes (from the UI or env)
function info() {
  const d = db();
  const c = d.cluster;
  const out = {
    role: role(), nodeId: selfId(), nodeName: d.node.name,
    advertiseUrl: c.advertiseUrl || '', suggestedAdvertiseUrl: defaultAdvertise(),
    adminPort: config.ADMIN_PORT, hostingPort: config.HOSTING_PORT,
    failoverSeconds: config.FAILOVER_MS / 1000,
    tunnelReplicas: c.tunnelReplicas !== false,
    canJoin: d.sites.length === 0,
  };
  if (isPrimary()) {
    out.joinToken = makeToken(c.advertiseUrl, secret());
    out.nodes = nodesView();
  } else if (isWorker()) {
    out.primaryUrl = c.primaryUrl;
    out.joinedAt = c.joinedAt;
    out.lastContact = lastHeartbeat.at || null;
    out.lastError = lastHeartbeat.error;
    out.instances = Object.entries(d.instances).map(([sid, i]) => ({ id: sid, name: i.config.name, slug: i.config.slug, ...agent.statusOf(sid) }));
  } else {
    out.nodes = nodesView();
  }
  return out;
}

function initPrimary({ advertiseUrl, name, secretValue }) {
  if (role() !== 'standalone') throw httpError(409, `This node is already a cluster ${role()}`);
  const d = db();
  d.cluster = {
    role: 'primary',
    secret: encrypt(secretValue || crypto.randomBytes(24).toString('base64url')),
    advertiseUrl: cleanUrl(advertiseUrl || defaultAdvertise(), 'This node\'s address'),
    tunnelReplicas: true,
    createdAt: Date.now(),
  };
  if (name) d.node.name = String(name).trim().slice(0, 60) || d.node.name;
  d.nodes = [];
  save();
  console.log('[cluster] this node is now the cluster primary');
  startPrimaryLoop();
  changed();
}

async function join({ token, primaryUrl, secretValue, advertiseUrl, name }) {
  if (role() !== 'standalone') throw httpError(409, `This node is already a cluster ${role()}. Leave the cluster first.`);
  const d = db();
  if (d.sites.length) throw httpError(409, 'This node has its own sites. A worker gets its sites from the primary, so delete them first (or make this node the primary).');
  const t = token ? parseToken(token) : { url: cleanUrl(primaryUrl, 'Primary address'), secret: secretValue };
  if (!t.secret) throw httpError(400, 'Cluster secret is required');
  const url = cleanUrl(advertiseUrl || defaultAdvertise(), 'This node\'s address');
  if (name) d.node.name = String(name).trim().slice(0, 60) || d.node.name;
  pendingSecret = t.secret;
  try {
    const r = await call(t.url, '/cluster/v1/join', { nodeId: selfId(), name: d.node.name, url, version: VERSION, build: config.BUILD, stats: stats() }, t.secret, 15000);
    d.cluster = { role: 'worker', secret: encrypt(t.secret), primaryUrl: t.url, primaryId: r.primaryId, advertiseUrl: url, joinedAt: Date.now() };
    save();
    console.log(`[cluster] joined the cluster of "${r.primaryName}" at ${t.url}`);
  } finally {
    pendingSecret = null;
  }
  beatSoon(0);
  return info();
}

async function leaveLocal(reason) {
  const d = db();
  const cloudflare = require('./cloudflare');
  clearTimeout(hbTimer);
  for (const t of d.tunnels.filter((x) => x.replica)) await cloudflare.stop(t.id);
  d.tunnels = d.tunnels.filter((x) => !x.replica);
  d.credentials = d.credentials.filter((x) => !x.replica);
  d.cluster = { role: 'standalone', leftReason: reason || '' };
  d.routing = null;
  credHash = sshHash = routingHash = '';
  save();
  await agent.reconcile([]);
}

async function leave() {
  const d = db();
  if (isWorker()) {
    await call(d.cluster.primaryUrl, '/cluster/v1/leave', { nodeId: selfId() }, secret(), 5000).catch(() => {});
    await leaveLocal('');
    return info();
  }
  if (isPrimary()) {
    if (d.nodes.length) throw httpError(409, 'Remove the other nodes first (their sites move back to this node).');
    d.cluster = { role: 'standalone' };
    d.nodes = [];
    save();
    clearInterval(schedTimer);
    schedTimer = null;
    changed();
    return info();
  }
  throw httpError(409, 'This node is not in a cluster');
}

function updateSettings(b) {
  const d = db();
  if (b.name !== undefined) {
    const nm = String(b.name).trim().slice(0, 60);
    if (!nm) throw httpError(400, 'Node name is required');
    d.node.name = nm;
  }
  if (b.advertiseUrl !== undefined && role() !== 'standalone') d.cluster.advertiseUrl = cleanUrl(b.advertiseUrl, 'This node\'s address');
  if (b.tunnelReplicas !== undefined && isPrimary()) d.cluster.tunnelReplicas = !!b.tunnelReplicas;
  save();
  tableCache.at = 0;
  if (isWorker()) beatSoon(0);
  return info();
}

function updateNode(nodeId, b) {
  const d = db();
  if (!isPrimary()) throw httpError(409, 'Only the primary manages nodes');
  const n = nodeId === selfId() ? d.node : d.nodes.find((x) => x.id === nodeId);
  if (!n) throw httpError(404, 'Unknown node');
  if (b.drain !== undefined) n.drain = !!b.drain;
  if (b.name !== undefined) { const nm = String(b.name).trim().slice(0, 60); if (nm) n.name = nm; }
  save();
  changed();
  return nodesView();
}

function removeNode(nodeId) {
  const d = db();
  if (!isPrimary()) throw httpError(409, 'Only the primary manages nodes');
  if (nodeId === selfId()) throw httpError(400, 'The primary cannot remove itself');
  const n = d.nodes.find((x) => x.id === nodeId);
  if (!n) throw httpError(404, 'Unknown node');
  d.nodes = d.nodes.filter((x) => x.id !== nodeId);
  // pinned sites lose that node; schedule() moves auto ones
  for (const s of d.sites) {
    if (s.placement && s.placement.nodes) s.placement.nodes = s.placement.nodes.filter((id) => id !== nodeId);
  }
  nodeRuntime.delete(nodeId);
  save();
  console.log(`[cluster] node "${n.name}" removed`);
  changed();
  return nodesView();
}

function startPrimaryLoop() {
  if (schedTimer) return;
  schedTimer = setInterval(() => {
    if (!isPrimary()) return;
    if (schedule()) { agent.reconcile(desiredFor(selfId())); pokeAll(); }
  }, 5000);
  schedTimer.unref();
}

// At startup: resume the current role, or take one from the environment.
function start() {
  const d = db();
  if (config.ADVERTISE_URL && role() !== 'standalone') {
    try { d.cluster.advertiseUrl = cleanUrl(config.ADVERTISE_URL); save(); } catch (e) { console.warn('[cluster] ignoring ADVERTISE_URL:', e.message); }
  }
  const envRole = String(config.ROLE || (config.JOIN_TOKEN ? 'worker' : '')).toLowerCase();
  if (role() === 'standalone' && envRole === 'primary') {
    initPrimary({ advertiseUrl: config.ADVERTISE_URL || defaultAdvertise(), secretValue: config.CLUSTER_SECRET || undefined });
  } else if (role() === 'standalone' && envRole === 'worker') {
    const tryJoin = () => join({
      token: config.JOIN_TOKEN || undefined,
      primaryUrl: config.PRIMARY_URL, secretValue: config.CLUSTER_SECRET,
      advertiseUrl: config.ADVERTISE_URL || defaultAdvertise(),
    }).then(() => console.log('[cluster] joined from environment settings'))
      .catch((e) => {
        console.warn(`[cluster] could not join yet: ${e.message} (retrying in 10s)`);
        joinTimer = setTimeout(tryJoin, 10000);
      });
    tryJoin();
  } else if (envRole && envRole !== role() && role() !== 'standalone') {
    console.warn(`[cluster] HIVE_ROLE=${envRole} ignored: this node is already a ${role()} (leave the cluster first)`);
  }
  if (isPrimary()) startPrimaryLoop();
  if (isWorker()) beatSoon(0);
  // report status changes (deploy finished, crash...) to the primary quickly
  agent.onChange = () => { if (isWorker()) beatSoon(1000); };
  changedOnBoot();
}

function changedOnBoot() {
  if (isWorker()) return; // the worker reconciles from heartbeats (and runs cached sites meanwhile)
  schedule();
  agent.reconcile(desiredFor(selfId()));
}

function stop() {
  clearTimeout(hbTimer);
  clearTimeout(joinTimer);
  clearInterval(schedTimer);
}

module.exports = {
  role, selfId, isPrimary, isWorker, info, initPrimary, join, leave, updateSettings, updateNode, removeNode,
  start, stop, changed, router, verify, requireSigned, routing, pickNode, forward, forwardWs,
  filesProxy, terminalProxy, remoteLog, targetNode, nodesView, instanceStatus, nodeRecord, online,
  tunnelConnectors, allNodes,
};
