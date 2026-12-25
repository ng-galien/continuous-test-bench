import { levelLabels, levels } from './contract.ts';
import { pngOf, shrink } from './picture.ts';
import { expectedText, valueText, verdictLabels, type FinishReport } from './report.ts';
import type { PointOutcome, Shot } from './run.ts';

/** Planche d'un rapport de finition : captures, point et verdict, en une page autonome. */

/** Largeur d'une capture sur la planche, en pixels au plus. */
const shotWidth = 800;

const escaped = (text: string): string => text.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);

const shotHtml = (shot: Shot): string => `<figure><img alt="" src="data:image/png;base64,${pngOf(shrink(shot.picture, shotWidth)).toString('base64')}"><figcaption>${escaped(shot.caption)}</figcaption></figure>`;

function pointHtml({ result, shots }: PointOutcome): string {
  const said = result.verdict === 'unproven' ? (result.reason ?? '') : result.kind === 'measured' ? `mesuré ${(result.values ?? []).map(valueText).join(' · ')}, attendu ${expectedText(result)}` : [result.question, result.reason, result.by && `(${result.by})`].filter(Boolean).join(' ');
  return `<article class="${result.verdict}"><header><b>${verdictLabels[result.verdict]}</b><h3>${escaped(result.label)}</h3><code>${result.id}</code></header><p>${escaped(said)}</p><div class="shots">${shots.map(shotHtml).join('')}</div></article>`;
}

const style = `body{margin:0;padding:20px;font:14px/1.4 system-ui,sans-serif;color:#17202b;background:#eef1f5}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:24px 0 8px}
.points{columns:2;column-gap:12px}article{break-inside:avoid;margin-bottom:12px;background:#fff;border:1px solid #cbd3dd;border-left:6px solid #6b7888;padding:10px}
article.present{border-left-color:#1d8a4e}article.absent{border-left-color:#c3263a}article.defective{border-left-color:#7a3fc0}article.to-judge{border-left-color:#2869c8}article.unproven{border-left-color:#b36b00}[hidden]{display:none}
header{display:flex;gap:8px;align-items:baseline}h3{font-size:15px;margin:0;flex:1}code{color:#5a6675}p{margin:4px 0 8px}.shots{display:flex;gap:6px;flex-wrap:wrap}
figure{margin:0;flex:0 1 auto;max-width:calc(50% - 3px)}figure:only-child{max-width:100%}img{display:block;max-width:100%;max-height:420px}figcaption{font-size:12px;color:#5a6675}`;

export function sheetHtml(report: FinishReport, outcomes: readonly PointOutcome[]): string {
  const sections = levels.map((level) => {
    const t = report.levels[level];
    const missing = report.uncovered.filter((entry) => entry.level === level).map((entry) => entry.label);
    const points = outcomes.filter((outcome) => outcome.result.level === level).map(pointHtml);
    return `<section><h2>${levelLabels[level]} : ${t.present} présents, ${t.absent} absents, ${t.defective} défectueux, ${t.toJudge} à juger, ${t.unproven} non établis</h2>${missing.length ? `<p>Non couverts : ${escaped(missing.join(', '))}</p>` : ''}<div class="points">${points.join('')}</div></section>`;
  });
  return `<!doctype html><html lang="fr"><meta charset="utf-8"><title>${escaped(report.label)}, finition</title><style>${style}</style><h1>${escaped(report.label)} : niveau de finition ${report.finish} sur 100</h1><p>Moteur d'image ${escaped(report.engine)}. Contour bleu : zone mesurée. Rose : fond visible à travers la pièce.</p>${sections.join('')}</html>`;
}
