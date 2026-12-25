import type pg from 'pg';
import { BenchError, insertEvent } from './common.ts';
import { one } from './db.ts';

/**
 * Déclaration de concurrence d'un parcours. `exclusive` : le parcours tourne seul dans son projet. `group` : groupe d'état
 * nommé ; ses parcours ne se chevauchent pas entre eux et tournent avec le reste. Aucun des deux : parallèle.
 */
export type Concurrency = { exclusive: boolean; group: string | null };

export const parallel: Concurrency = { exclusive: false, group: null };

/** Place d'un rejeu : sa déclaration, et le compte de son parcours (« parcours@compte ») ; deux rejeux d'un même compte ne se chevauchent pas. */
export type Place = Concurrency & { account?: string | null };

/** Place d'un parcours dans son projet : un site externe n'est visité que par une page à la fois. */
export const placeIn = (contract: { site?: unknown }, declared: Place): Place => (contract.site ? { ...declared, exclusive: true, group: null } : declared);

const groupName = /^[a-z0-9][a-z0-9-]*$/;

/** Deux parcours ne peuvent pas tourner en même temps. */
export const conflicts = (a: Place, b: Place) =>
  a.exclusive || b.exclusive || (a.group !== null && a.group === b.group) || (Boolean(a.account) && a.account === b.account);

/** Libellé court d'une déclaration : « exclusif », « groupe <nom> » ou « parallèle ». */
export const concurrencyText = (c: Concurrency) => (c.exclusive ? 'exclusif' : c.group ? `groupe ${c.group}` : 'parallèle');

/** Libellé d'une place : sa déclaration, et son compte quand elle en a un. */
export const placeText = (p: Place) => `${concurrencyText(p)}${p.account ? `, compte ${p.account}` : ''}`;

/**
 * Verrous des rejeux et des sessions d'enregistrement d'un projet. Un rejeu ou une session démarre quand rien en cours ni
 * rien qui attend avant lui n'entre en conflit avec lui : un parcours exclusif en attente fait attendre les suivants, il
 * n'est jamais affamé. Chaque place porte un libellé (« session … », « rejeu de … ») qu'un refus nomme.
 */
export class JourneyLocks {
  private running: { want: Place; label: string }[] = [];
  private queue: { want: Place; label: string; entry: { want: Place; label: string }; start: () => void }[] = [];

  /** Vrai quand un rejeu de cette déclaration attendrait. */
  blocked(want: Place): boolean {
    return this.queue.some((q) => conflicts(q.want, want)) || this.running.some((r) => conflicts(r.want, want));
  }

  /** Libellés des places en cours ou en attente qui entrent en conflit avec cette déclaration. */
  holders(want: Place): string[] {
    return [...this.running, ...this.queue].filter((r) => conflicts(r.want, want)).map((r) => r.label);
  }

  /** Prend une place ; avec `maxWaitMs`, l'attente bornée finit par un refus qui nomme ce qui la tient. */
  async take(want: Place, label = 'rejeu', maxWaitMs?: number): Promise<() => void> {
    const entry = { want, label };
    if (!this.blocked(want)) {
      this.running.push(entry);
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((start, refuse) => {
        const queued = { want, label, entry, start: () => (clearTimeout(timer), start()) };
        this.queue.push(queued);
        if (maxWaitMs !== undefined)
          timer = setTimeout(() => {
            const at = this.queue.indexOf(queued);
            if (at < 0) return;
            const held = this.holders(want).filter((h) => h !== label);
            this.queue.splice(at, 1);
            this.admit();
            refuse(new BenchError(`${label} : place de concurrence (${placeText(want)}) non libérée en ${Math.ceil(maxWaitMs / 1000)} s, tenue par ${held.join(', ') || 'un rejeu'}.`));
          }, maxWaitMs);
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running.splice(this.running.indexOf(entry), 1);
      this.admit();
    };
  }

  /** Rejeux en cours et en attente, pour lecture. */
  get state() {
    return { running: this.running.length, waiting: this.queue.length };
  }

  private admit() {
    const ahead: Place[] = [];
    for (const q of [...this.queue]) {
      if (!ahead.some((a) => conflicts(a, q.want)) && !this.running.some((r) => conflicts(r.want, q.want))) {
        this.queue.splice(this.queue.indexOf(q), 1);
        this.running.push(q.entry);
        q.start();
      } else {
        ahead.push(q.want);
      }
    }
  }
}

const locks = new WeakMap<object, JourneyLocks>();

/** Verrous des rejeux d'un projet du banc, créés au premier usage. */
export function locksOf(project: object): JourneyLocks {
  let l = locks.get(project);
  if (!l) locks.set(project, (l = new JourneyLocks()));
  return l;
}

/** Déclaration lue d'une ligne de journey. */
export const concurrencyOf = (row: { exclusive?: boolean | null; state_group?: string | null }): Concurrency => ({
  exclusive: Boolean(row.exclusive),
  group: row.state_group ?? null,
});

/** Vérifie une déclaration demandée : exclusif ou groupe, pas les deux ; nom de groupe en minuscules, chiffres et tirets. */
export function checkConcurrency(input: { exclusive?: unknown; group?: unknown }): Concurrency {
  const exclusive = input.exclusive === true;
  const group = input.group === undefined || input.group === null || input.group === '' ? null : input.group;
  if (input.exclusive !== undefined && typeof input.exclusive !== 'boolean') throw new BenchError('exclusive : true ou false.');
  if (group !== null && (typeof group !== 'string' || !groupName.test(group))) throw new BenchError(`groupe d'état : minuscules, chiffres et tirets, pas ${JSON.stringify(group)}.`);
  if (exclusive && group !== null) throw new BenchError("Un parcours est exclusif ou dans un groupe d'état, pas les deux : exclusif l'isole déjà de tout le projet.");
  return { exclusive, group: group as string | null };
}

/** Pose la déclaration de concurrence d'un parcours existant, sans le réenregistrer ; consigne l'auteur. */
export async function applyConcurrency(pool: pg.Pool, project: { id: number; name: string }, journey: string, input: { exclusive?: unknown; group?: unknown }, by: string, via: string) {
  const next = checkConcurrency(input);
  const current = await one<{ id: number; exclusive: boolean; state_group: string | null }>(pool, 'select id, exclusive, state_group from journey where project_id = $1 and name = $2', [project.id, journey]);
  if (!current) throw new BenchError(`Parcours inconnu dans ${project.name} : ${journey}.`);
  await pool.query('update journey set exclusive = $2, state_group = $3 where id = $1', [current.id, next.exclusive, next.group]);
  await insertEvent(pool, project.id, 'journey-concurrency', { journey, actor: by, detail: { ...next, previous: concurrencyOf(current), via } });
  return { journey, project: project.name, ...next, text: concurrencyText(next) };
}

/** Lit la déclaration de concurrence d'un parcours. */
export async function readConcurrency(pool: Pick<pg.Pool, 'query'>, project: { id: number; name: string }, journey: string) {
  const row = await one<{ exclusive: boolean; state_group: string | null }>(pool as pg.Pool, 'select exclusive, state_group from journey where project_id = $1 and name = $2', [project.id, journey]);
  if (!row) throw new BenchError(`Parcours inconnu dans ${project.name} : ${journey}.`);
  const c = concurrencyOf(row);
  return { journey, project: project.name, ...c, text: concurrencyText(c) };
}
