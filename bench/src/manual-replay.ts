import type pg from 'pg';

/** Rejeu à la main par la commande : noms proches, refus de plafond, texte d'un rejeu et bilan d'un produit. */

export type Journey = { name: string; project: string };

/** Demandeur enregistré d'un rejeu lancé par la commande. */
export const manualRequester = 'ctb replay (ligne de commande)';

const outcomes: Record<string, string> = {
  clean: 'propre',
  deviations: 'en écart',
  failed: 'pas impossible',
  error: 'en erreur',
  interrupted: 'interrompu',
};
export const outcomeText = (outcome: string | undefined) => (outcome ? (outcomes[outcome] ?? outcome) : 'sans issue');

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length];
}

/** Noms proches d'un nom inconnu : contenant ou contenu, ou à quelques lettres près ; les plus proches d'abord. */
export function nearNames(name: string, names: readonly string[]): string[] {
  const wanted = name.toLowerCase();
  const limit = Math.max(2, Math.floor(wanted.length / 4));
  return [...new Set(names)]
    .map((n) => ({ n, d: distance(wanted, n.toLowerCase()), part: n.toLowerCase().includes(wanted) || wanted.includes(n.toLowerCase()) }))
    .filter((x) => x.part || x.d <= limit)
    .sort((a, b) => a.d - b.d || a.n.localeCompare(b.n))
    .map((x) => x.n);
}

/** Parcours d'un nom : ceux de ce nom exact ; à défaut, pour un nom sans compte, ceux de « nom@compte ». */
export function journeysNamed(name: string, journeys: readonly Journey[]): Journey[] {
  const exact = journeys.filter((j) => j.name === name);
  if (exact.length || name.includes('@')) return exact;
  return journeys.filter((j) => j.name.startsWith(`${name}@`));
}

/** Refus d'un nom inconnu : les noms proches, ou la liste des parcours. */
export function unknownJourney(name: string, journeys: readonly Journey[], project?: string): string {
  const names = journeys.map((j) => j.name);
  const near = nearNames(name, names);
  const where = project ? ` dans ${project}` : '';
  if (near.length) return `Parcours inconnu${where} : ${name}. Noms proches : ${near.join(', ')}.`;
  return `Parcours inconnu${where} : ${name}. Parcours inscrits : ${[...new Set(names)].sort().join(', ') || 'aucun'}.`;
}

/** Plafond d'un refus du banc pour plafond de rejeux atteint ; undefined pour un autre refus. */
export function replayCapOf(message: string): number | undefined {
  if (!/^Plafond (du banc|de la mission \d+) atteint/.test(message) || !/rejeux? en cours/.test(message)) return undefined;
  const cap = message.match(/pour un plafond de (\d+)/);
  return cap ? Number(cap[1]) : undefined;
}

/** Vrai quand une place peut se libérer : refus de plafond d'un plafond non nul. */
export const waitsForPlace = (message: string) => (replayCapOf(message) ?? 0) > 0;

const show = (v: unknown) => (v === null || v === undefined ? '(absent)' : typeof v === 'string' ? v : JSON.stringify(v));

/** Lignes d'un groupe d'écarts de la réponse courte : zone de la page ou écart seul, fonctions modifiées exécutées. */
export function zoneLines(d: any, indent: string): string[] {
  const lines: string[] = [];
  const byFile = new Map<string, string[]>();
  for (const f of d.changedFunctions || []) {
    const file = `${f.file}${f.movedIdenticalContentFrom ? ` (déplacé de ${f.movedIdenticalContentFrom}, contenu identique)` : ''}`;
    byFile.set(file, [...(byFile.get(file) ?? []), `${f.function}${f.inEarlierStep ? ` (pas ${f.inEarlierStep})` : ''}`]);
  }
  const fns = [...byFile].map(([file, names]) => `${file} : ${names.join(', ')}`);
  const where = `${d.ids ? `écart${d.ids.length > 1 ? 's' : ''} ${d.ids.join(', ')}, ` : ''}pas ${d.steps.join(', ')}`;
  if (d.zone) {
    lines.push(`${indent}${where} : ${d.measure}, ${d.class}, zone de ${Object.entries(d.kinds).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    for (const x of d.sample) lines.push(`${indent}   ${x.kind === 'changed' ? `« ${show(x.reference)} » → « ${show(x.observed)} »` : `${x.kind === 'removed' ? '−' : '+'} ${show(x.reference ?? x.observed)}`}`);
    if (d.moreAtSameDepth) lines.push(`${indent}   … ${d.moreAtSameDepth} autres nœuds de même profondeur`);
  } else {
    lines.push(`${indent}${where} : ${d.measure}, ${d.class}, ${d.kind}`);
    lines.push(`${indent}   avant : ${show(d.reference)}`);
    lines.push(`${indent}   après : ${show(d.observed)}`);
  }
  if (fns.length) lines.push(`${indent}   fonctions modifiées exécutées : ${fns.join(' ; ')}`);
  return lines;
}

/** Texte du rejeu d'un parcours, d'après la réponse courte de l'outil replay. */
export function replayText(reply: any, project: string, ms: number): string[] {
  const run = reply.runs?.[0] ?? {};
  const count = run.deviationCount ?? 0;
  const lines = [`${reply.journey} · ${project} · ${outcomeText(reply.outcome)} · rejeu ${reply.run ?? '—'} · ${ms} ms${count ? ` · ${count} écart${count > 1 ? 's' : ''}` : ''}`];
  if (reply.error) lines.push(`  ${reply.error}`);
  if (reply.retriedAfter) lines.push(`  repris après le rejeu ${reply.retriedAfter.run}, interrompu sans écart ni échec et remis en état : ${reply.retriedAfter.error ?? 'construction cassée'}`);
  for (const d of run.deviations ?? []) lines.push(...zoneLines(d, '  '));
  if (run.displayCount) lines.push(`  ${run.displayCount} défaut${run.displayCount > 1 ? 's' : ''} d'affichage : ${(run.display ?? []).map((g: any) => `${g.rule} ${g.width} px × ${g.count}`).join(', ')}`);
  if (reply.outcome !== 'clean' && typeof reply.run === 'number') lines.push(`  détail : ctb run ${reply.run}`);
  return lines;
}

/** Issue du rejeu d'un parcours d'un produit : réponse de l'outil, ou refus du banc ; attente de place éventuelle. */
export type ProductReplay = { journey: string; project: string; ms: number; waitedMs: number; reply?: any; refused?: string };

export function productLine(r: ProductReplay): string {
  const waited = r.waitedMs ? ` · place attendue ${Math.round(r.waitedMs / 1000)} s` : '';
  if (r.refused) return `${r.journey.padEnd(28)} ${r.project.padEnd(14)} refusé${waited} : ${r.refused}`;
  const run = r.reply.runs?.[0] ?? {};
  const count = run.deviationCount ?? 0;
  return `${r.journey.padEnd(28)} ${r.project.padEnd(14)} ${outcomeText(r.reply.outcome).padEnd(14)} rejeu ${String(r.reply.run ?? '—').padEnd(6)} ${String(r.ms).padStart(6)} ms${count ? ` · ${count} écart${count > 1 ? 's' : ''}` : ''}${waited}${r.reply.error ? ` · ${r.reply.error}` : ''}`;
}

export const isClean = (r: ProductReplay) => !r.refused && r.reply?.outcome === 'clean';

export function productSummary(product: string, results: readonly ProductReplay[]): string {
  const clean = results.filter(isClean).length;
  const deviant = results.filter((r) => !r.refused && r.reply?.outcome === 'deviations').length;
  const other = results.length - clean - deviant;
  return `${product} : ${results.length} parcours, ${clean} propre${clean > 1 ? 's' : ''}, ${deviant} en écart, ${other} en erreur ou refusé${other > 1 ? 's' : ''}`;
}

/** Code de sortie : 0 quand chaque rejeu est propre, 1 sinon. */
export const exitCodeOf = (results: readonly ProductReplay[]) => (results.length && results.every(isClean) ? 0 : 1);

/** Parcours à référence active des projets d'un produit, comme les rejoue sa baseline. */
export async function productJourneys(db: Pick<pg.Pool, 'query'>, productId: number): Promise<Journey[]> {
  const { rows } = await db.query<Journey>(
    `select j.name, p.name as project
       from product_project px join project p on p.id = px.project_id and p.retired_at is null and p.dir is not null
       join journey j on j.project_id = p.id
       join reference r on r.journey_id = j.id and r.replaced_at is null
      where px.product_id = $1 order by p.name, j.name`,
    [productId],
  );
  return rows;
}

/** Parcours des projets inscrits, avec ou sans référence. */
export async function registeredJourneys(db: Pick<pg.Pool, 'query'>): Promise<Journey[]> {
  const { rows } = await db.query<Journey>(
    `select j.name, p.name as project from journey j join project p on p.id = j.project_id
      where p.retired_at is null and p.dir is not null order by j.name, p.name`,
  );
  return rows;
}
