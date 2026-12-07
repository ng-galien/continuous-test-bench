const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { context, propagation } = require('@opentelemetry/api');

const port = Number(process.env.APP_PORT || 4461);
const pool = new Pool({ database: process.env.APP_DATABASE || 'notes', max: 3 });

const idp = (process.env.IDP_URL || 'http://127.0.0.1:4462').replace(/\/+$/, '');
const secretsFile = path.join(__dirname, 'bench', 'secrets.json');

function secrets() {
  try {
    return JSON.parse(process.env.CTB_SECRETS_JSON ?? fs.readFileSync(secretsFile, 'utf8'));
  } catch {
    return {};
  }
}

/** Clés publiques du fournisseur d'identité, par kid ; relues quand un jeton nomme une clé inconnue. */
const keys = new Map();

function fetchIdentity(path, options) {
  const headers = new Headers(options.headers);
  propagation.inject(context.active(), headers, { set: (carrier, key, value) => carrier.set(key, value) });
  return fetch(idp + path, { ...options, headers });
}

async function keyOf(kid) {
  if (!keys.has(kid)) {
    const res = await fetchIdentity('/jwks', { signal: AbortSignal.timeout(2000) });
    for (const jwk of (await res.json()).keys || []) keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  }
  return keys.get(kid) || null;
}

/** Jeton du fournisseur vérifié : signature Ed25519, émetteur, expiration ; null sinon. */
async function verify(token) {
  const [head, body, sig] = String(token || '').split('.');
  if (!sig) return null;
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url'));
    const claims = JSON.parse(Buffer.from(body, 'base64url'));
    const key = header.alg === 'EdDSA' ? await keyOf(header.kid) : null;
    if (!key || !crypto.verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(sig, 'base64url'))) return null;
    if (claims.iss !== idp || !(claims.exp > Date.now() / 1000)) return null;
    return { user: claims.sub, role: claims.role };
  } catch {
    return null;
  }
}

const cookieOf = (req, name) => (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.[1];

/** Titulaire d'une requête : jeton Bearer, clé X-Api-Key ou cookie de session ; null sans eux. */
async function holder(req) {
  const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (bearer) return verify(bearer[1]);
  const apiKey = req.headers['x-api-key'];
  if (apiKey) return apiKey === secrets().notes_api_key ? { user: 'cle', role: 'lecteur' } : null;
  const session = cookieOf(req, 'notes_session');
  return session ? verify(session) : null;
}

/** Connexion par le fournisseur d'identité, grant password du client notes ; rend le jeton, ou la cause du refus. */
async function signIn(user, password) {
  const auth = Buffer.from(`notes:${secrets().notes_client_secret || ''}`).toString('base64');
  let res;
  try {
    res = await fetchIdentity('/token', {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', username: user, password, scope: 'notes' }).toString(),
      signal: AbortSignal.timeout(2000),
    });
  } catch (error) {
    return { error: `Fournisseur injoignable (${idp}/token) : ${error.cause?.code || error.name}.` };
  }
  if (res.ok) return { token: await res.json() };
  const body = await res.json().catch(() => ({}));
  return { error: res.status === 400 && body.error === 'invalid_grant' ? 'Identifiant ou mot de passe refusé.' : `Fournisseur : HTTP ${res.status} ${body.error || ''}`.trim() + '.' };
}

function shell(res, status, title, content) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><link rel="stylesheet" href="/static/notes.css"></head><body><main>
<h1>${escapeHtml(title)}</h1>
${content}
</main></body></html>`);
}

const signInForm = (error) =>
  `${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}<form method="post"><p><label for="user">Identifiant</label> <input id="user" name="user" required></p>
<p><label for="password">Mot de passe</label> <input id="password" name="password" type="password" required></p><button>Se connecter</button></form>`;

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

async function notesOf(carnet) {
  return (await pool.query('select id, text from note where carnet = $1 order by id', [carnet])).rows;
}

async function addNote(carnet, text) {
  return (await pool.query('insert into note (carnet, text) values ($1, $2) returning id, text', [carnet, text])).rows[0];
}

async function page(res, carnet) {
  const notes = await notesOf(carnet);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Carnet ${escapeHtml(carnet)}</title><link rel="stylesheet" href="/static/notes.css"></head><body>
<h1>Carnet ${escapeHtml(carnet)}</h1>
<form method="post"><label for="text">Note</label> <input id="text" name="text" required> <button>Ajouter</button></form>
<ul aria-label="Notes">${notes.map((n) => `<li>${escapeHtml(n.text)}</li>`).join('')}</ul>
</body></html>`);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
  if (url.pathname === '/static/notes.css') {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'notes.css')));
  }
  if (url.pathname === '/connexion') {
    if (req.method === 'POST') {
      const form = new URLSearchParams(await body(req));
      const { token: signed, error } = await signIn(form.get('user') || '', form.get('password') || '');
      if (!signed) return shell(res, 401, 'Connexion', signInForm(error));
      res.writeHead(303, { location: '/compte', 'set-cookie': `notes_session=${signed.access_token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${signed.expires_in}` });
      return res.end();
    }
    return shell(res, 200, 'Connexion', signInForm());
  }
  if (url.pathname === '/compte') {
    const who = await holder(req);
    if (!who) {
      res.writeHead(303, { location: '/connexion' });
      return res.end();
    }
    return shell(res, 200, 'Compte', `<dl><dt>Identifiant</dt><dd>${escapeHtml(who.user)}</dd><dt>Rôle</dt><dd>${escapeHtml(who.role)}</dd></dl>`);
  }
  if (url.pathname === '/api/moi' && req.method === 'GET') {
    const who = await holder(req);
    return who ? sendJson(res, 200, who) : sendJson(res, 401, { error: 'Connexion attendue.' });
  }
  if (parts[0] === 'api' && parts[1] === 'carnets' && parts[3] === 'notes' && parts.length === 5 && req.method === 'DELETE') {
    const who = await holder(req);
    if (!who) return sendJson(res, 401, { error: 'Connexion attendue.' });
    if (who.role !== 'administrateur') return sendJson(res, 403, { error: 'Suppression réservée à l\'administrateur.' });
    const removed = (await pool.query('delete from note where carnet = $1 and id = $2 returning id', [parts[2], Number(parts[4]) || 0])).rowCount;
    if (!removed) return sendJson(res, 404, { error: 'Note introuvable.' });
    res.writeHead(204);
    return res.end();
  }
  if (parts[0] === 'carnets' && parts.length === 2) {
    if (req.method === 'GET') return page(res, parts[1]);
    if (req.method === 'POST') {
      const text = new URLSearchParams(await body(req)).get('text')?.trim();
      if (text) await addNote(parts[1], text);
      res.writeHead(303, { location: url.pathname });
      return res.end();
    }
  }
  if (parts[0] === 'api' && parts[1] === 'carnets' && parts[3] === 'notes' && parts.length === 4) {
    if (req.method === 'GET') return sendJson(res, 200, await notesOf(parts[2]));
    if (req.method === 'POST') {
      const text = String(JSON.parse((await body(req)) || '{}').text ?? '').trim();
      if (!text) return sendJson(res, 400, { error: 'Texte attendu.' });
      return sendJson(res, 201, await addNote(parts[2], text));
    }
  }
  sendJson(res, 404, { error: 'Page introuvable.' });
}

pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')).then(() => {
  http
    .createServer((req, res) => route(req, res).catch((error) => (console.error(error), sendJson(res, 500, { error: 'Erreur du serveur.' }))))
    .listen(port, '127.0.0.1', () => console.log(`notes-app listening on http://127.0.0.1:${port}`));
});
