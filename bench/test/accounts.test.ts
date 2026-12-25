import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { accountSession, accountVariables, operatorHurl, parseAccounts, stillValid, withAccount, type AccountSession } from '../src/accounts.ts';
import { coupleName, splitCouple } from '../src/couple.ts';
import { accountOfText, parseHurl, renderHurl } from '../src/hurl.ts';
import type { Project } from '../src/project.ts';

const base = 'http://127.0.0.1:4461';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-comptes-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.mkdirSync(path.join(dir, 'bench'));
fs.writeFileSync(path.join(dir, 'bench', 'connexion.hurl'), `# Ouvrir une session\nPOST ${base}/session\n{"password": "{{pw}}"}\nHTTP 201\n[Captures]\naccount_token: jsonpath "$.token"\n`);

const refused = (raw: unknown) => {
  try {
    parseAccounts(raw, dir, 'bench/accounts.json');
  } catch (e) {
    return (e as Error).message;
  }
  return null;
};

test('une configuration de comptes fautive est refusée avec le compte et la raison', () => {
  assert.equal(refused({ admin: { oauth: { token: 'http://idp/token', grant: 'password', client: 'c', user: 'a', password: '{{p}}' } }, cle: { token: '{{k}}', header: 'X-Api-Key' }, lecteur: { hurl: 'bench/connexion.hurl' }, web: { browser: [{ goto: '/connexion' }] }, anonyme: {} }), null);
  assert.equal(refused({ Admin: {} }), 'bench/accounts.json : nom de compte invalide : Admin (minuscules, chiffres, tirets).');
  assert.equal(refused({ a: { token: 'x', hurl: 'bench/connexion.hurl' } }), 'bench/accounts.json : a : une seule façon, token et hurl données.');
  assert.equal(refused({ a: { oauth: { token: 'http://idp/token', grant: 'implicit', client: 'c' } } }), 'bench/accounts.json : a : oauth : grant attendu, client_credentials ou password.');
  assert.equal(refused({ a: { oauth: { grant: 'client_credentials', client: 'c' } } }), "bench/accounts.json : a : oauth : token (adresse du jeton) ou issuer (découverte OpenID), l'un des deux.");
  assert.equal(refused({ a: { oauth: { token: 'http://idp/token', grant: 'password', client: 'c' } } }), 'bench/accounts.json : a : oauth : user et password attendus pour le grant password.');
  assert.equal(refused({ a: { hurl: 'bench/absent.hurl' } }), 'bench/accounts.json : a : hurl : fichier absent : bench/absent.hurl.');
  assert.equal(refused({ a: { browser: [{ tap: 1 }] } }), 'bench/accounts.json : a : browser, action 1 : action de navigateur attendue (goto, click, fill, select, press).');
  assert.equal(refused({ a: { cookie: 'x' } }), 'bench/accounts.json : a : clé inconnue cookie ; clés admises : oauth, token, hurl, browser, header.');
});

test('le couple parcours et compte se nomme parcours@compte', () => {
  assert.equal(coupleName('notes-suppression', 'lecteur'), 'notes-suppression@lecteur');
  assert.equal(coupleName('notes-suppression', null), 'notes-suppression');
  assert.deepEqual(splitCouple('notes-suppression@lecteur'), { journey: 'notes-suppression', account: 'lecteur' });
});

const session = (s: Partial<AccountSession>): AccountSession => ({ account: 'lecteur', method: 'oauth', cookies: [], header: 'Authorization', expiresAt: null, pid: null, obtainedAt: 0, ...s });

test("un pas HTTP sous compte porte l'en-tête du compte, sauf s'il le donne", () => {
  const [entry] = parseHurl(`# Supprimer la note\nDELETE ${base}/api/notes/1\nHTTP 204\n`, base);
  const withToken = withAccount(entry, session({ token: 'jeton' }), base);
  assert.deepEqual(withToken.request.headers, { Authorization: 'Bearer ${account_token}' });
  assert.deepEqual(withAccount(entry, session({ token: 'cle', header: 'X-Api-Key' }), base).request.headers, { 'X-Api-Key': '${account_token}' });
  const cookies = session({ method: 'browser', cookies: [{ name: 'sid', value: 'v', domain: '127.0.0.1', path: '/', expires: -1 }] });
  assert.deepEqual(withAccount(entry, cookies, base).request.headers, { Cookie: '${account_cookie}' });
  assert.deepEqual(accountVariables(cookies, base), { account_cookie: 'sid=v' });
  const own = { ...entry, request: { ...entry.request, headers: { authorization: 'Bearer ${token}' } } };
  assert.equal(withAccount(own, session({ token: 'jeton' }), base), own);
});

test('le texte rendu sous compte commence par la ligne du compte et se relit', () => {
  const [entry] = parseHurl(`# Supprimer la note\nDELETE ${base}/api/notes/1\nHTTP 204\n`, base);
  const text = renderHurl([withAccount(entry, session({ token: 'jeton' }), base)], base, 'lecteur');
  assert.equal(text, `# compte : lecteur\n\n# Supprimer la note\nDELETE ${base}/api/notes/1\nAuthorization: Bearer {{account_token}}\nHTTP 204\n`);
  assert.equal(accountOfText(text), 'lecteur');
  assert.equal(parseHurl(text, base)[0].alias, 'Supprimer la note');
  assert.equal(accountOfText(`# Supprimer la note\nDELETE ${base}/api/notes/1\n`), null);
});

test('une session vaut jusqu’à sa marge de renouvellement, et pour le processus qui l’a délivrée', () => {
  const s = session({ obtainedAt: 0, expiresAt: 300000 });
  assert.equal(stillValid(s, 239000, null), true);
  assert.equal(stillValid(s, 240000, null), false);
  assert.equal(stillValid(session({ obtainedAt: 0, expiresAt: 20000 }), 9000, null), true);
  assert.equal(stillValid(session({ obtainedAt: 0, expiresAt: 20000 }), 10000, null), false);
  assert.equal(stillValid(session({ pid: 10 }), 0, 10), true);
  assert.equal(stillValid(session({ pid: 10 }), 0, 11), false);
});

/** Fournisseur de jetons de test : compte les demandes ; `mode` refuse ou rend une durée donnée. */
async function provider() {
  const state = { calls: 0, mode: 'ok' as 'ok' | 'refuse', expiresIn: 300, auth: '' as string, body: '', trace: '' as string };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    state.calls++;
    state.auth = req.headers.authorization ?? '';
    state.body = body;
    state.trace = req.headersDistinct.traceparent?.[0] ?? '';
    res.setHeader('content-type', 'application/json');
    if (state.mode === 'refuse') return res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', error_description: 'Identifiant ou mot de passe refusé.' }));
    res.end(JSON.stringify({ access_token: `jeton-${state.calls}`, token_type: 'Bearer', expires_in: state.expiresIn }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/token`;
  return { state, url, close: () => new Promise((r) => server.close(r)) };
}

function project(accounts: unknown, secrets: Record<string, string>, providerUrl?: string, details: unknown[] = []): Project {
  const accountsFile = path.join(dir, 'bench', 'accounts.json');
  const secretsFile = path.join(dir, 'bench', 'secrets.json');
  fs.writeFileSync(accountsFile, JSON.stringify(accounts));
  fs.writeFileSync(secretsFile, JSON.stringify(secrets));
  return {
    contract: { dir, baseUrl: base, accounts: accountsFile, secrets: secretsFile },
    server: { pid: 1, hold: async () => {}, release: async () => [] },
    accountSessions: new Map(),
    shared: { projects: new Map(providerUrl ? [['idp', { contract: { baseUrl: providerUrl } }]] : []) },
    pool: { query: async (_sql: string, values: unknown[]) => { details.push(values[6]); } },
  } as unknown as Project;
}

test('le banc obtient la session OAuth 2, la garde, la renouvelle avant son expiration', async () => {
  const idp = await provider();
  try {
    const details: unknown[] = [];
    const b = project({ admin: { oauth: { token: idp.url, grant: 'password', client: 'notes', secret: '{{cs}}', user: 'alice', password: '{{pw}}' } } }, { cs: 'secret-client', pw: 'mot-de-passe' }, idp.url, details);
    const [one, two] = await Promise.all([accountSession(b, 'admin', 'http'), accountSession(b, 'admin', 'http')]);
    assert.equal(idp.state.calls, 1);
    assert.equal(one, two);
    assert.equal(one.token, 'jeton-1');
    assert.equal(idp.state.auth, `Basic ${Buffer.from('notes:secret-client').toString('base64')}`);
    assert.equal(new URLSearchParams(idp.state.body).get('grant_type'), 'password');
    assert.match(idp.state.trace, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
    assert.deepEqual(details.map(({ traceId, origins }: any) => ({ traceId, origins })), [
      { traceId: idp.state.trace.split('-')[1], origins: [new URL(idp.url).origin] },
    ]);
    assert.doesNotMatch(JSON.stringify(details), /secret-client|mot-de-passe|jeton-1/);
    assert.equal((await accountSession(b, 'admin', 'http')).token, 'jeton-1');
    one.obtainedAt = Date.now() - 270000;
    one.expiresAt = Date.now() + 30000;
    assert.equal((await accountSession(b, 'admin', 'http')).token, 'jeton-2');
    assert.equal(idp.state.calls, 2);
  } finally {
    await idp.close();
  }
});

test('un refus ou un fournisseur injoignable se lit comme une panne de connexion du compte', async () => {
  const idp = await provider();
  const b = project({ admin: { oauth: { token: idp.url, grant: 'client_credentials', client: 'notes', secret: '{{cs}}' } } }, { cs: 'secret-client' });
  idp.state.mode = 'refuse';
  await assert.rejects(accountSession(b, 'admin', 'http'), { name: 'AccountError', message: 'compte admin : connexion impossible : connexion refusée : HTTP 400 invalid_grant (Identifiant ou mot de passe refusé.)' });
  await idp.close();
  await assert.rejects(accountSession(b, 'admin', 'http'), { message: `compte admin : connexion impossible : fournisseur injoignable (${idp.url}) : ECONNREFUSED` });
  await assert.rejects(accountSession(b, 'autre', 'http'), { message: 'Compte inconnu : autre. Comptes du projet : admin.' });
});

test('un jeton fixe se lit du fichier des secrets ; un compte sans cookie est refusé à un parcours de navigateur', async () => {
  const b = project({ cle: { token: '{{key}}', header: 'X-Api-Key' }, anonyme: {} }, { key: 'cle-fixe' });
  const s = await accountSession(b, 'cle', 'http');
  assert.equal(s.token, 'cle-fixe');
  assert.equal(s.expiresAt, null);
  await assert.rejects(accountSession(b, 'cle', 'browser'), { message: 'compte cle : session sans cookie, réservée aux parcours HTTP.' });
  assert.equal((await accountSession(b, 'anonyme', 'browser')).method, 'anonyme');
  const missing = project({ cle: { token: '{{absent}}' } }, {});
  await assert.rejects(accountSession(missing, 'cle', 'http'), { message: 'compte cle : connexion impossible : secret inconnu : {{absent}}' });
});

test('le texte exporté sous un compte se rejoue seul ou dit pourquoi : cookie de session, jeton, navigateur', async () => {
  const journey = (origin: string) => `# compte : lecteur\n\n# Lire son profil\nGET ${origin}/me\nCookie: {{account_cookie}}\nHTTP 200\n[Asserts]\njsonpath "$.user" == "lecteur"\n`;
  fs.writeFileSync(path.join(dir, 'bench', 'session.hurl'), `# Se connecter\nPOST ${base}/login\nHTTP 200\n`);
  const withCookie = operatorHurl(project({ lecteur: { hurl: 'bench/session.hurl' } }, {}), 'lecteur', journey(base));
  assert.ok(!/account_cookie/.test(withCookie.text), withCookie.text);
  assert.match(withCookie.text, /# Se connecter\nPOST .*\/login[\s\S]*# Lire son profil\nGET .*\/me\nHTTP 200/);
  // Le jeton d'une connexion Hurl capturé, celui d'un jeton fixe nommé {{secret}} : leurs variables ont une valeur.
  const bearer = `# compte : agent\n\n# Lire son profil\nGET ${base}/me\nAuthorization: Bearer {{account_token}}\nHTTP 200\n`;
  assert.ok(operatorHurl(project({ agent: { hurl: 'bench/connexion.hurl' } }, { pw: 'x' }), 'agent', bearer).text.includes('account_token: jsonpath'));
  assert.match(operatorHurl(project({ agent: { token: '{{key}}' } }, { key: 'k' }), 'agent', bearer).text, /Bearer \{\{key\}\}/);
  // Une session que hurl ne peut pas obtenir seul : la raison, pas une variable indéfinie.
  assert.throws(() => operatorHurl(project({ agent: { token: '{{key}}' } }, { key: 'k' }), 'agent', journey(base).replace('lecteur', 'agent')), /\{\{account_cookie\}\} sans valeur dans le texte rejouable seul/);
  assert.throws(() => operatorHurl(project({ web: { browser: [{ goto: '/connexion' }] } }, {}), 'web', journey(base)), /connexion de navigateur, sans équivalent Hurl : ce parcours ne se rejoue pas seul par hurl/);
});

test('hurl rejoue seul le texte exporté sous un compte de connexion Hurl à cookie', { skip: spawnSync('hurl', ['--version']).status !== 0 && 'hurl absent' }, async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/login') {
      res.setHeader('set-cookie', 'sid=s-42; Path=/; HttpOnly');
      return res.end('{"ok":true}');
    }
    res.writeHead(req.headers.cookie === 'sid=s-42' ? 200 : 401).end(JSON.stringify({ user: 'lecteur' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    fs.writeFileSync(path.join(dir, 'bench', 'session.hurl'), `# Se connecter\nPOST ${origin}/login\nHTTP 200\n`);
    const b = project({ lecteur: { hurl: 'bench/session.hurl' } }, {});
    const { text } = operatorHurl(b, 'lecteur', `# compte : lecteur\n\n# Lire son profil\nGET ${origin}/me\nCookie: {{account_cookie}}\nHTTP 200\n[Asserts]\njsonpath "$.user" == "lecteur"\n`);
    const child = spawn('hurl', ['--test', '--no-color'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end(text);
    assert.equal(await new Promise((r) => child.on('close', r)), 0, stderr);
  } finally {
    server.close();
  }
});
