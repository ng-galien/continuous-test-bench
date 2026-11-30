import type pg from 'pg';
import { loadProject, loadRules, type Rules } from '../config.ts';
import { dbReportContext } from '../report/context.ts';
import type { ReportContext } from '../report/coverage.ts';
import { noRules } from '../review.ts';

/** Accès de l'API à la base du banc : pool en lecture, pool en écriture facultatif, règles et contexte des rapports. */
export type ApiDb = {
  pool: pg.Pool;
  /** Écriture des tâches et des missions seulement ; absent, ces routes rendent 503 writer_unavailable. */
  writer?: pg.Pool;
  rulesOf(project: string | null | undefined): Promise<Rules>;
  /** Contexte des rapports : contrats des projets lus dans leurs dossiers inscrits, gardés le temps du ttl. */
  reports?(): Promise<ReportContext>;
};

/** Règles lues dans le contrat de chaque projet, gardées le temps d'une minute ; règles vides quand le contrat est illisible. */
export function apiDb(pool: pg.Pool, ttlMs = 60000, options: { writer?: pg.Pool; publicUrl?: string } = {}): ApiDb {
  const cache = new Map<string, { at: number; rules: Rules }>();
  let reports: { at: number; ctx: Promise<ReportContext> } | undefined;
  return {
    pool,
    writer: options.writer,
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
    reports() {
      if (!reports || Date.now() - reports.at >= ttlMs) {
        const ctx = dbReportContext(pool, options.publicUrl);
        ctx.catch(() => (reports = undefined));
        reports = { at: Date.now(), ctx };
      }
      return reports.ctx;
    },
  };
}

export const iso = (d: Date | string | null | undefined): string | null => (d == null ? null : new Date(d).toISOString());
export const isoOf = (d: Date | string): string => new Date(d).toISOString();
