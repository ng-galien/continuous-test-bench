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

import { coverage, coverageMap } from '../src/readings.ts';
import { hashOf } from '../src/sources.ts';

const loadedSrc = ['const routes = [];', 'function a() {', '  return 1;', '}'].join('\n');
const unloadedSrc = ['const x = 1;', 'function b() {', '  return 2;', '}'].join('\n');

/** Capture de sélection propre à chaque lecture : la couverture d'une capture finie est gardée par son numéro. */
let captureSeq = 0;

/** Réponse du faux pool aux lectures de la couverture : référence active, puis pas de sa capture de sélection. */
function selectionRows(sql: string, capture: number, coverage: object) {
  if (sql.includes('r.selection_capture_id as capture from reference')) return { rows: [{ name: 'parcours', project_id: 1, capture }] };
  if (sql.includes('from capture_step s where s.capture_id = any')) return { rows: [{ capture_id: capture, ordinal: 1, coverage, network: [] }] };
  return null;
}

function reading(loaded: Record<string, string> | null) {
  const files: Record<string, string> = { 'app/server/loaded.js': loadedSrc, 'app/server/unloaded.js': unloadedSrc };
  const capture = ++captureSeq;
  const pool: any = {
    capture,
    query: async (sql: string) => {
      if (sql.includes('bench_state')) return { rows: loaded ? [{ loaded: { generation: 1, pid: 7, scripts: loaded } }] : [] };
      const sel = selectionRows(sql, capture, { 'app/server/loaded.js': { hash: hashOf(loadedSrc), side: 'server', lines: [3], functions: [{ name: 'a', start: 2, end: 4 }] } });
      if (sel) return sel;
      return { rows: [] };
    },
  };
  return {
    id: 1,
    pool,
    contract: { name: 'app', dir: '/srv/app', baseUrl: 'http://127.0.0.1:3000', sources: [{ dir: 'app/server', side: 'server' }] } as any,
    sources: {
      list: async () => Object.entries(files).map(([path, c]) => ({ path, side: 'server' as const, version: hashOf(c), language: 'javascript' })),
      read: async (path: string) => (files[path] ? { path, version: hashOf(files[path]), content: files[path] } : null),
    },
  };
}

test('un script serveur jamais chargé compte ses lignes comme non attestées, un script chargé compte son niveau module au démarrage', async () => {
  const map = await coverageMap(reading({ 'app/server/loaded.js': hashOf(loadedSrc) }));
  const by = Object.fromEntries(map.files.map((f) => [f.file, f]));
  assert.deepEqual(
    [by['app/server/loaded.js']].map(({ lines, exercised, byStep, startupOnly, notAttested }) => ({ lines, exercised, byStep, startupOnly, notAttested })),
    [{ lines: 3, exercised: 3, byStep: 2, startupOnly: 1, notAttested: 0 }],
  );
  assert.deepEqual(
    [by['app/server/unloaded.js']].map(({ lines, exercised, byStep, startupOnly, notAttested }) => ({ lines, exercised, byStep, startupOnly, notAttested })),
    [{ lines: 3, exercised: 0, byStep: 0, startupOnly: 0, notAttested: 3 }],
  );
  assert.equal(map.exercisedShare, 50);
});

test('chargé à une autre version, le niveau module n est pas attesté ; coverage_read rend les trois classes au total', async () => {
  const out = await coverage(reading({ 'app/server/loaded.js': 'ancienne' }));
  assert.deepEqual([out.lines, out.byStep, out.startupOnly, out.notAttested, out.exercisedShare, out.byStepShare], [6, 2, 0, 4, 33.3, 33.3]);
  assert.match(out.note, /notAttested/);
  const none = await coverage(reading(null));
  assert.equal(none.startupOnly, 0);
});

test('une capture de référence sans détail de blocs : coverage_read ne donne pas de part et dit d attendre le redémarrage', async () => {
  const b = reading({ 'app/server/loaded.js': hashOf(loadedSrc) });
  const query = b.pool.query;
  b.pool.query = async (sql: string) =>
    selectionRows(sql, b.pool.capture, { 'app/server/loaded.js': { hash: hashOf(loadedSrc), side: 'server', lines: [], functions: [{ name: 'a', start: 2, end: 4, coarse: true }] } }) ?? query(sql);
  const out = await coverage(b);
  assert.equal(out.exercisedShare, null);
  assert.equal(out.byStepShare, null);
  assert.deepEqual(out.withoutDetail, ['app/server/loaded.js']);
  assert.match(out.measure ?? '', /^mesure sans détail, application à redémarrer/);
  const detailed = await coverage(reading({ 'app/server/loaded.js': hashOf(loadedSrc) }));
  assert.equal(detailed.measure, undefined);
  assert.equal(typeof detailed.exercisedShare, 'number');
});
