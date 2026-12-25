import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerpt, leavesWith, observedLine, searchObserved } from '../src/observed-search.ts';

test('les feuilles qui portent la valeur rendent leur chemin, sans casse', () => {
  const measures = { aria: ['- main', '  - link "Groupe-5420CA7E"'], http: { body: { community: { name: 'Gamma groupe-5420ca7e', id: 4 } } } };
  assert.deepEqual(leavesWith(measures, 'groupe-5420ca7e'), [
    { where: 'aria[1]', value: '  - link "Groupe-5420CA7E"' },
    { where: 'http.body.community.name', value: 'Gamma groupe-5420ca7e' },
  ]);
  assert.equal(excerpt('a'.repeat(200) + 'cible' + 'b'.repeat(200), 'cible', 40).includes('cible'), true);
});

test('la recherche observée rend parcours, rejeu, pas et endroit, trois au plus par exécution', async () => {
  const rows = [
    { capture: 9, journey: 'api-groupes', origin: 'run', at: null, run: 77, variables: { tag: 'groupe-5420ca7e' }, step: null, measures: null },
    { capture: 9, journey: 'api-groupes', origin: 'run', at: null, run: 77, variables: null, step: 2, measures: { text: ['groupe-5420ca7e', 'x groupe-5420ca7e'], url: '/c/groupe-5420ca7e' } },
    { capture: 5, journey: 'enregistre', origin: 'session', at: null, run: null, variables: null, step: 1, measures: { text: ['groupe-5420ca7e'] } },
  ];
  let params: unknown[] = [];
  const pool = { query: async (_sql: string, p: unknown[]) => ((params = p), { rows }) } as any;
  const r = await searchObserved(pool, 12, ' groupe-5420ca7e ');
  assert.equal(params[1], '%groupe-5420ca7e%');
  assert.equal(r.total, 4);
  assert.equal(r.journeys, 2);
  assert.deepEqual(r.found.map(observedLine), [
    'api-groupes · rejeu 77 · variable tag · groupe-5420ca7e',
    'api-groupes · rejeu 77 · pas 2 · text[0] · groupe-5420ca7e',
    'api-groupes · rejeu 77 · pas 2 · text[1] · x groupe-5420ca7e',
    'enregistre · enregistrement 5 · pas 1 · text[0] · groupe-5420ca7e',
  ]);
  await assert.rejects(searchObserved(pool, 12, '  '), /texte vide/);
});
