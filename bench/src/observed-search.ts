import type pg from 'pg';
import { all } from './db.ts';
import { BenchError } from './common.ts';

/**
 * Recherche d'une valeur dans ce que les derniers rejeux et enregistrements d'un projet ont observé : variables résolues,
 * mesures des pas (arbre d'accessibilité, textes, adresse, échanges HTTP, console, réseau). Répond à « quel parcours a
 * produit cette valeur ? » avec le parcours, le rejeu ou l'enregistrement, le pas et l'endroit.
 */

export type ObservedHit = { journey: string; capture: number; run: number | null; origin: string; at: Date | null; step: number | null; where: string; value: string };

const like = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Extrait d'une valeur autour du texte trouvé. */
export function excerpt(value: string, needle: string, width = 120): string {
  const at = value.toLowerCase().indexOf(needle.toLowerCase());
  if (value.length <= width || at < 0) return value.length <= width ? value : `${value.slice(0, width - 1)}…`;
  const from = Math.max(0, at - Math.floor((width - needle.length) / 2));
  return `${from > 0 ? '…' : ''}${value.slice(from, from + width)}${from + width < value.length ? '…' : ''}`;
}

/** Feuilles texte d'une valeur JSON qui contiennent le texte, avec leur chemin (aria[3], http.body.name…). */
export function leavesWith(value: unknown, needle: string, at = ''): { where: string; value: string }[] {
  const lower = needle.toLowerCase();
  if (typeof value === 'string' || typeof value === 'number') {
    const s = String(value);
    return s.toLowerCase().includes(lower) ? [{ where: at, value: excerpt(s, needle) }] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => leavesWith(v, needle, `${at}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [
      ...(k.toLowerCase().includes(lower) ? [{ where: at ? `${at}.${k}` : k, value: excerpt(k, needle) }] : []),
      ...leavesWith(v, needle, at ? `${at}.${k}` : k),
    ]);
  }
  return [];
}

/** Cherche `text` dans les `captures` dernières exécutions du projet (rejeux et enregistrements), plus récentes d'abord ; trois endroits au plus par exécution, `limit` en tout. */
export async function searchObserved(pool: pg.Pool, projectId: number, text: string, captures = 300, limit = 40) {
  const needle = text.trim();
  if (!needle) throw new BenchError('Recherche : texte vide.');
  const pattern = like(needle);
  const rows = await all<{ capture: number; journey: string; origin: string; at: Date | null; run: number | null; variables: unknown; step: number | null; measures: unknown }>(
    pool,
    `with recent as (select c.id, c.journey_name, c.origin, c.variables, coalesce(c.finished_at, c.started_at) as at from capture c where c.project_id = $1 order by c.id desc limit $3)
     select x.id as capture, x.journey_name as journey, x.origin, x.at, r.id as run, x.variables, null::int as step, null::jsonb as measures
       from recent x left join run r on r.capture_id = x.id where x.variables::text ilike $2
     union all
     select x.id, x.journey_name, x.origin, x.at, r.id, null, s.ordinal, s.measures
       from recent x join capture_step s on s.capture_id = x.id and s.ordinal > 0 left join run r on r.capture_id = x.id where s.measures::text ilike $2
     order by 1 desc, 7 nulls first`,
    [projectId, pattern, captures],
  );
  const found: ObservedHit[] = [];
  const perCapture = new Map<number, number>();
  for (const r of rows) {
    if ((perCapture.get(r.capture) ?? 0) >= 3) continue;
    const base = { journey: r.journey, capture: r.capture, run: r.run, origin: r.origin, at: r.at, step: r.step };
    const leaves = r.step === null ? leavesWith(r.variables, needle).map((l) => ({ ...l, where: `variable ${l.where}` })) : leavesWith(r.measures, needle);
    for (const l of leaves.slice(0, 3 - (perCapture.get(r.capture) ?? 0))) found.push({ ...base, ...l });
    perCapture.set(r.capture, found.filter((f) => f.capture === r.capture).length);
  }
  return { searched: captures, journeys: new Set(found.map((f) => f.journey)).size, total: found.length, found: found.slice(0, limit) };
}

/** Ligne d'une valeur observée pour ctb search. */
export function observedLine(h: ObservedHit): string {
  const where = h.run ? `rejeu ${h.run}` : `${h.origin === 'session' ? 'enregistrement' : h.origin} ${h.capture}`;
  return `${h.journey} · ${where}${h.step !== null ? ` · pas ${h.step}` : ''} · ${h.where} · ${h.value}`;
}
