import { test } from 'node:test';
import assert from 'node:assert/strict';
import { journeyTexts, searchJourneys } from '../src/journey-search.ts';

const http = {
  name: 'api-catalogue',
  definition: {
    name: 'api-catalogue', title: 'Catalogue', variables: {},
    actions: [
      { alias: 'Lister les applications', request: { method: 'GET', path: '/api/apps' }, status: 200, asserts: ['jsonpath "$.apps" isList'] },
      { alias: 'Créer', request: { method: 'POST', path: '/api/apps', json: { slug: '${app}' } }, status: 201, asserts: ['jsonpath "$.slug" == "{{app}}"'] },
    ],
  },
};
const browser = {
  name: 'galerie@membre',
  definition: { name: 'galerie@membre', title: 'Galerie', variables: {}, actions: [{ goto: '/galerie' }, { click: { role: 'button', name: 'Enregistrer' } }] },
};

function reading() {
  const queries: unknown[][] = [];
  const pool: any = {
    query: async (sql: string, params: unknown[]) => {
      queries.push(params);
      assert.match(sql, /r\.replaced_at is null/);
      return { rows: [http, browser] };
    },
  };
  return { id: 12, pool, contract: { name: 'app', baseUrl: 'http://127.0.0.1:4466' } as any, queries };
}

test('la recherche rend parcours, pas et ligne, dans les requêtes, corps, assertions et actions de navigateur', async () => {
  const b = reading();
  const path = await searchJourneys(b, '/API/apps');
  assert.deepEqual(path.found, [
    { journey: 'api-catalogue', step: 1, line: 'GET http://127.0.0.1:4466/api/apps' },
    { journey: 'api-catalogue', step: 2, line: 'POST http://127.0.0.1:4466/api/apps' },
  ]);
  assert.deepEqual([path.searched, path.journeys], [2, 1]);
  assert.deepEqual(b.queries[0], [12]);
  assert.deepEqual((await searchJourneys(b, 'isList')).found, [{ journey: 'api-catalogue', step: 1, line: 'jsonpath "$.apps" isList' }]);
  assert.deepEqual((await searchJourneys(b, '{{app}}')).found.map((f) => f.step), [2, 2]);
  assert.deepEqual((await searchJourneys(b, 'enregistrer')).found, [{ journey: 'galerie@membre', step: 2, line: 'cliquer sur button « Enregistrer »' }]);
  await assert.rejects(searchJourneys(b, '  '), /texte vide/);
});

test('le texte de tous les parcours actifs : Hurl pour HTTP, un pas décrit par ligne pour le navigateur', async () => {
  const { journeys } = await journeyTexts(reading());
  assert.deepEqual(journeys.map((j) => [j.journey, j.kind]), [['api-catalogue', 'http'], ['galerie@membre', 'browser']]);
  assert.match(journeys[0].text, /^# Lister les applications\nGET http:\/\/127\.0\.0\.1:4466\/api\/apps\nHTTP 200\n\[Asserts\]\njsonpath "\$\.apps" isList\n\n# Créer\nPOST /);
  assert.equal(journeys[1].text, '1. aller à /galerie\n2. cliquer sur button « Enregistrer »\n');
});
