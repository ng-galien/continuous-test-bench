import type { Rules } from './config.ts';

/**
 * Cibles actionnables d'une page lues dans son arbre d'accessibilité (cadres imbriqués compris), telles que le banc les
 * désigne dans un pas : rôle et nom exact, ou libellé d'un champ ; cadre (rang dans l'arbre) hors de la page.
 */
export type Target = { role: string; name: string; frame?: number; nth?: number; action: Record<string, unknown> };

const clickable = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'gridcell', 'row', 'slider', 'spinbutton']);
const fillable = new Set(['textbox', 'searchbox']);
const selectable = new Set(['combobox', 'listbox']);

const line = /^(\s*)- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?/;

/** Cibles d'un arbre d'accessibilité, dans l'ordre de la page ; sans nom, un élément n'est pas désignable et n'est pas rendu. */
export function parseTargets(aria: string[]): Target[] {
  const out: Target[] = [];
  const frames: { indent: number; rank: number }[] = [];
  let rank = 0;
  for (const text of aria) {
    const m = line.exec(text);
    if (!m) continue;
    const indent = m[1]!.length;
    while (frames.length && indent <= frames[frames.length - 1]!.indent) frames.pop();
    const role = m[2]!;
    if (role === 'iframe') {
      frames.push({ indent, rank: ++rank });
      continue;
    }
    const name = m[3]?.replace(/\\(.)/g, '$1');
    if (!name) continue;
    const frame = frames.length ? frames[frames.length - 1]!.rank : undefined;
    const inFrame = frame !== undefined ? { frame } : {};
    let action: Record<string, unknown> | null = null;
    if (clickable.has(role)) action = { click: { role, name, ...inFrame } };
    else if (fillable.has(role)) action = { fill: { label: name, value: '…', ...inFrame } };
    else if (selectable.has(role)) action = { select: { label: name, option: '…', ...inFrame } };
    if (action) out.push({ role, name, ...inFrame, action });
  }
  return ranked(out);
}

/** Mot qui désigne le titre d'un bloc dépliable (`<summary>`) dans `click`, `hover` et `hold`. */
export const summaryRole = 'summary';

export const titleTargets = (names: readonly string[]): Target[] => ranked(names.filter(Boolean).map((name) => ({ role: summaryRole, name, action: { click: { role: summaryRole, name } } })));

/** Même rôle, même nom, même cadre : chacune reçoit son rang (nth), dans l'ordre de la page. */
function ranked(out: Target[]): Target[] {
  const seen = new Map<string, number>();
  const total = new Map<string, number>();
  const key = (t: Target) => `${t.role}|${t.name}|${t.frame ?? 0}`;
  for (const t of out) total.set(key(t), (total.get(key(t)) ?? 0) + 1);
  for (const t of out) {
    if ((total.get(key(t)) ?? 0) < 2) continue;
    const nth = (seen.get(key(t)) ?? 0) + 1;
    seen.set(key(t), nth);
    t.nth = nth;
    const verb = Object.keys(t.action)[0]!;
    t.action = { [verb]: { ...(t.action[verb] as object), nth } };
  }
  return out;
}

/** Cibles dont le rôle ou le nom contient le texte, sans tenir compte de la casse. */
export function filterTargets(targets: Target[], text: string | undefined): Target[] {
  const t = text?.trim().toLowerCase();
  return t ? targets.filter((x) => x.name.toLowerCase().includes(t) || x.role === t) : targets;
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!;
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = d[j]!;
      d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return d[b.length]!;
}

/** Les `n` cibles aux noms les plus proches du nom cherché, celles du même rôle d'abord. */
export function nearestTargets(targets: Target[], wanted: { role?: string; name: string }, n = 3): Target[] {
  const w = wanted.name.toLowerCase();
  const score = (t: Target) => {
    const name = t.name.toLowerCase();
    const contains = name.includes(w) || w.includes(name) ? 0 : 1;
    return [t.role === wanted.role ? 0 : 1, contains, distance(name, w) / Math.max(name.length, w.length, 1)];
  };
  return [...targets]
    .map((t) => ({ t, s: score(t) }))
    .sort((a, b) => a.s[0]! - b.s[0]! || a.s[1]! - b.s[1]! || a.s[2]! - b.s[2]!)
    .slice(0, n)
    .map((x) => x.t);
}

/** Texte des cibles proches pour un message d'erreur. */
export const nearestText = (targets: Target[]) => targets.map((t) => `${t.role} « ${t.name} »${t.frame ? ` (cadre ${t.frame})` : ''}`).join(', ');

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Nom d'une cible dont une partie est variable selon les règles volatiles du projet qui s'appliquent à l'arbre
 * d'accessibilité (mesure aria) : expression qui accepte toute valeur de ces parties, le reste exact ; null sans partie variable.
 */
export function volatileName(name: string, rules: Pick<Rules, 'volatile'> | undefined): RegExp | null {
  const spans: { from: number; to: number; pattern: string }[] = [];
  for (const rule of rules?.volatile ?? []) {
    if (rule.whole || !rule.measures.includes('aria')) continue;
    for (const m of name.matchAll(new RegExp(rule.pattern, 'g'))) {
      if (!m[0]) continue;
      const from = m.index!;
      const to = from + m[0].length;
      if (spans.some((s) => from < s.to && to > s.from)) continue;
      spans.push({ from, to, pattern: rule.pattern });
    }
  }
  if (!spans.length) return null;
  spans.sort((a, b) => a.from - b.from);
  let source = '^';
  let at = 0;
  for (const s of spans) {
    source += escape(name.slice(at, s.from)) + `(?:${s.pattern})`;
    at = s.to;
  }
  return new RegExp(source + escape(name.slice(at)) + '$');
}
