import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const journeyName = z.string().regex(/^[a-z0-9][a-z0-9-]*(@[a-z0-9][a-z0-9-]*)?$/);
const projection = z.string().regex(/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/);
const spec = z.strictObject({
  name: slug,
  label: z.string().trim().min(1),
  projects: z.array(slug).min(1),
  units: z.array(z.strictObject({
    name: slug,
    label: z.string().trim().refine((label) => /^\S+(\s+\S+){1,3}$/.test(label)),
    ci: z.boolean(),
  })).min(1),
  projection,
  assignments: z.record(journeyName, slug).optional(),
});

export type ProductSpec = z.infer<typeof spec>;
export type Unit = ProductSpec['units'][number];

export function loadProductSpec(file: string): ProductSpec {
  const product = spec.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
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
