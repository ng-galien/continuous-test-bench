// Porte du code du banc, la même en local et en CI.
// node scripts/gate.ts               toutes les étapes
// node scripts/gate.ts <étape>…      les étapes nommées : typecheck, tests, architecture, public, build, package
// node scripts/gate.ts --fast        toutes sauf les tests
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;

type Step = { name: string; label: string; run: () => boolean };

function run(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) console.error(`${command} : ${result.error.message}`);
  return result.status === 0;
}

function tests(): boolean {
  const dir = path.join(root, 'bench', 'test');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts')).sort();
  const failed: string[] = [];
  for (const file of files) {
    console.log(`\n— bench/test/${file}`);
    if (!run(node, ['--test', path.join('bench', 'test', file)])) failed.push(file);
  }
  if (failed.length) console.error(`\nTests en échec : ${failed.join(', ')}`);
  return failed.length === 0;
}

const steps: Step[] = [
  { name: 'typecheck', label: 'Typage', run: () => run(node, [path.join('node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json']) },
  { name: 'tests', label: 'Tests du banc, fichier par fichier', run: tests },
  { name: 'architecture', label: "Règles d'architecture (.code-moniker.toml)", run: () => run('code-moniker', ['check', '.']) },
  { name: 'public', label: 'Fichiers publiables (chemins de machine, adresses privées, images)', run: () => run(node, [path.join('scripts', 'public-files.ts')]) },
  { name: 'build', label: 'Construction du paquet', run: () => run(node, [path.join('scripts', 'build.ts')]) },
  { name: 'package', label: 'Fichiers du paquet', run: () => run(node, [path.join('scripts', 'package-files.ts')]) },
];

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--fast' && !steps.some((s) => s.name === a));
if (unknown.length) {
  console.error(`Étape inconnue : ${unknown.join(', ')} ; étapes : ${steps.map((s) => s.name).join(', ')}, ou --fast.`);
  process.exit(2);
}
const named = args.filter((a) => a !== '--fast');
const chosen = named.length ? steps.filter((s) => named.includes(s.name)) : args.includes('--fast') ? steps.filter((s) => s.name !== 'tests') : steps;

const results: { step: Step; ok: boolean }[] = [];
for (const step of chosen) {
  console.log(`\n== ${step.label}`);
  results.push({ step, ok: step.run() });
}
console.log('\n== Porte du code du banc');
for (const { step, ok } of results) console.log(`${ok ? 'réussie ' : 'en échec'}  ${step.name}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
