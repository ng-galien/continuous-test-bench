const { pool } = require('../../db');
const { escapeHtml, sendJson, readJson } = require('../../lib/http');
const { render } = require('../../lib/page');

function editPage(book) {
  const value = (v) => escapeHtml(v ?? '');
  return {
    name: 'book-edit',
    title: 'Modifier le livre',
    body: `<h1>Modifier le livre</h1>
<form id="book-edit-form" data-id="${escapeHtml(book.id)}" novalidate>
<label for="title">Titre</label>
<input id="title" name="title" value="${value(book.title)}">
<label for="author">Auteur</label>
<input id="author" name="author" value="${value(book.author)}">
<label for="isbn">ISBN</label>
<input id="isbn" name="isbn" value="${value(book.isbn)}">
<ul id="errors" role="alert"></ul>
<button type="submit">Enregistrer</button>
</form>
<p><a href="/books/${encodeURIComponent(book.id)}">Retour au livre</a></p>`,
    script: '/static/book-edit/edit.js',
  };
}

function missingPage(res) {
  render(res, { name: 'book-edit', title: 'Livre introuvable', body: '<h1>Livre introuvable</h1>' });
}

function validateBook(input) {
  const errors = [];
  if (!input.title || !String(input.title).trim()) errors.push('Le titre est obligatoire.');
  if (!input.author || !String(input.author).trim()) errors.push("L'auteur est obligatoire.");
  return errors;
}

function validId(id) {
  return /^\d+$/.test(id);
}

async function getBook(id) {
  const result = await pool.query('select id, shelf, title, author, isbn from book where id = $1', [id]);
  return result.rows[0];
}

async function updateBook(id, input) {
  const isbn = input.isbn && String(input.isbn).trim() ? String(input.isbn).trim() : null;
  const result = await pool.query(
    'update book set title = $2, author = $3, isbn = $4 where id = $1 returning id',
    [id, String(input.title).trim(), String(input.author).trim(), isbn],
  );
  return result.rowCount > 0;
}

async function deleteBook(id) {
  const result = await pool.query('delete from book where id = $1 returning shelf', [id]);
  return result.rows[0];
}

module.exports = {
  routes: {
    'GET /books/:id/edit': async ({ res, params }) => {
      const book = validId(params.id) ? await getBook(params.id) : null;
      return book ? render(res, editPage(book)) : missingPage(res);
    },
    'PUT /api/books/:id': async ({ req, res, params }) => {
      if (!validId(params.id)) return sendJson(res, 404, { errors: ['Livre introuvable.'] });
      const input = await readJson(req);
      const errors = validateBook(input);
      if (errors.length) return sendJson(res, 422, { errors });
      return (await updateBook(params.id, input))
        ? sendJson(res, 200, { id: Number(params.id) })
        : sendJson(res, 404, { errors: ['Livre introuvable.'] });
    },
    'DELETE /api/books/:id': async ({ res, params }) => {
      const deleted = validId(params.id) ? await deleteBook(params.id) : null;
      return deleted ? sendJson(res, 200, { shelf: deleted.shelf }) : sendJson(res, 404, { errors: ['Livre introuvable.'] });
    },
  },
  links: [{ slot: 'book', label: 'Modifier', href: ({ id }) => `/books/${encodeURIComponent(id)}/edit` }],
  scripts: [{ page: 'book', src: 'delete.js' }],
};
