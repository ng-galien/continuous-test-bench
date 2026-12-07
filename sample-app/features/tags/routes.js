const { escapeHtml, sendJson, readJson } = require('../../lib/http');
const { render } = require('../../lib/page');
const { bookExists, bookTags, addTag, removeTag, shelfTags, taggedBooks } = require('./store');

const notFound = { error: 'Livre introuvable.' };

function numeric(value) {
  return /^\d+$/.test(String(value ?? '')) ? Number(value) : undefined;
}

function shelfHref(shelf) {
  return `/shelves/${encodeURIComponent(shelf)}`;
}

function tagHref(shelf, name) {
  return `${shelfHref(shelf)}/tags/${encodeURIComponent(name)}`;
}

function tagsPage(shelf, tags) {
  const items = tags
    .map((tag) => `<li><a href="${escapeHtml(tagHref(shelf, tag.name))}">${escapeHtml(tag.name)}</a> ` +
      `<span class="tags-count">${tag.books} livre${tag.books > 1 ? 's' : ''}</span></li>`)
    .join('\n');
  return {
    name: 'tags',
    title: `Étiquettes — ${shelf}`,
    body: `<h1>Étiquettes de l'étagère ${escapeHtml(shelf)}</h1>
<p id="tags-status" role="status">${tags.length ? `${tags.length} étiquette${tags.length > 1 ? 's' : ''}` : 'Aucune étiquette'}</p>
${tags.length ? `<ul id="shelf-tags" aria-label="Étiquettes de l'étagère">\n${items}\n</ul>` : ''}
<p><a href="${escapeHtml(shelfHref(shelf))}">Retour à l'étagère</a></p>`,
  };
}

function taggedPage(shelf, name, books) {
  const rows = books
    .map((book) => `<tr><td><a href="/books/${book.id}">${escapeHtml(book.title)}</a></td><td>${escapeHtml(book.author)}</td></tr>`)
    .join('\n');
  return {
    name: 'tag',
    title: `Étiquette ${name} — ${shelf}`,
    body: `<h1>Livres étiquetés « ${escapeHtml(name)} »</h1>
<p id="tag-status" role="status">${books.length ? `${books.length} livre${books.length > 1 ? 's' : ''}` : 'Aucun livre'}</p>
${books.length ? `<table id="tagged-books">
<thead><tr><th scope="col">Titre</th><th scope="col">Écrit par</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>` : ''}
<p><a href="${escapeHtml(`${shelfHref(shelf)}/tags`)}">Toutes les étiquettes</a></p>
<p><a href="${escapeHtml(shelfHref(shelf))}">Retour à l'étagère</a></p>`,
  };
}

module.exports = {
  routes: {
    'GET /shelves/:shelf/tags': async ({ res, params }) => render(res, tagsPage(params.shelf, await shelfTags(params.shelf))),
    'GET /shelves/:shelf/tags/:tag': async ({ res, params }) =>
      render(res, taggedPage(params.shelf, params.tag, await taggedBooks(params.shelf, params.tag))),
    'GET /api/books/:id/tags': async ({ res, params }) => {
      const id = numeric(params.id);
      if (!id || !(await bookExists(id))) return sendJson(res, 404, notFound);
      return sendJson(res, 200, { tags: await bookTags(id) });
    },
    'POST /api/books/:id/tags': async ({ req, res, params }) => {
      const id = numeric(params.id);
      const name = String((await readJson(req)).name ?? '').trim();
      if (!name) return sendJson(res, 422, { errors: ["Le nom de l'étiquette est obligatoire."] });
      if (!id || !(await bookExists(id))) return sendJson(res, 404, notFound);
      if (!(await addTag(id, name))) return sendJson(res, 409, { errors: [`L'étiquette « ${name} » est déjà posée sur ce livre.`] });
      return sendJson(res, 201, { tags: await bookTags(id) });
    },
    'DELETE /api/books/:id/tags': async ({ req, res, params }) => {
      const id = numeric(params.id);
      const name = String((await readJson(req)).name ?? '').trim();
      if (!id || !name || !(await removeTag(id, name))) return sendJson(res, 404, { error: 'Étiquette introuvable.' });
      return sendJson(res, 200, { tags: await bookTags(id) });
    },
  },
  links: [{ slot: 'shelf', label: 'Étiquettes', href: ({ shelf }) => `${shelfHref(shelf)}/tags` }],
  scripts: [{ page: 'book', src: 'tags.js' }],
};
