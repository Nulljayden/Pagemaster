// Web terminal over WebSocket (xterm.js in the browser, node-pty here).
// /ws/terminal            the browser, logged in with a session cookie
// /ws/terminal?node=<id>  a shell on another cluster node (proxied by the primary)
// /cluster/v1/terminal    the proxied connection arriving at that node (signed)
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const cookieParser = require('cookie-parser');
const config = require('./config');
const auth = require('./auth');
const cluster = require('./cluster');

const wss = new WebSocketServer({ noServer: true });
const parseCookies = cookieParser();

function deny(socket, code = '403 Forbidden') {
  try { socket.write(`HTTP/1.1 ${code}\r\n\r\n`); } catch (_) {}
  socket.destroy();
}

// Returns true if it handled the upgrade
function handleUpgrade(req, socket, head) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/cluster/v1/terminal') {
    const v = cluster.verify(req, req.url);
    if (!v || !auth.can(v.user, 'terminal')) { deny(socket); return true; }
    wss.handleUpgrade(req, socket, head, (ws) => session(ws, v.user));
    return true;
  }
  if (url.pathname !== '/ws/terminal') return false;
  // Reject cross-site WebSocket connections
  const origin = req.headers.origin;
  try {
    if (!origin || new URL(origin).host !== req.headers.host) { deny(socket); return true; }
  } catch (_) { deny(socket); return true; }
  parseCookies(req, {}, () => {
    const user = auth.userFromToken(req.cookies && req.cookies[auth.COOKIE]);
    if (!auth.can(user, 'terminal')) return deny(socket);
    const node = url.searchParams.get('node');
    if (node && node !== cluster.selfId()) {
      try { cluster.terminalProxy(req, socket, head, node, auth.publicUser(user)); } catch (e) { deny(socket, `${e.status || 502} ${e.message}`); }
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => session(ws, user));
  });
  return true;
}

function session(ws, user) {
  const term = pty.spawn(config.SHELL, ['-l'], {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: config.SITES_DIR,
    env: { ...process.env, TERM: 'xterm-256color', HIVE_USER: user.username },
  });
  console.log(`[terminal] opened by ${user.username}`);
  term.onData((d) => { if (ws.readyState === 1) ws.send(d); });
  term.onExit(() => { try { ws.close(); } catch (_) {} });
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
    if (msg.type === 'input' && typeof msg.data === 'string') term.write(msg.data);
    else if (msg.type === 'resize') {
      const cols = Math.max(10, Math.min(500, msg.cols | 0));
      const rows = Math.max(5, Math.min(200, msg.rows | 0));
      try { term.resize(cols, rows); } catch (_) {}
    }
  });
  ws.on('close', () => { try { term.kill(); } catch (_) {} });
}

module.exports = { handleUpgrade };
