import type { DisplayConfig } from '../display/config.ts';
import type { Rules } from '../config.ts';
import type { SiteAudit } from './audit-model.ts';
import { functionalCoverage, share, type FunctionalCoverage } from './coverage.ts';
import { severities, siteFindings, verdictText, type SiteFinding, type SiteSeverity } from './findings.ts';
import { limitText, type CheckResult } from './checks/model.ts';
import type { SiteContract } from './guard.ts';
import type { Layers } from './layers.ts';
import type { SiteJourney } from './runs.ts';

/** Rapport d'un site externe : le relevé, les parcours, ce qu'ils couvrent, tous les constats, les tolérances et ce qui n'est pas couvert. */

export type Tolerance = { name: string; kind: 'règle volatile' | 'règle vivante' | 'couches superposées' | 'exception d’affichage' | 'règle d’affichage inactive'; reason: string; used: number };
export type SiteReport = {
  site: { name: string; origin: string };
  audit: SiteAudit;
  journeys: SiteJourney[];
  coverage: FunctionalCoverage;
  findings: SiteFinding[];
  tolerances: Tolerance[];
  uncovered: string[];
};

type Settings = { contract: SiteContract; rules: Rules; display: DisplayConfig | null; layers?: Layers | undefined };

function tolerancesOf({ layers, rules, display }: Settings, journeys: readonly SiteJourney[]): Tolerance[] {
  const used = journeys.flatMap((journey) => journey.steps.flatMap((step) => step.tolerated.flatMap((entry) => entry.rules)));
  return [
    ...rules.volatile.map((rule): Tolerance => ({ name: rule.name, kind: rule.whole ? 'règle vivante' : 'règle volatile', reason: rule.description ?? 'sans motif écrit', used: used.filter((name) => name === rule.name).length })),
    ...(layers ? [{ name: layers.name, kind: 'couches superposées' as const, reason: `${layers.reason} Couches : ${layers.elements.join(', ')}.`, used: 0 }] : []),
    ...(display?.exceptions ?? []).map((exception): Tolerance => ({ name: `${exception.rule} sur ${exception.selector}`, kind: 'exception d’affichage', reason: exception.reason, used: 0 })),
    ...Object.entries(display?.rules ?? {}).filter(([, rule]) => rule.enabled === false).map(([name]): Tolerance => ({ name, kind: 'règle d’affichage inactive', reason: 'désactivée dans bench/display.json', used: 0 })),
  ];
}

/** Ce que ces mesures ne disent pas, quel que soit le site. */
const limits = [
  'Un seul navigateur, Chromium ; ni Safari, ni Firefox, ni appareil réel.',
  'Vitesse mesurée depuis une seule machine et un seul réseau, sans ralentissement, une fois par page ; ce n’est pas la vitesse vécue par les visiteurs.',
  'Accessibilité lue par un moteur automatique ; ni lecteur d’écran, ni jugement humain.',
  'Sécurité observée dans les réponses reçues seulement ; aucune sonde ni tentative d’intrusion.',
  'Aucun compte créé, aucune connexion, aucun formulaire envoyé : ce qui suit une connexion ou un envoi n’est pas vu.',
];

function uncoveredOf(audit: SiteAudit, coverage: FunctionalCoverage): string[] {
  const undecided = audit.pages.flatMap((page) => page.accessibility.undecided.map((issue) => `Accessibilité non concluante, à juger à la main : ${issue.help}, ${page.path}, ${issue.nodes.length} élément(s)`));
  const unsure = audit.links.filter((link) => link.verdict === 'unsure' || link.verdict === 'unchecked').map((link) => `Lien non établi : ${link.url}, ${link.note}`);
  return [
    ...limits,
    ...coverage.pages.missing.map((page) => `Page qu’aucun parcours ne visite : ${page.label}`),
    ...coverage.controls.missing.map((control) => `Commande qu’aucun parcours n’actionne : ${control.label}, ${control.detail}`),
    ...coverage.controls.leftOut.map((control) => `Commande laissée de côté : ${control.label}, ${control.detail}`),
    ...audit.skipped.map(({ path, reason }) => `Page non relevée : ${path}, ${reason}`),
    ...undecided,
    ...unsure,
  ];
}

export function siteReport(settings: Settings, audit: SiteAudit, journeys: SiteJourney[]): SiteReport {
  const coverage = functionalCoverage(audit, journeys, settings.contract.site);
  return {
    site: { name: settings.contract.label ?? settings.contract.name, origin: audit.origin },
    audit,
    journeys,
    coverage,
    findings: siteFindings(audit, journeys, coverage, settings.layers),
    tolerances: tolerancesOf(settings, journeys),
    uncovered: uncoveredOf(audit, coverage),
  };
}

export const openFindings = (report: SiteReport): SiteFinding[] => report.findings.filter((finding) => !finding.tolerated);
export const countOf = (report: SiteReport, severity: SiteSeverity): number => openFindings(report).filter((finding) => finding.severity === severity).length;

/** Résumé que l'écran du banc montre et que `ctb site report` range à côté du rapport. */
export type SiteSummary = {
  at: string;
  findings: Record<SiteSeverity, number>;
  tolerated: number;
  journeys: { total: number; clean: number };
  coverage: { label: string; covered: number; total: number; share: number }[];
  states: number;
  top: { family: string; severity: SiteSeverity; title: string }[];
};

export function siteSummary(report: SiteReport): SiteSummary {
  const { coverage, journeys } = report;
  const line = (label: string, measure: FunctionalCoverage['pages']) => ({ label, covered: measure.covered.length, total: measure.covered.length + measure.missing.length, share: share(measure) });
  return {
    at: report.audit.finishedAt,
    findings: { bloquant: countOf(report, 'bloquant'), majeur: countOf(report, 'majeur'), mineur: countOf(report, 'mineur') },
    tolerated: report.findings.filter((finding) => finding.tolerated).length,
    journeys: { total: journeys.length, clean: journeys.filter((journey) => journey.outcome === 'clean').length },
    coverage: [line('Pages visitées', coverage.pages), line('Liens vérifiés', coverage.links), line('Commandes actionnées', coverage.controls)],
    states: coverage.states.length,
    top: openFindings(report).slice(0, 12).map(({ family, severity, title }) => ({ family, severity, title })),
  };
}

const list = (lines: readonly string[], none: string): string[] => (lines.length ? lines.map((line) => `  - ${line}`) : [`  ${none}`]);

const checkText = (result: CheckResult): string => {
  const measured = result.readings.map(({ value, note, size }) => `${value.toLocaleString('fr-FR')}${note ? ` (${note})` : ''} à ${size.width} × ${size.height}`).join(' ; ');
  return `[${result.verdict}] ${result.title} ; seuil : ${limitText(result)}${measured ? ` ; mesuré : ${measured}` : ''}${result.reason ? ` ; ${result.reason}` : ''}`;
};

/** Résumé en texte : chiffres, puis tous les constats, les tolérances et ce qui n'est pas couvert. */
export function siteText(report: SiteReport): string {
  const summary = siteSummary(report);
  const checks = report.audit.checks?.results;
  const finding = ({ family, severity, title, expected, where, details }: SiteFinding) => `[${severity}] ${family} : ${title} ; attendu : ${expected} ; ${where.length} endroit(s) : ${where.join(', ')} ; ${details.length} détail(s)`;
  return [
    `${report.site.name}, ${report.site.origin}`,
    `Relevé du ${new Date(report.audit.at).toLocaleString('fr-FR')} avec ${report.audit.browser} : ${report.audit.pages.length} pages relevées, ${report.audit.links.length} liens`,
    '',
    `Constats : ${severities.map((severity) => `${summary.findings[severity]} ${severity}(s)`).join(', ')} ; ${summary.tolerated} toléré(s) par une règle nommée`,
    `Parcours : ${summary.journeys.clean} propre(s) sur ${summary.journeys.total}`,
    ...summary.coverage.map((line) => `${line.label} : ${line.covered} sur ${line.total}, ${line.share} %`),
    `États atteints : ${summary.states}`,
    ...(checks ? [`Contrôles mesurés : ${checks.filter(({ verdict }) => verdict === 'tenu').length} tenu(s) sur ${checks.length}`] : []),
    '',
    'Parcours',
    ...list(report.journeys.map((journey) => `${journey.title} (${journey.name}) : ${verdictText(journey)}${journey.run ? `, rejeu ${journey.run}` : ''}${journey.reread ? ' recomparé avec les règles en vigueur' : ''}, ${journey.steps.length} pas`), 'aucun parcours'),
    ...(checks ? ['', 'Contrôles mesurés', ...list(checks.map(checkText), 'aucun contrôle')] : []),
    '',
    'Constats, du plus grave au moins grave',
    ...list(openFindings(report).map(finding), 'aucun constat'),
    '',
    'Constats tolérés par une règle nommée',
    ...list(report.findings.filter((entry) => entry.tolerated).map((entry) => `${finding(entry)} ; règle : ${entry.tolerated}`), 'aucun'),
    '',
    'Tolérances déclarées',
    ...list(report.tolerances.map((tolerance) => `${tolerance.name}, ${tolerance.kind} : ${tolerance.reason}`), 'aucune'),
    '',
    'Non couvert',
    ...list(report.uncovered, 'rien'),
    '',
  ].join('\n');
}
