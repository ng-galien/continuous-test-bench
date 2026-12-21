import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { relOf, type Contract } from './config.ts';
import { declaredKey } from './run-trace.ts';
import { sourceDirOf } from './sources.ts';
import { storeBlob } from './step-trace.ts';

/**
 * Fichiers nommés par les spans d'un rejeu (`code.file.path`) hors des fichiers exécutés de leur pas : le banc en garde la
 * version du rejeu pour que la trace les ouvre tels qu'ils étaient.
 */


/**
 * Chemin enregistré d'un fichier déclaré par un span : relatif au dossier de lancement de l'application ou absolu ; null
 * hors du dépôt (lien symbolique compris) ou hors des sources du contrat.
 */
export function declaredSource(contract: Pick<Contract, 'name' | 'dir' | 'sources' | 'start' | 'browser'>, declared: string): string | null {
  if (!declared.trim() || declared.includes('\0')) return null;
  const base = path.resolve(contract.dir, contract.start?.cwd ?? '.');
  const abs = path.isAbsolute(declared) ? path.normalize(declared) : path.resolve(base, declared);
  const rel = relOf(contract, abs);
  if (!rel || !sourceDirOf(contract as Contract, rel)) return null;
  try {
    const real = fs.realpathSync(abs);
    if (relOf({ ...contract, dir: fs.realpathSync(contract.dir) }, real) === null) return null;
  } catch {
    return null;
  }
  return rel;
}

/**
 * Relève, pour chaque pas d'une capture, la version des fichiers que nomment ses spans sans figurer parmi ses fichiers
 * exécutés : contenu gardé comme ceux-ci, empreinte écrite dans les mesures du pas. Rend le nombre de fichiers relevés.
 */
export async function recordDeclaredSources(pool: Pick<pg.Pool, 'query'>, contract: Contract, captureId: number): Promise<number> {
  const { rows: steps } = await pool.query<{ ordinal: number; trace_id: string | null; executed: string[] | null }>(
    `select ordinal, trace_id, (select array_agg(k) from jsonb_object_keys(coalesce(coverage, '{}'::jsonb)) k) as executed
       from capture_step where capture_id = $1 and ordinal > 0 and trace_id is not null`,
    [captureId],
  );
  if (!steps.length) return 0;
  const { rows: spans } = await pool.query<{ trace_id: string; file: string }>(
    `select distinct trace_id, coalesce(attributes->>'code.file.path', attributes->>'code.filepath') as file
       from span where trace_id = any($1::text[]) and (attributes ? 'code.file.path' or attributes ? 'code.filepath')`,
    [steps.map((s) => s.trace_id!)],
  );
  const versions = new Map<string, string | null>();
  const versionOf = async (rel: string) => {
    if (!versions.has(rel)) {
      let hash: string | null = null;
      try {
        hash = await storeBlob(pool as pg.Pool, rel, fs.readFileSync(path.join(contract.dir, rel.slice(contract.name.length + 1)), 'utf8'));
      } catch {
        hash = null;
      }
      versions.set(rel, hash);
    }
    return versions.get(rel)!;
  };
  let recorded = 0;
  for (const step of steps) {
    const executed = new Set(step.executed ?? []);
    const declared: Record<string, string> = {};
    for (const span of spans) {
      if (span.trace_id !== step.trace_id || !span.file) continue;
      const rel = declaredSource(contract, span.file);
      if (!rel || executed.has(rel) || declared[rel]) continue;
      const hash = await versionOf(rel);
      if (hash) declared[rel] = hash;
    }
    if (!Object.keys(declared).length) continue;
    await pool.query(`update capture_step set measures = jsonb_set(coalesce(measures, '{}'::jsonb), $3, $4::jsonb) where capture_id = $1 and ordinal = $2`, [
      captureId,
      step.ordinal,
      `{${declaredKey}}`,
      JSON.stringify(declared),
    ]);
    recorded += Object.keys(declared).length;
  }
  return recorded;
}
