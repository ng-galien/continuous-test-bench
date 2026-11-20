const { escapeHtml, sendJson, readJson } = require('../../lib/http');
const { render } = require('../../lib/page');
const { currentLoan, lend, giveBack, shelfLoans } = require('./store');

const notFound = { error: 'Livre introuvable.' };

function formatDate(value) {
  return new Date(value).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
}

function loansPage(shelf, loans) {
  const shelfHref = `/shelves/${encodeURIComponent(shelf)}`;
  const rows = loans
    .map(
      (loan) => `<tr><td><a href="/books/${loan.id}">${escapeHtml(loan.title)}</a></td>` +
        `<td>${escapeHtml(loan.borrower)}</td><td>${escapeHtml(formatDate(loan.lent_at))}</td></tr>`,
    )
    .join('\n');
  const table = loans.length
    ? `<table id="loans">
<thead><tr><th scope="col">Titre</th><th scope="col">Emprunteur</th><th scope="col">Prêté depuis le</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`
    : '';
  return {
    name: 'loans',
    title: `Livres prêtés — ${shelf}`,
    body: `<h1>Livres prêtés de l'étagère ${escapeHtml(shelf)}</h1>
<p id="loans-status" role="status">${loans.length ? `${loans.length} livre(s) prêté(s)` : 'Aucun livre prêté'}</p>
${table}
<p><a href="${escapeHtml(shelfHref)}">Retour à l'étagère</a></p>`,
  };
}

function bookId(params) {
  return /^\d+$/.test(params.id) ? Number(params.id) : undefined;
}

module.exports = {
  routes: {
    'GET /shelves/:shelf/loans': async ({ res, params }) => render(res, loansPage(params.shelf, await shelfLoans(params.shelf))),
    'GET /api/books/:id/loan': async ({ res, params }) => {
      const id = bookId(params);
      const loan = id && (await currentLoan(id));
      if (loan === undefined || !id) return sendJson(res, 404, notFound);
      return sendJson(res, 200, { loan });
    },
    'POST /api/books/:id/loan': async ({ req, res, params }) => {
      const id = bookId(params);
      const input = await readJson(req);
      const borrower = String(input.borrower ?? '').trim();
      if (!borrower) return sendJson(res, 422, { errors: ["Le nom de l'emprunteur est obligatoire."] });
      const current = id && (await currentLoan(id));
      if (current === undefined || !id) return sendJson(res, 404, notFound);
      if (current) return sendJson(res, 409, { errors: [`Ce livre est déjà prêté à ${current.borrower}.`] });
      const loan = await lend(id, borrower);
      if (!loan) return sendJson(res, 409, { errors: ['Ce livre est déjà prêté.'] });
      return sendJson(res, 201, { loan });
    },
    'POST /api/books/:id/return': async ({ res, params }) => {
      const id = bookId(params);
      const current = id && (await currentLoan(id));
      if (current === undefined || !id) return sendJson(res, 404, notFound);
      if (!current || !(await giveBack(id))) return sendJson(res, 409, { errors: ["Ce livre n'est pas prêté."] });
      return sendJson(res, 200, { loan: null });
    },
  },
  links: [{ slot: 'shelf', label: 'Livres prêtés', href: ({ shelf }) => `/shelves/${encodeURIComponent(shelf)}/loans` }],
  scripts: [{ page: 'book', src: 'loan-status.js' }],
};
