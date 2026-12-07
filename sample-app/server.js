const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { migrate } = require('./db');
const { sendJson } = require('./lib/http');
const features = require('./lib/features');

const port = Number(process.env.APP_PORT || 4460);
const publicDir = path.join(__dirname, 'public');

function serveStatic(res, parts) {
  if (parts.some((part) => part.startsWith('.') || part.includes('/') || part.includes('\\'))) return sendJson(res, 404, {});
  const file = path.join(publicDir, ...parts);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    res.end();
    return;
  }
  const type = file.endsWith('.css') ? 'text/css' : 'text/javascript';
  res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(fs.readFileSync(file));
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

  if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  if (parts[0] === 'static' && (parts.length === 2 || parts.length === 3)) return serveStatic(res, parts.slice(1));

  await features.sync();
  const found = features.match(req.method, url.pathname);
  if (found) return found.route.handler({ req, res, params: found.params, url });

  sendJson(res, 404, { error: 'Page introuvable.' });
}

async function main() {
  await migrate();
  await features.sync();
  http
    .createServer((req, res) => {
      route(req, res).catch((error) => {
        console.error(error);
        if (!res.headersSent) sendJson(res, 500, { error: 'Erreur interne.' });
      });
    })
    .listen(port, '127.0.0.1', () => console.log(`sample-app listening on http://127.0.0.1:${port}`));
}

main();
