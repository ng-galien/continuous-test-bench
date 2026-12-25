import { Ajv } from 'ajv';
import { toCoverageSummary, type CoverageSummaryEntry } from './coverage-summary.ts';
import type { Cause, Report, ReportIdentity, ReportJourney, ReportJudgment, ReportSubject } from './model.ts';

/** Version de la spécification CTRF (Common Test Report Format) produite par CTB. */
export const ctrfSpecVersion = '0.0.4';

export type CtrfTestStatus = 'passed' | 'failed' | 'skipped' | 'pending' | 'other';

export type CtrfTest = {
  name: string;
  status: CtrfTestStatus;
  duration: number;
  suite?: string[];
  message?: string;
  extra: {
    project: string;
    journey: string;
    title: string;
    outcome: ReportJourney['outcome'];
    runId: number | null;
    reference: number | null;
    deviationCount: number;
    displayDefects: number;
    link: string;
  };
};

export type CtrfReport = {
  reportFormat: 'CTRF';
  specVersion: string;
  generatedBy: string;
  timestamp: string;
  results: {
    tool: { name: string; version: string };
    summary: {
      tests: number;
      passed: number;
      failed: number;
      pending: number;
      skipped: number;
      other: number;
      start: number;
      stop: number;
    };
    tests: CtrfTest[];
    extra: {
      subject: ReportSubject;
      identity: ReportIdentity;
      coverage: CoverageSummaryEntry;
      causes: Cause[];
      judgments?: ReportJudgment[];
      links: { screen: string; publicUrl: string };
    };
  };
};

function statusOf(j: ReportJourney): CtrfTestStatus {
  if (j.outcome === 'notReplayed') return 'skipped';
  if (j.outcome === 'interrupted') return 'other';
  if (j.outcome === 'deviations' || j.outcome === 'failed' || j.outcome === 'error') return 'failed';
  if (j.deviations.length || j.fromCause || j.display) return 'failed';
  return 'passed';
}

function failureMessage(j: ReportJourney): string | undefined {
  const parts: string[] = [];
  if (j.run?.error) parts.push(j.run.error);
  const failedStep = j.steps.find((s) => s.outcome === 'failed');
  if (failedStep?.error && !parts.includes(failedStep.error)) parts.push(`pas ${failedStep.ordinal} (${failedStep.action}) : ${failedStep.error}`);
  for (const g of j.deviations) parts.push(g.summary);
  if (j.fromCause) parts.push(`${j.fromCause.deviationCount} écarts d'une cause commune (${j.fromCause.files.join(', ')})`);
  if (j.display) {
    const n = j.display.defects;
    parts.push(`${n} défaut${n > 1 ? 's' : ''} d'affichage (pas ${j.display.steps.join(', ')})`);
  }
  return parts.length ? parts.join(' ; ') : undefined;
}

function toEpochMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Convertit un rapport CTB en rapport standard JSON CTRF (Common Test Report Format). */
export function toCtrf(report: Report): CtrfReport {
  const generatedMs = toEpochMs(report.identity.generatedAt) ?? Date.now();
  const starts: number[] = [];
  const stops: number[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let other = 0;

  const tests: CtrfTest[] = report.journeys.map((j) => {
    const status = statusOf(j);
    if (status === 'passed') passed++;
    else if (status === 'failed') failed++;
    else if (status === 'skipped') skipped++;
    else other++;

    const started = toEpochMs(j.run?.startedAt);
    const finished = toEpochMs(j.run?.finishedAt);
    if (started !== null) starts.push(started);
    if (finished !== null) stops.push(finished);

    const message = status === 'failed' || status === 'other' ? failureMessage(j) : undefined;
    const suite = j.unit ? [j.project, j.unit.name] : [j.project];
    return {
      name: `${j.project}/${j.name}`,
      status,
      duration: Math.max(0, Math.round(j.durationMs)),
      suite,
      ...(message ? { message } : {}),
      extra: {
        project: j.project,
        journey: j.name,
        title: j.title,
        outcome: j.outcome,
        runId: j.run?.id ?? null,
        reference: j.reference,
        deviationCount: j.deviations.length + (j.fromCause?.deviationCount ?? 0),
        displayDefects: j.display?.defects ?? 0,
        link: j.link,
      },
    };
  });

  const start = starts.length ? Math.min(...starts) : generatedMs;
  const stop = stops.length ? Math.max(start, ...stops) : Math.max(start, generatedMs);

  return {
    reportFormat: 'CTRF',
    specVersion: ctrfSpecVersion,
    generatedBy: report.identity.bench.name,
    timestamp: report.identity.generatedAt,
    results: {
      tool: { name: report.identity.bench.name, version: report.identity.bench.version },
      summary: {
        tests: tests.length,
        passed,
        failed,
        pending: 0,
        skipped,
        other,
        start,
        stop,
      },
      tests,
      extra: {
        subject: report.subject,
        identity: report.identity,
        coverage: toCoverageSummary(report.coverage).total,
        causes: report.causes,
        ...(report.judgments ? { judgments: report.judgments } : {}),
        links: report.links,
      },
    },
  };
}

/** Schéma JSON Draft-07 du rapport CTRF produit par CTB. */
export const ctrfSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://continuous-test-bench/schemas/ctrf.json',
  title: 'ctrf',
  type: 'object',
  required: ['reportFormat', 'specVersion', 'results'],
  properties: {
    reportFormat: { const: 'CTRF' },
    specVersion: { type: 'string' },
    generatedBy: { type: 'string' },
    timestamp: { type: 'string' },
    results: {
      type: 'object',
      required: ['tool', 'summary', 'tests'],
      properties: {
        tool: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string' },
            version: { type: 'string' },
          },
          additionalProperties: true,
        },
        summary: {
          type: 'object',
          required: ['tests', 'passed', 'failed', 'pending', 'skipped', 'other', 'start', 'stop'],
          properties: {
            tests: { type: 'integer', minimum: 0 },
            passed: { type: 'integer', minimum: 0 },
            failed: { type: 'integer', minimum: 0 },
            pending: { type: 'integer', minimum: 0 },
            skipped: { type: 'integer', minimum: 0 },
            other: { type: 'integer', minimum: 0 },
            start: { type: 'integer', minimum: 0 },
            stop: { type: 'integer', minimum: 0 },
          },
          additionalProperties: true,
        },
        tests: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'status', 'duration'],
            properties: {
              name: { type: 'string' },
              status: { enum: ['passed', 'failed', 'skipped', 'pending', 'other'] },
              duration: { type: 'number', minimum: 0 },
              suite: { type: 'array', items: { type: 'string' } },
              message: { type: 'string' },
              extra: { type: 'object' },
            },
            additionalProperties: true,
          },
        },
        extra: { type: 'object' },
      },
      additionalProperties: true,
    },
  },
  additionalProperties: true,
} as const;

let compiled: ReturnType<Ajv['compile']> | undefined;

/** Erreurs de validation d'un document CTRF contre le schéma ; liste vide pour un rapport valide. */
export function validateCtrf(document: unknown): string[] {
  compiled ??= new Ajv({ allErrors: true, strict: false }).compile(ctrfSchema);
  return compiled(document) ? [] : (compiled.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
}
