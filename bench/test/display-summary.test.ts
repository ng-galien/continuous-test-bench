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
  assert.match(text, /^Synthèse des 2 rejeux, sans rejouer · 2 avec défauts · 6 défauts · 2 règles/);
  assert.match(text, /off-screen \(Hors écran\) · 3 éléments distincts · 2 parcours · 390, 768 px/);
  assert.match(text, /button « Annuler » : v390 · 390 px · b/);
  assert.match(summaryText(s, 1).join('\n'), /… 2 autres omis \(--json\)/);
});

test('les groupes d’affichage rendent tous leurs éléments sur demande, sinon trois et le nombre d’omis', () => {
  const defects = ['a', 'b', 'c', 'd', 'e'].map((element) => ({ rule: 'r', width: 390, element, value: 'x', step: 1 }));
  assert.deepEqual(groupDefects(defects).map((g) => [g.elements.length, g.more]), [[3, 2]]);
  assert.deepEqual(groupDefects(defects, Infinity).map((g) => [g.elements.length, g.more]), [[5, undefined]]);
});

test('la synthèse dit sa période, compte les rejeux propres et explique un résultat vide', () => {
  const from = new Date(2026, 11, 21, 14, 2).toISOString();
  const to = new Date(2026, 11, 21, 17, 40).toISOString();
  const clean = summarizeDefects([row(3, 'a', 'off-screen', 390, '#x')], { runs: [1, 2, 3], from, to, journeys: 4, without: ['d'] });
  assert.deepEqual([clean.runs, clean.runsWithDefects], [3, 1]);
  const text = summaryText(clean).join('\n');
  assert.match(text, /^Synthèse des 3 rejeux du 21\/12 14:02 au 21\/12 17:40, sans rejouer · 1 avec défauts · 1 défaut · 1 règle/);
  assert.match(text, /sans rejeu depuis leur référence : d/);
  assert.match(summaryText(summarizeDefects([], { runs: [1], from, to })).join('\n'), /^Synthèse de 1 rejeu .*· aucun défaut$/);
  assert.match(summaryText(summarizeDefects([], { runs: [], from: null, to: null, journeys: 5 }))[0], /aucun des 5 parcours de navigateur n'a de rejeu fini contre sa référence active/);
  assert.match(summaryText(summarizeDefects([], { runs: [], from: null, to: null, journeys: 0 }))[0], /aucun parcours de navigateur avec une référence active/);
});
