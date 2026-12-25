import { answerVerdicts, isMeasured, levelLabels, levels, type Answer, type Bounds, type FinishContract, type Genre, type Level, type Point } from './contract.ts';
import { printDistance, within } from './pixels.ts';
import type { Prints } from './prints.ts';

/** Rapport de finition : verdict de chaque point, entrées du référentiel et niveau de finition. */

export type Verdict = (typeof answerVerdicts)[number] | 'to-judge' | 'unproven';
export const verdictLabels: Record<Verdict, string> = { present: 'présent', absent: 'absent', defective: 'défectueux', 'to-judge': 'à juger', unproven: 'non établi' };

export type PointResult = {
  id: string;
  label: string;
  level: Level;
  kind: 'measured' | 'judged';
  verdict: Verdict;
  /** Valeur de chaque vue d'un point mesuré. */
  values?: number[];
  /** Valeurs qui disent un point mesuré présent. */
  expected?: Bounds;
  /** Seuil de chaque vue, quand l'une porte le sien. */
  expectedByView?: Bounds[];
  question?: string;
  reason?: string;
  by?: string;
  /** Empreinte des captures d'un point jugé. */
  capture?: string;
};
type Uncovered = { id: string; label: string; level: Level };
type Tally = { present: number; absent: number; defective: number; toJudge: number; unproven: number; uncovered: number };
export type FinishReport = {
  version: 1;
  game: string;
  label: string;
  engine: string;
  /** Ce qui a été jugé ; absent d'un rapport d'une version antérieure du banc. */
  prints?: Prints;
  /** Part acquise des points et entrées attendus, de 0 à 100 ; un point essentiel pèse 3, attendu 2, finition 1. */
  finish: number;
  levels: Record<Level, Tally>;
  points: PointResult[];
  uncovered: Uncovered[];
  notApplicable: { id: string; label: string; reason: string }[];
};

/** Vrai quand chaque valeur tombe dans son seuil : le même pour toutes, ou un par vue. */
export const allWithin = (values: readonly number[], wanted: Bounds | readonly Bounds[]): boolean =>
  values.every((value, i) => within(value, 'length' in wanted ? (wanted[i] ?? {}) : wanted));

/** Verdict d'un point mesuré : celui que toutes ses vues donnent, sinon défectueux. */
export function measuredVerdict(values: readonly number[], present: Bounds | readonly Bounds[], absent: Bounds | readonly Bounds[]): Verdict {
  if (allWithin(values, present)) return 'present';
  return allWithin(values, absent) ? 'absent' : 'defective';
}

/** Écart d'une case, en niveaux, au-delà duquel une réponse ne vaut plus pour les captures. */
const answerDrift = 2;

/** Verdict d'un point jugé : la réponse du relecteur tant que les captures sont celles qu'il a vues. */
export function judgedResult(answer: Answer | undefined, capture: string): Pick<PointResult, 'verdict' | 'reason' | 'by' | 'capture'> {
  if (!answer) return { verdict: 'to-judge', capture };
  if (printDistance(answer.capture, capture) > answerDrift) return { verdict: 'to-judge', reason: `Captures changées depuis la réponse « ${verdictLabels[answer.verdict]} ».`, capture };
  return { verdict: answer.verdict, reason: answer.reason, by: answer.by, capture };
}

export const pointHead = (point: Point): Pick<PointResult, 'id' | 'label' | 'level' | 'kind'> => ({
  id: point.id,
  label: point.label,
  level: point.level,
  kind: isMeasured(point) ? 'measured' : 'judged',
});

export const levelWeights: Record<Level, number> = { essential: 3, expected: 2, polish: 1 };

export function finishReport(contract: FinishContract, genre: Genre, engine: string, points: PointResult[], prints?: Prints): FinishReport {
  const covered = new Set(contract.points.flatMap((point) => point.covers));
  const reasons = contract.notApplicable ?? {};
  const uncovered = genre.entries.filter((entry) => !covered.has(entry.id) && !reasons[entry.id]).map(({ id, label, level }) => ({ id, label, level }));
  const tally = (level: Level): Tally => {
    const count = (verdict: Verdict): number => points.filter((point) => point.level === level && point.verdict === verdict).length;
    return { present: count('present'), absent: count('absent'), defective: count('defective'), toJudge: count('to-judge'), unproven: count('unproven'), uncovered: uncovered.filter((entry) => entry.level === level).length };
  };
  const tallies = { essential: tally('essential'), expected: tally('expected'), polish: tally('polish') };
  const weigh = (count: (tally: Tally) => number): number => levels.reduce((sum, level) => sum + levelWeights[level] * count(tallies[level]), 0);
  const asked = weigh((t) => t.present + t.absent + t.defective + t.toJudge + t.unproven + t.uncovered);
  return {
    version: 1,
    game: contract.game,
    label: contract.label,
    engine,
    ...(prints ? { prints } : {}),
    finish: asked ? Math.round((100 * weigh((t) => t.present)) / asked) : 0,
    levels: tallies,
    points,
    uncovered,
    notApplicable: genre.entries.flatMap(({ id, label }) => (reasons[id] ? [{ id, label, reason: reasons[id] }] : [])),
  };
}

/** Le même rapport, une fois ce point jugé répondu. */
export function answered(contract: FinishContract, genre: Genre, report: FinishReport, id: string, answer: Answer): FinishReport {
  const points = report.points.map((point) => (point.id === id ? { ...point, ...judgedResult(answer, point.capture ?? '') } : point));
  return finishReport(contract, genre, report.engine, points, report.prints);
}

export const valueText = (value: number): string => (Number.isInteger(value) ? String(value) : String(Number(value.toFixed(Math.abs(value) < 1 ? 4 : 2))));

export const boundsText = (bounds: Bounds = {}): string =>
  [bounds.atLeast !== undefined && `au moins ${valueText(bounds.atLeast)}`, bounds.atMost !== undefined && `au plus ${valueText(bounds.atMost)}`].filter(Boolean).join(', ');

export const expectedText = ({ expected, expectedByView }: PointResult): string => (expectedByView ?? [expected ?? {}]).map(boundsText).join(' · ');

const pointText = (point: PointResult): string =>
  `  ${verdictLabels[point.verdict].padEnd(11)}${point.id.padEnd(24)}${point.label.padEnd(30)}${point.values && point.verdict !== 'unproven' ? `${point.values.map(valueText).join(' · ')} (${expectedText(point)})` : (point.reason ?? point.question ?? '')}`;

/** Points dont le verdict a changé depuis un rapport précédent. */
export function changesSince(before: Pick<FinishReport, 'points'>, now: FinishReport): string[] {
  const old = new Map(before.points.map((point) => [point.id, point.verdict]));
  return now.points.flatMap((point) => {
    const verdict = old.get(point.id);
    return verdict === point.verdict ? [] : [`${point.id} : ${verdict ? verdictLabels[verdict] : 'nouveau'} → ${verdictLabels[point.verdict]}`];
  });
}

export function finishText(report: FinishReport): string {
  const parts = levels.map((level) => {
    const t = report.levels[level];
    const counts = `${t.present} présents, ${t.absent} absents, ${t.defective} défectueux, ${t.toJudge} à juger, ${t.unproven} non établis, ${t.uncovered} non couverts`;
    const uncovered = report.uncovered.filter((entry) => entry.level === level).map((entry) => `  ${'non couvert'.padEnd(11)}${' '.repeat(24)}${entry.label}`);
    return [`${levelLabels[level]} : ${counts}`, ...report.points.filter((point) => point.level === level).map(pointText), ...uncovered].join('\n');
  });
  return [`${report.label} : niveau de finition ${report.finish} sur 100 (${report.engine})`, ...parts].join('\n\n');
}

/** Niveaux qu'un verdict exige : celui-ci et ceux qui comptent davantage. */
export const requiredLevels = (least: Level): readonly Level[] => levels.slice(0, levels.indexOf(least) + 1);

/** Ce qui empêche de dire le contrat respecté, à ces niveaux : points non présents, entrées non couvertes. */
export const unmet = (report: FinishReport, required: readonly Level[], uncovered = true): string[] => [
  ...report.points.filter((point) => required.includes(point.level) && point.verdict !== 'present').map((point) => `${point.id} (${verdictLabels[point.verdict]})`),
  ...(uncovered ? report.uncovered.filter((entry) => required.includes(entry.level)).map((entry) => `${entry.id} (non couvert)`) : []),
];

/** Contre-épreuve d'un point : valeurs de ses vues, puis des mêmes vues dans la situation inverse. */
export type InverseResult = { id: string; label: string; verdict: 'separates' | 'blind' | 'unproven'; values: number[]; inverse: number[]; reason?: string };

export function inverseText(results: readonly InverseResult[]): string {
  const said = { separates: 'sépare', blind: 'ne sépare pas', unproven: 'non établi' };
  return results
    .map(({ id, label, verdict, values, inverse, reason }) => `  ${said[verdict].padEnd(15)}${id.padEnd(24)}${label.padEnd(30)}${reason ?? `${values.map(valueText).join(' · ')} ; inverse ${inverse.map(valueText).join(' · ')}`}`)
    .join('\n');
}
