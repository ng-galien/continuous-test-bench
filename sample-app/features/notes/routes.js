const { sendJson, readJson } = require('../../lib/http');
const { bookExists, bookNotes, addNote, removeNote } = require('./store');

const notFound = { error: 'Livre introuvable.' };

function numeric(value) {
  return /^\d+$/.test(String(value ?? '')) ? Number(value) : undefined;
}

module.exports = {
  routes: {
    'GET /api/books/:id/notes': async ({ res, params }) => {
      const id = numeric(params.id);
      if (!id || !(await bookExists(id))) return sendJson(res, 404, notFound);
      return sendJson(res, 200, { notes: await bookNotes(id) });
    },
    'POST /api/books/:id/notes': async ({ req, res, params }) => {
      const id = numeric(params.id);
      const input = await readJson(req);
      const text = String(input.text ?? '').trim();
      if (!text) return sendJson(res, 422, { errors: ['Le texte de la note est obligatoire.'] });
      if (!id || !(await bookExists(id))) return sendJson(res, 404, notFound);
      return sendJson(res, 201, { note: await addNote(id, text) });
    },
    'DELETE /api/books/:id/notes': async ({ req, res, params }) => {
      const id = numeric(params.id);
      const note = numeric((await readJson(req)).note);
      if (!id || !note || !(await removeNote(id, note))) return sendJson(res, 404, { error: 'Note introuvable.' });
      return sendJson(res, 200, { removed: note });
    },
  },
  links: [],
  scripts: [{ page: 'book', src: 'notes.js' }],
};
