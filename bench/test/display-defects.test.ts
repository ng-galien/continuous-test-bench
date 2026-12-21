import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureDisplay, displayLines } from '../src/display-defects.ts';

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
