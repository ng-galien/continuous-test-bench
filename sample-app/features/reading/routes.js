const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sendJson, readJson } = require('../../lib/http');

const secretsFile = path.join(__dirname, '..', '..', 'bench', 'secrets.json');
const tokens = new Set();
const lists = new Map();

function password() {
  try {
    return JSON.parse(process.env.CTB_SECRETS_JSON ?? fs.readFileSync(secretsFile, 'utf8')).reading_password || null;
  } catch {
    return null;
  }
}

function authorized(req) {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  return Boolean(m && tokens.has(m[1]));
}

function itemsOf(list) {
  if (!lists.has(list)) lists.set(list, new Map());
  return lists.get(list);
}

module.exports = {
  routes: {
    'POST /api/reading/session': async ({ req, res }) => {
      const body = await readJson(req);
      const expected = password();
      if (!expected || body.password !== expected) return sendJson(res, 401, { error: 'Mot de passe refusé.' });
      const token = crypto.randomBytes(24).toString('base64url');
      tokens.add(token);
      sendJson(res, 201, { token });
    },
    'POST /api/reading/lists/:list/items': async ({ req, res, params }) => {
      if (!authorized(req)) return sendJson(res, 401, { error: 'Jeton absent ou inconnu.' });
      const body = await readJson(req);
      if (!String(body.title ?? '').trim()) return sendJson(res, 422, { error: 'Le titre est obligatoire.' });
      const item = { id: crypto.randomUUID(), title: body.title.trim(), addedAt: new Date().toISOString(), ...(body.labels && typeof body.labels === 'object' ? { labels: body.labels } : {}) };
      itemsOf(params.list).set(item.id, item);
      sendJson(res, 201, item);
    },
    'GET /api/reading/lists/:list/items': async ({ req, res, params }) => {
      if (!authorized(req)) return sendJson(res, 401, { error: 'Jeton absent ou inconnu.' });
      const items = [...itemsOf(params.list).values()].sort((a, b) => a.id.localeCompare(b.id));
      sendJson(res, 200, { list: params.list, items });
    },
    'GET /api/reading/lists/:list/items/:id': async ({ req, res, params }) => {
      if (!authorized(req)) return sendJson(res, 401, { error: 'Jeton absent ou inconnu.' });
      const item = itemsOf(params.list).get(params.id);
      if (!item) return sendJson(res, 404, { error: 'Élément introuvable.' });
      sendJson(res, 200, item);
    },
  },
};
