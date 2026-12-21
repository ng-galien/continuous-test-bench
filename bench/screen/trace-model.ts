/* Modèle de la vue Trace : nature de chaque span, lignes visibles de l'arbre du rejeu (pas → requête → service → SQL,
 branche après la réponse), place sur la chronologie du pas, texte SQL mis en forme. Fonctions pures, sans page. */

import type { TraceNode } from '../src/run-trace.ts';
import type { ShownStep, ShownTrace } from '../src/trace-view.ts';

export type Nature = 'bench' | 'browser' | 'server' | 'sql';
export const NATURE_LABEL: Record<Nature, string> = { bench: 'banc', browser: 'navigateur', server: 'serveur', sql: 'SQL' };

/** Texte SQL paramétré d'un span, espaces réduits ; undefined hors SQL. Les valeurs des paramètres ne sont jamais lues. */
export function statementOf(node: Pick<TraceNode, 'attributes'>): string | undefined {
  const text = node.attributes['db.query.text'] ?? node.attributes['db.statement'];
  return typeof text === 'string' && text.trim() ? text.replace(/\s+/g, ' ').trim() : undefined;
}

export function natureOf(node: Pick<TraceNode, 'attributes' | 'source'>): Nature {
  if (statementOf(node)) return 'sql';
  if (node.source === 'browser') return 'browser';
  if (node.source === 'bench') return 'bench';
  return 'server';
}

/** Statut HTTP lu sur le span : l'échange rattaché d'abord, sinon l'attribut. */
export function httpStatusOf(node: Pick<TraceNode, 'attributes' | 'http'>): number | null {
  const s = node.http?.response.status ?? node.attributes['http.response.status_code'];
  return typeof s === 'number' && s > 0 ? s : null;
}

/** Un nœud en erreur : statut d'erreur, exception, ou statut HTTP 5xx. */
export const nodeFailed = (n: TraceNode) => n.status === 'error' || n.exceptions.length > 0 || (httpStatusOf(n) ?? 0) >= 500 || Boolean(n.http?.response.failure);

export type TraceRow =
  | { t: 'step'; key: string; step: ShownStep; depth: 0; open: boolean; expandable: boolean; parent: -1 }
  | { t: 'node'; key: string; step: ShownStep; node: TraceNode; depth: number; open: boolean; expandable: boolean; parent: number; after: boolean }
  | { t: 'after'; key: string; step: ShownStep; depth: 1; open: boolean; expandable: true; parent: number }
  | { t: 'net'; key: string; step: ShownStep; method: string; path: string; status: number; failure?: string; durationMs: number; depth: 1; open: false; expandable: false; parent: number };

export const stepKey = (s: ShownStep) => `pas:${s.step}`;
export const nodeKey = (n: Pick<TraceNode, 'traceId' | 'spanId'>) => `${n.traceId}/${n.spanId}`;
const afterKey = (s: ShownStep) => `apres:${s.step}`;

/** Clés fermées par défaut : rien, sauf au-delà de `big` lignes, où seuls les pas en échec restent ouverts. */
export function defaultClosed(trace: ShownTrace, big = 2000): Set<string> {
  const total = trace.steps.reduce((n, s) => n + s.spans + s.network.length + 2, 0);
  return total > big ? new Set(trace.steps.filter((s) => s.outcome !== 'failed').map(stepKey)) : new Set();
}

/** Lignes visibles de l'arbre du rejeu ; une clé fermée cache les enfants de sa ligne. */
export function traceRows(trace: ShownTrace, closed: Set<string>): TraceRow[] {
  const rows: TraceRow[] = [];
  const walk = (step: ShownStep, n: TraceNode, depth: number, parent: number, after: boolean) => {
    const key = nodeKey(n);
    const open = !closed.has(key);
    const at = rows.push({ t: 'node', key, step, node: n, depth, open, expandable: n.children.length > 0, parent, after }) - 1;
    if (open) for (const c of n.children) walk(step, c, depth + 1, at, after);
  };
  for (const step of trace.steps) {
    const open = !closed.has(stepKey(step));
    const at = rows.push({ t: 'step', key: stepKey(step), step, depth: 0, open, expandable: step.tree.length + step.after.length + step.network.length > 0, parent: -1 }) - 1;
    if (!open) continue;
    for (const n of step.tree) walk(step, n, 1, at, false);
    for (const x of step.network) rows.push({ t: 'net', key: `net:${step.step}:${x.method} ${x.path}`, step, method: x.method, path: x.path, status: x.status, ...(x.failure ? { failure: x.failure } : {}), durationMs: x.durationMs ?? 0, depth: 1, open: false, expandable: false, parent: at });
    if (step.after.length) {
      const aOpen = !closed.has(afterKey(step));
      const a = rows.push({ t: 'after', key: afterKey(step), step, depth: 1, open: aOpen, expandable: true, parent: at }) - 1;
      if (aOpen) for (const n of step.after) walk(step, n, 2, a, true);
    }
  }
  return rows;
}

/** Fin de chronologie d'un pas : sa durée, ou la fin du dernier span s'il finit plus tard (branche après la réponse). */
export function stepRange(step: ShownStep): number {
  let end = step.durationMs;
  const visit = (n: TraceNode) => {
    end = Math.max(end, n.offsetMs + n.durationMs);
    n.children.forEach(visit);
  };
  step.tree.forEach(visit);
  step.after.forEach(visit);
  return Math.max(1, end);
}

/** Place d'une barre sur la chronologie du pas, en pour cent : début et largeur, largeur minimale visible. */
export function barOf(offsetMs: number, durationMs: number, range: number): { left: number; width: number } {
  const left = Math.min(99.4, Math.max(0, (offsetMs / range) * 100));
  const width = Math.max(0.6, Math.min(100 - left, (durationMs / range) * 100));
  return { left: Math.round(left * 100) / 100, width: Math.round(width * 100) / 100 };
}

/** Durée lisible : deux décimales sous 1 ms, une sous 100 ms, entière au-delà, secondes à partir de 10 s. */
export function msText(ms: number): string {
  const f = (n: number, d: number) => n.toFixed(d).replace('.', ',');
  if (ms >= 10000) return `${f(ms / 1000, 1)} s`;
  if (ms >= 100) return `${Math.round(ms)} ms`;
  if (ms >= 1) return `${f(ms, 1)} ms`;
  return `${f(ms, 2)} ms`;
}

const CLAUSES = ['SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY', 'LIMIT', 'OFFSET', 'VALUES', 'SET', 'RETURNING', 'ON CONFLICT', 'UNION ALL', 'UNION', 'INSERT INTO', 'UPDATE', 'DELETE FROM', 'WITH'];
const JOINS = ['LEFT OUTER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN', 'CROSS JOIN', 'JOIN'];

/**
 * Texte SQL mis en forme pour la lecture : une clause par ligne, jointures et conditions AND/OR en retrait.
 * Les chaînes entre apostrophes et les identifiants entre guillemets ne sont pas touchés.
 */
export function formatSql(text: string): string {
  const parts: { code: boolean; s: string }[] = [];
  const re = /'(?:[^']|'')*'|"(?:[^"]|"")*"/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parts.push({ code: true, s: text.slice(last, m.index) });
    parts.push({ code: false, s: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ code: true, s: text.slice(last) });
  const word = (w: string) => w.replace(/ /g, '\\s+');
  const clause = new RegExp(`(?<!\\b(?:DELETE|DO))\\s+(?=\\b(?:${CLAUSES.map(word).join('|')})\\b)`, 'gi');
  const join = new RegExp(`(?<!\\b(?:LEFT|RIGHT|INNER|FULL|CROSS|OUTER))\\s+(?=\\b(?:${JOINS.map(word).join('|')})\\b)`, 'gi');
  const cond = /\s+(?=\b(?:AND|OR)\b)/gi;
  let depth = 0;
  const out = parts
    .map((p) => {
      if (!p.code) return p.s;
      let s = p.s.replace(/\s+/g, ' ');
      // Les sous-requêtes entre parenthèses restent sur leur ligne : seules les clauses de premier niveau passent à la ligne.
      let res = '';
      let buf = '';
      const flush = () => {
        if (!buf) return;
        res += depth === 0 ? buf.replace(clause, '\n').replace(join, '\n  ').replace(cond, '\n  ') : buf;
        buf = '';
      };
      for (const ch of s) {
        if (ch === '(') {
          flush();
          depth++;
          res += ch;
        } else if (ch === ')') {
          flush();
          depth = Math.max(0, depth - 1);
          res += ch;
        } else buf += ch;
      }
      flush();
      s = res;
      return s;
    })
    .join('');
  return out
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l, i) => i > 0 || l.trim())
    .join('\n')
    .trim();
}

/** Endroit du code déclaré par un span : fichier, ligne, fonction (attributs code.* d'OpenTelemetry, anciens noms compris). */
export type CodeMark = { file?: string; line?: number; fn?: string };
export function codeMarkOf(node: Pick<TraceNode, 'attributes'>): CodeMark | null {
  const a = node.attributes;
  const str = (...keys: string[]) => keys.map((k) => a[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  const num = (...keys: string[]) => keys.map((k) => Number(a[k])).find((v) => Number.isInteger(v) && v > 0);
  const mark: CodeMark = { file: str('code.file.path', 'code.filepath'), line: num('code.line.number', 'code.lineno'), fn: str('code.function.name', 'code.function') };
  return mark.file || mark.fn ? mark : null;
}

/** Fichier du pas désigné par un chemin d'attribut : le plus long suffixe commun, par segments entiers, couvrant l'un des deux chemins. */
export function fileForPath<F extends { path: string }>(files: F[], path: string): F | undefined {
  const want = path.replace(/^\.?\//, '').split('/').filter(Boolean);
  let best: F | undefined;
  let score = 0;
  for (const f of files) {
    const have = f.path.split('/');
    let n = 0;
    while (n < want.length && n < have.length && want[want.length - 1 - n] === have[have.length - 1 - n]) n++;
    // Le chemin déclaré entier, ou le chemin du fichier sans son premier dossier (le projet) : pas un simple nom de fichier commun.
    const whole = n === want.length || n >= have.length - 1;
    if (whole && n > score) [best, score] = [f, n];
  }
  return score > 0 ? best : undefined;
}

/** Arrivée du code pour une ligne de la trace : le span lui-même, sinon son plus proche ancêtre qui la porte, sinon estimée. */
/** Arrivée du code ; `executed` est faux quand le fichier déclaré par un span n'est pas parmi les fichiers exécutés du pas. */
export type Arrival<F> = { file: F; line: number; fn?: string; source: 'span' | 'ancestor' | 'estimate'; via?: string; executed: boolean };

/**
 * Origine d'une arrivée, en texte : un fichier déclaré par le span hors des fichiers exécutés se dit à sa version du rejeu
 * quand le banc l'a relevée, à sa version actuelle sinon. `via` arrive déjà échappé.
 */
export function arrivalOrigin(a: Pick<Arrival<{ version: string }>, 'source' | 'executed' | 'file'>, via = ''): string {
  if (!a.executed) return `déclaré par le span, non exécuté dans ce pas · ${a.file.version ? `version du rejeu ${a.file.version.slice(0, 10)}` : 'version actuelle'}`;
  if (a.source === 'span') return 'arrivée du span';
  if (a.source === 'ancestor') return `arrivée de l'appel parent <span class="mono">${via}</span>`;
  return 'estimée : première ligne exécutée';
}

/**
 * Chemin complet, au sens des fichiers du pas, d'un fichier déclaré par un span mais absent de ces fichiers : le préfixe
 * est celui d'un fichier du pas qui partage le plus long dossier commun ; à défaut, `fallback` (le projet).
 */
export function declaredPath(files: { path: string }[], declared: string, fallback: string): string {
  const parts = declared.replace(/^\.?\//, '').split('/').filter(Boolean);
  for (let n = parts.length - 1; n > 0; n--) {
    for (let k = 0; k + n <= parts.length - 1; k++) {
      const dir = parts.slice(k, k + n).join('/');
      for (const f of files) {
        const at = f.path.startsWith(`${dir}/`) ? 0 : f.path.indexOf(`/${dir}/`) + 1;
        if (at > 0 || f.path.startsWith(`${dir}/`)) return `${f.path.slice(0, at)}${parts.slice(k).join('/')}`;
      }
    }
  }
  return fallback ? `${fallback}/${parts.join('/')}` : parts.join('/');
}

/** Langage de l'éditeur d'après l'extension. */
export function languageOfPath(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return ({ ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', sql: 'sql', json: 'json', html: 'html', css: 'css', md: 'markdown', yaml: 'yaml', yml: 'yaml' } as Record<string, string>)[ext] ?? 'plaintext';
}

/**
 * Arrivée du code pour une ligne de la trace : l'endroit déclaré par le span lui-même prime, même hors des fichiers
 * exécutés (`declared` fabrique alors le fichier) ; sinon celui du plus proche ancêtre ; sinon estimée.
 */
export function arrivalOf<F extends { path: string; side: string; lines: number[] }>(
  step: { tree: TraceNode[]; after: TraceNode[]; files: F[] },
  key: string | null,
  declared?: (path: string) => F | undefined,
): Arrival<F> | null {
  const chain = (nodes: TraceNode[], trail: TraceNode[]): TraceNode[] | null => {
    for (const n of nodes) {
      const here = [...trail, n];
      if (nodeKey(n) === key) return here;
      const found = chain(n.children, here);
      if (found) return found;
    }
    return null;
  };
  const path = key ? (chain(step.tree, []) ?? chain(step.after, [])) : null;
  if (path) {
    for (let i = path.length - 1; i >= 0; i--) {
      const mark = codeMarkOf(path[i]);
      if (!mark?.file) continue;
      const hit = fileForPath(step.files, mark.file);
      const file = hit ?? declared?.(mark.file);
      if (!file) continue;
      const line = mark.line ?? file.lines[0] ?? 1;
      return { file, line, ...(mark.fn ? { fn: mark.fn } : {}), source: i === path.length - 1 ? 'span' : 'ancestor', ...(i < path.length - 1 ? { via: path[i].name } : {}), executed: Boolean(hit) };
    }
  }
  const file = step.files.find((f) => f.side === 'server' && f.lines.length) ?? step.files.find((f) => f.lines.length);
  return file ? { file, line: file.lines[0], source: 'estimate', executed: true } : null;
}
