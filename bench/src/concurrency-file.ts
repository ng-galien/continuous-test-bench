import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import type { Concurrency } from './concurrency.ts';
import type { ProductSpec } from './product-spec.ts';

/** Valeur d'une déclaration de concurrence dans le fichier d'un produit. */
export type FileConcurrency = NonNullable<ProductSpec['concurrency']>[string];

export const fromFile = (v: FileConcurrency): Concurrency =>
  v === 'exclusive' ? { exclusive: true, group: null } : v === 'parallel' ? { exclusive: false, group: null } : { exclusive: false, group: v.group };

export const toFile = (c: Concurrency): FileConcurrency => (c.exclusive ? 'exclusive' : c.group ? { group: c.group } : 'parallel');

const same = (a: Concurrency, b: Concurrency) => a.exclusive === b.exclusive && a.group === b.group;

/**
 * Fichier d'un produit dans son dépôt : product.json dont le nom est celui du produit, à la racine, sous bench/ ou sous
 * bench/products/<dossier>/ ; null s'il n'est pas trouvé.
 */
export function productFile(repository: string, product: string): string | null {
  const products = path.join(repository, 'bench', 'products');
  const candidates = [
    path.join(repository, 'bench', 'product.json'),
    path.join(repository, 'product.json'),
    ...(fs.existsSync(products) ? fs.readdirSync(products).map((d) => path.join(products, d, 'product.json')) : []),
  ];
  for (const file of candidates) {
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8')).name === product) return file;
    } catch {
      /* fichier absent ou illisible : candidat suivant */
    }
  }
  return null;
}

/** Déclaration du fichier du produit d'un projet pour un parcours, et l'écart avec la base. */
export type FileView = { declaration: FileConcurrency; file: string | null; inFile: FileConcurrency | null; diverges: boolean; fileLine?: string; note?: string };

export async function fileView(db: Pick<pg.Pool, 'query'>, projectId: number, journey: string, inBase: Concurrency): Promise<FileView> {
  const { rows: [product] } = await db.query<{ name: string; repository: string }>(
    `select p.name, p.repository from product p join product_project px on px.product_id = p.id where px.project_id = $1 and p.retired_at is null`,
    [projectId],
  );
  // Déclaration de la base telle que le fichier du produit l'écrit : la valeur à recopier.
  const declaration = toFile(inBase);
  if (!product) return { declaration, file: null, inFile: null, diverges: false };
  const file = productFile(product.repository, product.name);
  if (!file) return { declaration, file: null, inFile: null, diverges: false, note: `fichier du produit ${product.name} introuvable dans ${product.repository}` };
  let declared: FileConcurrency | undefined;
  try {
    declared = JSON.parse(fs.readFileSync(file, 'utf8')).concurrency?.[journey];
  } catch {
    declared = undefined;
  }
  const inFile = declared === undefined ? null : fromFile(declared);
  const diverges = inFile ? !same(inFile, inBase) : inBase.exclusive || inBase.group !== null;
  return {
    declaration,
    file,
    inFile: declared ?? null,
    diverges,
    ...(diverges ? { fileLine: `"concurrency": { ${JSON.stringify(journey)}: ${JSON.stringify(declaration)} }` } : {}),
  };
}
