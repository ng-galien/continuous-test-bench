import { toCobertura } from './cobertura.ts';
import { toCoverageSummary } from './coverage-summary.ts';
import { toCtrf } from './ctrf.ts';
import { toJUnit } from './junit.ts';
import { toLcov } from './lcov.ts';
import type { Report, ReportCoverage } from './model.ts';
import { benchPackage } from './collect.ts';

/** Formats de sortie d'un rapport. */
export const reportFormats = ['json', 'ctrf', 'coverage-summary', 'junit', 'lcov', 'cobertura'] as const;
export type ReportFormat = (typeof reportFormats)[number];

export const isReportFormat = (value: unknown): value is ReportFormat => (reportFormats as readonly unknown[]).includes(value);

/** Rapport rendu dans un format : type de contenu, extension de fichier et texte. */
export function render(report: Report, format: ReportFormat): { contentType: string; extension: string; body: string } {
  switch (format) {
    case 'ctrf':
      return { contentType: 'application/json; charset=utf-8', extension: 'json', body: JSON.stringify(toCtrf(report), null, 1) + '\n' };
    case 'coverage-summary':
      return { contentType: 'application/json; charset=utf-8', extension: 'json', body: JSON.stringify(toCoverageSummary(report.coverage), null, 1) + '\n' };
    case 'junit':
      return { contentType: 'application/xml; charset=utf-8', extension: 'xml', body: toJUnit(report) };
    case 'lcov':
      return { contentType: 'text/plain; charset=utf-8', extension: 'info', body: toLcov(report) };
    case 'cobertura':
      return { contentType: 'application/xml; charset=utf-8', extension: 'xml', body: toCobertura(report) };
    default:
      return { contentType: 'application/json; charset=utf-8', extension: 'json', body: JSON.stringify(report, null, 1) + '\n' };
  }
}

/** Formats de sortie d'une couverture seule : JUnit et CTRF n'en ont pas, ils portent des résultats de tests. */
export const coverageFormats = ['json', 'coverage-summary', 'lcov', 'cobertura'] as const;
export type CoverageFormat = (typeof coverageFormats)[number];

export const isCoverageFormat = (value: unknown): value is CoverageFormat => (coverageFormats as readonly unknown[]).includes(value);

/** Couverture cumulée d'un projet ou d'un produit rendue en résumé JSON, LCOV ou Cobertura ; json rend l'objet tel quel. */
export function renderCoverage(
  value: { coverage: ReportCoverage } & Record<string, unknown>,
  kind: 'project' | 'product',
  format: CoverageFormat,
): { contentType: string; extension: string; body: string } {
  switch (format) {
    case 'coverage-summary':
      return { contentType: 'application/json; charset=utf-8', extension: 'json', body: JSON.stringify(toCoverageSummary(value.coverage), null, 1) + '\n' };
    case 'lcov':
      return { contentType: 'text/plain; charset=utf-8', extension: 'info', body: toLcov({ subject: { kind }, coverage: value.coverage }) };
    case 'cobertura':
      return {
        contentType: 'application/xml; charset=utf-8',
        extension: 'xml',
        body: toCobertura({ coverage: value.coverage, identity: { bench: benchPackage(), generatedAt: new Date().toISOString() } }),
      };
    default:
      return { contentType: 'application/json; charset=utf-8', extension: 'json', body: JSON.stringify(value, null, 1) + '\n' };
  }
}
