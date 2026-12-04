// The shared hosting port: works out which site a request is for, then serves it
// from this node or forwards it to a cluster node that runs the site.
//
// Lookup order: custom domain -> Cloudflare tunnel hostname -> <slug>.<baseDomain>
//               -> /<slug>/ path -> fallback for absolute links made by a /<slug>/ site
const config = require('./config');
const agent = require('./agent');
const cluster = require('./cluster');

function cookieVal(req, name) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

function resolve(req, t) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  const bySlug = (slug) => t.sites.find((x) => x.slug === slug) || null;
  for (const s of t.sites) if (s.domains.includes(host)) return { site: s };
  const tid = t.tunnelHosts[host];
  if (tid) {
    const s = t.sites.find((x) => x.id === tid);
    if (s) return { site: s };
  }
  const base = t.baseDomain;
  if (base && host.endsWith('.' + base)) {
    const s = bySlug(host.slice(0, -(base.length + 1)));
    if (s) return { site: s };
  }
  const url = req.url || '/';
  const m = url.match(/^\/([a-z0-9-]+)(\/.*|\?.*)?$/);
  if (m) {
    const s = bySlug(m[1]);
    if (s) return { site: s, prefix: '/' + m[1], rest: m[2] || '' };
  }
  // A page under /<slug>/ asked for an absolute path like /login or /assets/app.js.
  // Work out which site it belongs to (from the Referer, else the last site visited)
  // and redirect into that site's /<slug>/ path.
  let site = null;
  try {
    const ref = new URL(req.headers.referer);
    if (ref.host === req.headers.host) {
      const rm = ref.pathname.match(/^\/([a-z0-9-]+)(\/|$)/);
      if (rm) site = bySlug(rm[1]);
    }
  } catch (_) { /* no/invalid referer */ }
  if (!site && url !== '/') {
    const c = cookieVal(req, 'hive_site') || cookieVal(req, 'pm_site');
    if (c) site = bySlug(c);
  }
  if (site) return { site, redirect: '/' + site.slug + url };
  return null;
}

// Is this request the admin panel's preview iframe? Then allow framing even if
// the app sends X-Frame-Options / CSP frame-ancestors (only for that request).
function isPreview(req) {
  if (req.headers['sec-fetch-dest'] !== 'iframe') return false;
  const ref = req.headers.referer;
  if (!ref) return false;
  try {
    const u = new URL(ref);
    const pub = cluster.routing().publicUrl;
    if (pub && new URL(pub).origin === u.origin) return true;
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    return u.hostname === host && u.port === String(config.ADMIN_PORT);
  } catch (_) { return false; }
}
agent.isPreview = isPreview;

// opts.localOnly: the request was forwarded by another node, never forward again.
// opts.preview: preview flag decided by the node that received it first.
function handle(req, res, opts = {}) {
  const t = cluster.routing();
  const r = resolve(req, t);
  if (!r) return agent.notFound(res, 'No site is configured for this address.');
  if (r.redirect) {
    // 307 keeps the method and body, so form posts and fetch() calls still work
    res.writeHead(307, { Location: r.redirect, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (r.prefix && (!r.rest || r.rest.startsWith('?'))) {
    res.writeHead(301, { Location: r.prefix + '/' + (r.rest || '') });
    return res.end();
  }
  const preview = opts.preview !== undefined ? opts.preview : isPreview(req);
  if (!agent.has(r.site.id)) {
    if (opts.localOnly) return agent.notFound(res, 'This site is not running on this node (it may be moving to another node).', 503);
    const node = cluster.pickNode(r.site);
    if (!node) return agent.notFound(res, 'This site is not running on any online node right now.', 503);
    return cluster.forward(req, res, node, preview);
  }
  req._hivePreview = preview;
  if (r.prefix) {
    req.originalUrl = req.url; // so static directory redirects keep the prefix
    req.url = r.rest;
    req._hivePrefix = r.prefix;
    req.headers['x-forwarded-prefix'] = r.prefix;
    res._hiveCookie = `hive_site=${r.site.slug}; Path=/; SameSite=Lax; HttpOnly`;
  }
  agent.serve(r.site.id, req, res);
}

function upgrade(req, socket, head, opts = {}) {
  const r = resolve(req, cluster.routing());
  if (!r || r.redirect || r.site.enabled === false) return socket.destroy();
  if (!agent.has(r.site.id)) {
    if (opts.localOnly) return socket.destroy();
    const node = cluster.pickNode(r.site);
    if (!node) return socket.destroy();
    return cluster.forwardWs(req, socket, head, node);
  }
  if (r.prefix) req.url = r.rest || '/';
  agent.serveUpgrade(r.site.id, req, socket, head);
}

module.exports = { handle, upgrade, isPreview };
