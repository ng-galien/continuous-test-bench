import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import type pg from 'pg';
import type { Contract } from '../src/config.ts';
import { isScript } from '../src/common.ts';
import { classifyContent } from '../src/coverage.ts';
import { ingestRemoteCoverage, parseRemoteCoverage } from '../src/otlp.ts';
import { functionIndex, hashOf, significantLines } from '../src/sources.ts';
import {
  hasRemoteCoverageCollector,
  mergeStepCoverage,
  recordRemoteCoverage,
  resetRemoteCoverageState,
  resolveRemoteCoverage,
  takeRemoteCoverage,
  trackTrace,
  waitForRemoteCoverage,
} from '../src/step-trace.ts';

test('parseRemoteCoverage décode un lot JSON, un tableau ou du gzip, et le signal ready', () => {
  const ready = parseRemoteCoverage(Buffer.from(JSON.stringify({ service: 'budget-api', ready: true })));
  assert.equal(ready.readyService, 'budget-api');
  assert.deepEqual(ready.entries, []);

  const single = parseRemoteCoverage(
    Buffer.from(
      JSON.stringify({
        service: 'budget-api',
        traceId: 'AABBCCDD11223344556677889900AABB',
        files: [{ path: 'demo/budget/service/BudgetService.java', lines: [12, 14, -1, 0, 14] }],
      }),
    ),
  );
  assert.equal(single.entries.length, 1);
  assert.equal(single.entries[0].traceId, 'aabbccdd11223344556677889900aabb');
  assert.deepEqual(single.entries[0].files[0].lines, [12, 14, 14]);

  const gz = zlib.gzipSync(
    Buffer.from(
      JSON.stringify({
        service: 'budget-client',
        entries: [{ traceId: '11112222333344445555666677778888', files: [{ path: 'budget/serveur.mjs', lines: [5, 6] }] }],
      }),
    ),
  );
  const batch = parseRemoteCoverage(gz, 'gzip');
  assert.equal(batch.entries.length, 1);
  assert.equal(batch.entries[0].service, 'budget-client');
  assert.deepEqual(batch.entries[0].files[0].lines, [5, 6]);
});

test('isScript, functionIndex et significantLines supportent Java et Dart sans compter les imports', () => {
  assert.equal(isScript('budget-api/src/main/java/demo/budget/BudgetService.java'), true);
  assert.equal(isScript('budget-mobile/lib/main.dart'), true);
  assert.equal(isScript('budget-client/style.css'), false);

  const javaSource = [
    'package demo.budget.service;',
    '',
    'import java.util.List;',
    '',
    'public class BudgetService {',
    '  // Commentaire',
    '  public int total(List<Integer> values) {',
    '    int sum = 0;',
    '    for (int v : values) {',
    '      sum += v;',
    '    }',
    '    return sum;',
    '  }',
    '}',
  ].join('\n');

  const fns = functionIndex(javaSource, 'budget-api/src/main/java/demo/budget/service/BudgetService.java');
  assert.deepEqual(fns, [{ name: 'total', start: 7, end: 13 }]);

  const sig = significantLines(javaSource, javaSource.split('\n').map((_, i) => i + 1), 'BudgetService.java');
  assert.equal(sig.includes(1), false, 'package ignoré');
  assert.equal(sig.includes(3), false, 'import ignoré');
  assert.equal(sig.includes(5), false, 'en-tête de classe ignoré');
  assert.equal(sig.includes(6), false, 'commentaire ignoré');
  assert.equal(sig.includes(7), false, 'signature de méthode ignorée');
  assert.equal(sig.includes(8), true, 'corps exécutable compté');
  assert.equal(sig.includes(9), true, 'boucle for comptée');
  assert.equal(sig.includes(12), true, 'return compté');

  const textBlockJava = [
    'public class Repo {',            // 1
    '  public String sql() {',        // 2
    '    var q = """',                // 3
    '      SELECT id',                // 4
    '      FROM compte',              // 5
    '      """.formatted();',         // 6
    '    return q;',                  // 7
    '  }',                            // 8
    '}',                              // 9
  ].join('\n');
  const tbSig = significantLines(textBlockJava, [1, 2, 3, 4, 5, 6, 7, 8, 9], 'Repo.java');
  assert.deepEqual(tbSig, [3, 6, 7], 'lignes internes de text block SQL ignorées');

  const classes = classifyContent(javaSource, 'server', [8, 9, 10, 12], false, 'BudgetService.java');
  assert.deepEqual(classes.byStep, [8, 9, 10, 12]);
});

test('ingestRemoteCoverage filtre sur acceptTrace et réveille waitForRemoteCoverage', async () => {
  resetRemoteCoverageState();
  const tracked = trackTrace('abcdef0123456789abcdef0123456789');
  const acceptTrace = (traceId: string) => traceId === tracked;

  try {
    // 1. Enregistrement ready
    const readyRes = ingestRemoteCoverage(Buffer.from(JSON.stringify({ service: 'budget-api', ready: true })), undefined, acceptTrace);
    assert.deepEqual(readyRes, { ok: true, accepted: 0 });
    assert.equal(hasRemoteCoverageCollector('budget-api'), true);

    // 2. Trace non suivie ignorée
    const ignoredRes = ingestRemoteCoverage(
      Buffer.from(
        JSON.stringify({
          service: 'budget-api',
          traceId: '00000000000000000000000000000000',
          files: [{ path: 'demo/budget/BudgetService.java', lines: [10] }],
        }),
      ),
      undefined,
      acceptTrace,
    );
    assert.deepEqual(ignoredRes, { ok: true, accepted: 0 });

    // 3. Attente réveillée dès arrivée de la trace suivie
    const waitPromise = waitForRemoteCoverage(tracked, 1500, 20);
    const hitRes = ingestRemoteCoverage(
      Buffer.from(
        JSON.stringify({
          service: 'budget-api',
          traceId: tracked,
          files: [{ path: 'demo/budget/BudgetService.java', lines: [8, 12] }],
        }),
      ),
      undefined,
      acceptTrace,
    );
    assert.deepEqual(hitRes, { ok: true, accepted: 1 });
    assert.equal(await waitPromise, 1);

    const entries = takeRemoteCoverage(tracked);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].files[0].lines, [8, 12]);
  } finally {
    resetRemoteCoverageState();
  }
});

test('resolveRemoteCoverage résout les chemins Java cross-service via source_head et calcule les fonctions', async () => {
  const javaContent = [
    'package demo.budget.service;',
    'public class BudgetService {',
    '  public int lire() {',
    '    return 42;',
    '  }',
    '}',
  ].join('\n');
  const javaHash = hashOf(javaContent);
  const headPath = 'budget-api/src/main/java/demo/budget/service/BudgetService.java';

  const fakePool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('from source_head')) return { rows: [{ path: headPath, hash: javaHash }] };
      if (sql.includes('from source_blob') && params?.[0] === javaHash) return { rows: [{ content: javaContent }] };
      return { rows: [] };
    },
  } as unknown as pg.Pool;

  const contract = {
    name: 'budget-client',
    dir: '/nonexistent',
    file: '/nonexistent/bench/contract.json',
    baseUrl: 'http://127.0.0.1:8080',
    health: '/',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: {},
    sources: [{ dir: 'budget-client', side: 'server' as const, extensions: ['.mjs'] }],
    rules: '/nonexistent/rules.json',
    invariants: '/nonexistent/invariants.json',
  } as Contract;

  const resolved = await resolveRemoteCoverage(fakePool, contract, [
    {
      service: 'budget-api',
      traceId: 'aabbccdd',
      files: [{ path: 'demo/budget/service/BudgetService.java', lines: [4] }],
    },
  ]);

  assert.ok(resolved[headPath]);
  assert.equal(resolved[headPath].hash, javaHash);
  assert.deepEqual(resolved[headPath].lines, [4]);
  assert.deepEqual(resolved[headPath].functions, [{ name: 'lire', start: 3, end: 5 }]);

  const merged = mergeStepCoverage(resolved, {
    [headPath]: { hash: javaHash, side: 'server', lines: [3, 4], functions: [{ name: 'lire', start: 3, end: 5 }] },
  });
  assert.deepEqual(merged[headPath].lines, [3, 4]);
  assert.equal(merged[headPath].functions.length, 1);
  // Sanity: recordRemoteCoverage does not crash with empty state
  recordRemoteCoverage({ traceId: 'deadbeef', files: [] });
  resetRemoteCoverageState();
});
