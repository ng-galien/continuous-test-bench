import fs from 'node:fs';
import { levelLabels, levels, type Level } from './contract.ts';
import { verdictLabels, type FinishReport } from './report.ts';
import type { GameReport, GenreSummary } from './rules-report.ts';

/** Finition d'un produit telle que l'écran la montre : le dernier rapport rangé à côté de sa fiche, résumé par part. */

export type FinishLine = { id: string; label: string; level: string; verdict: string };
export type FinishPart = { title: string; score: number; kept: number; total: number; unmet: FinishLine[]; stale: boolean };
export type FinishSummary = { label: string; at: string; parts: FinishPart[] };

const ruleLabels: Record<string, string> = { broken: 'non respecté', unproven: 'non établi' };
const sum = (counts: readonly number[]): number => counts.reduce((total, n) => total + n, 0);

function genrePart(genre: Pick<GenreSummary, 'finish' | 'levels'> & Partial<Pick<GenreSummary, 'missing' | 'stale'>>, missing: FinishLine[]): FinishPart {
  const tallies = levels.map((level) => genre.levels[level]);
  return {
    title: 'Contrat de genre',
    score: genre.finish,
    kept: sum(tallies.map((t) => t.present)),
    total: sum(tallies.flatMap((t) => Object.values(t))),
    unmet: missing,
    stale: Boolean(genre.stale?.length),
  };
}

const line = (entry: { id: string; label: string; level: Level }, verdict: string): FinishLine => ({ id: entry.id, label: entry.label, level: levelLabels[entry.level], verdict });

function partsOf(report: GameReport | FinishReport): FinishPart[] {
  if ('common' in report) {
    const judged = report.common.rules.filter((rule) => rule.verdict !== 'not-applicable' && rule.verdict !== 'unmeasured');
    const common: FinishPart = {
      title: 'Règles communes',
      score: report.common.respected,
      kept: judged.filter((rule) => rule.verdict === 'respected').length,
      total: judged.length,
      unmet: judged.filter((rule) => rule.verdict !== 'respected').map((rule) => line(rule, ruleLabels[rule.verdict] ?? rule.verdict)),
      stale: false,
    };
    const genre = report.genre;
    return genre ? [common, genrePart(genre, genre.missing.map((entry) => line(entry, entry.verdict === 'uncovered' ? 'non couvert' : verdictLabels[entry.verdict])))] : [common];
  }
  const missing = [
    ...report.points.filter((point) => point.verdict !== 'present').map((point) => line(point, verdictLabels[point.verdict])),
    ...report.uncovered.map((entry) => line(entry, 'non couvert')),
  ];
  return [genrePart(report, missing)];
}

const reportFileOf = (sheet: string): string => sheet.replace(/\.json$/, '.report.json');
const kept = new Map<string, { mtimeMs: number; summary: FinishSummary }>();

/** Résumé du dernier rapport de la fiche ; null tant qu'aucun rapport n'est rangé ou qu'il est illisible. */
export function finishSummary(sheet: string): FinishSummary | null {
  const file = reportFileOf(sheet);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const known = kept.get(file);
  if (known?.mtimeMs === stat.mtimeMs) return known.summary;
  try {
    const report: GameReport | FinishReport = JSON.parse(fs.readFileSync(file, 'utf8'));
    const summary = { label: report.label, at: stat.mtime.toISOString(), parts: partsOf(report) };
    kept.set(file, { mtimeMs: stat.mtimeMs, summary });
    return summary;
  } catch {
    return null;
  }
}
