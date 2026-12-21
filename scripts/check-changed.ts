// Contrôles des fichiers modifiés depuis le dernier commit : typage, schémas publiés, puis les seuls fichiers de test
// qui atteignent un fichier modifié par leurs imports, un par un. Jamais la suite entière.
// npm run check:changed            fichiers modifiés, suivis ou non, depuis HEAD
// npm run check:changed -- <rev>   depuis une autre révision
// npm run check:changed -- <fichiers…>   les seuls tests concernés par ces fichiers
// npm run check:changed -- --direct …    les seuls tests qui importent eux-mêmes un fichier modifié (module très importé)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Au-delà, la commande le dit, puis lance quand même chaque fichier. */
export const manyTests = 15;

const specifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g;

/** Imports relatifs d'un module, résolus en chemins absolus existants. */
export function relativeImports(file: string, text = fs.readFileSync(file, 'utf8')): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(specifier)) {
    const target = path.resolve(path.dirname(file), m[1]);
    for (const candidate of [target, `${target}.ts`, path.join(target, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        out.push(candidate);
        break;
      }
    }
  }
  return out;
}

/** Modules atteints par un fichier de test, lui compris. */
export function closure(entry: string, read: (file: string) => string[] = (f) => relativeImports(f)): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith('.ts')) for (const next of read(file)) stack.push(next);
  }
  return seen;
}

/** Vrai quand le texte d'un module nomme le dossier d'un fichier lu à l'exécution ('migrations', "roles"…). */
const namesDir = (text: string, dir: string) => new RegExp(`['"/]${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"/]`).test(text);

/**
 * Fichiers de test concernés par des fichiers modifiés (chemins absolus) : le test lui-même, un module qu'il importe
 * directement ou non, ou un fichier qu'aucun test n'importe et dont un de ces modules nomme le dossier.
 */
/** Tests qui atteignent un fichier modifié par leurs imports ; avec direct, par leurs seuls imports directs. */
export function concernedTests(tests: string[], changed: string[], direct = false): string[] {
  const texts = new Map<string, string>();
  const text = (f: string) => texts.get(f) ?? (texts.set(f, fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''), texts.get(f)!);
  const reached = new Map(tests.map((t) => [t, direct ? new Set([t, ...relativeImports(t, text(t))]) : closure(t, (f) => relativeImports(f, text(f)))]));
  const imported = new Set([...reached.values()].flatMap((r) => [...r]));
  // En direct, un module modifié qu'aucun test n'importe lui-même ne passe pas par la règle des dossiers.
  const changedTs = new Set(changed.filter((f) => f.endsWith('.ts') && (direct || imported.has(f))));
  // Fichier qu'aucun test n'importe (données, page servie) : lu à l'exécution par un module qui nomme son dossier.
  const dirs = [...new Set(changed.filter((f) => !changedTs.has(f)).map((f) => path.basename(path.dirname(f))))];
  return tests.filter((t) => {
    for (const f of reached.get(t)!) {
      if (changedTs.has(f)) return true;
      if (dirs.length && f.endsWith('.ts') && dirs.some((d) => namesDir(text(f), d))) return true;
    }
    return false;
  });
}

/** Fichiers modifiés depuis une révision : suivis et modifiés, ajoutés, non suivis ; chemins absolus existants. */
export function changedFiles(rev = 'HEAD'): string[] {
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} : ${r.stderr.trim()}`);
    return r.stdout.split('\n').filter(Boolean);
  };
  const files = [...git(['diff', '--name-only', '--relative', rev, '--', '.']), ...git(['ls-files', '--others', '--exclude-standard', '--', '.'])];
  return [...new Set(files.map((f) => path.resolve(root, f)))].filter((f) => fs.existsSync(f));
}

function lastLines(text: string, pattern: RegExp, n: number): string[] {
  return text.split('\n').filter((l) => pattern.test(l)).slice(0, n);
}

async function main() {
  const direct = process.argv.includes('--direct');
  const args = process.argv.slice(2).filter((a) => a !== '--direct');
  const named = args.map((a) => path.resolve(process.cwd(), a)).filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (named.length && named.length !== args.length) throw new Error(`fichiers introuvables : ${args.filter((a) => !fs.existsSync(path.resolve(process.cwd(), a))).join(', ')}`);
  if (!named.length && args.length > 1) throw new Error('une seule révision, ou des fichiers');
  const rev = named.length ? null : (args[0] ?? 'HEAD');
  const changed = rev ? changedFiles(rev) : named;
  const red: string[] = [];
  const rel = (f: string) => path.relative(root, f);
  console.log(`${changed.length} fichier${changed.length > 1 ? 's' : ''} ${rev ? `modifié${changed.length > 1 ? 's' : ''} depuis ${rev}` : `nommé${changed.length > 1 ? 's' : ''}`}`);

  let t0 = Date.now();
  const tsc = spawnSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json'], { cwd: root, encoding: 'utf8' });
  const tscOk = tsc.status === 0;
  console.log(`${tscOk ? 'réussi ' : 'ÉCHEC  '} typage (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (!tscOk) {
    for (const l of lastLines(tsc.stdout + tsc.stderr, /error TS/, 10)) console.log(`         ${l}`);
    red.push('typage');
  }

  t0 = Date.now();
  const { staleSchemas } = await import('../bench/src/settings/schemas.ts');
  const stale = staleSchemas();
  console.log(`${stale.length ? 'ÉCHEC  ' : 'réussi '} schémas publiés (${((Date.now() - t0) / 1000).toFixed(1)} s)${stale.length ? ` : périmés ${stale.join(', ')} ; node bench/bin/config-check.ts --write-schemas les réécrit` : ''}`);
  if (stale.length) red.push('schémas publiés');

  const testDir = path.join(root, 'bench', 'test');
  const tests = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.ts')).sort().map((f) => path.join(testDir, f));
  const chosen = concernedTests(tests, changed, direct);
  if (!chosen.length) console.log('aucun fichier de test concerné');
  if (chosen.length > manyTests) console.log(`${chosen.length} fichiers de test concernés, plus de ${manyTests} : lancés quand même un par un`);
  for (const file of chosen) {
    t0 = Date.now();
    const r = spawnSync(process.execPath, ['--test', file], { cwd: root, encoding: 'utf8' });
    const out = r.stdout + r.stderr;
    const count = (k: string) => Number(out.match(new RegExp(`^ℹ ${k} (\\d+)`, 'm'))?.[1] ?? 0);
    const ok = r.status === 0;
    console.log(`${ok ? 'réussi ' : 'ÉCHEC  '} ${rel(file)} · ${count('pass')} réussi${count('pass') > 1 ? 's' : ''}, ${count('fail')} en échec (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    if (!ok) {
      for (const l of lastLines(out, /^\s*✖ /, 5)) console.log(`         ${l.trim()}`);
      red.push(rel(file));
    }
  }
  if (red.length) {
    console.log(`\nEn échec : ${red.join(', ')}`);
    process.exit(1);
  }
  console.log('\nTout est vert.');
}

if (import.meta.main) await main();
