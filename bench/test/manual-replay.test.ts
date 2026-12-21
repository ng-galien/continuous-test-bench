import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exitCodeOf, nearNames, productLine, productSummary, replayCapOf, replayText, unknownJourney, waitsForPlace, type ProductReplay } from '../src/manual-replay.ts';

const journeys = [
  { name: 'creation-livre', project: 'bibliotheque' },
  { name: 'recherche-titre', project: 'bibliotheque' },
  { name: 'notes-suppression@lecteur', project: 'carnets' },
];

test('un nom inconnu proche donne les noms proches', () => {
  assert.deepEqual(nearNames('creation-livr', journeys.map((j) => j.name)), ['creation-livre']);
  assert.deepEqual(nearNames('notes-suppression', journeys.map((j) => j.name)), ['notes-suppression@lecteur']);
  assert.equal(unknownJourney('recherche-titr', journeys), 'Parcours inconnu : recherche-titr. Noms proches : recherche-titre.');
});

test('un nom inconnu sans voisin donne la liste des parcours', () => {
  assert.equal(
    unknownJourney('tout-autre-chose', journeys, 'bibliotheque'),
    'Parcours inconnu dans bibliotheque : tout-autre-chose. Parcours inscrits : creation-livre, notes-suppression@lecteur, recherche-titre.',
  );
});

test('un refus de plafond de rejeux se reconnaît, avec son plafond', () => {
  const bench = 'Plafond du banc atteint : 4 rejeux en cours pour un plafond de 4, 2 détenteurs (a : 3, b : 1). Attendez la fin d\'un rejeu en cours.';
  const mission = 'Plafond de la mission 3 atteint (limite « rejeux: 1 ») : 1 rejeu en cours pour un plafond de 1, 1 détenteur (m : 1). Attendez la fin d\'un rejeu en cours.';
  const zero = 'Plafond du banc atteint : 0 rejeu en cours pour un plafond de 0, 0 détenteur. Attendez la fin d\'un rejeu en cours.';
  assert.equal(replayCapOf(bench), 4);
  assert.equal(replayCapOf(mission), 1);
  assert.equal(waitsForPlace(bench), true);
  assert.equal(waitsForPlace(zero), false);
  assert.equal(waitsForPlace('Le parcours creation-livre n\'a pas de référence validée.'), false);
  assert.equal(waitsForPlace('Plafond du banc atteint : 2 sessions ouvertes pour un plafond de 2, 1 détenteur (a : 2). Fermez ou proposez une session avant d\'en ouvrir une autre.'), false);
});

const clean = { journey: 'creation-livre', run: 41, outcome: 'clean', runs: [{ journey: 'creation-livre', run: 41, outcome: 'clean', deviationCount: 0, deviations: [] }] };
const deviant = {
  journey: 'recherche-titre',
  run: 42,
  outcome: 'deviations',
  runs: [{
    journey: 'recherche-titre',
    run: 42,
    outcome: 'deviations',
    deviationCount: 2,
    deviations: [{ ids: [7, 8], steps: [2], measure: 'text', class: 'contenu', kind: 'changed', reference: 'Dune', observed: 'Dune II', changedFunctions: [{ file: 'server/books.ts', function: 'search' }] }],
  }],
};

test('le texte d\'un rejeu propre donne son issue, son numéro et sa durée', () => {
  assert.deepEqual(replayText(clean, 'bibliotheque', 1234), ['creation-livre · bibliotheque · propre · rejeu 41 · 1234 ms']);
});

test('le texte d\'un rejeu en écart nomme ses écarts regroupés', () => {
  assert.deepEqual(replayText(deviant, 'bibliotheque', 900), [
    'recherche-titre · bibliotheque · en écart · rejeu 42 · 900 ms · 2 écarts',
    '  écarts 7, 8, pas 2 : text, contenu, changed',
    '     avant : Dune',
    '     après : Dune II',
    '     fonctions modifiées exécutées : server/books.ts : search',
    '  détail : ctb run 42',
  ]);
});

test('le bilan d\'un produit compte les issues ; code 0 quand tous sont propres', () => {
  const ok: ProductReplay = { journey: 'creation-livre', project: 'bibliotheque', ms: 1000, waitedMs: 0, reply: clean };
  const waited: ProductReplay = { ...ok, waitedMs: 12400 };
  const bad: ProductReplay = { journey: 'recherche-titre', project: 'bibliotheque', ms: 900, waitedMs: 0, reply: deviant };
  const refused: ProductReplay = { journey: 'tri', project: 'bibliotheque', ms: 5, waitedMs: 0, refused: 'Le parcours tri n\'a pas de référence validée.' };
  assert.match(productLine(waited), /propre .*rejeu 41 .* place attendue 12 s$/);
  assert.match(productLine(refused), /refusé : Le parcours tri n'a pas de référence validée\.$/);
  assert.equal(exitCodeOf([ok, waited]), 0);
  assert.equal(exitCodeOf([ok, bad]), 1);
  assert.equal(exitCodeOf([ok, refused]), 1);
  assert.equal(productSummary('bibliotheque', [ok, bad, refused]), 'bibliotheque : 3 parcours, 1 propre, 1 en écart, 1 en erreur ou refusé');
});
