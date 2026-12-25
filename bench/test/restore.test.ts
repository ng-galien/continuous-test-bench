import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type pg from 'pg';
import { loadProject } from '../src/config.ts';
import { initProject } from '../src/settings/init.ts';
import { projectBrowser } from '../src/playwright-projection.ts';
import { inheritedRestoreRefusal, restoreAtProposal, restoreFrom, restoreText, setRestore, stepsToRestore } from '../src/restore.ts';
import { restoreLine, restoreState } from '../src/run-reading.ts';
import { validateJourney, type JourneyDefinition } from '../src/common.ts';

const actions = [{ goto: '/a' }, { goto: '/b' }, { goto: '/c' }, { goto: '/d' }] as any[];
const steps = [1, 2, 3, 4].map((ordinal) => ({ ordinal }));

test('les derniers pas de remise en état sont joués après l’arrêt, à partir du premier d’entre eux', () => {
  assert.equal(restoreFrom({ actions }), null);
  assert.equal(restoreFrom({ actions, restore: 2 }), 3);
  assert.deepEqual(stepsToRestore(steps, 3, 1).map((s) => s.ordinal), [3, 4]);
  assert.deepEqual(stepsToRestore(steps, 3, 3).map((s) => s.ordinal), [4]);
  assert.deepEqual(stepsToRestore(steps, null, 1), []);
  assert.deepEqual(stepsToRestore(steps, 3, 0), []);
  assert.equal(restoreText({ actions, restore: 2 }), 'remise en état : pas 3 à 4, toujours joués');
  assert.equal(restoreText({ actions, restore: 1 }), 'remise en état : pas 4, toujours joué');
  assert.equal(validateJourney({ name: 'x', title: 'X', variables: {}, actions, restore: 2 }), true);
  assert.equal(validateJourney({ name: 'x', title: 'X', variables: {}, actions, restore: 0 }), false);
});

test('ctb run dit si la remise en état a été jouée après l’échec', () => {
  const run = (o: string[]) => o.map((outcome, i) => ({ step: i + 1, outcome: outcome as 'done' | 'failed' | 'not-played' }));
  const after = restoreState(3, run(['failed', 'not-played', 'done', 'done']), 1);
  assert.equal(restoreLine(after), "Remise en état (pas 3 à 4) : jouée après l'échec");
  assert.equal(restoreLine(restoreState(3, run(['done', 'done', 'done', 'done']), null)), 'Remise en état (pas 3 à 4) : jouée');
  assert.equal(restoreLine(restoreState(3, run(['done', 'not-played', 'done', 'not-played']), null)), "Remise en état (pas 3 à 4) : jouée en partie (pas 3) après l'échec");
  assert.equal(restoreLine(restoreState(3, run(['done', 'failed', 'not-played', 'not-played']), 2)), 'Remise en état (pas 3 à 4) : non jouée');
});

test('la pose vérifie le nombre de pas et garde le reste de la définition', async () => {
  let saved: any;
  const pool = {
    query: async (sql: string, p: unknown[]) => {
      if (sql.startsWith('select')) return { rows: [{ id: 7, definition: { name: 'x', title: 'X', variables: {}, actions } }] };
      if (sql.startsWith('update')) saved = p[1];
      return { rows: [] };
    },
  } as unknown as pg.Pool;
  const set = await setRestore(pool, { id: 1, name: 'atelier' }, 'x', 2, 'agent');
  assert.equal(set.text, 'remise en état : pas 3 à 4, toujours joués');
  assert.equal(saved.restore, 2);
  assert.equal(saved.actions.length, 4);
  await assert.rejects(setRestore(pool, { id: 1, name: 'atelier' }, 'x', 4, 'agent'), /au moins un pas doit la précéder/);
});

test('la projection Playwright joue la remise en état après un échec, puis rend cet échec', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initProject(dir, { port: 4690 });
  const measures = { url: 'http://127.0.0.1:4690/a', aria: ['- main'], text: ['A'], console: [], network: [] };
  const db = {
    async query(sql: string) {
      if (sql.includes('c.variables')) return { rows: [{ variables: {}, spec: {}, account: null, restore: 1 }] };
      return { rows: actions.slice(0, 3).map((action, i) => ({ ordinal: i + 1, action, measures })) };
    },
  } as unknown as pg.PoolClient;
  const { text } = await projectBrowser(db, { name: 'reglage', reference: 1 }, loadProject(dir));
  assert.match(text, /let failure: unknown;\n  try \{\n    await runner\.step\(1,/);
  assert.match(text, /\} catch \(error\) \{\n    failure = error;\n  \}\n  if \(failure === undefined\) \{\n    await runner\.step\(3,/);
  assert.match(text, /\} else \{\n    try \{\n      await runner\.step\(3,[\s\S]*\} catch \{\}\n    throw failure;\n  \}\n\}\);/);
  assert.equal(text.match(/runner\.step\(2,/g)?.length, 1);
});

test('une remise en état déclarée à la proposition est refusée avec les numéros si elle dépasse les pas ou change de cible', () => {
  const now = [{ goto: '/a' }, { goto: '/b' }, { click: { role: 'button', name: 'Remettre' } }] as any[];
  assert.match(restoreAtProposal(3, now, null)!, /restore 3 sur un parcours de 3 pas les prend tous ; au moins un pas doit la précéder \(restore de 1 à 2\)/);
  assert.match(restoreAtProposal(5, now, null)!, /dépasse ses pas/);
  assert.equal(restoreAtProposal(1, now, null), null, 'pas de référence précédente');
  assert.equal(restoreAtProposal(1, now, { actions: [{ goto: '/x' }, { click: { role: 'button', name: 'Remettre' } }], restore: 1 }), null, 'mêmes gestes, autres numéros');
  assert.equal(restoreAtProposal(1, now, { actions: [{ goto: '/x' }] }), null, 'référence sans remise en état');
  assert.equal(
    restoreAtProposal(1, now, { actions, restore: 2 }),
    'Remise en état refusée, rien d\'enregistré, session ouverte : restore 1 vise les pas 3 à 3 (3. cliquer sur button « Remettre »), ' +
      'la référence active remet en état par les pas 3 à 4 (3. aller à /c ; 4. aller à /d). ' +
      'Donnez le nombre de derniers pas qui jouent ces mêmes gestes, ou retirez d\'abord l\'ancienne : ctb restore <parcours> --last 0 --by "<nom>".',
  );
});

test('une remise en état est acceptée quand ses gestes sont ceux de la référence active, quel que soit l’ordre de leurs clés ou leur position', () => {
  const previous = {
    actions: [{ goto: '/' }, { click: { name: '4 stars', role: 'radio' } }, { click: { name: 'Mettre à jour', role: 'button' } }, { click: { name: '5 stars', role: 'radio' } }, { click: { name: 'Mettre à jour', role: 'button' } }],
    restore: 2,
  } as JourneyDefinition;
  const longer = [
    { goto: '/play/sudoku' },
    { click: { role: 'button', name: 'Menu' } },
    { click: { role: 'link', name: 'Noter' } },
    { click: { role: 'radio', name: '4 stars' } },
    { click: { role: 'button', name: 'Mettre à jour' } },
    { click: { role: 'radio', name: '5 stars' } },
    { click: { role: 'button', name: 'Mettre à jour' } },
  ] as JourneyDefinition['actions'];
  assert.equal(restoreAtProposal(2, longer, previous), null, 'déclarée, pas 6 à 7 contre 4 à 5');
  assert.equal(inheritedRestoreRefusal(longer, previous, 'session ouverte'), null, 'héritée');
  const other = [...longer.slice(0, 5), { click: { role: 'radio', name: '3 stars' } }, longer[6]] as JourneyDefinition['actions'];
  assert.match(restoreAtProposal(2, other, previous)!, /^Remise en état refusée/, 'gestes différents');
  assert.match(restoreAtProposal(7, longer, previous)!, /les prend tous/);
  assert.match(restoreAtProposal(8, longer, previous)!, /dépasse ses pas/);
});

test('une remise en état héritée est contrôlée comme une déclarée : mêmes gestes, sinon refus avec les numéros et la demande de la redéclarer', () => {
  const remettre = { click: { role: 'button', name: 'Remettre en français' } };
  const previous = { actions: [{ goto: '/a' }, { goto: '/b' }, remettre], restore: 1 } as JourneyDefinition;
  const longer = [{ goto: '/a' }, { goto: '/b' }, { goto: '/c' }, remettre] as JourneyDefinition['actions'];
  assert.equal(inheritedRestoreRefusal(longer, previous, 'session ouverte'), null, 'mêmes gestes, autres numéros');
  assert.equal(inheritedRestoreRefusal(longer, { actions: previous.actions }, 'session ouverte'), null, 'référence sans remise en état');
  assert.equal(inheritedRestoreRefusal(longer, null, 'session ouverte'), null, 'premier enregistrement');
  const shifted = [{ goto: '/a' }, remettre, { goto: '/c' }] as JourneyDefinition['actions'];
  assert.equal(
    inheritedRestoreRefusal(shifted, previous, "rien d'enregistré, session ouverte"),
    "Remise en état héritée refusée, rien d'enregistré, session ouverte : la proposition ne déclare pas de remise en état et garderait celle de la référence active, " +
      'son dernier pas (pas 3 à 3 : 3. cliquer sur button « Remettre en français ») ; sur ses 3 pas, elle viserait les pas 3 à 3 (3. aller à /c). ' +
      'Redéclarez-la : restore <n> (session_propose, ctb hurl --apply --restore <n>), le nombre de derniers pas qui jouent ces mêmes gestes, ' +
      'ou retirez d\'abord l\'ancienne : ctb restore <parcours> --last 0 --by "<nom>".',
  );
  const fourSteps = { actions: [{ goto: '/a' }, { goto: '/b' }, { goto: '/c' }, remettre], restore: 3 } as JourneyDefinition;
  assert.match(inheritedRestoreRefusal([{ goto: '/b' }, { goto: '/c' }, remettre] as JourneyDefinition['actions'], fourSteps, 'proposition 7 laissée en attente')!, /^Remise en état héritée refusée, proposition 7 laissée en attente : .* sur ses 3 pas, elle viserait tous ses 3 pas, sans pas avant elle\. Redéclarez-la/);
});
