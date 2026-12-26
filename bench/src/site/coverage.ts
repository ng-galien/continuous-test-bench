import type { Action } from '../driver.ts';
import type { SiteSettings } from '../settings/site.ts';
import { parseTargets } from '../targets.ts';
import type { SiteAudit } from './audit-model.ts';
import type { SiteJourney } from './runs.ts';
import { statesOf, steady } from './states-reached.ts';

/** Couverture fonctionnelle d'un site, à la place de celle du code : ce que les parcours ont visité, suivi, actionné et atteint. */

export type Covered = { label: string; detail?: string; by: string[] };
export type Measure = { covered: Covered[]; missing: Covered[]; leftOut: Covered[] };
export type FunctionalCoverage = { pages: Measure; links: Measure; controls: Measure; states: string[] };

export const share = ({ covered, missing }: Measure): number => (covered.length + missing.length ? Math.floor((covered.length / (covered.length + missing.length)) * 100) : 100);

type Families = NonNullable<SiteSettings['controls']>;
type Known = { label: string; page: string; leftOut?: string; by: Set<string> };

const pageOf = (url: string, origin: string): string => new URL(url || '/', origin).pathname;

/** Commande qu'un geste actionne : rôle et nom, ou libellé d'un champ ; un survol n'actionne rien. */
function targetOf(action: Action): { role: string | null; name: string } | null {
  if ('hover' in action) return null;
  const [gesture] = Object.values(action);
  if (typeof gesture !== 'object' || gesture === null) return null;
  if ('name' in gesture && 'role' in gesture) return { role: String(gesture.role), name: String(gesture.name) };
  return 'label' in gesture ? { role: null, name: String(gesture.label) } : null;
}

class Controls {
  private readonly known = new Map<string, Known>();
  private readonly families: Families;

  constructor(families: Families) {
    this.families = families;
  }

  private familyOf(role: string | null, name: string) {
    return this.families.find((family) => (role === null || !family.role || family.role === role) && new RegExp(family.pattern).test(name));
  }

  see(page: string, role: string, name: string): Known {
    const family = this.familyOf(role, name);
    const key = family ? `${page}|${family.name}` : `${page}|${role}|${steady(name)}`;
    const kept = this.known.get(key) ?? { page, label: family ? family.name : `${role} « ${steady(name)} »`, ...(family?.leftOut ? { leftOut: family.leftOut } : {}), by: new Set<string>() };
    this.known.set(key, kept);
    return kept;
  }

  /** Commande qu'un geste actionne ; un champ désigné par son libellé rejoint le champ vu sous ce nom. */
  exercise(page: string, target: { role: string | null; name: string }, journey: string): void {
    const role = target.role ?? ['textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton'].find((field) => this.known.has(`${page}|${field}|${steady(target.name)}`)) ?? 'textbox';
    this.see(page, role, target.name).by.add(journey);
  }

  measure(): Measure {
    const line = ({ label, page, leftOut, by }: Known): Covered => ({ label, detail: leftOut ? `${page} · ${leftOut}` : page, by: [...by] });
    const all = [...this.known.values()];
    return {
      covered: all.filter((control) => control.by.size).map(line),
      missing: all.filter((control) => !control.by.size && !control.leftOut).map(line),
      leftOut: all.filter((control) => !control.by.size && control.leftOut).map(line),
    };
  }
}

export function functionalCoverage(audit: SiteAudit, journeys: readonly SiteJourney[], settings: SiteSettings): FunctionalCoverage {
  const { origin } = audit;
  const controls = new Controls(settings.controls ?? []);
  const states = new Set<string>();
  const visited = new Map<string, Set<string>>();
  const visit = (page: string, by: string) => visited.set(page, (visited.get(page) ?? new Set()).add(by));

  for (const page of audit.pages) for (const { role, name } of page.controls) controls.see(pageOf(page.finalUrl, origin), role, name);
  for (const journey of journeys) {
    for (const step of journey.steps) {
      const page = pageOf(step.measures.url, origin);
      visit(page, journey.name);
      for (const { role, name } of parseTargets(step.measures.aria)) controls.see(page, role, name);
      for (const state of statesOf(page, step.measures.aria)) states.add(state);
    }
  }
  for (const journey of journeys) {
    journey.steps.forEach((step, i) => {
      const before = journey.steps[i - 1];
      const target = targetOf(step.action);
      if (step.outcome === 'done' && before && target) controls.exercise(pageOf(before.measures.url, origin), target, journey.name);
    });
  }

  const planned = [...new Set([...(audit.sitemap?.pages ?? []), ...audit.pages.map((page) => page.path)].map((path) => pageOf(path, origin)))];
  const pages = planned.map((page) => ({ label: page, by: [...(visited.get(page) ?? [])] }));
  const links = audit.links.map((link) => ({ label: link.url, detail: link.note, by: link.verdict === 'unchecked' ? [] : [`vérifié, ${link.note}`] }));
  return {
    pages: { covered: pages.filter((page) => page.by.length), missing: pages.filter((page) => !page.by.length), leftOut: audit.skipped.map(({ path, reason }) => ({ label: path, detail: reason, by: [] })) },
    links: { covered: links.filter((link) => link.by.length), missing: [], leftOut: links.filter((link) => !link.by.length) },
    controls: controls.measure(),
    states: [...states].sort(),
  };
}
