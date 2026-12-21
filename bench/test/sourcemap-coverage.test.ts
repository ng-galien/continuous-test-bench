import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import type { Contract } from '../src/config.ts';
import { decodeSourceMap, executedLinesViaSourceMap, extractSourceMapUrl, inlineSourceMap, resolveSourceMapPath } from '../src/sourcemap.ts';
import { mapCoverage } from '../src/step-trace.ts';

const base64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeVlq(value: number): string {
  let vlq = value < 0 ? ((-value) << 1) + 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += base64Chars[digit]!;
  } while (vlq > 0);
  return out;
}

/** Encode un tableau de segments (par ligne générée) en Source Map v3 `mappings`. */
function buildMappings(lines: [number, number, number, number][][]): string {
  let prevSource = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  return lines
    .map((segs) => {
      let prevGenCol = 0;
      return segs
        .map(([genCol, sourceIdx, origLine, origCol]) => {
          const chunk =
            encodeVlq(genCol - prevGenCol) +
            encodeVlq(sourceIdx - prevSource) +
            encodeVlq(origLine - prevOrigLine) +
            encodeVlq(origCol - prevOrigCol);
          prevGenCol = genCol;
          prevSource = sourceIdx;
          prevOrigLine = origLine;
          prevOrigCol = origCol;
          return chunk;
        })
        .join(',');
    })
    .join(';');
}

let tmpDir: string;
let contract: Contract;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-sourcemap-'));
  fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'lib/budget.dart'),
    [
      "import 'dart:math';",
      '',
      'class BudgetService {',
      '  int totalCentimes(List<int> montants) {',
      '    var somme = 0;',
      '    for (final m in montants) {',
      '      somme += m;',
      '    }',
      '    return somme;',
      '  }',
      '',
      '  int nonExecute(int x) {',
      '    return max(0, x);',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(tmpDir, 'lib/filtres.dart'),
    [
      'String normaliser(String texte) {',
      '  return texte.trim().toLowerCase();',
      '}',
      '',
    ].join('\n'),
  );

  contract = {
    name: 'budget-mobile',
    dir: tmpDir,
    file: path.join(tmpDir, 'bench/contract.json'),
    baseUrl: 'http://127.0.0.1:4893',
    health: '/',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: { browser: { adapter: 'chromium-v8' } },
    sources: [{ dir: 'budget-mobile/lib', side: 'browser', extensions: ['.dart'] }],
    rules: path.join(tmpDir, 'bench/rules.json'),
    invariants: path.join(tmpDir, 'bench/invariants.json'),
  };
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Source Map v3 : décode VLQ, résout org-dartlang-app / package: / ../../ et exclut Flutter/dart SDK', () => {
  const known = ['budget-mobile/lib/budget.dart', 'budget-mobile/lib/filtres.dart'];
  assert.equal(resolveSourceMapPath(contract, 'org-dartlang-app:///lib/budget.dart', '', known), 'budget-mobile/lib/budget.dart');
  assert.equal(resolveSourceMapPath(contract, 'package:budget_mobile/filtres.dart', '', known), 'budget-mobile/lib/filtres.dart');
  assert.equal(resolveSourceMapPath(contract, '../../lib/budget.dart', '', known), 'budget-mobile/lib/budget.dart');
  assert.equal(resolveSourceMapPath(contract, 'dart:core/string.dart', '', known), null);
  assert.equal(resolveSourceMapPath(contract, 'package:flutter/src/widgets/framework.dart', '', known), null);
  assert.equal(resolveSourceMapPath(contract, '../node_modules/pkg/index.js', '', known), null);
  assert.equal(extractSourceMapUrl('var a=1;\n//# sourceMappingURL=main.dart.js.map\n'), 'main.dart.js.map');
});

test('executedLinesViaSourceMap & mapCoverage projettent les plages V8 de main.dart.js vers lib/*.dart + fonctions', async () => {
  // Simule un bundle main.dart.js compilé par dart2js : 4 lignes générées
  // Ligne 0 (exécutée)     -> lib/budget.dart lignes 5, 7, 9 (0-based: 4, 6, 8)
  // Ligne 1 (non exécutée) -> lib/budget.dart ligne 13 (0-based: 12)
  // Ligne 2 (exécutée)     -> lib/filtres.dart ligne 2 (0-based: 1)
  // Ligne 3 (exécutée)     -> SDK dart:core & package:flutter (doit être ignoré)
  const bundleLines = [
    'function a(xs){var s=0;for(var i=0;i<xs.length;i++)s+=xs[i];return s;}',
    'function b(x){return Math.max(0,x);}',
    'function c(t){return t.trim().toLowerCase();}',
    'function sdk(){return 42;}',
  ];
  const bundleSource = bundleLines.join('\n') + '\n//# sourceMappingURL=main.dart.js.map\n';
  const line0Start = 0;
  const line1Start = bundleLines[0]!.length + 1;
  const line2Start = line1Start + bundleLines[1]!.length + 1;
  const line3Start = line2Start + bundleLines[2]!.length + 1;

  const rawMap = JSON.stringify({
    version: 3,
    file: 'main.dart.js',
    sources: [
      'org-dartlang-app:///lib/budget.dart',
      'package:budget_mobile/filtres.dart',
      'dart:core/string.dart',
      'package:flutter/src/widgets/framework.dart',
    ],
    mappings: buildMappings([
      [
        [15, 0, 4, 4], // line 5: var somme = 0;
        [51, 0, 6, 6], // line 7: somme += m;
        [60, 0, 8, 4], // line 9: return somme;
      ],
      [
        [14, 0, 12, 4], // line 13: return max(0, x); (NON exécuté)
      ],
      [
        [14, 1, 1, 2], // filtres.dart line 2: return texte.trim().toLowerCase();
      ],
      [
        [15, 2, 10, 0], // dart:core
        [22, 3, 20, 0], // package:flutter
      ],
    ]),
  });

  const decoded = decodeSourceMap(rawMap);
  assert.ok(decoded);

  const v8Functions = [
    { functionName: 'a', ranges: [{ startOffset: line0Start, endOffset: line1Start - 1, count: 3 }] },
    { functionName: 'b', ranges: [{ startOffset: line1Start, endOffset: line2Start - 1, count: 0 }] },
    { functionName: 'c', ranges: [{ startOffset: line2Start, endOffset: line3Start - 1, count: 1 }] },
    { functionName: 'sdk', ranges: [{ startOffset: line3Start, endOffset: bundleSource.length, count: 5 }] },
  ];

  const mapped = executedLinesViaSourceMap(bundleSource, v8Functions, rawMap, contract);
  assert.deepEqual([...mapped.keys()].sort(), ['budget-mobile/lib/budget.dart', 'budget-mobile/lib/filtres.dart']);
  assert.deepEqual(mapped.get('budget-mobile/lib/budget.dart')!.lines, [5, 7, 9]);
  assert.deepEqual(mapped.get('budget-mobile/lib/filtres.dart')!.lines, [2]);
  assert.ok(mapped.get('budget-mobile/lib/budget.dart')!.functions.some((f) => f.name.includes('totalCentimes')));
  assert.ok(!mapped.get('budget-mobile/lib/budget.dart')!.functions.some((f) => f.name.includes('nonExecute')));

  // Vérifie l'intégration complète dans mapCoverage (sans écrire en vraie base : pool mémoire)
  const storedBlobs: string[] = [];
  const memPool = {
    query: async (_sql: string, params?: any[]) => {
      if (params?.[1]) storedBlobs.push(params[1]);
      return { rows: [] };
    },
  } as unknown as pg.Pool;

  const stepCov = await mapCoverage(memPool, contract, [
    { url: 'http://127.0.0.1:4893/main.dart.js', functions: v8Functions, source: bundleSource, sourceMap: rawMap },
  ]);
  assert.deepEqual(Object.keys(stepCov).sort(), ['budget-mobile/lib/budget.dart', 'budget-mobile/lib/filtres.dart']);
  assert.equal(stepCov['budget-mobile/lib/budget.dart']!.side, 'browser');
  assert.deepEqual(stepCov['budget-mobile/lib/budget.dart']!.lines, [5, 7, 9]);
  assert.deepEqual(stepCov['budget-mobile/lib/filtres.dart']!.lines, [2]);
});

test('une carte en ligne avec plusieurs paramètres avant base64 (forme de Vite) est décodée', () => {
  const map = JSON.stringify({ version: 3, sources: ['src/main.ts'], names: [], mappings: 'AAAA' });
  const b64 = Buffer.from(map).toString('base64');
  assert.equal(inlineSourceMap(`data:application/json;charset=utf-8;base64,${b64}`), map);
  assert.equal(inlineSourceMap(`data:application/json;base64,${b64}`), map);
  assert.equal(inlineSourceMap('main.js.map'), null);
});
