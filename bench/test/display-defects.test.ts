import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureDisplay, displayLines, proposalDisplayLines } from '../src/display-defects.ts';

test('une proposition montre ses défauts d’affichage comme ctb run : par règle et largeur, avec leurs pas, sans les indicateurs', async () => {
  const defect = (element: string, extra = {}) => ({ rule: 'covered-target', width: 390, input: 'doigt', expected: 'à découvert', element, value: 'par #toast', ...extra });
  const rows = [
    { ordinal: 5, display: { defects: [defect('button « Écrire »'), defect('a', { severity: 'indicator' })] } },
    { ordinal: 10, display: { defects: [defect('button « Écrire »')] } },
    { ordinal: 11, display: null },
  ];
  const pool = { query: async () => ({ rows }) } as any;
  const d: any = await captureDisplay(pool, 1);
  assert.equal(d.displayDefectCount, 2);
  assert.deepEqual(displayLines(d.display, d.displayDefectCount, '--full'), [
    "Défauts d'affichage (2), par règle et largeur :",
    '  covered-target · 390 px · doigt · 1 élément · attendu à découvert',
    '    button « Écrire » : par #toast · pas 5, 10',
  ]);
  assert.deepEqual(await captureDisplay({ query: async () => ({ rows: [{ ordinal: 1, display: { defects: [] } }] }) } as any, 1), {});
});

test('ctb proposal dit que les défauts d’affichage retiennent la proposition, puis la commande suivante', () => {
  const display = [{ rule: 'overlap', width: 1100, input: 'souris', count: 1, expected: 'aucun recouvrement', elements: [{ element: 'button « Cancel »', value: '28 × 15 px', detail: 'avec span', steps: [10] }] }];
  const held = { hold: 'display' as const, reason: "1 défaut d'affichage, aucun admis pour activer : overlap 1 (pas 10)", next: "ctb proposal 402 pour les éléments ; corrigez l'affichage puis réenregistrez" };
  assert.deepEqual(proposalDisplayLines({ display, displayDefectCount: 1, pending: held }, '--full'), [
    "Défauts d'affichage (1), aucun admis pour activer : ils retiennent la proposition, par règle et largeur :",
    '  overlap · 1100 px · souris · 1 élément · attendu aucun recouvrement',
    '    button « Cancel » : 28 × 15 px (avec span) · pas 10',
    "Ensuite : ctb proposal 402 pour les éléments ; corrigez l'affichage puis réenregistrez",
  ]);
  assert.deepEqual(proposalDisplayLines({ pending: { hold: 'validation', reason: 'validation attendue', next: 'ctb validate 402' } }, '--full'), ['En attente : validation attendue', 'Ensuite : ctb validate 402']);
  assert.deepEqual(proposalDisplayLines({ display, displayDefectCount: 1 }, '--full')[0], "Défauts d'affichage (1), par règle et largeur :");
});
