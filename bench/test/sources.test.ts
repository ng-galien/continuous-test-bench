import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedLines, expandSourcePaths, functionIndex, innermostFunction, sourceDirOf } from '../src/sources.ts';
import { executedLines } from '../src/coverage.ts';

const before = ['function a() {', '  return 1;', '}', '', 'function b(q) {', '  if (q) {', '    return q;', '  }', '  return 0;', '}', ''].join('\n');

test('une ligne modifiée est rapportée dans l ancienne et la nouvelle numérotation', () => {
  const after = before.replace('    return q;', '    return q.trim();');
  assert.deepEqual(changedLines(before, after), { oldChanged: [7], oldInsertions: [], newChanged: [7] });
});

test('une fonction insérée est un point d insertion entre deux lignes', () => {
  const after = before.replace('}\n\nfunction b', '}\n\nfunction c() {\n  return 2;\n}\n\nfunction b');
  const change = changedLines(before, after);
  assert.deepEqual(change.oldChanged, []);
  assert.equal(change.oldInsertions.length, 1);
  const index = functionIndex(after);
  assert.equal(innermostFunction(index, change.newChanged[1])?.name, 'c');
});

test('les lignes exécutées excluent un bloc non exécuté et une fonction non appelée', () => {
  const offset = (text: string) => before.indexOf(text);
  const functions = [
    { functionName: 'a', ranges: [{ startOffset: 0, endOffset: offset('\n\nfunction b'), count: 0 }] },
    {
      functionName: 'b',
      ranges: [
        { startOffset: offset('function b'), endOffset: before.length - 1, count: 1 },
        { startOffset: offset('{\n    return q'), endOffset: offset('\n  return 0'), count: 0 },
      ],
    },
  ];
  const result = executedLines(before, functions);
  assert.deepEqual(result.lines, [5, 6, 9, 10]);
  assert.deepEqual(result.functions.map((f) => f.name), ['b']);
});

test('un dossier signalé par la surveillance donne ses fichiers sources, un dossier disparu ses fichiers connus', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-sources-'));
  const contract = {
    sources: [
      { dir: 'app', side: 'server', exclude: ['public'] },
      { dir: 'app/public', side: 'browser', urlPrefix: '/static/' },
    ],
  } as any;
  fs.mkdirSync(path.join(base, 'app/lib/deep'), { recursive: true });
  fs.mkdirSync(path.join(base, 'app/public/loans'), { recursive: true });
  fs.writeFileSync(path.join(base, 'app/lib/http.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(base, 'app/lib/deep/x.js'), '');
  fs.writeFileSync(path.join(base, 'app/lib/.hidden.js'), '');
  fs.writeFileSync(path.join(base, 'app/public/loans/loans.css'), '');
  try {
    assert.deepEqual(expandSourcePaths(contract, ['app/lib', 'app/public/loans'], [], base), [
      'app/lib/deep/x.js',
      'app/lib/http.js',
      'app/public/loans/loans.css',
    ]);
    assert.deepEqual(expandSourcePaths(contract, ['app/gone', 'app/lib/http.js'], ['app/gone/a.js', 'app/gone/b/c.js', 'app/other.js'], base), [
      'app/gone/a.js',
      'app/gone/b/c.js',
      'app/lib/http.js',
    ]);
    assert.deepEqual(expandSourcePaths(contract, ['app/removed.js'], [], base), ['app/removed.js']);
    assert.equal(sourceDirOf(contract, 'app/.git/refs/heads/main'), undefined);
    assert.equal(sourceDirOf(contract, 'app/node_modules/dep/index.js'), undefined);
    assert.deepEqual(expandSourcePaths(contract, ['app/.git/HEAD', 'app/node_modules/dep/index.js'], [], base), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('les lignes inchangées d une version vue se retrouvent dans la version courante', async () => {
  const { unchangedLineMap } = await import('../src/sources.ts');
  const current = 'const a = 1;\nfunction f() {\n  return a;\n}\n';
  const seen = 'const a = 2;\n// note\nfunction f() {\n  return a;\n}\n';
  const map = unchangedLineMap(seen, current);
  assert.equal(map.has(1), false);
  assert.equal(map.has(2), false);
  assert.deepEqual([map.get(3), map.get(4), map.get(5)], [2, 3, 4]);
  assert.equal(unchangedLineMap(current, current).size, current.split('\n').length);
});

test('un fichier temporaire d éditeur n est pas une source', () => {
  const contract = { sources: [{ dir: 'app', side: 'server' }] } as any;
  assert.ok(sourceDirOf(contract, 'app/features/tags/store.js'));
  for (const name of ['store.js.tmp.69634.326692bbb032', 'store.js.tmp', 'store.js~', '.store.js.swp', 'store.js.swp', '#store.js#'])
    assert.equal(sourceDirOf(contract, `app/features/tags/${name}`), undefined, name);
});

test('exclude écarte par motif à toute profondeur et garde le chemin exact et le préfixe de dossier', () => {
  const contract = { sources: [{ dir: 'app', side: 'server', exclude: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**', '**/fixtures', 'gen', 'main.config.ts'] }] } as any;
  for (const kept of ['app/a.ts', 'app/x/b.tsx', 'app/x/tests.ts', 'app/general/a.ts', 'app/x/main.config.ts', 'app/x/a.test.js'])
    assert.ok(sourceDirOf(contract, kept), kept);
  for (const dropped of ['app/a.test.ts', 'app/x/y/b.test.tsx', 'app/__tests__/a.ts', 'app/x/__tests__/deep/a.ts', 'app/x/fixtures/a.ts', 'app/gen/a.ts', 'app/gen', 'app/main.config.ts'])
    assert.equal(sourceDirOf(contract, dropped), undefined, dropped);
});

test('ctb config check refuse une entrée exclude invalide', async () => {
  const { excludeFault } = await import('../src/settings/contract.ts');
  for (const ok of ['**/*.test.ts', '**/__tests__/**', 'public', 'a/b.js', '*.[jt]s']) assert.equal(excludeFault(ok), null, ok);
  for (const bad of ['/abs', '../up', 'a//b', 'a/./b', '[abc', 'a]', '**.test.ts', 'x/**y']) assert.ok(excludeFault(bad), bad);
});
