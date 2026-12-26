import { levelLabels, levels, type Bounds, type Level } from './contract.ts';
import type { Prints } from './prints.ts';
import { boundsText, levelWeights, valueText, verdictLabels, type FinishReport, type Verdict } from './report.ts';
import type { GameSheet, Rule } from './rules.ts';

/** Rapport d'un jeu : verdict de chaque règle commune, et ce que dit le contrat de finition de son genre. */

const ruleVerdicts = ['respected', 'broken', 'unproven', 'unmeasured', 'not-applicable'] as const;
export type RuleVerdict = (typeof ruleVerdicts)[number];
const ruleVerdictLabels: Record<RuleVerdict, string> = { respected: 'respecté', broken: 'non respecté', unproven: 'non établi', unmeasured: 'non mesuré', 'not-applicable': 'sans objet' };

export type CheckResult = { label: string; scene?: string; verdict: 'respected' | 'broken' | 'unproven'; value?: number; expected: Bounds; detail?: string };
export type RuleResult = { id: string; label: string; level: Level; verdict: RuleVerdict; reason?: string; checks: CheckResult[] };
type RuleTally = Record<RuleVerdict, number>;

/** Verdict du contrat de genre, tiré de son propre rapport. */
export type GenreSummary = Pick<FinishReport, 'finish' | 'engine' | 'levels'> & {
  report: string;
  /** Ce qui a changé depuis le rapport repris : son verdict ne vaut plus pour la page servie. */
  stale?: string[];
  /** Vrai quand les points viennent d'être joués, faux quand ils sont repris du dernier rapport. */
  played: boolean;
  missing: { id: string; label: string; level: Level; verdict: Verdict | 'uncovered' }[];
};
export type GameReport = {
  version: 1;
  game: string;
  label: string;
  prints?: Prints;
  /** `respected` : part respectée des règles qui concernent le jeu, de 0 à 100, pondérée comme la finition. */
  common: { respected: number; levels: Record<Level, RuleTally>; rules: RuleResult[] };
  genre?: GenreSummary;
};

/** Verdict d'une règle : respectée quand toutes ses vérifications le sont. */
export function ruleResult(entry: Rule, excuse: string, checks: CheckResult[]): RuleResult {
  const head = { id: entry.id, label: entry.label, level: entry.level };
  if (excuse) return { ...head, verdict: 'not-applicable', reason: excuse, checks: [] };
  if ('unmeasured' in entry) return { ...head, verdict: 'unmeasured', reason: entry.unmeasured, checks: [] };
  const worst = (['broken', 'unproven'] as const).find((verdict) => checks.some((check) => check.verdict === verdict));
  return { ...head, verdict: worst ?? 'respected', checks };
}

export function gameReport({ game, label }: GameSheet, rules: RuleResult[], genre: GenreSummary | undefined, prints?: Prints): GameReport {
  const tally = (level: Level): RuleTally => {
    const count = (verdict: RuleVerdict): number => rules.filter((rule) => rule.level === level && rule.verdict === verdict).length;
    return { respected: count('respected'), broken: count('broken'), unproven: count('unproven'), unmeasured: count('unmeasured'), 'not-applicable': count('not-applicable') };
  };
  const tallies = { essential: tally('essential'), expected: tally('expected'), polish: tally('polish') };
  const weigh = (count: (t: RuleTally) => number): number => levels.reduce((sum, level) => sum + levelWeights[level] * count(tallies[level]), 0);
  const asked = weigh((t) => t.respected + t.broken + t.unproven);
  return { version: 1, game, label, ...(prints ? { prints } : {}), common: { respected: asked ? Math.round((100 * weigh((t) => t.respected)) / asked) : 0, levels: tallies, rules }, ...(genre ? { genre } : {}) };
}

export function genreSummary(report: FinishReport, file: string, played: boolean, stale: string[] = []): GenreSummary {
  const missing = [
    ...report.points.filter((point) => point.verdict !== 'present').map(({ id, label, level, verdict }) => ({ id, label, level, verdict })),
    ...report.uncovered.map((entry) => ({ ...entry, verdict: 'uncovered' as const })),
  ];
  return { report: file, played, ...(stale.length ? { stale } : {}), finish: report.finish, engine: report.engine, levels: report.levels, missing: levels.flatMap((level) => missing.filter((point) => point.level === level)) };
}

const checkText = ({ label, scene, verdict, value, expected, detail }: CheckResult): string => {
  const measured = verdict === 'unproven' || value === undefined ? 'non établi' : `${valueText(value)}, attendu ${boundsText(expected)}`;
  return `      ${label}${scene ? ` [${scene}]` : ''} : ${measured}${detail ? ` ; ${detail}` : ''}`;
};

function ruleText({ id, label, verdict, reason, checks }: RuleResult): string {
  const failing = checks.filter((check) => check.verdict !== 'respected');
  return [`  ${ruleVerdictLabels[verdict].padEnd(14)}${id.padEnd(22)}${label}${reason ? ` ; ${reason}` : ''}`, ...failing.map(checkText)].join('\n');
}

const missingLabel = (verdict: GenreSummary['missing'][number]['verdict']): string => (verdict === 'uncovered' ? 'non couvert' : verdictLabels[verdict]);

function genreText({ finish, engine, played, report, missing, stale }: GenreSummary): string {
  const head = `Contrat de genre : niveau de finition ${finish} sur 100 (${engine})${played ? '' : `, repris du dernier rapport${stale ? `, périmé : ${stale.join(', ')}` : ''}`} ; détail dans ${report}`;
  return [head, ...missing.map(({ id, label, level, verdict }) => `  ${missingLabel(verdict).padEnd(14)}${id.padEnd(22)}${label} (${levelLabels[level].toLowerCase()})`)].join('\n');
}

/** Règles dont le verdict a changé depuis un rapport précédent. */
export function ruleChanges(before: GameReport, now: readonly RuleResult[]): string[] {
  const old = new Map(before.common.rules.map((rule) => [rule.id, rule.verdict]));
  return now.flatMap(({ id, verdict }) => {
    const was = old.get(id);
    return was === verdict ? [] : [`${id} : ${was ? ruleVerdictLabels[was] : 'nouveau'} → ${ruleVerdictLabels[verdict]}`];
  });
}

export function gameText({ label, common, genre }: GameReport): string {
  const parts = levels.map((level) => {
    const t = common.levels[level];
    const head = `${levelLabels[level]} : ${ruleVerdicts.filter((verdict) => t[verdict]).map((verdict) => `${t[verdict]} ${ruleVerdictLabels[verdict]}`).join(', ')}`;
    const rules = common.rules.filter((rule) => rule.level === level);
    return [head, ...ruleVerdicts.flatMap((verdict) => rules.filter((rule) => rule.verdict === verdict).map(ruleText))].join('\n');
  });
  return [`${label} : contrat commun respecté à ${common.respected} sur 100`, ...parts, ...(genre ? [genreText(genre)] : [])].join('\n\n');
}

/** Règles demandées par leur nom dont rien n'a été joué : ni respectées, ni enfreintes. */
export const idleRules = (rules: readonly RuleResult[]): string[] =>
  rules.filter(({ verdict }) => verdict === 'not-applicable' || verdict === 'unmeasured').map(({ id, verdict }) => `${id} (rien joué : ${ruleVerdictLabels[verdict]})`);

/** Ce qui empêche de dire le jeu conforme, à ces niveaux ; une règle que le référentiel dit non mesurée n'y compte pas. */
export const unmetRules = ({ common, genre }: GameReport, required: readonly Level[]): string[] => [
  ...common.rules.filter(({ level, verdict }) => required.includes(level) && (verdict === 'broken' || verdict === 'unproven')).map(({ id, verdict }) => `${id} (${ruleVerdictLabels[verdict]})`),
  ...(genre?.missing ?? []).filter(({ level }) => required.includes(level)).map(({ id, verdict }) => `${id} (${missingLabel(verdict)})`),
  ...(genre?.stale ? ['contrat de genre (rapport périmé)'] : []),
];
