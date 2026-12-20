import assert from 'node:assert/strict';
import test from 'node:test';
import { assertKind, captureValue, check, inferAsserts, jsonPathNodes, parseHurl, renderHurl, type Response } from '../src/hurl.ts';

const base = 'http://127.0.0.1:4460';

const text = `# Ouvrir une session
POST ${base}/api/reading/session
{"password": "{{reading_password}}"}
HTTP 201
[Captures]
token: jsonpath "$.token"

# Ajouter un livre
POST ${base}/api/reading/lists/{{list}}/items
Authorization: Bearer {{token}}
[Options]
retry: 3
retry-interval: 200ms
{"title": "Dune", "rank": {{rank}}}
HTTP 201
[Asserts]
jsonpath "$.title" == "Dune" # titre écrit
# jsonpath "$.addedAt" ignorée : heure du serveur
`;

test('un texte Hurl se lit en pas : alias, requête, captures, options, assertions, valeurs ignorées', () => {
  const [a, b] = parseHurl(text, base);
  assert.equal(a.alias, 'Ouvrir une session');
  assert.deepEqual(a.request, { method: 'POST', path: '/api/reading/session', body: '{"password": "${reading_password}"}', bodyType: 'json' });
  assert.deepEqual(a.capture, { token: { query: 'jsonpath "$.token"' } });
  assert.equal(a.status, 201);
  assert.equal(b.request.path, '/api/reading/lists/${list}/items');
  assert.deepEqual(b.request.headers, { Authorization: 'Bearer ${token}' });
  assert.deepEqual(b.retry, { count: 3, intervalMs: 200 });
  assert.deepEqual(b.asserts, ['jsonpath "$.title" == "Dune"']);
  assert.deepEqual(b.ignored, [{ query: 'jsonpath "$.addedAt"', reason: 'heure du serveur' }]);
});

test('un texte fautif est refusé avec la ligne et la raison', () => {
  assert.throws(() => parseHurl(`GET ${base}/api`, base), /ligne 1 : pas sans alias/);
  assert.throws(() => parseHurl(`# Compter les livres de chaque étiquette de l'étagère\nGET ${base}/api`, base), /ligne 1 : alias trop long \(51 caractères, 40 au plus\)/);
  assert.throws(() => parseHurl(`# Lire\nGET http://ailleurs/api`, base), /ligne 2 : adresse sur http:\/\/127.0.0.1:4460 attendue/);
  assert.throws(() => parseHurl(`# Lire\nGET ${base}/api\nHTTP 200\n[Asserts]\njsonpath "$.a" vaut 3`, base), /ligne 5 : prédicat inconnu : vaut/);
  assert.throws(() => parseHurl(`# Lire\nGET ${base}/api\nHTTP 200\n{"a": 1}`, base), /ligne 4 : corps de réponse non pris en charge/);
  assert.throws(() => parseHurl(`# Lire\nGET ${base}/api\n[Options]\nretry: -1`, base), /ligne 4 : retry : entier de 0 à 60/);
  assert.throws(() => parseHurl(`# Lire\nGET ${base}/api\nHTTP 200\n[Asserts]\njsonpath "$.a[?@.x=" exists`, base), /ligne 5 : JSONPath/);
});

const response = (json: unknown, extra: Partial<Response> = {}): Response => ({ status: 200, headers: [['content-type', 'application/json']], setCookies: [], text: JSON.stringify(json), json, ...extra });

test('JSONPath RFC 9535 : filtre, conjonction, coercion d\'un résultat unique', () => {
  const doc = { items: [{ id: 'b', title: 'Fondation', n: 2 }, { id: 'a', title: 'Dune', n: 1 }] };
  assert.deepEqual(jsonPathNodes(doc, "$.items[?@.id=='a'].title").map((n) => n.value), ['Dune']);
  assert.deepEqual(jsonPathNodes(doc, '$.items[?(@.n > 1 && @.title == "Fondation")].id').map((n) => n.value), ['b']);
  assert.deepEqual(jsonPathNodes(doc, '$.items[*].n').map((n) => n.value), [2, 1]);
  assert.deepEqual(jsonPathNodes(doc, '$..title').map((n) => n.value), ['Fondation', 'Dune']);
  const r = response(doc);
  assert.equal(check("jsonpath \"$.items[?@.id=='{{dune}}'].title\" == \"Dune\"", r, { dune: 'a' }).ok, true);
  assert.equal(check('jsonpath "$.items" count == 2', r, {}).ok, true);
  assert.equal(check('jsonpath "$.items[?@.title==\'Dune\' && @.n==1]" exists', r, {}).ok, true);
  assert.deepEqual(check('jsonpath "$.items[0].n" == {{rank}}', r, { rank: '3' }), { ok: false, expected: 'jsonpath "$.items[0].n" == {{rank}} (3)', actual: '2' });
});

test('captures : en-tête, cookie, expression sur un corps texte', () => {
  const r: Response = { status: 201, headers: [['location', '/api/items/9']], setCookies: ['sid=ab12; Path=/; HttpOnly'], text: 'commande n° 4521 reçue', json: undefined };
  assert.equal(captureValue({ query: 'header "Location"' }, r, {}), '/api/items/9');
  assert.equal(captureValue({ query: 'cookie "sid"' }, r, {}), 'ab12');
  assert.equal(captureValue({ query: 'cookie "sid[Path]"' }, r, {}), '/');
  assert.equal(captureValue({ query: 'regex "n° (\\\\d+)"' }, r, {}), '4521');
  assert.equal(check('cookie "sid[HttpOnly]" exists', r, {}).ok, true);
});

test('deux passages : valeur liée, de forme, exacte ; liste sans ordre par une clé', () => {
  const first = {
    body: { items: [{ id: 'u-2', title: 'Fondation', addedAt: '2026-11-21T10:00:00.000Z' }, { id: 'u-1', title: 'Dune', addedAt: '2026-11-21T10:00:01.000Z' }], list: 'liste-ab12cd' },
    headers: { 'content-type': 'application/json' },
    vars: { dune: 'u-1', fondation: 'u-2', list: 'liste-ab12cd' },
  };
  const second = {
    body: { items: [{ id: 'v-1', title: 'Dune', addedAt: '2026-11-21T11:00:00.000Z' }, { id: 'v-2', title: 'Fondation', addedAt: '2026-11-21T11:00:02.000Z' }], list: 'liste-ff00ee' },
    headers: { 'content-type': 'application/json' },
    vars: { dune: 'v-1', fondation: 'v-2', list: 'liste-ff00ee' },
  };
  const { asserts } = inferAsserts(first, second, { generated: ['list'] });
  assert.deepEqual(asserts, [
    'header "content-type" == "application/json"',
    'jsonpath "$.items" count == 2',
    "jsonpath \"$.items[?@.id=='{{fondation}}'].title\" == \"Fondation\"",
    "jsonpath \"$.items[?@.id=='{{fondation}}'].addedAt\" isIsoDate",
    "jsonpath \"$.items[?@.id=='{{dune}}'].title\" == \"Dune\"",
    "jsonpath \"$.items[?@.id=='{{dune}}'].addedAt\" isIsoDate",
    'jsonpath "$.list" == "{{list}}"',
  ]);
  assert.deepEqual(asserts.map(assertKind), ['exacte', 'exacte', 'exacte', 'forme', 'exacte', 'forme', 'liée']);
  const r = response(second.body);
  for (const a of asserts.slice(1)) assert.equal(check(a, r, second.vars).ok, true, a);
});

test('un pas enregistré s\'écrit en texte Hurl relu à l\'identique', () => {
  const entries = parseHurl(text, base);
  const again = parseHurl(renderHurl(entries, base), base).map(({ line, ...e }) => e);
  assert.deepEqual(again, entries.map(({ line, ...e }) => e));
});

test('attente bornée : la requête se rejoue jusqu\'à ce que ses assertions tiennent ; cookies et secrets', async () => {
  const http = await import('node:http');
  const { HttpClient } = await import('../src/http.ts');
  let polls = 0;
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.cookie ?? ''} ${req.headers.authorization ?? ''}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/login') {
      res.setHeader('set-cookie', 'sid=s1; Path=/');
      return res.end(JSON.stringify({ ok: true, echo: req.headers.authorization }));
    }
    polls++;
    res.end(JSON.stringify({ state: polls < 3 ? 'pending' : 'done' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-'));
  const secrets = path.join(dir, 'secrets.json');
  fs.writeFileSync(secrets, JSON.stringify({ key: 'cle-secrete' }));
  const contract = { name: 'essai', dir, baseUrl: origin, sources: [], secrets } as any;
  const pool = { query: async () => ({ rows: [{ n: 9 }] }) } as any;
  const coverage = { hold: async () => {}, release: async () => [] } as any;
  const [login, poll] = parseHurl(`# Se connecter\nGET ${origin}/login\nAuthorization: Key {{key}}\n\n# Attendre la fin\nGET ${origin}/job\n[Options]\nretry: 5\nretry-interval: 10ms\nHTTP 200\n[Asserts]\njsonpath "$.state" == "done"\n`, origin);
  const client = new HttpClient();
  try {
    const a = await client.step({ action: login, contract, pool, server: coverage, variables: {} });
    assert.deepEqual(a.measures.http!.body, { ok: true, echo: 'Key {{key}}' });
    const b = await client.step({ action: poll, contract, pool, server: coverage, variables: {} });
    assert.equal(b.measures.http!.attempts, 3);
    assert.deepEqual(b.measures.http!.failed, []);
    assert.match(seen[0], /Key cle-secrete$/);
    assert.match(seen[1], /sid=s1/);
    polls = -100;
    const c = await client.step({ action: poll, contract, pool, server: coverage, variables: {} });
    assert.equal(c.measures.http!.attempts, 6);
    assert.deepEqual(c.measures.http!.failed, [{ ok: false, expected: 'jsonpath "$.state" == "done"', actual: '"pending"' }]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('capture sensible : née d\'une requête qui porte un secret ou employée dans Authorization, masquée comme un secret', async () => {
  const { sensitiveNames, hideIn, hiddenValues } = await import('../src/http.ts');
  const entries = parseHurl(text, base);
  const names = sensitiveNames(entries, { reading_password: 'mot-de-passe' });
  assert.deepEqual(names, ['token']);
  const hidden = hiddenValues(names, { token: 'abcd1234', list: 'liste-1' });
  assert.deepEqual(hideIn({ body: { token: 'abcd1234' }, headers: 'Bearer abcd1234', list: 'liste-1' }, hidden), { body: { token: '{{token}}' }, headers: 'Bearer {{token}}', list: 'liste-1' });
});

test('capture sensible par nature : jeton en paramètre d\'adresse, réponse d\'une requête à secret sous un nom neutre, forme JWT ; identifiant ordinaire lisible', async () => {
  const { sensitiveNames, hiddenValues, hideIn, isCredentialName } = await import('../src/http.ts');
  const origin = 'http://127.0.0.1:4461';
  const steps = parseHurl(
    `# Se connecter\nPOST ${origin}/login\n{"password": "{{pw}}"}\nHTTP 200\n[Captures]\nk: jsonpath "$.key"\nrefresh: jsonpath "$.refresh"\n\n` +
      `# Ouvrir un lien\nGET ${origin}/share\nHTTP 200\n[Captures]\nt: jsonpath "$.link"\ncarnet: jsonpath "$.carnet.id"\nauthor: jsonpath "$.author"\nsessionCount: jsonpath "$.sessionCount"\njeton: jsonpath "$.data.access_token"\nsid: cookie "connect.sid"\n\n` +
      `# Lire le carnet\nGET ${origin}/carnets/{{carnet}}?token={{t}}&page=2\nHTTP 200\n`,
    origin,
  );
  const names = sensitiveNames(steps, { pw: 'mot-de-passe' });
  assert.deepEqual(names.sort(), ['jeton', 'k', 'refresh', 'sid', 't']);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
  const values = { k: 'cle-123456', refresh: 'rf-123456', t: 'lien-abcdef', carnet: 'carnet-1234', author: 'Alice Martin', sessionCount: '12345', jeton: 'acces-9876', sid: 's%3Aabcd', any: jwt };
  const hidden = hiddenValues(names, values);
  assert.deepEqual(Object.keys(hidden).sort(), ['any', 'jeton', 'k', 'refresh', 'sid', 't']);
  const url = `${origin}/carnets/carnet-1234?token=lien-abcdef&page=2`;
  assert.equal(hideIn(url, hidden), `${origin}/carnets/carnet-1234?token={{t}}&page=2`);
  assert.deepEqual(hideIn({ who: 'Alice Martin', n: '12345', bearer: jwt }, hidden), { who: 'Alice Martin', n: '12345', bearer: '{{any}}' });
  for (const n of ['token', 'access_token', 'X-Api-Key', 'connect.sid', 'Authorization', 'refreshToken', 'session']) assert.ok(isCredentialName(n), n);
  for (const n of ['author', 'sessionCount', 'authorId', 'carnet', 'keyboard', 'tokenizer']) assert.ok(!isCredentialName(n), n);
});

test('une capture employée comme accréditation dans un cookie, un champ ou une clé JSON est sensible', async () => {
  const { sensitiveNames } = await import('../src/http.ts');
  const action = (request: any, capture?: any) => ({ alias: 'x', request: { method: 'POST', path: '/x', ...request }, ...(capture ? { capture } : {}) });
  const steps = [
    action({}, { a: { query: 'jsonpath "$.a"' }, b: { query: 'jsonpath "$.b"' }, c: { query: 'jsonpath "$.c"' }, d: { query: 'jsonpath "$.d"' }, e: { query: 'jsonpath "$.e"' }, id: { query: 'jsonpath "$.id"' } }),
    action({ cookies: { theme: '${a}' } }),
    action({ form: { api_key: '${b}', name: '${id}' } }),
    action({ body: '{"refresh_token": "${c}", "id": "${id}"}', bodyType: 'json' }),
    action({ headers: { 'X-CSRF-Token': '${d}' } }),
    action({ json: { secret: '${e}', list: '${id}' } }),
  ];
  assert.deepEqual(sensitiveNames(steps, {}).sort(), ['a', 'b', 'c', 'd', 'e']);
});

test('pas HTTP sans couverture serveur : l\'avertissement porte la raison donnée par l\'inspecteur', async () => {
  const http = await import('node:http');
  const { HttpClient } = await import('../src/http.ts');
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const pool = { query: async () => ({ rows: [{ n: 1 }] }) } as any;
  const [entry] = parseHurl(`# Lire\nGET ${origin}/x\n`, origin);
  try {
    const missed = { hold: async () => {}, release: async () => Object.assign([], { missed: 'inspecteur non joint (fetch failed)' }) } as any;
    const a = await new HttpClient().step({ action: entry, contract: { baseUrl: origin, sources: [] } as any, pool, server: missed, variables: {} });
    assert.ok(a.warnings.includes('couverture serveur absente : inspecteur non joint (fetch failed)'), a.warnings.join(' | '));
    const silent = { hold: async () => {}, release: async () => [] } as any;
    const b = await new HttpClient().step({ action: entry, contract: { baseUrl: origin, sources: [] } as any, pool, server: silent, variables: {} });
    assert.ok(b.warnings.includes('couverture serveur absente : inspecteur non joint'));
  } finally {
    server.close();
  }
});

test('une valeur ignorée de même forme aux deux passages se signale avec sa forme', async () => {
  const { sameShape } = await import('../src/hurl.ts');
  assert.equal(sameShape('jsonpath "$.addedAt"', { addedAt: '2026-11-21T10:00:00.000Z' }, {}, { addedAt: '2026-11-21T11:00:00.000Z' }, {}), 'isIsoDate');
  assert.equal(sameShape('jsonpath "$.addedAt"', { addedAt: '2026-11-21T10:00:00.000Z' }, {}, { addedAt: 1795258102882 }, {}), null);
});

test('le banc relit et vérifie tout texte qu\'il écrit : clés entière, texte, booléen, variable dans un filtre', async () => {
  const { rereadText } = await import('../src/hurl.ts');
  const first = {
    body: { books: [{ id: 41, title: 'Dune', done: true, 'a b': 1 }, { id: 42, title: 'Fondation', done: false, 'a b': 2 }], tags: [{ name: 'classique', n: 1 }], note: 'ligne\r\nsuite' },
    headers: { 'content-type': 'application/json' },
    vars: { id: '41', other: '42' },
  };
  const second = { ...first, body: { ...first.body, books: [{ id: 51, title: 'Dune', done: true, 'a b': 1 }, { id: 52, title: 'Fondation', done: false, 'a b': 2 }] }, vars: { id: '51', other: '52' } };
  const { asserts } = inferAsserts(first, second, {});
  assert.ok(asserts.includes('jsonpath "$.books[?@.id=={{id}}].title" == "Dune"'), asserts.join('\n'));
  const entry = { alias: 'Lire', request: { method: 'GET', path: '/api' }, status: 200, asserts: [...asserts, "jsonpath \"$.books[?@.id=='{{id}}' || @.id=={{id}}].done\" == true", 'jsonpath "$.books[?@.done==true]" exists'] };
  const text = renderHurl([entry], base);
  const response = (b: typeof first) => ({ status: 200, headers: Object.entries(b.headers) as [string, string][], setCookies: [], text: JSON.stringify(b.body), json: b.body });
  assert.deepEqual(rereadText(text, base, [{ response: response(first), vars: first.vars }]), []);
  assert.deepEqual(rereadText(text, base, [{ response: response(second), vars: second.vars }]), []);
  const [again] = parseHurl(text, base);
  assert.deepEqual(again.asserts, entry.asserts);
});

test('accolades doubles d\'une réponse écrites \\u{7b}, relues comme du texte ; liste de valeurs par contains', async () => {
  const { rereadText } = await import('../src/hurl.ts');
  const app = 'http://127.0.0.1:4460';
  const [login, add] = parseHurl(
    `# Ouvrir une session\nPOST ${app}/api/reading/session\n{"password": "{{reading_password}}"}\nHTTP 201\n[Captures]\ntoken: jsonpath "$.token"\n\n` +
      `# Ajouter avec étiquettes\nPOST ${app}/api/reading/lists/{{list}}/items\nAuthorization: Bearer {{token}}\n{"title": "a\\u007b{b}}c", "labels": {"\\u007b{y}}": "x\\u007b{z}}", "tags": ["\\u007b{t}}", "u"]}}\n`,
    app,
  );
  const pass = (id: string, at: string) => ({
    body: { id, title: 'a{{b}}c', addedAt: at, labels: { '{{y}}': 'x{{z}}', tags: ['{{t}}', 'u'] } },
    headers: { 'content-type': 'application/json; charset=utf-8' },
    vars: { token: 'jeton', list: 'liste' },
  });
  const first = pass('0d9ad2e6-3c58-4a0b-9e0b-0c9b1c8a4f10', '2026-11-21T10:00:00.000Z');
  const second = pass('5f7c1b2a-8e1d-4c3b-a6f4-2b9e7d1c0a33', '2026-11-21T11:00:00.000Z');
  const { asserts } = inferAsserts(first, second, { generated: ['list'] });
  assert.ok(asserts.includes('jsonpath "$.title" == "a\\u{7b}{b}}c"'), asserts.join('\n'));
  assert.ok(asserts.includes('jsonpath "$.labels[\'\\u{7b}{y}}\']" == "x\\u{7b}{z}}"'), asserts.join('\n'));
  assert.ok(asserts.includes('jsonpath "$.labels.tags" contains "\\u{7b}{t}}"'), asserts.join('\n'));
  const text = renderHurl([{ ...login, status: 201 }, { ...add, status: 201, asserts }], app);
  const response = (b: ReturnType<typeof pass>) => ({ status: 201, headers: Object.entries(b.headers) as [string, string][], setCookies: [], text: JSON.stringify(b.body), json: b.body });
  const login1 = { status: 201, headers: [] as [string, string][], setCookies: [], text: '{"token":"jeton"}', json: { token: 'jeton' } };
  assert.deepEqual(rereadText(text, app, [{ response: login1, vars: {} }, { response: response(second), vars: { ...second.vars, y: 'piège', b: 'piège', z: 'piège', t: 'piège' } }]), []);
});

test('corps texte vide omis dans renderHurl (pas de bloc ```\\n\\n```) et relu proprement', async () => {
  const { requestBlock, rereadText } = await import('../src/hurl.ts');
  const emptyEntry = {
    alias: 'Import maket vide refusé',
    request: { method: 'POST', path: '/api/import-maket', headers: { 'content-type': 'application/octet-stream' }, body: '', bodyType: 'text' as const },
    status: 400,
    asserts: ['jsonpath "$.error" == "Empty upload"'],
  };
  const nonEmptyEntry = {
    alias: 'Import maket invalide refusé',
    request: { method: 'POST', path: '/api/import-maket', headers: { 'content-type': 'application/octet-stream' }, body: 'not-a-valid-bundle', bodyType: 'text' as const },
    status: 400,
    asserts: ['jsonpath "$.error" exists'],
  };
  const rendered = renderHurl([emptyEntry, nonEmptyEntry], base);
  assert.doesNotMatch(rendered, /```\n\n```/);
  assert.equal(
    rendered,
    [
      '# Import maket vide refusé',
      `POST ${base}/api/import-maket`,
      'content-type: application/octet-stream',
      'HTTP 400',
      '[Asserts]',
      'jsonpath "$.error" == "Empty upload"',
      '',
      '# Import maket invalide refusé',
      `POST ${base}/api/import-maket`,
      'content-type: application/octet-stream',
      '```',
      'not-a-valid-bundle',
      '```',
      'HTTP 400',
      '[Asserts]',
      'jsonpath "$.error" exists',
      '',
    ].join('\n'),
  );
  const reparsed = parseHurl(rendered, base);
  assert.equal(reparsed[0].request.body, undefined);
  assert.equal(reparsed[1].request.body, 'not-a-valid-bundle');
  assert.equal(renderHurl(reparsed, base), rendered);
  assert.equal(requestBlock(emptyEntry, base), requestBlock(reparsed[0], base));
  assert.deepEqual(
    rereadText(rendered, base, [
      { response: response({ error: 'Empty upload' }, { status: 400 }), vars: {} },
      { response: response({ error: 'Invalid bundle' }, { status: 400 }), vars: {} },
    ]),
    [],
  );
});
