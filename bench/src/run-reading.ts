import { describeAction } from './driver.ts';
import { readRun } from './api/resources/runs.ts';
import type { ApiDb } from './api/db.ts';
import { groupDefects, zoneGroups } from './response.ts';
import { outcomeText, zoneLines } from './manual-replay.ts';
import { restoreFrom } from './restore.ts';
import type { SettleTime } from './compare.ts';
import { sizeText, type UploadedFile } from './upload.ts';

/**
 * Lecture d'une exécution close ou en cours : la vue de l'API (GET /runs/{id}) complétée de chaque pas (action, issue,
 * erreur, durée, écarts, défauts d'affichage), de l'arbre d'accessibilité du pas en échec et des défauts d'affichage
 * regroupés par règle et largeur avec le sélecteur de l'élément.
 */

type StepRow = { ordinal: number; action: any; outcome: string; error: string | null; duration_ms: number; url: string | null; aria: unknown; display: any; settle: SettleTime | null; uploaded: UploadedFile[] | null };

/** Attente de stabilisation montrée par ctb run : à partir de ce total, ou quand un plafond a été atteint. */
export const settleShownMs = 1000;

export type RunStep = {
  step: number;
  action: string;
  outcome: 'done' | 'failed' | 'not-played';
  error?: string;
  durationMs?: number;
  url?: string;
  deviations: number;
  displayDefects: number;
  displayError?: string;
  /** Attente de stabilisation du pas, quand elle compte (settleShownMs) ou a atteint un plafond. */
  settle?: SettleTime;
  /** Fichiers déposés par le pas : chemin, taille, type. */
  uploaded?: UploadedFile[];
};

/** Attente du pas, augmentée de celle de sa mesure d'affichage quand elle a eu lieu. */
function withDisplaySettle(settle: SettleTime, display: unknown): SettleTime {
  if (!display || typeof display !== 'object') return settle;
  const { renderingMs, capped } = display as { renderingMs?: unknown; capped?: unknown };
  if (typeof renderingMs !== 'number') return settle;
  return { ...settle, displayMs: renderingMs, ...(capped === true ? { displayCapped: true } : {}) };
}

export async function runReading(db: Pick<ApiDb, 'pool' | 'rulesOf'>, id: number, options: { allElements?: boolean } = {}) {
  const run = await readRun(db as ApiDb, id);
  const { rows: played } = await db.pool.query<StepRow>(
    `select ordinal, action, outcome, error, duration_ms, measures->>'url' as url, measures->'aria' as aria, display, measures->'settle' as settle, measures->'uploaded' as uploaded
       from capture_step where capture_id = $1 and ordinal > 0 order by ordinal`,
    [(await db.pool.query<{ capture_id: number }>('select capture_id from run where id = $1', [id])).rows[0].capture_id],
  );
  const { rows: expected } = await db.pool.query<{ ordinal: number; action: any }>(
    `select s.ordinal, s.action from reference r join capture_step s on s.capture_id = r.capture_id and s.ordinal > 0 where r.id = $1 order by s.ordinal`,
    [run.reference],
  );
  const { rows: counts } = await db.pool.query<{ ordinal: number; n: number }>('select ordinal, count(*)::int as n from deviation where run_id = $1 group by ordinal', [id]);
  const deviationsAt = new Map(counts.map((c) => [c.ordinal, c.n]));
  const defects: any[] = [];
  const steps: RunStep[] = played.map((s) => {
    const shown = s.settle ? withDisplaySettle(s.settle, s.display?.settle) : null;
    const own = (Array.isArray(s.display?.defects) ? s.display.defects : []).filter((d: any) => (d.severity ?? 'error') !== 'indicator');
    for (const d of own) defects.push({ ...d, step: s.ordinal });
    return {
      step: s.ordinal,
      action: describeAction(s.action),
      outcome: s.outcome === 'failed' ? 'failed' : 'done',
      ...(s.error ? { error: s.error } : {}),
      durationMs: s.duration_ms,
      ...(shown && (shown.capped || shown.transientCapped || shown.displayCapped || shown.networkMs + shown.renderingMs + (shown.transientMs ?? 0) + (shown.displayMs ?? 0) >= settleShownMs) ? { settle: shown } : {}),
      ...(s.url ? { url: s.url } : {}),
      ...(Array.isArray(s.uploaded) && s.uploaded.length ? { uploaded: s.uploaded } : {}),
      deviations: deviationsAt.get(s.ordinal) ?? 0,
      displayDefects: own.length,
      ...(s.display?.error ? { displayError: String(s.display.error) } : {}),
    };
  });
  for (const r of expected) {
    if (!played.some((s) => s.ordinal === r.ordinal)) steps.push({ step: r.ordinal, action: describeAction(r.action), outcome: 'not-played', deviations: 0, displayDefects: 0 });
  }
  const failedRow = played.find((s) => s.outcome === 'failed');
  const failure = failedRow
    ? {
        step: failedRow.ordinal,
        action: describeAction(failedRow.action),
        error: failedRow.error ?? null,
        ...(failedRow.url ? { url: failedRow.url } : {}),
        ...(Array.isArray(failedRow.aria) ? { aria: failedRow.aria as string[] } : {}),
      }
    : null;
  const definition = (await db.pool.query<{ definition: any }>('select j.definition from run r join journey j on j.id = r.journey_id where r.id = $1', [id])).rows[0]?.definition;
  const from = definition ? restoreFrom(definition) : null;
  const restore = from === null ? null : restoreState(from, steps, failure?.step ?? null);
  const selectionKept = (await db.pool.query<{ kept: string | null }>("select detail->>'selectionKept' as kept from loop_event where kind = 'replay-finished' and run_id = $1 order by id desc limit 1", [id])).rows[0]?.kept ?? null;
  const { groups, volatileIgnored, ...head } = run;
  const durationMs = run.finishedAt ? new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime() : null;
  return {
    ...head,
    durationMs,
    steps,
    ...(failure ? { failure } : {}),
    ...(restore ? { restore } : {}),
    ...(selectionKept ? { selectionKept } : {}),
    deviations: zoneGroups(groups),
    display: groupDefects(defects, options.allElements ? Infinity : undefined),
  };
}

/** Remise en état d'une exécution : ses pas, joués ou non, et si elle a suivi un échec. */
export function restoreState(from: number, steps: Pick<RunStep, 'step' | 'outcome'>[], failedAt: number | null) {
  const own = steps.filter((s) => s.step >= from).sort((a, b) => a.step - b.step);
  const played = own.filter((s) => s.outcome !== 'not-played').map((s) => s.step);
  const afterFailure = (failedAt !== null && failedAt < from) || steps.some((s) => s.step < from && s.outcome === 'not-played');
  return { from, to: own.length ? own[own.length - 1].step : from, played, afterFailure };
}

/** Ligne de la remise en état pour ctb run. */
export function restoreLine(r: NonNullable<ReturnType<typeof restoreState>>): string {
  const span = r.from === r.to ? `pas ${r.from}` : `pas ${r.from} à ${r.to}`;
  const all = r.played.length === r.to - r.from + 1;
  const what = !r.played.length ? 'non jouée' : all ? 'jouée' : `jouée en partie (pas ${r.played.join(', ')})`;
  return `Remise en état (${span}) : ${what}${r.afterFailure && r.played.length ? ' après l\'échec' : ''}`;
}

export type RunReading = Awaited<ReturnType<typeof runReading>>;

/** Texte d'une exécution pour ctb run : en-tête, pas, échec avec son arbre, écarts par pas, défauts d'affichage. */
export function runText(r: RunReading): string[] {
  const lines = [
    `Rejeu ${r.id} · ${r.journey.name} · ${r.project} · ${r.state === 'running' ? 'en cours' : outcomeText(r.state)}${r.durationMs !== null ? ` · ${r.durationMs} ms` : ''} · demandé par ${r.requestedBy ?? r.trigger}`,
  ];
  if (r.error) lines.push(`  ${r.error}`);
  if (r.selectionKept) lines.push(`  ${r.selectionKept}`);
  lines.push(`Pas (${r.steps.filter((s) => s.outcome !== 'not-played').length} joués sur ${r.steps.length}) :`);
  const label = { done: 'fait', failed: 'ÉCHEC', 'not-played': 'non joué' } as const;
  for (const s of r.steps) {
    const extra = [
      s.durationMs !== undefined ? `${s.durationMs} ms` : '',
      s.deviations ? `${s.deviations} écart${s.deviations > 1 ? 's' : ''}` : '',
      s.displayDefects ? `${s.displayDefects} défaut${s.displayDefects > 1 ? 's' : ''} d'affichage` : '',
    ].filter(Boolean);
    lines.push(`  ${String(s.step).padStart(2)}. ${label[s.outcome].padEnd(8)} ${s.action}${extra.length ? ` · ${extra.join(' · ')}` : ''}`);
    if (s.error) lines.push(`        ${s.error}`);
    if (s.uploaded) lines.push(`        fichiers déposés : ${s.uploaded.map((f) => `${f.file} (${sizeText(f.size)}, ${f.type})`).join(' ; ')}`);
    if (s.settle) {
      const transient = s.settle.transientMs !== undefined ? `, notifications passagères ${s.settle.transientMs} ms${s.settle.transientCapped ? ' (plafond atteint, notification encore affichée)' : ''}` : '';
      const display = s.settle.displayMs !== undefined ? `, animations avant la mesure d'affichage ${s.settle.displayMs} ms${s.settle.displayCapped ? ' (plafond atteint)' : ''}` : '';
      lines.push(`        attente de stabilisation : réseau ${s.settle.networkMs} ms, rendu ${s.settle.renderingMs} ms${s.settle.capped ? ', plafond atteint' : ''}${transient}${display}`);
    }
    if (s.displayError) lines.push(`        mesure d'affichage incomplète : ${s.displayError}`);
  }
  if (r.failure) {
    lines.push(`Échec au pas ${r.failure.step} (${r.failure.action})${r.failure.url ? ` sur ${r.failure.url}` : ''} : ${r.failure.error ?? 'sans message'}`);
    if (r.failure.aria) {
      lines.push('  Arbre d\'accessibilité au moment de l\'échec :');
      for (const l of r.failure.aria) lines.push(`    ${l}`);
    }
  }
  if (r.restore) lines.push(restoreLine(r.restore));
  if (r.deviations.length) {
    lines.push(`Écarts (${r.deviationCount}), par pas :`);
    const byStep = new Map<number, any[]>();
    for (const d of r.deviations) byStep.set(d.steps[0], [...(byStep.get(d.steps[0]) ?? []), d]);
    for (const [step, zones] of [...byStep].sort((a, b) => a[0] - b[0])) {
      lines.push(`  pas ${step}`);
      for (const z of zones) lines.push(...zoneLines(z, '    '));
    }
  }
  if (r.display.length) {
    lines.push(`Défauts d'affichage (${r.displayDefectCount}), par règle et largeur :`);
    for (const g of r.display) {
      lines.push(`  ${g.rule} · ${g.width} px${g.input ? ` · ${g.input}` : ''} · ${g.count} élément${g.count > 1 ? 's' : ''}${g.expected !== undefined ? ` · attendu ${g.expected}` : ''}`);
      for (const e of g.elements) lines.push(`    ${e.element}${e.label ? ` « ${e.label} »` : ''} : ${e.value}${e.detail ? ` (${e.detail})` : ''} · pas ${e.steps.join(', ')}`);
      if (g.more) lines.push(`    … ${g.more} autre${g.more > 1 ? 's' : ''} omis (--all)`);
    }
  }
  if (r.proposals.length) lines.push(`Propositions : ${r.proposals.map((p: any) => `${p.id} (${p.state})`).join(', ')}`);
  return lines;
}
