// Construit le paquet : le code de bench/src et bench/bin en JavaScript dans dist/, les ressources copiées à côté.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stampFile, stampOf } from '../bench/src/build-stamp.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bench = path.join(root, 'bench');
const dist = path.join(root, 'dist');
/** Construction à côté, échangée à la fin par renommage : l'écran en marche lit dist/ sans interruption. */
const next = path.join(root, '.run', 'dist-next');
const former = path.join(root, '.run', 'dist-former');

/** Dossiers de bench/ hors du paquet : tests du banc et produits d'exemple. */
const outside = new Set(['test', 'products']);
/** Fichiers TypeScript livrés tels quels : la page de l'écran, servie types retirés, et le runtime lu comme texte. */
const keptAsSource = (rel: string) => rel.startsWith('screen/') || rel === 'bin/browser-projection-runtime.ts';

function resources(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      if (!rel && outside.has(entry.name)) continue;
      out.push(...resources(path.join(dir, entry.name), childRel));
    } else if (entry.isFile() && (!entry.name.endsWith('.ts') || keptAsSource(childRel))) {
      out.push(childRel);
    }
  }
  return out;
}

for (const dir of [next, former]) fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.dirname(next), { recursive: true });
const tsc = spawnSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(root, 'tsconfig.build.json'), '--outDir', next], { stdio: 'inherit' });
if (tsc.status !== 0) {
  console.error('Construction refusée : le typage du code du banc échoue.');
  process.exit(tsc.status ?? 1);
}
const copied = resources(bench);
for (const rel of copied) {
  const target = path.join(next, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(bench, rel), target);
}
const acornSrc = path.join(root, 'node_modules', 'acorn', 'dist', 'acorn.mjs');
const acornDst = path.join(next, 'collectors', 'node', 'acorn.mjs');
if (fs.existsSync(acornSrc)) {
  fs.mkdirSync(path.dirname(acornDst), { recursive: true });
  fs.copyFileSync(acornSrc, acornDst);
}
fs.chmodSync(path.join(next, 'bin', 'ctb.js'), 0o755);
// Version construite : ctb status la compare aux sources du dépôt.
fs.writeFileSync(stampFile(next), JSON.stringify(stampOf(root), null, 1));
if (fs.existsSync(dist)) fs.renameSync(dist, former);
fs.renameSync(next, dist);
fs.rmSync(former, { recursive: true, force: true });
console.log(`dist/ construit : code JavaScript et ${copied.length} ressources.`);
