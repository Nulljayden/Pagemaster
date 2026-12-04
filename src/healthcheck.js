// Container health check (no curl/wget needed): exits 0 when the admin API answers.
const http = require('http');

const port = process.env.HIVE_ADMIN_PORT || process.env.ADMIN_PORT || 38080;
const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 4000 }, (res) => {
  process.exit(res.statusCode === 200 ? 0 : 1);
});
req.on('timeout', () => { req.destroy(); process.exit(1); });
req.on('error', () => process.exit(1));
