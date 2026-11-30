import { exercisedLines } from './lcov.ts';
import type { CoverageFile, ReportCoverage, ReportIdentity } from './model.ts';
import { xml } from './xml.ts';

const rate = (n: number, total: number) => (total ? n / total : 0).toFixed(4);

function fileClass(f: CoverageFile): string {
  const hit = exercisedLines(f);
  const lines = [...f.classes.byStep, ...f.classes.startupOnly, ...f.classes.notAttested].sort((a, b) => a - b);
  const methods = f.functions.map((fn) => {
    const own = lines.filter((l) => l >= fn.start && l <= fn.end);
    return [
      `          <method name="${xml(fn.name)}" signature="" line-rate="${rate(fn.exercised, fn.lines)}" branch-rate="0" complexity="0">`,
      '            <lines>',
      ...own.map((l) => `              <line number="${l}" hits="${hit.has(l) ? 1 : 0}" branch="false"/>`),
      '            </lines>',
      '          </method>',
    ].join('\n');
  });
  const name = f.file.slice(f.file.lastIndexOf('/') + 1);
  return [
    `        <class name="${xml(name)}" filename="${xml(f.file)}" line-rate="${rate(f.exercised, f.lines)}" branch-rate="0" complexity="0">`,
    '          <methods>',
    ...methods,
    '          </methods>',
    '          <lines>',
    ...lines.map((l) => `            <line number="${l}" hits="${hit.has(l) ? 1 : 0}" branch="false"/>`),
    '          </lines>',
    '        </class>',
  ].join('\n');
}

/** Cobertura XML : un paquet par projet et côté, une classe par script, une méthode par fonction. */
export function toCobertura(report: { coverage: ReportCoverage; identity: Pick<ReportIdentity, 'bench' | 'generatedAt'> }): string {
  const packages = new Map<string, CoverageFile[]>();
  for (const f of report.coverage.files) {
    const key = `${f.project}/${f.side}`;
    packages.set(key, [...(packages.get(key) ?? []), f]);
  }
  const t = report.coverage.totals;
  const sources = [...new Set(report.coverage.files.map((f) => f.project))];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE coverage SYSTEM "http://cobertura.sourceforge.net/xml/coverage-04.dtd">',
    `<coverage line-rate="${rate(t.exercised, t.lines)}" branch-rate="0" lines-covered="${t.exercised}" lines-valid="${t.lines}" branches-covered="0" branches-valid="0" complexity="0" version="${xml(report.identity.bench.version)}" timestamp="${Date.parse(report.identity.generatedAt) || 0}">`,
    '  <sources>',
    ...sources.map((s) => `    <source>${xml(s)}</source>`),
    '  </sources>',
    '  <packages>',
    ...[...packages].map(([name, files]) => {
      const lines = files.reduce((n, f) => n + f.lines, 0);
      const exercised = files.reduce((n, f) => n + f.exercised, 0);
      return [
        `    <package name="${xml(name)}" line-rate="${rate(exercised, lines)}" branch-rate="0" complexity="0">`,
        '      <classes>',
        ...files.map(fileClass),
        '      </classes>',
        '    </package>',
      ].join('\n');
    }),
    '  </packages>',
    '</coverage>',
    '',
  ].join('\n');
}
