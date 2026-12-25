import { test } from 'node:test';
import assert from 'node:assert/strict';
import { halfWrittenRules, halfWrittenText, treatedValues } from '../src/compared-values.ts';
import type { Rules } from '../src/config.ts';
import type { Measures } from '../src/compare.ts';

/** Ce que le relecteur d'une proposition lit : valeur remplacée puis comparée, ligne écartée, règle écrite pour une mesure sur deux. */

const rules = {
  version: 1,
  volatile: [
    { name: 'heure', pattern: '\\d{2}:\\d{2}', measures: ['aria'] },
    { name: 'temps', pattern: 'Météo .*', measures: ['aria', 'text'], whole: true },
  ],
  budgets: {},
} as unknown as Rules;
const measures: Measures = { url: '/', aria: ['- text: Météo 12 °C à 10:20', '- text: Lever 08:41'], text: ['Météo 12 °C à 10:20', 'Lever 08:41'], pageHeight: 0, network: [], console: [], durationMs: 0 };

test('une ligne écartée est dite écartée, une valeur remplacée est dite comparée', () => {
  assert.deepEqual(treatedValues(measures, () => rules, rules, {}, []), [
    { measure: 'aria', value: '- text: Météo 12 °C à 10:20', asCompared: '', rules: ['temps'], leftOut: true },
    { measure: 'aria', value: '- text: Lever 08:41', asCompared: '- text: Lever ⟨heure⟩', rules: ['heure'] },
    { measure: 'text', value: 'Météo 12 °C à 10:20', asCompared: '', rules: ['temps'], leftOut: true },
  ]);
});

test('une règle écrite pour l’arbre seul est signalée avec la ligne de texte qu’elle laisse en écart', () => {
  const [half, ...others] = halfWrittenRules(measures, rules);
  assert.deepEqual(others, []);
  assert.deepEqual(half, { rule: 'heure', written: 'aria', other: 'text', example: 'Lever 08:41' });
  assert.match(halfWrittenText(half!), /règle « heure » écrite pour aria seulement.*ajoutez "text"/);
  const both = { ...rules, volatile: rules.volatile.map((rule) => ({ ...rule, measures: ['aria', 'text'] })) } as Rules;
  assert.deepEqual(halfWrittenRules(measures, both), []);
});
