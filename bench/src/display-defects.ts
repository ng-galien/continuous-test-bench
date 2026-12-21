import type pg from 'pg';
import { groupDefects } from './response.ts';
import type { Pending } from './review.ts';

/** Défauts d'affichage bloquants (hors indicateurs) des pas d'une capture, chacun avec son pas. */
export async function captureDefects(pool: Pick<pg.Pool, 'query'>, captureId: number): Promise<any[]> {
  const { rows } = await pool.query<{ ordinal: number; display: any }>('select ordinal, display from capture_step where capture_id = $1 and ordinal > 0 order by ordinal', [captureId]);
  return rows.flatMap((s) => (Array.isArray(s.display?.defects) ? s.display.defects : []).filter((d: any) => (d.severity ?? 'error') !== 'indicator').map((d: any) => ({ ...d, step: s.ordinal })));
}

/** Défauts d'une capture groupés par règle, largeur et attendu, comme ctb run : { displayDefectCount, display } quand il y en a. */
export async function captureDisplay(pool: Pick<pg.Pool, 'query'>, captureId: number, allElements = false) {
  const defects = await captureDefects(pool, captureId);
  return defects.length ? { displayDefectCount: defects.length, display: groupDefects(defects, allElements ? Infinity : undefined) } : {};
}

/** Texte des défauts groupés, comme ctb run ; `holding` : ils retiennent une proposition en attente. */
export function displayLines(display: any[] | undefined, count: number | undefined, moreHint = '--all', holding = false): string[] {
  if (!display?.length) return [];
  const lines = [`Défauts d'affichage (${count})${holding ? ", aucun admis pour activer : ils retiennent la proposition" : ''}, par règle et largeur :`];
  for (const g of display) {
    lines.push(`  ${g.rule} · ${g.width} px${g.input ? ` · ${g.input}` : ''} · ${g.count} élément${g.count > 1 ? 's' : ''}${g.expected !== undefined ? ` · attendu ${g.expected}` : ''}`);
    for (const e of g.elements) lines.push(`    ${e.element}${e.label ? ` « ${e.label} »` : ''} : ${e.value}${e.detail ? ` (${e.detail})` : ''} · pas ${e.steps.join(', ')}`);
    if (g.more) lines.push(`    … ${g.more} autre${g.more > 1 ? 's' : ''} omis (${moreHint})`);
  }
  return lines;
}

/** Proposition lue par ctb proposal : défauts d'affichage, puis raison de l'attente et commande suivante. */
export type HeldProposal = { display?: Parameters<typeof displayLines>[0]; displayDefectCount?: number; pending?: Pending };

/** Texte des défauts d'une proposition ; en attente, ils la retiennent, suivis de la raison quand une autre la retient et de la commande suivante. */
export function proposalDisplayLines(v: HeldProposal, moreHint: string): string[] {
  const lines = displayLines(v.display, v.displayDefectCount, moreHint, v.pending !== undefined && v.pending.hold !== 'validation');
  if (!v.pending) return lines;
  if (v.pending.hold !== 'display' || !lines.length) lines.push(`En attente : ${v.pending.reason}`);
  lines.push(`Ensuite : ${v.pending.next}`);
  return lines;
}
