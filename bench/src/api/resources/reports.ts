import {
  coverageFormats,
  isCoverageFormat,
  isReportFormat,
  productCoverage,
  projectCoverage,
  render,
  renderCoverage,
  reportFormats,
  reportOf,
  type CoverageFormat,
  type ReportFormat,
  type ReportTarget,
} from '../../report/index.ts';
import type { ReportContext } from '../../report/coverage.ts';
import type { ApiDb } from '../db.ts';
import { conflict, invalidParameter, notFound } from '../errors.ts';
import { link, RawReply } from '../router.ts';

/** Rapports et couverture, assemblés par bench/src/report depuis la base en lecture. */

async function context(db: ApiDb): Promise<ReportContext> {
  if (db.reports) return db.reports();
  return { pool: db.pool, publicUrl: '', contractOf: () => undefined };
}

export function formatOf(raw: string | null): ReportFormat {
  if (raw == null || raw === '') return 'json';
  if (!isReportFormat(raw)) throw invalidParameter(`format : valeurs attendues parmi ${reportFormats.join(', ')}.`);
  return raw;
}

export function coverageFormatOf(raw: string | null): CoverageFormat {
  if (raw == null || raw === '') return 'json';
  if (!isCoverageFormat(raw)) throw invalidParameter(`format : valeurs attendues parmi ${coverageFormats.join(', ')} ; une couverture n'a pas de forme JUnit ni CTRF.`);
  return raw;
}

/** Couverture en JSON, ou texte de sa conversion LCOV ou Cobertura. */
function coverageReply(value: Awaited<ReturnType<typeof projectCoverage>> | Awaited<ReturnType<typeof productCoverage>>, kind: 'project' | 'product', format: CoverageFormat, links: Record<string, string>) {
  if (format === 'json') return { ...value, links };
  const out = renderCoverage(value, kind, format);
  return new RawReply(out.contentType, out.body);
}

/** Contrôle l'objet avant d'assembler : 404 inconnu, 409 exécution en cours. */
async function check(db: ApiDb, target: ReportTarget) {
  if (target.kind === 'run') {
    const { rows } = await db.pool.query<{ finished_at: Date | null }>('select finished_at from run where id = $1', [target.id]);
    if (!rows[0]) throw notFound(`Exécution inconnue : ${target.id}.`);
    if (!rows[0].finished_at) throw conflict('run_in_progress', `Exécution en cours : ${target.id} ; son rapport se lit à sa fin.`, { run: link(`/runs/${target.id}`) });
  } else if (target.kind === 'change') {
    const { rows } = await db.pool.query('select 1 from code_change where id = $1', [target.id]);
    if (!rows[0]) throw notFound(`Changement inconnu : ${target.id}.`);
  } else if (target.kind === 'baseline') {
    const { rows } = await db.pool.query('select 1 from baseline where id = $1', [target.id]);
    if (!rows[0]) throw notFound(`Baseline inconnue : ${target.id}.`);
  } else {
    const { rows } = await db.pool.query('select 1 from product where name = $1 and retired_at is null', [target.name]);
    if (!rows[0]) throw notFound(`Produit inconnu : ${target.name}.`);
  }
}

/** Rapport d'un objet : JSON ctb-report/1, ou texte de sa conversion. */
export async function reportFor(db: ApiDb, target: ReportTarget, format: ReportFormat): Promise<unknown> {
  await check(db, target);
  const report = await reportOf(await context(db), target);
  if (format === 'json') return report;
  const out = render(report, format);
  return new RawReply(out.contentType, out.body);
}

export async function coverageOfProject(db: ApiDb, project: string, format: CoverageFormat = 'json') {
  const { rows } = await db.pool.query('select 1 from project where name = $1', [project]);
  if (!rows[0]) throw notFound(`Projet inconnu : ${project}.`);
  const out = await projectCoverage(await context(db), project);
  return coverageReply(out, 'project', format, { self: link(`/projects/${encodeURIComponent(project)}/coverage`), project: link(`/projects/${encodeURIComponent(project)}`) });
}

export async function coverageOfProduct(db: ApiDb, product: string, format: CoverageFormat = 'json') {
  const { rows } = await db.pool.query('select 1 from product where name = $1 and retired_at is null', [product]);
  if (!rows[0]) throw notFound(`Produit inconnu : ${product}.`);
  const out = await productCoverage(await context(db), product);
  return coverageReply(out, 'product', format, { self: link(`/products/${encodeURIComponent(product)}/coverage`), report: link(`/products/${encodeURIComponent(product)}/report`) });
}
