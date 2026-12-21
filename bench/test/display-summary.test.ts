import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeDefects, summaryText, type DefectRow } from '../src/display-summary.ts';
import { groupDefects } from '../src/response.ts';

const row = (run: number, journey: string, rule: string, width: number, element: string, label: string | null = null): DefectRow =>
  ({ run, journey, rule, title: rule === 'off-screen' ? 'Hors écran' : null, width, element, label, value: `v${width}` });

test('la synthèse compte un élément une fois quelles que soient ses largeurs et ses rejeux, avec les largeurs et les parcours', () => {
  const s = summarizeDefects([
    row(1, 'a', 'off-screen', 390, '#form'), row(1, 'a', 'off-screen', 768, '#form'), row(2, 'b', 'off-screen', 390, '#form'),
    row(2, 'b', 'off-screen', 390, 'button', 'Valider'), row(2, 'b', 'off-screen', 390, 'button', 'Annuler'), row(2, 'b', 'contrast', 1280, 'p'),
  ]);
  assert.equal(s.runs, 2);
  assert.equal(s.defects, 6);
  assert.deepEqual(s.rules.map((r) => [r.rule, r.elements, r.widths, r.journeys]), [['off-screen', 3, [390, 768], 2], ['contrast', 1, [1280], 1]]);
  assert.deepEqual(s.rules[0].items[0], { element: '#form', widths: [390, 768], journeys: ['a', 'b'], values: ['v390', 'v768'] });
  const text = summaryText(s).join('\n');
  assert.match(text, /^Défauts d'affichage · 2 rejeux · 6 défauts · 2 règles/);
  assert.match(text, /off-screen \(Hors écran\) · 3 éléments distincts · 2 parcours · 390, 768 px/);
  assert.match(text, /button « Annuler » : v390 · 390 px · b/);
  assert.match(summaryText(s, 1).join('\n'), /… 2 autres omis \(--json\)/);
});

test('les groupes d’affichage rendent tous leurs éléments sur demande, sinon trois et le nombre d’omis', () => {
  const defects = ['a', 'b', 'c', 'd', 'e'].map((element) => ({ rule: 'r', width: 390, element, value: 'x', step: 1 }));
  assert.deepEqual(groupDefects(defects).map((g) => [g.elements.length, g.more]), [[3, 2]]);
  assert.deepEqual(groupDefects(defects, Infinity).map((g) => [g.elements.length, g.more]), [[5, undefined]]);
});
