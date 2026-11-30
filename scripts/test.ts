// Tests du banc nommés, un fichier à la fois : npm test -- bench/test/<fichier>.test.ts …
// La suite entière se lance fichier par fichier par la porte : npm run gate -- tests.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = process.argv.slice(2);
if (!files.length) {
  console.error('Usage : npm test -- bench/test/<fichier>.test.ts …  (un fichier à la fois) ; suite entière : npm run gate -- tests');
  process.exit(2);
}
const absent = files.filter((f) => !fs.existsSync(path.resolve(root, f)));
if (absent.length) {
  console.error(`Fichier de test absent : ${absent.join(', ')}`);
  process.exit(2);
}
const failed: string[] = [];
for (const file of files) {
  console.log(`\n— ${file}`);
  const result = spawnSync(process.execPath, ['--test', file], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) failed.push(file);
}
if (failed.length) console.error(`\nTests en échec : ${failed.join(', ')}`);
process.exit(failed.length ? 1 : 0);
