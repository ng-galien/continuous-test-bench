import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingReason, withPending } from '../src/review.ts';

const pool = (breaches: unknown[], display: unknown[]) => ({
  query: async (sql: string) => ({ rows: sql.includes('breaches') ? breaches : sql.includes('display') ? display : [] }),
}) as any;

test('une proposition en attente dit pourquoi et la commande suivante', async () => {
  const invariant = await pendingReason(pool([{ ordinal: 2, kind: 'console-error', observed: ['TypeError: x is undefined'] }], []), 41, 9);
  assert.match(invariant.reason, /invariant global violé.*pas 2 : TypeError: x is undefined/);
  assert.equal(invariant.next, 'corrigez puis réenregistrez le parcours ; détail : ctb proposal 41');
  assert.equal(invariant.hold, 'activation');

  const display = await pendingReason(pool([], [{ rule: 'text-size', n: 3, steps: [1, 2] }, { rule: 'touch-target', n: 1, steps: [2] }]), 41, 9);
  assert.equal(display.reason, "4 défauts d'affichage, aucun admis pour activer : text-size 3 (pas 1, 2) ; touch-target 1 (pas 2)");
  assert.match(display.next, /^ctb proposal 41/);
  assert.equal(display.hold, 'display');

  const asked = await pendingReason(pool([], []), 41, 9, true);
  assert.equal(asked.reason, 'proposition seule demandée (proposeOnly) : validation attendue');
  assert.equal(asked.next, 'ctb validate 41 --by "<nom>" --reason "<raison>"');
  assert.equal(asked.hold, 'validation');
});

test('l’invitation à valider disparaît quand la proposition ne peut pas s’activer', () => {
  const reply = { proposal: 41, status: 'pending', validation: 'En attente de l’autorité' };
  assert.equal('validation' in withPending(reply, { hold: 'display', reason: 'r', next: 'corrigez' }), false);
  assert.equal((withPending(reply, { hold: 'validation', reason: 'r', next: 'ctb validate 41' }) as { validation?: string }).validation, 'En attente de l’autorité');
});
