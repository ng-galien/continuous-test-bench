import { toCobertura } from './cobertura.ts';
import { toJUnit } from './junit.ts';
import { toLcov } from './lcov.ts';
import type { Report } from './model.ts';

/** Formats de sortie d'un rapport. */
export const reportFormats = ['json', 'junit', 'lcov', 'cobertura'] as const;
export type ReportFormat = (typeof reportFormats)[number];

export const isReportFormat = (value: unknown): value is ReportFormat => (reportFormats as readonly unknown[]).includes(value);

/** Rapport rendu dans un format : type de contenu, extension de fichier et texte. */
export function render(report: Report, format: ReportFormat): { contentType: string; extension: string; body: string } {
  switch (format) {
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
