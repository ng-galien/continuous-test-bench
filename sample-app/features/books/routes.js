const { pool } = require('../../db');
const { escapeHtml, sendJson, readJson } = require('../../lib/http');
const { nav, render } = require('../../lib/page');

function formPage(shelf) {
  return {
    name: 'book-new',
    title: 'Nouveau livre',
    body: `<h1>Nouveau livre</h1>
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
    script: '/static/books/form.js',
  };
}

function detailPage(id) {
  const consulted = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  return {
    name: 'book',
    title: 'Livre',
    body: `<article id="book" data-id="${escapeHtml(id)}">
<h1>Livre</h1>
<dl></dl>
</article>
<p id="consulted">Consulté le ${escapeHtml(consulted)}</p>
${nav('book', { id })}`,
    script: '/static/books/detail.js',
  };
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

async function getBook(id) {
  const result = await pool.query('select id, shelf, title, author, isbn from book where id = $1', [id]);
  return result.rows[0];
}

module.exports = {
  routes: {
    'GET /shelves/:shelf/new': ({ res, params }) => render(res, formPage(params.shelf)),
    'GET /books/:id': ({ res, params }) => render(res, detailPage(params.id)),
    'POST /api/shelves/:shelf/books': async ({ req, res, params }) => {
      const input = await readJson(req);
      const errors = validateBook(input);
      if (errors.length) return sendJson(res, 422, { errors });
      return sendJson(res, 201, { id: await createBook(params.shelf, input) });
    },
    'GET /api/books/:id': async ({ res, params }) => {
      const book = await getBook(params.id);
      return book ? sendJson(res, 200, book) : sendJson(res, 404, { error: 'Livre introuvable.' });
    },
  },
  links: [{ slot: 'shelf', label: 'Ajouter un livre', href: ({ shelf }) => `/shelves/${encodeURIComponent(shelf)}/new` }],
};
