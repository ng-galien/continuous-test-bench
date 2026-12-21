import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { concernedTests, relativeImports } from '../../scripts/check-changed.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-changed-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const write = (rel: string, text: string) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

test('les tests concernés suivent les imports, directs ou non, et les dossiers lus à l’exécution', () => {
  const db = write('src/db.ts', "export const migrations = path.join(root, 'sql', 'migrations');\n");
  const store = write('src/store.ts', "import { migrations } from './db.ts';\nexport const x = 1;\n");
  const view = write('src/view.ts', 'export const y = 2;\n');
  const lazy = write('src/lazy.ts', 'export const z = 3;\n');
  const migration = write('sql/migrations/0042-x.sql', 'select 1;\n');
  const a = write('test/a.test.ts', "import { x } from '../src/store.ts';\n");
  const b = write('test/b.test.ts', "import { y } from '../src/view.ts';\nconst m = await import('../src/lazy.ts');\n");
  const c = write('test/c.test.ts', "import assert from 'node:assert';\n");
  assert.deepEqual(relativeImports(b), [view, lazy]);
  const tests = [a, b, c];
  assert.deepEqual(concernedTests(tests, [db]), [a]);
  assert.deepEqual(concernedTests(tests, [lazy]), [b]);
  assert.deepEqual(concernedTests(tests, [c]), [c]);
  assert.deepEqual(concernedTests(tests, [migration]), [a]);
  assert.deepEqual(concernedTests(tests, [store, view]), [a, b]);
  assert.deepEqual(concernedTests(tests, [write('docs/x.md', '#')]), []);
  assert.deepEqual(concernedTests(tests, [write('migrations/page.ts', 'export {};')]), [a]);
  // --direct : seuls les tests qui importent eux-mêmes le fichier modifié.
  assert.deepEqual(concernedTests(tests, [db], true), []);
  assert.deepEqual(concernedTests(tests, [store], true), [a]);
  assert.deepEqual(concernedTests(tests, [c], true), [c]);
});
