import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const name = z.string().regex(/^[a-z0-9][a-z0-9-]*(@[a-z0-9][a-z0-9-]*)?$/);
const variable = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
const entry = z.strictObject({ journey: name, project: slug });
const projected = entry.extend({
  file: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  secrets: z.array(variable),
  variables: z.record(variable, z.object({ kind: z.literal('unique'), prefix: z.string().regex(/^[a-z0-9-]+$/) })),
});
const omitted = entry.extend({ reason: z.enum(['unité banc seulement', 'parcours de navigateur']) });
const manifestSchema = z.object({
  version: z.literal(1),
  product: slug,
  units: z.array(z.object({
    name: slug, label: z.string(), ci: z.boolean(),
    journeys: z.array(z.union([projected, omitted])),
  })),
});

export type ProjectionManifest = z.infer<typeof manifestSchema>;
export type ProjectedJourney = z.infer<typeof projected>;
export type ProjectionJourney = ProjectionManifest['units'][number]['journeys'][number];
export const manifestName = 'manifest.json';
export const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

export function readManifest(dir: string): ProjectionManifest {
  const file = path.join(dir, manifestName);
  if (!fs.lstatSync(file).isFile()) throw new Error('Manifeste de baseline invalide.');
  return manifestSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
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
      if (!('file' in test)) continue;
      const file = `${unit.name}/${test.journey}.hurl`;
      if (!unit.ci || test.file !== file) throw new Error(`Manifeste invalide : ${test.journey}.`);
      const unitDir = path.join(dir, unit.name);
      const absolute = path.join(dir, file);
      if (!fs.lstatSync(unitDir, { throwIfNoEntry: false })?.isDirectory() || !fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile() ||
          sha256(fs.readFileSync(absolute)) !== test.sha256) {
        throw new Error(`Empreinte incorrecte : ${file}.`);
      }
      files.add(file);
      tests.push(test);
    }
  }
  for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (file.endsWith('.hurl') && !files.has(file.split(path.sep).join('/'))) {
      throw new Error(`Fichier hors manifeste : ${file}.`);
    }
  }
  return tests;
}

/** Prépare la projection entière avant de remplacer le dossier généré. */
export function replaceProjection(dir: string, manifest: ProjectionManifest, files: Map<string, string>) {
  const existing = fs.existsSync(dir);
  if (existing && fs.readdirSync(dir).length && readManifest(dir).product !== manifest.product) {
    throw new Error('Dossier de projection occupé.');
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
