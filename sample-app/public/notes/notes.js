const article = document.querySelector('#book');
const id = article.dataset.id;

const style = document.createElement('style');
style.textContent = `
#notes { margin-top: 1.5rem; }
#notes h2 { font-size: 1.15rem; }
#notes textarea { padding: 0.35rem; border: 1px solid #9fb3c8; border-radius: 4px; font: inherit; }
#notes .notes-errors { color: #b42318; margin: 0; padding-left: 1.2rem; }
#notes .notes-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
#notes .notes-list li { background: #fff; border: 1px solid #d9e2ec; border-radius: 4px; padding: 0.5rem 0.75rem; }
#notes .notes-list p { margin: 0 0 0.3rem; white-space: pre-wrap; }
#notes .notes-list time { color: #52606d; font-size: 0.875rem; margin-right: 0.75rem; }
#notes .notes-remove { padding: 0.2rem 0.6rem; border-color: #9fb3c8; background: #fff; color: #1f2933; }
#notes .notes-empty { color: #52606d; }
`;
document.head.append(style);

const section = document.createElement('section');
section.id = 'notes';
section.setAttribute('aria-labelledby', 'notes-title');

const title = document.createElement('h2');
title.id = 'notes-title';
title.textContent = 'Notes de lecture';

const form = document.createElement('form');
form.id = 'note-form';
form.noValidate = true;
const label = document.createElement('label');
label.htmlFor = 'note-text';
label.textContent = 'Nouvelle note';
const input = document.createElement('textarea');
input.id = 'note-text';
input.name = 'text';
input.rows = 3;
const errors = document.createElement('ul');
errors.className = 'notes-errors';
errors.setAttribute('role', 'alert');
const submit = document.createElement('button');
submit.type = 'submit';
submit.textContent = 'Ajouter la note';
form.append(label, input, errors, submit);

const list = document.createElement('ol');
list.className = 'notes-list';
list.setAttribute('aria-label', 'Notes du livre');

const empty = document.createElement('p');
empty.className = 'notes-empty';
empty.textContent = 'Aucune note.';

section.append(title, form, list, empty);
document.querySelector('main').append(section);

function formatDate(value) {
  return new Date(value).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
}

function showErrors(messages) {
  errors.replaceChildren(
    ...messages.map((message) => {
      const item = document.createElement('li');
      item.textContent = message;
      return item;
    }),
  );
}

function noteItem(note) {
  const item = document.createElement('li');
  const text = document.createElement('p');
  text.textContent = note.text;
  const date = document.createElement('time');
  date.dateTime = note.createdAt;
  date.textContent = formatDate(note.createdAt);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'notes-remove';
  remove.textContent = 'Supprimer';
  remove.setAttribute('aria-label', `Supprimer la note « ${note.text} »`);
  remove.addEventListener('click', () => removeNote(note, item));
  item.append(text, date, remove);
  return item;
}

function refreshEmpty() {
  empty.hidden = list.children.length > 0;
}

async function removeNote(note, item) {
  const response = await fetch(`/api/books/${id}/notes`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: note.id }),
  });
  if (!response.ok) {
    showErrors(['Suppression impossible.']);
    return;
  }
  item.remove();
  refreshEmpty();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const response = await fetch(`/api/books/${id}/notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: input.value }),
  });
  const result = await response.json();
  if (!response.ok) {
    showErrors(result.errors || [result.error || 'Enregistrement impossible.']);
    input.focus();
    return;
  }
  showErrors([]);
  input.value = '';
  list.prepend(noteItem(result.note));
  refreshEmpty();
});

async function load() {
  const response = await fetch(`/api/books/${id}/notes`);
  if (!response.ok) {
    section.hidden = true;
    return;
  }
  const { notes } = await response.json();
  list.replaceChildren(...notes.map(noteItem));
  refreshEmpty();
}

load();
