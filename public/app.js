/* Poskill Hive web UI - plain JS, no build step. */
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const app = $('#app');

  const state = { user: null, permissions: {}, system: null, page: 'sites', timer: null, term: null, filesPath: '/', filesNode: '', termNode: '' };
  const LOGO = '<div class="brand-logo"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 2 21 7v10l-9 5-9-5V7z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><path d="M12 8.5 15 10.2v3.6L12 15.5 9 13.8v-3.6z" fill="currentColor"/></svg></div>';

  // ------------------------------------------------------------------ helpers
  async function api(method, url, body, opts = {}) {
    const init = { method, headers: { 'x-hive': '1' }, credentials: 'same-origin' };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(url, init);
    if (res.status === 401 && !opts.allow401) { state.user = null; renderLogin(); throw new Error('Session expired'); }
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
  }

  function can(p) { return state.user && (state.user.isAdmin || state.user.permissions.includes(p)); }

  function modal(html, { wide = false, onMount } = {}) {
    const root = $('#modal-root');
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal ${wide ? 'wide' : ''}">${html}</div>`;
    root.appendChild(bg);
    const close = () => bg.remove();
    bg.addEventListener('mousedown', (e) => { if (e.target === bg) close(); });
    $$('[data-close]', bg).forEach((b) => b.addEventListener('click', close));
    const m = $('.modal', bg);
    if (onMount) onMount(m, close);
    const first = $('input, textarea, select', m);
    if (first) first.focus();
    return { el: m, close };
  }

  function confirmBox(text, okLabel = 'Delete') {
    return new Promise((resolve) => {
      modal(`<h2>Are you sure?</h2><p>${esc(text)}</p>
        <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn danger solid" id="ok">${esc(okLabel)}</button></div>`, {
        onMount: (m, close) => {
          $('#ok', m).onclick = () => { close(); resolve(true); };
          $$('[data-close]', m).forEach((b) => b.addEventListener('click', () => resolve(false)));
        },
      });
    });
  }

  function fmtTime(ts) { return ts ? new Date(ts).toLocaleString() : '—'; }
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
  }
  function formData(form) {
    const o = {};
    for (const el of form.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox') {
        if (el.dataset.group) { (o[el.dataset.group] = o[el.dataset.group] || []); if (el.checked) o[el.dataset.group].push(el.value); }
        else o[el.name] = el.checked;
      } else o[el.name] = el.value;
    }
    return o;
  }

  // ------------------------------------------------------------------ login
  async function renderLogin() {
    clearInterval(state.timer);
    const params = new URLSearchParams(location.search);
    const err = params.get('error');
    if (err) history.replaceState(null, '', '/');
    let pub = { sso: { enabled: false } };
    try { pub = await api('GET', '/api/public', undefined, { allow401: true }); } catch (_) {}
    app.innerHTML = `
      <div class="login-wrap"><div class="card login">
        <div class="brand">${LOGO}Poskill Hive</div>
        <p class="muted" style="text-align:center;margin-top:0">Sign in to manage your sites${pub.role === 'worker' ? '<br><b>This node is a cluster worker.</b> Sites are managed on the primary.' : ''}</p>
        ${err ? `<div class="alert error">${esc(err)}</div>` : ''}
        <div id="login-err"></div>
        <form id="login-form">
          <label class="field"><span>Username</span><input type="text" name="username" autocomplete="username" required autofocus></label>
          <label class="field"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
          <button class="btn primary block" type="submit">Sign in</button>
        </form>
        ${pub.sso.enabled ? `<div class="divider">or</div><a class="btn block" href="/auth/sso/login">${esc(pub.sso.label)}</a>` : ''}
      </div></div>`;
    $('#login-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('POST', '/api/login', formData(e.target), { allow401: true });
        boot();
      } catch (ex) {
        $('#login-err').innerHTML = `<div class="alert error">${esc(ex.message)}</div>`;
      }
    };
  }

  // ------------------------------------------------------------------ shell
  const PAGES = [
    { id: 'sites', label: 'Sites', icon: '🌐', perm: 'sites.view' },
    { id: 'catalog', label: 'App Catalog', icon: '🧺', perm: 'sites.view' },
    { id: 'files', label: 'Files', icon: '📁', perm: 'files.read' },
    { id: 'terminal', label: 'Terminal', icon: '⌨️', perm: 'terminal' },
    { id: 'tunnels', label: 'Tunnels', icon: '☁️', perm: 'tunnels.manage' },
    { id: 'cluster', label: 'Cluster', icon: '⬡', perm: 'cluster.manage' },
    { id: 'credentials', label: 'Git Credentials', icon: '🔑', perm: 'credentials.manage' },
    { id: 'users', label: 'Users', icon: '👥', perm: 'users.manage' },
    { id: 'settings', label: 'Settings', icon: '⚙️', perm: 'settings.manage' },
    { id: 'account', label: 'My Account', icon: '👤', perm: null },
  ];

  async function boot() {
    try {
      const me = await api('GET', '/api/me', undefined, { allow401: true });
      state.user = me.user;
      state.permissions = me.permissions;
      state.system = await api('GET', '/api/system');
    } catch (_) {
      return renderLogin();
    }
    renderShell();
    const fromHash = location.hash.slice(1);
    const allowed = visiblePages();
    const home = isWorker() && allowed.some((p) => p.id === 'cluster') ? 'cluster' : allowed[0].id;
    go(allowed.some((p) => p.id === fromHash) ? fromHash : home);
    if (state.user.mustChangePassword && !sessionStorage.getItem('hive-skip-pw')) passwordPrompt();
  }

  // Cluster helpers
  const WORKER_HIDDEN = ['sites', 'catalog', 'tunnels', 'credentials'];
  function isWorker() { return state.system.cluster.role === 'worker'; }
  function nodes() { return state.system.cluster.nodes || []; }
  function multiNode() { return nodes().length > 1; }
  function nodeName(id) { const n = nodes().find((x) => x.id === id); return n ? n.name : id; }
  function visiblePages() {
    return PAGES.filter((p) => (!p.perm || can(p.perm)) && !(isWorker() && WORKER_HIDDEN.includes(p.id)));
  }
  // <select> of cluster nodes (only shown when there is more than one)
  function nodePicker(id, selected) {
    if (!multiNode()) return '';
    return `<select id="${id}" class="node-pick" title="Cluster node">${nodes().map((n) =>
      `<option value="${esc(n.id)}" ${n.id === selected ? 'selected' : ''} ${n.online ? '' : 'disabled'}>⬡ ${esc(n.name)}${n.self ? ' (this node)' : ''}${n.online ? '' : ' (offline)'}</option>`).join('')}</select>`;
  }
  function nodeQ(id) { return id && multiNode() ? '&node=' + encodeURIComponent(id) : ''; }

  function renderShell() {
    const u = state.user;
    app.innerHTML = `
      <div class="layout">
        <aside class="sidebar">
          <div class="brand">${LOGO}Hive</div>
          ${state.system.cluster.role !== 'standalone' ? `<div class="node-chip" title="Cluster role of this node">⬡ ${esc(state.system.cluster.nodeName)} · ${esc(state.system.cluster.role)}</div>` : ''}
          <nav class="nav">${visiblePages().map((p) =>
            `<a href="#${p.id}" data-page="${p.id}"><span>${p.icon}</span><span>${p.label}</span></a>`).join('')}</nav>
          <div class="spacer"></div>
          <div class="userbox">
            <strong>${esc(u.displayName || u.username)}</strong>
            ${u.isAdmin ? 'Administrator' : (u.source === 'sso' ? 'SSO user' : 'User')}
            <div style="margin-top:8px"><button class="btn sm" id="logout">Sign out</button></div>
            <div class="small" style="margin-top:10px" title="Poskill Hive version and image build">v${esc(state.system.version)} · build ${esc(state.system.build)}</div>
          </div>
        </aside>
        <main class="main" id="page"></main>
      </div>`;
    $$('.nav a').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); go(a.dataset.page); }));
    $('#logout').onclick = async () => { await api('POST', '/api/logout'); state.user = null; renderLogin(); };
  }

  function go(page) {
    clearInterval(state.timer);
    if (state.term) { state.term.dispose(); state.term = null; }
    state.page = page;
    history.replaceState(null, '', '#' + page);
    $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
    const el = $('#page');
    el.innerHTML = '';
    ({ sites: pageSites, catalog: pageCatalog, files: pageFiles, terminal: pageTerminal, tunnels: pageTunnels, cluster: pageCluster, credentials: pageCredentials, users: pageUsers, settings: pageSettings, account: pageAccount })[page](el);
  }

  function passwordPrompt() {
    modal(`<h2>Change the default password</h2>
      <div class="alert warn">You are using the default credentials. Change the password now to secure Hive.</div>
      <form id="pw">
        <label class="field"><span>Current password</span><input type="password" name="current" required autocomplete="current-password"></label>
        <label class="field"><span>New password</span><input type="password" name="password" required minlength="8" autocomplete="new-password"><small>At least 8 characters.</small></label>
        <label class="field"><span>Confirm new password</span><input type="password" name="confirm" required autocomplete="new-password"></label>
        <div class="modal-foot"><button type="button" class="btn" data-close id="later">Later</button><button class="btn primary">Change password</button></div>
      </form>`, {
      onMount: (m, close) => {
        $('#later', m).addEventListener('click', () => sessionStorage.setItem('hive-skip-pw', '1'));
        $('#pw', m).onsubmit = async (e) => {
          e.preventDefault();
          const f = formData(e.target);
          if (f.password !== f.confirm) return toast('Passwords do not match', 'error');
          try {
            await api('POST', '/api/account/password', f);
            state.user.mustChangePassword = false;
            toast('Password changed', 'ok');
            close();
          } catch (ex) { toast(ex.message, 'error'); }
        };
      },
    });
  }

  // ------------------------------------------------------------------ sites
  // Base address for /<slug>/ links: Settings > Sites URL, else this host on the
  // published hosting port (no port shown when it is 80/443).
  function sitesBase() {
    const sys = state.system;
    if (sys.sitesUrl) return sys.sitesUrl.replace(/\/+$/, '');
    const port = sys.hostingPublicPort;
    const proto = port === 443 ? 'https:' : 'http:';
    const showPort = !(port === 80 || port === 443);
    return `${proto}//${location.hostname}${showPort ? ':' + port : ''}`;
  }

  // Ordered best-first
  function siteUrls(s) {
    const urls = [];
    for (const t of s.tunnelHosts || []) urls.push({ label: `Cloudflare tunnel "${t.tunnel}"`, url: `https://${t.hostname}/` });
    for (const d of s.domains || []) urls.push({ label: 'Custom domain', url: `http://${d}/` });
    if (state.system.sitesBaseDomain) urls.push({ label: 'Subdomain', url: `http://${s.slug}.${state.system.sitesBaseDomain}/` });
    urls.push({ label: 'Slug', url: `${sitesBase()}/${s.slug}/` });
    if (s.port) urls.push({ label: 'Dedicated port', url: `${location.protocol}//${location.hostname}:${s.port}/` });
    return urls;
  }

  // Preview uses the slug URL (works without any DNS)
  function previewUrl(s) {
    return `${sitesBase()}/${s.slug}/`;
  }

  async function pageSites(el) {
    const sys = state.system;
    el.innerHTML = `
      <div class="page-head">
        <div><h1>Sites</h1><p>Git repositories deployed as websites. Each site lives at <code>${esc(sitesBase())}/&lt;slug&gt;/</code></p></div>
        ${can('sites.manage') ? '<button class="btn primary" id="add-site">+ Add site</button>' : ''}
      </div>
      ${sys.storage && !sys.storage.ok ? `<div class="alert error"><b>Storage problem:</b> the /data volume can't run programs, so sites with install/build commands or App sites will fail (npm "Permission denied", exit code 126).<br>
        ${esc(sys.storage.problem)}<br><br>${esc(sys.storage.fix)}</div>` : ''}
      <div id="site-list" class="sites"><div class="muted">Loading…</div></div>`;
    if ($('#add-site')) $('#add-site').onclick = () => siteForm();
    const load = async () => {
      if (state.page !== 'sites') return;
      try { renderSiteList(await api('GET', '/api/sites')); } catch (e) { /* ignore poll errors */ }
    };
    await load();
    state.timer = setInterval(load, 4000);
  }

  function siteInfoHtml(s) {
    const status = s.deploying ? 'deploying' : (s.status || 'pending');
    const urls = siteUrls(s);
    const short = (u) => u.replace(/^https?:\/\//, '').replace(/\/$/, '');
    return `
        <div class="site-head">
          <h3>${esc(s.name)}</h3>
          <span class="badge ${esc(status)}">${esc(status)}</span>
          <span class="tag">${s.mode === 'node' ? 'App' : 'Static'}</span>
          ${s.autoPullMinutes ? `<span class="tag">auto-pull ${s.autoPullMinutes}m</span>` : ''}
        </div>
        <div class="site-meta">
          <div><span class="k">Address</span><a href="${esc(urls[0].url)}" target="_blank" rel="noopener" class="site-main-url">${esc(short(urls[0].url))}</a></div>
          ${urls.length > 1 ? `<div><span class="k">Also at</span>${urls.slice(1).map((u) => `<a class="tag" href="${esc(u.url)}" target="_blank" rel="noopener" title="${esc(u.label)}">${esc(short(u.url))}</a>`).join('')}</div>` : ''}
          <div><span class="k">Repo</span><span class="mono">${esc(s.repoUrl)}</span>${s.branch ? ` <span class="tag">${esc(s.branch)}</span>` : ''}</div>
          <div><span class="k">Commit</span>${esc(s.lastCommit || '—')} <span class="muted small">· ${fmtTime(s.lastDeploy)}</span></div>
          ${multiNode() ? `<div><span class="k">Nodes</span>${(s.instances || []).map((i) =>
            `<span class="tag node-tag" title="${esc(i.lastCommit || '')}"><span class="dot ${esc(i.status)}"></span>${esc(i.node)} · ${esc(i.status)}</span>`).join('') || '<span class="muted">not placed yet</span>'}
            <span class="muted small">${s.placement && s.placement.mode === 'pinned' ? 'pinned' : `auto · ${(s.placement && s.placement.replicas) || 1} cop${((s.placement && s.placement.replicas) || 1) > 1 ? 'ies' : 'y'}`}</span></div>` : ''}
          ${s.lastError ? `<div class="err small" style="white-space:pre-line">${esc(s.lastError)}</div>` : ''}
        </div>
        <div class="row site-actions">
          <button class="btn sm" data-act="preview">👁 Preview</button>
          ${can('tunnels.manage') ? '<button class="btn sm" data-act="publish">☁ Publish</button>' : ''}
          ${can('sites.deploy') ? `<button class="btn sm" data-act="deploy">⟳ Pull &amp; deploy</button>
            ${s.enabled === false ? '<button class="btn sm" data-act="start">▶ Start</button>' : '<button class="btn sm" data-act="stop">■ Stop</button>'}` : ''}
          <button class="btn sm" data-act="log">Logs</button>
          ${can('files.read') ? '<button class="btn sm" data-act="files">Files</button>' : ''}
          ${can('sites.manage') ? '<button class="btn sm" data-act="webhook">Webhook</button><button class="btn sm" data-act="edit">Edit</button><button class="btn sm danger" data-act="delete">Delete</button>' : ''}
        </div>`;
  }

  // Preview thumbnail: the real page, scaled down. Only reloaded when the site is
  // (re)deployed, started or stopped, never on the 4-second status refresh.
  function previewKey(s) { return [previewUrl(s), s.lastDeploy, s.enabled, s.status === 'live'].join('|'); }
  function thumbHtml(s) {
    if (s.enabled === false) return '<div class="thumb-empty">Stopped</div>';
    if (!s.lastDeploy) return '<div class="thumb-empty">Not deployed yet</div>';
    return `<iframe src="${esc(previewUrl(s))}" loading="lazy" tabindex="-1" referrerpolicy="origin"
      sandbox="allow-scripts allow-same-origin allow-forms" title="Preview of ${esc(s.name)}"></iframe>`;
  }

  function renderSiteList(list) {
    const box = $('#site-list');
    if (!box) return;
    box._sites = list;
    if (!list.length) {
      box.innerHTML = `<div class="card empty">No sites yet.${can('sites.manage') ? ' Click <b>+ Add site</b> to deploy a repository.' : ''}</div>`;
      return;
    }
    if (!box.querySelector('.site')) box.innerHTML = '';
    const seen = new Set();
    list.forEach((s, i) => {
      seen.add(s.id);
      let card = box.querySelector(`.site[data-id="${CSS.escape(s.id)}"]`);
      if (!card) {
        card = document.createElement('div');
        card.className = 'card site';
        card.dataset.id = s.id;
        card.innerHTML = '<div class="site-thumb" title="Open preview"></div><div class="site-info"></div>';
        $('.site-thumb', card).onclick = () => siteAction('preview', box._sites.find((x) => x.id === s.id));
      }
      if (box.children[i] !== card) box.insertBefore(card, box.children[i] || null);
      const key = previewKey(s);
      if (card.dataset.pkey !== key) {
        card.dataset.pkey = key;
        $('.site-thumb', card).innerHTML = thumbHtml(s);
      }
      $('.site-info', card).innerHTML = siteInfoHtml(s);
      $$('[data-act]', card).forEach((b) => {
        b.onclick = () => siteAction(b.dataset.act, box._sites.find((x) => x.id === s.id));
      });
    });
    $$('.site', box).forEach((c) => { if (!seen.has(c.dataset.id)) box.removeChild(c); });
  }

  function showPreview(s) {
    const first = previewUrl(s);
    const urls = [{ url: first }, ...siteUrls(s).filter((u) => u.url !== first)];
    const sizes = { Desktop: '100%', Tablet: '820px', Phone: '390px' };
    modal(`<div class="row preview-bar">
        <h2 class="grow" style="margin:0">${esc(s.name)}</h2>
        <select id="pv-url" style="width:auto;max-width:340px">${urls.map((u) => `<option value="${esc(u.url)}">${esc(u.url.replace(/^https?:\/\//, ''))}</option>`).join('')}</select>
        <div class="seg">${Object.keys(sizes).map((k, i) => `<button class="btn sm ${i ? '' : 'on'}" data-size="${sizes[k]}">${k}</button>`).join('')}</div>
        <button class="btn sm" id="pv-reload" title="Reload">⟳</button>
        <a class="btn sm" id="pv-open" target="_blank" rel="noopener">Open ↗</a>
        <button class="btn sm" data-close>Close</button>
      </div>
      <div class="preview-stage"><iframe id="pv-frame" referrerpolicy="origin" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"></iframe></div>
      <p class="muted small" style="margin:8px 0 0">If the preview stays blank, the site may block embedding, or it is HTTP inside an HTTPS panel. Use <b>Open ↗</b>.</p>`, {
      wide: true,
      onMount: (m) => {
        m.classList.add('preview-modal');
        const frame = $('#pv-frame', m);
        const setUrl = () => { frame.src = $('#pv-url', m).value; $('#pv-open', m).href = $('#pv-url', m).value; };
        $('#pv-url', m).onchange = setUrl;
        $('#pv-reload', m).onclick = () => { frame.src = frame.src; };
        $$('[data-size]', m).forEach((b) => { b.onclick = () => {
          $$('[data-size]', m).forEach((x) => x.classList.toggle('on', x === b));
          frame.style.width = b.dataset.size;
        }; });
        setUrl();
      },
    });
  }

  async function siteAction(act, s) {
    try {
      if (act === 'deploy') { await api('POST', `/api/sites/${s.id}/deploy`); toast('Deploy started'); }
      if (act === 'start') { await api('POST', `/api/sites/${s.id}/start`); toast('Site started', 'ok'); }
      if (act === 'stop') { await api('POST', `/api/sites/${s.id}/stop`); toast('Site stopped'); }
      if (act === 'edit') siteForm(s);
      if (act === 'log') showLog(s);
      if (act === 'preview') { showPreview(s); return; }
      if (act === 'publish') { publishSite(s); return; }
      if (act === 'files') {
        state.filesPath = '/' + s.slug;
        const here = (s.assigned || []).find((n) => n === state.system.cluster.nodeId);
        state.filesNode = here || (s.assigned || [])[0] || '';
        go('files');
        return;
      }
      if (act === 'webhook') showWebhook(s);
      if (act === 'delete') {
        if (!(await confirmBox(`Delete "${s.name}" and its cloned files? This cannot be undone.`))) return;
        await api('DELETE', `/api/sites/${s.id}`);
        toast('Site deleted');
      }
      if (state.page === 'sites') renderSiteList(await api('GET', '/api/sites'));
    } catch (e) { toast(e.message, 'error'); }
  }

  function showLog(s) {
    const inst = s.instances || [];
    const m = modal(`<div class="row"><h2 class="grow" style="margin:0">Logs — ${esc(s.name)}</h2>
      ${inst.length > 1 ? `<select id="log-node" style="width:auto">${inst.map((i) => `<option value="${esc(i.nodeId)}">⬡ ${esc(i.node)} (${esc(i.status)})</option>`).join('')}</select>` : ''}
      <label class="check small"><input type="checkbox" id="follow" checked> Follow</label>
      <button class="btn sm" data-close>Close</button></div>
      <pre class="logbox mono" id="logbox" style="margin-top:12px">Loading…</pre>`, { wide: true });
    const load = async () => {
      if (!document.body.contains(m.el)) return clearInterval(t);
      try {
        const sel = $('#log-node', m.el);
        const txt = await api('GET', `/api/sites/${s.id}/log` + (sel ? '?node=' + encodeURIComponent(sel.value) : ''));
        const box = $('#logbox', m.el);
        box.textContent = txt || '(no log output yet)';
        if ($('#follow', m.el).checked) box.scrollTop = box.scrollHeight;
      } catch (_) {}
    };
    const t = setInterval(load, 2000);
    if ($('#log-node', m.el)) $('#log-node', m.el).onchange = () => { $('#logbox', m.el).textContent = 'Loading…'; load(); };
    load();
  }

  function showWebhook(s) {
    modal(`<h2>Deploy webhook — ${esc(s.name)}</h2>
      <p class="muted">Add this URL as a <b>push</b> webhook in GitHub, GitLab, Gitea/Forgejo, Bitbucket etc. Every push will pull &amp; redeploy the site. It must be reachable from the git host (use your reverse proxy / Public URL).</p>
      <input type="text" readonly value="${esc(s.webhookUrl)}" id="wh" class="mono">
      <div class="modal-foot"><button class="btn danger" id="rotate">Regenerate secret</button><button class="btn" id="copy">Copy</button><button class="btn primary" data-close>Done</button></div>`, {
      onMount: (m, close) => {
        $('#copy', m).onclick = () => { navigator.clipboard.writeText($('#wh', m).value).then(() => toast('Copied', 'ok')); };
        $('#rotate', m).onclick = async () => {
          const r = await api('POST', `/api/sites/${s.id}/webhook/rotate`);
          $('#wh', m).value = r.webhookUrl;
          toast('Webhook secret regenerated — update it in your git host', 'ok');
        };
      },
    });
  }

  // fromCatalog: the catalog app this new site is prefilled from
  async function siteForm(s, fromCatalog) {
    const editing = !!s && !fromCatalog;
    s = s || { mode: 'static', credentialId: 'auto', autoPullMinutes: 0, domains: [] };
    let creds = [];
    try { creds = await api('GET', '/api/credentials/options'); } catch (_) {}
    const sys = state.system;
    const range = sys.sitePortRange ? `${sys.sitePortRange[0]}-${sys.sitePortRange[1]}` : 'any';
    const used = sys.usedPorts.filter((p) => !editing || p.port !== s.port).map((p) => p.port);
    modal(`<h2>${editing ? 'Edit site' : fromCatalog ? `Deploy ${esc(fromCatalog.name)}` : 'Add site'}</h2>
      ${fromCatalog ? `<p class="muted" style="margin-top:0">Settings come from the catalog <b>${esc(fromCatalog.catalogName)}</b>. Change anything you like before deploying.</p>
        ${fromCatalog.notes ? `<div class="alert info">${esc(fromCatalog.notes)}</div>` : ''}` : ''}
      <form id="site-form">
        <div class="grid2">
          <label class="field"><span>Name</span><input type="text" name="name" value="${esc(s.name)}" required></label>
          <label class="field"><span>Slug</span><input type="text" name="slug" value="${esc(s.slug)}" placeholder="auto from name" pattern="[a-z0-9-]+">
            <small>The site's address: <b>${esc(sitesBase())}/<i>slug</i>/</b>. Must be unique.</small></label>
        </div>
        <label class="field"><span>Repository URL</span><input type="text" name="repoUrl" value="${esc(s.repoUrl)}" required placeholder="https://github.com/user/repo.git  or  git@gitlab.com:user/repo.git">
          <small>Any git host: GitHub, GitLab, Bitbucket, Gitea/Forgejo, Azure DevOps, self-hosted… HTTPS uses tokens, SSH uses the deploy key.</small></label>
        <div class="grid2">
          <label class="field"><span>Branch</span><input type="text" name="branch" value="${esc(s.branch)}" placeholder="default branch"></label>
          <label class="field"><span>Git credential</span><select name="credentialId">
            <option value="auto" ${s.credentialId === 'auto' ? 'selected' : ''}>Auto (match by host)</option>
            <option value="none" ${s.credentialId === 'none' ? 'selected' : ''}>None (public repo)</option>
            ${creds.map((c) => `<option value="${esc(c.id)}" ${s.credentialId === c.id ? 'selected' : ''}>${esc(c.name)} (${esc(c.host)})</option>`).join('')}
          </select></label>
        </div>
        <div class="grid2">
          <label class="field"><span>Type</span><select name="mode" id="mode">
            <option value="static" ${s.mode !== 'node' ? 'selected' : ''}>Static site (HTML / built files)</option>
            <option value="node" ${s.mode === 'node' ? 'selected' : ''}>App (runs a server process)</option>
          </select></label>
          <label class="field"><span>Publish / working directory</span><input type="text" name="subdir" value="${esc(s.subdir)}" placeholder="repo root, or e.g. dist, build, public">
            <small>Folder inside the repo to serve (static) or run in (app).</small></label>
        </div>
        <div class="grid2">
          <label class="field"><span>Install command</span><input type="text" name="installCommand" value="${esc(s.installCommand)}" placeholder="optional, e.g. npm ci"></label>
          <label class="field"><span>Build command</span><input type="text" name="buildCommand" value="${esc(s.buildCommand)}" placeholder="optional, e.g. npm run build"></label>
        </div>
        <label class="field" id="start-field"><span>Start command</span><input type="text" name="startCommand" value="${esc(s.startCommand)}" placeholder="e.g. node server.js  or  npm start">
          <small>Must listen on <code>$PORT</code> (assigned automatically, never shared with another site).</small></label>
        <label class="field"><span>Auto-pull every (minutes)</span><input type="number" name="autoPullMinutes" min="0" max="1440" value="${esc(s.autoPullMinutes || 0)}" style="max-width:160px">
          <small>0 = off. Redeploys only when there is a new commit.</small></label>
        <label class="field"><span>Environment variables</span><textarea name="env" rows="3" placeholder="KEY=value (one per line)">${esc(s.env)}</textarea>
          <small>Available to install/build/start commands.</small></label>
        <label class="check"><input type="checkbox" name="spa" ${s.spa ? 'checked' : ''}> <span>Single-page app — serve <code>index.html</code> for unknown paths (React/Vue router etc.)</span></label>
        ${multiNode() ? placementFields(s) : ''}
        <details class="adv" ${(s.domains || []).length || s.port ? 'open' : ''}><summary>Advanced: custom domains &amp; dedicated port</summary>
          <label class="field"><span>Custom domains</span><input type="text" name="domains" value="${esc((s.domains || []).join(', '))}" placeholder="www.example.com, example.com">
            <small>Hostnames you point at this server yourself (DNS / reverse proxy). For Cloudflare, use the <b>Tunnels</b> page instead. Each domain can only belong to one site.${sys.sitesBaseDomain ? ` Also served at <b>${esc(s.slug || 'slug')}.${esc(sys.sitesBaseDomain)}</b>.` : ''}</small></label>
          <label class="field"><span>Dedicated port</span><input type="number" name="port" value="${esc(s.port || '')}" placeholder="optional, range ${range}" style="max-width:220px">
            <small>Not needed normally. Only if something must reach this site on its own port. Range ${range}.${used.length ? ' In use: ' + used.join(', ') : ''}</small></label>
        </details>
        <div id="site-err"></div>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${editing ? 'Save &amp; redeploy' : 'Add &amp; deploy'}</button></div>
      </form>`, {
      onMount: (m, close) => {
        const toggle = () => { $('#start-field', m).style.display = $('#mode', m).value === 'node' ? '' : 'none'; };
        $('#mode', m).onchange = toggle;
        toggle();
        const pm = $('#pl-mode', m);
        if (pm) {
          const sync = () => { $('#pl-auto', m).style.display = pm.value === 'auto' ? '' : 'none'; $('#pl-pinned', m).style.display = pm.value === 'pinned' ? '' : 'none'; };
          pm.onchange = sync;
          sync();
        }
        $('#site-form', m).onsubmit = async (e) => {
          e.preventDefault();
          const btn = $('button.primary', m);
          btn.disabled = true;
          try {
            const body = formData(e.target);
            if (body.placementMode) {
              body.placement = { mode: body.placementMode, replicas: body.replicas, nodes: body.placementNodes || [] };
              delete body.placementMode; delete body.replicas; delete body.placementNodes;
            }
            if (editing) await api('PUT', `/api/sites/${s.id}`, body);
            else await api('POST', '/api/sites', body);
            state.system = await api('GET', '/api/system');
            toast(editing ? 'Saved — redeploying' : 'Site added — deploying', 'ok');
            close();
            if (fromCatalog) go('sites');
            else if (state.page === 'sites') renderSiteList(await api('GET', '/api/sites'));
          } catch (ex) {
            $('#site-err', m).innerHTML = `<div class="alert error" style="white-space:pre-wrap">${esc(ex.message)}</div>`;
          } finally { btn.disabled = false; }
        };
      },
    });
  }

  function placementFields(s) {
    const pl = s.placement || { mode: 'auto', replicas: 1, nodes: [] };
    return `<div class="card inset"><h3 style="margin-top:0">Where it runs</h3>
      <div class="grid2">
        <label class="field"><span>Placement</span><select name="placementMode" id="pl-mode">
          <option value="auto" ${pl.mode !== 'pinned' ? 'selected' : ''}>Automatic: Hive picks the least busy nodes</option>
          <option value="pinned" ${pl.mode === 'pinned' ? 'selected' : ''}>Pinned: only on the nodes I choose</option>
        </select></label>
        <label class="field" id="pl-auto"><span>Copies</span><input type="number" name="replicas" min="1" max="${nodes().length}" value="${esc(pl.replicas || 1)}" style="max-width:120px">
          <small>Run on this many nodes at once. Requests are spread across them, and if a node goes offline its copy moves to another node.</small></label>
      </div>
      <div id="pl-pinned" class="field"><span>Nodes</span>
        ${nodes().map((n) => `<label class="check"><input type="checkbox" name="pn_${esc(n.id)}" data-group="placementNodes" value="${esc(n.id)}" ${(pl.nodes || []).includes(n.id) ? 'checked' : ''}> <span>⬡ ${esc(n.name)}${n.self ? ' <span class="muted small">(this node)</span>' : ''}${n.online ? '' : ' <span class="badge error">offline</span>'}</span></label>`).join('')}
        <small>Pinned sites never move. Use this for apps that keep data on disk (uploads, SQLite…).</small></div>
    </div>`;
  }

  // ------------------------------------------------------------------ app catalog
  state.catalog = { q: '', cat: '', src: '' };
  const repoKey = (u) => String(u || '').trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '')
    .replace(/^git@([^:]+):/, 'https://$1/').replace(/^(ssh|git|http):\/\//, 'https://').replace(/^https:\/\/[^@/]*@/, 'https://');
  function appIcon(a, cls = 'cat-icon') {
    if (/^https:\/\//.test(a.icon || '')) return `<div class="${cls}"><img src="${esc(a.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>`;
    return `<div class="${cls}">${esc(a.icon || (a.name || '?').slice(0, 1).toUpperCase())}</div>`;
  }

  async function pageCatalog(el) {
    const manage = can('catalog.manage');
    el.innerHTML = `
      <div class="page-head">
        <div><h1>App Catalog</h1><p>Pick an app and deploy it in one click. Add your own catalogs and repos, each with a name you choose.</p></div>
        ${manage ? `<div class="row"><button class="btn" id="cat-sources">Manage catalogs</button><button class="btn primary" id="cat-add">+ Add app</button></div>` : ''}
      </div>
      <div class="card cat-filters">
        <div class="row">
          <input type="text" id="cat-q" class="grow" placeholder="Search apps, e.g. dashboard, game, wiki…" value="${esc(state.catalog.q)}" style="min-width:200px;flex:1">
          <select id="cat-src" style="width:auto;max-width:260px"></select>
        </div>
        <div class="cat-chips" id="cat-chips"></div>
      </div>
      <div id="cat-grid" class="cat-grid"><div class="muted">Loading…</div></div>`;
    let data = { sources: [], apps: [] };
    let installed = new Set();
    const load = async () => {
      try {
        const [c, sites] = await Promise.all([api('GET', '/api/catalog'), api('GET', '/api/sites').catch(() => [])]);
        data = c;
        installed = new Set(sites.map((s) => repoKey(s.repoUrl) + '#' + (s.subdir || '')));
        state.catalog.sites = sites;
        draw();
      } catch (ex) { $('#cat-grid').innerHTML = `<div class="alert error">${esc(ex.message)}</div>`; }
    };
    const filtered = (ignoreCat) => {
      const q = state.catalog.q.trim().toLowerCase();
      return data.apps.filter((a) => (!state.catalog.src || a.catalogId === state.catalog.src) &&
        (ignoreCat || !state.catalog.cat || a.category === state.catalog.cat) &&
        (!q || [a.name, a.description, a.category, a.repoUrl, a.catalogName, ...(a.tags || [])].join(' ').toLowerCase().includes(q)));
    };
    function draw() {
      const enabled = data.sources.filter((s) => s.enabled);
      if (state.catalog.src && !enabled.some((s) => s.id === state.catalog.src)) state.catalog.src = '';
      $('#cat-src').innerHTML = `<option value="">All catalogs (${data.apps.length})</option>` +
        enabled.map((s) => `<option value="${esc(s.id)}" ${s.id === state.catalog.src ? 'selected' : ''}>${esc(s.name)} (${s.appCount})</option>`).join('');
      const pool = filtered(true);
      const cats = {};
      for (const a of pool) cats[a.category] = (cats[a.category] || 0) + 1;
      if (state.catalog.cat && !cats[state.catalog.cat]) state.catalog.cat = '';
      $('#cat-chips').innerHTML = [['', 'All', pool.length], ...Object.keys(cats).sort().map((k) => [k, k, cats[k]])]
        .map(([v, l, n]) => `<button class="chip ${v === state.catalog.cat ? 'on' : ''}" data-cat="${esc(v)}">${esc(l)} <span>${n}</span></button>`).join('');
      $$('#cat-chips .chip').forEach((b) => b.onclick = () => { state.catalog.cat = b.dataset.cat; draw(); });
      const list = filtered(false);
      const errs = data.sources.filter((s) => s.enabled && s.lastError);
      $('#cat-grid').innerHTML = (errs.length ? `<div class="alert warn cat-wide">${errs.map((s) => `Catalog <b>${esc(s.name)}</b> could not be refreshed: ${esc(s.lastError)}`).join('<br>')}</div>` : '') +
        (list.length ? list.map((a, i) => {
          const own = manage && data.sources.find((s) => s.id === a.catalogId && s.type === 'local');
          const inst = installed.has(repoKey(a.repoUrl) + '#' + (a.subdir || ''));
          return `<div class="card cat-card">
            <div class="cat-top">${appIcon(a)}<div class="grow" style="min-width:0">
              <h3>${esc(a.name)}</h3>
              <div class="small muted">${esc(a.category)} · ${esc(a.catalogName)}</div></div></div>
            <p class="cat-desc">${esc(a.description || a.repoUrl)}</p>
            <div class="row small">
              <span class="badge">${a.mode === 'node' ? 'App' : a.buildCommand ? 'Static · build' : 'Static'}</span>
              ${inst ? '<span class="badge live">Installed</span>' : ''}
            </div>
            <div class="row cat-actions">
              ${can('sites.manage') ? `<button class="btn primary sm" data-deploy="${i}">Deploy</button>` : ''}
              <button class="btn sm" data-info="${i}">Details</button>
              ${a.homepage ? `<a class="btn sm" href="${esc(a.homepage)}" target="_blank" rel="noopener noreferrer">Source ↗</a>` : ''}
              ${own ? `<span class="grow"></span><button class="btn sm" data-edit="${i}" title="Edit">✎</button><button class="btn sm danger" data-del="${i}" title="Remove from catalog">✕</button>` : ''}
            </div></div>`;
        }).join('') : `<div class="empty cat-wide">No apps match.${manage ? ' Use <b>+ Add app</b> to add your own repo.' : ''}</div>`);
      $$('[data-deploy]').forEach((b) => b.onclick = () => deployFromCatalog(list[b.dataset.deploy]));
      $$('[data-info]').forEach((b) => b.onclick = () => appDetails(list[b.dataset.info]));
      $$('[data-edit]').forEach((b) => b.onclick = () => catalogAppForm(data, list[b.dataset.edit], load));
      $$('[data-del]').forEach((b) => b.onclick = async () => {
        const a = list[b.dataset.del];
        if (!await confirmBox(`Remove "${a.name}" from the catalog "${a.catalogName}"? Sites already deployed from it are not touched.`, 'Remove')) return;
        try { await api('DELETE', `/api/catalog/sources/${a.catalogId}/apps/${encodeURIComponent(a.id)}`); toast('Removed', 'ok'); load(); } catch (ex) { toast(ex.message, 'error'); }
      });
    }
    $('#cat-q').oninput = (e) => { state.catalog.q = e.target.value; draw(); };
    $('#cat-src').onchange = (e) => { state.catalog.src = e.target.value; draw(); };
    if (manage) {
      $('#cat-add').onclick = () => catalogAppForm(data, null, load);
      $('#cat-sources').onclick = () => catalogSources(load);
    }
    await load();
    // pick up background refreshes of remote catalogs
    state.timer = setInterval(() => { if (data.sources.some((s) => s.refreshing)) load(); }, 4000);
  }

  function appDetails(a) {
    const rows = [['Repository', a.repoUrl], ['Branch', a.branch || 'default'], ['Type', a.mode === 'node' ? 'App (server process)' : 'Static site'],
      ['Publish directory', a.subdir || 'repo root'], ['Install', a.installCommand], ['Build', a.buildCommand], ['Start', a.startCommand],
      ['Environment', a.env], ['Single-page app', a.spa ? 'yes' : ''], ['Catalog', a.catalogName]].filter(([, v]) => v);
    modal(`<div class="cat-top" style="margin-bottom:12px">${appIcon(a)}<div><h2 style="margin:0">${esc(a.name)}</h2><div class="small muted">${esc(a.category)}</div></div></div>
      ${a.description ? `<p>${esc(a.description)}</p>` : ''}
      ${a.notes ? `<div class="alert info">${esc(a.notes)}</div>` : ''}
      <table><tbody>${rows.map(([k, v]) => `<tr><th style="width:150px">${esc(k)}</th><td><code style="white-space:pre-wrap;word-break:break-all">${esc(v)}</code></td></tr>`).join('')}</tbody></table>
      <div class="modal-foot">${a.homepage ? `<a class="btn" href="${esc(a.homepage)}" target="_blank" rel="noopener noreferrer">Source ↗</a>` : ''}<button class="btn" data-close>Close</button>
      ${can('sites.manage') ? '<button class="btn primary" id="dep">Deploy</button>' : ''}</div>`, {
      onMount: (m, close) => { if ($('#dep', m)) $('#dep', m).onclick = () => { close(); deployFromCatalog(a); }; },
    });
  }

  function deployFromCatalog(a) {
    const taken = new Set((state.catalog.sites || []).map((s) => s.slug));
    const base = (a.id || 'app').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34) || 'app';
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
    siteForm({
      name: a.name, slug, repoUrl: a.repoUrl, branch: a.branch, subdir: a.subdir, mode: a.mode,
      installCommand: a.installCommand, buildCommand: a.buildCommand, startCommand: a.startCommand,
      env: a.env, spa: a.spa, credentialId: 'auto', autoPullMinutes: 0, domains: [],
    }, a);
  }

  // Add or edit an app in one of your own (local) catalogs
  function catalogAppForm(data, a, reload) {
    const editing = !!a;
    const locals = data.sources.filter((s) => s.type === 'local');
    a = a || { mode: 'static', category: '' };
    const cats = [...new Set(data.apps.map((x) => x.category))].sort();
    modal(`<h2>${editing ? 'Edit app' : 'Add an app to a catalog'}</h2>
      <form id="cat-app-form">
        ${editing ? `<input type="hidden" name="catalogId" value="${esc(a.catalogId)}">` : `
        <label class="field"><span>Catalog</span><select name="catalogId" id="cat-target">
          ${locals.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}
          <option value="__new">+ New catalog…</option></select></label>
        <label class="field" id="cat-newname"><span>New catalog name</span><input type="text" name="newCatalog" value="${locals.length ? '' : 'My apps'}" placeholder="e.g. My apps, Team projects">
          <small>Your own catalogs hold any repos you add here. Give it any name.</small></label>`}
        <div class="grid2">
          <label class="field"><span>App name</span><input type="text" name="name" value="${esc(a.name)}" required placeholder="e.g. Company website"></label>
          <label class="field"><span>Icon</span><input type="text" name="icon" value="${esc(a.icon)}" placeholder="an emoji, or https://…/icon.png"></label>
        </div>
        <label class="field"><span>Repository URL</span><input type="text" name="repoUrl" value="${esc(a.repoUrl)}" required placeholder="https://github.com/user/repo.git"></label>
        <div class="grid2">
          <label class="field"><span>Category</span><input type="text" name="category" value="${esc(a.category)}" list="cat-cats" placeholder="e.g. Tools"><datalist id="cat-cats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></label>
          <label class="field"><span>Branch</span><input type="text" name="branch" value="${esc(a.branch)}" placeholder="default branch"></label>
        </div>
        <label class="field"><span>Description</span><input type="text" name="description" value="${esc(a.description)}" maxlength="400"></label>
        <div class="grid2">
          <label class="field"><span>Type</span><select name="mode" id="cat-mode">
            <option value="static" ${a.mode !== 'node' ? 'selected' : ''}>Static site</option>
            <option value="node" ${a.mode === 'node' ? 'selected' : ''}>App (runs a server process)</option></select></label>
          <label class="field"><span>Publish / working directory</span><input type="text" name="subdir" value="${esc(a.subdir)}" placeholder="repo root, or dist, build…"></label>
        </div>
        <div class="grid2">
          <label class="field"><span>Install command</span><input type="text" name="installCommand" value="${esc(a.installCommand)}" placeholder="optional"></label>
          <label class="field"><span>Build command</span><input type="text" name="buildCommand" value="${esc(a.buildCommand)}" placeholder="optional"></label>
        </div>
        <label class="field" id="cat-start"><span>Start command</span><input type="text" name="startCommand" value="${esc(a.startCommand)}" placeholder="node server.js — must listen on $PORT"></label>
        <details class="adv"><summary>More: environment, notes, homepage</summary>
          <label class="field"><span>Environment variables</span><textarea name="env" rows="3" placeholder="KEY=value (one per line)">${esc(a.env)}</textarea></label>
          <label class="field"><span>Homepage / source link</span><input type="text" name="homepage" value="${esc(a.homepage)}" placeholder="https://…"></label>
          <label class="field"><span>Notes shown before deploying</span><input type="text" name="notes" value="${esc(a.notes)}"></label>
          <label class="check"><input type="checkbox" name="spa" ${a.spa ? 'checked' : ''}> <span>Single-page app (serve index.html for unknown paths)</span></label>
        </details>
        <div id="cat-err"></div>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${editing ? 'Save' : 'Add to catalog'}</button></div>
      </form>`, {
      onMount: (m, close) => {
        const t = () => { $('#cat-start', m).style.display = $('#cat-mode', m).value === 'node' ? '' : 'none'; };
        $('#cat-mode', m).onchange = t; t();
        const tgt = $('#cat-target', m);
        if (tgt) { const s = () => { $('#cat-newname', m).style.display = tgt.value === '__new' ? '' : 'none'; }; if (!locals.length) tgt.value = '__new'; tgt.onchange = s; s(); }
        $('#cat-app-form', m).onsubmit = async (e) => {
          e.preventDefault();
          const btn = $('button.primary', m);
          btn.disabled = true;
          try {
            const body = formData(e.target);
            let cid = body.catalogId;
            delete body.catalogId;
            if (cid === '__new') cid = (await api('POST', '/api/catalog/sources', { type: 'local', name: body.newCatalog })).id;
            delete body.newCatalog;
            if (editing) await api('PUT', `/api/catalog/sources/${cid}/apps/${encodeURIComponent(a.id)}`, body);
            else await api('POST', `/api/catalog/sources/${cid}/apps`, body);
            toast(editing ? 'Saved' : 'Added to the catalog', 'ok');
            close();
            reload();
          } catch (ex) {
            $('#cat-err', m).innerHTML = `<div class="alert error" style="white-space:pre-wrap">${esc(ex.message)}</div>`;
          } finally { btn.disabled = false; }
        };
      },
    });
  }

  // Manage catalog sources: add by URL / git repo, create your own, rename, refresh, export, delete
  function catalogSources(reloadPage) {
    const TYPE = { official: 'Built-in', remote: 'URL / git repo', local: 'Your own' };
    const { el: m, close } = modal(`<h2>Catalogs</h2>
      <p class="muted" style="margin-top:0">Each catalog is a named list of apps. Add one from a URL (a <code>.json</code> file or a git repo with <code>hive-catalog.json</code>), or create your own and add repos to it.</p>
      <div id="src-list"><div class="muted">Loading…</div></div>
      <div class="modal-foot"><button class="btn" id="src-local">+ New catalog</button><button class="btn" id="src-remote">+ Add catalog from URL</button><button class="btn primary" data-close>Done</button></div>`, { wide: true });
    const load = async () => {
      const data = await api('GET', '/api/catalog');
      $('#src-list', m).innerHTML = `<table><thead><tr><th>Name</th><th>Type</th><th>Apps</th><th>Status</th><th>On</th><th></th></tr></thead><tbody>
        ${data.sources.map((s) => `<tr>
          <td><b>${esc(s.name)}</b>${s.url ? `<div class="small muted" style="word-break:break-all">${esc(s.url)}${s.branch ? ' @ ' + esc(s.branch) : ''}</div>` : ''}</td>
          <td class="small">${TYPE[s.type]}</td>
          <td>${s.appCount}${s.skipped ? ` <span class="small muted" title="Entries without a name or valid repo URL">(${s.skipped} skipped)</span>` : ''}</td>
          <td class="small">${s.refreshing ? '<span class="badge deploying">refreshing…</span>' : s.lastError ? `<span class="err">${esc(s.lastError)}</span>` : s.type === 'remote' ? `Updated ${esc(fmtTime(s.lastFetch))}` : '—'}</td>
          <td><input type="checkbox" data-on="${esc(s.id)}" ${s.enabled ? 'checked' : ''} title="Show this catalog"></td>
          <td style="white-space:nowrap;text-align:right">
            ${s.type === 'remote' ? `<button class="btn sm" data-refresh="${esc(s.id)}" title="Fetch again now">↻</button>` : ''}
            ${s.type === 'local' ? `<button class="btn sm" data-import="${esc(s.id)}" title="Paste a catalog JSON">Import</button>` : ''}
            <a class="btn sm" href="/api/catalog/sources/${encodeURIComponent(s.id)}/export" title="Download as hive-catalog.json">Export</a>
            <button class="btn sm" data-editsrc="${esc(s.id)}">${s.type === 'official' ? 'Rename' : 'Edit'}</button>
            ${s.type !== 'official' ? `<button class="btn sm danger" data-delsrc="${esc(s.id)}">Delete</button>` : ''}
          </td></tr>`).join('')}</tbody></table>`;
      const byId = (id) => data.sources.find((s) => s.id === id);
      $$('[data-on]', m).forEach((c) => c.onchange = async () => {
        try { await api('PUT', `/api/catalog/sources/${c.dataset.on}`, { enabled: c.checked }); reloadPage(); } catch (ex) { toast(ex.message, 'error'); }
      });
      $$('[data-refresh]', m).forEach((b) => b.onclick = async () => {
        b.disabled = true;
        try { const r = await api('POST', `/api/catalog/sources/${b.dataset.refresh}/refresh`); toast(r.lastError ? r.lastError : `Loaded ${r.appCount} apps`, r.lastError ? 'error' : 'ok'); } catch (ex) { toast(ex.message, 'error'); }
        load(); reloadPage();
      });
      $$('[data-editsrc]', m).forEach((b) => b.onclick = () => sourceForm(byId(b.dataset.editsrc)));
      $$('[data-import]', m).forEach((b) => b.onclick = () => importForm(byId(b.dataset.import)));
      $$('[data-delsrc]', m).forEach((b) => b.onclick = async () => {
        const s = byId(b.dataset.delsrc);
        if (!await confirmBox(`Delete the catalog "${s.name}"${s.type === 'local' ? ` and the ${s.appCount} apps in it` : ''}? Sites already deployed from it keep running.`)) return;
        try { await api('DELETE', `/api/catalog/sources/${s.id}`); load(); reloadPage(); } catch (ex) { toast(ex.message, 'error'); }
      });
    };
    const after = () => { load(); reloadPage(); };
    function sourceForm(s, type) {
      const editing = !!s;
      type = s ? s.type : type;
      modal(`<h2>${editing ? 'Edit catalog' : type === 'local' ? 'New catalog' : 'Add catalog from URL'}</h2>
        <form id="src-form">
          <label class="field"><span>Name</span><input type="text" name="name" value="${esc(s && s.name)}" required maxlength="60" placeholder="e.g. Team apps, Homelab, Games">
            <small>Shown on every app from this catalog.</small></label>
          ${type === 'remote' ? `
          <label class="field"><span>URL</span><input type="text" name="url" value="${esc(s && s.url)}" required placeholder="https://example.com/hive-catalog.json  or  https://github.com/user/my-catalog.git">
            <small>A JSON catalog file, or a git repo with <code>hive-catalog.json</code> at its root (private repos use your Git credentials). Refreshed every 6 hours.</small></label>
          <label class="field"><span>Branch</span><input type="text" name="branch" value="${esc(s && s.branch)}" placeholder="default branch (git only)"></label>` : ''}
          ${type === 'local' ? `<label class="field"><span>Description</span><input type="text" name="description" value="${esc(s && s.description)}" placeholder="optional"></label>` : ''}
          <div id="src-err"></div>
          <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${editing ? 'Save' : type === 'local' ? 'Create' : 'Add &amp; load'}</button></div>
        </form>`, {
        onMount: (fm, fclose) => {
          $('#src-form', fm).onsubmit = async (e) => {
            e.preventDefault();
            const body = formData(e.target);
            const btn = $('button.primary', fm);
            btn.disabled = true;
            try {
              if (editing) await api('PUT', `/api/catalog/sources/${s.id}`, body);
              else await api('POST', '/api/catalog/sources', { ...body, type });
              toast(editing ? 'Saved' : type === 'local' ? 'Catalog created — use + Add app to fill it' : 'Catalog added — loading apps…', 'ok');
              fclose();
              after();
            } catch (ex) {
              $('#src-err', fm).innerHTML = `<div class="alert error" style="white-space:pre-wrap">${esc(ex.message)}</div>`;
            } finally { btn.disabled = false; }
          };
        },
      });
    }
    function importForm(s) {
      modal(`<h2>Import apps into "${esc(s.name)}"</h2>
        <form id="imp-form">
          <label class="field"><span>Catalog JSON</span><textarea name="text" rows="14" required placeholder='{ "apps": [ { "name": "My site", "repoUrl": "https://github.com/me/site.git", "category": "Websites" } ] }'></textarea>
            <small>Paste a catalog (for example one you exported). Apps are added to this catalog.</small></label>
          <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Import</button></div>
        </form>`, {
        onMount: (fm, fclose) => {
          $('#imp-form', fm).onsubmit = async (e) => {
            e.preventDefault();
            try {
              const r = await api('POST', `/api/catalog/sources/${s.id}/import`, formData(e.target));
              toast(`Imported ${r.added} apps${r.skipped ? `, skipped ${r.skipped}` : ''}`, 'ok');
              fclose();
              after();
            } catch (ex) { toast(ex.message, 'error'); }
          };
        },
      });
    }
    $('#src-local', m).onclick = () => sourceForm(null, 'local');
    $('#src-remote', m).onclick = () => sourceForm(null, 'remote');
    load().catch((ex) => { $('#src-list', m).innerHTML = `<div class="alert error">${esc(ex.message)}</div>`; });
    return close;
  }

  // ------------------------------------------------------------------ files
  async function pageFiles(el) {
    const w = can('files.write');
    el.innerHTML = `
      <div class="page-head">
        <div><h1>Files</h1><p>Browse the cloned site folders${multiNode() ? ' on each cluster node' : ''}.</p></div>
        ${w ? `<div class="row">${nodePicker('files-node', state.filesNode || state.system.cluster.nodeId)}
          <button class="btn" id="new-folder">New folder</button>
          <button class="btn" id="new-file">New file</button>
          <label class="btn primary">Upload<input type="file" id="upload" multiple hidden></label>
        </div>` : ''}
      </div>
      <div class="card dropzone" id="filecard">
        <div class="crumbs" id="crumbs"></div>
        <div id="filelist" style="margin-top:10px"></div>
      </div>`;
    if (w) {
      $('#new-folder').onclick = async () => {
        const name = prompt('Folder name');
        if (!name) return;
        try { await api('POST', '/api/files/mkdir?' + nodeQ(state.filesNode).slice(1), { path: joinPath(state.filesPath, name) }); loadFiles(); } catch (e) { toast(e.message, 'error'); }
      };
      $('#new-file').onclick = () => editFile(null);
      $('#upload').onchange = (e) => uploadFiles(e.target.files);
      const card = $('#filecard');
      card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('drag'); });
      card.addEventListener('dragleave', () => card.classList.remove('drag'));
      card.addEventListener('drop', (e) => { e.preventDefault(); card.classList.remove('drag'); uploadFiles(e.dataTransfer.files); });
    } else if (multiNode()) {
      el.querySelector('.page-head').insertAdjacentHTML('beforeend', nodePicker('files-node', state.filesNode || state.system.cluster.nodeId));
    }
    if ($('#files-node')) {
      state.filesNode = $('#files-node').value;
      $('#files-node').onchange = (e) => { state.filesNode = e.target.value; loadFiles(); };
    }
    loadFiles();
  }

  function joinPath(a, b) { return (a.replace(/\/+$/, '') + '/' + b).replace(/\/+/g, '/'); }

  async function uploadFiles(list) {
    if (!list || !list.length) return;
    const fd = new FormData();
    for (const f of list) fd.append('files', f);
    try {
      const r = await api('POST', '/api/files/upload?path=' + encodeURIComponent(state.filesPath) + nodeQ(state.filesNode), fd);
      toast(`Uploaded ${r.count} file(s)`, 'ok');
      loadFiles();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function loadFiles() {
    let data;
    const nq = nodeQ(state.filesNode);
    try { data = await api('GET', '/api/files/list?path=' + encodeURIComponent(state.filesPath) + nq); }
    catch (e) { toast(e.message, 'error'); state.filesPath = '/'; data = await api('GET', '/api/files/list?path=/' + nq); }
    state.filesPath = data.path;
    const parts = data.path.split('/').filter(Boolean);
    $('#crumbs').innerHTML = `<a href="#" data-p="/">sites</a>` + parts.map((p, i) =>
      ` / <a href="#" data-p="/${esc(parts.slice(0, i + 1).join('/'))}">${esc(p)}</a>`).join('');
    $$('#crumbs a').forEach((a) => a.onclick = (e) => { e.preventDefault(); state.filesPath = a.dataset.p; loadFiles(); });
    const w = can('files.write');
    $('#filelist').innerHTML = data.entries.length ? `<table>
      <thead><tr><th>Name</th><th class="hide-sm">Size</th><th class="hide-sm">Modified</th><th></th></tr></thead>
      <tbody>
      ${parts.length ? '<tr><td colspan="4"><span class="file-name" data-up="1"><span class="ic">↩</span>..</span></td></tr>' : ''}
      ${data.entries.map((f) => `<tr data-name="${esc(f.name)}" data-dir="${f.dir ? 1 : 0}">
        <td><span class="file-name" data-open="1"><span class="ic">${f.dir ? '📁' : '📄'}</span>${esc(f.name)}</span></td>
        <td class="hide-sm muted">${f.dir ? '' : fmtSize(f.size)}</td>
        <td class="hide-sm muted">${fmtTime(f.mtime)}</td>
        <td style="text-align:right;white-space:nowrap">
          ${f.dir ? '' : '<button class="btn sm" data-a="dl">Download</button>'}
          ${w ? '<button class="btn sm" data-a="mv">Rename</button><button class="btn sm danger" data-a="rm">Delete</button>' : ''}
        </td></tr>`).join('')}
      </tbody></table>` : `<div class="empty">Empty folder${parts.length ? ' — <a href="#" id="up">go up</a>' : ''}</div>`;
    const up = () => { state.filesPath = '/' + parts.slice(0, -1).join('/'); loadFiles(); };
    if ($('#up')) $('#up').onclick = (e) => { e.preventDefault(); up(); };
    if ($('[data-up]')) $('[data-up]').onclick = up;
    $$('#filelist tr[data-name]').forEach((tr) => {
      const name = tr.dataset.name;
      const p = joinPath(state.filesPath, name);
      $('[data-open]', tr).onclick = () => {
        if (tr.dataset.dir === '1') { state.filesPath = p; loadFiles(); } else editFile(p);
      };
      $$('[data-a]', tr).forEach((b) => b.onclick = async () => {
        try {
          if (b.dataset.a === 'dl') location.href = '/api/files/download?path=' + encodeURIComponent(p) + nq;
          if (b.dataset.a === 'mv') {
            const nn = prompt('New name', name);
            if (!nn || nn === name) return;
            await api('POST', '/api/files/rename?' + nq.slice(1), { from: p, to: joinPath(state.filesPath, nn) });
            loadFiles();
          }
          if (b.dataset.a === 'rm') {
            if (!(await confirmBox(`Delete ${p}?`))) return;
            await api('DELETE', '/api/files/delete?path=' + encodeURIComponent(p) + nq);
            loadFiles();
          }
        } catch (e) { toast(e.message, 'error'); }
      });
    });
  }

  async function editFile(p) {
    let content = '';
    if (p) {
      try { content = (await api('GET', '/api/files/read?path=' + encodeURIComponent(p) + nodeQ(state.filesNode))).content; }
      catch (e) {
        if (confirm(e.message + '\n\nDownload it?')) location.href = '/api/files/download?path=' + encodeURIComponent(p) + nodeQ(state.filesNode);
        return;
      }
    }
    const w = can('files.write');
    modal(`<div class="row" style="margin-bottom:10px">
        ${p ? `<h2 class="grow mono" style="margin:0">${esc(p)}</h2>` : `<input type="text" id="fname" class="grow" placeholder="file name, e.g. index.html" style="width:auto">`}
      </div>
      <textarea class="editor mono" id="editor" spellcheck="false" ${w ? '' : 'readonly'}>${esc(content)}</textarea>
      <div class="modal-foot"><button class="btn" data-close>Close</button>${w ? '<button class="btn primary" id="save">Save</button>' : ''}</div>`, {
      wide: true,
      onMount: (m, close) => {
        const ta = $('#editor', m);
        ta.addEventListener('keydown', (e) => {
          if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); }
          if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); $('#save', m) && $('#save', m).click(); }
        });
        if ($('#save', m)) $('#save', m).onclick = async () => {
          const target = p || ($('#fname', m).value.trim() && joinPath(state.filesPath, $('#fname', m).value.trim()));
          if (!target) return toast('Enter a file name', 'error');
          try {
            await api('PUT', '/api/files/write?' + nodeQ(state.filesNode).slice(1), { path: target, content: ta.value });
            toast('Saved', 'ok');
            if (!p) { close(); loadFiles(); }
          } catch (e) { toast(e.message, 'error'); }
        };
      },
    });
  }

  // ------------------------------------------------------------------ terminal
  function pageTerminal(el) {
    el.innerHTML = `
      <div class="page-head"><div><h1>Terminal</h1><p>Shell inside the Hive container${multiNode() ? ' of the selected node' : ''} (starts in <code>/data/sites</code>).</p></div>
        <div class="row">${nodePicker('term-node', state.termNode || state.system.cluster.nodeId)}<button class="btn" id="reconnect">Reconnect</button></div></div>
      <div class="term-wrap"><div id="term"></div></div>`;
    const connect = () => {
      if (state.term) state.term.dispose();
      const term = new window.Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', theme: { background: '#0c1018' } });
      const fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open($('#term'));
      fit.fit();
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/terminal` + ($('#term-node') ? '?node=' + encodeURIComponent($('#term-node').value) : ''));
      const sendSize = () => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows })); };
      ws.onopen = () => { sendSize(); term.focus(); };
      ws.onmessage = (e) => term.write(e.data);
      ws.onclose = () => term.write('\r\n\x1b[33m[disconnected — click Reconnect]\x1b[0m\r\n');
      term.onData((d) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'input', data: d })); });
      const onResize = () => { try { fit.fit(); sendSize(); } catch (_) {} };
      window.addEventListener('resize', onResize);
      const origDispose = term.dispose.bind(term);
      term.dispose = () => { window.removeEventListener('resize', onResize); try { ws.close(); } catch (_) {} origDispose(); };
      state.term = term;
    };
    $('#reconnect').onclick = connect;
    if ($('#term-node')) $('#term-node').onchange = (e) => { state.termNode = e.target.value; connect(); };
    connect();
  }

  // ------------------------------------------------------------------ cluster
  async function refreshShell(page) {
    state.system = await api('GET', '/api/system');
    renderShell();
    go(page);
  }

  function ago(ts) {
    if (!ts) return 'never';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }

  function suggestUrl(c) {
    return c.advertiseUrl || `${location.protocol}//${location.hostname}:${c.adminPort}`;
  }

  async function pageCluster(el) {
    let c;
    try { c = await api('GET', '/api/cluster'); } catch (e) { el.innerHTML = `<div class="alert error">${esc(e.message)}</div>`; return; }
    if (state.page !== 'cluster') return;
    const head = `<div class="page-head"><div><h1>Cluster</h1><p>Run your sites on several machines. Each machine runs Hive; one is the <b>primary</b> (this admin UI, users, settings) and the others are <b>workers</b>. Every node answers for every site and forwards requests to a node that runs it.</p></div></div>`;
    if (c.role === 'standalone') return clusterStandalone(el, c, head);
    if (c.role === 'worker') return clusterWorker(el, c, head);
    return clusterPrimary(el, c, head);
  }

  function clusterStandalone(el, c, head) {
    const url = suggestUrl(c);
    el.innerHTML = `${head}
      ${c.leftReason ? `<div class="alert warn">${esc(c.leftReason)}</div>` : ''}
      <div class="grid2 cluster-start">
        <div class="card">
          <h2>Start a cluster</h2>
          <p class="muted">Make <b>this</b> node the primary. Your sites, users and settings stay here; other nodes join it with a token.</p>
          <form id="cl-init">
            <label class="field"><span>Node name</span><input type="text" name="name" value="${esc(c.nodeName)}" maxlength="60" required></label>
            <label class="field"><span>Address other nodes use to reach this node</span><input type="text" name="advertiseUrl" value="${esc(url)}" required>
              <small>This node's IP or hostname and its admin port (${c.adminPort}), as seen from the other machines. Not a Cloudflare/public address.</small></label>
            <button class="btn primary">Make this node the primary</button>
          </form>
        </div>
        <div class="card">
          <h2>Join a cluster</h2>
          <p class="muted">Make this node a worker. It gets its sites from the primary.</p>
          ${c.canJoin ? '' : '<div class="alert warn small">This node has its own sites. Delete them first, or make this node the primary instead.</div>'}
          <form id="cl-join">
            <label class="field"><span>Join token</span><textarea name="token" rows="3" class="mono" placeholder="HIVE1.… (Cluster page of the primary)" required></textarea></label>
            <label class="field"><span>Node name</span><input type="text" name="name" value="${esc(c.nodeName)}" maxlength="60" required></label>
            <label class="field"><span>Address the primary uses to reach this node</span><input type="text" name="advertiseUrl" value="${esc(url)}" required>
              <small>This node's IP or hostname and admin port (${c.adminPort}). The primary checks it can reach it.</small></label>
            <button class="btn primary" ${c.canJoin ? '' : 'disabled'}>Join cluster</button>
          </form>
        </div>
      </div>
      <div class="card muted small">You can also set this up without the UI, from environment variables: <code>HIVE_ROLE=primary</code> on the first node, and <code>HIVE_JOIN_TOKEN</code> + <code>HIVE_ADVERTISE_URL</code> on the others. See the README.</div>`;
    $('#cl-init').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('POST', '/api/cluster/init', formData(e.target)); toast('This node is now the cluster primary', 'ok'); refreshShell('cluster'); }
      catch (ex) { toast(ex.message, 'error'); }
    };
    $('#cl-join').onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('button', e.target);
      btn.disabled = true;
      btn.textContent = 'Joining…';
      try { await api('POST', '/api/cluster/join', formData(e.target)); toast('Joined the cluster', 'ok'); refreshShell('cluster'); }
      catch (ex) { toast(ex.message, 'error'); btn.disabled = false; btn.textContent = 'Join cluster'; }
    };
  }

  function nodeSettingsForm(c) {
    return `<form id="cl-settings">
      <div class="grid2">
        <label class="field"><span>This node's name</span><input type="text" name="name" value="${esc(c.nodeName)}" maxlength="60" required></label>
        <label class="field"><span>This node's address (for other nodes)</span><input type="text" name="advertiseUrl" value="${esc(c.advertiseUrl)}" required></label>
      </div>
      ${c.role === 'primary' ? `<label class="check"><input type="checkbox" name="tunnelReplicas" ${c.tunnelReplicas ? 'checked' : ''}> <span>Run Cloudflare tunnels on every node, so sites stay online when the primary is down</span></label>` : ''}
      <button class="btn">Save</button>
    </form>`;
  }

  function bindNodeSettings(page) {
    $('#cl-settings').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('PUT', '/api/cluster/settings', formData(e.target)); toast('Saved', 'ok'); refreshShell(page); }
      catch (ex) { toast(ex.message, 'error'); }
    };
  }

  function nodeRows(list) {
    const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
    return list.map((n) => {
      const st = n.stats || {};
      const mem = st.memTotal ? `${pct(st.memTotal - st.memFree, st.memTotal)}% of ${fmtSize(st.memTotal)}` : '—';
      const disk = st.disk ? `${fmtSize(st.disk.free)} free` : '—';
      return `<tr data-id="${esc(n.id)}">
        <td><b>⬡ ${esc(n.name)}</b> ${n.self ? '<span class="tag">primary</span>' : ''}${n.drain ? ' <span class="tag">draining</span>' : ''}
          <div class="muted small mono">${esc(n.url)}</div></td>
        <td><span class="badge ${n.online ? 'live' : 'error'}">${n.online ? 'online' : 'offline'}</span>
          <div class="muted small">${n.self ? '' : 'seen ' + ago(n.lastSeen)}</div></td>
        <td class="hide-sm">${n.sites.length}</td>
        <td class="hide-sm small">load ${st.load !== undefined ? st.load.toFixed(2) : '—'}${st.cpus ? ` / ${st.cpus} CPU` : ''}<div class="muted">mem ${esc(mem)} · disk ${esc(disk)}</div></td>
        <td class="hide-sm small muted">${esc(n.version ? 'v' + n.version : '')}${n.build ? ' · ' + esc(n.build) : ''}</td>
        <td style="text-align:right;white-space:nowrap">
          <button class="btn sm" data-a="drain">${n.drain ? 'Undrain' : 'Drain'}</button>
          ${n.self ? '' : '<button class="btn sm danger" data-a="rm">Remove</button>'}
        </td></tr>`;
    }).join('');
  }

  function clusterPrimary(el, c, head) {
    el.innerHTML = `${head}
      <div class="card">
        <div class="row"><h2 class="grow" style="margin:0">Nodes</h2><span class="muted small">Sites on a node that is offline for ${c.failoverSeconds}s move to other nodes (unless pinned).</span></div>
        <table style="margin-top:10px"><thead><tr><th>Node</th><th>Status</th><th class="hide-sm">Sites</th><th class="hide-sm">Resources</th><th class="hide-sm">Version</th><th></th></tr></thead>
          <tbody id="node-rows">${nodeRows(c.nodes)}</tbody></table>
      </div>
      <div class="card">
        <h2>Add a node</h2>
        <ol class="steps">
          <li>Run Hive on the new machine (same image, its own <code>/data</code> volume). Publish ports ${c.adminPort} and ${c.hostingPort}.</li>
          <li>Open its admin UI → <b>Cluster</b> → <b>Join a cluster</b>, and paste this token. Or start the container with <code>HIVE_JOIN_TOKEN</code> set to it and <code>HIVE_ADVERTISE_URL</code> set to the node's own address.</li>
        </ol>
        <label class="field"><span>Join token <span class="muted small">(secret: anyone with it can join a node to this cluster)</span></span>
          <div class="row"><input type="password" readonly value="${esc(c.joinToken)}" id="cl-token" class="grow mono" style="width:auto">
          <button class="btn" id="cl-show">Show</button><button class="btn" id="cl-copy">Copy</button></div></label>
      </div>
      <div class="card"><h2>This node</h2>${nodeSettingsForm(c)}</div>
      <div class="card"><h2>Dissolve cluster</h2>
        <p class="muted">Turns this node back into a standalone server. Remove the other nodes first; their sites move back here.</p>
        <button class="btn danger" id="cl-leave" ${c.nodes.length > 1 ? 'disabled' : ''}>Dissolve cluster</button></div>`;
    $('#cl-show').onclick = () => { const i = $('#cl-token'); i.type = i.type === 'password' ? 'text' : 'password'; };
    $('#cl-copy').onclick = () => navigator.clipboard.writeText(c.joinToken).then(() => toast('Copied', 'ok'));
    bindNodeSettings('cluster');
    $('#cl-leave').onclick = async () => {
      if (!(await confirmBox('Turn this node back into a standalone server?', 'Dissolve'))) return;
      try { await api('POST', '/api/cluster/leave'); toast('Cluster dissolved', 'ok'); refreshShell('cluster'); } catch (ex) { toast(ex.message, 'error'); }
    };
    const bind = (list) => {
      $$('#node-rows tr[data-id]').forEach((tr) => {
        const n = list.find((x) => x.id === tr.dataset.id);
        $$('[data-a]', tr).forEach((b) => b.onclick = async () => {
          try {
            if (b.dataset.a === 'drain') {
              await api('PUT', `/api/cluster/nodes/${n.id}`, { drain: !n.drain });
              toast(n.drain ? `${n.name} takes sites again` : `Moving automatic sites off ${n.name}`, 'ok');
            }
            if (b.dataset.a === 'rm') {
              if (!(await confirmBox(`Remove node "${n.name}" from the cluster? Its sites move to other nodes and the node stops serving them.`, 'Remove'))) return;
              await api('DELETE', `/api/cluster/nodes/${n.id}`);
              toast('Node removed', 'ok');
              return refreshShell('cluster');
            }
            reload();
          } catch (ex) { toast(ex.message, 'error'); }
        });
      });
    };
    const reload = async () => {
      if (state.page !== 'cluster' || !$('#node-rows')) return;
      try {
        const x = await api('GET', '/api/cluster');
        $('#node-rows').innerHTML = nodeRows(x.nodes);
        bind(x.nodes);
        $('#cl-leave').disabled = x.nodes.length > 1;
        state.system.cluster.nodes = x.nodes.map((n) => ({ id: n.id, name: n.name, online: n.online, self: n.self }));
      } catch (_) {}
    };
    bind(c.nodes);
    state.timer = setInterval(reload, 5000);
  }

  function clusterWorker(el, c, head) {
    el.innerHTML = `${head}
      <div class="card">
        <h2>Worker node</h2>
        <p>This node belongs to the cluster managed at <a href="${esc(c.primaryUrl)}" target="_blank" rel="noopener">${esc(c.primaryUrl)}</a>. Add, edit and move sites there.</p>
        <p>Last contact with the primary: <b>${esc(ago(c.lastContact))}</b>
          ${c.lastError ? `<div class="alert error small">${esc(c.lastError)}<br>Sites already on this node keep running.</div>` : ''}</p>
      </div>
      <div class="card"><h2>Sites on this node</h2>
        ${c.instances.length ? `<table><thead><tr><th>Site</th><th>Status</th><th class="hide-sm">Commit</th></tr></thead><tbody>
          ${c.instances.map((i) => `<tr><td>${esc(i.name)} <span class="muted small">/${esc(i.slug)}/</span></td><td><span class="badge ${esc(i.status)}">${esc(i.status)}</span>${i.lastError ? `<div class="err small">${esc(i.lastError)}</div>` : ''}</td><td class="hide-sm small">${esc(i.lastCommit || '—')}</td></tr>`).join('')}
        </tbody></table>` : '<div class="empty">No sites are placed on this node yet.</div>'}</div>
      <div class="card"><h2>This node</h2>${nodeSettingsForm(c)}</div>
      <div class="card"><h2>Leave cluster</h2>
        <p class="muted">Stops and removes this node's copies of the cluster's sites. The primary moves them to other nodes.</p>
        <button class="btn danger" id="cl-leave">Leave cluster</button></div>`;
    bindNodeSettings('cluster');
    $('#cl-leave').onclick = async () => {
      if (!(await confirmBox('Leave the cluster? This node stops serving the cluster\'s sites.', 'Leave'))) return;
      try { await api('POST', '/api/cluster/leave'); toast('Left the cluster', 'ok'); refreshShell('cluster'); } catch (ex) { toast(ex.message, 'error'); }
    };
    clearInterval(state.timer);
    state.timer = setInterval(() => {
      const typing = document.activeElement && document.activeElement.matches('input, textarea, select');
      if (state.page === 'cluster' && !$('.modal-bg') && !typing) pageCluster(el);
    }, 5000);
  }

  // ------------------------------------------------------------------ credentials
  const PROVIDERS = {
    github: { label: 'GitHub', host: 'github.com', username: 'x-access-token', help: 'Personal access token (classic: <b>repo</b> scope, or fine-grained: <b>Contents: read</b>).' },
    gitlab: { label: 'GitLab', host: 'gitlab.com', username: 'oauth2', help: 'Personal/project access token with <b>read_repository</b>.' },
    bitbucket: { label: 'Bitbucket', host: 'bitbucket.org', username: 'x-token-auth', help: 'Repository/workspace access token. For an App password, put your Bitbucket username instead.' },
    gitea: { label: 'Gitea / Forgejo / Codeberg', host: 'codeberg.org', username: '', help: 'Use your username and an access token with repository read access. Change host for self-hosted.' },
    azure: { label: 'Azure DevOps', host: 'dev.azure.com', username: 'pat', help: 'Personal access token with Code (Read).' },
    other: { label: 'Other / self-hosted', host: '', username: '', help: 'Any HTTPS git server that accepts username + token/password (Basic auth).' },
  };

  async function pageCredentials(el) {
    el.innerHTML = `
      <div class="page-head"><div><h1>Git Credentials</h1><p>Tokens for private repositories. Stored encrypted on the /data volume.</p></div>
        <button class="btn primary" id="add-cred">+ Add token</button></div>
      <div class="card" id="cred-list">Loading…</div>
      <div class="card">
        <h2>SSH deploy key</h2>
        <p class="muted">For <code>git@host:owner/repo.git</code> or <code>ssh://</code> URLs on any git server. Add the public key as a read-only <b>deploy key</b> on the repository (or to your account).</p>
        <div id="ssh-box"></div>
      </div>`;
    $('#add-cred').onclick = () => credForm();
    loadCreds();
    loadSsh();
  }

  async function loadCreds() {
    const list = await api('GET', '/api/credentials');
    $('#cred-list').innerHTML = list.length ? `<table><thead><tr><th>Name</th><th>Host</th><th class="hide-sm">Username</th><th class="hide-sm">Added</th><th></th></tr></thead><tbody>
      ${list.map((c) => `<tr data-id="${esc(c.id)}"><td>${esc(c.name)}</td><td class="mono">${esc(c.host)}</td><td class="hide-sm mono">${esc(c.username)}</td>
        <td class="hide-sm muted">${fmtTime(c.createdAt)}</td>
        <td style="text-align:right"><button class="btn sm" data-a="edit">Edit</button><button class="btn sm danger" data-a="rm">Delete</button></td></tr>`).join('')}
      </tbody></table>` : '<div class="empty">No tokens yet. Public repos work without one.</div>';
    $$('#cred-list tr[data-id]').forEach((tr) => {
      const c = list.find((x) => x.id === tr.dataset.id);
      $('[data-a=edit]', tr).onclick = () => credForm(c);
      $('[data-a=rm]', tr).onclick = async () => {
        if (!(await confirmBox(`Delete credential "${c.name}"?`))) return;
        await api('DELETE', `/api/credentials/${c.id}`);
        loadCreds();
      };
    });
  }

  async function loadSsh() {
    const r = await api('GET', '/api/ssh');
    $('#ssh-box').innerHTML = r.publicKey
      ? `<textarea readonly rows="3" class="mono" id="sshkey">${esc(r.publicKey)}</textarea>
         <div class="row" style="margin-top:8px"><button class="btn" id="copy-ssh">Copy</button><button class="btn danger" id="gen-ssh">Regenerate</button></div>`
      : '<button class="btn primary" id="gen-ssh">Generate SSH key</button>';
    if ($('#copy-ssh')) $('#copy-ssh').onclick = () => navigator.clipboard.writeText(r.publicKey).then(() => toast('Copied', 'ok'));
    $('#gen-ssh').onclick = async () => {
      if (r.publicKey && !(await confirmBox('Regenerating replaces the key; repos using the old key will stop working until you add the new one.', 'Regenerate'))) return;
      await api('POST', '/api/ssh/generate');
      loadSsh();
    };
  }

  function credForm(c) {
    const editing = !!c;
    c = c || {};
    modal(`<h2>${editing ? 'Edit' : 'Add'} git token</h2>
      <form id="cred-form">
        ${editing ? '' : `<label class="field"><span>Provider</span><select id="prov">${Object.entries(PROVIDERS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select>
          <small id="prov-help"></small></label>`}
        <label class="field"><span>Name</span><input type="text" name="name" value="${esc(c.name)}" required placeholder="e.g. My GitHub"></label>
        <div class="grid2">
          <label class="field"><span>Host</span><input type="text" name="host" value="${esc(c.host)}" required placeholder="github.com"><small>Sites on this host use the token automatically.</small></label>
          <label class="field"><span>Username</span><input type="text" name="username" value="${esc(c.username)}" placeholder="token user"></label>
        </div>
        <label class="field"><span>Token</span><input type="password" name="token" ${editing ? 'placeholder="leave blank to keep current"' : 'required'} autocomplete="off"></label>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div>
      </form>`, {
      onMount: (m, close) => {
        const prov = $('#prov', m);
        if (prov) {
          const apply = () => {
            const p = PROVIDERS[prov.value];
            $('[name=host]', m).value = p.host;
            $('[name=username]', m).value = p.username;
            if (!$('[name=name]', m).value || Object.values(PROVIDERS).some((x) => x.label === $('[name=name]', m).value)) $('[name=name]', m).value = p.label;
            $('#prov-help', m).innerHTML = p.help;
          };
          prov.onchange = apply;
          apply();
        }
        $('#cred-form', m).onsubmit = async (e) => {
          e.preventDefault();
          try {
            const body = formData(e.target);
            if (editing) await api('PUT', `/api/credentials/${c.id}`, body);
            else await api('POST', '/api/credentials', body);
            close();
            loadCreds();
            toast('Saved', 'ok');
          } catch (ex) { toast(ex.message, 'error'); }
        };
      },
    });
  }

  // ------------------------------------------------------------------ cloudflare tunnels
  async function pageTunnels(el) {
    el.innerHTML = `
      <div class="page-head">
        <div><h1>Cloudflare Tunnels</h1><p>Publish sites on your own domains through <b>your</b> Cloudflare account. No ports or port-forwarding needed.${state.user.isAdmin ? ' As an admin you see everyone\'s tunnels.' : ' Only you can see and change your tunnels.'}</p></div>
        <button class="btn primary" id="add-tunnel">+ Connect Cloudflare</button>
      </div>
      <div id="tunnel-list"><div class="muted">Loading…</div></div>`;
    $('#add-tunnel').onclick = () => tunnelForm();
    const load = async () => {
      if (state.page !== 'tunnels') return;
      try { renderTunnels(await api('GET', '/api/tunnels')); } catch (_) {}
    };
    await load();
    state.timer = setInterval(load, 5000);
  }

  function renderTunnels(list) {
    const box = $('#tunnel-list');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = `<div class="card empty">No tunnels yet.<br><br>Click <b>+ Connect Cloudflare</b> and paste a Cloudflare API token. Hive creates the tunnel and DNS records for you.</div>`;
      return;
    }
    const badge = { connected: 'live', starting: 'deploying', error: 'error', stopped: 'stopped' };
    box.innerHTML = list.map((t) => `
      <div class="card" data-id="${esc(t.id)}">
        <div class="site-head">
          <h3>${esc(t.name)}</h3>
          <span class="badge ${badge[t.status] || ''}">${esc(t.status)}</span>
          <span class="tag">${t.mode === 'api' ? 'API managed' : 'Token'}</span>
          ${t.accountName ? `<span class="tag">${esc(t.accountName)}</span>` : ''}
          ${state.user.isAdmin && t.userId !== state.user.id ? `<span class="tag">owner: ${esc(t.owner)}</span>` : ''}
        </div>
        ${t.lastError ? `<div class="err small" style="margin-top:6px">${esc(t.lastError)}</div>` : ''}
        ${(t.connectors || []).length > 1 ? `<div class="small" style="margin-top:6px"><span class="muted">Connectors:</span> ${t.connectors.map((c) =>
          `<span class="tag node-tag"><span class="dot ${c.status === 'connected' ? 'live' : c.status === 'offline' ? 'offline' : 'error'}"></span>${esc(c.node)} · ${esc(c.status)}</span>`).join('')}</div>` : ''}
        <table style="margin-top:10px">
          <thead><tr><th>Public address</th><th>Site</th><th></th></tr></thead>
          <tbody>
          ${t.routes.length ? t.routes.map((r) => `<tr data-rid="${esc(r.id)}">
              <td><a href="https://${esc(r.hostname)}/" target="_blank" rel="noopener">https://${esc(r.hostname)}</a>
                ${r.dnsManual ? ' <button class="btn sm" data-a="dns" title="Hive could not create the DNS record">⚠ DNS record needed</button>' : ''}</td>
              <td>${esc(r.siteName)}</td>
              <td style="text-align:right"><button class="btn sm danger" data-a="unroute">Remove</button></td></tr>`).join('')
            : '<tr><td colspan="3" class="muted">No public hostnames yet.</td></tr>'}
          </tbody>
        </table>
        <div class="row site-actions">
          <button class="btn sm primary" data-a="route">+ Publish a site</button>
          ${t.enabled ? '<button class="btn sm" data-a="stop">■ Stop</button>' : '<button class="btn sm" data-a="start">▶ Start</button>'}
          <button class="btn sm" data-a="log">Logs</button>
          ${t.mode === 'api' ? '<button class="btn sm" data-a="token">Update API token</button>' : ''}
          <button class="btn sm danger" data-a="delete">Delete tunnel</button>
        </div>
      </div>`).join('');
    $$('#tunnel-list .card[data-id]').forEach((card) => {
      const t = list.find((x) => x.id === card.dataset.id);
      $$('[data-a]', card).forEach((b) => b.onclick = async () => {
        try {
          const a = b.dataset.a;
          if (a === 'route') return routeForm(t);
          if (a === 'log') return showTunnelLog(t);
          if (a === 'token') return updateTokenForm(t);
          if (a === 'dns') {
            const r = t.routes.find((x) => x.id === b.closest('tr').dataset.rid);
            return manualDnsModal(`Hive could not create the DNS record for ${r.hostname} because the API token lacks DNS permission.`,
              { type: 'CNAME', name: r.hostname, target: r.dnsTarget, proxied: true });
          }
          if (a === 'start') await api('POST', `/api/tunnels/${t.id}/start`);
          if (a === 'stop') await api('POST', `/api/tunnels/${t.id}/stop`);
          if (a === 'unroute') {
            const rid = b.closest('tr').dataset.rid;
            const r = t.routes.find((x) => x.id === rid);
            if (!(await confirmBox(`Stop publishing https://${r.hostname}?${t.mode === 'api' ? ' Its DNS record will be removed from Cloudflare.' : ''}`, 'Remove'))) return;
            await api('DELETE', `/api/tunnels/${t.id}/routes/${rid}`);
          }
          if (a === 'delete') {
            if (!(await confirmBox(`Delete tunnel "${t.name}"?${t.mode === 'api' ? ' The tunnel and the DNS records Hive created will be removed from Cloudflare.' : ''}`))) return;
            const r = await api('DELETE', `/api/tunnels/${t.id}`);
            if (r.warnings && r.warnings.length) toast('Deleted, with warnings:\n' + r.warnings.join('\n'), 'error');
          }
          renderTunnels(await api('GET', '/api/tunnels'));
        } catch (e) { toast(e.message, 'error'); }
      });
    });
  }

  function tunnelForm(onCreated) {
    modal(`<h2>Connect Cloudflare</h2>
      <form id="tun-form">
        <label class="field"><span>How do you want to connect?</span><select name="mode" id="tun-mode">
          <option value="api">API token: Hive creates the tunnel and DNS for you (recommended)</option>
          <option value="token">Tunnel token: I already made a tunnel in the Zero Trust dashboard</option>
        </select></label>
        <label class="field"><span>Name</span><input type="text" name="name" required placeholder="e.g. My domains" maxlength="60"></label>
        <div id="tun-api">
          <div class="alert info small">${TOKEN_HELP}</div>
          <label class="field"><span>Cloudflare API token</span>
            <div class="row"><input type="password" name="apiToken" class="grow" style="width:auto" autocomplete="off"><button type="button" class="btn" id="tun-check">Check token</button></div></label>
          <label class="field"><span>Account</span><select name="accountId" id="tun-acct" disabled><option value="">Check the token first</option></select></label>
        </div>
        <div id="tun-token" style="display:none">
          <div class="alert info small">In Zero Trust → Networks → Tunnels, create a <b>Cloudflared</b> tunnel and copy the token from the install command.
            Then add public hostnames there with service <code>HTTP</code> → <code>localhost:${state.system.hostingPort}</code>, and register the same hostnames here with <b>+ Publish a site</b>.</div>
          <label class="field"><span>Tunnel token</span><textarea name="token" rows="3" placeholder="eyJhIjoi... (or paste the whole 'cloudflared ... --token ...' command)"></textarea></label>
        </div>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" id="tun-save">Create tunnel</button></div>
      </form>`, {
      onMount: (m, close) => {
        const mode = $('#tun-mode', m);
        const sync = () => {
          $('#tun-api', m).style.display = mode.value === 'api' ? '' : 'none';
          $('#tun-token', m).style.display = mode.value === 'token' ? '' : 'none';
        };
        mode.onchange = sync;
        sync();
        $('#tun-check', m).onclick = async () => {
          const btn = $('#tun-check', m);
          btn.disabled = true;
          try {
            const r = await api('POST', '/api/cloudflare/inspect', { apiToken: $('[name=apiToken]', m).value });
            const sel = $('#tun-acct', m);
            sel.innerHTML = r.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
            sel.disabled = false;
            toast(`Token OK: ${r.accounts.length} account(s)`, 'ok');
          } catch (e) { toast(e.message, 'error'); } finally { btn.disabled = false; }
        };
        $('#tun-form', m).onsubmit = async (e) => {
          e.preventDefault();
          const btn = $('#tun-save', m);
          btn.disabled = true;
          btn.textContent = 'Creating…';
          try {
            const created = await api('POST', '/api/tunnels', formData(e.target));
            toast('Tunnel created, starting cloudflared…', 'ok');
            close();
            if (onCreated) onCreated(created);
            else renderTunnels(await api('GET', '/api/tunnels'));
          } catch (ex) { toast(ex.message, 'error'); } finally { btn.disabled = false; btn.textContent = 'Create tunnel'; }
        };
      },
    });
  }

  async function routeForm(t, opts = {}) {
    let sites = [];
    let zones = [];
    try {
      sites = await api('GET', '/api/tunnels/sites');
      if (t.mode === 'api') zones = await api('GET', `/api/tunnels/${t.id}/zones`);
    } catch (e) { return toast(e.message, 'error'); }
    if (!sites.length) return toast('Add a site first', 'error');
    if (t.mode === 'api' && !zones.length) return toast('This API token cannot see any domains. Give it Zone → Zone → Read and DNS → Edit for your domain.', 'error');
    modal(`<h2>Publish a site through "${esc(t.name)}"</h2>
      <form id="route-form">
        <label class="field"><span>Site</span><select name="siteId" id="rt-site">${sites.map((s) => `<option value="${esc(s.id)}" data-slug="${esc(s.slug)}" ${s.id === opts.siteId ? 'selected' : ''}>${esc(s.name)} (/${esc(s.slug)}/)</option>`).join('')}</select></label>
        ${t.mode === 'api' ? `
        <div class="grid2">
          <label class="field"><span>Subdomain</span><input type="text" name="subdomain" id="rt-sub" placeholder="blank = the domain itself"></label>
          <label class="field"><span>Domain</span><select name="zoneId" id="rt-zone">${zones.map((z) => `<option value="${esc(z.id)}" data-name="${esc(z.name)}">${esc(z.name)}</option>`).join('')}</select></label>
        </div>` : `
        <label class="field"><span>Hostname</span><input type="text" name="hostname" id="rt-host" required placeholder="blog.example.com">
          <small>Must match a public hostname you added to this tunnel in the Cloudflare dashboard (service <code>http://localhost:${state.system.hostingPort}</code>).</small></label>`}
        <p>Address: <b id="rt-preview" class="mono"></b></p>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" id="rt-save">Publish</button></div>
      </form>`, {
      onMount: (m, close) => {
        const sub = $('#rt-sub', m);
        const prev = () => {
          let h = '';
          if (t.mode === 'api') {
            const zn = $('#rt-zone', m).selectedOptions[0].dataset.name;
            h = sub.value.trim() ? `${sub.value.trim().toLowerCase()}.${zn}` : zn;
          } else h = $('#rt-host', m).value.trim().toLowerCase();
          $('#rt-preview', m).textContent = h ? `https://${h}` : '';
        };
        if (sub) {
          // default subdomain = the site's slug
          const setDefault = () => { sub.value = $('#rt-site', m).selectedOptions[0].dataset.slug; prev(); };
          $('#rt-site', m).onchange = setDefault;
          $('#rt-zone', m).onchange = prev;
          sub.oninput = prev;
          setDefault();
        } else {
          $('#rt-host', m).oninput = prev;
        }
        $('#route-form', m).onsubmit = async (e) => {
          e.preventDefault();
          const btn = $('#rt-save', m);
          btn.disabled = true;
          try {
            const r = await api('POST', `/api/tunnels/${t.id}/routes`, formData(e.target));
            close();
            if (r.warning) manualDnsModal(r.warning.message, r.warning.record);
            else toast(`Published ${$('#rt-preview', m).textContent}. DNS can take a minute.`, 'ok');
            if (state.page === 'tunnels') renderTunnels(await api('GET', '/api/tunnels'));
            if (state.page === 'sites') renderSiteList(await api('GET', '/api/sites'));
          } catch (ex) { toast(ex.message, 'error'); } finally { btn.disabled = false; }
        };
      },
    });
  }

  const TOKEN_HELP = `Create it at <b>dash.cloudflare.com → My Profile → API Tokens → Create Token → Custom token</b>, and add <b>all three</b> permission rows:<br>
    • <b>Account</b> · Cloudflare Tunnel · Edit<br>
    • <b>Zone</b> · DNS · Edit<br>
    • <b>Zone</b> · Zone · Read<br>
    Under <b>Zone Resources</b> pick <i>Include → All zones</i> (or your domain). DNS is a <b>Zone</b> permission. Account-level "all permissions" does not include it.
    The token is stored encrypted and only used for your tunnels.`;

  function manualDnsModal(message, rec) {
    modal(`<h2>One DNS record to add</h2>
      <div class="alert warn">${esc(message)}</div>
      <p>Either add this record in <b>Cloudflare → your domain → DNS → Records → Add record</b>:</p>
      <table><tbody>
        <tr><th>Type</th><td class="mono">${esc(rec.type)}</td></tr>
        <tr><th>Name</th><td class="mono">${esc(rec.name)}</td></tr>
        <tr><th>Target</th><td class="mono">${esc(rec.target)} <button class="btn sm" id="cp-target">Copy</button></td></tr>
        <tr><th>Proxy status</th><td>Proxied (orange cloud)</td></tr>
      </tbody></table>
      <p>…or give the API token <b>Zone · DNS · Edit</b> and use <b>Update API token</b> on the Tunnels page. Hive will then create the record itself.</p>
      <div class="modal-foot"><button class="btn primary" data-close>OK</button></div>`, {
      onMount: (m) => { $('#cp-target', m).onclick = () => navigator.clipboard.writeText(rec.target).then(() => toast('Copied', 'ok')); },
    });
  }

  function updateTokenForm(t) {
    modal(`<h2>Update API token: ${esc(t.name)}</h2>
      <div class="alert info small">${TOKEN_HELP}</div>
      <form id="tok-form">
        <label class="field"><span>New Cloudflare API token</span><input type="password" name="apiToken" required autocomplete="off"></label>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" id="tok-save">Save &amp; retry</button></div>
      </form>`, {
      onMount: (m, close) => {
        $('#tok-form', m).onsubmit = async (e) => {
          e.preventDefault();
          const btn = $('#tok-save', m);
          btn.disabled = true;
          try {
            const r = await api('PUT', `/api/tunnels/${t.id}/token`, formData(e.target));
            close();
            if (r.warnings && r.warnings.length) toast('Token saved, but:\n' + r.warnings.join('\n'), 'error');
            else toast('Token saved. Everything is set up.', 'ok');
            if (state.page === 'tunnels') renderTunnels(await api('GET', '/api/tunnels'));
          } catch (ex) { toast(ex.message, 'error'); } finally { btn.disabled = false; }
        };
      },
    });
  }

  // "☁ Publish" on a site card: pick (or create) your tunnel, then choose the hostname
  async function publishSite(site) {
    let tunnels = [];
    try { tunnels = await api('GET', '/api/tunnels'); } catch (e) { return toast(e.message, 'error'); }
    const mine = tunnels.filter((t) => t.userId === state.user.id);
    const usable = mine.length ? mine : tunnels;
    const next = (t) => routeForm(t, { siteId: site.id });
    if (!usable.length) {
      modal(`<h2>Publish "${esc(site.name)}" on your domain</h2>
        <p>Sites are published through a <b>Cloudflare Tunnel</b> on your own Cloudflare account, with no ports or port-forwarding.</p>
        <p class="muted">First connect your Cloudflare account (one time). Then you'll choose the address, e.g. <code>${esc(site.slug)}.yourdomain.com</code>.</p>
        <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go-connect">Connect Cloudflare</button></div>`, {
        onMount: (m, close) => { $('#go-connect', m).onclick = () => { close(); tunnelForm(next); }; },
      });
      return;
    }
    if (usable.length === 1) return next(usable[0]);
    modal(`<h2>Publish "${esc(site.name)}"</h2>
      <label class="field"><span>Through which tunnel?</span><select id="pick-tun">${usable.map((t) =>
        `<option value="${esc(t.id)}">${esc(t.name)}${t.accountName ? ' (' + esc(t.accountName) + ')' : ''}${t.userId !== state.user.id ? ' [' + esc(t.owner) + ']' : ''}</option>`).join('')}</select></label>
      <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="pick-next">Next</button></div>`, {
      onMount: (m, close) => { $('#pick-next', m).onclick = () => { const id = $('#pick-tun', m).value; close(); next(usable.find((t) => t.id === id)); }; },
    });
  }

  function showTunnelLog(t) {
    const m = modal(`<div class="row"><h2 class="grow" style="margin:0">cloudflared — ${esc(t.name)}</h2><button class="btn sm" data-close>Close</button></div>
      <pre class="logbox mono" id="tlog" style="margin-top:12px">Loading…</pre>`, { wide: true });
    const load = async () => {
      if (!document.body.contains(m.el)) return clearInterval(timer);
      try {
        const box = $('#tlog', m.el);
        box.textContent = (await api('GET', `/api/tunnels/${t.id}/log`)) || '(no output yet)';
        box.scrollTop = box.scrollHeight;
      } catch (_) {}
    };
    const timer = setInterval(load, 3000);
    load();
  }

  // ------------------------------------------------------------------ users
  async function pageUsers(el) {
    el.innerHTML = `
      <div class="page-head"><div><h1>Users</h1><p>Local and SSO accounts with their permissions.</p></div>
        <button class="btn primary" id="add-user">+ Add user</button></div>
      <div class="card" id="user-list">Loading…</div>`;
    $('#add-user').onclick = () => userForm();
    loadUsers();
  }

  async function loadUsers() {
    const list = await api('GET', '/api/users');
    $('#user-list').innerHTML = `<table><thead><tr><th>User</th><th>Type</th><th class="hide-sm">Access</th><th class="hide-sm">Last login</th><th></th></tr></thead><tbody>
      ${list.map((u) => `<tr data-id="${esc(u.id)}">
        <td><b>${esc(u.username)}</b>${u.email ? `<div class="muted small">${esc(u.email)}</div>` : ''}</td>
        <td>${u.source === 'sso' ? '<span class="tag">SSO</span>' : '<span class="tag">Local</span>'}${u.disabled ? ' <span class="badge error">disabled</span>' : ''}</td>
        <td class="hide-sm">${u.isAdmin ? '<span class="badge live">Admin</span>' : (u.permissions.length ? u.permissions.map((p) => `<span class="tag">${esc(p)}</span>`).join('') : '<span class="muted">no access</span>')}</td>
        <td class="hide-sm muted">${fmtTime(u.lastLogin)}</td>
        <td style="text-align:right;white-space:nowrap"><button class="btn sm" data-a="edit">Edit</button>${u.id !== state.user.id ? '<button class="btn sm danger" data-a="rm">Delete</button>' : ''}</td>
      </tr>`).join('')}</tbody></table>`;
    $$('#user-list tr[data-id]').forEach((tr) => {
      const u = list.find((x) => x.id === tr.dataset.id);
      $('[data-a=edit]', tr).onclick = () => userForm(u);
      if ($('[data-a=rm]', tr)) $('[data-a=rm]', tr).onclick = async () => {
        if (!(await confirmBox(`Delete user "${u.username}"?`))) return;
        try { await api('DELETE', `/api/users/${u.id}`); loadUsers(); } catch (e) { toast(e.message, 'error'); }
      };
    });
  }

  function permChecks(selected, group = 'permissions') {
    return Object.entries(state.permissions).map(([k, d]) => `
      <label class="check"><input type="checkbox" name="perm_${k}" data-group="${group}" value="${k}" ${selected.includes(k) ? 'checked' : ''}>
      <span><code>${esc(k)}</code> <span class="muted small">— ${esc(d)}</span></span></label>`).join('');
  }

  function userForm(u) {
    const editing = !!u;
    u = u || { permissions: ['sites.view'], source: 'local' };
    modal(`<h2>${editing ? 'Edit user' : 'Add user'}</h2>
      <form id="user-form">
        <label class="field"><span>Username</span><input type="text" name="username" value="${esc(u.username)}" required></label>
        ${u.source === 'local' ? `<label class="field"><span>${editing ? 'Reset password' : 'Password'}</span><input type="password" name="password" ${editing ? 'placeholder="leave blank to keep"' : 'required minlength="8"'} autocomplete="new-password"></label>
        <label class="check"><input type="checkbox" name="mustChangePassword" ${!editing ? 'checked' : ''}> <span>Ask user to change password on next login</span></label>` : '<p class="muted small">SSO account — signs in through your identity provider.</p>'}
        ${state.user.isAdmin ? `<label class="check"><input type="checkbox" name="isAdmin" id="isadmin" ${u.isAdmin ? 'checked' : ''}> <span><b>Administrator</b> — full access to everything</span></label>` : ''}
        ${editing && u.id !== state.user.id ? `<label class="check"><input type="checkbox" name="disabled" ${u.disabled ? 'checked' : ''}> <span>Disabled (cannot sign in)</span></label>` : ''}
        <h3 style="margin-top:14px">Permissions</h3>
        <div id="perms">${permChecks(u.permissions)}</div>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div>
      </form>`, {
      onMount: (m, close) => {
        const adm = $('#isadmin', m);
        const sync = () => { if (adm) $('#perms', m).style.opacity = adm.checked ? .4 : 1; };
        if (adm) adm.onchange = sync;
        sync();
        $('#user-form', m).onsubmit = async (e) => {
          e.preventDefault();
          const body = formData(e.target);
          if (!body.password) delete body.password;
          if (!state.user.isAdmin) delete body.isAdmin;
          try {
            if (editing) await api('PUT', `/api/users/${u.id}`, body);
            else await api('POST', '/api/users', body);
            close();
            loadUsers();
            toast('Saved', 'ok');
          } catch (ex) { toast(ex.message, 'error'); }
        };
      },
    });
  }

  // ------------------------------------------------------------------ settings
  async function pageSettings(el) {
    const s = await api('GET', '/api/settings');
    el.innerHTML = `
      <div class="page-head"><div><h1>Settings</h1></div></div>
      <form id="settings-form">
      <div class="card">
        <h2>General</h2>
        <label class="field"><span>Public URL of this admin panel</span><input type="text" name="publicUrl" value="${esc(s.publicUrl)}" placeholder="https://hive.example.com">
          <small>Used for SSO redirects and webhook URLs. Leave blank to use the address in your browser.</small></label>
        <label class="field"><span>Sites URL</span><input type="text" name="sitesUrl" value="${esc(s.sitesUrl)}" placeholder="e.g. http://192.168.1.50 or https://sites.example.com">
          <small>The address people use to reach your sites. Each site is shown as <code>&lt;Sites URL&gt;/&lt;slug&gt;/</code>. Leave blank to use this server's address with port ${state.system.hostingPublicPort}. Sites published through a Cloudflare tunnel always use their tunnel hostname.</small></label>
        <label class="field"><span>Sites base domain</span><input type="text" name="sitesBaseDomain" value="${esc(s.sitesBaseDomain)}" placeholder="sites.example.com">
          <small>Optional. Every site is also served at <code>&lt;slug&gt;.&lt;base domain&gt;</code> on the shared hosting port (${state.system.hostingPort}) — point a wildcard DNS record / reverse proxy at it.</small></label>
      </div>
      <div class="card">
        <h2>Single sign-on (OpenID Connect)</h2>
        <p class="muted">Works with Authentik, Authelia, Keycloak, Zitadel, Pocket ID, Google, Microsoft Entra, GitLab and other OIDC providers. Local login always stays available.</p>
        <label class="check"><input type="checkbox" name="sso_enabled" ${s.sso.enabled ? 'checked' : ''}> <span><b>Enable SSO login</b></span></label>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>Button label</span><input type="text" name="sso_label" value="${esc(s.sso.label)}"></label>
          <label class="field"><span>Scopes</span><input type="text" name="sso_scopes" value="${esc(s.sso.scopes)}"></label>
        </div>
        <label class="field"><span>Issuer URL</span><input type="text" name="sso_issuer" value="${esc(s.sso.issuer)}" placeholder="https://auth.example.com/application/o/hive/">
          <small>The URL that serves <code>/.well-known/openid-configuration</code>.</small></label>
        <div class="grid2">
          <label class="field"><span>Client ID</span><input type="text" name="sso_clientId" value="${esc(s.sso.clientId)}"></label>
          <label class="field"><span>Client secret</span><input type="password" name="sso_clientSecret" placeholder="${s.sso.hasClientSecret ? '•••••• (saved, blank = keep)' : 'leave blank for public clients'}" autocomplete="off"></label>
        </div>
        <label class="field"><span>Redirect URI (add this in your provider)</span><input type="text" readonly value="${esc(s.ssoRedirectUri)}" class="mono"></label>
        <label class="check"><input type="checkbox" name="sso_autoCreate" ${s.sso.autoCreate ? 'checked' : ''}> <span>Automatically create accounts for new SSO users</span></label>
        <h3 style="margin-top:14px">Default permissions for new SSO users</h3>
        <p class="muted small">New SSO users get only these until an admin changes them in <b>Users</b>. Lowest access (just <code>sites.view</code>) is recommended.</p>
        ${permChecks(s.sso.defaultPermissions, 'sso_defaultPermissions')}
      </div>
      <button class="btn primary">Save settings</button>
      </form>`;
    $('#settings-form').onsubmit = async (e) => {
      e.preventDefault();
      const f = formData(e.target);
      const body = {
        publicUrl: f.publicUrl,
        sitesUrl: f.sitesUrl,
        sitesBaseDomain: f.sitesBaseDomain,
        sso: {
          enabled: f.sso_enabled, label: f.sso_label, scopes: f.sso_scopes, issuer: f.sso_issuer,
          clientId: f.sso_clientId, clientSecret: f.sso_clientSecret, autoCreate: f.sso_autoCreate,
          defaultPermissions: f.sso_defaultPermissions || [],
        },
      };
      try {
        await api('PUT', '/api/settings', body);
        state.system = await api('GET', '/api/system');
        toast('Settings saved', 'ok');
        pageSettings(el);
      } catch (ex) { toast(ex.message, 'error'); }
    };
  }

  // ------------------------------------------------------------------ account
  function pageAccount(el) {
    const u = state.user;
    el.innerHTML = `
      <div class="page-head"><div><h1>My Account</h1></div></div>
      ${u.mustChangePassword ? '<div class="alert warn">You are still using a default/temporary password. Please change it below.</div>' : ''}
      <div class="card"><h2>Username</h2>
        <form id="un-form" class="row"><input type="text" name="username" value="${esc(u.username)}" style="max-width:300px" required><button class="btn primary">Save</button></form>
      </div>
      ${u.source === 'local' ? `<div class="card" style="max-width:520px"><h2>Change password</h2>
        <form id="pw-form">
          <label class="field"><span>Current password</span><input type="password" name="current" required autocomplete="current-password"></label>
          <label class="field"><span>New password</span><input type="password" name="password" required minlength="8" autocomplete="new-password"></label>
          <label class="field"><span>Confirm new password</span><input type="password" name="confirm" required autocomplete="new-password"></label>
          <button class="btn primary">Change password</button>
        </form></div>` : '<div class="card muted">You sign in with SSO, so there is no local password.</div>'}
      <div class="card"><h2>Your permissions</h2>${u.isAdmin ? '<span class="badge live">Administrator</span>' : (u.permissions.map((p) => `<span class="tag">${esc(p)}</span>`).join('') || '<span class="muted">none — ask an admin for access</span>')}</div>`;
    $('#un-form').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('POST', '/api/account/username', formData(e.target)); u.username = formData(e.target).username; toast('Username changed', 'ok'); renderShell(); go('account'); }
      catch (ex) { toast(ex.message, 'error'); }
    };
    if ($('#pw-form')) $('#pw-form').onsubmit = async (e) => {
      e.preventDefault();
      const f = formData(e.target);
      if (f.password !== f.confirm) return toast('Passwords do not match', 'error');
      try { await api('POST', '/api/account/password', f); u.mustChangePassword = false; toast('Password changed', 'ok'); e.target.reset(); go('account'); }
      catch (ex) { toast(ex.message, 'error'); }
    };
  }

  boot();
})();
