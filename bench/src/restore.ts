import type pg from 'pg';
import { BenchError, insertEvent, type JourneyDefinition } from './common.ts';

/**
 * Remise en état d'un parcours : ses `restore` derniers pas sont toujours joués, même après l'échec d'un pas précédent,
 * pour rendre l'état global qu'il a changé (langue, réglage de l'instance). Déclarée dans sa définition.
 */

/** Rang du premier pas de remise en état ; null sans remise en état. */
export function restoreFrom(definition: Pick<JourneyDefinition, 'actions'> & { restore?: number }): number | null {
  const n = definition.restore ?? 0;
  if (!(n > 0)) return null;
  return Math.max(1, definition.actions.length - Math.min(n, definition.actions.length) + 1);
}

/** Pas de remise en état à jouer après un arrêt au pas `reached` : ceux qui suivent, à partir du premier de remise en état. */
export function stepsToRestore<T extends { ordinal: number }>(steps: T[], from: number | null, reached: number): T[] {
  return from === null || reached < 1 ? [] : steps.filter((s) => s.ordinal > reached && s.ordinal >= from);
}

/** Texte de la remise en état d'un parcours. */
export function restoreText(definition: Pick<JourneyDefinition, 'actions'> & { restore?: number }): string {
  const from = restoreFrom(definition);
  if (from === null) return 'sans remise en état';
  const to = definition.actions.length;
  return `remise en état : ${from === to ? `pas ${to}` : `pas ${from} à ${to}`}, toujours joué${from === to ? '' : 's'}`;
}

/** Pose (n > 0) ou retire (n = 0) la remise en état d'un parcours. */
export async function setRestore(pool: pg.Pool, project: { id: number; name: string }, name: string, n: number, by: string) {
  if (!by?.trim()) throw new BenchError("Le nom de l'acteur est obligatoire (--by).");
  if (!Number.isInteger(n) || n < 0) throw new BenchError(`Remise en état : nombre de pas entier, 0 ou plus ; reçu ${n}.`);
  const { rows: [journey] } = await pool.query<{ id: number; definition: JourneyDefinition & { restore?: number } }>(
    'select id, definition from journey where project_id = $1 and name = $2',
    [project.id, name],
  );
  if (!journey) throw new BenchError(`Parcours inconnu dans ${project.name} : ${name}.`);
  if (n >= journey.definition.actions.length) {
    throw new BenchError(`Remise en état de ${n} pas sur un parcours de ${journey.definition.actions.length} : au moins un pas doit la précéder.`);
  }
  const { restore: _old, ...rest } = journey.definition;
  const definition = n ? { ...rest, restore: n } : rest;
  await pool.query('update journey set definition = $2 where id = $1', [journey.id, definition]);
  await insertEvent(pool, project.id, 'journey-restore', { journey: name, actor: by, detail: { restore: n, previous: journey.definition.restore ?? 0 } });
  return { journey: name, restore: n, text: restoreText(definition) };
}

/** Remise en état d'un parcours, lue. */
export async function readRestore(pool: pg.Pool, project: { id: number; name: string }, name: string) {
  const { rows: [journey] } = await pool.query<{ definition: JourneyDefinition }>('select definition from journey where project_id = $1 and name = $2', [project.id, name]);
  if (!journey) throw new BenchError(`Parcours inconnu dans ${project.name} : ${name}.`);
  return { journey: name, restore: journey.definition.restore ?? 0, text: restoreText(journey.definition) };
}
