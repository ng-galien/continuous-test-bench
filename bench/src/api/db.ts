import type pg from 'pg';
import { loadProject, loadRules, type Rules } from '../config.ts';
import { noRules } from '../review.ts';

/** Accès de l'API à la base du banc : pool en lecture et règles de regroupement de chaque projet. */
export type ApiDb = {
  pool: pg.Pool;
  rulesOf(project: string | null | undefined): Promise<Rules>;
};

/** Règles lues dans le contrat de chaque projet, gardées le temps d'une minute ; règles vides quand le contrat est illisible. */
export function apiDb(pool: pg.Pool, ttlMs = 60000): ApiDb {
  const cache = new Map<string, { at: number; rules: Rules }>();
  return {
    pool,
    async rulesOf(project) {
      if (!project) return noRules;
      const hit = cache.get(project);
      if (hit && Date.now() - hit.at < ttlMs) return hit.rules;
      let rules = noRules;
      try {
        const { rows } = await pool.query<{ dir: string | null }>('select dir from project where name = $1', [project]);
        if (rows[0]?.dir) rules = loadRules(loadProject(rows[0].dir));
      } catch {}
      cache.set(project, { at: Date.now(), rules });
      return rules;
    },
  };
}

export const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : new Date(d).toISOString());
export const isoOf = (d: Date | string): string => new Date(d).toISOString();
