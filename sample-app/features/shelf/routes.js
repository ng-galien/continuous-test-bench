const { pool } = require('../../db');
const { escapeHtml, sendJson } = require('../../lib/http');
const { nav, render } = require('../../lib/page');

const pageSize = 10;
const columns = { titre: 'title', auteur: 'author' };

function listPage(shelf) {
  return {
    name: 'shelf',
    title: `Étagère ${shelf}`,
    body: `<h1>Étagère ${escapeHtml(shelf)}</h1>
${nav('shelf', { shelf })}
<form id="search" role="search">
<label for="q">Rechercher un titre ou un auteur</label>
<input id="q" name="q" type="search">
<button type="submit">Rechercher</button>
</form>
<p id="status" role="status"></p>
<button id="sample" type="button" hidden>Remplir avec des exemples</button>
<table id="books" hidden>
<thead><tr>
<th scope="col" data-sort="titre"><button type="button" class="shelf-sort">Titre</button></th>
<th scope="col" data-sort="auteur"><button type="button" class="shelf-sort">Écrit par</button></th>
</tr></thead>
<tbody></tbody>
</table>
<nav id="pages" aria-label="Pages" hidden>
<button id="previous" type="button">Page précédente</button>
<span id="page-position"></span>
<button id="next" type="button">Page suivante</button>
</nav>`,
    script: '/static/shelf/list.js',
  };
}

function listOptions(searchParams) {
  const sort = columns[searchParams.get('tri')] ? searchParams.get('tri') : 'titre';
  const descending = searchParams.get('sens') === 'desc';
  const page = Math.max(1, Number.parseInt(searchParams.get('page'), 10) || 1);
  const q = (searchParams.get('q') || '').trim();
  return { sort, descending, page, q };
}

async function listBooks(shelf, { sort, descending, page, q }) {
  const filter = q ? 'and (title ilike $2 or author ilike $2)' : '';
  const args = q ? [shelf, `%${q}%`] : [shelf];
  const count = await pool.query(`select count(*)::int as total from book where shelf = $1 ${filter}`, args);
  const total = count.rows[0].total;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pages);
  const direction = descending ? 'desc' : 'asc';
  const column = columns[sort];
  const result = await pool.query(
    `select id, title, author from book where shelf = $1 ${filter}
     order by ${column} ${direction}, ${column === 'title' ? 'author' : 'title'} ${direction}, id
     limit ${pageSize} offset ${(current - 1) * pageSize}`,
    args,
  );
  return { books: result.rows, total, page: current, pages, sort, sens: direction };
}

const samples = [
  ['Dune', 'Frank Herbert', '978-2-266-32083-2'],
  ['Fondation', 'Isaac Asimov', '978-2-07-036053-4'],
  ['Hypérion', 'Dan Simmons', '978-2-266-11155-3'],
  ['Les Robots', 'Isaac Asimov', null],
  ['Neuromancien', 'William Gibson', null],
  ['La Main gauche de la nuit', 'Ursula K. Le Guin', null],
  ['Les Dépossédés', 'Ursula K. Le Guin', null],
  ['Chroniques martiennes', 'Ray Bradbury', null],
  ['Fahrenheit 451', 'Ray Bradbury', null],
  ['Solaris', 'Stanisław Lem', null],
  ['Ubik', 'Philip K. Dick', null],
  ['Le Problème à trois corps', 'Liu Cixin', null],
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
      sendJson(res, 200, await listBooks(params.shelf, listOptions(url.searchParams))),
    'POST /api/shelves/:shelf/samples': async ({ res, params }) =>
      sendJson(res, 201, { created: await seedShelf(params.shelf) }),
  },
};
