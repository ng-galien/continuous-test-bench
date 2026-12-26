import type pg from 'pg';
import { BenchError, insertEvent, type JourneyDefinition } from './common.ts';
import { describeAction, type Action } from './driver.ts';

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

/**
 * Remise en état déclarée à la proposition (`restore` derniers pas), vérifiée avant d'enregistrer : elle laisse au moins
 * un pas avant elle, et, quand la référence précédente en avait une, elle joue les mêmes pas qu'elle. Refus avec les
 * numéros ; null si elle convient.
 */
export function restoreAtProposal(restore: number, steps: readonly Action[], previous: Pick<JourneyDefinition, 'actions'> & { restore?: number } | null): string | null {
  const n = steps.length;
  if (restore >= n) {
    return `Remise en état refusée, rien d'enregistré, session ouverte : restore ${restore} sur un parcours de ${n} pas ${restore > n ? 'dépasse ses pas' : 'les prend tous'} ; au moins un pas doit la précéder (restore de 1 à ${n - 1}).`;
  }
  const from = previous ? restoreFrom(previous) : null;
  if (!previous || from === null) return null;
  const before = (previous.actions as Action[]).slice(from - 1);
  const now = steps.slice(n - restore);
  if (sameGestures(before, now)) return null;
  return (
    `Remise en état refusée, rien d'enregistré, session ouverte : restore ${restore} vise les pas ${n - restore + 1} à ${n} (${listed(now, n - restore + 1)}), ` +
    `la référence active remet en état par les pas ${from} à ${previous.actions.length} (${listed(before, from)}). ` +
    'Donnez le nombre de derniers pas qui jouent ces mêmes gestes, ou retirez d\'abord l\'ancienne : ctb restore <parcours> --last 0 --by "<nom>".'
  );
}

/** Gestes de remise en état de la référence active d'un parcours (ses `restore` derniers pas) ; liste vide sans remise en état. */
export async function activeRestore(pool: Pick<pg.Pool, 'query'>, projectId: number, journey: string): Promise<{ from: number; actions: Action[] }> {
  const { rows: [row] } = await pool.query<{ definition: JourneyDefinition & { restore?: number } }>('select definition from journey where project_id = $1 and name = $2', [projectId, journey]);
  const definition = row?.definition;
  const from = definition && Array.isArray(definition.actions) ? restoreFrom(definition) : null;
  return from === null || !definition ? { from: 0, actions: [] } : { from, actions: (definition.actions as Action[]).slice(from - 1) };
}

/** Remise en état déclarée sur les `n` derniers pas d'un enregistrement. */
export function ownTail(actions: readonly Action[], n: number): { from: number; actions: Action[] } {
  const from = restoreFrom({ actions: actions as Action[], restore: n });
  return from === null ? { from: 0, actions: [] } : { from, actions: actions.slice(from - 1) };
}

/**
 * Gestes de remise en état à jouer après une exécution qui n'est pas un rejeu de la référence (session fermée sans
 * proposition, rejeu d'essai, second passage) : `played` les actions jouées ou à jouer dans l'ordre, `reached` le rang du
 * dernier pas tenté. Quand ces actions finissent par les gestes de la référence active, ceux qui suivent le pas atteint
 * (aucun si l'exécution est allée au bout) ; sinon, les gestes de la référence active en entier, rangés à leur place dans
 * la référence (`step`).
 */
export function restorePlan(played: readonly Action[], reached: number, active: { from: number; actions: readonly Action[] }): { own: boolean; steps: { step: number; action: Action }[] } {
  const k = active.actions.length;
  if (!k) return { own: false, steps: [] };
  const n = played.length;
  if (k < n && sameGestures(active.actions, played.slice(n - k))) {
    return { own: true, steps: played.map((action, i) => ({ step: i + 1, action })).filter((s) => s.step > reached && s.step > n - k) };
  }
  return { own: false, steps: active.actions.map((action, i) => ({ step: active.from + i, action })) };
}

/** Écritures d'un pas joué : requête HTTP d'écriture, ou requêtes d'écriture abouties de la page. */
export function writesOf(step: { action: Action; measures?: { network?: { method: string; path: string; status: number; failure?: string; doubled?: true }[] } }): string[] {
  const reads = ['GET', 'HEAD', 'OPTIONS'];
  const action = step.action as { request?: { method: string; path: string } };
  if (action.request && typeof action.request.method === 'string') {
    const method = action.request.method.toUpperCase();
    return reads.includes(method) ? [] : [`${method} ${action.request.path}`];
  }
  return [...new Set((step.measures?.network ?? []).filter((n) => !reads.includes(n.method) && !n.failure && !n.doubled).map((n) => `${n.method} ${n.path.split('?')[0]} → ${n.status}`))];
}

/** Gestes de remise en état joués après une exécution, un par pas. */
export type Restored = { step: number; outcome: 'done' | 'failed'; error?: string };

/** Texte d'un geste indépendant de l'ordre de ses clés : l'action d'une session garde l'ordre écrit, celle de la base l'ordre de jsonb. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};
const sameGestures = (a: readonly Action[], b: readonly Action[]) => a.length === b.length && a.every((x, i) => canonical(x) === canonical(b[i]));
const listed = (actions: readonly Action[], first: number) => actions.map((a, i) => `${first + i}. ${describeAction(a)}`).join(' ; ');

/**
 * Remise en état héritée : une proposition qui ne déclare pas de `restore` garde celle de la référence active, ses
 * `restore` derniers pas. Même contrôle qu'une remise en état déclarée : ces derniers pas jouent les mêmes gestes que
 * ceux de la référence active, et au moins un pas les précède ; sinon refus avec les numéros et la demande de la
 * redéclarer. `state` : ce que le refus laisse (« rien d'enregistré, session ouverte »). Null si elle convient.
 */
export function inheritedRestoreRefusal(steps: readonly Action[], previous: Pick<JourneyDefinition, 'actions'> & { restore?: number } | null, state: string): string | null {
  const from = previous ? restoreFrom(previous) : null;
  if (!previous || from === null) return null;
  const before = (previous.actions as Action[]).slice(from - 1);
  const n = steps.length;
  const k = before.length;
  const now = k < n ? steps.slice(n - k) : [];
  if (k < n && sameGestures(before, now)) return null;
  const aimed = k < n ? `les pas ${n - k + 1} à ${n} (${listed(now, n - k + 1)})` : `tous ses ${n} pas, sans pas avant elle`;
  return (
    `Remise en état héritée refusée, ${state} : la proposition ne déclare pas de remise en état et garderait celle de la référence active, ` +
    `${k === 1 ? 'son dernier pas' : `ses ${k} derniers pas`} (pas ${from} à ${previous.actions.length} : ${listed(before, from)}) ; sur ses ${n} pas, elle viserait ${aimed}. ` +
    'Redéclarez-la : restore <n> (session_propose, ctb hurl --apply --restore <n>), le nombre de derniers pas qui jouent ces mêmes gestes, ' +
    'ou retirez d\'abord l\'ancienne : ctb restore <parcours> --last 0 --by "<nom>".'
  );
}
