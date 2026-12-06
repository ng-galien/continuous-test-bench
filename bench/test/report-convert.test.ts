import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviationSummary, reportSchema, toCobertura, toJUnit, toLcov, validateReport, type Report } from '../src/report/index.ts';

const url = 'https://banc.example';

function report(): Report {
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
      generatedAt: '2026-11-30T08:00:00.000Z',
      rules: [{ project: 'notes', algorithm: 'sha256-16', value: 'abcd' }],
      projects: [{ project: 'notes', fingerprints: [{ name: 'sources', algorithm: 'sha256', value: 'ff' }] }],
    },
    summary: { journeys: 3, clean: 1, deviations: 1, failed: 0, interrupted: 0, error: 0, notReplayed: 1 },
    journeys: [
      {
        project: 'notes',
        name: 'creation-note',
        title: 'Créer une note',
        unit: { name: 'saisie', label: 'Saisie', ci: true },
        outcome: 'deviations',
        run: { id: 7, trigger: 'change', by: null, change: 3, reference: 2, startedAt: '2026-11-30T07:00:00Z', finishedAt: '2026-11-30T07:00:02Z', error: null },
        reference: 2,
        capture: 40,
        durationMs: 1500,
        steps: [{ ordinal: 1, action: 'ouvrir /', outcome: 'done', durationMs: 1500, error: null, volatileIgnored: [{ measure: 'text', rules: ['date'], reference: 'a', observed: 'b' }] }],
        deviations: [group],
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
        run: { id: 8, trigger: 'change', by: null, change: 3, reference: 3, startedAt: '2026-11-30T07:00:00Z', finishedAt: '2026-11-30T07:00:01Z', error: null },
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
          classes: { byStep: [4], startupOnly: [], notAttested: [1] },
          functions: [{ name: 'add', start: 3, end: 5, lines: 1, exercised: 1, journeys: ['creation-note'] }],
          link: `${url}/#/notes/couverture/public/app.js`,
        },
      ],
      otherFiles: [{ project: 'notes', file: 'notes/public/app.css', side: 'browser', link: `${url}/#/notes/couverture/public/app.css` }],
      note: 'trois classes',
    },
    links: { screen: `${url}/#/tous/synthese`, publicUrl: url },
  };
}

test('un rapport construit à la main est valide contre le schéma publié ; un format inconnu est refusé', () => {
  assert.deepEqual(validateReport(report()), []);
  assert.notDeepEqual(validateReport({ ...report(), format: 'ctb-report/2' }), []);
  assert.equal((reportSchema.properties as any).subject.oneOf[3].properties.kind.const, 'baseline');
});

test('JUnit : une suite par unité, un cas par parcours, un échec par groupe d écarts avec son résumé, XML échappé', () => {
  const out = toJUnit(report());
  assert.equal((out.match(/<testsuite /g) || []).length, 2);
  assert.equal((out.match(/<testcase /g) || []).length, 3);
  assert.match(out, /<testsuites [^>]*tests="3" failures="1" errors="0" skipped="1"/);
  assert.match(out, /<testsuite name="saisie" tests="2" failures="1"/);
  const failure = /<failure type="strict" message="([^"]*)"/.exec(out)!;
  assert.equal(failure[1], '2 écarts · pas 2, 3 · aria · strict · changed : button &quot;Ajouter&quot; → button &quot;Ajouter &amp; &lt;fermer&gt;&quot;');
  assert.match(out, /<testcase classname="notes" name="export" time="0.000">\n      <skipped message="non rejoué"\/>/);
  assert.doesNotMatch(out, /<fermer>/);
});

test('LCOV : fonctions et lignes de chaque script, LH/LF égal à la part exercée du rapport', () => {
  const out = toLcov(report());
  const records = out.split('end_of_record\n').filter(Boolean);
  assert.equal(records.length, 2);
  const server = records[0];
  assert.match(server, /^TN:product\nSF:notes\/server.js\nFN:2,a\nFN:5,b\nFNDA:1,a\nFNDA:0,b\nFNF:2\nFNH:1\n/);
  assert.match(server, /DA:1,1\nDA:3,1\nDA:6,0\nDA:7,0\nLF:4\nLH:2\n$/);
  for (const [i, f] of report().coverage.files.entries()) {
    const lf = Number(/LF:(\d+)/.exec(records[i])![1]);
    const lh = Number(/LH:(\d+)/.exec(records[i])![1]);
    assert.deepEqual([lf, lh], [f.lines, f.exercised]);
  }
});

test('Cobertura : taux de lignes par fichier, par paquet et global égaux au rapport', () => {
  const out = toCobertura(report());
  assert.match(out, /<coverage line-rate="0.5000" [^>]*lines-covered="3" lines-valid="6"/);
  assert.match(out, /<package name="notes\/server" line-rate="0.5000"/);
  assert.match(out, /<package name="notes\/browser" line-rate="0.5000"/);
  assert.match(out, /<class name="server.js" filename="notes\/server.js" line-rate="0.5000"/);
  assert.match(out, /<method name="b" signature="" line-rate="0.0000"/);
  assert.equal((out.match(/<line number="7" hits="0" branch="false"\/>/g) || []).length, 2);
});
