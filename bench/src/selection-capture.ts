import type pg from 'pg';
import { all } from './db.ts';
import type { FileCoverage, StepCoverage } from './coverage.ts';

/** Entrée reprise d'une capture précédente : fichier inchangé depuis, que ce rejeu n'a pas mesuré en détail. */
export type CarriedCoverage = FileCoverage & { carriedFrom: number };

const coarse = (f: FileCoverage | undefined) => Boolean(f?.functions?.some((fn) => (fn as { coarse?: boolean }).coarse));

/**
 * Complète la couverture d'un rejeu propre mesuré en partie : pour chaque pas, un fichier du côté non mesuré à ce pas
 * (`missingServer`), ou mesuré sans détail de blocs, reprend l'entrée de la capture précédente quand sa version est celle
 * en service (`heads`). Un fichier modifié depuis n'est pas repris : ses lignes ne décrivent plus le code. Pure.
 */
export function completeCoverage(
  current: Map<number, StepCoverage>,
  previous: Map<number, StepCoverage>,
  previousCapture: number,
  missingServer: Set<number>,
  heads: Map<string, string>,
): { steps: Map<number, StepCoverage>; carried: number; dropped: string[] } {
  const steps = new Map<number, StepCoverage>();
  let carried = 0;
  const dropped = new Set<string>();
  for (const [ordinal, now] of current) {
    const out: StepCoverage = { ...now };
    for (const [file, old] of Object.entries(previous.get(ordinal) ?? {})) {
      const gap = now[file] ? coarse(now[file]) && !coarse(old) : old.side === 'server' && missingServer.has(ordinal);
      if (!gap) continue;
      if (heads.get(file) !== old.hash) {
        dropped.add(file);
        continue;
      }
      const { carriedFrom: _, ...entry } = old as CarriedCoverage;
      out[file] = { ...entry, carriedFrom: previousCapture } as CarriedCoverage;
      carried++;
    }
    steps.set(ordinal, out);
  }
  return { steps, carried, dropped: [...dropped].sort() };
}

/** Applique `completeCoverage` en base : la capture du rejeu devient la capture de sélection, complétée ; rend la note du rejeu. */
export async function replaceSelection(
  pool: pg.Pool,
  reference: number,
  previousCapture: number | null,
  capture: number,
  missingServer: Set<number>,
): Promise<string | null> {
  const read = async (id: number) =>
    new Map((await all<{ ordinal: number; coverage: StepCoverage | null }>(pool, 'select ordinal, coverage from capture_step where capture_id = $1 and ordinal > 0', [id])).map((r) => [r.ordinal, r.coverage ?? {}]));
  let note: string | null = null;
  if (previousCapture !== null && previousCapture !== capture) {
    const current = await read(capture);
    const previous = await read(previousCapture);
    const files = [...new Set([...previous.values()].flatMap((c) => Object.keys(c)))];
    const heads = new Map((await all<{ path: string; hash: string }>(pool, 'select path, hash from source_head where path = any($1::text[])', [files])).map((r) => [r.path, r.hash]));
    const { steps, carried, dropped } = completeCoverage(current, previous, previousCapture, missingServer, heads);
    for (const [ordinal, coverage] of steps) {
      if (coverage !== current.get(ordinal) && JSON.stringify(coverage) !== JSON.stringify(current.get(ordinal))) {
        await pool.query('update capture_step set coverage = $3 where capture_id = $1 and ordinal = $2', [capture, ordinal, JSON.stringify(coverage)]);
      }
    }
    if (carried || dropped.length) {
      note = `mesure de sélection remplacée, complétée par la capture ${previousCapture} (${carried} entrée${carried > 1 ? 's' : ''} de fichiers inchangés)${dropped.length ? ` ; non reprises, fichiers modifiés depuis : ${dropped.join(', ')}` : ''}`;
    }
  }
  await pool.query('update reference set selection_capture_id = $2 where id = $1', [reference, capture]);
  return note;
}
