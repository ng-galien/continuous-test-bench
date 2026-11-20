const form = document.querySelector('#book-edit-form');
const errors = document.querySelector('#errors');

function showErrors(messages) {
  errors.replaceChildren(
    ...messages.map((message) => {
      const item = document.createElement('li');
      item.textContent = message;
      return item;
    }),
  );
}

async function submit(event) {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const response = await fetch(`/api/books/${form.dataset.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (response.ok) {
    location.assign(`/books/${form.dataset.id}`);
    return;
  }
  showErrors(result.errors || ['Enregistrement impossible.']);
}

form.addEventListener('submit', submit);
