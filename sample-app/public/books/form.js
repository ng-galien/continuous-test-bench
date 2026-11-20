const form = document.querySelector('#book-form');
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
  const response = await fetch(`/api/shelves/${encodeURIComponent(form.dataset.shelf)}/books`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (response.status === 201) {
    location.assign(`/books/${result.id}`);
    return;
  }
  showErrors(result.errors || ['Enregistrement impossible.']);
}

form.addEventListener('submit', submit);
