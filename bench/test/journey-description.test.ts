import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDescription, checkDescription, declaredDescription } from '../src/journey-description.ts';

const intent = "Pour retrouver une opération, l'utilisateur cherche son libellé dans le journal";

test('un parcours nominal porte une phrase et un libellé par pas', () => {
  assert.deepEqual(checkDescription({ nature: 'nominal', intent, labels: ['Ouvrir le journal', 'Saisir « Pharmacie »'] }, 2), {
    nature: 'nominal',
    intent,
    labels: ['Ouvrir le journal', 'Saisir « Pharmacie »'],
  });
  assert.throws(() => checkDescription({ nature: 'nominal', labels: ['a', 'b'] }, 2), /une phrase/);
  assert.throws(() => checkDescription({ nature: 'nominal', intent, labels: ['a'] }, 2), /sans libellé : pas 2/);
  assert.throws(() => checkDescription({ nature: 'nominal', intent, labels: ['a', ' '] }, 2), /sans libellé : pas 2/);
});

test('un autre parcours admet phrase et libellés facultatifs, jamais un libellé en trop', () => {
  assert.deepEqual(checkDescription({ nature: 'other' }, 2), { nature: 'other', intent: null, labels: [null, null] });
  assert.deepEqual(checkDescription({ nature: 'other', labels: ['a'] }, 2).labels, ['a', null]);
  assert.throws(() => checkDescription({ nature: 'other', labels: ['a', 'b', 'c'] }, 2), /3 libellés pour un parcours de 2 pas/);
  assert.throws(() => checkDescription({ nature: 'autre' }, 2), /nominal ou other/);
});

test('une proposition sans nature : other pour un parcours nouveau, reprise au même nombre de pas', () => {
  assert.equal(declaredDescription({}, null, 3).nature, 'other');
  const existing = { nature: 'nominal' as const, intent, step_labels: ['a', 'b'], steps: 2 };
  assert.deepEqual(declaredDescription({}, existing, 2), { nature: 'nominal', intent, labels: ['a', 'b'] });
  assert.throws(() => declaredDescription({}, existing, 3), /passe de 2 à 3 pas : déclarez les libellés des 3 pas/);
  assert.deepEqual(declaredDescription({ labels: ['x', 'y', 'z'] }, existing, 3).labels, ['x', 'y', 'z']);
  assert.deepEqual(declaredDescription({ nature: 'other' }, existing, 3), { nature: 'other', intent, labels: [null, null, null] });
});

/** Base minimale : un parcours nominal de 2 pas, ses mises à jour et ses événements. */
function fakePool() {
  const journey = { id: 7, nature: 'nominal', intent: intent as string | null, step_labels: ['Ouvrir le journal', 'Chercher'] as (string | null)[], steps: 2 };
  const events: any[] = [];
  return {
    journey,
    events,
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('select id, nature')) return { rows: [{ ...journey }] };
      if (sql.startsWith('update journey')) {
        Object.assign(journey, { nature: params[1], intent: params[2], step_labels: JSON.parse(params[3] as string) });
        return { rows: [] };
      }
      if (sql.startsWith('insert into loop_event')) {
        events.push(params[6]);
        return { rows: [] };
      }
      throw new Error(`requête inattendue : ${sql}`);
    },
  };
}

test('repasser un parcours en other : intent null ou vide efface la phrase, un libellé null ou vide efface ce libellé', async () => {
  for (const cleared of [null, '', '  ']) {
    const pool = fakePool();
    await applyDescription(pool as any, 1, 'chercher', { nature: 'other', intent: cleared, labels: ['Ouvrir le journal', cleared] }, 'essai', 'jsonrpc');
    assert.deepEqual({ nature: pool.journey.nature, intent: pool.journey.intent, labels: pool.journey.step_labels }, { nature: 'other', intent: null, labels: ['Ouvrir le journal', null] });
    assert.deepEqual(pool.events[0].previous, { nature: 'nominal', intent });
    assert.equal(pool.events[0].intent, null);
  }
  const kept = fakePool();
  await applyDescription(kept as any, 1, 'chercher', { nature: 'other' }, 'essai', 'api');
  assert.equal(kept.journey.intent, intent, 'intent absent : la phrase courante reste');
  const nominal = fakePool();
  await assert.rejects(applyDescription(nominal as any, 1, 'chercher', { nature: 'nominal', intent: null }, 'essai', 'api'), /une phrase/);
  await assert.rejects(applyDescription(nominal as any, 1, 'chercher', { nature: 'nominal', labels: ['a', null] }, 'essai', 'api'), /sans libellé : pas 2/);
  assert.equal(nominal.journey.intent, intent);
});
