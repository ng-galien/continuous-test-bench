import { bodyEntries, isBlobRequest, mask, variablesIn, type Measures, type Variables } from './compare.ts';
import type { Rules } from './config.ts';
import { livingRules } from './living.ts';

/** Ce que la comparaison fait de chaque valeur mesurée d'un pas, dit au relecteur : remplacée avant d'être comparée, ou écartée. */

export type ComparedValue = { measure: string; value: string; asCompared: string; rules: string[]; leftOut?: true };

/** Valeurs qu'une règle ou une variable touche ; `rulesOf` rend les règles qui valent pour cette valeur. */
export function treatedValues(measures: Measures, rulesOf: (value: string) => Rules, rules: Rules, variables: Variables, captured: string[], withBody = true): ComparedValue[] {
  const treated = (measure: string, values: string[]): ComparedValue[] => {
    const living = livingRules(values, measure, rules);
    return values.flatMap((value, i): ComparedValue[] => {
      const rule = living[i];
      if (rule) return [{ measure, value, asCompared: '', rules: [rule], leftOut: true }];
      const masked = mask(value, measure, rulesOf(value), variables, captured);
      const applied = [...variablesIn(value, measure, variables, captured).map((name) => '${' + name + '}'), ...masked.rules];
      return applied.length ? [{ measure, value, asCompared: masked.masked, rules: applied }] : [];
    });
  };
  return [
    ...treated('url', [measures.url]),
    ...treated('aria', measures.aria),
    ...treated('text', measures.text),
    ...treated('network', measures.network.filter((entry) => !isBlobRequest(entry)).map((entry) => entry.path)),
    ...measures.network.filter(isBlobRequest).map((entry): ComparedValue => ({ measure: 'network', value: entry.path, asCompared: '', rules: ['adresse blob: de la page'], leftOut: true })),
    ...(withBody ? treated('body', bodyEntries(measures.http?.body).map((entry) => `${entry.path}: ${entry.value}`)) : []),
  ];
}

const twin = { aria: 'text', text: 'aria' } as const;

export type HalfWrittenRule = { rule: string; written: string; other: string; example: string };

export const halfWrittenText = ({ rule, written, other, example }: HalfWrittenRule): string =>
  `règle « ${rule} » écrite pour ${written} seulement : elle trouve aussi en ${other} « ${example} », comparé tel quel ; ajoutez "${other}" à ses mesures`;

/**
 * Règle écrite pour l'arbre seul (ou pour le texte seul) alors que l'autre mesure porte la même valeur : le rejeu la
 * dirait en écart. Une entrée par règle, avec sa première ligne en exemple.
 */
export function halfWrittenRules(measures: Pick<Measures, 'aria' | 'text'>, rules: Pick<Rules, 'volatile'>): HalfWrittenRule[] {
  return (['aria', 'text'] as const).flatMap((written) => {
    const other = twin[written];
    const living = livingRules(measures[other], other, rules);
    const compared = measures[other].filter((_, i) => !living[i]);
    const covered = rules.volatile.filter((rule) => !rule.whole && rule.measures.includes(other)).map((rule) => new RegExp(rule.pattern));
    return rules.volatile
      .filter((rule) => rule.measures.includes(written) && !rule.measures.includes(other))
      .flatMap(({ name, pattern }) => {
        const example = compared.find((line) => new RegExp(pattern).test(line) && !covered.some((other) => other.test(line)));
        return example === undefined ? [] : [{ rule: name, written, other, example: example.trim() }];
      });
  });
}
