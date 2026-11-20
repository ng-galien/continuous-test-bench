const { pool } = require('../../db');
const { escapeHtml, sendJson } = require('../../lib/http');
const { nav, render } = require('../../lib/page');

function listPage(shelf) {
  return {
    name: 'shelf',
    title: `Étagère ${shelf}`,
    body: `<h1>Étagère ${escapeHtml(shelf)}</h1>
${nav('shelf', { shelf })}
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
    script: '/static/shelf/list.js',
  };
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

module.exports = {
  routes: {
    'GET /shelves/:shelf': ({ res, params }) => render(res, listPage(params.shelf)),
    'GET /api/shelves/:shelf/books': async ({ res, params, url }) =>
      sendJson(res, 200, await listBooks(params.shelf, url.searchParams.get('q'))),
    'POST /api/shelves/:shelf/samples': async ({ res, params }) =>
      sendJson(res, 201, { created: await seedShelf(params.shelf) }),
  },
};
