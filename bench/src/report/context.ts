import type pg from 'pg';
import { BenchError } from '../common.ts';
import { listen, loadProject, ports, type Contract } from '../config.ts';
import { baselineReport, changeReport, productReport, runReport } from './collect.ts';
import type { ReportContext } from './coverage.ts';
import type { Report } from './model.ts';

/** Objet d'un rapport demandé. */
export type ReportTarget = { kind: 'run'; id: number } | { kind: 'change'; id: number } | { kind: 'baseline'; id: number } | { kind: 'product'; name: string };

/** Adresse publique de l'écran pour les liens des rapports (CTB_PUBLIC_URL, sinon l'écran sur l'adresse d'écoute du banc). */
export function reportPublicUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CTB_PUBLIC_URL) return env.CTB_PUBLIC_URL;
  const host = listen.includes(':') ? `[${listen}]` : listen;
  return `http://${host}:${ports.screen}/`;
}

export function reportContextOf(pool: pg.Pool, contractOf: (project: string) => Contract | undefined, publicUrl = reportPublicUrl()): ReportContext {
  return { pool, publicUrl, contractOf };
}

/** Contexte bâti depuis la base : le contrat de chaque projet lu dans son dossier inscrit ; un contrat illisible manque. */
export async function dbReportContext(pool: pg.Pool, publicUrl = reportPublicUrl()): Promise<ReportContext> {
  const { rows } = await pool.query<{ name: string; dir: string }>('select name, dir from project where dir is not null');
  const contracts = new Map<string, Contract>();
  for (const r of rows) {
    try {
      contracts.set(r.name, loadProject(r.dir));
    } catch {}
  }
  return reportContextOf(pool, (name) => contracts.get(name), publicUrl);
}

/** Objet désigné par un seul de run, change, baseline, product. */
export function reportTarget(a: { run?: number; change?: number; baseline?: number; product?: string }): ReportTarget {
  const given = (['run', 'change', 'baseline', 'product'] as const).filter((k) => a[k] !== undefined && a[k] !== null && a[k] !== '');
  if (given.length !== 1) throw new BenchError('report : donnez un seul de run, change, baseline ou product.');
  const kind = given[0];
  return kind === 'product' ? { kind, name: String(a.product) } : { kind, id: Number(a[kind]) };
}

export function reportOf(ctx: ReportContext, target: ReportTarget): Promise<Report> {
  switch (target.kind) {
    case 'run':
      return runReport(ctx, target.id);
    case 'change':
      return changeReport(ctx, target.id);
    case 'baseline':
      return baselineReport(ctx, target.id);
    default:
      return productReport(ctx, target.name);
  }
}
