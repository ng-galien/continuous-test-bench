import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { BenchError } from './common.ts';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const name = z.string().regex(/^[a-z0-9][a-z0-9-]*(@[a-z0-9][a-z0-9-]*)?$/);
const variable = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
const entry = z.strictObject({ journey: name, project: slug });
const projected = entry.extend({
  file: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  secrets: z.array(variable),
  variables: z.record(variable, z.object({ kind: z.literal('unique'), prefix: z.string().regex(/^[a-z0-9-]+$/) })),
  /** Derniers pas de remise en état, joués même après un échec. */
  restore: z.number().int().positive().optional(),
});
const omitted = entry.extend({ reason: z.enum(['unité banc seulement', 'parcours de navigateur']) });
const objectId = z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/);
const sourceState = z.strictObject({
  project: slug,
  state: objectId,
  algorithm: z.enum(['sha1', 'sha256']),
  prefix: z.string(),
  files: z.array(z.strictObject({ path: z.string().min(1), mode: z.enum(['100644', '100755', '120000']), blob: objectId })),
  untracked: z.array(z.string()),
});
const manifestSchema = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  baseline: z.number().int().positive().optional(),
  browserRuntime: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  product: slug,
  states: z.array(sourceState).optional(),
  units: z.array(z.object({
    name: slug, label: z.string(), ci: z.boolean(),
    journeys: z.array(z.union([projected, omitted])),
  })),
}).refine((manifest) => (manifest.version >= 3) === (manifest.baseline !== undefined), { message: 'Numéro de baseline requis à partir de la version 3.' })
  .refine((manifest) => (manifest.version === 4) === (manifest.states !== undefined), { message: 'États des projets requis en version 4 seulement.' });

/** État des sources d'un projet tel que la baseline l'a attesté. */
export type ManifestState = z.infer<typeof sourceState>;

export type ProjectionManifest = z.infer<typeof manifestSchema>;
export type ProjectedJourney = z.infer<typeof projected>;
export type ProjectionJourney = ProjectionManifest['units'][number]['journeys'][number];
export const manifestName = 'manifest.json';
export const browserRuntimeFile = '_browser.ts';
export const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

export const currentManifestVersion = 4;

export function readManifest(dir: string): ProjectionManifest {
  const file = path.join(dir, manifestName);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new BenchError(`Manifeste de baseline absent : ${dir}.`);
  if (!stat.isFile()) throw new Error('Manifeste de baseline invalide.');
  return manifestSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export const isBrowserProjection = (test: ProjectedJourney) => test.file.endsWith('.spec.ts');

function verifyFile(dir: string, file: string, hash: string) {
  const absolute = path.join(dir, file);
  if (!fs.lstatSync(path.dirname(absolute), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile() ||
      sha256(fs.readFileSync(absolute)) !== hash) {
    throw new Error(`Empreinte incorrecte : ${file}.`);
  }
}

export function verifiedProjection(dir: string, product: string): ProjectedJourney[] {
  const manifest = readManifest(dir);
  if (manifest.product !== product) throw new Error(`Produit du manifeste : ${manifest.product}.`);
  const files = new Set<string>();
  const journeys = new Set<string>();
  const tests: ProjectedJourney[] = [];
  for (const unit of manifest.units) {
    for (const test of unit.journeys) {
      if (journeys.has(test.journey)) throw new Error(`Parcours en double : ${test.journey}.`);
      journeys.add(test.journey);
      if (!('file' in test)) {
        if (manifest.version >= 2 && unit.ci) throw new Error(`Parcours non projeté : ${test.journey}.`);
        continue;
      }
      const browser = isBrowserProjection(test);
      const ext = browser ? '.spec.ts' : '.hurl';
      const file = `${unit.name}/${test.journey}${ext}`;
      if (!unit.ci || test.file !== file || (browser && manifest.version < 2)) throw new Error(`Manifeste invalide : ${test.journey}.`);
      verifyFile(dir, file, test.sha256);
      files.add(file);
      tests.push(test);
    }
  }
  if (tests.some(isBrowserProjection)) {
    if (!manifest.browserRuntime) throw new Error('Exécution Playwright absente du manifeste.');
    verifyFile(dir, browserRuntimeFile, manifest.browserRuntime);
    files.add(browserRuntimeFile);
  } else if (manifest.browserRuntime) {
    throw new Error('Exécution Playwright sans parcours.');
  }
  for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (/\.(hurl|[cm]?[jt]s)$/i.test(file) && !files.has(file.split(path.sep).join('/'))) {
      throw new Error(`Fichier hors manifeste : ${file}.`);
    }
  }
  return tests;
}

/** Prépare la projection entière avant de remplacer le dossier généré. */
export function replaceProjection(dir: string, manifest: ProjectionManifest, files: Map<string, string>) {
  const existing = fs.existsSync(dir);
  if (existing && fs.readdirSync(dir).length) {
    if (!fs.lstatSync(path.join(dir, manifestName), { throwIfNoEntry: false })) {
      throw new BenchError(`Dossier de projection non vide sans manifeste : ${dir}.`);
    }
    const owner = readManifest(dir).product;
    if (owner !== manifest.product) throw new BenchError(`Dossier de projection occupé par le produit ${owner} : ${dir}.`);
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const temp = fs.mkdtempSync(path.join(path.dirname(dir), '.ctb-baseline-'));
  const next = path.join(temp, 'next');
  const previous = path.join(temp, 'previous');
  try {
    fs.mkdirSync(next, { mode: 0o755 });
    for (const [file, text] of files) {
      const filename = path.join(next, file);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, text);
    }
    fs.writeFileSync(path.join(next, manifestName), JSON.stringify(manifest, null, 2) + '\n');
    verifiedProjection(next, manifest.product);
    if (existing) fs.renameSync(dir, previous);
    try {
      fs.renameSync(next, dir);
    } catch (error) {
      if (existing) fs.renameSync(previous, dir);
      throw error;
    }
    if (existing) fs.rmSync(previous, { recursive: true });
  } finally {
    if (!fs.existsSync(previous)) fs.rmSync(temp, { recursive: true, force: true });
  }
}
