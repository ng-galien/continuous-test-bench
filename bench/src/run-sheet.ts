import type pg from 'pg';
import { BenchError } from './common.ts';
import { describeAction, type Action } from './driver.ts';
import { listJudgments, type Judgment } from './judgment.ts';

/** Planche d'un rejeu : tous ses écrans, chacun avec le libellé de son pas et les jugements qui portent sur lui. */

type SheetStep = { ordinal: number; label: string; outcome: string; deviations: number; jpeg: Buffer | null };
export type RunSheet = { run: number; journey: string; project: string; outcome: string | null; steps: SheetStep[]; judgments: Judgment[] };

export async function runSheet(db: Pick<pg.Pool, 'query'>, run: number): Promise<RunSheet> {
  const { rows: [head] } = await db.query<{ capture_id: number; journey: string; project: string; outcome: string | null }>(
    'select r.capture_id, j.name as journey, x.name as project, r.outcome from run r join journey j on j.id = r.journey_id join project x on x.id = r.project_id where r.id = $1', [run]);
  if (!head) throw new BenchError(`Rejeu inconnu : ${run}.`);
  const { rows } = await db.query<{ ordinal: number; action: Action; label: string | null; outcome: string; deviations: number; jpeg: Buffer | null }>(
    `select c.ordinal, c.action, j.step_labels->>(c.ordinal - 1) as label, c.outcome, (select count(*)::int from deviation d where d.run_id = r.id and d.ordinal = c.ordinal) as deviations, s.jpeg
       from run r join journey j on j.id = r.journey_id join capture_step c on c.capture_id = r.capture_id and c.ordinal > 0
       left join step_screen s on s.capture_id = c.capture_id and s.ordinal = c.ordinal
      where r.id = $1 order by c.ordinal`, [run]);
  if (!rows.some((row) => row.jpeg)) throw new BenchError(`Rejeu ${run} (${head.journey}) : aucun écran gardé ; le banc garde ceux du dernier rejeu propre et des derniers rejeux en écart de chaque parcours.`);
  return {
    run,
    journey: head.journey,
    project: head.project,
    outcome: head.outcome,
    steps: rows.map(({ action, label, ...row }) => ({ ...row, label: label ?? describeAction(action) })),
    judgments: await listJudgments(db, { runs: [run] }),
  };
}

const escaped = (text: string): string => text.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);
const outcomes: Record<string, string> = { clean: 'propre', deviations: 'en écart', failed: 'en échec', error: 'en erreur', interrupted: 'interrompu' };

const style = `body{margin:0;padding:16px;font:14px/1.35 system-ui,sans-serif;color:#17202b;background:#e9eef4}h1{font-size:19px;margin:0 0 12px}
main{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}figure{margin:0;background:#fff;border:1px solid #c4cdd7}img{display:block;width:100%}
.none{padding:40px 12px;color:#5a6675;text-align:center}figcaption{padding:7px 9px}b{color:#2560c4;margin-right:6px}.bad{color:#bd3237}`;

export function runSheetHtml(sheet: RunSheet): string {
  const figures = sheet.steps.map((step) => {
    const notes = [
      step.outcome === 'failed' ? 'pas impossible' : '',
      step.deviations ? `${step.deviations} écart${step.deviations > 1 ? 's' : ''}` : '',
      ...sheet.judgments.filter((g) => g.screens.some((s) => s.run === sheet.run && s.step === step.ordinal)).map((g) => `jugement ${g.id}${g.severity ? `, ${g.severity}` : ''}`),
    ].filter(Boolean);
    const picture = step.jpeg ? `<img alt="" src="data:image/jpeg;base64,${step.jpeg.toString('base64')}">` : '<div class="none">sans écran</div>';
    return `<figure>${picture}<figcaption><b>${step.ordinal}</b>${escaped(step.label)}${notes.length ? `<div class="bad">${escaped(notes.join(' · '))}</div>` : ''}</figcaption></figure>`;
  });
  return `<!doctype html><html lang="fr"><meta charset="utf-8"><style>${style}</style><h1>${escaped(sheet.journey)} · rejeu ${sheet.run} · ${outcomes[sheet.outcome ?? ''] ?? 'en cours'}</h1><main>${figures.join('')}</main></html>`;
}
