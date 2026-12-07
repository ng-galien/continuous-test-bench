const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Fournisseur d'identité de test, OAuth 2 (RFC 6749) : jeton signé Ed25519 (RFC 8037), découverte OpenID et JWKS. */

const port = Number(process.env.APP_PORT || 4462);
const issuer = process.env.IDP_ISSUER || `http://127.0.0.1:${port}`;
const ttl = Number(process.env.TOKEN_TTL || 300);
const identities = JSON.parse(fs.readFileSync(path.join(__dirname, 'identities.json'), 'utf8'));
const secretsFile = path.join(__dirname, 'bench', 'secrets.json');

function secrets() {
  try {
    return JSON.parse(process.env.CTB_SECRETS_JSON ?? fs.readFileSync(secretsFile, 'utf8'));
  } catch {
    return {};
  }
}

let key = null;
/** Clé de signature : dérivée de signing_seed (32 octets en hexadécimal) quand le fichier des secrets la donne. */
function signingKey() {
  if (key) return key;
  const seed = secrets().signing_seed;
  const privateKey = /^[0-9a-f]{64}$/i.test(seed || '')
    ? crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' })
    : crypto.generateKeyPairSync('ed25519').privateKey;
  const jwk = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  const kid = crypto.createHash('sha256').update(jwk.x).digest('hex').slice(0, 16);
  key = { privateKey, jwk: { ...jwk, kid, alg: 'EdDSA', use: 'sig' } };
  return key;
}

const b64u = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

function sign(claims) {
  const { privateKey, jwk } = signingKey();
  const data = `${b64u({ alg: 'EdDSA', typ: 'JWT', kid: jwk.kid })}.${b64u(claims)}`;
  return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
}

function same(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}

async function form(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return new URLSearchParams(data);
}

/** Client authentifié par Basic (client_secret_basic) ou par le corps (client_secret_post) ; null sinon. */
function clientOf(req, body) {
  const basic = /^Basic (.+)$/.exec(req.headers.authorization || '');
  let id = body.get('client_id');
  let secret = body.get('client_secret');
  if (basic) {
    const text = Buffer.from(basic[1], 'base64').toString('utf8');
    const at = text.indexOf(':');
    id = decodeURIComponent(text.slice(0, at));
    secret = decodeURIComponent(text.slice(at + 1));
  }
  const client = identities.clients[id];
  return client && same(secret, secrets()[client.secret]) ? { id, ...client } : null;
}

async function token(req, res) {
  const body = await form(req);
  const client = clientOf(req, body);
  if (!client) return sendJson(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="idp-app"' });
  const grant = body.get('grant_type');
  let subject;
  if (grant === 'password') {
    const user = identities.users[body.get('username')];
    if (!user || !same(body.get('password'), secrets()[user.password])) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Identifiant ou mot de passe refusé.' });
    subject = { sub: body.get('username'), role: user.role };
  } else if (grant === 'client_credentials') {
    subject = { sub: client.id, role: client.role };
  } else {
    return sendJson(res, 400, { error: 'unsupported_grant_type' });
  }
  const now = Math.floor(Date.now() / 1000);
  const scope = body.get('scope') || '';
  const accessToken = sign({ iss: issuer, aud: client.id, ...subject, scope, iat: now, exp: now + ttl, jti: crypto.randomUUID() });
  sendJson(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: ttl, scope });
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
  if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
    return sendJson(res, 200, {
      issuer,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      grant_types_supported: ['password', 'client_credentials'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      id_token_signing_alg_values_supported: ['EdDSA'],
    });
  }
  if (req.method === 'GET' && url.pathname === '/jwks') return sendJson(res, 200, { keys: [signingKey().jwk] });
  if (req.method === 'POST' && url.pathname === '/token') return token(req, res);
  sendJson(res, 404, { error: 'not_found' });
}

http
  .createServer((req, res) => route(req, res).catch((error) => (console.error(error), sendJson(res, 500, { error: 'server_error' }))))
  .listen(port, '127.0.0.1', () => console.log(`idp-app listening on ${issuer}`));
