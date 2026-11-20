const shelf = decodeURIComponent(location.pathname.split('/')[2]);
const table = document.querySelector('#books');
const body = table.querySelector('tbody');
const status = document.querySelector('#status');
const sample = document.querySelector('#sample');
const input = document.querySelector('#q');
const pages = document.querySelector('#pages');
const previous = document.querySelector('#previous');
const next = document.querySelector('#next');
const position = document.querySelector('#page-position');

function readState() {
  const params = new URLSearchParams(location.search);
  return {
    q: (params.get('q') || '').trim(),
    tri: params.get('tri') === 'auteur' ? 'auteur' : 'titre',
    sens: params.get('sens') === 'desc' ? 'desc' : 'asc',
    page: Math.max(1, Number.parseInt(params.get('page'), 10) || 1),
  };
}

let state = readState();

function query(current) {
  const params = new URLSearchParams();
  if (current.q) params.set('q', current.q);
  if (current.tri !== 'titre') params.set('tri', current.tri);
  if (current.sens !== 'asc') params.set('sens', current.sens);
  if (current.page > 1) params.set('page', String(current.page));
  const text = params.toString();
  return text ? `?${text}` : '';
}

function renderRows(books) {
  body.replaceChildren(
    ...books.map((book) => {
      const row = document.createElement('tr');
      const title = document.createElement('td');
      const link = document.createElement('a');
      link.href = `/books/${book.id}`;
      link.textContent = book.title;
      title.append(link);
      const author = document.createElement('td');
      author.textContent = book.author;
      row.append(title, author);
      return row;
    }),
  );
}

function renderSort() {
  for (const header of table.querySelectorAll('th[data-sort]')) {
    const active = header.dataset.sort === state.tri;
    header.querySelector('.shelf-sens')?.remove();
    if (active) {
      header.setAttribute('aria-sort', state.sens === 'asc' ? 'ascending' : 'descending');
      const mark = document.createElement('span');
      mark.className = 'shelf-sens';
      mark.textContent = state.sens === 'asc' ? '▲' : '▼';
      header.append(mark);
    } else {
      header.removeAttribute('aria-sort');
    }
  }
}

function renderPages(result) {
  pages.hidden = result.pages <= 1;
  position.textContent = `Page ${result.page} sur ${result.pages}`;
  previous.disabled = result.page <= 1;
  next.disabled = result.page >= result.pages;
}

async function load() {
  const response = await fetch(`/api/shelves/${encodeURIComponent(shelf)}/books${query(state)}`);
  const result = await response.json();
  state.page = result.page;
  const address = `${location.pathname}${query(state)}`;
  if (address !== `${location.pathname}${location.search}`) history.replaceState(null, '', address);
  input.value = state.q;
  table.hidden = result.total === 0;
  sample.hidden = result.total > 0 || Boolean(state.q);
  status.textContent = result.total ? `${result.total} livre(s)` : 'Aucun livre';
  renderSort();
  renderRows(result.books);
  renderPages(result);
}

function go(change) {
  state = { ...state, ...change };
  history.pushState(null, '', `${location.pathname}${query(state)}`);
  return load();
}

function search(event) {
  event.preventDefault();
  return go({ q: new FormData(event.target).get('q').trim(), page: 1 });
}

function sortBy(event) {
  const tri = event.target.closest('th').dataset.sort;
  const sens = tri === state.tri && state.sens === 'asc' ? 'desc' : 'asc';
  return go({ tri, sens, page: 1 });
}

async function fillWithSamples() {
  await fetch(`/api/shelves/${encodeURIComponent(shelf)}/samples`, { method: 'POST' });
  await load();
}

document.querySelector('#search').addEventListener('submit', search);
for (const button of table.querySelectorAll('.shelf-sort')) button.addEventListener('click', sortBy);
previous.addEventListener('click', () => go({ page: state.page - 1 }));
next.addEventListener('click', () => go({ page: state.page + 1 }));
sample.addEventListener('click', fillWithSamples);
window.addEventListener('popstate', () => {
  state = readState();
  load();
});
load();
