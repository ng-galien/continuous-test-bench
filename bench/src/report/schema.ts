import { Ajv } from 'ajv';
import { reportFormat, type Report } from './model.ts';

const str = { type: 'string' } as const;
const int = { type: 'integer' } as const;
const num = { type: 'number' } as const;
const ints = { type: 'array', items: int } as const;
const strs = { type: 'array', items: str } as const;
const nullable = (s: object) => ({ anyOf: [s, { type: 'null' }] });
const obj = (properties: Record<string, unknown>, required = Object.keys(properties), extra = false) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: extra,
});

const counts = { lines: int, byStep: int, startupOnly: int, notAttested: int, exercised: int };
const side = { enum: ['server', 'browser'] };
const outcome = { enum: ['clean', 'deviations', 'failed', 'interrupted', 'error', 'notReplayed'] };

const deviationGroup = obj(
  {
    ids: ints,
    steps: ints,
    firstAction: str,
    measure: str,
    class: { enum: ['strict', 'budget', 'invariant'] },
    kind: str,
    reference: {},
    observed: {},
    volatile: strs,
    traceIds: { type: 'array' },
    changedFunctions: { type: 'array', items: obj({ file: str, function: str }, ['file', 'function'], true) },
    summary: str,
    link: str,
  },
  ['ids', 'steps', 'firstAction', 'measure', 'class', 'kind', 'reference', 'observed', 'changedFunctions', 'summary', 'link'],
);

const journey = obj(
  {
    project: str,
    name: str,
    title: str,
    unit: nullable(obj({ name: str, label: str, ci: { type: 'boolean' } })),
    outcome,
    run: nullable(
      obj({
        id: int,
        trigger: str,
        by: nullable(str),
        change: nullable(int),
        reference: int,
        startedAt: str,
        finishedAt: nullable(str),
        error: nullable(str),
      }),
    ),
    reference: nullable(int),
    capture: nullable(int),
    durationMs: num,
    steps: {
      type: 'array',
      items: obj({
        ordinal: int,
        action: str,
        outcome: { enum: ['done', 'failed'] },
        durationMs: num,
        error: nullable(str),
        volatileIgnored: { type: 'array', items: obj({ measure: str, rules: strs, reference: {}, observed: {} }) },
        displayDefects: int,
      }, ['ordinal', 'action', 'outcome', 'durationMs', 'error', 'volatileIgnored']),
    },
    deviations: { type: 'array', items: deviationGroup },
    fromCause: obj({ files: strs, deviationCount: int, steps: ints, byMeasure: { type: 'object' }, first: { type: 'object' }, ids: ints }),
    display: obj({ defects: int, steps: ints }),
    link: str,
    nature: { enum: ['nominal', 'other'] },
    intent: nullable(str),
    walkthrough: {
      type: 'array',
      items: obj({ ordinal: int, label: nullable(str), action: str, screen: nullable(obj({ capture: int, width: int, height: int, link: str })) }),
    },
  },
  ['project', 'name', 'title', 'unit', 'outcome', 'run', 'reference', 'capture', 'durationMs', 'steps', 'deviations', 'link', 'nature', 'intent', 'walkthrough'],
);

const coverageFile = obj({
  ...counts,
  project: str,
  file: str,
  side,
  version: str,
  classes: obj({ byStep: ints, startupOnly: ints, notAttested: ints }),
  functions: { type: 'array', items: obj({ name: str, start: int, end: int, lines: int, exercised: int, journeys: strs }) },
  link: str,
});

/** Schéma JSON du rapport ctb-report/1. */
export const reportSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://continuous-test-bench/schemas/ctb-report-1.json',
  title: 'ctb-report/1',
  ...obj(
    {
      format: { const: reportFormat },
      subject: {
        oneOf: [
          obj({ kind: { const: 'run' }, run: int, project: str, journey: str }),
          obj({ kind: { const: 'change' }, change: int, project: str }),
          obj({ kind: { const: 'product' }, product: str, label: str }),
          obj({ kind: { const: 'baseline' }, baseline: int, product: str }),
        ],
      },
      identity: obj({
        bench: obj({ name: str, version: str }),
        generatedAt: str,
        rules: { type: 'array', items: obj({ project: str, algorithm: str, value: str }) },
        projects: {
          type: 'array',
          items: obj(
            {
              project: str,
              fingerprints: { type: 'array', items: obj({ name: str, algorithm: str, value: str }) },
              repository: obj({ present: { type: 'boolean' }, remote: { type: ['string', 'null'] }, branch: { type: ['string', 'null'] }, commit: { type: ['string', 'null'] }, clean: { type: ['boolean', 'null'] } }),
            },
            ['project', 'fingerprints'],
          ),
        },
      }),
      summary: obj({ journeys: int, clean: int, deviations: int, failed: int, interrupted: int, error: int, notReplayed: int }),
      change: obj({
        id: int,
        project: str,
        detectedAt: str,
        files: { type: 'array', items: obj({ path: str, functions: {}, lines: {} }) },
        response: nullable(obj({ readyAt: str, delayMs: int, replayed: strs, notReplayed: strs, uncovered: { type: 'array' } })),
      }),
      baseline: obj({
        id: int,
        product: str,
        requestedBy: nullable(str),
        startedAt: str,
        finishedAt: nullable(str),
        outcome: nullable({ enum: ['accepted', 'refused', 'error'] }),
        reason: nullable(str),
        versions: { type: 'array' },
      }),
      journeys: { type: 'array', items: journey },
      causes: { type: 'array', items: obj({ file: str, fact: str, lines: ints, pageErrors: strs, journeys: strs }, ['file', 'fact', 'lines', 'journeys']) },
      judgments: {
        type: 'array',
        items: obj({
          id: int, project: str, criterion: str, severity: nullable(str), priority: nullable(int), status: nullable(str), observation: str, evidence: nullable(str), ownerWords: nullable(str),
          author: str, role: str, journey: nullable(str), run: nullable(int), step: nullable(int), measuredBy: nullable(str), link: str,
        }),
      },
      coverage: obj({
        captures: ints,
        totals: obj({ ...counts, exercisedShare: num, byStepShare: num }),
        files: { type: 'array', items: coverageFile },
        otherFiles: { type: 'array', items: obj({ project: str, file: str, side, link: str }) },
        note: str,
      }),
      links: obj({ screen: str, publicUrl: str }),
    },
    ['format', 'subject', 'identity', 'summary', 'journeys', 'causes', 'coverage', 'links'],
  ),
};

let compiled: ReturnType<Ajv['compile']> | undefined;

/** Erreurs de validation d'un rapport contre le schéma ; liste vide pour un rapport valide. */
export function validateReport(report: unknown): string[] {
  compiled ??= new Ajv({ allErrors: true, strict: false }).compile(reportSchema);
  return compiled(report) ? [] : (compiled.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
}

export const isReport = (report: unknown): report is Report => validateReport(report).length === 0;
