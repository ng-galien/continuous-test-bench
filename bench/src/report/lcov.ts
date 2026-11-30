import type { CoverageFile, ReportCoverage } from './model.ts';

/** Lignes exercées d'un fichier : byStep et startupOnly. */
export const exercisedLines = (f: CoverageFile) => new Set([...f.classes.byStep, ...f.classes.startupOnly]);

/** LCOV avec fonctions : un enregistrement par script, DA à 1 pour une ligne exercée, 0 pour une ligne non attestée. */
export function toLcov(report: { subject: { kind: string }; coverage: ReportCoverage }): string {
  return report.coverage.files
    .map((f) => {
      const hit = exercisedLines(f);
      const lines = [...f.classes.byStep, ...f.classes.startupOnly, ...f.classes.notAttested].sort((a, b) => a - b);
      const fns = f.functions;
      return [
        `TN:${report.subject.kind}`,
        `SF:${f.file}`,
        ...fns.map((fn) => `FN:${fn.start},${fn.name}`),
        ...fns.map((fn) => `FNDA:${fn.exercised > 0 ? 1 : 0},${fn.name}`),
        `FNF:${fns.length}`,
        `FNH:${fns.filter((fn) => fn.exercised > 0).length}`,
        ...lines.map((l) => `DA:${l},${hit.has(l) ? 1 : 0}`),
        `LF:${lines.length}`,
        `LH:${hit.size}`,
        'end_of_record',
        '',
      ].join('\n');
    })
    .join('');
}
