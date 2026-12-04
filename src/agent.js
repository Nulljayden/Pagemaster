// The node agent: runs the sites assigned to THIS node.
//
// Site configuration lives on the primary (or locally when standalone). The agent
// keeps its own copy per site in state.instances[siteId] together with that
// node's runtime state (status, last commit, internal port...). reconcile() makes
// the local copies match the desired list: new sites are cloned and deployed,
// changed ones (higher `rev`) are re-applied, a higher `deployGen` triggers a
// redeploy, and sites no longer assigned here are stopped and removed.
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const express = require('express');
const httpProxy = require('http-proxy');
const config = require('./config');
const { db, save, decrypt } = require('./db');

const runtime = new Map(); // siteId -> { deploying, queued, proc, stopping, restarts, server, serverPort, handler, handlerKey }
const proxy = httpProxy.createProxyServer({ xfwd: true, ws: true });
proxy.on('error', (err, _req, res) => {
  if (res && res.writeHead && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad gateway: site app is not responding (' + err.code + ')');
  } else if (res && res.destroy) {
    res.destroy();
  }
});

function rt(siteId) {
  if (!runtime.has(siteId)) runtime.set(siteId, { restarts: 0 });
  return runtime.get(siteId);
}

const clone = (o) => JSON.parse(JSON.stringify(o));
function inst(siteId) { return db().instances[siteId] || null; }
function cfg(siteId) { const i = inst(siteId); return i ? i.config : null; }

// ---------------------------------------------------------------- paths/logs
function repoDir(site) { return path.join(config.SITES_DIR, site.slug); }
function publishDir(site) { return path.join(repoDir(site), site.subdir || ''); }
function logFile(siteId) { return path.join(config.LOGS_DIR, `${siteId}.log`); }

function log(siteId, msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    const f = logFile(siteId);
    // keep log files from growing forever (~2MB)
    try { if (fs.statSync(f).size > 2 * 1024 * 1024) fs.renameSync(f, f + '.1'); } catch (_) {}
    fs.appendFileSync(f, line);
  } catch (_) {}
}

function readLog(siteId, bytes = 200000) {
  const f = logFile(siteId);
  if (!fs.existsSync(f)) return '';
  const size = fs.statSync(f).size;
  const fd = fs.openSync(f, 'r');
  const len = Math.min(size, bytes);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, size - len);
  fs.closeSync(fd);
  return buf.toString('utf8');
}

// Environment for git and site commands: never hand cluster secrets to repo code
const SECRET_ENV = /^(HIVE_)?(CLUSTER_SECRET|JOIN_TOKEN)$/;
function baseEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!SECRET_ENV.test(k)) out[k] = v;
  return out;
}

function parseEnv(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    out[k] = line.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

function canBind(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

async function allocInternalPort(siteId) {
  const d = db();
  const used = new Set();
  for (const [sid, i] of Object.entries(d.instances)) {
    if (sid === siteId) continue;
    used.add(i.internalPort);
    if (i.config) used.add(i.config.port);
  }
  const [lo, hi] = config.APP_PORT_RANGE;
  for (let p = lo; p <= hi; p++) {
    if (used.has(p) || p === config.ADMIN_PORT || p === config.HOSTING_PORT) continue;
    if (await canBind(p, '127.0.0.1')) return p;
  }
  throw new Error('No free internal app ports');
}

// ---------------------------------------------------------------- git
function credentialFor(site) {
  const d = db();
  if (!site.credentialId || site.credentialId === 'none') return null;
  if (site.credentialId !== 'auto') return d.credentials.find((c) => c.id === site.credentialId) || null;
  let host = '';
  try { host = new URL(site.repoUrl).hostname.toLowerCase(); } catch (_) { return null; }
  return d.credentials.find((c) => (c.host || '').toLowerCase() === host) || null;
}

function gitEnv(site) {
  const key = path.join(config.SSH_DIR, 'id_ed25519');
  const env = {
    ...baseEnv(),
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: `ssh -i ${key} -o UserKnownHostsFile=${path.join(config.SSH_DIR, 'known_hosts')} -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -o BatchMode=yes`,
  };
  const cred = credentialFor(site);
  if (cred && /^https?:\/\//.test(site.repoUrl)) {
    const token = decrypt(cred.token);
    const user = cred.username || 'x-access-token';
    // Passed via env (not URL/args) so tokens never land in .git/config or `ps`
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + Buffer.from(`${user}:${token}`).toString('base64');
  }
  return env;
}

function run(siteId, cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const shown = opts.display || [cmd, ...args].join(' ');
    log(siteId, `$ ${shown}`);
    const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || baseEnv(), detached: true });
    let out = '';
    const onData = (b) => {
      const s = b.toString();
      out += s;
      if (out.length > 100000) out = out.slice(-50000);
      try { fs.appendFileSync(logFile(siteId), s); } catch (_) {}
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    const timer = setTimeout(() => {
      log(siteId, `Timed out after ${(opts.timeout || 1200000) / 1000}s, killing`);
      try { process.kill(-p.pid, 'SIGKILL'); } catch (_) {}
    }, opts.timeout || 1200000);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      let msg = `${shown.split(' ').slice(0, 3).join(' ')} exited with code ${code}`;
      // 126 = "found but not executable" (from the command itself or a script it ran)
      if (code === 126 || /Permission denied/.test(out.slice(-2000))) {
        const chk = checkStorage();
        if (!chk.ok) msg += `\nStorage problem: ${chk.problem}\n${STORAGE_FIX}`;
      }
      reject(new Error(msg));
    });
  });
}

// ---------------------------------------------------------------- storage check
// npm/yarn/build tools need to execute files inside the site folder. Some
// storage can't: a mount with noexec, or a ZFS dataset with ACL mode
// "Restricted" (TrueNAS SMB preset) where chmod +x is silently ignored.
let storageCheck = { ok: true, problem: '', checkedAt: 0 };

function checkStorage() {
  const f = path.join(config.SITES_DIR, `.hive-exec-test-${process.pid}.sh`);
  let problem = '';
  try {
    fs.writeFileSync(f, '#!/bin/sh\nexit 0\n');
    try { fs.chmodSync(f, 0o755); } catch (_) {}
    if ((fs.statSync(f).mode & 0o111) === 0) {
      problem = 'chmod is being ignored (files cannot be marked executable). On TrueNAS this happens when the dataset ACL mode is "Restricted" (SMB share preset).';
    } else {
      try {
        execFileSync(f, [], { timeout: 5000, stdio: 'ignore' });
      } catch (e) {
        problem = `programs cannot be run from this storage (${e.code || e.message}). The volume or mount has exec disabled (noexec).`;
      }
    }
  } catch (e) {
    problem = `cannot write test file (${e.code || e.message}). Check the volume permissions for the container user (uid ${process.getuid ? process.getuid() : '?'}).`;
  } finally {
    try { fs.rmSync(f, { force: true }); } catch (_) {}
  }
  storageCheck = { ok: !problem, problem, checkedAt: Date.now() };
  if (problem) console.warn(`[storage] ${config.SITES_DIR}: ${problem}`);
  return storageCheck;
}

const STORAGE_FIX = 'Fix: mount storage that allows running programs at /data/sites (a Docker/Podman named volume, a Kubernetes PVC, or a dataset with Exec = On). ' +
  'On TrueNAS edit the dataset -> Advanced Options -> Exec = On and ACL Mode = Passthrough/Discard. Static sites without install/build commands are not affected.';

// ---------------------------------------------------------------- status
function setStatus(siteId, status, extra = {}) {
  const i = inst(siteId);
  if (!i) return;
  Object.assign(i, { status }, extra);
  save();
  if (module.exports.onChange) module.exports.onChange();
}

// ---------------------------------------------------------------- deploy
async function deploy(siteId, opts = {}) {
  const r = rt(siteId);
  if (r.deploying) { r.queued = true; return { queued: true }; }
  r.deploying = true;
  let stage = 'fetch';
  try {
    let site = cfg(siteId);
    if (!site) return;
    const dir = repoDir(site);
    const env = gitEnv(site);
    const changed = await syncRepo(site, dir, env, opts);
    site = cfg(siteId);
    if (!site) return;
    if (!changed && opts.onlyIfChanged) { setStatus(siteId, inst(siteId).status, { lastCheck: Date.now() }); return; }

    setStatus(siteId, 'deploying');
    stage = 'build';
    if (site.installCommand || site.buildCommand || site.mode === 'node') {
      const chk = checkStorage();
      if (!chk.ok) throw new Error(`Storage problem in ${config.SITES_DIR}: ${chk.problem}\n${STORAGE_FIX}`);
    }
    const buildEnv = { ...baseEnv(), ...parseEnv(site.env), CI: 'true' };
    if (site.installCommand) await run(siteId, 'sh', ['-c', site.installCommand], { cwd: dir, env: buildEnv, display: site.installCommand });
    if (site.buildCommand) await run(siteId, 'sh', ['-c', site.buildCommand], { cwd: dir, env: buildEnv, display: site.buildCommand });

    if (!fs.existsSync(publishDir(site))) throw new Error(`Publish directory "${site.subdir}" does not exist after build`);
    r.handler = null; // rebuild static handler
    if (site.mode === 'node' && site.enabled !== false) await startApp(siteId);
    const commit = (await run(siteId, 'git', ['log', '-1', '--format=%h %s'], { cwd: dir, env })).trim();
    log(siteId, `Deploy finished: ${commit}`);
    setStatus(siteId, site.enabled === false ? 'stopped' : 'live', { lastDeploy: Date.now(), lastCommit: commit, lastError: '', lastCheck: Date.now(), buildOk: true });
  } catch (e) {
    if (inst(siteId)) {
      log(siteId, `ERROR: ${e.message}`);
      // A failed install/build can leave node_modules half-deleted: don't run the app on it
      const extra = { lastError: e.message, lastCheck: Date.now() };
      if (stage === 'build') {
        extra.buildOk = false;
        const site = cfg(siteId);
        if (site && site.mode === 'node') await stopApp(siteId);
      }
      setStatus(siteId, 'error', extra);
    }
  } finally {
    r.deploying = false;
    if (r.queued) { r.queued = false; setImmediate(() => deploy(siteId)); }
  }
}

// Returns true if the working tree changed (fresh clone or new commit)
async function syncRepo(site, dir, env, opts) {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    setStatus(site.id, 'deploying');
    fs.rmSync(dir, { recursive: true, force: true });
    log(site.id, `Cloning ${site.repoUrl}${site.branch ? ' (' + site.branch + ')' : ''}`);
    const args = ['clone', '--depth', '1', '--single-branch'];
    if (site.branch) args.push('--branch', site.branch);
    args.push('--', site.repoUrl, dir);
    await run(site.id, 'git', args, { env });
    await submodules(site, dir, env);
    return true;
  }
  const before = (await run(site.id, 'git', ['rev-parse', 'HEAD'], { cwd: dir, env })).trim();
  await run(site.id, 'git', ['remote', 'set-url', 'origin', site.repoUrl], { cwd: dir, env });
  const ref = site.branch || 'HEAD';
  if (!opts.onlyIfChanged) log(site.id, `Pulling ${ref}`);
  await run(site.id, 'git', ['fetch', '--depth', '1', 'origin', ref], { cwd: dir, env });
  const remote = (await run(site.id, 'git', ['rev-parse', 'FETCH_HEAD'], { cwd: dir, env })).trim();
  if (opts.onlyIfChanged && remote === before) return false;
  if (opts.onlyIfChanged) log(site.id, `New commit detected (${remote.slice(0, 7)}), redeploying`);
  // reset --hard updates tracked files (and removes ones deleted upstream).
  // No `git clean`: untracked files (uploads, app data like SQLite DBs) are kept.
  await run(site.id, 'git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: dir, env });
  await submodules(site, dir, env);
  return remote !== before || !opts.onlyIfChanged;
}

async function submodules(site, dir, env) {
  if (fs.existsSync(path.join(dir, '.gitmodules'))) {
    await run(site.id, 'git', ['submodule', 'update', '--init', '--recursive', '--depth', '1'], { cwd: dir, env });
  }
}

// ---------------------------------------------------------------- app processes
async function startApp(siteId) {
  await stopApp(siteId);
  const r = rt(siteId);
  const i = inst(siteId);
  if (!i) return;
  const s = i.config;
  if (!i.internalPort) { i.internalPort = await allocInternalPort(siteId); save(); }
  const env = { ...baseEnv(), ...parseEnv(s.env), PORT: String(i.internalPort), HOST: '127.0.0.1', NODE_ENV: 'production' };
  log(siteId, `Starting app: ${s.startCommand} (PORT=${i.internalPort})`);
  const p = spawn('sh', ['-c', s.startCommand], { cwd: publishDir(s), env, detached: true });
  r.proc = p;
  r.stopping = false;
  const started = Date.now();
  r.tail = '';
  const onData = (b) => {
    try { fs.appendFileSync(logFile(siteId), b); } catch (_) {}
    r.tail = (r.tail + b.toString()).slice(-4000);
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  p.on('error', (e) => log(siteId, `App error: ${e.message}`));
  p.on('exit', (code, sig) => {
    if (r.proc === p) r.proc = null;
    const cur = cfg(siteId);
    if (!cur) return;
    log(siteId, `App exited (code ${code}${sig ? ', ' + sig : ''})`);
    if (r.stopping || cur.enabled === false) return;
    if (Date.now() - started > 60000) r.restarts = 0;
    r.restarts = (r.restarts || 0) + 1;
    let hint = '';
    if (/Cannot find module|MODULE_NOT_FOUND/.test(r.tail)) hint = ' Dependencies are missing: set the install command (e.g. "npm ci"), make sure it succeeds, then redeploy.';
    else if (/EADDRINUSE/.test(r.tail)) hint = ' The app must listen on the PORT environment variable.';
    if (r.restarts >= 5) {
      log(siteId, `App crashed ${r.restarts} times in a row; not restarting again.${hint}`);
      setStatus(siteId, 'error', { lastError: `App keeps crashing (exit code ${code}); stopped retrying. Check the logs, fix it, then Start or redeploy.${hint}` });
      r.restarts = 0;
      return;
    }
    const delay = Math.min(60, 2 ** r.restarts);
    setStatus(siteId, 'error', { lastError: `App crashed (code ${code}), restarting in ${delay}s.${hint}` });
    r.restartTimer = setTimeout(() => {
      const again = cfg(siteId);
      if (again && again.enabled !== false && !r.proc) startApp(siteId).then(() => setStatus(siteId, 'live', { lastError: '' })).catch(() => {});
    }, delay * 1000);
  });
}

function stopApp(siteId) {
  const r = rt(siteId);
  clearTimeout(r.restartTimer);
  const p = r.proc;
  if (!p) return Promise.resolve();
  r.stopping = true;
  return new Promise((resolve) => {
    const kill = (sig) => { try { process.kill(-p.pid, sig); } catch (_) {} };
    const t = setTimeout(() => kill('SIGKILL'), 5000);
    p.once('exit', () => { clearTimeout(t); r.proc = null; resolve(); });
    kill('SIGTERM');
  });
}

// ---------------------------------------------------------------- serving (local instance)
function notFound(res, msg = 'Not found', code = 404) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>${code}</title><body style="font-family:sans-serif;text-align:center;padding:4em;color:#555"><h1>${code}</h1><p>${msg}</p></body>`);
}

function staticHandler(site) {
  const r = rt(site.id);
  const dir = publishDir(site);
  const key = `${dir}|${site.spa}`;
  if (r.handler && r.handlerKey === key) return r.handler;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.static(dir, { dotfiles: 'ignore', index: ['index.html', 'index.htm'], redirect: true }));
  app.use((req, res) => {
    if (site.spa && (req.method === 'GET' || req.method === 'HEAD')) {
      const idx = path.join(dir, 'index.html');
      if (fs.existsSync(idx)) return res.sendFile(idx);
    }
    const nf = path.join(dir, '404.html');
    if (fs.existsSync(nf)) return res.status(404).sendFile(nf);
    notFound(res);
  });
  r.handler = app;
  r.handlerKey = key;
  return app;
}

function has(siteId) { return !!inst(siteId); }

// Serves a request from the local instance of a site.
function serve(siteId, req, res) {
  const i = inst(siteId);
  if (!i) return notFound(res, 'This site does not run on this node.', 503);
  const site = i.config;
  if (site.enabled === false) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    return res.end('This site is currently stopped.');
  }
  if (!fs.existsSync(publishDir(site))) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    return res.end('This site has not been deployed yet.');
  }
  if (site.mode === 'node') {
    if (!i.internalPort) { res.writeHead(503); return res.end('App not started'); }
    return proxy.web(req, res, { target: `http://127.0.0.1:${i.internalPort}` });
  }
  if (res._hiveCookie) res.setHeader('Set-Cookie', res._hiveCookie);
  staticHandler(site)(req, res);
}

function serveUpgrade(siteId, req, socket, head) {
  const i = inst(siteId);
  if (!i || i.config.mode !== 'node' || !i.internalPort || i.config.enabled === false) return socket.destroy();
  proxy.ws(req, socket, head, { target: `http://127.0.0.1:${i.internalPort}` });
}

// When an app is served under /<slug>/, fix up what it sends back:
// redirects to "/login" become "/<slug>/login" and cookies are scoped to /<slug>/
// so two apps on the same host can't overwrite each other's sessions.
function prefixPath(p, prefix) {
  if (p === prefix || p.startsWith(prefix + '/') || p.startsWith(prefix + '?')) return p;
  return prefix + p;
}
function fixResponse(proxyRes, req, res) {
  const prefix = req._hivePrefix;
  const h = proxyRes.headers;
  if (prefix) {
    if (h.location) {
      const loc = String(h.location);
      if (loc.startsWith('/') && !loc.startsWith('//')) {
        h.location = prefixPath(loc, prefix);
      } else {
        try {
          const u = new URL(loc);
          const host = String(req.headers.host || '');
          if (u.host === host || ['127.0.0.1', 'localhost'].includes(u.hostname)) {
            h.location = prefixPath(u.pathname, prefix) + u.search + u.hash;
          }
        } catch (_) { /* relative redirect, leave as is */ }
      }
    }
    if (h['set-cookie']) {
      h['set-cookie'] = [].concat(h['set-cookie']).map((c) =>
        /;\s*path=/i.test(c)
          ? c.replace(/;\s*path=([^;]*)/i, (_m, p) => `; Path=${prefixPath(p.trim().startsWith('/') ? p.trim() : '/' + p.trim(), prefix)}`)
          : `${c}; Path=${prefix}/`);
    }
  }
  if (res._hiveCookie) h['set-cookie'] = [].concat(h['set-cookie'] || [], res._hiveCookie);
  if (req._hivePreview) {
    delete h['x-frame-options'];
    if (h['content-security-policy']) {
      h['content-security-policy'] = String(h['content-security-policy']).replace(/frame-ancestors[^;]*;?/i, '');
    }
  }
}
proxy.on('proxyRes', fixResponse);

// Ensure each local site with a dedicated port has exactly one listener on it.
async function syncDedicatedServers() {
  for (const [sid, r] of runtime) {
    const s = cfg(sid);
    if (r.server && (!s || s.port !== r.serverPort)) {
      r.server.close();
      r.server = null;
      r.serverPort = null;
    }
  }
  for (const [sid, i] of Object.entries(db().instances)) {
    const s = i.config;
    if (!s || !s.port) continue;
    const r = rt(sid);
    if (r.server) continue;
    const srv = http.createServer((req, res) => {
      req._hivePreview = module.exports.isPreview ? module.exports.isPreview(req) : false;
      serve(sid, req, res);
    });
    srv.on('upgrade', (req, socket, head) => serveUpgrade(sid, req, socket, head));
    await new Promise((resolveP) => {
      srv.once('error', (e) => {
        log(sid, `Could not listen on port ${s.port}: ${e.message}`);
        setStatus(sid, 'error', { lastError: `Port ${s.port}: ${e.message}` });
        resolveP();
      });
      srv.listen(s.port, config.BIND, () => {
        r.server = srv;
        r.serverPort = s.port;
        console.log(`[sites] ${s.slug} listening on dedicated port ${s.port}`);
        resolveP();
      });
    });
  }
}

// ---------------------------------------------------------------- lifecycle
// Has this site had a successful install/build since its last change?
function buildReady(i) {
  return i.buildOk === true || (i.buildOk === undefined && !!i.lastDeploy);
}

async function applyEnabled(siteId) {
  const i = inst(siteId);
  const site = i.config;
  if (site.enabled === false) {
    await stopApp(siteId);
    log(siteId, 'Site stopped');
    setStatus(siteId, 'stopped');
    return;
  }
  log(siteId, 'Site started');
  if (site.mode === 'node' && !buildReady(i)) {
    log(siteId, 'Last install/build did not succeed, so deploying before starting');
    deploy(siteId);
  } else if (site.mode === 'node' && fs.existsSync(publishDir(site))) {
    await startApp(siteId);
    setStatus(siteId, 'live', { lastError: '' });
  } else if (fs.existsSync(publishDir(site))) {
    setStatus(siteId, 'live', { lastError: '' });
  } else {
    deploy(siteId);
  }
}

async function addLocal(c) {
  const d = db();
  d.instances[c.id] = { config: clone(c), appliedRev: c.rev, appliedGen: c.deployGen, status: c.enabled === false ? 'stopped' : 'pending' };
  if (c.mode === 'node') d.instances[c.id].internalPort = await allocInternalPort(c.id);
  save();
  log(c.id, `Assigned to this node (${d.node.name})`);
  if (c.enabled !== false) deploy(c.id);
}

async function updateLocal(c) {
  const i = inst(c.id);
  const old = i.config;
  const oldDir = repoDir(old);
  const repoChanged = c.repoUrl !== old.repoUrl || c.branch !== old.branch;
  if (c.mode !== 'node' || c.enabled === false) await stopApp(c.id);
  i.config = clone(c);
  i.appliedRev = c.rev;
  i.appliedGen = c.deployGen;
  if (c.mode === 'node' && !i.internalPort) i.internalPort = await allocInternalPort(c.id);
  const newDir = repoDir(c);
  if (oldDir !== newDir && fs.existsSync(oldDir)) {
    await stopApp(c.id);
    fs.rmSync(newDir, { recursive: true, force: true });
    fs.renameSync(oldDir, newDir);
  }
  if (repoChanged) fs.rmSync(newDir, { recursive: true, force: true }); // fresh clone
  rt(c.id).handler = null;
  i.buildOk = false;
  save();
  if (c.enabled === false) setStatus(c.id, 'stopped');
  else deploy(c.id);
}

async function removeLocal(siteId) {
  const i = inst(siteId);
  if (!i) return;
  await stopApp(siteId);
  delete db().instances[siteId];
  save();
  const r = runtime.get(siteId);
  if (r && r.server) r.server.close();
  if (i.config && i.config.slug) fs.rmSync(repoDir(i.config), { recursive: true, force: true });
  fs.rmSync(logFile(siteId), { force: true });
  fs.rmSync(logFile(siteId) + '.1', { force: true });
  runtime.delete(siteId);
}

// Make the local instances match `desired` (site configs assigned to this node).
let chain = Promise.resolve();
function reconcile(desired) {
  chain = chain.then(() => doReconcile(desired)).catch((e) => console.error('[agent] reconcile failed', e));
  return chain;
}
async function doReconcile(desired) {
  const d = db();
  const want = new Map(desired.map((c) => [c.id, c]));
  for (const sid of Object.keys(d.instances)) {
    if (!want.has(sid)) {
      console.log(`[agent] site ${d.instances[sid].config && d.instances[sid].config.slug} no longer assigned here, removing`);
      await removeLocal(sid);
    }
  }
  for (const c of desired) {
    const i = inst(c.id);
    if (!i) { await addLocal(c); continue; }
    if (c.rev !== i.appliedRev) { await updateLocal(c); continue; }
    const wasEnabled = i.config.enabled !== false;
    // Non-deploying fields (e.g. placement) are kept up to date without a redeploy
    i.config = clone(c);
    if (wasEnabled !== (c.enabled !== false)) {
      i.appliedGen = c.deployGen;
      save();
      await applyEnabled(c.id);
    } else if (c.deployGen !== i.appliedGen) {
      i.appliedGen = c.deployGen;
      save();
      deploy(c.id);
    }
  }
  save();
  await syncDedicatedServers();
}

// Start what was running before a restart, from the local copies.
let autoPullTimer = null;
async function startAll() {
  const d = db();
  checkStorage();
  await syncDedicatedServers();
  for (const [sid, i] of Object.entries(d.instances)) {
    const s = i.config;
    if (s.enabled === false) continue;
    if (!fs.existsSync(path.join(repoDir(s), '.git'))) { deploy(sid); continue; }
    if (s.mode === 'node' && !buildReady(i)) {
      deploy(sid);
    } else if (s.mode === 'node') {
      startApp(sid).then(() => setStatus(sid, 'live')).catch((e) => setStatus(sid, 'error', { lastError: e.message }));
    } else if (i.status === 'deploying' || i.status === 'pending') {
      deploy(sid);
    }
  }
  if (!autoPullTimer) {
    autoPullTimer = setInterval(() => {
      const now = Date.now();
      for (const [sid, i] of Object.entries(db().instances)) {
        const s = i.config;
        if (!s.autoPullMinutes || s.enabled === false) continue;
        if (now - (i.lastCheck || 0) >= s.autoPullMinutes * 60000) deploy(sid, { onlyIfChanged: true });
      }
    }, 60000);
    autoPullTimer.unref();
  }
}

// Runtime status of every local instance (sent to the primary in heartbeats)
function statusOf(siteId) {
  const i = inst(siteId);
  if (!i) return null;
  const r = runtime.get(siteId) || {};
  return {
    status: i.status || 'pending',
    lastDeploy: i.lastDeploy || null,
    lastCommit: i.lastCommit || '',
    lastError: i.lastError || '',
    buildOk: i.buildOk,
    running: i.config.mode === 'node' ? !!r.proc : undefined,
    deploying: !!r.deploying,
    rev: i.appliedRev,
  };
}
function statuses() {
  const out = {};
  for (const sid of Object.keys(db().instances)) out[sid] = statusOf(sid);
  return out;
}

async function shutdown() {
  await Promise.all([...runtime.keys()].map((k) => stopApp(k)));
}

module.exports = {
  reconcile, startAll, shutdown, deploy, readLog, has, serve, serveUpgrade, notFound,
  statusOf, statuses, checkStorage, getStorageCheck: () => storageCheck, STORAGE_FIX,
  canBind, parseEnv, gitEnv,
  onChange: null, // set by the cluster module to report status changes quickly
  isPreview: null, // set by the hosting module
};
