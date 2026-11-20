const article = document.querySelector('#book');

const style = document.createElement('style');
style.textContent = `
#book-delete { margin-top: 1.5rem; }
#book-delete p { margin: 0 0 0.5rem; }
#book-delete button { margin-right: 0.5rem; }
#book-delete .book-delete-danger { border-color: #b42318; background: #b42318; }
#book-delete .book-delete-secondary { border-color: #9fb3c8; background: #fff; color: #1f2933; }
#book-delete [role="alert"] { color: #b42318; }
`;
document.head.append(style);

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
