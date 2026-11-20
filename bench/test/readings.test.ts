import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingCoverage } from '../src/readings.ts';

test('la couverture d une exécution en attente de validation est dite avec sa proposition', async () => {
  const coverage = { 'sample-app/public/books/detail.js': { hash: 'v2', side: 'browser', lines: [1, 2, 3, 4], functions: [] }, 'sample-app/public/old.js': { hash: 'v0', side: 'browser', lines: [1], functions: [] } };
  const b: any = {
    pool: { query: async () => ({ rows: [{ proposal: 33, journey: 'creation-livre', run: 600, coverage }] }) },
    sources: { list: async () => [{ path: 'sample-app/public/books/detail.js', version: 'v2' }, { path: 'sample-app/public/old.js', version: 'v1' }] },
  };
  const out = await pendingCoverage(b, new Map([['sample-app/public/books/detail.js', 0]]));
  assert.deepEqual(out, [{ proposal: 33, journey: 'creation-livre', run: 600, files: [{ file: 'sample-app/public/books/detail.js', executedLines: 4, exercisedByReferences: 0 }] }]);
});
