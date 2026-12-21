import type pg from 'pg';

/**
 * Synthèse des défauts d'affichage d'un ensemble de rejeux, par règle : éléments distincts (sélecteur et libellé, comptés
 * une fois quelles que soient les largeurs et les rejeux), largeurs touchées et parcours où chaque élément paraît.
 */

export type DefectRow = { run: number; journey: string; rule: string; title: string | null; width: number | null; element: string; label: string | null; value: string | null };

export type SummaryItem = { element: string; label?: string; widths: number[]; journeys: string[]; values: string[] };
export type RuleSummary = { rule: string; title: string | null; elements: number; widths: number[]; journeys: number; items: SummaryItem[] };
export type DisplaySummary = { runs: number; defects: number; rules: RuleSummary[] };

const sorted = (s: Iterable<number>) => [...new Set(s)].sort((a, b) => a - b);

export function summarizeDefects(rows: DefectRow[]): DisplaySummary {
  type Acc = { element: string; label: string | null; widths: Set<number>; journeys: Set<string>; values: Set<string> };
  const byRule = new Map<string, { title: string | null; items: Map<string, Acc> }>();
  for (const r of rows) {
    const rule = byRule.get(r.rule) ?? { title: r.title, items: new Map<string, Acc>() };
    byRule.set(r.rule, rule);
    const key = JSON.stringify([r.element, r.label ?? '']);
    const item = rule.items.get(key) ?? { element: r.element, label: r.label, widths: new Set<number>(), journeys: new Set<string>(), values: new Set<string>() };
    rule.items.set(key, item);
    if (r.width !== null) item.widths.add(r.width);
    item.journeys.add(r.journey);
    if (r.value) item.values.add(r.value);
  }
  const rules = [...byRule].map(([rule, { title, items }]): RuleSummary => {
    const list = [...items.values()]
      .map((i) => ({ element: i.element, ...(i.label ? { label: i.label } : {}), widths: sorted(i.widths), journeys: [...i.journeys].sort(), values: [...i.values].sort() }))
      .sort((a, b) => b.journeys.length - a.journeys.length || a.element.localeCompare(b.element));
    return { rule, title, elements: list.length, widths: sorted(list.flatMap((i) => i.widths)), journeys: new Set(list.flatMap((i) => i.journeys)).size, items: list };
  });
  rules.sort((a, b) => b.elements - a.elements || a.rule.localeCompare(b.rule));
  return { runs: new Set(rows.map((r) => r.run)).size, defects: rows.length, rules };
}

/** Défauts d'affichage bloquants (hors indicateurs) des rejeux donnés. */
export async function defectRows(pool: pg.Pool, runs: number[]): Promise<DefectRow[]> {
  if (!runs.length) return [];
  const { rows } = await pool.query<DefectRow>(
    `select r.id as run, j.name as journey, coalesce(d->>'rule', '?') as rule, d->>'title' as title, (d->>'width')::int as width,
            coalesce(d->>'element', '?') as element, nullif(d->>'label', '') as label, d->>'value' as value
       from run r join journey j on j.id = r.journey_id join capture_step s on s.capture_id = r.capture_id and s.ordinal > 0
       cross join lateral jsonb_array_elements(case when jsonb_typeof(s.display->'defects') = 'array' then s.display->'defects' else '[]'::jsonb end) d
      where r.id = any($1::int[]) and coalesce(d->>'severity', 'error') <> 'indicator'`,
    [runs],
  );
  return rows;
}

/** Dernier rejeu fini contre la référence active de chaque parcours de navigateur du projet (ou des parcours nommés). */
export async function lastBrowserRuns(pool: pg.Pool, projectId: number, journeys: string[] = []): Promise<number[]> {
  const { rows } = await pool.query<{ run: number | null }>(
    `select (select x.id from run x where x.journey_id = j.id and x.reference_id = ref.id and x.finished_at is not null
                and x.outcome is distinct from 'interrupted' order by x.id desc limit 1) as run
       from journey j join reference ref on ref.journey_id = j.id and ref.replaced_at is null
       join capture_step s on s.capture_id = ref.capture_id and s.ordinal = 1
      where j.project_id = $1 and not (s.action ? 'request') and (cardinality($2::text[]) = 0 or j.name = any($2::text[]))`,
    [projectId, journeys],
  );
  return rows.flatMap((r) => (r.run ? [r.run] : []));
}

const n = (k: number, one: string, many: string) => `${k} ${k > 1 ? many : one}`;

/** Texte de la synthèse : shown éléments par règle, les autres comptés (tous dans le JSON). */
export function summaryText(s: DisplaySummary, shown = 15): string[] {
  const lines = [`Défauts d'affichage · ${n(s.runs, 'rejeu', 'rejeux')} · ${n(s.defects, 'défaut', 'défauts')} · ${n(s.rules.length, 'règle', 'règles')}`];
  for (const r of s.rules) {
    lines.push(`  ${r.rule}${r.title ? ` (${r.title})` : ''} · ${n(r.elements, 'élément distinct', 'éléments distincts')} · ${r.journeys} parcours · ${r.widths.join(', ')} px`);
    for (const i of r.items.slice(0, shown)) {
      const values = i.values.slice(0, 2).join(' ; ') + (i.values.length > 2 ? ' ; …' : '');
      lines.push(`    ${i.element}${i.label ? ` « ${i.label} »` : ''}${values ? ` : ${values}` : ''} · ${i.widths.join(', ')} px · ${i.journeys.join(', ')}`);
    }
    if (r.items.length > shown) lines.push(`    … ${r.items.length - shown} autres omis (--json)`);
  }
  return lines;
}
