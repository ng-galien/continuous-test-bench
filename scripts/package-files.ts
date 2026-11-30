// Contrôle la liste exacte des fichiers du paquet contre scripts/package-files.txt ; --update réécrit la liste.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const listFile = path.join(root, 'scripts', 'package-files.txt');

if (!fs.existsSync(path.join(root, 'dist', 'bin', 'ctb.js'))) {
  console.error('dist/ absent : lancer d\'abord npm run build.');
  process.exit(1);
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pack = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' });
if (pack.status !== 0) {
  console.error(pack.stderr || 'npm pack --dry-run a échoué.');
  process.exit(pack.status ?? 1);
}
const actual: string[] = JSON.parse(pack.stdout)[0].files.map((f: { path: string }) => f.path).sort();

if (process.argv.includes('--update')) {
  fs.writeFileSync(listFile, actual.join('\n') + '\n');
  console.log(`${path.relative(root, listFile)} : ${actual.length} fichiers.`);
  process.exit(0);
}

const expected = fs.readFileSync(listFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
const extra = actual.filter((f) => !expected.includes(f));
const missing = expected.filter((f) => !actual.includes(f));
if (extra.length || missing.length) {
  for (const f of extra) console.error(`en trop    ${f}`);
  for (const f of missing) console.error(`manquant   ${f}`);
  console.error(`Le paquet diffère de ${path.relative(root, listFile)} ; si l'écart est voulu : npm run package:files -- --update.`);
  process.exit(1);
}
console.log(`Paquet conforme : ${actual.length} fichiers.`);
