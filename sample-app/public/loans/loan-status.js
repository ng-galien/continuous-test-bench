const article = document.querySelector('#book');
const id = article.dataset.id;
const section = document.createElement('section');
section.id = 'loan';
section.setAttribute('aria-labelledby', 'loan-title');

function formatDate(value) {
  return new Date(value).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
}

function heading() {
  const title = document.createElement('h2');
  title.id = 'loan-title';
  title.textContent = 'Prêt';
  title.style.fontSize = '1.15rem';
  return title;
}

function errorList(messages = []) {
  const list = document.createElement('ul');
  list.setAttribute('role', 'alert');
  Object.assign(list.style, { color: '#b42318', margin: '0', paddingLeft: '1.2rem' });
  list.replaceChildren(
    ...messages.map((message) => {
      const item = document.createElement('li');
      item.textContent = message;
      return item;
    }),
  );
  return list;
}

async function send(path, body) {
  const response = await fetch(`/api/books/${id}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const result = await response.json();
  if (response.ok) return { loan: result.loan };
  return { errors: result.errors || [result.error || 'Enregistrement impossible.'] };
}

function lentView(loan) {
  const status = document.createElement('p');
  status.id = 'loan-status';
  status.textContent = `Prêté à ${loan.borrower} depuis le ${formatDate(loan.lentAt)}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Marquer rendu';
  const errors = errorList();
  button.addEventListener('click', async () => {
    const result = await send('return');
    if (result.errors) errors.replaceWith(errorList(result.errors));
    else show(null);
  });
  return [status, button, errors];
}

function availableView() {
  const status = document.createElement('p');
  status.id = 'loan-status';
  status.textContent = 'Disponible';
  const form = document.createElement('form');
  form.id = 'loan-form';
  form.noValidate = true;
  const label = document.createElement('label');
  label.htmlFor = 'borrower';
  label.textContent = "Nom de l'emprunteur";
  const input = document.createElement('input');
  input.id = 'borrower';
  input.name = 'borrower';
  let errors = errorList();
  const button = document.createElement('button');
  button.type = 'submit';
  button.textContent = 'Marquer prêté';
  form.append(label, input, errors, button);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await send('loan', { borrower: input.value });
    if (result.errors) {
      const next = errorList(result.errors);
      errors.replaceWith(next);
      errors = next;
      input.focus();
    } else show(result.loan);
  });
  return [status, form];
}

function show(loan) {
  section.replaceChildren(heading(), ...(loan ? lentView(loan) : availableView()));
}

async function load() {
  const response = await fetch(`/api/books/${id}/loan`);
  if (!response.ok) return;
  const { loan } = await response.json();
  show(loan);
  document.querySelector('#consulted').before(section);
}

load();
