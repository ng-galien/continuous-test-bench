import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedFunctionsInStep, functionName, deletedLabel, hoistCommonDesignations, leftPages, notExecutedLabel, settleDesignations, summarizeFromCauses } from '../src/designation.ts';

const contract = {
  sources: [
    { dir: 'app', side: 'server' },
    { dir: 'app/public', side: 'browser', urlPrefix: '/static/' },
  ],
} as any;
const detail = { path: 'app/public/detail.js', side: 'browser' as const, fromHash: 'a', toHash: 'b', newChanged: [22], functions: ['load'] };
const network = [{ path: '/static/detail.js' }];

test('un script du navigateur chargé dans le pas sans s exécuter est désigné avec l erreur de page', () => {
  const out = changedFunctionsInStep(contract, {}, [detail], network, ['pageerror: Unexpected end of input'], () => '');
  assert.deepEqual(out, [{ file: 'app/public/detail.js', function: notExecutedLabel, lines: [22], pageErrors: ['pageerror: Unexpected end of input'] }]);
});

test('sans erreur de page, un script chargé sans couverture n est pas désigné', () => {
  assert.deepEqual(changedFunctionsInStep(contract, {}, [detail], network, [], () => ''), []);
  assert.deepEqual(changedFunctionsInStep(contract, {}, [detail], [], ['pageerror: x'], () => ''), []);
});

test('une désignation exécutée dans le pas de chaque groupe figure une fois, sans vider un groupe', () => {
  const gone = { file: 'app/public/detail.js', function: '(fichier supprimé, demandé dans ce pas)', lines: [] };
  const other = { file: 'app/server.js', function: 'route', lines: [3] };
  const own = { file: 'app/public/list.js', function: 'load', lines: [9] };
  const runs = [
    [{ id: 1, changedFunctions: [gone, other] }, { id: 2, changedFunctions: [gone, own] }],
    [{ id: 3, changedFunctions: [gone, own] }],
  ];
  const { inEveryGroup, groupsByRun } = hoistCommonDesignations(runs);
  assert.deepEqual(inEveryGroup, [gone]);
  assert.deepEqual(groupsByRun, [[{ id: 1, changedFunctions: [other] }, { id: 2, changedFunctions: [own] }], [{ id: 3, changedFunctions: [own] }]]);
  const alone = [[{ changedFunctions: [gone] }, { changedFunctions: [gone, other] }]];
  assert.deepEqual(hoistCommonDesignations(alone).inEveryGroup, []);
  assert.deepEqual(hoistCommonDesignations(alone).groupsByRun, alone);
  const earlier = [[{ changedFunctions: [gone, other] }, { changedFunctions: [{ ...gone, inEarlierStep: 1 }, own] }]];
  assert.deepEqual(hoistCommonDesignations(earlier).inEveryGroup, []);
  assert.deepEqual(hoistCommonDesignations([[{ changedFunctions: [gone] }]]).inEveryGroup, []);
});

test('un script qui ne s exécute plus est dit une fois et les écarts qui en découlent sont résumés', () => {
  const broken = { file: 'app/public/detail.js', function: notExecutedLabel, lines: [1], pageErrors: ['pageerror: x'] };
  const other = { file: 'app/server.js', function: 'route', lines: [3] };
  const group = (id: number, step: number, measure: string, changedFunctions: any[]) => ({
    ids: [id], steps: [step], firstAction: `pas ${step}`, measure, kind: 'changed', reference: 'a', observed: 'b', changedFunctions,
  });
  const { causes, perRun } = summarizeFromCauses([
    { journey: 'creation', groups: [group(2, 6, 'text', [broken]), group(1, 6, 'aria', [{ ...broken, inEarlierStep: 6 }, other]), group(3, 7, 'url', [other])] },
    { journey: 'recherche', groups: [group(4, 5, 'aria', [broken])] },
  ]);
  assert.deepEqual(causes, [{ file: 'app/public/detail.js', fact: "script chargé par la page sans s'exécuter", lines: [1], pageErrors: ['pageerror: x'], journeys: ['creation', 'recherche'] }]);
  assert.deepEqual(perRun[0].fromCause, {
    files: ['app/public/detail.js'], deviationCount: 2, steps: [6], byMeasure: { text: 1, aria: 1 },
    first: { step: 6, action: 'pas 6', measure: 'aria', kind: 'changed', reference: 'a', observed: 'b' }, ids: [1, 2],
  });
  assert.deepEqual(perRun[0].groups.map((g) => g.ids), [[3]]);
  assert.deepEqual(perRun[1].groups, []);
  assert.equal(perRun[1].fromCause?.deviationCount, 1);
});

test('sans fichier supprimé ni script cassé, les écarts restent listés', () => {
  const { causes, perRun } = summarizeFromCauses([{ journey: 'j', groups: [{ ids: [1], steps: [1], firstAction: 'a', measure: 'aria', kind: 'changed', reference: 'a', observed: 'b', changedFunctions: [] }] }]);
  assert.deepEqual(causes, []);
  assert.equal(perRun[0].fromCause, undefined);
  assert.equal(perRun[0].groups.length, 1);
});

test('une cause restée en vigueur hors du changement courant est désignée seule, sans ses fonctions', () => {
  const standing = { ...detail, fromHash: 'a', toHash: 'b', newChanged: [], functions: [], standing: true as const };
  const errors = ['pageerror: Unexpected token )'];
  assert.deepEqual(changedFunctionsInStep(contract, {}, [standing], network, errors, () => ''), [
    { file: 'app/public/detail.js', function: notExecutedLabel, lines: [], pageErrors: errors },
  ]);
  const running = { 'app/public/detail.js': { hash: 'b', side: 'browser' as const, lines: [1, 2, 3], functions: [] } };
  assert.deepEqual(changedFunctionsInStep(contract, running, [{ ...standing, newChanged: [1, 2] }], network, [], () => 'function load() {\n}\n'), []);
  const gone = { ...standing, toHash: null };
  assert.deepEqual(changedFunctionsInStep(contract, {}, [gone], network, [], () => ''), [{ file: 'app/public/detail.js', function: '(fichier supprimé, demandé dans ce pas)', lines: [] }]);
});

test('une désignation venue d un changement antérieur nomme ce changement', () => {
  const earlier = { ...detail, change: 205 };
  const running = { 'app/public/detail.js': { hash: 'b', side: 'browser' as const, lines: [22], functions: [] } };
  assert.deepEqual(changedFunctionsInStep(contract, running, [earlier], network, [], () => 'x\n'.repeat(21) + 'function load() {}\n'), [
    { file: 'app/public/detail.js', function: 'load', lines: [22], change: 205 },
  ]);
});

test('une feuille supprimée que la page ne demande plus est désignée comme cause de la requête disparue', () => {
  const css = { path: 'app/public/book-edit/book-edit.css', side: 'browser' as const, fromHash: 'a', toHash: null, newChanged: [], functions: [] };
  const removed = { id: 1, step: 1, measure: 'network', class: 'strict', kind: 'removed', reference: 'GET /static/book-edit/book-edit.css → 200', observed: null, changedFunctions: [] as any[] };
  const before = { id: 3, step: 0, measure: 'aria', class: 'strict', kind: 'added', reference: null, observed: 'x', changedFunctions: [] as any[] };
  const later = { id: 2, step: 3, measure: 'aria', class: 'strict', kind: 'added', reference: null, observed: '- navigation "Pages"', changedFunctions: [] as any[] };
  const changed = settleDesignations(contract, [removed, later, before], [{ ...css, change: 182 }]);
  assert.deepEqual(changed, [removed, later]);
  assert.deepEqual(removed.changedFunctions, [{ file: 'app/public/book-edit/book-edit.css', function: deletedLabel, lines: [], change: 182 }]);
  assert.deepEqual(later.changedFunctions, [{ file: 'app/public/book-edit/book-edit.css', function: deletedLabel, lines: [], change: 182, inEarlierStep: 1 }]);
  assert.deepEqual(before.changedFunctions, []);
  const { causes } = summarizeFromCauses([{ journey: 'tri', groups: [{ ids: [1], steps: [1], firstAction: 'a', measure: 'network', kind: 'removed', reference: removed.reference, observed: null, changedFunctions: removed.changedFunctions }] }]);
  assert.deepEqual(causes.map((c) => [c.file, c.fact]), [['app/public/book-edit/book-edit.css', 'fichier supprimé']]);
});

test('un écart déjà apparu à un pas précédent garde les désignations de sa première apparition', () => {
  const nav = (id: number, step: number, changedFunctions: any[]) => ({ id, step, measure: 'aria', class: 'strict', kind: 'removed', reference: '- navigation "Pages"', observed: null, changedFunctions });
  const shelfCss = { file: 'app/public/shelf/shelf.css', function: '(fichier chargé dans ce pas)', lines: [3], change: 180 };
  const deleteJs = { file: 'app/public/book-edit/delete.js', function: '(niveau module)', lines: [1], inEarlierStep: 6 };
  const first = nav(1, 1, [shelfCss]);
  const later = nav(2, 14, [shelfCss, deleteJs]);
  const changed = settleDesignations(contract, [later, first], []);
  assert.deepEqual(changed, [later]);
  assert.deepEqual(later.changedFunctions, [{ ...shelfCss, inEarlierStep: 1 }]);
  assert.deepEqual(first.changedFunctions, [shelfCss]);
});

test('une page quittée pendant un pas où ses scripts ont agi est signalée pour ses scripts', () => {
  const cov = (file: string) => ({ [file]: { hash: 'h', side: 'browser' as const, lines: [1], functions: [] } });
  const doc = { type: 'document' };
  const steps = [
    { network: [doc], coverage: cov('app/public/list.js') },
    { network: [doc], coverage: cov('app/public/form.js') },
    { network: [{ type: 'fetch' }], coverage: cov('app/public/form.js') },
    { network: [], coverage: {} },
    { network: [{ type: 'fetch' }, doc, { type: 'script' }], coverage: cov('app/public/detail.js') },
  ];
  const left = leftPages('creation', steps);
  assert.deepEqual([...left.keys()], ['app/public/form.js']);
  assert.deepEqual(left.get('app/public/form.js'), [{ journey: 'creation', step: 5 }]);
});

test('le niveau module d un script serveur chargé par le processus observé n est pas dit non exercé', async () => {
  const fs = await import('node:fs');
  const { hashOf } = await import('../src/sources.ts');
  const { uncovered } = await import('../src/designation.ts');
  const rel = 'sample-app/features/notes/store.js';
  const content = fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
  const lines = content.split('\n').map((_, i) => i + 1);
  const file = { path: rel, side: 'server' as const, fromHash: null, toHash: hashOf(content), newChanged: lines, functions: [] };
  const before = uncovered([file], []);
  assert.ok(before.some((u) => u.function === '(niveau module)'));
  const after = uncovered([file], [], [], new Set([rel]));
  assert.ok(!after.some((u) => u.function === '(niveau module)'));
  assert.ok(after.some((u) => u.function === 'bookExists'));
});

test('une ligne d un rappel anonyme nomme la fonction nommée qui l englobe', async () => {
  const { functionIndex } = await import('../src/sources.ts');
  const source = 'async function shelfTags(shelf) {\n  const rows = await q(shelf);\n  return rows.map((row) => ({\n    name: row.name,\n  }));\n}\nconst x = [1].map((n) => n);\n';
  const index = functionIndex(source);
  assert.equal(functionName(index, 2), 'shelfTags');
  assert.equal(functionName(index, 4), 'shelfTags › (anonyme, ligne 3)');
  assert.equal(functionName(index, 7), '(anonyme, ligne 7)');
});
