// http-proxy uses a deprecated Node API (harmless); keep the logs clean
process.noDeprecation = true;
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const express = require('express');
const cookieParser = require('cookie-parser');
const config = require('./config');
const store = require('./db');
const auth = require('./auth');
const sso = require('./sso');
const { db, save, id, encrypt, PERMISSIONS } = store;

store.load();
auth.ensureDefaultAdmin();

const agent = require('./agent');
const cluster = require('./cluster');
const sites = require('./sites');
const hosting = require('./hosting');
const files = require('./files');
const terminal = require('./terminal');
const cloudflare = require('./cloudflare');
const catalog = require('./catalog');

// Build id of this image (set by CI). Used to version the UI's script/style URLs so
// browsers and Cloudflare never serve an old app.js after an update.
const BUILD = config.BUILD;
const ASSET_VERSION = BUILD === 'dev' ? Date.now().toString(36) : BUILD;
const VERSION = require('../package.json').version;

const app = express();
app.disable('x-powered-by');
if (config.TRUST_PROXY) app.set('trust proxy', true);
app.use(cookieParser());
app.use(auth.attachUser);
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const json = express.json({ limit: '1mb' });

// ------------------------------------------------------------------ node-to-node (cluster)
app.use('/cluster/v1/files', cluster.requireSigned, files.router());
app.use('/cluster/v1', cluster.router(express));
app.get('/api/health', (_req, res) => res.json({ ok: true, role: cluster.role(), version: VERSION, build: BUILD }));

// ------------------------------------------------------------------ webhooks (no login, secret in URL)
app.post('/hooks/:id/:secret', (req, res) => {
  const site = db().sites.find((s) => s.id === req.params.id);
  const ok = site && site.webhookSecret && req.params.secret.length === site.webhookSecret.length &&
    crypto.timingSafeEqual(Buffer.from(req.params.secret), Buffer.from(site.webhookSecret));
  if (!ok) return res.status(404).json({ error: 'Not found' });
  sites.deploy(site.id);
  res.json({ ok: true, message: 'Deploy started' });
});

// ------------------------------------------------------------------ auth
sso.register(app);
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use('/api', auth.csrfGuard);

app.get('/api/public', (_req, res) => {
  const s = db().settings.sso;
  res.json({
    product: config.PRODUCT,
    role: cluster.role(),
    sso: { enabled: !!(s.enabled && s.issuer && s.clientId), label: s.label || 'Sign in with SSO' },
  });
});

app.post('/api/login', json, (req, res) => {
  const ip = req.ip;
  if (auth.rateLimited(ip)) return res.status(429).json({ error: 'Too many attempts, wait 15 minutes' });
  const u = auth.verifyLocal(req.body.username, req.body.password);
  if (!u) { auth.recordFail(ip); return res.status(401).json({ error: 'Invalid username or password' }); }
  auth.clearFails(ip);
  auth.createSession(res, u);
  res.json({ user: auth.publicUser(u) });
});

app.post('/api/logout', (req, res) => {
  auth.destroySession(req, res);
  res.json({ ok: true });
});

app.get('/api/me', auth.requireAuth, (req, res) => {
  res.json({ user: auth.publicUser(req.user), permissions: PERMISSIONS });
});

app.post('/api/account/password', auth.requireAuth, json, (req, res) => {
  const u = req.user;
  if (u.source !== 'local' && !u.passwordHash) return res.status(400).json({ error: 'SSO accounts have no local password' });
  if (!auth.verifyLocal(u.username, req.body.current)) return res.status(400).json({ error: 'Current password is wrong' });
  const err = auth.validatePassword(req.body.password);
  if (err) return res.status(400).json({ error: err });
  u.passwordHash = auth.hashPassword(req.body.password);
  u.mustChangePassword = false;
  save();
  auth.destroyUserSessions(u.id, req.cookies[auth.COOKIE]);
  res.json({ ok: true });
});

app.post('/api/account/username', auth.requireAuth, json, (req, res) => {
  const name = String(req.body.username || '').trim();
  if (!/^[a-zA-Z0-9_.@-]{2,64}$/.test(name)) return res.status(400).json({ error: 'Username: 2-64 letters, numbers, _ . @ -' });
  if (db().users.some((x) => x.id !== req.user.id && x.username.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'Username taken' });
  req.user.username = name;
  save();
  res.json({ ok: true });
});

// ------------------------------------------------------------------ system info
app.get('/api/system', auth.requireAuth, (_req, res) => {
  const d = db();
  const c = cluster.info();
  res.json({
    product: config.PRODUCT,
    cluster: {
      role: c.role, nodeId: c.nodeId, nodeName: c.nodeName, primaryUrl: c.primaryUrl || '',
      nodes: cluster.allNodes().map((n) => ({ id: n.id, name: n.name, online: cluster.online(n.id), self: n.id === c.nodeId })),
    },
    adminPort: config.ADMIN_PORT,
    hostingPort: config.HOSTING_PORT,
    hostingPublicPort: config.HOSTING_PUBLIC_PORT,
    sitesUrl: d.settings.sitesUrl || '',
    sitePortRange: config.SITE_PORT_RANGE,
    usedPorts: d.sites.filter((s) => s.port).map((s) => ({ port: s.port, site: s.name })),
    sitesBaseDomain: d.settings.sitesBaseDomain || '',
    storage: { ...agent.getStorageCheck(), fix: agent.STORAGE_FIX },
    version: VERSION,
    build: BUILD,
  });
});

// ------------------------------------------------------------------ sites
const P = auth.requirePerm;
// Workers get sites, credentials and tunnels from the primary: manage them there.
function notOnWorker(req, res, next) {
  if (!cluster.isWorker()) return next();
  res.status(409).json({ error: `This node is a cluster worker. Manage sites on the primary: ${db().cluster.primaryUrl}` });
}
app.use(['/api/sites', '/api/credentials', '/api/ssh', '/api/tunnels', '/api/cloudflare', '/api/catalog'], notOnWorker);
function siteOut(req, s) {
  const o = sites.info(s);
  if (auth.can(req.user, 'sites.manage')) {
    const base = (db().settings.publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    o.webhookUrl = `${base}/hooks/${s.id}/${s.webhookSecret}`;
  }
  return o;
}
function findSite(req) {
  return sites.find(req.params.id);
}

app.get('/api/sites', P('sites.view'), (req, res) => res.json(db().sites.map((s) => siteOut(req, s))));
app.post('/api/sites', P('sites.manage'), json, wrap(async (req, res) => res.json(siteOut(req, await sites.create(req.body)))));
app.put('/api/sites/:id', P('sites.manage'), json, wrap(async (req, res) => {
  findSite(req);
  res.json(siteOut(req, await sites.update(req.params.id, req.body)));
}));
app.delete('/api/sites/:id', P('sites.manage'), wrap(async (req, res) => {
  findSite(req);
  await cloudflare.removeSiteRoutes(req.params.id);
  await sites.remove(req.params.id);
  res.json({ ok: true });
}));
app.post('/api/sites/:id/deploy', P('sites.deploy'), (req, res) => {
  findSite(req);
  sites.deploy(req.params.id);
  res.json({ ok: true });
});
app.post('/api/sites/:id/start', P('sites.deploy'), (req, res) => {
  sites.setEnabled(findSite(req).id, true);
  res.json({ ok: true });
});
app.post('/api/sites/:id/stop', P('sites.deploy'), (req, res) => {
  sites.setEnabled(findSite(req).id, false);
  res.json({ ok: true });
});
app.post('/api/sites/:id/webhook/rotate', P('sites.manage'), (req, res) => {
  const s = findSite(req);
  s.webhookSecret = crypto.randomBytes(16).toString('hex');
  save();
  res.json(siteOut(req, s));
});
// ?node=<id> reads the log of the site's copy on that cluster node
app.get('/api/sites/:id/log', P('sites.view'), wrap(async (req, res) => {
  const s = findSite(req);
  const node = req.query.node || (s.assigned || []).find((n) => n === cluster.selfId()) || (s.assigned || [])[0];
  const text = !node || node === cluster.selfId() ? agent.readLog(s.id) : await cluster.remoteLog(node, s.id, auth.publicUser(req.user));
  res.type('text/plain').send(text);
}));

// ------------------------------------------------------------------ app catalog
const K = P('catalog.manage');
app.get('/api/catalog', P('sites.view'), (_req, res) => res.json(catalog.list()));
app.post('/api/catalog/sources', K, json, (req, res) => res.json(catalog.create(req.body)));
app.put('/api/catalog/sources/:id', K, json, (req, res) => res.json(catalog.update(req.params.id, req.body || {})));
app.delete('/api/catalog/sources/:id', K, (req, res) => res.json(catalog.remove(req.params.id)));
app.post('/api/catalog/sources/:id/refresh', K, wrap(async (req, res) => res.json(await catalog.refresh(req.params.id))));
app.get('/api/catalog/sources/:id/export', P('sites.view'), (req, res) => {
  const out = catalog.exportSource(req.params.id);
  const fname = (out.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'catalog') + '.hive-catalog.json';
  res.set('Content-Disposition', `attachment; filename="${fname}"`);
  res.type('application/json').send(JSON.stringify(out, null, 2));
});
app.post('/api/catalog/sources/:id/import', K, express.json({ limit: '6mb' }), (req, res) =>
  res.json(catalog.importApps(req.params.id, String((req.body || {}).text || ''))));
app.post('/api/catalog/sources/:id/apps', K, json, (req, res) => res.json(catalog.addApp(req.params.id, req.body)));
app.put('/api/catalog/sources/:id/apps/:appId', K, json, (req, res) => res.json(catalog.updateApp(req.params.id, req.params.appId, req.body || {})));
app.delete('/api/catalog/sources/:id/apps/:appId', K, (req, res) => res.json(catalog.removeApp(req.params.id, req.params.appId)));

// ------------------------------------------------------------------ git credentials
const HOST_DEFAULT_USER = {
  'github.com': 'x-access-token',
  'gitlab.com': 'oauth2',
  'bitbucket.org': 'x-token-auth',
};
function credOut(c) {
  return { id: c.id, name: c.name, host: c.host, username: c.username, hasToken: !!c.token, createdAt: c.createdAt };
}
app.get('/api/credentials/options', P('sites.manage'), (_req, res) => {
  res.json(db().credentials.map((c) => ({ id: c.id, name: c.name, host: c.host })));
});
app.get('/api/credentials', P('credentials.manage'), (_req, res) => res.json(db().credentials.map(credOut)));
function credInput(body, existing = {}) {
  const name = String(body.name || '').trim();
  const host = String(body.host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!name) throw Object.assign(new Error('Name is required'), { status: 400 });
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) throw Object.assign(new Error('Host must look like github.com or git.example.com'), { status: 400 });
  const username = String(body.username || '').trim() || HOST_DEFAULT_USER[host] || 'git';
  const out = { name, host, username };
  if (body.token) out.token = encrypt(String(body.token).trim());
  else if (!existing.token) throw Object.assign(new Error('Token is required'), { status: 400 });
  return out;
}
app.post('/api/credentials', P('credentials.manage'), json, (req, res) => {
  const c = { id: id(), ...credInput(req.body), createdAt: Date.now() };
  db().credentials.push(c);
  save();
  res.json(credOut(c));
});
app.put('/api/credentials/:id', P('credentials.manage'), json, (req, res) => {
  const c = db().credentials.find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  Object.assign(c, credInput(req.body, c));
  save();
  res.json(credOut(c));
});
app.delete('/api/credentials/:id', P('credentials.manage'), (req, res) => {
  const d = db();
  d.credentials = d.credentials.filter((x) => x.id !== req.params.id);
  for (const s of d.sites) {
    if (s.credentialId === req.params.id) { s.credentialId = 'auto'; s.rev = (s.rev || 1) + 1; }
  }
  save();
  cluster.changed();
  res.json({ ok: true });
});

// SSH deploy key (for git@... / ssh:// repos on any host)
const SSH_KEY = path.join(config.SSH_DIR, 'id_ed25519');
app.get('/api/ssh', P('credentials.manage'), (_req, res) => {
  const pub = SSH_KEY + '.pub';
  res.json({ publicKey: fs.existsSync(pub) ? fs.readFileSync(pub, 'utf8').trim() : '' });
});
app.post('/api/ssh/generate', P('credentials.manage'), (_req, res) => {
  fs.rmSync(SSH_KEY, { force: true });
  fs.rmSync(SSH_KEY + '.pub', { force: true });
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'poskill-hive', '-f', SSH_KEY]);
  res.json({ publicKey: fs.readFileSync(SSH_KEY + '.pub', 'utf8').trim() });
});

// ------------------------------------------------------------------ users
function cleanPerms(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((p) => PERMISSIONS[p]))];
}
// Non-admin user managers can only hand out permissions they hold themselves
function grantable(req, list) {
  const perms = cleanPerms(list);
  return req.user.isAdmin ? perms : perms.filter((p) => auth.can(req.user, p));
}
function adminCount() {
  return db().users.filter((u) => u.isAdmin && !u.disabled).length;
}
app.get('/api/users', P('users.manage'), (_req, res) => res.json(db().users.map(auth.publicUser)));
app.post('/api/users', P('users.manage'), json, (req, res) => {
  const d = db();
  const username = String(req.body.username || '').trim();
  if (!/^[a-zA-Z0-9_.@-]{2,64}$/.test(username)) return res.status(400).json({ error: 'Username: 2-64 letters, numbers, _ . @ -' });
  if (d.users.some((x) => x.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ error: 'Username taken' });
  const err = auth.validatePassword(req.body.password);
  if (err) return res.status(400).json({ error: err });
  if (req.body.isAdmin && !req.user.isAdmin) return res.status(403).json({ error: 'Only admins can create admins' });
  const u = {
    id: id(),
    username,
    passwordHash: auth.hashPassword(req.body.password),
    source: 'local',
    isAdmin: !!req.body.isAdmin,
    permissions: grantable(req, req.body.permissions),
    mustChangePassword: !!req.body.mustChangePassword,
    disabled: false,
    createdAt: Date.now(),
  };
  d.users.push(u);
  save();
  res.json(auth.publicUser(u));
});
app.put('/api/users/:id', P('users.manage'), json, (req, res) => {
  const d = db();
  const u = d.users.find((x) => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if ((u.isAdmin || req.body.isAdmin) && !req.user.isAdmin) return res.status(403).json({ error: 'Only admins can change admin accounts' });
  if (u.id === req.user.id && (req.body.isAdmin === false || req.body.disabled)) {
    return res.status(400).json({ error: 'You cannot remove your own admin rights or disable yourself' });
  }
  if (u.isAdmin && (req.body.isAdmin === false || req.body.disabled) && adminCount() <= 1) {
    return res.status(400).json({ error: 'At least one active admin is required' });
  }
  if (req.body.username !== undefined) {
    const name = String(req.body.username).trim();
    if (!/^[a-zA-Z0-9_.@-]{2,64}$/.test(name)) return res.status(400).json({ error: 'Invalid username' });
    if (d.users.some((x) => x.id !== u.id && x.username.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'Username taken' });
    u.username = name;
  }
  if (req.body.permissions !== undefined) u.permissions = grantable(req, req.body.permissions);
  if (req.body.isAdmin !== undefined) u.isAdmin = !!req.body.isAdmin;
  if (req.body.disabled !== undefined) u.disabled = !!req.body.disabled;
  if (req.body.password) {
    const err = auth.validatePassword(req.body.password);
    if (err) return res.status(400).json({ error: err });
    u.passwordHash = auth.hashPassword(req.body.password);
    u.mustChangePassword = !!req.body.mustChangePassword;
    auth.destroyUserSessions(u.id);
  }
  if (u.disabled) auth.destroyUserSessions(u.id);
  save();
  res.json(auth.publicUser(u));
});
app.delete('/api/users/:id', P('users.manage'), wrap(async (req, res) => {
  const d = db();
  const u = d.users.find((x) => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'You cannot delete yourself' });
  if (u.isAdmin && !req.user.isAdmin) return res.status(403).json({ error: 'Only admins can delete admins' });
  if (u.isAdmin && adminCount() <= 1) return res.status(400).json({ error: 'At least one active admin is required' });
  await cloudflare.removeUserTunnels(u.id);
  d.users = d.users.filter((x) => x.id !== u.id);
  auth.destroyUserSessions(u.id);
  save();
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ settings
function settingsOut(req) {
  const s = db().settings;
  return {
    publicUrl: s.publicUrl,
    sitesUrl: s.sitesUrl || '',
    sitesBaseDomain: s.sitesBaseDomain,
    sso: { ...s.sso, clientSecret: undefined, hasClientSecret: !!s.sso.clientSecret },
    ssoRedirectUri: sso.redirectUri(req),
  };
}
app.get('/api/settings', P('settings.manage'), (req, res) => res.json(settingsOut(req)));
app.put('/api/settings', P('settings.manage'), json, (req, res) => {
  const s = db().settings;
  const b = req.body || {};
  if (b.publicUrl !== undefined) {
    const u = String(b.publicUrl).trim().replace(/\/+$/, '');
    if (u && !/^https?:\/\/[^\s/]+$/.test(u)) return res.status(400).json({ error: 'Public URL must be like https://hive.example.com' });
    s.publicUrl = u;
  }
  if (b.sitesUrl !== undefined) {
    const u = String(b.sitesUrl).trim().replace(/\/+$/, '');
    if (u && !/^https?:\/\/[^\s/]+$/.test(u)) return res.status(400).json({ error: 'Sites URL must be like http://192.168.1.50 or https://sites.example.com (no path)' });
    s.sitesUrl = u;
  }
  if (b.sitesBaseDomain !== undefined) {
    const dmn = String(b.sitesBaseDomain).trim().toLowerCase().replace(/^\*?\./, '');
    if (dmn && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(dmn)) return res.status(400).json({ error: 'Invalid base domain' });
    // Make sure this doesn't create a hostname collision between sites
    const hosts = new Map();
    for (const site of db().sites) {
      for (const h of [...(site.domains || []), ...(dmn ? [`${site.slug}.${dmn}`] : [])]) {
        if (hosts.has(h) && hosts.get(h) !== site.id) return res.status(400).json({ error: `Base domain would make ${h} point to two sites` });
        hosts.set(h, site.id);
      }
    }
    for (const t of db().tunnels) {
      for (const r of t.routes || []) {
        if (hosts.has(r.hostname) && hosts.get(r.hostname) !== r.siteId) return res.status(400).json({ error: `Base domain clashes with tunnel hostname ${r.hostname}` });
      }
    }
    s.sitesBaseDomain = dmn;
  }
  if (b.sso) {
    const x = b.sso;
    s.sso.enabled = !!x.enabled;
    s.sso.label = String(x.label || 'Sign in with SSO').slice(0, 60);
    s.sso.issuer = String(x.issuer || '').trim();
    s.sso.clientId = String(x.clientId || '').trim();
    if (x.clientSecret) s.sso.clientSecret = String(x.clientSecret).trim();
    if (x.clearClientSecret) s.sso.clientSecret = '';
    s.sso.scopes = String(x.scopes || 'openid profile email').trim();
    s.sso.autoCreate = !!x.autoCreate;
    s.sso.defaultPermissions = cleanPerms(x.defaultPermissions);
    if (s.sso.enabled && (!/^https?:\/\//.test(s.sso.issuer) || !s.sso.clientId)) {
      return res.status(400).json({ error: 'SSO needs an issuer URL and client ID' });
    }
    sso.resetClient();
  }
  save();
  cluster.changed(); // routing table (base domain, public URL) changed for all nodes
  res.json(settingsOut(req));
});

// ------------------------------------------------------------------ cloudflare tunnels (per user)
const T = P('tunnels.manage');
app.post('/api/cloudflare/inspect', T, json, wrap(async (req, res) => res.json(await cloudflare.inspectToken(String(req.body.apiToken || '').trim()))));
app.get('/api/tunnels', T, (req, res) => res.json(cloudflare.list(req.user).map((t) => ({ ...t, connectors: cluster.tunnelConnectors(t.id) }))));
app.get('/api/tunnels/sites', T, (_req, res) => res.json(db().sites.map((s) => ({ id: s.id, name: s.name, slug: s.slug }))));
app.post('/api/tunnels', T, json, wrap(async (req, res) => res.json(await cloudflare.create(req.user, req.body))));
app.delete('/api/tunnels/:id', T, wrap(async (req, res) => res.json(await cloudflare.remove(req.user, req.params.id))));
app.post('/api/tunnels/:id/start', T, wrap(async (req, res) => res.json(await cloudflare.setEnabled(req.user, req.params.id, true))));
app.post('/api/tunnels/:id/stop', T, wrap(async (req, res) => res.json(await cloudflare.setEnabled(req.user, req.params.id, false))));
app.get('/api/tunnels/:id/zones', T, wrap(async (req, res) => {
  const t = cloudflare.get(req.user, req.params.id);
  if (t.mode !== 'api') return res.json([]);
  res.json(await cloudflare.listZones(t));
}));
app.put('/api/tunnels/:id/token', T, json, wrap(async (req, res) => res.json(await cloudflare.updateToken(req.user, req.params.id, req.body.apiToken))));
app.post('/api/tunnels/:id/routes', T, json, wrap(async (req, res) => res.json(await cloudflare.addRoute(req.user, req.params.id, req.body))));
app.delete('/api/tunnels/:id/routes/:rid', T, wrap(async (req, res) => res.json(await cloudflare.removeRoute(req.user, req.params.id, req.params.rid))));
app.get('/api/tunnels/:id/log', T, (req, res) => res.type('text/plain').send(cloudflare.readLog(req.user, req.params.id)));

// ------------------------------------------------------------------ cluster
const C = P('cluster.manage');
app.get('/api/cluster', C, (_req, res) => res.json(cluster.info()));
app.post('/api/cluster/init', C, json, (req, res) => {
  cluster.initPrimary({ advertiseUrl: req.body.advertiseUrl, name: req.body.name });
  res.json(cluster.info());
});
app.post('/api/cluster/join', C, json, wrap(async (req, res) => res.json(await cluster.join({
  token: req.body.token, advertiseUrl: req.body.advertiseUrl, name: req.body.name,
}))));
app.post('/api/cluster/leave', C, wrap(async (_req, res) => res.json(await cluster.leave())));
app.put('/api/cluster/settings', C, json, (req, res) => res.json(cluster.updateSettings(req.body || {})));
app.put('/api/cluster/nodes/:id', C, json, (req, res) => res.json(cluster.updateNode(req.params.id, req.body || {})));
app.delete('/api/cluster/nodes/:id', C, (req, res) => res.json(cluster.removeNode(req.params.id)));

// ------------------------------------------------------------------ files (?node=<id> for another cluster node)
app.use('/api/files', P('files.read'), cluster.filesProxy, files.router());

// ------------------------------------------------------------------ static UI
// The page itself is never cached; it points at versioned asset URLs (?v=<build>).
const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8').replace(/__V__/g, ASSET_VERSION);
app.get(['/', '/index.html'], (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('html').send(INDEX_HTML);
});
const assetHeaders = { setHeaders: (res) => res.set('Cache-Control', 'no-cache') };
app.use('/vendor/xterm', express.static(path.join(path.dirname(require.resolve('@xterm/xterm/package.json'))), assetHeaders));
app.use('/vendor/xterm-fit', express.static(path.join(path.dirname(require.resolve('@xterm/addon-fit/package.json'))), assetHeaders));
app.use(express.static(path.join(__dirname, '..', 'public'), { ...assetHeaders, index: false }));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = err.status || (err.code === 'ENOENT' ? 404 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error' });
});

// ------------------------------------------------------------------ start
// Site traffic forwarded by another cluster node arrives on the admin port under
// /cluster/v1/serve/<original path>, signed with the cluster secret.
const SERVE = '/cluster/v1/serve';
function forwarded(req) {
  if (!req.url.startsWith(SERVE + '/')) return false;
  const rest = req.url.slice(SERVE.length);
  if (!cluster.verify(req, SERVE + rest)) return 'denied';
  req.url = rest;
  return { preview: req.headers['x-hive-preview'] === '1' };
}

const adminServer = http.createServer((req, res) => {
  const f = forwarded(req);
  if (f === 'denied') { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Bad cluster signature'); }
  if (f) return hosting.handle(req, res, { localOnly: true, preview: f.preview });
  app(req, res);
});
adminServer.on('upgrade', (req, socket, head) => {
  const f = forwarded(req);
  if (f === 'denied') return socket.destroy();
  if (f) return hosting.upgrade(req, socket, head, { localOnly: true });
  if (!terminal.handleUpgrade(req, socket, head)) socket.destroy();
});
adminServer.listen(config.ADMIN_PORT, config.BIND, () => console.log(`[hive] Admin UI on port ${config.ADMIN_PORT}`));

const hostingServer = http.createServer((req, res) => hosting.handle(req, res));
hostingServer.on('upgrade', (req, socket, head) => hosting.upgrade(req, socket, head));
hostingServer.listen(config.HOSTING_PORT, config.BIND, () => console.log(`[hive] Shared site hosting on port ${config.HOSTING_PORT}`));

for (const srv of [adminServer, hostingServer]) {
  srv.on('error', (e) => {
    console.error(`[hive] cannot listen: ${e.message}`);
    process.exit(1);
  });
}

console.log(`[hive] ${config.PRODUCT} ${VERSION} (build ${BUILD}), node "${db().node.name}", data in ${config.DATA_DIR}, uid ${process.getuid ? process.getuid() : '?'}`);
agent.startAll()
  .catch((e) => console.error('[sites] startup error', e))
  .then(() => cluster.start());
cloudflare.startAll();
catalog.start(() => cluster.isWorker());

let stopping = false;
async function stop(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`[hive] ${sig}: shutting down`);
  setTimeout(() => process.exit(0), 15000).unref();
  cluster.stop();
  adminServer.close();
  hostingServer.close();
  await Promise.all([agent.shutdown(), cloudflare.shutdown()]).catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
