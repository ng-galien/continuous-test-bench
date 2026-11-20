import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedFunctionsInStep, hoistCommonDesignations, notExecutedLabel, summarizeFromCauses } from '../src/designation.ts';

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

test('une désignation commune à tous les groupes figure une fois', () => {
  const gone = { file: 'app/public/detail.js', function: '(fichier supprimé, demandé dans ce pas)', lines: [] };
  const other = { file: 'app/server.js', function: 'route', lines: [3] };
  const runs = [
    [{ id: 1, changedFunctions: [gone, other] }, { id: 2, changedFunctions: [{ ...gone, step: 6, inEarlierStep: 6 }] }],
    [{ id: 3, changedFunctions: [gone] }],
  ];
  const { inEveryGroup, groupsByRun } = hoistCommonDesignations(runs);
  assert.deepEqual(inEveryGroup, [gone]);
  assert.deepEqual(groupsByRun, [[{ id: 1, changedFunctions: [other] }, { id: 2, changedFunctions: [] }], [{ id: 3, changedFunctions: [] }]]);
  const partial = hoistCommonDesignations([[{ changedFunctions: [gone] }, { changedFunctions: [other] }]]);
  assert.deepEqual(partial.inEveryGroup, []);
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
