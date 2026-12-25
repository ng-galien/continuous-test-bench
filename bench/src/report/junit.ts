import type { Report, ReportJourney, ReportJudgment } from './model.ts';
import { xml } from './xml.ts';

const seconds = (ms: number) => (ms / 1000).toFixed(3);

function testcase(j: ReportJourney, judgments: ReportJudgment[]): string {
  const head = `    <testcase classname="${xml(j.project)}" name="${xml(j.name)}" time="${seconds(j.durationMs)}">`;
  const body: string[] = [];
  if (j.outcome === 'failed' || j.outcome === 'error' || j.outcome === 'interrupted') {
    const failed = j.steps.find((s) => s.outcome === 'failed');
    const message = j.run?.error ?? failed?.error ?? (j.outcome === 'interrupted' ? 'Exécution interrompue' : 'Exécution impossible');
    body.push(`      <error type="${xml(j.outcome)}" message="${xml(message)}">${xml(failed ? `pas ${failed.ordinal} · ${failed.action}` : '')}</error>`);
  }
  for (const g of j.deviations) {
    body.push(`      <failure type="${xml(g.class)}" message="${xml(g.summary)}">${xml(`${g.firstAction}\n${g.link}`)}</failure>`);
  }
  if (j.display) {
    const n = j.display.defects;
    body.push(`      <failure type="display" message="${xml(`${n} défaut${n > 1 ? 's' : ''} d'affichage · pas ${j.display.steps.join(', ')}`)}">${xml(j.link)}</failure>`);
  }
  if (j.fromCause) {
    body.push(`      <failure type="cause" message="${xml(`${j.fromCause.deviationCount} écarts d'une cause commune · ${j.fromCause.files.join(', ')}`)}"/>`);
  }
  if (j.outcome === 'notReplayed') body.push('      <skipped message="non rejoué"/>');
  const judged = judgments.filter((g) => g.project === j.project && g.journey === j.name).map((g) => `Jugement ${g.id} · ${g.severity ?? ''} · ${g.status ?? ''} · ${g.observation}`);
  body.push(`      <system-out>${xml([j.link, ...judged].join('\n'))}</system-out>`);
  return [head, ...body, '    </testcase>'].join('\n');
}

/** JUnit XML : une suite par unité du produit (ou par projet sans unité), un cas par parcours, un échec par groupe d'écarts et pour les défauts d'affichage ; les jugements ouverts d'un parcours sont dans sa sortie. */
export function toJUnit(report: Report): string {
  const suites = new Map<string, { name: string; journeys: ReportJourney[] }>();
  for (const j of report.journeys) {
    const key = j.unit ? `unit:${j.unit.name}` : `project:${j.project}`;
    const s = suites.get(key) ?? { name: j.unit ? j.unit.name : j.project, journeys: [] };
    s.journeys.push(j);
    suites.set(key, s);
  }
  const failures = (js: ReportJourney[]) => js.filter((j) => j.deviations.length || j.fromCause || j.display).length;
  const errors = (js: ReportJourney[]) => js.filter((j) => ['failed', 'error', 'interrupted'].includes(j.outcome)).length;
  const skipped = (js: ReportJourney[]) => js.filter((j) => j.outcome === 'notReplayed').length;
  const time = (js: ReportJourney[]) => seconds(js.reduce((n, j) => n + j.durationMs, 0));
  const all = report.journeys;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${xml(report.links.screen)}" tests="${all.length}" failures="${failures(all)}" errors="${errors(all)}" skipped="${skipped(all)}" time="${time(all)}" timestamp="${xml(report.identity.generatedAt)}">`,
    ...[...suites.values()].map((s) =>
      [
        `  <testsuite name="${xml(s.name)}" tests="${s.journeys.length}" failures="${failures(s.journeys)}" errors="${errors(s.journeys)}" skipped="${skipped(s.journeys)}" time="${time(s.journeys)}">`,
        ...s.journeys.map((j) => testcase(j, report.judgments ?? [])),
        '  </testsuite>',
      ].join('\n'),
    ),
    '</testsuites>',
    '',
  ].join('\n');
}
