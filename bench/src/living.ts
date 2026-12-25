import type { Rules } from './config.ts';

/**
 * Contenu vivant d'une page : lignes de l'arbre ou du texte, requêtes et messages de console qu'une règle `whole` écarte
 * de la comparaison, parce que leur présence même change d'un passage à l'autre (navires d'une carte, tuiles, flux).
 */

type Volatile = Pick<Rules, 'volatile'>;

const wholeRules = (rules: Volatile | undefined, measure: string) => (rules?.volatile ?? []).filter((rule) => rule.whole === true && rule.measures.includes(measure));

/** Nom de la règle qui dit vivante cette valeur entière ; null sans règle. */
export function livingRule(value: string, measure: string, rules: Volatile | undefined): string | null {
  return wholeRules(rules, measure).find((rule) => new RegExp(rule.pattern).test(value))?.name ?? null;
}

export type Living = { kept: string[]; left: Map<string, number> };

const depthOf = (line: string): number => line.length - line.trimStart().length;

/** Pour chaque ligne, la règle qui l'écarte ; dans un arbre, une ligne vivante emporte ses descendants. */
export function livingRules(lines: string[], measure: string, rules: Volatile | undefined): (string | null)[] {
  if (!wholeRules(rules, measure).length) return lines.map(() => null);
  let zone: { depth: number; rule: string } | undefined;
  return lines.map((line) => {
    if (zone && (measure !== 'aria' || depthOf(line) <= zone.depth)) zone = undefined;
    const rule = zone?.rule ?? livingRule(line, measure, rules);
    if (rule !== null) zone ??= { depth: depthOf(line), rule };
    return rule;
  });
}

/** Lignes à comparer, et nombre de lignes écartées par règle. */
export function withoutLiving(lines: string[], measure: string, rules: Volatile | undefined): Living {
  const left = new Map<string, number>();
  const applied = livingRules(lines, measure, rules);
  for (const rule of applied) if (rule !== null) left.set(rule, (left.get(rule) ?? 0) + 1);
  return { kept: lines.filter((_, i) => applied[i] === null), left };
}

/** Ce qu'une comparaison a écarté, par règle : lignes de la référence et lignes observées. */
export function leftOut(measure: string, reference: Living, observed: Living): { measure: string; rules: string[]; reference: string; observed: string }[] {
  const names = new Set([...reference.left.keys(), ...observed.left.keys()]);
  return [...names].map((name) => ({ measure, rules: [name], reference: `${reference.left.get(name) ?? 0} vivant(s)`, observed: `${observed.left.get(name) ?? 0} vivant(s)` }));
}
