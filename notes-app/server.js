const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const port = Number(process.env.APP_PORT || 4461);
const pool = new Pool({ database: process.env.APP_DATABASE || 'notes', max: 3 });

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

async function notesOf(carnet) {
  return (await pool.query('select id, text from note where carnet = $1 order by id', [carnet])).rows;
}

async function addNote(carnet, text) {
  return (await pool.query('insert into note (carnet, text) values ($1, $2) returning id, text', [carnet, text])).rows[0];
}

async function page(res, carnet) {
  const notes = await notesOf(carnet);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Carnet ${escapeHtml(carnet)}</title><link rel="stylesheet" href="/static/notes.css"></head><body>
<h1>Carnet ${escapeHtml(carnet)}</h1>
<form method="post"><label for="text">Note</label> <input id="text" name="text" required> <button>Ajouter</button></form>
<ul aria-label="Notes">${notes.map((n) => `<li>${escapeHtml(n.text)}</li>`).join('')}</ul>
</body></html>`);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
  if (url.pathname === '/static/notes.css') {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'notes.css')));
  }
  if (parts[0] === 'carnets' && parts.length === 2) {
    if (req.method === 'GET') return page(res, parts[1]);
    if (req.method === 'POST') {
      const text = new URLSearchParams(await body(req)).get('text')?.trim();
      if (text) await addNote(parts[1], text);
      res.writeHead(303, { location: url.pathname });
      return res.end();
    }
  }
  if (parts[0] === 'api' && parts[1] === 'carnets' && parts[3] === 'notes' && parts.length === 4) {
    if (req.method === 'GET') return sendJson(res, 200, await notesOf(parts[2]));
    if (req.method === 'POST') {
      const text = String(JSON.parse((await body(req)) || '{}').text ?? '').trim();
      if (!text) return sendJson(res, 400, { error: 'Texte attendu.' });
      return sendJson(res, 201, await addNote(parts[2], text));
    }
  }
  sendJson(res, 404, { error: 'Page introuvable.' });
}

pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')).then(() => {
  http
    .createServer((req, res) => route(req, res).catch((error) => (console.error(error), sendJson(res, 500, { error: 'Erreur du serveur.' }))))
    .listen(port, '127.0.0.1', () => console.log(`notes-app listening on http://127.0.0.1:${port}`));
});
