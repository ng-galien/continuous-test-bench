import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedLines, functionIndex, innermostFunction } from '../src/sources.ts';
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
