import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const journeyName = z.string().regex(/^[a-z0-9][a-z0-9-]*(@[a-z0-9][a-z0-9-]*)?$/);
const projection = z.string().regex(/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/);
export const productSpecSchema = z.strictObject({
  $schema: z.string().optional(),
  version: z.number().int().positive().optional(),
  name: slug,
  label: z.string().trim().min(1),
  projects: z.array(slug).min(1),
  units: z.array(z.strictObject({
    name: slug,
    label: z.string().trim().refine((label) => /^\S+(\s+\S+){1,3}$/.test(label), { message: 'libellé de deux à quatre mots attendu' }),
    ci: z.boolean(),
  })).min(1),
  projection,
  assignments: z.record(journeyName, slug).optional(),
  concurrency: z
    .record(
      journeyName,
      z.union([z.enum(['exclusive', 'parallel']), z.strictObject({ group: slug })], {
        error: (issue) => `"exclusive", "parallel" ou { "group": "<nom>" } attendu, pas ${JSON.stringify(issue.input)} ; ctb concurrency <parcours> donne la ligne à écrire`,
      }),
    )
    .optional()
    .describe('Concurrence des parcours nommés : "exclusive", "parallel" ou { "group": "<nom>" } ; un parcours absent garde celle de la base'),
});

export type ProductSpec = z.infer<typeof productSpecSchema>;
export type Unit = ProductSpec['units'][number];

export function loadProductSpec(file: string): ProductSpec {
  const product = productSpecSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  const units = new Set(product.units.map((unit) => unit.name));
  if (units.size !== product.units.length || new Set(product.projects).size !== product.projects.length) {
    throw new Error('Projets ou unités en double.');
  }
  for (const [journey, unit] of Object.entries(product.assignments ?? {})) {
    if (!units.has(unit)) throw new Error(`Unité inconnue : ${journey} → ${unit}.`);
  }
  return product;
}

/** Le dossier généré appartient au dépôt, sans traverser de lien symbolique. */
export function projectionDir(root: string, relative: string): string {
  let dir = root;
  for (const part of projection.parse(relative).split('/')) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Dossier de projection invalide : ${relative}.`);
  }
  return dir;
}

/** Deux dossiers générés identiques ou emboîtés, sur leurs chemins normalisés. */
export function overlappingProjections(a: string, b: string): boolean {
  const [x, y] = [a, b].map((dir) => path.resolve(dir) + path.sep);
  return x.startsWith(y) || y.startsWith(x);
}
