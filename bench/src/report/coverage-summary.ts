import type { CoverageCounts, CoverageFile, ReportCoverage } from './model.ts';

/** Métrique élémentaire compatible Istanbul coverage-summary.json. */
export type SummaryMetric = {
  total: number;
  covered: number;
  skipped: number;
  pct: number;
};

/** Extension CTB conservant les trois classes de couverture sur chaque entrée. */
export type CtbCoverageClasses = {
  byStep: number;
  startupOnly: number;
  notAttested: number;
  byStepPct: number;
  project?: string;
  side?: 'server' | 'browser';
  version?: string;
  link?: string;
};

/** Entrée de résumé de couverture (total ou par fichier). */
export type CoverageSummaryEntry = {
  lines: SummaryMetric;
  functions: SummaryMetric;
  ctb: CtbCoverageClasses;
};

/** Résumé JSON de couverture compatible Istanbul coverage-summary, complété des classes CTB. */
export type CoverageSummary = {
  total: CoverageSummaryEntry;
  [file: string]: CoverageSummaryEntry;
};

const pctOf = (covered: number, total: number): number => (total > 0 ? Math.round((covered / total) * 1000) / 10 : 0);

function entryFrom(counts: CoverageCounts, fnTotal: number, fnCovered: number, extra?: Partial<CtbCoverageClasses>): CoverageSummaryEntry {
  return {
    lines: {
      total: counts.lines,
      covered: counts.exercised,
      skipped: 0,
      pct: pctOf(counts.exercised, counts.lines),
    },
    functions: {
      total: fnTotal,
      covered: fnCovered,
      skipped: 0,
      pct: pctOf(fnCovered, fnTotal),
    },
    ctb: {
      byStep: counts.byStep,
      startupOnly: counts.startupOnly,
      notAttested: counts.notAttested,
      byStepPct: pctOf(counts.byStep, counts.lines),
      ...extra,
    },
  };
}

function fileFunctions(file: CoverageFile): { total: number; covered: number } {
  const total = file.functions.length;
  const covered = file.functions.filter((fn) => fn.exercised > 0).length;
  return { total, covered };
}

/** Convertit la couverture cumulée CTB en résumé JSON standard compatible Istanbul coverage-summary. */
export function toCoverageSummary(coverage: ReportCoverage): CoverageSummary {
  let fnTotal = 0;
  let fnCovered = 0;
  const files: Record<string, CoverageSummaryEntry> = {};
  for (const file of coverage.files) {
    const fns = fileFunctions(file);
    fnTotal += fns.total;
    fnCovered += fns.covered;
    files[file.file] = entryFrom(file, fns.total, fns.covered, {
      project: file.project,
      side: file.side,
      version: file.version,
      link: file.link,
    });
  }
  return {
    total: entryFrom(coverage.totals, fnTotal, fnCovered),
    ...files,
  };
}

const metricSchema = {
  type: 'object',
  properties: {
    total: { type: 'integer', minimum: 0 },
    covered: { type: 'integer', minimum: 0 },
    skipped: { type: 'integer', minimum: 0 },
    pct: { type: 'number', minimum: 0, maximum: 100 },
  },
  required: ['total', 'covered', 'skipped', 'pct'],
  additionalProperties: false,
} as const;

const entrySchema = {
  type: 'object',
  properties: {
    lines: metricSchema,
    functions: metricSchema,
    ctb: {
      type: 'object',
      properties: {
        byStep: { type: 'integer', minimum: 0 },
        startupOnly: { type: 'integer', minimum: 0 },
        notAttested: { type: 'integer', minimum: 0 },
        byStepPct: { type: 'number', minimum: 0, maximum: 100 },
        project: { type: 'string' },
        side: { enum: ['server', 'browser'] },
        version: { type: 'string' },
        link: { type: 'string' },
      },
      required: ['byStep', 'startupOnly', 'notAttested', 'byStepPct'],
      additionalProperties: false,
    },
  },
  required: ['lines', 'functions', 'ctb'],
  additionalProperties: false,
} as const;

/** Schéma JSON Draft-07 du résumé de couverture standard coverage-summary. */
export const coverageSummarySchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://continuous-test-bench/schemas/coverage-summary.json',
  title: 'coverage-summary',
  type: 'object',
  required: ['total'],
  properties: {
    total: entrySchema,
  },
  additionalProperties: entrySchema,
} as const;
