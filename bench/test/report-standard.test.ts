import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ajv } from 'ajv';
import {
  coverageSummarySchema,
  ctrfSpecVersion,
  deviationSummary,
  render,
  renderCoverage,
  toCoverageSummary,
  toCtrf,
  validateCtrf,
  type Report,
} from '../src/report/index.ts';

const url = 'https://banc.example';

function sampleReport(): Report {
  const group = {
    ids: [11, 12],
    steps: [2, 3],
    firstAction: 'clic « Ajouter »',
    measure: 'aria',
    class: 'strict' as const,
    kind: 'changed',
    reference: 'button "Ajouter"',
    observed: 'button "Ajouter & <fermer>"',
    changedFunctions: [{ file: 'notes/public/app.js', function: 'add', lines: [4] }],
    summary: '',
    link: `${url}/#/notes/boucle/rejeu-7?ecart=11`,
  };
  group.summary = deviationSummary(group);
  return {
    format: 'ctb-report/1',
    subject: { kind: 'product', product: 'carnets', label: 'Carnets' },
    identity: {
      bench: { name: 'continuous-test-bench', version: '0.1.0' },
      generatedAt: '2026-12-03T00:00:00.000Z',
      rules: [{ project: 'notes', algorithm: 'sha256-16', value: 'abcd' }],
      projects: [
        {
          project: 'notes',
          fingerprints: [
            { name: 'sources', algorithm: 'sha256', value: 'ff' },
            { name: 'state', algorithm: 'git-tree-sha1', value: '0123456789abcdef0123456789abcdef01234567' },
          ],
          repository: { present: true, remote: 'https://example.invalid/notes.git', branch: 'main', commit: 'deadbeef', clean: true },
        },
      ],
    },
    summary: { journeys: 3, clean: 1, deviations: 1, failed: 0, interrupted: 0, error: 0, notReplayed: 1 },
    journeys: [
      {
        project: 'notes',
        name: 'creation-note',
        title: 'Créer une note',
        unit: { name: 'saisie', label: 'Saisie', ci: true },
        outcome: 'deviations',
        run: { id: 7, trigger: 'change', by: null, change: 3, reference: 2, startedAt: '2026-12-03T00:00:00.000Z', finishedAt: '2026-12-03T00:00:02.000Z', error: null },
        reference: 2,
        capture: 40,
        durationMs: 1500,
        steps: [{ ordinal: 1, action: 'ouvrir /', outcome: 'done', durationMs: 1500, error: null, volatileIgnored: [] }],
        deviations: [group],
        display: { defects: 1, steps: [1] },
        link: `${url}/#/notes/parcours/creation-note`,
        nature: 'other',
        intent: null,
        walkthrough: [],
      },
      {
        project: 'notes',
        name: 'liste',
        title: 'Liste',
        unit: { name: 'saisie', label: 'Saisie', ci: true },
        outcome: 'clean',
        run: { id: 8, trigger: 'change', by: null, change: 3, reference: 3, startedAt: '2026-12-03T00:00:00.000Z', finishedAt: '2026-12-03T00:00:01.000Z', error: null },
        reference: 3,
        capture: 41,
        durationMs: 500,
        steps: [],
        deviations: [],
        link: `${url}/#/notes/parcours/liste`,
        nature: 'other',
        intent: null,
        walkthrough: [],
      },
      {
        project: 'notes',
        name: 'export',
        title: 'Export',
        unit: { name: 'export', label: 'Export', ci: false },
        outcome: 'notReplayed',
        run: null,
        reference: 4,
        capture: 42,
        durationMs: 0,
        steps: [],
        deviations: [],
        link: `${url}/#/notes/parcours/export`,
        nature: 'other',
        intent: null,
        walkthrough: [],
      },
    ],
    causes: [],
    coverage: {
      captures: [40, 41, 42],
      totals: { lines: 6, byStep: 2, startupOnly: 1, notAttested: 3, exercised: 3, exercisedShare: 50, byStepShare: 33.3 },
      files: [
        {
          project: 'notes',
          file: 'notes/server.js',
          side: 'server',
          version: 'v1',
          lines: 4,
          byStep: 1,
          startupOnly: 1,
          notAttested: 2,
          exercised: 2,
          classes: { byStep: [3], startupOnly: [1], notAttested: [6, 7] },
          functions: [
            { name: 'a', start: 2, end: 4, lines: 1, exercised: 1, journeys: ['liste'] },
            { name: 'b', start: 5, end: 8, lines: 2, exercised: 0, journeys: [] },
          ],
          link: `${url}/#/notes/couverture/server.js`,
        },
        {
          project: 'notes',
          file: 'notes/public/app.js',
          side: 'browser',
          version: 'v2',
          lines: 2,
          byStep: 1,
          startupOnly: 0,
          notAttested: 1,
          exercised: 1,
          classes: { byStep: [2], startupOnly: [], notAttested: [5] },
          functions: [{ name: 'add', start: 1, end: 6, lines: 2, exercised: 1, journeys: ['creation-note'] }],
          link: `${url}/#/notes/couverture/public/app.js`,
        },
      ],
      otherFiles: [],
      note: 'note',
    },
    links: { screen: `${url}/#/tous/synthese`, publicUrl: url },
  };
}

test('toCtrf produit un document CTRF conforme avec résumé, parcours et métadonnées CTB', () => {
  const report = sampleReport();
  const ctrf = toCtrf(report);
  assert.deepEqual(validateCtrf(ctrf), []);
  assert.equal(ctrf.reportFormat, 'CTRF');
  assert.equal(ctrf.specVersion, ctrfSpecVersion);
  assert.equal(ctrf.results.tool.name, 'continuous-test-bench');
  assert.deepEqual(ctrf.results.summary, {
    tests: 3,
    passed: 1,
    failed: 1,
    pending: 0,
    skipped: 1,
    other: 0,
    start: Date.parse('2026-12-03T00:00:00.000Z'),
    stop: Date.parse('2026-12-03T00:00:02.000Z'),
  });
  assert.equal(ctrf.results.tests.length, 3);
  assert.equal(ctrf.results.tests[0]!.status, 'failed');
  assert.match(ctrf.results.tests[0]!.message ?? '', /défaut d'affichage/);
  assert.equal(ctrf.results.tests[1]!.status, 'passed');
  assert.equal(ctrf.results.tests[2]!.status, 'skipped');
  assert.equal(ctrf.results.extra.coverage.lines.pct, 50);
  assert.equal(ctrf.results.extra.identity.projects[0]!.fingerprints[1]!.algorithm, 'git-tree-sha1');

  const rendered = render(report, 'ctrf');
  assert.equal(rendered.contentType, 'application/json; charset=utf-8');
  assert.equal(rendered.extension, 'json');
  assert.deepEqual(validateCtrf(JSON.parse(rendered.body)), []);
});

test('toCoverageSummary produit un résumé Istanbul compatible avec les trois classes CTB', () => {
  const report = sampleReport();
  const summary = toCoverageSummary(report.coverage);
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(coverageSummarySchema);
  assert.equal(validate(summary), true, JSON.stringify(validate.errors));

  assert.deepEqual(summary.total.lines, { total: 6, covered: 3, skipped: 0, pct: 50 });
  assert.deepEqual(summary.total.functions, { total: 3, covered: 2, skipped: 0, pct: 66.7 });
  assert.deepEqual(summary.total.ctb, { byStep: 2, startupOnly: 1, notAttested: 3, byStepPct: 33.3 });
  assert.equal(summary['notes/server.js']!.lines.covered, 2);
  assert.equal(summary['notes/server.js']!.ctb.startupOnly, 1);
  assert.equal(summary['notes/public/app.js']!.ctb.side, 'browser');

  const viaReport = render(report, 'coverage-summary');
  assert.equal(viaReport.contentType, 'application/json; charset=utf-8');
  assert.equal(JSON.parse(viaReport.body).total.lines.pct, 50);

  const viaCov = renderCoverage({ coverage: report.coverage }, 'product', 'coverage-summary');
  assert.equal(viaCov.contentType, 'application/json; charset=utf-8');
  assert.equal(JSON.parse(viaCov.body).total.functions.covered, 2);
});
