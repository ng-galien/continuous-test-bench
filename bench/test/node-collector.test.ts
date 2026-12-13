import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { AsyncLocalStorage } from 'node:async_hooks';
import { instrumentSource } from '../collectors/node/instrument.mjs';
import { createPathMatcher } from '../collectors/node/matcher.mjs';

test('ctb-node-coverage.mjs se charge proprement en no-op sans CTB_COVERAGE_URL', async () => {
  const prev = process.env.CTB_COVERAGE_URL;
  delete process.env.CTB_COVERAGE_URL;
  try {
    await import('../collectors/node/ctb-node-coverage.mjs');
    assert.equal((globalThis as any).__CTB_COV_INSTALLED__, undefined);
  } finally {
    if (prev !== undefined) process.env.CTB_COVERAGE_URL = prev;
  }
});

test('createPathMatcher gère préfixes, wildcards *, **, ?, négations ! et /regex/', () => {
  const m1 = createPathMatcher('budget/**,web-commun/*.mjs;!web-commun/debug.mjs');
  assert.equal(m1('budget/serveur.mjs'), true);
  assert.equal(m1('budget/sub/helper.mjs'), true);
  assert.equal(m1('web-commun/filtres.mjs'), true);
  assert.equal(m1('web-commun/debug.mjs'), false);
  assert.equal(m1('operations/serveur.mjs'), false);

  const m2 = createPathMatcher('/^demo\\/budget\\/(service|web)\\/.+/', '**/*Config');
  assert.equal(m2('demo/budget/service/BudgetService'), true);
  assert.equal(m2('demo/budget/web/BudgetConfig'), false);
  assert.equal(m2('demo/budget/model/Compte'), false);

  const mJava = createPathMatcher('demo.budget.**;!demo.budget.model.*', '', { normalizeDots: true });
  assert.equal(mJava('demo/budget/service/BudgetService'), true);
  assert.equal(mJava('demo/budget/model/Compte'), false);
});

test('instrumentSource préserve exactement le nombre de lignes et trace instructions, flèches concises et ternaires', () => {
  const sample = [
    'function calculer(x) {',           // 1
    '  if (x < 0) return -1;',          // 2
    '  const arr = [1, 2, 3];',         // 3
    '  let total = 0;',                 // 4
    '  for (const n of arr) total += n;', // 5
    '  const fmt = v => v > 5 ? "haut" : "bas";', // 6
    '  return fmt(total + x);',         // 7
    '}',                                // 8
    'const mkObj = v => ({ valeur: v });', // 9
    '({ calculer, mkObj });',           // 10
  ].join('\n');

  const instrumented = instrumentSource(sample, 7, 'script');
  assert.ok(instrumented, 'le code doit être instrumenté');
  assert.equal(instrumented.split('\n').length, sample.split('\n').length, 'aucun décalage de ligne');

  const hits = new Set<number>();
  (globalThis as any).__ctbCov = (fid: number, line: number) => {
    if (fid === 7) hits.add(line);
  };
  try {
    const api = vm.runInThisContext(instrumented) as { calculer: (x: number) => string; mkObj: (v: number) => { valeur: number } };
    hits.clear();
    assert.equal(api.calculer(-2), -1);
    assert.deepEqual([...hits].sort((a, b) => a - b), [2]);

    hits.clear();
    assert.equal(api.calculer(10), 'haut');
    assert.deepEqual([...hits].sort((a, b) => a - b), [2, 3, 4, 5, 6, 7]);

    hits.clear();
    assert.deepEqual(api.mkObj(42), { valeur: 42 });
    assert.deepEqual([...hits].sort((a, b) => a - b), [9]);
  } finally {
    delete (globalThis as any).__ctbCov;
  }
});

test('instrumentSource isole deux exécutions concurrentes via AsyncLocalStorage', async () => {
  const sample = [
    'async function route(mode) {',     // 1
    '  await Promise.resolve();',       // 2
    '  if (mode === "a") {',            // 3
    '    return "branche-a";',          // 4
    '  } else {',                       // 5
    '    return "branche-b";',          // 6
    '  }',                              // 7
    '}',                                // 8
    'route;',                           // 9
  ].join('\n');

  const instrumented = instrumentSource(sample, 3, 'script')!;
  const als = new AsyncLocalStorage<string>();
  const byTrace = new Map<string, Set<number>>();
  (globalThis as any).__ctbCov = (fid: number, line: number) => {
    const trace = als.getStore();
    if (!trace || fid !== 3) return;
    const s = byTrace.get(trace) ?? new Set<number>();
    s.add(line);
    byTrace.set(trace, s);
  };
  try {
    const route = vm.runInThisContext(instrumented) as (mode: string) => Promise<string>;
    const [ra, rb] = await Promise.all([
      als.run('trace-a', () => route('a')),
      als.run('trace-b', () => route('b')),
    ]);
    assert.equal(ra, 'branche-a');
    assert.equal(rb, 'branche-b');
    assert.deepEqual([...(byTrace.get('trace-a') ?? [])].sort((a, b) => a - b), [2, 3, 4]);
    assert.deepEqual([...(byTrace.get('trace-b') ?? [])].sort((a, b) => a - b), [2, 3, 6]);
  } finally {
    delete (globalThis as any).__ctbCov;
  }
});
