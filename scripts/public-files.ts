// Contrôle des fichiers d'un dépôt public : ni chemin de machine, ni adresse privée, ni image non prévue.
// node scripts/public-files.ts       fichiers suivis et nouveaux, hors .gitignore ; code 1 quand l'un est refusé
// Les motifs se reconnaissent à leur forme : aucun nom de projet ou de personne n'est écrit ici.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type PublicFault = { file: string; line?: number; found: string; reason: string };

const octet = String.raw`\d{1,3}`;
const privateRange = String.raw`(?:10\.${octet}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))`;

const forms: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /(?<![\w.-])\/(?:Users|home)\/[\p{L}\d_][\p{L}\d_.-]*/gu, reason: 'dossier personnel d’une machine' },
  { pattern: /\b[A-Za-z]:[\\/]+Users[\\/]+[\p{L}\d_][\p{L}\d_.-]*/gu, reason: 'dossier personnel d’une machine' },
  { pattern: /(?<![\w.-])(?:\/private\/tmp|\/(?:private\/)?var\/folders)\/[\w.-]+/g, reason: 'dossier temporaire d’une machine' },
  { pattern: new RegExp(String.raw`(?<![\d.])${privateRange}\.${octet}\.${octet}(?![\d.]*\d)`, 'g'), reason: 'adresse d’un réseau privé' },
  { pattern: /\b[a-z\d-]+(?:\.[a-z\d-]+)*\.ts\.net\b/gi, reason: 'adresse d’un réseau privé' },
];

/** Chemins de machine et adresses privées d'un texte, ligne par ligne. */
export function faultsOfText(file: string, text: string): PublicFault[] {
  return text.split('\n').flatMap((content, i) => forms.flatMap(({ pattern, reason }) => [...content.matchAll(pattern)].map(([found]) => ({ file, line: i + 1, found, reason }))));
}

const image = /\.(?:png|jpe?g|webp|gif|avif|bmp|tiff?|heic|mp4|webm|mov)$/i;

/** Images admises, une par une : une capture ajoutée au dépôt est refusée tant que son chemin n'est pas ici. */
const admittedImages: ReadonlySet<string> = new Set(['views/real-node/5ce556bbc36a-9b102e557b6c/assets/logo.png']);

/** Images et vidéos non prévues, groupées par dossier de la racine. */
export function imageFaults(files: readonly string[], admitted: ReadonlySet<string> = admittedImages): PublicFault[] {
  const folders = new Map<string, string[]>();
  for (const file of files.filter((name) => image.test(name) && !admitted.has(name))) {
    const [folder = file] = file.split('/');
    folders.set(folder, [...(folders.get(folder) ?? []), file]);
  }
  return [...folders].map(([folder, images]) => ({ file: folder, found: `${images.length} image${images.length > 1 ? 's' : ''}, dont ${images[0]}`, reason: 'image ou capture non prévue' }));
}

/** Texte d'un fichier, cible d'un lien symbolique ; vide pour un fichier binaire. */
function textOf(file: string): string {
  if (fs.lstatSync(file).isSymbolicLink()) return fs.readlinkSync(file);
  const content = fs.readFileSync(file);
  return content.includes(0) ? '' : content.toString('utf8');
}

/** Fautes des fichiers suivis et des nouveaux fichiers d'un dépôt. */
export function publicFaults(root: string): PublicFault[] {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files : ${listed.error?.message ?? listed.stderr.trim()}`);
  const present = (file: string) => fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isDirectory() === false;
  const files = [...new Set(listed.stdout.split('\0').filter(Boolean))].filter(present).sort();
  return [...imageFaults(files), ...files.flatMap((file) => faultsOfText(file, `${textOf(path.join(root, file))}`))];
}

function main(): void {
  const faults = publicFaults(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  for (const { file, line, found, reason } of faults) console.log(`refusé    ${file}${line ? `:${line}` : ''} · ${reason} : ${found}`);
  if (!faults.length) return console.log('Aucun chemin de machine, aucune adresse privée, aucune image non prévue.');
  console.log('Ce dépôt est public : retirez ces éléments ; dans un test ou un exemple, 192.0.2.10 et /chemin/du/projet conviennent.');
  process.exitCode = 1;
}

if (import.meta.main) main();
