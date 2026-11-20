const article = document.querySelector('#book');

function button(label, className) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  if (className) element.className = className;
  return element;
}

const section = document.createElement('section');
section.id = 'book-delete';
const start = button('Supprimer', 'book-delete-danger');
const confirmation = document.createElement('div');
confirmation.setAttribute('role', 'group');
confirmation.setAttribute('aria-label', 'Confirmer la suppression');
confirmation.hidden = true;
const question = document.createElement('p');
question.textContent = 'Supprimer définitivement ce livre ?';
const confirmButton = button('Confirmer la suppression', 'book-delete-danger');
const cancelButton = button('Annuler', 'book-delete-secondary');
const failure = document.createElement('p');
failure.setAttribute('role', 'alert');
confirmation.append(question, confirmButton, cancelButton, failure);
section.append(start, confirmation);

start.addEventListener('click', () => {
  start.hidden = true;
  confirmation.hidden = false;
});

cancelButton.addEventListener('click', () => {
  confirmation.hidden = true;
  failure.textContent = '';
  start.hidden = false;
});

confirmButton.addEventListener('click', async () => {
  const response = await fetch(`/api/books/${article.dataset.id}`, { method: 'DELETE' });
  if (response.ok) {
    const { shelf } = await response.json();
    location.assign(`/shelves/${encodeURIComponent(shelf)}`);
    return;
  }
  failure.textContent = 'Suppression impossible.';
});

document.querySelector('main').append(section);
