import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { Tab } from '../browser.ts';
import type { Accessibility } from './audit-model.ts';

/** Accessibilité d'une page par axe-core : toutes les règles WCAG A, AA et AAA et les bonnes pratiques. */

const require = createRequire(import.meta.url);
const read = (file: string): string => fs.readFileSync(require.resolve(file), 'utf8');
const engine = (() => {
  let kept: { source: string; locale: string } | undefined;
  return () => (kept ??= { source: read('axe-core/axe.min.js'), locale: read('axe-core/locales/fr.json') });
})();

type AxeNode = { target: unknown[]; html: string; failureSummary?: string };
type AxeIssue = { id: string; impact: string | null; help: string; helpUrl: string; tags: string[]; nodes: AxeNode[] };
type AxeWindow = Window & {
  axe: {
    version: string;
    configure(options: object): void;
    getRules(): { ruleId: string }[];
    run(context: Document, options: object): Promise<{ passes: unknown[]; violations: AxeIssue[]; incomplete: AxeIssue[] }>;
  };
};

async function runAxe(locale: string): Promise<Accessibility> {
  const { axe } = window as unknown as AxeWindow;
  axe.configure({ locale: JSON.parse(locale) });
  const rules = Object.fromEntries(axe.getRules().map(({ ruleId }) => [ruleId, { enabled: true }]));
  const result = await axe.run(document, { rules, resultTypes: ['violations', 'incomplete'] });
  const issues = (list: AxeIssue[]) =>
    list.map(({ id, impact, help, helpUrl, tags, nodes }) => ({
      id,
      impact: impact ?? 'minor',
      help,
      helpUrl,
      tags,
      nodes: nodes.map((node) => ({ target: node.target.map(String).join(' '), html: node.html.slice(0, 240), failure: (node.failureSummary ?? '').slice(0, 600) })),
    }));
  return { engine: `axe-core ${axe.version}`, passes: result.passes.length, violations: issues(result.violations), undecided: issues(result.incomplete) };
}

export async function readAccessibility(page: Tab['page']): Promise<Accessibility> {
  const { source, locale } = engine();
  await page.evaluate(source);
  return page.evaluate(runAxe, locale);
}
