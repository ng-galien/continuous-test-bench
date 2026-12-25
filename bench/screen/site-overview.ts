// Vue d'ensemble d'un site public externe : constats du dernier rapport, parcours et couverture fonctionnelle, à la place de celle du code.
import { state } from './state.ts';
import { esc, nf, outcomeTag, plural, tag, time } from './format.ts';
import { href } from './links.ts';
import { projectLabel } from './scope.ts';

type Severity = 'bloquant' | 'majeur' | 'mineur';
type SiteSummary = {
  at: string;
  findings: Record<Severity, number>;
  tolerated: number;
  coverage: { label: string; covered: number; total: number; share: number }[];
  states: number;
  top: { family: string; severity: Severity; title: string }[];
};
type JourneyRow = { name: string; title?: string; running?: boolean; lastRun?: { outcome: string; at: string } | null };

const tones: Record<Severity, string> = { bloquant: 'red', majeur: 'gap', mineur: '' };

/** Vrai pour un site externe, qu'un rapport existe ou non. */
export const isSiteProject = (project: string): boolean => project in (state.snap?.sites ?? {});
const summaryOf = (project: string): SiteSummary | null => state.snap?.sites?.[project] ?? null;

const block = (title: string, aside: string, rows: readonly string[], none: string): string =>
  `<section class="sy-block"><div class="sy-bhead"><h2>${esc(title)}</h2>${aside}</div><div class="sy-list">${rows.join('') || `<div class="st-row faint">${esc(none)}</div>`}</div></section>`;

export function siteOverview(journeys: readonly JourneyRow[], project: string): string {
  const summary = summaryOf(project);
  const at = summary ? `<span class="num faint">${time(summary.at)}</span>` : '';
  const counts = (Object.keys(tones) as Severity[]).map((severity) => tag(plural(summary?.findings[severity] ?? 0, severity, `${severity}s`), summary?.findings[severity] ? tones[severity] : ''));
  const findings = (summary?.top ?? []).map(({ family, severity, title }) => `<div class="st-row">${tag(severity, tones[severity])}<span class="faint">${esc(family)}</span><span class="st-text" data-tip="${esc(title)}">${esc(title)}</span></div>`);
  const coverage = (summary?.coverage ?? []).map(({ label, covered, total, share }) => `<div class="st-row"><span class="num st-score">${nf.format(share)} %</span><span class="st-text">${esc(label)}</span><span class="num faint">${covered} / ${total}</span></div>`);
  const rows = [...journeys].sort((a, b) => a.name.localeCompare(b.name)).map((journey) => {
    const outcome = journey.lastRun ? outcomeTag(journey.lastRun.outcome) : journey.running ? tag('en cours', 'blue') : '<span class="faint">jamais rejoué</span>';
    return `<a class="st-row" href="${esc(href('parcours', journey.name, project))}"><span class="st-text">${esc(journey.title || journey.name)}</span>${outcome}<span class="num faint">${journey.lastRun ? time(journey.lastRun.at) : ''}</span></a>`;
  });
  return `<div class="view-head"><h1>${esc(projectLabel(project))}</h1>${tag('site externe', '')}</div>
    <div class="st">
      ${block('Constats', `<span class="st-counts">${counts.join('')}</span>`, findings, 'aucun rapport')}
      ${block('Parcours', `<a class="sy-more-link" href="${esc(href('parcours'))}">${plural(journeys.length, 'parcours', 'parcours')}</a>`, rows, 'aucun parcours')}
      ${block('Couverture fonctionnelle', at, summary ? [...coverage, `<div class="st-row"><span class="num st-score">${summary.states}</span><span class="st-text">États atteints</span></div>`] : [], 'aucun relevé')}
    </div>`;
}
