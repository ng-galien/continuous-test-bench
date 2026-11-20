const shelf = decodeURIComponent(location.pathname.split('/')[2]);
const table = document.querySelector('#books');
const body = table.querySelector('tbody');
const status = document.querySelector('#status');
const sample = document.querySelector('#sample');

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

async function load(q) {
  const query = q ? `?q=${encodeURIComponent(q)}` : '';
  const response = await fetch(`/api/shelves/${encodeURIComponent(shelf)}/books${query}`);
  const books = await response.json();
  table.hidden = books.length === 0;
  sample.hidden = books.length > 0 || Boolean(q);
  status.textContent = books.length ? `${books.length} livre(s)` : 'Aucun livre';
  renderRows(books);
}

async function search(event) {
  event.preventDefault();
  const q = new FormData(event.target).get('q').trim();
  await load(q);
}

async function fillWithSamples() {
  await fetch(`/api/shelves/${encodeURIComponent(shelf)}/samples`, { method: 'POST' });
  await load();
}

document.querySelector('#search').addEventListener('submit', search);
sample.addEventListener('click', fillWithSamples);
load();
