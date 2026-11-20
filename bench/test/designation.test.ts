import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedFunctionsInStep, hoistCommonDesignations, notExecutedLabel } from '../src/engine.ts';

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
