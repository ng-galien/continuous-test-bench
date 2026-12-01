// Démonstration du banc sur l'application d'exemple sample-app, banc en marche (ctb up).
// node scripts/demo.ts                 les trois temps, 3 s entre deux étapes
// node scripts/demo.ts --pause 6000    pause entre deux étapes, en millisecondes
// node scripts/demo.ts --out <dossier> dossier du rapport JUnit (défaut : dossier temporaire)
//
// 1. Un agent enregistre un parcours, le banc le répète, la session est fermée sans proposition.
// 2. Le libellé d'un bouton change : le banc rejoue les parcours qui passent par ce code et dit les écarts.
// 3. Le libellé d'origine revient : les mêmes parcours sont propres ; rapport JUnit du changement en écart.
// Le fichier modifié retrouve son contenu d'origine quelle que soit l'issue.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const ctb = path.join(root, 'bench', 'bin', 'ctb.ts');
const project = 'sample-app';
const agent = 'démonstration';
const source = path.join(root, 'sample-app', 'features', 'books', 'routes.js');
const original = '<button type="submit">Enregistrer</button>';
const changed = '<button type="submit">Valider</button>';

type Json = Record<string, unknown>;
type Run = { journey: string; outcome: string; deviationCount?: number };

function option(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
}

const pauseMs = Number(option('--pause') ?? 3000);
const outDir = option('--out') ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-demo-'));

function fail(message: string): never {
  throw new Error(message);
}

/** Lance une commande ctb et rend sa sortie. */
function command(args: string[], input?: string): string {
  const result = spawnSync(node, [ctb, ...args], { cwd: root, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) fail(`ctb ${args.join(' ')} : ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

/** Appelle un outil du banc ; les arguments passent par l'entrée standard. */
function tool(name: string, args: Json): Json {
  const out = command(['mcp', name, '-'], JSON.stringify(args));
  try {
    return JSON.parse(out) as Json;
  } catch {
    return fail(`${name} : ${out.trim()}`);
  }
}

function title(text: string) {
  console.log(`\n== ${text}`);
}

async function step(text: string) {
  console.log(`  ${text}`);
  await sleep(pauseMs);
}

function lastChange(): number {
  const rows = tool('query', { sql: 'select coalesce(max(id), 0) as last from code_change' }).rows as { last: number }[];
  return Number(rows[0].last);
}

function summary(runs: Run[]): string {
  return runs.map((r) => `${r.journey} ${r.outcome}`).join(', ');
}

/** Un agent enregistre un parcours ; le banc le répète ; rien n'est proposé. */
async function record() {
  title('1. Un agent enregistre un parcours');
  const opened = tool('session_open', {
    journey: 'demo-ajout-livre',
    title: 'Démonstration : ajouter un livre',
    agent,
    project,
    variables: { shelf: { kind: 'unique', prefix: 'etagere' } },
  });
  const session = String(opened.session);
  try {
    await step(`session ${session} ouverte`);
    const actions: [string, Json][] = [
      ['ouvrir une étagère neuve', { goto: '/shelves/${shelf}' }],
      ['cliquer sur « Ajouter un livre »', { click: { role: 'link', name: 'Ajouter un livre' } }],
      ['remplir le titre', { fill: { label: 'Titre', value: 'Les Misérables' } }],
      ["remplir l'auteur", { fill: { label: 'Auteur', value: 'Victor Hugo' } }],
      ['cliquer sur « Enregistrer »', { click: { role: 'button', name: 'Enregistrer' } }],
    ];
    for (const [label, action] of actions) {
      const acted = tool('session_act', { session, action });
      if (acted.refused || acted.error) fail(`pas refusé (${label}) : ${JSON.stringify(acted.refused ?? acted.error)}`);
      await step(`pas ${acted.step} : ${label}`);
    }
    const rehearsal = tool('rehearse', { session });
    await step(`répétition : ${rehearsal.outcome}, ${rehearsal.steps} pas, ${rehearsal.durationMs} ms`);
    if (rehearsal.outcome !== 'clean') fail(`répétition ${rehearsal.outcome}`);
  } finally {
    tool('session_close', { session });
    console.log('  session fermée sans proposition');
  }
}

/** Remplace le libellé du bouton et attend la réponse du banc au changement. */
function relabel(from: string, to: string): { change: number; delayMs: number; runs: Run[] } {
  const text = fs.readFileSync(source, 'utf8');
  if (text.split(from).length !== 2) fail(`${source} : « ${from} » attendu une fois`);
  const after = lastChange();
  fs.writeFileSync(source, text.replace(from, to));
  const response = tool('change_response', { after, project });
  return { change: Number(response.changeId), delayMs: Number(response.delayMs), runs: response.runs as Run[] };
}

/** Change le libellé, lit les écarts, remet le libellé, lit le retour au propre. */
async function change() {
  title("2. Un changement de code provoque un écart");
  const before = fs.readFileSync(source, 'utf8');
  let deviating: number;
  try {
    await step('libellé « Enregistrer » remplacé par « Valider » dans sample-app/features/books/routes.js');
    const broken = relabel(original, changed);
    deviating = broken.change;
    await step(`changement ${broken.change}, réponse en ${broken.delayMs} ms : ${summary(broken.runs)}`);
    console.log(command(['state', project]).trim().split('\n').map((l) => `  ${l}`).join('\n'));
    if (broken.runs.every((r) => r.outcome === 'clean')) fail("aucun parcours en écart : le changement n'a pas été vu");

    title('3. Retour au propre');
    const repaired = relabel(changed, original);
    await step(`changement ${repaired.change}, réponse en ${repaired.delayMs} ms : ${summary(repaired.runs)}`);
    if (!repaired.runs.every((r) => r.outcome === 'clean')) fail('des parcours restent en écart après le retour du libellé');
  } finally {
    if (fs.readFileSync(source, 'utf8') !== before) {
      fs.writeFileSync(source, before);
      console.log("  fichier remis dans son contenu d'origine");
    }
  }
  const report = path.join(outDir, `changement-${deviating}.junit.xml`);
  command(['report', 'change', String(deviating), '--format', 'junit', '--out', report]);
  console.log(`  rapport JUnit du changement ${deviating} : ${report}`);
  console.log(command(['state', project]).trim().split('\n').map((l) => `  ${l}`).join('\n'));
}

if (!Number.isFinite(pauseMs) || pauseMs < 0) fail('--pause attend un nombre de millisecondes');
try {
  await record();
  await change();
  console.log('\nDémonstration terminée.');
} catch (error) {
  console.error(`\nDémonstration interrompue : ${(error as Error).message}`);
  process.exit(1);
}
