const article = document.querySelector('#book');
const list = article.querySelector('dl');

function field(label, value) {
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  description.textContent = value;
  return [term, description];
}

function backLink(shelf) {
  const paragraph = document.createElement('p');
  const link = document.createElement('a');
  link.href = `/shelves/${encodeURIComponent(shelf)}`;
  link.textContent = "Retour à l'étagère";
  paragraph.append(link);
  return paragraph;
}

async function load() {
  const response = await fetch(`/api/books/${article.dataset.id}`);
  if (!response.ok) {
    article.querySelector('h1').textContent = 'Livre introuvable';
    return;
  }
  const book = await response.json();
  article.querySelector('h1').textContent = book.title;
  list.replaceChildren(...field('Titre', book.title), ...field('Auteur', book.author), ...field('ISBN', book.isbn || '—'));
  article.after(backLink(book.shelf));
}

load();
