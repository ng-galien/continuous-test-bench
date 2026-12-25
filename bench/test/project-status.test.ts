import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStatus, standingOf, statusText, type LastRun } from '../src/project-status.ts';

const run = (journey: string, id: number | null, outcome: string | null, over: Partial<LastRun> = {}): LastRun => ({
  journey, run: id, outcome, error: null, state: 'w', trigger: 'change', requestedBy: null, finishedAt: null, ...over,
});
const added = (r: number, ordinal: number, value: string) => ({ run: r, ordinal, measure: 'body', class: 'strict', kind: 'added', reference: null, observed: value });

test('le code rejoué se lit contre le commit courant et le dossier de travail', () => {
  const code = { head: 'h', working: 'w' };
  assert.equal(standingOf('h', code), 'commit');
  assert.equal(standingOf('w', code), 'uncommitted');
  assert.equal(standingOf('x', code), 'stale');
  assert.equal(standingOf(null, code), 'unknown');
  assert.equal(standingOf('w', { head: null, working: 'w' }), 'unknown');
  assert.equal(standingOf('h', { head: 'h', working: 'h' }), 'commit');
});

test('bilan : comptes, premier pas fautif, cause et causes partagées', () => {
  const last = [
    run('a', 1, 'clean'),
    run('b', 2, 'deviations'),
    run('c', 3, 'deviations', { state: 'h' }),
    run('d', 4, 'failed', { trigger: 'agent', requestedBy: 'ctb replay (ligne de commande)' }),
    run('e', 5, 'error', { error: 'application arrêtée' }),
    run('f', null, null),
  ];
  const deviations = [added(2, 3, 'token.ignored_scopes: []'), added(2, 2, 'token.scope: "x"'), added(3, 1, 'token.ignored_scopes: []')];
  const failed = [{ run: 4, ordinal: 2, action: { goto: '/x' }, error: 'locator.click: Timeout 4999ms exceeded.' }];
  const s = buildStatus('boutique', last, deviations, failed, { head: 'h', working: 'w' });
  assert.deepEqual(s.counts, { active: 6, clean: 1, deviations: 2, failed: 1, error: 1, never: 1 });
  assert.deepEqual(s.never, ['f']);
  const b = s.failing.find((f) => f.journey === 'b')!;
  assert.equal(b.step, 2);
  assert.equal(b.cause, 'body ajouté : « token.scope: "x" » (2 écarts)');
  assert.equal(b.standing, 'uncommitted');
  assert.equal(s.failing.find((f) => f.journey === 'c')!.standing, 'commit');
  assert.equal(s.failing.find((f) => f.journey === 'd')!.step, 2);
  assert.match(s.failing.find((f) => f.journey === 'd')!.cause, /Timeout 4999ms/);
  assert.equal(s.failing.find((f) => f.journey === 'e')!.cause, 'application arrêtée');
  assert.deepEqual(s.shared, [{ cause: 'body ajouté : « token.ignored_scopes: [] »', journeys: ['b', 'c'], alike: 0 }]);
  assert.equal(s.uncommitted, 3);
  assert.deepEqual(s.measuredElsewhere, []);
  const measured = buildStatus('p', [run('a', 1, 'clean', { measuredState: 'w' }), run('b', 2, 'clean', { measuredState: 'old' }), run('c', 3, 'clean', { measuredState: null })], [], [], { head: 'h', working: 'w' });
  assert.deepEqual(measured.measuredElsewhere, ['b']);
  assert.match(statusText(measured).join('\n'), /Mesure de couverture à une autre version que le code en service : 1 parcours \(b\)/);
  const cut = statusText({ ...measured, interrupted: [{ run: 10304, journey: 'api-catalogue-partage@carole', error: 'banc arrêté pendant le rejeu' }] }).join('\n');
  assert.match(cut, /Rejeux interrompus, état de l'application peut-être modifié ; reprise : ctb app restart p\n {2}api-catalogue-partage@carole · rejeu 10304 · banc arrêté pendant le rejeu/);
  const text = statusText(s).join('\n');
  assert.match(text, /^boutique · 6 parcours actifs : 1 propre, 2 en écart, 1 en échec, 1 en erreur, 1 jamais rejoué ; 3 non propres sur l'arbre non commité/);
  assert.match(text, /b · rejeu 2 · écart au pas 2 · arbre non commité · demandé par change/);
  assert.match(text, /body ajouté : « token.ignored_scopes: \[\] » : 2 parcours\n    b, c/);
});

test('un écart sans mesure en écart vient des défauts d’affichage ; les causes aux mêmes parcours se regroupent', () => {
  const last = [run('a', 1, 'deviations'), run('b', 2, 'deviations')];
  const display = [
    { run: 1, ordinal: 1, rule: 'text-size', n: 3 },
    { run: 1, ordinal: 1, rule: 'touch-target', n: 1 },
    { run: 2, ordinal: 2, rule: 'text-size', n: 1 },
    { run: 2, ordinal: 2, rule: 'touch-target', n: 1 },
  ];
  const s = buildStatus('atelier', last, [], [], { head: null, working: null }, display);
  assert.equal(s.failing[0].cause, "4 défauts d'affichage : text-size, touch-target");
  assert.equal(s.failing[1].step, 2);
  assert.deepEqual(s.shared, [{ cause: 'affichage : text-size', journeys: ['a', 'b'], alike: 1 }]);
});
