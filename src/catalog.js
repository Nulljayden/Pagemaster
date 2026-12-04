// App catalog: one-click apps from named catalog sources.
//
// Sources ("catalogs") are kept in the database, each with a name you choose:
//   - official: the catalog shipped in this image (catalog/official.json)
//   - remote:   a URL to a catalog JSON file, or a git repo that contains
//               hive-catalog.json (or catalog.json) at its root. Refreshed every 6 h.
//   - local:    a catalog you fill by hand in the UI (add any repo, give it a name)
//
// Catalog file format (also what "Export" produces):
//   { "name": "My catalog", "apps": [ { "name": "...", "repoUrl": "...", ... } ] }
// A bare array of apps is accepted too.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const config = require('./config');
const { db, save, id } = require('./db');
const agent = require('./agent');

const OFFICIAL_FILE = path.join(__dirname, '..', 'catalog', 'official.json');
const CACHE_DIR = path.join(config.DATA_DIR, 'catalogs');
const REFRESH_MS = 6 * 3600 * 1000;
const MAX_APPS = 5000;
const MAX_BYTES = 5 * 1024 * 1024;

const REPO_RE = /^(https?:\/\/|ssh:\/\/|git:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]{1,200}$/;

let official = null;
let timer = null;
const refreshing = new Set();

function bad(msg, status = 400) {
  return Object.assign(new Error(msg), { status });
}

function str(v, max) {
  return String(v === undefined || v === null ? '' : v).trim().slice(0, max);
}

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

// Turns one app entry (from a file or the UI) into a clean object, or throws.
function cleanApp(raw) {
  if (!raw || typeof raw !== 'object') throw bad('App entry must be an object');
  const name = str(raw.name || raw.title, 80);
  const repoUrl = str(raw.repoUrl || raw.repo || raw.url, 500);
  const errors = [];
  if (!name) errors.push('App name is required');
  if (!REPO_RE.test(repoUrl)) errors.push(`"${name || '?'}": repo URL must be https://, http://, ssh://, git:// or git@host:owner/repo`);
  else if (/^https?:\/\/[^/]*@/.test(repoUrl)) errors.push(`"${name}": do not put credentials in the repo URL`);
  const branch = str(raw.branch, 200);
  if (branch && (!BRANCH_RE.test(branch) || branch.startsWith('-'))) errors.push(`"${name}": invalid branch`);
  const subdir = str(raw.subdir || raw.publishDir, 300).replace(/^\/+|\/+$/g, '');
  if (subdir.split('/').includes('..')) errors.push(`"${name}": publish directory must be inside the repo`);
  const mode = raw.mode === 'node' || raw.mode === 'app' ? 'node' : 'static';
  const startCommand = str(raw.startCommand || raw.start, 2000);
  if (mode === 'node' && !startCommand) errors.push(`"${name}": app (node) entries need a start command`);
  if (errors.length) throw bad(errors.join('\n'));

  let env = raw.env;
  if (env && typeof env === 'object') env = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n');
  let icon = str(raw.icon, 500);
  if (icon.length > 16 && !/^https:\/\//.test(icon)) icon = '';
  let homepage = str(raw.homepage || raw.website, 500);
  if (homepage && !/^https?:\/\//.test(homepage)) homepage = '';
  const tags = (Array.isArray(raw.tags) ? raw.tags : str(raw.tags, 300).split(','))
    .map((t) => str(t, 30)).filter(Boolean).slice(0, 10);

  return {
    id: slugify(raw.id || name) || 'app',
    name,
    icon,
    category: str(raw.category, 40) || 'Other',
    description: str(raw.description, 400),
    repoUrl,
    branch,
    subdir,
    mode,
    installCommand: str(raw.installCommand || raw.install, 2000),
    buildCommand: str(raw.buildCommand || raw.build, 2000),
    startCommand: mode === 'node' ? startCommand : '',
    spa: !!raw.spa,
    env: str(env, 8000),
    homepage,
    notes: str(raw.notes, 1000),
    tags,
  };
}

// Parses a whole catalog file. Bad entries are skipped and counted, not fatal.
function parseCatalog(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { throw bad(`Not valid JSON: ${e.message}`); }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.apps) ? data.apps : null;
  if (!list) throw bad('Catalog must be a JSON array of apps or an object with an "apps" array');
  const apps = [];
  const seen = new Set();
  let skipped = 0;
  for (const raw of list.slice(0, MAX_APPS)) {
    try {
      const a = cleanApp(raw);
      let appId = a.id;
      for (let n = 2; seen.has(appId); n++) appId = `${a.id}-${n}`;
      a.id = appId;
      seen.add(appId);
      apps.push(a);
    } catch (_) { skipped++; }
  }
  return {
    name: Array.isArray(data) ? '' : str(data.name, 80),
    description: Array.isArray(data) ? '' : str(data.description, 400),
    apps,
    skipped,
  };
}

function loadOfficial() {
  if (!official) {
    try {
      official = parseCatalog(fs.readFileSync(OFFICIAL_FILE, 'utf8'));
    } catch (e) {
      console.error('[catalog] cannot read the built-in catalog:', e.message);
      official = { name: 'Hive Official', description: '', apps: [], skipped: 0 };
    }
  }
  return official;
}

// ---------------------------------------------------------------- sources in the DB
function sources() {
  const d = db();
  if (!Array.isArray(d.catalogs)) d.catalogs = [];
  if (!d.catalogs.some((c) => c.id === 'official')) {
    d.catalogs.unshift({ id: 'official', name: 'Hive Official', type: 'official', enabled: true });
    save();
  }
  return d.catalogs;
}

function findSource(sourceId) {
  const c = sources().find((x) => x.id === sourceId);
  if (!c) throw bad('Catalog not found', 404);
  return c;
}

function appsOf(c) {
  if (c.type === 'official') return loadOfficial().apps;
  return c.apps || [];
}

function sourceOut(c) {
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    url: c.url || '',
    branch: c.branch || '',
    enabled: c.enabled !== false,
    description: c.type === 'official' ? loadOfficial().description : (c.description || ''),
    appCount: appsOf(c).length,
    skipped: c.skipped || 0,
    lastFetch: c.lastFetch || null,
    lastError: c.lastError || '',
    refreshing: refreshing.has(c.id),
  };
}

// Everything the Catalog page needs in one call.
function list() {
  const out = { sources: sources().map(sourceOut), apps: [] };
  for (const c of sources()) {
    if (c.enabled === false) continue;
    for (const a of appsOf(c)) out.apps.push({ ...a, catalogId: c.id, catalogName: c.name });
  }
  return out;
}

function sourceInput(body, existing) {
  const name = str(body.name, 60);
  if (!name) throw bad('Give the catalog a name');
  if (sources().some((c) => c.id !== (existing && existing.id) && c.name.toLowerCase() === name.toLowerCase())) {
    throw bad(`There is already a catalog called "${name}"`);
  }
  const out = { name, enabled: body.enabled === undefined ? true : !!body.enabled };
  const type = existing ? existing.type : body.type === 'local' ? 'local' : 'remote';
  if (type === 'remote') {
    const url = str(body.url, 500);
    if (!REPO_RE.test(url)) throw bad('Catalog URL must start with https://, http://, ssh://, git:// or git@host:');
    if (/^https?:\/\/[^/]*@/.test(url)) throw bad('Do not put credentials in the URL - add a Git credential for the host instead');
    const branch = str(body.branch, 200);
    if (branch && (!BRANCH_RE.test(branch) || branch.startsWith('-'))) throw bad('Invalid branch');
    out.url = url;
    out.branch = branch;
  }
  if (type === 'local') out.description = str(body.description, 400);
  return { type, ...out };
}

function create(body) {
  const input = sourceInput(body || {});
  const c = { id: id(), ...input, apps: [], createdAt: new Date().toISOString() };
  sources().push(c);
  save();
  if (c.type === 'remote') refresh(c.id).catch(() => {});
  return sourceOut(c);
}

function update(sourceId, body) {
  const c = findSource(sourceId);
  if (c.type === 'official') {
    // The built-in catalog can only be renamed or switched off
    if (body.name !== undefined) c.name = str(body.name, 60) || c.name;
    if (body.enabled !== undefined) c.enabled = !!body.enabled;
    save();
    return sourceOut(c);
  }
  const before = `${c.url}|${c.branch}`;
  Object.assign(c, sourceInput({ ...c, ...body }, c));
  save();
  if (c.type === 'remote' && before !== `${c.url}|${c.branch}`) refresh(c.id).catch(() => {});
  return sourceOut(c);
}

function remove(sourceId) {
  const c = findSource(sourceId);
  if (c.type === 'official') throw bad('The built-in catalog cannot be deleted (you can turn it off)');
  const d = db();
  d.catalogs = d.catalogs.filter((x) => x.id !== c.id);
  save();
  fs.rm(path.join(CACHE_DIR, c.id), { recursive: true, force: true }, () => {});
  return { ok: true };
}

// ---------------------------------------------------------------- remote fetch
function git(args, opts) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { timeout: 180000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, _out, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().split('\n').slice(-3).join(' ')));
      else resolve();
    });
  });
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json, text/plain, */*' } });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}`);
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw new Error('Catalog file is larger than 5 MB');
    const text = await r.text();
    if (text.length > MAX_BYTES) throw new Error('Catalog file is larger than 5 MB');
    return { text, type: r.headers.get('content-type') || '' };
  } finally {
    clearTimeout(t);
  }
}

// A URL is a catalog file if it ends in .json or the server answers with JSON;
// anything else is cloned as a git repo that holds hive-catalog.json.
async function readRemote(c) {
  const http = /^https?:\/\//.test(c.url);
  if (http && /\.json(\?.*)?$/i.test(c.url)) return (await fetchText(c.url)).text;
  if (http && !/\.git$/i.test(c.url)) {
    try {
      const r = await fetchText(c.url);
      if (/json/i.test(r.type) || /^\s*[[{]/.test(r.text)) return r.text;
    } catch (_) { /* fall through to git */ }
  }
  const dir = path.join(CACHE_DIR, c.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const env = agent.gitEnv({ repoUrl: c.url, credentialId: 'auto' });
  const args = ['clone', '--depth', '1', '--single-branch'];
  if (c.branch) args.push('--branch', c.branch);
  args.push('--', c.url, dir);
  await git(args, { env });
  for (const f of ['hive-catalog.json', 'catalog.json', '.hive/catalog.json']) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) {
      if (fs.statSync(p).size > MAX_BYTES) throw new Error(`${f} is larger than 5 MB`);
      const text = fs.readFileSync(p, 'utf8');
      fs.rm(dir, { recursive: true, force: true }, () => {});
      return text;
    }
  }
  fs.rm(dir, { recursive: true, force: true }, () => {});
  throw new Error('No hive-catalog.json or catalog.json at the root of that repo');
}

async function refresh(sourceId) {
  const c = findSource(sourceId);
  if (c.type !== 'remote') return sourceOut(c);
  if (refreshing.has(c.id)) return sourceOut(c);
  refreshing.add(c.id);
  try {
    const parsed = parseCatalog(await readRemote(c));
    c.apps = parsed.apps;
    c.skipped = parsed.skipped;
    if (parsed.description) c.description = parsed.description;
    c.lastError = '';
  } catch (e) {
    c.lastError = e.message;
    console.error(`[catalog] "${c.name}": ${e.message}`);
  } finally {
    refreshing.delete(c.id);
    c.lastFetch = new Date().toISOString();
    if (db().catalogs.includes(c)) save();
  }
  return sourceOut(c);
}

// ---------------------------------------------------------------- local catalog apps
function localSource(sourceId) {
  const c = findSource(sourceId);
  if (c.type !== 'local') throw bad('Apps can only be added to your own (local) catalogs. Remote catalogs come from their URL.');
  c.apps = c.apps || [];
  return c;
}

function addApp(sourceId, body) {
  const c = localSource(sourceId);
  const a = cleanApp(body || {});
  let appId = a.id;
  for (let n = 2; c.apps.some((x) => x.id === appId); n++) appId = `${a.id}-${n}`;
  a.id = appId;
  c.apps.push(a);
  save();
  return a;
}

function updateApp(sourceId, appId, body) {
  const c = localSource(sourceId);
  const i = c.apps.findIndex((x) => x.id === appId);
  if (i < 0) throw bad('App not found', 404);
  const a = cleanApp({ ...c.apps[i], ...body });
  a.id = appId;
  c.apps[i] = a;
  save();
  return a;
}

function removeApp(sourceId, appId) {
  const c = localSource(sourceId);
  c.apps = c.apps.filter((x) => x.id !== appId);
  save();
  return { ok: true };
}

// Bulk import into a local catalog (paste a catalog JSON).
function importApps(sourceId, text) {
  const c = localSource(sourceId);
  const parsed = parseCatalog(text);
  for (const a of parsed.apps) {
    let appId = a.id;
    for (let n = 2; c.apps.some((x) => x.id === appId); n++) appId = `${a.id}-${n}`;
    a.id = appId;
    c.apps.push(a);
  }
  save();
  return { added: parsed.apps.length, skipped: parsed.skipped };
}

function exportSource(sourceId) {
  const c = findSource(sourceId);
  return {
    name: c.name,
    description: c.type === 'official' ? loadOfficial().description : (c.description || ''),
    apps: appsOf(c).map(({ id: appId, ...rest }) => {
      const o = { id: appId };
      for (const [k, v] of Object.entries(rest)) if (v !== '' && v !== false && !(Array.isArray(v) && !v.length)) o[k] = v;
      return o;
    }),
  };
}

// ---------------------------------------------------------------- background refresh
function refreshStale() {
  const now = Date.now();
  for (const c of sources()) {
    if (c.type !== 'remote' || c.enabled === false) continue;
    if (!c.lastFetch || now - Date.parse(c.lastFetch) > REFRESH_MS) refresh(c.id).catch(() => {});
  }
}

function start(isWorker) {
  sources();
  loadOfficial();
  if (timer) return;
  timer = setInterval(() => { if (!isWorker()) refreshStale(); }, 15 * 60 * 1000);
  timer.unref();
  setTimeout(() => { if (!isWorker()) refreshStale(); }, 10000).unref();
}

module.exports = {
  list, create, update, remove, refresh, addApp, updateApp, removeApp, importApps, exportSource,
  start, parseCatalog, cleanApp,
};
