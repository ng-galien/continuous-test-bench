import assert from 'node:assert/strict';
import test from 'node:test';
import { compareStep, type Measures } from '../src/compare.ts';
import type { Rules } from '../src/config.ts';
import { validateAction } from '../src/common.ts';
import { captureValue } from '../src/hurl.ts';

const rules: Rules = {
  version: 1,
  volatile: [{ name: 'identifiant-livre', description: '', pattern: '(?<=/books/)\\d+', measures: ['body'] }],
  budgets: { requests: { ratio: 0.5, absolute: 2 }, latencyMs: { ratio: 3, absolute: 2500 }, pageHeight: { ratio: 0.25, absolute: 40 } },
} as Rules;

const step = (status: number, body: unknown, captured: Record<string, string> = {}): Measures => ({
  url: 'http://app/api',
  aria: [],
  text: [],
  network: [],
  console: [],
  pageHeight: 0,
  durationMs: 10,
  http: { method: 'GET', path: '/api', status, headers: { 'content-type': 'application/json' }, body, captured },
});

test('un pas HTTP n\'entre plus en JSON : seules les actions de navigateur passent par action', () => {
  const request = { method: 'GET', path: '/api/books/${book}' };
  assert.equal(validateAction({ alias: 'Lire le livre', request }), false);
  assert.equal(validateAction({ goto: '/shelves/a' }), true);
});

test('une capture d\'un pas enregistré avant le texte Hurl se lit encore', () => {
  const body = { tags: [{ name: 'classique', books: 2 }], id: 7 };
  const r = { status: 200, headers: [['location', '/b/7']] as [string, string][], setCookies: [], text: '', json: body };
  assert.equal(captureValue({ json: '$.id' }, r, {}), 7);
  assert.equal(captureValue({ json: '$.tags[0].books' }, r, {}), 2);
  assert.equal(captureValue({ json: '$.missing.x' }, r, {}), undefined);
  assert.equal(captureValue({ header: 'Location' }, r, {}), '/b/7');
});

test('statut et corps comparés ; clés dans tout ordre, valeur capturée et valeur volatile ignorées', () => {
  const ref = step(200, { title: 'Dune', id: 57, href: '/books/57', count: 157 }, { book: '57' });
  const obs = step(200, { id: 63, count: 157, href: '/books/63', title: 'Dune' }, { book: '63' });
  const same = compareStep(ref, obs, rules, { book: '57' }, { book: '63' }, ['book']);
  assert.deepEqual(same.deviations, []);
  assert.deepEqual(same.volatileIgnored.map((v) => v.rules), [['identifiant-livre']]);

  const changed = compareStep(ref, step(409, { id: 63, count: 2, href: '/books/63', title: 'Dune' }), rules, { book: '57' }, { book: '63' }, ['book']);
  assert.deepEqual(
    changed.deviations.map((d) => [d.measure, d.kind, d.reference, d.observed]),
    [
      ['status', 'changed', 200, 409],
      ['body', 'changed', 'count: 157', 'count: 2'],
    ],
  );
});

test('une valeur capturée se masque seulement quand elle est la valeur entière', async () => {
  const { mask, variablesIn } = await import('../src/compare.ts');
  const none: Rules = { version: 1, volatile: [], budgets: rules.budgets };
  assert.equal(mask('http://127.0.0.1:4461/api/carnets/c/notes', 'url', none, { note: '1' }, ['note']).masked, 'http://127.0.0.1:4461/api/carnets/c/notes');
  assert.equal(mask('id: 1', 'body', none, { note: '1' }, ['note']).masked, 'id: ${note}');
  assert.equal(mask('text: Note 1', 'body', none, { note: '1' }, ['note']).masked, 'text: Note 1');
  assert.deepEqual(variablesIn('/carnets/carnet-ab12', 'url', { carnet: 'carnet-ab12' }), ['carnet']);
});

test('un pas porteur d\'assertions est comparé par elles : l\'assertion non tenue est l\'écart', () => {
  const ref = step(201, { id: 'a1', addedAt: '2026-11-21T10:00:00.000Z' });
  const obs = step(201, { id: 'b2', addedAt: 'hier' });
  obs.http!.failed = [{ expected: 'jsonpath "$.addedAt" isIsoDate', actual: '"hier"' }];
  const out = compareStep(ref, obs, rules, {}, {}, []);
  assert.deepEqual(out.deviations.map((d) => [d.measure, d.reference, d.observed]), [['body', 'jsonpath "$.addedAt" isIsoDate', '"hier"']]);
  obs.http!.failed = [];
  assert.deepEqual(compareStep(ref, obs, rules, {}, {}, []).deviations, []);
});

test('un pas porteur d\'assertions garde la forme de sa réponse enregistrée : champ ajouté, élément ajouté sans count', () => {
  const ref = step(200, { list: 'l', items: [{ id: 'a', title: 'Dune' }, { id: 'b', title: 'Fondation' }] });
  const obs = step(200, { list: 'l', isbn: null, items: [{ id: 'c', title: 'Fondation', rank: 2 }, { id: 'd', title: 'Dune' }, { id: 'e', title: 'Hypérion' }] });
  obs.http!.failed = [];
  const pick = (checked: any) => compareStep(ref, obs, rules, {}, {}, [], checked).deviations.map((d) => [d.kind, d.reference, d.observed]);
  assert.deepEqual(pick({ asserts: [] }), [
    ['added', null, 'isbn: null'],
    ['added', null, 'items[0].rank: 2'],
    ['changed', 'items: 2 éléments', 'items: 3 éléments'],
  ]);
  assert.deepEqual(pick({ asserts: ['jsonpath "$.items" count == 2'], ignored: [{ query: 'jsonpath "$.isbn"' }, { query: "jsonpath \"$.items[?@.id=='c'].rank\"" }] }), []);
});

test('un pas vers une route du banc n attend aucune trace serveur, un pas local attend au plus 200 ms', async () => {
  const http = await import('node:http');
  const { HttpClient } = await import('../src/http.ts');
  const { parseHurl } = await import('../src/hurl.ts');
  const server = http.createServer((_req, res) => res.end('{}'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // Aucune trace serveur ne parvient jamais au banc.
  const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
  const coverage = { hold: async () => {}, release: async () => [] } as any;
  const untraced = { baseUrl: origin, sources: [] } as any;
  const contract = { ...untraced, traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' } };
  const [stub, app] = parseHurl(`# Payer au bouchon\nPOST ${origin}/__ctb/stubs/stripe/complete/s1\nHTTP 200\n\n# Lire\nGET ${origin}/api/x\nHTTP 200\n`, origin);
  try {
    let t = performance.now();
    const a = await new HttpClient().step({ action: stub, contract, pool, server: coverage, variables: {} });
    assert.ok(performance.now() - t < 150, `bouchon : ${performance.now() - t} ms`);
    assert.deepEqual(a.warnings.filter((w) => w.startsWith('traces serveur')), []);
    t = performance.now();
    const b = await new HttpClient().step({ action: app, contract, pool, server: coverage, variables: {} });
    assert.ok(performance.now() - t < 1000, `application : ${performance.now() - t} ms`);
    assert.ok(b.warnings.includes("traces serveur : 0 reçue(s) sur 1 requête(s) vers l'application après 200 ms"), b.warnings.join(' | '));
    const c = await new HttpClient().step({ action: app, contract: untraced, pool, server: coverage, variables: {} });
    assert.deepEqual(c.warnings.filter((w) => w.startsWith('traces serveur')), [], 'projet sans traces déclarées');
  } finally {
    server.close();
  }
});
