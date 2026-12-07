const article = document.querySelector('#book');
const id = article.dataset.id;

const style = document.createElement('style');
style.textContent = `
#tags { margin-top: 1.5rem; }
#tags h2 { font-size: 1.15rem; }
#tags .tags-errors { color: #b42318; margin: 0; padding-left: 1.2rem; }
#tags .tags-list { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.4rem; }
#tags .tags-list li { display: inline-flex; align-items: center; gap: 0.4rem; background: #fff; border: 1px solid #d9e2ec; border-radius: 4px; padding: 0.2rem 0.3rem 0.2rem 0.6rem; }
#tags .tags-remove { padding: 0.1rem 0.5rem; border-color: #9fb3c8; background: #fff; color: #1f2933; }
#tags .tags-empty { color: #52606d; }
`;
document.head.append(style);

const section = document.createElement('section');
section.id = 'tags';
section.setAttribute('aria-labelledby', 'tags-title');

const title = document.createElement('h2');
title.id = 'tags-title';
title.textContent = 'Étiquettes';

const list = document.createElement('ul');
list.className = 'tags-list';
list.setAttribute('aria-label', 'Étiquettes du livre');

const empty = document.createElement('p');
empty.className = 'tags-empty';
empty.textContent = 'Aucune étiquette.';

const form = document.createElement('form');
form.id = 'tag-form';
form.noValidate = true;
const label = document.createElement('label');
label.htmlFor = 'tag-name';
label.textContent = 'Nouvelle étiquette';
const input = document.createElement('input');
input.id = 'tag-name';
input.name = 'name';
const errors = document.createElement('ul');
errors.className = 'tags-errors';
errors.setAttribute('role', 'alert');
const submit = document.createElement('button');
submit.type = 'submit';
submit.textContent = "Ajouter l'étiquette";
form.append(label, input, errors, submit);

section.append(title, list, empty, form);
document.querySelector('main').append(section);

function showErrors(messages) {
  errors.replaceChildren(
    ...messages.map((message) => {
      const item = document.createElement('li');
      item.textContent = message;
      return item;
    }),
  );
}

function tagItem(name) {
  const item = document.createElement('li');
  const text = document.createElement('span');
  text.textContent = name;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tags-remove';
  remove.textContent = 'Retirer';
  remove.setAttribute('aria-label', `Retirer l'étiquette « ${name} »`);
  remove.addEventListener('click', () => removeTag(name));
  item.append(text, remove);
  return item;
}

function renderTags(tags) {
  list.replaceChildren(...tags.map(tagItem));
  empty.hidden = tags.length > 0;
}

async function removeTag(name) {
  const response = await fetch(`/api/books/${id}/tags`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!response.ok) {
    showErrors(['Retrait impossible.']);
    return;
  }
  showErrors([]);
  renderTags((await response.json()).tags);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const response = await fetch(`/api/books/${id}/tags`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: input.value }),
  });
  const result = await response.json();
  if (!response.ok) {
    showErrors(result.errors || [result.error || 'Enregistrement impossible.']);
    input.focus();
    return;
  }
  showErrors([]);
  input.value = '';
  renderTags(result.tags);
});

async function load() {
  const response = await fetch(`/api/books/${id}/tags`);
  if (!response.ok) {
    section.hidden = true;
    return;
  }
  renderTags((await response.json()).tags);
}

load();
