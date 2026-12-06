import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDescription, declaredDescription } from '../src/journey-description.ts';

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
