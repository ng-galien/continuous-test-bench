import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageLines, executedBy, parseLineRange, rangesOf } from '../src/coverage-lines.ts';
import { hashOf } from '../src/sources.ts';

const src = [
  'const routes = [];',
  'function a(x) {',
  '  if (x) {',
  '    return 1;',
  '  }',
  '',
  '  return 2;',
  '}',
  'function b() {',
  '  const y = 3;',
  '  return y;',
  '}',
].join('\n');
const file = 'app/server/routes.js';

function reading() {
  const version = hashOf(src);
  const pool: any = {
    query: async (sql: string) => {
      if (sql.includes('bench_state')) return { rows: [{ loaded: { generation: 1, pid: 7, scripts: { [file]: version } } }] };
      if (sql.includes('s.coverage ? $1'))
        return {
          rows: [
            { journey: 'creer', ordinal: 2, action: { goto: '/routes/nouvelle' }, cov: { hash: version, lines: [2, 3, 4] } },
            { journey: 'lister', ordinal: 1, action: { goto: '/routes' }, cov: { hash: version, lines: [2, 3] } },
          ],
        };
      return { rows: [] };
    },
  };
  return {
    pool,
    contract: { name: 'app', dir: '/srv/app', baseUrl: 'http://127.0.0.1:3000', sources: [{ dir: 'app/server', side: 'server' }] } as any,
    sources: {
      list: async () => [{ path: file, side: 'server' as const, version, language: 'javascript' }],
      read: async (path: string) => (path === file ? { path, version, content: src } : null),
    } as any,
  };
}

test('les plages suivent les lignes significatives et la fonction englobante', () => {
  const fn = (l: number) => (l <= 1 ? null : l <= 8 ? 'a' : 'b');
  assert.deepEqual(rangesOf([7, 10, 11], [1, 2, 3, 4, 7, 10, 11], fn), [
    { from: 7, to: 7, lines: 1, function: 'a' },
    { from: 10, to: 11, lines: 2, function: 'b' },
  ]);
  assert.deepEqual(rangesOf([3, 7], [3, 4, 7], fn), [{ from: 3, to: 3, lines: 1, function: 'a' }, { from: 7, to: 7, lines: 1, function: 'a' }]);
});

test('une plage donnée rend les parcours qui l exécutent, avec leurs pas', () => {
  const hits = { 3: [{ journey: 'creer', step: 2, action: 'POST /routes' }, { journey: 'lister', step: 1, action: 'goto /routes' }], 4: [{ journey: 'creer', step: 2, action: 'POST /routes' }] };
  assert.deepEqual(executedBy(hits, 3, 4), [
    { journey: 'creer', lines: 2, steps: [{ step: 2, action: 'POST /routes' }] },
    { journey: 'lister', lines: 1, steps: [{ step: 1, action: 'goto /routes' }] },
  ]);
  assert.deepEqual(parseLineRange('40-60'), { from: 40, to: 60 });
  assert.deepEqual(parseLineRange('7'), { from: 7, to: 7 });
  assert.throws(() => parseLineRange('9-3'), /début avant la fin/);
});

test('coverage_lines rend les plages non attestées et au démarrage seulement d un fichier, et les parcours d une ligne', async () => {
  const out: any = await coverageLines(reading(), 'app/server/routes.js');
  assert.deepEqual([out.lines, out.byStep, out.startupOnly, out.notAttested], [8, 3, 1, 4]);
  assert.deepEqual(out.notAttestedRanges, [{ from: 7, to: 7, lines: 1, function: 'a' }, { from: 9, to: 11, lines: 3, function: 'b' }]);
  assert.deepEqual(out.startupOnlyRanges, [{ from: 1, to: 1, lines: 1, function: null }]);
  assert.equal(out.range, undefined);
  const line: any = await coverageLines(reading(), 'server/routes.js', '3');
  assert.equal(line.file, 'app/server/routes.js');
  assert.deepEqual(line.range, {
    from: 3, to: 3, function: 'a',
    executedBy: [
      { journey: 'creer', lines: 1, steps: [{ step: 2, action: 'aller à /routes/nouvelle' }] },
      { journey: 'lister', lines: 1, steps: [{ step: 1, action: 'aller à /routes' }] },
    ],
  });
  await assert.rejects(coverageLines(reading(), 'routes.js'), /Fichier inconnu des sources de app : routes\.js\. Fichiers de ce nom : app\/server\/routes\.js/);
});
