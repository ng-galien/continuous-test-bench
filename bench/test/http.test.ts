import assert from 'node:assert/strict';
import test from 'node:test';
import { compareStep, type Measures } from '../src/compare.ts';
import type { Rules } from '../src/config.ts';
import { validateAction } from '../src/common.ts';
import { httpActionProblem, jsonAt } from '../src/http.ts';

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

test('un pas HTTP sans alias ou à l\'alias trop long est refusé avec sa raison', () => {
  const request = { method: 'GET', path: '/api/books/${book}' };
  assert.match(httpActionProblem({ request })!, /alias manquant/);
  assert.match(httpActionProblem({ alias: '  ', request })!, /alias manquant/);
  assert.match(httpActionProblem({ alias: 'Compter les livres de chaque étiquette de l\'étagère', request })!, /alias trop long \(51 caractères, 40 au plus\)/);
  assert.equal(httpActionProblem({ alias: 'Lire le livre', request }), null);
  assert.equal(validateAction({ alias: 'Lire le livre', request }), true);
  assert.equal(validateAction({ alias: 'Créer', request: { ...request, json: {}, form: {} } }), false);
  assert.equal(validateAction({ alias: 'Créer', request, capture: { book: { json: '$.id' } } }), true);
});

test('une capture lit une valeur du corps par son chemin', () => {
  const body = { tags: [{ name: 'classique', books: 2 }], id: 7 };
  assert.equal(jsonAt(body, '$.id'), 7);
  assert.equal(jsonAt(body, '$.tags[0].books'), 2);
  assert.equal(jsonAt(body, '$.missing.x'), undefined);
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
