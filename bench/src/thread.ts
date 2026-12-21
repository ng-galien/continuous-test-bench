import type pg from 'pg';
import type { Measures, Variables } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import type { HttpAction } from './http.ts';
import { assertKind, captureText, fill, inferAsserts, jsonPathNodes, nodePath, parseAssert, parseQuery, parseQueryWithFilters, renderHurl, rereadText, type Response } from './hurl.ts';

/** Lecture d'un pas HTTP pour l'écran : la même forme sert au direct et à la rubrique Parcours. */

export type ThreadDiff = { measure: string; kind: string; reference: unknown; observed: unknown };
export type ThreadIgnored = { measure: string; rules: string[]; reference: string; observed: string };
export type ThreadFunction = { file: string; name: string; line: number; change: number | null; designated: boolean };
export type Designated = { file: string; function: string; change?: number };

/** Sorte d'une valeur de la réponse, sous son chemin dans le corps (items[1].addedAt). */
export type HttpMark = { kind: 'liée' | 'forme' | 'ignorée' | 'exacte'; text: string };

export type HttpStepView = {
  alias: string;
  method: string;
  /** Chemin tel qu'enregistré, variables ${nom} comprises. */
  path: string;
  request: { headers?: Record<string, string>; json?: unknown; form?: Record<string, string>; body?: string };
  status: number | null;
  headers: Record<string, string>;
  body: unknown;
  captured: Variables;
  /** Variable capturée et chemin de sa valeur dans le corps ($.id) ou en-tête lu. */
  capture: Record<string, string>;
  /** Sorte de chaque valeur vérifiée ou ignorée, par chemin dans le corps ; vide pour un pas sans assertions. */
  marks: Record<string, HttpMark>;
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

/** Prédicat d'une assertion, sans sa requête : « == {{book}} », « isIsoDate ». */
const predicateOf = (text: string) => {
  try {
    return parseQueryWithFilters(text, 0).rest.trim();
  } catch {
    return text;
  }
};

/** Chemins du corps désignés par une requête jsonpath, variables remplacées. */
function pathsOf(query: string, body: unknown, vars: Record<string, string>): string[] {
  try {
    const { query: q } = parseQuery(query, 0);
    if (q.kind !== 'jsonpath') return [];
    return jsonPathNodes(body, fill(q.arg, vars)).map((n) => nodePath(n.path) || '$');
  } catch {
    return [];
  }
}

/** Sortes des valeurs du corps d'après les assertions et les valeurs ignorées du pas. */
export function marksOf(action: HttpAction, body: unknown, vars: Record<string, string>): Record<string, HttpMark> {
  const marks: Record<string, HttpMark> = {};
  if (body === null || typeof body !== 'object') return marks;
  for (const text of action.asserts ?? []) {
    try {
      if (parseAssert(text, 0).filters.length) continue;
    } catch {
      continue;
    }
    for (const p of pathsOf(text, body, vars)) marks[p] = { kind: assertKind(text), text: predicateOf(text) };
  }
  for (const text of action.asserts ?? []) {
    const key = /^jsonpath\s+"(.*)\[\?@\.([A-Za-z_][A-Za-z0-9_]*)\s*==\s*'?\{\{([A-Za-z0-9_]+)\}\}'?\]/.exec(text);
    if (!key) continue;
    for (const p of pathsOf(`jsonpath "${key[1]}[?@.${key[2]}==${text.includes(`'{{${key[3]}}}'`) ? `'{{${key[3]}}}'` : `{{${key[3]}}}`}].${key[2]}"`, body, vars)) {
      marks[p] = { kind: 'liée', text: `== {{${key[3]}}}` };
    }
  }
  for (const i of action.ignored ?? []) for (const p of pathsOf(i.query, body, vars)) marks[p] = { kind: 'ignorée', text: i.reason };
  return marks;
}

/** Écart d'une assertion placé sous le chemin de sa valeur : « chemin: attendu », « chemin: observé ». */
function placed(d: ThreadDiff, body: unknown, vars: Record<string, string>): ThreadDiff {
  if (d.measure !== 'body' || typeof d.reference !== 'string' || !/^jsonpath\s/.test(d.reference)) return d;
  const query = d.reference.replace(/\s+\((?:[^()]|\([^)]*\))*\)$/, '');
  const paths = pathsOf(query, body, vars);
  if (paths.length > 1) return d;
  const target = paths[0] ?? /^jsonpath\s+"((?:[^"\\]|\\.)*)"/.exec(query)?.[1]?.replace(/^\$\.?/, '');
  if (!target || /[?*]/.test(target)) return d;
  return { ...d, reference: `${target}: ${predicateOf(d.reference)}`, observed: d.observed === 'absent' ? null : `${target}: ${d.observed}`, kind: d.observed === 'absent' ? 'removed' : d.kind };
}

export function httpStepView(
  action: HttpAction,
  measures: Measures | null,
  extra: { diffs?: ThreadDiff[]; ignored?: ThreadIgnored[]; functions?: ThreadFunction[]; variables?: Record<string, string> } = {},
): HttpStepView {
  const http = measures?.http;
  const { headers, json, form, body } = action.request;
  const vars = { ...(extra.variables ?? {}), ...(http?.captured ?? {}) };
  return {
    alias: action.alias,
    method: action.request.method,
    path: action.request.path,
    request: { ...(headers ? { headers } : {}), ...(json !== undefined ? { json } : {}), ...(form ? { form } : {}), ...(body !== undefined ? { body } : {}) },
    status: http?.status ?? null,
    headers: http?.headers ?? {},
    body: http?.body ?? null,
    captured: http?.captured ?? {},
    capture: Object.fromEntries(
      Object.entries(action.capture ?? {}).map(([k, c]) => {
        const at = http ? pathsOf(captureText(c), http.body, vars) : [];
        return [k, at.length === 1 ? `$.${at[0]}` : 'json' in c ? c.json : 'header' in c ? `header ${c.header}` : c.query];
      }),
    ),
    marks: http ? marksOf(action, http.body, vars) : {},
    diffs: (extra.diffs ?? []).map((d) => (http ? placed(d, http.body, vars) : d)),
    ignored: (extra.ignored ?? []).filter((v) => v.measure === 'body' || v.measure === 'headers'),
    functions: extra.functions ?? [],
  };
}

/**
 * Texte Hurl d'un parcours HTTP enregistré. Un pas sans assertions (enregistré avant le texte Hurl, comparé à son
 * corps entier) s'écrit avec les assertions tirées de son enregistrement : valeur capturée liée, valeur d'une règle
 * volatile ignorée avec le nom de la règle, autre valeur exacte, listes par rang.
 */
export function journeyText(
  steps: { action: HttpAction; measures: Measures }[],
  baseUrl: string,
  variables: Variables,
  generated: string[],
  rules: { volatile: { name: string; pattern: string; measures: string[] }[] },
  account?: string | null,
): string {
  const entries = steps.map(({ action, measures }) => {
    if (action.asserts || !measures.http) return action;
    const http = measures.http;
    const volatile = (path: string, value: unknown) => {
      const line = `${path.replace(/^\$\.?/, '')}: ${JSON.stringify(value)}`;
      const hit = rules.volatile.find((r) => r.measures.includes('body') && new RegExp(r.pattern).test(line));
      return hit ? `règle ${hit.name}` : null;
    };
    const { asserts, ignored } = inferAsserts({ body: http.body, headers: http.headers, vars: variables, binary: http.binary }, null, {
      generated,
      ordered: true,
      ownCaptures: Object.keys(action.capture ?? {}),
      volatile,
    });
    return { ...action, status: http.status, asserts, ...(ignored.length ? { ignored } : {}) };
  });
  return renderHurl(entries, baseUrl, account);
}

/** Réponse enregistrée d'un pas, lue comme une réponse reçue : en-têtes retenus seulement. */
export function responseOf(http: Measures['http']): Response {
  const body = http?.body;
  if (http?.binary) return { status: http.status, headers: Object.entries(http.headers), setCookies: [], text: '', json: undefined, binary: http.binary };
  return { status: http?.status ?? 0, headers: Object.entries(http?.headers ?? {}), setCookies: [], text: typeof body === 'string' ? body : JSON.stringify(body ?? ''), json: body && typeof body === 'object' ? body : undefined };
}

/** Relecture du texte rendu d'un parcours sur ses réponses enregistrées ; défauts avec leur ligne. */
export function textCheck(text: string, baseUrl: string, steps: { measures: Measures }[], variables: Variables): string[] {
  return rereadText(text, baseUrl, steps.map((st) => ({ response: responseOf(st.measures.http), vars: variables })));
}
