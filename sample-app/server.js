const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pool, migrate } = require('./db');

const port = Number(process.env.APP_PORT || 4460);
const publicDir = path.join(__dirname, 'public');

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function page(title, body, script) {
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/static/style.css">
</head>
<body>
<main>
${body}
</main>
<script type="module" src="/static/${script}"></script>
</body>
</html>`;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function listPage(shelf) {
  return page(
    `Étagère ${shelf}`,
    `<h1>Étagère ${escapeHtml(shelf)}</h1>
<nav><a href="/shelves/${encodeURIComponent(shelf)}/new">Ajouter un livre</a></nav>
<form id="search" role="search">
<label for="q">Rechercher un titre</label>
<input id="q" name="q" type="search">
<button type="submit">Rechercher</button>
</form>
<p id="status" role="status"></p>
<button id="sample" type="button" hidden>Remplir avec des exemples</button>
<table id="books" hidden>
<thead><tr><th scope="col">Titre</th><th scope="col">Écrit par</th></tr></thead>
<tbody></tbody>
</table>`,
    'list.js',
  );
}

function formPage(shelf) {
  return page(
    'Nouveau livre',
    `<h1>Nouveau livre</h1>
<form id="book-form" data-shelf="${escapeHtml(shelf)}" novalidate>
<label for="title">Titre</label>
<input id="title" name="title">
<label for="author">Auteur</label>
<input id="author" name="author">
<label for="isbn">ISBN</label>
<input id="isbn" name="isbn">
<ul id="errors" role="alert"></ul>
<button type="submit">Enregistrer</button>
</form>
<p><a href="/shelves/${encodeURIComponent(shelf)}">Retour à l'étagère</a></p>`,
    'form.js',
  );
}

function detailPage(id) {
  const consulted = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  return page(
    'Livre',
    `<article id="book" data-id="${escapeHtml(id)}">
<h1>Livre</h1>
<dl></dl>
</article>
<p id="consulted">Consulté le ${escapeHtml(consulted)}</p>`,
    'detail.js',
  );
}

async function listBooks(shelf, q) {
  if (q) {
    const pattern = `%${q.trim()}%`;
    const result = await pool.query(
      'select id, title, author from book where shelf = $1 and title ilike $2 order by title',
      [shelf, pattern],
    );
    return result.rows;
  }
  const result = await pool.query('select id, title, author from book where shelf = $1 order by title', [shelf]);
  return result.rows;
}

function validateBook(input) {
  const errors = [];
  if (!input.title || !String(input.title).trim()) errors.push('Le titre est obligatoire.');
  if (!input.author || !String(input.author).trim()) errors.push("L'auteur est obligatoire.");
  return errors;
}

async function createBook(shelf, input) {
  const result = await pool.query(
    'insert into book (shelf, title, author, isbn) values ($1, $2, $3, $4) returning id',
    [shelf, String(input.title).trim(), String(input.author).trim(), input.isbn ? String(input.isbn).trim() : null],
  );
  return result.rows[0].id;
}

const samples = [
  ['Dune', 'Frank Herbert', '978-2-266-32083-2'],
  ['Fondation', 'Isaac Asimov', '978-2-07-036053-4'],
  ['Hypérion', 'Dan Simmons', '978-2-266-11155-3'],
];

async function seedShelf(shelf) {
  const values = samples.map((_, i) => `($1, $${i * 3 + 2}, $${i * 3 + 3}, $${i * 3 + 4})`).join(', ');
  await pool.query(`insert into book (shelf, title, author, isbn) values ${values}`, [shelf, ...samples.flat()]);
  return samples.length;
}

async function getBook(id) {
  const result = await pool.query('select id, shelf, title, author, isbn from book where id = $1', [id]);
  return result.rows[0];
}

function serveStatic(res, name) {
  const file = path.join(publicDir, path.basename(name));
  if (!fs.existsSync(file)) {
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
  if (parts[0] === 'static' && parts.length === 2) return serveStatic(res, parts[1]);
  if (parts[0] === 'shelves' && parts.length === 2) return sendHtml(res, listPage(parts[1]));
  if (parts[0] === 'shelves' && parts[2] === 'new') return sendHtml(res, formPage(parts[1]));
  if (parts[0] === 'books' && parts.length === 2) return sendHtml(res, detailPage(parts[1]));

  if (parts[0] === 'api' && parts[1] === 'shelves' && parts[3] === 'books') {
    if (req.method === 'GET') return sendJson(res, 200, await listBooks(parts[2], url.searchParams.get('q')));
    if (req.method === 'POST') {
      const input = await readJson(req);
      const errors = validateBook(input);
      if (errors.length) return sendJson(res, 422, { errors });
      return sendJson(res, 201, { id: await createBook(parts[2], input) });
    }
  }
  if (parts[0] === 'api' && parts[1] === 'shelves' && parts[3] === 'samples' && req.method === 'POST') {
    return sendJson(res, 201, { created: await seedShelf(parts[2]) });
  }
  if (parts[0] === 'api' && parts[1] === 'books' && parts.length === 3) {
    const book = await getBook(parts[2]);
    return book ? sendJson(res, 200, book) : sendJson(res, 404, { error: 'Livre introuvable.' });
  }

  sendJson(res, 404, { error: 'Page introuvable.' });
}

async function main() {
  await migrate();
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
