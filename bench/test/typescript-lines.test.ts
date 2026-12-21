import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyContent } from '../src/coverage.ts';
import { significantLines } from '../src/sources.ts';

const all = (source: string): number[] => source.split('\n').map((_, i) => i + 1);

const typed = [
  "import type { Contract } from './config.ts';", // 1
  "import { type SourceDir, fileOf } from './config.ts';", // 2
  "export type { Loaded } from './coverage.ts';", // 3
  'export interface Step {', // 4
  '  id: string;', // 5
  '  lines: number[];', // 6
  '}', // 7
  'export type Side =', // 8
  "  | 'server'", // 9
  "  | 'browser';", // 10
  'declare const version: string;', // 11
  'export function load(', // 12
  '  dir: SourceDir,', // 13
  '  options: {', // 14
  '    strict: boolean;', // 15
  '  },', // 16
  '): Promise<Contract> {', // 17
  '  const step: Step = { id: version, lines: [] };', // 18
  '  return fileOf(dir, options) as unknown as Promise<Contract>;', // 19
  '}', // 20
].join('\n');

test('les lignes qui ne portent que du type TypeScript ne sont pas significatives', () => {
  assert.deepEqual(significantLines(typed, all(typed), 'src/load.ts'), [2, 12, 13, 14, 17, 18, 19]);
});

test('les extensions .mts et .cts suivent la même règle, un fichier de déclarations n a aucune ligne significative', () => {
  assert.deepEqual(significantLines(typed, all(typed), 'src/load.mts'), [2, 12, 13, 14, 17, 18, 19]);
  assert.deepEqual(significantLines(typed, all(typed), 'src/load.cts'), [2, 12, 13, 14, 17, 18, 19]);
  const dts = 'export interface A {\n  a: number;\n}\nexport declare function f(a: A): void;';
  assert.deepEqual(significantLines(dts, all(dts), 'src/a.d.ts'), []);
});

test('un fichier JavaScript garde le comportement des lignes vides, commentaires et accolades seules', () => {
  const js = ['const a = {', '  b: 1,', '};', '// commentaire', '', 'export { a };'].join('\n');
  assert.deepEqual(significantLines(js, all(js), 'src/a.js'), [1, 2, 3, 6]);
  assert.deepEqual(significantLines(typed, all(typed), 'src/load.js'), significantLines(typed, all(typed)));
});

test('un source TypeScript dont les types ne s effacent pas garde le comportement par lignes', () => {
  const invalid = 'export const = = ;\ninterface X {\n  a: number;\n}';
  assert.deepEqual(significantLines(invalid, all(invalid), 'src/bad.ts'), [1, 2, 3]);
  const withEnum = 'export enum Side {\n  Server,\n}\nexport type T = Side;';
  assert.deepEqual(significantLines(withEnum, all(withEnum), 'src/side.ts'), [1, 2, 4]);
});

test('un fichier de types pur n a aucune ligne non attestée', () => {
  const types = 'export interface Step {\n  id: string;\n}\n\nexport type Side = "server" | "browser";';
  assert.deepEqual(classifyContent(types, 'server', [], false, 'src/types.ts'), { lines: [], byStep: [], startupOnly: [], notAttested: [] });
});

test('les lignes de signature d une fonction exécutée suivent le sort de son corps', () => {
  const source = [
    'export async function fetchJsonResult(', // 1
    '  url: string,', // 2
    '  init: RequestInit = EMPTY,', // 3
    '): Promise<{ readonly ok: boolean }> {', // 4
    '  const res = await fetch(url, init);', // 5
    '  return { ok: res.ok };', // 6
    '}', // 7
    'export const view = (', // 8
    '  label: string,', // 9
    '): Opt => ({', // 10
    '  a: label,', // 11
    '});', // 12
    'export function unused(', // 13
    '  x: number,', // 14
    '): number {', // 15
    '  return x;', // 16
    '}', // 17
    'class K {', // 18
    '  method(', // 19
    '    v: string,', // 20
    '  ): string {', // 21
    '    return v;', // 22
    '  }', // 23
    '}', // 24
  ].join('\n');
  // Lignes rendues par la projection d'une carte de sources : corps seuls, sans la ligne de type « ): … {».
  const c = classifyContent(source, 'browser', [2, 5, 6, 11, 22], false, 'store/utils.ts');
  assert.deepEqual(c.notAttested, [13, 14, 15, 16, 18]);
  assert.ok([1, 3, 4, 8, 9, 10, 19, 20, 21].every((l) => c.byStep.includes(l)));
  // Java, Kotlin et Dart gardent leur règle.
  const java = 'class A {\n  int f(\n    int x\n  ) {\n    return x;\n  }\n}';
  assert.deepEqual(classifyContent(java, 'server', [5], false, 'A.java').notAttested, [2, 3, 4]);
});
