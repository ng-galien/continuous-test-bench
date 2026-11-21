import type pg from 'pg';
import type { Measures, Variables } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import type { HttpAction } from './http.ts';

/** Lecture d'un pas HTTP pour l'écran : la même forme sert au direct et à la rubrique Parcours. */

export type ThreadDiff = { measure: string; kind: string; reference: unknown; observed: unknown };
export type ThreadIgnored = { measure: string; rules: string[]; reference: string; observed: string };
export type ThreadFunction = { file: string; name: string; line: number; change: number | null; designated: boolean };
export type Designated = { file: string; function: string; change?: number };

export type HttpStepView = {
  alias: string;
  method: string;
  /** Chemin tel qu'enregistré, variables ${nom} comprises. */
  path: string;
  request: { headers?: Record<string, string>; json?: unknown; form?: Record<string, string> };
  status: number | null;
  headers: Record<string, string>;
  body: unknown;
  captured: Variables;
  /** Variable capturée et chemin de sa valeur dans le corps ($.id) ou en-tête lu. */
  capture: Record<string, string>;
  diffs: ThreadDiff[];
  ignored: ThreadIgnored[];
  functions: ThreadFunction[];
};

export const plumbingShare = 0.6;
const plumbingCache = new Map<number, { key: string; set: Set<string> }>();

/** Plomberie : fonctions serveur exécutées dans au moins 60 % des pas des références actives qui exécutent du code serveur. */
export function commonFunctions(steps: StepCoverage[], share = plumbingShare): Set<string> {
  const counts = new Map<string, number>();
  let total = 0;
  for (const coverage of steps) {
    const server = Object.entries(coverage).filter(([, c]) => c.side === 'server');
    if (!server.length) continue;
    total++;
    for (const key of new Set(server.flatMap(([file, c]) => c.functions.map((f) => `${file}#${f.name}`)))) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (total < 5) return new Set();
  return new Set([...counts].filter(([, n]) => n / total >= share).map(([key]) => key));
}

/** Plomberie d'un projet, d'après les pas de ses références actives. */
export async function plumbing(pool: pg.Pool, project: number): Promise<Set<string>> {
  const key = (await one<{ key: string }>(
    pool,
    "select coalesce(string_agg(capture_id::text, ',' order by id), '') as key from reference where replaced_at is null and project_id = $1",
    [project],
  ))!.key;
  const cached = plumbingCache.get(project);
  if (cached?.key === key) return cached.set;
  const rows = await all<{ coverage: StepCoverage }>(
    pool,
    'select s.coverage from capture_step s join reference r on r.capture_id = s.capture_id and r.replaced_at is null where s.ordinal > 0 and r.project_id = $1',
    [project],
  );
  const set = commonFunctions(rows.map((r) => r.coverage));
  plumbingCache.set(project, { key, set });
  return set;
}

/**
 * Fonctions de l'application qui servent le pas : la route, celles de son dossier, les autres. Un fichier qui porte une
 * fonction de plomberie (exécutée dans au moins 60 % des pas) est du socle : aucune de ses fonctions n'est montrée.
 * Un rappel anonyme porte le nom de la fonction nommée qui l'englobe ; une fonction désignée porte son changement.
 */
export function serverFunctions(coverage: StepCoverage | null, common: Set<string>, designated: Designated[], change: number | null): ThreadFunction[] {
  const socle = new Set([...common].map((key) => key.slice(0, key.lastIndexOf('#'))));
  const out: ThreadFunction[] = [];
  for (const [file, c] of Object.entries(coverage ?? {})) {
    if (c.side !== 'server' || socle.has(file)) continue;
    for (const f of c.functions) {
      const outer = f.name.startsWith('(anonyme')
        ? c.functions.filter((g) => !g.name.startsWith('(anonyme') && g.start <= f.start && f.end <= g.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0]
        : undefined;
      const name = outer ? `${outer.name} › ${f.name}` : f.name;
      if (out.some((x) => x.file === file && x.name === name)) continue;
      const d = designated.find((x) => x.file === file && x.function.split(' › ').pop() === f.name);
      out.push({ file, name, line: f.start, change: d ? d.change ?? change : null, designated: Boolean(d) });
    }
  }
  const route = out.find((f) => f.name.includes(' /'));
  const dir = (file: string) => file.slice(0, file.lastIndexOf('/'));
  const rank = (f: ThreadFunction) => (f === route ? 0 : route && dir(f.file) === dir(route.file) ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

export function httpStepView(
  action: HttpAction,
  measures: Measures | null,
  extra: { diffs?: ThreadDiff[]; ignored?: ThreadIgnored[]; functions?: ThreadFunction[] } = {},
): HttpStepView {
  const http = measures?.http;
  const { headers, json, form } = action.request;
  return {
    alias: action.alias,
    method: action.request.method,
    path: action.request.path,
    request: { ...(headers ? { headers } : {}), ...(json !== undefined ? { json } : {}), ...(form ? { form } : {}) },
    status: http?.status ?? null,
    headers: http?.headers ?? {},
    body: http?.body ?? null,
    captured: http?.captured ?? {},
    capture: Object.fromEntries(Object.entries(action.capture ?? {}).map(([k, c]) => [k, 'json' in c ? c.json : `header ${c.header}`])),
    diffs: extra.diffs ?? [],
    ignored: (extra.ignored ?? []).filter((v) => v.measure === 'body' || v.measure === 'headers'),
    functions: extra.functions ?? [],
  };
}
